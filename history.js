const fs = require('fs');

const DAY_MS = 24 * 60 * 60 * 1000;
// The longest charted window is a calendar month.
const RETENTION_MS = 32 * DAY_MS;
// Readings normally arrive every 3 minutes; a longer pause is drawn as a gap.
const GAP_MS = 10 * 60 * 1000;
const MAX_POINTS = 300;
// Overlapping refreshes must not grow the history without bound.
const MIN_SPACING_MS = 60 * 1000;

function parseLine(line) {
  try {
    const sample = JSON.parse(line);
    return Number.isFinite(sample?.t) && sample.m ? sample : null;
  } catch (err) {
    return null;
  }
}

// One JSON line per reading: { t: epochMs, m: { metricId: [percent, value?] } }.
function createHistory(filePath) {
  let samples = [];
  let prunedAt = 0;
  let persist = true;
  let writeFailed = false;
  const recordedAt = new Map();

  const toLine = (sample) => `${JSON.stringify(sample)}\n`;

  // History is optional: a failed write must not take the dashboard down.
  function write(operation) {
    if (!persist) return;
    try {
      operation();
      writeFailed = false;
    } catch (err) {
      if (!writeFailed) console.error('writing usage history failed:', err.message);
      writeFailed = true;
    }
  }

  function prune(now) {
    samples = samples.filter((sample) => sample.t >= now - RETENTION_MS);
    prunedAt = now;
    // Write aside and rename, so a crash can't leave a half-written history.
    write(() => {
      fs.writeFileSync(`${filePath}.tmp`, samples.map(toLine).join(''));
      fs.renameSync(`${filePath}.tmp`, filePath);
    });
  }

  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    samples = lines.map(parseLine).filter(Boolean);
    const unreadable = lines.length - samples.length;
    if (unreadable) console.error(`usage history: dropping ${unreadable} unreadable line(s)`);
    prune(Date.now());
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Keep the dashboard up and don't touch a file we couldn't read.
      persist = false;
      console.error('usage history is kept in memory only:', err.message);
    }
  }

  function record(metrics, now = Date.now()) {
    const m = {};
    for (const { id, percent, value } of metrics) {
      const p = Number.isFinite(percent) ? percent : null;
      if (Number.isFinite(value)) m[id] = [p, value];
      else if (p !== null) m[id] = [p];
    }
    const ids = Object.keys(m).join();
    if (!ids || Math.abs(now - recordedAt.get(ids)) < MIN_SPACING_MS) return;
    recordedAt.set(ids, now);

    const sample = { t: now, m };
    samples.push(sample);
    if (now - prunedAt > DAY_MS) prune(now);
    else write(() => fs.appendFileSync(filePath, toLine(sample)));
  }

  // Usage only climbs within a cycle, so the current one starts at the last drop.
  function sinceLastDrop(readings, metric) {
    const dropped = (before, after) =>
      before.some((value, i) => value != null && after[i] != null && after[i] < value);
    let start = 0;
    for (let i = 1; i < readings.length; i++) {
      if (dropped(readings[i - 1].m[metric], readings[i].m[metric])) start = i;
    }
    return readings.slice(start);
  }

  // Segments of [time, percent, value] points, split where readings paused.
  function series(metric, since, { sinceDrop = false } = {}) {
    const now = Date.now();
    const from = Math.max(since, now - RETENTION_MS);
    let matching = samples.filter(({ t, m }) =>
      t >= from && Object.hasOwn(m, metric) && Array.isArray(m[metric]));
    // Before thinning, which could otherwise hide the drop or the new cycle.
    if (sinceDrop) matching = sinceLastDrop(matching, metric);
    const bucketMs = Math.max(1, (now - (matching[0]?.t ?? now)) / MAX_POINTS);
    const bucket = (t) => Math.floor((t - from) / bucketMs);

    const segments = [];
    let previous = null;
    for (const { t, m } of matching) {
      const point = [t, m[metric][0], m[metric][1] ?? null];
      if (previous === null || t - previous > GAP_MS) {
        segments.push([point]);
      } else {
        const segment = segments[segments.length - 1];
        // Keep the segment's first point and the latest one in each bucket.
        if (segment.length > 1 && bucket(segment[segment.length - 1][0]) === bucket(t)) segment.pop();
        segment.push(point);
      }
      previous = t;
    }
    return segments;
  }

  return { record, series };
}

module.exports = { createHistory };
