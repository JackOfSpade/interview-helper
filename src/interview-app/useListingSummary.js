import { useEffect, useState } from 'react';
import { boundedText } from './panelState';

/**
 * A short summary of the selected job's listing, so the job can be recalled at a glance before a call.
 * Main writes it once per listing and keeps it; this only asks for it. `artifactId` is null until the
 * bundle is verified.
 */
export function useListingSummary(nodeId, artifactId) {
  const [reply, setReply] = useState(null);
  const [attempt, setAttempt] = useState(0);
  // Which request the answer on screen belongs to; anything else is still loading.
  const request = artifactId && typeof window.interviewAppAPI?.summarizeInterviewListing === 'function' ? `${nodeId}\n${artifactId}\n${attempt}` : null;
  useEffect(() => {
    if (!request) return undefined;
    let current = true;
    const settle = (status, summary = null) => { if (current) setReply({ request, status, summary }); };
    Promise.resolve(window.interviewAppAPI.summarizeInterviewListing({ nodeId, artifactId })).then(answer => {
      if (answer?.success === false) throw new Error(answer.error || 'failed');
      const text = boundedText(answer?.summary?.summary, 600);
      const points = (Array.isArray(answer?.summary?.keyPoints) ? answer.summary.keyPoints : []).map(point => boundedText(point, 160)).filter(Boolean).slice(0, 5);
      settle(text ? 'ready' : 'none', text ? { text, points } : null);
    }).catch(() => settle('error'));
    return () => { current = false; };
  }, [request, nodeId, artifactId]);
  const answered = reply?.request === request ? reply : { status: 'loading', summary: null };
  return { shown: request && answered.status !== 'none' ? answered : null, retry: () => setAttempt(value => value + 1) };
}
