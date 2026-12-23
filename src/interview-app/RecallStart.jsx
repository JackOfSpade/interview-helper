import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import { ConfirmDialog, buttonClass } from '../components/QaCards';
import { recallLine } from './recallLine';

const RECALL_NODE_ID = 'general-qa-recall';
const FAILED = 'The interview could not start. Try again.';
const primary = 'rounded-md border border-violet-300/40 bg-violet-500/25 px-3 py-1.5 text-sm text-violet-50 hover:bg-violet-500/35 focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-50';

/** One answer before it is asked: a new one is read once, one that mostly went missing last time is told with its cues in view. */
function PrepareStep({ item, prepare, position, count, onNext }) {
  const [showAnswer, setShowAnswer] = useState(prepare === 'read');
  return <>
    <p className="text-xs text-white/55">{count > 1 ? `${position + 1} of ${count} · ` : ''}{prepare === 'read' ? 'New answer: read it once, out loud if you can.' : 'Tell this one out loud with these in front of you.'}</p>
    <h3 className="text-base font-semibold text-white">{item.question}</h3>
    {prepare === 'cues' && <ol className="list-decimal space-y-1 pl-5 text-sm text-violet-100">{item.parts.map(part => <li key={part.cue}>{part.cue}</li>)}</ol>}
    {showAnswer
      ? <p data-recall-answer="true" className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed text-white/85">{item.answer}</p>
      : <button type="button" className={buttonClass} onClick={() => setShowAnswer(true)}>Show the answer</button>}
    <div className="flex justify-end"><button type="button" autoFocus className={primary} onClick={onNext}>{position + 1 < count ? 'Next' : 'Start interview'}</button></div>
  </>;
}

/** Starts a recall interview on the General Q&A answers: anything new is read first, then the call opens in its own window. */
export function RecallStart({ version, disabled = false }) {
  const [session, setSession] = useState(null);
  // null, or { stage: 'loading' | 'prepare' | 'starting' | 'error', steps, at, error }
  const [flow, setFlow] = useState(null);
  const [loadError, setLoadError] = useState('');
  const run = useRef(0);
  const trigger = useRef(null);
  const wasOpen = useRef(false);
  const api = window.electronAPI;
  const available = typeof api?.recallSession === 'function';

  const reload = useCallback(async () => {
    if (!available) return;
    let problem = '';
    try {
      const next = await window.electronAPI.recallSession();
      if (Array.isArray(next?.turns)) setSession(next); else problem = next?.error || 'Your recall practice could not be loaded.';
    } catch (error) { problem = error?.message || 'Your recall practice could not be loaded.'; }
    setLoadError(problem);
  }, [available]);
  useEffect(() => {
    const initial = setTimeout(() => { void reload(); }, 0);
    window.addEventListener('focus', reload);
    return () => { clearTimeout(initial); window.removeEventListener('focus', reload); };
  }, [reload, version]);

  useEffect(() => {
    if (!flow && wasOpen.current) trigger.current?.focus();
    wasOpen.current = !!flow;
  }, [flow]);

  const close = () => { run.current += 1; setFlow(null); };
  const start = async (cardIds) => {
    const mine = run.current;
    setFlow({ stage: 'starting' });
    let error = '';
    try {
      const state = await api.startRecallCall({ cardIds });
      if (state?.success === false || state?.phase === 'error') error = state.error?.message || (typeof state.error === 'string' ? state.error : FAILED);
    } catch (failure) { error = failure?.message || FAILED; }
    if (mine === run.current) setFlow(error ? { stage: 'error', error } : null);
  };
  const begin = async () => {
    const mine = run.current += 1;
    setFlow({ stage: 'loading' });
    try {
      const next = await api.recallSession();
      if (next?.success === false || !Array.isArray(next?.turns)) throw new Error(next?.error || FAILED);
      if (!next.turns.length) throw new Error('There are no answers to practise yet.');
      const cardIds = next.turns.map(turn => turn.cardId);
      // Every answer is made ready now, so the call itself does not wait for it; only the ones to go over are waited for.
      const items = next.turns.map(turn => api.recallItem({ cardId: turn.cardId }));
      for (const item of items) item.catch(() => {});
      const steps = [];
      for (const [index, turn] of next.turns.entries()) {
        if (!turn.prepare) continue;
        const item = await items[index];
        if (item?.success === false || !Array.isArray(item?.parts)) throw new Error(item?.error || FAILED);
        steps.push({ item, prepare: turn.prepare });
      }
      if (mine !== run.current) return;
      setSession(next);
      if (steps.length) setFlow({ stage: 'prepare', steps, at: 0, cardIds });
      else await start(cardIds);
    } catch (failure) { if (mine === run.current) setFlow({ stage: 'error', error: failure?.message || FAILED }); }
  };

  if (available && !session && loadError) return <p role="alert" className="text-xs text-amber-200">Practise from memory: {loadError}</p>;
  if (!available || !session?.total) return null;
  const step = flow?.stage === 'prepare' ? flow.steps[flow.at] : null;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
    <button ref={trigger} type="button" className={`${primary} flex items-center gap-1.5`} disabled={disabled || flow !== null} onClick={() => { void begin(); }}><Mic size={14} aria-hidden="true" />Practise from memory</button>
    <p data-testid="recall-line" className="text-xs tabular-nums text-white/60">{recallLine(session)}</p>
    {session.lastCallId && <button type="button" className="text-xs text-white/55 underline-offset-2 hover:text-white hover:underline focus-visible:outline-2 focus-visible:outline-violet-300" onClick={async () => {
      try { const reply = await api.openPracticeReplay({ nodeId: RECALL_NODE_ID, callId: session.lastCallId }); if (reply?.success === false) setFlow({ stage: 'error', error: reply.error }); }
      catch { setFlow({ stage: 'error', error: 'That feedback could not be opened.' }); }
    }}>Last feedback</button>}
    {flow && <ConfirmDialog label="Practise from memory" wide={!!step} onClose={close}>
      {step
        ? <PrepareStep key={step.item.cardId} item={step.item} prepare={step.prepare} position={flow.at} count={flow.steps.length} onNext={() => { if (flow.at + 1 < flow.steps.length) setFlow({ ...flow, at: flow.at + 1 }); else void start(flow.cardIds); }} />
        : flow.stage === 'error'
          ? <><p role="alert" className="text-sm text-amber-200">{flow.error}</p><div className="flex justify-end"><button type="button" autoFocus className={buttonClass} onClick={close}>Close</button></div></>
          : <><p role="status" className="text-sm text-violet-100">{flow.stage === 'starting' ? 'Your interview is opening in its own window…' : 'Getting your questions ready…'}</p><div className="flex justify-end"><button type="button" autoFocus className={buttonClass} onClick={close}>{flow.stage === 'starting' ? 'Hide' : 'Cancel'}</button></div></>}
    </ConfirmDialog>}
  </div>;
}
