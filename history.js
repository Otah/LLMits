const fs = require('fs');

const DAY_MS = 24 * 60 * 60 * 1000;
// The longest charted window is a calendar month.
const RETENTION_MS = 32 * DAY_MS;
// Readings normally arrive every 3 minutes; a longer pause is drawn as a gap.
const GAP_MS = 10 * 60 * 1000;
const MAX_POINTS = 300;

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

  const toLine = (sample) => `${JSON.stringify(sample)}\n`;

  function prune(now) {
    samples = samples.filter((sample) => sample.t >= now - RETENTION_MS);
    // Write aside and rename, so a crash can't leave a half-written history.
    fs.writeFileSync(`${filePath}.tmp`, samples.map(toLine).join(''));
    fs.renameSync(`${filePath}.tmp`, filePath);
    prunedAt = now;
  }

  if (fs.existsSync(filePath)) {
    samples = fs.readFileSync(filePath, 'utf8').split('\n').map(parseLine).filter(Boolean);
    prune(Date.now());
  }

  function record(metrics, now = Date.now()) {
    const m = {};
    for (const { id, percent, value } of metrics) {
      const p = Number.isFinite(percent) ? percent : null;
      if (Number.isFinite(value)) m[id] = [p, value];
      else if (p !== null) m[id] = [p];
    }
    if (!Object.keys(m).length) return;

    const sample = { t: now, m };
    samples.push(sample);
    fs.appendFileSync(filePath, toLine(sample));
    if (now - prunedAt > DAY_MS) prune(now);
  }

  // Segments of [time, percent, value] points, split where readings paused.
  function series(metric, since) {
    const now = Date.now();
    const from = Math.max(since, now - RETENTION_MS);
    const bucketMs = Math.max(1, (now - from) / MAX_POINTS);
    const bucket = (t) => Math.floor((t - from) / bucketMs);

    const segments = [];
    let previous = null;
    for (const { t, m } of samples) {
      if (t < from || !Object.hasOwn(m, metric)) continue;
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
