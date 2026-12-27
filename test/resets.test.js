process.env.TZ = 'UTC';
const test = require('node:test');
const assert = require('node:assert');
const { claudeResets, claudeResetsProblem, codexResets, summarize, warnExpiring } = require('../resets');

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

const grant = (overrides = {}) => ({
  id: 'full-reset',
  resets_left: 1,
  starts_at: iso(NOW - HOUR),
  ends_at: iso(NOW + 100 * HOUR),
  paused: false,
  ...overrides,
});

test('Claude: available grants are counted with the soonest expiry', () => {
  const resets = claudeResets({
    eligible: true,
    grants: [grant(), grant({ id: 'two', resets_left: 2, ends_at: iso(NOW + 10 * HOUR) })],
  }, NOW);
  assert.deepStrictEqual(summarize(resets, NOW), { count: 3, expiresAt: iso(NOW + 10 * HOUR), expiringCount: 2 });
});

test('Claude: used, paused, future, expired and malformed grants are not available', () => {
  const resets = claudeResets({
    grants: [
      grant({ resets_left: 0 }),
      grant({ paused: true }),
      grant({ starts_at: iso(NOW + HOUR) }),
      grant({ ends_at: iso(NOW - HOUR) }),
      grant({ resets_left: 'many' }),
      grant({ id: undefined }),
      null,
    ],
  }, NOW);
  assert.strictEqual(summarize(resets, NOW), null);
});

test('Claude: a missing block means unknown', () => {
  assert.strictEqual(claudeResets(null, NOW), null);
  assert.strictEqual(summarize(null, NOW), null);
});

test('a grant without a readable end date is counted without an expiry', () => {
  const resets = claudeResets({ grants: [grant({ ends_at: 'soon' })] }, NOW);
  assert.deepStrictEqual(summarize(resets, NOW), { count: 1, expiresAt: null, expiringCount: 0 });
});

test('Codex: the reported count wins over a shortened or absent list', () => {
  const expiresAt = (NOW + 5 * HOUR) / 1000;
  assert.deepStrictEqual(
    summarize(codexResets({ availableCount: 3, credits: [{ id: 'a', status: 'available', expiresAt }] }), NOW),
    { count: 3, expiresAt: iso(NOW + 5 * HOUR), expiringCount: 1 },
  );
  assert.deepStrictEqual(
    summarize(codexResets({ availableCount: 2, credits: null }), NOW),
    { count: 2, expiresAt: null, expiringCount: 0 },
  );
  assert.strictEqual(summarize(codexResets({ availableCount: 0, credits: [] }), NOW), null);
  assert.strictEqual(codexResets(null), null);
});

test('Codex: redeemed credits are ignored and expired ones leave the count', () => {
  const resets = codexResets({
    availableCount: 2,
    credits: [
      { id: 'used', status: 'redeemed', expiresAt: (NOW + HOUR) / 1000 },
      { id: 'old', status: 'available', expiresAt: (NOW - HOUR) / 1000 },
      { id: 'forever', status: 'available', expiresAt: null },
    ],
  });
  assert.deepStrictEqual(summarize(resets, NOW), { count: 1, expiresAt: null, expiringCount: 0 });
});

test('an unusable answer is unknown, not zero, so the last good one is kept', () => {
  assert.strictEqual(claudeResets({}, NOW), null);
  assert.strictEqual(claudeResets({ grants: 'none' }, NOW), null);
  assert.strictEqual(claudeResets({ eligible: false, ineligible_reason: 'surface', grants: [] }, NOW), null);
  assert.strictEqual(codexResets({}), null);
});

function recorder(delivered = 1) {
  const sent = [];
  const ttls = [];
  let saves = 0;
  return {
    sent,
    ttls,
    warned: {},
    send: async (payload, ttl) => { sent.push(payload); ttls.push(ttl); return delivered; },
    save: () => { saves += 1; },
    saves: () => saves,
  };
}

const claudeAt = (hours, overrides) => claudeResets({ grants: [grant({ ends_at: iso(NOW + hours * HOUR), ...overrides })] }, NOW);

test('an expiry within 48 hours is announced once', async () => {
  const ctx = recorder();
  await warnExpiring('claude', claudeAt(47), { ...ctx, now: NOW });
  await warnExpiring('claude', claudeAt(47), { ...ctx, now: NOW + HOUR });
  assert.strictEqual(ctx.sent.length, 1);
  assert.strictEqual(ctx.sent[0].title, '⏳ Claude free reset expiring');
  assert.match(ctx.sent[0].body, /^1 free reset expires in 47 hours, on Sun,? 6 Dec(,| at) 11:00 UTC\. Use it in Claude before then, or it is lost\.$/);
  assert.strictEqual(ctx.sent[0].tag, `claude-free-reset-${NOW + 47 * HOUR}`);
  assert.ok(ctx.saves() >= 1);
});

test('later, unknown and past expiries are not announced', async () => {
  const ctx = recorder();
  await warnExpiring('claude', claudeAt(49), { ...ctx, now: NOW });
  await warnExpiring('claude', claudeAt(10, { ends_at: null }), { ...ctx, now: NOW });
  await warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW + 11 * HOUR });
  await warnExpiring('codex', null, { ...ctx, now: NOW });
  assert.strictEqual(ctx.sent.length, 0);
});

test('a moved expiry is announced again, with plural and sub-hour wording', async () => {
  const ctx = recorder();
  await warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW });
  await warnExpiring('claude', claudeAt(0.5, { resets_left: 2 }), { ...ctx, now: NOW });
  assert.match(ctx.sent[1].body, /^2 free resets expire in less than 1 hour, on .+ UTC\. Use them in Claude before then, or they are lost\.$/);
  assert.notStrictEqual(ctx.sent[1].tag, ctx.sent[0].tag);
});

test('a warning nobody received is retried', async () => {
  const lost = recorder(0);
  await warnExpiring('claude', claudeAt(10), { ...lost, now: NOW });
  await warnExpiring('claude', claudeAt(10), { ...lost, now: NOW + HOUR });
  assert.strictEqual(lost.sent.length, 2);
});

test('overlapping checks do not send twice', async () => {
  const ctx = recorder();
  await Promise.all([
    warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW }),
    warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW }),
  ]);
  assert.strictEqual(ctx.sent.length, 1);
});

test('marks of expired resets are dropped', async () => {
  const ctx = recorder();
  ctx.warned['claude:gone'] = NOW - HOUR;
  await warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW });
  assert.deepStrictEqual(Object.keys(ctx.warned), ['claude:full-reset']);
});

test('a warning is not recorded before someone is reached, so a restart mid-send cannot lose it', async () => {
  const ctx = recorder();
  let finish;
  const pending = warnExpiring('claude', claudeAt(10), { ...ctx, send: () => new Promise((resolve) => { finish = resolve; }), now: NOW });
  assert.deepStrictEqual(ctx.warned, {});
  finish(1);
  await pending;
  assert.deepStrictEqual(Object.keys(ctx.warned), ['claude:full-reset']);
});

test('a failed send does not block the next attempt', async () => {
  const ctx = recorder();
  await assert.rejects(warnExpiring('claude', claudeAt(10), { ...ctx, send: async () => { throw new Error('boom'); }, now: NOW }));
  await warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW });
  assert.strictEqual(ctx.sent.length, 1);
});

test('Claude: an unusable answer is explained', () => {
  assert.strictEqual(claudeResetsProblem({ eligible: true, grants: [] }), null);
  assert.strictEqual(claudeResetsProblem({ eligible: false, ineligible_reason: 'surface' }), 'not eligible (surface)');
  for (const block of [undefined, null, 'x', {}, { grants: 'none' }]) {
    assert.strictEqual(claudeResetsProblem(block), 'no readable cedar_ember block');
  }
});

test('a push is dropped by the push service once the reset has expired', async () => {
  const ctx = recorder();
  await warnExpiring('claude', claudeAt(10), { ...ctx, now: NOW });
  assert.deepStrictEqual(ctx.ttls, [10 * 3600]);
});

test('resets that expire together are announced in one notification', async () => {
  const ctx = recorder();
  const expiresAt = (NOW + 5 * HOUR) / 1000;
  const resets = codexResets({ availableCount: 3, credits: ['a', 'b', 'c'].map((id) => ({ id, status: 'available', expiresAt })) });
  await Promise.all([warnExpiring('codex', resets, { ...ctx, now: NOW }), warnExpiring('codex', resets, { ...ctx, now: NOW })]);
  assert.strictEqual(ctx.sent.length, 1);
  assert.match(ctx.sent[0].body, /^3 free resets expire in 5 hours/);
  assert.deepStrictEqual(Object.keys(ctx.warned), ['codex:a', 'codex:b', 'codex:c']);
});

test('a reset joining an announced expiry brings the notification up to the full total', async () => {
  const ctx = recorder();
  const expiresAt = (NOW + 5 * HOUR) / 1000;
  const credits = (ids) => codexResets({ availableCount: ids.length, credits: ids.map((id) => ({ id, status: 'available', expiresAt })) });
  await warnExpiring('codex', credits(['a', 'b']), { ...ctx, now: NOW });
  await warnExpiring('codex', credits(['a', 'b', 'c']), { ...ctx, now: NOW });
  await warnExpiring('codex', credits(['a', 'b', 'c']), { ...ctx, now: NOW });
  assert.strictEqual(ctx.sent.length, 2);
  assert.match(ctx.sent[1].body, /^3 free resets expire/);
});
