// The environment variables that would make a Claude CLI child sign in as someone
// other than the chosen account. A leaf module (no app imports) shared by the
// account layer and the stage runner, which imports the account layer.

// Inherited from a Claude desktop session; each one names that session's account,
// socket or OAuth grant. CLAUDE_CONFIG_DIR belongs to the account layer instead.
const DESKTOP_IDENTITY_VARS = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_ACCOUNT_UUID',
  'CLAUDE_CODE_ORGANIZATION_UUID',
  'CLAUDE_CODE_USER_EMAIL',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_CHILD_SESSION',
]);

/** A copy of `env` without API keys, other providers or an inherited Claude identity. */
export function withoutClaudeIdentity(env = {}) {
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_USE_') || DESKTOP_IDENTITY_VARS.has(key)) continue;
    out[key] = value;
  }
  return out;
}
