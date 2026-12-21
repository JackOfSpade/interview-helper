import React, { useEffect, useRef } from 'react';
import { continueList, toggleList } from './answerFormat';

const toolClass = 'rounded-md px-1.5 py-1 hover:bg-blue-500/10 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-blue-400';
// The box is as tall as its text, so the whole answer shows and only the page around it scrolls.
const boxClass = 'field-sizing-content block w-full resize-none bg-transparent px-2 py-1.5 text-xs text-white focus:outline-none';

function ListIcon({ numbered }) {
  return <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="currentColor">
    {[3, 8, 13].map((y, index) => <React.Fragment key={y}>
      {numbered ? <text x="0" y={y + 2} fontSize="5.5" fontWeight="600">{index + 1}</text> : <circle cx="2" cy={y} r="1.4" />}
      <rect x="6" y={y - 0.6} width="10" height="1.2" rx="0.6" />
    </React.Fragment>)}
  </svg>;
}

/** A section's heading line, which also divides it from the one above. It folds the section when `onToggle` is given. */
function SectionBar({ title, heading, collapsed, onToggle, divided }) {
  const name = title.toLowerCase();
  const Title = heading ? 'h4' : 'span';
  return <div className={`flex select-none items-center gap-1 bg-white/5 px-1 py-0.5 ${divided ? 'border-t-2 border-white/15' : ''}`}>
    {onToggle
      ? <button type="button" className="w-5 rounded text-violet-200 hover:text-white focus-visible:outline-2 focus-visible:outline-violet-300" aria-label={`${collapsed ? 'Show' : 'Hide'} ${name}`} title={`${collapsed ? 'Show' : 'Hide'} ${name}`} aria-expanded={!collapsed} onClick={onToggle}>{collapsed ? '▸' : '▾'}</button>
      : <span className="w-1" />}
    <Title className="text-xs font-medium text-white/65">{title}</Title>
    {collapsed && <span className="text-white/45">⋯ Hidden</span>}
  </div>;
}

/**
 * One box holding every part of an answer, each under its own fixed divider, with one list toolbar for all of them.
 * `sections` is [{ key, title, value, onChange(text), onBlur, disabled, collapsed, onToggle }].
 */
export function AnswerEditor({ sections }) {
  const boxes = useRef({});
  const focused = useRef(null);
  const pending = useRef(null);
  const open = sections.filter(section => !section.collapsed);
  // The list buttons act on the box last typed in, or the last one showing (the answer).
  const target = () => open.find(section => section.key === focused.current) || open[open.length - 1];
  const restore = () => {
    const next = pending.current;
    const el = next && boxes.current[next.key];
    if (!el || el.value !== next.value) return;
    pending.current = null;
    el.focus();
    el.setSelectionRange(next.selectionStart, next.selectionEnd);
  };
  useEffect(restore);
  const apply = (section, result) => {
    if (!result || section.disabled) return;
    pending.current = { key: section.key, ...result };
    section.onChange(result.value);
    // The value may already equal the current one (no re-render): restore the selection right away too.
    restore();
  };
  const list = kind => {
    const section = target();
    const el = section && boxes.current[section.key];
    if (el) apply(section, toggleList(el.value, el.selectionStart, el.selectionEnd, kind));
  };
  const focusBox = (section, atEnd) => {
    const el = boxes.current[section.key];
    const caret = atEnd ? el.value.length : 0;
    el.focus();
    el.setSelectionRange(caret, caret);
  };
  const onKeyDown = (event, section) => {
    if (event.nativeEvent?.isComposing || event.isComposing) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const el = event.currentTarget;
    if (el.selectionStart !== el.selectionEnd) return;
    // The arrow keys carry the caret across a divider, as if this were one text.
    const step = event.key === 'ArrowUp' && el.selectionStart === 0 ? -1 : event.key === 'ArrowDown' && el.selectionStart === el.value.length ? 1 : 0;
    const neighbour = step && open[open.indexOf(section) + step];
    if (neighbour) { event.preventDefault(); focusBox(neighbour, step < 0); return; }
    if (event.key !== 'Enter' || section.disabled) return;
    const result = continueList(el.value, el.selectionStart);
    if (result) { event.preventDefault(); apply(section, result); }
  };
  const keep = event => event.preventDefault();
  const noTarget = open.every(section => section.disabled);
  return <div className="text-xs">
    <div className="overflow-hidden rounded-md border border-white/15 bg-[#0f0e14] focus-within:border-blue-400/60">
      <div role="toolbar" aria-label="Answer formatting" className="flex gap-1 border-b border-white/15 p-1">
        <button type="button" disabled={noTarget} className={toolClass} aria-label="Bullets" title="Bullets" onMouseDown={keep} onClick={() => list('bullets')}><ListIcon /></button>
        <button type="button" disabled={noTarget} className={toolClass} aria-label="Numbering" title="Numbering" onMouseDown={keep} onClick={() => list('numbers')}><ListIcon numbered /></button>
      </div>
      {sections.map((section, index) => <section key={section.key} aria-label={section.title}>
        <SectionBar title={section.title} heading={sections.length > 1} collapsed={section.collapsed} onToggle={section.onToggle} divided={index > 0} />
        {!section.collapsed && <textarea
          ref={el => { boxes.current[section.key] = el; }} aria-label={section.title} className={`${boxClass} ${section.key === 'answer' ? 'min-h-24' : 'min-h-12'}`}
          value={section.value} disabled={section.disabled} onChange={event => section.onChange(event.target.value)}
          onFocus={() => { focused.current = section.key; }} onKeyDown={event => onKeyDown(event, section)} onBlur={section.onBlur} />}
      </section>)}
    </div>
    <p className="mt-1 text-white/60">Write freely. "• " starts a bullet, "1. " a numbered item.</p>
  </div>;
}
