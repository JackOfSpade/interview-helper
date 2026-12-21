import React, { useCallback, useEffect, useRef, useState } from 'react';
import { InterviewQaBadges } from './InterviewQaBadges';
import { AnswerEditor } from './AnswerEditor';
import { continueList } from './answerFormat';

const AUTO_SAVE_DELAY_MS = 500;

export const inputClass = 'mt-1 w-full rounded-md border border-white/15 bg-[#0f0e14] px-2 py-1.5 text-xs text-white';
export const buttonClass = 'rounded-md border border-white/15 px-2 py-1 text-xs hover:bg-blue-500/10 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-blue-400';
// What the store keeps of typed text, so a save coming back never rewrites what is still being typed.
const savedAnswer = value => value.trim();
const savedCues = value => value.split(/\r?\n/u).map(line => line.replace(/^\s*(?:[-•*]\s*)+/u, '').trim()).filter(Boolean).join('\n');
const shownCues = value => value.replace(/^- /gmu, '• ');

/** The key points, editable in place and as tall as their text. Enter starts the next point. */
function KeyPointsField({ value, onChange, onBlur, disabled }) {
  const onKeyDown = event => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const el = event.currentTarget;
    if (el.selectionStart !== el.selectionEnd) return;
    const result = continueList(el.value, el.selectionStart);
    if (!result) return;
    event.preventDefault();
    el.value = result.value;
    el.setSelectionRange(result.selectionStart, result.selectionEnd);
    onChange(result.value);
  };
  return <textarea aria-label="Key points" className={`${inputClass} field-sizing-content min-h-12 resize-none`} value={value} disabled={disabled} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown} onBlur={onBlur} />;
}

/** How many practice calls asked this question or topic. */
export function PractisedCount({ count }) {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return <span data-practised={n} title={n ? `Asked in ${n} practice call${n === 1 ? '' : 's'}` : 'Not asked in a practice call yet'} className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${n ? 'bg-emerald-500/20 text-emerald-100' : 'bg-white/10 text-white/50'}`}>Practised ×{n}</span>;
}
/** A Clear all button and the popup that asks before it empties a tab. `onClear` rejects with the reason when it fails. */
export function ClearAll({ label, count, consequence, onClear, disabled, open, onClosed }) {
  // Given `open`, the caller owns the dialog and draws no button of its own (a menu item opens it).
  const controlled = open !== undefined;
  const [askingLocal, setAskingLocal] = useState(false);
  const asking = controlled ? !!open : askingLocal;
  const setAsking = value => { if (controlled) { if (!value) onClosed?.(); } else setAskingLocal(value); };
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!working) { setAsking(false); setError(''); } };
  const confirm = async () => {
    setWorking(true); setError('');
    try { await onClear(); setAsking(false); }
    catch (failure) { setError(failure?.message || 'Could not clear this tab. Try again.'); }
    finally { setWorking(false); }
  };
  return <>
    {!controlled && <button type="button" className={buttonClass} disabled={disabled || !count} onClick={() => setAsking(true)}>Clear all</button>}
    {asking && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={event => { if (event.target === event.currentTarget) close(); }} onKeyDown={event => { if (event.key === 'Escape') close(); }}>
      <div role="alertdialog" aria-modal="true" aria-label={`Clear all ${label}`} className="w-full max-w-sm space-y-3 rounded-lg border border-white/15 bg-[#1b1924] p-4 text-xs shadow-2xl">
        <p className="text-sm font-semibold">Clear all {label}?</p>
        <p className="text-white/70">This deletes {count === 1 ? 'the 1 item' : `all ${count} items`} in this tab. You can undo this while the tab stays empty. {consequence}</p>
        {error && <p role="alert" className="text-amber-500">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" autoFocus className={buttonClass} disabled={working} onClick={close}>Cancel</button>
          <button type="button" className="rounded-md border border-red-400/40 bg-red-500/25 px-2 py-1 text-xs text-red-50 hover:bg-red-500/35 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-red-300" disabled={working} onClick={() => { void confirm(); }}>{working ? 'Clearing…' : 'Clear all'}</button>
        </div>
      </div>
    </div>}
  </>;
}

/** Offered in place of an emptied list. `onUndo` rejects with the reason when it fails. */
export function UndoClear({ count, noun = 'card', onUndo, disabled }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  if (!count) return null;
  const undo = async () => {
    setWorking(true); setError('');
    try { await onUndo(); }
    catch (failure) { setError(failure?.message || 'Could not undo. Try again.'); }
    finally { setWorking(false); }
  };
  return <div className="flex flex-wrap items-center gap-2 text-xs text-white/70">
    <span>Cleared {count} {noun}{count === 1 ? '' : 's'}.</span>
    <button type="button" className={buttonClass} disabled={disabled || working} onClick={() => { void undo(); }}>Undo clear</button>
    {error && <p role="alert" className="text-amber-500">{error}</p>}
  </div>;
}

export function CardForm({ card, scope, onSave, onCancel, busy }) {
  const [draft, setDraft] = useState(() => ({ ...card, answer: card.answer || '' }));
  const [error, setError] = useState('');
  const field = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
  const hasKeyPoints = typeof card.cues === 'string' && card.cues.trim() !== '';
  const save = async event => {
    event.preventDefault();
    if (!draft.question.trim()) { setError('Write a question before saving.'); return; }
    setError('');
    try {
      const { keyPoints, ...rest } = draft;
      await onSave({ ...rest, ...(hasKeyPoints ? { keyPoints: keyPoints ?? card.cues } : {}), scope, author: 'user' });
    }
    catch (failure) { setError(failure?.message || 'Could not save this answer. Your text is still here; try again.'); }
  };
  return <form onSubmit={save} className="space-y-3 rounded-lg border border-blue-400/40 p-3" aria-label={card.id ? `Edit ${card.question}` : `Add ${scope} card`} aria-busy={busy}>
    {scope === 'foundation' && <p className="text-xs text-amber-500">General edits apply to every interview.</p>}
    <fieldset disabled={busy} className="space-y-3">
      <label className="block text-xs">Question<input autoFocus className={inputClass} value={draft.question} onChange={event => field('question', event.target.value)} /></label>
      <AnswerEditor value={draft.answer || ''} onChange={text => field('answer', text)} inputClass={inputClass} />
      {hasKeyPoints && <label className="block text-xs">Key points<textarea className={inputClass} rows={5} value={draft.keyPoints ?? card.cues} onChange={event => field('keyPoints', event.target.value)} /><span className="text-white/50">One point per line. Emptying this removes the key points.</span></label>}
      {error && <p role="alert" className="text-xs text-amber-500">{error}</p>}
      <div className="flex gap-2"><button type="submit" className={buttonClass}>Save</button><button type="button" className={buttonClass} onClick={onCancel}>Cancel</button></div>
    </fieldset>
  </form>;
}

export function QaCard({ card, scope, company, links, mutate, busy, readOnly, alwaysOpen = false, onDeleted, recallHiddenParts, onRecallChange }) {
  const [open, setOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const answer = typeof card.answer === 'string' ? card.answer : '';
  const cues = typeof card.cues === 'string' ? card.cues : '';
  const [draft, setDraft] = useState(answer);
  const [keyPointsDraft, setKeyPointsDraft] = useState(() => shownCues(cues));
  const [saveStatus, setSaveStatus] = useState('');
  const [localRecall, setLocalRecall] = useState([]);
  const controlledRecall = Array.isArray(recallHiddenParts);
  const hiddenParts = controlledRecall ? recallHiddenParts : localRecall;
  const updateRecall = next => {
    if (typeof onRecallChange === 'function') onRecallChange(next);
    else setLocalRecall(next);
  };
  const mountedRef = useRef(true);
  const cardRef = useRef(card);
  const scopeRef = useRef(scope);
  const mutateRef = useRef(mutate);
  const readOnlyRef = useRef(readOnly);
  const draftRef = useRef(answer);
  const keyPointsDraftRef = useRef(shownCues(cues));
  const lastPropAnswerRef = useRef(answer);
  const lastPropCuesRef = useRef(cues);
  const lastSavedByUsRef = useRef(null);
  const lastSavedCuesByUsRef = useRef(null);
  const justRewroteRef = useRef(false);
  const justMadeKeyPointsRef = useRef(false);
  const timerRef = useRef(null);
  const inFlightSaveRef = useRef(null);
  const flushSaveRef = useRef(null);

  useEffect(() => {
    cardRef.current = card;
    scopeRef.current = scope;
    mutateRef.current = mutate;
    readOnlyRef.current = readOnly;
  });

  useEffect(() => {
    if (answer === lastPropAnswerRef.current) return;
    const fromRewrite = justRewroteRef.current;
    const isEcho = !fromRewrite && lastSavedByUsRef.current !== null && savedAnswer(answer) === savedAnswer(lastSavedByUsRef.current);
    lastPropAnswerRef.current = answer;
    lastSavedByUsRef.current = null;
    const same = savedAnswer(draftRef.current) === savedAnswer(answer);
    if (!fromRewrite && (isEcho || same)) {
      if (same) setSaveStatus('saved');
      return;
    }
    clearTimeout(timerRef.current);
    timerRef.current = null;
    draftRef.current = answer;
    setDraft(answer);
    justRewroteRef.current = false;
    setSaveStatus(fromRewrite ? 'saved' : '');
  }, [answer]);

  useEffect(() => {
    if (cues === lastPropCuesRef.current) return;
    const fromMake = justMadeKeyPointsRef.current;
    const isEcho = !fromMake && lastSavedCuesByUsRef.current !== null && savedCues(cues) === savedCues(lastSavedCuesByUsRef.current);
    lastPropCuesRef.current = cues;
    lastSavedCuesByUsRef.current = null;
    const same = savedCues(keyPointsDraftRef.current) === savedCues(cues);
    if (!fromMake && (isEcho || same)) {
      if (same) setSaveStatus('saved');
      return;
    }
    clearTimeout(timerRef.current);
    timerRef.current = null;
    keyPointsDraftRef.current = shownCues(cues);
    setKeyPointsDraft(shownCues(cues));
    justMadeKeyPointsRef.current = false;
    setSaveStatus(fromMake ? 'saved' : '');
  }, [cues]);

  const flushSave = useCallback(async () => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (inFlightSaveRef.current) {
      try { await inFlightSaveRef.current; } catch { /* handled by original call */ }
    }
    if (readOnlyRef.current) return true;
    const textToSave = draftRef.current;
    const cuesToSave = keyPointsDraftRef.current;
    const answerDirty = savedAnswer(textToSave) !== savedAnswer(lastPropAnswerRef.current);
    const cuesDirty = savedCues(cuesToSave) !== savedCues(lastPropCuesRef.current);
    if (!answerDirty && !cuesDirty) {
      if (mountedRef.current) setSaveStatus(previous => (previous === 'unsaved' ? 'saved' : previous));
      return true;
    }
    if (answerDirty) lastSavedByUsRef.current = textToSave;
    if (cuesDirty) lastSavedCuesByUsRef.current = cuesToSave;
    if (mountedRef.current) { setSaveStatus('saving'); setError(''); }
    const { keyPoints: _ignored, ...rest } = cardRef.current;
    const payload = { ...rest, answer: textToSave, ...(cuesDirty ? { keyPoints: cuesToSave } : {}), scope: scopeRef.current, author: 'user' };
    const promise = mutateRef.current('save', scopeRef.current, payload);
    inFlightSaveRef.current = promise;
    try {
      await promise;
      if (answerDirty) lastPropAnswerRef.current = textToSave;
      if (cuesDirty) lastPropCuesRef.current = cuesToSave;
      if (mountedRef.current) setSaveStatus('saved');
      if ((savedAnswer(draftRef.current) !== savedAnswer(textToSave) || savedCues(keyPointsDraftRef.current) !== savedCues(cuesToSave)) && mountedRef.current) {
        setSaveStatus('unsaved');
        timerRef.current = setTimeout(() => { void flushSaveRef.current?.(); }, AUTO_SAVE_DELAY_MS);
      }
      return true;
    } catch (failure) {
      if (answerDirty) lastSavedByUsRef.current = null;
      if (cuesDirty) lastSavedCuesByUsRef.current = null;
      if (mountedRef.current) {
        setSaveStatus('failed');
        setError(failure?.message || 'Could not save this answer. Your text is still here; try again.');
      }
      return false;
    } finally {
      if (inFlightSaveRef.current === promise) inFlightSaveRef.current = null;
    }
  }, []);

  const scheduleSave = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { void flushSaveRef.current?.(); }, AUTO_SAVE_DELAY_MS);
  }, []);

  useEffect(() => { flushSaveRef.current = flushSave; }, [flushSave]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
      timerRef.current = null;
      const answerDirty = savedAnswer(draftRef.current) !== savedAnswer(lastPropAnswerRef.current);
      const cuesDirty = savedCues(keyPointsDraftRef.current) !== savedCues(lastPropCuesRef.current);
      if (!readOnlyRef.current && (answerDirty || cuesDirty) && !inFlightSaveRef.current) {
        const { keyPoints: _ignored, ...rest } = cardRef.current;
        const payload = { ...rest, answer: draftRef.current, ...(cuesDirty ? { keyPoints: keyPointsDraftRef.current } : {}), scope: scopeRef.current, author: 'user' };
        void Promise.resolve(mutateRef.current('save', scopeRef.current, payload)).catch(() => {});
      }
    };
  }, []);

  const onAnswerChange = nextText => {
    draftRef.current = nextText;
    setDraft(nextText);
    setError('');
    setSaveStatus('unsaved');
    scheduleSave();
  };

  const onKeyPointsChange = nextText => {
    keyPointsDraftRef.current = nextText;
    setKeyPointsDraft(nextText);
    setError('');
    setSaveStatus('unsaved');
    scheduleSave();
  };

  const [making, setMaking] = useState(false);
  const makeKeyPoints = async () => {
    const ok = await flushSave();
    if (!ok) return;
    setError(''); setMaking(true);
    justMadeKeyPointsRef.current = true;
    try {
      await mutate('keyPoints', scope, cardRef.current);
      if (mountedRef.current) setSaveStatus('saved');
    }
    catch (failure) { justMadeKeyPointsRef.current = false; setError(failure?.message || 'Could not make key points. Try again.'); }
    finally { setMaking(false); }
  };
  const [rewriting, setRewriting] = useState(false);
  const rewrite = async () => {
    await flushSave();
    setError(''); setRewriting(true);
    justRewroteRef.current = true;
    try {
      await mutate('rewrite', scope, cardRef.current);
      if (mountedRef.current) setSaveStatus('saved');
    }
    catch (failure) { justRewroteRef.current = false; setError(failure?.message || 'Could not change this answer. Try again.'); }
    finally { setRewriting(false); }
  };
  const remove = async () => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (inFlightSaveRef.current) {
      try { await inFlightSaveRef.current; } catch { /* proceed with delete */ }
    }
    setError('');
    try { await mutate('delete', scope, cardRef.current); setConfirmDelete(false); onDeleted?.(cardRef.current); }
    catch (failure) { setError(failure?.message || 'Could not delete this card. Try again.'); }
  };

  const hasAnswer = draft.trim() !== '';
  const hasCues = cues.trim() !== '';
  // Emptied key points keep their box, so they can be typed again.
  const [hadCues, setHadCues] = useState(hasCues);
  if (hasCues && !hadCues) setHadCues(true);
  const showCues = hasCues || hadCues;
  const answerHidden = hasAnswer && hiddenParts.includes('answer');
  const cuesHidden = showCues && hiddenParts.includes('cues');
  const togglePart = part => updateRecall(hiddenParts.includes(part) ? hiddenParts.filter(item => item !== part) : [...hiddenParts, part]);
  const recallCues = <section className="space-y-1" aria-label="Key points">
    <div className="flex items-center justify-between gap-2">
      <h4 className="text-xs font-medium text-white/65">Key points</h4>
      <button type="button" className="shrink-0 rounded px-1 text-xs text-violet-200 underline underline-offset-2 hover:text-white focus-visible:outline-2 focus-visible:outline-violet-300" aria-label={`${cuesHidden ? 'Show' : 'Hide'} key points`} aria-expanded={!cuesHidden} onClick={() => togglePart('cues')}>{cuesHidden ? 'Show' : 'Hide'}</button>
    </div>
    {cuesHidden ? <p className="text-sm text-white/45">Hidden</p> : <KeyPointsField value={keyPointsDraft} onChange={onKeyPointsChange} onBlur={() => { void flushSave(); }} disabled={readOnly || rewriting || making} />}
  </section>;
  const editableAnswer = <section className="space-y-1" aria-label={showCues ? 'Full answer' : 'Answer'}>
    <div className="flex items-center justify-between gap-2">
      {showCues ? <h4 className="text-xs font-medium text-white/65">Full answer</h4> : <span />}
      {hasAnswer && <button type="button" className="shrink-0 rounded px-1 text-xs text-violet-200 underline underline-offset-2 hover:text-white focus-visible:outline-2 focus-visible:outline-violet-300" aria-label={`${answerHidden ? 'Show' : 'Hide'} ${showCues ? 'full answer' : 'answer'}`} aria-expanded={!answerHidden} onClick={() => togglePart('answer')}>{answerHidden ? 'Show' : 'Hide'}</button>}
    </div>
    {answerHidden
      ? <p className="text-sm text-white/45">Hidden</p>
      : <AnswerEditor value={draft} onChange={onAnswerChange} onBlur={() => { void flushSave(); }} disabled={readOnly || rewriting} label={showCues ? '' : 'Answer'} inputClass={inputClass} />}
  </section>;

  return <article className="rounded-lg border border-white/15" aria-label={card.question}>
    {alwaysOpen
      ? <div className="flex items-start gap-2 p-3"><h3 className="min-w-0 flex-1 text-sm font-semibold">{card.question}</h3><PractisedCount count={card.practiced} /></div>
      : <button type="button" className="flex w-full items-start gap-2 p-2 text-left hover:bg-white/5" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span className="min-w-0 flex-1 text-xs font-medium">{card.question}{(card.status === 'needs-prep' || card.status === 'empty') && <span className="ml-1 text-amber-500">· no answer yet</span>}{card.gap && <span className="ml-1 text-sky-200">· honest gap</span>}</span>
        <PractisedCount count={card.practiced} />
      </button>}
    {(open || alwaysOpen) && <div className="space-y-2 border-t border-white/10 p-3">
      <InterviewQaBadges card={card} details />
      {(card.status === 'needs-prep' || card.status === 'empty') && !hasAnswer && <p className="text-xs text-amber-500">{scope === 'foundation' ? 'No prepared answer yet. Write your own answer here.' : 'No prepared answer yet. Write your own answer, or Prepare to fill empty answers.'}</p>}
      {card.gap && <p className="text-xs text-sky-200">Your career data does not show this, so this answer says so plainly, then gives the closest thing you have done. Its key points add reminders on how to carry on. If you have done it, edit the card with your real answer.</p>}
      {showCues
        ? <div className="space-y-3">{recallCues}{editableAnswer}</div>
        : editableAnswer}
      <div className="sticky bottom-0 z-10 space-y-2 border-t border-white/10 bg-[#111018] py-2">
        {hasAnswer && hasCues && card.keyPointsStale === true && <p className="text-xs text-amber-500">The answer changed after these key points were made.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={`${buttonClass} shrink-0`} disabled={busy || readOnly} title={hasAnswer ? 'Writes a new answer for this question only.' : 'Writes an answer for this question only.'} onClick={() => { void rewrite(); }}>{hasAnswer ? (rewriting ? 'Regenerating…' : 'Regenerate answer') : (rewriting ? 'Writing…' : 'Write answer')}</button>
          {hasAnswer && <button type="button" className={buttonClass} disabled={busy || readOnly || making} title={hasCues ? 'Writes new key points only; the answer is not changed.' : undefined} onClick={() => { void makeKeyPoints(); }}>{making ? 'Making key points…' : !hasCues ? 'Make key points' : card.keyPointsStale === true ? 'Update key points' : 'Regenerate key points'}</button>}
          {(saveStatus === 'unsaved' || saveStatus === 'saving') && <span role="status" className="text-xs text-white/70">Saving…</span>}
          {saveStatus === 'saved' && <span role="status" className="text-xs text-emerald-300">✓ Saved</span>}
          {saveStatus === 'failed' && <span className="text-xs text-amber-500">Not saved</span>}
          <button type="button" className="ml-auto rounded-md px-2 py-1 text-xs text-red-300 hover:bg-red-500/15 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-red-300" disabled={busy || readOnly} onClick={() => setConfirmDelete(true)}>Delete</button>
        </div>
      </div>
      {links?.length > 0 && <ul className="space-y-1 border-t border-white/15 pt-2 text-xs text-white/60">{links.map((link, index) => <li key={index}>Also asked at {company || 'this company'}: “{link.question}”{(/^https?:\/\//i.test(link.sourceUrl || '')) && <> — <a className="underline" href={link.sourceUrl} target="_blank" rel="noreferrer">source</a></>}</li>)}</ul>}
      {confirmDelete && <div role="group" aria-label="Confirm card deletion" className="space-y-2 rounded-md border border-amber-500/40 p-2 text-xs">
        <p>Delete “{card.question}”?{scope === 'foundation' ? ' This applies to every interview.' : ''}</p>
        <div className="flex gap-2"><button type="button" className={buttonClass} disabled={busy || readOnly} onClick={() => { void remove(); }}>Confirm delete</button><button type="button" className={buttonClass} disabled={busy} onClick={() => setConfirmDelete(false)}>Keep card</button></div>
      </div>}
      {error && <p role="alert" className="text-xs text-amber-500">{error}</p>}
    </div>}
  </article>;
}
