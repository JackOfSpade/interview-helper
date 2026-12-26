/** Practice feedback kept with a posting's set: the latest call's and the history before it. */
import { readStore, writeStore, locked } from './interviewQaStorage.js';
import { validatePracticeFeedback } from './interviewQaPractice.js';

const MAX_PRACTICE_HISTORY = 10;
const clipText = (value, max) => String(value || '').replace(/\s+/gu, ' ').trim().slice(0, max);

/** Validates a practice call's review and stores it under its interview, keeping earlier ones as history. */
export async function recordPracticeFeedback({ userDataPath, nodeId, company = '', role = '', feedback }) {
  if (typeof nodeId !== 'string' || !nodeId) throw new TypeError('Practice feedback needs its interview.');
  const valid = validatePracticeFeedback(feedback);
  return locked(userDataPath, 'company', nodeId, async () => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const practice = store.practice || {};
    const history = Array.isArray(practice.history) ? practice.history : [];
    const receivedAt = new Date().toISOString();
    const entry = { ...valid, receivedAt, session: { armedAt: receivedAt, company: clipText(company, 120), role: clipText(role, 160) } };
    store.practice = { feedback: entry, history: [...(practice.feedback ? [practice.feedback] : []), ...history].slice(0, MAX_PRACTICE_HISTORY) };
    await writeStore(userDataPath, 'company', nodeId, store);
    return entry;
  });
}
