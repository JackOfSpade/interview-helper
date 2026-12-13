import React from 'react';
import { parseAnswer, parseInline } from './answerFormat';

function Inline({ text }) {
  return parseInline(text).map((span, index) => {
    let node = span.text;
    if (span.italic) node = <em>{node}</em>;
    if (span.bold) node = <strong>{node}</strong>;
    return <React.Fragment key={index}>{node}</React.Fragment>;
  });
}

/** Renders a free-text answer (light Markdown subset) as React elements; never interprets HTML. */
export function AnswerText({ text }) {
  const blocks = parseAnswer(text);
  if (!blocks.length) return null;
  return <div data-testid="qa-answer" className="space-y-2 text-sm">
    {blocks.map((block, index) => {
      if (block.type === 'bullets') return <ul key={index} className="list-disc space-y-1 pl-5">{block.items.map((item, i) => <li key={i}><Inline text={item} /></li>)}</ul>;
      if (block.type === 'numbers') return <ol key={index} className="list-decimal space-y-1 pl-5">{block.items.map((item, i) => <li key={i}><Inline text={item} /></li>)}</ol>;
      return <p key={index} className="whitespace-pre-wrap"><Inline text={block.lines.join('\n')} /></p>;
    })}
  </div>;
}
