const test = require('node:test');
const assert = require('node:assert/strict');
const { paceLeaders, exhaustedWindow } = require('../public/pace');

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

test('exhaustedWindow reports the blocking window and picks the later reset when both are full', () => {
  const early = '2026-12-21T20:30:00Z';
  const late = '2026-12-25T10:00:00Z';
  assert.equal(exhaustedWindow({ session: { percent: 99, resetsAt: early }, weekly: { percent: 80, resetsAt: late } }), null);
  assert.deepEqual(
    exhaustedWindow({ session: { percent: 100, resetsAt: early }, weekly: { percent: 25, resetsAt: late } }),
    { window: 'session', label: '5h', resetsAt: early },
  );
  assert.deepEqual(
    exhaustedWindow({ session: { percent: 10, resetsAt: early }, weekly: { percent: 100, resetsAt: late } }),
    { window: 'weekly', label: '7d', resetsAt: late },
  );
  assert.deepEqual(
    exhaustedWindow({ session: { percent: 100, resetsAt: early }, weekly: { percent: 100, resetsAt: late } }),
    { window: 'both', label: null, resetsAt: late },
  );
  assert.deepEqual(
    exhaustedWindow({ session: { percent: 100, resetsAt: late }, weekly: { percent: 100, resetsAt: null } }),
    { window: 'both', label: null, resetsAt: late },
  );
  assert.deepEqual(
    exhaustedWindow({ session: { percent: 100 }, weekly: { percent: 0 } }),
    { window: 'session', label: '5h', resetsAt: null },
  );
});
