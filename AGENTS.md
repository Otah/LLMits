# Repository Guidelines

## Project Shape

- `server.js` is the Express server and API proxy.
- `history.js` records usage readings and builds chart series.
- `resets.js` parses free limit resets and sends expiry warnings.
- `ratelimit.js` decides how long to wait after Anthropic rate-limits a request.
- `login.js` detects a Claude login that has ended and needs a new sign-in.
- `public/index.html` is the no-build browser UI.
- `public/sw.js` is the service worker.
- Keep this repository simple: prefer plain Node, plain HTML/CSS/JS, and existing dependencies over adding build tooling.

## Local Development

- Requires Node 18+.
- Install dependencies with `npm install`.
- Run locally with `npm run dev`; it listens on port `3600` unless `PORT` is set.

## Validation

- `npm test` covers the usage history, pace, free resets and rate-limit waits and ended logins only; there are no other automated tests.
- For server changes, run `npm run dev` and exercise the affected endpoint or UI path.
- For frontend/service-worker changes, check the browser console and reload/update behavior manually when relevant.

## Documentation And Deployment

- Do not add shared deployment instructions, deployment URLs, or environment-specific process names to committed documentation.
- Contributors may run their own deployment, so keep docs focused on local development and project behavior.
- If deployment-specific notes are needed, keep them outside the shared repository or in untracked local notes.
