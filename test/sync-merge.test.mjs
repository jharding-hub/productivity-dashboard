// Tombstone-merge + date-handling tests for the reminder/task resurrection fix.
// Pure logic — no browser, no Firestore emulator. Run: npm run test:sync
//
// TZ is pinned to a UTC-5 zone BEFORE any Date/Intl use so the timezone test
// is deterministic on any machine.
process.env.TZ = 'America/New_York';

import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);

const { mergeById, mergeTombstones, reconcileSync, _dropTombstoned, reconcileLifetimeCounter,
        mergeDeviceHeartbeats, DEVICE_HEARTBEAT_MAX, mergeProjects } = require('../public/sync-merge.js');
const DU = require('../public/date-utils.js');
const { fmtDate, _dueCountdownLabel, setDayAnchorMinutes, getDayAnchorMinutes,
        _anchoredNow, _anchoredDayKey, _anchoredDayEnd, todayStr, _dayKey, _monthKey,
        _shouldAdoptRemoteTimer, _timerSessionExpired } = DU;

// The OLD reconciliation, copied verbatim in spirit from load() lines 725-731,
// so each test can show the bug it fixed: "keep whichever array is longer".
function legacyKeepLonger(localState, cloudState){
  const merged = Object.assign({}, localState, cloudState);
  ['reminders','tasks','notes','thoughts'].forEach(function(key){
    const localArr = localState[key], cloudArr = cloudState[key];
    if(Array.isArray(localArr) && (!Array.isArray(cloudArr) || localArr.length > cloudArr.length)){
      merged[key] = localArr;
    }
  });
  return merged;
}

const rem = (id, extra={}) => Object.assign({ id, text: id, date:'', time:'' }, extra);

// ── 1. Two clients; A deletes X; stale B writes an unrelated change ──────────
test('deleted reminder stays deleted when a stale client writes', () => {
  // Both clients start holding the same three reminders.
  const start = [rem('X'), rem('Y'), rem('Z')];

  // Client A dismisses X → removed from the array AND recorded as a tombstone.
  const A = { reminders: start.filter(r => r.id !== 'X'),
              _tombstones: { X: '2026-07-17T12:00:00.000Z' } };
  const cloudAfterA = A; // A saved to the cloud.

  // Sanity: the OLD heuristic resurrects X (this is the shipped bug).
  const staleB = { reminders: start.slice() }; // B never saw the delete
  const legacyMerged = legacyKeepLonger(staleB, cloudAfterA); // local(3) > cloud(2)
  assert.ok(legacyMerged.reminders.some(r => r.id === 'X'),
    'old heuristic should (wrongly) resurrect X — proves the bug');

  // NEW: B reconciles against the cloud. X must not come back.
  const reconciled = reconcileSync(staleB, cloudAfterA);
  assert.deepEqual(reconciled.reminders.map(r => r.id), ['Y','Z']);
  assert.ok(reconciled._tombstones.X, 'tombstone for X carries forward');

  // B now makes an unrelated edit (edits Y) and saves the reconciled state.
  const bAfter = Object.assign({}, staleB, reconciled);
  bAfter.reminders = bAfter.reminders.map(r => r.id==='Y' ? rem('Y',{text:'edited'}) : r);

  // A reloads against B's write — still no X.
  const roundTrip = reconcileSync(A, bAfter);
  assert.ok(!roundTrip.reminders.some(r => r.id === 'X'), 'X does not resurrect on round-trip');
});

// ── 2. Same, for completion state (completedProjects — a still-in-blob union
//      array; completedTasks moved to its own doc in F3, covered separately) ──
test('completed archive record stays put when a stale client still holds it', () => {
  const subs = [{id:'t1',name:'a',done:false}, {id:'t2',name:'b',done:false}];

  // Client A completes t1: removed from active items, archived, tombstoned.
  const A = {
    tasks: subs.filter(t => t.id !== 't1'),
    completedProjects: [{ id:'t1', name:'a', archivedAt:'2026-07-17T12:00:00.000Z', source:'project' }],
    _tombstones: { t1: '2026-07-17T12:00:00.000Z' },
  };
  const staleB = { tasks: subs.slice(), completedProjects: [] };

  const reconciled = reconcileSync(staleB, A);
  assert.deepEqual(reconciled.tasks.map(t => t.id), ['t2'], 't1 does not return to the active list');
  assert.ok(reconciled.completedProjects.some(t => t.id === 't1'), 'archive record is preserved');
});

// ── Lifetime completion counter: seed, monotonicity, and poisoned-zero heal ──
// The green "✓ N" badge reads a lifetime counter, not the 100-capped archive
// array. reconcileLifetimeCounter reconciles it on every load.
test('lifetime counter seeds from the archive array for a pre-counter doc', () => {
  // Old own-doc has 100 archived items but no `lifetime` field yet (undefined).
  // The array length is the floor, so the badge starts at 100, not 0.
  assert.equal(reconcileLifetimeCounter(undefined, undefined, 100), 100);
});

test('lifetime counter self-heals a persisted 0 (the badge-stuck-at-100/0 bug)', () => {
  // THE REGRESSION: a save fired before the counter was seeded and wrote
  // `lifetime: 0` into the doc. The old `=== undefined` seed guard then never
  // re-fired (0 is defined), pinning the badge at 0 across every reload.
  // With the array (100 items) as a floor, the counter recovers to 100.
  assert.equal(reconcileLifetimeCounter(undefined, 0, 100), 100,
    'a poisoned lifetime:0 must not survive when 100 items are in the archive');
  assert.equal(reconcileLifetimeCounter(0, 0, 100), 100,
    'even with 0 already in memory, the array floor drags it back up');
});

test('lifetime counter is monotonic and preserves a real synced total', () => {
  // A genuine total higher than the (capped) array must win and never shrink.
  assert.equal(reconcileLifetimeCounter(0, 250, 100), 250, 'a real synced 250 beats the 100-item floor');
  assert.equal(reconcileLifetimeCounter(250, 100, 100), 250, 'an in-memory 250 is not rolled back by a lower doc/floor');
  // Clearing archive items (array shrinks) does NOT decrement the lifetime.
  assert.equal(reconcileLifetimeCounter(250, 250, 50), 250, 'removing archived items leaves the lifetime total intact');
});

test('lifetime counter never regresses below what a fresh completion just set', () => {
  // Complete-then-stale-snapshot: memory is 101, an older doc still says 100.
  assert.equal(reconcileLifetimeCounter(101, 100, 100), 101);
});

// ── 2b. Completed SUBTASK inside a project doesn't re-appear ─────────────────
test('completed subtask is not resurrected by a stale project copy', () => {
  const proj = { id:'p1', name:'Proj', subtasks:[
    {id:'s1',name:'one',done:false}, {id:'s2',name:'two',done:false} ]};

  const A = {
    projects: [ Object.assign({}, proj, { subtasks: proj.subtasks.filter(s=>s.id!=='s1') }) ],
    _tombstones: { s1: '2026-07-17T12:00:00.000Z' },
  };
  const staleB = { projects: [ JSON.parse(JSON.stringify(proj)) ] }; // still has s1

  const reconciled = reconcileSync(staleB, A);
  const subs = reconciled.projects[0].subtasks.map(s => s.id);
  assert.deepEqual(subs, ['s2'], 's1 stays completed even though B still holds it');
});

// ── 3. A clock-skewed stale write does not win over the delete ──────────────
test('a 5-min-fast stale client cannot out-timestamp a deletion', () => {
  // Deletion is clock-INDEPENDENT: presence in the tombstone map means gone,
  // no matter what the stale client's clock says.
  const A = { reminders: [rem('Y')], _tombstones: { X: '2026-07-17T12:00:00.000Z' } };

  // B's clock is 5 minutes fast; it re-writes the stale X with a "newer" stamp.
  const fast = new Date(Date.now() + 5*60*1000).toISOString();
  const staleB = { reminders: [ rem('X', {updatedAt: fast}), rem('Y') ] };

  const reconciled = reconcileSync(staleB, A);
  assert.ok(!reconciled.reminders.some(r => r.id === 'X'),
    'fast clock does not resurrect a tombstoned item');

  // And for genuine concurrent EDITS (no deletion), the newer updatedAt wins.
  const older = mergeById(
    [rem('E', {text:'old', updatedAt:'2026-07-17T10:00:00.000Z'})],
    [rem('E', {text:'new', updatedAt:'2026-07-17T11:00:00.000Z'})]);
  assert.equal(older.find(r=>r.id==='E').text, 'new');
});

// ── 4. Offline delete, then reconnect ───────────────────────────────────────
test('an offline deletion survives reconnect', () => {
  // While A is offline it deletes X. The cloud (from another device) still
  // holds all three. On reconnect the realtime snapshot delivers the cloud doc.
  const offlineA = { reminders: [rem('Y'), rem('Z')],
                     _tombstones: { X: '2026-07-17T12:00:00.000Z' } };
  const cloud = { reminders: [rem('X'), rem('Y'), rem('Z')] };

  const reconciled = reconcileSync(offlineA, cloud);
  assert.ok(!reconciled.reminders.some(r => r.id === 'X'), 'the offline delete is not undone');
});

// ── 5. A past-due, dismissed reminder does not render ───────────────────────
test('a dismissed past-due reminder is excluded after reconcile', () => {
  const past = rem('OLD', { date: '2026-05-28' });
  const cloud = { reminders: [past, rem('Y')] };
  const localDismissed = { reminders: [rem('Y')],
                           _tombstones: { OLD: '2026-07-17T12:00:00.000Z' } };

  const reconciled = reconcileSync(localDismissed, cloud);
  assert.ok(!reconciled.reminders.some(r => r.id === 'OLD'),
    'the May 28 reminder does not come back on Jul 17');
});

// ── 6. Timezone: local-midnight reminder renders on the intended local date ──
test('fmtDate renders the intended local date in a UTC-5 zone', () => {
  // A reminder due 2026-07-17 (local). The naive `new Date('2026-07-17')`
  // parses as UTC midnight, which in America/New_York is the evening of the
  // 16th — the classic off-by-one. date-utils.fmtDate anchors at LOCAL midnight
  // and must render the 17th.
  const naiveTrap = new Date('2026-07-17').toLocaleDateString('en-US',
    { month:'short', day:'numeric', year:'numeric' });
  assert.equal(naiveTrap, 'Jul 16, 2026', 'demonstrates the UTC-parse off-by-one');

  assert.equal(fmtDate('2026-07-17'), 'Jul 17, 2026', 'fmtDate has no off-by-one');
});

// ── Concurrent adds on two devices both survive (bonus, guards a regression) ─
test('concurrent adds on different devices are both kept', () => {
  const A = { reminders: [rem('base'), rem('addedOnA')] };
  const B = { reminders: [rem('base'), rem('addedOnB')] };
  const reconciled = reconcileSync(A, B);
  const ids = reconciled.reminders.map(r => r.id).sort();
  assert.deepEqual(ids, ['addedOnA','addedOnB','base'],
    'the old keep-longer heuristic would have dropped one of these');
});

// ── 7. A cleared history entry (removeCompleted) stays gone across a stale write ─
test('a removed completed-project history entry does not resurrect', () => {
  // Both devices hold two archive records. Device A clears t1 from history:
  // filtered out AND recorded in the SEPARATE _archiveTombstones map (not
  // _tombstones — see removeCompleted / _archiveTombstone in legacy.js).
  const both = [
    { id:'t1', name:'a', archivedAt:'2026-07-17T10:00:00.000Z', source:'project' },
    { id:'t2', name:'b', archivedAt:'2026-07-17T11:00:00.000Z', source:'project' },
  ];
  const A = {
    completedProjects: both.filter(t => t.id !== 't1'),
    _archiveTombstones: { t1: '2026-07-17T12:00:00.000Z' },
  };
  const staleB = { completedProjects: both.slice() }; // B never saw the removal

  const reconciled = reconcileSync(staleB, A);
  assert.deepEqual(reconciled.completedProjects.map(t => t.id), ['t2'],
    'the cleared archive record does not come back from a stale client');
  assert.ok(reconciled._archiveTombstones.t1, 'archive tombstone carries forward');
});

// ── 7b. Archiving a project must tombstone it, or a stale device duplicates it ──
// (Projects-panel investigation, 2026-08-30.) Before this fix, markProjectComplete
// filtered state.projects and pushed to completedProjects but never called
// _tombstone -- so mergeProjects' union brought the project straight back into
// the active list on any device that was offline/backgrounded for the archive,
// while the archive copy ALSO survived. The project rendered in both lists.
test('an archived project stays out of the active list when a stale client still holds it', () => {
  const proj = { id:'p1', name:'Ultrasound', due:'', subtasks:[] };
  const A = {
    projects: [],
    completedProjects: [{ id:'p1', name:'Ultrasound', archivedAt:'2026-08-30T12:00:00.000Z', subtasks:[] }],
    _tombstones: { p1: '2026-08-30T12:00:00.000Z' },
  };
  const staleB = { projects: [ JSON.parse(JSON.stringify(proj)) ], completedProjects: [] };

  const reconciled = reconcileSync(staleB, A);
  assert.deepEqual(reconciled.projects.map(p => p.id), [],
    'the archived project does not resurrect into the active list');
  assert.deepEqual(reconciled.completedProjects.map(p => p.id), ['p1'],
    'the archive record is the only surviving copy');
});

// ── 7c. Restoring an archived project must not resurrect under the tombstoned id ──
test('a restored project lives under a fresh id and its old archive record stays cleared', () => {
  // Same rule as the reminder-restore case: the archived id is permanently in
  // _tombstones (grow-only), so restoreProject mints a fresh id. Pin down that
  // a restore staying under the OLD id would be re-dropped by mergeProjects,
  // and that the archive record itself is cleared via _archiveTombstones so a
  // stale archive doc can't bring the old record back either.
  const tomb = { p1: '2026-08-30T12:00:00.000Z' };
  const staleRestoreUnderOldId = { projects: [{ id:'p1', name:'Ultrasound', subtasks:[] }] };
  const cloudNoProjects = { projects: [] };
  const wronglyRestored = reconcileSync(staleRestoreUnderOldId, cloudNoProjects);
  assert.deepEqual(mergeProjects(wronglyRestored.projects, [], tomb).map(p => p.id), [],
    'restoring under the tombstoned id would be dropped on the very next reconcile');

  const restoredUnderFreshId = { projects: [{ id:'p1-restored', name:'Ultrasound', subtasks:[] }] };
  const stillActive = mergeProjects(restoredUnderFreshId.projects, [], tomb);
  assert.deepEqual(stillActive.map(p => p.id), ['p1-restored'], 'a fresh id survives the tombstone filter');

  const archiveTomb = { p1: '2026-08-30T13:00:00.000Z' };
  const staleArchive = _dropTombstoned(mergeById([], [{ id:'p1', name:'Ultrasound' }]), archiveTomb);
  assert.equal(staleArchive.length, 0, 'old archive record does not resurrect after restore');
});

// ── 8. The live-item tombstone must NOT wipe a fresh archive record ─────────
test('a just-completed archive record survives even though its id is tombstoned', () => {
  // This is the whole reason _archiveTombstones is a separate map: completing
  // t1 puts its id in _tombstones (so the LIVE item stays gone) while the
  // archive record REUSES that same id. If the union arrays were filtered by
  // _tombstones, the archive record would vanish the instant it was created.
  const A = {
    tasks: [{ id:'t2', name:'b', done:false }],
    completedProjects: [{ id:'t1', name:'a', archivedAt:'2026-07-17T12:00:00.000Z', source:'project' }],
    _tombstones: { t1: '2026-07-17T12:00:00.000Z' }, // completion tombstone
    _archiveTombstones: {},                          // NOT removed from history
  };
  const staleB = { tasks: [{ id:'t1', name:'a', done:false }, { id:'t2', name:'b', done:false }], completedProjects: [] };

  const reconciled = reconcileSync(staleB, A);
  assert.ok(!reconciled.tasks.some(t => t.id === 't1'), 't1 stays out of the active list');
  assert.ok(reconciled.completedProjects.some(t => t.id === 't1'),
    'the archive record is NOT wiped by the live-item tombstone');
});

// ── 8b. F3: completedTasks moved to its own doc; its load reconcile uses the
//        same helpers (_dropTombstoned(mergeById(local, cloud), archiveTomb) —
//        see _loadCompletedTasksDoc). Verify it keeps the same two guarantees. ─
test('completedTasks own-doc load reconcile: removed stays removed, concurrent adds survive', () => {
  // removed-stays-removed: local cleared t1 (archiveTombstone set); the cloud
  // doc is stale and still holds t1. The load reconcile must drop it.
  const local = [{ id:'t2', name:'b' }];
  const cloudDoc = [{ id:'t1', name:'a' }, { id:'t2', name:'b' }];
  const archiveTomb = { t1: '2026-07-17T12:00:00.000Z' };
  const merged = _dropTombstoned(mergeById(local, cloudDoc), archiveTomb);
  assert.deepEqual(merged.map(t => t.id).sort(), ['t2'], 't1 stays removed on load');

  // concurrent adds: device A archived t3 locally, device B's cloud doc has t4;
  // union keeps both.
  const localA = [{ id:'t3', name:'c' }];
  const cloudB = [{ id:'t4', name:'d' }];
  const both = _dropTombstoned(mergeById(localA, cloudB), {});
  assert.deepEqual(both.map(t => t.id).sort(), ['t3', 't4'], 'both completions survive');
});

// ── mergeTombstones keeps the earliest time and is grow-only ────────────────
test('mergeTombstones unions and keeps the earliest time', () => {
  const m = mergeTombstones({ a:'2026-07-17T12:00:00.000Z', b:'2026-07-01T00:00:00.000Z' },
                            { a:'2026-07-18T12:00:00.000Z', c:'2026-07-02T00:00:00.000Z' });
  assert.equal(m.a, '2026-07-17T12:00:00.000Z', 'earliest deletion time wins');
  assert.deepEqual(Object.keys(m).sort(), ['a','b','c']);
});

// ── R7 (Ship-3) archive model: REMINDERS ARCHIVE ────────────────────────────
// Same own-doc recipe as completedTasks (see _loadRemindersArchiveDoc in
// legacy.js): archiving tombstones the live id + moves a record into the
// archive doc; the archive reconciles with mergeById + _archiveTombstones.
// These cases encode the contract that load/save plumbing must uphold.

test('archived reminder does not resurrect into active on a stale-client merge', () => {
  // Device A archived r1 (tombstoned + moved to the archive doc). A stale
  // device B write still holds r1 in its ACTIVE reminders array.
  const local = { reminders: [rem('r2')], _tombstones: { r1: '2026-07-31T08:00:00.000Z' } };
  const staleCloud = { reminders: [rem('r1'), rem('r2')], _tombstones: {} };
  const out = reconcileSync(local, staleCloud);
  assert.deepEqual(out.reminders.map(r => r.id), ['r2'], 'archived reminder stays out of active');
  // ...while the archive doc keeps its record even though that same id is in
  // the live-item tombstone map (records are filtered by _archiveTombstones
  // only -- the completedTasks pattern).
  const record = { id:'r1', text:'call dentist', archivedAt:'2026-07-31T08:00:00.000Z', reason:'done' };
  const archive = _dropTombstoned(mergeById([record], []), {});
  assert.equal(archive.length, 1, 'archive record survives its own live-item tombstone');
});

test('reminder archives from two devices union on load', () => {
  const localA = [{ id:'r1', text:'a', archivedAt:'2026-07-31T08:00:00.000Z', reason:'done' }];
  const cloudB = [{ id:'r2', text:'b', archivedAt:'2026-07-31T09:00:00.000Z', reason:'sweep' }];
  const merged = _dropTombstoned(mergeById(localA, cloudB), {});
  assert.deepEqual(merged.map(r => r.id).sort(), ['r1', 'r2'], 'both archives survive');
});

test('concurrent auto-sweeps of the same reminder converge to one record', () => {
  // Both devices swept r1 on the same rollover, seconds apart: same id, so the
  // union keeps ONE record, not a duplicate.
  const devA = [{ id:'r1', text:'x', archivedAt:'2026-08-08T00:01:00.000Z', reason:'sweep' }];
  const devB = [{ id:'r1', text:'x', archivedAt:'2026-08-08T00:02:00.000Z', reason:'sweep' }];
  const merged = mergeById(devA, devB);
  assert.equal(merged.length, 1, 'one archive record after concurrent sweeps');
  // Active side: both devices tombstoned r1; earliest time wins, id stays gone.
  const tomb = mergeTombstones({ r1:'2026-08-08T00:01:00.000Z' }, { r1:'2026-08-08T00:02:00.000Z' });
  assert.equal(tomb.r1, '2026-08-08T00:01:00.000Z', 'earliest sweep time kept');
  assert.deepEqual(_dropTombstoned([rem('r1')], tomb), [], 'r1 stays out of active');
});

test('a restored reminder lives under a fresh id and its old record stays cleared', () => {
  // Restore MUST mint a fresh id: the old id is permanently in _tombstones
  // (grow-only), so re-adding under it would be re-dropped by every future
  // reconcile. Under a fresh id the restored copy survives.
  const tomb = { r1: '2026-07-31T08:00:00.000Z' };
  const active = _dropTombstoned(mergeById([rem('r1-restored')], [rem('r1-restored')]), tomb);
  assert.deepEqual(active.map(r => r.id), ['r1-restored'], 'restored copy survives reconcile');
  // The archive record itself was archive-tombstoned on restore, so it cannot
  // come back from a stale archive doc either.
  const archiveTomb = { r1: '2026-07-31T10:00:00.000Z' };
  const staleArchive = _dropTombstoned(mergeById([], [{ id:'r1', text:'x' }]), archiveTomb);
  assert.equal(staleArchive.length, 0, 'old archive record does not resurrect');
});

// ── Archive sweep (panel survey Stage 6, A-9) ─────────────────────────────
// The sweep retires OLD data in two different arrays that are governed by two
// DIFFERENT tombstone maps. These cases pin that split down, because getting
// it backwards is silent: the items vanish locally and then merge straight
// back on the next load from any other device.

test('sweep: swept thoughts stay gone after a stale device merges its old copy back', () => {
  // Thoughts are live items (SYNC_ACTIVE_ARRAYS) -> the LIVE _tombstones map.
  const local = {
    thoughts: [{ id:'th2', text:'recent' }],
    _tombstones: { th1: '2026-08-19T12:00:00.000Z' },
  };
  // Stale device still holds the swept thought and knows nothing of the sweep.
  const cloud = {
    thoughts: [{ id:'th1', text:'ancient' }, { id:'th2', text:'recent' }],
    _tombstones: {},
  };
  const out = reconcileSync(local, cloud);
  assert.deepEqual(out.thoughts.map(t => t.id), ['th2'], 'swept thought does not resurrect');
});

test('sweep: swept completed-task records use the ARCHIVE map, not the live one', () => {
  // completedTasks records reuse the live item's id, which _tombstones already
  // holds from the original completion. If the sweep wrote to _tombstones, the
  // filter could not distinguish "this item was completed" from "this history
  // entry was cleared" -- so the split is load-bearing, not stylistic.
  const archiveTomb = mergeTombstones({ t1: '2026-08-19T12:00:00.000Z' }, {});
  const staleArchive = mergeById(
    [{ id:'t2', name:'recent', archivedAt:'2026-08-18T00:00:00.000Z' }],
    [{ id:'t1', name:'ancient', archivedAt:'2020-01-01T00:00:00.000Z' },
     { id:'t2', name:'recent',  archivedAt:'2026-08-18T00:00:00.000Z' }]
  );
  const kept = _dropTombstoned(staleArchive, archiveTomb);
  assert.deepEqual(kept.map(t => t.id), ['t2'], 'swept archive record does not resurrect');
});

test('sweep: clearing history does NOT drop the live item of the same id', () => {
  // The inverse guard: archive-tombstoning t1's HISTORY entry must leave a
  // live task that happens to carry id t1 alone, since the two maps are
  // consulted separately.
  const out = reconcileSync(
    { tasks: [{ id:'t1', name:'live task' }], _tombstones: {}, _archiveTombstones: { t1:'2026-08-19T12:00:00.000Z' } },
    { tasks: [{ id:'t1', name:'live task' }], _tombstones: {}, _archiveTombstones: {} }
  );
  assert.deepEqual(out.tasks.map(t => t.id), ['t1'], 'live task survives an archive-only tombstone');
});

test('sweep: lifetime counter is never reduced by trimming the archive array', () => {
  // The array has always been a capped recent SUBSET of all completions, so a
  // sweep shrinking it must not drag the lifetime total down with it.
  const afterSweep = reconcileLifetimeCounter(2200, 2200, 3);
  assert.equal(afterSweep, 2200, 'lifetime total survives a sweep down to 3 records');
});

// ── Large import round-trip (panel survey Stage 7, A-5) ───────────────────
// _importCommit (legacy.js) writes every imported task straight into
// state.tasks in one batch, exactly like any other locally-created task --
// there is no separate import code path in the sync layer. What matters here
// is that reconcileSync scales cleanly to a large single-device batch: every
// row survives a reconcile against an empty cloud (first sync after import),
// and then survives unchanged on the ROUND TRIP once that becomes the new
// cloud copy and a second device reconciles against it -- the Utilizer's
// explicit ask ("verify round-trip fidelity at 1,000+ rows").
function _makeImportBatch(n){
  const rows = [];
  for(let i=0;i<n;i++){
    rows.push({ id:'imp'+i, name:'Imported task '+i, due:'', time:'', priority:'med',
      timeEst:'', projectId:'', projectIds:[], done:false, recurrence:null });
  }
  return rows;
}

test('large import: 1,000 freshly-created tasks all survive reconciling against an empty cloud', () => {
  const batch = _makeImportBatch(1000);
  const local = { tasks: batch, _tombstones: {}, _archiveTombstones: {} };
  const cloud = { tasks: [], _tombstones: {}, _archiveTombstones: {} };

  const reconciled = reconcileSync(local, cloud);

  assert.equal(reconciled.tasks.length, 1000, 'no rows dropped');
  const ids = new Set(reconciled.tasks.map(t => t.id));
  assert.equal(ids.size, 1000, 'no id collisions introduced by the merge');
  assert.ok(batch.every(t => ids.has(t.id)), 'every imported row is present by id');
});

test('large import: round trip — the reconciled batch becomes the cloud copy and a second device reconciles against it losslessly', () => {
  const batch = _makeImportBatch(1000);
  const local = { tasks: batch, _tombstones: {}, _archiveTombstones: {} };
  const cloud = { tasks: [], _tombstones: {}, _archiveTombstones: {} };

  // First sync: the importing device pushes its batch up.
  const afterFirstSync = reconcileSync(local, cloud);

  // Second device had nothing locally, then pulls that as the new cloud copy.
  const secondDevice = { tasks: [], _tombstones: {}, _archiveTombstones: {} };
  const roundTrip = reconcileSync(secondDevice, Object.assign({}, cloud, afterFirstSync));

  assert.equal(roundTrip.tasks.length, 1000, 'round trip does not drop rows');
  // Field-for-field fidelity, not just count/id — a real "did the data
  // actually survive" check, not merely "did the array stay the same length".
  const byId = Object.create(null);
  roundTrip.tasks.forEach(t => { byId[t.id] = t; });
  batch.forEach(orig => {
    assert.deepEqual(byId[orig.id], orig, 'row '+orig.id+' is byte-for-byte unchanged after the round trip');
  });
});

test('large import: one completed task from the batch tombstones correctly and does not resurrect on a later sync from an untouched device', () => {
  const batch = _makeImportBatch(1000);
  const local = { tasks: batch, _tombstones: {}, _archiveTombstones: {} };
  const cloud = { tasks: [], _tombstones: {}, _archiveTombstones: {} };
  const afterImportSync = reconcileSync(local, cloud);

  // The importing device completes (removes + tombstones) row 500.
  const completedLocal = Object.assign({}, afterImportSync, {
    tasks: afterImportSync.tasks.filter(t => t.id !== 'imp500'),
    _tombstones: Object.assign({}, afterImportSync._tombstones, { imp500: '2026-08-19T12:00:00.000Z' }),
  });

  // A second device that only ever saw the ORIGINAL 1000-row import (never
  // the completion) reconciles against the completing device's cloud write.
  const staleSecondDevice = { tasks: batch, _tombstones: {}, _archiveTombstones: {} };
  const finalReconcile = reconcileSync(staleSecondDevice, completedLocal);

  assert.equal(finalReconcile.tasks.length, 999, 'the completed row does not resurrect');
  assert.ok(!finalReconcile.tasks.some(t => t.id === 'imp500'));
  assert.ok(finalReconcile._tombstones.imp500, 'tombstone for the completed import row carries forward');
});


// ── A-13 deadline countdown (panel survey Stage 9) ──────────────────────────
// TZ is pinned to America/New_York at the top of this file, so every `now`
// below is an unambiguous local instant.
const at = (y,mo,d,h,mi,se=0) => new Date(y,mo-1,d,h,mi,se);

test('countdown: no due date -> null', () => {
  assert.equal(_dueCountdownLabel('', at(2026,8,20,18,0)), null);
  assert.equal(_dueCountdownLabel(null, at(2026,8,20,18,0)), null);
});

test('countdown: overdue returns null, never a count-UP', () => {
  // The no-shame rule, asserted rather than assumed: an item dated yesterday
  // keeps its plain static date and its existing Fresh Start handling. If this
  // ever starts returning "3h late" the test fails.
  assert.equal(_dueCountdownLabel('2026-08-19', at(2026,8,20,18,0)), null);
  assert.equal(_dueCountdownLabel('2026-01-02', at(2026,8,20,18,0)), null);
});

test('countdown: tomorrow is always >24h out, so it stays a static date', () => {
  // Even at 23:00, tomorrow's end-of-day is 25h away -- this is why "within
  // 24 hours" and "due today" are the same set.
  assert.equal(_dueCountdownLabel('2026-08-21', at(2026,8,20,23,0)), null);
  assert.equal(_dueCountdownLabel('2026-08-21', at(2026,8,20,0,1)), null);
});

test('countdown: hours remaining in the due day', () => {
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,18,0)), 'due in 5h');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,0,0)),  'due in 23h');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,22,59)), 'due in 1h');
});

test('countdown: switches to minutes under the hour', () => {
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,23,30)), 'due in 29m');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,23,0)),  'due in 59m');
});

test('countdown: last minute reads "due today", not a zero countdown', () => {
  // "due in 0m" reads as a buzzer. The calm wording is the point of A-13.
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,23,59,30)), 'due today');
});


// ── I2-1 timed deadlines (panel survey 2026-08-22, candidate C3) ────────────
// The bug this locks down: a task carrying its own time counted down to the
// END OF DAY, so a 9:00 task read "due in 14h" at 9:14am. Wrong, not merely
// imprecise -- and three personas said one wrong chip made them distrust the
// correct ones.

test('countdown: a timed task counts to ITS time, not to end of day', () => {
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,7,0),  '09:00'), 'due in 2h');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,8,30), '09:00'), 'due in 30m');
  // The exact reported case: 9:14am on a 9:00 task. Formerly "due in 14h".
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,9,14), '09:00'), 'past 9a');
});

test('countdown: past its time stays calm and never counts UP', () => {
  // Same no-shame rule as the overdue case: state the fact and stop. If this
  // ever starts returning "3h late" or growing with time, the test fails.
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,12,0), '09:00'), 'past 9a');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,20,0), '09:00'), 'past 9a');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,20,0), '12:30'), 'past 12:30p');
});

test('countdown: the 11:59pm deadline case still works and is exact', () => {
  // The Student's world. Formerly indistinguishable from a dateless task.
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,18,0),  '23:59'), 'due in 5h');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,23,30), '23:59'), 'due in 29m');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,23,59), '23:59'), 'due now');
});

test('countdown: a dateless task still means "by end of day"', () => {
  // The original behaviour must be untouched when there is no time.
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,18,0)), 'due in 5h');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,18,0), ''), 'due in 5h');
  assert.equal(_dueCountdownLabel('2026-08-20', at(2026,8,20,18,0), null), 'due in 5h');
});

test('countdown: a timed task on another day is still a static date', () => {
  assert.equal(_dueCountdownLabel('2026-08-21', at(2026,8,20,23,0), '09:00'), null);
  assert.equal(_dueCountdownLabel('2026-08-19', at(2026,8,20,10,0), '09:00'), null);
});


// ── A-2 day anchor (panel survey Stage 9) ───────────────────────────────────
// The single most important property: THE DEFAULT MUST NOT MOVE. Everything
// else here is secondary to that.

// The pre-anchor implementations, copied verbatim, so "unchanged" is measured
// against the real old code rather than against the new code's own opinion.
const OLD_todayStr = (d) => {
  const pad = n => n < 10 ? '0' + n : '' + n;
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
};

test('anchor: default is 0', () => {
  setDayAnchorMinutes(0);
  assert.equal(getDayAnchorMinutes(), 0);
});

test('anchor 0 is byte-identical to the pre-anchor resolver, all day long', () => {
  setDayAnchorMinutes(0);
  // Every minute of a full day would be slow; every 7 minutes across 24h is
  // 206 samples and still crosses every hour boundary including midnight.
  for (let m = 0; m < 1440; m += 7) {
    const now = new Date(2026, 7, 20, Math.floor(m / 60), m % 60, 30);
    assert.equal(_anchoredDayKey(now), OLD_todayStr(now), 'diverged at minute ' + m);
  }
});

test('anchor 0: _anchoredNow is a plain now', () => {
  setDayAnchorMinutes(0);
  const before = Date.now(), a = _anchoredNow().getTime(), after = Date.now();
  assert.ok(a >= before && a <= after, 'anchor 0 must not shift the clock');
});

test('anchor 0: day end is 23:59:59.999 local, as it always was', () => {
  setDayAnchorMinutes(0);
  const e = _anchoredDayEnd(new Date(2026, 7, 20, 13, 0));
  assert.equal(e.getHours(), 23);
  assert.equal(e.getMinutes(), 59);
  assert.equal(e.getDate(), 20);
});

test('anchor 240 (4am): 01:30 still belongs to the PREVIOUS day', () => {
  // The ADHD User's 1am false-overdue, and half the Shift Worker's breakpoints.
  setDayAnchorMinutes(240);
  assert.equal(_anchoredDayKey(new Date(2026, 7, 21, 1, 30)), '2026-08-20');
  assert.equal(_anchoredDayKey(new Date(2026, 7, 21, 3, 59)), '2026-08-20');
  assert.equal(_anchoredDayKey(new Date(2026, 7, 21, 4, 0)),  '2026-08-21');
  assert.equal(_anchoredDayKey(new Date(2026, 7, 21, 12, 0)), '2026-08-21');
  setDayAnchorMinutes(0);
});

test('anchor -240 (20:00 the night before): the evening is already tomorrow', () => {
  setDayAnchorMinutes(-240);
  assert.equal(_anchoredDayKey(new Date(2026, 7, 20, 19, 59)), '2026-08-20');
  assert.equal(_anchoredDayKey(new Date(2026, 7, 20, 20, 0)),  '2026-08-21');
  setDayAnchorMinutes(0);
});

test('anchor: _dayKey WITH a Date argument is never shifted', () => {
  // Day-bucket callers pass Dates already at local midnight. Shifting those
  // would slide every bucket into the previous day.
  setDayAnchorMinutes(240);
  const midnight = new Date(2026, 7, 20, 0, 0, 0);
  assert.equal(_dayKey(midnight), '2026-08-20');
  setDayAnchorMinutes(0);
});

test('anchor: input is coerced and clamped to +/-12h', () => {
  assert.equal(setDayAnchorMinutes('240'), 240);
  assert.equal(setDayAnchorMinutes(99999), 720);
  assert.equal(setDayAnchorMinutes(-99999), -720);
  assert.equal(setDayAnchorMinutes('garbage'), 0);
  assert.equal(setDayAnchorMinutes(undefined), 0);
  assert.equal(setDayAnchorMinutes(null), 0);
  setDayAnchorMinutes(0);
});

test('anchor: an anchored day is still exactly 24h long', () => {
  for (const a of [0, 120, 240, 720, -240, -720]) {
    setDayAnchorMinutes(a);
    const end = _anchoredDayEnd(new Date(2026, 7, 20, 12, 0));
    const prevEnd = _anchoredDayEnd(new Date(2026, 7, 19, 12, 0));
    assert.equal(end.getTime() - prevEnd.getTime(), 86400000, 'anchor ' + a);
  }
  setDayAnchorMinutes(0);
});

test('anchor: the countdown follows the anchored day end, not 23:59', () => {
  setDayAnchorMinutes(240);
  // 01:00 on the 21st is still the 20th, with 3h left before the 4am flip.
  assert.equal(_dueCountdownLabel('2026-08-20', new Date(2026, 7, 21, 1, 0)), 'due in 2h');
  // Under the OLD midnight rule this item went overdue an hour earlier.
  setDayAnchorMinutes(0);
  assert.equal(_dueCountdownLabel('2026-08-20', new Date(2026, 7, 21, 1, 0)), null);
});

test('anchor: a timed deadline in the small hours belongs to the day you were awake in', () => {
  // With a 4am anchor, the day 2026-08-20 runs 04:00 on the 20th to 03:59 on
  // the 21st, so a 1am deadline on "the 20th" is the 21st at 01:00 -- and at
  // midnight it is still an hour AWAY, not fifteen hours gone. This is the
  // interaction that would break if the timed path built its instant from raw
  // local midnight instead of the anchored day.
  setDayAnchorMinutes(240);
  assert.equal(_dueCountdownLabel('2026-08-20', new Date(2026, 7, 21, 0, 0), '01:00'), 'due in 1h');
  assert.equal(_dueCountdownLabel('2026-08-20', new Date(2026, 7, 21, 2, 0), '01:00'), 'past 1a');
  // A daytime deadline on the same anchored day is plain local time.
  assert.equal(_dueCountdownLabel('2026-08-20', new Date(2026, 7, 20, 8, 0), '10:00'), 'due in 2h');
  setDayAnchorMinutes(0);
});

test('anchor: DST spring-forward day still resolves one day per day', () => {
  // 2026-03-08 is the US spring-forward (2am -> 3am), a 23-hour local day.
  // Shifting the INSTANT means the platform handles this; a branch-on-hour
  // implementation would have to special-case it.
  setDayAnchorMinutes(240);
  const keys = new Set();
  for (let h = 0; h < 24; h++) keys.add(_anchoredDayKey(new Date(2026, 2, 8, h, 30)));
  assert.ok(keys.size <= 2, 'a single local day mapped to ' + keys.size + ' anchored days');
  assert.ok(keys.has('2026-03-07') && keys.has('2026-03-08'));
  setDayAnchorMinutes(0);
});

test('anchor: a stale device without the field cannot flip an anchored account', () => {
  // The anchor rides the dashboard blob as a plain scalar. reconcileSync owns
  // only the item arrays and tombstone maps -- it must NOT emit dayAnchorMin,
  // or it would start overriding the caller's Object.assign ordering.
  const local = { dayAnchorMin: 240, reminders: [rem('r1')], _tombstones: {} };
  const cloud = { reminders: [rem('r1')], _tombstones: {} };   // stale build, no field
  const out = reconcileSync(local, cloud);
  assert.ok(!('dayAnchorMin' in out), 'reconcileSync must not own the anchor scalar');
});


// ── Cross-device focus timer (2026-08-21) ──────────────────────────────────
const ft = (o = {}) => Object.assign({
  sessionId: 's1', running: false, endAt: 0, total: 1500, presetIdx: 0, awardedSessionId: ''
}, o);

test('timer sync: nothing to adopt', () => {
  assert.equal(_shouldAdoptRemoteTimer(ft(), null), false);
  assert.equal(_shouldAdoptRemoteTimer(ft(), undefined), false);
  assert.equal(_shouldAdoptRemoteTimer(ft(), 'garbage'), false);
  assert.equal(_shouldAdoptRemoteTimer(ft(), {}), false, 'a record with no sessionId is malformed');
});

test('timer sync: no local timer means take the remote one', () => {
  assert.equal(_shouldAdoptRemoteTimer(null, ft({ running: true, endAt: 123 })), true);
});

test('timer sync: an identical record is IGNORED', () => {
  // This is what stops every unrelated snapshot echo (a note edit, a task
  // toggle) from tearing down and rebuilding the timer interval.
  assert.equal(_shouldAdoptRemoteTimer(ft({ running: true, endAt: 999 }),
                                       ft({ running: true, endAt: 999 })), false);
  assert.equal(_shouldAdoptRemoteTimer(ft(), ft()), false);
});

test('timer sync: a different session always wins', () => {
  assert.equal(_shouldAdoptRemoteTimer(ft({ sessionId: 's1' }), ft({ sessionId: 's2' })), true);
});

test('timer sync: same session, a meaningful field changed', () => {
  const base = ft({ sessionId: 's1', running: true, endAt: 999 });
  assert.equal(_shouldAdoptRemoteTimer(base, ft({ sessionId: 's1', running: false, endAt: 999 })), true, 'paused elsewhere');
  assert.equal(_shouldAdoptRemoteTimer(base, ft({ sessionId: 's1', running: true, endAt: 1500 })), true, 'endAt moved');
  assert.equal(_shouldAdoptRemoteTimer(base, ft({ sessionId: 's1', running: true, endAt: 999, total: 2700 })), true, 'preset changed');
});

test('timer sync: adopting when another device already claimed the points', () => {
  // Otherwise this device would tick to zero and award them a second time.
  const local = ft({ sessionId: 's1', running: true, endAt: 999 });
  const remote = ft({ sessionId: 's1', running: true, endAt: 999, awardedSessionId: 's1' });
  assert.equal(_shouldAdoptRemoteTimer(local, remote), true);
});

test('timer sync: expired-session detection', () => {
  const now = 1_000_000;
  assert.equal(_timerSessionExpired(ft({ running: true, endAt: now + 5000 }), now), false, 'still running');
  assert.equal(_timerSessionExpired(ft({ running: true, endAt: now - 1 }), now), true, 'ended a moment ago');
  assert.equal(_timerSessionExpired(ft({ running: false, endAt: 0 }), now), false, 'paused is not expired');
  assert.equal(_timerSessionExpired(null, now), false);
  assert.equal(_timerSessionExpired(ft({ running: true, endAt: 0 }), now), false, 'running with no endAt is malformed, not expired');
});

test('timer sync: reconcileSync does not own focusTimer', () => {
  // It rides the plain blob spread (last-write-wins via save()'s _updatedAt
  // transaction guard), exactly like dayAnchorMin. If reconcileSync started
  // emitting it, it would override the caller's Object.assign ordering.
  const out = reconcileSync({ focusTimer: ft(), reminders: [], _tombstones: {} },
                            { reminders: [], _tombstones: {} });
  assert.ok(!('focusTimer' in out));
});


// ── I2-8 device heartbeats (panel survey 2026-08-22) ────────────────────────
// The blob is last-writer-wins; this map must not be, or heartbeats regress.

test('heartbeats: union by device, latest sighting wins', () => {
  const local = { mac:  { n: 'Mac · Chrome',  t: 2000 },
                  phone:{ n: 'iPhone app',    t:  500 } };
  const cloud = { mac:  { n: 'Mac · Chrome',  t: 1000 },   // stale copy of mac
                  ipad: { n: 'iPad · Safari', t: 3000 } };  // device local never met
  const out = mergeDeviceHeartbeats(local, cloud);
  assert.equal(out.mac.t, 2000);        // fresher local sighting survives the stale cloud one
  assert.equal(out.phone.t, 500);       // local-only device survives
  assert.equal(out.ipad.t, 3000);       // cloud-only device survives
});

test('heartbeats: a stale writer cannot erase a fresher sighting (the regression this exists for)', () => {
  // Device B saves the whole blob holding an OLD copy of A's heartbeat.
  // Under plain spread, A would appear last-seen an hour ago forever.
  const afterAWrote = { A: { n: 'Mac · Chrome', t: 10_000 }, B: { n: 'iPhone app', t: 9_000 } };
  const staleB      = { A: { n: 'Mac · Chrome', t:  1_000 }, B: { n: 'iPhone app', t: 9_500 } };
  const out = mergeDeviceHeartbeats(afterAWrote, staleB);
  assert.equal(out.A.t, 10_000);
  assert.equal(out.B.t, 9_500);
});

test('heartbeats: pruned to the newest DEVICE_HEARTBEAT_MAX', () => {
  const many = {};
  for (let i = 0; i < DEVICE_HEARTBEAT_MAX + 4; i++) many['d' + i] = { n: 'Dev ' + i, t: i };
  const out = mergeDeviceHeartbeats(many, {});
  const ids = Object.keys(out);
  assert.equal(ids.length, DEVICE_HEARTBEAT_MAX);
  // the OLDEST ones are the ones dropped
  assert.ok(!out.d0 && !out.d1 && !out.d2 && !out.d3);
  assert.ok(out['d' + (DEVICE_HEARTBEAT_MAX + 3)]);
});

test('heartbeats: reconcileSync owns _devices at both apply sites', () => {
  const out = reconcileSync(
    { _devices: { mac: { n: 'Mac', t: 2 } }, tasks: [], reminders: [], notes: [], thoughts: [] },
    { _devices: { mac: { n: 'Mac', t: 1 }, ipad: { n: 'iPad', t: 3 } } }
  );
  assert.equal(out._devices.mac.t, 2);
  assert.equal(out._devices.ipad.t, 3);
});

test('heartbeats: absent on both sides stays an empty map, never a crash', () => {
  const out = reconcileSync({ tasks: [] }, {});
  assert.deepEqual(Object.keys(out._devices), []);
});


// ── Stage 7: project-level deletion is a durable fact too ───────────────────
test('deleted project stays deleted when a stale client writes', () => {
  // Found during the undo work: deleteProject never tombstoned and
  // mergeProjects never dropped project-level tombstones, so a deleted
  // project came back -- subtasks and all -- from any stale device.
  const proj = { id:'p9', name:'Old project', subtasks:[{id:'s1',name:'a',done:false}] };
  const A = { projects: [], _tombstones: { p9: '2026-08-23T12:00:00.000Z' } };
  const staleB = { projects: [ JSON.parse(JSON.stringify(proj)) ] };
  const reconciled = reconcileSync(staleB, A);
  assert.deepEqual(reconciled.projects, [], 'p9 does not resurrect');
  // And the same round-trip as reminders: B saves, A reloads -- still gone.
  const bAfter = Object.assign({}, staleB, reconciled);
  const roundTrip = reconcileSync(A, bAfter);
  assert.deepEqual(roundTrip.projects, []);
});


// ── tlBlocks join SYNC_ACTIVE_ARRAYS (2026-08-25, build-113 on-device) ──────
// A block added to tomorrow appeared, then vanished: blocks were merged by
// NEITHER path, so the snapshot handler's plain cloud spread dropped any block
// the (older) cloud doc didn't carry. These pin the three behaviors the fix
// promises: a fresh local add survives a stale echo, a tombstoned delete stays
// deleted, and concurrent adds on two devices both survive.
const blk = (id, extra={}) => Object.assign({ id, name: id, date:'2026-08-26', time:'09:00' }, extra);

test('tlBlocks: a just-added block survives a stale cloud echo', () => {
  const local = { tlBlocks: [ blk('tlb_new') ], tasks: [], reminders: [], notes: [], thoughts: [] };
  const staleCloud = { tlBlocks: [] };            // echo of the doc from before the add
  const out = reconcileSync(local, staleCloud);
  assert.deepEqual(out.tlBlocks.map(b=>b.id), ['tlb_new'], 'the add is not dropped');
});

test('tlBlocks: a deleted block stays deleted when a stale client writes', () => {
  // Deleter removed it AND tombstoned it (every removal site goes through
  // _tlRemoveBlocks in legacy.js); the stale side still carries the block.
  const A = { tlBlocks: [], _tombstones: { tlb_gone: '2026-08-25T12:00:00.000Z' } };
  const staleB = { tlBlocks: [ blk('tlb_gone') ] };
  const out = reconcileSync(staleB, A);
  assert.deepEqual(out.tlBlocks, [], 'tombstoned block does not resurrect');
  // Round-trip: stale side saves the reconciled state, deleter reloads it.
  const bAfter = Object.assign({}, staleB, out);
  assert.deepEqual(reconcileSync(A, bAfter).tlBlocks, []);
});

test('tlBlocks: concurrent adds on two devices both survive', () => {
  const out = reconcileSync({ tlBlocks: [ blk('tlb_phone') ] },
                            { tlBlocks: [ blk('tlb_desktop') ] });
  assert.deepEqual(out.tlBlocks.map(b=>b.id).sort(), ['tlb_desktop','tlb_phone']);
});


// ── Note project-tag survives a stale cloud echo (2026-09-01) ───────────────
// Root cause of "notes tagged to a project don't show up in the project":
// editNoteLabel/editNoteBody/editNoteProject/editNoteProjects never stamped
// updatedAt, so _syncItemTime fell back to `created`, which never changes.
// An edit to an EXISTING note therefore always tied its cloud counterpart,
// and mergeById's tie-break keeps the cloud copy -- silently reverting the
// tag the moment a snapshot lands before the edit's own save() round-trips.
const note = (id, extra={}) => Object.assign({ id, label:id, body:'', projectIds:[], created:'2026-09-01T10:00:00.000Z' }, extra);

test('BUG (unstamped edit): tagging a note to a project loses the tag to a stale cloud echo', () => {
  // Local just tagged the note to p1, but (the bug) never touched updatedAt --
  // so both copies carry the identical `created` time and this is a tie.
  const local = [ note('n1', { projectIds:['p1'] }) ];
  const staleCloud = [ note('n1', { projectIds:[] }) ]; // pre-tag echo, same `created`
  const merged = mergeById(local, staleCloud); // real call order: mergeById(local[k], cloud[k])
  assert.deepEqual(merged[0].projectIds, [], 'demonstrates the bug: the tie keeps the untagged cloud copy');
});

test('FIX: stamping updatedAt on the tag edit lets it survive the same stale cloud echo', () => {
  const local = [ note('n1', { projectIds:['p1'], updatedAt:'2026-09-01T10:05:00.000Z' }) ];
  const staleCloud = [ note('n1', { projectIds:[] }) ]; // no updatedAt -> falls back to `created`
  const merged = mergeById(local, staleCloud);
  assert.deepEqual(merged[0].projectIds, ['p1'], 'the stamped, newer local tag wins instead of tying');
});

test('FIX: the same holds through the full reconcileSync path used by the onSnapshot listener', () => {
  const localState = { notes: [ note('n1', { projectIds:['p1'], updatedAt:'2026-09-01T10:05:00.000Z' }) ] };
  const staleCloudState = { notes: [ note('n1', { projectIds:[] }) ] };
  const out = reconcileSync(localState, staleCloudState);
  assert.deepEqual(out.notes[0].projectIds, ['p1'], 'project tag survives a stale onSnapshot echo');
});

// ── restoreProject's remap is an EDIT and must be stamped (2026-09-01) ──────
// Real data loss, not a hypothetical: Controlled Substances was archived and
// restored on 2026-08-31. Restore mints a fresh project id and remaps linked
// notes/tasks/reminders onto it -- but the remap didn't stamp updatedAt, so it
// tied the cloud copy, mergeById kept the cloud's DEAD-id version, and three
// notes (POA, CSOS, Boundtree DEA registration webinar) were left pointing at
// a project that no longer exists. They rendered nowhere: no chip in the Notes
// panel, absent from the project. See restoreProject in legacy.js.
const OLD_PID = 'p1775252024102', NEW_PID = 'p17881390076385x49';
// These notes were written in the spring and remapped by the restore on Aug 31,
// so `created` is genuinely older than the remap stamp -- matching the real
// records. (A stamp EARLIER than `created` would still tie, because
// _syncItemTime takes the max of the two.)
const RESTORE_STAMP = '2026-08-31T01:16:48.000Z';
const rnote = (id, extra={}) => Object.assign(
  { id, label:id, body:'', projectIds:[], created:'2026-04-02T00:00:00.000Z' }, extra);

test('BUG (unstamped remap): a restored project loses its remapped notes to a stale echo', () => {
  const local = [ rnote('n1', { projectIds:[NEW_PID] }) ];        // remapped, but unstamped
  const staleCloud = [ rnote('n1', { projectIds:[OLD_PID] }) ];   // pre-restore echo
  const merged = mergeById(local, staleCloud);
  assert.deepEqual(merged[0].projectIds, [OLD_PID],
    'demonstrates the orphaning: the tie keeps the dead-id cloud copy');
});

test('FIX: a stamped remap survives the stale echo and stays on the restored project', () => {
  const local = [ rnote('n1', { projectIds:[NEW_PID], updatedAt:RESTORE_STAMP }) ];
  const staleCloud = [ rnote('n1', { projectIds:[OLD_PID] }) ];
  const merged = mergeById(local, staleCloud);
  assert.deepEqual(merged[0].projectIds, [NEW_PID], 'the remap holds');
});

test('FIX: the remap holds for tasks and reminders too, through reconcileSync', () => {
  // restoreProject remaps all three arrays in one loop, so all three need it.
  const born = '2026-04-02T00:00:00.000Z';
  const local = {
    notes:     [ rnote('n1', { projectIds:[NEW_PID], updatedAt:RESTORE_STAMP }) ],
    tasks:     [ { id:'t1', name:'task',  projectId:NEW_PID, projectIds:[NEW_PID], created:born, updatedAt:RESTORE_STAMP } ],
    reminders: [ { id:'r1', text:'rem',   projectId:NEW_PID, projectIds:[NEW_PID], created:born, updatedAt:RESTORE_STAMP } ],
  };
  const staleCloud = {
    notes:     [ rnote('n1', { projectIds:[OLD_PID] }) ],
    tasks:     [ { id:'t1', name:'task',  projectId:OLD_PID, projectIds:[OLD_PID], created:born } ],
    reminders: [ { id:'r1', text:'rem',   projectId:OLD_PID, projectIds:[OLD_PID], created:born } ],
  };
  const out = reconcileSync(local, staleCloud);
  assert.deepEqual(out.notes[0].projectIds,     [NEW_PID], 'note remap survives');
  assert.deepEqual(out.tasks[0].projectIds,     [NEW_PID], 'task remap survives');
  assert.deepEqual(out.reminders[0].projectIds, [NEW_PID], 'reminder remap survives');
});

// Completed tasks stay on the day banner (2026-09-23). state.bannerDone rides
// SYNC_UNION_ARRAYS: the entry id IS the completed task's id, which the
// completion already put in the LIVE tombstone map -- so it must union across
// devices and must NOT be dropped by that tombstone.
test('bannerDone: completions on two devices both survive, live tombstone does not drop them', () => {
  const tomb = { tA: '2026-09-23T14:00:00.000Z', tB: '2026-09-23T15:00:00.000Z' };
  const local = { _tombstones: tomb, bannerDone: [{ id: 'tA', day: '2026-09-23', startMin: 540, durMin: 60 }] };
  const cloud = { _tombstones: tomb, bannerDone: [{ id: 'tB', day: '2026-09-23', startMin: 660, durMin: 30 }] };
  const out = reconcileSync(local, cloud);
  assert.deepEqual(out.bannerDone.map(e => e.id).sort(), ['tA', 'tB']);
});

// Completed workouts were saved with no id (2026-12-27), so mergeById dropped
// every one and each sync emptied the list. This runs the REAL
// completeWorkout() from legacy.js, so removing the id there fails the test.
test('completedWorkouts: records made by completeWorkout() survive a sync, from both devices', () => {
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const fn = src.match(/^function completeWorkout\([\s\S]*?^\}/m);
  assert.ok(fn, 'completeWorkout() found in legacy.js');
  const helpers = ['_woLocalDayKey', '_woStamp', '_woWorkoutStart', '_woAddCompleted'].map(n => src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm'))[0]).join('\n');
  const device = () => {
    const state = { completedWorkouts: [], workoutLifetimeCount: 75, workoutTracks: {} };
    const complete = new Function('state', 'WO_DAYS', 'WO_ACTIVE_DAY', 'WO_TRACKS', 'save', 'alert', 'updateCompletedWorkoutsCounter', '_woHistoryCapture', '_woHistoryTouch',
      helpers + '\n' + fn[0] + ';return completeWorkout;')(
      state, [{ label: 'Monday' }], 0, { primary: { name: 'Primary', program: [{ day: 'A', name: 'Test' }] } },
      () => {}, () => {}, () => {}, () => {}, () => {});
    return { state, complete };
  };
  const phone = device(), mac = device();
  phone.complete('lift', 0);
  phone.complete('recovery', 0);
  mac.complete('lift', 0);
  assert.equal(phone.state.workoutLifetimeCount, 77, 'counter still goes up by one each time');
  const once = reconcileSync(phone.state, mac.state);
  assert.equal(once.completedWorkouts.length, 3, 'all three kept');
  const again = reconcileSync(once, mac.state);
  assert.equal(again.completedWorkouts.length, 3, 'a second sync neither drops nor doubles them');
});

// Step 7b. The clock is faked: an evening in New York is already the next day in
// UTC. Runs in a child process because the time zone has to be set at start.
test('completeWorkout(): start, end, local day, and unticking never counts', () => {
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const code = ['_woLocalDayKey', '_woStamp', '_woWorkoutStart', '_woAddCompleted', 'completeWorkout']
    .map(n => src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm'))[0]).join('\n');
  const script = `
    const Real = Date; let now = Real.parse('2026-01-06T01:30:00Z');   // Jan 5, 8:30 PM in New York
    globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(now); } static now() { return now; } };
    const state = { completedWorkouts: [], workoutLifetimeCount: 0, workoutTracks: {}, workoutLog: {} };
    const WO_DAYS = [{ label: 'Monday' }], WO_ACTIVE_DAY = 0, WO_TRACKS = { primary: { name: 'P', program: [{ day: 'A', name: 'T' }] } };
    const save = () => {}, alert = save, updateCompletedWorkoutsCounter = save, _woHistoryCapture = save, _woHistoryTouch = save;
    ${code}
    const set = t => ({ w: '', r: '', t });
    completeWorkout('lift', 0);                                    // no Done taps
    state.completedWorkouts[0].end = '2026-01-05T17:00:00-05:00';  // an earlier workout today
    state.workoutLog = {
      a: { cur: [set('2026-01-05T19:50:00-05:00'), set('2026-01-05T19:40:00-05:00')] },
      b: { cur: [set('2026-01-04T19:00:00-05:00'), set('2026-01-05T16:00:00-05:00'), { w: '1', r: '1' }] },
      incline_walk_a: { minutes: '15' } };
    const box = { checked: true };
    completeWorkout('lift', 0, box);
    box.checked = false; completeWorkout('lift', 0, box);          // untick
    completeWorkout('recovery', 0);
    console.log(JSON.stringify({ r: state.completedWorkouts, n: state.workoutLifetimeCount, locked: box.disabled }));`;
  const { r, n, locked } = JSON.parse(execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' }));
  assert.equal(r.length, 3); assert.equal(n, 3); assert.equal(locked, true);
  assert.ok(!('start' in r[0]), 'no Done taps: no start');
  assert.equal(r[1].start, '2026-01-05T19:40:00-05:00', 'earliest set since the workout before it');
  assert.equal(r[1].end, '2026-01-05T20:30:00-05:00');
  assert.ok(!('end' in r[2]) && !('start' in r[2]), 'recovery days have no times yet');
  assert.deepEqual(r.map(x => x.date), ['2026-01-05', '2026-01-05', '2026-01-05'], 'local day, not UTC');
});

// Moving an item between arrays (2026-09-23, "check centerpost"). The merge
// unions by id with no notion of LOCATION, so a move that reuses the id is
// restored at its old location by any stale pre-move copy: one item, two
// places, one id. editTaskProject now moves under a NEW id and tombstones the
// old one; a stale copy then has nothing left to bring back.
const PRE_MOVE = {
  tasks:    [ { id:'tl1', name:'check centerpost', due:'2026-09-23', timeEst:'30', projectIds:['p1'] } ],
  projects: [ { id:'p1', name:'Centerpost', subtasks:[] } ],
};
test('BUG (id-reusing move): a stale pre-move copy duplicates the moved item', () => {
  const local = {
    tasks:    [],
    projects: [ { id:'p1', name:'Centerpost', subtasks:[ { id:'tl1', name:'check centerpost', due:'2026-09-23', timeEst:'30' } ] } ],
  };
  const out = reconcileSync(local, JSON.parse(JSON.stringify(PRE_MOVE)));
  assert.equal(out.tasks.length, 1, 'the old task-list copy comes back');
  assert.equal(out.projects[0].subtasks.length, 1, 'alongside the moved copy');
  assert.equal(out.tasks[0].id, out.projects[0].subtasks[0].id, 'under the SAME id');
});
test('FIX (new id + tombstone): the moved item exists once, only at its new location', () => {
  const local = {
    tasks:    [],
    projects: [ { id:'p1', name:'Centerpost', subtasks:[ { id:'st9', name:'check centerpost', due:'2026-09-23', timeEst:'30', time:'07:00',
                  recurrence:{freq:'daily',interval:1}, updatedAt:'2026-09-23T20:00:00.000Z' } ] } ],
    tlBlocks: [ { id:'tlb1', linkedId:'st9', linkedType:'subtask', projectId:'p1', updatedAt:'2026-09-23T20:00:00.000Z' } ],
    _tombstones: { tl1: '2026-09-23T20:00:00.000Z' },
  };
  const stale = Object.assign(JSON.parse(JSON.stringify(PRE_MOVE)), {
    tlBlocks: [ { id:'tlb1', linkedId:'tl1', linkedType:'task', projectId:'' } ],
  });
  for (const out of [reconcileSync(local, stale), reconcileSync(stale, local)]) {
    assert.deepEqual(out.tasks, [], 'no ghost in the task list');
    assert.deepEqual(out.projects[0].subtasks.map(s => s.id), ['st9']);
    assert.equal(out.projects[0].subtasks[0].time, '07:00', 'start time carried');
    assert.equal(out.tlBlocks[0].linkedId, 'st9', 'stamped relink beats the stale block');
  }
});

// ── Missed-repeat sweep on two devices merges to ONE copy (2026-12-05) ──────
// legacy.js _sweepMissedRepeats replaces a missed repeat with
// _missedRepeatCopy (new id derived from old id + new date) and tombstones the
// old id. Two devices that both sweep the same item, before either has seen
// the other's write, must reconcile to exactly one copy and no old item.
{
  const { _missedRepeatCopy } = require('../public/recurrence-engine.js');
  // Same steps as the sweep, minus save/render.
  function sweepLikeLegacy(st, today, when){
    const tomb = Object.assign({}, st._tombstones || {});
    const tasks = st.tasks.map(t => {
      const c = _missedRepeatCopy(t, 'tk', today);
      if (!c) return t;
      tomb[t.id] = when;
      return c;
    });
    const projects = st.projects.map(p => Object.assign({}, p, { subtasks: p.subtasks.map(s => {
      const c = _missedRepeatCopy(s, 'st', today);
      if (!c) return s;
      tomb[s.id] = when;
      return c;
    }) }));
    return Object.assign({}, st, { tasks, projects, _tombstones: tomb });
  }
  const start = () => ({
    tasks: [
      { id: 'tkOLD', name: 'Check HSE Schedule', due: '2026-12-03', recurrence: { freq: 'weekly', interval: 1 }, done: false },
      { id: 'tkPLAIN', name: 'one-off', due: '2026-12-01', done: false },
    ],
    projects: [{ id: 'p1', name: 'P', subtasks: [
      { id: 'stOLD', name: 'daily', due: '2026-12-02', recurrence: { freq: 'daily', interval: 1 }, done: false },
    ] }],
    _tombstones: {},
  });

  test('two clients sweeping the same missed repeat merge to one copy', () => {
    const A = sweepLikeLegacy(start(), '2026-12-05', '2026-12-05T13:00:00.000Z');
    const B = sweepLikeLegacy(start(), '2026-12-05', '2026-12-05T13:00:07.000Z');
    for (const merged of [reconcileSync(A, B), reconcileSync(B, A)]) {
      const hse = merged.tasks.filter(t => t.name === 'Check HSE Schedule');
      assert.equal(hse.length, 1, 'exactly one copy');
      assert.equal(hse[0].due, '2026-12-10');
      assert.ok(!merged.tasks.some(t => t.id === 'tkOLD'), 'old item gone');
      assert.ok(merged._tombstones.tkOLD, 'old id tombstoned');
      assert.ok(merged.tasks.some(t => t.id === 'tkPLAIN' && t.due === '2026-12-01'), 'non-repeating task unchanged');
      const subs = merged.projects[0].subtasks;
      assert.equal(subs.length, 1, 'exactly one subtask copy');
      assert.equal(subs[0].due, '2026-12-05');
      assert.ok(merged._tombstones.stOLD);
    }
  });

  test('a stale client that has not swept cannot bring the old item back', () => {
    const A = sweepLikeLegacy(start(), '2026-12-05', '2026-12-05T13:00:00.000Z');
    const stale = start();
    const merged = reconcileSync(stale, A);
    assert.equal(merged.tasks.filter(t => t.name === 'Check HSE Schedule').length, 1);
    assert.ok(!merged.tasks.some(t => t.id === 'tkOLD'));
    assert.equal(merged.projects[0].subtasks.length, 1);
  });

  test('a swept copy completed on one device is not re-created by the other sweeping later', () => {
    const A = sweepLikeLegacy(start(), '2026-12-05', '2026-12-05T13:00:00.000Z');
    const copyId = A.tasks.find(t => t.name === 'Check HSE Schedule').id;
    // A completes the copy: removed + tombstoned.
    A.tasks = A.tasks.filter(t => t.id !== copyId);
    A._tombstones[copyId] = '2026-12-05T14:00:00.000Z';
    // B was offline, sweeps the old item later and makes the same id.
    const B = sweepLikeLegacy(start(), '2026-12-05', '2026-12-05T15:00:00.000Z');
    const merged = reconcileSync(B, A);
    assert.ok(!merged.tasks.some(t => t.name === 'Check HSE Schedule'), 'completed copy stays completed');
  });
}

// ── Stale-device rule (docs/plans/tombstone-pruning.md, Phase 1, step 1) ────
// Once tombstones are pruned after 90 days, a device that was offline longer
// than that still holds items whose deletion it never heard of. The synced
// _tombstoneFloor + this device's lastSyncedAt mark it STALE, and its
// local-only items are returned in _parked instead of rejoining the arrays.
{
  const SM = require('../public/sync-merge.js');
  const { isStaleForFloor, mergeTombstoneFloor, TOMBSTONE_STALE_MARGIN_MS } = SM;
  const DAY = 24*60*60*1000;
  const BASE = Date.parse('2026-01-01T00:00:00.000Z');
  const day = n => new Date(BASE + n*DAY).toISOString();
  const tk = (id, extra={}) => Object.assign({ id, name: id }, extra);

  test('stale rule 1: without opts the result is unchanged (no _parked, no floor key)', () => {
    const local = { tasks: [tk('A'), tk('LOCALONLY')], _tombstones: {} };
    const cloud = { tasks: [tk('A')], _tombstones: {} };
    const out = reconcileSync(local, cloud);
    assert.deepEqual(out.tasks.map(t => t.id), ['A','LOCALONLY']);
    assert.ok(!('_parked' in out));
    assert.ok(!('_tombstoneFloor' in out));
    // A floor in the cloud but no opts: old callers keep today's behaviour,
    // and the floor is carried forward, never lost.
    const out2 = reconcileSync(local, Object.assign({}, cloud, { _tombstoneFloor: day(5) }));
    assert.deepEqual(out2.tasks.map(t => t.id), ['A','LOCALONLY']);
    assert.equal(out2._tombstoneFloor, day(5));
    assert.ok(!('_parked' in out2));
  });

  test('stale rule 2: no floor means never stale, whatever the last-sync time', () => {
    const local = { tasks: [tk('A'), tk('NEW')] };
    const cloud = { tasks: [tk('A')] };
    for (const last of [undefined, 0, Date.parse(day(0)), day(-400)]) {
      const out = reconcileSync(local, cloud, { lastSyncedAt: last });
      assert.deepEqual(out.tasks.map(t => t.id), ['A','NEW']);
      assert.deepEqual(out._parked, []);
    }
  });

  test('stale rule 3: device offline past the window does not resurrect X (the plan\'s failure case)', () => {
    // Day 0: iPad syncs, goes offline holding X. Day 5: X deleted on the Mac.
    // Day 95: tombstone pruned, floor = day 5. Day 100: iPad returns.
    const ipad = { tasks: [tk('KEEP'), tk('X')], _tombstones: {} };
    const ipadBefore = JSON.stringify(ipad);
    const cloud = { tasks: [tk('KEEP')], _tombstones: {}, _tombstoneFloor: day(5) };
    const out = reconcileSync(ipad, cloud, { lastSyncedAt: Date.parse(day(0)) });
    assert.deepEqual(out.tasks.map(t => t.id), ['KEEP'], 'X stays deleted');
    assert.deepEqual(out._parked.map(p => [p.kind, p.item.id]), [['tasks','X']]);
    assert.equal(out._tombstoneFloor, day(5));
    assert.equal(JSON.stringify(ipad), ipadBefore, 'inputs are never mutated');
    // The iPad saves the reconciled copy; the Mac merges it. Still no X.
    const ipadAfter = Object.assign({}, ipad, out);
    delete ipadAfter._parked;
    const mac = reconcileSync(cloud, ipadAfter);
    assert.ok(!mac.tasks.some(t => t.id === 'X'));
  });

  test('stale rule 4: an item typed offline on the stale device is set aside, not lost', () => {
    const ipad = { tasks: [tk('KEEP'), tk('X'), tk('Y', { created: day(98) })], notes: [{ id: 'N1', text: 'offline note' }] };
    const cloud = { tasks: [tk('KEEP')], notes: [], _tombstoneFloor: day(5) };
    const out = reconcileSync(ipad, cloud, { lastSyncedAt: day(0) });
    assert.deepEqual(out.tasks.map(t => t.id), ['KEEP']);
    const parked = out._parked.map(p => p.kind + ':' + p.item.id).sort();
    assert.deepEqual(parked, ['notes:N1','tasks:X','tasks:Y']);
    assert.equal(out._parked.find(p => p.item.id === 'Y').item.created, day(98), 'whole item is kept for restore');
  });

  test('stale rule 5: items in both copies still merge normally on a stale device (newest edit wins)', () => {
    const ipad = { tasks: [tk('A', { name: 'offline edit', updatedAt: day(99) })] };
    const cloud = { tasks: [tk('A', { name: 'old', updatedAt: day(2) }), tk('B')], _tombstoneFloor: day(5) };
    const out = reconcileSync(ipad, cloud, { lastSyncedAt: day(0) });
    assert.deepEqual(out.tasks.map(t => [t.id, t.name]), [['A','offline edit'],['B','B']]);
    assert.deepEqual(out._parked, []);
  });

  test('stale rule 6: last sync within the 7-day margin after the floor is still stale', () => {
    assert.equal(TOMBSTONE_STALE_MARGIN_MS, 7*DAY);
    assert.equal(isStaleForFloor(day(10), day(5)), true);
    assert.equal(isStaleForFloor(Date.parse(day(5)) + 7*DAY - 1, day(5)), true);
    const out = reconcileSync({ tasks: [tk('X')] }, { tasks: [], _tombstoneFloor: day(5) }, { lastSyncedAt: day(10) });
    assert.deepEqual(out.tasks, []);
    assert.deepEqual(out._parked.map(p => p.item.id), ['X']);
  });

  test('stale rule 7: last sync more than 7 days after the floor is not stale, local-only items kept', () => {
    assert.equal(isStaleForFloor(Date.parse(day(5)) + 7*DAY, day(5)), false);
    assert.equal(isStaleForFloor(day(13), day(5)), false);
    const out = reconcileSync({ tasks: [tk('A'), tk('NEW')] }, { tasks: [tk('A')], _tombstoneFloor: day(5) }, { lastSyncedAt: day(13) });
    assert.deepEqual(out.tasks.map(t => t.id), ['A','NEW']);
    assert.deepEqual(out._parked, []);
  });

  test('stale rule 8: a missing last-sync time with a floor present is stale', () => {
    assert.equal(isStaleForFloor(undefined, day(5)), true);
    assert.equal(isStaleForFloor(null, day(5)), true);
    assert.equal(isStaleForFloor('not a date', day(5)), true);
    const out = reconcileSync({ reminders: [{ id: 'R' }] }, { reminders: [], _tombstoneFloor: day(5) }, {});
    assert.deepEqual(out.reminders, []);
    assert.deepEqual(out._parked.map(p => [p.kind, p.item.id]), [['reminders','R']]);
  });

  test('stale rule 9: a subtask deleted elsewhere, inside a project both copies have, is set aside', () => {
    const ipad = { projects: [{ id: 'P', name: 'Proj', subtasks: [{ id: 's1' }, { id: 's2' }, { id: 'sGone' }] }] };
    const cloud = { projects: [{ id: 'P', name: 'Proj', subtasks: [{ id: 's1' }, { id: 's2' }] }], _tombstoneFloor: day(5) };
    const out = reconcileSync(ipad, cloud, { lastSyncedAt: day(0) });
    assert.deepEqual(out.projects[0].subtasks.map(s => s.id), ['s1','s2']);
    assert.deepEqual(out._parked, [{ kind: 'subtasks', projectId: 'P', item: { id: 'sGone' } }]);
    assert.equal(ipad.projects[0].subtasks.length, 3, 'input project not mutated');
  });

  test('stale rule 10: a whole project only on the stale device is set aside with its subtasks', () => {
    const ipad = { projects: [{ id: 'P', subtasks: [] }, { id: 'OLDP', subtasks: [{ id: 'o1' }, { id: 'o2' }] }] };
    const cloud = { projects: [{ id: 'P', subtasks: [] }], _tombstoneFloor: day(5) };
    const out = reconcileSync(ipad, cloud, { lastSyncedAt: day(0) });
    assert.deepEqual(out.projects.map(p => p.id), ['P']);
    assert.equal(out._parked.length, 1);
    assert.equal(out._parked[0].kind, 'projects');
    assert.deepEqual(out._parked[0].item.subtasks.map(s => s.id), ['o1','o2']);
    // A local-only item that is tombstoned is a deletion, not a park.
    const out2 = reconcileSync(Object.assign({}, ipad, { _tombstones: { OLDP: day(90) } }), cloud, { lastSyncedAt: day(0) });
    assert.deepEqual(out2._parked, []);
  });

  test('stale rule 11: the floor merge keeps the later value and a missing one never erases it', () => {
    assert.equal(mergeTombstoneFloor(day(5), day(9)), day(9));
    assert.equal(mergeTombstoneFloor(day(9), day(5)), day(9));
    assert.equal(mergeTombstoneFloor(undefined, day(5)), day(5));
    assert.equal(mergeTombstoneFloor(day(5), undefined), day(5));
    assert.equal(mergeTombstoneFloor(day(5), 'garbage'), day(5));
    assert.equal(mergeTombstoneFloor(undefined, undefined), undefined);
    assert.equal(reconcileSync({ _tombstoneFloor: day(9) }, { _tombstoneFloor: day(5) })._tombstoneFloor, day(9));
    assert.equal(reconcileSync({}, { _tombstoneFloor: day(5) })._tombstoneFloor, day(5));
    assert.equal(reconcileSync({ _tombstoneFloor: day(5) }, {})._tombstoneFloor, day(5));
  });
}

// ── Tombstone pruning + device gate (docs/plans/tombstone-pruning.md, step 5) ─
// Tombstones older than 90 days (by SERVER time) are dropped from the merged
// map and _tombstoneFloor is raised to the cutoff — but only when every device
// runs sv >= 2, or is an sv-less install idle for more than 14 days.
{
  const SM = require('../public/sync-merge.js');
  const { pruneAllowed, pruneTombstones, TOMBSTONE_MAX_AGE_MS, DEVICE_IGNORE_STALE_DAYS } = SM;
  const DAY = 24*60*60*1000;
  const BASE = Date.parse('2026-01-01T00:00:00.000Z');
  const ms = n => BASE + n*DAY;
  const day = n => new Date(ms(n)).toISOString();
  const tk = id => ({ id, name: id });
  const newFleet = n => ({ dMac: { n: 'Mac · Chrome', t: ms(n), sv: 2 } });

  test('prune 1: without serverNow nothing is pruned', () => {
    const doc = { tasks: [], _tombstones: { OLD: day(0) }, _devices: newFleet(200) };
    assert.ok(reconcileSync(doc, doc)._tombstones.OLD);
    const out = reconcileSync(doc, doc, { lastSyncedAt: ms(200) });
    assert.ok(out._tombstones.OLD);
    assert.ok(!('_tombstoneFloor' in out));
  });

  test('prune 2: a device without sv seen 3 days ago blocks pruning', () => {
    const devices = Object.assign(newFleet(100), { dWin: { n: 'Windows · Chrome', t: ms(97) } });
    const doc = { _tombstones: { OLD: day(0) }, _devices: devices };
    const out = reconcileSync(doc, doc, { lastSyncedAt: ms(100), serverNow: ms(100) });
    assert.ok(out._tombstones.OLD, 'old build still in use: tombstone kept');
    assert.ok(!('_tombstoneFloor' in out));
  });

  test('prune 3: all devices on sv 2 — 91-day-old dropped, 89-day-old kept, floor = cutoff', () => {
    assert.equal(TOMBSTONE_MAX_AGE_MS, 90*DAY);
    const doc = { _tombstones: { OLD91: day(9), NEW89: day(11) }, _devices: newFleet(100) };
    const out = reconcileSync(doc, doc, { lastSyncedAt: ms(100), serverNow: ms(100) });
    assert.deepEqual(Object.keys(out._tombstones), ['NEW89']);
    assert.equal(out._tombstoneFloor, day(10));
  });

  test('prune 4: an old tombstone held only by the local copy does not come back', () => {
    const local = { _tombstones: { OLD: day(0), KEEP: day(95) }, _devices: newFleet(100) };
    const cloud = { _tombstones: { KEEP: day(95) }, _devices: newFleet(100) };
    const out = reconcileSync(local, cloud, { lastSyncedAt: ms(99), serverNow: ms(100) });
    assert.deepEqual(Object.keys(out._tombstones), ['KEEP']);
  });

  test('prune 5: delete on A day 5, prune day 96, stale B returns day 100 — X stays gone', () => {
    const fleet = { dA: { n: 'Mac · Chrome', t: ms(96), sv: 2 }, dB: { n: 'iPad app', t: ms(0), sv: 2 } };
    // Day 5: A deletes X. Day 96: A merges against its own cloud copy and prunes.
    const A = { tasks: [tk('KEEP')], _tombstones: { X: day(5) }, _devices: fleet };
    const pruned = reconcileSync(A, A, { lastSyncedAt: ms(95), serverNow: ms(96) });
    assert.ok(!pruned._tombstones.X, 'tombstone for X is gone');
    assert.equal(pruned._tombstoneFloor, day(6));
    const cloud96 = Object.assign({}, A, pruned); delete cloud96._parked;
    // Day 100: B, last synced day 0, still holds X.
    const B = { tasks: [tk('KEEP'), tk('X')], _tombstones: {}, _devices: { dB: fleet.dB } };
    // Without the stale rule this is the resurrection the plan describes:
    assert.ok(reconcileSync(B, cloud96).tasks.some(t => t.id === 'X'), 'proves the bug without opts');
    const out = reconcileSync(B, cloud96, { lastSyncedAt: ms(0), serverNow: ms(100) });
    assert.deepEqual(out.tasks.map(t => t.id), ['KEEP']);
    assert.deepEqual(out._parked.map(p => [p.kind, p.item.id]), [['tasks','X']]);
    // A merges B's write: still no X.
    const bWrite = Object.assign({}, B, out); delete bWrite._parked;
    assert.ok(!reconcileSync(cloud96, bWrite, { lastSyncedAt: ms(100), serverNow: ms(101) }).tasks.some(t => t.id === 'X'));
  });

  test('prune 6: the pruned result round-trips unchanged through an up-to-date device', () => {
    const doc = { tasks: [tk('A'), tk('B')], _tombstones: { OLD: day(0), C: day(95) }, _devices: newFleet(100) };
    const first = reconcileSync(doc, doc, { lastSyncedAt: ms(100), serverNow: ms(100) });
    const cloud = Object.assign({}, doc, first); delete cloud._parked;
    const second = reconcileSync(cloud, cloud, { lastSyncedAt: ms(100), serverNow: ms(100) });
    assert.deepEqual(second.tasks, first.tasks);
    assert.deepEqual(second._tombstones, first._tombstones);
    assert.equal(second._tombstoneFloor, first._tombstoneFloor);
    assert.deepEqual(second._parked, []);
  });

  test('prune 7: a tombstone dated in the future (or unreadable) is kept', () => {
    const r = pruneTombstones({ FUT: day(500), BAD: 'not a date', OLD: day(0) }, ms(10));
    assert.deepEqual(Object.keys(r.tomb).sort(), ['BAD','FUT']);
    assert.equal(r.pruned, 1);
  });

  test('gate 1: an sv-less ghost idle more than 14 days is ignored, pruning goes ahead', () => {
    assert.equal(DEVICE_IGNORE_STALE_DAYS, 14);
    const devices = Object.assign(newFleet(100), {
      g1: { n: 'iPhone app', t: ms(100 - 41) }, g2: { n: 'Mac · Chrome', t: ms(100 - 15) } });
    assert.equal(pruneAllowed(devices, ms(100)), true);
    const doc = { _tombstones: { OLD: day(0) }, _devices: devices };
    assert.ok(!reconcileSync(doc, doc, { lastSyncedAt: ms(100), serverNow: ms(100) })._tombstones.OLD);
  });

  test('gate 2: an sv-less entry seen within 14 days blocks', () => {
    assert.equal(pruneAllowed(Object.assign(newFleet(100), { w: { n: 'Windows · Chrome', t: ms(97) } }), ms(100)), false);
    assert.equal(pruneAllowed(Object.assign(newFleet(100), { w: { t: ms(86) } }), ms(100)), false, 'exactly 14 days still blocks');
  });

  test('gate 3: sv 2 never blocks however old; an empty or missing fleet blocks', () => {
    assert.equal(pruneAllowed({ d: { t: ms(-1000), sv: 2 } }, ms(100)), true);
    assert.equal(pruneAllowed({}, ms(100)), false);
    assert.equal(pruneAllowed(undefined, ms(100)), false);
    assert.equal(pruneAllowed(newFleet(100), undefined), false);
  });

  test('prune 8: an item whose tombstone is past the window is still removed in the pruning merge', () => {
    const local = { tasks: [tk('KEEP'), tk('X')], _tombstones: {}, _devices: newFleet(100) };
    const cloud = { tasks: [tk('KEEP')], _tombstones: { X: day(5) }, _devices: newFleet(100) };
    const out = reconcileSync(local, cloud, { lastSyncedAt: ms(99), serverNow: ms(100) });
    assert.deepEqual(out.tasks.map(t => t.id), ['KEEP'], 'X dropped by the full map first');
    assert.ok(!out._tombstones.X, 'then its tombstone is pruned');
    assert.equal(out._tombstoneFloor, day(10));
  });
}

// ── Workout log merge (docs/plans/workout-tool.md, step 3a) ──────────────
// All numbers are made up.
{
  const D1 = '2026-01-05', D2 = '2026-01-07', D3 = '2026-01-09';
  const s = (w, r, u) => (u ? { w, r, u } : { w, r });
  const blank = () => ({ w: '', r: '' });
  const wr = sets => (sets || []).map(x => [x.w, x.r].join('/'));
  const merge = (a, b) => reconcileSync(a, b).workoutLog;
  const st = (ex, at = 1) => ({ _updatedAt: at, workoutLog: { squat: ex } });
  // Every rule must give the same answer whichever device does the merging.
  const both = (a, b, check) => { check(merge(a, b).squat); check(merge(b, a).squat); };

  test('workout 1: sets logged on two devices the same day are both kept', () => {
    both(st({ cur: [s('100', '10', 10), blank(), blank()], curDate: D1 }),
         st({ cur: [blank(), s('110', '8', 20), blank()], curDate: D1 }),
         e => { assert.deepEqual(wr(e.cur), ['100/10', '110/8', '/']); assert.equal(e.curDate, D1); });
  });

  test('workout 2: a corrected number wins, even inside an older saved state', () => {
    both(st({ cur: [s('105', '10', 50), blank(), blank()], curDate: D1 }, 1),
         st({ cur: [s('100', '10', 10), blank(), blank()], curDate: D1 }, 99),
         e => assert.deepEqual(wr(e.cur), ['105/10', '/', '/']));
  });

  test('workout 3: a set cleared on purpose stays cleared', () => {
    both(st({ cur: [s('', '', 50), blank(), blank()], curDate: D1, prev: [s('90', '10')], prevDate: '2026-01-02' }),
         st({ cur: [s('100', '10', 10), blank(), blank()], curDate: D1, prev: [s('90', '10')], prevDate: '2026-01-02' }),
         e => { assert.deepEqual(wr(e.cur), ['/', '/', '/']); assert.deepEqual(wr(e.prev), ['90/10']); });
  });

  test('workout 4: one device rolled over to a new day, the other did not', () => {
    both(st({ cur: [blank(), blank(), blank()], prev: [s('100', '10', 10)], prevDate: D2 }),
         st({ cur: [s('100', '10', 10), blank(), blank()], curDate: D2, prev: [s('90', '10', 5)], prevDate: D1 }),
         e => { assert.equal(e.curDate, D2); assert.equal(e.prevDate, D1); assert.deepEqual(wr(e.prev), ['90/10']); });
  });

  test('workout 5: different days on each device keep the two newest, in order', () => {
    both(st({ cur: [s('100', '10', 10)], curDate: D1 }),
         st({ cur: [s('120', '6', 30)], curDate: D3, prev: [s('110', '8', 20)], prevDate: D2 }),
         e => { assert.equal(e.curDate, D3); assert.equal(e.prevDate, D2); assert.equal(e.cur.length, 3); });
  });

  test('workout 6: an old build saves no stamps — filled beats blank, then the newer save wins', () => {
    both(st({ cur: [s('100', '10'), blank(), blank()], curDate: D1 }, 1),
         st({ cur: [blank(), blank(), blank()], curDate: undefined }, 99),
         e => assert.deepEqual(wr(e.cur), ['100/10', '/', '/']));
    both(st({ cur: [s('100', '10')], curDate: D1 }, 1),
         st({ cur: [s('105', '10')], curDate: D1 }, 99),
         e => assert.deepEqual(wr(e.cur), ['105/10', '/', '/']));
  });

  test('workout 7: an undated older session is kept as the oldest', () => {
    both(st({ cur: [blank(), blank(), blank()], prev: [s('80', '10')], weight: '80', reps: '10', sets: '1' }),
         st({ cur: [s('100', '10', 10)], curDate: D1 }),
         e => { assert.equal(e.curDate, D1); assert.deepEqual(wr(e.prev), ['80/10']); assert.equal(e.prevDate, undefined); assert.equal(e.weight, '80'); });
  });

  test('workout 8: an exercise on only one device is kept, and other set fields travel along', () => {
    const t = '2026-01-05T17:30:00-05:00';
    const out = merge({ workoutLog: { row: { cur: [{ w: '50', r: '10', u: 5, t }], curDate: D1 } } },
                      { workoutLog: { row: { cur: [blank()], curDate: D1 }, press: { cur: [s('60', '8', 5)], curDate: D1 } } });
    assert.deepEqual(Object.keys(out).sort(), ['press', 'row']);
    assert.equal(out.row.cur[0].t, t);
  });

  test('workout 9: the incline walk keeps its newer entry and gains no set rows', () => {
    both(st({ minutes: '15', incline: '10', u: 50 }), st({ minutes: '12', incline: '8', u: 10 }, 99),
         e => assert.deepEqual(e, { minutes: '15', incline: '10', u: 50 }));
  });

  test('workout 10: merging again changes nothing, inputs are untouched, no log adds no key', () => {
    const a = st({ cur: [s('100', '10', 10), blank(), blank()], curDate: D2, prev: [s('90', '10')], prevDate: D1 });
    const b = st({ cur: [blank(), s('110', '8', 20)], curDate: D2 });
    const before = JSON.stringify([a, b]);
    const once = merge(a, b);
    assert.equal(JSON.stringify([a, b]), before);
    assert.deepEqual(merge({ workoutLog: once }, b), once);
    assert.deepEqual(merge({ workoutLog: once }, { workoutLog: once }), once);
    assert.ok(!('workoutLog' in reconcileSync({}, {})));
  });

  // Added sets (docs/plans/fitness-dashboard.md, step 5).
  const adds = (a, b) => reconcileSync({ workoutAdds: a }, { workoutAdds: b }).workoutAdds;
  const bothAdds = (a, b, want) => { assert.deepEqual(adds(a, b), want); assert.deepEqual(adds(b, a), want); };
  const K = D1 + '|squat', K2 = D2 + '|row';

  test('added sets 1: adds made on two devices are both kept', () => {
    bothAdds({ [K]: { n: 1, u: 10 } }, { [K2]: { n: 3, u: 20 } }, { [K]: { n: 1, u: 10 }, [K2]: { n: 3, u: 20 } });
    bothAdds({ [K]: { n: 1, u: 10 } }, undefined, { [K]: { n: 1, u: 10 } });
  });

  test('added sets 2: the newer tap wins, so a removal is not undone by an older copy', () => {
    bothAdds({ [K]: { n: 0, u: 30 } }, { [K]: { n: 3, u: 10 } }, { [K]: { n: 0, u: 30 } });
    bothAdds({ [K]: { n: 0, u: 30 } }, { [K]: { n: 3, u: 40 } }, { [K]: { n: 3, u: 40 } });
    // A newer save of the whole state does not make an older tap win.
    const out = reconcileSync({ _updatedAt: 99, workoutAdds: { [K]: { n: 3, u: 10 } } }, { _updatedAt: 1, workoutAdds: { [K]: { n: 0, u: 30 } } });
    assert.equal(out.workoutAdds[K].n, 0);
  });

  test('added sets 3: ties and bad entries settle the same way on every device', () => {
    bothAdds({ [K]: { n: 1, u: 10 } }, { [K]: { n: 3, u: 10 } }, { [K]: { n: 3, u: 10 } });
    bothAdds({ [K]: null }, { [K]: { n: 2, u: 1 }, [K2]: 'x' }, { [K]: { n: 2, u: 1 } });
    assert.ok(!('workoutAdds' in reconcileSync({}, {})), 'no adds, no key');
  });

  test('added sets 4: merging again changes nothing, inputs are untouched, the oldest days drop past 200', () => {
    const a = { [K]: { n: 1, u: 10 } }, b = { [K]: { n: 0, u: 20 }, [K2]: { n: 2, u: 5 } };
    const before = JSON.stringify([a, b]), once = adds(a, b);
    assert.equal(JSON.stringify([a, b]), before);
    assert.deepEqual(adds(once, b), once);
    assert.deepEqual(adds(a, once), once);
    const many = {};
    for (let i = 0; i < 205; i++) many[(2000 + i) + '-01-01|squat'] = { n: 1, u: i };
    const kept = Object.keys(adds(many, b));
    assert.equal(kept.length, 200);
    assert.ok(!kept.includes('2000-01-01|squat') && kept.includes('2204-01-01|squat'));
  });

  test('added sets 5: the REAL woSetAdd saves a removal that beats the add, even on a slow clock', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const fn = src.match(/^function woSetAdd\([\s\S]*?^\}/m)[0];
    let saves = 0;
    const tap = (state, now, n) => new Function('state', 'save', 'Date', fn + ';woSetAdd("' + D1 + '","squat",' + n + ');')(state, () => { saves++; }, { now: () => now });
    const phone = {}, mac = {};
    tap(phone, 5000, 3);
    assert.deepEqual(phone.workoutAdds, { [K]: { n: 3, u: 5000 } });
    mac.workoutAdds = adds(mac.workoutAdds, phone.workoutAdds);
    tap(mac, 1000, 0);   // this clock is behind the phone's
    assert.equal(saves, 2);
    assert.equal(adds(phone.workoutAdds, mac.workoutAdds)[K].n, 0);
    assert.equal(adds(mac.workoutAdds, phone.workoutAdds)[K].n, 0);
  });

  // Accepted weights (step 8).
  test('accepted weights: the newer tap wins, a removal holds, ties settle the same way', () => {
    const t = (a, b) => reconcileSync({ workoutTargets: a }, { workoutTargets: b }).workoutTargets;
    const both = (a, b, want) => { assert.deepEqual(t(a, b), want); assert.deepEqual(t(b, a), want); };
    const low = { do: 'lighter', w: 45, u: 10 }, off = { do: '', w: null, u: 30 };
    both({ [K]: low }, { [K2]: { do: 'heavier', w: 60, u: 5 } }, { [K]: low, [K2]: { do: 'heavier', w: 60, u: 5 } });
    both({ [K]: off }, { [K]: low }, { [K]: off });
    both({ [K]: { ...low, u: 40 } }, { [K]: off }, { [K]: { ...low, u: 40 } });
    both({ [K]: low }, { [K]: { ...low, w: 50 } }, { [K]: { ...low, w: 50 } });
    both({ [K]: low }, { [K]: null }, { [K]: low });
    assert.ok(!('workoutTargets' in reconcileSync({}, {})), 'none, no key');
  });

  test('accepted weights: the REAL woSetTarget and woSetAdd save every day with one save', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const fns = ['woSetTarget', 'woSetAdd'].map(n => src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm'))[0]).join('\n');
    let saves = 0;
    const run = (state, now, call) => new Function('state', 'save', 'Date', fns + ';' + call)(state, () => { saves++; }, { now: () => now });
    const s = {}, days = JSON.stringify([D1, D2]);
    run(s, 5000, `woSetTarget(${days},"squat",{do:"lighter",w:45})`);
    assert.deepEqual(s.workoutTargets, { [D1 + '|squat']: { do: 'lighter', w: 45, u: 5000 }, [D2 + '|squat']: { do: 'lighter', w: 45, u: 5000 } });
    run(s, 1000, `woSetTarget(${days},"squat",null)`);   // a clock that runs behind
    assert.deepEqual(s.workoutTargets[D2 + '|squat'], { do: '', w: null, u: 5001 });
    run(s, 5000, `woSetAdd(${days},"squat",3)`);
    assert.deepEqual(Object.values(s.workoutAdds), [{ n: 3, u: 5000 }, { n: 3, u: 5000 }]);
    assert.equal(saves, 3);
  });

  test('workout 11: the REAL logging code stamps sets, and the stamp survives a new day', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const names = ['_woSetHasData', '_woEntry', 'woLogSet', 'woCopyLast', 'woLog'];
    const day = { v: D1 };
    const device = () => {
      const state = { workoutLog: {} };
      const api = new Function('state', 'save', 'toast', '_renderLogBlock', '_woLocalDayKey', '_woHistoryTouch',
        names.map(grab).join('\n') + ';return {' + names.join(',') + '};')(state, () => {}, () => {}, () => '', () => day.v, () => {});
      return { state, ...api };
    };
    const phone = device(), mac = device();
    phone.woLogSet('squat', 0, 'w', '100'); phone.woLogSet('squat', 0, 'r', '10');
    mac.woLogSet('squat', 1, 'w', '110'); mac.woLogSet('squat', 1, 'r', '8');
    const log = merge(phone.state, mac.state);
    assert.deepEqual(wr(log.squat.cur), ['100/10', '110/8', '/']);
    phone.state.workoutLog = log;
    day.v = D2;
    phone.woCopyLast('squat');
    const e = phone.state.workoutLog.squat;
    assert.equal(e.prevDate, D1);
    assert.ok(e.prev[0].u > 0, 'stamp kept in prev');
    assert.ok(e.cur[0].u > 0, '"= last" stamps too');
    phone.woLog('incline_walk_a', 'incline', '10');
    assert.ok(phone.state.workoutLog.incline_walk_a.u > 0);
  });

  test('workout 12: Done saves a time with its zone, clears on a second tap, and both reach the other device', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const names = ['_woSetHasData', '_woStamp', '_woEntry', 'woLogSet', 'woSetDone', 'woCopyLast'];
    const day = { v: D1 }, clock = { v: 1000 };
    const device = () => {
      const state = { workoutLog: {} };
      class FakeDate extends Date { static now() { return clock.v++; } }
      const api = new Function('state', 'save', 'toast', '_renderLogBlock', '_woLocalDayKey', '_woHistoryTouch', 'Date',
        names.map(grab).join('\n') + ';return {' + names.join(',') + '};')(state, () => {}, () => {}, () => '', () => day.v, () => {}, FakeDate);
      return { state, ...api };
    };
    const phone = device(), mac = device();
    phone.woLogSet('squat', 0, 'w', '100');
    phone.woSetDone('squat', 0);
    const set = () => phone.state.workoutLog.squat.cur[0];
    assert.match(set().t, /^2026-01-05T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    assert.equal(set().w, '100', 'numbers untouched');
    mac.state.workoutLog = merge(phone.state, mac.state);
    assert.equal(mac.state.workoutLog.squat.cur[0].t, set().t, 'same time on the other device');
    mac.woSetDone('squat', 0);
    phone.state.workoutLog = merge(phone.state, mac.state);
    assert.ok(!('t' in set()), 'the clear reaches the first device');
    assert.equal(set().w, '100');

    // No numbers at all: still a session, and it rolls over the next day.
    phone.woSetDone('push_up', 1);
    assert.ok(merge(phone.state, {}).push_up.cur[1].t);
    phone.woSetDone('squat', 0);
    const old = set().t;
    day.v = D2;
    phone.woSetDone('squat', 1);
    const today = set2 => phone.state.workoutLog.squat.cur[set2].t;
    const t2 = today(1);
    phone.woCopyLast('squat');
    assert.equal(phone.state.workoutLog.squat.prev[0].t, old, 'time kept in prev');
    assert.equal(today(0), undefined, '"= last" does not copy an old time');
    assert.equal(today(1), t2, '"= last" keeps a time saved today');
    phone._woEntry('push_up');
    assert.ok(phone.state.workoutLog.push_up.prev[1].t);
    assert.deepEqual(phone.state.workoutLog.push_up.cur.map(x => x.t), [undefined, undefined, undefined]);
  });

  test('workout 14: a fourth set logs, syncs, rolls over and copies with "= last"', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const names = ['_woSetHasData', '_woStamp', '_woEntry', '_woRows', '_woFmtDate', '_renderLogBlock', 'woLogSet', 'woSetDone', 'woCopyLast'];
    const day = { v: D1 }, state = { workoutLog: {} };
    const api = new Function('state', 'save', 'toast', 'esc', 'WO_EXERCISES', '_woLocalDayKey', '_woHistoryTouch',
      names.map(grab).join('\n') + ';return {' + names.join(',') + '};')(state, () => {}, () => {}, String, { squat: {}, assisted: { help: true } }, () => day.v, () => {});
    const block = rows => ({ dataset: { top: '8', rows: String(rows) }, innerHTML: '' });
    const btn = b => ({ closest: () => b });
    const rowsIn = html => (html.match(/class="wo-log-row"/g) || []).length;
    assert.deepEqual(['4×6–8', '5×15', '3×8', '2×12–15', '1× 15 min', ''].map(api._woRows), [4, 5, 3, 3, 3, 3]);
    assert.equal(rowsIn(api._renderLogBlock('squat', 8, 4)), 4);
    assert.equal(rowsIn(api._renderLogBlock('squat', 8)), 3, 'blank extra row is not shown in a 3-set slot');

    for (let i = 0; i < 4; i++) { api.woLogSet('squat', i, 'w', '10' + i); api.woLogSet('squat', i, 'r', '8'); }
    api.woSetDone('squat', 3);
    assert.equal(rowsIn(api._renderLogBlock('squat', 8, 3)), 4, 'a logged fourth set is never hidden');
    // An older build only knows three rows.
    const out = merge({ workoutLog: { squat: { cur: [s('50', '5', 1), blank(), blank()], curDate: D1 } } }, state);
    assert.deepEqual(wr(out.squat.cur), ['100/8', '101/8', '102/8', '103/8']);
    assert.ok(out.squat.cur[3].t);

    day.v = D2;
    api.woCopyLast('squat', btn(block(4)));
    assert.deepEqual(wr(state.workoutLog.squat.cur), ['100/8', '101/8', '102/8', '103/8']);
    assert.equal(state.workoutLog.squat.prev.length, 4);

    // Only three sets last time: "= last" leaves today's fourth alone.
    state.workoutLog.squat = { prev: [s('90', '8'), s('90', '8'), s('90', '8')], prevDate: D1 };
    api.woLogSet('squat', 3, 'w', '95');
    api.woCopyLast('squat', btn(block(4)));
    assert.deepEqual(wr(state.workoutLog.squat.cur), ['90/8', '90/8', '90/8', '95/']);

    // "Less help" needs every set the slot calls for.
    state.workoutLog.assisted = { prev: [s('40', '8'), s('40', '8'), s('40', '8')], prevDate: D1 };
    assert.match(api._renderLogBlock('assisted', 8, 3), /all 3 sets last time/);
    assert.doesNotMatch(api._renderLogBlock('assisted', 8, 4), /less help/);
    // Two sets added from Week coach: more rows, and the tip still goes by the plan.
    assert.match(api._renderLogBlock('assisted', 8, 5, 3), /all 3 sets last time/);
    assert.equal(rowsIn(api._renderLogBlock('assisted', 8, 5, 3)), 5);
    // The Added tag sits on the added rows only, and survives the redraw after Done.
    const tagged = html => html.split('class="wo-log-row"').slice(1).flatMap((r, i) => (r.includes('wo-added-tag') ? [i + 1] : []));
    state.workoutLog = {};
    assert.deepEqual(tagged(api._renderLogBlock('squat', 8, 6, 3, 3, 3)), [4, 5, 6]);
    assert.deepEqual(tagged(api._renderLogBlock('squat', 12, 3, 3, 2, 1)), [3], 'a 2-set exercise already shows three rows');
    assert.deepEqual(tagged(api._renderLogBlock('squat', 8, 3, 3, 3, 0)), []);
    assert.deepEqual(tagged(api._renderLogBlock('squat', 8, 3)), []);
    const added = { dataset: { top: '12', rows: '3', plan: '3', first: '2', added: '1' }, innerHTML: '' };
    api.woSetDone('squat', 2, btn(added));
    assert.deepEqual(tagged(added.innerHTML), [3]);
  });

  test('workout 15: cardio numbers are remembered, sync, and are not filed as a workout', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const table = src.match(/^var WO_CARDIO=\{[\s\S]*?^\};/m)[0];
    const names = ['_woCardioLast', '_woCardioVal', '_woCardioStart', '_woCardioDone', '_renderCardioFields', '_renderCardio', 'woLog'];
    const device = () => {
      const state = { workoutLog: {} };
      return { state, ...new Function('state', 'save', 'esc', '_woLocalDayKey', '_woHistoryTouch',
        table + names.map(grab).join('\n') + ';return {WO_CARDIO,' + names.join(',') + '};')(state, () => {}, String, () => D1, () => {}) };
    };
    const values = html => [...html.matchAll(/ value="([^"]*)" oninput/g)].map(m => m[1]);
    const phone = device(), mac = device();
    assert.equal(Object.keys(phone.WO_CARDIO).length, 7);
    assert.equal(phone._woCardioLast(), 'cardio_treadmill');
    assert.deepEqual(values(phone._renderCardioFields('cardio_treadmill')), ['30', '12', '3']);
    phone.woLog('cardio_treadmill', 'min', '35');
    assert.deepEqual(values(phone._renderCardioFields('cardio_treadmill')), ['35', '12', '3'], 'untouched fields keep their start value');
    phone.woLog('cardio_treadmill', 'inc', '');
    assert.deepEqual(values(phone._renderCardioFields('cardio_treadmill')), ['35', '', '3'], 'a cleared field stays cleared');
    phone.woLog('cardio_run', 'mi', '2.5');
    phone.state.workoutLog.cardio_run.u += 1000;
    mac.state.workoutLog = merge(phone.state, mac.state);
    assert.equal(mac._woCardioLast(), 'cardio_run', 'opens on the type used last');
    assert.deepEqual(values(mac._renderCardioFields('cardio_run')), ['', '2.5', '']);
    assert.deepEqual(require('../public/sync-merge.js').workoutHistoryFromLog(mac.state.workoutLog), []);
  });

  test('workout 16: Start and Finish save one cardio workout, on one device or two', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const table = src.match(/^var WO_CARDIO=\{[\s\S]*?^\};/m)[0];
    const names = ['_woLocalDayKey', '_woStamp', '_woCardioVal', '_woCardioStart', '_woCardioDone', '_renderCardioFields', '_woCardioRefresh',
      '_woCardioNumbers', 'woCardioLog', 'woCardioStart', 'woCardioFinish', '_woAddCompleted', 'woLog'];
    const clock = { v: new Date(2026, 0, 6, 9, 0, 0).getTime() };
    class FakeDate extends Date { constructor(...a) { a.length ? super(...a) : super(clock.v); } static now() { return clock.v; } }
    const wait = min => { clock.v += min * 60000; };
    const device = () => {
      const state = { workoutLog: {}, completedWorkouts: [], workoutLifetimeCount: 0 }, toasts = [];
      return { state, toasts, ...new Function('state', 'save', 'esc', 'toast', 'WO_DAYS', 'WO_ACTIVE_DAY', '_woHistoryTouch', '_woHistoryCapture', 'updateCompletedWorkoutsCounter', 'Date',
        table + names.map(grab).join('\n') + ';return {' + names.join(',') + '};')(
        state, () => {}, String, m => toasts.push(m), [{ label: 'Tuesday' }], 0, () => {}, () => {}, () => {}, FakeDate) };
    };
    const sync = (...ds) => { let all = ds[0].state; ds.slice(1).forEach(d => { all = { ...all, ...reconcileSync(all, d.state) }; }); ds.forEach(d => { d.state.workoutLog = structuredClone(all.workoutLog); d.state.completedWorkouts = structuredClone(all.completedWorkouts); }); };
    const T = 'cardio_treadmill', phone = device(), mac = device();

    phone.woCardioStart(T, true);
    const start = phone._woCardioStart(T);
    assert.match(start, /^2026-01-06T09:00:00[+-]\d{2}:\d{2}$/);
    wait(1); sync(phone, mac);
    mac.woCardioStart(T, true);
    assert.equal(mac._woCardioStart(T), start, 'a stale Start button does not clear or move the start');
    wait(30);
    phone.woCardioFinish(T); phone.woCardioFinish(T);
    wait(1); mac.woCardioFinish(T);
    sync(phone, mac);
    assert.equal(phone.state.completedWorkouts.length, 1, 'one record');
    assert.equal(phone.state.workoutLifetimeCount, 1); assert.equal(mac.state.workoutLifetimeCount, 1);
    const r = phone.state.completedWorkouts[0];
    assert.equal(r.start, start); assert.ok(r.end > start); assert.equal(r.date, '2026-01-06');
    assert.deepEqual(r.cardio, { type: T, min: '30', inc: '12', mph: '3' });
    assert.equal(phone._woCardioStart(T), '', 'the finished start does not come back');

    // A correction after Finish reaches the record, here and on the other device.
    wait(1); phone.woCardioLog(T, 'min', '32'); sync(mac, phone);
    assert.equal(mac.state.completedWorkouts.length, 1);
    assert.equal(mac.state.completedWorkouts[0].cardio.min, '32');

    // A second session the same day needs Start, and changes nothing in the first.
    wait(5); phone.woCardioStart(T, true);
    phone.woCardioLog(T, 'min', '10'); wait(10); phone.woCardioFinish(T);
    assert.deepEqual(phone.state.completedWorkouts.map(x => x.cardio.min), ['32', '10']);

    // No minutes: nothing saved. No Start: saved with no start.
    phone.woCardioFinish('cardio_run');
    assert.equal(phone.state.completedWorkouts.length, 2);
    assert.equal(phone.toasts.at(-1), 'Type your minutes first');
    phone.woCardioLog('cardio_run', 'min', '20'); phone.woCardioFinish('cardio_run');
    assert.equal(phone.state.completedWorkouts.length, 3);
    assert.ok(!('start' in phone.state.completedWorkouts[2]));

    // Next day: numbers stay, the form is ready again. A forgotten start expires.
    phone.woCardioStart('cardio_run', true); wait(24 * 60);
    assert.equal(phone._woCardioStart('cardio_run'), '');
    assert.equal(phone._woCardioDone(T), '');
    assert.equal(phone._woCardioVal('cardio_run', ['min']), '20');
  });

  test('workout 17: treadmill intervals suggest a speed after 3 sessions, and Finish uses it up', () => {
    const { workoutIntervals, workoutSessions } = require('../public/sync-merge.js');
    const T = 'cardio_treadmill_intervals';
    const rec = (day, over = {}) => ({ id: 'r' + day, type: 'cardio', date: `2026-01-0${day}`, end: `2026-01-0${day}T12:00:00Z`,
      cardio: { type: T, min: '20', mph: '2', lo: '5', hi: '10', every: '3', ...over } });
    const run = (records, avgs) => workoutIntervals(workoutSessions({ workouts: records }), (avgs || []).map(a => a && { avg: a }));
    const three = [rec(1), rec(3), rec(5)];

    assert.equal(run([]), null);
    assert.equal(run(three.slice(0, 2)).step, 'wait');
    // Heart rates are newest first, as workoutHeart gives them.
    const faster = run(three, [137, 139, 140]);
    assert.deepEqual([faster.step, faster.was, faster.now, faster.next], ['faster', 140, 137, 2.1]);
    assert.deepEqual([run(three, [138, 139, 140]).step, run(three, [138, 139, 140]).next], ['stay', null]);
    assert.deepEqual([run(three).step, run(three).next], ['feel', 2.1]);
    assert.equal(run(three, [137, 139, null]).step, 'feel');
    // Changed settings, or a much shorter session, start the count again.
    assert.equal(run([rec(1), rec(3), rec(5, { mph: '2.1' })]).n, 1);
    assert.equal(run([rec(1), rec(3, { min: '10' }), rec(5)]).n, 1);
    assert.equal(run([rec(1, { min: '24' }), rec(3), rec(5)]).n, 3);

    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const table = src.match(/^var WO_CARDIO=\{[\s\S]*?^\};/m)[0];
    const names = ['_woLocalDayKey', '_woStamp', '_woCardioVal', '_woCardioStart', '_woCardioDone', '_renderCardioFields', '_woCardioRefresh',
      '_woCardioNumbers', 'woCardioLog', 'woSetCardioGoal', 'woCardioFinish', '_woAddCompleted', 'woLog'];
    const state = { workoutLog: {}, completedWorkouts: [], workoutLifetimeCount: 0 };
    const api = new Function('state', 'save', 'esc', 'toast', 'WO_DAYS', 'WO_ACTIVE_DAY', '_woHistoryTouch', '_woHistoryCapture', 'updateCompletedWorkoutsCounter',
      table + names.map(grab).join('\n') + ';return {' + names.join(',') + '};')(
      state, () => {}, String, () => {}, [{ label: 'Tuesday' }], 0, () => {}, () => {}, () => {});

    api.woSetCardioGoal('3.3');
    assert.match(api._renderCardioFields(T), /Goal this time: 3\.3 mph/);
    api.woCardioLog(T, 'mph', '3.3');
    assert.doesNotMatch(api._renderCardioFields(T), /Goal this time/);
    api.woCardioFinish(T);
    assert.equal(state.workoutLog[T].goal, '');
    assert.equal(state.completedWorkouts[0].cardio.mph, '3.3');
    assert.ok(!('goal' in state.completedWorkouts[0].cardio));
  });

  test('workout 18: a cardio workout can be edited or removed, on every device, and logged again', () => {
    const SM = require('../public/sync-merge.js');
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => { const m = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(m, n + ' found'); return m[0]; };
    const table = src.match(/^var WO_CARDIO=\{[\s\S]*?^\};/m)[0];
    const names = ['_woLocalDayKey', '_woStamp', '_woCardioLast', '_woCardioVal', '_woCardioStart', '_woCardioDone', '_renderCardioFields', '_woCardioRefresh',
      '_woCardioNumbers', 'woCardioLog', 'woCardioFinish', '_woAddCompleted', 'woLog', '_archiveTombstone', '_woCardioForm', '_woCardioSaved', 'woCardioRemove', 'woCardioEdit'];
    const device = () => {
      const state = { workoutLog: {}, completedWorkouts: [], workoutLifetimeCount: 0 }, hist = { items: [], workouts: [] };
      const capture = () => Object.assign(hist, SM.mergeWorkoutHistory({ workouts: state.completedWorkouts }, hist, true, state._archiveTombstones));
      return { state, hist, capture, ...new Function('state', '_woHist', '_woHistoryCapture', 'save', 'esc', 'toast', 'WO_DAYS', 'WO_ACTIVE_DAY', '_woHistoryTouch', '_woHistoryMirror', 'updateCompletedWorkoutsCounter',
        table + names.map(grab).join('\n') + ';return {' + names.join(',') + '};')(
        state, hist, capture, () => {}, String, () => {}, [{ label: 'Tuesday' }], 0, () => {}, () => {}, () => {}) };
    };
    const sync = (a, b) => {
      const all = reconcileSync(a.state, b.state);
      [a, b].forEach(d => { ['workoutLog', 'completedWorkouts', '_archiveTombstones'].forEach(k => { d.state[k] = structuredClone(all[k]); }); });
      // A device that hasn't heard of the removal writes its copy first.
      const doc = SM.mergeWorkoutHistory(a.hist, b.hist, true);
      [a, b].forEach(d => { d.hist.workouts = structuredClone(doc.workouts); d.capture(); });
    };
    const WALK = 'cardio_treadmill', INT = 'cardio_treadmill_intervals', mac = device(), phone = device();
    mac.woCardioLog(WALK, 'min', '20'); mac.woCardioFinish(WALK);
    mac.woCardioLog(INT, 'min', '21'); mac.woCardioFinish(INT);
    mac.state.workoutLog[INT].u += 1000;
    sync(mac, phone);
    const [walk, ints] = phone.state.completedWorkouts.map(r => r.id);
    assert.equal(phone.hist.workouts.length, 2);

    mac.woCardioRemove(walk);
    assert.equal(mac.hist.workouts.length, 1);
    sync(mac, phone); sync(phone, mac);
    [mac, phone].forEach(d => {
      assert.deepEqual(d.state.completedWorkouts.map(r => r.id), [ints]);
      assert.deepEqual(d.hist.workouts.map(r => r.id), [ints], 'a stale copy does not bring it back');
      assert.equal(d._woCardioDone(WALK), '', 'the form can finish that type again');
      assert.equal(d._woCardioLast(), INT, 'removing does not change the type the form opens on');
    });
    // The same type, the same day, still with no Start: the used-up id is not reused.
    mac.woCardioFinish(WALK); sync(mac, phone);
    assert.equal(phone.hist.workouts.length, 2);
    assert.ok(!phone.hist.workouts.some(r => r.id === walk));

    // Same type: the form keeps up, so a later correction there starts from the edit.
    mac.woCardioEdit(ints, INT, { min: '25', mph: '2', lo: '', junk: '9' }); sync(mac, phone);
    const edited = phone.hist.workouts.find(r => r.id === ints);
    assert.deepEqual(edited.cardio, { type: INT, min: '25', mph: '2' });
    assert.equal(phone._woCardioVal(INT, ['min']), '25');
    // No minutes: nothing changes.
    mac.woCardioEdit(ints, INT, { min: '' });
    assert.equal(mac.state.completedWorkouts.find(r => r.id === ints).cardio.min, '25');
    // Another type: the form lets go, and finishing the old type makes its own record.
    mac.woCardioEdit(ints, 'cardio_run', { min: '25', mi: '2' }); sync(mac, phone);
    const run = phone.hist.workouts.find(r => r.id === ints);
    assert.equal(run.workoutName, 'Cardio: Running'); assert.deepEqual(run.cardio, { type: 'cardio_run', min: '25', mi: '2' });
    assert.equal(phone._woCardioDone(INT), '');
    phone.woCardioFinish(INT);
    assert.equal(phone.hist.workouts.filter(r => r.cardio.type === INT).length, 1);
    assert.equal(phone.hist.workouts.length, 3);

    // One that only the history still has, last changed by a device whose clock ran ahead.
    const ahead = new Date(Date.now() + 9e6).toISOString();
    mac.hist.workouts.push({ id: 'old', type: 'cardio', date: '2025-01-05', end: '2025-01-05T09:00:00Z', updatedAt: ahead, cardio: { type: WALK, min: '9' } });
    phone.hist.workouts.push(structuredClone(mac.hist.workouts.at(-1)));
    mac.woCardioEdit('old', WALK, { min: '11' }); sync(phone, mac);
    assert.equal(phone.hist.workouts.find(r => r.id === 'old').cardio.min, '11');
    phone.woCardioRemove('old'); sync(mac, phone);
    assert.ok(!mac.hist.workouts.some(r => r.id === 'old'));
  });

  test('workout 13: history and old exports keep a real set time and refuse a bad one', () => {
    const SM = require('../public/sync-merge.js');
    const t = '2026-01-05T17:30:00-05:00';
    const bundle = { data: { workoutHistory: { items: [{ id: 'x', ex: 'push_up', date: D1, sets: [{ w: '', r: '', t }, { w: '1', r: '2', t: '<b>5pm</b>' }] }] } } };
    const [rec] = SM.workoutHistoryImportable(bundle, { items: [] });
    assert.equal(rec.sets[0].t, t);
    assert.ok(!('t' in rec.sets[1]));
    assert.equal(SM.workoutHistoryFromLog({ push_up: { cur: [{ w: '', r: '', t, u: 1 }], curDate: D1 } })[0].sets[0].t, t);
    assert.equal(SM.workoutHistoryCount({ items: [{ sets: [{ w: '', r: '', t }] }] }), 1);
  });
}

// ── Workout history doc (docs/plans/workout-tool.md, step 3c) ────────────
// All numbers are made up. `device()` runs the REAL history code from legacy.js
// against a pretend Firestore whose transactions retry on contention.
{
  const SM = require('../public/sync-merge.js');
  const D1 = '2026-01-05', D2 = '2026-01-07', D3 = '2026-01-09';
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const grab = n => { const m = src.match(new RegExp('^(?:async )?function ' + n + '\\([\\s\\S]*?^\\}', 'm')) || src.match(new RegExp('^function ' + n + '\\(.*\\}$', 'm')); assert.ok(m, n + ' found'); return m[0]; };
  const oneLine = n => { const m = src.match(new RegExp('^function ' + n + '\\(.*\\}$', 'm')); assert.ok(m, n + ' found'); return m[0]; };
  const fnNames = ['_woHistoryMirror', '_woHistoryCapture', '_syncWorkoutHistory', '_woHistoryKB', '_woHistoryTouch',
                   '_woSetHasData', '_woEntry', 'woLogSet', 'woLog', '_importWorkoutsPicked', '_woFmtDate'];

  function makeCloud() {
    const c = { docs: {}, version: {}, writes: 0, failReads: false, beforeCommit: null };
    c.db = {
      collection: () => ({ doc: uid => ({ collection: () => ({ doc: name => uid + '/' + name }) }) }),
      async runTransaction(fn) {
        for (let i = 0; i < 5; i++) {
          let ref, seen, pending;
          const out = await fn({
            async get(k) {
              if (c.failReads) throw new Error('offline');
              ref = k; seen = c.version[k] || 0;
              const d = c.docs[k];
              return { exists: !!d, data: () => JSON.parse(JSON.stringify(d)) };
            },
            set(k, v) {
              (function noUndefined(x) { if (x === undefined) throw new Error('undefined field'); if (x && typeof x === 'object') Object.values(x).forEach(noUndefined); })(v);
              pending = v;
            },
          });
          if (c.beforeCommit) { const f = c.beforeCommit; c.beforeCommit = null; await f(); }
          if (!pending) return out;
          if ((c.version[ref] || 0) !== seen) continue;   // someone else wrote: retry
          c.docs[ref] = JSON.parse(JSON.stringify(pending)); c.version[ref] = seen + 1; c.writes++;
          return out;
        }
        throw new Error('contention');
      },
    };
    return c;
  }
  function device(cloud, state, uid = 'u1') {
    const ls = {}, day = { v: D1 };
    const env = { currentUser: { uid }, _lastLoadedUid: uid, _accountDeleted: false, _appDataReady: true,
      toasts: [], asked: [], answer: true, workoutHistoryImportable: SM.workoutHistoryImportable };
    env.toast = m => { env.toasts.push(m); };
    env._confirm = (msg, yes) => { env.asked.push(msg); if (env.answer) env.done = yes(); };
    const code = 'with(env){var _woHist={uid:null,items:[],workouts:[]};var _woHistStashed=false,_woHistTimer=null,_woHistWarned=false,WORKOUT_HISTORY_WARN_KB=700;'
      + [oneLine('_woHistUid'), oneLine('_woHistoryKey')].concat(fnNames.map(grab)).join('\n')
      + ';return {' + fnNames.join(',') + ',hist:function(){return _woHist;}};}';
    const api = new Function('env', 'state', 'db', 'firebaseReady', 'firebase', 'localStorage', '_stashLastGood', 'save', 'toast', '_woLocalDayKey', 'setTimeout', 'clearTimeout',
      ...['workoutHistoryFromLog', 'mergeWorkoutHistory', 'sameWorkoutHistory'], code)(
      env, state, cloud.db, true, { firestore: { FieldValue: { serverTimestamp: () => 'now' } } },
      { getItem: k => (k in ls ? ls[k] : null), setItem: (k, v) => { ls[k] = v; } },
      () => {}, () => {}, () => {}, () => day.v, () => 0, () => {},
      SM.workoutHistoryFromLog, SM.mergeWorkoutHistory, SM.sameWorkoutHistory);
    return { ...api, state, env, ls, day, sync: api._syncWorkoutHistory };
  }
  const DOC = 'u1/workoutHistory';
  const quiet = async f => { const w = console.warn; console.warn = () => {}; try { return await f(); } finally { console.warn = w; } };
  const ids = c => c.docs[DOC].items.map(r => r.id).sort();
  const wr = r => r.sets.map(x => x.w + '/' + x.r);
  const rec = (c, id) => c.docs[DOC].items.find(r => r.id === id);

  test('history 1: starts from both kept sessions, an undated one, an old single row and an incline walk', async () => {
    const c = makeCloud();
    const d = device(c, { workoutLog: {
      squat: { cur: [{ w: '100', r: '10' }], curDate: D2, prev: [{ w: '90', r: '10' }], prevDate: D1 },
      bench: { cur: [{ w: '', r: '' }], prev: [{ w: '80', r: '6' }] },
      row: { weight: '50', reps: '8', sets: '3' },
      incline_walk_a: { minutes: '15', incline: '10' },
      blank: { cur: [{ w: '', r: '' }] },
    }, completedWorkouts: [{ id: 'wk1', date: D1 }, { date: 'no id' }] });
    await d.sync();
    assert.deepEqual(ids(c), ['bench|', 'incline_walk_a|', 'row|', 'squat|' + D1, 'squat|' + D2]);
    assert.deepEqual(wr(rec(c, 'row|')), ['50/8', '50/8', '50/8']);
    assert.deepEqual(c.docs[DOC].workouts.map(w => w.id), ['wk1']);
    assert.equal(SM.workoutHistoryCount(c.docs[DOC]), 5);
  });

  test('history 2: syncing again, or the same session twice, adds and writes nothing', async () => {
    const c = makeCloud();
    const log = () => ({ workoutLog: { squat: { cur: [{ w: '100', r: '10', u: 5 }], curDate: D1 } }, completedWorkouts: [] });
    const a = device(c, log()), b = device(c, log());
    await a.sync(); await a.sync(); await b.sync();
    assert.equal(c.docs[DOC].items.length, 1);
    assert.equal(c.writes, 1);
  });

  test('history 3: ten days of logging keeps ten sessions, workoutLog still keeps two', async () => {
    const c = makeCloud(), d = device(c, { workoutLog: {}, completedWorkouts: [] });
    for (let i = 0; i < 10; i++) {
      d.day.v = '2026-02-' + String(i + 10);
      d.woLogSet('squat', 0, 'w', String(100 + i)); d.woLogSet('squat', 0, 'r', '10');
    }
    await d.sync();   // one sync at the very end: the rollover itself saved the rest
    assert.equal(c.docs[DOC].items.length, 10);
    assert.deepEqual(wr(rec(c, 'squat|2026-02-10'))[0], '100/10');
    assert.equal(d.state.workoutLog.squat.prevDate, '2026-02-18');
  });

  test('history 4: two devices saving at the same moment both keep their sets', async () => {
    const c = makeCloud();
    const a = device(c, { workoutLog: {}, completedWorkouts: [] }), b = device(c, { workoutLog: {}, completedWorkouts: [] });
    a.woLogSet('squat', 0, 'w', '100'); b.woLogSet('squat', 1, 'w', '110'); b.woLogSet('press', 0, 'w', '60');
    c.beforeCommit = () => b.sync();   // b writes after a has read, before a commits
    await a.sync();
    assert.deepEqual(ids(c), ['press|' + D1, 'squat|' + D1]);
    assert.deepEqual(wr(rec(c, 'squat|' + D1)), ['100/', '110/', '/']);
  });

  test('history 5: a failed cloud read writes nothing, and the next sync catches up', async () => {
    const c = makeCloud();
    c.docs[DOC] = { v: 1, items: [{ id: 'old|' + D1, ex: 'old', date: D1, sets: [{ w: '1', r: '1' }] }], workouts: [] };
    const d = device(c, { workoutLog: {}, completedWorkouts: [] });
    d.woLogSet('squat', 0, 'w', '100');
    c.failReads = true;
    await quiet(() => d.sync());
    assert.equal(c.writes, 0);
    assert.deepEqual(ids(c), ['old|' + D1]);
    assert.ok(d.ls['cpWorkoutHistory_u1'].includes('squat|' + D1), 'kept on the device');
    c.failReads = false;
    await d.sync();
    assert.deepEqual(ids(c), ['old|' + D1, 'squat|' + D1]);
  });

  test('history 6: a corrected or cleared set replaces the old one, a stale device cannot undo it', async () => {
    const c = makeCloud();
    const stale = device(c, { workoutLog: { squat: { cur: [{ w: '100', r: '10', u: 5 }, { w: '100', r: '9', u: 5 }], curDate: D1 } }, completedWorkouts: [] });
    await stale.sync();
    const d = device(c, { workoutLog: { squat: { cur: [{ w: '105', r: '10', u: 50 }, { w: '', r: '', u: 50 }], curDate: D1 } }, completedWorkouts: [] });
    await d.sync(); await stale.sync();
    assert.deepEqual(wr(rec(c, 'squat|' + D1)), ['105/10', '/']);
  });

  test('history 7: the incline walk is dated from its next log, one record per day', async () => {
    const c = makeCloud(), d = device(c, { workoutLog: { incline_walk_a: { minutes: '15', incline: '10' } }, completedWorkouts: [] });
    await d.sync();
    d.day.v = D2; d.woLog('incline_walk_a', 'incline', '12'); await d.sync();
    d.day.v = D3; d.woLog('incline_walk_a', 'incline', '13'); await d.sync();
    assert.deepEqual(ids(c), ['incline_walk_a|', 'incline_walk_a|' + D2, 'incline_walk_a|' + D3]);
    assert.equal(rec(c, 'incline_walk_a|' + D2).incline, '12');
  });

  test('history 8: accounts never mix, and a deleted account is not written back', async () => {
    const c = makeCloud(), d = device(c, { workoutLog: {}, completedWorkouts: [] });
    d.woLogSet('squat', 0, 'w', '100'); await d.sync();
    d.env.currentUser = { uid: 'u2' };       // signed in as someone else, state not loaded yet
    await d.sync();
    assert.equal(c.docs['u2/workoutHistory'], undefined);
    d.env._lastLoadedUid = 'u2'; d.state.workoutLog = {};
    await d.sync();
    assert.equal(d.hist().items.length, 0);
    assert.equal(c.docs['u2/workoutHistory'], undefined, 'nothing to save, nothing written');
    d.env._accountDeleted = true; d.state.workoutLog = { x: { cur: [{ w: '1', r: '1' }], curDate: D1 } };
    await d.sync();
    assert.equal(c.docs['u2/workoutHistory'], undefined);
  });

  test('history 9: a document in an unknown shape is left alone', async () => {
    const c = makeCloud(); c.docs[DOC] = { v: 9, something: 'else' };
    const d = device(c, { workoutLog: { squat: { cur: [{ w: '100', r: '10' }], curDate: D1 } }, completedWorkouts: [] });
    await quiet(() => d.sync());
    assert.deepEqual(c.docs[DOC], { v: 9, something: 'else' });
  });

  test('history 10: it stays out of the dashboard blob and is wiped with the account', () => {
    assert.ok(!/state\.workoutHistory/.test(src));
    const wipe = src.match(/^var UID_SCOPED_LS_PREFIXES=.*$/m)[0];
    assert.ok(wipe.includes("'cpWorkoutHistory_'") && wipe.includes("'cpLastGood_workoutHistory_'"));
  });

  // ── Add workouts from an old export (step 3d) ──────────────────────────
  const exportOf = (workoutLog, extra = {}) => ({ account: { uid: 'u1' }, data: { dashboard: { state: { workoutLog } } }, ...extra });
  const pick = async (d, content) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    const input = { files: [{ size: text.length, text: async () => text }], value: 'x' };
    await quiet(() => d._importWorkoutsPicked(input));
    await d.env.done;
    assert.equal(input.value, '', 'the same file can be picked again');
  };
  const oldLog = () => ({
    squat: { cur: [{ w: '70', r: '10' }], curDate: D1, prev: [{ w: '65', r: '10' }], prevDate: '2025-12-30' },
    row: { cur: [{ w: '', r: '' }], prev: [{ w: '40', r: '10' }] },          // undated
    press: { cur: [{ w: '', r: '' }], curDate: D1 },                         // no numbers
  });

  test('import 1: adds only the missing dated sessions and leaves the rest alone', async () => {
    const c = makeCloud();
    const d = device(c, { workoutLog: { squat: { cur: [{ w: '99', r: '5' }], curDate: D1 } }, completedWorkouts: [] });
    await d.sync();
    await pick(d, exportOf(oldLog()));
    assert.deepEqual(ids(c), ['squat|2025-12-30', 'squat|' + D1]);
    assert.deepEqual(wr(rec(c, 'squat|' + D1)), ['99/5'], 'the kept session did not change');
    assert.deepEqual(wr(rec(c, 'squat|2025-12-30')), ['65/10']);
    assert.match(d.env.asked[0], /^Add 1 exercise session from this file/);
    assert.equal(d.state.workoutLog.squat.prev, undefined, 'the Workout screen data is untouched');
  });

  test('import 2: saying no adds nothing, picking the same file twice adds nothing new', async () => {
    const c = makeCloud(), d = device(c, { workoutLog: {}, completedWorkouts: [] });
    d.env.answer = false;
    await pick(d, exportOf(oldLog()));
    assert.equal(c.docs[DOC], undefined);
    d.env.answer = true;
    await pick(d, exportOf(oldLog()));
    const writes = c.writes;
    await pick(d, exportOf(oldLog()));
    assert.equal(c.docs[DOC].items.length, 2);
    assert.equal(c.writes, writes);
    assert.match(d.env.toasts.at(-1), /^Nothing to add/);
  });

  test('import 3: compares with the cloud first, and offers nothing if that read fails', async () => {
    const c = makeCloud();
    await device(c, { workoutLog: { squat: { cur: [{ w: '99', r: '5' }], curDate: D1 } }, completedWorkouts: [] }).sync();
    const d = device(c, { workoutLog: {}, completedWorkouts: [] });   // has not seen the cloud yet
    c.failReads = true;
    await pick(d, exportOf(oldLog()));
    assert.equal(d.env.asked.length, 0);
    assert.match(d.env.toasts.at(-1), /Nothing was added/);
    c.failReads = false;
    await pick(d, exportOf(oldLog()));
    assert.deepEqual(wr(rec(c, 'squat|' + D1)), ['99/5']);
    assert.equal(c.docs[DOC].items.length, 2);
  });

  test('import 4: refuses a wrong file, a broken file and another account', async () => {
    const c = makeCloud(), d = device(c, { workoutLog: {}, completedWorkouts: [] });
    await pick(d, 'not json'); await pick(d, '[]'); await pick(d, 'null');
    await pick(d, exportOf(oldLog(), { account: { uid: 'someone-else' } }));
    assert.equal(d.env.asked.length, 0);
    assert.equal(c.writes, 0);
    assert.match(d.env.toasts.at(-1), /different account/);
  });

  test('import 5: a cleared session stays cleared, and junk in the file is dropped or cleaned', async () => {
    const mine = { items: [{ id: 'squat|' + D1, ex: 'squat', date: D1, sets: [{ w: '', r: '', u: 9 }] }] };
    assert.deepEqual(SM.workoutHistoryImportable(exportOf({ squat: { cur: [{ w: '70', r: '10' }], curDate: D1 } }), mine), []);
    const bad = { data: { workoutHistory: { items: [
      null, { ex: '<img src=x>', date: D1, sets: [{ w: '1', r: '1' }] }, { ex: 'ok', date: 'soon', sets: [{ w: '1', r: '1' }] },
      { id: 'wrong', ex: 'curl', date: D2, sets: [{ w: 20, r: { x: 1 }, u: 'now', evil: 1 }, null] },
    ] } } };
    assert.deepEqual(SM.workoutHistoryImportable(bad, { items: [] }),
      [{ id: 'curl|' + D2, ex: 'curl', date: D2, sets: [{ w: '20', r: '' }, { w: '', r: '' }] }]);
  });

  test('import 6: reads the history kept in a newer export, and the button is wired to a global', () => {
    const b = { data: { workoutHistory: { items: [{ id: 'walk|' + D1, ex: 'walk', date: D1, minutes: '15', incline: '10', u: 5 }] } } };
    assert.deepEqual(SM.workoutHistoryImportable(b, null), b.data.workoutHistory.items);
    const html = readFileSync(new URL('../src/app-body.html', import.meta.url), 'utf8');
    assert.equal(html.split('id="ydWorkoutFile"').length, 2, 'one file picker');
    assert.match(html, /onchange="_importWorkoutsPicked\(this\)"/);
    assert.match(src, /^async function _importWorkoutsPicked\(/m);   // column 0 = global scope
  });
}

// ── Workout exercise list (docs/plans/workout-tool.md, step 5) ───────────
// Four ids name a different exercise than they spell, because the logged
// numbers under them always belonged to it. Renaming an id would orphan them.
{
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const block = src.match(/^var WO_EXERCISES=\{[\s\S]*?^var WO_TRACKS=\{[\s\S]*?^\};/m);
  assert.ok(block, 'exercise list found in legacy.js');
  const { EX, TRACKS } = new Function(block[0] + ';return {EX:WO_EXERCISES,TRACKS:WO_TRACKS};')();
  const RELABELED = {
    db_bench: ['Barbell bench press', 'dumbbell_bench', 'Dumbbell bench press'],
    db_shoulder_press: ['Standing barbell shoulder press', 'dumbbell_shoulder_press', 'Dumbbell shoulder press'],
    db_incline: ['Incline press machine', 'dumbbell_incline', 'Incline dumbbell press'],
    pullups: ['Assisted pull-up', 'pullup', 'Pull-up'],
  };

  test('exercises 1: the four relabeled ids keep their numbers under the right name', () => {
    const defaults = Object.values(TRACKS).flatMap(t => t.program).flatMap(d => d.exercises).map(e => e.id);
    for (const [id, [name, other, otherName]] of Object.entries(RELABELED)) {
      assert.equal(EX[id].name, name);
      assert.equal(EX[other].name, otherName);
      assert.ok(defaults.includes(id), id + ' is a default');
      assert.ok(!defaults.includes(other), other + ' is only a dropdown choice');
      for (const [k, e] of Object.entries(EX)) {
        if (k !== other && e.alts.includes(id)) assert.ok(e.alts.includes(other), k + ' offers ' + other + ' too');
      }
      assert.ok(EX[id].alts.includes(other) && EX[other].alts.includes(id));
    }
    assert.ok(!('assisted_pullup' in EX), 'retired id is not reused');
  });

  test('exercises 2: every default and dropdown choice exists, once per menu', () => {
    for (const t of Object.values(TRACKS)) for (const d of t.program) for (const e of d.exercises) assert.ok(EX[e.id], e.id);
    for (const [k, e] of Object.entries(EX)) {
      for (const a of e.alts) assert.ok(EX[a], k + ' lists missing ' + a);
      assert.equal(new Set([k, ...e.alts]).size, e.alts.length + 1, k + ' lists something twice');
    }
    const names = Object.values(EX).map(e => e.name);
    assert.equal(new Set(names).size, names.length, 'no two exercises share a name');
  });
}

// ── Panel switches (docs/plans/workout-tool.md, step 9) ──────────────────
test('panels: a new one starts hidden, and an older build cannot hide it again', () => {
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const grab = n => src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm'))[0];
  const list = n => src.match(new RegExp('^var ' + n + '=\\[[\\s\\S]*?\\];', 'm'))[0];
  const toasts = [];
  const boot = state => new Function('state', 'save', 'toast', list('ALL_PANELS') + 'var FOCUS_DEFAULT_PANELS=["brain","projects"];'
    + 'function getPanelIds(){return ALL_PANELS.map(p=>p.id);}' + grab('initPanelVisibility') + ';initPanelVisibility();')(state, () => {}, m => toasts.push(m));
  const old = ['projects', 'reminders', 'time', 'tasklist', 'notes', 'brain', 'routines', 'wellness', 'decision'];
  const state = { knownPanels: old.slice(), visiblePanels: { projects: true, notes: false } };
  boot(state);
  assert.equal(state.visiblePanels.fitness, false, 'new panel starts hidden');
  assert.equal(state.visiblePanels.notes, false); assert.equal(state.visiblePanels.brain, true);
  assert.equal(toasts.length, 1);
  state.visiblePanels.fitness = true;      // switched on in Settings
  state.knownPanels = old.slice();         // the iPhone app ran and saved its own list
  boot(state);
  assert.equal(state.visiblePanels.fitness, true, 'stays on');
  assert.equal(toasts.length, 1, 'and is not announced again');
  // Every phone rail panel exists in all the places it is looked up.
  const ids = n => [...list(n).matchAll(/id:'(\w+)'/g)].map(m => m[1]);
  const html = readFileSync(new URL('../src/app-body.html', import.meta.url), 'utf8');
  for (const id of list('PAGER_PANELS').match(/'(\w+)'/g).map(x => x.slice(1, -1))) {
    assert.ok(ids('MOBILE_PANELS').includes(id), id + ' in MOBILE_PANELS');
    assert.ok(html.includes('data-panel="' + id + '"'), id + ' in app-body.html');
  }
  assert.ok(ids('ALL_PANELS').includes('fitness'));
});

// ── Personal Wellness results (docs/plans/workout-tool.md, step 10a) ─────
{
  const { workoutSummary, workoutSessions, workoutLiftDays } = require('../public/sync-merge.js');
  // 2026-01-07 is a Wednesday. Its week runs from Monday the 5th to Sunday the 11th.
  const TODAY = '2026-01-07';
  const sets = (ex, date, s = [{ w: '10', r: '5' }]) => ({ id: ex + '|' + date, ex, date, sets: s });
  const lift = (date, extra = {}) => ({ id: 'l' + date, type: 'lift', workoutName: 'Day A', date, end: date + 'T18:00:00-05:00', ...extra });

  test('results 1: a ticked box and logged sets on one day are one workout', () => {
    const h = { items: [sets('a', '2026-01-05'), sets('b', '2026-01-05')], workouts: [lift('2026-01-05')] };
    assert.deepEqual(workoutSummary(h, TODAY).week, { total: 1, lift: 1, cardio: 0, recovery: 0 });
  });

  test('day strip: ten days ending today, lifting before cardio before recovery', () => {
    const { workoutDayStrip } = require('../public/sync-merge.js');
    const rec = (date, type) => ({ id: type + date, type, date, end: date + 'T12:00:00-05:00' });
    const h = { items: [sets('a', '2026-01-04')], workouts: [rec('2026-01-04', 'cardio'), rec('2026-01-07', 'recovery'),
      rec('2026-01-07', 'cardio'), rec('2026-01-06', 'recovery'), rec('2025-12-28', 'cardio'), rec('2025-12-29', 'cardio'), rec('2026-01-08', 'cardio')] };
    const s = workoutDayStrip(h, TODAY, 10);
    assert.deepEqual([s.length, s[0].date, s[9].date], [10, '2025-12-29', TODAY]);
    assert.deepEqual(s.map(d => d.type), ['cardio', null, null, null, null, null, 'lift', null, 'recovery', 'cardio']);
  });

  test('watch heart rate: matched only when one workout of that kind is on both sides', () => {
    const { workoutHeart } = require('../public/sync-merge.js');
    const s = (date, type) => ({ date, type }), w = (date, type, avgHr, maxHr) => ({ date, type, avgHr, maxHr });
    const watch = [
      w('2026-01-01', 'FunctionalStrengthTraining', 100, 130), w('2026-01-01', 'Walking', 90, 101),
      w('2026-01-02', 'Walking', 91, 102), w('2026-01-02', 'Cycling', 92, 103),
      w('2026-01-03', 'TraditionalStrengthTraining', 101, null), w('2026-01-04', 'Walking', 93, 104),
      w('2026-01-05', 'Walking', null, null), w('2026-01-06', 'Walking', 94, 105),
    ];
    const got = workoutHeart([s('2026-01-01', 'lift'), s('2026-01-01', 'cardio'), s('2026-01-02', 'cardio'), s('2026-01-03', 'lift'),
      s('2026-01-04', 'recovery'), s('2026-01-05', 'cardio'), s('2026-01-06', 'cardio'), s('2026-01-06', 'recovery'), s('2026-01-07', 'lift')], watch);
    assert.deepEqual(got, [{ avg: 100, max: 130 }, { avg: 90, max: 101 }, null, { avg: 101, max: null },
      { avg: 93, max: 104 }, null, null, null, null]);
    assert.deepEqual(workoutHeart([s('2026-01-01', 'lift')], null), [null]);
  });

  test('watch heart rate: two workouts each side pair up in order, and a mismatch is counted', () => {
    const { workoutHeart, workoutWatchMatch } = require('../public/sync-merge.js');
    const s = (date, type) => ({ date, type }), w = (date, type, avgHr, maxHr) => ({ date, type, avgHr, maxHr });
    const watch = [w('2026-01-02', 'Walking', 95, 110), w('2026-01-02', 'Cycling', 105, 120), w('2026-01-01', 'Walking', 91, 100)];
    assert.deepEqual(workoutHeart([s('2026-01-02', 'cardio'), s('2026-01-02', 'recovery')], watch), [{ avg: 95, max: 110 }, { avg: 105, max: 120 }]);
    // One walk logged twice: no guess. With the extra one gone, it matches.
    const twice = [s('2026-01-01', 'cardio'), s('2026-01-01', 'cardio')];
    assert.deepEqual(workoutHeart(twice, watch), [null, null]);
    assert.deepEqual(workoutWatchMatch(twice, watch)[0], { logged: 2, worn: 1, match: null });
    assert.deepEqual(workoutHeart(twice.slice(1), watch), [{ avg: 91, max: 100 }]);
    assert.equal(workoutWatchMatch([s('2026-01-03', 'cardio')], watch)[0].worn, 0);
  });

  test('results 2: sets with no tick still count once; blanks, warm-ups and undated sets do not', () => {
    const h = { items: [sets('a', '2026-01-06'), sets('b', '2026-01-06'), sets('c', '2026-01-05', [{ w: '', r: '', u: 9 }]),
      { id: 'incline_walk_a|2026-01-05', ex: 'incline_walk_a', date: '2026-01-05', minutes: '15' }, sets('d', '')], workouts: [] };
    const s = workoutSummary(h, TODAY);
    assert.equal(s.week.total, 1);
    assert.deepEqual([s.last.date, s.last.type, s.last.min], ['2026-01-06', 'lift', 0]);
  });

  test('results 3: the week is Monday to Sunday, also on a Sunday and a Monday', () => {
    const h = { items: ['2026-01-04', '2026-01-05', '2026-01-11', '2026-01-12'].map(d => sets('a', d)), workouts: [] };
    assert.equal(workoutSummary(h, TODAY).week.total, 1);          // the 11th is still ahead
    assert.equal(workoutSummary(h, '2026-01-11').week.total, 2);
    assert.equal(workoutSummary(h, '2026-01-12').week.total, 1);
  });

  test('results 4: cardio and recovery count beside lifting, and the last one wins', () => {
    const h = { items: [sets('a', '2026-01-06')], workouts: [
      { id: 'c', type: 'cardio', workoutName: 'Cardio: Running', date: '2026-01-06', end: '2026-01-06T20:00:00-05:00', cardio: { type: 'cardio_run', min: '25' } },
      { id: 'r', type: 'recovery', workoutName: 'Rest', date: '2026-01-05', timestamp: '2026-01-05T17:00:00Z' }] };
    const s = workoutSummary(h, TODAY);
    assert.deepEqual(s.week, { total: 3, lift: 1, cardio: 1, recovery: 1 });
    assert.deepEqual([s.last.name, s.last.min], ['Cardio: Running', 25]);
  });

  test('results 5: length needs a start and an end, and an old UTC day is corrected', () => {
    const timed = lift('2026-01-06', { start: '2026-01-06T17:10:00-05:00' });
    assert.equal(workoutSessions({ workouts: [timed] })[0].min, 50);
    assert.equal(workoutSessions({ workouts: [lift('2026-01-06')] })[0].min, 0);
    // 9 PM on the 5th in New York, saved as the 6th by a build from before 7b.
    const old = { id: 'o', type: 'lift', date: '2026-01-06', timestamp: '2026-01-06T02:00:00Z' };
    const all = workoutSessions({ items: [sets('a', '2026-01-05')], workouts: [old] });
    assert.deepEqual(all.map(w => w.date), ['2026-01-05']);
  });

  test('results 6: an empty history is safe', () => {
    for (const h of [null, {}, { items: [], workouts: [] }]) assert.deepEqual(workoutSummary(h, TODAY), { week: { total: 0, lift: 0, cardio: 0, recovery: 0 }, last: null });
  });

  test('lift days: counts days, not records, for this week and last week only', () => {
    const h = { items: [sets('a', '2026-01-04'), sets('a', '2026-01-07')], workouts: [
      lift('2026-01-05'), lift('2026-01-05', { id: 'again' }),
      lift('2025-12-29'), lift('2025-12-28'), lift('2026-01-09'),       // too old, and still ahead
      { id: 'c', type: 'cardio', workoutName: 'Cardio: Running', date: '2026-01-06', end: '2026-01-06T20:00:00-05:00' },
      { id: 'r', type: 'recovery', workoutName: 'Rest', date: '2026-01-06', timestamp: '2026-01-06T17:00:00Z' }] };
    assert.deepEqual(workoutLiftDays(h, TODAY), { week: 2, last: 2 });
    assert.deepEqual(workoutLiftDays(h, '2026-01-12'), { week: 0, last: 3 });
    for (const e of [null, {}]) assert.deepEqual(workoutLiftDays(e, TODAY), { week: 0, last: 0 });
  });

  test('week coach 1: Monday to Sunday, and a Sunday shows the week that starts the next day', () => {
    const { workoutCoachWeek } = require('../public/sync-merge.js');
    const week = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-10', '2026-01-11'];
    for (const d of ['2026-01-05', '2026-01-07', '2026-01-10', '2026-01-04']) assert.deepEqual(workoutCoachWeek(d), week);
    assert.equal(workoutCoachWeek('2026-01-11')[0], '2026-01-12');
    // Across a month, a year and both clock changes.
    assert.deepEqual([workoutCoachWeek('2025-12-31')[0], workoutCoachWeek('2025-12-31')[6]], ['2025-12-29', '2026-01-04']);
    assert.deepEqual([workoutCoachWeek('2026-03-08')[0], workoutCoachWeek('2026-03-04')[6]], ['2026-03-09', '2026-03-08']);
    assert.deepEqual([workoutCoachWeek('2026-11-01')[0], workoutCoachWeek('2026-10-28')[6]], ['2026-11-02', '2026-11-01']);
  });

  test('week coach 2: every planned exercise has one muscle, and the sets add up', () => {
    const { workoutPlanSets } = require('../public/sync-merge.js');
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const names = ['WO_PROGRAM', 'WO_PROGRAM_BODYSPLIT', 'WO_PROGRAM_BODYWEIGHT', 'WO_PROGRAM_KETTLEBELL', 'WO_MUSCLES'];
    const vars = names.map(n => src.match(new RegExp('^var ' + n + '=[\\s\\S]*?^[\\]}];', 'm'))[0]).join('\n');
    const wo = new Function(vars + ';return {' + names.join(',') + '};')();
    const planned = names.slice(0, 4).flatMap(n => wo[n]).flatMap(d => d.exercises);
    const listed = Object.values(wo.WO_MUSCLES).flat();
    assert.equal(new Set(listed).size, listed.length, 'an exercise is in two lists');
    assert.deepEqual([...new Set(planned.map(e => e.id))].filter(id => !listed.includes(id)), []);
    for (const e of planned) assert.ok(parseInt(e.sets, 10) > 0, e.id + ' has no set count');
    // Primary for days A and B, Kettlebell for day C.
    const week = [wo.WO_PROGRAM[0], wo.WO_PROGRAM[1], wo.WO_PROGRAM_KETTLEBELL[2]].flatMap(d => d.exercises);
    assert.deepEqual(workoutPlanSets(week, wo.WO_MUSCLES).map(m => m.name + ' ' + m.sets), [
      'Hamstrings and glutes 11', 'Back 9', 'Quads 9', 'Shoulders 9', 'Chest 7', 'Calves 3', 'Biceps 2', 'Triceps 2']);
    assert.ok(workoutPlanSets([], wo.WO_MUSCLES).every(m => m.sets === 0));
  });

  test('week coach 3: one suggestion per muscle, on the smallest planned exercise still to come', () => {
    const { workoutCoach } = require('../public/sync-merge.js');
    const muscles = { Chest: ['bench', 'incline'], Quads: ['squat'], Biceps: ['curl'], Back: ['row'], '': ['plank'] };
    const day = (date, list, done = false) => ({ date, done, exercises: list.map(([id, sets]) => ({ id, sets })) });
    const days = done => [
      day('2026-01-05', [['bench', '4×6–8'], ['squat', '3×8 each'], ['plank', '3×30 sec']], done),
      day('2026-01-07', [['incline', '3×10–12'], ['curl', '2×10'], ['row', '10×10']]),
      day('2026-01-09', [['incline', '3×10–12'], ['squat', '3×8']])];
    const run = (adds, today = '2026-01-05', done = false) => workoutCoach(days(done), muscles, adds, today, 10);
    const lines = c => c.ideas.map(i => [i.muscle, i.ex, i.date.slice(-2), i.n, i.on ? 'on' : 'off'].join(' '));
    assert.deepEqual(run({}).muscles, [{ name: 'Chest', sets: 10, added: 0 }, { name: 'Back', sets: 10, added: 0 }, { name: 'Quads', sets: 6, added: 0 }, { name: 'Biceps', sets: 2, added: 0 }]);
    assert.deepEqual(lines(run({})), ['Quads squat 05 3 off', 'Biceps curl 07 1 off']);
    // Today's workout is ticked, or the day has passed: the next day with it.
    assert.deepEqual(lines(run({}, '2026-01-05', true)), ['Quads squat 09 3 off', 'Biceps curl 07 1 off']);
    assert.deepEqual(lines(run({}, '2026-01-08')), ['Quads squat 09 3 off']);
    assert.deepEqual(lines(run({}, '2026-01-10')), []);
  });

  test('week coach 4: an added set counts, stays removable, and is not suggested twice', () => {
    const { workoutCoach, workoutAddedSets } = require('../public/sync-merge.js');
    const muscles = { Quads: ['squat'], '': [] };
    const days = [{ date: '2026-01-05', done: false, exercises: [{ id: 'squat', sets: '3×8' }] },
      { date: '2026-01-09', done: false, exercises: [{ id: 'squat', sets: '4×8' }] }];
    const adds = { '2026-01-05|squat': { n: 2, u: 1 }, '2026-01-09|squat': { n: 0, u: 1 }, '2026-01-09|row': { n: 3, u: 1 }, '2026-01-12|squat': { n: 3, u: 1 } };
    const c = workoutCoach(days, muscles, adds, '2026-01-05', 10);
    assert.deepEqual(c.muscles, [{ name: 'Quads', sets: 7, added: 2 }]);
    assert.deepEqual(c.tags, [{ date: '2026-01-05', ex: 'squat', n: 2 }], 'not the unplanned row, the removal or next week');
    assert.deepEqual(c.ideas, [{ date: '2026-01-05', ex: 'squat', n: 2, on: true, muscle: 'Quads', from: 7 }]);
    // Once the day has passed it still counts, and the button goes.
    const later = workoutCoach(days, muscles, adds, '2026-01-06', 10);
    assert.equal(later.muscles[0].added, 2);
    assert.deepEqual(later.ideas, []);
    assert.deepEqual([undefined, {}, { 'd|x': null }, { 'd|x': { n: 0 } }, { 'd|x': { n: 'a' } }].map(a => workoutAddedSets(a, 'd', 'x')), [0, 0, 0, 0, 0]);
  });

  test('next 2 weeks 1: fourteen days from the coach week, over a month end', () => {
    const { workoutCoachWeek } = require('../public/sync-merge.js');
    const d = workoutCoachWeek('2026-01-21', 2);
    assert.deepEqual([d.length, d[0], d[7], d[13]], [14, '2026-01-19', '2026-01-26', '2026-02-01']);
  });

  const nextWeeks = () => {
    const { workoutNext, workoutCoachWeek } = require('../public/sync-merge.js');
    const plan = [[['press', '3×8–10'], ['squat', '5×5']], [], [['press', '3×8–10'], ['row', '3×8'], ['curl', '2×10']], [], [['squat', '5×5']], [], []];
    const muscles = { Shoulders: ['press'], Quads: ['squat'], Back: ['row'], Biceps: ['curl'], '': [] };
    return (over = {}) => {
      const o = { today: '2026-01-05', targets: {}, adds: {}, done: [], lifts: [], ...over };
      const days = workoutCoachWeek(o.today, 2).map((date, i) => ({ date, done: o.done.includes(date), exercises: plan[i % 7].map(([id, sets]) => ({ id, sets, eq: o.eq && o.eq[date + id] })) }));
      return workoutNext(days, o.lifts, muscles, o.targets, o.adds, o.today, 10);
    };
  };
  const cardLines = r => r.cards.map(c => [c.ex, c.n ? '+' + c.n : c.step.do + ' ' + c.step.w, c.on ? 'on' : 'off', c.dates.map(d => d.slice(-2)).join()].join(' '));
  const press = { ex: 'press', step: { do: 'lighter', w: 45, r: null } };

  test('next 2 weeks 2: a new weight covers every planned day still to come', () => {
    const run = nextWeeks();
    const weights = o => cardLines(run({ lifts: [press], ...o })).filter(l => l.startsWith('press l'));
    assert.deepEqual(weights(), ['press lighter 45 off 05,07,12,14']);
    assert.deepEqual(weights({ done: ['2026-01-05'] }), ['press lighter 45 off 07,12,14']);
    assert.deepEqual(weights({ today: '2026-01-08' }), ['press lighter 45 off 12,14']);
    assert.deepEqual(weights({ eq: { '2026-01-07press': 'Bodyweight' } }), ['press lighter 45 off 05,12,14']);
    // Nothing to change: reps to aim for, a longer hold, or no status.
    for (const step of [null, { do: 'aim', w: null, r: 10 }, { do: 'stay', w: 45, r: 8 }, { do: 'longer', w: null, r: null }])
      assert.deepEqual(weights({ lifts: [{ ex: 'press', step }] }), []);
  });

  test('next 2 weeks 3: accepted weights stay until taken off, beside a newer suggestion', () => {
    const run = nextWeeks();
    const t = { do: 'lighter', w: 45, u: 1 };
    const all = Object.fromEntries(['05', '07', '12', '14'].map(d => ['2026-01-' + d + '|press', t]));
    const on = run({ lifts: [press], targets: all });
    assert.equal(cardLines(on)[0], 'press lighter 45 on 05,07,12,14');
    assert.deepEqual(on.tags.map(x => x.date.slice(-2) + x.step.w), ['0545', '0745', '1245', '1445']);
    const later = step => cardLines(run({ today: '2026-01-06', targets: all, lifts: [{ ex: 'press', step }] })).filter(l => /press [lh]/.test(l));
    assert.deepEqual(later({ do: 'aim', w: null, r: 10 }), ['press lighter 45 on 07,12,14']);
    assert.deepEqual(later({ do: 'heavier', w: 50, r: null }), ['press lighter 45 on 07,12,14', 'press heavier 50 off 07,12,14']);
    const off = Object.fromEntries(Object.keys(all).map(k => [k, { do: '', w: null, u: 2 }]));
    assert.equal(cardLines(run({ lifts: [press], targets: off }))[0], 'press lighter 45 off 05,07,12,14');
  });

  test('next 2 weeks 4: extra sets repeat on the same weekday, two cards at most, big gaps first', () => {
    const run = nextWeeks();
    assert.deepEqual(cardLines(run()), ['row +3 off 07,14', 'press +3 off 05,12']);
    assert.deepEqual(cardLines(run({ today: '2026-01-06' })), ['row +3 off 07,14', 'press +3 off 12']);
    const a = { n: 3, u: 1 };
    const on = run({ adds: { '2026-01-07|row': a, '2026-01-14|row': a } });
    assert.deepEqual(cardLines(on), ['row +3 on 07,14', 'press +3 off 05,12'], 'accepting moves nothing');
    // Added for this week only in Week coach: next week is still offered.
    assert.deepEqual(cardLines(run({ adds: { '2026-01-07|row': a } })), ['row +3 on 07', 'row +3 off 14']);
  });

  test('next 2 weeks 5: four weights at most, and accepting one does not swap the others', () => {
    const { workoutNext } = require('../public/sync-merge.js');
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const days = Array.from({ length: 14 }, (_, i) => ({ date: '2026-01-' + String(5 + i).padStart(2, '0'), done: false, exercises: i % 7 ? [] : ids.map(id => ({ id, sets: '3×8' })) }));
    const lifts = ids.map(ex => ({ ex, step: { do: 'heavier', w: 50, r: null } }));
    const run = targets => workoutNext(days, lifts, { '': ids }, targets, {}, '2026-01-05', 10).cards.map(c => c.ex + (c.on ? '*' : '')).join('');
    const yes = ex => ({ ['2026-01-05|' + ex]: { do: 'heavier', w: 50, u: 1 }, ['2026-01-12|' + ex]: { do: 'heavier', w: 50, u: 1 } });
    assert.equal(run({}), 'abcd');
    assert.equal(run(yes('b')), 'ab*cd');
    assert.equal(run(yes('e')), 'abce*', 'an accepted one is never hidden');
  });

  test('next 2 weeks 6: the target in words', () => {
    const { workoutTargetText: say } = require('../public/sync-merge.js');
    assert.equal(say({ do: 'lighter', w: 45 }, false, 'Barbell', '3×8–10'), '45 lb, 3 sets of 8');
    assert.equal(say({ do: 'heavier', w: 45 }, false, 'Dumbbell', '3×8–10 each'), '45 lb, 3 sets of 8 each');
    assert.equal(say({ do: 'lessHelp', w: 40 }, true, 'Machine', '4×max'), '40 lb of help');
    assert.equal(say({ do: 'lessHelp', w: 0 }, true, 'Machine'), 'no help');
    assert.equal(say({ do: 'heavier', w: null }, false, 'Kettlebell'), 'one kettlebell heavier');
    assert.equal(say({ do: 'lighter', w: null }, false, 'Barbell'), 'about 10% lighter');
  });

  // Made-up numbers. days: newest last, ending on `end`.
  const watchDays = (end, hrv, sleep) => {
    const p = end.split('-').map(Number), n = Math.max(hrv.length, sleep.length);
    return Array.from({ length: n }, (_, i) => {
      const d = new Date(p[0], p[1] - 1, p[2] - (n - 1 - i));
      const date = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
      const at = list => { const v = list[list.length - n + i]; return v === undefined ? null : v; };
      return { date, hrv: at(hrv), sleepMin: at(sleep) };
    });
  };
  const watchCards = (days, weight, today = '2026-03-10') => require('../public/sync-merge.js').workoutWatchCards({ days, weight }, today);

  test('watch cards 1: protein comes from a weigh-in in the last 30 days', () => {
    const lb = (date, n = 220) => watchCards([], { date, lb: n }).protein;
    assert.deepEqual(lb('2026-03-10'), { grams: 160, lb: 220, date: '2026-03-10' });
    assert.equal(lb('2026-03-01', 150).grams, 110);
    assert.ok(lb('2026-02-09'), 'day 30 counts');
    assert.equal(lb('2026-02-08'), null);
    assert.equal(watchCards([], null).protein, null);
  });

  test('watch cards 2: sleep uses only the nights with data in the last 14', () => {
    const nights = list => watchCards(watchDays('2026-03-10', [], list), null).sleep;
    assert.deepEqual(nights([400, null, null, 440, 480]), { nights: 3, avg: 440, high: 480, low: 400 });
    assert.deepEqual(nights([999, ...Array(13).fill(420), 300]), { nights: 14, avg: 411, high: 420, low: 300 }, 'older nights are left out');
    assert.deepEqual(nights([400]), { nights: 1, avg: 400, high: 400, low: 400 });
    assert.deepEqual(nights([null, null]), { nights: 0, avg: null, high: null, low: null });
  });

  test('watch cards 3: HRV is low at 20% under the 10-day average, judged on the last two readings', () => {
    const hrv = list => watchCards(watchDays('2026-03-10', list, []), null).hrv;
    const line = list => { const h = hrv(list); return h.avg + ' ' + h.last.map(r => r.date.slice(-2) + (r.low ? ' low' : '')).join(', '); };
    assert.equal(line(Array(10).fill(50)), '50 09, 10');
    assert.equal(line([60, 60, 60, 60, 60, 60, 60, 60, 35, 35]), '55 09 low, 10 low');
    assert.equal(line([60, 60, 60, 60, 60, 60, 60, 60, 35, 60]), '58 09 low, 10');
    // Two days off are skipped, on either side of the newest reading.
    assert.equal(line([60, 60, 60, 60, 60, 60, 35, null, null, 35]), '54 07 low, 10 low');
    assert.equal(line([60, 60, 60, 60, 60, 60, 60, 35, null, null]), '57 07, 08 low');
    assert.deepEqual(hrv([50, 50, 50, 50]), { avg: null, last: [] });
    assert.equal(line([10, 10, ...Array(10).fill(50)]), '50 09, 10', 'older days are left out');
  });

  test('watch cards 4: days that failed to load leave protein standing', () => {
    const c = watchCards(null, { date: '2026-03-10', lb: 220 });
    assert.deepEqual([c.protein.grams, c.sleep, c.hrv], [160, null, null]);
  });

  test('results 7: the panel draws the week and last workout, escaped, and skips a redraw', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const fn = src.match(/^function renderFitness\(\)\{[\s\S]*?^\}/m)[0];
    let writes = 0, html = '';
    const box = { set innerHTML(v) { writes++; html = v; }, get innerHTML() { return html; } };
    const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const draw = (hist, ready = true) => new Function('document', 'workoutSummary', '_woHistoryCapture', '_woHist', '_woLocalDayKey', 'esc', fn + ';function _fitTrendsHtml(){return "";}function _fitCardioHtml(){return "";}renderFitness();')(
      { getElementById: () => box }, workoutSummary, () => ready, hist, () => TODAY, esc);
    draw({ items: [], workouts: [] });
    assert.match(html, /will show here/);
    const h = { items: [sets('a', '2026-01-05')], workouts: [lift('2026-01-06', { workoutName: 'Day <b>', start: '2026-01-06T17:10:00-05:00' })] };
    draw(h); draw(h);
    assert.equal(writes, 2, 'same results are not drawn twice');
    assert.match(html, /2 workouts</); assert.match(html, /2 lifting</); assert.match(html, /Day &lt;b>/); assert.match(html, /, 50 min</);
    draw({ items: [], workouts: [] }, false);
    assert.equal(writes, 2, 'nothing is drawn while another account is loading');
  });
}

// ── Strength trends (docs/plans/workout-tool.md, step 10b) ───────────────
{
  const { workoutTrends } = require('../public/sync-merge.js');
  const TODAY = '2026-01-07';
  const KINDS = { lift: { name: 'Lift' }, pull: { name: 'Pull', help: true }, hold: { name: 'Hold', timed: true }, other: { name: 'Other' } };
  // '50x10 45' = one set of 50 x 10 and one of 45 with no reps.
  const ses = (ex, date, text, u) => ({ id: ex + '|' + date, ex, date, sets: text.split(' ').map(t => { const [w, r = ''] = t.split('x'); return { w, r, ...(u ? { u } : {}) }; }) });
  const trend = (...items) => workoutTrends({ items, workouts: [] }, TODAY, KINDS);
  const one = (ex, before, after) => trend(ses(ex, '2026-01-02', before), ses(ex, '2026-01-05', after))[0];

  test('trends 1: heaviest set wins, then reps', () => {
    assert.equal(one('lift', '45x10', '50x8').trend, 'up');
    assert.equal(one('lift', '50x8', '50x10').trend, 'up');
    assert.equal(one('lift', '50x8', '50x8').trend, 'same');
    assert.equal(one('lift', '50x8', '45x12').trend, 'down');
    assert.deepEqual(one('lift', '9x5', '40x10 100x5 90x8').now, { w: 100, r: 5 }, 'numbers, not text');
  });

  test('trends 2: less help is better, and blank help is not zero help', () => {
    assert.equal(one('pull', '60x8', '50x6').trend, 'up');
    assert.equal(one('pull', '50x8', '60x10').trend, 'down');
    assert.equal(one('pull', '10x3', '0x3').trend, 'up');
    assert.deepEqual(one('pull', '60x8', 'x9 50x6').now, { w: 50, r: 6 });
  });

  test('trends 3: bodyweight uses reps; holds use seconds and skip old times in the weight box', () => {
    assert.equal(one('lift', 'x10', 'x12').trend, 'up');
    assert.equal(one('hold', 'x40', 'x30').trend, 'down');
    const t = one('hold', '60', 'x30');
    assert.deepEqual([t.trend, t.was, t.now], ['first', null, { w: 0, r: 30 }]);
    assert.equal(trend(ses('lift', '2026-01-05', '50')).length, 0, 'no reps, nothing to compare');
  });

  test('trends 4: today waits for a completed lifting workout', () => {
    const items = [ses('lift', '2026-01-05', '50x10'), ses('lift', TODAY, '20x10')];
    assert.equal(workoutTrends({ items, workouts: [] }, TODAY, KINDS)[0].trend, 'first');
    const cardio = { id: 'c', type: 'cardio', date: TODAY, end: TODAY + 'T09:00:00-05:00' };
    assert.equal(workoutTrends({ items, workouts: [cardio] }, TODAY, KINDS)[0].trend, 'first');
    assert.equal(workoutTrends({ items, workouts: [{ ...cardio, type: 'lift' }] }, TODAY, KINDS)[0].trend, 'down');
  });

  test('trends 5: last two sessions only, newest first, in the order logged; unknown and undated left out', () => {
    const t = trend(ses('lift', '2025-12-01', '90x5'), ses('lift', '2026-01-05', '50x5', 20), ses('lift', '2026-01-02', '45x5'),
      ses('pull', '2026-01-05', '50x5', 10), ses('other', '2026-01-06', '5x5'), ses('hold', '', 'x30'), ses('retired', '2026-01-06', '5x5'));
    assert.deepEqual(t.map(x => x.ex), ['other', 'pull', 'lift']);
    assert.equal(t[2].trend, 'up');
    assert.deepEqual(t[2].was, { w: 45, r: 5 });
    assert.deepEqual(workoutTrends(null, TODAY, KINDS), []);
  });

  test('trends 6: the panel shows five, then all, with the right units', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const grab = n => src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm'))[0];
    const draw = (items, all, kinds) => new Function('workoutTrends', '_woHist', 'WO_EXERCISES', '_fitAll', 'esc',
      grab('_fitSetText') + grab('_fitTrendsHtml') + ';return _fitTrendsHtml("' + TODAY + '");')(workoutTrends, { items, workouts: [] }, kinds, all, String);
    const html = draw([ses('lift', '2026-01-02', '45x10'), ses('lift', '2026-01-05', '50x10'), ses('pull', '2026-01-05', '50x6'), ses('hold', '2026-01-05', 'x30'), ses('other', '2026-01-05', 'x1')], false, KINDS);
    for (const s of ['50 lb × 10, was 45 lb × 10', '50 lb of help × 6', '30 sec', '1 rep<', '>Up<', '>First time<']) assert.ok(html.includes(s), s + ' in ' + html);
    assert.ok(!html.includes('<button'), 'no button for five or fewer');
    const many = Object.fromEntries([...'abcdefg'].map(k => [k, { name: k }])), items = Object.keys(many).map(k => ses(k, '2026-01-05', '5x5'));
    const rows = h => h.split('class="fit-trend"').length - 1;
    assert.equal(rows(draw(items, false, many)), 5); assert.ok(draw(items, false, many).includes('Show all 7'));
    assert.equal(rows(draw(items, true, many)), 7); assert.ok(draw(items, true, many).includes('Show fewer'));
    assert.equal(draw([], false, many), '');
  });
}

// ── Cardio totals (docs/plans/workout-tool.md, step 10c) ─────────────────
{
  const { workoutCardio } = require('../public/sync-merge.js');
  const TODAY = '2026-01-28';   // a Wednesday: week from the 26th, 4 weeks from the 5th
  let n = 0;
  const cardio = (date, type, nums) => ({ id: 'c' + n++, type: 'cardio', workoutName: 'Cardio: ' + type, date, end: date + 'T18:00:00-05:00', cardio: { type: 'cardio_' + type, ...nums } });
  const total = (...workouts) => workoutCardio({ items: [], workouts }, TODAY);

  test('cardio 1: this week and four whole weeks, edges included', () => {
    const t = total(cardio('2026-01-04', 'Run', { min: '99' }), cardio('2026-01-05', 'Run', { min: '20' }),
      cardio('2026-01-25', 'Run', { min: '30' }), cardio('2026-01-26', 'Run', { min: '40' }), cardio('2026-01-29', 'Run', { min: '99' }));
    assert.deepEqual([t.week, t.month], [{ min: 40, n: 1 }, { min: 90, n: 3 }]);
  });

  test('cardio 2: split by type, most minutes first, with typed miles only', () => {
    const t = total(cardio('2026-01-26', 'Run', { min: '20', mi: '1.1' }), cardio('2026-01-27', 'Run', { min: '20.5', mi: '2.2' }),
      cardio('2026-01-27', 'Walk', { min: '60', mph: '3' }));
    assert.deepEqual(t.types, [{ name: 'Walk', min: 60, n: 1, mi: 0 }, { name: 'Run', min: 41, n: 2, mi: 3.3 }]);
  });

  test('cardio 3: lifting, recovery and bad numbers add nothing', () => {
    const t = total({ id: 'l', type: 'lift', date: '2026-01-26', end: '2026-01-26T18:00:00-05:00' },
      { id: 'r', type: 'recovery', date: '2026-01-26', timestamp: '2026-01-26T18:00:00Z' }, cardio('2026-01-26', 'Run', { min: 'abc', mi: '-4' }));
    assert.deepEqual(t.month, { min: 0, n: 1 }); assert.equal(t.types[0].mi, 0);
    assert.deepEqual(workoutCardio(null, TODAY), { week: { min: 0, n: 0 }, month: { min: 0, n: 0 }, types: [] });
  });

  test('cardio 4: the panel shows totals, or what to do when there are none', () => {
    const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
    const fn = src.match(/^function _fitCardioHtml\([\s\S]*?^\}/m)[0];
    const draw = workouts => new Function('workoutCardio', '_woHist', 'esc', fn + ';return _fitCardioHtml("' + TODAY + '");')(
      workoutCardio, { items: [], workouts }, t => String(t).replace(/</g, '&lt;'));
    assert.match(draw([]), /Finish a cardio session/);
    const html = draw([cardio('2026-01-20', 'Run<', { min: '25', mi: '2' }), cardio('2026-01-21', 'Run<', { min: '25' })]);
    for (const s of ['none yet', '50 min, 2 sessions', 'Run&lt;', '2 mi']) assert.ok(html.includes(s), s + ' in ' + html);
    assert.match(draw([cardio('2026-01-27', 'Walk', { min: '30' })]), /30 min, 1 session</);
  });
}

// ── Where each lift stands (docs/plans/fitness-dashboard.md, step 6) ─────
{
  const { workoutLifts } = require('../public/sync-merge.js');
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const tables = ['WO_EXERCISES', 'WO_EQUIPMENT', 'WO_PROGRAM', 'WO_PROGRAM_BODYSPLIT', 'WO_PROGRAM_BODYWEIGHT', 'WO_PROGRAM_KETTLEBELL'];
  const wo = new Function(tables.map(n => src.match(new RegExp('^var ' + n + '=[\\s\\S]*?^[\\]}];', 'm'))[0]).join('\n') + '\n'
    + src.match(/^function _woEquip\([\s\S]*?^\}/m)[0] + ';return {' + tables.join(',') + ',_woEquip};')();
  // Monday to Sunday: lifting on Monday, Wednesday and Friday, as in WO_DAYS.
  const week = (a, b, c) => [a, [], b, [], c, [], []].map(exercises => ({ exercises }));
  const plan = (a, b, c) => week(a[0].exercises, b[1].exercises, c[2].exercises);
  const HOME = plan(wo.WO_PROGRAM, wo.WO_PROGRAM, wo.WO_PROGRAM_BODYWEIGHT);
  const TODAY = '2026-01-28', MON = '2026-01-19';
  // '100x8 90x6 x12 -' : weight and reps, no weight, a blank set. Made-up numbers.
  const sets = text => text.split(' ').map(x => (x === '-' ? { w: '', r: '' } : { w: x.split('x')[0], r: x.split('x')[1] }));
  const rec = (ex, text, date = MON) => ({ ex, date, sets: sets(text) });
  const lifts = (items, days = HOME, workouts = []) => workoutLifts({ items, workouts }, TODAY, days, wo.WO_EXERCISES, wo._woEquip);
  const says = (ex, text, days) => {
    const { status, step } = lifts([rec(ex, text)], days)[0];
    return [status, step && step.do, step && step.w, step && step.r].join(' ').trim();
  };

  test('lifts 1: short, on track and ready', () => {
    assert.equal(says('db_bench', '100x8 100x8 100x7 100x5'), 'short stay 100 6');
    assert.equal(says('db_bench', '100x8 100x8 100x7 100x4'), 'short stay 100 6');
    assert.equal(says('db_bench', '100x8 100x8 100x7 100x3'), 'short lighter 90');
    assert.equal(says('db_bench', '100x5 100x6 100x6 100x6'), 'track aim  8', 'only the last set makes it short');
    assert.equal(says('db_bench', '100x8 100x8 100x8 100x7'), 'track aim  8');
    assert.equal(says('db_bench', '100x8 100x9 100x8 100x8'), 'ready heavier 105');
    assert.equal(says('db_bench', '80x8 90x8 100x8 95x8'), 'ready heavier 105', 'adds to the heaviest set');
  });

  test('lifts 2: ready needs every planned set, and added sets never count', () => {
    assert.equal(says('db_bench', '100x8 100x8'), 'track allSets  4');
    assert.equal(says('db_bench', '100x8 - 100x8 100x8 100x8'), 'track allSets  4', 'an added set does not fill a blank one');
    assert.equal(says('db_bicep_curl', '20x12 20x12 20x3'), 'ready heavier 25');
    const row = lifts([rec('db_bicep_curl', '20x12 20x12 20x3')])[0];
    assert.equal(row.sets.length, 3, 'the added set is still shown');
    assert.deepEqual(row.range, { n: 2, lo: 10, hi: 12 });
  });

  test('lifts 3: weight steps and rounding', () => {
    assert.equal(says('goblet_squat', '50x10 50x10 50x10'), 'ready heavier 60');
    assert.equal(says('trap_bar_dl', '150x10 150x10 150x10 150x10'), 'ready heavier 160');
    assert.equal(says('reverse_lunge', '20x10 20x10 20x10'), 'ready heavier 25');
    // 10% less, down to a whole 5 lb, and never to nothing.
    for (const [from, to] of [[100, 90], [105, 90], [115, 100], [45, 40], [20, 15], [10, 5]])
      assert.equal(says('db_shoulder_press', `${from}x5`), 'short lighter ' + to);
    assert.equal(says('db_shoulder_press', '5x5'), 'short stay 5 8');
    assert.equal(says('db_shoulder_press', 'x5'), 'short lighter', 'no weight typed, so no number');
    assert.equal(says('db_shoulder_press', 'x10 x10 x10'), 'ready heavier');
    // A single number is both ends of the range. Kettlebells move by the bell.
    assert.equal(says('kb_swing', '35x8 35x8 35x8'), 'ready heavier');
    assert.equal(says('kb_swing', '35x8 35x8 35x7'), 'short stay 35 8');
    assert.equal(says('kb_swing', '35x8 35x8 35x5'), 'short lighter');
  });

  test('lifts 4: help runs backward; holds and bodyweight have no weight to add', () => {
    assert.equal(says('pullups', '50x10 50x10 50x10'), 'ready lessHelp 45');
    assert.equal(says('pullups', '60x10 50x10 55x10'), 'ready lessHelp 45', 'from the least help');
    assert.equal(says('pullups', '50x6 50x5 50x3'), 'short lighter 55', 'more help');
    assert.equal(says('pullups', '3x10 3x10 3x10'), 'ready lessHelp 0');
    assert.equal(says('pullups', '0x10 0x10 0x10'), 'ready harder');
    assert.equal(says('pullups', 'x10 x10 x10'), 'ready lessHelp', 'blank help is not zero help');
    assert.equal(says('plank', 'x45 x50 x45'), 'ready longer');
    assert.equal(says('plank', 'x45 x40 x10'), 'short stay  30');
    assert.equal(says('push_up', 'x20 x20 x20'), 'ready harder');
    assert.equal(says('push_up', 'x20 x12 x5'), 'short stay  12');
    // The Bodyweight style plans box squats with no weight, though the list says Dumbbell.
    assert.equal(lifts([rec('box_squat', 'x15 x15 x15')])[0].eq, 'Bodyweight');
    assert.equal(says('box_squat', 'x15 x15 x15'), 'ready harder');
  });

  test('lifts 5: no status outside the plan or without a range, and cardio is left out', () => {
    const clean = lifts([rec('kb_clean_press', '35x8 35x8 35x8')])[0];
    assert.deepEqual([clean.eq, clean.range, clean.status, clean.step, clean.sets.length], ['Kettlebell', null, null, null, 3]);
    const split = plan(wo.WO_PROGRAM_BODYSPLIT, wo.WO_PROGRAM_BODYSPLIT, wo.WO_PROGRAM_BODYSPLIT);
    assert.equal(lifts([rec('pullups', '50x10 50x10')], split)[0].status, null, '4×max has no range');
    assert.deepEqual(lifts([rec('cardio_intervals', 'x15'), rec('step_mill', 'x15'), rec('gone', '10x8'), rec('constructor', '10x8')]), []);
    assert.deepEqual(lifts([]), []); assert.deepEqual(workoutLifts(null, TODAY, HOME, wo.WO_EXERCISES, wo._woEquip), []);
  });

  test('lifts 6: the last session counts, and today waits for a completed lifting workout', () => {
    const items = [rec('db_bench', '90x8 90x8 90x8 90x8', '2026-01-12'), rec('db_bench', '100x3'), rec('db_bench', '10x1', '2026-01-29'),
      rec('db_bench', '100x- -', '2026-01-26'), rec('db_bench', '10x1', ''), rec('db_bench', '110x8 110x8 110x8 110x6', TODAY)];
    assert.deepEqual(lifts(items).map(r => r.date), [MON]);
    const done = [{ id: 'w', type: 'lift', date: TODAY, end: TODAY + 'T18:00:00-05:00' }];
    const frozen = JSON.stringify(items);
    assert.deepEqual(lifts(items, HOME, done).map(r => r.date + ' ' + r.status), [TODAY + ' track']);
    assert.equal(JSON.stringify(items), frozen, 'inputs are untouched');
  });

  test('lifts 7: an exercise planned on two days uses the range of the day it was done', () => {
    const two = week([{ id: 'push_up', sets: '4×10–20' }], [], [{ id: 'push_up', sets: '3×12–15' }]);
    const range = date => lifts([rec('push_up', 'x12', date)], two)[0].range.hi;
    assert.deepEqual([range('2026-01-19'), range('2026-01-23'), range('2026-01-24')], [20, 15, 20]);
  });

  test('lifts 8: short first, then on track, ready and no status', () => {
    const rows = lifts([rec('kb_clean_press', '35x8', '2026-01-23'), rec('db_bench', '100x8 100x8 100x8 100x8'), rec('goblet_squat', '50x8 50x8 50x8'),
      rec('pullups', '50x7 50x7 50x7', '2026-01-21'), rec('face_pull', '30x5', '2026-01-21')]);
    assert.deepEqual(rows.map(r => r.ex), ['face_pull', 'pullups', 'goblet_squat', 'db_bench', 'kb_clean_press']);
  });

  test('lifts 9: every planned set text gives a range, apart from max sets', () => {
    const all = tables.slice(2).flatMap(n => wo[n]).flatMap(d => d.exercises).filter(e => wo._woEquip(e.id) !== 'Cardio');
    for (const e of all) {
      const { range } = lifts([rec(e.id, '10x1')], week([e], [], []))[0];
      if (/max/.test(e.sets)) { assert.equal(range, null); continue; }
      assert.ok(range && range.n > 0 && range.lo > 0 && range.hi >= range.lo, e.id + ' ' + e.sets);
    }
  });
}

test('workout minutes: a day adds up its recorded workouts, and a missing length adds nothing', () => {
  const { workoutWatchMinutes } = require('../public/sync-merge.js');
  assert.deepEqual(workoutWatchMinutes([{ date: '2026-01-05', min: 30 }, { date: '2026-01-05', min: 15 }, { date: '2026-01-06', min: null },
    { date: '2026-01-07', min: 40 }, { min: 5 }, null]), { '2026-01-05': 45, '2026-01-07': 40 });
  assert.deepEqual(workoutWatchMinutes(null), {});
});

// Day choices (docs/plans/fitness-dashboard.md, "Day choices"). 2026-01-05 is a Monday.
{
  const { workoutDayPlan, workoutWeekOf, workoutDayChange, workoutLifts } = require('../public/sync-merge.js');
  const src = readFileSync(new URL('../public/legacy.js', import.meta.url), 'utf8');
  const WEEK = new Function(src.match(/^var WO_DAYS=[\s\S]*?^\];/m)[0] + ';return WO_DAYS;')();
  const [MON, TUE, WED, THU, FRI, SAT, SUN] = ['05', '06', '07', '08', '09', '10', '11'].map(d => '2026-01-' + d);
  const A = 0, B = 1, C = 2;
  // Applies a change and returns the week in short: 'A walk B walk C walk rest'.
  const apply = (days, date, type, prog, done = {}, today = MON) => {
    const c = workoutDayChange(days, WEEK, date, type, prog, done, today);
    return { days: { ...days, ...c.set }, moves: c.moves, set: c.set };
  };
  const week = (days, date = MON) => workoutWeekOf(date).map(d => { const p = workoutDayPlan(days, d, WEEK); return p.type === 'lift' ? 'ABC'[p.prog] : p.type; }).join(' ');

  test('day choices 1: the standard week, and a week starts on Monday', () => {
    assert.equal(week({}), 'A walk B walk C walk rest');
    assert.equal(week(undefined), 'A walk B walk C walk rest');
    assert.deepEqual(workoutWeekOf(SUN), [MON, TUE, WED, THU, FRI, SAT, SUN]);
    assert.equal(workoutWeekOf('2026-03-10')[0], '2026-03-09', 'across the clock change');
    assert.equal(week({ [TUE]: { t: 'lift', p: 7 }, [WED]: null, [THU]: { t: 'x' } }), 'A walk B walk C walk rest', 'bad entries are ignored');
  });

  test('day choices 2: movement and rest swap freely and touch no other day', () => {
    const r = apply({}, TUE, 'rest');
    assert.equal(week(r.days), 'A rest B walk C walk rest');
    assert.equal(week(r.days, '2026-01-12'), 'A walk B walk C walk rest', 'next week is untouched');
    assert.equal(week(apply(r.days, TUE, 'walk').days), 'A walk B walk C walk rest');
    assert.deepEqual(apply({}, SUN, 'rest').set, {}, 'the same choice saves nothing');
  });

  test('day choices 3: lifting on an off day trades with the day that had it', () => {
    const r = apply({}, THU, 'lift', B, { [MON]: true }, THU);
    assert.equal(week(r.days), 'A walk walk B C walk rest');
    assert.deepEqual(r.moves, [{ prog: B, from: WED, to: THU }]);
    assert.equal(week(apply({}, SUN, 'lift', C, {}, SUN).days), 'A walk B walk rest walk C');
  });

  test('day choices 4: two lifting days trade, but nothing is put on a day already past', () => {
    const r = apply({}, WED, 'lift', C, { [MON]: true }, WED);
    assert.equal(week(r.days), 'A walk C walk B walk rest');
    assert.deepEqual(r.moves, [{ prog: C, from: FRI, to: WED }, { prog: B, from: WED, to: FRI }]);
    assert.equal(week(apply({}, FRI, 'lift', B, { [MON]: true }, FRI).days), 'A walk rest walk B walk rest');
  });

  test('day choices 5: a finished workout stays on its day', () => {
    const again = apply({}, TUE, 'lift', A, { [MON]: true }, TUE);
    assert.equal(week(again.days), 'A A B walk C walk rest');
    assert.deepEqual(again.moves, []);
    // A second workout on a day whose own is done: the done one isn't handed over.
    assert.equal(week(apply({}, MON, 'lift', B, { [MON]: true }, MON).days), 'B walk rest walk C walk rest');
  });

  test('day choices 6: resting takes the workout off, and it can be picked on another day', () => {
    const off = apply({}, WED, 'rest', undefined, {}, WED);
    assert.equal(week(off.days), 'A walk rest walk C walk rest');
    assert.equal(week(apply(off.days, WED, 'walk').days), 'A walk walk walk C walk rest');
    const later = apply(off.days, SAT, 'lift', B, {}, SAT);
    assert.equal(week(later.days), 'A walk rest walk C B rest');
    assert.deepEqual(later.moves, [{ prog: B, from: WED, to: SAT }]);
    assert.equal(workoutDayPlan(later.days, WED, WEEK).off, null, 'it can only follow once');
    assert.equal(week(apply(off.days, WED, 'lift', B, {}, WED).days), 'A walk B walk C walk rest', 'or put back');
  });

  test('day choices 7: every sequence of taps keeps each unfinished workout at most once', () => {
    const dates = workoutWeekOf(MON), taps = [['walk'], ['rest'], ['lift', A], ['lift', B], ['lift', C]];
    let days = {}, seed = 7;
    const pick = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let i = 0; i < 2000; i++) {
      const [type, prog] = taps[pick(5)], date = dates[pick(7)];
      days = apply(days, date, type, prog, {}, dates[pick(7)]).days;
      const plan = workoutDayPlan(days, date, WEEK);
      assert.deepEqual([plan.type, plan.prog], [type, prog === undefined ? null : prog]);
      const all = week(days).split(' ').filter(x => x.length === 1);
      assert.equal(new Set(all).size, all.length, week(days));
    }
  });

  test('day choices 8: sync keeps both devices\' choices, and the newer tap wins', () => {
    const m = (a, b) => reconcileSync({ workoutDays: a }, { workoutDays: b }).workoutDays;
    const both = (a, b, want) => { assert.deepEqual(m(a, b), want); assert.deepEqual(m(b, a), want); };
    const rest = { t: 'rest', p: B, u: 10 }, walk = { t: 'walk', p: B, u: 20 };
    both({ [WED]: rest }, { [THU]: walk }, { [WED]: rest, [THU]: walk });
    both({ [WED]: rest }, { [WED]: walk }, { [WED]: walk });
    both({ [WED]: rest }, { [WED]: { ...walk, u: 10 } }, { [WED]: { ...walk, u: 10 } });
    both({ [WED]: rest }, undefined, { [WED]: rest });
    assert.ok(!('workoutDays' in reconcileSync({}, {})), 'none, no key');
  });

  // The REAL picker code from legacy.js.
  const grab = n => { const f = src.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); assert.ok(f, n + ' found'); return f[0]; };
  const device = (state, now) => new Function('state', 'save', 'Date', 'WO_TRACKS', grab('_woProgram') + grab('_woSaveDays') + ';return _woSaveDays;')(
    state, () => { state.saves = (state.saves || 0) + 1; }, { now: () => now },
    { primary: { program: [{ exercises: [{ id: 'squat' }] }, { exercises: [{ id: 'row' }, { id: 'plank' }] }, { exercises: [{ id: 'press' }, { id: 'plank' }] }] } });

  test('day choices 9: added sets and accepted weights follow a workout that trades days', () => {
    const state = {
      workoutAdds: { [WED + '|row']: { n: 2, u: 9000 }, [WED + '|plank']: { n: 1, u: 1 }, [FRI + '|plank']: { n: 3, u: 1 }, [MON + '|squat']: { n: 1, u: 1 } },
      workoutTargets: { [WED + '|row']: { do: 'heavier', w: 60, u: 1 } } };
    device(state, 5000)(apply({}, WED, 'lift', C, {}, WED));
    assert.deepEqual(state.workoutDays, { [WED]: { t: 'lift', p: C, u: 5000 }, [FRI]: { t: 'lift', p: B, u: 5000 } });
    assert.deepEqual(state.workoutAdds, {
      [WED + '|row']: { n: 0, u: 9001 }, [FRI + '|row']: { n: 2, u: 5000 },   // later than the tap it replaces
      [WED + '|plank']: { n: 3, u: 5000 }, [FRI + '|plank']: { n: 1, u: 5000 }, [MON + '|squat']: { n: 1, u: 1 } });
    assert.deepEqual(state.workoutTargets, { [WED + '|row']: { do: '', w: null, u: 5000 }, [FRI + '|row']: { do: 'heavier', w: 60, u: 5000 } });
    assert.equal(state.saves, 1);
  });

  test('day choices 10: a lift done on a swapped day keeps the rep range of its own workout', () => {
    const slot = sets => [{ id: 'press', sets }];
    const days = [slot('3×5–6'), [], [], [], slot('3×12–15'), [], []].map(exercises => ({ exercises }));
    const h = { workouts: [], items: [{ ex: 'press', date: SAT, sets: [{ w: '50', r: '13' }, { w: '50', r: '13' }, { w: '50', r: '13' }] }] };
    const run = planOn => workoutLifts(h, '2026-01-20', days, { press: {} }, () => 'Barbell', planOn)[0].range;
    assert.equal(run().hi, 6, 'by weekday alone it falls back to the first');
    assert.equal(run(d => (d === SAT ? slot('3×12–15') : [])).hi, 15);
    assert.equal(run(() => []).hi, 6);
  });
}
