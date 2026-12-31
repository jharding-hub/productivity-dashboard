// Two-client Firestore-emulator integration test for the reminder/task
// resurrection fix (see CLAUDE.md "Sync invariants" and public/sync-merge.js).
//
// sync-merge.test.mjs already covers reconcileSync as a pure function on
// plain JS objects. This file is the one rung up: it drives the REAL
// reconcileSync against an ACTUAL Firestore emulator doc, through the same
// `state: JSON.stringify(...)` blob shape and firestore.rules the production
// app uses — the "NOT verified: live two-device Firestore path" gap noted
// in the resurrection-fix writeup.
//
// It does NOT exercise legacy.js's save()/load()/onSnapshot glue directly
// (that code is DOM- and global-coupled) — it replicates their contract:
// read the cloud blob, reconcile against local, write the merged blob back.
// A regression in that contract (not just in reconcileSync itself) would
// show up here.
//
// Run via: npm run test:sync-e2e   (needs Java for the Firestore emulator)
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, runTransaction, setDoc } from 'firebase/firestore';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { reconcileSync, mergeWorkoutHistory, sameWorkoutHistory } = require('../public/sync-merge.js');

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-centerpost',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  });
});

after(async () => { await testEnv.cleanup(); });

beforeEach(async () => { await testEnv.clearFirestore(); });

// Two devices signed into the SAME account — matching the real scenario
// (cross-device resurrection), not two different users.
const deviceA = () => testEnv.authenticatedContext('alice').firestore();
const deviceB = () => testEnv.authenticatedContext('alice').firestore();

const DASH = (db) => doc(db, 'users/alice/data/dashboard');

async function readState(db) {
  const snap = await getDoc(DASH(db));
  return snap.exists() ? JSON.parse(snap.data().state) : {};
}
async function writeState(db, stateObj) {
  await setDoc(DASH(db), { state: JSON.stringify(stateObj) });
}

const rem = (id, extra = {}) => Object.assign({ id, text: id, date: '', time: '' }, extra);

describe('two-client sync via the real Firestore emulator', () => {
  it('a stale client writing after a delete does not resurrect the deleted reminder', async () => {
    const A = deviceA(), B = deviceB();

    // Both devices start holding the same three reminders.
    await writeState(A, { reminders: [rem('X'), rem('Y'), rem('Z')], _tombstones: {}, _updatedAt: 1000 });

    // Device B captures its snapshot NOW, before A's delete — this is the
    // "stale tab" precondition that used to cause the bug.
    const localB = await readState(B);

    // Device A dismisses X: removed from the array, recorded as a tombstone,
    // written back (this is exactly what _tombstone(id) + save() do).
    const localA = await readState(A);
    const afterDeleteA = Object.assign({}, localA, {
      reminders: localA.reminders.filter(r => r.id !== 'X'),
      _tombstones: Object.assign({}, localA._tombstones, { X: new Date().toISOString() }),
      _updatedAt: 2000,
    });
    await writeState(A, afterDeleteA);

    // Device B "receives" A's update (the onSnapshot equivalent): re-fetch
    // the cloud doc and reconcile against its own stale local copy using the
    // REAL reconcileSync — this is the exact call load()/onSnapshot make.
    const cloudNow = await readState(B);
    const merged = reconcileSync(localB, cloudNow);
    const bLocalAfterMerge = Object.assign({}, localB, merged, {
      _updatedAt: Math.max(localB._updatedAt || 0, cloudNow._updatedAt || 0),
    });

    // The reconciled in-memory state on B must NOT have resurrected X.
    assert.equal(bLocalAfterMerge.reminders.find(r => r.id === 'X'), undefined);
    assert.ok(bLocalAfterMerge._tombstones.X);

    // B's own subsequent save() pushes this reconciled state back.
    await writeState(B, bLocalAfterMerge);

    // A fresh read (a third device, or A reloading) must still not see X.
    const final = await readState(A);
    assert.equal(final.reminders.find(r => r.id === 'X'), undefined);
    assert.ok(final.reminders.find(r => r.id === 'Y'));
    assert.ok(final.reminders.find(r => r.id === 'Z'));
  });

  it('concurrent adds from both devices both survive (union by id)', async () => {
    const A = deviceA(), B = deviceB();

    await writeState(A, { reminders: [rem('Y')], _tombstones: {}, _updatedAt: 1000 });

    // B captures its snapshot before A's add.
    const localB = await readState(B);

    // A adds W, unaware of anything B is about to do.
    const localA = await readState(A);
    const afterAddA = Object.assign({}, localA, {
      reminders: localA.reminders.concat([rem('W')]),
      _updatedAt: 1100,
    });
    await writeState(A, afterAddA);

    // B independently adds V to ITS OWN (still W-less) local copy.
    const localBWithV = Object.assign({}, localB, {
      reminders: localB.reminders.concat([rem('V')]),
      _updatedAt: 1050,
    });

    // B reconciles against the now-current cloud (which has W) before writing.
    const cloudNow = await readState(B);
    const merged = reconcileSync(localBWithV, cloudNow);
    const bLocalAfterMerge = Object.assign({}, localBWithV, merged, {
      _updatedAt: Math.max(localBWithV._updatedAt || 0, cloudNow._updatedAt || 0),
    });
    await writeState(B, bLocalAfterMerge);

    const final = await readState(A);
    const ids = final.reminders.map(r => r.id).sort();
    assert.deepEqual(ids, ['V', 'W', 'Y']);
  });

  it('workout sets logged on both devices survive the round trip (made-up numbers)', async () => {
    const A = deviceA(), B = deviceB();
    const D = '2026-01-05', none = { w: '', r: '' };
    await writeState(A, { workoutLog: {}, _updatedAt: 1000 });
    const localB = await readState(B);

    // A logs set 1 and saves. B, not having seen it, logs set 2.
    await writeState(A, { workoutLog: { squat: { cur: [{ w: '100', r: '10', u: 2000 }, none, none], curDate: D } }, _updatedAt: 2000 });
    localB.workoutLog = { squat: { cur: [none, { w: '110', r: '8', u: 2500 }, none], curDate: D } };
    localB._updatedAt = 2500;

    // B receives A's save, merges, and saves back.
    await writeState(B, Object.assign({}, localB, reconcileSync(localB, await readState(B))));
    const final = await readState(A);
    assert.deepEqual(final.workoutLog.squat.cur.map(s => s.w + '/' + s.r), ['100/10', '110/8', '/']);
  });

  it('added sets: a removal on one device survives a stale save from the other', async () => {
    const A = deviceA(), B = deviceB(), K = '2026-01-05|squat', K2 = '2026-01-07|row';
    await writeState(A, { workoutAdds: { [K]: { n: 3, u: 1000 } }, _updatedAt: 1000 });
    const localB = await readState(B);

    // A takes the sets off. B, still holding them, adds others and saves later.
    await writeState(A, { workoutAdds: { [K]: { n: 0, u: 2000 } }, _updatedAt: 2000 });
    localB.workoutAdds[K2] = { n: 1, u: 2500 };
    localB._updatedAt = 2500;

    await writeState(B, Object.assign({}, localB, reconcileSync(localB, await readState(B))));
    const final = await readState(A);
    assert.deepEqual(final.workoutAdds, { [K]: { n: 0, u: 2000 }, [K2]: { n: 1, u: 2500 } });
  });

  it('day choices: a change on one device survives a stale save from the other', async () => {
    const A = deviceA(), B = deviceB(), D1 = '2026-01-05', D2 = '2026-01-07';
    await writeState(A, { workoutDays: { [D1]: { t: 'rest', p: 0, u: 1000 } }, _updatedAt: 1000 });
    const localB = await readState(B);
    await writeState(A, { workoutDays: { [D1]: { t: 'lift', p: 0, u: 2000 } }, _updatedAt: 2000 });
    localB.workoutDays[D2] = { t: 'walk', p: 1, u: 2500 };
    localB._updatedAt = 2500;
    await writeState(B, Object.assign({}, localB, reconcileSync(localB, await readState(B))));
    const final = await readState(A);
    assert.deepEqual(final.workoutDays, { [D1]: { t: 'lift', p: 0, u: 2000 }, [D2]: { t: 'walk', p: 1, u: 2500 } });
  });

  it('accepted weights: a removal on one device survives a stale save from the other', async () => {
    const A = deviceA(), B = deviceB(), K = '2026-01-05|squat', K2 = '2026-01-07|row';
    await writeState(A, { workoutTargets: { [K]: { do: 'lighter', w: 45, u: 1000 } }, _updatedAt: 1000 });
    const localB = await readState(B);
    await writeState(A, { workoutTargets: { [K]: { do: '', w: null, u: 2000 } }, _updatedAt: 2000 });
    localB.workoutTargets[K2] = { do: 'heavier', w: 60, u: 2500 };
    localB._updatedAt = 2500;
    await writeState(B, Object.assign({}, localB, reconcileSync(localB, await readState(B))));
    const final = await readState(A);
    assert.deepEqual(final.workoutTargets, { [K]: { do: '', w: null, u: 2000 }, [K2]: { do: 'heavier', w: 60, u: 2500 } });
  });

  it('workout history: two devices saving at once both land in the doc (made-up numbers)', async () => {
    const HIST = (db) => doc(db, 'users/alice/data/workoutHistory');
    const push = (db, mine) => runTransaction(db, async (tx) => {
      const snap = await tx.get(HIST(db));
      const cloud = snap.exists() ? snap.data() : { items: [], workouts: [] };
      const out = mergeWorkoutHistory(mine, cloud, true);
      if (!sameWorkoutHistory(out, cloud)) tx.set(HIST(db), { v: 1, items: out.items, workouts: out.workouts });
    });
    const D = '2026-01-05', none = { w: '', r: '' };
    const r = (ex, sets) => ({ id: ex + '|' + D, ex, date: D, sets });
    const A = deviceA(), B = deviceB();
    const mineA = { items: [r('squat', [{ w: '100', r: '10', u: 5 }, none])], workouts: [{ id: 'wkA' }] };
    const mineB = { items: [r('squat', [none, { w: '110', r: '8', u: 6 }]), r('press', [{ w: '60', r: '8', u: 6 }])], workouts: [{ id: 'wkB' }] };
    await Promise.all([push(A, mineA), push(B, mineB)]);
    const got = (await getDoc(HIST(A))).data();
    assert.deepEqual(got.items.map(x => x.id).sort(), ['press|' + D, 'squat|' + D]);
    assert.deepEqual(got.items.find(x => x.ex === 'squat').sets.map(s => s.w), ['100', '110']);
    assert.deepEqual(got.workouts.map(x => x.id).sort(), ['wkA', 'wkB']);
    // What Firestore hands back must count as "same", or every launch would write.
    assert.ok(sameWorkoutHistory(mergeWorkoutHistory(mineA, got, true), got));
  });
});
