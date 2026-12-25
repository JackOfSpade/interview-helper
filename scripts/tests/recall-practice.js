import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { advance, buildSession, emptyRecord, judgeAttempt, prepareFor, saysSomethingElse } from '../../electron/recall/schedule.js';
import { RECALL_THRESHOLDS, draftRecallAnswer, recallCallPlan, recallCompany, recallRunLines, recallWandPrompt } from '../../electron/recall/interviewer.js';
import { checkRecallReview, recallReviewPrompt } from '../../electron/recall/review.js';
import { createRecallService, missedQuestions, recallCardIds, registerRecallHandlers } from '../../electron/recall/service.js';
import { createRecallSets } from '../../electron/recall/sets.js';
import { addInterviewQaCard, bindInterviewQaPosting } from '../../electron/ipc/interviewQaStore.js';
import { answerHash } from '../../electron/ipc/interviewQaProjection.js';
import { loadRecall, updateRecall } from '../../electron/recall/store.js';
import { generateRecallPlan, sentencesOf, validateRecallPlan } from '../../electron/recall/plan.js';
import { buildInterviewerInstructions } from '../../electron/interviewPracticeCallPrompt.js';

const cases = [];
const test = (name, run) => cases.push({ name: `recall practice: ${name}`, run });
const parts = (...results) => results.map(result => ({ result }));
const TODAY = '2026-12-23';

const PLAN = Object.freeze({
  event: true,
  parts: [
    { text: 'I moved our ticket system in 2023.', essential: true, cue: 'ticket system move', ask: 'What was the project?', facts: ['2023'] },
    { text: 'I checked every record landed once.', essential: true, cue: 'every record once', ask: 'How did you know it was working?', facts: [] },
    { text: 'The switch took one evening.', essential: true, cue: 'one evening switch', ask: 'How did it end?', facts: ['one evening'] },
  ],
  wordings: ['Walk me through a hard project.', 'What was a tough piece of work?', 'Describe a difficult project.'],
});
const ANSWER = PLAN.parts.map(part => part.text).join(' ');
const ITEM = Object.freeze({ cardId: 'c1', question: 'Tell me about a hard project.', asked: 'Tell me about a hard project.', reworded: false, answer: ANSWER, parts: PLAN.parts });
const turn = (speaker, text, extra = {}) => ({ speaker, text, startMs: 0, endMs: 1000, ...extra });
const CALL = Object.freeze({
  askedQuestions: [1],
  transcript: [
    turn('interviewer', 'Tell me about a hard project.'), turn('candidate', 'I moved the ticket system in 2022.'),
    turn('interviewer', 'How did you know it was working?'), turn('candidate', 'I checked each record landed one time.'),
    turn('interviewer', 'And how did it end?'), turn('candidate', 'The switch took one evening.', { generated: true, voiced: true }),
  ],
});
const REPLY = Object.freeze({
  questions: [{
    number: 1, turn: 0, order: 'Clear.', recited: '',
    parts: [{ part: 1, result: 'self', turn: 1, note: 'x' }, { part: 2, result: 'reminded', turn: 3, note: '' }, { part: 3, result: 'reminded', turn: 5, note: '' }],
    wrong: [{ said: '2022', correct: '2023', turn: 1, fixed: false }],
  }],
  delivery: { summary: 'Easy to follow.', pace: '', pauses: '', fillers: '', fillerCount: 0 }, moments: [],
});
const reply = change => { const copy = structuredClone(REPLY); change(copy); return copy; };

test('an attempt passes only when every part was said unprompted, and is a miss when over half was not', () => {
  assert.equal(judgeAttempt({ parts: parts('self', 'self', 'self') }), 'pass');
  assert.equal(judgeAttempt({ parts: parts('self', 'self', 'partly') }), 'pass');
  assert.equal(judgeAttempt({ parts: parts('self', 'self', 'self'), wrong: 1 }), 'close');
  assert.equal(judgeAttempt({ parts: parts('self', 'self', 'reminded') }), 'close');
  assert.equal(judgeAttempt({ parts: parts('self', 'wand', 'wand') }), 'miss');
  assert.equal(judgeAttempt({ parts: [] }), 'miss');
  const side = result => ({ result, essential: false });
  assert.equal(judgeAttempt({ parts: [...parts('self', 'self'), side('missed'), side('partly')] }), 'pass', 'a side detail may be left out');
  assert.equal(judgeAttempt({ parts: [...parts('missed'), side('self'), side('self')] }), 'miss', 'and never makes up for what matters');
});

test('levels rise once a day, readiness needs speech and another wording, and a miss drops one level', () => {
  const first = advance(emptyRecord(), { outcome: 'pass', today: TODAY });
  assert.deepEqual(first, { level: 1, levelDay: TODAY, due: '2026-12-24' });
  assert.equal(advance(first, { outcome: 'pass', today: TODAY }).level, 1);
  const second = advance(first, { outcome: 'pass', today: '2026-12-24' });
  assert.equal(second.level, 2);
  assert.equal(advance(second, { outcome: 'pass', today: '2026-12-26' }).level, 2, 'same wording');
  assert.equal(advance(second, { outcome: 'pass', reworded: true, spoken: false, today: '2026-12-26' }).level, 2, 'typed');
  assert.deepEqual(advance(second, { outcome: 'pass', reworded: true, today: '2026-12-26' }), { level: 3, levelDay: '2026-12-26', due: '2026-12-30' });
  assert.equal(advance(second, { outcome: 'miss', today: '2026-12-26' }).level, 1);
  assert.equal(advance(first, { outcome: 'miss', today: '2026-12-24' }).level, 1);
  assert.equal(advance(second, { outcome: 'pass', reworded: true, today: '2026-12-25' }).level, 2, 'before it is due');
  assert.equal(advance(second, { outcome: 'pass', reworded: true, whole: false, today: '2026-12-26' }).level, 2, 'a part half said');
  const ready = { level: 4, levelDay: '2026-12-20', due: '2026-12-27' };
  for (const outcome of ['close', 'miss']) assert.equal(advance(ready, { outcome, today: '2026-12-27' }).level, 2, 'an answer that needed help is not ready');
  assert.deepEqual(advance(emptyRecord(), { outcome: 'close', today: TODAY }), { level: 0, levelDay: null, due: null });
});

test('an interview asks what is due before new answers, at most four, and says what to go over first', () => {
  const cards = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, question: `Question ${id}`, answer: `Answer ${id}` }));
  const records = {
    f: { level: 1, levelDay: '2026-12-20', due: '2026-12-21', attempts: [{ outcome: 'pass' }] },
    e: { level: 2, levelDay: '2026-12-22', due: '2026-12-30', attempts: [{ outcome: 'pass' }] },
    a: { ...emptyRecord(), attempts: [{ outcome: 'miss' }] },
  };
  const session = buildSession({ cards, records, today: TODAY });
  assert.deepEqual(session.turns.map(item => item.cardId).sort(), ['a', 'b', 'c', 'f']);
  assert.deepEqual(Object.fromEntries(session.turns.map(item => [item.cardId, item.prepare])), { f: null, a: 'replay', b: 'read', c: 'read' });
  assert.deepEqual([session.due, session.fresh], [1, 4]);
  const ahead = buildSession({ cards: [cards[4]], records, today: TODAY });
  assert.deepEqual(ahead.turns, [{ cardId: 'e', prepare: null }]);
  const topped = buildSession({ cards: cards.slice(3), records: { ...records, d: { level: 3, due: '2026-12-28', attempts: [{ outcome: 'pass' }] } }, today: TODAY });
  assert.deepEqual([topped.turns.length, topped.due], [3, 1], 'one due answer alone is no interview');
  assert.equal(prepareFor({ ...emptyRecord(), attempts: [{ outcome: 'close' }] }), null);
});

test('a plan keeps the person’s own sentences and refuses one that leaves some out', async () => {
  const sentences = sentencesOf(ANSWER);
  assert.equal(sentences.length, 3);
  const good = { event: true, parts: [{ last: 1, essential: false, cue: 'ticket system move', ask: 'What was it?', facts: ['2023', '1999'] }, { last: 3, essential: true, cue: 'one evening', ask: 'How did it end?', facts: [] }], wordings: PLAN.wordings };
  const made = validateRecallPlan(good, { question: ITEM.question, sentences });
  assert.equal(made.parts.map(part => part.text).join(' '), ANSWER);
  assert.deepEqual(made.parts[0].facts, ['2023'], 'a detail that is not in the part is dropped');
  assert.deepEqual([made.event, made.parts.map(part => part.essential)], [true, [false, true]]);
  assert.throws(() => validateRecallPlan({ ...good, event: undefined }, { sentences }), /event must be/u);
  assert.throws(() => validateRecallPlan({ ...good, parts: good.parts.map(part => ({ ...part, essential: false })) }, { sentences }), /must be essential/u);
  assert.throws(() => validateRecallPlan({ ...good, parts: [good.parts[0]] }, { sentences }), /last part must end/u);
  await assert.rejects(generateRecallPlan({ question: 'Q', answer: '  ', callText: async () => good }), /no answer/u);
});

test('the interviewer gets private notes and rules of its own, and nothing of a job, screens or cut-ins', () => {
  const plan = recallCallPlan({ items: [ITEM], voice: { key: 'V1', gender: 'male' }, random: () => 0 });
  assert.deepEqual(plan.questions.map(item => [item.number, item.askedBy]), [[1, 'V1']]);
  assert.match(plan.lead.name, /^Adam /u);
  const build = extra => buildInterviewerInstructions({
    persona: { name: plan.lead.name, role: plan.lead.role }, brief: {}, plan: [{ question: ITEM.asked }], targetMinutes: [3, 4],
    callPlan: { people: [{ id: 'A', name: plan.lead.name, role: plan.lead.role }], questions: plan.questions.map(item => ({ ...item, askedBy: 'A' })), problems: [] }, ...extra,
  });
  const company = { name: 'Quillmere', about: 'runs a shop' };
  const text = build({ recall: { items: [ITEM], company } });
  assert.match(text, /^You are Adam \w+, Hiring Manager at Quillmere\./u);
  assert.match(text, /calling from Quillmere\..*just one question today/u);
  assert.match(text, /YOUR PRIVATE NOTES/u);
  assert.ok(text.includes(ITEM.parts[1].cue) && !text.includes(ITEM.parts[1].text), 'the subjects, never what the person says about them');
  assert.match(text, /Ask no question of your own/u);
  assert.match(text, /end the call in that same reply/u);
  assert.doesNotMatch(text, /THE CLOSE is|When the goodbyes are over/u);
  assert.match(build({}), /THE CLOSE is[\s\S]*When the goodbyes are over/u, 'a mock interview still closes in full');
  assert.match(text, /CONTROL TAGS/u);
  assert.doesNotMatch(text, /HOW TO RUN THE INTERVIEW|THE PLANNED INTERVIEW|SHARED SCREEN AND CODING PAD \(/u);
  assert.doesNotMatch(text, /When an answer is vague, ask/u);
  assert.doesNotMatch(build({}), /YOUR PRIVATE NOTES/u);
  assert.ok(RECALL_THRESHOLDS.cutInFirstMs >= 3_600_000);
});

test('the wand is given only the saved answers and the call, and a long answer is not cut', async () => {
  const context = { items: [ITEM], transcript: CALL.transcript.slice(0, 1), participants: [], candidateName: '' };
  const prompt = recallWandPrompt(context);
  assert.ok(prompt.includes(ANSWER) && prompt.includes('Tell me about a hard project.'));
  const long = 'I did the next thing. '.repeat(70).trim();
  assert.equal(await draftRecallAnswer({ ...context, callText: async () => ({ text: `"${long}"` }) }), long);
  await assert.rejects(draftRecallAnswer({ ...context, callText: async () => '' }), /empty/u);
});

test('the review credits nothing the wand said, whatever the reviewer made of it', () => {
  const { review, error } = checkRecallReview(REPLY, { items: [ITEM], callRecord: CALL });
  assert.equal(error, undefined);
  const [question] = review.feedback.questions;
  assert.deepEqual(question.parts.map(part => part.result), ['self', 'reminded', 'wand']);
  assert.equal(question.parts[0].note, '', 'a note only goes with a part half said');
  assert.deepEqual(question.wrong, [{ said: '2022', correct: '2023', fixed: false }]);
  assert.deepEqual([question.reached, question.answered, question.spoken], [true, true, true]);
  assert.deepEqual(review.chapters, [{ questionTurnIndex: 0, title: ITEM.question }]);
  assert.match(recallReviewPrompt({ items: [ITEM], callRecord: CALL }), /\[5\] candidate \(THE WAND, not from memory\)/u);
});

test('the review is sent back when it points at the wrong turn, skips a part or denies a question that was asked', () => {
  const check = change => checkRecallReview(reply(change), { items: [ITEM], callRecord: CALL }).error;
  assert.match(check(value => { value.questions[0].parts[0].turn = 0; }), /needs the candidate turn/u);
  assert.match(check(value => { value.questions[0].parts.pop(); }), /part 3 needs a result/u);
  assert.match(check(value => { value.questions[0].turn = -1; }), /it was asked on the call/u);
  assert.match(check(value => { value.questions[0].parts[0].result = 'wand'; }), /not the wand's/u);
  assert.match(check(value => { value.questions = []; }), /no entry for number 1/u);
  // A correction the saved answer does not hold is not a mistake against it.
  assert.deepEqual(checkRecallReview(reply(value => { value.questions[0].wrong[0].correct = '2020'; }), { items: [ITEM], callRecord: CALL }).review.feedback.questions[0].wrong, []);
});

test('typed answers count as remembered but not as spoken', () => {
  const transcript = CALL.transcript.slice(0, 2).map((item, index) => (index ? { ...item, channel: 'chat' } : item));
  const { review } = checkRecallReview(reply(value => { value.questions[0].parts = [{ part: 1, result: 'self', turn: 1, note: '' }, { part: 2, result: 'missed', turn: -1, note: '' }, { part: 3, result: 'missed', turn: -1, note: '' }]; }), { items: [ITEM], callRecord: { ...CALL, transcript } });
  assert.equal(review.feedback.questions[0].spoken, false);
  assert.equal(review.feedback.questions[0].answered, true);
});

async function serviceWith({ cards = [{ id: 'c1', question: ITEM.question, answer: ANSWER }, { id: 'c2', question: 'Empty one', answer: '' }] } = {}) {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), 'recall-practice-'));
  const clock = { day: 23 };
  const calls = [];
  const plan = { event: true, parts: PLAN.parts.map((part, index) => ({ last: index + 1, essential: part.essential, cue: part.cue, ask: part.ask, facts: part.facts })), wordings: PLAN.wordings };
  const service = createRecallService({ userDataPath, loadSets: async () => [{ id: 'general', nodeIds: [], company: '', cards }], callText: async prompt => { calls.push(prompt); return plan; }, now: () => new Date(2026, 11, clock.day, 12).getTime() });
  return { service, calls, clock, cards, userDataPath };
}
const feedbackOf = (item, results, extra = {}) => ({
  kind: 'recall', delivery: { summary: 's' },
  questions: [{ cardId: item.cardId, question: item.question, asked: item.asked, reworded: item.reworded, answer: item.answer, reached: true, answered: true, spoken: true, turn: 0, parts: item.parts.map((part, index) => ({ cue: part.cue, text: part.text, result: results[index], turn: 1, note: '' })), wrong: [], order: '', recited: '', ...extra }],
});

test('a card is split once, asked in other words from its second later day, and split again when the answer changes', async () => {
  const { service, calls, clock, cards } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  await Promise.all([service.item('c1'), service.item('c1')]);
  assert.equal(calls.length, 1);
  assert.equal(item.asked, ITEM.question);
  await service.finish({ callId: 'call-23', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  assert.equal((await service.item('c1')).reworded, false, 'not on the same day');
  clock.day = 24;
  const later = await service.item('c1');
  assert.deepEqual([later.reworded, later.asked], [true, PLAN.wordings[0]]);
  cards[0] = { ...cards[0], answer: `${ANSWER} It held up.` };
  await assert.rejects(service.item('c1'), /last part must end/u, 'the changed answer is planned anew');
  assert.equal(calls.length, 2);
  await assert.rejects(service.item('c2'), /has no answer/u);
});

test('a side detail never holds an answer back, and its mark is kept with its question', async () => {
  const items = [{ ...ITEM, parts: ITEM.parts.map((part, index) => (index === 2 ? { ...part, essential: false } : part)) }];
  const { review } = checkRecallReview(REPLY, { items, callRecord: CALL });
  assert.deepEqual(review.feedback.questions[0].parts.map(part => [part.ask, part.essential]), [[PLAN.parts[0].ask, undefined], [PLAN.parts[1].ask, undefined], [PLAN.parts[2].ask, false]]);
  const { service, userDataPath } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  const feedback = feedbackOf(item, ['self', 'self', 'missed']);
  feedback.questions[0].parts[2].essential = false;
  assert.deepEqual(missedQuestions(feedback), []);
  assert.equal((await service.finish({ callId: 'call-1', feedback })).questions[0].progress.outcome, 'pass');
  assert.equal((await loadRecall({ userDataPath })).cards.c1.attempts[0].parts[2].essential, false);
});

test('a plan from before parts were told apart is made again and costs no progress', async () => {
  const { service, calls, userDataPath } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  await updateRecall({ userDataPath }, (state) => { const { plan } = state.cards.c1; delete plan.event; for (const part of plan.parts) delete part.essential; });
  assert.deepEqual((await service.turns(['c1'])).turns, [{ cardId: 'c1', prepare: null }]);
  assert.equal((await service.item('c1')).event, true);
  assert.equal(calls.length, 2);
  const [question] = (await service.questions()).sets[0].questions;
  assert.deepEqual([question.level, question.due], [1, '2026-12-24']);
});

test('a call moves its answers on once, and running its review again replaces the result', async () => {
  const { service, userDataPath } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  const first = await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'missed', 'missed']) });
  assert.deepEqual(first.questions[0].progress, { outcome: 'miss', level: 0, due: null, ready: false });
  assert.deepEqual(await service.turns(['c1']), { turns: [{ cardId: 'c1', prepare: 'replay' }] });
  const again = await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  assert.equal(again.questions[0].progress.level, 1);
  assert.equal((await loadRecall({ userDataPath })).cards.c1.attempts.length, 1);
  const [{ questions: [question], unanswered }] = (await service.questions()).sets;
  assert.deepEqual([question, unanswered], [{ id: 'c1', question: ITEM.question, answerKey: answerHash(ANSWER), level: 1, due: '2026-12-24', ready: false, dueNow: false }, 1]);
});

test('a review run again days later counts for the day of its call, and not at all once a later call was held', async () => {
  const { service, clock } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  const at = day => new Date(2026, 11, day, 12).toISOString();
  clock.day = 25;
  const late = await service.finish({ callId: 'call-23', callAt: at(23), feedback: feedbackOf(item, ['self', 'self', 'self']) });
  assert.deepEqual([late.questions[0].progress.level, late.questions[0].progress.due], [1, '2026-12-24']);
  const older = await service.finish({ callId: 'call-22', callAt: at(22), feedback: feedbackOf(item, ['missed', 'missed', 'missed']) });
  assert.equal(older.questions[0].progress, undefined);
  assert.equal((await service.questions()).sets[0].questions[0].level, 1);
});

test('an answer rewritten since it was practised is read again and is not ready; a fixed typo changes nothing', async () => {
  assert.equal(saysSomethingElse(ANSWER, ANSWER.replace('landed', 'landded')), false);
  assert.equal(saysSomethingElse(ANSWER, ANSWER.replace('2023', '2024')), true);
  const { service, cards, clock } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  cards[0] = { ...cards[0], answer: 'I built a scanner app. Staff used it daily. It replaced paper.' };
  assert.equal((await service.turns(['c1'])).turns[0].prepare, 'read');
  const [next] = await service.load({ cardIds: ['c1'] });
  assert.equal((await service.turns(['c1'])).turns[0].prepare, 'read', 'still, once its new parts are made');
  clock.day = 24;
  await service.finish({ callId: 'call-2', feedback: feedbackOf(next, ['self', 'self', 'reminded']) });
  assert.equal((await service.turns(['c1'])).turns[0].prepare, null);
});

test('a retry asks only what was missed and still exists', async () => {
  const { service, cards } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  const missed = feedbackOf(item, ['self', 'missed', 'self']);
  assert.deepEqual(await service.retry({ ...missed, questions: [...missed.questions, { ...missed.questions[0], cardId: 'gone' }] }), { cardIds: ['c1'] });
  assert.equal(await service.retry(feedbackOf(item, ['self', 'self', 'self'])), null);
  cards[0] = { ...cards[0], question: 'Describe a hard project.' };
  assert.deepEqual(await service.retry(missed), { cardIds: ['c1'] }, 'an edited question is still the one that was missed');
  cards[0] = { ...cards[0], question: 'Why do you want this job?', answer: 'Your product helps nurses. I built tools for them. I want to do more of it.' };
  assert.equal(await service.retry(missed), null, 'another question under its id was never missed');
  cards[0] = { ...cards[0], answer: '' };
  assert.equal(await service.retry(missed), null);
});

test('a question never reached or never answered changes nothing', async () => {
  const { service, userDataPath } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  for (const extra of [{ reached: false }, { answered: false }]) assert.equal((await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['missed', 'missed', 'missed'], extra) })).questions[0].progress, undefined);
  assert.equal((await loadRecall({ userDataPath })).cards.c1.attempts.length, 0);
});

test('"I did say this" changes the marking and the progress, can be undone, and never touches a later attempt', async () => {
  const { service, clock } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  const feedback = await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'self', 'missed'], { wrong: [{ said: '2022', correct: '2023', fixed: false }] }) });
  const one = await service.overrule({ callId: 'call-1', feedback, question: 0, part: 2 });
  assert.equal(one.questions[0].progress.outcome, 'close', 'the wrong detail still stands');
  const both = await service.overrule({ callId: 'call-1', feedback: one, question: 0, wrong: 0 });
  assert.deepEqual([both.questions[0].progress.outcome, both.questions[0].progress.level], ['pass', 1]);
  assert.deepEqual(missedQuestions(both), []);
  const undone = await service.overrule({ callId: 'call-1', feedback: both, question: 0, part: 2 });
  assert.deepEqual([undone.questions[0].parts[2].result, undone.questions[0].progress.level], ['missed', 0]);
  await assert.rejects(service.overrule({ callId: 'call-1', feedback, question: 0, part: 0 }), TypeError);
  await assert.rejects(service.overrule({ callId: 'call-1', feedback, question: 4, part: 0 }), TypeError);
  clock.day = 24;
  await service.finish({ callId: 'call-2', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  const old = await service.overrule({ callId: 'call-1', feedback: undone, question: 0, part: 2 });
  assert.equal(old.questions[0].parts[2].result, 'self');
  assert.equal((await service.questions()).sets[0].questions[0].level, 1);
});

test('start requests and channels take only what they should', async () => {
  assert.deepEqual(recallCardIds({ cardIds: ['a', 'b'] }), ['a', 'b']);
  for (const bad of [null, {}, { cardIds: [] }, { cardIds: ['a', 'a'] }, { cardIds: ['../x'] }, { cardIds: [...'abcdefghi'] }]) assert.throws(() => recallCardIds(bad), TypeError);
  const channels = {};
  registerRecallHandlers({ registerHandler: (name, handler) => { channels[name] = handler; }, service: { questions: async () => 'questions', turns: async ids => ids, item: async id => id } });
  assert.deepEqual(Object.keys(channels), ['recall-questions', 'recall-turns', 'recall-item']);
  assert.equal(await channels['recall-item'](null, { cardId: 'c1' }), 'c1');
  await assert.rejects(channels['recall-item'](null, { cardId: 'c1', extra: 1 }), TypeError);
  assert.deepEqual(await channels['recall-turns'](null, { cardIds: ['c1'] }), ['c1']);
  await assert.rejects(channels['recall-turns'](null, { cardIds: [] }), TypeError);
  await assert.rejects(channels['recall-questions'](null, { a: 1 }), TypeError);
});

test('a rehearsal can ask from General Q&A and any interview, and a card of a job is known by its set', async () => {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), 'recall-sets-'));
  const answer = 'I led it. It went well.';
  await addInterviewQaCard({ userDataPath, nodeId: null, scope: 'foundation', card: { question: 'Tell me about yourself.', answer } });
  for (const nodeId of ['a', 'b', 'c']) await bindInterviewQaPosting({ userDataPath, nodeId, postingKey: (nodeId === 'c' ? '2' : '1').repeat(64) });
  await addInterviewQaCard({ userDataPath, nodeId: 'a', scope: 'company', card: { question: 'Why us?', answer } });
  await addInterviewQaCard({ userDataPath, nodeId: 'a', scope: 'company', card: { question: 'Why this team?', answer: '' } });
  const sessions = [{ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 3 }, { id: 'c', createdAt: 2 }, { id: 'r', kind: 'rehearsal', createdAt: 4 }];
  const loadSets = createRecallSets({ userDataPath, listSessions: async () => sessions });
  const sets = await loadSets();
  assert.deepEqual(sets.map(set => [set.id === 'general' ? 'general' : 'job', set.nodeIds, set.cards.length]), [['general', [], 1], ['job', ['b', 'a'], 2]], 'one posting is one set; an interview with no cards is left out');
  assert.ok(sets[1].cards.every(card => card.id.startsWith(`${sets[1].id}-`)));
  const service = createRecallService({ userDataPath, loadSets, callText: async () => ({ event: true, parts: [{ last: 2, essential: true, cue: 'led it', ask: 'What happened?', facts: [] }], wordings: PLAN.wordings }) });
  const listed = await service.questions();
  assert.deepEqual(listed.sets.map(set => [set.questions.length, set.unanswered]), [[1, 0], [1, 1]]);
  const picked = listed.sets.flatMap(set => set.questions.map(question => question.id));
  assert.deepEqual([...listed.suggested].sort(), [...picked].sort());
  assert.deepEqual((await service.turns(picked)).turns.map(item => item.prepare), ['read', 'read']);
  assert.deepEqual((await service.load({ cardIds: picked })).map(item => item.question).sort(), ['Tell me about yourself.', 'Why us?']);
  sessions.splice(0, 2);
  await assert.rejects(service.turns(picked), /is gone/u);
});

test('another question under a used id starts from nothing', async () => {
  const { service, cards, clock } = await serviceWith();
  const [item] = await service.load({ cardIds: ['c1'] });
  await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  cards[0] = { id: 'c1', question: 'Why do you want this job?', answer: 'Your product helps nurses. I built tools for them. I want to do more of it.' };
  assert.equal((await service.questions()).sets[0].questions[0].level, 0);
  clock.day = 25;
  assert.equal((await service.item('c1')).reworded, false, 'asked as it is written the first time');
  assert.equal((await service.questions()).sets[0].questions[0].level, 0, 'still, once its parts are made');
});

test('editing only the question, or a typo in a numbered answer, keeps the progress', async () => {
  const numbered = PLAN.parts.map((part, index) => `${index + 1}. ${part.text}`).join('\n');
  const { service, cards } = await serviceWith({ cards: [{ id: 'c1', question: ITEM.question, answer: numbered }] });
  const level = async () => (await service.questions()).sets[0].questions[0].level;
  const [item] = await service.load({ cardIds: ['c1'] });
  await service.finish({ callId: 'call-1', feedback: feedbackOf(item, ['self', 'self', 'self']) });
  cards[0] = { ...cards[0], question: 'Describe a hard project.' };
  assert.equal(await level(), 1);
  await service.load({ cardIds: ['c1'] });
  assert.equal(await level(), 1, 'still, once its parts are made again');
  cards[0] = { ...cards[0], question: 'What was hard?', answer: numbered.replace('landed', 'landded') };
  assert.equal(await level(), 1);
  assert.equal((await service.turns(['c1'])).turns[0].prepare, null);
});

test('the interviewer is from a made-up company, unless the questions name the one they are about', () => {
  const of = (...items) => recallCompany(items.map(item => ({ ...ITEM, ...item })), () => 0);
  const made = of({});
  assert.ok(made.name && made.about);
  assert.deepEqual(of({ company: 'Acme' }), made, 'belonging to a job is not enough');
  assert.deepEqual(of({ company: 'Acme, Inc.', asked: 'Why do you want to work at Acme?' }, {}), { name: 'Acme, Inc.', about: '' });
  assert.equal(of({ company: 'Acme', answer: 'I like Acme’s tools.' }).name, 'Acme');
  for (const name of ['McDonald\'s', 'Sainsbury’s']) assert.equal(of({ company: name, asked: `Why do you want to work at ${name}?` }).name, name);
  assert.deepEqual(of({ company: 'Ace', asked: 'Which place do you like?' }), made, 'whole words only');
  assert.deepEqual(of({ company: 'Acme', asked: 'Why Acme?' }, { company: 'Globex', asked: 'Why Globex?' }), made, 'nobody works at two');
  assert.notEqual(recallCompany([ITEM], () => 0.99).name, made.name);
  const lines = recallRunLines({ items: [ITEM, ITEM], company: made, nameLine: '' }).join('\n');
  assert.ok(lines.includes(`You work at ${made.name}, a company that ${made.about}.`));
  assert.match(lines, /no job title has been named/u);
  assert.match(lines, /question 2, the last one/u);
});

export default cases;
