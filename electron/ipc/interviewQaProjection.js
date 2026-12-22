/** What the renderer is given: the stored sets as cards and topics, with their undo state. */
import crypto from 'node:crypto';
import { INTERVIEW_CARD_KIND_NAMES } from './interviewCardKinds.js';
import { MAX_TOMBSTONES, ORIGINS, readStore, scopeHistoryKey, historyState } from './interviewQaStorage.js';
import { hasControl, normalizeQuestion, text, cardAnswerText, cardCueText, isAnsweredCard, cardStatus } from './interviewQaCardText.js';

/** Public, renderer-safe projection (no evidence IDs or private quotes). */
export const MAX_KEY_POINTS = 1500;
export const answerHash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
export const keyPointsOf = card => (typeof card?.keyPoints === 'string' && card.keyPoints.trim() && card.keyPoints.length <= MAX_KEY_POINTS && !hasControl(card.keyPoints) ? card.keyPoints.trim() : '');
export const hasStoredCues = card => Array.isArray(card?.cues) && card.cues.length > 0;
// Answers the candidate passed on (newest last). Never sent to the renderer; dropped when not a list of strings.
export const passedOnOf = card => (Array.isArray(card?.passedOn) && card.passedOn.every(item => typeof item === 'string')
  ? card.passedOn.filter((item, index, all) => item.trim() && all.indexOf(item) === index) : []);
export const withPassedOn = (list, answer) => (typeof answer === 'string' && answer.trim() && !list.includes(answer) ? [...list, answer] : list);
export const MAX_SIBLING_CHARS = 1500;
export const MAX_SIBLINGS = 20;
export const MAX_SIBLINGS_TOTAL = 20000;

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

export function section(store, scope, historyKey = '') {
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

export const SNAPSHOT_ID = /^[a-f0-9]{64}$/u;
/** When and from which career data the General set was last written (null for a set written before this was kept). */
export function generalMeta(store) {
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

// A technical question has no one prepared answer: how it is asked changes the
// answer. So a posting keeps only a list of technical TOPICS, and a practice
// interviewer makes up its own question on a topic each call.
export const MAX_TOPICS = 40;
export const MAX_TOPIC = 160;
const TOPIC_ID = /^topic-[a-f0-9]{12}$/u;
export const topicKey = value => normalizeQuestion(value);
export const interviewQaTopicId = value => `topic-${crypto.createHash('sha256').update(topicKey(value)).digest('hex').slice(0, 12)}`;
export function topicsOf(store) {
  const seen = new Set();
  return (Array.isArray(store?.topics) ? store.topics : []).filter(item => {
    if (!item || typeof item.id !== 'string' || !TOPIC_ID.test(item.id) || typeof item.text !== 'string' || !item.text.trim() || !text(item.text, MAX_TOPIC) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  }).slice(0, MAX_TOPICS).map(item => ({ id: item.id, text: item.text.trim(), author: item.author === 'user' ? 'user' : 'generated' }));
}
export const topicTombstonesOf = store => (Array.isArray(store?.topicTombstones) ? store.topicTombstones.filter(item => typeof item === 'string').slice(-MAX_TOMBSTONES) : []);
