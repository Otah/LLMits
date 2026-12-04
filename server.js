const express = require('express');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const webpush = require('web-push');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { createHistory } = require('./history');
const { claudeResets, claudeResetsProblem, codexResets, summarize, warnExpiring } = require('./resets');

const execFileAsync = promisify(execFile);

const PORT = process.env.PORT || 3600;
const CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CREDENTIALS_PATH = path.join(CLAUDE_CONFIG_DIR, '.credentials.json');
// Newer Claude Code versions suffix the Keychain service with a hash of the
// config dir; older versions used the bare name, which may linger stale.
const KEYCHAIN_SERVICES = [
  `Claude Code-credentials-${crypto.createHash('sha256').update(CLAUDE_CONFIG_DIR).digest('hex').slice(0, 8)}`,
  'Claude Code-credentials',
];
const CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const ERROR_BACKOFF_MS = 60 * 1000;
const PUSH_TIMEOUT_MS = 10 * 1000;

// Off by default: Anthropic only reports free resets to a Claude Code User-Agent, on an undocumented parameter.
const CLAUDE_RESETS_ENABLED = process.env.CLAUDE_RESETS === '1';
const CLAUDE_RESETS_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1';
const CLAUDE_CODE_USER_AGENT = 'claude-cli/2.1.335 (external, cli)';
// A request of its own and rare, so it can't break or rate-limit the usage meters much.
const CLAUDE_RESETS_INTERVAL_MS = 60 * 60 * 1000;

const VAPID_PATH = path.join(__dirname, 'vapid-keys.json');
const SUBSCRIPTIONS_PATH = path.join(__dirname, 'subscriptions.json');
const NOTIFY_STATE_PATH = path.join(__dirname, 'notify-state.json');
const HISTORY_PATH = path.join(__dirname, 'usage-history.jsonl');

const THRESHOLDS = [
  { percent: 70, severity: 'info' },
  { percent: 90, severity: 'warning' },
  { percent: 100, severity: 'critical' },
];

const PROVIDER_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
};

const CLAUDE_METRIC_LABELS = {
  session: '5-hour session limit',
  weekly: '7-day weekly limit',
  extra_usage: 'extra usage credits',
};

const SEVERITY_LABELS = {
  info: 'Heads up',
  warning: 'Warning',
  critical: 'Critical — limit reached',
};

function loadJSON(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return fallback;
  }
}

function saveJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

let vapidKeys = loadJSON(VAPID_PATH, null);
if (!vapidKeys) {
  vapidKeys = webpush.generateVAPIDKeys();
  saveJSON(VAPID_PATH, vapidKeys);
}
webpush.setVapidDetails('mailto:ota@haup.cz', vapidKeys.publicKey, vapidKeys.privateKey);

let subscriptions = loadJSON(SUBSCRIPTIONS_PATH, []);
function saveSubscriptions() {
  saveJSON(SUBSCRIPTIONS_PATH, subscriptions);
}

let notifyState = loadJSON(NOTIFY_STATE_PATH, {});
function saveNotifyState() {
  saveJSON(NOTIFY_STATE_PATH, notifyState);
}

const history = createHistory(HISTORY_PATH);
function recordHistory(metrics) {
  try {
    history.record(metrics.map((metric) => ({ ...metric, id: metric.historyId ?? metric.id })));
  } catch (err) {
    console.error('recording usage history failed:', err.message);
  }
}

function credentialsContainAccessToken(raw) {
  try {
    return Boolean(JSON.parse(raw).claudeAiOauth?.accessToken);
  } catch (err) {
    return false;
  }
}

// Claude Code stores credentials in the login Keychain on macOS and in a
// plaintext file on Linux. Prefer the platform's authoritative store, while
// retaining the file as a fallback for alternate Claude configurations.
async function readCredentialsJson() {
  let keychainError = null;
  if (process.platform === 'darwin') {
    for (const service of KEYCHAIN_SERVICES) {
      try {
        const { stdout } = await execFileAsync(
          '/usr/bin/security',
          ['find-generic-password', '-s', service, '-w'],
          { timeout: 10000 },
        );
        if (credentialsContainAccessToken(stdout)) return stdout;
        keychainError = keychainError || new Error(`Keychain item "${service}" contained no access token.`);
      } catch (err) {
        keychainError = keychainError || err;
      }
    }
  }

  try {
    return await fs.promises.readFile(CREDENTIALS_PATH, 'utf8');
  } catch (fileError) {
    if (!keychainError) throw fileError;
    throw new Error(
      `Claude credentials were unavailable in the macOS Keychain and at ${CREDENTIALS_PATH} ` +
        `(${(keychainError.stderr || keychainError.message).trim()}). Is Claude Code logged in?`,
    );
  }
}

async function getAccessToken() {
  const parsed = JSON.parse(await readCredentialsJson());
  const token = parsed.claudeAiOauth && parsed.claudeAiOauth.accessToken;
  if (!token) throw new Error('Credentials contained no claudeAiOauth.accessToken.');
  return token;
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let cache = null; // { status, body, fetchedAt } — last successful (2xx) response
let lastError = null; // { status, body, attemptedAt } — most recent failed upstream attempt
let codexCache = null; // { status, body, fetchedAt } — last successful Codex response
let codexLastError = null; // { status, body, attemptedAt } — most recent failed Codex attempt
const freeResets = { claude: null, codex: null }; // { resets, fetchedAt } — last successful reading
let claudeResetsLastProblem = null;

function extractPercents(data) {
  const limitsByKind = Object.fromEntries((data.limits || []).map((l) => [l.kind, l]));
  const session = data.five_hour?.utilization ?? limitsByKind.session?.percent ?? null;
  const weekly = data.seven_day?.utilization ?? limitsByKind.weekly_all?.percent ?? null;
  const extraUsage = data.extra_usage?.is_enabled ? data.extra_usage.utilization ?? null : null;
  return { session, weekly, extra_usage: extraUsage };
}

function summarizeUsageState(data, percents = extractPercents(data)) {
  const creditsEnabled = data.extra_usage?.is_enabled === true;
  const creditsPercent = percents.extra_usage;
  const sessionDepleted = percents.session != null && percents.session >= 100;
  const weeklyDepleted = percents.weekly != null && percents.weekly >= 100;
  const baseLimitDepleted = sessionDepleted || weeklyDepleted;
  const creditsDepleted = creditsEnabled && creditsPercent != null && creditsPercent >= 100;
  const creditsNearlyDepleted = creditsEnabled && creditsPercent != null && creditsPercent >= 90;

  return {
    creditsEnabled,
    creditsPercent,
    sessionDepleted,
    weeklyDepleted,
    baseLimitDepleted,
    creditsDepleted,
    creditsNearlyDepleted,
  };
}

function usageEffectText(data, metric, percent, percents) {
  const state = summarizeUsageState(data, percents);
  const metricDepleted = percent >= 100;
  const baseLimitEvent = metric === 'session' || metric === 'weekly';

  if (state.baseLimitDepleted && state.creditsDepleted) {
    return 'Limits and credits depleted. Claude may stop working; ask an admin for more credits.';
  }

  if (baseLimitEvent && metricDepleted) {
    if (state.creditsEnabled) {
      if (state.creditsNearlyDepleted) {
        return 'Now using extra usage credits, but credits are nearly depleted.';
      }
      return 'Now using extra usage credits.';
    }
    return 'No extra usage credits are enabled; wait for reset or ask an admin.';
  }

  if (metric === 'extra_usage' && state.creditsDepleted) {
    return 'Claude can continue on included limits, but may stop if the 5-hour or weekly limit is reached.';
  }

  if (metric === 'extra_usage' && state.baseLimitDepleted && state.creditsNearlyDepleted) {
    return 'Currently using extra usage credits; Claude may stop when they run out.';
  }

  return '';
}

function resetEffectText(data, metric, percents) {
  if (metric !== 'session' && metric !== 'weekly') return '';

  const state = summarizeUsageState(data, percents);
  if (state.baseLimitDepleted) {
    return 'Another included limit is still depleted.';
  }
  if (state.creditsDepleted) {
    return 'Claude should work again on included usage.';
  }
  return '';
}

function appendSentence(body, sentence) {
  return sentence ? `${body} ${sentence}` : body;
}

// Resolves to the number of subscribers reached.
async function sendNotificationToAll(payload, ttlSeconds) {
  if (subscriptions.length === 0) return 0;
  const body = JSON.stringify(payload);
  const stillValid = [];
  let delivered = 0;
  for (const sub of subscriptions) {
    try {
      const ttl = ttlSeconds ? { TTL: ttlSeconds } : {};
      await webpush.sendNotification(sub, body, { timeout: PUSH_TIMEOUT_MS, ...ttl });
      stillValid.push(sub);
      delivered += 1;
    } catch (err) {
      if (err.statusCode !== 404 && err.statusCode !== 410) {
        console.error('push send failed:', err.statusCode, err.message);
        stillValid.push(sub);
      }
      // 404/410 means the subscription is gone — drop it silently.
    }
  }
  if (stillValid.length !== subscriptions.length) {
    subscriptions = stillValid;
    saveSubscriptions();
  }
  return delivered;
}

const isCurrent = (entry) => entry !== null && Date.now() - entry.fetchedAt < MAX_CACHE_AGE_MS;

// Also runs on the background cadence, so a reset nearing expiry while lookups fail is still announced.
function warnFreeResets() {
  const warned = notifyState.reset_warnings || (notifyState.reset_warnings = {});
  for (const [provider, entry] of Object.entries(freeResets)) {
    if (!isCurrent(entry)) continue;
    warnExpiring(provider, entry.resets, { warned, send: sendNotificationToAll, save: saveNotifyState })
      .catch((err) => console.error(`${provider} reset expiry warning failed:`, err.message));
  }
}

function updateFreeResets(provider, resets) {
  if (!resets) return; // an unknown answer must not wipe the last good one
  freeResets[provider] = { resets, fetchedAt: Date.now() };
  warnFreeResets();
}

function claudeMetrics(data) {
  const metrics = Object.entries(extractPercents(data)).map(([id, percent]) => ({
    id,
    provider: 'claude',
    label: CLAUDE_METRIC_LABELS[id] ?? id,
    percent,
  }));
  // Per-model weekly caps (e.g. Fable) — notified separately from the overall weekly limit.
  for (const limit of data.limits || []) {
    if (limit.kind !== 'weekly_scoped' || !Number.isFinite(limit.percent)) continue;
    const name = limit.scope?.model?.display_name || limit.scope?.surface;
    if (!name) continue;
    metrics.push({
      id: `weekly_${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      provider: 'claude',
      label: `7-day ${name} limit`,
      percent: limit.percent,
    });
  }
  if (data.extra_usage?.is_enabled) {
    // Spent credits are charted as money; they exist even without a percent (unlimited).
    metrics.find((metric) => metric.id === 'extra_usage').value = data.extra_usage.used_credits;
  }
  return metrics;
}

function formatNotificationTitle({ provider, label }, event = 'threshold') {
  const title = `${PROVIDER_LABELS[provider]} ${label}`;
  return event === 'reset' ? `${title} reset` : title;
}

function evaluateMetricThresholds(data, metrics) {
  const percents = Object.fromEntries(metrics.map(({ id, percent }) => [id, percent]));
  let changed = false;

  for (const notificationMetric of metrics) {
    const { id: metric, percent } = notificationMetric;
    if (percent == null) continue;
    const state = notifyState[metric] || (notifyState[metric] = {
      lastPercent: null,
      notifiedTiers: [],
      lastNotifiedSeverity: null,
    });

    if (state.lastPercent !== null && percent < state.lastPercent) {
      // The window reset (usage only ever climbs within a cycle).
      if (state.lastNotifiedSeverity === 'warning' || state.lastNotifiedSeverity === 'critical') {
        const body = appendSentence(
          `Back down to ${percent.toFixed(0)}%.`,
          resetEffectText(data, metric, percents)
        );
        sendNotificationToAll({
          title: formatNotificationTitle(notificationMetric, 'reset'),
          body,
          tag: `${metric}-reset`,
        });
      }
      state.notifiedTiers = [];
      state.lastNotifiedSeverity = null;
      changed = true;
    }

    let crossed = null;
    for (const tier of THRESHOLDS) {
      if (percent >= tier.percent && !state.notifiedTiers.includes(tier.percent)) {
        crossed = tier;
      }
    }
    if (crossed) {
      const body = appendSentence(
        `${SEVERITY_LABELS[crossed.severity]} — now at ${percent.toFixed(0)}%.`,
        usageEffectText(data, metric, percent, percents)
      );
      sendNotificationToAll({
        title: formatNotificationTitle(notificationMetric),
        body,
        tag: `${metric}-${crossed.severity}`,
      });
      for (const tier of THRESHOLDS) {
        if (tier.percent <= crossed.percent && !state.notifiedTiers.includes(tier.percent)) {
          state.notifiedTiers.push(tier.percent);
        }
      }
      state.lastNotifiedSeverity = crossed.severity;
      changed = true;
    }

    if (state.lastPercent !== percent) {
      state.lastPercent = percent;
      changed = true;
    }
  }

  if (changed) saveNotifyState();
}

function codexMetrics(data) {
  const windows = Array.isArray(data.codex?.windows) ? data.codex.windows : [];
  const metrics = [];

  for (const window of windows) {
    if (!window?.kind || !Number.isFinite(window.percent)) continue;
    metrics.push({
      id: window.kind,
      // The window length keeps histories apart if Codex moves a window to another slot.
      historyId: window.window_minutes ? `${window.kind}_${window.window_minutes}` : window.kind,
      provider: 'codex',
      label: window.label || window.kind,
      percent: window.percent,
    });
  }

  const individualLimit = data.codex?.individual_limit;
  if (individualLimit && Number.isFinite(individualLimit.percent)) {
    metrics.push({
      id: 'codex_individual',
      provider: 'codex',
      label: 'individual limit',
      percent: individualLimit.percent,
    });
  }

  return metrics;
}

async function refreshCache() {
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    console.error('Could not read Claude Code credentials:', err.message);
    lastError = {
      status: 500,
      body: JSON.stringify({
        error: `Could not read Claude Code credentials on the server. ${err.message}`,
      }),
      attemptedAt: Date.now(),
    };
    return;
  }

  try {
    const upstream = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(5000),
    });
    const body = await upstream.text();

    if (upstream.ok) {
      cache = { status: upstream.status, body, fetchedAt: Date.now() };
      lastError = null;
      try {
        const data = JSON.parse(body);
        const metrics = claudeMetrics(data);
        recordHistory(metrics);
        evaluateMetricThresholds(data, metrics);
      } catch (err) {
        console.error('threshold evaluation failed:', err.message);
      }
    } else {
      console.error(`Claude usage upstream returned ${upstream.status}:`, body.slice(0, 500));
      lastError = { status: upstream.status, body, attemptedAt: Date.now() };
    }
  } catch (err) {
    console.error('Claude usage upstream request failed:', err.name, err.message);
    lastError = {
      status: 502,
      body: JSON.stringify({ error: 'Upstream request to Anthropic API failed.' }),
      attemptedAt: Date.now(),
    };
  }
}

async function refreshClaudeResets() {
  try {
    const upstream = await fetch(CLAUDE_RESETS_URL, {
      headers: {
        Authorization: `Bearer ${await getAccessToken()}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': CLAUDE_CODE_USER_AGENT,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!upstream.ok) throw new Error(`upstream returned ${upstream.status}`);
    const block = (await upstream.json()).cedar_ember;
    const problem = claudeResetsProblem(block);
    if (problem && problem !== claudeResetsLastProblem) console.error('Claude free resets unavailable:', problem);
    claudeResetsLastProblem = problem;
    updateFreeResets('claude', claudeResets(block));
  } catch (err) {
    console.error('Claude free resets request failed (next try in 1 h):', err.message);
  }
}

function codexRpcRateLimits() {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error('Codex app-server timed out.'));
    }, 10000);

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err);
      else resolve(result);
    }

    function send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    child.on('error', (err) => finish(err));
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      if (!settled && code !== 0) {
        finish(new Error(stderr.trim() || `Codex app-server exited with code ${code}.`));
      }
    });

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop();

      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          continue;
        }

        if (msg.id === 0) {
          if (msg.error) {
            finish(new Error(msg.error.message || 'Codex initialize failed.'));
          } else {
            send({ method: 'account/rateLimits/read', id: 1 });
          }
        }

        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(msg.error.message || 'Codex rate limit request failed.'));
          } else {
            finish(null, msg.result);
          }
        }
      }
    });

    send({
      method: 'initialize',
      id: 0,
      params: {
        clientInfo: { name: 'claude-stats', version: '1.0.0' },
        capabilities: {},
      },
    });
  });
}

function codexResetToIso(epochSeconds) {
  if (!Number.isFinite(epochSeconds)) return null;
  const reset = new Date(epochSeconds * 1000);
  return Number.isNaN(reset.getTime()) ? null : reset.toISOString();
}

function codexWindowLabel(windowMinutes, slot) {
  if (windowMinutes === 5 * 60) return '5-hour limit';
  if (windowMinutes === 7 * 24 * 60) return 'Weekly limit (7 days)';
  if (Number.isFinite(windowMinutes) && windowMinutes > 0) {
    if (windowMinutes % (24 * 60) === 0) return `Rate limit (${windowMinutes / (24 * 60)}-day window)`;
    if (windowMinutes % 60 === 0) return `Rate limit (${windowMinutes / 60}-hour window)`;
    return `Rate limit (${windowMinutes}-minute window)`;
  }
  return `${slot} rate limit`;
}

function codexWindowToUsage(window, slot) {
  if (!window || typeof window !== 'object' || !Number.isFinite(window.usedPercent)) return null;

  const windowMinutes = Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
    ? window.windowDurationMins
    : null;
  const percent = window.usedPercent;
  const severity = percent >= 95 ? 'critical' : percent >= 85 ? 'serious' : percent >= 70 ? 'warning' : 'normal';

  return {
    kind: `codex_${slot}`,
    slot,
    label: codexWindowLabel(windowMinutes, slot),
    percent,
    severity,
    resets_at: codexResetToIso(window.resetsAt),
    window_minutes: windowMinutes,
  };
}

function codexIndividualLimitToUsage(individual) {
  if (!individual || typeof individual !== 'object') return null;
  const limit = Number(individual.limit);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const used = Number(individual.used);
  const percent = Number.isFinite(individual.remainingPercent)
    ? Math.max(0, Math.min(100, 100 - individual.remainingPercent))
    : Number.isFinite(used)
      ? Math.max(0, Math.min(100, (used / limit) * 100))
      : null;
  if (percent == null) return null;

  return {
    limit,
    used: Number.isFinite(used) ? used : null,
    percent,
    resets_at: codexResetToIso(individual.resetsAt),
  };
}

function codexLimitToUsage(result) {
  const limit = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
  if (!limit || typeof limit !== 'object') {
    throw new Error('Codex rate limit data was not available.');
  }

  // Codex currently calls these primary and secondary, but either one may be
  // absent. Keep the source order and render every complete window we receive.
  const windows = ['primary', 'secondary']
    .map((slot) => codexWindowToUsage(limit[slot], slot))
    .filter(Boolean);
  if (!windows.length) {
    throw new Error('Codex returned no usable rate-limit windows.');
  }

  // Preserve the original single-window fields for API consumers while adding
  // the complete list. Prefer primary, but use the first available window when
  // an account only reports secondary.
  const defaultWindow = windows.find((window) => window.slot === 'primary') ?? windows[0];

  return {
    limits: windows.map((window) => ({
      ...window,
      limit_id: limit.limitId,
      limit_name: limit.limitName,
    })),
    codex: {
      utilization: defaultWindow.percent,
      resets_at: defaultWindow.resets_at,
      window_duration_mins: defaultWindow.window_minutes,
      windows,
      plan_type: limit.planType ?? null,
      credits: limit.credits ?? null,
      rate_limit_reached_type: limit.rateLimitReachedType ?? null,
      reset_credits: result.rateLimitResetCredits ?? null,
      individual_limit: codexIndividualLimitToUsage(limit.individualLimit),
      spend_control_reached: limit.spendControlReached ?? null,
    },
  };
}

async function refreshCodexCache() {
  try {
    const usage = codexLimitToUsage(await codexRpcRateLimits());
    const body = JSON.stringify(usage);
    codexCache = { status: 200, body, fetchedAt: Date.now() };
    codexLastError = null;
    try {
      const metrics = codexMetrics(usage);
      recordHistory(metrics);
      if (metrics.length) evaluateMetricThresholds(usage, metrics);
      updateFreeResets('codex', codexResets(usage.codex.reset_credits));
    } catch (err) {
      console.error('codex threshold evaluation failed:', err.message);
    }
  } catch (err) {
    const status = err.code === 'ENOENT' ? 404 : 502;
    codexLastError = {
      status,
      body: JSON.stringify({ error: err.code === 'ENOENT' ? 'Codex CLI was not found on the server.' : err.message }),
      attemptedAt: Date.now(),
    };
  }
}

app.get('/api/usage', async (req, res) => {
  function cacheIsUsable() {
    return cache && Date.now() - cache.fetchedAt < MAX_CACHE_AGE_MS;
  }

  function sendCachedUsage(stale = false) {
    res.set('X-Data-Fetched-At', new Date(cache.fetchedAt).toISOString());
    res.set('X-Data-Stale', String(stale));
    res.status(cache.status).type('application/json').send(cache.body);
  }

  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    sendCachedUsage();
    return;
  }

  // Don't hammer a failing/rate-limited upstream just because clients keep polling.
  if (lastError && Date.now() - lastError.attemptedAt < ERROR_BACKOFF_MS) {
    if (cacheIsUsable()) sendCachedUsage(true);
    else if (cache) res.status(503).json({ error: 'Claude usage data is older than 24 hours.' });
    else res.status(lastError.status).type('application/json').send(lastError.body);
    return;
  }

  await refreshCache();

  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    sendCachedUsage();
  } else if (cacheIsUsable()) {
    sendCachedUsage(true);
  } else if (cache) {
    res.status(503).json({ error: 'Claude usage data is older than 24 hours.' });
  } else {
    res.status(lastError.status).type('application/json').send(lastError.body);
  }
});

app.get('/api/codex/usage', async (req, res) => {
  if (codexCache && Date.now() - codexCache.fetchedAt < CACHE_TTL_MS) {
    res.status(codexCache.status).type('application/json').send(codexCache.body);
    return;
  }

  if (codexLastError && Date.now() - codexLastError.attemptedAt < ERROR_BACKOFF_MS) {
    res.status(codexLastError.status).type('application/json').send(codexLastError.body);
    return;
  }

  await refreshCodexCache();

  if (codexCache && Date.now() - codexCache.fetchedAt < CACHE_TTL_MS) {
    res.status(codexCache.status).type('application/json').send(codexCache.body);
  } else {
    res.status(codexLastError.status).type('application/json').send(codexLastError.body);
  }
});

app.get('/api/resets', (req, res) => {
  const current = (entry) => (isCurrent(entry) ? summarize(entry.resets) : null);
  res.set('Cache-Control', 'no-store');
  res.json({ claude: current(freeResets.claude), codex: current(freeResets.codex) });
});

app.get('/api/history', (req, res) => {
  const { metric, since: rawSince = '0', cycle } = req.query;
  const since = typeof rawSince === 'string' ? Number(rawSince) : NaN;
  if (typeof metric !== 'string' || !metric) {
    res.status(400).json({ error: 'Missing metric.' });
    return;
  }
  if (!Number.isFinite(since)) {
    res.status(400).json({ error: 'since must be a time in epoch milliseconds.' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  res.json({ segments: history.series(metric, since, { sinceDrop: cycle === '1' }) });
});

app.get('/api/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post('/api/subscribe', (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint) {
    res.status(400).json({ error: 'Invalid push subscription.' });
    return;
  }
  if (!subscriptions.some((s) => s.endpoint === sub.endpoint)) {
    subscriptions.push(sub);
    saveSubscriptions();
  }
  res.status(201).json({ ok: true });
});

app.post('/api/unsubscribe', (req, res) => {
  const { endpoint } = req.body || {};
  const before = subscriptions.length;
  subscriptions = subscriptions.filter((s) => s.endpoint !== endpoint);
  if (subscriptions.length !== before) saveSubscriptions();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`claude-stats listening on :${PORT}`);
});

// Keep the cache warm and evaluate notification thresholds on a fixed cadence,
// independent of whether any client is actively polling /api/usage.
setInterval(() => {
  refreshCache().catch((err) => console.error('background refresh failed:', err.message));
  refreshCodexCache().catch((err) => console.error('background codex refresh failed:', err.message));
  warnFreeResets();
}, CACHE_TTL_MS);
refreshCache().catch((err) => console.error('initial refresh failed:', err.message));
refreshCodexCache().catch((err) => console.error('initial codex refresh failed:', err.message));
if (!CLAUDE_RESETS_ENABLED && process.env.CLAUDE_RESETS) {
  console.error(`CLAUDE_RESETS=${process.env.CLAUDE_RESETS} is ignored; only 1 turns the Claude lookup on`);
}
if (CLAUDE_RESETS_ENABLED) {
  console.log('Claude free resets lookup is on: hourly, with a Claude Code User-Agent');
  setInterval(refreshClaudeResets, CLAUDE_RESETS_INTERVAL_MS);
  refreshClaudeResets();
}
