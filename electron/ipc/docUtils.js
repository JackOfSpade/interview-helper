import fs from 'node:fs/promises';
import path from 'path';
import { isSensitivePath } from '../utils/pathSafety.js';

// A dropped .md/.txt career file that really is text is read directly, byte for byte.
// This check says whether it is: a file whose text a reader would not see as typed
// (bad encoding, hidden characters or hidden Markdown) is refused with a reason.
const PLAIN_TEXT_EXT = new Set(['.txt', '.text', '.md', '.markdown']);
const MARKDOWN_EXT = new Set(['.md', '.markdown']);

// A fenced code block holds literal text, not career text.
const CODE_FENCE_RE = /^[ \t]{0,3}(?:```|~~~)/mu;

// Markdown that a renderer hides or rewrites, so the file's text is not what a reader
// of the rendered page sees. A link-reference (or footnote) definition line is drawn as
// nothing (`[//]: # (note)` is the portable comment); a raw HTML tag can hide what it
// wraps (`<span hidden>`, `display:none`) and is itself never shown; a character
// reference (`&shy;`, `&#8203;`, `&amp;`) is drawn as a different character than the
// one typed. Every one defers rather than being read as career text. An autolink
// (`<user@example.test>`, `<https://example.test>`), a bare `&` (`R&D`) and a comparison (`3 < 4`)
// match none of them. Each is one linear pass: a fixed-width lead, then a run bounded by
// the line or by one character class.
const MARKDOWN_HIDDEN_RE = [
  /^ {0,3}\[[^\]\n]*\]:/mu,
  /<(?:\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)|[!?])/mu,
  /&(?:#[0-9]+|#[xX][0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);/u,
];

// A career file is prose; anything this large is not the document we think it is.
const PLAIN_TEXT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Read a plain-text document verbatim, or refuse it when it is not confidently
 * clean text. Never throws. The result carries the refusal reason, so a caller
 * can tell the person what to fix.
 */
// Refusal reasons, each a fixable property of the file:
//   extension     not a plain-text extension
//   sensitive     a system or credential path
//   unreadable    missing, not a regular file, or could not be read
//   too_large     over PLAIN_TEXT_MAX_BYTES
//   encoding      not valid UTF-8 (a Latin-1 / Windows-1252 save)
//   hidden_chars  control, invisible, private-use or separator characters
//   hidden_markdown  HTML, comments, link-reference definitions or entities
//   code_block    a fenced code block
//   empty         no text
export async function readPlainTextDocumentWithReason(filePath, { includeAppPrivate = true } = {}) {
  const refuse = reason => ({ text: null, reason });
  // The coercion is inside the guard: an argument whose toString throws (or a
  // null-prototype object) is a refusal like any other, not a rejection.
  let resolved;
  try {
    resolved = path.resolve(String(filePath || ''));
  } catch {
    return refuse('unreadable');
  }
  if (!PLAIN_TEXT_EXT.has(path.extname(resolved).toLowerCase())) return refuse('extension');
  // `includeAppPrivate: false` is for the converter, which checks files in its own
  // app-private folder. System and credential paths stay denied either way.
  if (isSensitivePath(resolved, { includeAppPrivate })) return refuse('sensitive');
  let text;
  try {
    const stats = await fs.stat(resolved);
    if (!stats.isFile()) return refuse('unreadable');
    if (stats.size > PLAIN_TEXT_MAX_BYTES) return refuse('too_large');
    text = await fs.readFile(resolved, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > PLAIN_TEXT_MAX_BYTES) return refuse('too_large');
  } catch {
    return refuse('unreadable');
  }
  // A byte-order mark leading the file is an encoding signature (Windows editors
  // write one), not text: strip it. Node's utf8 decoding keeps it as U+FEFF.
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  // U+FFFD means Node substituted replacement characters for bytes that are not
  // valid UTF-8 - a Latin-1/Windows-1252 save, say - so this read is not
  // faithful and must not become the candidate's career history.
  if (text.includes('\uFFFD')) return refuse('encoding');
  // Text that renders as nothing, that reorders or hides the text around it, or that
  // is not text at all (control characters, private-use glyph slots, line and
  // paragraph separators, C1 controls) is not what a reader of the file sees, so a
  // read carrying any is not faithful. Deliberately conservative: such a character
  // in a career file is far more likely to be pasted debris than intent.
  if (PUA_RE.test(text) || hasControlChar(text) || INVISIBLE_CHAR_RE.test(text) || C1_AND_SEPARATOR_RE.test(text)) return refuse('hidden_chars');
  const markdown = MARKDOWN_EXT.has(path.extname(resolved).toLowerCase());
  // An HTML comment is hidden when the Markdown is rendered, and so are the other
  // constructs MARKDOWN_HIDDEN_RE names.
  if (markdown && (text.includes('<!--') || MARKDOWN_HIDDEN_RE.some(hidden => hidden.test(text)))) return refuse('hidden_markdown');
  if (markdown && CODE_FENCE_RE.test(text)) return refuse('code_block');
  return text.trim() ? { text, reason: null } : refuse('empty');
}

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // Tab (9), LF (10) and CR (13) are ordinary whitespace; everything else below
    // 32 (NUL included), and DEL, is not text.
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

// Private Use Area code points are glyph slots (Symbol/Wingdings bullets, a font's
// own ligature slots), not characters: what they stand for cannot be recovered
// from the code point, so a read that contains one is refused, not repaired.
const PUA_RE = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;

// Characters that render as nothing, render as a placeholder, or reorder or hide the
// text around them. Text carrying one is not what it shows, so the read is refused:
//   soft hyphen (U+00AD), combining grapheme joiner (U+034F), Arabic letter mark (U+061C),
//   Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), Khmer inherent vowels (U+17B4-17B5),
//   Mongolian free variation selectors and vowel separator (U+180B-180F),
//   zero-width space/joiners and direction marks (U+200B-200F), bidi embeddings and
//   overrides (U+202A-202E), word joiner through invisible operators and the bidi
//   isolates (U+2060-206F), braille blank (U+2800), variation selectors (U+FE00-FE0F),
//   the byte-order mark (U+FEFF), the specials block (U+FFF0-FFFF: interlinear
//   annotation marks, object replacement, replacement, noncharacters), the
//   noncharacters U+FDD0-FDEF and the last two code points of every plane, musical
//   formatting characters (U+1D173-1D17A), the tag characters (U+E0000-E007F) and the
//   variation selectors supplement (U+E0100-E01EF), and the Egyptian hieroglyph format
//   controls (U+13430-1343F). Every code point Unicode marks Default_Ignorable is
//   refused by property, which also covers what the list above does not spell out
//   (the shorthand format controls U+1BCA0-1BCA3 and the reserved ranges beside the tag
//   block, U+E0080-E00FF and U+E01F0-E0FFF). The format characters that DO render
//   (the Arabic number signs and marks U+0600-0605, U+06DD, U+070F, U+0890-0891,
//   U+08E2, and the Kaithi number signs U+110BD, U+110CD) stay readable.
const INVISIBLE_CHAR_RE = new RegExp('[' + [
  '\\u00AD', '\\u034F', '\\u061C', '\\u115F\\u1160', '\\u17B4\\u17B5', '\\u180B-\\u180F', '\\u200B-\\u200F', '\\u202A-\\u202E',
  '\\u2060-\\u206F', '\\u2800', '\\u3164', '\\uFDD0-\\uFDEF', '\\uFE00-\\uFE0F', '\\uFEFF', '\\uFFA0', '\\uFFF0-\\uFFFF',
  '\\u{1D173}-\\u{1D17A}', '\\u{E0000}-\\u{E007F}', '\\u{E0100}-\\u{E01EF}', '\\u{13430}-\\u{1343F}', '\\p{Default_Ignorable_Code_Point}',
  ...Array.from({ length: 16 }, (_, plane) => `\\u{${(plane + 1).toString(16).toUpperCase()}FFFE}-\\u{${(plane + 1).toString(16).toUpperCase()}FFFF}`),
].join('') + ']', 'u');

// C1 controls (U+0080-009F, NEL and the ANSI CSI included) and the Unicode line /
// paragraph separators (U+2028, U+2029). None is text a career file holds.
const C1_AND_SEPARATOR_RE = /[\u0080-\u009F\u2028\u2029]/u;
