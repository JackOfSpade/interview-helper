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

function RecallPart({ partKey, label, hidden, enabled, onToggle, children }) {
  return <div className="flex items-start gap-2">
    {enabled && <button type="button" className={recallButtonClass} aria-label={`${hidden ? 'Show' : 'Hide'} ${label}`} aria-expanded={!hidden} data-testid="qa-answer-part-toggle" onClick={() => onToggle(partKey)}>{hidden ? 'Show' : 'Hide'}</button>}
    <div data-testid="qa-answer-part-text" className="min-w-0 flex-1">
      {hidden ? <span className="text-white/45">Hidden</span> : children}
    </div>
  </div>;
}

/** Renders a free-text answer (light Markdown subset) as React elements; never interprets HTML. */
export function AnswerText({ text, hiddenParts = [], onHiddenPartsChange }) {
  const blocks = parseAnswer(text);
  if (!blocks.length) return null;
  const recallEnabled = typeof onHiddenPartsChange === 'function';
  const hidden = new Set(Array.isArray(hiddenParts) ? hiddenParts : []);
  const allParts = [];
  const labels = new Map();
  let paragraphIndex = 0;
  let bulletIndex = 0;
  let stepIndex = 0;
  blocks.forEach((block, blockIndex) => {
    if (block.type === 'paragraph') {
      const key = `paragraph-${blockIndex}`;
      allParts.push(key);
      labels.set(key, `paragraph ${++paragraphIndex}`);
      return;
    }
    block.items.forEach((_, itemIndex) => {
      const isBullet = block.type === 'bullets';
      const key = `${isBullet ? 'bullet' : 'step'}-${blockIndex}-${itemIndex}`;
      allParts.push(key);
      labels.set(key, isBullet ? `bullet ${++bulletIndex}` : `step ${++stepIndex}`);
    });
  });
  const allHidden = allParts.length > 0 && allParts.every(key => hidden.has(key));
  const togglePart = key => onHiddenPartsChange(hidden.has(key) ? hiddenParts.filter(item => item !== key) : [...hiddenParts, key]);
  const setAllHidden = value => onHiddenPartsChange(value ? allParts : []);
  return <div data-testid="qa-answer" className="space-y-2 text-sm">
    {recallEnabled && <div className="flex items-center justify-end gap-2 text-[10px]" aria-label="Answer recall controls">
      <button type="button" className={recallButtonClass} disabled={allHidden} onClick={() => setAllHidden(true)}>Hide all</button>
      <button type="button" className={recallButtonClass} disabled={!hidden.size} onClick={() => setAllHidden(false)}>Show all</button>
    </div>}
    {blocks.map((block, index) => {
      if (block.type === 'bullets') return <ul key={index} className="list-disc pl-5">{block.items.map((item, i) => {
        const partKey = `bullet-${index}-${i}`;
        return <li key={partKey}><RecallPart partKey={partKey} label={labels.get(partKey)} hidden={hidden.has(partKey)} enabled={recallEnabled} onToggle={togglePart}><Inline text={item} /></RecallPart></li>;
      })}</ul>;
      if (block.type === 'numbers') return <ol key={index} className="list-decimal pl-5">{block.items.map((item, i) => {
        const partKey = `step-${index}-${i}`;
        return <li key={partKey}><RecallPart partKey={partKey} label={labels.get(partKey)} hidden={hidden.has(partKey)} enabled={recallEnabled} onToggle={togglePart}><Inline text={item} /></RecallPart></li>;
      })}</ol>;
      const partKey = `paragraph-${index}`;
      return <RecallPart key={partKey} partKey={partKey} label={labels.get(partKey)} hidden={hidden.has(partKey)} enabled={recallEnabled} onToggle={togglePart}><p className="whitespace-pre-wrap"><Inline text={block.lines.join('\n')} /></p></RecallPart>;
    })}
  </div>;
}
