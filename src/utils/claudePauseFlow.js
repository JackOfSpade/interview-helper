// The Pause & save flow: hold new Claude calls and let running ones finish and
// save their answers; the work then stays held until Resume. It lives outside
// React so a card that is redrawn cannot lose a pause in progress.
const flows = new Map();
const listeners = new Set();
const IDLE = Object.freeze({ phase: 'idle', error: null });

function api() {
  try { return globalThis.window?.electronAPI || null; } catch { return null; }
}

function setFlow(key, flow) {
  if (flow) flows.set(key, Object.freeze(flow)); else flows.delete(key);
  for (const listener of [...listeners]) { try { listener(); } catch { /* one subscriber cannot stop the rest */ } }
}

export const claudeInterviewPauseKey = runId => `interview:${runId}`;

export function getClaudePauseFlow(key) { return flows.get(key) || IDLE; }

export function subscribeClaudePauseFlows(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** keys[0] names the flow. */
export async function startClaudePause(keys) {
  const [key] = keys;
  if (getClaudePauseFlow(key).phase === 'finishing') return;
  setFlow(key, { phase: 'finishing', error: null });
  try {
    for (const each of keys) await api()?.holdClaude?.(each);
    await Promise.all(keys.map(each => api()?.drainClaude?.(each)));
    setFlow(key, { phase: 'paused', error: null });
  } catch (error) {
    // Still held: a failed wait must not quietly start spending again.
    setFlow(key, { phase: 'paused', error: error?.message || 'The pause could not be confirmed.' });
  }
}

export async function resumeClaude(keys) {
  try {
    for (const each of keys) await api()?.releaseClaude?.(each);
    setFlow(keys[0], null);
  } catch (error) {
    setFlow(keys[0], { phase: 'paused', error: error?.message || 'Resume could not be confirmed.' });
  }
}

// Test seam: flows are module-level.
export function __resetClaudePauseFlowsForTests() {
  flows.clear();
  listeners.clear();
}
