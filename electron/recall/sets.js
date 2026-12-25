/**
 * The saved cards a rehearsal can ask, set by set: General Q&A, then each interview's own set, newest interview first.
 * Card ids are only unique inside one set, so a job's card is named by its set too. General cards keep their own ids.
 */
import { createHash } from 'node:crypto';
import { interviewQaStoreKey } from '../ipc/interviewQaStorage.js';
import { loadInterviewGeneralQa, loadInterviewQa } from '../ipc/interviewQaProjection.js';

export const GENERAL_SET = 'general';
/** What the ids of one job's cards start with. `storeKey` is the key its set is filed under (interviewQaStoreKey). */
export const recallSetPrefix = storeKey => `c-${createHash('sha256').update(String(storeKey)).digest('hex').slice(0, 16)}-`;

/** `listSessions()`: the saved list, rehearsals included. Interviews for the same posting share one set, listed once with all their ids. */
export function createRecallSets({ userDataPath, listSessions }) {
  return async function loadSets() {
    const [general, sessions] = await Promise.all([loadInterviewGeneralQa({ userDataPath }), listSessions()]);
    const interviews = sessions.filter(session => !session.kind).sort((left, right) => (right.createdAt || 0) - (left.createdAt || 0));
    const byKey = new Map();
    for (const { id } of interviews) {
      const key = await interviewQaStoreKey({ userDataPath, nodeId: id });
      byKey.set(key, [...(byKey.get(key) || []), id]);
    }
    const jobs = await Promise.all([...byKey].map(async ([key, nodeIds]) => {
      const prefix = recallSetPrefix(key);
      const set = { id: prefix.slice(0, -1), nodeIds, company: '', cards: [] };
      try {
        const { company } = await loadInterviewQa({ userDataPath, nodeId: nodeIds[0] });
        // The writer names a company it could not find out "Unknown": that is no name to say on a call.
        const name = /^unknown(?: company)?$/iu.test(company.company.trim()) ? '' : company.company.trim();
        return { ...set, company: name, cards: company.cards.map(card => ({ ...card, id: `${prefix}${card.id}` })) };
      } catch { return { ...set, unreadable: true }; } // one damaged set must not keep the others from being practised
    }));
    return [{ id: GENERAL_SET, nodeIds: [], company: '', cards: general.cards }, ...jobs].filter(set => set.cards.length || set.unreadable);
  };
}
