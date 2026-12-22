import { formatProgressDuration } from './claudeJobProgress.js';

// What each running piece of work wants the status cards to say. A panel publishes
// here and shows only that it is busy; the card owns the status and Pause & save.
const entries = new Map();
const listeners = new Set();
let snapshot = Object.freeze([]);

const statusKey = entry => JSON.stringify([
  entry.label, entry.headline, entry.lines, entry.pauseKeys, entry.claudeRequestId,
]);

function publishSnapshot() {
  snapshot = Object.freeze([...entries.values()]);
  for (const listener of [...listeners]) { try { listener(); } catch { /* one subscriber cannot stop the rest */ } }
}

export function publishJobRunStatus(nodeId, entry, now = Date.now()) {
  const previous = entries.get(nodeId);
  const next = {
    nodeId, label: entry.label || 'Job Search', headline: entry.headline || 'Processing',
    // Keys the card's Pause & save holds; none means the run cannot be paused.
    lines: (entry.lines || []).filter(Boolean), pauseKeys: entry.pauseKeys || [],
    // A run the person may end from its card: the button calls this.
    onCancel: typeof entry.onCancel === 'function' ? entry.onCancel : null,
    // A live Claude request the card draws with the full worker activity card.
    claudeRequestId: entry.claudeRequestId || null,
  };
  // Card clocks are bookkeeping, not status: both stay out of statusKey, so a
  // fresh timestamp on its own never re-renders the panel. startedAt survives
  // every re-publish of this nodeId and restarts only after the node was
  // cleared; changedAt moves whenever the person-visible status changes.
  next.startedAt = Number.isFinite(previous?.startedAt) ? previous.startedAt : now;
  next.changedAt = !previous || statusKey(previous) !== statusKey(next)
    ? now
    : Number.isFinite(previous.changedAt) ? previous.changedAt : now;
  entries.set(nodeId, next);
  // A new handler alone changes nothing on screen, so it does not re-render.
  if (!previous || statusKey(previous) !== statusKey(next) || Boolean(previous.onCancel) !== Boolean(next.onCancel)) publishSnapshot();
  else snapshot = Object.freeze([...entries.values()]);
}

export function clearJobRunStatus(nodeId) {
  if (entries.delete(nodeId)) publishSnapshot();
}

export const getJobRunStatuses = () => snapshot;
export const getJobRunStatus = nodeId => entries.get(nodeId) || null;

/**
 * The elapsed line a status card shows, plus the hint that nothing visible has
 * happened for two minutes. A re-publish that changed nothing keeps changedAt,
 * so a genuinely stalled run announces itself without any new publish.
 */
export function runStatusTimeLines(entry, now = Date.now()) {
  const startedAt = entry?.startedAt;
  const changedAt = entry?.changedAt;
  if (!Number.isFinite(startedAt) || !Number.isFinite(changedAt) || !Number.isFinite(now)) return { lines: [], stale: false };
  const elapsed = formatProgressDuration(now - startedAt);
  const lines = elapsed ? [`Running: ${elapsed}`] : [];
  const quiet = now - changedAt;
  const stale = quiet >= 120000;
  const unchanged = stale ? formatProgressDuration(quiet) : null;
  if (unchanged) lines.push(`No change for ${unchanged}`);
  return { lines, stale: stale && Boolean(unchanged) };
}

export function subscribeJobRunStatuses(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
