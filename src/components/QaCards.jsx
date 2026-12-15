import React, { useState } from 'react';
import { InterviewQaBadges } from './InterviewQaBadges';
import { AnswerEditor } from './AnswerEditor';
import { AnswerText } from './AnswerText';

export const inputClass = 'mt-1 w-full rounded-md border border-white/15 bg-[#0f0e14] px-2 py-1.5 text-xs text-white';
export const buttonClass = 'rounded-md border border-white/15 px-2 py-1 text-xs hover:bg-blue-500/10 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-blue-400';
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

/** One part of a card (key points, full answer or a written answer) with a single Hide/Show button for recall practice. */
function RecallSection({ title, name, hidden, onToggle, text }) {
  return <section className="space-y-1" aria-label={title || 'Answer'}>
    <div className="flex items-center justify-between gap-2">
      {title ? <h4 className="text-xs font-medium text-white/65">{title}</h4> : <span />}
      <button type="button" className="shrink-0 rounded px-1 text-xs text-violet-200 underline underline-offset-2 hover:text-white focus-visible:outline-2 focus-visible:outline-violet-300" aria-label={`${hidden ? 'Show' : 'Hide'} ${name}`} aria-expanded={!hidden} onClick={onToggle}>{hidden ? 'Show' : 'Hide'}</button>
    </div>
    {hidden ? <p className="text-sm text-white/45">Hidden</p> : <AnswerText text={text} />}
  </section>;
}

export function QaCard({ card, scope, company, links, mutate, busy, readOnly, alwaysOpen = false, onDeleted, recallHiddenParts, onRecallChange }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const answer = typeof card.answer === 'string' ? card.answer : '';
  const [localRecall, setLocalRecall] = useState({ answer, hiddenParts: [] });
  const cues = typeof card.cues === 'string' ? card.cues : '';
  const controlledRecall = Array.isArray(recallHiddenParts);
  const hiddenParts = controlledRecall ? recallHiddenParts : localRecall.answer === answer ? localRecall.hiddenParts : [];
  const updateRecall = next => {
    if (typeof onRecallChange === 'function') onRecallChange(next);
    else setLocalRecall({ answer, hiddenParts: next });
  };
  const recall = (part, name, title, text) => <RecallSection title={title} name={name} text={text} hidden={hiddenParts.includes(part)}
    onToggle={() => updateRecall(hiddenParts.includes(part) ? hiddenParts.filter(item => item !== part) : [...hiddenParts, part])} />;
  const [making, setMaking] = useState(false);
  const makeKeyPoints = async () => {
    setError(''); setMaking(true);
    try { await mutate('keyPoints', scope, card); }
    catch (failure) { setError(failure?.message || 'Could not make key points. Try again.'); }
    finally { setMaking(false); }
  };
  const [rewriting, setRewriting] = useState(false);
  const [steer, setSteer] = useState('');
  const rewrite = async operation => {
    setError(''); setRewriting(operation === 'rewrite');
    try {
      const steerText = operation === 'rewrite' ? steer.trim() : '';
      if (steerText) await mutate(operation, scope, card, { steer: steerText });
      else await mutate(operation, scope, card);
      if (operation === 'rewrite') setSteer('');
    }
    catch (failure) { setError(failure?.message || 'Could not change this answer. Try again.'); }
    finally { setRewriting(false); }
  };
  const remove = async () => {
    setError('');
    try { await mutate('delete', scope, card); setConfirmDelete(false); onDeleted?.(card); }
    catch (failure) { setError(failure?.message || 'Could not delete this card. Try again.'); }
  };
  return <article className="rounded-lg border border-white/15" aria-label={card.question}>
    {alwaysOpen
      ? <div className="flex items-start gap-2 p-3"><h3 className="min-w-0 flex-1 text-sm font-semibold">{card.question}</h3><PractisedCount count={card.practiced} /></div>
      : <button type="button" className="flex w-full items-start gap-2 p-2 text-left hover:bg-white/5" aria-expanded={open || editing} onClick={() => setOpen(value => !value)}>
        <span className="min-w-0 flex-1 text-xs font-medium">{card.question}{(card.status === 'needs-prep' || card.status === 'empty') && <span className="ml-1 text-amber-500">· no answer yet</span>}{card.gap && <span className="ml-1 text-sky-200">· honest gap</span>}</span>
        <PractisedCount count={card.practiced} />
      </button>}
    {(open || editing || alwaysOpen) && <div className="space-y-2 border-t border-white/10 p-3">
    {editing ? <CardForm card={card} scope={scope} busy={busy || readOnly} onCancel={() => setEditing(false)} onSave={async draft => { await mutate('save', scope, draft); setEditing(false); }} /> : <>
      <InterviewQaBadges card={card} details />
      {(card.status === 'needs-prep' || card.status === 'empty') && <p className="text-xs text-amber-500">{scope === 'foundation' ? 'No prepared answer yet. Write your own answer here.' : 'No prepared answer yet. Write your own answer, or Prepare to fill empty answers.'}</p>}
      {card.gap && <p className="text-xs text-sky-200">Your career data does not show this, so this answer says so plainly, then gives the closest thing you have done. Its key points add reminders on how to carry on. If you have done it, edit the card with your real answer.</p>}
      {answer.trim() && (cues.trim()
        ? <div className="space-y-3">
          {recall('cues', 'key points', 'Key points', cues)}
          {recall('answer', 'full answer', 'Full answer', answer)}
        </div>
        : recall('answer', 'answer', '', answer))}
      <div className="space-y-2 border-t border-white/10 pt-2">
        {answer.trim() && cues.trim() && card.keyPointsStale === true && <p className="text-xs text-amber-500">The answer changed after these key points were made.</p>}
        <div className="flex gap-2">
          <input type="text" className="min-w-0 flex-1 rounded-md border border-white/15 bg-[#0f0e14] px-2 py-1 text-xs text-white focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-40" aria-label="Steer the regenerated answer (optional)" value={steer} disabled={busy || readOnly} onChange={event => setSteer(event.target.value)} placeholder="Prompt" />
          <button type="button" className={`${buttonClass} shrink-0`} disabled={busy || readOnly} title="Writes a new answer for this question only." onClick={() => { void rewrite('rewrite'); }}>{rewriting ? 'Regenerating…' : 'Regenerate answer'}</button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={buttonClass} disabled={busy || readOnly} onClick={() => { setEditing(true); setError(''); }}>Edit</button>
          {answer.trim() && <button type="button" className={buttonClass} disabled={busy || readOnly || making} title={cues.trim() ? 'Writes new key points only; the answer is not changed.' : undefined} onClick={() => { void makeKeyPoints(); }}>{making ? 'Making key points…' : !cues.trim() ? 'Make key points' : card.keyPointsStale === true ? 'Update key points' : 'Regenerate key points'}</button>}
          {card.canRestore && <button type="button" className={buttonClass} disabled={busy || readOnly} onClick={() => { void rewrite('restore'); }}>Restore previous answer</button>}
          <button type="button" className="ml-auto rounded-md px-2 py-1 text-xs text-red-300 hover:bg-red-500/15 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-red-300" disabled={busy || readOnly} onClick={() => setConfirmDelete(true)}>Delete</button>
        </div>
      </div>
    </>}
    {links?.length > 0 && <ul className="space-y-1 border-t border-white/15 pt-2 text-xs text-white/60">{links.map((link, index) => <li key={index}>Also asked at {company || 'this company'}: “{link.question}”{(/^https?:\/\//i.test(link.sourceUrl || '')) && <> — <a className="underline" href={link.sourceUrl} target="_blank" rel="noreferrer">source</a></>}</li>)}</ul>}
    {confirmDelete && <div role="group" aria-label="Confirm card deletion" className="space-y-2 rounded-md border border-amber-500/40 p-2 text-xs">
      <p>Delete “{card.question}”?{scope === 'foundation' ? ' This applies to every interview.' : ''}</p>
      <div className="flex gap-2"><button type="button" className={buttonClass} disabled={busy || readOnly} onClick={() => { void remove(); }}>Confirm delete</button><button type="button" className={buttonClass} disabled={busy} onClick={() => setConfirmDelete(false)}>Keep card</button></div>
    </div>}
    {error && <p role="alert" className="text-xs text-amber-500">{error}</p>}
    </div>}
  </article>;
}
