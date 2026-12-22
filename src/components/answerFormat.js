// Pure editing helpers for the free-text answer format (a light Markdown subset). No React, no HTML.
const BULLET_PREFIX_RE = /^[•*-] /u;
const NUMBER_PREFIX_RE = /^\d+\. /u;

/** Bullets or numbers on every line the selection touches; removes them when all non-empty lines already have it. */
export function toggleList(value, start, end, kind) {
  const prefixRe = kind === 'numbers' ? NUMBER_PREFIX_RE : BULLET_PREFIX_RE;
  const s = Math.max(0, Math.min(start, value.length));
  const e = Math.max(s, Math.min(end ?? s, value.length));
  const blockStart = s > 0 ? value.lastIndexOf('\n', s - 1) + 1 : 0;
  const lastChar = e > s && value[e - 1] === '\n' ? e - 1 : e;
  const nl = value.indexOf('\n', lastChar);
  const blockEnd = nl === -1 ? value.length : nl;
  const lines = value.slice(blockStart, blockEnd).split('\n');
  const filled = lines.filter(line => line.trim());
  const remove = filled.length > 0 && filled.every(line => prefixRe.test(line));
  let counter = 0;
  let offset = blockStart;
  const out = [];
  const shifts = [];
  for (const line of lines) {
    const old = (line.match(BULLET_PREFIX_RE) || line.match(NUMBER_PREFIX_RE) || [''])[0];
    let next = line;
    let prefix = old;
    if (filled.length ? line.trim() !== '' : true) {
      const bare = line.slice(old.length);
      counter += 1;
      prefix = remove ? '' : kind === 'numbers' ? `${counter}. ` : '• ';
      next = prefix + bare;
    }
    out.push(next);
    shifts.push({ at: offset, oldLen: old.length, newLen: prefix.length });
    offset += line.length + 1;
  }
  const move = position => shifts.reduce((total, { at, oldLen, newLen }) => {
    if (position < at) return total;
    const inside = position - at;
    return total + (inside >= oldLen ? newLen - oldLen : Math.min(inside, newLen) - inside);
  }, position);
  return { value: value.slice(0, blockStart) + out.join('\n') + value.slice(blockEnd), selectionStart: move(s), selectionEnd: move(e) };
}

/** Enter inside a list: continue it, or end it on an empty item. Null when the line is not a list item. */
export function continueList(value, caret) {
  const text = String(value ?? '');
  const c = Math.max(0, Math.min(caret, text.length));
  const lineStart = c > 0 ? text.lastIndexOf('\n', c - 1) + 1 : 0;
  const nl = text.indexOf('\n', c);
  const lineEnd = nl === -1 ? text.length : nl;
  const line = text.slice(lineStart, lineEnd);
  const bullet = /^([•*-] )(.*)$/u.exec(line);
  const number = bullet ? null : /^(\d+)\. (.*)$/u.exec(line);
  if (!bullet && !number) return null;
  const prefix = bullet ? bullet[1] : `${number[1]}. `;
  const rest = bullet ? bullet[2] : number[2];
  if (!rest.trim()) {
    return { value: text.slice(0, lineStart) + text.slice(lineEnd), selectionStart: lineStart, selectionEnd: lineStart };
  }
  if (c < lineStart + prefix.length) return null;
  const next = bullet ? prefix : `${Number(number[1]) + 1}. `;
  const inserted = `\n${next}`;
  const position = c + inserted.length;
  return { value: text.slice(0, c) + inserted + text.slice(c), selectionStart: position, selectionEnd: position };
}
