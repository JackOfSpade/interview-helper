import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, FileText, MoreHorizontal, Plus, Redo2, Search, Undo2 } from 'lucide-react';
import { CardForm, ClearAll, UndoClear, PractisedCount, QaCard, buttonClass } from '../components/QaCards';
import { careerChoices } from './sessions';
import { CareerConversionList } from './CareerConversionList';
import { PopoverMenu, menuItemClass } from './PopoverMenu';
import { isPassThroughCareerName, planCareerConversionResults } from './careerConversionText';
import { usePublishJobRunStatus } from '../hooks/usePublishJobRunStatus';
import { filesToDropPayloads } from '../utils/fileDropUtils';
import { generateId } from '../utils/idGenerator';
import { PREPARATION_FAILURE_CODE_RE, preparationFailureMessageFor } from '../utils/preparationFailureMessages';

export const GENERAL_CAREER_NODE_ID = 'general-qa';
const SHA_256_HEX_RE = /^[a-f0-9]{64}$/u;
const GENERIC_FAILURE = 'General Q&A could not be written. Your cards were kept; try again.';
const MIN_CARDS_FOR_SEARCH = 8;
const MORE_BUTTON_ID = 'general-qa-more-actions';
const REWRITE_NOTICE_ID = 'general-qa-rewrite-notice';
// Its own drag type, so a dragged row is never taken for dropped career files.
const CARD_DRAG_TYPE = 'application/x-general-qa-card';
const FILTERS = [['all', 'All'], ['no-answer', 'No answer yet'], ['gap', 'Honest gap'], ['unpractised', 'Not practised']];
const NEW_CARD = Object.freeze({ scope: 'foundation', question: '', answer: '', origin: 'user', source: null, author: 'user', status: 'empty' });

const baseName = path => String(path || '').split(/[\\/]/u).pop();
const noAnswer = card => card.status === 'needs-prep' || card.status === 'empty';
const safeName = value => typeof value === 'string' && value.trim() && value.trim().length <= 180 && !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : null;
const runIdFor = () => `interview-general-${generateId()}`.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 64);
const matches = (card, query) => !query || [card.question, card.answer].some(item => String(item || '').toLocaleLowerCase().includes(query));
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const FILTER_TEST = { 'no-answer': noAnswer, gap: card => !!card.gap, unpractised: card => !(card.practiced > 0) };
// careerChoices labels read "file names · where they came from": the chip shows the names, the tooltip the whole label.
const namesOf = label => { const at = label.lastIndexOf(' · '); return at > 0 ? label.slice(0, at) : label; };
const primaryButton = 'rounded-md bg-violet-500/25 px-3 py-1.5 text-sm text-violet-50 hover:bg-violet-500/35 focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-50';
const quietButton = 'text-xs text-white/55 underline-offset-2 hover:text-white hover:underline focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-40';

/** The career data in use, sized to its name and cut to one line; the full label is the tooltip. */
function CareerChip({ choice, prefix = '' }) {
  return <span className="inline-flex min-w-0 max-w-[22rem] items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1 text-xs text-white/80" title={choice.label} data-testid="general-qa-career-chip">
    {prefix && <span className="shrink-0 text-white/50">{prefix}</span>}<FileText size={13} className="shrink-0 text-violet-300" aria-hidden="true" /><span className="truncate">{namesOf(choice.label)}</span>
  </span>;
}

// The ⋯ menu: the whole-set actions, with the career data choices one step in.
function MoreMenuBody({ close, careerItems, count, disabled, onClear }) {
  const [view, setView] = useState('main');
  // Swapping the menu's contents unmounts the item that had focus: move it to the first new item.
  const body = useRef(null);
  useEffect(() => { body.current?.querySelector('[role="menuitem"]:not(:disabled)')?.focus(); }, [view]);
  return <div ref={body} role="none" className="contents">{view === 'career' ? careerItems(close) : <>
    <button type="button" role="menuitem" className={menuItemClass} onClick={() => setView('career')}>Use other career data…</button>
    <button type="button" role="menuitem" className={menuItemClass} disabled={disabled || !count} onClick={() => { close(); onClear(); }}>Clear all</button>
  </>}</div>;
}

/**
 * General Q&A as a page of its own: the questions asked at nearly every
 * interview, written from career data alone, one set shared by every interview
 * and practice call. It stays mounted while another view is on screen, so a
 * Generate that is running survives switching away.
 */
export function GeneralQaView({ sessions = [], generalCareer = null, onGeneralCareerChange = null, visible = true, titleOf = session => session?.title || 'New interview' }) {
  const [qa, setQa] = useState({ status: 'missing', cards: [], generatedAt: null, careerSnapshotId: null, canUndo: false, canRedo: false, undoLabel: '', redoLabel: '' });
  const [loading, setLoading] = useState(true);
  const [firstLoad, setFirstLoad] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [recallStates, setRecallStates] = useState({});
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState(null);
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState(null);
  const [confirmingRewrite, setConfirmingRewrite] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [choice, setChoice] = useState(null);
  const [converting, setConverting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [conversion, setConversion] = useState(null);
  const [careerError, setCareerError] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [dragId, setDragId] = useState(null);
  const [dropAt, setDropAt] = useState(null);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const runRef = useRef(null);
  const gridRef = useRef(null);
  const detailRef = useRef(null);
  const careerBusy = useRef(false);

  const reload = useCallback(async () => {
    if (!window.electronAPI?.loadGeneralQa) { setFirstLoad(false); return; }
    if (mutating.current || runRef.current) return;
    const request = ++sequence.current;
    setLoading(true); setLoadError('');
    try {
      const reply = await window.electronAPI.loadGeneralQa();
      if (reply?.success === false) throw new Error(reply.error || 'General Q&A response was invalid.');
      if (!Array.isArray(reply?.cards)) throw new Error('General Q&A response was invalid.');
      if (request === sequence.current) setQa({ status: reply.status || 'missing', cards: reply.cards, generatedAt: reply.generatedAt || null, careerSnapshotId: reply.careerSnapshotId || null, undoCount: reply.undoCount || 0, canUndo: !!reply.canUndo, canRedo: !!reply.canRedo, undoLabel: reply.undoLabel || '', redoLabel: reply.redoLabel || '' });
    } catch (failure) { if (request === sequence.current) setLoadError(failure?.message || 'Could not load General Q&A. Try again.'); }
    finally { setFirstLoad(false); if (request === sequence.current) setLoading(false); }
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
  const showSearch = cards.length >= MIN_CARDS_FOR_SEARCH;
  // A filter is offered only while it would narrow the list; one that no longer would acts as All.
  const filterCounts = useMemo(() => Object.fromEntries(Object.entries(FILTER_TEST).map(([key, test]) => [key, cards.filter(test).length])), [cards]);
  const filterKeys = FILTERS.map(([key]) => key).filter(key => key !== 'all' && filterCounts[key] > 0 && filterCounts[key] < cards.length);
  const activeFilter = filterKeys.includes(filter) ? filter : 'all';
  const visibleCards = useMemo(() => {
    const needle = showSearch ? query.trim().toLocaleLowerCase() : '';
    return cards.filter(card => matches(card, needle) && (activeFilter === 'all' || FILTER_TEST[activeFilter](card)));
  }, [cards, query, activeFilter, showSearch]);
  const selected = adding ? null : visibleCards.find(card => card.id === selectedId) || visibleCards[0] || null;
  // The closure of mutate is stale after an await, so the current view is read from a ref.
  const viewRef = useRef({ shownId: null, needle: '', filterKey: 'all' });
  useEffect(() => { viewRef.current = { shownId: selected?.id ?? null, needle: showSearch ? query.trim().toLocaleLowerCase() : '', filterKey: activeFilter }; });
  const selectedAnswer = typeof selected?.answer === 'string' ? selected.answer : '';
  const selectedRecall = selected ? recallStates[selected.id] : null;
  const selectedHiddenParts = selectedRecall?.answer === selectedAnswer ? selectedRecall.hiddenParts : [];

  const guarded = async operation => {
    if (readOnly || mutating.current) throw new Error('General Q&A is busy. Try again in a moment.');
    mutating.current = true; sequence.current += 1; setLoading(false); setBusy(true);
    try { return await operation(); } finally { mutating.current = false; setBusy(false); }
  };
  const mutate = (operation, scope, card) => guarded(async () => {
    const method = { save: 'saveGeneralQaCard', add: 'addGeneralQaCard', delete: 'deleteGeneralQaCard', clear: 'clearGeneralQaCards', undoClear: 'undoClearGeneralQaCards', rewrite: 'rewriteGeneralQaAnswer', keyPoints: 'makeGeneralQaKeyPoints', move: 'moveGeneralQaCard', undo: 'undoGeneralQa', redo: 'redoGeneralQa' }[operation];
    if (!window.electronAPI?.[method]) throw new Error('General Q&A editing is unavailable in this app version.');
    const reply = await window.electronAPI[method](operation === 'clear' || operation === 'undoClear' || operation === 'undo' || operation === 'redo' ? {} : operation === 'rewrite' ? { cardId: card.id, snapshotId: snapshotId || qa.careerSnapshotId } : operation === 'delete' || operation === 'keyPoints' ? { cardId: card.id } : operation === 'move' ? card : { card });
    const kept = operation === 'save' || operation === 'add' ? ' Your text has been kept.' : '';
    if (reply?.success === false) throw new Error(`${reply.error || 'Q&A update failed.'}${kept}`);
    if (!Array.isArray(reply?.cards)) throw new Error(`Q&A update response was invalid.${kept}`);
    // A prior generation result describes the previous set. Once it is cleared,
    // that success message must not continue to imply those cards are present.
    if (operation === 'clear') setResult(null);
    const before = new Set(qa.cards.map(item => item.id));
    setQa(previous => {
      const counts = new Map(previous.cards.map(item => [item.id, item.practiced]));
      const meta = operation === 'undo' || operation === 'redo' ? { generatedAt: reply.generatedAt ?? null, careerSnapshotId: reply.careerSnapshotId ?? null } : {};
      return { ...previous, ...meta, status: reply.status || previous.status, undoCount: reply.undoCount || 0, canUndo: reply.canUndo ?? previous.canUndo, canRedo: reply.canRedo ?? previous.canRedo, undoLabel: reply.undoLabel ?? '', redoLabel: reply.redoLabel ?? '', cards: reply.cards.map(item => ({ ...item, practiced: item.practiced ?? (counts.get(item.id) || 0) })) };
    });
    // A new card is shown even when the search or a filter would hide it.
    if (operation === 'save' || operation === 'rewrite') {
      const updated = reply.cards.find(item => item.id === card?.id);
      const { shownId, needle, filterKey } = viewRef.current;
      if (updated && shownId === updated.id) {
        const passes = matches(updated, needle) && (filterKey === 'all' || FILTER_TEST[filterKey](updated));
        if (!passes) { setQuery(''); setFilter('all'); setSelectedId(updated.id); }
      }
    }
    if (operation === 'add') { const created = reply.cards.find(item => !before.has(item.id)); if (created) { setQuery(''); setFilter('all'); setSelectedId(created.id); } }
    window.dispatchEvent(new window.CustomEvent('general-qa-changed', { detail: { source: 'general-view' } }));
    // The restored set's date and career data come from the store.
  }).then(() => (operation === 'undoClear' ? reload() : undefined));
  const afterDelete = card => {
    const index = visibleCards.findIndex(item => item.id === card.id);
    const next = visibleCards[index + 1] || visibleCards[index - 1] || null;
    setSelectedId(next?.id || null);
  };

  const canMove = !readOnly && !busy && !!window.electronAPI?.moveGeneralQaCard;
  const moveCard = async (cardId, targetId, after) => {
    if (!canMove || cardId === targetId) return;
    // The card on screen stays on screen, also when it was only shown for being first.
    if (selected) setSelectedId(selected.id);
    setResult(null);
    try { await mutate('move', 'foundation', { cardId, targetId, after }); }
    catch (failure) { setResult({ kind: 'error', text: failure?.message || 'Could not move this question. Try again.' }); }
  };
  const endDrag = () => { setDragId(null); setDropAt(null); };
  const dragProps = card => !canMove ? {} : {
    draggable: true,
    onDragStart: event => { event.dataTransfer.setData(CARD_DRAG_TYPE, card.id); event.dataTransfer.effectAllowed = 'move'; setDragId(card.id); },
    onDragEnd: endDrag,
    onDragOver: event => {
      if (!Array.from(event.dataTransfer?.types || []).includes(CARD_DRAG_TYPE)) return;
      event.preventDefault(); event.stopPropagation();
      const box = event.currentTarget.getBoundingClientRect();
      const after = event.clientY > box.top + box.height / 2;
      setDropAt(previous => previous?.id === card.id && previous.after === after ? previous : { id: card.id, after });
    },
    onDrop: event => {
      const movedId = event.dataTransfer?.getData(CARD_DRAG_TYPE);
      if (!movedId) return;
      event.preventDefault(); event.stopPropagation();
      const box = event.currentTarget.getBoundingClientRect();
      endDrag();
      void moveCard(movedId, card.id, event.clientY > box.top + box.height / 2);
    },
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
        if (Array.isArray(reply.cards)) { setQa({ status: reply.status || 'ready', cards: reply.cards, generatedAt: reply.generatedAt || null, careerSnapshotId: reply.careerSnapshotId || snapshotId, canUndo: !!reply.canUndo, canRedo: !!reply.canRedo, undoLabel: reply.undoLabel || '', redoLabel: reply.redoLabel || '' }); setSelectedId(null); }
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
        setQa({ status: reply.status || 'ready', cards: reply.cards, generatedAt: reply.generatedAt || null, careerSnapshotId: reply.careerSnapshotId || snapshotId, canUndo: !!reply.canUndo, canRedo: !!reply.canRedo, undoLabel: reply.undoLabel || '', redoLabel: reply.redoLabel || '' });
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
  const onDragOver = event => {
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault(); event.stopPropagation(); setDropActive(true);
  };
  const onDragLeave = event => { if (!event.currentTarget.contains(event.relatedTarget)) setDropActive(false); };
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
    // Alt and an arrow moves the question itself, for reordering without a mouse.
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const neighbour = visibleCards[index + (event.key === 'ArrowUp' ? -1 : 1)];
      if (neighbour && selected) void moveCard(selected.id, neighbour.id, event.key === 'ArrowDown');
      return;
    }
    const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: visibleCards.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = visibleCards[Math.min(visibleCards.length - 1, Math.max(0, target))];
    setAdding(false); setSelectedId(next.id);
    window.document.getElementById(`general-qa-option-${next.id}`)?.scrollIntoView?.({ block: 'nearest' });
  };

  const runHistory = async direction => {
    const allowed = direction === 'undo' ? qa.canUndo : qa.canRedo;
    if (!allowed || readOnly || mutating.current) return;
    setResult(null);
    try { await mutate(direction, 'foundation'); }
    catch (failure) { setResult({ kind: 'error', text: failure?.message || `Could not ${direction}. Try again.` }); }
  };
  const runHistoryRef = useRef(runHistory);
  useEffect(() => { runHistoryRef.current = runHistory; });
  useEffect(() => {
    if (!visible) return undefined;
    const onKeyDown = event => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const target = event.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      const key = event.key?.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        if (!qa.canUndo || readOnly || busy) return;
        event.preventDefault();
        void runHistoryRef.current('undo');
      } else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.metaKey)) {
        if (!qa.canRedo || readOnly || busy) return;
        event.preventDefault();
        void runHistoryRef.current('redo');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, qa.canUndo, qa.canRedo, readOnly, busy]);

  const canGenerate = !!snapshotId && !readOnly && !!window.electronAPI?.generateGeneralQa;
  const empty = cards.length === 0;
  // Cancelling returns focus to the button that opened the dialog.
  const closeRewrite = () => { setConfirmingRewrite(false); setTimeout(() => window.document.getElementById(REWRITE_NOTICE_ID)?.focus?.(), 0); };
  const closeClear = () => { setConfirmingClear(false); setTimeout(() => window.document.getElementById(MORE_BUTTON_ID)?.focus?.(), 0); };
  const canChoose = typeof window.interviewAppAPI?.chooseCareerFiles === 'function';
  const otherChoices = choices.filter(item => item.snapshotId !== snapshotId);
  const awaitingFirstLoad = firstLoad && loading && empty;
  const needsDrop = !chosen && empty && !awaitingFirstLoad;
  const writtenFrom = choices.find(item => item.snapshotId === qa.careerSnapshotId) || (qa.careerSnapshotId ? null : chosen);
  const progress = converting ? 'Converting files to text…' : importing ? 'Reading career files…' : '';
  const statsLine = [cards.length ? plural(cards.length, 'question') : '', stats.practised ? `${stats.practised} practised` : '', stats.empty ? `${stats.empty} without an answer` : ''].filter(Boolean).join(' · ');
  const startAdding = () => { setAdding(true); };
  const ownCardsLink = !adding && !readOnly && !awaitingFirstLoad && <button type="button" className={quietButton} onClick={startAdding}>or write your own cards</button>;

  // What the career files did, wherever the person is looking: progress, a failure, and only the rows worth checking.
  const careerStatus = <>
    {progress && <p role="status" className="text-xs text-amber-100">{progress}</p>}
    <div className="empty:hidden"><CareerConversionList rows={conversion} onOpen={token => { void window.interviewAppAPI?.revealConvertedCareerFile?.({ token }); }} /></div>
    {careerError && <p role="alert" className="text-xs text-amber-100">{careerError}</p>}
  </>;
  const chooseItem = close => <button type="button" role="menuitem" className={menuItemClass} disabled={!canChoose} onClick={() => { close(); void chooseFiles(); }}>{chosen ? 'Choose other files…' : 'Choose files…'}</button>;
  const careerChoiceItems = close => <>
    {otherChoices.map(item => <button key={item.snapshotId} type="button" role="menuitem" className={menuItemClass} title={item.label} onClick={() => { close(); setChoice(item.snapshotId); }}>{item.label}</button>)}
    {chooseItem(close)}
  </>;
  // The chip's Change menu: the other career data the app knows about, then a fresh choice of files.
  const changeMenu = <PopoverMenu label="Change career data" trigger="Change" triggerClassName={quietButton} disabled={readOnly}>{({ close }) => careerChoiceItems(close)}</PopoverMenu>;
  const moreMenu = <PopoverMenu id={MORE_BUTTON_ID} label="More General Q&A actions" trigger={<MoreHorizontal size={15} aria-hidden="true" />} triggerClassName="rounded-md border border-white/15 px-1.5 py-1 text-white/70 hover:bg-white/10" align="right" disabled={readOnly}>
    {({ close }) => <MoreMenuBody close={close} careerItems={careerChoiceItems} count={cards.length} disabled={readOnly || busy} onClear={() => setConfirmingClear(true)} />}
  </PopoverMenu>;
  return <section hidden={!visible} aria-label="General Q&A" data-testid="general-qa-view" data-career-drop className={visible ? '@container relative flex flex-col lg:h-full lg:min-h-0' : ''}
    onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
    {dropActive && !needsDrop && <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-emerald-300/70 bg-[#111018]/85 text-sm text-emerald-100">Drop to use these career files</div>}
    <header className="shrink-0 space-y-3 px-5 pb-3 pt-5 lg:px-6">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white"><BookOpen size={18} className="text-violet-300" aria-hidden="true" />General Q&A</h2>
          {needsDrop
            ? <p className="max-w-2xl text-sm text-white/60">Answers to the questions almost every interview asks, written from your career data.</p>
            : !empty && <p data-testid="general-qa-stats" className="text-xs tabular-nums text-white/60">{statsLine}</p>}
        </div>
        {(!empty || qa.canUndo || qa.canRedo) && <div className="flex shrink-0 items-center gap-1.5" role="group" aria-label="Undo and redo">
          <button type="button" className={`${buttonClass} flex items-center gap-1`} disabled={readOnly || busy || !qa.canUndo} aria-label={qa.undoLabel ? `Undo ${qa.undoLabel}` : 'Undo'} title={qa.undoLabel ? `Undo: ${qa.undoLabel} (⌘Z)` : 'Nothing to undo'} onClick={() => { void runHistory('undo'); }}><Undo2 size={13} aria-hidden="true" />Undo</button>
          <button type="button" className={`${buttonClass} flex items-center gap-1`} disabled={readOnly || busy || !qa.canRedo} aria-label={qa.redoLabel ? `Redo ${qa.redoLabel}` : 'Redo'} title={qa.redoLabel ? `Redo: ${qa.redoLabel} (⇧⌘Z)` : 'Nothing to redo'} onClick={() => { void runHistory('redo'); }}><Redo2 size={13} aria-hidden="true" />Redo</button>
        </div>}
      </div>

      {!awaitingFirstLoad && empty && !running && <UndoClear count={qa.undoCount} disabled={readOnly || busy} onUndo={() => mutate('undoClear', 'foundation')} />}

      {needsDrop && <div className={`space-y-2 rounded-lg border border-dashed px-4 py-5 ${dropActive ? 'border-emerald-300/80 bg-emerald-500/15' : 'border-white/20 bg-white/[0.03]'}`}>
        {progress ? null : <>
          <p className="text-sm font-medium text-white">{dropActive ? 'Drop to use these career files' : 'Drop your career files'}</p>
          <p className="text-xs text-white/60">Any format; use your original career notes, not application documents.</p>
          <button type="button" className={buttonClass} disabled={readOnly || !canChoose} onClick={() => { void chooseFiles(); }}>Choose files…</button>
        </>}
        {careerStatus}
      </div>}

      {!needsDrop && !awaitingFirstLoad && empty && chosen && <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5"><CareerChip choice={chosen} />{changeMenu}</div>
        {careerStatus}
        {running
          ? <div className="flex flex-wrap items-center gap-3"><p role="status" className="text-sm text-violet-100">Writing your General Q&A… this takes a few minutes.</p>
            <button type="button" className={buttonClass} disabled={cancelling} onClick={cancel}>{cancelling ? 'Cancelling…' : 'Cancel'}</button></div>
          : !readOnly && canGenerate && <div className="space-y-1.5">
            <button type="button" className={primaryButton} onClick={() => { void generate(false); }}>Generate General Q&A</button>
            <p className="text-xs text-white/60">Writes answers to the questions almost every interview asks, from this career data. Takes a few minutes.</p>
          </div>}
        {!running && ownCardsLink}
      </div>}

      {needsDrop && ownCardsLink}

      {!empty && <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {writtenFrom && <CareerChip choice={writtenFrom} prefix="Written from" />}
          {moreMenu}
        </div>
        {careerStatus}
        {differentCareer && !running && <p role="note" className="flex flex-wrap items-center gap-2 text-xs text-white/60">These questions were written from different career data than the one selected.
          {canGenerate && <button id={REWRITE_NOTICE_ID} type="button" className={buttonClass} onClick={() => setConfirmingRewrite(true)}>Write again</button>}</p>}
        {running && <div className="flex flex-wrap items-center gap-3"><p role="status" className="text-sm text-violet-100">Writing your General Q&A… this takes a few minutes.</p>
          <button type="button" className={buttonClass} disabled={cancelling} onClick={cancel}>{cancelling ? 'Cancelling…' : 'Cancel'}</button></div>}
      </div>}

      {result && !running && <div className="space-y-1" aria-live="polite">
        <p role={result.kind === 'error' ? 'alert' : 'status'} className={`text-sm ${result.kind === 'error' ? 'text-amber-200' : result.kind === 'success' ? 'text-emerald-200' : 'text-white/70'}`}>{result.text}</p>
        {result.warning && <p role="status" className="text-xs text-amber-100">{result.warning}</p>}
      </div>}
    </header>

    {(loading || loadError) && !awaitingFirstLoad && <div className="px-5 pb-2 lg:px-6">
      {loading && <p role="status" className="text-xs text-white/60">Loading General Q&A…</p>}
      {loadError && <p role="alert" className="text-xs text-amber-200">{loadError} <button type="button" className="underline" disabled={loading || busy} onClick={() => { void reload(); }}>Retry loading Q&A</button></p>}
    </div>}
    {awaitingFirstLoad && <p role="status" className="px-5 pb-2 text-xs text-white/60 lg:px-6">Loading General Q&A…</p>}

    {(!empty || adding) && <div ref={gridRef} className={`grid min-h-0 flex-1 gap-4 border-t border-white/10 px-5 pb-5 pt-4 lg:px-6 ${empty ? '' : '@3xl:grid-cols-[2fr_3fr]'}`}>
      {!empty && <div className="flex min-h-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {showSearch && <label className="relative min-w-[8rem] flex-1"><span className="sr-only">Search questions</span><Search size={13} className="pointer-events-none absolute left-2 top-2 text-white/40" aria-hidden="true" />
            <input type="search" className="w-full rounded-md border border-white/15 bg-[#0f0e14] py-1.5 pl-7 pr-2 text-xs text-white placeholder:text-white/40" placeholder="Search questions" aria-label="Search questions" value={query} onChange={event => setQuery(event.target.value)} /></label>}
          <button type="button" className={`${buttonClass} flex items-center gap-1`} disabled={readOnly || busy || adding} onClick={startAdding}><Plus size={12} aria-hidden="true" />Add card</button>
        </div>
        {filterKeys.length > 0 && <div role="group" aria-label="Filter questions" className="flex flex-wrap gap-1.5">
          {[['all', 'All'], ...FILTERS.filter(([key]) => filterKeys.includes(key))].map(([key, label]) => <button key={key} type="button" aria-pressed={activeFilter === key} className={`rounded-full px-2.5 py-1 text-[11px] focus-visible:outline-2 focus-visible:outline-violet-300 ${activeFilter === key ? 'bg-violet-500/25 text-white' : 'border border-white/10 text-white/60 hover:bg-white/5'}`} onClick={() => setFilter(key)}>{`${label} ${key === 'all' ? cards.length : filterCounts[key]}`}</button>)}
        </div>}
        {visibleCards.length > 0
          ? <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-white/10 max-h-80 lg:max-h-none"><ul role="listbox" tabIndex={0} aria-label="General questions" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="Drag a question to move it" aria-activedescendant={selected ? `general-qa-option-${selected.id}` : undefined} onKeyDown={onListKeyDown}
            className="min-h-0 flex-1 space-y-1 overflow-y-auto p-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet-300">
            {visibleCards.map(card => {
              const active = selected?.id === card.id;
              return <li key={card.id} id={`general-qa-option-${card.id}`} role="option" aria-selected={active} onClick={() => { setAdding(false); setSelectedId(card.id); showDetailWhenStacked(); }} {...dragProps(card)}
                className={`cursor-pointer rounded-md px-2.5 py-2 text-left ${active ? 'bg-violet-500/20 text-white' : 'text-white/75 hover:bg-white/5'} ${dragId === card.id ? 'opacity-50' : ''} ${dropAt?.id !== card.id || dragId === card.id ? '' : dropAt.after ? 'shadow-[0_2px_0_0_#c4b5fd]' : 'shadow-[0_-2px_0_0_#c4b5fd]'}`}>
                <div className="flex items-start gap-2"><p className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-5">{card.question}</p><PractisedCount count={card.practiced} /></div>
                {(noAnswer(card) || card.gap || card.author === 'user' || card.origin === 'user') && <p className="mt-1 flex flex-wrap gap-x-2 text-[10px]">
                  {noAnswer(card) && <span className="text-amber-500">no answer</span>}{card.gap && <span className="text-sky-200">honest gap</span>}{card.origin === 'user' ? <span className="text-white/45">added by you</span> : card.author === 'user' && <span className="text-white/45">edited by you</span>}</p>}
              </li>;
            })}
          </ul></div>
          : <p className="rounded-lg border border-dashed border-white/10 p-3 text-xs text-white/50">No question matches. Clear the search or choose All.</p>}
      </div>}

      <div ref={detailRef} className="min-h-0 min-w-0 scroll-mt-4 lg:overflow-y-auto" aria-label="Selected question" role="region">
        <div className="[&_.text-xs]:text-[0.8125rem] [&_.text-xs]:leading-5">
          {adding && <CardForm scope="foundation" card={NEW_CARD} busy={busy || readOnly} onCancel={() => setAdding(false)} onSave={async draft => { await mutate('add', 'foundation', draft); setAdding(false); }} />}
          {!adding && selected && <QaCard key={selected.id} card={selected} scope="foundation" company="" links={[]} mutate={mutate} busy={busy} readOnly={readOnly} alwaysOpen onDeleted={afterDelete}
            recallHiddenParts={selectedHiddenParts} onRecallChange={hiddenParts => setRecallStates(previous => ({ ...previous, [selected.id]: { answer: selectedAnswer, hiddenParts } }))} />}
          {!adding && !selected && !empty && <p className="p-3 text-sm text-white/50">Choose a question to read its answer.</p>}
        </div>
      </div>
    </div>}

    <ClearAll label="General Q&A" count={cards.length} open={confirmingClear} onClosed={closeClear} onClear={() => mutate('clear', 'foundation')}
      consequence="General Q&A is shared, so the cards go from every interview. Generate writes it again." />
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
