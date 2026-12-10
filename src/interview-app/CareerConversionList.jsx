import React from 'react';

const METHOD_LABEL = { machine_extracted: 'machine-extracted text, check it', passthrough: 'text file used as is', ai: 'copied out by Claude', decoded: 'decoded locally', document: 'read from the document', 'pdf-text-layer': 'machine-extracted text layer' };
const NEEDS_CHECKING = new Set(['machine_extracted', 'pdf-text-layer', 'ai']);

/** A clean conversion needs no row: only a failure, text to check, or a note is worth the person's attention. */
const conversionRowShown = row => !row.ok || NEEDS_CHECKING.has(row.method) || !!row.note;

/** Per-file outcome of converting the dropped career files to text. Only rows worth checking are listed; clean ones stay reachable (to open their text) under a collapsed line. */
export function CareerConversionList({ rows, onOpen }) {
  const all = Array.isArray(rows) ? rows : [];
  const shown = all.filter(conversionRowShown);
  const clean = all.filter(row => !conversionRowShown(row) && row.ok && row.token);
  if (!shown.length && !clean.length) return null;
  return (
    <>
    {shown.length > 0 && <ul className="space-y-1 text-xs" aria-label="Career file conversion">
      {shown.map((row, index) => (
        <li key={`${row.name}:${index}`} className={row.ok ? 'text-emerald-200' : 'text-amber-100'}>
          <span className="font-medium">{row.name}</span>{' · '}
          {row.ok ? `converted to text${METHOD_LABEL[row.method] ? ` (${METHOD_LABEL[row.method]})` : row.method ? ` (${row.method})` : ''}` : `not converted: ${row.reason}`}
          {row.ok && row.token && <>{' '}<button type="button" className="underline" onClick={() => onOpen?.(row.token)} aria-label={`Open converted text for ${row.name}`}>Open text</button></>}
          {row.ok && row.note && <span className="block opacity-80">{row.note}</span>}
        </li>
      ))}
    </ul>}
    {clean.length > 0 && <details className="text-xs text-white/60">
      <summary className="cursor-pointer">{clean.length === 1 ? '1 file converted' : `${clean.length} files converted`}</summary>
      <ul className="mt-1 space-y-1" aria-label="Converted career files">
        {clean.map((row, index) => <li key={`${row.name}:${index}`}><span className="font-medium">{row.name}</span>{' '}<button type="button" className="underline" onClick={() => onOpen?.(row.token)} aria-label={`Open converted text for ${row.name}`}>Open text</button></li>)}
      </ul>
    </details>}
    </>
  );
}
