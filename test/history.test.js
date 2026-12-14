const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHistory } = require('../history');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llmits-history-')), 'history.jsonl');
}

test('readings survive a restart', () => {
  const file = tempFile();
  const now = Date.now();
  const history = createHistory(file);
  history.record([{ id: 'session', percent: 10 }], now - 3 * MINUTE);
  history.record([{ id: 'session', percent: 12 }], now);

  assert.deepStrictEqual(createHistory(file).series('session', 0), [
    [[now - 3 * MINUTE, 10, null], [now, 12, null]],
  ]);
});

test('money is kept, also when there is no percent (unlimited credits)', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  history.record([{ id: 'extra_usage', percent: null, value: 1250 }], now);

  assert.deepStrictEqual(history.series('extra_usage', 0), [[[now, null, 1250]]]);
});

test('metrics without any number are not recorded', () => {
  const file = tempFile();
  const history = createHistory(file);
  history.record([{ id: 'extra_usage', percent: null }]);

  assert.deepStrictEqual(history.series('extra_usage', 0), []);
  assert.strictEqual(fs.existsSync(file), false);
});

test('a pause in readings splits the series', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  history.record([{ id: 'weekly', percent: 1 }], now - 60 * MINUTE);
  history.record([{ id: 'weekly', percent: 2 }], now - 57 * MINUTE);
  history.record([{ id: 'weekly', percent: 5 }], now);

  assert.deepStrictEqual(history.series('weekly', 0).map((s) => s.map((p) => p[1])), [[1, 2], [5]]);
});

test('series only returns readings since the window start', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  history.record([{ id: 'session', percent: 90 }], now - 6 * MINUTE);
  history.record([{ id: 'session', percent: 1 }], now - 3 * MINUTE);

  assert.deepStrictEqual(history.series('session', now - 4 * MINUTE), [[[now - 3 * MINUTE, 1, null]]]);
});

test('long ranges are thinned but keep the first and latest reading', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  const count = 2000;
  for (let i = 0; i < count; i++) {
    history.record([{ id: 'weekly', percent: i }], now - (count - 1 - i) * 3 * MINUTE);
  }

  const [segment, ...rest] = history.series('weekly', now - (count - 1) * 3 * MINUTE);
  assert.strictEqual(rest.length, 0);
  assert.ok(segment.length <= 302, `got ${segment.length} points`);
  assert.strictEqual(segment[0][1], 0);
  assert.strictEqual(segment.at(-1)[1], count - 1);
});

test('old and broken lines are dropped on start', () => {
  const file = tempFile();
  const now = Date.now();
  fs.writeFileSync(file, [
    JSON.stringify({ t: now - 40 * DAY, m: { weekly: [1] } }),
    JSON.stringify({ t: now - DAY, m: { weekly: [2] } }),
    '{"t":123,"m":',
  ].join('\n'));

  const history = createHistory(file);
  history.record([{ id: 'weekly', percent: 3 }], now);

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepStrictEqual(lines.map((l) => l.m.weekly[0]), [2, 3]);
});

test('inherited object keys are not metrics', () => {
  const history = createHistory(tempFile());
  history.record([{ id: 'weekly', percent: 3 }]);

  assert.deepStrictEqual(history.series('constructor', 0), []);
});

test('thinning follows the span that has data, not the requested one', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  for (let i = 0; i < 40; i++) {
    history.record([{ id: 'codex_individual', percent: i }], now - (39 - i) * 3 * MINUTE);
  }

  assert.strictEqual(history.series('codex_individual', 0)[0].length, 40);
});

test('a damaged entry is skipped', () => {
  const file = tempFile();
  const now = Date.now();
  fs.writeFileSync(file, `${JSON.stringify({ t: now - MINUTE, m: { session: null } })}\n`);
  const history = createHistory(file);
  history.record([{ id: 'session', percent: 4 }], now);

  assert.deepStrictEqual(history.series('session', 0), [[[now, 4, null]]]);
});

test('an unreadable history file does not stop the server and is left alone', (t) => {
  t.mock.method(console, 'error', () => {});
  const directory = path.dirname(tempFile());
  const history = createHistory(directory);
  history.record([{ id: 'session', percent: 4 }]);

  assert.strictEqual(history.series('session', 0)[0].length, 1);
  assert.ok(fs.statSync(directory).isDirectory());
});

test('a failing write is logged once, keeps retention and recovers', (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const now = Date.now();
  const directory = path.join(path.dirname(tempFile()), 'missing');
  const file = path.join(directory, 'history.jsonl');
  const history = createHistory(file);
  history.record([{ id: 'weekly', percent: 1 }], now - 40 * DAY);
  history.record([{ id: 'weekly', percent: 2 }], now - 3 * MINUTE);
  history.record([{ id: 'weekly', percent: 3 }], now - 2 * MINUTE);

  assert.strictEqual(log.mock.callCount(), 1);
  assert.deepStrictEqual(history.series('weekly', 0)[0].map((p) => p[1]), [2, 3]);

  fs.mkdirSync(directory);
  history.record([{ id: 'weekly', percent: 4 }], now);
  assert.deepStrictEqual(createHistory(file).series('weekly', 0)[0].at(-1), [now, 4, null]);
});

test('readings less than a minute apart do not pile up', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  history.record([{ id: 'session', percent: 1 }], now - 5000);
  history.record([{ id: 'session', percent: 1 }], now);
  history.record([{ id: 'codex_individual', percent: 7 }], now);

  assert.strictEqual(history.series('session', 0)[0].length, 1);
  assert.strictEqual(history.series('codex_individual', 0)[0].length, 1);
});

test('the current cycle is cut at the last drop before thinning', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  const old = 3000;
  for (let i = 0; i < old; i++) {
    history.record([{ id: 'codex_individual', percent: 50 + i / 100 }], now - (old + 39 - i) * 3 * MINUTE);
  }
  for (let i = 0; i < 40; i++) {
    history.record([{ id: 'codex_individual', percent: i }], now - (39 - i) * 3 * MINUTE);
  }

  const segments = history.series('codex_individual', 0, { sinceDrop: true });
  assert.deepStrictEqual(segments.map((s) => s.length), [40]);
  assert.strictEqual(segments[0][0][1], 0);
});

test('broken lines are reported', (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const file = tempFile();
  fs.writeFileSync(file, `${JSON.stringify({ t: Date.now(), m: { weekly: [2] } })}\n{"t":\nnonsense\n`);
  createHistory(file);

  assert.match(log.mock.calls[0].arguments.join(' '), /2 unreadable/);
});

test('a new cycle is also found from spent credits when there is no percent', () => {
  const now = Date.now();
  const history = createHistory(tempFile());
  [900, 950, 5, 20].forEach((spent, i) => {
    history.record([{ id: 'extra_usage', percent: null, value: spent }], now - (3 - i) * 3 * MINUTE);
  });

  const [segment] = history.series('extra_usage', 0, { sinceDrop: true });
  assert.deepStrictEqual(segment.map((point) => point[2]), [5, 20]);
});
