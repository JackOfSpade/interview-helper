/** Recall practice for the General Q&A: what the next interview asks, and what each one did to the progress. */
import { answerHash } from '../ipc/interviewQaProjection.js';
import { generateRecallPlan } from './plan.js';
import { READY_LEVEL, SESSION_QUESTIONS, advance, buildSession, dayOf, judgeAttempt, saysSomethingElse } from './schedule.js';
import { MAX_ATTEMPTS, loadRecall, recordOf, updateRecall } from './store.js';

const CARD_ID = /^[A-Za-z0-9_-]{1,80}$/u;
const invalid = () => new TypeError('Recall practice got an invalid request.');
const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const cardArgs = args => { if (!plainObject(args) || Object.keys(args).length !== 1 || typeof args.cardId !== 'string' || !CARD_ID.test(args.cardId)) throw invalid(); };
const noArgs = args => { if (!plainObject(args) || Object.keys(args).length) throw invalid(); };

/** The card ids of a recall call's start request, checked. */
export function recallCardIds(recall) {
  const ids = plainObject(recall) ? recall.cardIds : null;
  if (!Array.isArray(ids) || !ids.length || ids.length > SESSION_QUESTIONS || new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && CARD_ID.test(id))) throw invalid();
  return ids;
}

/** The questions of a finished call with something the person did not say by themselves, or said wrong. */
export const missedQuestions = feedback => (Array.isArray(feedback?.questions) ? feedback.questions : [])
  .filter(question => question.parts.some(part => part.result !== 'self') || question.wrong.some(item => !item.dismissed));

export function createRecallService({ userDataPath, loadGeneral, callText, now = () => Date.now() }) {
  const at = { userDataPath };
  const planning = new Map();
  const answeredCards = async () => (await loadGeneral({ userDataPath })).cards.filter(card => typeof card.answer === 'string' && card.answer.trim());
  const upToDate = (record, card) => (record?.plan?.answerHash === answerHash(card.answer) && record.plan.question === card.question ? record.plan : null);
  /** The record to go by today: once the answer was rewritten, the old progress was for another answer, so it is read again and is no longer ready. */
  const current = (record, card) => {
    if (!record?.attempts.length) return record;
    const rewritten = record.rewritten || (!upToDate(record, card) && !!record.plan && saysSomethingElse(record.plan.parts.map(part => part.text).join(' '), card.answer));
    return rewritten ? { ...record, rewritten: true, level: Math.min(record.level, READY_LEVEL - 1), due: null } : record;
  };
  const view = record => ({ level: record.level, due: record.due, ready: record.level >= READY_LEVEL });

  async function session() {
    const [cards, state] = await Promise.all([answeredCards(), loadRecall(at)]);
    const records = Object.fromEntries(cards.filter(card => state.cards[card.id]).map(card => [card.id, current(state.cards[card.id], card)]));
    const today = dayOf(now());
    return {
      ...buildSession({ cards, records, today }), today, lastCallId: state.lastCallId,
      progress: Object.fromEntries(cards.filter(card => records[card.id]?.level > 0).map(card => [card.id, view(records[card.id])])),
    };
  }

  /** One card as an interview asks it. Its parts are made on first use, and again when its answer or question changed. */
  function item(id) {
    const running = planning.get(id);
    if (running) return running;
    const work = (async () => {
      const card = (await answeredCards()).find(value => value.id === id);
      if (!card) throw new Error('That question is gone or has no answer.');
      const record = (await loadRecall(at)).cards[id];
      let plan = upToDate(record, card);
      if (!plan) {
        const cues = String(card.cues || '').split('\n').map(line => line.replace(/^\s*(?:[-•*]|\d+\.)\s*/u, '').trim()).filter(Boolean);
        plan = { ...await generateRecallPlan({ question: card.question, answer: card.answer, cues, callText }), question: card.question, answerHash: answerHash(card.answer) };
        await updateRecall(at, (state) => { state.cards[id] = { ...current(recordOf(state, id), card), plan }; });
      }
      // On a later day the question comes in other words: readiness needs it, and so does an interview.
      const reworded = (record?.level || 0) > 0 && record.levelDay !== dayOf(now());
      const asked = reworded ? plan.wordings[(record?.attempts || []).filter(attempt => attempt.reworded).length % plan.wordings.length] : card.question;
      return { cardId: id, question: card.question, asked, reworded, answer: card.answer, parts: plan.parts };
    })().finally(() => planning.delete(id));
    planning.set(id, work);
    return work;
  }

  const load = async recall => Promise.all(recallCardIds(recall).map(item));

  /** The start request for another go at what a feedback says was missed, made ready so it starts at once. Null when nothing of it is left. */
  async function retry(feedback) {
    const kept = new Set((await answeredCards()).map(card => card.id));
    const recall = { cardIds: missedQuestions(feedback).map(question => question.cardId).filter(id => kept.has(id)) };
    if (!recall.cardIds.length) return null;
    await load(recall);
    return recall;
  }

  function settle(record, attempt) {
    attempt.outcome = judgeAttempt({ parts: attempt.parts, wrong: attempt.wrong });
    Object.assign(record, advance(attempt.before, { outcome: attempt.outcome, spoken: attempt.spoken, reworded: attempt.reworded, whole: attempt.parts.every(part => part.result !== 'partly'), today: attempt.day }));
    return { outcome: attempt.outcome, ...view(record) };
  }
  const attemptParts = question => question.parts.map(part => ({ result: part.result }));
  const wrongCount = question => question.wrong.filter(item_ => !item_.dismissed).length;

  /**
   * Moves each answered question on by what the feedback found, and returns the feedback with where each one now stands.
   * `callAt`: when the call was held (a failed review can be run again days later). A question practised on a later call
   * since then keeps the progress of that one.
   */
  async function finish({ callId, feedback, callAt }) {
    const held = Number.isFinite(new Date(callAt ?? NaN).getTime()) ? new Date(callAt).getTime() : now();
    return updateRecall(at, (state) => {
      const questions = feedback.questions.map((question) => {
        // Never asked, or the call ended before a word was said: it says nothing about memory.
        if (!question.reached || !question.answered) return question;
        const record = recordOf(state, question.cardId);
        // A review run twice for the same call replaces its own result.
        const last = record.attempts.at(-1);
        if (last && last.callId !== callId && (record.attempts.some(attempt => attempt.callId === callId) || Date.parse(last.at) > held)) return question;
        const earlier = last?.callId === callId ? record.attempts.pop() : null;
        const attempt = {
          callId, at: new Date(held).toISOString(), day: dayOf(held), spoken: question.spoken, reworded: question.reworded,
          parts: attemptParts(question), wrong: wrongCount(question),
          before: earlier?.before ?? { level: record.level, levelDay: record.levelDay, due: record.due },
        };
        const progress = settle(record, attempt);
        delete record.rewritten;
        record.attempts = [...record.attempts, attempt].slice(-MAX_ATTEMPTS);
        return { ...question, progress };
      });
      if (!Object.values(state.cards).some(record => record.attempts.some(attempt => attempt.callId !== callId && Date.parse(attempt.at) > held))) state.lastCallId = callId;
      return { ...feedback, questions };
    });
  }

  /**
   * "I did say this": takes back the marking of one part, or one wrong detail, of a finished call, or restores it. The
   * progress follows while that call is the question's newest attempt; an older call only changes what its feedback shows.
   */
  async function overrule({ callId, feedback, question: index, part, wrong }) {
    const next = structuredClone(feedback);
    const question = next?.questions?.[index];
    if (!question?.reached || (part === undefined) === (wrong === undefined)) throw invalid();
    if (part !== undefined) {
      const target = question.parts[part];
      if (!target) throw invalid();
      if (target.was) { target.result = target.was; delete target.was; }
      else if (['partly', 'reminded', 'missed'].includes(target.result)) { target.was = target.result; target.result = 'self'; }
      else throw invalid();
    } else {
      const target = question.wrong[wrong];
      if (!target) throw invalid();
      target.dismissed = !target.dismissed;
    }
    return updateRecall(at, (state) => {
      const record = state.cards[question.cardId];
      const attempt = record?.attempts.at(-1);
      if (attempt?.callId === callId) question.progress = settle(record, Object.assign(attempt, { parts: attemptParts(question), wrong: wrongCount(question) }));
      return next;
    });
  }

  return Object.freeze({ session, item, load, retry, finish, overrule });
}

export function registerRecallHandlers({ registerHandler, service }) {
  registerHandler('recall-session', async (_event, args) => { noArgs(args); return service.session(); }, { validateArgs: noArgs });
  registerHandler('recall-item', async (_event, args) => { cardArgs(args); return service.item(args.cardId); }, { validateArgs: cardArgs });
}
