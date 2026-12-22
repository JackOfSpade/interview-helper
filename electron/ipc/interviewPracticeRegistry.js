/**
 * Armed practice sessions and their feedback.
 *
 * Filing a practice call's review arms one session code for that interview and
 * finishes it with the feedback: the registry validates it and stores it under
 * the interview. The store keeps only the code's hash. A code is one-shot: a
 * second finish is reported as a duplicate, and an unknown or expired code
 * stores nothing.
 */
import { PRACTICE_CODE_RE, newPracticeCode, practiceCodeHash, validatePracticeFeedback } from './interviewQaPractice.js';
import { listInterviewPracticeSessions, loadInterviewPractice, recordInterviewPracticeFeedback, saveInterviewPracticeSession, updateInterviewPracticeSession } from './interviewQaStore.js';

const PRACTICE_SESSION_TTL_MS = 3 * 60 * 60_000;
const DEFAULT_STORE = Object.freeze({ listInterviewPracticeSessions, loadInterviewPractice, recordInterviewPracticeFeedback, saveInterviewPracticeSession, updateInterviewPracticeSession });

const clipText = (value, max) => String(value || '').replace(/\s+/gu, ' ').trim().slice(0, max);

export function createInterviewPracticeRegistry({ userDataPath, now = Date.now, store = DEFAULT_STORE, ttlMs = PRACTICE_SESSION_TTL_MS, randomBytes } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('The practice registry needs the user data path.');
  // codeHash -> nodeId. Built once from disk (sessions armed before an app
  // restart), kept current by this registry's own writes. An unknown code is
  // an O(1) miss that never makes the store rescan the disk.
  // The load itself is cached (not its result): two callers that arrive before
  // the disk read ends must share one map, or the later build would replace the
  // map an earlier caller had already added a freshly armed code to.
  let indexLoading = null;
  const loadIndex = () => {
    indexLoading ||= (async () => {
      const built = new Map();
      for (const item of await store.listInterviewPracticeSessions({ userDataPath })) built.set(item.session.codeHash, item.nodeId);
      return built;
    })();
    // A failed read is not remembered: the next call tries the disk again.
    indexLoading.catch(() => { indexLoading = null; });
    return indexLoading;
  };
  const expired = session => {
    const armedAt = Date.parse(session?.armedAt || '');
    return !Number.isFinite(armedAt) || armedAt + ttlMs < now();
  };
  const effectiveStatus = session => {
    if (!session) return 'none';
    if (session.status === 'armed' && expired(session)) return 'expired';
    return ['armed', 'finished', 'cancelled', 'expired'].includes(session.status) ? session.status : 'none';
  };

  async function arm({ nodeId, company = '', role = '', questionCount = 0 }) {
    if (typeof nodeId !== 'string' || !nodeId) throw new TypeError('A practice session needs its helper.');
    const current = (await store.loadInterviewPractice({ userDataPath, nodeId }))?.session;
    if (effectiveStatus(current) === 'armed') throw Object.assign(new Error('A practice interview is already in progress for this helper. Finish it in the Claude chat or cancel it first.'), { code: 'already_armed' });
    const code = newPracticeCode(randomBytes);
    const codeHash = practiceCodeHash(code);
    const known = await loadIndex();
    for (const [hash, owner] of known) if (owner === nodeId) known.delete(hash);
    await store.saveInterviewPracticeSession({ userDataPath, nodeId, session: {
      codeHash, status: 'armed', armedAt: new Date(now()).toISOString(), company: clipText(company, 120), role: clipText(role, 160),
      questionCount: Number.isInteger(questionCount) ? questionCount : 0,
    } });
    known.set(codeHash, nodeId);
    return code;
  }

  async function resolve(code) {
    if (typeof code !== 'string' || !PRACTICE_CODE_RE.test(code.trim())) return null;
    const codeHash = practiceCodeHash(code.trim());
    const known = await loadIndex();
    const nodeId = known.get(codeHash);
    if (!nodeId) return null;
    const practice = await store.loadInterviewPractice({ userDataPath, nodeId });
    if (practice?.session?.codeHash === codeHash) return { nodeId, session: practice.session };
    known.delete(codeHash);
    return null;
  }

  async function finish(code, payload) {
    const found = await resolve(code);
    if (!found) return { status: 'unknown_session' };
    const status = effectiveStatus(found.session);
    if (status === 'finished') return { status: 'duplicate' };
    if (status !== 'armed') return { status };
    let feedback;
    try { feedback = validatePracticeFeedback(payload); } catch (error) { return { status: 'rejected', note: `The feedback was not accepted: ${error.message}` }; }
    const stored = await store.recordInterviewPracticeFeedback({ userDataPath, nodeId: found.nodeId, feedback, receivedAt: new Date(now()).toISOString(), codeHash: found.session.codeHash });
    return { status: stored ? 'accepted' : 'duplicate' };
  }

  /** Closes an armed session; a finished one is left as it is. */
  async function cancel(nodeId) {
    await store.updateInterviewPracticeSession({ userDataPath, nodeId, patch: { status: 'cancelled', cancelledAt: new Date(now()).toISOString() },
      when: session => session.status === 'armed' });
  }

  return Object.freeze({ arm, finish, cancel });
}

// ------------------------------------------------------------- singleton --

let registry = null;
export function configureInterviewPracticeRegistry(options) { registry = createInterviewPracticeRegistry(options); return registry; }
export function getInterviewPracticeRegistry() { return registry; }
