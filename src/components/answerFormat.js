// Pure helpers for the free-text answer format (a light Markdown subset). No React, no HTML.
const BULLET_RE = /^([•*-]) (.*)$/u;
const NUMBER_RE = /^\d+\. (.*)$/u;
const BULLET_PREFIX_RE = /^[•*-] /u;
const NUMBER_PREFIX_RE = /^\d+\. /u;

/** Splits text into paragraph / bullet-list / numbered-list blocks. */
export function parseAnswer(text) {
  const blocks = [];
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    if (!line.trim()) { current = null; continue; }
    const bullet = BULLET_RE.exec(line);
    const number = bullet ? null : NUMBER_RE.exec(line);
    const type = bullet ? 'bullets' : number ? 'numbers' : 'paragraph';
    const item = bullet ? bullet[2] : number ? number[1] : line;
    if (!current || current.type !== type) {
      current = type === 'paragraph' ? { type, lines: [] } : { type, items: [] };
      blocks.push(current);
    }
    (type === 'paragraph' ? current.lines : current.items).push(item);
  }
  return blocks;
}

/** Splits one line of text into plain / bold / italic spans. Unclosed markers stay literal. */
export function parseInline(text) {
  const source = String(text ?? '');
  const spans = [];
  let plain = '';
  const flush = () => { if (plain) { spans.push({ text: plain }); plain = ''; } };
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('**', i)) {
      const close = source.indexOf('**', i + 2);
      if (close > i + 2) {
        flush();
        for (const inner of parseInline(source.slice(i + 2, close))) spans.push({ ...inner, bold: true });
        i = close + 2;
        continue;
      }
      plain += '**';
      i += 2;
      continue;
    } else if (source[i] === '*' && i + 1 < source.length && !/\s/u.test(source[i + 1])) {
      const close = source.indexOf('*', i + 1);
      if (close > i + 1) {
        flush();
        spans.push({ text: source.slice(i + 1, close), italic: true });
        i = close + 1;
        continue;
      }
    }
    plain += source[i];
    i += 1;
  }
  flush();
  return spans;
}

// Accepts (arg), (value, start, end, arg) or (arg, value, start, end); a lone argument returns the editor helper.
function bind(args, apply, isArg) {
  if (args.length <= 1) return (value, start, end) => apply(String(value ?? ''), start, end, args[0]);
  if (isArg(args[0]) && typeof args[1] === 'string') return apply(args[1], args[2], args[3], args[0]);
  return apply(String(args[0] ?? ''), args[1], args[2], args[3]);
}

function applyList(value, start, end, kind) {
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

/** Bullets or numbers on every line the selection touches; removes them when all non-empty lines already have it. */
export function toggleList(...args) {
  return bind(args, applyList, arg => arg === 'bullets' || arg === 'numbers');
}

function applyWrap(value, start, end, marker) {
  const m = marker.length;
  const s = Math.max(0, Math.min(start, value.length));
  const e = Math.max(s, Math.min(end ?? s, value.length));
  if (s === e) return { value: value.slice(0, s) + marker + marker + value.slice(s), selectionStart: s + m, selectionEnd: s + m };
  const selected = value.slice(s, e);
  const single = marker === '*';
  const insideWrapped = selected.length >= 2 * m && selected.startsWith(marker) && selected.endsWith(marker) && !(single && (selected.startsWith('**') || selected.endsWith('**')));
  if (insideWrapped) {
    return { value: value.slice(0, s) + selected.slice(m, selected.length - m) + value.slice(e), selectionStart: s, selectionEnd: e - 2 * m };
  }
  const outsideWrapped = s >= m && value.slice(s - m, s) === marker && value.slice(e, e + m) === marker && !(single && (value[s - 2] === '*' || value[e + 1] === '*'));
  if (outsideWrapped) {
    return { value: value.slice(0, s - m) + selected + value.slice(e + m), selectionStart: s - m, selectionEnd: e - m };
  }
  return { value: value.slice(0, s) + marker + selected + marker + value.slice(e), selectionStart: s + m, selectionEnd: e + m };
}

/** Wraps the selection in ** or * (or inserts a pair at the caret); unwraps when already wrapped. */
export function wrapInline(...args) {
  return bind(args, applyWrap, arg => arg === '**' || arg === '*');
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
