import React, { useEffect, useRef } from 'react';
import { continueList, toggleList, wrapInline } from './answerFormat';

const fieldClass = 'mt-1 w-full rounded-md border border-white/15 bg-[#0f0e14] px-2 py-1.5 text-xs text-white';
const toolClass = 'rounded-md border border-white/15 px-2 py-0.5 text-xs hover:bg-blue-500/10 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-blue-400';
const isMac = () => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || '');

/** A labelled Answer textarea with a small formatting toolbar. `value`/`onChange(text)` are the answer text. */
export function AnswerEditor({ value, onChange, inputClass = fieldClass, label = 'Answer', disabled = false, onBlur }) {
  const ref = useRef(null);
  const pending = useRef(null);
  useEffect(() => {
    const target = pending.current;
    if (!target || !ref.current) return;
    pending.current = null;
    ref.current.focus();
    ref.current.setSelectionRange(target.selectionStart, target.selectionEnd);
  });
  const apply = result => {
    if (!result || disabled) return;
    pending.current = result;
    onChange(result.value);
    // The value may already equal the current one (no re-render): restore the selection right away too.
    if (ref.current && ref.current.value === result.value) {
      ref.current.focus();
      ref.current.setSelectionRange(result.selectionStart, result.selectionEnd);
    }
  };
  const selection = () => { const el = ref.current; return [el?.value ?? value, el?.selectionStart ?? value.length, el?.selectionEnd ?? value.length]; };
  const wrap = marker => apply(wrapInline(...selection(), marker));
  const list = kind => apply(toggleList(...selection(), kind));
  const onKeyDown = event => {
    if (disabled) return;
    if (event.nativeEvent?.isComposing || event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === 'b' || event.key === 'i')) {
      event.preventDefault();
      wrap(event.key === 'b' ? '**' : '*');
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const el = event.currentTarget;
    if (el.selectionStart !== el.selectionEnd) return;
    const result = continueList(el.value, el.selectionStart);
    if (result) { event.preventDefault(); apply(result); }
  };
  // The box is as tall as its text, so the whole answer shows and only the page around it scrolls.
  const boxClass = `${inputClass} field-sizing-content min-h-24 resize-none`;
  const mod = isMac() ? 'Cmd' : 'Ctrl';
  const keep = event => event.preventDefault();
  return <div className="text-xs">
    <div role="toolbar" aria-label="Answer formatting" className="flex gap-1">
      <button type="button" disabled={disabled} className={`${toolClass} font-bold`} aria-label="Bold" title={`Bold (${mod}+B)`} onMouseDown={keep} onClick={() => wrap('**')}>B</button>
      <button type="button" disabled={disabled} className={`${toolClass} italic`} aria-label="Italic" title={`Italic (${mod}+I)`} onMouseDown={keep} onClick={() => wrap('*')}>I</button>
      <button type="button" disabled={disabled} className={toolClass} aria-label="Bulleted list" title="Bulleted list" onMouseDown={keep} onClick={() => list('bullets')}>• List</button>
      <button type="button" disabled={disabled} className={toolClass} aria-label="Numbered list" title="Numbered list" onMouseDown={keep} onClick={() => list('numbers')}>1. List</button>
    </div>
    {label
      ? <label className="block">{label}<textarea ref={ref} disabled={disabled} className={boxClass} value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown} onBlur={onBlur} /></label>
      : <textarea ref={ref} aria-label="Answer" disabled={disabled} className={boxClass} value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown} onBlur={onBlur} />}
    <p className="mt-1 text-white/60">Write freely. "• " starts a bullet, "1. " a numbered item.</p>
  </div>;
}
