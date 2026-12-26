const test = require('node:test');
const assert = require('node:assert/strict');
const { paceLeaders } = require('../public/pace');

const reading = (percent, expected) => ({ percent, expected });
const claude = { session: reading(35, 91), weekly: reading(94, 95) };
const gemini = { session: reading(5, 20), weekly: reading(13, 25) };
const partner = { session: reading(45, 93), weekly: reading(92, 97) };

test('separate windows and combined pace can have three different leaders', () => {
  const result = paceLeaders([claude, gemini, partner]);
  assert.deepEqual(result.session, [claude]);
  assert.deepEqual(result.weekly, [gemini]);
  assert.equal(result.combined, partner);
  assert.equal(result.score, -17);
});

test('missing pace only disqualifies that window and exact ties are shared', () => {
  const sessionOnly = { session: reading(10, 66), weekly: reading(13, null) };
  const weeklyOnly = { weekly: reading(16, 31) };
  const result = paceLeaders([sessionOnly, weeklyOnly, claude]);
  assert.deepEqual(result.session, [sessionOnly, claude]);
  assert.deepEqual(result.weekly, [weeklyOnly]);
  assert.equal(result.combined, weeklyOnly);
});

test('an exhausted limit rules out both windows, including when its reset is unknown', () => {
  const full = [
    { session: reading(100, null), weekly: reading(0, 80) },
    { session: reading(0, 99), weekly: reading(100, 100) },
  ];
  const result = paceLeaders(full);
  assert.deepEqual(result.session, []);
  assert.deepEqual(result.weekly, []);
  assert.equal(result.combined, null);
});

test('only combined mode demotes an 85% session, with a fallback if all are busy', () => {
  const busy = { session: reading(85, 95), weekly: reading(0, 90) };
  const result = paceLeaders([busy, gemini]);
  assert.deepEqual(result.weekly, [busy]);
  assert.equal(result.combined, gemini);
  assert.equal(paceLeaders([busy]).combined, busy);
});

test('select the smallest positive gap when every model is ahead of pace', () => {
  const first = { session: reading(37, 28), weekly: reading(33, 22) };
  const second = { session: reading(24, 21), weekly: reading(29, 10) };
  const result = paceLeaders([first, second]);
  assert.deepEqual(result.session, [second]);
  assert.deepEqual(result.weekly, [first]);
});
