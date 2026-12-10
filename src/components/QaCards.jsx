import React, { useRef, useState } from 'react';
import { InterviewQaBadges } from './InterviewQaBadges';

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
        <p className="text-white/70">This deletes {count === 1 ? 'the 1 item' : `all ${count} items`} in this tab and cannot be undone. {consequence}</p>
        {error && <p role="alert" className="text-amber-500">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" autoFocus className={buttonClass} disabled={working} onClick={close}>Cancel</button>
          <button type="button" className="rounded-md border border-red-400/40 bg-red-500/25 px-2 py-1 text-xs text-red-50 hover:bg-red-500/35 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-red-300" disabled={working} onClick={() => { void confirm(); }}>{working ? 'Clearing…' : 'Clear all'}</button>
        </div>
      </div>
    </div>}
  </>;
}

export function CardForm({ card, scope, onSave, onCancel, busy }) {
  const [draft, setDraft] = useState(() => ({ ...card, variants: [...(card.variants || [])], bullets: (card.bullets || []).map(item => ({ ...item })), extensions: (card.extensions || []).map(item => ({ ...item })), approach: (card.approach || []).map(item => ({ ...item })) }));
  const [error, setError] = useState('');
  const nextExtension = useRef(0);
  const field = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
  const save = async event => {
    event.preventDefault();
    if (!draft.question.trim()) { setError('Write a question before saving.'); return; }
    setError('');
    try { await onSave({ ...draft, scope, author: 'user' }); }
    catch (failure) { setError(failure?.message || 'Could not save this answer. Your text is still here; try again.'); }
  };
  return <form onSubmit={save} className="space-y-3 rounded-lg border border-blue-400/40 p-3" aria-label={card.id ? `Edit ${card.question}` : `Add ${scope} card`} aria-busy={busy}>
    {scope === 'foundation' && <p className="text-xs text-amber-500">General edits apply to every interview.</p>}
    <fieldset disabled={busy} className="space-y-3">
      <label className="block text-xs">Question<input autoFocus className={inputClass} value={draft.question} onChange={event => field('question', event.target.value)} /></label>
      <label className="block text-xs">Variants (one per line)<textarea className={inputClass} rows={2} value={draft.variants.join('\n')} onChange={event => field('variants', event.target.value.split('\n'))} /></label>
      <label className="block text-xs">Headline<textarea className={inputClass} rows={2} value={draft.headline || ''} onChange={event => field('headline', event.target.value)} /></label>
      <fieldset className="space-y-2"><legend className="text-xs font-medium">Recall bullets</legend>
        {draft.bullets.map((bullet, index) => <div key={index} className="flex items-start gap-2">
          <label className="min-w-0 flex-1 text-xs">Bullet {index + 1}<textarea className={inputClass} rows={2} value={bullet.text} onChange={event => field('bullets', draft.bullets.map((item, i) => i === index ? { ...item, text: event.target.value } : item))} /></label>
          <button type="button" className={buttonClass} aria-label={`Remove bullet ${index + 1}`} onClick={() => field('bullets', draft.bullets.filter((_, i) => i !== index))}>Remove</button>
        </div>)}
        <button type="button" className={buttonClass} onClick={() => field('bullets', [...draft.bullets, { text: '' }])}>Add bullet</button>
      </fieldset>
      <label className="block text-xs">Example<textarea className={inputClass} rows={3} value={draft.example || ''} onChange={event => field('example', event.target.value)} /></label>
      <fieldset className="space-y-2"><legend className="text-xs font-medium">Extension points (optional)</legend>
        {draft.extensions.map((extension, index) => <div key={extension.id || index} className="flex items-start gap-2">
          <label className="min-w-0 flex-1 text-xs">Extension {index + 1}<textarea className={inputClass} rows={2} value={extension.text} onChange={event => field('extensions', draft.extensions.map((item, i) => i === index ? { ...item, text: event.target.value } : item))} /></label>
          <button type="button" className={buttonClass} aria-label={`Remove extension ${index + 1}`} onClick={() => field('extensions', draft.extensions.filter((_, i) => i !== index))}>Remove</button>
        </div>)}
        <button type="button" className={buttonClass} onClick={() => field('extensions', [...draft.extensions, { id: `user-${Date.now()}-${++nextExtension.current}`, text: '' }])}>Add extension</button>
      </fieldset>
      <label className="block text-xs">Approach reminders (one per line, optional)<textarea className={inputClass} rows={3} placeholder="For how-do-you-work questions: one short instruction per line" value={draft.approach.map(item => item.text).join('\n')} onChange={event => { const lines = event.target.value.split('\n'); const byPosition = lines.length === draft.approach.length; field('approach', lines.map((line, index) => ({ text: line, example: (byPosition ? draft.approach[index]?.example : draft.approach.find(item => item.text === line)?.example) || '' }))); }} /><span className="mt-1 block text-white/60">Short reminders of how you work, to study alongside the answer; you supply the real example as you speak.</span></label>
      {error && <p role="alert" className="text-xs text-amber-500">{error}</p>}
      <div className="flex gap-2"><button type="submit" className={buttonClass}>Save</button><button type="button" className={buttonClass} onClick={onCancel}>Cancel</button></div>
    </fieldset>
  </form>;
}

export function QaCard({ card, scope, company, links, mutate, busy, readOnly, alwaysOpen = false, onDeleted }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const remove = async () => {
    setError('');
    try { await mutate('delete', scope, card); setConfirmDelete(false); onDeleted?.(card); }
    catch (failure) { setError(failure?.message || 'Could not delete this card. Try again.'); }
  };
  // An honest-gap card leads with what to say; its reminders come after. Any other card shows reminders first.
  const approach = card.approach?.length > 0 && <div className="text-xs"><p className="font-medium">{card.gap ? 'How to carry the rest of the answer' : 'Approach reminders'}</p><ul className="list-disc pl-4">{card.approach.map((item, index) => <li key={index}>{item.text}{item.example && <ul className="list-[circle] pl-4 text-white/60"><li>{item.example}</li></ul>}</li>)}</ul></div>;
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
      {card.variants?.length > 0 && <details className="text-xs text-white/60"><summary className="cursor-pointer">Question variants ({card.variants.length})</summary><ul className="list-disc pl-4">{card.variants.map((variant, index) => <li key={index}>{variant}</li>)}</ul></details>}
      {(card.status === 'needs-prep' || card.status === 'empty') && <p className="text-xs text-amber-500">{scope === 'foundation' ? 'No prepared answer yet. Write your own answer here.' : 'No prepared answer yet. Write your own answer, or Prepare to fill empty answers.'}</p>}
      {card.gap && <p className="text-xs text-sky-200">Your career data does not show this, so this answer says so plainly, then gives the closest thing you have done and how to carry on. If you have done it, edit the card with your real answer.</p>}
      {!card.gap && approach}
      {card.headline && <p className="whitespace-pre-wrap text-sm font-medium">{card.headline}</p>}
      {card.bullets?.length > 0 && <ul className="list-disc space-y-1 pl-4 text-xs">{card.bullets.map((bullet, index) => <li key={index}>{card.gap ? <span className="text-white/60">closest: </span> : bullet.stage && <span className="text-white/60">{bullet.stage}: </span>}{bullet.text}</li>)}</ul>}
      {card.gap && approach}
      {card.example && <div className="text-xs"><p className="font-medium">Example</p><p className="whitespace-pre-wrap">{card.example}</p></div>}
      {card.extensions?.length > 0 && <details className="text-xs"><summary className="cursor-pointer">Extension points (optional)</summary><ul className="list-disc pl-4">{card.extensions.map((item, index) => <li key={item.id || index}>{item.text}</li>)}</ul></details>}
      {card.thinEvidence && <p className="text-xs text-amber-500">Thin evidence — use only details you can support.</p>}
      <div className="flex gap-2"><button type="button" className={buttonClass} disabled={busy || readOnly} onClick={() => { setEditing(true); setError(''); }}>Edit</button><button type="button" className={buttonClass} disabled={busy || readOnly} onClick={() => setConfirmDelete(true)}>Delete</button></div>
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
