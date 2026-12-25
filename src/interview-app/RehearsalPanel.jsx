import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { buttonClass } from '../components/QaCards';
import { callLengthMs } from '../practice-call/replayModel.js';
import { RehearsalStart } from './RehearsalStart';
import { GENERAL_SET, livePicks, pickOf, setLine, setTitle, sourcesOf, standing } from './rehearsalModel';
import { interviewTitle } from './sessions';

const MIN_QUESTIONS_FOR_SEARCH = 8;
const LOAD_FAILED = 'Your saved questions could not be loaded.';
const quiet = 'text-xs text-white/55 underline-offset-2 hover:text-white hover:underline focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-40';
const TONES = { Due: 'text-amber-200', Ready: 'text-emerald-200' };

/** One set of saved questions: its heading opens and closes it, each question is a box to tick. */
function QuestionSet({ set, title, picks, full, open, onOpen, onToggle, onPickAll, shown }) {
  const missing = set.questions.filter(question => !picks.includes(question.id)).length;
  const Arrow = open ? ChevronDown : ChevronRight;
  return <section aria-label={title} className="rounded-lg border border-white/10">
    <div className="flex items-center gap-2 px-3 py-2">
      <h3 className="min-w-0 flex-1"><button type="button" aria-expanded={open} className="flex w-full items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-violet-300" onClick={onOpen}>
        <Arrow size={14} className="shrink-0 text-white/50" aria-hidden="true" /><span className="min-w-0 truncate text-sm font-medium text-white" title={title}>{title}</span>
        {!set.unreadable && <span className="shrink-0 text-[11px] tabular-nums text-white/55">{setLine(set, picks)}</span>}
      </button></h3>
      {onPickAll && missing > 0 && <button type="button" className={`${quiet} shrink-0`} aria-label={`Pick all of ${title}`} onClick={onPickAll}>Pick all</button>}
    </div>
    {open && <div className="border-t border-white/10 p-1.5">
      {set.unreadable && <p role="alert" className="px-1.5 py-1 text-xs text-amber-200">These questions could not be read.</p>}
      <ul>{shown.map((question) => {
        const picked = picks.includes(question.id);
        const where = standing(question);
        return <li key={question.id}><label className={`flex items-start gap-2 rounded-md px-1.5 py-1.5 text-[13px] leading-5 ${picked ? 'bg-violet-500/15 text-white' : full ? 'text-white/40' : 'cursor-pointer text-white/75 hover:bg-white/5'}`}>
          <input type="checkbox" className="mt-1 shrink-0 accent-violet-400" checked={picked} disabled={!picked && full} onChange={() => onToggle(question.id)} />
          <span className="min-w-0 flex-1">{question.question}</span>
          <span className={`shrink-0 text-[11px] ${TONES[where] || 'text-white/45'}`}>{where}</span>
        </label></li>;
      })}</ul>
      {set.unanswered > 0 && <p className="px-1.5 py-1 text-[11px] text-white/45">{set.unanswered} more {set.unanswered === 1 ? 'has' : 'have'} no answer to learn yet.</p>}
    </div>}
  </section>;
}

/** Earlier calls of this rehearsal, each opening its feedback. */
function PastRehearsals({ calls, onOpen }) {
  return <div role="group" aria-label="Past rehearsals" className="space-y-1">
    <p className="text-[11px] font-medium text-white/60">Past rehearsals</p>
    <ul className="space-y-1">{calls.map((call) => {
      const date = Number.isFinite(call.startedAt) ? new Date(call.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Undated';
      const count = call.recall?.questions;
      const minutes = Math.max(1, Math.round(callLengthMs(call) / 60000));
      const label = [date, `${minutes} min`, count ? `${count} question${count === 1 ? '' : 's'}` : '', call.recall?.parts ? `${call.recall.own} of ${call.recall.parts} parts remembered` : ''].filter(Boolean).join(' · ');
      return <li key={call.callId} className="flex items-start justify-between gap-2 text-[11px] text-white/70"><span className="min-w-0">{label}</span>
        <button type="button" className={`${buttonClass} shrink-0`} aria-label={`Open the rehearsal of ${date}`} onClick={() => onOpen(call.callId)}>Open</button></li>;
    })}</ul>
  </div>;
}

/**
 * One rehearsal: pick questions from General Q&A and any interview, then say the answers from memory in a call. `data`
 * holds the picked questions (`rehearsalPicks`) and the sets they are in, which name it (`rehearsalSources`).
 */
export const RehearsalPanel = React.memo(function RehearsalPanel({ id, data, sessions, visible, onPatch, onOpenGeneral }) {
  // null until the first load: { sets, suggested, max }
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState('');
  const [calls, setCalls] = useState([]);
  const [callError, setCallError] = useState('');
  const [query, setQuery] = useState('');
  const [opened, setOpened] = useState({});
  const sequence = useRef(0);

  const reload = useCallback(async () => {
    const request = sequence.current += 1;
    const [questions, past] = await Promise.allSettled([window.electronAPI?.recallQuestions?.(), window.electronAPI?.listPracticeCalls?.({ nodeId: id })]);
    if (request !== sequence.current) return;
    if (Array.isArray(questions.value?.sets)) { setSaved(questions.value); setError(''); } else setError(questions.value?.error || questions.reason?.message || LOAD_FAILED);
    if (Array.isArray(past.value)) setCalls(past.value);
  }, [id]);
  useEffect(() => {
    if (!visible) return undefined;
    const initial = setTimeout(() => { void reload(); }, 0);
    const changed = () => { void reload(); };
    const events = ['focus', 'general-qa-changed', 'interview-qa-changed'];
    for (const name of events) window.addEventListener(name, changed);
    const unsubscribe = window.interviewAppAPI?.onInterviewQaChanged?.(changed);
    return () => { clearTimeout(initial); sequence.current += 1; unsubscribe?.(); for (const name of events) window.removeEventListener(name, changed); };
  }, [visible, reload]);

  const sets = useMemo(() => saved?.sets || [], [saved]);
  const known = useMemo(() => new Map(sets.flatMap(set => set.questions.map(question => [question.id, question]))), [sets]);
  // A picked question that was deleted, lost its answer or gave its id to another one is no longer asked.
  const picks = useMemo(() => livePicks(data.rehearsalPicks, known), [data.rehearsalPicks, known]);
  const max = saved?.max || 0;
  const full = picks.length >= max;
  const nameOf = set => setTitle(set, sessions, interviewTitle);
  const kept = useCallback(ids => ({ rehearsalPicks: ids.map(cardId => pickOf(known.get(cardId))), rehearsalSources: sourcesOf(ids, sets) }), [known, sets]);
  // What was edited or deleted since reaches what is kept. A pick that is not there now stays until the picks are changed: its answer may be half written.
  useEffect(() => {
    if (!saved || sets.some(set => set.unreadable)) return;
    const next = kept(picks);
    const live = new Map(next.rehearsalPicks.map(item => [item.id, item]));
    next.rehearsalPicks = (data.rehearsalPicks || []).map(item => live.get(item.id) || item);
    if (JSON.stringify(next) !== JSON.stringify({ rehearsalPicks: data.rehearsalPicks || [], rehearsalSources: data.rehearsalSources || [] })) onPatch(next);
  }, [saved, sets, picks, kept, data.rehearsalPicks, data.rehearsalSources, onPatch]);
  const openWith = (set, ids) => opened[set.id] ?? (set.id === GENERAL_SET || sets.length === 1 || !!set.unreadable || set.questions.some(question => ids.includes(question.id)));
  const pick = (next) => {
    // A set opened by its picks stays open when the last of them is taken away.
    const open = sets.filter(set => openWith(set, [...picks, ...next])).map(set => [set.id, true]);
    setOpened(previous => ({ ...previous, ...Object.fromEntries(open) }));
    onPatch(kept(next));
  };
  const toggle = cardId => pick(picks.includes(cardId) ? picks.filter(item => item !== cardId) : [...picks, cardId]);
  const openPast = async (callId) => {
    setCallError('');
    try { const reply = await window.electronAPI.openPracticeReplay({ nodeId: id, callId }); if (reply?.success === false) setCallError(reply.error); }
    catch { setCallError('That rehearsal could not be opened.'); }
  };

  const showSearch = known.size >= MIN_QUESTIONS_FOR_SEARCH;
  const needle = showSearch ? query.trim().toLocaleLowerCase() : '';
  const shownOf = set => (needle ? set.questions.filter(question => question.question.toLocaleLowerCase().includes(needle)) : set.questions);
  const visibleSets = needle ? sets.filter(set => shownOf(set).length) : sets;
  const isOpen = set => !!needle || openWith(set, picks);
  const suggested = saved?.suggested || [];
  const canSuggest = suggested.length > 0 && (suggested.length !== picks.length || suggested.some(cardId => !picks.includes(cardId)));

  return <div className="flex flex-col lg:h-full lg:min-h-0 lg:flex-row">
    <div className="min-w-0 flex-1 p-4 lg:overflow-y-auto"><div className="max-w-2xl space-y-3">
      {error && <p role="alert" className="text-xs text-amber-200">{error} <button type="button" className="underline" onClick={() => { void reload(); }}>Try again</button></p>}
      {!saved && !error && <p role="status" className="text-xs text-white/60">Loading your questions…</p>}
      {saved && !sets.length && <div className="space-y-2">
        <p className="text-sm text-white/75">There are no saved questions yet. Write your General Q&A, or prepare an interview, then pick what to rehearse here.</p>
        <button type="button" className={buttonClass} onClick={onOpenGeneral}>Open General Q&A</button>
      </div>}
      {sets.length > 0 && <>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="min-w-0 flex-1 text-sm text-white/75">{full ? `That is ${max}, the most for one rehearsal.` : 'Pick the questions to say from memory.'}</p>
          {canSuggest && <button type="button" className={buttonClass} title="What is due today, then answers you have not learned yet" onClick={() => pick(suggested)}>Pick for me</button>}
        </div>
        {showSearch && <label className="relative block"><span className="sr-only">Search questions</span><Search size={13} className="pointer-events-none absolute left-2 top-2 text-white/40" aria-hidden="true" />
          <input type="search" className="w-full rounded-md border border-white/15 bg-[#0f0e14] py-1.5 pl-7 pr-2 text-xs text-white placeholder:text-white/40" placeholder="Search questions" value={query} onChange={event => setQuery(event.target.value)} /></label>}
        {visibleSets.map((set) => {
          const missing = set.questions.filter(question => !picks.includes(question.id)).map(question => question.id);
          return <QuestionSet key={set.id} set={set} title={nameOf(set)} picks={picks} full={full} shown={shownOf(set)} open={isOpen(set)} onToggle={toggle}
            onOpen={() => { if (!needle) setOpened(previous => ({ ...previous, [set.id]: !isOpen(set) })); }}
            onPickAll={!needle && picks.length + missing.length <= max ? () => pick([...picks, ...missing]) : null} />;
        })}
        {!visibleSets.length && <p className="text-xs text-white/50">No question matches.</p>}
      </>}
    </div></div>
    {(picks.length > 0 || calls.length > 0) && <aside aria-label="This rehearsal" className="sticky bottom-0 max-h-[45vh] space-y-4 overflow-y-auto border-t border-white/10 bg-[#111018] p-4 lg:static lg:h-full lg:max-h-none lg:w-[380px] lg:shrink-0 lg:border-l lg:border-t-0">
      {picks.length > 0 && <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-3"><RehearsalStart nodeId={id} cardIds={picks} onStarted={() => { void reload(); }} />
          <p data-testid="rehearsal-count" className="text-xs tabular-nums text-white/60">{picks.length} question{picks.length === 1 ? '' : 's'}</p>
          <button type="button" className={quiet} onClick={() => pick([])}>Clear</button></div>
        <ul aria-label="Picked questions" className="space-y-1">{picks.map(cardId => <li key={cardId} className="flex items-start gap-2 text-xs leading-5 text-white/80"><span className="min-w-0 flex-1">{known.get(cardId).question}</span>
          <button type="button" className="mt-0.5 shrink-0 text-white/40 hover:text-white focus-visible:outline-2 focus-visible:outline-violet-300" aria-label={`Remove ${known.get(cardId).question}`} onClick={() => toggle(cardId)}><X size={13} aria-hidden="true" /></button></li>)}</ul>
      </div>}
      {callError && <p role="alert" className="text-xs text-amber-200">{callError}</p>}
      {calls.length > 0 && <PastRehearsals calls={calls} onOpen={callId => { void openPast(callId); }} />}
    </aside>}
  </div>;
});
