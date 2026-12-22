/** Strict argument checks of the Prepare and Q&A IPC channels. */
import { isInterviewHelperNodeId, isInterviewHelperSnapshotId } from './interviewHelper.js';
import {
  ID_RE,
  RUN_ID_RE,
  plainObject,
  normalizeInterviewPreparationJobUrlOrNull,
  normalizeInterviewPreparationJobUrl,
} from './interviewPreparationCommon.js';

function strictKeys(args, keys, message) {
  if (!plainObject(args) || Object.getPrototypeOf(args) !== Object.prototype && Object.getPrototypeOf(args) !== null
    || Reflect.ownKeys(args).length !== keys.length || keys.some(key => !Object.hasOwn(args, key)) || Reflect.ownKeys(args).some(key => !keys.includes(key))) throw new TypeError(message);
}
export function validateFolderListArgs(args) {
  strictKeys(args, ['nodeId'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId)) throw new TypeError('Interview preparation requires a valid request.');
}
export function validateFolderSelectArgs(args) {
  strictKeys(args, ['nodeId', 'token'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/u.test(args.token)) throw new TypeError('Interview preparation requires a valid request.');
}
const MAX_TYPED_JOB_CHARS = 2000;
// runId is optional: the window names each run so its live activity and its
// Cancel reach that run alone, never a later one for the same session.
const TYPED_JOB_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const typedJobRunIdValid = value => typeof value === 'string' && TYPED_JOB_RUN_ID.test(value);
export function validateTypedJobArgs(args) {
  // runId and generate (always write a stand-in listing) are optional.
  const keys = plainObject(args) ? ['nodeId', 'text', ...['runId', 'generate'].filter(key => Object.hasOwn(args, key))] : ['nodeId', 'text'];
  strictKeys(args, keys, 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.text !== 'string' || !args.text.trim() || args.text.length > MAX_TYPED_JOB_CHARS
    || (Object.hasOwn(args, 'runId') && !typedJobRunIdValid(args.runId))
    || (Object.hasOwn(args, 'generate') && typeof args.generate !== 'boolean')) throw new TypeError('Interview preparation requires a valid request.');
}
export function validateInterviewPrepareCancelArgs(args) {
  strictKeys(args, ['nodeId', 'runId'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.runId !== 'string' || !RUN_ID_RE.test(args.runId)) throw new TypeError('Interview preparation requires a valid request.');
}
export function validateTypedJobCancelArgs(args) {
  strictKeys(args, ['nodeId', 'runId'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || !typedJobRunIdValid(args.runId)) throw new TypeError('Interview preparation requires a valid request.');
}
const QA_SCOPES = ['foundation', 'company'];
const QA_CARD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;
export function validateQaLoadArgs(args) {
  // jobUrl and bundleArtifactId name the posting whose Q&A this interview shares; both are optional.
  strictKeys(args, ['nodeId', 'snapshotId', 'canonicalJobUrl', 'bundleArtifactId'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || !(args.snapshotId === null || isInterviewHelperSnapshotId(args.snapshotId))
    || !(args.canonicalJobUrl === null || (typeof args.canonicalJobUrl === 'string' && normalizeInterviewPreparationJobUrlOrNull(args.canonicalJobUrl) === args.canonicalJobUrl))
    || !(args.bundleArtifactId === null || (typeof args.bundleArtifactId === 'string' && ID_RE.test(args.bundleArtifactId)))) throw new TypeError('Interview Q&A requires a valid request.');
}
const QA_TOPIC_ID = /^topic-[a-f0-9]{12}$/u;
export function validateQaTopicAddArgs(args) {
  strictKeys(args, ['nodeId', 'text'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.text !== 'string' || args.text.length > 400) throw new TypeError('Interview Q&A requires a valid request.');
}
export function validateQaTopicDeleteArgs(args) {
  strictKeys(args, ['nodeId', 'topicId'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.topicId !== 'string' || !QA_TOPIC_ID.test(args.topicId)) throw new TypeError('Interview Q&A requires a valid request.');
}
export function validateQaCardArgs(args, requireId) {
  strictKeys(args, ['nodeId', 'scope', 'card'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || !QA_SCOPES.includes(args.scope) || !plainObject(args.card)
    || (requireId && (typeof args.card.id !== 'string' || !QA_CARD_ID.test(args.card.id)))
    || Buffer.byteLength(JSON.stringify(args.card), 'utf8') > 64 * 1024) throw new TypeError('Interview Q&A requires a valid request.');
}
export function validateQaDeleteArgs(args) {
  strictKeys(args, ['nodeId', 'scope', 'cardId'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || !QA_SCOPES.includes(args.scope) || typeof args.cardId !== 'string' || !QA_CARD_ID.test(args.cardId)) throw new TypeError('Interview Q&A requires a valid request.');
}
export const validateQaKeyPointsArgs = args => validateQaDeleteArgs(args);
export function validateQaClearCardsArgs(args) {
  strictKeys(args, ['nodeId', 'scope'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || !QA_SCOPES.includes(args.scope)) throw new TypeError('Interview Q&A requires a valid request.');
}
// General Q&A has no interview: its channels take no node id.
export function validateGeneralQaEmptyArgs(args) { strictKeys(args, [], 'General Q&A requires a valid request.'); }
export function validateGeneralQaCardArgs(args, requireId) {
  strictKeys(args, ['card'], 'General Q&A requires a valid request.');
  if (!plainObject(args.card) || (requireId && (typeof args.card.id !== 'string' || !QA_CARD_ID.test(args.card.id)))
    || Buffer.byteLength(JSON.stringify(args.card), 'utf8') > 64 * 1024) throw new TypeError('General Q&A requires a valid request.');
}
export function validateGeneralQaDeleteArgs(args) {
  strictKeys(args, ['cardId'], 'General Q&A requires a valid request.');
  if (typeof args.cardId !== 'string' || !QA_CARD_ID.test(args.cardId)) throw new TypeError('General Q&A requires a valid request.');
}
export function validateGeneralQaMoveArgs(args) {
  strictKeys(args, ['cardId', 'targetId', 'after'], 'General Q&A requires a valid request.');
  if (![args.cardId, args.targetId].every(id => typeof id === 'string' && QA_CARD_ID.test(id)) || typeof args.after !== 'boolean') throw new TypeError('General Q&A requires a valid request.');
}
// Regenerate one answer. `snapshotId` (the career data) is required.
export function validateQaRewriteArgs(args) {
  strictKeys(args, ['nodeId', 'scope', 'cardId', 'snapshotId', 'bundleArtifactId'], 'Interview Q&A requires a valid request.');
  validateQaKeyPointsArgs({ nodeId: args.nodeId, scope: args.scope, cardId: args.cardId });
  if (!isInterviewHelperSnapshotId(args.snapshotId) || (args.bundleArtifactId !== null && !ID_RE.test(args.bundleArtifactId))) throw new TypeError('Choose career data before regenerating an answer.');
}
export function validateGeneralQaRewriteArgs(args) {
  strictKeys(args, ['cardId', 'snapshotId'], 'General Q&A requires a valid request.');
  if (typeof args.cardId !== 'string' || !QA_CARD_ID.test(args.cardId) || !isInterviewHelperSnapshotId(args.snapshotId)) throw new TypeError('Choose career data before regenerating an answer.');
}
export function validateGeneralQaGenerateArgs(args) {
  strictKeys(args, ['snapshotId', 'runId', 'replace'], 'General Q&A requires a valid request.');
  if (!isInterviewHelperSnapshotId(args.snapshotId) || typeof args.runId !== 'string' || !RUN_ID_RE.test(args.runId) || typeof args.replace !== 'boolean') throw new TypeError('General Q&A requires a valid request.');
}
export function validateGeneralQaCancelArgs(args) {
  strictKeys(args, ['runId'], 'General Q&A requires a valid request.');
  if (typeof args.runId !== 'string' || !RUN_ID_RE.test(args.runId)) throw new TypeError('General Q&A requires a valid request.');
}
export function validateQaClearTopicsArgs(args) {
  strictKeys(args, ['nodeId'], 'Interview Q&A requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId)) throw new TypeError('Interview Q&A requires a valid request.');
}
export function validateInterviewPreparationLoadArgs(args) {
  strictKeys(args, ['nodeId', 'artifactId'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.artifactId !== 'string' || !ID_RE.test(args.artifactId)) throw new TypeError('Interview preparation requires a valid request.');
}
export function validateInterviewPreparedBriefLoadArgs(args) {
  strictKeys(args, ['nodeId', 'briefRecordId', 'snapshotId', 'canonicalJobUrl', 'bundleArtifactId', 'bundleArtifactDigest'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || typeof args.briefRecordId !== 'string' || !ID_RE.test(args.briefRecordId) || !isInterviewHelperSnapshotId(args.snapshotId)
    || normalizeInterviewPreparationJobUrl(args.canonicalJobUrl) !== args.canonicalJobUrl
    || typeof args.bundleArtifactId !== 'string' || !ID_RE.test(args.bundleArtifactId) || typeof args.bundleArtifactDigest !== 'string' || !ID_RE.test(args.bundleArtifactDigest)) throw new TypeError('Interview preparation requires a valid request.');
}
export function validateInterviewBriefRequestArgs(args) {
  strictKeys(args, ['nodeId', 'snapshotId', 'canonicalJobUrl', 'bundleArtifactId', 'manualAiRunId'], 'Interview preparation requires a valid request.');
  if (!isInterviewHelperNodeId(args.nodeId) || !isInterviewHelperSnapshotId(args.snapshotId)
    || normalizeInterviewPreparationJobUrl(args.canonicalJobUrl) !== args.canonicalJobUrl
    || typeof args.bundleArtifactId !== 'string' || !ID_RE.test(args.bundleArtifactId) || typeof args.manualAiRunId !== 'string' || !RUN_ID_RE.test(args.manualAiRunId)) throw new TypeError('Interview preparation requires a valid request.');
}

/** Prepare's own arguments: the brief request plus whether an existing preparation of the same inputs may be reused. */
export function validateInterviewPrepareArgs(args) {
  if (!plainObject(args)) throw new TypeError('Interview preparation requires a valid request.');
  const { reuseExisting, ...rest } = args;
  if (Object.hasOwn(args, 'reuseExisting') && typeof reuseExisting !== 'boolean') throw new TypeError('Interview preparation requires a valid request.');
  validateInterviewBriefRequestArgs(rest);
}
