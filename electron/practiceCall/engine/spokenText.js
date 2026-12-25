/** Pure text helpers of the practice call engine: words, delivery tags, and what of a line was heard. */

export const nonSpace = text => String(text ?? '').replace(/\s/g, '').length; // the overlay position unit: whitespace never counts
export const tokens = value => String(value ?? '').split(/\s+/).filter(Boolean);
// v4 audio tags such as [laughs] or [sighs] are spoken by the voice but never shown in captions or heard text.
// Delivery tags are free-form ("[warm, faint amusement]"), so anything short in square brackets is one.
const AUDIO_TAG = /\[[^[\]\n]{1,80}\]/g;
export const stripAudioTags = value => String(value ?? '').replace(AUDIO_TAG, ' ').replace(/\s+/g, ' ').trim();
// Control positions are compared in letters and digits only, with delivery tags removed from both the
// sentence text and the voice's timed words: the voice reports tags as words (or glued to a word), and
// punctuation or spelling can differ between the text sent and the words timed, so raw characters drift.
export const spokenChars = value => String(value ?? '').replace(AUDIO_TAG, '').replace(/[^\p{L}\p{N}]/gu, '').length;

/** The pause a speaker leaves after a line, by how the line ended: a full stop pauses longer than a comma. */
export const JOIN_PAUSE_MS = Object.freeze({ '.': 450, '!': 450, '?': 550, '…': 650, ',': 220, ';': 300, ':': 300, '—': 280, '–': 280, '-': 280, other: 200 });
/** The pause after a spoken line: its last letter-or-punctuation character decides; tags and closing quotes are skipped. */
export function joinPauseMs(text) {
  const tail = String(text ?? '').replace(/\[[^\]]*\]/g, ' ').replace(/['"”’)\]\s]+$/u, '');
  const last = tail.endsWith('...') ? '…' : tail.slice(-1);
  return JOIN_PAUSE_MS[last] ?? JOIN_PAUSE_MS.other;
}

// A final often only adds punctuation and capitals to what was looked at: that is no new answer to look at.
export const wordKey = text => tokens(text).map(word => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '')).filter(Boolean).join(' ');
export const sameWords = (a, b) => wordKey(a) === wordKey(b);

/** Most of a guess's words are in the final (case and punctuation aside): it is the same speech, heard twice. */
export function mostlySameWords(guess, final) {
  const norm = value => tokens(String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/'s\b/gu, ' is'));
  const heard = norm(guess);
  if (!heard.length) return false;
  const settled = new Set(norm(final));
  return heard.filter(word => settled.has(word)).length / heard.length >= 0.6;
}

/** What was heard ends a sentence (a final or caption ending in . ? !). */
export const endsSentence = value => /[.?!…]["'”’)\]]*$/u.test(String(value ?? '').trim());

/** How many sentences of `value` are over, with words after them. */
export const sentencesOver = value => (String(value ?? '').match(/[.?!…]["'”’)\]]*\s+(?=\S)/gu) ?? []).length;

/** The last sentence heard of the answer so far; text that has no sentence end falls back to its last ~20 words. */
export function lastSentenceOf(text) {
  const parts = String(text ?? '').split(/(?<=[.!?…])\s+/u).map(part => part.trim()).filter(Boolean);
  const last = parts.at(-1) ?? '';
  const list = tokens(last);
  return list.length > 30 || (parts.length === 1 && list.length > 20) ? list.slice(-20).join(' ') : last;
}

/** Where a colleague's first name is said in a text, as a whole word written as a name (capital first); -1 when it is not. */
export function nameIndex(text, member) {
  const first = String(member?.name ?? '').trim().split(/\s+/u)[0];
  if (!first || typeof text !== 'string') return -1;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${first.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}])`, 'u'); // case kept: "I will" never names a Will
  return text.search(pattern);
}

/**
 * Words of `reply` whose end time is at or before the playback position. A delivery tag of several words
 * ("[slightly amused]") is timed as several words, so one only partly heard is dropped, not shown as "[slightly".
 */
export function heardFor(reply, positionMs) {
  return reply.words.filter(word => word.endMs <= positionMs).map(word => word.word).join(' ').replace(/\[[^[\]\n]{0,80}$/, '');
}

/** The chat ids of the sent messages a candidate-voice line was made from (messages without one are left out). */
export function chatIdsOf(texts) {
  return (texts || []).map(entry => entry?.chatId).filter(id => typeof id === 'string' && id);
}

/**
 * A voice line cut short, message by message: the sent messages it was made of, each with the words of it that
 * were heard (word counts, since the heard text is the voice's timed words with tags removed). Messages heard
 * whole are left out; one never reached has heard ''. Only messages with a chat id are listed.
 */
export function heardByMessage(texts, heard) {
  let left = tokens(heard).length;
  const out = [];
  for (const entry of texts || []) {
    const words = tokens(entry.text);
    const take = Math.min(left, words.length);
    left -= take;
    if (take < words.length && entry.chatId) out.push({ chatId: entry.chatId, heard: words.slice(0, take).join(' ') });
  }
  return out;
}

const UNHEARD_MAX = 700;

/**
 * What the interviewer had written for a cut-off reply but the candidate never heard, so the next
 * reply can pick the thread up from the right place. Empty when the heard part cannot be lined up
 * with the written text.
 */
export function unheardFor(reply) {
  const squeeze = value => stripAudioTags(String(value ?? '')).replace(/\s+/g, ' ').trim();
  const full = squeeze((reply?.parts || []).join(' '));
  const heard = squeeze(reply?.heardText);
  if (!full || !full.startsWith(heard)) return '';
  const rest = full.slice(heard.length).trim();
  return rest.length > UNHEARD_MAX ? `${rest.slice(0, UNHEARD_MAX).trimEnd()}…` : rest;
}

/**
 * Spoken letters and digits in the words of `reply` that have ended by the playback position. Tags add none: the
 * voice times a tag of several words ("[slightly amused]") as several words, so the brackets are followed across
 * words. Counting each word on its own let those letters through, and in call-mwq2lkdo-jz4w5m (2026-11-21) a share
 * was set up one phrase early: the screen came up before "One moment." instead of after it.
 */
export function heardChars(reply, positionMs) {
  let total = 0;
  let inTag = false;
  for (const word of reply.words) {
    if (word.endMs > positionMs) continue;
    for (const char of String(word.word ?? '')) {
      if (char === '[') inTag = true;
      else if (char === ']') inTag = false;
      else if (!inTag && /[\p{L}\p{N}]/u.test(char)) total += 1;
    }
  }
  return total;
}

/** The sentence being spoken at a playback position, judged from word counts. */
function sentenceIndexAt(reply, positionMs) {
  if (!reply.parts.length) return -1;
  const index = reply.words.findIndex(word => word.endMs > positionMs);
  if (index < 0) return reply.parts.length - 1;
  let seen = 0;
  for (let at = 0; at < reply.parts.length; at += 1) {
    seen += tokens(reply.parts[at]).length;
    if (index < seen) return at;
  }
  return reply.parts.length - 1;
}

export function sentenceAt(reply, positionMs) {
  const at = sentenceIndexAt(reply, positionMs);
  return at < 0 ? '' : reply.parts[at];
}

/** The sentence heard just before the one being spoken ('' when there is none). */
export function sentenceBefore(reply, positionMs) {
  const at = sentenceIndexAt(reply, positionMs);
  return at > 0 ? reply.parts[at - 1] : '';
}
