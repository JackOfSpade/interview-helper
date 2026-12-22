/** Practice state kept with a posting's set: question order, the armed session, feedback and its history. */
import fs from 'node:fs';
import path from 'node:path';
import { MAX_STORE_BYTES, storeRoot, readStore, writeStore, locked } from './interviewQaStorage.js';
import { MAX_CARDS, MAX_QUESTION, text } from './interviewQaCardText.js';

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
