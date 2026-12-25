import React, { useEffect, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import { ConfirmDialog, buttonClass } from '../components/QaCards';

const FAILED = 'The interview could not start. Try again.';
const LABEL = 'Start rehearsal';
const primary = 'rounded-md border border-violet-300/40 bg-violet-500/25 px-3 py-1.5 text-sm text-violet-50 hover:bg-violet-500/35 focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-50';

/** Starts a rehearsal of the picked questions: the answers are made ready, then the call opens in its own window. */
export function RehearsalStart({ nodeId, cardIds, onStarted }) {
  // null, or { stage: 'loading' | 'starting' | 'error', error }
  const [flow, setFlow] = useState(null);
  const run = useRef(0);
  const trigger = useRef(null);
  const wasOpen = useRef(false);
  const api = window.electronAPI;

  useEffect(() => {
    if (!flow && wasOpen.current) trigger.current?.focus();
    wasOpen.current = !!flow;
  }, [flow]);

  const close = () => { run.current += 1; setFlow(null); };
  const start = async (ordered) => {
    const mine = run.current;
    setFlow({ stage: 'starting' });
    let error = '';
    try {
      const state = await api.startRecallCall({ nodeId, cardIds: ordered });
      if (state?.success === false || state?.phase === 'error') error = state.error?.message || (typeof state.error === 'string' ? state.error : FAILED);
    } catch (failure) { error = failure?.message || FAILED; }
    if (mine === run.current) setFlow(error ? { stage: 'error', error } : null);
    onStarted?.();
  };
  const begin = async () => {
    const mine = run.current += 1;
    setFlow({ stage: 'loading' });
    try {
      const next = await api.recallTurns({ cardIds });
      if (!Array.isArray(next?.turns) || !next.turns.length) throw new Error(next?.error || FAILED);
      const ordered = next.turns.map(turn => turn.cardId);
      // A new answer is made ready first, which can take a while: here it can still be cancelled, once the call is starting it cannot.
      const items = await Promise.all(ordered.map(cardId => api.recallItem({ cardId })));
      const failed = items.find(item => item.success === false);
      if (failed) throw new Error(failed.error || FAILED);
      if (mine === run.current) await start(ordered);
    } catch (failure) { if (mine === run.current) setFlow({ stage: 'error', error: failure?.message || FAILED }); }
  };

  return <>
    <button ref={trigger} type="button" className={`${primary} flex items-center gap-1.5`} disabled={flow !== null} onClick={() => { void begin(); }}><Mic size={14} aria-hidden="true" />{LABEL}</button>
    {flow && <ConfirmDialog label={LABEL} onClose={close}>
      {flow.stage === 'error'
        ? <><p role="alert" className="text-sm text-amber-200">{flow.error}</p><div className="flex justify-end"><button type="button" autoFocus className={buttonClass} onClick={close}>Close</button></div></>
        : <><p role="status" className="text-sm text-violet-100">{flow.stage === 'starting' ? 'Your interview is opening in its own window…' : 'Getting your questions ready…'}</p><div className="flex justify-end"><button type="button" autoFocus className={buttonClass} onClick={close}>{flow.stage === 'starting' ? 'Hide' : 'Cancel'}</button></div></>}
    </ConfirmDialog>}
  </>;
}
