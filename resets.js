const HOUR_MS = 60 * 60 * 1000;
const WARN_BEFORE_MS = 48 * HOUR_MS;

const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex' };

// Both providers are normalised to { count, items: [{ id, count, expiresAt }] },
// where expiresAt is epoch milliseconds or null. null means "unknown".

// Anthropic's `cedar_ember` block from /api/oauth/usage.
function claudeResets(block, now = Date.now()) {
  if (!block || typeof block !== 'object') return null;
  const items = (Array.isArray(block.grants) ? block.grants : [])
    .filter((grant) => typeof grant?.id === 'string'
      && Number.isInteger(grant.resets_left) && grant.resets_left > 0
      && !grant.paused
      && !(Date.parse(grant.starts_at) > now)
      && !(Date.parse(grant.ends_at) <= now))
    .map((grant) => ({ id: grant.id, count: grant.resets_left, expiresAt: Date.parse(grant.ends_at) || null }));
  return { count: items.reduce((sum, item) => sum + item.count, 0), items };
}

// Why an answer lists no resets for a reason the operator should hear about; null when it is fine.
function claudeResetsProblem(block) {
  if (block?.eligible === false) return `not eligible (${block.ineligible_reason})`;
  return Array.isArray(block?.grants) ? null : 'no readable cedar_ember block';
}

// `rateLimitResetCredits` from the Codex app-server; its list may be shorter than the count, or absent.
function codexResets(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const items = (Array.isArray(summary.credits) ? summary.credits : [])
    .filter((credit) => typeof credit?.id === 'string' && credit.status === 'available')
    .map((credit) => ({
      id: credit.id,
      count: 1,
      expiresAt: Number.isFinite(credit.expiresAt) ? credit.expiresAt * 1000 : null,
    }));
  const count = Number(summary.availableCount);
  return { count: Number.isFinite(count) ? count : items.length, items };
}

const isLive = (item, now) => item.expiresAt === null || item.expiresAt > now;

// What the dashboard shows: { count, expiresAt } with the soonest known expiry, or null when there is nothing.
function summarize(resets, now = Date.now()) {
  if (!resets) return null;
  const count = resets.items.reduce((left, item) => left - (isLive(item, now) ? 0 : item.count), resets.count);
  if (count <= 0) return null;
  const expiries = resets.items.filter((item) => item.expiresAt > now).map((item) => item.expiresAt);
  return { count, expiresAt: expiries.length ? new Date(Math.min(...expiries)).toISOString() : null };
}

function warningPayload(provider, item, now) {
  const hours = Math.floor((item.expiresAt - now) / HOUR_MS);
  const left = hours < 1 ? 'less than 1 hour' : `${hours} hour${hours === 1 ? '' : 's'}`;
  const one = item.count === 1;
  const label = PROVIDER_LABELS[provider];
  return {
    title: `${label} free reset expiring`,
    body: `${item.count} free reset${one ? ' expires' : 's expire'} in ${left}. `
      + `Use ${one ? 'it' : 'them'} in ${label} before then, or ${one ? 'it is' : 'they are'} lost.`,
    tag: `${provider}-free-reset-${item.id}`,
  };
}

const sending = new Set();

// Announces each reset once when it gets close to expiring. `send` resolves to the number of
// subscribers reached; `warned` maps a reset to the expiry already announced.
async function warnExpiring(provider, resets, { warned, send, save, now = Date.now() }) {
  for (const [key, expiresAt] of Object.entries(warned)) {
    if (expiresAt <= now) delete warned[key];
  }
  for (const item of resets?.items ?? []) {
    const key = `${provider}:${item.id}`;
    if (!(item.expiresAt > now && item.expiresAt - now <= WARN_BEFORE_MS)) continue;
    if (warned[key] === item.expiresAt || sending.has(key)) continue;
    sending.add(key);
    try {
      // Recorded only once delivered, so a restart during a stalled send can't lose the warning.
      if (await send(warningPayload(provider, item, now))) {
        warned[key] = item.expiresAt;
        save();
      }
    } finally {
      sending.delete(key);
    }
  }
}

module.exports = { claudeResets, claudeResetsProblem, codexResets, summarize, warnExpiring };
