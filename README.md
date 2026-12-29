# LLMits – AI Tools Limits

*LLM + limits.* A tiny, no-build dashboard that shows the Claude Code, Codex,
and Antigravity usage limits available on the machine it runs on.

[![CI](https://github.com/Otah/LLMits/actions/workflows/ci.yml/badge.svg)](https://github.com/Otah/LLMits/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

It reads the credentials the CLIs already store locally, asks each provider for
your current rate-limit windows, and renders them as meter bars. Only the
services available on the machine are shown in the UI.

## Screenshots

All providers (Claude Code, Codex, and Antigravity) with pace highlights, free
limit resets, and sample data across different settings:

| Light · Separate pace bar · Expanded history | Dark · Marker on usage bar · Custom title | Compact mobile (390 px) · Marker |
| :---: | :---: | :---: |
| <img src="docs/dashboard-light.png" alt="Desktop light theme with provider logos, separate expected-usage bar, free limit resets, expanded usage history chart, and open Settings" width="270"> | <img src="docs/dashboard-dark-marker.png" alt="Desktop dark theme with provider logos, vertical expected-usage marker on usage bar, custom window title, and open Settings" width="270"> | <img src="docs/dashboard-mobile.png" alt="Compact mobile layout showing all providers, free limit resets, and vertical expected-usage marker" width="195"> |

## Features

- **Claude Code limits** — 5-hour session window, 7-day weekly window,
  per-model weekly limits, and extra usage credits when enabled on the account.
- **Codex limits** — every rate-limit window reported by the local Codex CLI
  (currently its 5-hour and 7-day windows).
- **Antigravity limits** — quota windows and prompt credits reported by the
  local Antigravity CLI (`agy usage`) or a running Antigravity language server.
- **Provider cards** — each provider displays 5-hour and 7-day windows in two
  columns (stacked on mobile), showing the local reset time, percentage used,
  and difference from expected usage in percentage points. Negative numbers mean
  usage is below pace. Choose **Settings → Expected usage display** to show
  expected usage as a **Separate bar** (default) or a **Marker on usage bar**.
  A reset countdown appears when space allows.
- **Pace highlights & card color** — choose **Settings → Highlight**. **Both**
  (default) highlights the lowest pace difference separately for each window.
  Choose **5h** or **7d** to highlight just one window, or **Off** to disable
  highlights. The comparison uses unrounded values and highlights exact ties.
  **Combined** picks the lowest weekly gap plus a quarter of the 5-hour gap
  (zero if unavailable). It ranks models at 85% or more of their 5-hour
  limit last. Cached readings and models at either limit are excluded.
  The optional **Best combined model** favicon uses this same score. Choose
  **Settings → Card color** to color either **Usage** (70% amber, 85% orange,
  95% red) or **Pace** (green-to-red scale), or leave numbers neutral (**Off**).
- **Usage history** — click anywhere on a row with a chart icon or focus it
  and press `Enter` or `Space` to open or close the chart. The chart includes
  an even-pace line when the window and limit are known. Hover or tap the chart
  to inspect individual readings. Extra usage credits are charted as money (see
  [Usage history](#usage-history)).
- **Free limit resets** — a line under each provider with the number of unused
  free resets and the soonest expiry; the dashboard never redeems them. Claude
  resets are opt-in (see [Free limit resets](#free-limit-resets)).
- **Window title & dynamic tab** — by default the browser tab shows live usage
  percentages and a severity-colored favicon. In **Settings** you can set a
  custom tab title instead (remembered in `localStorage`; hidden in installed
  iOS PWAs).
- **Provider filter** — open the dashboard with `?filter=claude`,
  `?filter=codex`, or `?filter=antigravity` (or `google`) to show only one
  provider.
- **Provider order** — move providers up or down in Settings (default:
  Claude, Codex, Antigravity). The order applies to the sections and the tab
  title and is remembered in `localStorage`.
- **Mobile-friendly & installable PWA** — stacked rows on phones (≤ 650 px),
  icon set, web manifest, and a service worker with an offline shell fallback.
- **Push notifications** — optional browser notifications when a limit crosses
  70% / 90% / 100%, again when the window resets, and before a free reset
  expires.
- **Light / dark theme** — cycles between automatic (system preference), light,
  and dark; manual choices are remembered in `localStorage`.
- **Polite by default** — responses are cached and failures are backed off so
  the dashboard doesn't make Anthropic's rate limiting worse (see
  [Caching and rate-limit backoff](#caching-and-rate-limit-backoff)).

## Requirements

- **Node 18 or newer** — the server uses the built-in `fetch` and
  `AbortSignal.timeout`. `.nvmrc` pins 22; CI also exercises 18 and 20.
- **Claude Code, logged in on the same machine** — for the Claude section.
- **Codex CLI, logged in and on `PATH`** — optional, for the Codex section.
- **Antigravity CLI (`agy`) logged in and on `PATH`, or Antigravity running locally** — optional, for the Antigravity section.

Linux and macOS are both supported. Nothing is required beyond the two npm
dependencies (`express`, `web-push`).

## Quick start

```bash
npm install
npm run dev
```

The server listens on port `3600`. Open <http://localhost:3600> and the
dashboard polls for usage every 30 seconds.

## Where credentials come from

Claude Code stores the same credential blob in a different place on each
platform:

| Platform | Location |
| --- | --- |
| Linux | plaintext `$CLAUDE_CONFIG_DIR/.credentials.json` (default `~/.claude/.credentials.json`) |
| macOS | the login Keychain, service `Claude Code-credentials-<hash>` (from `CLAUDE_CONFIG_DIR`) or `Claude Code-credentials` |

The server tries the file first and falls back to `security find-generic-password`
for the config-dir-suffixed Keychain service and then `Claude Code-credentials`
when the file is missing on macOS. The first Keychain read may raise a one-time *"security
wants to use your confidential information"* prompt — click **Always Allow** to
stop it recurring.

Codex usage is read over JSON-RPC from `codex app-server --stdio`, so it needs
the Codex CLI on `PATH` rather than a credentials file.

Antigravity usage is read from `agy usage` when the Antigravity CLI is on
`PATH`, and otherwise falls back to the local Connect RPC endpoint exposed by
a running Antigravity language server (`GetUserStatus`, with
`GetCommandModelConfigs` as fallback).

Credentials are only ever read, never written or logged.

## Configuration

| Setting | Where | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | environment variable | `3600` | Port the server listens on. |
| `CLAUDE_CONFIG_DIR` | environment variable | `~/.claude` | Directory where Claude Code stores `.credentials.json` (and used to derive the macOS Keychain service name). |
| `CLAUDE_RESETS` | environment variable | unset | `1` looks up free Claude resets; read [Free limit resets](#free-limit-resets) first. |
| `CACHE_TTL_MS` | constant in `server.js` | 3 minutes | How long a successful upstream response is reused, and the background refresh cadence. |
| `ERROR_BACKOFF_MS` | constant in `server.js` | 60 seconds | How long to wait after a failed upstream request before retrying. |

## HTTP endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/` | The dashboard (static files from `public/`). |
| `GET` | `/api/usage` | Claude usage, proxied from `https://api.anthropic.com/api/oauth/usage`. |
| `GET` | `/api/codex/usage` | Codex rate-limit windows, via the local Codex app-server. |
| `GET` | `/api/antigravity/usage` | Antigravity quota windows and prompt credits, via `agy usage` or the local Antigravity language server. |
| `GET` | `/api/history?metric=…&since=…` | Recorded readings of one metric; see [Usage history](#usage-history). |
| `GET` | `/api/resets` | Unused free resets per provider; see [Free limit resets](#free-limit-resets). |
| `GET` | `/api/vapid-public-key` | VAPID public key, used by the browser to subscribe to push. |
| `POST` | `/api/subscribe` | Register a push subscription. |
| `POST` | `/api/unsubscribe` | Remove a push subscription. |

There is **no authentication** on the endpoints or the UI — usage percentages
aren't considered secret, and the intended audience is `localhost`. This
includes up to 32 days of usage and extra credit spend history. Add auth
yourself if you run this somewhere less trusted.

## Push notifications

Click **Enable notifications** in **Settings** to subscribe. The server then
notifies every subscriber when a metric crosses a threshold:

| Threshold | Severity |
| --- | --- |
| 70% | Heads up |
| 90% | Warning |
| 100% | Critical — limit reached |

Notifications explain what the number means in practice: whether Claude falls
back to extra usage credits, whether those credits are nearly gone, or whether
work will stop until the window resets. A reset notification is sent when a
window rolls over, but only if a warning or critical notification was sent for
that window first.

Two things worth knowing:

- Browsers only allow service workers and push on a **secure context** — HTTPS,
  or `localhost`. Over plain HTTP to a LAN address, the dashboard still works
  but notifications will not.
- The VAPID contact address is hard-coded in `server.js`
  (`webpush.setVapidDetails`). Change it to your own address if you fork this.

Push state lives in three files next to `server.js`, all generated at runtime
and all git-ignored:

- `vapid-keys.json` — created on first start if absent. **This is a keypair;
  don't commit or share it.** Deleting it invalidates existing subscriptions.
- `subscriptions.json` — the registered browser endpoints.
- `notify-state.json` — which thresholds and reset expiry warnings have already
  fired, so restarts don't re-notify.

## Free limit resets

Under each provider the dashboard shows its unused free limit resets, for
example *1 free reset · expires in 5d 22h (at Thu 23:00)* or *3 free resets · 2
expire in 5d 22h (at Thu 23:00)* (the soonest expiry and how many go then).

Push subscribers are warned when resets are within 48 hours of expiring, once
per expiry time; resets with no reported expiry are never announced. This is
best effort: a warning is retried only if no subscriber could be reached, and it
is based on the last good reading, so it can mention a reset used since then.

`GET /api/resets` returns
`{ "claude": { "count", "expiresAt", "expiringCount" }, "codex": … }`.
`expiresAt` is the soonest known expiry as an ISO time, or `null`. A provider is
`null` when there is nothing to show: no resets, lookup off or failing since the
start, or a last good reading older than 24 hours.

- **Codex** resets come with the rate limits from the Codex app-server. It may
  report a count without any expiry dates.
- **Claude** resets are off unless the server runs with `CLAUDE_RESETS=1`.
  Anthropic only reports them to Claude Code: the server then asks
  `/api/oauth/usage` with an undocumented parameter and **identifies itself with
  a Claude Code `User-Agent`**, using your Claude Code token. This can stop
  working at any time; decide for yourself whether you are comfortable with it.
  The lookup is a separate request once an hour (also after a failure), so a
  redeemed reset can stay on screen that long. If lookups keep failing, the last
  good reading is kept for at most 24 hours; the server log says why.

## Usage history

The providers only report current usage, so the server records it: every
successful refresh appends a line to `usage-history.jsonl` next to `server.js`
(git-ignored). Readings older than 32 days are dropped. Charts start empty, and
time when the server couldn't fetch usage shows as a gap (short pauses can be
too narrow to see on weekly and monthly charts). When a provider omits the
reset time, the chart shows the most recent window of the same length
(for example, the last five hours), without an even-pace line.
The Codex individual limit has
no reported window length, so its chart has no even-pace line and starts at the
last drop in usage. If the history file can't be read at startup, it is left
alone and history is kept in memory only; failed writes are logged.

`GET /api/history` takes:

- `metric` (required): `session`, `weekly`, `weekly_<model name in lower case,
  other characters as _>`, `extra_usage`, `codex_individual`, a Codex window
  as `<kind>_<window_minutes>` from `/api/codex/usage` (e.g.
  `codex_primary_300`; just `<kind>` when no window length is reported),
  `antigravity_prompt_credits`, or an Antigravity model window `kind` from
  `/api/antigravity/usage`.
- `since`: epoch **milliseconds**, default `0`; nothing older than 32 days is
  returned.
- `cycle=1`: only readings from the last drop in usage.

It returns `{ "segments": [[[time, percent, spentCredits], …], …] }`, split
where readings paused and thinned to about 300 points. `spentCredits` is `null`
except for `extra_usage`, in minor units (currency and decimal places come from
`/api/usage`); `percent` is `null` when extra credits are unlimited. An unknown
metric returns no segments.

## Caching and rate-limit backoff

Anthropic's `/api/oauth/usage` endpoint rate-limits fairly aggressively (see
[anthropics/claude-code#30930](https://github.com/anthropics/claude-code/issues/30930),
[#31021](https://github.com/anthropics/claude-code/issues/31021),
[#31637](https://github.com/anthropics/claude-code/issues/31637)) and can get
stuck returning `429` for a while. To avoid making that worse, the server:

- Caches the last successful response for `CACHE_TTL_MS` and serves it to all
  clients instead of re-fetching on every request.
- Backs off for `ERROR_BACKOFF_MS` after a failed upstream request, so repeated
  polling during an outage doesn't keep hammering the endpoint.
- Waits longer after each Claude `429` in a row (3 minutes, doubling up to an
  hour), or as long as `Retry-After` asks if that is more (at most a day).
  Logging in again ends the wait.
- Doesn't contact Anthropic with an expired Claude Code login. Claude stays
  hidden, or shows its last reading, until Claude Code renews the login.
- Refreshes in the background on a fixed cadence, independent of whether any
  browser is open — this keeps the cache warm and lets notification thresholds
  fire even with the dashboard closed.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| *"Could not read Claude Code credentials"* | Claude Code isn't logged in on this machine, or the Keychain read was denied. Run `claude login`, and allow the Keychain prompt on macOS. |
| A persistent `429` that never clears | Known upstream issue. The documented workaround is re-authenticating: `claude logout && claude login`. |
| *"Codex CLI was not found on the server"* | The `codex` binary isn't on the `PATH` of the process running the server. The Claude section still works without it. |
| Codex section shows an error but Claude works | Codex isn't logged in, or `codex app-server` returned no rate-limit data yet. |
| *"Antigravity CLI (agy) and language server were not found on the server"* | Neither `agy` on `PATH` nor a running Antigravity language server was found. Other sections still work without it. |
| Notification button does nothing | Not a secure context (see above), or notifications are blocked for the origin in browser settings. |
| The UI looks stale after an update | The service worker is network-first, so a reload should pick it up; a hard reload clears the cached shell. |

## Project layout

```
server.js                    Express server, API proxy, notification logic
history.js                   Usage history: recording, retention, chart series
resets.js                    Free limit resets: parsing and expiry warnings
ratelimit.js                 Wait times after Claude rate limits
login.js                     Detects a Claude login that needs a new sign-in
test/                        Tests for usage history, free resets, and pace highlights
public/index.html            No-build dashboard (HTML/CSS/JS)
public/pace.js               Pace comparisons and combined score
public/sw.js                 Service worker: offline shell, push handling
public/manifest.webmanifest  PWA manifest
public/icons/                Icon set (favicon, apple-touch, maskable)
docs/                        Screenshots referenced by README.md
.github/workflows/ci.yml     Install, tests, syntax check, boot smoke test
```

## Contributing

See [AGENTS.md](AGENTS.md) for repository conventions. The short version: keep
it simple — plain Node, plain HTML/CSS/JS, and existing dependencies over new
build tooling. Exercise the affected endpoint or UI path manually, and run
`npm run check` and `npm test` before opening a PR.

## License

[MIT](LICENSE) © Ota Hauptmann, Roman Žydyk and contributors
