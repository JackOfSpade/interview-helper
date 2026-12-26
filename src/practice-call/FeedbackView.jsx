import React from 'react';
import { KIND_LABELS } from './replayModel.js';

// The whole of a call's written feedback, under the replay's overview, which already shows the score,
// the summary and what to work on first.

const scoreTone = score => (typeof score !== 'number' ? 'text-white/50' : score >= 8 ? 'text-emerald-200' : score >= 5 ? 'text-amber-100' : 'text-red-200');
const Score = ({ value }) => (typeof value === 'number' ? <span className={`text-[11px] font-semibold ${scoreTone(value)}`}>{value}/10</span> : null);
// Communication notes that need spoken answers to mean anything.
const SPOKEN_ONLY_NOTES = new Set(['pace', 'pauses', 'confidence', 'filler', 'fillers']);

// A technical-topic card's stored text is an instruction to the interviewer; the reader sees "Technical topic: <topic>" (the stored text stays the card's identity).
function questionLabel(question) {
  const hit = /^\[Technical topic[^\]]*\]\s*([\s\S]*?)\.?\s*If you pick this[\s\S]*$/u.exec(String(question ?? ''));
  return hit ? `Technical topic: ${hit[1].trim()}` : question;
}

export function FeedbackView({ feedback, typedOnly = false }) {
  if (!feedback) return null;
  const all = feedback.planned || [];
  const unasked = all.filter(item => !item.asked);
  const planned = all.filter(item => item.asked).sort((a, b) => (a.score ?? 11) - (b.score ?? 11));
  const communication = Object.entries(feedback.communication || {}).filter(([key, text]) => text && !(typedOnly && SPOKEN_ONLY_NOTES.has(key)));
  return <div className="space-y-2" data-testid="practice-feedback">
    {(planned.length > 0 || unasked.length > 0) && <div><p className="text-[10px] font-semibold uppercase text-white/45">Planned questions · weakest first</p><ul className="space-y-1.5">{planned.map((item, index) => <li key={index} className="break-inside-avoid rounded-md border border-white/10 bg-black/20 p-1.5">
      <p className="text-[11px] text-white/85"><Score value={item.score} /> {item.score != null ? '· ' : ''}{questionLabel(item.question)}</p>
      <section className="practice-memorized" aria-label="Memorized answer"><p className="text-[10px] font-semibold uppercase text-white/40">Memorized answer</p>
        {item.covered && <p className="text-[11px] text-white/70">{item.covered}</p>}
        {item.adapted && <p className="text-[11px] text-white/70">Adapting: {item.adapted}</p>}
        {item.improve && <p className="text-[11px] text-amber-100">Practice: {item.improve}</p>}
        {!item.covered && !item.adapted && !item.improve && <p className="text-[11px] text-white/45">No notes.</p>}</section>
      {item.extension && <details className="practice-extension text-[11px] text-white/60"><summary className="cursor-pointer">Optional extension</summary>
        <p className="text-[10px] text-white/45">Say this only if you can back it with a real example.</p>
        <p>{item.extension}</p></details>}
    </li>)}</ul>
      {unasked.length > 0 && <details data-testid="practice-unasked" className="mt-1.5 text-[11px] text-white/60"><summary className="cursor-pointer">{unasked.length === 1 ? '1 prepared question was not asked' : `${unasked.length} prepared questions were not asked`}</summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">{unasked.map((item, index) => <li key={index}>{questionLabel(item.question)}</li>)}</ul></details>}</div>}
    {feedback.moments?.length > 0 && <div><p className="text-[10px] font-semibold uppercase text-white/45">Rest of the call</p><ul className="space-y-1">{feedback.moments.map((item, index) => <li key={index} className="text-[11px] text-white/75"><span className="text-violet-200">{KIND_LABELS[item.kind] || item.kind}</span> <Score value={item.score} /> · {item.prompt}{item.note ? <span className="text-white/60"> — {item.note}</span> : null}</li>)}</ul></div>}
    {communication.length > 0 && <div><p className="text-[10px] font-semibold uppercase text-white/45">Communication</p><ul className="space-y-0.5">{communication.map(([key, text]) => <li key={key} className="text-[11px] text-white/75"><span className="capitalize text-violet-200">{key}</span>: {text}</li>)}</ul></div>}
  </div>;
}
