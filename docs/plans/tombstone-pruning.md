# Plan: drop tombstones older than 90 days

Status: plan only. Nothing here is built. Written 2026-12-16 (Step 28).
Closes, when built: docs/legal/COMPLIANCE-GAPS.md **G-12** and the "Tombstones
are grow-only for now" note in CLAUDE.md "Sync invariants".

---

## 1. The problem in one paragraph

`state._tombstones` is a map of `{ id: deletedAtISO }`. Every delete and every
completion adds one entry, and nothing ever removes one. The whole map rides in
the single dashboard document (`users/{uid}/data/dashboard`), which Firestore
caps at 1 MiB. Each entry is roughly 40 to 60 bytes. At 30 deletes and
completions a day that is about 1.5 KB a day, or roughly 550 KB a year, which
on its own reaches the 700 KB warning in `_checkStateSize` (public/legacy.js,
around line 1634) in a little over a year. Keeping only the last 90 days holds
it near 135 KB at the same rate.

## 2. What a tombstone is protecting against

The merge (`reconcileSync` in public/sync-merge.js) **unions** every item array
by id. An item that one copy has and the other lacks survives the merge. The
tombstone is the only thing that tells the merge "the missing one is the right
one, this item was deleted". Remove the tombstone and the merge can no longer
tell "deleted elsewhere" apart from "added here and not uploaded yet".

### The failure case both options must handle

1. Day 0: the iPad syncs, then sits in a drawer, offline. Its local copy holds
   task X.
2. Day 5: on the Mac, X is deleted. The tombstone `X: day 5` is saved.
3. Day 95: the tombstone is now older than 90 days and is dropped.
4. Day 100: the iPad comes back online. Its local copy still has X. The cloud
   copy has no X **and no tombstone for X**.
5. The merge unions the two arrays. X is back on every device, and nothing in
   the data can say it should not be.

This is a resurrection. Neither option is safe until something replaces the
tombstone for a device that was away longer than the 90-day window.

### The guard both options need: a "prune floor" plus a per-device last-sync time

- **Prune floor** (`state._tombstoneFloor`, synced, merged by taking the later
  value). Whenever tombstones are pruned, this records the cutoff: "every
  deletion before this time has been forgotten."
- **Last-sync time** (`localStorage['prodDash_lastSync_<uid>']`, kept on the
  device only, never synced). The server time of the last cloud copy this
  device merged successfully. It comes from the `updated` server timestamp the
  save transaction already writes (legacy.js around line 1723), so a wrong
  device clock cannot move it.

The rule: if a floor exists and this device's last sync is earlier than
**floor + 7 days** (or missing), the device is **stale**. A stale device may
have missed a deletion whose tombstone is already gone, so for this one merge:

- items that exist in the cloud copy merge exactly as today (newest edit wins);
- items that exist **only** on the stale device are **not** put back into the
  live arrays. They go into a "set aside" list on that device
  (`localStorage['prodDash_parked_<uid>']`), with a toast that says how many and
  where to review them;
- from the review list, the user can restore an item (re-added under a **new
  id**, per the "never reuse an id" rule) or discard it.

Why set aside instead of delete: a stale device's local-only items are a mix of
"deleted elsewhere long ago" and "typed in while offline and never uploaded".
The data cannot tell those apart (not every item has a reliable `created`
time: only 7 creation sites stamp one), so the safe answer is to keep both out
of the live list and let the user decide. Nothing resurrects on its own, and
nothing made offline is lost.

Why the 7-day margin: `deletedAt` is stamped by the deleting device's clock.
The margin covers ordinary clock drift. Phase 2 also stops a slow clock from
stamping a tombstone in the past (see step 6).

Why a device that never synced is not a problem: a brand-new install has an
empty local copy, so there is nothing to set aside.

---

## 3. Option (a): prune inside `reconcileSync`

**How it works.** `reconcileSync(local, cloud, opts)` gets a third argument:
`{ serverNow, lastSyncedAt }`. After it unions the two tombstone maps, it drops
every entry older than `serverNow - 90 days`, and raises `_tombstoneFloor` to
that cutoff. Because the prune happens **on the merged map**, both the local
and the cloud copy lose the old entries in the same step. Nothing can union
them back.

`serverNow` is the cloud document's `updated` server timestamp, not the device
clock. If `opts` is missing (an old caller, or a test that does not pass it),
nothing is pruned. The safe default is today's behaviour.

**The failure case under (a).** The iPad from section 2 calls `reconcileSync`
with its last sync at day 0. The cloud copy's floor is day 5 or later. Day 0 is
earlier than floor + 7 days, so the iPad is stale. X exists only on the iPad,
so X is set aside instead of returning. The Mac never sees X again. If the user
had added a task Y on the iPad while offline, Y is in the same set-aside list,
and one tap restores it under a new id.

**Good:**
- All in one pure file that already has 1,000+ lines of tests
  (`npm run test:sync`). Every case is testable in plain Node.
- No new secret, no new service, no server access to user data.
- Server time, not device time, drives the cutoff.
- Runs on every device on every merge, so it keeps working as long as the app
  is used.

**Costs:**
- The iPhone app carries its own copy of sync-merge.js (see section 5), so it
  takes a TestFlight build to roll out.
- Needs the two-phase rollout in section 5 so an old build never sees a pruned
  document.

## 4. Option (b): a scheduled Pulse Worker

**How it would work.** A daily cron in centerpost-pulse reads every user's
dashboard document, drops tombstones older than 90 days, and writes the
document back.

**What Pulse is today.** `centerpost-workers/pulse/pulse-worker.js` (184 lines,
cron `30 10 * * *`) fetches the public site, calls the Claude API and sends
email through SendGrid. It has **no Firestore access at all**.

**Why it does not work on its own.** Every device keeps its own full copy of
`_tombstones` in memory and in localStorage. `mergeTombstones` is a union. The
first time any device merges after the Worker prunes, it unions its local copy
(still holding the old entries) with the pruned cloud copy, and saves the old
entries straight back. The Worker would prune, the devices would undo it, every
day, and the document would never shrink. To stop that, the devices must also
know to drop old entries, which is option (a)'s code anyway.

**The failure case under (b).** Identical to section 2, and the Worker cannot
help: the stale iPad is offline, so the Worker never sees its copy. Preventing
the resurrection still needs the floor and the stale-device rule **on the
device**, in sync-merge.js.

**Extra costs over (a):**
- A Firebase service-account credential in Cloudflare that can read and write
  **every user's** whole dashboard. After the earlier key exposure, that is the
  highest-value secret the system would hold, and it adds a new processor path
  to the compliance documents.
- A read-modify-write of the whole blob from a second writer. It races with
  live devices and needs its own transaction and the same `_updatedAt` guard
  `save()` uses (legacy.js around line 1715), or it overwrites a user's edit.
- Two repos and two deploy paths for one feature.

**The one advantage.** It runs for users who never open the app. But a user who
never opens the app is not adding tombstones either, so their document is not
growing.

## 5. The iPhone app: mixing old and new builds

The iPhone app loads bundled files (`capacitor.config.json` has no
`server.url`). `centerpost-sync.sh` copies `dist/` into the app with
`rsync --delete`, so the app's sync-merge.js is whatever the web build was at
the last sync. A web push does **not** change it. Only centerpost-sync.command,
then Xcode Archive, then TestFlight does.

An **old** build (no floor logic) does two things wrong once pruning exists:

1. **It undoes the prune.** Its merge unions its stored old tombstones back in
   and saves them. That is harmless for correctness (an extra tombstone never
   resurrects anything) but the document stops shrinking.
2. **It resurrects if it was stale.** An old build that was offline past the
   window has no stale-device rule, so it unions its old items back. This is
   the real danger.

The fix is to ship in two phases and to gate pruning on every device being new.

**Phase 1: readers only.** Ship the floor, the last-sync time, the stale rule,
the set-aside list and a sync version marker, with pruning **switched off**.
Nothing changes for the user. Each new build writes `sv: 2` into its own
`state._devices` heartbeat entry (the "which device was here last" map).

**Phase 2: pruning on.** `reconcileSync` prunes **only if every entry in the
merged `_devices` map has `sv: 2`**. While any device still runs an old build,
including an old iPhone build or an old browser tab, no device prunes, and the
document behaves exactly as it does today. Once the last old device updates,
pruning starts by itself.

How each mix behaves in phase 2:

| Web | iPhone | Result |
|---|---|---|
| new | old (heartbeat has no `sv`) | No pruning anywhere. Same as today. Safe. |
| new | new | Pruning on. Stale devices set items aside. |
| old browser tab left open | new | That tab's heartbeat has no `sv`, so no pruning until it reloads. Safe. |
| new | new build, offline 100 days | Comes back stale, sets local-only items aside. Safe. |

Two gaps, and why they are acceptable:

- **A build too old to write heartbeats** (before 2026-08-22) is invisible to
  the gate. TestFlight builds stop launching 90 days after upload, so any such
  build expired around 2026-11-20. **Confirm with Joe: is the iPhone app only on
  TestFlight, or also on the App Store?** App Store builds do not expire, and if
  one exists the gate needs another look before phase 2.
- **`_devices` keeps only the 8 newest devices.** An old device that falls off
  the list stops blocking pruning. It would need 8 newer devices to have
  checked in first. The reverse case (a dead old browser blocking pruning
  forever) only means that account's tombstones keep growing as they do today.
  A "forget this device" button is listed as a follow-up.

## 6. Recommendation: option (a)

Option (b) needs all of option (a)'s device code to work at all, then adds a
server credential that can read every user's data, a second writer racing the
devices, and a second repo. Option (a) does the job in one pure, tested file
plus small wiring in legacy.js, with server time driving the cutoff and the
two-phase rollout keeping old iPhone builds safe.

---

## 7. Build steps

Each step is one commit. Run `npm run test:sync` after every step that touches
sync-merge.js. Every web step is checked with `make dev` before committing.

### Phase 1: readers only (no pruning)

**Step 1. Stale-device rule in sync-merge.js**
Model: Opus. Effort: high. (It is the merge; mistakes resurrect data.)

- Add an optional third argument `opts` to `reconcileSync`:
  `{ serverNow, lastSyncedAt }`. Missing `opts` means today's exact behaviour.
- Add `_tombstoneFloor` to the fields `reconcileSync` owns, merged by taking the
  later of the two values.
- Add `isStaleForFloor(lastSyncedAt, floor)`: true when a floor exists and
  `lastSyncedAt` is missing or earlier than floor + 7 days.
- When stale: ids that are only in `local` (in `SYNC_ACTIVE_ARRAYS`, in
  `projects`, and in each project's `subtasks`) go into a returned `_parked`
  list instead of the live arrays.
- Add `SYNC_VERSION = 2` and export it.

Tests to add to test/sync-merge.test.mjs:
1. No `opts`: output is identical to today on an existing case.
2. No floor, any last-sync time: nothing is parked.
3. The section 2 case: floor at day 5, device last synced day 0, local-only X.
   X is parked and not in `tasks`.
4. Same, plus a local-only Y typed offline: Y is also parked, not lost.
5. Item in both copies on a stale device: merged normally (newest edit wins).
6. Last sync within 7 days after the floor: treated as stale.
7. Last sync more than 7 days after the floor: not stale, local-only items kept.
8. Missing last-sync time with a floor present: stale.
9. Stale device, subtask deleted elsewhere inside a project both sides have:
   subtask parked.
10. Stale device, whole project local-only: project parked with its subtasks.
11. Floor merge: the later of local and cloud wins, and a missing floor never
    erases an existing one.

How you verify: `npm run test:sync` passes, and the new case names appear in
the output.

**Step 2. Wire the stale rule into legacy.js**
Model: Sonnet. Effort: medium.

- In `load()` (map: function `load`, lines 1810 to 2011; the merge call is
  around line 1866) and in `startRealtimeSync` (lines 2015 to 2150; the merge
  call is around line 2077), pass `{ serverNow, lastSyncedAt }` built from the
  document's `updated` server timestamp and the device's stored last-sync time.
- After a successful merge with a real server timestamp (not a local-write echo
  where `updated` is still empty), store that timestamp as the new last-sync
  time.
- If `_parked` is not empty: append it to `prodDash_parked_<uid>` and show one
  toast with the count.
- In `_touchDeviceHeartbeat` (around line 1417), write `sv: SYNC_VERSION` into
  this device's entry, and include `sv` in the early-return check so an
  upgraded device rewrites its entry right away.

How you verify: in `make dev`, signed in, browser console:
`localStorage.getItem('prodDash_lastSync_'+currentUser.uid)` shows a recent
time, and `state._devices` shows your device with `sv: 2`.

**Step 3. Review list for set-aside items**
Model: Sonnet. Effort: medium.

- In the "Your data" section of the app (legacy.js map: "YOUR DATA", line 770),
  show the set-aside items when there are any, each with Restore and Discard.
- Restore re-adds the item under a **new id** (never the old one) and saves.
  Discard removes it from the list.

How you verify: in `make dev`, put a fake item into
`prodDash_parked_<uid>` from the console, reload, open Your data, restore it,
and confirm it appears in the task list with a different id.

**Step 4. Ship phase 1 (Joe runs these)**
Model: any (no code). Effort: low.

- Web: push to main. Cloudflare Pages builds and publishes.
- iPhone: run centerpost-sync.command, then Xcode Archive, then upload to
  TestFlight, then install on the phone.
- Wait until **every** device you use shows `sv: 2`. Check from the console on
  centerpost.app: `Object.values(state._devices).map(d => d.n + ' ' + (d.sv||'old'))`.

How you verify: no entry in that list says `old`.

### Phase 2: pruning on

**Step 5. Prune in sync-merge.js**
Model: Opus. Effort: high.

- In `reconcileSync`, when `opts.serverNow` is present **and** every entry in
  the merged `_devices` has `sv >= 2`: drop tombstones older than
  `serverNow - 90 days` and raise `_tombstoneFloor` to that cutoff.
- Prune `_tombstones` only. `_archiveTombstones` stays as it is (follow-up).
- **Gate amendment (Joe's decision, 2026-12-19).** On 2026-12-16 the device list
  held 8 entries: 3 reported `sv: 2`, 5 were `old` (Windows Chrome seen the day
  before, an iPhone app entry seen that day, and three ghosts last seen 11/8,
  11/12 and 11/17). Joe says the `old` ones cannot be updated and are not to
  be waited for. So the gate is: every entry in the merged `_devices` must have
  `sv >= 2`, EXCEPT an entry with no `sv` whose last-seen time `t` is more than
  `DEVICE_IGNORE_STALE_DAYS` (14) before `serverNow`, which is ignored. This
  keeps a device that is still in use on an old build blocking pruning, and lets
  dead entries stop blocking it forever. Accepted residual risk: an ignored old
  build that comes back after more than 90 days offline has no stale rule and
  would bring deleted items back. Add tests for: ghost older than 14 days is
  ignored; no-`sv` entry seen 3 days ago blocks; entry with `sv: 2` never blocks.
  With the 2026-12-16 list, pruning will begin once the Windows and iPhone `old`
  entries have been idle 14 days (about 2026-12-30).

Tests to add:
1. No `serverNow`: nothing pruned.
2. One device without `sv`: nothing pruned.
3. All devices `sv: 2`: a 91-day-old tombstone is dropped, an 89-day-old one
   kept, and the floor is set to the cutoff.
4. Pruned entry held only by the local copy does not come back after the merge.
5. The full section 2 story end to end: delete on device A, prune at day 95,
   stale device B returns at day 100, X is parked and absent from the result.
6. After the prune, the reconciled copy fed back in as the cloud copy for a
   second, up-to-date device: nothing changes (round trip is stable).
7. A tombstone with a deletion time in the future is kept.

How you verify: `npm run test:sync` passes.

**Step 6. Pass server time and guard slow clocks in legacy.js**
Model: Sonnet. Effort: medium.

- Pass `serverNow` from the document's `updated` timestamp in both merge calls.
- In `_tombstone` (around line 1536), stamp the later of the device clock and
  the stored last-sync time, so a device whose clock runs months slow cannot
  write a tombstone that is old on arrival and pruned at once.
- Optional, same step: show "Dashboard size: N KB (tombstones: M KB)" in Your
  data, using the same numbers as the console commands in section 8.

How you verify: in `make dev`, run the tombstone count command from section 8,
then plant an old tombstone from the console
(`state._tombstones['test_old']='2026-01-01T00:00:00.000Z'; save()`), reload,
and confirm `state._tombstones['test_old']` is `undefined` and
`state._tombstoneFloor` is set.

**Step 7. Ship phase 2 and update the docs**
Model: Sonnet. Effort: low.

- Update CLAUDE.md "Sync invariants" (tombstones are now pruned at 90 days,
  how the floor works, never prune without `sv` on every device).
- Update docs/legal/COMPLIANCE-GAPS.md G-12 to closed, and the retention
  schedule to say deletion records are kept 90 days.
- Joe ships: push web, then centerpost-sync.command, Xcode Archive, TestFlight.

How you verify (numbered test script, because the iPhone part cannot be
checked from here):
1. On the Mac at centerpost.app, run the size commands in section 8 and write
   down the KB and tombstone count.
2. Open the iPhone app on the new build, make any small edit, wait for "Synced".
3. Reload centerpost.app on the Mac and run the commands again. The tombstone
   count should drop to the last 90 days' worth.
4. Run `state._tombstoneFloor` on the Mac. It should be a date about 90 days ago.

---

## 8. Where to see your dashboard size today

**In the app: nowhere, until it is large.** The only display is a toast above
700 KB, a second toast above 950 KB, and the sync pill reading "Synced --
storage almost full" above 950 KB (`_checkStateSize`, legacy.js around line
1634). Step 6 above offers to add a permanent readout.

**From the browser console (works on centerpost.app, because the build keeps
these names):**

1. In Chrome, open centerpost.app and sign in.
2. Open the console: menu View > Developer > JavaScript Console
   (or press Option+Command+J).
3. Paste any of these and press Return.

Size as of the last save (rounded; counts characters, so emoji read slightly
low):

```js
_lastStateKB
```

Exact size of the saved blob in KB, the same text that goes to Firestore:

```js
Math.round(new Blob([localStorage.getItem('prodDash_'+currentUser.uid)]).size/1024)
```

How much of that is tombstones, how many there are, and the oldest one:

```js
[Math.round(new Blob([JSON.stringify(state._tombstones||{})]).size/1024)+' KB', Object.keys(state._tombstones||{}).length+' tombstones', 'oldest '+Object.values(state._tombstones||{}).sort()[0]]
```

On the iPhone app: connect the phone to the Mac, open Safari, menu Develop >
(your iPhone) > Centerpost, and paste the same commands into that console.
(Safari's Develop menu must be switched on in Safari > Settings > Advanced.)

---

## 9. Out of scope (follow-ups)

- `_archiveTombstones` grows the same way. Same design applies once this ships.
- A "forget this device" button in the sync popover, so a dead old browser
  cannot block pruning forever.
- Confirm whether the iPhone app is App Store as well as TestFlight (section 5).
- public/architecture.html: no change needed. This is a rule inside the
  existing sync module, not a new part of the system.
