import React, { useCallback, useEffect, useState } from 'react';
import { Mic } from 'lucide-react';
import { callLengthMs } from '../practice-call/replayModel.js';

// The hub side of practice mode: starts the in-app local voice practice call and
// lists past calls so a recorded call can be replayed with its feedback.

const durationLabel = ms => { const total = Math.max(0, Math.round((Number(ms) || 0) / 1000)); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`; };
const when = iso => { const date = new Date(iso || ''); return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(); };
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** One saved interview in the chooser: who runs it, what it covers and when it was last held. */
function savedInterviewLabel(item) {
  const lead = item?.lead?.name ? `${item.lead.name}${item.lead.role ? ` (${item.lead.role})` : ''}` : 'Interviewer';
  const others = Array.isArray(item?.panel) && item.panel.length ? ` + ${plural(item.panel.length, 'colleague')}` : '';
  const parts = [`${lead}${others}`, plural(Number(item?.questionCount) || 0, 'question')];
  if (Number(item?.problemCount) > 0) parts.push(plural(Number(item.problemCount), 'problem'));
  if (Number(item?.minutes) > 0) parts.push(`~${item.minutes} min`);
  return parts.join(' · ');
}

export function InterviewPracticePanel({ nodeId, briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId, bundleArtifactDigest, ready, disabled, steering = '', onSteeringChange }) {
  const [practiceBusy, setPracticeBusy] = useState(false);
  const [pastCalls, setPastCalls] = useState([]);
  const [pastNotice, setPastNotice] = useState(null);
  // Interviews held before for this job and company: after Start, the candidate picks a new one or one of these again.
  const [savedInterviews, setSavedInterviews] = useState([]);
  const [choosing, setChoosing] = useState(false);
  // The saved interview whose Remove was pressed once: a second press removes it for good.
  const [confirmForget, setConfirmForget] = useState(null);
  // The focus box stays out of the way until asked for, unless a focus is already saved.
  const [focusOpen, setFocusOpen] = useState(false);
  const showFocus = focusOpen || steering.trim().length > 0;
  const api = typeof window !== 'undefined' ? window.electronAPI : null;
  const savedReady = typeof api?.listSavedPracticeInterviews === 'function';
  const loadSaved = useCallback(async () => {
    if (!savedReady) return [];
    try {
      const result = await api.listSavedPracticeInterviews({ nodeId });
      const list = Array.isArray(result) ? result.filter(item => item && typeof item.id === 'string') : [];
      setSavedInterviews(list);
      return list;
    } catch { return null; }
  }, [api, nodeId, savedReady]);

  // Past practice calls are local: list them whenever the hub mounts (and after
  // a call finishes) so a replay opens without leaving this panel.
  const loadPastCalls = useCallback(async () => {
    if (typeof api?.listPracticeCalls !== 'function') return;
    try {
      const result = await api.listPracticeCalls({ nodeId });
      const calls = Array.isArray(result) ? result : Array.isArray(result?.calls) ? result.calls : [];
      setPastCalls(calls);
    } catch { /* keep the last list */ }
  }, [api, nodeId]);
  const pastCallsReady = typeof api?.listPracticeCalls === 'function';
  useEffect(() => {
    if (!pastCallsReady) return undefined;
    const timer = setTimeout(() => { void loadPastCalls(); if (savedReady) void loadSaved(); }, 0);
    const unsubscribe = typeof api.onPracticeCallUpdated === 'function' ? api.onPracticeCallUpdated(event => { if (!event || !event.nodeId || event.nodeId === nodeId) void loadPastCalls(); }) : null;
    const onFocus = () => { void loadPastCalls(); };
    window.addEventListener('focus', onFocus);
    return () => { clearTimeout(timer); if (typeof unsubscribe === 'function') unsubscribe(); window.removeEventListener('focus', onFocus); };
  }, [api, nodeId, pastCallsReady, loadPastCalls, savedReady, loadSaved]);
  // Start: with interviews held before for this job, the candidate chooses first; otherwise a new one starts at once.
  const startCall = async () => {
    if (typeof api?.startPracticeCall !== 'function' || practiceBusy) return;
    setPastNotice(null);
    if (savedReady) {
      setPracticeBusy(true);
      const list = await loadSaved();
      setPracticeBusy(false);
      if ((list ?? savedInterviews).length) { setChoosing(true); return; }
    }
    await launch(null);
  };
  const launch = async repeatInterviewId => {
    if (typeof api?.startPracticeCall !== 'function') return;
    setChoosing(false);
    setPracticeBusy(true);
    setPastNotice(null);
    const focus = steering.trim();
    try {
      const result = await api.startPracticeCall({
        nodeId, briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId, bundleArtifactDigest,
        // A repeat keeps the steering it was planned with; the box steers only a new interview.
        ...(repeatInterviewId ? { repeatInterviewId } : focus ? { steering: focus } : {}),
      });
      if (result && result.success === false) setPastNotice(result.error || 'The practice call could not start.');
      // A call that could not start comes back as an error state and opens no window,
      // so this panel is the only place the reason can be shown.
      else if (result?.phase === 'error') setPastNotice(result.error?.message || 'The practice call could not start.');
      else if (result?.note) setPastNotice(result.note);
    } catch (error) { setPastNotice(error?.message || 'The practice call could not start.'); }
    finally { setPracticeBusy(false); void loadSaved(); }
  };
  const forgetSaved = async id => {
    if (typeof api?.removeSavedPracticeInterview !== 'function') return;
    try { await api.removeSavedPracticeInterview({ nodeId, id }); } catch (error) { setPastNotice(error?.message || 'The saved interview could not be removed.'); }
    const list = await loadSaved();
    if (Array.isArray(list) && !list.length) setChoosing(false);
  };
  const openReplay = async callId => {
    if (typeof api?.openPracticeReplay !== 'function' || !callId) return;
    try {
      const result = await api.openPracticeReplay({ nodeId, callId });
      if (result && result.success === false) setPastNotice(result.error || 'The replay could not open.');
    } catch (error) { setPastNotice(error?.message || 'The replay could not open.'); }
  };

  // The in-app call is the only practice path; without it the panel has nothing to show.
  if (typeof api?.startPracticeCall !== 'function') return null;
  // The step is drawn once there is something to do in it: a prepared interview, a call starting, or calls to replay.
  if (!ready && !practiceBusy && !choosing && pastCalls.length === 0) return null;
  const canCall = ready && !disabled && !practiceBusy;
  const whyNot = ready && disabled && !practiceBusy ? 'Available once the current task finishes.' : '';
  const primary = 'rounded-md bg-violet-500/40 px-4 py-2 text-[12px] font-semibold text-violet-50 hover:bg-violet-500/50 disabled:opacity-50';
  const small = 'rounded border border-white/10 px-1.5 py-0.5 text-[11px] hover:bg-white/5 disabled:opacity-40';
  return <section className="space-y-2" aria-label="Practice interview">
    <p className="text-[12px] font-medium text-violet-200"><Mic size={12} className="mr-1 inline" aria-hidden="true" />Practice interview</p>
    <div className="space-y-2">
      {choosing ? <div className="space-y-1.5 rounded-md border border-white/10 bg-black/20 p-2" role="group" aria-label="Choose an interview">
        <p className="text-[11px] text-white/75">You’ve practised this job before. Start a new interview, or repeat an earlier one with the same interviewers and questions.</p>
        <button type="button" className={`${primary} w-full`} onClick={() => launch(null)} disabled={!canCall} autoFocus>{practiceBusy ? 'Getting ready in the call window…' : 'New interview'}</button>
        <ul className="space-y-1" aria-label="Earlier interviews">{savedInterviews.map(item => {
          const who = item?.lead?.name || 'this interviewer';
          return <li key={item.id} className="rounded-md border border-white/10 bg-black/20 p-1.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 text-[11px] text-white/75">
                <p className="truncate" title={savedInterviewLabel(item)}>{savedInterviewLabel(item)}</p>
                <p className="text-[11px] text-white/50">Last held {(Number(item.lastUsedAt) > 0 && when(new Date(Number(item.lastUsedAt)).toISOString())) || 'earlier'}{Number(item.timesUsed) > 1 ? ` · ${item.timesUsed} times` : ''}</p>
                {item.steering && <p className="truncate text-[11px] text-white/50" title={item.steering}>Focus: {item.steering}</p>}
              </div>
              {confirmForget === item.id
                ? <div className="flex shrink-0 items-center gap-1" role="group" aria-label={`Remove the interview with ${who}?`}>
                  <span className="text-[11px] text-white/60">Remove?</span>
                  <button type="button" className={`${small} text-red-200`} onClick={() => { setConfirmForget(null); void forgetSaved(item.id); }} disabled={practiceBusy}>Remove</button>
                  <button type="button" className={`${small} text-white/60`} onClick={() => setConfirmForget(null)}>Keep</button>
                </div>
                : <div className="flex shrink-0 gap-1">
                  <button type="button" className={`${small} text-violet-200`} onClick={() => launch(item.id)} disabled={!canCall} aria-label={`Repeat the interview with ${who}`}>Repeat</button>
                  <button type="button" className={`${small} text-white/55`} onClick={() => setConfirmForget(item.id)} disabled={practiceBusy} aria-label={`Remove the interview with ${who}`}>Remove</button>
                </div>}
            </div>
          </li>;
        })}</ul>
        <button type="button" className="text-[11px] text-white/55 underline hover:text-white/75" onClick={() => { setChoosing(false); setConfirmForget(null); }}>Back</button>
      </div>
        : ready && <>
          <button type="button" className={primary} onClick={startCall} disabled={!canCall}>{practiceBusy ? 'Getting ready in the call window…' : 'Start practice call'}</button>
          {showFocus
            // Always editable: the text only takes effect at Start, so typing it while a call cannot start yet is harmless.
            ? <label className="block space-y-1">
              <span className="text-[11px] font-medium text-white/60">Focus</span>
              <textarea className="w-full max-w-md rounded-md border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white placeholder:text-white/40" rows={2} value={steering} onChange={event => onSteeringChange(event.target.value)} placeholder="e.g. a first recruiter screen, light on technical questions" autoFocus={!steering} />
            </label>
            : <p><button type="button" className="text-[11px] text-violet-200 underline" onClick={() => setFocusOpen(true)}>Add a focus</button></p>}
        </>}
      {whyNot && <p className="text-[11px] text-white/50">{whyNot}</p>}
      {pastNotice && <p role="alert" className="text-[11px] text-red-200">{pastNotice}</p>}
      {pastCalls.length > 0 && <div aria-label="Past calls" role="group">
        <p className="text-[11px] font-medium text-white/60">Past calls</p>
        <ul className="mt-0.5 space-y-0.5">{pastCalls.map(call => {
          const id = call?.callId || call?.id;
          const label = `${when(call?.startedAt) || 'Undated call'} · ${durationLabel(callLengthMs(call))} · ${call?.persona?.name || 'Interviewer'}`;
          return <li key={id || label} className="flex items-center justify-between gap-2 text-[11px] text-white/70">
            <span className="min-w-0 truncate" title={label}>{label}</span>
            <button type="button" className={`${small} text-violet-200`} onClick={() => openReplay(id)} disabled={!id} aria-label={`Replay ${call?.persona?.name || 'practice'} call from ${when(call?.startedAt) || 'unknown date'}`}>Replay</button>
          </li>;
        })}</ul>
      </div>}
    </div>
  </section>;
}

export default InterviewPracticePanel;
