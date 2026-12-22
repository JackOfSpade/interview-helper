/**
 * The Q&A files: the General set, one set per interview or shared posting, the
 * posting aliases, the per-set queues and the in-memory undo history.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../utils/atomicWrite.js';
import { MAX_CARDS, normalizeQuestion, companyKey } from './interviewQaCardText.js';

const INTERVIEW_QA_DIRECTORY = 'interview-helper-qa';
const STORE_VERSION = 1;
export const MAX_STORE_BYTES = 2 * 1024 * 1024;
export const MAX_TOMBSTONES = 200;
export const MAX_LINKS = 40;
const SCOPES = new Set(['foundation', 'company']);
export const ORIGINS = new Set(['catalog', 'disclosed', 'posting', 'research', 'user']);
export async function storeRoot(userDataPath) {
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
      } catch (error) {
        // No alias file yet, or a damaged one: every interview keeps its own set. Any other failure
        // is reported (and not cached), or the next join would replace the file with an empty map.
        if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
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
  await atomicWriteFile(file, JSON.stringify({ version: 1, aliases: Object.fromEntries(next) }));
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
  // Held inside the current set's queue too, so no edit of it is between its read and its write.
  return serialized(`${userDataPath}\u0000aliases`, () => serialized(historyKeyFor(userDataPath, 'company', storeKeyOf(aliases, nodeId)), async () => {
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
  }));
}

function emptyStore(scope) {
  return { version: STORE_VERSION, scope, company: '', cards: [], tombstones: [], foundationLinks: [] };
}

export async function readStore(userDataPath, scope, nodeId) {
  const file = storeFile(await storeRoot(userDataPath), scope, nodeId, scope === 'company' ? await aliasesOf(userDataPath) : null);
  let stat;
  // Only a missing file is an empty set: any other failure must not be written over.
  try { stat = await fs.promises.lstat(file); } catch (error) { if (error?.code === 'ENOENT') return emptyStore(scope); throw error; }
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

export async function writeStore(userDataPath, scope, nodeId, store) {
  const root = await storeRoot(userDataPath);
  const file = storeFile(root, scope, nodeId, scope === 'company' ? await aliasesOf(userDataPath) : null);
  const kept = { ...store };
  // What Clear all removed stays only while its list is still empty.
  if (kept.cards.length) delete kept.cleared;
  if (kept.topics?.length) delete kept.clearedTopics;
  const encoded = JSON.stringify({ ...kept, version: STORE_VERSION, scope });
  if (Buffer.byteLength(encoded, 'utf8') > MAX_STORE_BYTES) throw new Error('Interview Q&A is too large to save.');
  await atomicWriteFile(file, encoded);
}

// Every store write for one file is serialized so concurrent edits from two
// helpers (both editing the shared Foundation set) cannot lose an update.
const queues = new Map();
export function serialized(key, task) {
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
export const scopeHistoryKey = async (userDataPath, scope, nodeId) => {
  const key = scope === 'company' ? storeKeyOf(await aliasesOf(userDataPath), nodeId) : '';
  return historyKeyFor(userDataPath, scope, key);
};
export function historyBucket(historyKey) {
  let bucket = qaHistory.get(historyKey);
  if (!bucket) { bucket = { undo: [], redo: [] }; qaHistory.set(historyKey, bucket); }
  return bucket;
}
export function snapshotOf(store) {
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
export function applySnapshot(store, snap, scope) {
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
export function recordUndo(historyKey, store, label) {
  if (!historyKey) return;
  const bucket = historyBucket(historyKey);
  bucket.undo.push({ label, snapshot: snapshotOf(store) });
  if (bucket.undo.length > MAX_HISTORY) bucket.undo.shift();
  bucket.redo = [];
}
/**
 * A Prepare writing into a set that has history is an undo step of its own. Without it, Undo and Redo
 * would go from the steps before Prepare straight over the set it wrote.
 */
export function recordPrepared(historyKey, store) {
  const bucket = qaHistory.get(historyKey);
  if (bucket?.undo.length || bucket?.redo.length) recordUndo(historyKey, store, 'Prepare');
}
export function historyState(historyKey) {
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
const MOVED = Symbol('moved');
export async function locked(userDataPath, scope, nodeId, task) {
  const historyKey = await scopeHistoryKey(userDataPath, scope, nodeId);
  // The interview may have joined a posting while this waited: queue again on the set it has now.
  const result = await serialized(historyKey, async () => {
    if (await scopeHistoryKey(userDataPath, scope, nodeId) !== historyKey) return MOVED;
    const before = qaHistory.get(historyKey);
    const kept = before && { undo: [...before.undo], redo: [...before.redo] };
    // An edit that failed is no step to undo, and must not have cost the steps to redo.
    try { return await task(historyKey); } catch (error) {
      if (kept) qaHistory.set(historyKey, kept); else qaHistory.delete(historyKey);
      throw error;
    }
  });
  return result === MOVED ? locked(userDataPath, scope, nodeId, task) : result;
}

// ------------------------------------------------------------- projection --

export function assertScope(scope) { if (!SCOPES.has(scope)) throw new Error('This Q&A section is invalid.'); }
