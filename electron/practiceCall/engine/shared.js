/** Constants and small helpers more than one part of the engine uses. */

// Fallback if the helper never reports `cancelled` for a stopped utterance.
export const CANCEL_WAIT_MS = 500;
export const FINISH_SLACK_MS = 3000;
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
export const isCancel = error => error?.name === 'AbortError' || error?.code === 'CANCELLED';
export const attempt = fn => { try { return fn(); } catch { return undefined; } };

// An acknowledgement word not yet voiced is counted at this (measured 2026-11-19 on the real voices: 13 clips, 320 to
// 470 ms a word, median about 390).
export const ACK_WORD_ESTIMATE_MS = 390;

/** "just now", "about 3 minutes ago": how long ago the missed ring was, the way a person would put it. */
function agoWords(agoMs) {
  const seconds = Math.max(0, Number(agoMs) || 0) / 1000;
  if (seconds < 45) return 'a moment ago';
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `about ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
}

/**
 * The first message of the call. A plain call is [call connected]; a returned call says so inside
 * the same marker, with what happened to the first ring and how long ago.
 */
export function connectedMarker(callback) {
  const how = callback?.how;
  if (how !== 'declined' && how !== 'unanswered') return '[call connected]';
  const earlier = how === 'declined' ? 'You called them and they declined the call' : 'You called them and it rang out with no answer';
  return `[call connected: the candidate is calling you back. ${earlier} ${agoWords(callback.agoMs)}.]`;
}
