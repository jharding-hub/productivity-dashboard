// Tests for public/recurrence-engine.js -- the recurrence ADVANCEMENT engine
// (as opposed to quick-add-parser.test.mjs, which tests extracting a
// recurrence rule out of typed text). Pure function, no browser. Extracted
// from legacy.js and extended with day-sets + until-date during panel-survey
// Stage 7 (A-16), 2026-08-19. Run: npm run test:recurrence
//
// TZ pinned before any Date use, and NOW is passed explicitly to every call
// (recurrence-engine.js's third, optional param -- same convention as
// quick-add-parser.js's parseQuickAdd(text, now)). Without it, every case
// whose due date happens to be in the past relative to the real wall clock
// on whatever day this suite runs would silently take the "completed late"
// branch instead of the one under test -- exactly the trap the first draft
// of this file fell into.
process.env.TZ = 'America/New_York';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { _nextRecurrenceDate, _nextOccurrenceOnOrAfter, _missedRepeatCopy } = require('../public/recurrence-engine.js');

// Fixed reference instant, a Wednesday, matching quick-add-parser.test.mjs's
// pattern of pinning one NOW per file.
const NOW = new Date('2026-08-19T12:00:00');

// ── Regression: the pre-A-16 shapes are unaffected by the extraction ───────
// Due dates here are on/after NOW so none of them trip the "completed late"
// clamp below -- that branch gets its own dedicated test instead.
test('daily/weekly/monthly with interval N advance unchanged', () => {
  assert.equal(_nextRecurrenceDate('2026-08-19', { freq: 'daily', interval: 1 }, NOW), '2026-08-20');
  assert.equal(_nextRecurrenceDate('2026-08-19', { freq: 'daily', interval: 3 }, NOW), '2026-08-22');
  assert.equal(_nextRecurrenceDate('2026-08-19', { freq: 'weekly', interval: 1 }, NOW), '2026-08-26');
  assert.equal(_nextRecurrenceDate('2026-08-19', { freq: 'weekly', interval: 2 }, NOW), '2026-09-02');
  // A future due date, so the month-end clamp math (Jan 31 + 1mo -> Feb 28,
  // not Mar 3) is exercised on its own terms, not via the late-clamp branch.
  assert.equal(_nextRecurrenceDate('2027-01-31', { freq: 'monthly', interval: 1 }, NOW), '2027-02-28');
});
test('missing/malformed input returns null, same as before', () => {
  assert.equal(_nextRecurrenceDate('', { freq: 'daily', interval: 1 }, NOW), null);
  assert.equal(_nextRecurrenceDate('2026-08-19', null, NOW), null);
  assert.equal(_nextRecurrenceDate('2026-08-19', { interval: 1 }, NOW), null);
  assert.equal(_nextRecurrenceDate('not-a-date', { freq: 'daily', interval: 1 }, NOW), null);
});
test('a due date already in the past counts forward from NOW, not the stale date', () => {
  // 2026-01-01 is long before NOW (2026-08-19) -- must not advance from January.
  const next = _nextRecurrenceDate('2026-01-01', { freq: 'daily', interval: 1 }, NOW);
  assert.equal(next, '2026-08-20');
});

// ── A-16: multi-weekday day-sets ────────────────────────────────────────────
// These due dates are all well after NOW, so they exercise the day-set
// advancement logic on its own -- the late-clamp interaction has its own
// dedicated test below.
test('day-set: advances to the next day in the set, same week', () => {
  // 2027-03-01 is a Monday; Mon/Wed/Fri -> next is Wednesday the 3rd.
  const r = { freq: 'weekly', interval: 1, days: [1, 3, 5] };
  assert.equal(_nextRecurrenceDate('2027-03-01', r, NOW), '2027-03-03');
  assert.equal(_nextRecurrenceDate('2027-03-03', r, NOW), '2027-03-05'); // Wed -> Fri
});
test('day-set: wraps to next week’s earliest day once the week is exhausted', () => {
  // 2027-03-05 is a Friday, the last day in the Mon/Wed/Fri set this week.
  const r = { freq: 'weekly', interval: 1, days: [1, 3, 5] };
  assert.equal(_nextRecurrenceDate('2027-03-05', r, NOW), '2027-03-08'); // -> next Monday
});
test('day-set: a single-day set behaves like plain weekly recurrence', () => {
  const r = { freq: 'weekly', interval: 1, days: [3] };
  assert.equal(_nextRecurrenceDate('2027-03-03', r, NOW), '2027-03-10'); // Wed -> next Wed
});
test('day-set: a completed-late due date counts forward from NOW, then lands on a set day', () => {
  const r = { freq: 'weekly', interval: 1, days: [1, 3, 5] };
  // NOW (2026-08-19) is itself a Wednesday, IN the set -- clamped d starts
  // there, so the next occurrence is the next set day after it: Friday.
  assert.equal(_nextRecurrenceDate('2020-01-01', r, NOW), '2026-08-21');
});

// ── A-16: until-date ends the series ────────────────────────────────────────
test('until: returns null once the next occurrence would fall after it', () => {
  const r = { freq: 'daily', interval: 1, until: '2026-08-20' };
  assert.equal(_nextRecurrenceDate('2026-08-19', r, NOW), '2026-08-20'); // still within range
  assert.equal(_nextRecurrenceDate('2026-08-20', r, NOW), null); // 08-21 > until
});
test('until: combines with a day-set to cut off a class schedule mid-week', () => {
  const r = { freq: 'weekly', interval: 1, days: [1, 3, 5], until: '2026-08-21' };
  assert.equal(_nextRecurrenceDate('2026-08-19', r, NOW), '2026-08-21'); // last class, on the until date itself
  assert.equal(_nextRecurrenceDate('2026-08-21', r, NOW), null); // series is over
});
test('until: an until date far in the future never cuts anything off', () => {
  const r = { freq: 'monthly', interval: 1, until: '2030-01-01' };
  assert.equal(_nextRecurrenceDate('2026-08-19', r, NOW), '2026-09-19');
});

// ── 2026-10-03: monthly on the Nth weekday ("1st Monday") ──────────────────
// The bug: a meeting set up on the first Monday of August 2026 (the 3rd) came
// back on Thu Sep 3, then Sat Oct 3 -- "monthly" only knew "same date".
// nth 1-4 or -1 (last), weekday 0-6. Due dates here are after NOW.
test('nth weekday: 1st Monday advances to the 1st Monday of each next month', () => {
  const r = { freq: 'monthly', interval: 1, nth: 1, weekday: 1 };
  assert.equal(_nextRecurrenceDate('2026-10-05', r, NOW), '2026-11-02');
  assert.equal(_nextRecurrenceDate('2026-11-02', r, NOW), '2026-12-07');
});
test('nth weekday: 2nd Tuesday rolls over the year end', () => {
  const r = { freq: 'monthly', interval: 1, nth: 2, weekday: 2 };
  assert.equal(_nextRecurrenceDate('2026-12-08', r, NOW), '2027-01-12');
});
test('nth weekday: the 4th one always exists, even in February', () => {
  const r = { freq: 'monthly', interval: 1, nth: 4, weekday: 6 };
  assert.equal(_nextRecurrenceDate('2027-01-23', r, NOW), '2027-02-27');
});
test('nth weekday: nth -1 is the LAST one, 4th or 5th', () => {
  const r = { freq: 'monthly', interval: 1, nth: -1, weekday: 5 };
  assert.equal(_nextRecurrenceDate('2026-10-30', r, NOW), '2026-11-27');
  assert.equal(_nextRecurrenceDate('2026-11-27', r, NOW), '2026-12-25');
  assert.equal(_nextRecurrenceDate('2026-12-25', r, NOW), '2027-01-29'); // a 5th Friday
});
test('nth weekday: interval 3 is every quarter, on the pattern', () => {
  const r = { freq: 'monthly', interval: 3, nth: 1, weekday: 1 };
  assert.equal(_nextRecurrenceDate('2026-10-05', r, NOW), '2027-01-04');
});
test('nth weekday: a due date BEFORE this month\'s Nth weekday is still owed it', () => {
  // Due Sat Oct 3 (the bugged date), rule now says 1st Monday -> Mon Oct 5.
  const r = { freq: 'monthly', interval: 1, nth: 1, weekday: 1 };
  assert.equal(_nextRecurrenceDate('2026-10-03', r, new Date('2026-10-03T12:00:00')), '2026-10-05');
});
test('nth weekday: a malformed rule falls back to the plain same-date meaning', () => {
  assert.equal(_nextRecurrenceDate('2026-10-05', { freq: 'monthly', interval: 1, nth: 5, weekday: 1 }, NOW), '2026-11-05');
  assert.equal(_nextRecurrenceDate('2026-10-05', { freq: 'monthly', interval: 1, nth: 1, weekday: 9 }, NOW), '2026-11-05');
});
test('nth weekday: until ends the series like every other rule', () => {
  const r = { freq: 'monthly', interval: 1, nth: 1, weekday: 1, until: '2026-11-15' };
  assert.equal(_nextRecurrenceDate('2026-10-05', r, NOW), '2026-11-02');
  assert.equal(_nextRecurrenceDate('2026-11-02', r, NOW), null);
});
test('plain monthly still means the same DATE (the old behavior, unchanged)', () => {
  const r = { freq: 'monthly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-08-03', r, new Date('2026-08-03T12:00:00')), '2026-09-03');
});

// ── 2026-10-03: a late completion keeps the task's own schedule ────────────
// Before: weekly/monthly restarted from the day it was ticked off, so
// "Every Saturday" done on Sunday became every Sunday.
test('late weekly: stays on its weekday, first one after today', () => {
  const r = { freq: 'weekly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-09-26', r, new Date('2026-09-27T12:00:00')), '2026-10-03'); // Sat stays Sat
  assert.equal(_nextRecurrenceDate('2026-01-03', r, NOW), '2026-08-22'); // months late, still a Saturday
});
test('late weekly: done late ON a scheduled day goes to the next one, never due again today', () => {
  const r = { freq: 'weekly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-08-08', r, new Date('2026-08-15T12:00:00')), '2026-08-22');
});
test('late weekly: every 2 weeks keeps its fortnight grid', () => {
  const r = { freq: 'weekly', interval: 2 };
  // Grid from Sat Aug 1: Aug 15, Aug 29. NOW is Wed Aug 19 -> Aug 29, not Sep 2.
  assert.equal(_nextRecurrenceDate('2026-08-01', r, NOW), '2026-08-29');
});
test('late monthly: same-date rule stays on its date', () => {
  const r = { freq: 'monthly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-09-03', r, new Date('2026-09-05T12:00:00')), '2026-10-03');
});
test('late monthly: a clamp on the way does not drag later months', () => {
  const r = { freq: 'monthly', interval: 1 };
  // Due Jan 31, done Mar 5: Feb 28 has passed -> Mar 31, not Mar 28.
  assert.equal(_nextRecurrenceDate('2027-01-31', r, new Date('2027-03-05T12:00:00')), '2027-03-31');
});
test('late nth weekday: 1st Monday done two days late stays the 1st Monday', () => {
  const r = { freq: 'monthly', interval: 1, nth: 1, weekday: 1 };
  assert.equal(_nextRecurrenceDate('2026-09-07', r, new Date('2026-09-09T12:00:00')), '2026-10-05');
  // Done so late the next month's one is still ahead -> that one, not a skip.
  assert.equal(_nextRecurrenceDate('2026-10-05', r, new Date('2026-11-01T12:00:00')), '2026-11-02');
});
test('late daily: still restarts from today (unchanged)', () => {
  assert.equal(_nextRecurrenceDate('2026-08-10', { freq: 'daily', interval: 3 }, NOW), '2026-08-22');
});

// ── Overdue carry-over keeps the series on its own day (2026-11-12) ─────────
// "Move to today" / Fresh Start / snooze shift an overdue copy's due date and
// legacy.js records the original date as recurAnchor (4th param). The series
// must keep stepping from the anchor, not the carried-over date.
test('carry-over: weekly stays on its original weekday', () => {
  // Due Sat 2026-08-15, carried over to today (Wed 08-19), done today.
  const r = { freq: 'weekly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-08-19', r, NOW, '2026-08-15'), '2026-08-22'); // Sat
  // Without the anchor it drifts to Wednesday -- the bug.
  assert.equal(_nextRecurrenceDate('2026-08-19', r, NOW), '2026-08-26');
});
test('carry-over: completed early, before the carried-over date', () => {
  // Due Sat 08-15, snoozed a week to Sat 08-22, ticked off early on Wed 08-19:
  // next is the Saturday AFTER the snoozed copy, never the copy's own date.
  const r = { freq: 'weekly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-08-22', r, NOW, '2026-08-15'), '2026-08-29');
  // Moved by a non-whole week (Sat -> Mon 08-24), done early: next Saturday after it.
  assert.equal(_nextRecurrenceDate('2026-08-24', r, NOW, '2026-08-15'), '2026-08-29');
});
test('carry-over: monthly same-date and biweekly keep their schedule', () => {
  // Due the 15th of August, carried to the 19th -> 15th of September.
  assert.equal(_nextRecurrenceDate('2026-08-19', { freq: 'monthly', interval: 1 }, NOW, '2026-08-15'), '2026-09-15');
  // Biweekly carried over keeps its parity from the anchor (08-08 -> 08-22).
  assert.equal(_nextRecurrenceDate('2026-08-19', { freq: 'weekly', interval: 2 }, NOW, '2026-08-08'), '2026-08-22');
});
test('carry-over: a bogus anchor is ignored', () => {
  const r = { freq: 'weekly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-08-19', r, NOW, 'junk'), '2026-08-26');
});
test('"this one only" moved EARLIER keeps the series and skips the replaced day', () => {
  // Every Saturday; the Sat 08-22 occurrence moved to Thu 08-20 only.
  // Done Thursday -> next is Sat 08-29, not Sat 08-22 (that one was moved)
  // and not Thu 08-27 (the series didn't move).
  const r = { freq: 'weekly', interval: 1 };
  assert.equal(_nextRecurrenceDate('2026-08-20', r, NOW, '2026-08-22'), '2026-08-29');
  // Monthly on the 25th, this month's moved up to the 21st -> Sep 25.
  assert.equal(_nextRecurrenceDate('2026-08-21', { freq: 'monthly', interval: 1 }, NOW, '2026-08-25'), '2026-09-25');
});
test('"this one only" moved LATER on time keeps the series day', () => {
  // Sat 08-22 moved to Mon 08-24 only; done Monday -> Sat 08-29.
  assert.equal(_nextRecurrenceDate('2026-08-24', { freq: 'weekly', interval: 1 }, NOW, '2026-08-22'), '2026-08-29');
});

// ── Missed-repeat skip-ahead (2026-12-05) ─────────────────────────────────
// _nextOccurrenceOnOrAfter(due, rule, today, anchor): the first occurrence on
// or after TODAY for a repeat left undone past its date. Today is passed as a
// day string (legacy.js passes todayStr(), which respects the day anchor), so
// no NOW is needed. TODAY is Sat 2026-12-05.
const TODAY = '2026-12-05';
const skip = (due, r, anchor) => _nextOccurrenceOnOrAfter(due, r, TODAY, anchor);
test('skip-ahead: daily missed becomes today', () => {
  assert.equal(skip('2026-12-03', { freq: 'daily', interval: 1 }), '2026-12-05');
  assert.equal(skip('2026-11-01', { freq: 'daily', interval: 1 }), '2026-12-05');
});
test('skip-ahead: daily interval N counts from yesterday', () => {
  // Floor is yesterday (Fri 12-04), +3 -> Mon 12-07.
  assert.equal(skip('2026-12-01', { freq: 'daily', interval: 3 }), '2026-12-07');
});
test('skip-ahead: weekly Thursday missed becomes next Thursday', () => {
  assert.equal(skip('2026-12-03', { freq: 'weekly', interval: 1 }), '2026-12-10');
  // Missed for weeks: still lands on the next Thursday, not several copies.
  assert.equal(skip('2026-11-12', { freq: 'weekly', interval: 1 }), '2026-12-10');
});
test('skip-ahead: weekly on its own weekday that is today becomes today', () => {
  // Every Saturday, missed last Saturday -> today.
  assert.equal(skip('2026-11-28', { freq: 'weekly', interval: 1 }), '2026-12-05');
});
test('skip-ahead: biweekly keeps its parity', () => {
  // Every other Thursday from 11-19: 12-03 (missed), next 12-17.
  assert.equal(skip('2026-12-03', { freq: 'weekly', interval: 2 }), '2026-12-17');
  assert.equal(skip('2026-11-19', { freq: 'weekly', interval: 2 }), '2026-12-17'); // 12-03 already passed
});
test('skip-ahead: weekly day-set picks the next day in the set', () => {
  // Mon/Wed/Fri (1,3,5), missed Wed 12-02 -> Mon 12-07.
  assert.equal(skip('2026-12-02', { freq: 'weekly', interval: 1, days: [1, 3, 5] }), '2026-12-07');
  // Sat/Sun (0,6) -> today (Sat).
  assert.equal(skip('2026-11-29', { freq: 'weekly', interval: 1, days: [0, 6] }), '2026-12-05');
});
test('skip-ahead: monthly same-date', () => {
  // The 3rd of every month, missed Dec 3 -> Jan 3.
  assert.equal(skip('2026-12-03', { freq: 'monthly', interval: 1 }), '2027-01-03');
  // The 5th, missed Nov 5 -> today (Dec 5).
  assert.equal(skip('2026-11-05', { freq: 'monthly', interval: 1 }), '2026-12-05');
  // The 31st, missed Oct 31 -> Dec 31 (Nov clamps to 30th, which is past).
  assert.equal(skip('2026-10-31', { freq: 'monthly', interval: 1 }), '2026-12-31');
});
test('skip-ahead: monthly Nth weekday', () => {
  // 1st Thursday (Dec 3) missed -> 1st Thursday of Jan (Jan 7 2027).
  assert.equal(skip('2026-12-03', { freq: 'monthly', interval: 1, nth: 1, weekday: 4 }), '2027-01-07');
  // Last Friday of Nov (11-27) missed -> last Friday of Dec (12-25).
  assert.equal(skip('2026-11-27', { freq: 'monthly', interval: 1, nth: -1, weekday: 5 }), '2026-12-25');
});
test('skip-ahead: ended series (until) returns null', () => {
  assert.equal(skip('2026-12-03', { freq: 'weekly', interval: 1, until: '2026-12-06' }), null);
  // until reached exactly on the next date still counts.
  assert.equal(skip('2026-12-03', { freq: 'weekly', interval: 1, until: '2026-12-10' }), '2026-12-10');
});
test('skip-ahead: recurAnchor keeps a carried-over weekly on its own weekday', () => {
  // Every Thursday; the 11-26 copy was carried to Mon 11-30 and missed again.
  assert.equal(skip('2026-11-30', { freq: 'weekly', interval: 1 }, '2026-11-26'), '2026-12-10');
  // Without the anchor it would drift to Monday.
  assert.equal(skip('2026-11-30', { freq: 'weekly', interval: 1 }), '2026-12-07');
});
test('skip-ahead: "this one only" moved earlier then missed skips the day it replaced', () => {
  // Every Saturday; today's (12-05) copy was moved to Fri 12-04 and missed.
  // That Friday copy WAS today's Saturday, so the next is Sat 12-12.
  assert.equal(skip('2026-12-04', { freq: 'weekly', interval: 1 }, '2026-12-05'), '2026-12-12');
});
test('skip-ahead: malformed input returns null', () => {
  assert.equal(_nextOccurrenceOnOrAfter('2026-12-03', { freq: 'daily', interval: 1 }, '', undefined), null);
  assert.equal(_nextOccurrenceOnOrAfter('2026-12-03', { freq: 'daily', interval: 1 }, 'junk', undefined), null);
  assert.equal(skip('2026-12-03', null), null);
});

// ── _missedRepeatCopy: the replacement item the sweep in legacy.js uses ─────
const weeklyThu = { id: 'tk123', name: 'Check HSE Schedule', due: '2026-12-03', time: '15:00',
  recurrence: { freq: 'weekly', interval: 1 }, done: false, gcalEventId: 'g1',
  updatedAt: 1, recurAnchor: '2026-12-03' };
test('missed copy: moves to next occurrence with a new, stable id', () => {
  const c = _missedRepeatCopy(weeklyThu, 'tk', TODAY);
  assert.equal(c.due, '2026-12-10');
  assert.equal(c.done, false);
  assert.equal(c.time, '15:00');
  assert.equal(c.name, 'Check HSE Schedule');
  assert.ok(c.id.startsWith('tk'));
  assert.notEqual(c.id, weeklyThu.id, 'never reuses the old id');
  for (const k of ['gcalEventId', 'updatedAt', 'completedAt', 'recurAnchor', 'linkGroupId']) assert.ok(!(k in c), k + ' dropped');
  // Same input on another device -> the same id.
  assert.equal(_missedRepeatCopy(JSON.parse(JSON.stringify(weeklyThu)), 'tk', TODAY).id, c.id);
  // Original untouched.
  assert.equal(weeklyThu.due, '2026-12-03');
});
test('missed copy: subtask prefix and linked group re-derived', () => {
  const s = { id: 'st9', name: 'x', due: '2026-12-04', recurrence: { freq: 'daily', interval: 1 }, linkGroupId: 'lg1' };
  const a = _missedRepeatCopy(s, 'st', TODAY);
  const b = _missedRepeatCopy(Object.assign({}, s, { id: 'st10' }), 'st', TODAY);
  assert.ok(a.id.startsWith('st'));
  assert.equal(a.due, TODAY);
  assert.notEqual(a.linkGroupId, 'lg1');
  assert.equal(a.linkGroupId, b.linkGroupId, 'linked copies stay linked to each other');
  assert.notEqual(a.id, b.id);
});
test('missed copy: null for not-missed, done, non-repeating or ended items', () => {
  assert.equal(_missedRepeatCopy(Object.assign({}, weeklyThu, { due: TODAY }), 'tk', TODAY), null);
  assert.equal(_missedRepeatCopy(Object.assign({}, weeklyThu, { due: '2026-12-10' }), 'tk', TODAY), null);
  assert.equal(_missedRepeatCopy(Object.assign({}, weeklyThu, { done: true }), 'tk', TODAY), null);
  assert.equal(_missedRepeatCopy({ id: 'tk1', due: '2026-12-01' }, 'tk', TODAY), null);
  assert.equal(_missedRepeatCopy(Object.assign({}, weeklyThu, { recurrence: { freq: 'weekly', interval: 1, until: '2026-12-06' } }), 'tk', TODAY), null);
  assert.equal(_missedRepeatCopy(null, 'tk', TODAY), null);
});
