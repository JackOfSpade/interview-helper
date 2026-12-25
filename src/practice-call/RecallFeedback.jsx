import React, { useState } from 'react';
import { essentialParts, needsWork } from './recallModel.js';

const RING = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300';
const RESULTS = Object.freeze({
  self: { label: 'You said it', tone: 'bg-emerald-500/20 text-emerald-100' },
  partly: { label: 'Partly', tone: 'bg-amber-500/20 text-amber-100' },
  reminded: { label: 'Needed a reminder', tone: 'bg-amber-500/20 text-amber-100' },
  wand: { label: 'The wand said it', tone: 'bg-sky-500/20 text-sky-100' },
  missed: { label: 'Never said', tone: 'bg-red-500/20 text-red-100' },
});
const SIDE_DETAIL = Object.freeze({ label: 'Side detail, fine to leave out', tone: 'bg-white/10 text-white/60' });
const linkClass = `rounded text-sm text-violet-200 underline underline-offset-2 hover:text-violet-100 disabled:opacity-40 ${RING}`;

function whenText(progress) {
  if (!progress) return '';
  if (progress.ready) return 'Ready for a mock interview';
  if (!progress.due) return 'Try it again today';
  const [year, month, day] = progress.due.split('-').map(Number);
  return `Comes back ${new Date(year, month - 1, day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`;
}

/** One question: what was remembered, part by part, then how the answer was put. What was left out is asked about first; its text is a click away. */
export function RecallQuestion({ feedback, index, onOverrule, heading = true }) {
  const question = feedback.questions[index];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = async (target) => {
    setBusy(true); setError('');
    try { const reply = await onOverrule({ question: index, ...target }); if (reply?.error) setError(reply.error); }
    catch { setError('That could not be saved. Try again.'); }
    setBusy(false);
  };
  return <section aria-label={question.asked} data-recall-question={index} className="space-y-3 rounded-xl border border-white/10 bg-white/5 p-4">
    {heading && <h3 className="text-lg leading-snug text-white">{question.asked}</h3>}
    {!question.reached ? <p className="text-base text-white/55">The call ended before this one.</p>
      : !question.answered ? <p className="text-base text-white/55">You did not answer this one, so it is not counted.</p> : <>
        {question.progress && <p data-recall-when="true" className="text-sm text-white/60">{whenText(question.progress)}</p>}
        <ul className="space-y-2.5">{question.parts.map((part, at) => {
          const side = part.essential === false && part.result !== 'self';
          const shown = side ? SIDE_DETAIL : RESULTS[part.result] || RESULTS.missed;
          return <li key={at} data-recall-part={part.result} className="space-y-1">
            <p className="flex flex-wrap items-center gap-2 text-base text-white/90"><span className={`rounded-full px-2.5 py-0.5 text-xs ${shown.tone}`}>{shown.label}</span>{part.result !== 'self' && !side && part.ask ? part.ask : part.cue}
              {onOverrule && !side && (part.was || ['partly', 'reminded', 'missed'].includes(part.result)) && <button type="button" disabled={busy} className={linkClass} onClick={() => { void change({ part: at }); }}>{part.was ? 'Undo' : 'I did say this'}</button>}</p>
            {part.result !== 'self' && <details className="border-l-2 border-white/15 pl-3 text-base leading-relaxed text-white/75"><summary className={`cursor-pointer rounded text-sm text-white/60 ${RING}`}>Show this part of your answer</summary>{part.note && <span className="block text-amber-100">Missing: {part.note}</span>}{part.text}</details>}
          </li>;
        })}</ul>
        {question.wrong.length > 0 && <ul aria-label="Details to fix" className="space-y-1.5">{question.wrong.map((item, at) => <li key={at} className={`text-base ${item.dismissed ? 'text-white/45' : 'text-red-100'}`}>
          You said “{item.said}”; your answer says “{item.correct}”.{item.fixed ? ' You put it right later.' : ''} {onOverrule && <button type="button" disabled={busy} className={linkClass} onClick={() => { void change({ wrong: at }); }}>{item.dismissed ? 'Undo' : 'I had it right'}</button>}
        </li>)}</ul>}
        {error && <p role="alert" className="text-sm text-red-100">{error}</p>}
        {question.order && <p className="text-base leading-relaxed text-white/80"><span className="text-white/50">How it flowed: </span>{question.order}</p>}
        {question.recited && <p className="text-base leading-relaxed text-white/80"><span className="text-white/50">Sounded recited: </span>{question.recited}</p>}
      </>}
    <details className="text-sm text-white/70"><summary className={`cursor-pointer rounded ${RING}`}>Your saved answer</summary><p className="mt-1.5 whitespace-pre-line text-base leading-relaxed text-white/80">{question.answer}</p></details>
  </section>;
}

/** The feedback page of a recall interview: what was remembered first, then how it was spoken. */
export function RecallOverview({ feedback, onOverrule, onRetry }) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const counted = feedback.questions.filter(question => question.reached && question.answered);
  const parts = counted.flatMap(question => essentialParts(question.parts));
  const own = parts.filter(part => part.result === 'self').length;
  const retry = async () => {
    setStarting(true); setError('');
    try { const reply = await onRetry(); if (reply?.error) setError(reply.error); } catch { setError('The interview could not start. Try again.'); }
    setStarting(false);
  };
  const delivery = feedback.delivery || {};
  return <div data-recall-overview="true" className="mx-auto w-full max-w-3xl space-y-5">
    <div className="flex flex-wrap items-center gap-4">
      <div className="min-w-0 flex-1">
        <h2 className="text-2xl font-normal text-white">What you remembered</h2>
        <p data-recall-total="true" className="text-sm text-white/55">{parts.length ? `${own} of ${parts.length} main parts said without help.${own < parts.length ? ' For the rest, try to answer the question beside each one before you look.' : ''}` : 'No question was answered on this call.'}</p>
      </div>
      {onRetry && feedback.questions.some(needsWork) && <button type="button" onClick={() => { void retry(); }} disabled={starting} className={`rounded-full bg-[#1a73e8] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#1b66c9] disabled:opacity-50 ${RING}`}>{starting ? 'Starting…' : 'Retry what I missed'}</button>}
    </div>
    {(error || feedback.progressError) && <p role="alert" className="text-sm text-red-100">{error || feedback.progressError}</p>}
    {feedback.questions.map((question, index) => <RecallQuestion key={question.cardId} feedback={feedback} index={index} onOverrule={onOverrule} />)}
    <section aria-label="How you spoke" className="space-y-2 rounded-xl border border-white/10 bg-white/5 p-4">
      <h3 className="text-lg text-white">How you spoke</h3>
      <p className="whitespace-pre-line text-base leading-relaxed text-white/90">{delivery.summary}</p>
      {[['Pace', delivery.pace], ['Pauses', delivery.pauses], ['Fillers', delivery.fillers]].filter(([, value]) => value).map(([label, value]) => <p key={label} className="text-base leading-relaxed text-white/80"><span className="text-white/50">{label}: </span>{value}</p>)}
    </section>
  </div>;
}
