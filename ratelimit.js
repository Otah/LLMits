const FIRST_WAIT_MS = 3 * 60 * 1000;
const MAX_WAIT_MS = 60 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

function retryAfterMs(header, now) {
  if (!header) return 0;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : 0;
}

// The server's Retry-After can be 0 or missing, so the growing wait is always the minimum.
function rateLimitWaitMs(consecutive, retryAfter, now = Date.now()) {
  const growing = Math.min(FIRST_WAIT_MS * 2 ** (consecutive - 1), MAX_WAIT_MS);
  return Math.max(growing, retryAfterMs(retryAfter, now));
}

module.exports = { rateLimitWaitMs };
