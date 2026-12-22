/** The sealed, shareable prepared brief: its exact shape and its private store. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PREPARED_BRIEF_DIR, PREPARED_BRIEF_SCHEMA_VERSION, MAX_PREPARED_BRIEF_BYTES, readBoundedStoreJson } from './interviewPreparationBundle.js';
import {
  MAX_BRIEF_TEXT,
  MAX_BRIEF_ITEMS,
  ID_RE,
  sha256,
  throwIfAborted,
  plainObject,
  isInside,
  hasControl,
  stable,
  normalizeInterviewPreparationJobUrl,
  privateStoreRoot,
} from './interviewPreparationCommon.js';

function preparedBriefStoreRoot(userDataPath) {
  return privateStoreRoot(userDataPath, PREPARED_BRIEF_DIR, 'prepared brief store');
}

export function exactObject(value, keys) {
  return plainObject(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key))
    && Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key));
}

function publicBriefText(value, maximum = MAX_BRIEF_TEXT, allowEmpty = false) {
  return typeof value === 'string' && value.length <= maximum && !hasControl(value)
    && (allowEmpty ? value === '' || !!value.trim() : !!value.trim());
}

function publicBriefTextList(value) {
  return Array.isArray(value) && value.length <= MAX_BRIEF_ITEMS && value.every(item => publicBriefText(item));
}

function publicBriefEvidence(value) {
  return Array.isArray(value) && value.length <= MAX_BRIEF_ITEMS && value.every(item => exactObject(item, ['fact', 'sourceId', 'sourceUrl', 'sourceDate'])
    && publicBriefText(item.fact) && typeof item.sourceId === 'string' && /^[a-f0-9]{16}$/u.test(item.sourceId)
    && normalizeInterviewPreparationJobUrl(item.sourceUrl) === item.sourceUrl && publicBriefText(item.sourceDate, 80));
}

function publicBriefPositioning(value) {
  return Array.isArray(value) && value.length <= MAX_BRIEF_ITEMS && value.every(item => exactObject(item, ['documentKind', 'point'])
    && ['resume', 'coverLetter'].includes(item.documentKind) && publicBriefText(item.point));
}

function publicBriefSources(value) {
  return Array.isArray(value) && value.length <= MAX_BRIEF_ITEMS * 2 && value.every(item => exactObject(item, ['sourceId', 'sourceUrl', 'sourceDate'])
    && typeof item.sourceId === 'string' && /^[a-f0-9]{16}$/u.test(item.sourceId)
    && normalizeInterviewPreparationJobUrl(item.sourceUrl) === item.sourceUrl && publicBriefText(item.sourceDate, 80));
}

function publicBriefSemantic(brief) {
  return {
    version: brief.version, inputs: brief.inputs, role: brief.role,
    roleThemes: brief.roleThemes, companyFacts: brief.companyFacts,
    recentContext: brief.recentContext, likelyQuestions: brief.likelyQuestions,
    questionsToAsk: brief.questionsToAsk, applicationPositioning: brief.applicationPositioning,
    warnings: brief.warnings,
  };
}

export function derivedPublicBriefSources(brief) {
  const unique = new Map();
  for (const item of [...brief.companyFacts, ...brief.recentContext]) {
    if (!unique.has(item.sourceId)) unique.set(item.sourceId, { sourceId: item.sourceId, sourceUrl: item.sourceUrl, sourceDate: item.sourceDate });
  }
  return [...unique.values()];
}

/** Main-process validation for the compact public brief before it is sealed. */
export function isPublishedInterviewBrief(brief) {
  const keys = ['version', 'briefId', 'createdAt', 'inputs', 'role', 'roleThemes', 'companyFacts', 'recentContext', 'likelyQuestions', 'questionsToAsk', 'applicationPositioning', 'warnings', 'sources'];
  if (!exactObject(brief, keys) || brief.version !== 1 || !ID_RE.test(brief.briefId)
    || !publicBriefText(brief.createdAt, 80)
    || !exactObject(brief.inputs, ['careerSnapshotId', 'jobUrlSha256', 'applicationArtifactId', 'applicationArtifactDigest'])
    || ![brief.inputs.careerSnapshotId, brief.inputs.jobUrlSha256, brief.inputs.applicationArtifactId, brief.inputs.applicationArtifactDigest].every(ID_RE.test.bind(ID_RE))) return false;
  if (!exactObject(brief.role, ['title', 'company', 'location', 'summary'])
    || !['title', 'company', 'location'].every(key => publicBriefText(brief.role[key], 300))
    || !publicBriefText(brief.role.summary, MAX_BRIEF_TEXT, true)
    || !publicBriefTextList(brief.roleThemes) || !publicBriefEvidence(brief.companyFacts)
    || !publicBriefEvidence(brief.recentContext) || !publicBriefTextList(brief.likelyQuestions)
    || !publicBriefTextList(brief.questionsToAsk) || !publicBriefPositioning(brief.applicationPositioning)
    || !publicBriefTextList(brief.warnings) || !publicBriefSources(brief.sources)) return false;
  const evidence = [...brief.companyFacts, ...brief.recentContext];
  if (!evidence.every(item => item.sourceId === sha256(item.sourceUrl).slice(0, 16))) return false;
  return brief.briefId === sha256(stable(publicBriefSemantic(brief)))
    && stable(brief.sources) === stable(derivedPublicBriefSources(brief));
}

/** The record address includes every public field, including createdAt/sources. */
export function interviewPreparedBriefRecordId(brief) {
  return isPublishedInterviewBrief(brief) ? sha256(stable(brief)) : '';
}

async function loadPreparedBriefByRecordId({ recordId, userDataPath } = {}) {
  if (!ID_RE.test(recordId || '') || typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) return null;
  let root;
  try { root = await preparedBriefStoreRoot(userDataPath); } catch { return null; }
  const file = path.join(root, `${recordId}.json`);
  if (!isInside(root, file)) return null;
  try {
    const record = await readBoundedStoreJson(file, MAX_PREPARED_BRIEF_BYTES);
    if (!exactObject(record, ['schemaVersion', 'recordId', 'brief'])
      || record.schemaVersion !== PREPARED_BRIEF_SCHEMA_VERSION || record.recordId !== recordId
      || !isPublishedInterviewBrief(record.brief) || interviewPreparedBriefRecordId(record.brief) !== recordId) return null;
    return record.brief;
  } catch { return null; }
}

/**
 * Reload the exact brief that the main process published.  A renderer can
 * compute ordinary hashes, but it cannot make this app-owned record appear.
 */
export async function loadInterviewPreparedBrief({ briefRecordId, brief, userDataPath } = {}) {
  const recordId = typeof briefRecordId === 'string' && ID_RE.test(briefRecordId)
    ? briefRecordId : interviewPreparedBriefRecordId(brief);
  if (!recordId || (brief && interviewPreparedBriefRecordId(brief) !== recordId)) return null;
  const stored = await loadPreparedBriefByRecordId({ recordId, userDataPath });
  return stored && (!brief || stable(stored) === stable(brief)) ? stored : null;
}

/** Atomically seal a validated brief and independently reload it before use. */
export async function publishInterviewPreparedBrief({ brief, userDataPath, signal } = {}) {
  throwIfAborted(signal);
  const recordId = interviewPreparedBriefRecordId(brief);
  if (!recordId) throw new Error('invalid interview brief');
  const root = await preparedBriefStoreRoot(userDataPath);
  throwIfAborted(signal);
  const target = path.join(root, `${recordId}.json`);
  if (!isInside(root, target)) throw new Error('unsafe prepared brief store');
  const tmp = path.join(root, `.${recordId}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  const record = { schemaVersion: PREPARED_BRIEF_SCHEMA_VERSION, recordId, brief };
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    throwIfAborted(signal);
    try { await fs.promises.link(tmp, target); } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const published = await loadPreparedBriefByRecordId({ recordId, userDataPath });
    if (!published || stable(published) !== stable(brief)) throw new Error('published interview brief could not be verified');
    throwIfAborted(signal);
    return Object.freeze({ brief: published, briefRecordId: recordId });
  } finally {
    await fs.promises.unlink(tmp).catch(() => undefined);
  }
}
