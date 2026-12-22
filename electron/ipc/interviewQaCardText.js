/**
 * A stored card as text: its question, its set, the spoken answer composed from
 * its lines, the recall cues, and whether it is answered. No files are touched.
 */

export const MAX_CARDS = 80;
export const MAX_QUESTION = 300;
export const MAX_LINE = 600;
const MAX_EXAMPLE = 1200;
const MAX_APPROACH = 6;
const MAX_APPROACH_LINE = 200;
// Control characters other than tab/newline/carriage return are refused.
export const hasControl = value => [...value].some(character => { const code = character.codePointAt(0); return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127; });

export const normalizeQuestion = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/**
 * Which tab a prepared card belongs to: `foundation` (the General tab, shared by
 * every interview) or `company` (the posting's tab). The answer writer says so
 * itself (`set`). A card that says nothing is a posting question.
 */
export function interviewQaSetOf(card) {
  if (card?.set === 'general') return 'foundation';
  if (card?.set === 'posting') return 'company';
  return 'company';
}

export const text = (value, max) => typeof value === 'string' && value.length <= max && !hasControl(value);
const statementText = statement => (typeof statement === 'string' ? statement : statement?.text || '').trim();

/** Stored approach reminders as `[{ text, example }]`; malformed entries are dropped. */
export function approachOf(card) {
  return (Array.isArray(card?.approach) ? card.approach : [])
    .map(item => ({ text: typeof item?.text === 'string' ? item.text.trim() : '', example: typeof item?.example === 'string' ? item.example.trim() : '' }))
    .filter(item => item.text && text(item.text, MAX_APPROACH_LINE) && text(item.example, MAX_EXAMPLE)).slice(0, MAX_APPROACH);
}

export const MAX_ANSWER = 8000;
const answerOf = card => (typeof card?.answer === 'string' ? card.answer.trim() : '');

/**
 * A card's answer as free text. A card the person wrote holds `answer` and it is returned as written.
 * A generated card holds the structured shape, composed as the spoken answer in prose with no list markers:
 * the headline and bullets joined into one paragraph (every layout), then the example as a second paragraph.
 * A line identical to an earlier one is dropped. Approach reminders and extension points are notes: see cardCueText.
 */
export function cardAnswerText(card) {
  const written = answerOf(card);
  if (written) return written;
  const { opening, spoken, example } = spokenParts(card);
  const paragraph = [opening, ...spoken].filter(Boolean).join(' ');
  return [paragraph, example].filter(Boolean).join('\n\n');
}

/** The spoken lines of a generated card, in order, without repeats: headline, bullets, then the example. */
function spokenParts(card) {
  const seen = new Set();
  const fresh = line => { if (!line || seen.has(line)) return false; seen.add(line); return true; };
  const headline = statementText(card?.headline);
  const opening = fresh(headline) ? headline : '';
  const spoken = (Array.isArray(card?.bullets) ? card.bullets : []).map(statementText).filter(fresh);
  const example = fresh(statementText(card?.example)) ? statementText(card?.example) : '';
  // The writer is asked for one cue per distinct line but often cues the repeated example too.
  const written = [headline, ...(Array.isArray(card?.bullets) ? card.bullets : []).map(statementText), statementText(card?.example)].filter(Boolean);
  return { opening, spoken, example, written, lines: [opening, ...spoken, example].filter(Boolean) };
}

const CUE_STOP = new Set(('i me my mine we us our you your he she it its they them their this that these those the a an and or but so if then than as of to for with from by on at in into over under about is am are was were be been being have has had do does did will would can could should shall may might must just really very also actually basically some any each both all more most other such own same too not no only well like get got make made use used using one two there here which who whom what when while where why how').split(' '));
const cueCandidates = line => line.replace(/^(?:at|in|when|while)\s+/iu, '').split(/\s+/u).filter(Boolean);
/** A deterministic recall cue for one spoken line: its first 7 content words, in order. */
function fallbackCue(line) {
  const kept = cueCandidates(line).filter(word => { const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''); return bare && !CUE_STOP.has(bare.toLowerCase()); });
  return kept.slice(0, 7).join(' ').replace(/[,.]+$/u, '');
}
const wordsOf = value => String(value).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/**
 * "BMO" stands for "Bank of Montreal", "AUM" for "American Utility Management": the letters appear in order
 * in the line's capitalised words, starting at the first letter of one of them.
 */
function isShortFormOf(short, line) {
  const names = (line.match(/\p{Lu}[\p{L}\p{N}]*/gu) || []).map(item => item.toLowerCase());
  return names.some((_, start) => {
    const rest = names.slice(start).join('');
    let at = 0;
    for (const letter of short) { at = rest.indexOf(letter, at) + 1; if (!at || rest[0] !== short[0]) return false; }
    return true;
  });
}
/**
 * A stored cue is trusted when it is short, clean, and belongs to its line: every number and every capitalised
 * word (a name, system or tool) is in the line, and at least one of its words of 4+ letters is. A cue may
 * reword the rest: a paraphrase recalls a line better than the chopped-up fallback. Joiners such as "→" are not words.
 */
function validCue(cue, line) {
  if (typeof cue !== 'string' || !cue.trim() || cue.length > 70 || hasControl(cue)) return false;
  if (cue.trim().split(/\s+/u).filter(token => /[\p{L}\p{N}]/u.test(token)).length > 10) return false;
  const own = wordsOf(line);
  const inLine = word => own.some(item => item === word || (word.length >= 4 && item.slice(0, 4) === word.slice(0, 4)));
  const named = (cue.match(/\p{Lu}[\p{L}\p{N}]*|\p{N}+/gu) || []).flatMap(wordsOf);
  const acronyms = new Set((cue.match(/\b\p{Lu}{2,5}\b/gu) || []).map(item => item.toLowerCase()));
  if (!named.every(word => inLine(word) || (acronyms.has(word) && isShortFormOf(word, line)))) return false;
  const long = wordsOf(cue).filter(word => word.length >= 4 && /\p{L}/u.test(word));
  return long.length === 0 || long.some(inLine) || [...acronyms].some(word => isShortFormOf(word, line));
}

/**
 * The recall cues of a generated card as "- " lines, one per spoken line, then its approach reminders and extension
 * points (notes, not speech). A reminder is shown without its stored example line, which would repeat the answer. Stored `cues` are used when there is one per spoken line; a line whose cue fails
 * validCue gets a deterministic fallback cue. A card with a written answer has none ('').
 */
export function cardCueText(card) {
  if (answerOf(card)) return '';
  const { lines, written } = spokenParts(card);
  const given = Array.isArray(card?.cues) ? card.cues : [];
  const stored = given.length === lines.length ? given
    : given.length === written.length ? given.filter((_, index) => written.indexOf(written[index]) === index) : [];
  const cues = lines.map((line, index) => (validCue(stored[index], line) ? stored[index].trim() : fallbackCue(line))).filter(Boolean);
  const seen = new Set(lines);
  const approach = approachOf(card).map(item => item.text).filter(line => !seen.has(line));
  const extensions = (Array.isArray(card?.extensions) ? card.extensions : []).map(statementText).filter(line => line && !seen.has(line));
  return [...cues, ...approach, ...extensions].map(line => `- ${line}`).join('\n');
}

/** A card is answered when its answer text, headline, any bullet or its example has text. */
export function isAnsweredCard(card) {
  return !!(answerOf(card) || statementText(card?.headline) || (card?.bullets || []).some(item => statementText(item)) || statementText(card?.example));
}

export function cardStatus(card) {
  if (isAnsweredCard(card)) return 'ready';
  return card?.origin === 'disclosed' || card?.origin === 'posting' ? 'needs-prep' : 'empty';
}

// ---------------------------------------------------------------- storage --

export function companyKey(value) { return normalizeQuestion(String(value || '').replace(/\b(?:incorporated|inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc)\b\.?/giu, ' ')); }
