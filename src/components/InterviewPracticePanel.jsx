import React, { useCallback, useEffect, useState } from 'react';
import { Mic } from 'lucide-react';
import { callLengthMs, KIND_LABELS } from '../practice-call/replayModel.js';

// The hub side of practice mode: starts the in-app local voice practice call and
// lists past calls so a recorded call can be replayed with its feedback.

const scoreTone = score => (typeof score !== 'number' ? 'text-white/50' : score >= 8 ? 'text-emerald-200' : score >= 5 ? 'text-amber-100' : 'text-red-200');
const Score = ({ value }) => (typeof value === 'number' ? <span className={`text-[11px] font-semibold ${scoreTone(value)}`}>{value}/10</span> : null);
const durationLabel = ms => { const total = Math.max(0, Math.round((Number(ms) || 0) / 1000)); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`; };
// Communication notes that need spoken answers to mean anything.
const SPOKEN_ONLY_NOTES = new Set(['pace', 'pauses', 'confidence', 'filler', 'fillers']);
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

// A technical-topic card's stored text is an instruction to the interviewer; the reader sees "Technical topic: <topic>" (the stored text stays the card's identity).
function questionLabel(question) {
  const hit = /^\[Technical topic[^\]]*\]\s*([\s\S]*?)\.?\s*If you pick this[\s\S]*$/u.exec(String(question ?? ''));
  return hit ? `Technical topic: ${hit[1].trim()}` : question;
}

// `compact` leaves out the overall score, summary and priorities, for a screen that already shows them.
export function FeedbackView({ feedback, typedOnly = false, compact = false }) {
  if (!feedback) return null;
  const allPlanned = [...(feedback.planned || [])];
  const unasked = allPlanned.filter(item => !item.asked);
  const planned = allPlanned.filter(item => item.asked).sort((a, b) => (a.asked === b.asked ? (a.score ?? 11) - (b.score ?? 11) : a.asked ? -1 : 1));
  const communication = Object.entries(feedback.communication || {}).filter(([key, text]) => text && !(typedOnly && SPOKEN_ONLY_NOTES.has(key)));
  return <div className="space-y-2" data-testid="practice-feedback">
    {!compact && <p className="text-xs text-white/80"><span className="font-semibold">Overall</span> <Score value={feedback.overall?.score} />{feedback.receivedAt ? <span className="text-[10px] text-white/45"> · {when(feedback.receivedAt)}</span> : null}</p>}
    {!compact && <p className="text-[11px] text-white/75 whitespace-pre-wrap">{feedback.overall?.summary}</p>}
    {!compact && feedback.priorities?.length > 0 && <div><p className="text-[10px] font-semibold uppercase text-white/45">Work on first</p><ol className="list-decimal pl-4 text-[11px] text-amber-100 space-y-0.5">{feedback.priorities.map((item, index) => <li key={index}>{item}</li>)}</ol></div>}
    {(planned.length > 0 || unasked.length > 0) && <div><p className="text-[10px] font-semibold uppercase text-white/45">Planned questions · weakest first</p><ul className="space-y-1.5">{planned.map((item, index) => <li key={index} className="break-inside-avoid rounded-md border border-white/10 bg-black/20 p-1.5">
      <p className="text-[11px] text-white/85"><Score value={item.score} /> {item.score != null ? '· ' : ''}{questionLabel(item.question)}</p>
      {!compact && item.askedAs && <p className="text-[10px] text-white/55">Asked as: {item.askedAs}</p>}
      <section className="practice-memorized" aria-label="Memorized answer"><p className="text-[10px] font-semibold uppercase text-white/40">Memorized answer</p>
        {item.covered && <p className="text-[11px] text-white/70">{item.covered}</p>}
        {item.adapted && <p className="text-[11px] text-white/70">Adapting: {item.adapted}</p>}
        {item.improve && <p className="text-[11px] text-amber-100">Practice: {item.improve}</p>}
        {!item.covered && !item.adapted && !item.improve && <p className="text-[11px] text-white/45">No notes.</p>}</section>
      {item.extension && <details className="practice-extension text-[11px] text-white/60"><summary className="cursor-pointer">Optional extension</summary>
        <p className="text-[10px] text-white/45">Say this only if you can back it with a real example.</p>
        <p>{item.extension}</p></details>}
    </li>)}</ul>
      {unasked.length > 0 && <details data-testid="practice-unasked" className="mt-1.5 text-[11px] text-white/60"><summary className="cursor-pointer">{unasked.length === 1 ? '1 prepared question was not asked' : `${unasked.length} prepared questions were not asked`}</summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">{unasked.map((item, index) => <li key={index}>{questionLabel(item.question)}</li>)}</ul></details>}</div>}
    {feedback.moments?.length > 0 && <div><p className="text-[10px] font-semibold uppercase text-white/45">Rest of the call</p><ul className="space-y-1">{feedback.moments.map((item, index) => <li key={index} className="text-[11px] text-white/75"><span className="text-violet-200">{KIND_LABELS[item.kind] || item.kind}</span> <Score value={item.score} /> · {item.prompt}{item.note ? <span className="text-white/60"> — {item.note}</span> : null}</li>)}</ul></div>}
    {communication.length > 0 && <div><p className="text-[10px] font-semibold uppercase text-white/45">Communication</p><ul className="space-y-0.5">{communication.map(([key, text]) => <li key={key} className="text-[11px] text-white/75"><span className="capitalize text-violet-200">{key}</span>: {text}</li>)}</ul></div>}
  </div>;
}

export function InterviewPracticePanel({ nodeId, briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId, bundleArtifactDigest, ready, disabled, steering, onSteeringChange }) {
  const [practiceBusy, setPracticeBusy] = useState(false);
  const [localSteering, setLocalSteering] = useState('');
  // The node owns the text when it passes a handler; without one the panel keeps it.
  const steeringText = typeof steering === 'string' ? steering : localSteering;
  const setSteeringText = text => {
    if (typeof onSteeringChange === 'function') onSteeringChange(text);
    else setLocalSteering(text);
  };
  const [pastCalls, setPastCalls] = useState([]);
  const [pastNotice, setPastNotice] = useState(null);
  // Interviews held before for this job and company: after Start, the candidate picks a new one or one of these again.
  const [savedInterviews, setSavedInterviews] = useState([]);
  const [choosing, setChoosing] = useState(false);
  // The saved interview whose Remove was pressed once: a second press removes it for good.
  const [confirmForget, setConfirmForget] = useState(null);
  // The focus box stays out of the way until asked for, unless a focus is already saved.
  const [focusOpen, setFocusOpen] = useState(false);
  const showFocus = focusOpen || steeringText.trim().length > 0;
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
    const focus = steeringText.trim();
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
  const primary = 'nodrag rounded-md bg-violet-500/40 px-4 py-2 text-[12px] font-semibold text-violet-50 hover:bg-violet-500/50 disabled:opacity-50';
  const small = 'nodrag rounded border border-white/10 px-1.5 py-0.5 text-[11px] hover:bg-white/5 disabled:opacity-40';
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
        <button type="button" className="nodrag text-[11px] text-white/55 underline hover:text-white/75" onClick={() => { setChoosing(false); setConfirmForget(null); }}>Back</button>
      </div>
        : ready && <>
          <button type="button" className={primary} onClick={startCall} disabled={!canCall}>{practiceBusy ? 'Getting ready in the call window…' : 'Start practice call'}</button>
          {showFocus
            // Always editable: the text only takes effect at Start, so typing it while a call cannot start yet is harmless.
            ? <label className="block space-y-1">
              <span className="text-[11px] font-medium text-white/60">Focus</span>
              <textarea className="nodrag w-full max-w-md rounded-md border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white placeholder:text-white/40" rows={2} maxLength={1000} value={steeringText} onChange={event => setSteeringText(event.target.value)} placeholder="e.g. a first recruiter screen, light on technical questions" autoFocus={!steeringText} />
            </label>
            : <p><button type="button" className="nodrag text-[11px] text-violet-200 underline" onClick={() => setFocusOpen(true)}>Add a focus</button></p>}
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
