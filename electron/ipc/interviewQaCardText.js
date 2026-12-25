/**
 * A stored card as text: its question, its set, the spoken answer composed from
 * its lines, and whether it is answered. No files are touched.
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
 * A line identical to an earlier one is dropped. Approach reminders and extension points are notes, not part of it.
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
  return { opening, spoken, example };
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
