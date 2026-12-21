import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Redo2, Undo2 } from 'lucide-react';
import { ClearAll, UndoClear, PractisedCount, CardForm, QaCard, buttonClass, inputClass } from './QaCards';

const emptyQa = () => ({ company: { status: 'missing', company: '', cards: [], topics: [], foundationLinks: [] } });

/** This job's cards, plus past questions of this company that General Q&A already covers. */
function QaSection({ section, company, foundationLinks, mutate, busy, readOnly }) {
  const [adding, setAdding] = useState(false);
  const scope = 'company';
  const title = `${company || 'This job'} Q&A · this company and posting`;
  return <section className="space-y-2" aria-label={title}>
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-xs font-semibold" title="Another interview for the same company and posting shows this same set.">{title}</h3><div className="flex gap-2"><ClearAll label={`${company || 'this job'} Q&A`} count={section.cards.length} disabled={busy || readOnly} onClear={() => mutate('clear', scope)}
      consequence="Another interview for the same posting loses them too. The next Prepare writes this tab again." /><button type="button" className={buttonClass} disabled={busy || readOnly || adding} onClick={() => setAdding(true)}>Add card</button></div></div>
    {!section.cards.length && <p className="text-xs text-white/60">No cards yet.</p>}
    {!section.cards.length && <UndoClear count={section.undoCount} disabled={busy || readOnly} onUndo={() => mutate('undoClear', scope)} />}
    {adding && <CardForm scope={scope} card={{ scope, question: '', answer: '', origin: 'user', source: null, author: 'user', status: 'empty' }} busy={busy || readOnly}
      onCancel={() => setAdding(false)} onSave={async draft => { await mutate('add', scope, draft); setAdding(false); }} />}
    {section.cards.map(card => <QaCard key={card.id} card={card} scope={scope} company={company} links={[]} mutate={mutate} busy={busy} readOnly={readOnly} />)}
    {foundationLinks.length > 0 && <div className="space-y-1 border-t border-white/10 pt-2 text-xs text-white/60" aria-label="Asked here before">
      <p className="font-medium text-white/70">Asked here before, covered by your General Q&A</p>
      <ul className="space-y-1">{foundationLinks.map((link, index) => <li key={index}>“{link.question}” → General: “{link.foundationQuestion}”{(/^https?:\/\//i.test(link.sourceUrl || '')) && <> — <a className="underline" href={link.sourceUrl} target="_blank" rel="noreferrer">source</a></>}</li>)}</ul>
    </div>}
  </section>;
}

/** Technical topics: subjects only. A practice interviewer makes up its own question on a topic each call. */
function TopicsSection({ topics, undoCount, company, mutateTopic, busy, readOnly }) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const run = async (operation, value) => {
    setError('');
    try { await mutateTopic(operation, value); if (operation === 'add') setDraft(''); }
    catch (failure) { setError(failure?.message || 'Could not change the topics. Try again.'); }
  };
  return <section className="space-y-2" aria-label="Technical topics">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-xs font-semibold" title="Topics only, with no prepared answers: the right answer depends on how the question is asked. A practice interviewer makes up its own question on a topic each call.">Technical topics · {company || 'this job'}</h3><ClearAll label="technical topics" count={topics.length} disabled={busy || readOnly} onClear={() => mutateTopic('clear')}
      consequence="Prepare does not list topics again for this posting, so you would add new ones by hand." /></div>
    {!topics.length && <p className="text-xs text-white/60">No topics yet. Prepare lists them, or add your own.</p>}
    {!topics.length && <UndoClear count={undoCount} noun="topic" disabled={busy || readOnly} onUndo={() => mutateTopic('undoClear')} />}
    <ul className="space-y-1">{topics.map(topic => <li key={topic.id} className="flex items-center gap-2 rounded-lg border border-white/15 p-2 text-xs">
      <span className="min-w-0 flex-1">{topic.text}{topic.author === 'user' && <span className="ml-1 text-[10px] text-white/45">· added by you</span>}</span>
      <PractisedCount count={topic.practiced} />
      <button type="button" className={buttonClass} aria-label={`Delete topic ${topic.text}`} disabled={busy || readOnly} onClick={() => { void run('delete', topic.id); }}>Delete</button>
    </li>)}</ul>
    <form className="flex items-end gap-2" onSubmit={event => { event.preventDefault(); if (draft.trim()) void run('add', draft.trim()); }}>
      <label className="min-w-0 flex-1 text-xs">Add a topic<input className={inputClass} maxLength={160} value={draft} disabled={busy || readOnly} placeholder="e.g. SQL query tuning" onChange={event => setDraft(event.target.value)} /></label>
      <button type="submit" className={buttonClass} disabled={busy || readOnly || !draft.trim()}>Add</button>
    </form>
    {error && <p role="alert" className="text-xs text-amber-500">{error}</p>}
  </section>;
}

/** One quiet line: how many General questions exist, and the way to open them. */
function GeneralLine({ count, onOpen }) {
  const empty = count === 0;
  return <div data-testid="general-qa-line" className="flex shrink-0 items-center gap-2 border-b border-white/10 px-3 py-2 text-[11px] text-white/60">
    <p className="min-w-0 flex-1">{empty ? 'General Q&A is empty. Generate it once; every interview and practice call uses it.' : `General Q&A · ${count} question${count === 1 ? '' : 's'}, shared by every interview`}</p>
    {onOpen && <button type="button" className={buttonClass} onClick={onOpen}>Open</button>}
  </div>;
}

const TABS = ['company', 'topics'];

/**
 * The saved Q&A of one interview, always on screen beside its setup: the General
 * set, this company and posting's set, and its technical topics. Each question
 * shows how many practice calls asked it. It draws nothing until the interview is
 * prepared (or preparing, `prepared`) or its Q&A or topics already hold something;
 * its loading keeps running meanwhile so it can appear the moment they do.
 */
export function InterviewQaPanel({ nodeId, snapshotId, jobUrl = null, bundleArtifactId = null, refreshKey, disabled = false, onOpenGeneral = null, prepared = false }) {
  const [qa, setQa] = useState(emptyQa);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState('company');
  const [generalCount, setGeneralCount] = useState(null);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const reload = useCallback(async () => {
    if (!window.electronAPI?.loadInterviewQa || mutating.current) return;
    const request = ++sequence.current;
    setLoading(true); setError('');
    try {
      const reply = await window.electronAPI.loadInterviewQa({ nodeId, snapshotId: snapshotId || null, jobUrl: jobUrl || null, bundleArtifactId: bundleArtifactId || null });
      if (reply?.success === false) throw new Error(reply.error || 'Q&A response was invalid.');
      if (!Array.isArray(reply?.company?.cards)) throw new Error('Q&A response was invalid.');
      if (request === sequence.current) setQa({ ...reply, company: { ...reply.company, topics: Array.isArray(reply.company.topics) ? reply.company.topics : [] } });
    } catch (failure) { if (request === sequence.current) setError(failure?.message || 'Could not load Q&A. Try again.'); }
    finally { if (request === sequence.current) setLoading(false); }
  }, [bundleArtifactId, jobUrl, nodeId, snapshotId]);
  const generalSequence = useRef(0);
  const reloadGeneral = useCallback(async () => {
    if (!window.electronAPI?.loadGeneralQa) return;
    const request = ++generalSequence.current;
    try {
      const reply = await window.electronAPI.loadGeneralQa();
      if (request === generalSequence.current && Array.isArray(reply?.cards)) setGeneralCount(reply.cards.length);
    } catch { /* the line stays as it was */ }
  }, []);
  useEffect(() => {
    // First load runs after commit so the effect body itself never sets state.
    const initial = setTimeout(() => { void reload(); void reloadGeneral(); }, 0);
    const changed = event => { if (event.detail?.nodeId !== nodeId) void reload(); };
    window.addEventListener('interview-qa-changed', changed);
    const generalChanged = () => { void reloadGeneral(); };
    const onFocus = () => { void reload(); void reloadGeneral(); };
    window.addEventListener('general-qa-changed', generalChanged);
    window.addEventListener('focus', onFocus);
    // A Prepare or a General Generate that finished, for any interview, this one or one no longer on screen.
    const unsubscribe = window.interviewAppAPI?.onInterviewQaChanged?.(() => { void reload(); void reloadGeneral(); });
    return () => { clearTimeout(initial); sequence.current += 1; generalSequence.current += 1; unsubscribe?.(); window.removeEventListener('interview-qa-changed', changed); window.removeEventListener('general-qa-changed', generalChanged); window.removeEventListener('focus', onFocus); };
  }, [nodeId, reload, reloadGeneral, refreshKey]);
  const guarded = async (run) => {
    if (disabled || mutating.current) throw new Error('Q&A is busy. Try again in a moment.');
    mutating.current = true; sequence.current += 1; setLoading(false); setBusy(true);
    try { await run(); } finally { mutating.current = false; setBusy(false); }
  };
  const mutate = (operation, scope, card) => guarded(async () => {
    const method = { save: 'saveInterviewQaCard', add: 'addInterviewQaCard', delete: 'deleteInterviewQaCard', clear: 'clearInterviewQaCards', undoClear: 'undoClearInterviewQaCards', rewrite: 'rewriteInterviewQaAnswer', keyPoints: 'makeInterviewQaKeyPoints', undo: 'undoInterviewQa', redo: 'redoInterviewQa' }[operation];
    if (!window.electronAPI?.[method]) throw new Error('Q&A editing is unavailable in this app version.');
    const reply = await window.electronAPI[method](operation === 'clear' || operation === 'undoClear' || operation === 'undo' || operation === 'redo' ? { nodeId, scope } : operation === 'rewrite' ? { nodeId, scope, cardId: card.id, snapshotId, bundleArtifactId } : operation === 'delete' || operation === 'keyPoints' ? { nodeId, scope, cardId: card.id } : { nodeId, scope, card });
    const kept = operation === 'save' || operation === 'add' ? ' Your text has been kept.' : '';
    if (reply?.success === false) throw new Error(`${reply.error || 'Q&A update failed.'}${kept}`);
    if (!Array.isArray(reply?.cards)) throw new Error(`Q&A update response was invalid.${kept}`);
    // An edit reply carries no counts: keep the ones already shown.
    setQa(previous => {
      const counts = new Map(previous[scope].cards.map(item => [item.id, item.practiced]));
      const keepTopics = scope === 'company' && operation !== 'undo' && operation !== 'redo';
      return { ...previous, [scope]: { ...previous[scope], undoCount: 0, ...reply, cards: reply.cards.map(item => ({ ...item, practiced: counts.get(item.id) || 0 })), ...(keepTopics ? { topics: previous.company.topics } : {}) } };
    });
    // Other interviews reload the shared sets; local edits use the
    // authoritative returned section instead of a second, racing read.
    window.dispatchEvent(new window.CustomEvent('interview-qa-changed', { detail: { nodeId, scope } }));
  }).then(() => (operation === 'undoClear' ? reload() : undefined));
  const mutateTopic = (operation, value) => guarded(async () => {
    const method = { add: 'addInterviewQaTopic', delete: 'deleteInterviewQaTopic', clear: 'clearInterviewQaTopics', undoClear: 'undoClearInterviewQaTopics' }[operation];
    if (!window.electronAPI?.[method]) throw new Error('Topic editing is unavailable in this app version.');
    const reply = await window.electronAPI[method](operation === 'clear' || operation === 'undoClear' ? { nodeId } : operation === 'add' ? { nodeId, text: value } : { nodeId, topicId: value });
    if (reply?.success === false) throw new Error(reply.error || 'The topics could not be changed.');
    if (!Array.isArray(reply?.topics)) throw new Error('The topics could not be changed.');
    setQa(previous => ({ ...previous, company: { ...previous.company, topics: reply.topics, topicsUndoCount: reply.topicsUndoCount || 0, canUndo: reply.canUndo ?? previous.company.canUndo, canRedo: reply.canRedo ?? previous.company.canRedo, undoLabel: reply.undoLabel ?? '', redoLabel: reply.redoLabel ?? '' } }));
    window.dispatchEvent(new window.CustomEvent('interview-qa-changed', { detail: { nodeId, scope: 'company' } }));
  });
  const runHistory = async direction => {
    setError('');
    try { await mutate(direction, 'company'); }
    catch (failure) { setError(failure?.message || `Could not ${direction}. Try again.`); }
  };
  const topics = qa.company.topics || [];
  const company = qa.company.company;
  const visible = prepared || qa.company.cards.length > 0 || topics.length > 0;
  const labels = { company: `${company || 'This job'} ${qa.company.cards.length}`, topics: `Technical topics ${topics.length}` };
  if (!visible) return null;
  return <aside aria-label="Interview Q&A" data-testid="interview-qa-panel" className="flex min-h-0 flex-col border-t border-white/10 lg:h-full lg:w-[440px] lg:shrink-0 lg:border-l lg:border-t-0">
    {generalCount !== null && <GeneralLine count={generalCount} onOpen={onOpenGeneral} />}
    <div className="flex shrink-0 items-center gap-1 border-b border-white/10 p-2">
      <div role="tablist" aria-label="Saved Q&A" className="flex min-w-0 flex-1 gap-1">
        {TABS.map(key => <button key={key} type="button" role="tab" aria-selected={tab === key} className={`min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-[11px] ${tab === key ? 'bg-violet-500/25 text-white' : 'text-white/60 hover:bg-white/5'}`} onClick={() => setTab(key)}>{labels[key]}</button>)}
      </div>
      {(qa.company.canUndo || qa.company.canRedo) && <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Undo and redo">
        <button type="button" className={`${buttonClass} flex items-center px-1.5 py-1`} disabled={disabled || busy || !qa.company.canUndo} aria-label={qa.company.undoLabel ? `Undo ${qa.company.undoLabel}` : 'Undo'} title={qa.company.undoLabel ? `Undo: ${qa.company.undoLabel}` : 'Nothing to undo'} onClick={() => { void runHistory('undo'); }}><Undo2 size={12} aria-hidden="true" /></button>
        <button type="button" className={`${buttonClass} flex items-center px-1.5 py-1`} disabled={disabled || busy || !qa.company.canRedo} aria-label={qa.company.redoLabel ? `Redo ${qa.company.redoLabel}` : 'Redo'} title={qa.company.redoLabel ? `Redo: ${qa.company.redoLabel}` : 'Nothing to redo'} onClick={() => { void runHistory('redo'); }}><Redo2 size={12} aria-hidden="true" /></button>
      </div>}
    </div>
    <div role="tabpanel" className="min-h-0 flex-1 space-y-3 p-3 lg:overflow-y-auto">
      {disabled && <p className="text-xs text-white/60">Q&A editing is off while this interview is preparing.</p>}
      {loading && <p role="status" className="text-xs text-white/60">Loading Q&A…</p>}
      {error && <p role="alert" className="text-xs text-amber-200">{error} <button type="button" className="underline" disabled={loading || busy} onClick={() => { void reload(); }}>Retry loading Q&A</button></p>}
      {tab === 'company' && <QaSection section={qa.company} company={company} foundationLinks={qa.company.foundationLinks || []} mutate={mutate} busy={busy} readOnly={disabled} />}
      {tab === 'topics' && <TopicsSection topics={topics} undoCount={qa.company.topicsUndoCount} company={company} mutateTopic={mutateTopic} busy={busy} readOnly={disabled} />}
    </div>
  </aside>;
}
