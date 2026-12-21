/**
 * Editable Interview Q&A: one General set (questions asked at every interview,
 * shared by every interview; its internal scope name is still `foundation`) and
 * one set per job posting (scope `company`). Two interviews for the same
 * company and posting share that set, its technical topics and its practice
 * state; see bindInterviewQaPosting.
 *
 * A card the person edited or wrote holds a free-text `answer` (its structured
 * fields are empty and `approach` is always `[]`, so Prepare never adds reminders).
 * A generated card keeps the sealed answer-bank card shape (headline/bullets/
 * example with evidence IDs, plus optional recall `cues`). It is shown as two texts: cardAnswerText (the spoken
 * answer as prose) and cardCueText (keyword recall cues as "- " lines).
 * Every card also has `scope`, `origin`, `source`, `author` and `status`.
 *
 * Preparation writes EMPTY TABS ONLY: a set that holds any card is left
 * exactly as it is, and a set with no cards is written in full. A deleted
 * question (tombstone) stays away only until its set is emptied and written
 * again.
 *
 * Files are private main-process data (0600 under a 0700 directory, atomic
 * replace, no symlinks). User-authored text is trusted as the user's own words
 * and is only bounds-checked.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { INTERVIEW_CARD_KIND_NAMES } from './interviewCardKinds.js';

const INTERVIEW_QA_DIRECTORY = 'interview-helper-qa';
const STORE_VERSION = 1;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MAX_CARDS = 80;
const MAX_QUESTION = 300;
const MAX_LINE = 600;
const MAX_EXAMPLE = 1200;
const MAX_APPROACH = 6;
const MAX_APPROACH_LINE = 200;
const MAX_TOMBSTONES = 200;
const MAX_LINKS = 40;
const SCOPES = new Set(['foundation', 'company']);
const ORIGINS = new Set(['catalog', 'disclosed', 'posting', 'research', 'user']);
// Control characters other than tab/newline/carriage return are refused.
const hasControl = value => [...value].some(character => { const code = character.codePointAt(0); return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127; });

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

const text = (value, max) => typeof value === 'string' && value.length <= max && !hasControl(value);
const statementText = statement => (typeof statement === 'string' ? statement : statement?.text || '').trim();

/** Stored approach reminders as `[{ text, example }]`; malformed entries are dropped. */
export function approachOf(card) {
  return (Array.isArray(card?.approach) ? card.approach : [])
    .map(item => ({ text: typeof item?.text === 'string' ? item.text.trim() : '', example: typeof item?.example === 'string' ? item.example.trim() : '' }))
    .filter(item => item.text && text(item.text, MAX_APPROACH_LINE) && text(item.example, MAX_EXAMPLE)).slice(0, MAX_APPROACH);
}

const MAX_ANSWER = 8000;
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

function cardStatus(card) {
  if (isAnsweredCard(card)) return 'ready';
  return card?.origin === 'disclosed' || card?.origin === 'posting' ? 'needs-prep' : 'empty';
}

// ---------------------------------------------------------------- storage --

async function storeRoot(userDataPath) {
  if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) throw new Error('Interview Q&A storage is unavailable.');
  const root = path.join(userDataPath, INTERVIEW_QA_DIRECTORY);
  await fs.promises.mkdir(path.join(root, 'company'), { recursive: true, mode: 0o700 });
  for (const directory of [root, path.join(root, 'company')]) {
    const stat = await fs.promises.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Interview Q&A storage is unsafe.');
  }
  return root;
}

// Which posting each interview belongs to. An interview with no posting yet keeps a set of its own.
const ALIAS_FILE = 'aliases.json';
const MAX_ALIASES = 2000;
const POSTING_KEY = /^[a-f0-9]{64}$/u;
const aliasCaches = new Map();
function aliasesOf(userDataPath) {
  if (!aliasCaches.has(userDataPath)) {
    const loading = (async () => {
      const root = await storeRoot(userDataPath);
      const map = new Map();
      try {
        const file = path.join(root, 'company', ALIAS_FILE);
        const stat = await fs.promises.lstat(file);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_STORE_BYTES) {
          const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
          for (const [nodeId, key] of Object.entries(parsed?.aliases || {})) if (typeof key === 'string' && POSTING_KEY.test(key)) map.set(nodeId, key);
        }
      } catch { /* no alias file yet, or an unreadable one: every interview keeps its own set */ }
      return map;
    })();
    loading.catch(() => { if (aliasCaches.get(userDataPath) === loading) aliasCaches.delete(userDataPath); });
    aliasCaches.set(userDataPath, loading);
  }
  return aliasCaches.get(userDataPath);
}
const storeKeyOf = (aliases, nodeId) => (aliases?.has(String(nodeId)) ? `posting:${aliases.get(String(nodeId))}` : String(nodeId));

function storeFile(root, scope, nodeId, aliases = null) {
  if (scope === 'foundation') return path.join(root, 'foundation.json');
  const key = crypto.createHash('sha256').update(storeKeyOf(aliases, nodeId)).digest('hex');
  return path.join(root, 'company', `${key}.json`);
}

/** The key the posting set and its practice counts are filed under: the posting when bound, else the interview. */
export async function interviewQaStoreKey({ userDataPath, nodeId }) {
  return storeKeyOf(await aliasesOf(userDataPath), nodeId);
}

/**
 * The identity of a job posting for Q&A: the company, the posting link and the
 * role title. Two roles with the same title but different postings differ.
 */
export function interviewQaPostingKey({ company = '', jobUrl = '', title = '' } = {}) {
  const url = String(jobUrl || '').trim();
  if (!url) return null;
  return crypto.createHash('sha256').update(JSON.stringify(['interview-qa-posting', companyKey(company), url, normalizeQuestion(title)])).digest('hex');
}

// Writes the new map first and only then adopts it in memory, so a failed write
// cannot leave this process's alias cache ahead of the file.
async function replaceAliases(root, aliases, next) {
  const file = path.join(root, 'company', ALIAS_FILE);
  const tmp = path.join(root, 'company', `.${ALIAS_FILE}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, aliases: Object.fromEntries(next) }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await fs.promises.rename(tmp, file);
  } finally { await fs.promises.rm(tmp, { force: true }).catch(() => {}); }
  aliases.clear();
  for (const [key, value] of next) aliases.set(key, value);
}

/**
 * Deletes a deleted interview's Q&A: the set under its own id, and its posting's set unless one of
 * `remainingNodeIds` shares that posting. The General set is never touched.
 */
export async function deleteInterviewQa({ userDataPath, nodeId, remainingNodeIds = [] }) {
  const id = String(nodeId || '');
  if (!id || remainingNodeIds.includes(id)) throw new Error('This interview is still in the list.');
  const aliases = await aliasesOf(userDataPath);
  return serialized(`${userDataPath}\u0000aliases`, async () => {
    const root = await storeRoot(userDataPath);
    const postingKey = aliases.get(id);
    const shared = !!postingKey && remainingNodeIds.some(other => aliases.get(String(other)) === postingKey);
    // In the file's own queue, so a write already under way cannot bring it back.
    const remove = (file, key) => serialized(`${userDataPath}\u0000company\u0000${key}`, () => fs.promises.rm(file, { force: true }));
    await remove(storeFile(root, 'company', id), id);
    if (postingKey) {
      if (!shared) await remove(storeFile(root, 'company', id, aliases), `posting:${postingKey}`);
      const next = new Map(aliases);
      next.delete(id);
      await replaceAliases(root, aliases, next);
    }
    return { shared };
  });
}

/**
 * Points an interview at its posting's Q&A set. The first interview bound to a
 * posting brings the set it already had; later ones share the posting's set.
 * Resolves to false when nothing changed, else `{ adopted, storeKey }`.
 */
export async function bindInterviewQaPosting({ userDataPath, nodeId, postingKey }) {
  if (typeof postingKey !== 'string' || !POSTING_KEY.test(postingKey) || typeof nodeId !== 'string' || !nodeId) return false;
  const aliases = await aliasesOf(userDataPath);
  if (aliases.get(nodeId) === postingKey) return false;
  return serialized(`${userDataPath}\u0000aliases`, async () => {
    if (aliases.get(nodeId) === postingKey) return false;
    const root = await storeRoot(userDataPath);
    const target = storeFile(root, 'company', nodeId, new Map([[nodeId, postingKey]]));
    const own = storeFile(root, 'company', nodeId, null);
    const exists = async file => { try { const stat = await fs.promises.lstat(file); return stat.isFile() && !stat.isSymbolicLink(); } catch { return false; } };
    let adopted = false;
    if (!aliases.has(nodeId) && !(await exists(target)) && await exists(own)) {
      try { await fs.promises.copyFile(own, target, fs.constants.COPYFILE_EXCL); adopted = true; } catch { /* the posting's set appeared meanwhile: share it */ }
    }
    const next = new Map(aliases);
    next.delete(nodeId); next.set(nodeId, postingKey);
    while (next.size > MAX_ALIASES) next.delete(next.keys().next().value);
    await replaceAliases(root, aliases, next);
    // `adopted`: the posting's set started as this interview's own set, so its practice counts belong to it too.
    return { adopted, storeKey: storeKeyOf(aliases, nodeId) };
  });
}

function emptyStore(scope) {
  return { version: STORE_VERSION, scope, company: '', cards: [], tombstones: [], foundationLinks: [] };
}

async function readStore(userDataPath, scope, nodeId) {
  const file = storeFile(await storeRoot(userDataPath), scope, nodeId, scope === 'company' ? await aliasesOf(userDataPath) : null);
  let stat;
  try { stat = await fs.promises.lstat(file); } catch { return emptyStore(scope); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STORE_BYTES) throw new Error('Interview Q&A storage is unsafe.');
  let parsed;
  try { parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { throw new Error('Interview Q&A storage is unreadable.'); }
  if (!parsed || parsed.version !== STORE_VERSION || parsed.scope !== scope || !Array.isArray(parsed.cards)) throw new Error('Interview Q&A storage is unreadable.');
  return {
    ...emptyStore(scope), ...parsed,
    // Question variants were dropped: a card saved with them loads without the field.
    cards: parsed.cards.filter(card => card && typeof card.id === 'string' && typeof card.question === 'string').slice(0, MAX_CARDS)
      .map(card => { const kept = { ...card }; delete kept.variants; return kept; }),
    tombstones: Array.isArray(parsed.tombstones) ? parsed.tombstones.filter(item => typeof item === 'string').slice(-MAX_TOMBSTONES) : [],
    foundationLinks: Array.isArray(parsed.foundationLinks) ? parsed.foundationLinks.slice(0, MAX_LINKS) : [],
  };
}

async function writeStore(userDataPath, scope, nodeId, store) {
  const root = await storeRoot(userDataPath);
  const file = storeFile(root, scope, nodeId, scope === 'company' ? await aliasesOf(userDataPath) : null);
  const kept = { ...store };
  // What Clear all removed stays only while its list is still empty.
  if (kept.cards.length) delete kept.cleared;
  if (kept.topics?.length) delete kept.clearedTopics;
  const encoded = JSON.stringify({ ...kept, version: STORE_VERSION, scope });
  if (Buffer.byteLength(encoded, 'utf8') > MAX_STORE_BYTES) throw new Error('Interview Q&A is too large to save.');
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, encoded, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await fs.promises.rename(tmp, file);
  } finally { await fs.promises.rm(tmp, { force: true }).catch(() => {}); }
}

// Every store write for one file is serialized so concurrent edits from two
// helpers (both editing the shared Foundation set) cannot lose an update.
const queues = new Map();
function serialized(key, task) {
  const previous = queues.get(key) || Promise.resolve();
  const next = previous.then(task);
  // The queue tail never rejects: a failed edit is reported to its caller
  // through `next`, and must not become an unhandled rejection here.
  const tail = next.catch(() => {}).finally(() => { if (queues.get(key) === tail) queues.delete(key); });
  queues.set(key, tail);
  return next;
}
// Two interviews bound to one posting write the same file, so they share one queue.
const MAX_HISTORY = 50;
const qaHistory = new Map();
const historyKeyFor = (userDataPath, scope, key) => `${userDataPath}\u0000${scope}\u0000${key}`;
const scopeHistoryKey = async (userDataPath, scope, nodeId) => {
  const key = scope === 'company' ? storeKeyOf(await aliasesOf(userDataPath), nodeId) : '';
  return historyKeyFor(userDataPath, scope, key);
};
function historyBucket(historyKey) {
  let bucket = qaHistory.get(historyKey);
  if (!bucket) { bucket = { undo: [], redo: [] }; qaHistory.set(historyKey, bucket); }
  return bucket;
}
function snapshotOf(store) {
  const snap = {
    cards: structuredClone(store.cards),
    tombstones: Array.isArray(store.tombstones) ? [...store.tombstones] : [],
  };
  if (store.cleared) snap.cleared = structuredClone(store.cleared);
  if (typeof store.generatedAt === 'string') snap.generatedAt = store.generatedAt;
  if (typeof store.careerSnapshotId === 'string') snap.careerSnapshotId = store.careerSnapshotId;
  if (Array.isArray(store.topics)) snap.topics = structuredClone(store.topics);
  if (Array.isArray(store.topicTombstones)) snap.topicTombstones = [...store.topicTombstones];
  if (store.clearedTopics) snap.clearedTopics = structuredClone(store.clearedTopics);
  return snap;
}
function applySnapshot(store, snap, scope) {
  store.cards = structuredClone(snap.cards);
  store.tombstones = Array.isArray(snap.tombstones) ? [...snap.tombstones] : [];
  if (snap.cleared) store.cleared = structuredClone(snap.cleared); else delete store.cleared;
  if (typeof snap.generatedAt === 'string') store.generatedAt = snap.generatedAt; else delete store.generatedAt;
  if (typeof snap.careerSnapshotId === 'string') store.careerSnapshotId = snap.careerSnapshotId; else delete store.careerSnapshotId;
  if (scope === 'company') {
    if (Array.isArray(snap.topics)) store.topics = structuredClone(snap.topics); else delete store.topics;
    if (Array.isArray(snap.topicTombstones)) store.topicTombstones = [...snap.topicTombstones]; else delete store.topicTombstones;
    if (snap.clearedTopics) store.clearedTopics = structuredClone(snap.clearedTopics); else delete store.clearedTopics;
  }
}
function recordUndo(historyKey, store, label) {
  if (!historyKey) return;
  const bucket = historyBucket(historyKey);
  bucket.undo.push({ label, snapshot: snapshotOf(store) });
  if (bucket.undo.length > MAX_HISTORY) bucket.undo.shift();
  bucket.redo = [];
}
function historyState(historyKey) {
  if (!historyKey) return {};
  const bucket = qaHistory.get(historyKey);
  if (!bucket || (!bucket.undo.length && !bucket.redo.length)) return {};
  return {
    canUndo: bucket.undo.length > 0,
    canRedo: bucket.redo.length > 0,
    undoLabel: bucket.undo.length ? bucket.undo[bucket.undo.length - 1].label : '',
    redoLabel: bucket.redo.length ? bucket.redo[bucket.redo.length - 1].label : '',
  };
}
async function locked(userDataPath, scope, nodeId, task) {
  const historyKey = await scopeHistoryKey(userDataPath, scope, nodeId);
  return serialized(historyKey, () => task(historyKey));
}

// ------------------------------------------------------------- projection --

/** Public, renderer-safe projection (no evidence IDs or private quotes). */
const MAX_KEY_POINTS = 1500;
const answerHash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const keyPointsOf = card => (typeof card?.keyPoints === 'string' && card.keyPoints.trim() && card.keyPoints.length <= MAX_KEY_POINTS && !hasControl(card.keyPoints) ? card.keyPoints.trim() : '');
const hasStoredCues = card => Array.isArray(card?.cues) && card.cues.length > 0;
// Answers the candidate passed on (newest last). Never sent to the renderer; dropped when not a list of strings.
const passedOnOf = card => (Array.isArray(card?.passedOn) && card.passedOn.every(item => typeof item === 'string')
  ? card.passedOn.filter((item, index, all) => item.trim() && all.indexOf(item) === index) : []);
const withPassedOn = (list, answer) => (typeof answer === 'string' && answer.trim() && !list.includes(answer) ? [...list, answer] : list);
const MAX_SIBLING_CHARS = 1500;
const MAX_SIBLINGS = 20;
const MAX_SIBLINGS_TOTAL = 20000;

function toQaCard(card, scope) {
  const keyPoints = keyPointsOf(card);
  const answer = cardAnswerText(card);
  return {
    id: card.id, scope, question: card.question,
    answer,
    cues: keyPoints || (hasStoredCues(card) ? cardCueText(card) : ''),
    ...(keyPoints && card.keyPointsFor !== answerHash(answer) ? { keyPointsStale: true } : {}),
    origin: ORIGINS.has(card.origin) ? card.origin : 'catalog',
    source: card.source && typeof card.source.url === 'string' ? { url: card.source.url, date: String(card.source.date || 'unknown'), quote: String(card.source.quote || '') } : null,
    author: card.author === 'user' ? 'user' : 'generated',
    status: cardStatus(card),
    // The kind of answer the question asks for, when the writer said (it orders the practice).
    ...(INTERVIEW_CARD_KIND_NAMES.includes(card.kind) ? { kind: card.kind } : {}),
    // An honest-gap answer: the career text does not show what the question asks about.
    gap: card.gap === true && isAnsweredCard(card),
  };
}

function section(store, scope, historyKey = '') {
  const cards = store.cards.map(card => toQaCard(card, scope));
  const status = !cards.length ? 'missing' : cards.every(card => card.status === 'ready') ? 'ready' : 'partial';
  // How many items Undo clear would bring back; absent when there is nothing to undo.
  const undo = !cards.length && store.cleared?.cards?.length ? { undoCount: store.cleared.cards.length } : {};
  const history = historyState(historyKey);
  if (scope !== 'company') return { status, cards, ...undo, ...history };
  const topics = topicsOf(store);
  const topicsUndo = !topics.length && store.clearedTopics?.topics?.length ? { topicsUndoCount: store.clearedTopics.topics.length } : {};
  return { status, company: store.company || '', cards, topics, ...undo, ...topicsUndo, ...history, foundationLinks: store.foundationLinks.map(link => ({ foundationQuestion: link.foundationQuestion, question: link.question, sourceUrl: link.sourceUrl })) };
}

const SNAPSHOT_ID = /^[a-f0-9]{64}$/u;
/** When and from which career data the General set was last written (null for a set written before this was kept). */
function generalMeta(store) {
  const at = typeof store.generatedAt === 'string' && Number.isFinite(Date.parse(store.generatedAt)) ? store.generatedAt : null;
  return { generatedAt: at, careerSnapshotId: typeof store.careerSnapshotId === 'string' && SNAPSHOT_ID.test(store.careerSnapshotId) ? store.careerSnapshotId : null };
}

/** The General set alone, which needs no interview. */
export async function loadInterviewGeneralQa({ userDataPath }) {
  const [store, historyKey] = await Promise.all([readStore(userDataPath, 'foundation', null), scopeHistoryKey(userDataPath, 'foundation', null)]);
  return { ...section(store, 'foundation', historyKey), ...generalMeta(store) };
}

export async function loadInterviewQa({ userDataPath, nodeId }) {
  const [foundation, company, foundationKey, companyKey] = await Promise.all([
    readStore(userDataPath, 'foundation', nodeId),
    readStore(userDataPath, 'company', nodeId),
    scopeHistoryKey(userDataPath, 'foundation', nodeId),
    scopeHistoryKey(userDataPath, 'company', nodeId),
  ]);
  return { foundation: section(foundation, 'foundation', foundationKey), company: section(company, 'company', companyKey) };
}

// ------------------------------------------------------------- user edits --

/** Validate and normalize a user edit payload into the stored card shape. */
function userCardFromPayload(payload, { id }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('This Q&A card is invalid.');
  const question = typeof payload.question === 'string' ? payload.question.trim() : '';
  if (!question || !text(question, MAX_QUESTION)) throw new Error('Write a question (up to 300 characters) before saving.');
  const answer = typeof payload.answer === 'string' ? payload.answer.trim() : '';
  if (payload.answer !== undefined && payload.answer !== null && typeof payload.answer !== 'string') throw new Error('This answer is too long (up to 8000 characters) or contains unsupported characters.');
  if (!text(answer, MAX_ANSWER)) throw new Error('This answer is too long (up to 8000 characters) or contains unsupported characters.');
  return {
    id, question,
    // The person's own words as free text; the structured fields stay empty so older readers are safe.
    answer,
    headline: { text: '', evidenceIds: [], quotes: [] },
    bullets: [],
    example: { text: '', evidenceIds: [], quotes: [] },
    extensions: [],
    // Always present: a card the person wrote never gets approach reminders written later.
    approach: [],
    consistency: { consistentWithResume: false, resumeQuote: '' },
    thinEvidence: false,
    author: 'user', updatedAt: new Date().toISOString(),
  };
}

/** Edited key-point text as '- line' lines: bullet markers stripped, empties dropped. Throws on control characters or excess length. */
function normalizeKeyPointsText(value) {
  const lines = String(value).split(/\r?\n/u).map(line => line.replace(/^\s*(?:[-•*]\s*)+/u, '').trim()).filter(Boolean);
  const joined = lines.map(line => `- ${line}`).join('\n');
  if (hasControl(String(value))) throw new Error('These key points contain unsupported characters.');
  if (joined.length > MAX_KEY_POINTS) throw new Error(`These key points are too long (up to ${MAX_KEY_POINTS} characters).`);
  return joined;
}

function assertScope(scope) { if (!SCOPES.has(scope)) throw new Error('This Q&A section is invalid.'); }

export async function saveInterviewQaCard({ userDataPath, nodeId, scope, card }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const index = store.cards.findIndex(item => item.id === card?.id);
    if (index < 0) throw new Error('This Q&A card no longer exists. Reload Q&A and try again.');
    const previous = store.cards[index];
    const edited = userCardFromPayload(card, { id: previous.id });
    if (normalizeQuestion(edited.question) !== normalizeQuestion(previous.question)
      && store.cards.some(item => item.id !== previous.id && normalizeQuestion(item.question) === normalizeQuestion(edited.question))) {
      throw new Error('That question is already in this section.');
    }
    recordUndo(historyKey, store, 'Edit card');
    // Key points survive an edit; a legacy card's cues are frozen first, tied to the old answer.
    let keyPoints = keyPointsOf(previous);
    let keyPointsFor = keyPoints ? previous.keyPointsFor : undefined;
    const previousAnswer = cardAnswerText(previous);
    if (!keyPoints && hasStoredCues(previous)) { keyPoints = cardCueText(previous); keyPointsFor = answerHash(previousAnswer); }
    // Key points the person edited: stored as '- line', tied to the answer just saved (reviewed, so not stale).
    if (keyPoints && typeof card.keyPoints === 'string') {
      const typed = normalizeKeyPointsText(card.keyPoints);
      if (typed !== normalizeKeyPointsText(keyPoints)) { keyPoints = typed; keyPointsFor = answerHash(edited.answer); }
    }
    if (!edited.answer) keyPoints = '';
    // What the writer made stays on the card, so a later edit is still compared with it.
    const generatedAnswer = typeof previous.generatedAnswer === 'string' ? previous.generatedAnswer : previous.author !== 'user' ? previousAnswer : '';
    // The kind of answer the question asks for survives an edit of its words.
    store.cards[index] = { ...edited, ...(generatedAnswer ? { generatedAnswer } : {}), ...(keyPoints ? { keyPoints, keyPointsFor: typeof keyPointsFor === 'string' ? keyPointsFor : '' } : {}), ...(INTERVIEW_CARD_KIND_NAMES.includes(previous.kind) ? { kind: previous.kind } : {}), ...(passedOnOf(previous).length ? { passedOn: passedOnOf(previous) } : {}), origin: previous.origin || 'catalog', source: previous.source || null };
    await writeStore(userDataPath, scope, nodeId, store);
    if (generatedAnswer) await recordAnswerEdit(userDataPath, { scope, cardId: previous.id, question: edited.question, generated: generatedAnswer, saved: edited.answer });
    return section(store, scope, historyKey);
  });
}

// ------------------------------------------------------------ edit log --

const EDIT_LOG_FILE = 'answer-edits.json';
const MAX_EDIT_ENTRIES = 200;
/** Records generated/saved answer pairs for later prompt improvement. A failed write never fails the save. */
async function recordAnswerEdit(userDataPath, { scope, cardId, question, generated, saved }) {
  try {
    const root = await storeRoot(userDataPath);
    const file = path.join(root, EDIT_LOG_FILE);
    let entries = [];
    try {
      const stat = await fs.promises.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_STORE_BYTES) {
        const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        if (Array.isArray(parsed?.entries)) entries = parsed.entries.filter(item => item && typeof item.cardId === 'string' && typeof item.generated === 'string');
      }
    } catch { /* no log yet */ }
    // A card id returns when the set is written again, so a pair is one generation of one card.
    const index = entries.findIndex(item => item.scope === scope && item.cardId === cardId && item.generated === generated);
    const at = new Date().toISOString();
    if (index < 0) {
      if (generated === saved) return;
      entries.push({ scope, cardId, question, generated, saved, at });
    } else {
      if (entries[index].saved === saved && entries[index].question === question) return;
      // Put back as generated: there is no edit left to learn from.
      if (generated === saved) entries.splice(index, 1);
      else entries.splice(index, 1, { ...entries[index], question, saved, at });
    }
    entries = entries.slice(-MAX_EDIT_ENTRIES);
    const tmp = path.join(root, `.${EDIT_LOG_FILE}.${crypto.randomBytes(8).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, entries }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await fs.promises.rename(tmp, file);
    } finally { await fs.promises.rm(tmp, { force: true }).catch(() => {}); }
  } catch { /* the log is evidence only */ }
}

/**
 * Makes the key points of a card's current answer. `generate({ question, answer })` resolves to an array of
 * lines; it runs outside the lock, and the result is stored only if the answer did not change meanwhile.
 */
export async function makeInterviewQaKeyPoints({ userDataPath, nodeId, scope, cardId, generate }) {
  assertScope(scope);
  const find = store => store.cards.find(item => item.id === cardId);
  const first = find(await readStore(userDataPath, scope, nodeId));
  if (!first) throw new Error('This Q&A card no longer exists. Reload Q&A and try again.');
  const answer = cardAnswerText(first);
  if (!answer.trim()) throw new Error('Write an answer before making key points.');
  const generated = await generate({ question: first.question, answer });
  const lines = (Array.isArray(generated) ? generated : []).map(line => String(line).replace(/^\s*(?:[-•*]\s+)/u, '').trim()).filter(Boolean);
  const seen = new Set(lines);
  const reminders = approachOf(first).map(item => item.text).filter(line => !seen.has(line));
  const keyPoints = [...lines, ...reminders].map(line => `- ${line}`).join('\n');
  if (!lines.length || keyPoints.length > MAX_KEY_POINTS || hasControl(keyPoints)) throw new Error('Could not make key points. Try again.');
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const card = find(store);
    if (!card || cardAnswerText(card) !== answer) throw new Error('This answer changed while key points were being made. Try again.');
    recordUndo(historyKey, store, keyPointsOf(card) || hasStoredCues(card) ? 'Regenerate key points' : 'Make key points');
    card.keyPoints = keyPoints;
    card.keyPointsFor = answerHash(answer);
    await writeStore(userDataPath, scope, nodeId, store);
    return section(store, scope, historyKey);
  });
}

/**
 * Writes one card's answer again. `generate({ question, answer, company, passedOn, siblings })` resolves to the new
 * text; like the key points it runs outside the lock and is stored only if the answer did not change meanwhile.
 * The answer it replaces is added to the card's passedOn list (newest last, all of them kept), so later rewrites differ from it.
 * If that answer was hand-edited, the generated one it was edited from is added before it.
 */
export async function rewriteInterviewQaAnswer({ userDataPath, nodeId, scope, cardId, generate }) {
  assertScope(scope);
  const find = store => store.cards.findIndex(item => item.id === cardId);
  const before = await readStore(userDataPath, scope, nodeId);
  const first = before.cards[find(before)];
  if (!first) throw new Error('This Q&A card no longer exists. Reload Q&A and try again.');
  const answer = cardAnswerText(first);
  // A hand-edited card also passes on the answer as generated, which the edit replaced.
  const original = typeof first.generatedAnswer === 'string' && first.generatedAnswer !== answer ? first.generatedAnswer : '';
  const passedOn = withPassedOn(passedOnOf(first), original);
  let total = 0;
  const siblings = [];
  for (const other of before.cards) {
    if (other === first || siblings.length >= MAX_SIBLINGS) continue;
    // A hand-added card is written on its own, not from a same-question card's answer.
    if (first.origin === 'user' && normalizeQuestion(other.question) === normalizeQuestion(first.question)) continue;
    const text = cardAnswerText(other).trim().slice(0, MAX_SIBLING_CHARS);
    if (!text || total + text.length > MAX_SIBLINGS_TOTAL) continue;
    total += text.length; siblings.push(text);
  }
  const written = await generate({ question: first.question, answer, company: before.company || '', passedOn, siblings });
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const index = find(store);
    const card = store.cards[index];
    if (!card || cardAnswerText(card) !== answer) throw new Error('This answer changed while it was being written. Try again.');
    recordUndo(historyKey, store, answer ? 'Regenerate answer' : 'Write answer');
    const next = userCardFromPayload({ question: card.question, answer: written }, { id: card.id });
    // Key points stay, marked as out of date; a legacy card's cues are frozen first.
    let keyPoints = keyPointsOf(card);
    let keyPointsFor = keyPoints ? card.keyPointsFor : undefined;
    if (!keyPoints && hasStoredCues(card)) { keyPoints = cardCueText(card); keyPointsFor = answerHash(answer); }
    const history = withPassedOn(withPassedOn(passedOnOf(card), original), answer);
    store.cards[index] = { ...next, author: 'generated', generatedAnswer: next.answer, origin: card.origin || 'catalog', source: card.source || null,
      ...(keyPoints ? { keyPoints, keyPointsFor: typeof keyPointsFor === 'string' ? keyPointsFor : '' } : {}),
      ...(INTERVIEW_CARD_KIND_NAMES.includes(card.kind) ? { kind: card.kind } : {}), ...(history.length ? { passedOn: history } : {}) };
    await writeStore(userDataPath, scope, nodeId, store);
    return section(store, scope, historyKey);
  });
}

export async function addInterviewQaCard({ userDataPath, nodeId, scope, card }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    if (store.cards.length >= MAX_CARDS) throw new Error('This Q&A section is full. Delete a card first.');
    const added = userCardFromPayload(card, { id: `user-${crypto.randomBytes(6).toString('hex')}` });
    recordUndo(historyKey, store, 'Add card');
    store.cards.push({ ...added, origin: 'user', source: null });
    store.tombstones = store.tombstones.filter(item => item !== normalizeQuestion(added.question));
    await writeStore(userDataPath, scope, nodeId, store);
    return section(store, scope, historyKey);
  });
}

/**
 * Puts one card just before or after another, as dragged in the list. Relative to a neighbour rather than a
 * whole new order, so a card added meanwhile is never lost and a filtered list can be rearranged too.
 */
export async function moveInterviewQaCard({ userDataPath, nodeId, scope, cardId, targetId, after = false }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const card = store.cards.find(item => item.id === cardId);
    const rest = store.cards.filter(item => item !== card);
    const at = rest.findIndex(item => item.id === targetId);
    if (!card || (at < 0 && targetId !== cardId)) throw new Error('This Q&A card no longer exists. Reload Q&A and try again.');
    if (at >= 0) {
      recordUndo(historyKey, store, 'Move card');
      rest.splice(at + (after ? 1 : 0), 0, card);
      store.cards = rest;
      await writeStore(userDataPath, scope, nodeId, store);
    }
    return section(store, scope, historyKey);
  });
}

export async function deleteInterviewQaCard({ userDataPath, nodeId, scope, cardId }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const card = store.cards.find(item => item.id === cardId);
    if (!card) throw new Error('This Q&A card no longer exists. Reload Q&A and try again.');
    recordUndo(historyKey, store, 'Delete card');
    store.cards = store.cards.filter(item => item !== card);
    // A deleted generated question must not come back on the next Prepare.
    // Another card with the same question keeps it alive, so no tombstone then.
    if (!store.cards.some(item => normalizeQuestion(item.question) === normalizeQuestion(card.question))) {
      store.tombstones = [...store.tombstones.filter(item => item !== normalizeQuestion(card.question)), normalizeQuestion(card.question)].slice(-MAX_TOMBSTONES);
    }
    await writeStore(userDataPath, scope, nodeId, store);
    return section(store, scope, historyKey);
  });
}

/** Deletes every card of one tab in a single write. Each question is remembered as deleted, as if removed one by one. */
export async function clearInterviewQaCards({ userDataPath, nodeId, scope }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const removed = store.cards.map(card => normalizeQuestion(card.question));
    // Clearing an empty tab keeps the earlier copy.
    if (store.cards.length) {
      recordUndo(historyKey, store, 'Clear all');
      store.cleared = { cards: store.cards, tombstones: store.tombstones, generatedAt: store.generatedAt, careerSnapshotId: store.careerSnapshotId };
    }
    store.cards = [];
    store.tombstones = [...store.tombstones.filter(item => !removed.includes(item)), ...new Set(removed)].slice(-MAX_TOMBSTONES);
    // An emptied General set was written from no career data any more.
    if (scope === 'foundation') { delete store.generatedAt; delete store.careerSnapshotId; }
    await writeStore(userDataPath, scope, nodeId, store);
    return section(store, scope, historyKey);
  });
}

/** Puts back what the last Clear all removed, while the tab is still empty. */
export async function undoClearInterviewQaCards({ userDataPath, nodeId, scope }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, scope, nodeId);
    const { cards, tombstones, generatedAt, careerSnapshotId } = store.cleared || {};
    if (store.cards.length || !cards?.length) throw new Error('There is nothing to undo here any more.');
    recordUndo(historyKey, store, 'Undo clear');
    store.cards = cards;
    store.tombstones = Array.isArray(tombstones) ? tombstones : [];
    if (generatedAt) store.generatedAt = generatedAt;
    if (careerSnapshotId) store.careerSnapshotId = careerSnapshotId;
    delete store.cleared;
    await writeStore(userDataPath, scope, nodeId, store);
    return section(store, scope, historyKey);
  });
}

/** Undoes the most recent edit or operation on one Q&A section. */
export async function undoInterviewQa({ userDataPath, nodeId, scope }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const bucket = historyBucket(historyKey);
    if (!bucket.undo.length) throw new Error('Nothing to undo.');
    const store = await readStore(userDataPath, scope, nodeId);
    const entry = bucket.undo.pop();
    bucket.redo.push({ label: entry.label, snapshot: snapshotOf(store) });
    applySnapshot(store, entry.snapshot, scope);
    await writeStore(userDataPath, scope, nodeId, store);
    const meta = scope === 'foundation' ? generalMeta(store) : {};
    return { ...section(store, scope, historyKey), ...meta };
  });
}

/** Redoes the most recently undone edit or operation on one Q&A section. */
export async function redoInterviewQa({ userDataPath, nodeId, scope }) {
  assertScope(scope);
  return locked(userDataPath, scope, nodeId, async (historyKey) => {
    const bucket = historyBucket(historyKey);
    if (!bucket.redo.length) throw new Error('Nothing to redo.');
    const store = await readStore(userDataPath, scope, nodeId);
    const entry = bucket.redo.pop();
    bucket.undo.push({ label: entry.label, snapshot: snapshotOf(store) });
    applySnapshot(store, entry.snapshot, scope);
    await writeStore(userDataPath, scope, nodeId, store);
    const meta = scope === 'foundation' ? generalMeta(store) : {};
    return { ...section(store, scope, historyKey), ...meta };
  });
}

// ------------------------------------------------------- empty tabs only --

// The tab a card is stored in says its set, so the writer's `set` is not kept; its kind is.
function generatedCard(card, { origin = 'catalog', source = null } = {}) {
  const { set: _set, ...rest } = structuredClone(card);
  return { ...rest, origin, source, author: 'generated', updatedAt: new Date().toISOString() };
}

// The writer numbers its cards from one again with every set it writes. General practice counts are kept by card id,
// so a General card written by Prepare takes an id from its own question: the same wording keeps its counts after the
// tab is cleared and written again, and a different question never inherits another's.
const generalCardId = question => `g-${crypto.createHash('sha256').update(normalizeQuestion(question)).digest('hex').slice(0, 12)}`;

function companyKey(value) { return normalizeQuestion(String(value || '').replace(/\b(?:incorporated|inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc)\b\.?/giu, ' ')); }
const isCompanyPlaceholder = value => /^unknown(?: company)?$/iu.test(String(value || '').trim());
/** A posting set re-pointed at another company. A placeholder or a legal-suffix spelling ("Acme" vs "Acme, Inc.") is the same company. */
function isRepointed(store, company) {
  const incoming = String(company || '').trim().slice(0, 200);
  const prior = String(store.company || '').trim();
  return !!incoming && !!prior && !isCompanyPlaceholder(incoming) && !isCompanyPlaceholder(prior) && companyKey(incoming) !== companyKey(prior);
}
const QA_SCOPES = Object.freeze(['foundation', 'company']);
const scopesOf = scopes => QA_SCOPES.filter(scope => (Array.isArray(scopes) ? scopes : []).includes(scope));

/**
 * The Q&A tabs with no cards, in the order General then posting: the only ones
 * a Prepare writes. A posting set re-pointed at `company` counts as empty:
 * the old company's generated cards are dropped and the set is written for
 * the new company, beside any card the person wrote.
 */
export async function emptyInterviewQaScopes({ userDataPath, nodeId, company = '' }) {
  const [foundation, posting] = await Promise.all([readStore(userDataPath, 'foundation', nodeId), readStore(userDataPath, 'company', nodeId)]);
  const empty = [];
  if (!foundation.cards.length) empty.push('foundation');
  if (!posting.cards.length || isRepointed(posting, company)) empty.push('company');
  return empty;
}

function uniqueCardId(store, id, key) {
  const taken = new Set(store.cards.map(item => item.id));
  if (!taken.has(id)) return id;
  for (let n = 1; ; n += 1) {
    const candidate = `g-${crypto.createHash('sha256').update(n === 1 ? key : `${key}#${n}`).digest('hex').slice(0, 12)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function fillCards(store, incoming) {
  const tombstoned = new Set(store.tombstones);
  for (const { variants: _variants, ...card } of incoming) {
    const key = normalizeQuestion(card.question);
    if (tombstoned.has(key)) continue;
    const index = store.cards.findIndex(item => normalizeQuestion(item.question) === key);
    if (index < 0) {
      // Worker ids are only unique within one bank; another helper's fill may
      // already hold the same id for a different question.
      if (store.cards.length < MAX_CARDS) store.cards.push({ ...card, id: uniqueCardId(store, card.id, key) });
      continue;
    }
    const existing = store.cards[index];
    // Two incoming cards for one question: the first answer is kept.
    if (isAnsweredCard(existing)) continue;
    store.cards[index] = { ...card, ...(Array.isArray(existing.approach) ? { approach: existing.approach } : {}), id: existing.id,
      origin: existing.origin || card.origin, source: existing.source || card.source };
  }
}

/**
 * Merge a freshly sealed answer bank and mapped disclosures into the stores.
 * `disclosureMapping` items: { question, sourceUrl, sourceDate, evidenceQuote,
 * target: 'foundation' | 'company' | 'none', cardQuestion }.
 *
 * Only a set that is listed in `scopes` and holds no cards (or is re-pointed
 * at another company) is written. Its
 * deletions are forgotten first, so every question can return, and the
 * posting's role gap questions are owed again. A set that has cards is left
 * exactly as it is: no new card, no added wording, no filled answer.
 */
export async function fillInterviewQaFromPreparation({ userDataPath, nodeId, bank, company = '', disclosureMapping = [], scopes = QA_SCOPES }) {
  const wanted = new Set(scopesOf(scopes));
  const generated = (bank?.cards || []).filter(isAnsweredCard);
  const foundationIncoming = generated.filter(card => interviewQaSetOf(card) === 'foundation').map(card => generatedCard({ ...card, id: generalCardId(card.question) }));
  const companyIncoming = generated.filter(card => interviewQaSetOf(card) === 'company').map(card => generatedCard(card));
  const links = [];
  for (const item of disclosureMapping) {
    const source = { url: item.sourceUrl, date: item.sourceDate || 'unknown', quote: item.evidenceQuote || '' };
    // A company mapping whose card did not survive (e.g. emptied by the fact
    // check) falls through to a needs-prep disclosed card.
    const mapped = item.target === 'company' && item.cardQuestion
      ? companyIncoming.find(entry => normalizeQuestion(entry.question) === normalizeQuestion(item.cardQuestion))
      : null;
    if (item.target === 'foundation' && item.cardQuestion) {
      links.push({ foundationQuestion: item.cardQuestion, question: item.question, sourceUrl: item.sourceUrl });
    } else if (mapped) {
      if (!mapped.source) { mapped.origin = 'disclosed'; mapped.source = source; }
    } else if (!companyIncoming.some(entry => normalizeQuestion(entry.question) === normalizeQuestion(item.question))) {
      companyIncoming.push({ id: `disclosed-${crypto.createHash('sha256').update(normalizeQuestion(item.question)).digest('hex').slice(0, 12)}`,
        question: item.question, headline: { text: '', evidenceIds: [], quotes: [] }, bullets: [],
        example: { text: '', evidenceIds: [], quotes: [] }, extensions: [], consistency: { consistentWithResume: false, resumeQuote: '' },
        thinEvidence: false, origin: 'disclosed', source, author: 'generated', updatedAt: new Date().toISOString() });
    }
  }
  await locked(userDataPath, 'foundation', nodeId, async () => {
    const store = await readStore(userDataPath, 'foundation', nodeId);
    // Checked inside the lock: a card added meanwhile keeps the tab as it is.
    if (wanted.has('foundation') && !store.cards.length) { store.tombstones = []; fillCards(store, foundationIncoming); }
    await writeStore(userDataPath, 'foundation', nodeId, store);
  });
  await locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const incomingCompany = String(company || '').trim().slice(0, 200);
    const priorCompany = String(store.company || '').trim();
    const repointed = isRepointed(store, incomingCompany);
    if (repointed) {
      // Re-pointed at another company: the old company's generated answers,
      // links and deletions do not apply. The person's own cards stay, and
      // the set is written for the new company beside them.
      store.cards = store.cards.filter(card => card.author === 'user');
      store.foundationLinks = [];
      store.tombstones = [];
    }
    // Checked inside the lock: a card added meanwhile keeps the tab as it is.
    if (wanted.has('company') && (repointed || !store.cards.length)) {
      store.tombstones = [];
      delete store.gapQuestionsGeneratedAt;
      fillCards(store, companyIncoming);
      const seen = new Set(store.foundationLinks.map(link => `${normalizeQuestion(link.foundationQuestion)}|${normalizeQuestion(link.question)}`));
      for (const link of links) {
        const key = `${normalizeQuestion(link.foundationQuestion)}|${normalizeQuestion(link.question)}`;
        if (!seen.has(key)) { seen.add(key); store.foundationLinks.push(link); }
      }
      store.foundationLinks = store.foundationLinks.slice(-MAX_LINKS);
    }
    if (incomingCompany && !(isCompanyPlaceholder(incomingCompany) && priorCompany)) store.company = incomingCompany;
    await writeStore(userDataPath, 'company', nodeId, store);
  });
  return loadInterviewQa({ userDataPath, nodeId });
}

/**
 * Write the General set from a career-only answer bank, under the General lock. A set that holds any card is
 * left as it is unless `replace` is set (the person confirmed it): then the whole set is replaced, and since the
 * new cards are already written when this runs, a failed write leaves the old cards untouched. Card ids stay
 * `g-<hash(question)>`, so practice counts follow a question that comes back with the same wording.
 */
export async function fillInterviewQaGeneral({ userDataPath, bank, replace = false, careerSnapshotId }) {
  const incoming = (bank?.cards || []).filter(card => isAnsweredCard(card) && interviewQaSetOf(card) === 'foundation')
    .map(card => generatedCard({ ...card, id: generalCardId(card.question) }));
  return locked(userDataPath, 'foundation', null, async (historyKey) => {
    const store = await readStore(userDataPath, 'foundation', null);
    if (!replace && store.cards.length) return { written: 0, kept: true, ...section(store, 'foundation', historyKey), ...generalMeta(store) };
    if (store.cards.length) recordUndo(historyKey, store, 'Write General Q&A again');
    store.cards = []; store.tombstones = [];
    fillCards(store, incoming);
    store.generatedAt = new Date().toISOString();
    if (typeof careerSnapshotId === 'string' && SNAPSHOT_ID.test(careerSnapshotId)) store.careerSnapshotId = careerSnapshotId; else delete store.careerSnapshotId;
    await writeStore(userDataPath, 'foundation', null, store);
    return { written: store.cards.length, ...section(store, 'foundation', historyKey), ...generalMeta(store) };
  });
}

// ------------------------------------------------------------ answer lines --

/** Every stored answer line as `{ field, index, statement }` (object statements only). */
function cardStatements(card) {
  const lines = [];
  const add = (field, index, statement) => { if (statement && typeof statement === 'object' && typeof statement.text === 'string' && statement.text.trim()) lines.push({ field, index, statement }); };
  add('headline', 0, card.headline);
  (Array.isArray(card.bullets) ? card.bullets : []).forEach((item, index) => add('bullets', index, item));
  add('example', 0, card.example);
  (Array.isArray(card.extensions) ? card.extensions : []).forEach((item, index) => add('extensions', index, item));
  return lines;
}

// ------------------------------------------------------ approach reminders --

/**
 * Add approach reminders to stored cards that have never been considered for
 * them (no `approach` field). `generate(units)` receives
 * `[{ id, question, lines:[{ id, text }] }]` and resolves to a Map of id to
 * `[{ text, example }]`; an empty list is saved too, so a question that is not
 * a "how do you work" question is asked about only once. A card edited while
 * the request ran is left for the next Prepare.
 */
export async function fillInterviewQaApproaches({ userDataPath, nodeId, generate, scopes: only = QA_SCOPES }) {
  const scopes = scopesOf(only);
  const linesOf = card => cardStatements(card).filter(line => line.field !== 'extensions').map(line => ({ id: `${line.field}[${line.index}]`, text: line.statement.text }));
  const units = [];
  for (const scope of scopes) {
    const store = await readStore(userDataPath, scope, nodeId);
    for (const card of store.cards) {
      if (!Array.isArray(card.approach)) units.push({ id: `${scope}:${card.id}`, scope, cardId: card.id, question: card.question, lines: linesOf(card) });
    }
  }
  if (!units.length) return { requested: 0, saved: 0 };
  const approaches = await generate(units.map(({ id, question, lines }) => ({ id, question, lines })));
  let saved = 0;
  for (const scope of scopes) {
    const mine = units.filter(unit => unit.scope === scope && Array.isArray(approaches?.get?.(unit.id)));
    if (!mine.length) continue;
    await locked(userDataPath, scope, nodeId, async () => {
      const store = await readStore(userDataPath, scope, nodeId);
      let changed = 0;
      for (const unit of mine) {
        const card = store.cards.find(item => item.id === unit.cardId);
        if (!card || Array.isArray(card.approach) || card.question !== unit.question) continue;
        const current = new Set(linesOf(card).map(line => line.text));
        card.approach = approachOf({ approach: approaches.get(unit.id) }).map(item => ({ text: item.text, example: current.has(item.example) ? item.example : '' }));
        changed += 1;
      }
      if (changed) await writeStore(userDataPath, scope, nodeId, store);
      saved += changed;
    });
  }
  return { requested: units.length, saved };
}

// ------------------------------------------------------- honest-gap answers --

/**
 * Write honest-gap answers: for cards that still have no answer after the
 * answer writer ran (questions about something the career text does not show),
 * and, once per posting, for the role's own experience questions that the
 * career text cannot answer, which are added as cards of the posting.
 *
 * `generate(units, { needRole, existing })` receives `[{ id, question }]` and
 * resolves to `{ gaps, added, asked }` (electron/ipc/interviewAnswerGap.js):
 * `gaps` is a Map of id to `{ admission, closest, approach }` for the units
 * that are gaps, and `added` is `[{ question, admission, closest, approach }]`,
 * wanted only when `needRole` is true. `existing` is every question and topic
 * already kept, so an added question never repeats one. A bare Map is read as
 * `gaps` alone.
 *
 * Only an empty generated card with no approach reminders is offered: a card
 * the person wrote is theirs, and a card with reminders is a "how do you work"
 * question, not one about past experience. A written gap answer is an answer
 * like any other, so it is never rewritten; an edit by the person makes it an
 * ordinary card. The role's questions are written once each time the posting's
 * set is written: a deleted one stays away until that set is emptied and
 * written again. Only the tabs listed in `scopes` are offered or written.
 */
export async function fillInterviewQaGaps({ userDataPath, nodeId, generate, scopes: only = QA_SCOPES }) {
  const scopes = scopesOf(only);
  const open = card => !isAnsweredCard(card) && card.author !== 'user' && !approachOf(card).length;
  const statement = value => ({ text: value, evidenceIds: [], quotes: [] });
  /** The stored fields of one gap answer, or null when it cannot be stored. */
  const gapFields = (gap) => {
    const admission = typeof gap?.admission === 'string' ? gap.admission.trim() : '';
    if (!admission || !text(admission, MAX_LINE)) return null;
    const closest = gap.closest && typeof gap.closest.text === 'string' && gap.closest.text.trim() && text(gap.closest.text, MAX_LINE)
      && typeof gap.closest.evidenceId === 'string' && typeof gap.closest.quote === 'string' ? gap.closest : null;
    return {
      headline: statement(admission),
      bullets: closest ? [{ stage: 'point', text: closest.text.trim(), evidenceIds: [closest.evidenceId], quotes: [{ evidenceId: closest.evidenceId, quote: closest.quote }] }] : [],
      example: statement(''), extensions: [], approach: approachOf({ approach: gap.approach }),
      consistency: { consistentWithResume: false, resumeQuote: '' }, thinEvidence: false, gap: true,
      author: 'generated', updatedAt: new Date().toISOString(),
    };
  };
  const units = [];
  const existing = [];
  let needRole = false;
  // Every kept question and topic is read, so an added question never repeats one; only the listed tabs are written.
  // A General-only run has no interview: the posting's store is neither read nor written.
  for (const scope of QA_SCOPES.filter(item => item === 'foundation' || nodeId)) {
    const store = await readStore(userDataPath, scope, nodeId);
    for (const card of store.cards) {
      existing.push(card.question);
      if (scopes.includes(scope) && open(card)) units.push({ id: `${scope}:${card.id}`, scope, cardId: card.id, question: card.question });
    }
    if (scope === 'company') { needRole = scopes.includes('company') && !store.gapQuestionsGeneratedAt; existing.push(...topicsOf(store).map(topic => topic.text)); }
  }
  if (!units.length && !needRole) return { requested: 0, saved: 0, added: 0 };
  const reply = await generate(units.map(({ id, question }) => ({ id, question })), { needRole, existing });
  const gaps = reply instanceof Map ? reply : reply?.gaps;
  const proposed = !(reply instanceof Map) && Array.isArray(reply?.added) ? reply.added : [];
  // Nothing was asked (no career text to judge against): the role's questions are still owed.
  const roleAnswered = needRole && !(reply instanceof Map) && reply?.asked !== false;
  let saved = 0;
  let added = 0;
  for (const scope of scopes) {
    const mine = units.filter(unit => unit.scope === scope && gaps?.get?.(unit.id));
    const addHere = scope === 'company' && roleAnswered;
    if (!mine.length && !addHere) continue;
    await locked(userDataPath, scope, nodeId, async () => {
      const store = await readStore(userDataPath, scope, nodeId);
      let changed = 0;
      for (const unit of mine) {
        const card = store.cards.find(item => item.id === unit.cardId);
        // Checked again inside the lock: an answer written meanwhile is kept.
        if (!card || !open(card) || card.question !== unit.question) continue;
        const fields = gapFields(gaps.get(unit.id));
        if (!fields) continue;
        Object.assign(card, fields);
        changed += 1;
      }
      saved += changed;
      if (addHere && !store.gapQuestionsGeneratedAt) {
        const tombstoned = new Set(store.tombstones);
        const taken = new Set([...store.cards.map(card => normalizeQuestion(card.question)), ...topicsOf(store).map(topic => normalizeQuestion(topic.text))]);
        for (const item of proposed) {
          const question = typeof item?.question === 'string' ? item.question.trim() : '';
          const key = normalizeQuestion(question);
          const fields = gapFields(item);
          if (!key || !text(question, MAX_QUESTION) || tombstoned.has(key) || taken.has(key) || !fields || store.cards.length >= MAX_CARDS) continue;
          taken.add(key);
          store.cards.push({ id: uniqueCardId(store, `gap-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`, key), question, ...fields, origin: 'posting', source: null });
          added += 1;
        }
        // Written once per posting, like the topic list, even when the role holds no gap.
        store.gapQuestionsGeneratedAt = new Date().toISOString();
        changed += 1;
      }
      if (changed) await writeStore(userDataPath, scope, nodeId, store);
    });
  }
  return { requested: units.length, saved, added };
}

/** Every saved card, Foundation then Company, each tagged with its scope; the practice call draws its questions from these. */
export async function loadInterviewQaLiveCards({ userDataPath, nodeId }) {
  const [foundation, company] = await Promise.all([readStore(userDataPath, 'foundation', nodeId), readStore(userDataPath, 'company', nodeId)]);
  return [
    ...foundation.cards.map(card => ({ ...card, scope: 'foundation' })),
    ...company.cards.map(card => ({ ...card, scope: 'company' })),
  ];
}

// ------------------------------------------------------ technical topics --

// A technical question has no one prepared answer: how it is asked changes the
// answer. So a posting keeps only a list of technical TOPICS, and a practice
// interviewer makes up its own question on a topic each call.
const MAX_TOPICS = 40;
const MAX_TOPIC = 160;
const TOPIC_ID = /^topic-[a-f0-9]{12}$/u;
const topicKey = value => normalizeQuestion(value);
export const interviewQaTopicId = value => `topic-${crypto.createHash('sha256').update(topicKey(value)).digest('hex').slice(0, 12)}`;
function topicsOf(store) {
  const seen = new Set();
  return (Array.isArray(store?.topics) ? store.topics : []).filter(item => {
    if (!item || typeof item.id !== 'string' || !TOPIC_ID.test(item.id) || typeof item.text !== 'string' || !item.text.trim() || !text(item.text, MAX_TOPIC) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  }).slice(0, MAX_TOPICS).map(item => ({ id: item.id, text: item.text.trim(), author: item.author === 'user' ? 'user' : 'generated' }));
}
const topicTombstonesOf = store => (Array.isArray(store?.topicTombstones) ? store.topicTombstones.filter(item => typeof item === 'string').slice(-MAX_TOMBSTONES) : []);
function cleanTopic(value) {
  const topic = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  if (!topic || !text(topic, MAX_TOPIC) || !topicKey(topic)) throw new Error('Write a topic of up to 160 characters.');
  return topic;
}

export async function loadInterviewQaTopics({ userDataPath, nodeId }) {
  return topicsOf(await readStore(userDataPath, 'company', nodeId));
}

export async function addInterviewQaTopic({ userDataPath, nodeId, text: value }) {
  const topic = cleanTopic(value);
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const topics = topicsOf(store);
    const id = interviewQaTopicId(topic);
    if (topics.some(item => item.id === id)) throw new Error('That topic is already listed.');
    if (topics.length >= MAX_TOPICS) throw new Error('This list holds at most 40 topics. Delete one first.');
    recordUndo(historyKey, store, 'Add topic');
    store.topics = [...topics, { id, text: topic, author: 'user' }];
    // Adding a topic back by hand lifts an earlier deletion of it.
    store.topicTombstones = topicTombstonesOf(store).filter(item => item !== id);
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

export async function deleteInterviewQaTopic({ userDataPath, nodeId, topicId }) {
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const topics = topicsOf(store);
    if (!topics.some(item => item.id === topicId)) throw new Error('That topic is no longer listed.');
    recordUndo(historyKey, store, 'Delete topic');
    store.topics = topics.filter(item => item.id !== topicId);
    store.topicTombstones = [...new Set([...topicTombstonesOf(store), topicId])].slice(-MAX_TOMBSTONES);
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

/** Deletes every topic of the posting in a single write. Like a single deletion, none of them is generated again. */
export async function clearInterviewQaTopics({ userDataPath, nodeId }) {
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const removed = topicsOf(store).map(item => item.id);
    if (removed.length) {
      recordUndo(historyKey, store, 'Clear topics');
      store.clearedTopics = { topics: store.topics, tombstones: topicTombstonesOf(store) };
    }
    store.topics = [];
    store.topicTombstones = [...new Set([...topicTombstonesOf(store), ...removed])].slice(-MAX_TOMBSTONES);
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

/** Puts back the topics the last Clear all removed, while the list is still empty. */
export async function undoClearInterviewQaTopics({ userDataPath, nodeId }) {
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const { topics, tombstones } = store.clearedTopics || {};
    if (topicsOf(store).length || !topics?.length) throw new Error('There is nothing to undo here any more.');
    recordUndo(historyKey, store, 'Undo clear topics');
    store.topics = topics;
    store.topicTombstones = Array.isArray(tombstones) ? tombstones : [];
    delete store.clearedTopics;
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

/**
 * Keeps the posting's topics in step with a Prepare.
 *
 * The topic list itself is written once per posting: after that the person's
 * additions and deletions are never undone. On every Prepare, a question card
 * that has no answer and came from the posting or from reported past interviews
 * is offered to `generate` too; one it marks technical becomes a topic and its
 * card is removed (and stays removed), because a technical question has no one
 * prepared answer. A card the person wrote or answered is never touched.
 *
 * `generate({ needList, questions })` resolves to `{ topics, technical }`, where
 * `technical` is `[{ question, topic }]` for the offered questions that are
 * technical; an array is read as `topics` alone. It is not called when there
 * is nothing to do.
 */
export async function fillInterviewQaTopics({ userDataPath, nodeId, generate }) {
  const convertible = card => !isAnsweredCard(card) && card.author !== 'user' && (card.origin === 'disclosed' || card.origin === 'posting');
  const before = await readStore(userDataPath, 'company', nodeId);
  const needList = !before.topicsGeneratedAt;
  const questions = before.cards.filter(convertible).map(card => card.question);
  if (!needList && !questions.length) return { generated: false, converted: 0, topics: topicsOf(before) };
  const reply = await generate({ needList, questions });
  const proposed = Array.isArray(reply) ? reply : Array.isArray(reply?.topics) ? reply.topics : [];
  const technical = Array.isArray(reply?.technical) ? reply.technical : [];
  return locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const topics = topicsOf(store);
    const taken = new Set([...topics.map(item => item.id), ...topicTombstonesOf(store)]);
    const add = (value) => {
      let topic;
      try { topic = cleanTopic(value); } catch { return; }
      const id = interviewQaTopicId(topic);
      if (taken.has(id) || topics.length >= MAX_TOPICS) return;
      taken.add(id); topics.push({ id, text: topic, author: 'generated' });
    };
    const writeList = !store.topicsGeneratedAt;
    if (writeList) for (const value of proposed) add(value);
    let converted = 0;
    for (const item of technical) {
      const key = normalizeQuestion(item?.question);
      const index = key ? store.cards.findIndex(card => normalizeQuestion(card.question) === key) : -1;
      // Checked again inside the lock: an answer written meanwhile keeps its card.
      if (index < 0 || !convertible(store.cards[index])) continue;
      add(item.topic);
      store.cards.splice(index, 1);
      store.tombstones = [...new Set([...store.tombstones, key])].slice(-MAX_TOMBSTONES);
      converted += 1;
    }
    store.topics = topics;
    if (writeList) store.topicsGeneratedAt = new Date().toISOString();
    if (writeList || converted) await writeStore(userDataPath, 'company', nodeId, store);
    return { generated: writeList, converted, topics };
  });
}

// ---------------------------------------------------------------- practice --

const MAX_PRACTICE_HISTORY = 10;
const practiceOf = store => (store.practice && typeof store.practice === 'object' && !Array.isArray(store.practice) ? store.practice : {});
const validOrder = order => (Array.isArray(order) ? order : []).filter(item => typeof item === 'string' && text(item, MAX_QUESTION)).slice(0, MAX_CARDS);
const hasPractice = practice => !!(practice.order?.length || practice.session || practice.feedback || practice.history?.length);

/** Save the AI-planned practice order (the Claude interviewer gets it as a plan). */
export async function saveInterviewPractice({ userDataPath, nodeId, practice }) {
  const order = validOrder(practice?.order);
  return locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    store.practice = { ...practiceOf(store), order, plannedAt: new Date().toISOString() };
    await writeStore(userDataPath, 'company', nodeId, store);
    return store.practice;
  });
}

export async function loadInterviewPractice({ userDataPath, nodeId }) {
  const practice = practiceOf(await readStore(userDataPath, 'company', nodeId));
  return hasPractice(practice) ? { order: validOrder(practice.order), plannedAt: practice.plannedAt || null, session: practice.session || null, feedback: practice.feedback || null, history: Array.isArray(practice.history) ? practice.history : [] } : null;
}

/** Arm (or replace) the one practice session of this helper; the code itself is never stored. */
export async function saveInterviewPracticeSession({ userDataPath, nodeId, session }) {
  if (!session || typeof session.codeHash !== 'string' || !/^[a-f0-9]{64}$/u.test(session.codeHash)) throw new Error('A practice session needs a code hash.');
  return locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    store.practice = { ...practiceOf(store), session: { ...session, nodeId: String(nodeId) } };
    await writeStore(userDataPath, 'company', nodeId, store);
    return store.practice.session;
  });
}

export async function updateInterviewPracticeSession({ userDataPath, nodeId, patch, when = null }) {
  return locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const practice = practiceOf(store);
    if (!practice.session) return null;
    // Checked inside the queue so a racing finish cannot be overwritten.
    if (typeof when === 'function' && !when(practice.session)) return null;
    store.practice = { ...practice, session: { ...practice.session, ...patch } };
    await writeStore(userDataPath, 'company', nodeId, store);
    return store.practice.session;
  });
}

/** Store the feedback of a finished practice interview, keeping earlier ones as history. */
export async function recordInterviewPracticeFeedback({ userDataPath, nodeId, feedback, receivedAt = new Date().toISOString(), codeHash = null }) {
  return locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const practice = practiceOf(store);
    // The one-shot decision is made here, inside the file's queue: two finish
    // calls racing on the same code cannot both pass a check made outside it.
    if (codeHash && (practice.session?.status !== 'armed' || practice.session.codeHash !== codeHash)) return null;
    const history = Array.isArray(practice.history) ? practice.history : [];
    const entry = { ...feedback, receivedAt, session: practice.session ? { armedAt: practice.session.armedAt || null, company: practice.session.company || '', role: practice.session.role || '' } : null };
    store.practice = {
      ...practice, feedback: entry,
      history: [...(practice.feedback ? [practice.feedback] : []), ...history].slice(0, MAX_PRACTICE_HISTORY),
      session: practice.session ? { ...practice.session, status: 'finished', finishedAt: receivedAt } : null,
    };
    await writeStore(userDataPath, 'company', nodeId, store);
    return entry;
  });
}

/** Every helper's practice session (for the registry's in-memory index). */
export async function listInterviewPracticeSessions({ userDataPath }) {
  const root = await storeRoot(userDataPath);
  let names = [];
  try { names = await fs.promises.readdir(path.join(root, 'company')); } catch { return []; }
  const sessions = [];
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    let parsed;
    try {
      const file = path.join(root, 'company', name);
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STORE_BYTES) continue;
      parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch { continue; }
    const session = parsed?.practice?.session;
    if (session && typeof session.codeHash === 'string' && typeof session.nodeId === 'string') sessions.push({ nodeId: session.nodeId, session });
  }
  return sessions;
}
