// Tests for public/workout-status.js -- the Workout tool's status color rule.
// Run: npm run test:status
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { workoutRange, workoutStatus } = require('../public/workout-status.js');

const sets = (...reps) => reps.map(r => ({ w: '', r: String(r) }));

test('one set below the bottom of the range: needs help', () => {
  assert.equal(workoutStatus(sets(10, 8, 5), '3×6–8'), 'help');
});

test('in the range, not all at the top: maintaining', () => {
  assert.equal(workoutStatus(sets(8, 8, 8), '3×6–10'), 'keep');
});

test('every set at or above the top: good', () => {
  assert.equal(workoutStatus(sets(8, 8, 8), '3×6–8'), 'good');
  assert.equal(workoutStatus(sets(10, 10, 10), '3×8'), 'good');
});

test('timed exercises are rated in seconds', () => {
  assert.equal(workoutStatus(sets(60, 60), '3×30–45 sec', true), 'good');
  assert.equal(workoutStatus(sets(20), '3×30–45 sec', true), 'help');
});

test('no numbers or no range: no rating', () => {
  assert.equal(workoutStatus([], '3×8–10'), '');
  assert.equal(workoutStatus(undefined, '3×8–10'), '');
  assert.equal(workoutStatus([{ w: '50', r: '' }, { t: 'x' }], '3×8–10'), '');
  for (const text of ['4×max', '1× 4 min', '1× 15 min', '1× 6–8 rounds', '', undefined]) {
    assert.equal(workoutStatus(sets(8), text), '', String(text));
  }
});

test('a blank set is ignored, a typed zero is not', () => {
  assert.equal(workoutStatus(sets(8, '', 8), '3×6–8'), 'good');
  assert.equal(workoutStatus(sets(8, 0), '3×6–8'), 'help');
});

test('reps and seconds never rate each other', () => {
  assert.equal(workoutStatus(sets(12), '3×30–45 sec', false), '');
  assert.equal(workoutStatus(sets(60), '3×8–10', true), '');
});

test('the range is read from the program text', () => {
  assert.deepEqual(workoutRange('3×8–10 each'), { lo: 8, hi: 10, sec: false });
  assert.deepEqual(workoutRange('2×8 each direction'), { lo: 8, hi: 8, sec: false });
  assert.deepEqual(workoutRange('3×30-40 sec'), { lo: 30, hi: 40, sec: true });
});

// ── Personal Wellness page ──
const { wellnessStatus: w } = require('../public/workout-status.js');
// Made-up readings: 1 to 12.
const readings = Array.from({ length: 12 }, (_, i) => i + 1);

test('usual range is the middle half, and needs 10 readings', () => {
  const r = w.usualRange(readings);
  assert.deepEqual([r.lo, r.hi, r.avg], [4, 9, 6.5]);
  assert.equal(w.usualRange(readings.slice(0, 9)), null);
  assert.equal(w.usualRange([...readings.slice(0, 9), null, undefined]), null);
});

test('higher is better: above good, inside maintaining, below needs help', () => {
  assert.equal(w.usual(10, readings), 'good');
  assert.equal(w.usual(9, readings), 'keep');
  assert.equal(w.usual(4, readings), 'keep');
  assert.equal(w.usual(3, readings), 'help');
});

test('lower is better reverses good and needs help', () => {
  assert.equal(w.usual(10, readings, true), 'help');
  assert.equal(w.usual(3, readings, true), 'good');
  assert.equal(w.usual(6, readings, true), 'keep');
});

test('active calories: average or more, inside the usual range, or below it', () => {
  assert.equal(w.active(7, readings), 'good');
  assert.equal(w.active(5, readings), 'keep');
  assert.equal(w.active(3, readings), 'help');
});

test('sleep, steps and protein bands', () => {
  assert.deepEqual([420, 419, 360, 359].map(w.sleep), ['good', 'keep', 'keep', 'help']);
  assert.deepEqual([8000, 7999, 5000, 4999].map(w.steps), ['good', 'keep', 'keep', 'help']);
  assert.deepEqual([100, 99, 80, 79].map(n => w.protein(n, 100)), ['good', 'keep', 'keep', 'help']);
});

test('weekly sets for a muscle', () => {
  assert.deepEqual([10, 9, 5, 4, 0].map(n => w.sets(n, 10)), ['good', 'keep', 'keep', 'help', 'help']);
});

test('lifting week: on pace, one behind, further behind', () => {
  assert.equal(w.week(0, 0), '');
  assert.equal(w.week(1, 0), 'good');
  assert.equal(w.week(1, 1), 'good');
  assert.equal(w.week(0, 1), 'keep');
  assert.equal(w.week(0, 2), 'help');
});

test('energy check-in', () => {
  assert.deepEqual(['high', 'good', 'low', 'crashed', undefined].map(w.energy), ['good', 'good', 'keep', 'help', '']);
});

test('a missing number has no rating', () => {
  assert.equal(w.sleep(null), '');
  assert.equal(w.steps(undefined), '');
  assert.equal(w.usual(null, readings), '');
  assert.equal(w.active(5, []), '');
  assert.equal(w.protein(null, 100), '');
  assert.equal(w.protein(90, null), '');
});
