const isPast = (ms, now) => Number.isFinite(ms) && ms <= now;

// A login has its own end date, past which Claude Code can no longer renew the access
// token. Claude Code then blanks the token and notes `loginEnded` in the credentials.
function claudeLoginEnded(oauth, now = Date.now()) {
  if (!oauth) return false;
  if (oauth.accessToken && !isPast(oauth.expiresAt, now)) return false;
  return Boolean(oauth.loginEnded) || isPast(oauth.refreshTokenExpiresAt, now);
}

module.exports = { claudeLoginEnded };
