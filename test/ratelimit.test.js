const test = require('node:test');
const assert = require('node:assert');
const { rateLimitWaitMs } = require('../ratelimit');

const MINUTE = 60 * 1000;
const NOW = Date.parse('2026-12-04T12:00:00Z');

test('repeated rate limits wait longer, up to an hour', () => {
  const waits = [1, 2, 3, 4, 5, 6, 50].map((n) => rateLimitWaitMs(n, null, NOW) / MINUTE);
  assert.deepStrictEqual(waits, [3, 6, 12, 24, 48, 60, 60]);
});

test('a longer Retry-After wins, in seconds or as a date', () => {
  assert.strictEqual(rateLimitWaitMs(1, '7200', NOW), 120 * MINUTE);
  assert.strictEqual(rateLimitWaitMs(1, 'Fri, 04 Dec 2026 12:30:00 GMT', NOW), 30 * MINUTE);
});

test('a zero, past, invalid or absurd Retry-After never breaks the wait', () => {
  for (const header of ['0', '-5', 'soon', 'Fri, 04 Dec 2026 11:00:00 GMT']) {
    assert.strictEqual(rateLimitWaitMs(2, header, NOW), 6 * MINUTE);
  }
  assert.strictEqual(rateLimitWaitMs(1, '999999999', NOW), 24 * 60 * MINUTE);
});
