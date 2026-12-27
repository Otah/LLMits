const HOUR_MS = 60 * 60 * 1000;
const WARN_BEFORE_MS = 48 * HOUR_MS;

const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex' };

// Both providers are normalised to { count, items: [{ id, count, expiresAt }] },
// where expiresAt is epoch milliseconds or null. null means "unknown".

// Anthropic's `cedar_ember` block from /api/oauth/usage.
function claudeResets(block, now = Date.now()) {
  if (claudeResetsProblem(block)) return null;
  const items = block.grants
    .filter((grant) => typeof grant?.id === 'string'
      && Number.isInteger(grant.resets_left) && grant.resets_left > 0
      && !grant.paused
      && !(Date.parse(grant.starts_at) > now)
      && !(Date.parse(grant.ends_at) <= now))
    .map((grant) => ({ id: grant.id, count: grant.resets_left, expiresAt: Date.parse(grant.ends_at) || null }));
  return { count: total(items), items };
}

// Why an answer lists no resets for a reason the operator should hear about; null when it is fine.
function claudeResetsProblem(block) {
  if (block?.eligible === false) return `not eligible (${block.ineligible_reason})`;
  return Array.isArray(block?.grants) ? null : 'no readable cedar_ember block';
}

// `rateLimitResetCredits` from the Codex app-server; its list may be shorter than the count, or absent.
function codexResets(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const count = Number(summary.availableCount);
  if (!Number.isFinite(count) && !Array.isArray(summary.credits)) return null;
  const items = (Array.isArray(summary.credits) ? summary.credits : [])
    .filter((credit) => typeof credit?.id === 'string' && credit.status === 'available')
    .map((credit) => ({
      id: credit.id,
      count: 1,
      expiresAt: Number.isFinite(credit.expiresAt) ? credit.expiresAt * 1000 : null,
    }));
  return { count: Number.isFinite(count) ? count : items.length, items };
}

const isLive = (item, now) => item.expiresAt === null || item.expiresAt > now;
const total = (items) => items.reduce((sum, item) => sum + item.count, 0);

// What the dashboard shows: { count, expiresAt, expiringCount } with the soonest known expiry and how
// many resets expire then, or null when there is nothing.
function summarize(resets, now = Date.now()) {
  if (!resets) return null;
  const count = resets.items.reduce((left, item) => left - (isLive(item, now) ? 0 : item.count), resets.count);
  if (count <= 0) return null;
  const dated = resets.items.filter((item) => item.expiresAt > now);
  if (!dated.length) return { count, expiresAt: null, expiringCount: 0 };
  const soonest = Math.min(...dated.map((item) => item.expiresAt));
  const expiringCount = Math.min(count, total(dated.filter((item) => item.expiresAt === soonest)));
  return { count, expiresAt: new Date(soonest).toISOString(), expiringCount };
}

function warningPayload(provider, count, expiresAt, now) {
  const hours = Math.floor((expiresAt - now) / HOUR_MS);
  const left = hours < 1 ? 'less than 1 hour' : `${hours} hour${hours === 1 ? '' : 's'}`;
  // The date too, because a push can arrive long after it was written.
  const at = new Date(expiresAt).toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
  const one = count === 1;
  const label = PROVIDER_LABELS[provider];
  return {
    title: `⏳ ${label} free reset expiring`,
    body: `${count} free reset${one ? ' expires' : 's expire'} in ${left}, on ${at}. `
      + `Use ${one ? 'it' : 'them'} in ${label} before then, or ${one ? 'it is' : 'they are'} lost.`,
    tag: `${provider}-free-reset-${expiresAt}`,
  };
}

const sending = new Set();

// Announces resets once when they get close to expiring, one notification per expiry time.
// `send(payload, ttlSeconds)` resolves to the number of subscribers reached; `warned` maps a
// reset to the expiry already announced.
async function warnExpiring(provider, resets, { warned, send, save, now = Date.now() }) {
  for (const [key, expiresAt] of Object.entries(warned)) {
    if (expiresAt <= now) delete warned[key];
  }
  const keyOf = (item) => `${provider}:${item.id}`;
  const due = (resets?.items ?? []).filter((item) => item.expiresAt > now && item.expiresAt - now <= WARN_BEFORE_MS);
  for (const expiresAt of new Set(due.map((item) => item.expiresAt))) {
    const together = due.filter((item) => item.expiresAt === expiresAt);
    const group = together.filter((item) => warned[keyOf(item)] !== expiresAt && !sending.has(keyOf(item)));
    if (!group.length) continue;
    group.forEach((item) => sending.add(keyOf(item)));
    try {
      const ttlSeconds = Math.max(1, Math.floor((expiresAt - now) / 1000));
      // Recorded only once delivered, so a restart during a stalled send can't lose the warning.
      if (await send(warningPayload(provider, total(together), expiresAt, now), ttlSeconds)) {
        group.forEach((item) => { warned[keyOf(item)] = expiresAt; });
        save();
      }
    } finally {
      group.forEach((item) => sending.delete(keyOf(item)));
    }
  }
}

module.exports = { claudeResets, claudeResetsProblem, codexResets, summarize, warnExpiring };
