import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Plus, Search } from 'lucide-react';
import { CardForm, ClearAll, PractisedCount, QaCard, buttonClass } from '../components/QaCards';
import { careerChoices } from './sessions';
import { CareerConversionList } from './CareerConversionList';
import { isPassThroughCareerName, planCareerConversionResults } from './careerConversionText';
import { usePublishJobRunStatus } from '../hooks/usePublishJobRunStatus';
import { filesToDropPayloads } from '../utils/fileDropUtils';
import { generateId } from '../utils/idGenerator';
import { PREPARATION_FAILURE_CODE_RE, preparationFailureMessageFor } from '../utils/preparationFailureMessages';

export const GENERAL_CAREER_NODE_ID = 'general-qa';
const SHA_256_HEX_RE = /^[a-f0-9]{64}$/u;
const GENERIC_FAILURE = 'General Q&A could not be written. Your cards were kept; try again.';
const FILTERS = [['all', 'All'], ['no-answer', 'No answer yet'], ['gap', 'Honest gap'], ['unpractised', 'Not practised']];
const NEW_CARD = Object.freeze({ scope: 'foundation', question: '', variants: [], headline: '', bullets: [], example: '', extensions: [], approach: [], origin: 'user', source: null, author: 'user', status: 'empty', thinEvidence: false });

const baseName = path => String(path || '').split(/[\\/]/u).pop();
const noAnswer = card => card.status === 'needs-prep' || card.status === 'empty';
const safeName = value => typeof value === 'string' && value.trim() && value.trim().length <= 180 && !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : null;
const runIdFor = () => `interview-general-${generateId()}`.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 64);
const matches = (card, query) => !query || [card.question, card.headline, ...(card.variants || [])].some(item => String(item || '').toLocaleLowerCase().includes(query));
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function Stat({ children }) { return <span className="rounded-full bg-white/5 px-2 py-0.5 tabular-nums">{children}</span>; }

/**
 * General Q&A as a page of its own: the questions asked at nearly every
 * interview, written from career data alone, one set shared by every interview
 * and practice call. It stays mounted while another view is on screen, so a
 * Generate that is running survives switching away.
 */
export function GeneralQaView({ sessions = [], generalCareer = null, onGeneralCareerChange = null, visible = true, titleOf = session => session?.title || 'New interview' }) {
  const [qa, setQa] = useState({ status: 'missing', cards: [], generatedAt: null, careerSnapshotId: null });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState(null);
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState(null);
  const [confirmingRewrite, setConfirmingRewrite] = useState(false);
  const [choice, setChoice] = useState(null);
  const [converting, setConverting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [conversion, setConversion] = useState(null);
  const [careerError, setCareerError] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const runRef = useRef(null);
  const gridRef = useRef(null);
  const detailRef = useRef(null);
  const careerBusy = useRef(false);
  const rewriteButton = useRef(null);

  const reload = useCallback(async () => {
    if (!window.electronAPI?.loadGeneralQa || mutating.current || runRef.current) return;
    const request = ++sequence.current;
    setLoading(true); setLoadError('');
    try {
      const reply = await window.electronAPI.loadGeneralQa();
      if (reply?.success === false) throw new Error(reply.error || 'General Q&A response was invalid.');
      if (!Array.isArray(reply?.cards)) throw new Error('General Q&A response was invalid.');
      if (request === sequence.current) setQa({ status: reply.status || 'missing', cards: reply.cards, generatedAt: reply.generatedAt || null, careerSnapshotId: reply.careerSnapshotId || null });
    } catch (failure) { if (request === sequence.current) setLoadError(failure?.message || 'Could not load General Q&A. Try again.'); }
    finally { if (request === sequence.current) setLoading(false); }
  }, []);
  useEffect(() => {
    const initial = setTimeout(() => { void reload(); }, 0);
    const onChange = () => { void reload(); };
    window.addEventListener('focus', onChange);
    window.addEventListener('general-qa-changed', onChange);
    const unsubscribe = window.interviewAppAPI?.onInterviewQaChanged?.(onChange);
    return () => { clearTimeout(initial); sequence.current += 1; unsubscribe?.(); window.removeEventListener('focus', onChange); window.removeEventListener('general-qa-changed', onChange); };
  }, [reload]);
  // Coming back to the page picks up what an interview's panel or a practice call changed.
  useEffect(() => {
    if (!visible) return undefined;
    const timer = setTimeout(() => { void reload(); }, 0);
    return () => clearTimeout(timer);
  }, [visible, reload]);

  const running = run !== null;
  const readOnly = running || converting || importing;
  const cards = qa.cards;
  const choices = useMemo(() => careerChoices(sessions, generalCareer, titleOf), [sessions, generalCareer, titleOf]);
  const chosen = choices.find(item => item.snapshotId === choice) || choices[0] || null;
  const snapshotId = chosen?.snapshotId || null;
  const differentCareer = cards.length > 0 && qa.careerSnapshotId && snapshotId && qa.careerSnapshotId !== snapshotId;
  const stats = useMemo(() => ({ practised: cards.filter(card => card.practiced > 0).length, empty: cards.filter(noAnswer).length }), [cards]);
  const visibleCards = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return cards.filter(card => matches(card, needle) && (filter === 'all' || (filter === 'no-answer' && noAnswer(card)) || (filter === 'gap' && card.gap) || (filter === 'unpractised' && !(card.practiced > 0))));
  }, [cards, query, filter]);
  const selected = adding ? null : visibleCards.find(card => card.id === selectedId) || visibleCards[0] || null;

  const guarded = async operation => {
    if (readOnly || mutating.current) throw new Error('General Q&A is busy. Try again in a moment.');
    mutating.current = true; sequence.current += 1; setLoading(false); setBusy(true);
    try { return await operation(); } finally { mutating.current = false; setBusy(false); }
  };
  const mutate = (operation, scope, card) => guarded(async () => {
    const method = { save: 'saveGeneralQaCard', add: 'addGeneralQaCard', delete: 'deleteGeneralQaCard', clear: 'clearGeneralQaCards' }[operation];
    if (!window.electronAPI?.[method]) throw new Error('General Q&A editing is unavailable in this app version.');
    const reply = await window.electronAPI[method](operation === 'clear' ? {} : operation === 'delete' ? { cardId: card.id } : { card });
    const kept = operation === 'save' || operation === 'add' ? ' Your text has been kept.' : '';
    if (reply?.success === false) throw new Error(`${reply.error || 'Q&A update failed.'}${kept}`);
    if (!Array.isArray(reply?.cards)) throw new Error(`Q&A update response was invalid.${kept}`);
    const before = new Set(qa.cards.map(item => item.id));
    setQa(previous => {
      const counts = new Map(previous.cards.map(item => [item.id, item.practiced]));
      return { ...previous, status: reply.status || previous.status, cards: reply.cards.map(item => ({ ...item, practiced: item.practiced ?? (counts.get(item.id) || 0) })) };
    });
    // A new card is shown even when the search or a filter would hide it.
    if (operation === 'add') { const created = reply.cards.find(item => !before.has(item.id)); if (created) { setQuery(''); setFilter('all'); setSelectedId(created.id); } }
    window.dispatchEvent(new window.CustomEvent('general-qa-changed', { detail: { source: 'general-view' } }));
  });
  const afterDelete = card => {
    const index = visibleCards.findIndex(item => item.id === card.id);
    const next = visibleCards[index + 1] || visibleCards[index - 1] || null;
    setSelectedId(next?.id || null);
  };

  const generate = async replace => {
    if (running || !snapshotId || !window.electronAPI?.generateGeneralQa) return;
    const runId = runIdFor();
    runRef.current = runId; sequence.current += 1; setLoading(false);
    setRun({ runId }); setCancelling(false); setResult(null); setConfirmingRewrite(false); setAdding(false);
    let outcome;
    // Any reply that does not carry the cards ends with a fresh read: the store may have changed meanwhile.
    let reloadAfter = false;
    try {
      const reply = await window.electronAPI.generateGeneralQa({ snapshotId, runId, replace });
      if (reply?.cancelled === true && reply.written > 0) {
        // Cancelled after the new set was saved: only the reminders or honest-gap answers stopped.
        outcome = { kind: 'info', text: `Stopped after ${plural(reply.written, 'new question')} ${reply.written === 1 ? 'was' : 'were'} saved. Some approach reminders or honest-gap answers may be missing.` };
        if (Array.isArray(reply.cards)) { setQa({ status: reply.status || 'ready', cards: reply.cards, generatedAt: reply.generatedAt || null, careerSnapshotId: reply.careerSnapshotId || snapshotId }); setSelectedId(null); }
        else reloadAfter = true;
        window.dispatchEvent(new window.CustomEvent('general-qa-changed', { detail: { source: 'general-view' } }));
      } else if (reply?.cancelled === true) { outcome = { kind: 'info', text: 'Cancelled. Your cards were kept.' }; reloadAfter = true; }
      else if (reply?.success === false || (reply?.error && !Array.isArray(reply?.cards) && reply?.kept !== true)) {
        const code = [reply.errorCode, reply.code].find(item => typeof item === 'string' && PREPARATION_FAILURE_CODE_RE.test(item));
        outcome = { kind: 'error', text: preparationFailureMessageFor(code, GENERIC_FAILURE) };
        reloadAfter = true;
      } else if (reply?.kept === true) {
        outcome = { kind: 'info', text: 'General Q&A already has cards, so nothing was written.' };
        if (Array.isArray(reply.cards)) setQa(previous => ({ ...previous, status: reply.status || previous.status, cards: reply.cards, generatedAt: reply.generatedAt || previous.generatedAt, careerSnapshotId: reply.careerSnapshotId || previous.careerSnapshotId }));
        else reloadAfter = true;
      } else if (Array.isArray(reply?.cards)) {
        setQa({ status: reply.status || 'ready', cards: reply.cards, generatedAt: reply.generatedAt || null, careerSnapshotId: reply.careerSnapshotId || snapshotId });
        setSelectedId(null); setQuery(''); setFilter('all');
        const written = Number.isInteger(reply.written) ? reply.written : reply.cards.length;
        outcome = { kind: 'success', text: `Wrote ${plural(written, 'question')}.`, warning: typeof reply.qaWarning === 'string' && reply.qaWarning.trim() ? reply.qaWarning.trim().slice(0, 300) : '' };
        window.dispatchEvent(new window.CustomEvent('general-qa-changed', { detail: { source: 'general-view' } }));
      } else { outcome = { kind: 'error', text: GENERIC_FAILURE }; reloadAfter = true; }
    } catch { outcome = { kind: 'error', text: GENERIC_FAILURE }; reloadAfter = true; }
    runRef.current = null;
    setRun(null); setCancelling(false); setResult(outcome);
    if (reloadAfter) void reload();
  };
  const cancel = useCallback(() => {
    const runId = runRef.current;
    if (!runId) return;
    setCancelling(true);
    Promise.resolve(window.electronAPI?.cancelGeneralQa?.({ runId })).catch(() => { setCancelling(false); });
  }, []);
  usePublishJobRunStatus('general-qa', running ? { label: 'Interview Helper', headline: 'Writing General Q&A', claudeRequestId: `interview-general:${run.runId}`, onCancel: cancel } : null);

  // Career files: the same conversion and compile an interview uses, filed under this section.
  const importFiles = async paths => {
    const dropped = (Array.isArray(paths) ? paths : []).filter(item => typeof item === 'string' && item.trim());
    if (!dropped.length || careerBusy.current || running) return;
    careerBusy.current = true; setCareerError(''); setConversion(null);
    let good = dropped; let names = dropped.map(baseName);
    try {
      const convert = window.interviewAppAPI?.convertCareerFiles;
      if (typeof convert === 'function' && !dropped.every(isPassThroughCareerName)) {
        setConverting(true);
        let reply = null; let failed = false;
        try { reply = await convert.call(window.interviewAppAPI, { nodeId: GENERAL_CAREER_NODE_ID, filePaths: dropped }); } catch { failed = true; }
        setConverting(false);
        const plan = failed ? null : planCareerConversionResults(dropped, reply);
        if (!plan) { setCareerError('The files could not be converted to text. Try again.'); return; }
        setConversion(plan.rows);
        if (!plan.good.length) { setCareerError('None of the dropped files could be converted to text, so nothing was imported.'); return; }
        if (plan.refused) setCareerError(`${plan.refused} of ${dropped.length} files could not be converted and were left out. Continuing with the ${plan.good.length} that were.`);
        good = plan.good.map(item => item.filePath);
        names = plan.rows.filter(row => row.ok).map(row => row.name);
      }
      const filenames = names.map(safeName).filter(Boolean).slice(0, 50);
      if (filenames.length !== names.length) { setCareerError('Each career file needs a safe visible filename. Rename files containing control or invisible formatting characters and try again.'); return; }
      if (!window.electronAPI?.parseCareerData) { setCareerError('Reading career files is unavailable in this app version.'); return; }
      setImporting(true);
      const manualAiRunId = `interview-helper:compile:${generateId()}`;
      try {
        const reply = await window.electronAPI.parseCareerData({ filePaths: good, nodeId: GENERAL_CAREER_NODE_ID, manualAiRunId });
        if (!reply?.success || typeof reply.careerSnapshotId !== 'string' || !SHA_256_HEX_RE.test(reply.careerSnapshotId)) throw new Error('not approved');
        onGeneralCareerChange?.({ snapshotId: reply.careerSnapshotId, filenames });
        setChoice(reply.careerSnapshotId);
      } catch { setCareerError('The career files could not be read. Choose them again.'); }
      finally { try { await window.electronAPI?.completeNonApiAiRun?.(manualAiRunId); } catch { /* the run is retired the next time the app starts */ } }
    } finally { careerBusy.current = false; setConverting(false); setImporting(false); }
  };
  const chooseFiles = async () => {
    if (typeof window.interviewAppAPI?.chooseCareerFiles !== 'function' || careerBusy.current) return;
    let paths = [];
    try { paths = await window.interviewAppAPI.chooseCareerFiles(); } catch { setCareerError('The file chooser could not be opened. Drop the files here instead.'); return; }
    void importFiles(paths);
  };
  const onDrop = event => {
    event.preventDefault(); event.stopPropagation(); setDropActive(false);
    void importFiles(filesToDropPayloads(event.dataTransfer?.files).map(file => file.path));
  };

  // The list is a listbox the arrow keys move through, so a long set is read without the mouse.
  // On a narrow page the card sits under the list: picking a question brings its card into view.
  const showDetailWhenStacked = () => {
    const grid = gridRef.current;
    if (!grid || window.getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/u).length > 1) return;
    setTimeout(() => detailRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }), 0);
  };
  const onListKeyDown = event => {
    if (!visibleCards.length) return;
    const index = Math.max(0, visibleCards.findIndex(card => card.id === selected?.id));
    const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: visibleCards.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = visibleCards[Math.min(visibleCards.length - 1, Math.max(0, target))];
    setAdding(false); setSelectedId(next.id);
    window.document.getElementById(`general-qa-option-${next.id}`)?.scrollIntoView?.({ block: 'nearest' });
  };

  const noCareerReason = !choices.length ? 'Choose career files below, or import them in an interview, to write General Q&A.' : '';
  const canGenerate = !!snapshotId && !readOnly && !!window.electronAPI?.generateGeneralQa;
  const empty = cards.length === 0;
  const closeRewrite = () => { setConfirmingRewrite(false); rewriteButton.current?.focus(); };

  return <section hidden={!visible} aria-label="General Q&A" data-testid="general-qa-view" className={visible ? '@container flex flex-col lg:h-full lg:min-h-0' : ''}>
    <header className="shrink-0 space-y-3 px-5 pb-3 pt-5 lg:px-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white"><BookOpen size={18} className="text-violet-300" aria-hidden="true" />General Q&A</h2>
          <p className="max-w-2xl text-sm text-white/60">Questions asked at nearly every interview, written from your career data. One set, used by every interview and practice call.</p>
          <p data-testid="general-qa-stats" className="flex flex-wrap gap-1.5 pt-1 text-[11px] text-white/60"><Stat>{plural(cards.length, 'question')}</Stat><Stat>{stats.practised} practised</Stat><Stat>{stats.empty} without an answer</Stat></p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {running && <button type="button" className={buttonClass} disabled={cancelling} onClick={cancel}>{cancelling ? 'Cancelling…' : 'Cancel'}</button>}
          {empty || running
            ? <button type="button" className="rounded-md bg-violet-500/25 px-3 py-1.5 text-sm text-violet-50 hover:bg-violet-500/35 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-violet-300" disabled={!canGenerate} onClick={() => { void generate(false); }}>{running ? 'Generating…' : 'Generate General Q&A'}</button>
            : <button ref={rewriteButton} type="button" className="rounded-md border border-violet-300/40 px-3 py-1.5 text-sm text-violet-100 hover:bg-violet-400/10 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-violet-300" disabled={!canGenerate} onClick={() => setConfirmingRewrite(true)}>Write again…</button>}
        </div>
      </div>
      {!running && !canGenerate && noCareerReason && <p data-testid="general-qa-reason" className="text-xs text-white/60">{noCareerReason}</p>}
      {running && <p role="status" className="text-sm text-violet-100">Writing your General Q&A. This takes a few minutes.</p>}
      {result && !running && <div className="space-y-1" aria-live="polite">
        <p role={result.kind === 'error' ? 'alert' : 'status'} className={`text-sm ${result.kind === 'error' ? 'text-amber-200' : result.kind === 'success' ? 'text-emerald-200' : 'text-white/70'}`}>{result.text}</p>
        {result.warning && <p role="status" className="text-xs text-amber-100">{result.warning}</p>}
      </div>}
      <div data-career-drop className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-xs ${dropActive ? 'border-emerald-300/80 bg-emerald-500/15' : 'border-white/10 bg-white/[0.03]'}`}
        onDragOver={event => { event.preventDefault(); event.stopPropagation(); setDropActive(true); }} onDragLeave={() => setDropActive(false)} onDrop={onDrop}>
        <label className="flex min-w-[min(100%,18rem)] flex-1 flex-wrap items-center gap-2 text-white/70" htmlFor="general-qa-career">Career data
          <select id="general-qa-career" className="min-w-[10rem] max-w-full flex-1 rounded-md border border-white/15 bg-[#0f0e14] px-2 py-1.5 text-xs text-white disabled:opacity-50" value={snapshotId || ''} disabled={readOnly || !choices.length} onChange={event => setChoice(event.target.value)}>
            {!choices.length && <option value="">No career data yet</option>}
            {choices.map(item => <option key={item.snapshotId} value={item.snapshotId}>{item.label}</option>)}
          </select></label>
        <button type="button" className={buttonClass} disabled={readOnly || typeof window.interviewAppAPI?.chooseCareerFiles !== 'function'} onClick={() => { void chooseFiles(); }}>Choose files…</button>
        <span className="text-white/40">{dropActive ? 'Drop to use these career files' : 'or drop files here'}</span>
        {converting && <p role="status" className="w-full text-amber-100">Converting files to text…</p>}
        {importing && <p role="status" className="w-full text-amber-100">Reading career files…</p>}
        <div className="w-full empty:hidden"><CareerConversionList rows={conversion} onOpen={token => { void window.interviewAppAPI?.revealConvertedCareerFile?.({ token }); }} /></div>
        {careerError && <p role="alert" className="w-full text-amber-100">{careerError}</p>}
        {differentCareer && <p role="note" className="w-full text-white/50">These questions were written from different career data than the one selected. Write again to use the selected data.</p>}
      </div>
    </header>

    {(loading || loadError) && <div className="px-5 pb-2 lg:px-6">
      {loading && <p role="status" className="text-xs text-white/60">Loading General Q&A…</p>}
      {loadError && <p role="alert" className="text-xs text-amber-200">{loadError} <button type="button" className="underline" disabled={loading || busy} onClick={() => { void reload(); }}>Retry loading Q&A</button></p>}
    </div>}

    <div ref={gridRef} className="grid min-h-0 flex-1 gap-4 border-t border-white/10 px-5 pb-5 pt-4 @3xl:grid-cols-[2fr_3fr] lg:px-6">
      <div className="flex min-h-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative min-w-0 flex-1"><span className="sr-only">Search questions</span><Search size={13} className="pointer-events-none absolute left-2 top-2 text-white/40" aria-hidden="true" />
            <input type="search" className="w-full rounded-md border border-white/15 bg-[#0f0e14] py-1.5 pl-7 pr-2 text-xs text-white placeholder:text-white/40" placeholder="Search questions" aria-label="Search questions" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <button type="button" className={`${buttonClass} flex items-center gap-1`} disabled={readOnly || busy || adding} onClick={() => setAdding(true)}><Plus size={12} aria-hidden="true" />Add card</button>
          <ClearAll label="General Q&A" count={cards.length} disabled={readOnly || busy} onClear={() => mutate('clear', 'foundation')}
            consequence="General Q&A is shared, so the cards go from every interview. Generate writes it again." />
        </div>
        <div role="group" aria-label="Filter questions" className="flex flex-wrap gap-1.5">
          {FILTERS.map(([key, label]) => <button key={key} type="button" aria-pressed={filter === key} className={`rounded-full px-2.5 py-1 text-[11px] focus-visible:outline-2 focus-visible:outline-violet-300 ${filter === key ? 'bg-violet-500/25 text-white' : 'border border-white/10 text-white/60 hover:bg-white/5'}`} onClick={() => setFilter(key)}>{label}</button>)}
        </div>
        {visibleCards.length > 0
          ? <ul role="listbox" tabIndex={0} aria-label="General questions" aria-activedescendant={selected ? `general-qa-option-${selected.id}` : undefined} onKeyDown={onListKeyDown}
            className="max-h-80 min-h-0 flex-1 space-y-1 overflow-y-auto rounded-lg border border-white/10 p-1 focus-visible:outline-2 focus-visible:outline-violet-300 lg:max-h-none">
            {visibleCards.map(card => {
              const active = selected?.id === card.id;
              return <li key={card.id} id={`general-qa-option-${card.id}`} role="option" aria-selected={active} onClick={() => { setAdding(false); setSelectedId(card.id); showDetailWhenStacked(); }}
                className={`cursor-pointer rounded-md px-2.5 py-2 text-left ${active ? 'bg-violet-500/20 text-white' : 'text-white/75 hover:bg-white/5'}`}>
                <div className="flex items-start gap-2"><p className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-5">{card.question}</p><PractisedCount count={card.practiced} /></div>
                {(noAnswer(card) || card.gap || card.author === 'user') && <p className="mt-1 flex flex-wrap gap-x-2 text-[10px]">
                  {noAnswer(card) && <span className="text-amber-500">no answer</span>}{card.gap && <span className="text-sky-200">honest gap</span>}{card.author === 'user' && <span className="text-white/45">edited by you</span>}</p>}
              </li>;
            })}
          </ul>
          : <p className="rounded-lg border border-dashed border-white/10 p-3 text-xs text-white/50">{cards.length ? 'No question matches. Clear the search or choose All.' : 'No questions yet.'}</p>}
      </div>

      <div ref={detailRef} className="min-h-0 min-w-0 scroll-mt-4 lg:overflow-y-auto" aria-label="Selected question" role="region">
        <div className="[&_.text-xs]:text-[0.8125rem] [&_.text-xs]:leading-5">
          {adding && <CardForm scope="foundation" card={NEW_CARD} busy={busy || readOnly} onCancel={() => setAdding(false)} onSave={async draft => { await mutate('add', 'foundation', draft); setAdding(false); }} />}
          {!adding && selected && <QaCard key={selected.id} card={selected} scope="foundation" company="" links={[]} mutate={mutate} busy={busy} readOnly={readOnly} alwaysOpen onDeleted={afterDelete} />}
          {!adding && !selected && empty && !loading && <div className="space-y-2 rounded-lg border border-dashed border-white/15 p-6 text-sm text-white/70">
            <p className="text-base font-medium text-white">Your General Q&A starts here</p>
            <p>Generate writes answers to the questions almost every interviewer asks, such as introducing yourself and your strengths, using only your career data. Every interview and practice call then draws on them.</p>
            <p className="text-white/60">Prefer your own wording? Add a card and write the answer yourself.</p>
          </div>}
          {!adding && !selected && !empty && <p className="p-3 text-sm text-white/50">Choose a question to read its answer.</p>}
        </div>
      </div>
    </div>

    {confirmingRewrite && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={event => { if (event.target === event.currentTarget) closeRewrite(); }} onKeyDown={event => { if (event.key === 'Escape') closeRewrite(); }}>
      <div role="alertdialog" aria-modal="true" aria-label="Write General Q&A again" className="w-full max-w-sm space-y-3 rounded-lg border border-white/15 bg-[#1b1924] p-4 text-xs shadow-2xl">
        <p className="text-sm font-semibold">Write General Q&A again?</p>
        <p className="text-white/70">All {cards.length} questions are replaced, including ones you edited or added. Practice counts stay with questions that come back with the same wording. Your current cards stay until the new set is ready.</p>
        <div className="flex justify-end gap-2">
          <button type="button" autoFocus className={buttonClass} onClick={closeRewrite}>Cancel</button>
          <button type="button" className="rounded-md border border-violet-300/40 bg-violet-500/25 px-2 py-1 text-xs text-violet-50 hover:bg-violet-500/35 focus-visible:outline-2 focus-visible:outline-violet-300" onClick={() => { void generate(true); }}>Write again</button>
        </div>
      </div>
    </div>}
  </section>;
}
