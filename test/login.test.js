const test = require('node:test');
const assert = require('node:assert');
const { claudeLoginEnded } = require('../login');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const PAST = NOW - 1000;
const FUTURE = NOW + 1000;

test('a login Claude Code marked as ended needs a new sign-in', () => {
  const oauth = { accessToken: '', refreshToken: '', expiresAt: 0, loginEnded: 'time_limit' };
  assert.strictEqual(claudeLoginEnded(oauth, NOW), true);
});

test('an expired token needs a new sign-in only once the login itself is past its end', () => {
  assert.strictEqual(claudeLoginEnded({ accessToken: 'a', expiresAt: PAST, refreshTokenExpiresAt: PAST }, NOW), true);
  assert.strictEqual(claudeLoginEnded({ accessToken: 'a', expiresAt: PAST, refreshTokenExpiresAt: FUTURE }, NOW), false);
  assert.strictEqual(claudeLoginEnded({ accessToken: 'a', expiresAt: PAST }, NOW), false);
});

test('a token that still works is used even after the login end date', () => {
  assert.strictEqual(claudeLoginEnded({ accessToken: 'a', expiresAt: FUTURE, refreshTokenExpiresAt: PAST }, NOW), false);
});

test('missing credentials are not an ended login', () => {
  assert.strictEqual(claudeLoginEnded(undefined, NOW), false);
  assert.strictEqual(claudeLoginEnded({}, NOW), false);
});
