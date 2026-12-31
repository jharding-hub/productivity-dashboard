// ═══════════════════════════════════════════════════════════════════
// Centerpost — tombstone-aware sync reconciliation
// Pure functions, zero dependency on app state, the DOM, or Firestore.
// Loaded before legacy.js (same as date-utils.js/quick-add-parser.js) so
// these are already global by the time load()/onSnapshot call them.
//
// WHY THIS EXISTS
//   The whole dashboard is one JSON blob in a single Firestore doc, and
//   every save() overwrites the whole field. The old reconciliation kept
//   "whichever side had MORE array items" — which structurally cannot
//   represent a deletion: a delete/complete SHORTENS the array, and a
//   shorter array always lost to a stale client still holding the longer
//   pre-delete copy. That resurrected dismissed reminders and un-completed
//   tasks across devices.
//
//   The fix: deletion and completion are recorded as durable, synced FACTS
//   in a grow-only tombstone map (state._tombstones = { id: deletedAtISO }),
//   never as the mere absence of an item. Reconciliation unions the two
//   sides' item arrays by id (so concurrent adds on different devices both
//   survive) and then drops any id present in the unioned tombstone map.
//   A tombstone is clock-independent — presence means gone — so a stale
//   client can never win it back regardless of its device clock.
// ═══════════════════════════════════════════════════════════════════

// Newest known modification time of an item, for last-write-wins on
// concurrent EDITS (not deletions — those go through the tombstone map).
// Missing timestamps read as 0 (oldest), so a stamped edit beats an unstamped
// legacy copy.
function _syncItemTime(it){
  if(!it) return 0;
  var t=0, keys=['updatedAt','archivedAt','created'];
  for(var i=0;i<keys.length;i++){
    var v=it[keys[i]];
    if(v){ var ms=Date.parse(v); if(ms>t) t=ms; }
  }
  return t;
}

// Merge two arrays of {id,...} by id. UNION: an id present on either side
// survives (concurrent adds don't clobber each other). On a shared id, the
// copy with the newer modification time wins; exact ties keep the cloud copy
// (deterministic). Order: cloud order first, then local-only ids appended.
function mergeById(localArr, cloudArr){
  localArr = Array.isArray(localArr) ? localArr : [];
  cloudArr = Array.isArray(cloudArr) ? cloudArr : [];
  var byId = Object.create(null), order = [];
  function add(it){
    if(!it || it.id==null) return;
    var id = it.id;
    if(!(id in byId)){ byId[id]=it; order.push(id); return; }
    // Later, strictly-newer edit wins; ties keep whatever is already there
    // (cloud, since cloud is added first).
    if(_syncItemTime(it) > _syncItemTime(byId[id])) byId[id]=it;
  }
  cloudArr.forEach(add);
  localArr.forEach(add);
  return order.map(function(id){ return byId[id]; });
}

// Union two tombstone maps { id: deletedAtISO }. Grow-only; on a shared id the
// EARLIEST recorded time is kept (accurate for a future age-based purge).
function mergeTombstones(a, b){
  var out = Object.create(null);
  var k;
  a = a || {}; b = b || {};
  for(k in a){ if(Object.prototype.hasOwnProperty.call(a,k)) out[k]=a[k]; }
  for(k in b){
    if(!Object.prototype.hasOwnProperty.call(b,k)) continue;
    if(!(k in out) || String(b[k]) < String(out[k])) out[k]=b[k];
  }
  return out;
}

function _dropTombstoned(arr, tomb){
  arr = Array.isArray(arr) ? arr : [];
  return arr.filter(function(it){ return !(it && tomb[it.id]); });
}

// Merge project arrays by id, and for each project that exists on BOTH sides,
// deep-merge its subtasks by id so a subtask added on one device and one
// completed on another both reconcile correctly. Tombstoned subtasks are
// dropped from every project.
function mergeProjects(localArr, cloudArr, tomb){
  var localById = Object.create(null), cloudById = Object.create(null);
  (Array.isArray(localArr)?localArr:[]).forEach(function(p){ if(p&&p.id!=null) localById[p.id]=p; });
  (Array.isArray(cloudArr)?cloudArr:[]).forEach(function(p){ if(p&&p.id!=null) cloudById[p.id]=p; });
  // The PROJECT-level drop was missing until 2026-08-23 (found in the Stage 7
  // undo work): subtasks were tombstone-filtered but the project array itself
  // was a bare union, and deleteProject never tombstoned -- so a deleted
  // project resurrected, subtasks and all, from any stale device. The same
  // structural bug this module exists to prevent, one level up.
  return _dropTombstoned(mergeById(localArr, cloudArr), tomb).map(function(p){
    var lp = localById[p.id], cp = cloudById[p.id];
    var subs = (lp && cp) ? mergeById(lp.subtasks, cp.subtasks) : (p.subtasks || []);
    return Object.assign({}, p, { subtasks: _dropTombstoned(subs, tomb) });
  });
}

// Array fields whose deletions/completions are tracked by the tombstone map.
// tlBlocks joined 2026-08-25 (build-113 on-device report: a block added to
// tomorrow appeared, then vanished; a second add stuck). Blocks were merged by
// NEITHER path -- the snapshot handler's plain cloud spread took whichever
// array the cloud doc carried, so an echo of an older doc silently dropped a
// just-added block. Block ids are generated (timestamp+random), never reused,
// so id-union + tombstone-drop is safe; every legacy.js removal site now
// tombstones via _tlRemoveBlocks.
var SYNC_ACTIVE_ARRAYS = ['reminders','tasks','notes','thoughts','tlBlocks'];
// Append-mostly archive arrays still riding the dashboard blob: union by id so
// an entry added on one device isn't dropped by a stale write. These are NOT
// filtered by the live-item _tombstones map — a completed record reuses the
// live item's id, which is already tombstoned by the completion, so filtering
// there would wipe every archive record. Instead they're filtered by the
// SEPARATE _archiveTombstones map, which records only history-entry removals —
// see reconcileSync below.
// NOTE (F3 / Stage 2b): completedTasks was moved OUT of this list into its own
// Firestore doc; it reconciles on load with these same helpers there (see
// _loadCompletedTasksDoc in legacy.js). completedProjects/completedWorkouts
// stay here until their own split, so _archiveTombstones is still in use.
// bannerDone joined 2026-09-23: today's completed-task slots drawn grey on the
// day banner. Entry ids are the completed task's id (already live-tombstoned,
// hence this list, not SYNC_ACTIVE_ARRAYS). Pruned to today on every add; a
// stale device may union old days back in, which the render ignores (day
// filter) and the next completion prunes again.
var SYNC_UNION_ARRAYS = ['completedProjects','completedWorkouts','bannerDone'];

// ── Device heartbeats (panel survey 2026-08-22, I2-8) ────────────────────
// state._devices = { deviceId: { n: "Mac · Chrome", t: lastSeenMs } } rides
// in the dashboard blob so the sync popover can answer "which of my devices
// was here last, and when". The blob as a whole is last-writer-wins, which
// for THIS map would make heartbeats run backwards: device B saving with a
// stale copy would erase the fresher timestamp A just wrote. So it merges
// like the tombstone maps do — union by key, and on a shared key the LATEST
// heartbeat wins (the opposite tie-break from tombstones, where earliest is
// the truth; a heartbeat's truth is the most recent sighting).
//
// Pruned to the newest DEVICE_HEARTBEAT_MAX entries so a lifetime of
// browsers can't grow the map forever — the popover is about "my devices",
// not a permanent audit log.
var DEVICE_HEARTBEAT_MAX = 8;
function mergeDeviceHeartbeats(a, b){
  var out = Object.create(null), k;
  a = a || {}; b = b || {};
  for(k in a){ if(Object.prototype.hasOwnProperty.call(a,k) && a[k]) out[k]=a[k]; }
  for(k in b){
    if(!Object.prototype.hasOwnProperty.call(b,k) || !b[k]) continue;
    if(!(k in out) || (b[k].t||0) > (out[k].t||0)) out[k]=b[k];
  }
  var ids = Object.keys(out);
  if(ids.length > DEVICE_HEARTBEAT_MAX){
    ids.sort(function(x,y){ return (out[y].t||0)-(out[x].t||0); });
    var pruned = Object.create(null);
    ids.slice(0, DEVICE_HEARTBEAT_MAX).forEach(function(id){ pruned[id]=out[id]; });
    out = pruned;
  }
  return out;
}

// ── Stale-device rule (docs/plans/tombstone-pruning.md, Phase 1) ─────────
// Tombstones are pruned after 90 days (Phase 2, below). Once one
// is gone, the merge can no longer tell "deleted elsewhere" from "added here
// and not uploaded yet": a device that was offline past the window would union
// a long-deleted item straight back for everyone.
//
// _tombstoneFloor (synced, ISO) records the prune cutoff: every deletion
// before it may have been forgotten. A device whose last successful cloud
// sync is earlier than floor + margin (or unknown) is STALE: it may hold an
// item whose deletion it never heard of. For that merge, items that exist
// ONLY in its local copy are not put back into the live arrays. They are
// returned in _parked for the caller to set aside for the user to review
// (restore under a NEW id, or discard). Nothing resurrects on its own and
// nothing typed offline is lost.
//
// The margin covers drift in the deleting devices' clocks (deletedAt is
// stamped by the device; lastSyncedAt and the floor come from server time).
var SYNC_VERSION = 2;
var TOMBSTONE_STALE_MARGIN_MS = 7*24*60*60*1000;

function _syncMs(v){
  if(typeof v==='number') return isFinite(v) ? v : NaN;
  if(typeof v==='string' && v) return Date.parse(v);
  return NaN;
}

// Later floor wins. A missing or unparseable value never erases a valid one.
function mergeTombstoneFloor(a, b){
  var am=_syncMs(a), bm=_syncMs(b);
  if(isNaN(am)) return isNaN(bm) ? undefined : b;
  if(isNaN(bm)) return a;
  return bm > am ? b : a;
}

// True when a floor exists and this device's last sync is missing or earlier
// than floor + margin. No (valid) floor means nothing was ever pruned: never
// stale.
function isStaleForFloor(lastSyncedAt, floor){
  var fm=_syncMs(floor);
  if(isNaN(fm)) return false;
  var lm=_syncMs(lastSyncedAt);
  if(isNaN(lm)) return true;
  return lm < fm + TOMBSTONE_STALE_MARGIN_MS;
}

// Split localArr into items the cloud also has (kept, to merge normally) and
// items only local has. Local-only items already tombstoned are deleted, so
// they are dropped, not parked.
function _splitLocalOnly(localArr, cloudArr, tomb){
  var inCloud = Object.create(null), keep = [], only = [];
  (Array.isArray(cloudArr)?cloudArr:[]).forEach(function(it){ if(it&&it.id!=null) inCloud[it.id]=true; });
  (Array.isArray(localArr)?localArr:[]).forEach(function(it){
    if(!it || it.id==null) return;
    if(inCloud[it.id]) keep.push(it);
    else if(!tomb[it.id]) only.push(it);
  });
  return { keep: keep, only: only };
}

// ── Tombstone pruning (docs/plans/tombstone-pruning.md, Phase 2, step 5) ──
// Tombstones older than TOMBSTONE_MAX_AGE_MS are dropped from the MERGED map,
// so neither copy can union them back, and _tombstoneFloor is raised to the
// cutoff so a device that slept through the window is caught by the stale rule
// above. The cutoff comes from server time (opts.serverNow), never the device
// clock: without serverNow nothing is pruned.
//
// GATE. A build older than SYNC_VERSION 2 has no stale rule, so a pruned doc
// is unsafe for it. Pruning runs only when every device in the merged _devices
// map reports sv >= SYNC_VERSION -- except an entry with NO sv that has been
// idle for more than DEVICE_IGNORE_STALE_DAYS, which is treated as a dead
// install and ignored (Joe's decision, 2026-12-19: the old entries on his
// account cannot be updated). An old build still in use keeps blocking. The
// accepted residual risk: an ignored old build that returns after more than 90
// days offline would bring deleted items back.
var TOMBSTONE_MAX_AGE_MS = 90*24*60*60*1000;
var DEVICE_IGNORE_STALE_DAYS = 14;

function pruneAllowed(devices, serverNow){
  var now=_syncMs(serverNow);
  if(isNaN(now) || !devices) return false;
  var ids=Object.keys(devices);
  if(!ids.length) return false;   // no evidence about the fleet: don't prune
  var idleMs=DEVICE_IGNORE_STALE_DAYS*24*60*60*1000;
  for(var i=0;i<ids.length;i++){
    var d=devices[ids[i]];
    if(!d) continue;
    if(typeof d.sv==='number' && d.sv>=SYNC_VERSION) continue;
    if(d.sv==null && now-(d.t||0) > idleMs) continue;   // dead old install
    return false;
  }
  return true;
}

// Drop tombstones whose time is strictly before cutoffMs. Anything newer, in
// the future, or unreadable is kept: an extra tombstone is always safe.
function pruneTombstones(tomb, cutoffMs){
  var out=Object.create(null), pruned=0, k;
  tomb=tomb||{};
  for(k in tomb){
    if(!Object.prototype.hasOwnProperty.call(tomb,k)) continue;
    var ms=_syncMs(tomb[k]);
    if(!isNaN(ms) && ms<cutoffMs){ pruned++; continue; }
    out[k]=tomb[k];
  }
  return { tomb: out, pruned: pruned };
}

// ── Workout log (docs/plans/workout-tool.md, step 3a, 2026-12-27) ─────────
// state.workoutLog is a map { exId: entry }, not an array of {id}. Before this
// it was merged by nothing: whichever copy was spread last replaced the whole
// log, so sets typed on the other device vanished.
//
// entry = { cur:[set x3], curDate, prev:[set], prevDate }   set = { w, r, u }
// u is the time (ms) that set was last changed. Any other field on a set
// travels with it. Rules:
//   - Sessions are matched by DATE, not by cur/prev: one device may already
//     have rolled cur into prev while the other has not.
//   - Same date: each set is decided on its own. Newer u wins, including a set
//     that was cleared on purpose (blank, with a newer u).
//   - Tie (an older build does not write u): a filled set beats a blank one,
//     then the copy from the more recently saved state wins, then cloud.
//   - The newest session comes back as cur and the next as prev. _woEntry() in
//     legacy.js rolls cur into prev when it is not from today.
//   - An exercise on only one side is kept. Removing an entry from the map is
//     therefore NOT a deletion: the other copy would bring it back.
// t = the time Done was tapped. A done set with no numbers is still a real set.
function _woSetFilled(s){ return !!(s && (s.w || s.r || s.t)); }

function _woMergeSet(l, c, preferLocal){
  if(!l || !c) return Object.assign({w:'',r:''}, l || c);
  var lu = l.u || 0, cu = c.u || 0, pick;
  if(lu !== cu) pick = lu > cu ? l : c;
  else if(_woSetFilled(l) !== _woSetFilled(c)) pick = _woSetFilled(l) ? l : c;
  else pick = preferLocal ? l : c;
  return Object.assign({w:'',r:''}, pick);
}

// Sessions of one entry as { dateOrEmpty: sets }. A blank, never-edited cur is
// not a session. A blank one WITH a stamp is: it records a deliberate clear.
function _woSessions(e){
  var out = Object.create(null);
  [[e.prev, e.prevDate], [e.cur, e.curDate]].forEach(function(p){
    var sets = Array.isArray(p[0]) ? p[0] : [];
    if(sets.some(function(s){ return _woSetFilled(s) || (s && s.u && p[1]); })) out[p[1] || ''] = sets;
  });
  return out;
}

function _woMergeEntry(l, c, preferLocal){
  if(!l || !c) return l || c;
  // Fields outside the sessions: the incline walk's minutes/incline (stamped
  // with u on the entry itself) and the old single weight/reps/sets row.
  var lu = l.u || 0, cu = c.u || 0;
  var localWins = lu !== cu ? lu > cu : preferLocal;
  var out = localWins ? Object.assign({}, c, l) : Object.assign({}, l, c);
  if(!l.cur && !c.cur && !l.prev && !c.prev) return out;
  delete out.cur; delete out.curDate; delete out.prev; delete out.prevDate;

  var ls = _woSessions(l), cs = _woSessions(c), merged = Object.create(null);
  Object.keys(ls).concat(Object.keys(cs)).forEach(function(d){
    if(merged[d]) return;
    var a = ls[d] || [], b = cs[d] || [], sets = [];
    for(var i=0;i<Math.max(a.length, b.length);i++) sets.push(_woMergeSet(a[i], b[i], preferLocal));
    merged[d] = sets;
  });
  // YYYY-MM-DD sorts as text. The undated session ('') is the oldest.
  var dates = Object.keys(merged).sort().reverse();
  out.cur = [];
  if(dates.length && dates[0]){ out.curDate = dates.shift(); out.cur = merged[out.curDate]; }
  while(out.cur.length < 3) out.cur.push({w:'',r:''});
  for(var j=0;j<dates.length;j++){
    if(!merged[dates[j]].some(_woSetFilled)) continue;   // cleared: nothing to show as "Last time"
    out.prev = merged[dates[j]];
    if(dates[j]) out.prevDate = dates[j];
    break;
  }
  return out;
}

function mergeWorkoutLog(local, cloud, preferLocal){
  local = local || {}; cloud = cloud || {};
  var out = {};
  Object.keys(cloud).concat(Object.keys(local)).forEach(function(id){
    if(!Object.prototype.hasOwnProperty.call(out, id)) out[id] = _woMergeEntry(local[id], cloud[id], preferLocal);
  });
  return out;
}

// ── Added sets (docs/plans/fitness-dashboard.md, step 5, 2026-12-28) ──────
// workoutAdds = { 'YYYY-MM-DD|exId': { n: extra sets, u: ms of the tap } }.
// n 0 = taken off again. Per key the newer tap wins. At the same instant the
// larger n wins, so every device settles on the same answer. Only the newest
// 200 keys are kept (they sort by day), which bounds the size without a clock.
var WORKOUT_ADDS_MAX = 200;
function mergeWorkoutAdds(local, cloud){
  return _mergeWorkoutTaps(local, cloud, function(a, b){ return (a.n || 0) > (b.n || 0); });
}
// tieWins(a, b) = whether a replaces b when both were tapped at the same instant.
function _mergeWorkoutTaps(local, cloud, tieWins){
  var out = {}, all = {};
  [cloud || {}, local || {}].forEach(function(side){
    Object.keys(side).forEach(function(k){
      var a = side[k], b = all[k];
      if(!a || typeof a !== 'object') return;
      var au = a.u || 0, bu = b ? b.u || 0 : -1;
      if(!b || au > bu || (au === bu && tieWins(a, b))) all[k] = a;
    });
  });
  Object.keys(all).sort().slice(-WORKOUT_ADDS_MAX).forEach(function(k){ out[k] = all[k]; });
  return out;
}

// ── Accepted weights (docs/plans/fitness-dashboard.md, step 8, 2026-12-28) ─
// workoutTargets = { 'YYYY-MM-DD|exId': { do, w, u } }. do = 'lighter', 'heavier' or
// 'lessHelp' as in workoutLifts, '' = taken off again. w = pounds, or null when no
// weight was typed or it is a kettlebell. Same rules as workoutAdds.
function mergeWorkoutTargets(local, cloud){
  var rank = function(t){ return (t.do || '') + '|' + t.w; };
  return _mergeWorkoutTaps(local, cloud, function(a, b){ return rank(a) > rank(b); });
}

// ── Day choices (docs/plans/fitness-dashboard.md, "Day choices", 2026-12-31) ─
// workoutDays = { 'YYYY-MM-DD': { t, p, u } }: what the user made of that day.
//   t = 'lift' (Weights), 'walk' (Movement) or 'rest'
//   p = which lifting workout, 0 to 2. On a walk or rest day it is the workout that
//       was taken off that day, so what was accepted for it can follow it, or null.
// A date with no entry follows WO_DAYS. Same rules as workoutAdds.
function mergeWorkoutDays(local, cloud){
  var rank = function(d){ return (d.t || '') + '|' + d.p; };
  return _mergeWorkoutTaps(local, cloud, function(a, b){ return rank(a) > rank(b); });
}

// ── Workout history (docs/plans/workout-tool.md, step 3c, 2026-12-27) ─────
// workoutLog keeps two sessions per exercise. Every session is ALSO kept in its
// own Firestore doc, users/{uid}/data/workoutHistory:
//   { v:1, items:[record], workouts:[completed-workout record] }
// record = { id:'<exId>|<date>', ex, date, sets:[{w,r,u,t}] }
//          or, for the incline walk, { id, ex, date, minutes, incline, u }
// The id is built from the exercise and the day, so two devices (or the same
// session captured twice) always make ONE record. An undated session has
// date ''. A date is never guessed.
function workoutHistoryFromLog(log){
  var out = [];
  log = log || {};
  Object.keys(log).forEach(function(ex){
    var e = log[ex];
    if(!e) return;
    if(e.cur || e.prev){
      var ses = _woSessions(e);
      Object.keys(ses).forEach(function(d){
        out.push({ id: ex+'|'+d, ex: ex, date: d, sets: ses[d].map(function(s){ return Object.assign({w:'',r:''}, s); }) });
      });
    }else if(e.minutes || e.incline){
      var d = e.date || '', rec = { id: ex+'|'+d, ex: ex, date: d };
      ['minutes','incline','u'].forEach(function(k){ if(e[k]) rec[k] = e[k]; });
      out.push(rec);
    }else if(e.weight || e.reps){
      // The old single row, not opened since: same reading as _woEntry().
      var n = Math.min(3, Math.max(1, parseInt(e.sets,10)||1)), sets = [];
      while(sets.length < n) sets.push({ w:String(e.weight||''), r:String(e.reps||'') });
      out.push({ id: ex+'|', ex: ex, date: '', sets: sets });
    }
  });
  return out;
}

function _woMergeRecord(l, c, preferLocal){
  if(!l || !c) return l || c;
  var lu = l.u || 0, cu = c.u || 0;
  var localWins = lu !== cu ? lu > cu : preferLocal;
  var out = localWins ? Object.assign({}, c, l) : Object.assign({}, l, c);
  if(l.sets || c.sets){
    var a = l.sets || [], b = c.sets || [];
    out.sets = [];
    for(var i=0;i<Math.max(a.length, b.length);i++) out.sets.push(_woMergeSet(a[i], b[i], preferLocal));
  }
  return out;
}

// Union of two histories. Nothing is dropped except a finished workout the user
// removed: removed = state._archiveTombstones, { id: removedAtISO }. preferLocal
// only decides a tie between two copies of a set that carry no newer stamp.
function mergeWorkoutHistory(local, cloud, preferLocal, removed){
  local = local || {}; cloud = cloud || {};
  var byId = Object.create(null), order = [];
  (cloud.items || []).forEach(function(r){ if(r && r.id != null && !(r.id in byId)){ byId[r.id] = r; order.push(r.id); } });
  (local.items || []).forEach(function(r){
    if(!r || r.id == null) return;
    if(!(r.id in byId)) order.push(r.id);
    byId[r.id] = _woMergeRecord(r, byId[r.id], preferLocal);
  });
  return { items: order.map(function(id){ return byId[id]; }),
           workouts: _dropTombstoned(mergeById(local.workouts, cloud.workouts), removed || {}) };
}

// Which sessions in an export file could be ADDED to this history (step 3d).
// Only dated sessions with numbers, on a day this history has no record of for
// that exercise. A record already here is never touched, not even one whose
// sets were cleared. Undated sessions are left out: with no date there is no
// way to tell an old session from a second copy of one already kept.
// The file is untrusted input, so every value is checked or rebuilt here.
function workoutHistoryImportable(bundle, history){
  var data = (bundle && bundle.data) || {};
  var st = data.dashboard && data.dashboard.state;
  if(typeof st === 'string'){ try{ st = JSON.parse(st); }catch(e){ st = null; } }
  var kept = data.workoutHistory && data.workoutHistory.items;
  var found = (Array.isArray(kept) ? kept : []).concat(workoutHistoryFromLog(st && st.workoutLog));
  var have = Object.create(null), out = [];
  ((history && history.items) || []).forEach(function(r){ if(r) have[r.id] = true; });
  function txt(v){ return (typeof v === 'string' || typeof v === 'number') ? String(v).slice(0,12) : ''; }
  found.forEach(function(r){
    if(!r || !/^[A-Za-z0-9_]{1,60}$/.test(r.ex) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return;
    var rec = { id: r.ex+'|'+r.date, ex: r.ex, date: r.date };
    if(have[rec.id]) return;
    if(Array.isArray(r.sets)){
      rec.sets = r.sets.slice(0,20).map(function(s){
        var o = { w: txt(s && s.w), r: txt(s && s.r) };
        if(s && typeof s.u === 'number') o.u = s.u;
        if(s && typeof s.t === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(s.t)) o.t = s.t;
        return o;
      });
    }else{
      ['minutes','incline'].forEach(function(k){ if(txt(r[k])) rec[k] = txt(r[k]); });
      if(typeof r.u === 'number') rec.u = r.u;
    }
    if(!workoutHistoryCount({ items: [rec] })) return;
    have[rec.id] = true;
    out.push(rec);
  });
  return out.sort(function(a,b){ return a.id < b.id ? -1 : 1; });
}

// Same content, ignoring key order (Firestore returns map keys in its own
// order) and record order. Used to skip a write that would change nothing.
function sameWorkoutHistory(a, b){
  function canon(v){
    if(Array.isArray(v)) return v.map(canon);
    if(v && typeof v === 'object'){
      var o = {};
      Object.keys(v).sort().forEach(function(k){ if(v[k] !== undefined) o[k] = canon(v[k]); });
      return o;
    }
    return v;
  }
  function key(h){
    h = h || {};
    return JSON.stringify([h.items, h.workouts].map(function(arr){
      return (arr || []).map(function(r){ return JSON.stringify(canon(r)); }).sort();
    }));
  }
  return key(a) === key(b);
}

// How many records hold numbers. A session cleared on purpose stays stored (so
// a stale copy can't bring it back) but is not counted.
function workoutHistoryCount(h){
  return ((h && h.items) || []).filter(function(r){
    return r && (r.minutes || r.incline || (r.sets || []).some(_woSetFilled));
  }).length;
}

// ── Workout results (docs/plans/workout-tool.md, step 10) ─────────────────
// Read-only sums over the history, for the Personal Wellness panel.
//
// Every workout as { id, date, at, type:'lift'|'cardio'|'recovery', name, min },
// newest first. id is the finished record's, missing when there is only sets. A day with logged sets and no completed lifting record is still
// one lifting workout: sync emptied the completed list until 2026-12-27, and the
// checkbox can be forgotten. The incline warm-up alone is not a workout.
// at = when it finished, for sorting within a day. min = length, 0 when unknown.
function workoutSessions(history){
  var out = [], lifted = Object.create(null);
  function day(d){
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  }
  ((history && history.workouts) || []).forEach(function(r){
    if(!r) return;
    var at = Date.parse(r.end || r.timestamp || '') || 0;
    // Records with no end can carry the UTC day as date, so use the timestamp.
    var date = !r.end && at ? day(new Date(at)) : r.date;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return;
    var type = r.type === 'cardio' || r.type === 'recovery' ? r.type : 'lift';
    var min = r.start && r.end ? Math.round((Date.parse(r.end) - Date.parse(r.start)) / 60000) : 0;
    if(type === 'cardio' && r.cardio && +r.cardio.min > 0) min = Math.round(+r.cardio.min);
    if(type === 'lift') lifted[date] = true;
    out.push({ id: r.id, date: date, at: at, type: type, name: String(r.workoutName || ''), min: min > 0 ? min : 0,
               cardio: type === 'cardio' && r.cardio || null });
  });
  var setDays = Object.create(null);
  ((history && history.items) || []).forEach(function(r){
    if(!r || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || '') || lifted[r.date] || !Array.isArray(r.sets)) return;
    r.sets.forEach(function(s){
      if(_woSetFilled(s)) setDays[r.date] = Math.max(setDays[r.date] || 0, s.u || 0);
    });
  });
  Object.keys(setDays).forEach(function(d){
    out.push({ date: d, at: setDays[d], type: 'lift', name: '', min: 0 });
  });
  return out.sort(function(a,b){ return a.date !== b.date ? (a.date < b.date ? 1 : -1) : b.at - a.at; });
}

// { week:{total,lift,cardio,recovery}, last } for the Monday-to-Sunday week that
// holds today (YYYY-MM-DD, local). last is null when there is no workout yet.
function workoutSummary(history, today){
  var monday = _woMonday(today, 0);
  var all = workoutSessions(history).filter(function(w){ return w.date <= today; });
  var week = { total: 0, lift: 0, cardio: 0, recovery: 0 };
  all.forEach(function(w){ if(w.date >= monday){ week.total++; week[w.type]++; } });
  return { week: week, last: all[0] || null };
}

// Days with lifting, Monday to Sunday: { week, last } for the week that holds
// today and the one before. Two lifting records on one day are one lifting day.
function workoutLiftDays(history, today){
  var monday = _woMonday(today, 0), before = _woMonday(today, 1), seen = Object.create(null);
  var out = { week: 0, last: 0 };
  workoutSessions(history).forEach(function(w){
    if(w.type !== 'lift' || w.date > today || w.date < before || seen[w.date]) return;
    seen[w.date] = true;
    out[w.date >= monday ? 'week' : 'last']++;
  });
  return out;
}

// The last `count` days ending today, oldest first: [{ date, type }]. type is what
// was logged that day ('lift' first, then 'cardio', then 'recovery'), or null.
function workoutDayStrip(history, today, count){
  var kinds = Object.create(null), rank = { lift: 3, cardio: 2, recovery: 1 };
  workoutSessions(history).forEach(function(w){
    if(!kinds[w.date] || rank[w.type] > rank[kinds[w.date]]) kinds[w.date] = w.type;
  });
  var p = today.split('-'), out = [];
  for(var i = count - 1; i >= 0; i--){
    var d = new Date(+p[0], +p[1]-1, +p[2] - i);
    var date = d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
    out.push({ date: date, type: kinds[date] || null });
  }
  return out;
}

// Each session from workoutSessions, in the same order, beside the watch's workouts:
// { logged, worn, match }. watch = [{ date, type, avgHr, maxHr }], newest first, type
// as Apple names it. logged and worn = how many lifting (or how many other) workouts
// that day has in Centerpost and on the watch. The two share no id, so they pair up,
// in order, only when those counts are equal. Else match is null: it could be
// another workout's.
function workoutWatchMatch(sessions, watch){
  function key(date, lift){ return date + (lift ? '|lift' : '|other'); }
  function group(list, isLift){
    var out = Object.create(null);
    list.forEach(function(w){ var k = key(w.date, isLift(w)); (out[k] = out[k] || []).push(w); });
    return out;
  }
  function lifted(w){ return w.type === 'lift'; }
  var logged = group(sessions, lifted);
  var worn = group(watch || [], function(w){ return /StrengthTraining$/.test(w.type || ''); });
  return sessions.map(function(w){
    var k = key(w.date, lifted(w)), mine = logged[k], theirs = worn[k] || [];
    return { logged: mine.length, worn: theirs.length,
             match: mine.length === theirs.length ? theirs[mine.indexOf(w)] : null };
  });
}
// Heart rate for each session, in the same order: { avg, max } or null.
function workoutHeart(sessions, watch){
  return workoutWatchMatch(sessions, watch).map(function(m){
    return m.match && m.match.avgHr ? { avg: m.match.avgHr, max: m.match.maxHr || null } : null;
  });
}

// Minutes of recorded workouts on each day: { 'YYYY-MM-DD': minutes }. watch =
// [{ date, min }]. A day with no recorded length is left out. This is not the
// watch's Exercise ring, which also counts brisk movement outside workouts.
function workoutWatchMinutes(watch){
  var out = {};
  (watch || []).forEach(function(w){ if(w && w.date && w.min > 0) out[w.date] = (out[w.date] || 0) + w.min; });
  return out;
}

// The Monday of the week holding today, or of the week that many weeks earlier.
function _woMonday(today, weeksBack){
  var p = today.split('-'), d = new Date(+p[0], +p[1]-1, +p[2]);
  d.setDate(d.getDate() - (d.getDay() + 6) % 7 - 7 * weeksBack);
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}

// The seven days Week coach shows, Monday first (YYYY-MM-DD). On a Sunday that is
// the week starting the next day.
// weeks = how many weeks from that Monday, 1 when left out.
function workoutCoachWeek(today, weeks){
  var p = today.split('-'), sunday = new Date(+p[0], +p[1]-1, +p[2]).getDay() === 0;
  var m = _woMonday(today, sunday ? -1 : 0).split('-');
  return Array.from({ length: 7 * (weeks || 1) }, function(_, i){
    var d = new Date(+m[0], +m[1]-1, +m[2] + i);
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  });
}

// What is planned on a date: { type, prog, off }. prog = the lifting workout (0 to 2),
// or null on other days. off = the one taken off that day, or null.
// choices = workoutDays (see mergeWorkoutDays), week = WO_DAYS, Monday first.
function workoutDayPlan(choices, date, week){
  var c = (choices || {})[date] || {}, p = c.p === 0 || c.p === 1 || c.p === 2 ? c.p : null;
  if(c.t === 'lift' && p !== null) return { type: 'lift', prog: p, off: null };
  if(c.t === 'walk' || c.t === 'rest') return { type: c.t, prog: null, off: p };
  var q = date.split('-'), d = week[(new Date(+q[0], +q[1]-1, +q[2]).getDay() + 6) % 7];
  return { type: d.type, prog: d.type === 'lift' ? d.prog : null, off: null };
}
// The seven dates, Monday first, of the week holding a date.
function workoutWeekOf(date){
  var m = _woMonday(date, 0).split('-');
  return [0,1,2,3,4,5,6].map(function(i){
    var d = new Date(+m[0], +m[1]-1, +m[2] + i);
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  });
}
// What changes when the user makes a date Weights, Movement or a rest day:
//   { set: { date: { t, p } }, moves: [{ prog, from, to }] }
// moves = the workouts that changed days, so what was accepted for them can follow.
// done = { date: true } for days with a finished lifting workout.
//   Weights: if another day that week has this workout and it isn't done, the two
//     days trade. A day already past never gets a workout, it becomes a rest day.
//   Movement or rest: the workout comes off that day. No other day changes.
function workoutDayChange(choices, week, date, type, prog, done, today){
  var plan = function(d){ return workoutDayPlan(choices, d, week); };
  var now = plan(date), set = {}, moves = [];
  if(type !== 'lift'){
    if(now.type !== type) set[date] = { t: type, p: now.type === 'lift' ? now.prog : now.off };
    return { set: set, moves: moves };
  }
  if(now.type === 'lift' && now.prog === prog) return { set: set, moves: moves };
  set[date] = { t: 'lift', p: prog };
  var others = workoutWeekOf(date).filter(function(d){ return d !== date; });
  var from = others.filter(function(d){ return !done[d] && plan(d).prog === prog; })[0];
  // Not planned anywhere: the day it was taken off, if there is one.
  var other = from || others.filter(function(d){ return plan(d).off === prog; })[0];
  if(!other) return { set: set, moves: moves };
  // What this day gives in return. A finished workout stays where it was done.
  var gives = now.type !== 'lift' ? now.off : done[date] ? null : now.prog;
  if(gives === prog) gives = null;
  set[other] = { t: !from ? plan(other).type : now.type !== 'lift' ? now.type : gives === null || other < today ? 'rest' : 'lift', p: gives };
  moves.push({ prog: prog, from: other, to: date });
  if(gives !== null) moves.push({ prog: gives, from: date, to: other });
  return { set: set, moves: moves };
}

// Planned sets per muscle, most first: [{ name, sets }]. exercises = the week's
// program slots ({ id, sets:'3×8 each' }). muscles = { name: [exercise ids] }, where
// '' holds the ones that aren't counted. "Each side" is still one set.
function workoutPlanSets(exercises, muscles){
  return Object.keys(muscles).filter(Boolean).map(function(name){
    return { name: name, sets: exercises.reduce(function(sum, ex){
      return sum + (muscles[name].indexOf(ex.id) !== -1 ? parseInt(ex.sets, 10) || 0 : 0);
    }, 0) };
  }).sort(function(a,b){ return b.sets - a.sets; });
}

// Sets added to an exercise on a day (workoutAdds, see mergeWorkoutAdds).
function workoutAddedSets(adds, date, ex){
  var a = (adds || {})[date + '|' + ex];
  return a && a.n > 0 ? Math.floor(a.n) : 0;
}

// What Week coach shows. days = the seven days in order: { date, exercises, done }
// (done = that day's workout is ticked). Returns
//   { muscles: [{ name, sets, added }],                    planned sets, most first
//     tags:    [{ date, ex, n }],                          every added set this week
//     ideas:   [{ date, ex, n, on, muscle, from }] }       one line per Add button
// A muscle under target gets one idea: the planned exercise with the fewest sets,
// earliest first, today or later. An add for an exercise that is no longer planned
// that day (another workout style was chosen) is left out until it is planned again.
var WO_SMALL_MUSCLES = ['Biceps', 'Triceps'];   // presses and pulls work them too
function workoutCoach(days, muscles, adds, today, target){
  var slots = [], tags = [], ideas = [];
  days.forEach(function(d){
    d.exercises.forEach(function(ex){
      var n = workoutAddedSets(adds, d.date, ex.id);
      slots.push({ date: d.date, ex: ex.id, sets: parseInt(ex.sets, 10) || 0, n: n, open: d.date >= today && !d.done });
      if(n) tags.push({ date: d.date, ex: ex.id, n: n });
    });
  });
  var list = workoutPlanSets(slots.map(function(s){ return { id: s.ex, sets: s.sets }; }), muscles);
  list.forEach(function(m){
    var mine = slots.filter(function(s){ return muscles[m.name].indexOf(s.ex) !== -1; });
    var on = mine.filter(function(s){ return s.n; });
    m.added = on.reduce(function(sum, s){ return sum + s.n; }, 0);
    var idea = function(s, n, isOn){ ideas.push({ date: s.date, ex: s.ex, n: n, on: isOn, muscle: m.name, from: m.sets }); };
    if(on.length){
      on.forEach(function(s){ if(s.date >= today) idea(s, s.n, true); });
      return;
    }
    if(m.sets >= target) return;
    var best = mine.filter(function(s){ return s.open; })
      .sort(function(a,b){ return a.sets - b.sets || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0); })[0];
    if(best) idea(best, Math.min(target - m.sets, WO_SMALL_MUSCLES.indexOf(m.name) !== -1 ? 1 : 3), false);
  });
  return { muscles: list, tags: tags, ideas: ideas };
}

// Cardio totals from finished sessions: this week, and the last 4 weeks (this one
// and the three before, Monday to Sunday), also split by type, most minutes first.
// mi is only what was typed. It is never worked out from speed.
// Returns { week:{min,n}, month:{min,n}, types:[{ name, min, n, mi }] }.
function workoutCardio(history, today){
  var monday = _woMonday(today, 0), from = _woMonday(today, 3);
  var week = { min: 0, n: 0 }, month = { min: 0, n: 0 }, types = Object.create(null);
  workoutSessions({ workouts: history && history.workouts }).forEach(function(w){
    if(!w.cardio || w.date < from || w.date > today) return;
    var min = Math.max(0, +w.cardio.min || 0), id = String(w.cardio.type || w.name);
    var t = types[id] = types[id] || { name: w.name.replace(/^Cardio: /, ''), min: 0, n: 0, mi: 0 };
    [month, t].concat(w.date >= monday ? [week] : []).forEach(function(x){ x.min += min; x.n++; });
    t.mi += Math.max(0, +w.cardio.mi || 0);
  });
  var list = Object.keys(types).map(function(id){ return types[id]; });
  [week, month].concat(list).forEach(function(x){ x.min = Math.round(x.min); });
  list.forEach(function(t){ t.mi = Math.round(t.mi * 10) / 10; });
  list.sort(function(a,b){ return b.min - a.min || (a.name < b.name ? -1 : 1); });
  return { week: week, month: month, types: list };
}

// What to try next on Treadmill intervals, for the Next 2 weeks tab. sessions
// come from workoutSessions (newest first), heart from workoutHeart in the same
// order. Sessions count while speed, inclines and block length match the newest
// one and the total time is within 5 minutes of it. After 3, the speed goes up
// 0.1 mph when the average heart rate fell 3 beats or more from the first of
// those 3 to the last. Returns null with no session, else
// { date, mph, lo, hi, every, n, was, now, step, next }. was / now = average heart
// rate, null when unknown. step = 'wait' (under 3), 'faster', 'stay' or 'feel'
// (3 sessions with no heart rate to compare). next = the speed to try, or null.
function workoutIntervals(sessions, heart){
  var mine = [];
  sessions.forEach(function(w, i){
    if(w.cardio && w.cardio.type === 'cardio_treadmill_intervals')
      mine.push({ date: w.date, c: w.cardio, hr: (heart && heart[i] && heart[i].avg) || null });
  });
  if(!mine.length) return null;
  var c = mine[0].c, n = 0;
  function same(x){
    return ['mph','lo','hi','every'].every(function(k){ return +x[k] === +c[k]; })
      && Math.abs((+x.min || 0) - (+c.min || 0)) <= 5;
  }
  while(n < mine.length && same(mine[n].c)) n++;
  var now = mine[0].hr, was = n >= 3 ? mine[2].hr : null, mph = +c.mph || 0;
  var step = n < 3 || !mph ? 'wait' : !now || !was ? 'feel' : was - now >= 3 ? 'faster' : 'stay';
  return { date: mine[0].date, mph: mph, lo: +c.lo || 0, hi: +c.hi || 0, every: +c.every || 0, n: n,
           was: was, now: now, step: step,
           next: step === 'faster' || step === 'feel' ? Math.round((mph + 0.1) * 10) / 10 : null };
}

// Strength trends: each exercise's best set in its last session against its best
// set in the session before. kinds = WO_EXERCISES in legacy.js, read for:
//   help  - the weight is assistance, so less is better
//   timed - r is seconds. Old times typed in the weight box have no r and are
//           skipped, so seconds never pass for pounds.
// Best = most weight (or least help), then most reps or seconds. A set with no
// reps can't be compared and is skipped, and so are undated sessions. Today's
// sets wait for a completed lifting record: a light first set is not a drop.
// Returns [{ ex, date, now:{w,r}, was:{w,r}|null, trend }], newest session first
// and in the order logged within it. trend = 'up' | 'same' | 'down' | 'first'.
function workoutTrends(history, today, kinds){
  var todayDone = workoutSessions({ workouts: history && history.workouts })
    .some(function(w){ return w.type === 'lift' && w.date === today; });
  var byEx = Object.create(null);
  ((history && history.items) || []).forEach(function(r){
    if(!r || !Array.isArray(r.sets) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) return;
    if(r.date > today || (r.date === today && !todayDone)) return;
    if(!Object.prototype.hasOwnProperty.call(kinds, r.ex)) return;
    var help = kinds[r.ex].help, best = null, at = 0;
    r.sets.forEach(function(s){
      if(!s || !(+s.r > 0)) return;
      if(help && (s.w === '' || s.w == null)) return;   // blank help is unknown, not zero
      if(s.u && (!at || s.u < at)) at = s.u;
      var c = { w: +s.w || 0, r: +s.r };
      if(!best || _woSetCompare(c, best, help) > 0) best = c;
    });
    if(best) (byEx[r.ex] = byEx[r.ex] || []).push({ date: r.date, at: at, best: best });
  });
  return Object.keys(byEx).map(function(ex){
    var s = byEx[ex].sort(function(a,b){ return a.date < b.date ? 1 : -1; });
    var c = s[1] ? _woSetCompare(s[0].best, s[1].best, kinds[ex].help) : null;
    return { ex: ex, date: s[0].date, at: s[0].at, now: s[0].best, was: s[1] ? s[1].best : null,
             trend: c === null ? 'first' : c > 0 ? 'up' : c < 0 ? 'down' : 'same' };
  }).sort(function(a,b){
    if(a.date !== b.date) return a.date < b.date ? 1 : -1;
    return a.at - b.at || (a.ex < b.ex ? -1 : 1);
  });
}
// Above 0 when a is the better set.
function _woSetCompare(a, b, help){
  return (help ? b.w - a.w : a.w - b.w) || a.r - b.r;
}

// Where each lift stands, for the Patterns tab (docs/plans/fitness-dashboard.md,
// step 6). days = the plan's seven days from Monday, { exercises: [{ id, sets, eq }] }.
// kinds = WO_EXERCISES (help, timed) and equip = _woEquip, both in legacy.js.
// Looks at each exercise's last session. As in workoutTrends, today's sets wait for
// a completed lifting record. Sets with no reps, undated sessions and cardio are
// left out. Returns, Short first, then On track, Ready and no status:
//   [{ ex, eq, date, help, timed, sets: [{ w, r }], range: { n, lo, hi }|null, status, step }]
// Only the plan's own sets set the status, so a set added from Week coach can't.
//   'short' - the last one is under the range
//   'ready' - every planned set was done and reached the top
//   'track' - anything else. null - not in the plan, or no range ('4×max')
// step = { do, w, r }, for the page to put into words. w is null when no weight was
// typed or there is nothing to work out:
//   stay (at w until r) | lighter (to w; more help when help) | aim (for r) |
//   allSets (r = how many) | heavier (to w; kettlebells: w null, one bell up) |
//   lessHelp (to w) | harder (no weight to add) | longer (a hold)
var WO_BIG_STEP = ['goblet_squat', 'box_squat', 'leg_press', 'trap_bar_dl', 'db_deadlift', 'rdl'];   // 10 lb, the rest 5
// planOn(date) = the exercises planned on that date, to find the slot a session was
// logged in when days were swapped. Left out: the weekday decides.
function workoutLifts(history, today, days, kinds, equip, planOn){
  var todayDone = workoutSessions({ workouts: history && history.workouts })
    .some(function(w){ return w.type === 'lift' && w.date === today; });
  var last = Object.create(null);
  ((history && history.items) || []).forEach(function(r){
    if(!r || !Array.isArray(r.sets) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) return;
    if(r.date > today || (r.date === today && !todayDone)) return;
    if(!Object.prototype.hasOwnProperty.call(kinds, r.ex) || equip(r.ex) === 'Cardio') return;
    if(!r.sets.some(function(s){ return s && +s.r > 0; })) return;
    if(!last[r.ex] || r.date > last[r.ex].date) last[r.ex] = r;
  });
  var order = { short: 0, track: 1, ready: 2 };
  return Object.keys(last).map(function(ex){
    var rec = last[ex], kind = kinds[ex], slot = _woSlotFor(days, ex, rec.date, planOn);
    var row = { ex: ex, eq: slot ? equip(ex, ex, slot.eq) : equip(ex), date: rec.date, help: !!kind.help, timed: !!kind.timed,
                sets: _woDoneSets(rec.sets), range: slot ? _woRange(slot.sets) : null, status: null, step: null };
    if(!row.range) return row;
    // By place, not by count: a blank second set doesn't let an added one stand in.
    var mine = _woDoneSets(rec.sets.slice(0, row.range.n));
    if(!mine.length) return row;
    var end = mine[mine.length - 1], top = mine.every(function(s){ return s.r >= row.range.hi; });
    row.status = end.r < row.range.lo ? 'short' : top && mine.length >= row.range.n ? 'ready' : 'track';
    row.step = row.status === 'short' ? _woShortStep(row, end)
      : row.status === 'ready' ? _woReadyStep(row, mine)
      : top ? { do: 'allSets', w: null, r: row.range.n } : { do: 'aim', w: null, r: row.range.hi };
    return row;
  }).sort(function(a,b){
    var x = a.status ? order[a.status] : 3, y = b.status ? order[b.status] : 3;
    return x - y || (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.ex < b.ex ? -1 : 1);
  });
}

// The weight accepted for an exercise on a day, or null (see mergeWorkoutTargets).
var WO_WEIGHT_STEPS = ['lighter', 'heavier', 'lessHelp'];
function workoutTarget(targets, date, ex){
  var t = (targets || {})[date + '|' + ex];
  return t && WO_WEIGHT_STEPS.indexOf(t.do) !== -1 ? t : null;
}

// An accepted or suggested weight in words: '90 lb, 3 sets of 8'. sets = the plan's
// text ('3×8–10 each'): a new weight starts at the low end. Left out: the weight only.
function workoutTargetText(t, help, eq, sets){
  var kb = eq === 'Kettlebell', text;
  if(t.w !== null && t.w !== undefined) text = help && +t.w === 0 ? 'no help' : t.w + ' lb' + (help ? ' of help' : '');
  else if(t.do === 'lessHelp') text = '5 lb less help';
  else if(t.do === 'lighter') text = help ? 'about 10% more help' : kb ? 'one kettlebell lighter' : 'about 10% lighter';
  else text = kb ? 'one kettlebell heavier' : 'a little heavier';
  var range = _woRange(sets);
  return text + (range ? ', ' + range.n + ' sets of ' + range.lo + (/each/.test(sets) ? ' each' : '') : '');
}

// What Next 2 weeks shows. days = 14 days in order, as in workoutCoach, and lifts =
// workoutLifts for the same plan. Returns
//   { tags:  [{ date, ex, n } or { date, ex, step }],     everything accepted
//     cards: [{ ex, on, dates, lift, step }               a new weight
//          or { ex, on, dates, n, muscle, from }] }       extra sets
// dates = the days a tap changes: planned, today or later, not ticked.
// An accepted card always shows, or it could not be taken off. When a later session
// changes the suggestion, the new one is offered beside the one already accepted.
var WO_NEXT_WEIGHTS = 4, WO_NEXT_SETS = 2;
function workoutNext(days, lifts, muscles, targets, adds, today, setTarget){
  var isOpen = function(d){ return d.date >= today && !d.done; };
  var slot = function(d, ex){ return d.exercises.filter(function(e){ return e.id === ex; })[0]; };
  var cap = function(cards, max){
    var left = max - cards.filter(function(c){ return c.on; }).length;
    return cards.filter(function(c){ return c.on || left-- > 0; });
  };

  var tags = [];
  days.forEach(function(d){
    d.exercises.forEach(function(e){
      var t = workoutTarget(targets, d.date, e.id), n = workoutAddedSets(adds, d.date, e.id);
      if(t) tags.push({ date: d.date, ex: e.id, step: t });
      if(n) tags.push({ date: d.date, ex: e.id, n: n });
    });
  });

  var weights = [];
  lifts.forEach(function(l){
    var open = days.filter(function(d){ return isOpen(d) && slot(d, l.ex); }), saved = [];
    var same = function(s){ return function(c){ return c.step.do === s.do && c.step.w === s.w; }; };
    open.forEach(function(d){
      var t = workoutTarget(targets, d.date, l.ex);
      if(!t) return;
      var card = saved.filter(same(t))[0];
      if(!card) saved.push(card = { ex: l.ex, on: true, dates: [], lift: l, step: { do: t.do, w: t.w } });
      card.dates.push(d.date);
    });
    weights = weights.concat(saved);
    if(!l.step || WO_WEIGHT_STEPS.indexOf(l.step.do) === -1 || saved.some(same(l.step))) return;
    // Another day's style can plan the same move with no weight.
    var dates = open.filter(function(d){ return slot(d, l.ex).eq !== 'Bodyweight'; }).map(function(d){ return d.date; });
    if(dates.length) weights.push({ ex: l.ex, on: false, dates: dates, lift: l, step: { do: l.step.do, w: l.step.w } });
  });

  // Each week is counted on its own, by the same rules as Week coach. The second
  // week picks the exercise, because none of its days have passed.
  var sets = [], first = days.slice(0, 7), second = days.slice(7);
  var one = workoutCoach(first, muscles, adds, today, setTarget), two = workoutCoach(second, muscles, adds, today, setTarget);
  one.ideas.concat(two.ideas).forEach(function(i){
    if(!i.on || !days.some(function(d){ return d.date === i.date && isOpen(d); })) return;
    var card = sets.filter(function(c){ return c.ex === i.ex && c.n === i.n; })[0];
    if(!card) sets.push(card = { ex: i.ex, on: true, dates: [], n: i.n, muscle: i.muscle, from: i.from });
    card.dates.push(i.date);
  });
  two.ideas.forEach(function(i){
    if(i.on) return;
    var at = second.map(function(d){ return d.date; }).indexOf(i.date), now = first[at];
    var has = one.muscles.some(function(m){ return m.name === i.muscle && m.added; });
    var both = isOpen(now) && slot(now, i.ex) && !has;
    sets.push({ ex: i.ex, on: false, dates: both ? [now.date, i.date] : [i.date], n: i.n, muscle: i.muscle, from: i.from });
  });
  // The muscles furthest under target first.
  sets.sort(function(a,b){ return b.n - a.n || a.from - b.from; });

  return { tags: tags, cards: cap(weights, WO_NEXT_WEIGHTS).concat(cap(sets, WO_NEXT_SETS)) };
}
// The sets with reps. w is null when no weight was typed.
function _woDoneSets(sets){
  return sets.filter(function(s){ return s && +s.r > 0; })
    .map(function(s){ return { w: s.w === '' || s.w == null || isNaN(+s.w) ? null : +s.w, r: +s.r }; });
}
// The plan's slot for an exercise. When two days have it, the one it was done on.
function _woSlotFor(days, ex, date, planOn){
  var on = planOn && planOn(date).filter(function(e){ return e.id === ex; })[0];
  if(on) return on;
  var p = date.split('-'), at = (new Date(+p[0], +p[1] - 1, +p[2]).getDay() + 6) % 7, first = null, same = null;
  days.forEach(function(d, i){
    d.exercises.forEach(function(e){
      if(e.id !== ex) return;
      first = first || e;
      if(i === at) same = same || e;
    });
  });
  return same || first;
}
// '3×6–10 each' -> { n: 3, lo: 6, hi: 10 }. '3×8' -> 8 and 8. '4×max' -> null.
function _woRange(sets){
  var m = /^(\d+)×\s*(\d+)(?:[–-](\d+))?/.exec(sets || '');
  return m ? { n: +m[1], lo: +m[2], hi: +(m[3] || m[2]) } : null;
}
// 1 or 2 reps under: stay. 3 or more: about 10% easier, to a whole 5 lb. Holds and
// bodyweight moves have no weight to take off, so they stay.
function _woShortStep(row, end){
  var stay = { do: 'stay', w: end.w, r: row.range.lo };
  if(row.range.lo - end.r < 3 || row.timed || row.eq === 'Bodyweight') return stay;
  if(row.eq === 'Kettlebell' || end.w === null) return { do: 'lighter', w: null, r: null };
  var w = row.help ? Math.ceil(end.w * 11 / 50) * 5 : Math.floor(end.w * 9 / 50) * 5;
  return w > 0 ? { do: 'lighter', w: w, r: null } : stay;
}
function _woReadyStep(row, mine){
  if(row.timed) return { do: 'longer', w: null, r: null };
  // From the hardest set: the most weight, or the least help.
  var typed = mine.filter(function(s){ return s.w !== null; }).map(function(s){ return s.w; });
  var w = !typed.length ? null : row.help ? Math.min.apply(null, typed) : Math.max.apply(null, typed);
  if(row.eq === 'Bodyweight' || (row.help && w === 0)) return { do: 'harder', w: null, r: null };
  if(row.help) return { do: 'lessHelp', w: w === null ? null : Math.max(0, w - 5), r: null };
  if(row.eq === 'Kettlebell' || w === null) return { do: 'heavier', w: null, r: null };
  return { do: 'heavier', w: w + (WO_BIG_STEP.indexOf(row.ex) !== -1 ? 10 : 5), r: null };
}

// Reconcile a local state snapshot against a cloud snapshot. Returns ONLY the
// fields it owns (the synced arrays + both merged tombstone maps) for the
// caller to Object.assign onto state. Pure — never mutates its inputs.
//
// opts (optional): { lastSyncedAt, serverNow } — lastSyncedAt is the server
// time (ms or ISO) of this device's last successful cloud merge; serverNow is
// the server time of the cloud copy being merged (enables pruning). Without
// opts the result is exactly the pre-floor behaviour (no stale check, no
// prune, no _parked). WITH opts the result always carries _parked (an array,
// often empty) of { kind, item[, projectId] } — the caller MUST remove it
// before assigning onto state, or it would be saved in the blob.
function reconcileSync(local, cloud, opts){
  local = local || {}; cloud = cloud || {};
  var tomb = mergeTombstones(local._tombstones, cloud._tombstones);
  var floor = mergeTombstoneFloor(local._tombstoneFloor, cloud._tombstoneFloor);
  var stale = !!opts && isStaleForFloor(opts.lastSyncedAt, floor);
  var parked = [];
  if(stale){
    // Rebuild `local` with every local-only item moved to `parked`. A shallow
    // copy, so the caller's object is never touched.
    var l2 = Object.assign({}, local);
    SYNC_ACTIVE_ARRAYS.forEach(function(k){
      var s = _splitLocalOnly(local[k], cloud[k], tomb);
      s.only.forEach(function(it){ parked.push({ kind:k, item:it }); });
      l2[k] = s.keep;
    });
    var cloudProj = Object.create(null);
    (Array.isArray(cloud.projects)?cloud.projects:[]).forEach(function(p){ if(p&&p.id!=null) cloudProj[p.id]=p; });
    var sp = _splitLocalOnly(local.projects, cloud.projects, tomb);
    sp.only.forEach(function(p){ parked.push({ kind:'projects', item:p }); });
    l2.projects = sp.keep.map(function(p){
      var ss = _splitLocalOnly(p.subtasks, cloudProj[p.id].subtasks, tomb);
      ss.only.forEach(function(s){ parked.push({ kind:'subtasks', projectId:p.id, item:s }); });
      return Object.assign({}, p, { subtasks: ss.keep });
    });
    local = l2;
  }
  // Removals of ARCHIVE records live in their own grow-only map. They can't
  // share _tombstones: an archive record's id is the same id the live item
  // had, which _tombstones already holds from the original completion, so a
  // reused entry there would be indistinguishable and couldn't represent
  // "the user cleared this history entry".
  var archiveTomb = mergeTombstones(local._archiveTombstones, cloud._archiveTombstones);
  var out = { _tombstones: tomb, _archiveTombstones: archiveTomb,
              _devices: mergeDeviceHeartbeats(local._devices, cloud._devices) };
  SYNC_ACTIVE_ARRAYS.forEach(function(k){
    out[k] = _dropTombstoned(mergeById(local[k], cloud[k]), tomb);
  });
  out.projects = mergeProjects(local.projects, cloud.projects, tomb);
  SYNC_UNION_ARRAYS.forEach(function(k){
    if(Array.isArray(local[k]) || Array.isArray(cloud[k])){
      // Union by id (concurrent completions on two devices both survive),
      // then drop only entries the user removed from history — filtered by
      // archiveTomb, never the live-item tomb (whose ids overlap by design).
      out[k] = _dropTombstoned(mergeById(local[k], cloud[k]), archiveTomb);
    }
  });
  if(local.workoutLog || cloud.workoutLog){
    out.workoutLog = mergeWorkoutLog(local.workoutLog, cloud.workoutLog, (local._updatedAt||0) > (cloud._updatedAt||0));
  }
  if(local.workoutAdds || cloud.workoutAdds) out.workoutAdds = mergeWorkoutAdds(local.workoutAdds, cloud.workoutAdds);
  if(local.workoutTargets || cloud.workoutTargets) out.workoutTargets = mergeWorkoutTargets(local.workoutTargets, cloud.workoutTargets);
  if(local.workoutDays || cloud.workoutDays) out.workoutDays = mergeWorkoutDays(local.workoutDays, cloud.workoutDays);
  // Prune LAST: the arrays above were filtered with the full map, so an item
  // whose tombstone is past the window is still removed in the same merge
  // that forgets the tombstone.
  if(opts && opts.serverNow!=null && pruneAllowed(out._devices, opts.serverNow)){
    var cutoff=_syncMs(opts.serverNow)-TOMBSTONE_MAX_AGE_MS;
    var pr=pruneTombstones(tomb, cutoff);
    if(pr.pruned){
      out._tombstones=pr.tomb;
      floor=mergeTombstoneFloor(floor, new Date(cutoff).toISOString());
    }
  }
  // Only when one exists: an absent floor must not add a key (callers
  // Object.assign this result onto state).
  if(floor!==undefined) out._tombstoneFloor = floor;
  if(opts) out._parked = parked;
  return out;
}

// The protein, sleep and HRV cards on Next 2 weeks (step 8b). data = the reply from
// jarvis /fitness-data. Counted by date, so a missing day is a missing reading.
//   protein: { grams, lb, date }   null without a weigh-in in the last 30 days
//   sleep:   { nights, avg, high, low }   in minutes, over the nights with data in the
//            last 14 (the watch isn't worn every night). null avg, high, low with none
//   hrv:     { avg, last }         10 days ending today, avg null under 5 readings.
//            last = the two newest readings, [{ date, low }], older first. Days
//            without one are skipped
// A part that failed to load is null.
var WATCH_HRV_LOW = 0.8;   // low = at least 20% under the 10-day average
function workoutWatchCards(data, today){
  var p = today.split('-');
  var back = function(n){
    var d = new Date(+p[0], +p[1]-1, +p[2] - n);
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  };
  var out = { protein: null, sleep: null, hrv: null }, w = data.weight;
  // 1.6 g per kg, to the nearest 5 g.
  if(w && w.lb > 0 && w.date > back(30)) out.protein = { grams: Math.round(w.lb / 2.20462 * 1.6 / 5) * 5, lb: w.lb, date: w.date };
  if(!data.days) return out;
  var byDate = Object.create(null);
  data.days.forEach(function(d){ byDate[d.date] = d; });
  var last = function(count, field){
    return Array.from({ length: count }, function(_, i){ var d = byDate[back(i)]; return d && d[field] > 0 ? d[field] : null; });
  };
  var mean = function(list){ return list.reduce(function(a, b){ return a + b; }, 0) / list.length; };
  var real = function(v){ return v !== null; };
  var nights = last(14, 'sleepMin').filter(real);
  var some = nights.length > 0;
  out.sleep = { nights: nights.length, avg: some ? Math.round(mean(nights)) : null,
                high: some ? Math.max.apply(null, nights) : null, low: some ? Math.min.apply(null, nights) : null };
  var hrv = last(10, 'hrv').map(function(v, i){ return { date: back(i), v: v }; }).filter(function(r){ return real(r.v); });
  var avg = hrv.length >= 5 ? mean(hrv.map(function(r){ return r.v; })) : null;
  out.hrv = avg === null ? { avg: null, last: [] } : { avg: Math.round(avg), last: hrv.slice(0, 2).reverse().map(function(r){
    return { date: r.date, low: r.v <= avg * WATCH_HRV_LOW };
  }) };
  return out;
}

// Reconcile a monotonic lifetime completion counter across every source we
// have on load: the value already in memory, the value carried by the loaded
// doc, and the length of the archive array the counter summarizes.
//
// KEY INVARIANT: the archive array is a capped recent-SUBSET of all completions
// (state.completedTasks is sliced to COMPLETED_TASKS_MAX), so the true lifetime
// total can NEVER be smaller than the array currently in hand. `arrayFloor` is
// therefore always a valid lower bound, and taking the max of all three:
//   - seeds a pre-counter doc (loadedValue undefined) from the array,
//   - preserves a real, higher synced total from another device,
//   - and SELF-HEALS a `0` that was persisted before the counter existed.
//
// That last case is the bug this replaces: the old code seeded only when the
// counter was `=== undefined`, but _saveCompletedTasksDoc persists
// `lifetime: counter || 0`, so a save firing before the seed wrote a literal
// `0` into the doc. On the next load `loadedValue` was `0` (not undefined), the
// seed never re-fired, and the badge was pinned at 0 across every reload. A
// max-with-floor has no such gate: the array length drags it back up.
function reconcileLifetimeCounter(inMemory, loadedValue, arrayFloor){
  return Math.max(inMemory||0, loadedValue||0, arrayFloor||0);
}

// Test-only export. `module` is undefined in the browser, so this is a no-op
// there; under Node's CommonJS loader it exposes the pure functions for
// test/sync-merge.test.mjs.
if(typeof module!=='undefined' && module.exports){
  module.exports = { workoutHistoryImportable, workoutHistoryFromLog, mergeWorkoutHistory, sameWorkoutHistory, workoutHistoryCount, workoutSessions, workoutSummary, workoutLiftDays, workoutDayStrip, workoutHeart, workoutWatchMatch, workoutWatchMinutes, workoutCoachWeek, workoutDayPlan, workoutWeekOf, workoutDayChange, workoutPlanSets, workoutAddedSets, workoutCoach, workoutTrends, workoutLifts, workoutTarget, workoutTargetText, workoutNext, workoutWatchCards, workoutCardio, workoutIntervals, mergeWorkoutLog,_syncItemTime, mergeById, mergeTombstones, _dropTombstoned, mergeProjects, reconcileSync, reconcileLifetimeCounter, mergeDeviceHeartbeats, DEVICE_HEARTBEAT_MAX, SYNC_ACTIVE_ARRAYS, SYNC_UNION_ARRAYS,
                     mergeTombstoneFloor, isStaleForFloor, SYNC_VERSION, TOMBSTONE_STALE_MARGIN_MS,
                     pruneAllowed, pruneTombstones, TOMBSTONE_MAX_AGE_MS, DEVICE_IGNORE_STALE_DAYS };
}
