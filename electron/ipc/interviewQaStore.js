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
 * This module holds the person's own edits. The files and undo history are in
 * interviewQaStorage.js, and the other writers in the interviewQa* modules it
 * re-exports.
 *
 * Files are private main-process data (0600 under a 0700 directory, atomic
 * replace, no symlinks). User-authored text is trusted as the user's own words
 * and is only bounds-checked.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../utils/atomicWrite.js';
import { INTERVIEW_CARD_KIND_NAMES } from './interviewCardKinds.js';
import {
  MAX_STORE_BYTES,
  MAX_TOMBSTONES,
  storeRoot,
  readStore,
  writeStore,
  serialized,
  historyBucket,
  snapshotOf,
  applySnapshot,
  recordUndo,
  locked,
  assertScope,
} from './interviewQaStorage.js';
import {
  MAX_CARDS,
  MAX_QUESTION,
  hasControl,
  normalizeQuestion,
  text,
  approachOf,
  MAX_ANSWER,
  cardAnswerText,
  cardCueText,
} from './interviewQaCardText.js';
import {
  MAX_KEY_POINTS,
  answerHash,
  keyPointsOf,
  hasStoredCues,
  passedOnOf,
  withPassedOn,
  MAX_SIBLING_CHARS,
  MAX_SIBLINGS,
  MAX_SIBLINGS_TOTAL,
  section,
  generalMeta,
} from './interviewQaProjection.js';

export { normalizeQuestion, interviewQaSetOf, cardAnswerText, cardCueText, isAnsweredCard } from './interviewQaCardText.js';
export { interviewQaStoreKey, interviewQaPostingKey, deleteInterviewQa, bindInterviewQaPosting } from './interviewQaStorage.js';
export { loadInterviewGeneralQa, loadInterviewQa, interviewQaTopicId } from './interviewQaProjection.js';
export {
  emptyInterviewQaScopes,
  fillInterviewQaFromPreparation,
  fillInterviewQaGeneral,
  fillInterviewQaApproaches,
  fillInterviewQaGaps,
  loadInterviewQaLiveCards,
} from './interviewQaFill.js';
export {
  loadInterviewQaTopics,
  addInterviewQaTopic,
  deleteInterviewQaTopic,
  clearInterviewQaTopics,
  undoClearInterviewQaTopics,
  fillInterviewQaTopics,
} from './interviewQaTopicStore.js';
export {
  saveInterviewPractice,
  loadInterviewPractice,
  saveInterviewPracticeSession,
  updateInterviewPracticeSession,
  recordInterviewPracticeFeedback,
  listInterviewPracticeSessions,
} from './interviewQaPracticeStore.js';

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
    if (typeof card.keyPoints === 'string') {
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
function recordAnswerEdit(userDataPath, entry) {
  // One log for every set, so it has a queue of its own.
  return serialized(`${userDataPath}\u0000edits`, () => writeAnswerEdit(userDataPath, entry));
}
async function writeAnswerEdit(userDataPath, { scope, cardId, question, generated, saved }) {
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
    await atomicWriteFile(file, JSON.stringify({ version: 1, entries }));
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
    const entry = bucket.undo.at(-1);
    const replaced = { label: entry.label, snapshot: snapshotOf(store) };
    applySnapshot(store, entry.snapshot, scope);
    await writeStore(userDataPath, scope, nodeId, store);
    // The history moves only once the file has.
    bucket.undo.pop();
    bucket.redo.push(replaced);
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
    const entry = bucket.redo.at(-1);
    const replaced = { label: entry.label, snapshot: snapshotOf(store) };
    applySnapshot(store, entry.snapshot, scope);
    await writeStore(userDataPath, scope, nodeId, store);
    // The history moves only once the file has.
    bucket.redo.pop();
    bucket.undo.push(replaced);
    const meta = scope === 'foundation' ? generalMeta(store) : {};
    return { ...section(store, scope, historyKey), ...meta };
  });
}

// ------------------------------------------------------- empty tabs only --
