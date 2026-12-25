// Why an AI run of the Interview Helper failed, by the fixed code the main process returns.
// Prepare and General Q&A share the table; anything else gets the caller's generic line.
const PREPARATION_FAILURE_MESSAGES = Object.freeze({
  CLAUDE_SAFEGUARD_BLOCKED: "Claude's safety filter stopped this preparation. This is usually a false alarm on a science or health posting. Resume to try again.",
  PARALLEL_SEARCH_EXHAUSTED: 'Web research is paused: the free Parallel Search has reached its limit, and the paid key is out of usage, rejected or missing. Add credits or replace the key at platform.parallel.ai, then resume.',
  CLAUDE_USAGE_LIMIT: 'Claude usage limit reached. Resume after it resets.',
  CLAUDE_TIMEOUT: 'Claude took too long on one step. Resume to try again.',
  CLAUDE_CLI_MISSING: 'Claude Code is not installed or not signed in. Install it and sign in, then resume.',
  CLAUDE_NOT_SIGNED_IN: 'Claude Code is not signed in. Sign in, then resume.',
});
export const PREPARATION_FAILURE_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/u;
export const preparationFailureMessageFor = (code, fallback) => PREPARATION_FAILURE_MESSAGES[code] || fallback;
