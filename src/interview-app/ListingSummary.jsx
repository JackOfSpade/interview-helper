import React from 'react';

/** The selected job's listing summary; open until the brief is prepared (`folded`). */
export default function ListingSummary({ listing: { shown, retry }, folded }) {
  if (!shown) return null;
  return <details key={folded ? 'prepared' : 'open'} open={!folded} role="status" aria-label="Job listing summary" data-testid="listing-summary" className="rounded-md border border-white/10 bg-white/5 p-2 text-[11px] text-white/75">
      <summary className="cursor-pointer text-[10px] font-semibold uppercase text-white/45">The job at a glance</summary>
      {shown.status === 'loading' && <p className="mt-1 text-white/55">Summarising the listing…</p>}
      {shown.status === 'error' && <p className="mt-1 text-amber-100">The listing summary could not be written. <button type="button" className="underline" onClick={retry}>Try again</button></p>}
      {shown.status === 'ready' && <div className="mt-1"><p>{shown.summary.text}</p>{shown.summary.points.length > 0 && <ul className="mt-1 list-disc space-y-0.5 pl-4">{shown.summary.points.map((point, index) => <li key={index}>{point}</li>)}</ul>}</div>}
    </details>;
}
