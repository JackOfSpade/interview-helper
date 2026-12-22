import React, { useSyncExternalStore } from 'react';
import { PauseCircle, PlayCircle, XCircle } from 'lucide-react';
import { ClaudeProgressCard, ClaudeTaskProgress } from './ClaudeProgress';
import { getClaudePauseFlow, resumeClaude, startClaudePause, subscribeClaudePauseFlows } from '../utils/claudePauseFlow';
import { getClaudeTaskActivity, subscribeClaudeTaskActivity } from '../utils/claudeTaskActivityStore';
import { getJobRunStatus, getJobRunStatuses, runStatusTimeLines, subscribeJobRunStatuses } from '../utils/jobRunStatusStore';
import { useProgressClock } from '../hooks/useProgressClock';

const BUTTON = 'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const AMBER = `${BUTTON} border-amber-400/30 bg-amber-500/10 text-amber-100 hover:bg-amber-500/20`;
const NEUTRAL = `${BUTTON} border-white/15 text-white/70 hover:bg-white/10`;

// The one Pause & save control. A held key survives a remount of this button: the
// main process owns the hold, so the state comes back from the activity feed.
function ClaudePauseControl({ pauseKeys }) {
  const key = pauseKeys[0];
  const flow = useSyncExternalStore(subscribeClaudePauseFlows, () => getClaudePauseFlow(key), () => getClaudePauseFlow(key));
  const activity = useSyncExternalStore(subscribeClaudeTaskActivity, getClaudeTaskActivity, getClaudeTaskActivity);
  const held = (activity.held || []).includes(key);
  const phase = flow.phase !== 'idle' ? flow.phase : held ? 'paused' : 'idle';
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2" onPointerDown={event => event.stopPropagation()}>
      {flow.error && <p role="alert" className="min-w-0 flex-1 text-[11px] text-amber-100">{flow.error} Nothing new will start. Retry, or resume.</p>}
      {phase === 'idle' && (
        <button type="button" className={AMBER} title="Start no new Claude calls, let running ones finish and save, then stop." onClick={() => { void startClaudePause(pauseKeys); }}>
          <PauseCircle size={12} aria-hidden="true" />Pause &amp; save
        </button>
      )}
      {phase === 'finishing' && <span role="status" className="text-[11px] text-amber-100">Finishing running calls, then saving…</span>}
      {phase === 'paused' && (
        <button type="button" className={AMBER} onClick={() => { void resumeClaude(pauseKeys); }}>
          <PlayCircle size={12} aria-hidden="true" />Resume
        </button>
      )}
    </div>
  );
}

// A run with no live Claude request: its own clocks and the no-change hint.
function RunStatusSummaryCard({ entry, footer }) {
  const now = useProgressClock(true);
  const time = runStatusTimeLines(entry, now);
  return (
    <ClaudeProgressCard
      kind="job-run"
      region={`${entry.label} status`}
      contextLabel={entry.label}
      headline={entry.headline}
      detail={entry.lines.join(' · ')}
      timeLines={time.lines}
      stale={time.stale}
      footer={footer}
    />
  );
}

function RunStatusCard({ entry }) {
  const showPause = entry.pauseKeys.length > 0;
  // The newest handler is read at click time: a re-publish may have replaced it.
  const cancelButton = entry.onCancel ? (
    <button type="button" className={NEUTRAL} title="Stop this now. Nothing is saved." onClick={() => { (getJobRunStatus(entry.nodeId)?.onCancel || entry.onCancel)(); }}>
      <XCircle size={12} aria-hidden="true" />Cancel
    </button>
  ) : null;
  // One row: Pause & save (or what it turned into), then Cancel to its right.
  const footer = showPause || cancelButton ? (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2" onPointerDown={event => event.stopPropagation()}>
      {showPause && <ClaudePauseControl pauseKeys={entry.pauseKeys} />}
      {cancelButton}
    </div>
  ) : null;
  // A run with a live Claude request shows the worker's own activity, not a summary.
  if (entry.claudeRequestId) {
    return <ClaudeTaskProgress requestId={entry.claudeRequestId} contextPrefix={entry.label} region={`${entry.label} status`} footer={footer} />;
  }
  return <RunStatusSummaryCard entry={entry} footer={footer} />;
}

/** Every running module's status. */
export function JobRunStatusSection() {
  const statuses = useSyncExternalStore(subscribeJobRunStatuses, getJobRunStatuses, getJobRunStatuses);
  return statuses.map(entry => <RunStatusCard key={entry.nodeId} entry={entry} />);
}
