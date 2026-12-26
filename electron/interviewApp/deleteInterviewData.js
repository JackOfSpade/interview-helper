/**
 * Removes everything saved for a deleted interview: its practice calls, saved practice
 * interviews, practice counts, Q&A with its rehearsal progress, research, answer sets, job listing and career data.
 * What a listed interview or General Q&A still uses is kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteFile } from '../utils/atomicWrite.js';
import { deleteInterviewQa, interviewQaStoreKey } from '../ipc/interviewQaStore.js';
import { recallSetPrefix } from '../recall/sets.js';
import { removeRecall } from '../recall/store.js';
import { createQuestionHistory } from '../practiceCall/questionHistory.js';

const HASH = /^[a-f0-9]{64}$/u;

async function readJson(file) {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { return null; }
}
async function names(directory) {
  try { return await fs.promises.readdir(directory); } catch { return []; }
}
const remove = target => fs.promises.rm(target, { recursive: true, force: true });

/** The job listing and career data one interview's saved fields point at. */
function addRefs(refs, artifactId, snapshotId) {
  if (HASH.test(artifactId || '')) refs.artifacts.add(artifactId);
  if (HASH.test(snapshotId || '')) refs.snapshots.add(snapshotId);
}
const addDataRefs = (refs, data) => addRefs(refs, data?.interviewHelperApplicationBundle?.artifactId, data?.interviewHelperCareerSnapshotId);

/** A call's record, else (a call that never saved one) the start line of its debug log. */
async function callStart(directory) {
  const record = await readJson(path.join(directory, 'call.json'));
  if (record?.nodeId) return { nodeId: record.nodeId, args: record.startArgs };
  const log = await fs.promises.readFile(path.join(directory, 'debug.jsonl'), 'utf8').catch(() => '');
  for (const line of log.split('\n')) {
    if (!line.includes('"start"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // a torn line
    const args = entry?.event === 'start' ? entry.data?.args : null;
    if (args?.nodeId) return { nodeId: args.nodeId, args };
  }
  // No usable log: the call is nobody's.
  return null;
}

/** Briefs, answer sets, the listing and its summary of every job listing no longer used. */
async function removeListings(root, artifacts) {
  if (!artifacts.size) return;
  const dir = name => path.join(root, name);
  const briefs = new Set(); const records = new Set();
  for (const name of await names(dir('interview-helper-prepared-briefs'))) {
    const file = path.join(dir('interview-helper-prepared-briefs'), name);
    const saved = await readJson(file);
    if (!artifacts.has(saved?.brief?.inputs?.applicationArtifactId)) continue;
    briefs.add(saved.brief.briefId); records.add(saved.recordId);
    await remove(file);
  }
  const unbound = new Set(); const bound = new Set();
  for (const name of await names(dir('interview-helper-answer-bindings'))) {
    const file = path.join(dir('interview-helper-answer-bindings'), name);
    const binding = await readJson(file);
    if (!briefs.has(binding?.briefId)) { bound.add(binding?.answerBankRecordId); continue; }
    unbound.add(binding.answerBankRecordId);
    await remove(file);
  }
  for (const id of unbound) if (HASH.test(id || '') && !bound.has(id)) await remove(path.join(dir('interview-helper-answer-banks'), `${id}.json`));
  for (const name of await names(dir('interview-helper-prepared-index'))) {
    const file = path.join(dir('interview-helper-prepared-index'), name);
    if (records.has((await readJson(file))?.briefRecordId)) await remove(file);
  }
  for (const id of artifacts) {
    await remove(path.join(dir('interview-helper-artifacts'), `${id}.json`));
    await remove(path.join(dir('interview-listing-summaries'), `${id}.json`));
  }
}

/** The imported career text and the converted copies of its files. */
async function removeCareerData(root, snapshots, kept) {
  if (!snapshots.size) return;
  const fileOf = id => path.join(root, 'career-text', `${id}.json`);
  const texts = async ids => new Set((await Promise.all([...ids].map(id => readJson(fileOf(id)))))
    .flatMap(saved => (Array.isArray(saved?.sources) ? saved.sources.map(source => source.text) : [])));
  const gone = await texts(snapshots); const used = await texts(kept);
  const conversions = path.join(root, 'interview-helper-career-conversions');
  for (const folder of await names(conversions)) {
    for (const name of await names(path.join(conversions, folder))) {
      if (!name.endsWith('.txt')) continue;
      const converted = (await fs.promises.readFile(path.join(conversions, folder, name), 'utf8').catch(() => '')).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
      if (gone.has(converted) && !used.has(converted)) await remove(path.join(conversions, folder));
    }
  }
  for (const id of snapshots) {
    await remove(fileOf(id));
    await remove(path.join(root, 'career-snapshot-store', 'career-snapshots', `${id}.json`));
  }
}

/** The answer-edit log entries of the cards in the posting set about to go. */
async function removeAnswerEdits(root, cardIds) {
  const file = path.join(root, 'interview-helper-qa', 'answer-edits.json');
  const log = await readJson(file);
  if (!cardIds.size || !Array.isArray(log?.entries)) return;
  const entries = log.entries.filter(entry => !(entry?.scope === 'company' && cardIds.has(entry.cardId)));
  if (entries.length !== log.entries.length) await atomicWriteFile(file, JSON.stringify({ ...log, entries }));
}

/**
 * `userDataPath` is the interview data folder, `session` the deleted interview (`{ id, data }`)
 * and `state` the list as saved without it.
 */
export async function deleteInterviewData({ userDataPath, session, state }) {
  const nodeId = String(session?.id || '');
  const listed = Array.isArray(state?.sessions) ? state.sessions : [];
  if (!nodeId || listed.some(item => item.id === nodeId)) throw new Error('This interview is still in the list.');
  const remaining = listed.map(item => item.id);
  const gone = { artifacts: new Set(), snapshots: new Set() };
  const kept = { artifacts: new Set(), snapshots: new Set() };
  addDataRefs(gone, session.data);
  for (const item of listed) addDataRefs(kept, item.data);
  addRefs(kept, null, state.generalCareer?.snapshotId);

  const calls = path.join(userDataPath, 'practice-calls');
  for (const callId of await names(calls)) {
    const start = await callStart(path.join(calls, callId));
    const own = start?.nodeId === nodeId;
    if (!own && !remaining.includes(start?.nodeId)) continue;
    addRefs(own ? gone : kept, start.args?.bundleArtifactId, start.args?.snapshotId);
    if (own) await remove(path.join(calls, callId));
  }

  // Saved practice interviews and counts are filed by posting, which interviews can share.
  const key = await interviewQaStoreKey({ userDataPath, nodeId });
  const keys = await Promise.all(remaining.map(id => interviewQaStoreKey({ userDataPath, nodeId: id })));
  if (!keys.includes(key)) {
    const saved = path.join(userDataPath, 'practice-interviews');
    for (const id of await names(saved)) {
      if ((await readJson(path.join(saved, id, 'interview.json')))?.key === key) await remove(path.join(saved, id));
    }
    await createQuestionHistory({ filePath: path.join(userDataPath, 'practice-question-history.json') }).remove(key);
    const stored = createHash('sha256').update(key).digest('hex');
    const set = await readJson(path.join(userDataPath, 'interview-helper-qa', 'company', `${stored}.json`));
    await removeAnswerEdits(userDataPath, new Set((set?.cards || []).map(card => card.id)));
  }
  await deleteInterviewQa({ userDataPath, nodeId, remainingNodeIds: remaining });

  await removeListings(userDataPath, new Set([...gone.artifacts].filter(id => !kept.artifacts.has(id))));
  await removeCareerData(userDataPath, new Set([...gone.snapshots].filter(id => !kept.snapshots.has(id))), kept.snapshots);
  // Last: a damaged progress file fails here, with everything else already gone.
  if (!keys.includes(key)) {
    const prefix = recallSetPrefix(key);
    await removeRecall({ userDataPath }, cardId => cardId.startsWith(prefix));
  }
}
