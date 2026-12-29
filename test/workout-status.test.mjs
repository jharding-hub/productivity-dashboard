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
