const express = require('express');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const webpush = require('web-push');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { createHistory } = require('./history');
const { claudeLoginEnded } = require('./login');
const { rateLimitWaitMs } = require('./ratelimit');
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
const KEYCHAIN_ITEM_NOT_FOUND = 44; // exit code of /usr/bin/security
const TOKEN_EXPIRED = 'TOKEN_EXPIRED';
const LOGIN_ENDED = 'LOGIN_ENDED';
const CREDENTIAL_ERROR_STATUS = { ENOENT: 404, [TOKEN_EXPIRED]: 401, [LOGIN_ENDED]: 503 };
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

// Antigravity reports usage that wobbles by a point or so (100 → 99 → 100), so a
// smaller drop from the peak is noise, not a window reset.
const RESET_DROP_POINTS = 10;

const PROVIDER_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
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

const NOTIFICATION_EMOJIS = {
  info: '⚠️',
  warning: '🚨',
  critical: '🛑',
  reset: '✅',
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
    const err = new Error(
      `Claude credentials were unavailable in the macOS Keychain and at ${CREDENTIALS_PATH} ` +
        `(${(keychainError.stderr || keychainError.message).trim()}). Is Claude Code logged in?`,
    );
    // A locked or denied Keychain is a real failure; only a missing item means "not logged in".
    if (fileError.code === 'ENOENT' && keychainError.code === KEYCHAIN_ITEM_NOT_FOUND) err.code = 'ENOENT';
    throw err;
  }
}

async function getAccessToken() {
  const parsed = JSON.parse(await readCredentialsJson());
  if (claudeLoginEnded(parsed.claudeAiOauth)) {
    const err = new Error('Claude login expired, sign in again.');
    err.code = LOGIN_ENDED;
    throw err;
  }
  const token = parsed.claudeAiOauth && parsed.claudeAiOauth.accessToken;
  if (!token) throw new Error('Credentials contained no claudeAiOauth.accessToken.');
  const { expiresAt } = parsed.claudeAiOauth;
  if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
    const err = new Error('The Claude Code login has expired; using Claude Code renews it.');
    err.code = TOKEN_EXPIRED;
    throw err;
  }
  return token;
}

const app = express();
app.use(express.json());
const uiPath = path.join(__dirname, 'public', 'index.html');
async function readUi() {
  const html = await fs.promises.readFile(uiPath, 'utf8');
  const version = crypto.createHash('sha256').update(html).digest('hex');
  return { html, version };
}
app.get('/api/ui-version', async (req, res, next) => {
  try {
    const { version } = await readUi();
    res.set('Cache-Control', 'no-store').json({ version });
  } catch (err) { next(err); }
});
app.get(['/', '/index.html'], async (req, res, next) => {
  try {
    const { html, version } = await readUi();
    res.set('Cache-Control', 'no-cache').type('html').send(html.replace('__UI_VERSION__', version));
  } catch (err) { next(err); }
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (path.basename(filePath) === 'sw.js') res.setHeader('Cache-Control', 'no-cache');
  },
}));

let cache = null; // { status, body, fetchedAt } — last successful (2xx) response
let lastError = null; // { status, body, attemptedAt } — most recent failed upstream attempt
let claudeRateLimit = null; // { accessToken, consecutive, until } — set while Anthropic keeps answering 429
let codexCache = null; // { status, body, fetchedAt } — last successful Codex response
let codexLastError = null; // { status, body, attemptedAt } — most recent failed Codex attempt
const freeResets = { claude: null, codex: null }; // { resets, fetchedAt } — last successful reading
let claudeResetsLastProblem = null;
let antigravityCache = null; // { status, body, fetchedAt } — last successful Antigravity response
let antigravityLastError = null; // { status, body, attemptedAt } — most recent failed Antigravity attempt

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

function formatNotificationTitle({ provider, label }, kind) {
  const emoji = NOTIFICATION_EMOJIS[kind];
  const base = `${PROVIDER_LABELS[provider]} ${label}`;
  const title = kind === 'reset' ? `${base} reset` : base;
  return emoji ? `${emoji} ${title}` : title;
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

    const peak = state.peakPercent ?? state.lastPercent;
    if (peak != null && percent <= peak - RESET_DROP_POINTS) {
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
      state.peakPercent = percent;
      changed = true;
    } else if (peak == null || percent > peak) {
      state.peakPercent = percent;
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
        title: formatNotificationTitle(notificationMetric, crossed.severity),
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

function antigravityMetrics(data) {
  const models = Array.isArray(data.antigravity?.models) ? data.antigravity.models : [];
  const metrics = [];

  for (const model of models) {
    if (!model?.kind || !Number.isFinite(model.percent)) continue;
    metrics.push({
      id: model.kind,
      provider: 'antigravity',
      label: model.label || model.kind,
      percent: model.percent,
    });
  }

  const promptCredits = data.antigravity?.prompt_credits;
  if (promptCredits && Number.isFinite(promptCredits.percent)) {
    metrics.push({
      id: 'antigravity_prompt_credits',
      provider: 'antigravity',
      label: 'prompt credits',
      percent: promptCredits.percent,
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
      status: CREDENTIAL_ERROR_STATUS[err.code] ?? 500,
      body: JSON.stringify({
        error: err.code === LOGIN_ENDED
          ? err.message
          : `Could not read Claude Code credentials on the server. ${err.message}`,
      }),
      loginEnded: err.code === LOGIN_ENDED,
      attemptedAt: Date.now(),
    };
    return;
  }

  // Logging in again is the known fix for a stuck 429, so a new token gets a fresh try.
  if (claudeRateLimit?.accessToken !== accessToken) claudeRateLimit = null;
  if (claudeRateLimit && Date.now() < claudeRateLimit.until) return;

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
      claudeRateLimit = null;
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
      if (upstream.status === 429) {
        const consecutive = (claudeRateLimit?.consecutive ?? 0) + 1;
        const wait = rateLimitWaitMs(consecutive, upstream.headers.get('retry-after'));
        claudeRateLimit = { accessToken, consecutive, until: Date.now() + wait };
        console.error(`Claude usage: next try in ${Math.ceil(wait / 60000)} min`);
      }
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
      if (settled || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(message)}\n`, (err) => {
        if (err) finish(err);
      });
    }

    child.on('error', (err) => finish(err));
    child.stdin.on('error', (err) => finish(err));
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code, signal) => {
      if (!settled) {
        finish(new Error(stderr.trim() || `Codex app-server exited (${signal || `code ${code}`}).`));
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

// Overlapping CLI runs (background timer + a page request) can fail each other.
function singleFlight(fn) {
  let running = null;
  return () => {
    running = running || fn().finally(() => { running = null; });
    return running;
  };
}

const refreshCodexCache = singleFlight(async () => {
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
});

function extractCliFlag(command, flagName) {
  const match = command.match(new RegExp(`(?:^|\\s)--${flagName}(?:=|\\s+)([^\\s"']+|"[^"]*"|'[^']*')`));
  if (!match) return null;
  return match[1].replace(/^(['"])(.*)\1$/, '$2');
}

function isAntigravityLanguageServer(command) {
  const lower = command.toLowerCase();
  if (!lower.includes('language_server')) return false;
  const appDataDir = extractCliFlag(command, 'app_data_dir');
  if (appDataDir && appDataDir.toLowerCase() === 'antigravity') return true;
  return /[/\\]antigravity[/\\]/.test(lower);
}

async function detectAntigravityProcess() {
  const { stdout } = await execFileAsync('ps', ['-ax', '-o', 'pid=,command='], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });

  for (const line of stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    if (!Number.isFinite(pid) || !isAntigravityLanguageServer(command)) continue;

    const csrfToken = extractCliFlag(command, 'csrf_token');
    if (!csrfToken) continue;

    const httpsPort = Number(extractCliFlag(command, 'https_server_port'));
    const extensionPort = Number(extractCliFlag(command, 'extension_server_port'));
    return {
      pid,
      csrfToken,
      httpsPort: Number.isInteger(httpsPort) && httpsPort > 0 ? httpsPort : null,
      extensionPort: Number.isInteger(extensionPort) && extensionPort > 0 ? extensionPort : null,
    };
  }

  const err = new Error('Antigravity language server was not found on the server.');
  err.code = 'ENOENT';
  throw err;
}

function parseLsofListeningPorts(stdout) {
  const ports = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('(LISTEN)')) continue;
    const match = line.match(/(?:127\.0\.0\.1|localhost|\[::1\]|\*|0\.0\.0\.0|\[::\]):(\d+)\s+\(LISTEN\)/);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0) ports.add(port);
    }
  }
  return Array.from(ports);
}

function parseSsListeningPorts(stdout, pid) {
  const ports = new Set();
  const pidPattern = new RegExp(`pid=${pid}(?:,|\\)|$)`);
  for (const line of stdout.split(/\r?\n/)) {
    if (!pidPattern.test(line)) continue;
    const match = line.match(/(?:127\.0\.0\.1|\[::1\]|\*|0\.0\.0\.0|\[::\]):(\d+)\s/);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0) ports.add(port);
    }
  }
  return Array.from(ports);
}

async function discoverAntigravityPorts(procInfo) {
  const ordered = [];
  const addPort = (port) => {
    if (Number.isInteger(port) && port > 0 && !ordered.includes(port)) ordered.push(port);
  };

  addPort(procInfo.httpsPort);

  if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync('ss', ['-tlnp'], { timeout: 5000 });
      for (const port of parseSsListeningPorts(stdout, procInfo.pid)) addPort(port);
    } catch (err) {
      // Fall through to lsof if ss is unavailable.
    }
  }

  if (ordered.length === 0 || process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync(
        'lsof',
        ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(procInfo.pid)],
        { timeout: 5000 },
      );
      for (const port of parseLsofListeningPorts(stdout)) addPort(port);
    } catch (err) {
      // Extension port fallback below may still work.
    }
  }

  addPort(procInfo.extensionPort);
  return ordered;
}

function antigravityConnectRequest({ protocol, port, endpoint, csrfToken, payload, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const transport = protocol === 'https' ? https : http;
    const options = {
      hostname: '127.0.0.1',
      port,
      path: endpoint,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connect-Protocol-Version': '1',
        'X-Codeium-Csrf-Token': csrfToken,
      },
      timeout: timeoutMs,
    };
    if (protocol === 'https') options.rejectUnauthorized = false;

    const req = transport.request(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`Antigravity RPC ${endpoint} returned HTTP ${res.statusCode}.`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(new Error(`Antigravity RPC ${endpoint} returned invalid JSON.`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Antigravity RPC ${endpoint} timed out.`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function queryAntigravityRpc(endpoint) {
  const procInfo = await detectAntigravityProcess();
  const ports = await discoverAntigravityPorts(procInfo);
  if (!ports.length) {
    throw new Error('Could not find a listening port for the Antigravity language server.');
  }

  const payload = {
    metadata: {
      ideName: 'antigravity',
      extensionName: 'antigravity',
      ideVersion: 'unknown',
      locale: 'en',
    },
  };

  let lastErr = null;
  for (const port of ports) {
    const protocols = port === procInfo.extensionPort && port !== procInfo.httpsPort
      ? ['http', 'https']
      : ['https', 'http'];
    for (const protocol of protocols) {
      try {
        return await antigravityConnectRequest({
          protocol,
          port,
          endpoint,
          csrfToken: procInfo.csrfToken,
          payload,
        });
      } catch (err) {
        lastErr = err;
      }
    }
  }

  throw lastErr || new Error('Failed to connect to the Antigravity language server.');
}

function antigravityResetToIso(resetTime) {
  if (!resetTime || typeof resetTime !== 'string') return null;
  const reset = new Date(resetTime);
  if (Number.isNaN(reset.getTime()) || reset.getTime() <= 0) return null;
  return reset.toISOString();
}

function antigravityWindowMinutes(windowLabel) {
  const text = String(windowLabel || '');
  if (/five\s+hour|5[\s-]*hour|\b5h\b/i.test(text)) return 5 * 60;
  if (/weekly|seven\s+day|7[\s-]*day|\b7d\b/i.test(text)) return 7 * 24 * 60;
  const dayMatch = text.match(/(\d+)\s*-?\s*day/i);
  if (dayMatch) return Number(dayMatch[1]) * 24 * 60;
  const hourMatch = text.match(/(\d+)\s*-?\s*hour/i);
  if (hourMatch) return Number(hourMatch[1]) * 60;
  return null;
}

function antigravityWindowDisplay(windowLabel, windowMinutes) {
  if (windowMinutes === 5 * 60) return '5-hour limit';
  if (windowMinutes === 7 * 24 * 60) return 'Weekly limit (7 days)';
  return String(windowLabel || '')
    .replace(/\s+remaining\s*$/i, '')
    .trim() || 'Quota';
}

function parseAgyUsageOutput(stdout) {
  const seenKinds = new Set();
  const models = [];

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((col) => col.trim());
    if (cols.length < 3) continue;

    const [pool, windowLabel, remainingText, resetTime] = cols;
    const pctMatch = remainingText.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pool || !pctMatch) continue;

    const remainingPercent = Math.max(0, Math.min(100, Number(pctMatch[1])));
    const percent = Math.round((100 - remainingPercent) * 10) / 10;
    const windowMinutes = antigravityWindowMinutes(windowLabel);
    const windowDisplay = antigravityWindowDisplay(windowLabel, windowMinutes);
    const label = `${pool} — ${windowDisplay}`;
    const kind = `antigravity_${antigravitySlug(`${pool}_${windowDisplay}`)}`;
    if (seenKinds.has(kind)) continue;
    seenKinds.add(kind);

    const severity = percent >= 95 ? 'critical' : percent >= 85 ? 'serious' : percent >= 70 ? 'warning' : 'normal';
    models.push({
      kind,
      model_id: pool,
      pool,
      label,
      percent,
      remaining_percent: Math.round(remainingPercent * 10) / 10,
      severity,
      resets_at: antigravityResetToIso(resetTime),
      window_minutes: windowMinutes,
    });
  }

  if (!models.length) {
    throw new Error('Antigravity CLI (agy usage) returned no usable quota data.');
  }

  // Keep pools in the order agy reports them, but order shorter windows (5h)
  // before longer windows (7d) within each pool to match Claude and Codex.
  const poolOrder = new Map();
  for (const model of models) {
    if (!poolOrder.has(model.pool)) poolOrder.set(model.pool, poolOrder.size);
  }
  models.sort((a, b) => {
    const poolDiff = poolOrder.get(a.pool) - poolOrder.get(b.pool);
    if (poolDiff !== 0) return poolDiff;
    return (a.window_minutes ?? Infinity) - (b.window_minutes ?? Infinity);
  });

  return {
    limits: models,
    antigravity: {
      source: 'cli',
      plan_name: null,
      models,
      prompt_credits: null,
    },
  };
}

async function fetchAntigravityCliUsage() {
  const { stdout } = await execFileAsync('agy', ['usage'], {
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  return parseAgyUsageOutput(stdout);
}

function antigravitySlug(text) {
  return String(text || 'model')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'model';
}

function antigravityModelToUsage(config) {
  if (!config || typeof config !== 'object' || !config.quotaInfo || typeof config.quotaInfo !== 'object') {
    return null;
  }

  const quota = config.quotaInfo;
  const resetsAt = antigravityResetToIso(quota.resetTime);
  let remainingFraction = null;
  if (Number.isFinite(quota.remainingFraction)) {
    remainingFraction = Math.max(0, Math.min(1, quota.remainingFraction));
  } else if (resetsAt) {
    // Proto3 JSON omits zero-valued floats; a present resetTime with no remainingFraction means 0% remaining.
    remainingFraction = 0;
  } else {
    return null;
  }

  const label = String(config.label || config.modelOrAlias?.model || config.modelOrAlias?.alias || '').trim();
  if (!label) return null;

  const percent = Math.round((1 - remainingFraction) * 1000) / 10;
  const severity = percent >= 95 ? 'critical' : percent >= 85 ? 'serious' : percent >= 70 ? 'warning' : 'normal';
  const modelId = config.modelOrAlias?.model || config.modelOrAlias?.alias || label;

  return {
    kind: `antigravity_${antigravitySlug(label)}`,
    model_id: modelId,
    label,
    percent,
    remaining_percent: Math.round(remainingFraction * 1000) / 10,
    severity,
    resets_at: resetsAt,
  };
}

function antigravityPromptCreditsToUsage(planStatus) {
  if (!planStatus || typeof planStatus !== 'object') return null;
  const limit = Number(planStatus.planInfo?.monthlyPromptCredits);
  const available = Number(planStatus.availablePromptCredits);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(available)) return null;

  const clampedAvailable = Math.max(0, Math.min(limit, available));
  const used = Math.max(0, limit - clampedAvailable);
  const percent = Math.max(0, Math.min(100, (used / limit) * 100));

  return {
    limit,
    used,
    available: clampedAvailable,
    percent: Math.round(percent * 10) / 10,
  };
}

function antigravityStatusToUsage(statusResult, commandResult = null) {
  const userStatus = statusResult?.userStatus || {};
  const rawConfigs = userStatus.cascadeModelConfigData?.clientModelConfigs
    || commandResult?.clientModelConfigs
    || [];

  const seenKinds = new Set();
  const models = [];
  for (const config of rawConfigs) {
    const model = antigravityModelToUsage(config);
    if (!model || seenKinds.has(model.kind)) continue;
    seenKinds.add(model.kind);
    models.push(model);
  }

  const promptCredits = antigravityPromptCreditsToUsage(userStatus.planStatus);
  if (!models.length && !promptCredits) {
    throw new Error('Antigravity returned no usable quota data.');
  }

  const planName = userStatus.planStatus?.planInfo?.planDisplayName
    || userStatus.planStatus?.planInfo?.displayName
    || userStatus.planStatus?.planInfo?.planName
    || userStatus.userTier?.name
    || null;

  return {
    limits: models,
    antigravity: {
      plan_name: planName,
      models,
      prompt_credits: promptCredits,
    },
  };
}

async function fetchAntigravityLanguageServerUsage() {
  const statusResult = await queryAntigravityRpc('/exa.language_server_pb.LanguageServerService/GetUserStatus');
  const configs = statusResult?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (Array.isArray(configs) && configs.length > 0) {
    return antigravityStatusToUsage(statusResult);
  }

  let commandResult = null;
  try {
    commandResult = await queryAntigravityRpc('/exa.language_server_pb.LanguageServerService/GetCommandModelConfigs');
  } catch (err) {
    // Keep statusResult so prompt credits (if present) still work.
  }
  return antigravityStatusToUsage(statusResult, commandResult);
}

async function fetchAntigravityUsage() {
  let cliError = null;
  try {
    return await fetchAntigravityCliUsage();
  } catch (err) {
    cliError = err;
  }

  try {
    return await fetchAntigravityLanguageServerUsage();
  } catch (lsError) {
    if (cliError.code === 'ENOENT' && lsError.code === 'ENOENT') {
      const err = new Error('Antigravity CLI (agy) and language server were not found on the server.');
      err.code = 'ENOENT';
      throw err;
    }
    throw cliError.code !== 'ENOENT' ? cliError : lsError;
  }
}

const refreshAntigravityCache = singleFlight(async () => {
  try {
    const usage = await fetchAntigravityUsage();
    const body = JSON.stringify(usage);
    antigravityCache = { status: 200, body, fetchedAt: Date.now() };
    antigravityLastError = null;
    try {
      const metrics = antigravityMetrics(usage);
      recordHistory(metrics);
      if (metrics.length) evaluateMetricThresholds(usage, metrics);
    } catch (err) {
      console.error('antigravity threshold evaluation failed:', err.message);
    }
  } catch (err) {
    const status = err.code === 'ENOENT' ? 404 : 502;
    console.error('antigravity refresh failed:', err.message);
    antigravityLastError = {
      status,
      body: JSON.stringify({ error: err.message }),
      attemptedAt: Date.now(),
    };
  }
});

app.get('/api/usage', async (req, res) => {
  function cacheIsUsable() {
    return cache && Date.now() - cache.fetchedAt < MAX_CACHE_AGE_MS;
  }

  function sendCachedUsage(stale = false) {
    res.set('X-Data-Fetched-At', new Date(cache.fetchedAt).toISOString());
    res.set('X-Data-Stale', String(stale));
    if (stale && lastError?.loginEnded) res.set('X-Login-Expired', 'true');
    res.status(cache.status).type('application/json').send(cache.body);
  }

  function sendLastError() {
    if (lastError.loginEnded) res.set('X-Login-Expired', 'true');
    res.status(lastError.status).type('application/json').send(lastError.body);
  }

  function sendTooOld() {
    if (lastError?.loginEnded) sendLastError();
    else res.status(503).json({ error: 'Claude usage data is older than 24 hours.' });
  }

  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    sendCachedUsage();
    return;
  }

  // Don't hammer a failing/rate-limited upstream just because clients keep polling.
  if (lastError && Date.now() - lastError.attemptedAt < ERROR_BACKOFF_MS) {
    if (cacheIsUsable()) sendCachedUsage(true);
    else if (cache) sendTooOld();
    else sendLastError();
    return;
  }

  await refreshCache();

  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    sendCachedUsage();
  } else if (cacheIsUsable()) {
    sendCachedUsage(true);
  } else if (cache) {
    sendTooOld();
  } else {
    sendLastError();
  }
});

// A cached CLI reading stays usable when a later refresh fails, so a single
// slow or garbled CLI run doesn't blank the provider's section.
function sendCliUsage(res, entry, lastErr, stale) {
  if (entry && Date.now() - entry.fetchedAt < MAX_CACHE_AGE_MS) {
    res.set('X-Data-Fetched-At', new Date(entry.fetchedAt).toISOString());
    res.set('X-Data-Stale', String(stale));
    res.status(entry.status).type('application/json').send(entry.body);
  } else if (lastErr) {
    res.status(lastErr.status).type('application/json').send(lastErr.body);
  } else {
    res.status(503).json({ error: 'Usage data is older than 24 hours.' });
  }
}

function cliUsageHandler(getCache, getLastError, refresh) {
  return async (req, res) => {
    const fresh = () => getCache() && Date.now() - getCache().fetchedAt < CACHE_TTL_MS;
    if (fresh()) return sendCliUsage(res, getCache(), null, false);

    const lastErr = getLastError();
    if (!(lastErr && Date.now() - lastErr.attemptedAt < ERROR_BACKOFF_MS)) {
      await refresh();
    }
    sendCliUsage(res, getCache(), getLastError(), !fresh());
  };
}

app.get('/api/codex/usage', cliUsageHandler(() => codexCache, () => codexLastError, refreshCodexCache));

app.get('/api/antigravity/usage', cliUsageHandler(
  () => antigravityCache,
  () => antigravityLastError,
  refreshAntigravityCache,
));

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
function refreshAllBackground() {
  refreshCache().catch((err) => console.error('background refresh failed:', err.message));
  // Run CLI subprocesses one after another so their memory peaks don't overlap.
  refreshCodexCache()
    .catch((err) => console.error('background codex refresh failed:', err.message))
    .finally(() => {
      refreshAntigravityCache().catch((err) => console.error('background antigravity refresh failed:', err.message));
    });
  warnFreeResets();
}
setInterval(refreshAllBackground, CACHE_TTL_MS);
refreshAllBackground();
if (!CLAUDE_RESETS_ENABLED && process.env.CLAUDE_RESETS) {
  console.error(`CLAUDE_RESETS=${process.env.CLAUDE_RESETS} is ignored; only 1 turns the Claude lookup on`);
}
if (CLAUDE_RESETS_ENABLED) {
  console.log('Claude free resets lookup is on: hourly, with a Claude Code User-Agent');
  setInterval(refreshClaudeResets, CLAUDE_RESETS_INTERVAL_MS);
  refreshClaudeResets();
}
