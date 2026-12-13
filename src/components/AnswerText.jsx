import React from 'react';
import { parseAnswer, parseInline } from './answerFormat';

const recallButtonClass = 'shrink-0 rounded px-1 text-[10px] text-violet-200 underline underline-offset-2 hover:text-white focus-visible:outline-2 focus-visible:outline-violet-300';

function Inline({ text }) {
  return parseInline(text).map((span, index) => {
    let node = span.text;
    if (span.italic) node = <em>{node}</em>;
    if (span.bold) node = <strong>{node}</strong>;
    return <React.Fragment key={index}>{node}</React.Fragment>;
  });
}

/** One paragraph, bullet or step with its own Show/Hide button; a hidden part shows a placeholder. */
function RecallPart({ label, hidden, enabled, onToggle, children }) {
  return <div className="flex items-start gap-2">
    {enabled && <button type="button" data-testid="qa-answer-part-toggle" className={recallButtonClass} aria-label={`${hidden ? 'Show' : 'Hide'} ${label}`} aria-expanded={!hidden} onClick={onToggle}>{hidden ? 'Show' : 'Hide'}</button>}
    <div data-testid="qa-answer-part-text" className="min-w-0 flex-1">{hidden ? <span className="text-white/45">Hidden</span> : children}</div>
  </div>;
}

/**
 * Renders a free-text answer (light Markdown subset) as React elements; never interprets HTML.
 * Each part can be hidden for recall practice. `partPrefix` is prepended to every part key so two
 * instances can share one `hiddenParts` array: each reads only its own keys and leaves the others untouched.
 */
export function AnswerText({ text, hiddenParts = [], onHiddenPartsChange, partPrefix = '' }) {
  const blocks = parseAnswer(text);
  if (!blocks.length) return null;
  const enabled = typeof onHiddenPartsChange === 'function';
  const all = Array.isArray(hiddenParts) ? hiddenParts.filter(key => typeof key === 'string') : [];
  const own = new Set(all.filter(key => key.startsWith(partPrefix)).map(key => key.slice(partPrefix.length)));
  const others = partPrefix ? all.filter(key => !key.startsWith(partPrefix)) : [];
  const change = next => onHiddenPartsChange([...others, ...next.map(key => `${partPrefix}${key}`)]);
  const allHidden = own.has('all');
  const toggle = key => change(own.has(key) ? [...own].filter(item => item !== key) : [...own, key]);
  const paragraphLabels = blocks.map((block, index) => block.type === 'bullets' || block.type === 'numbers' ? 0 : blocks.slice(0, index + 1).filter(item => item.type !== 'bullets' && item.type !== 'numbers').length);
  const part = (key, label, children) => <RecallPart label={label} hidden={allHidden || own.has(key)} enabled={enabled && !allHidden} onToggle={() => toggle(key)}>{children}</RecallPart>;
  return <div data-testid="qa-answer" className="space-y-2 text-sm">
    {enabled && <div role="group" aria-label="Answer recall controls" className="flex justify-end gap-2">
      <button type="button" className={recallButtonClass} onClick={() => change(['all'])}>Hide all</button>
      <button type="button" className={recallButtonClass} onClick={() => change([])}>Show all</button>
    </div>}
    {blocks.map((block, index) => {
      if (block.type === 'bullets') return <ul key={index} className="list-disc space-y-1 pl-5">{block.items.map((item, i) => <li key={i}>{part(`b${index}.${i}`, `bullet ${i + 1}`, <Inline text={item} />)}</li>)}</ul>;
      if (block.type === 'numbers') return <ol key={index} className="list-decimal space-y-1 pl-5">{block.items.map((item, i) => <li key={i}>{part(`n${index}.${i}`, `step ${i + 1}`, <Inline text={item} />)}</li>)}</ol>;
      return <React.Fragment key={index}>{part(`p${index}`, `paragraph ${paragraphLabels[index]}`, <p className="whitespace-pre-wrap"><Inline text={block.lines.join('\n')} /></p>)}</React.Fragment>;
    })}
  </div>;
}
