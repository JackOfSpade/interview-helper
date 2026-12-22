import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateInterviewKeyPoints, interviewKeyPointsPrompt, INTERVIEW_KEY_POINTS_SCHEMA, INTERVIEW_KEY_POINTS_STAGE, validateInterviewKeyPoints } from '../../electron/ipc/interviewKeyPoints.js';
import { registerInterviewPreparationHandlers } from '../../electron/ipc/interviewPreparation.js';
import {
  addInterviewQaCard, clearInterviewQaCards, fillInterviewQaGeneral, loadInterviewGeneralQa, makeInterviewQaKeyPoints, saveInterviewQaCard,
} from '../../electron/ipc/interviewQaStore.js';

const ANSWER = 'At Acme I cut report time from 5 hours to 2 hours by automating the exports.';
const stmt = text => ({ text, evidenceIds: [], quotes: [] });
const generated = (id, question, headline, extra = {}) => ({ id, set: 'general', kind: 'other', question, headline: stmt(headline), bullets: [], example: stmt(''), extensions: [], consistency: { consistentWithResume: false, resumeQuote: '' }, thinEvidence: false, ...extra });
async function userData(fn) {
  const directory = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ic-key-points-')));
  try { return await fn(directory); } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
}
const seed = async (dir, card) => { await fillInterviewQaGeneral({ userDataPath: dir, bank: { cards: [card], evidence: [{ id: 'career-1' }] } }); return (await loadInterviewGeneralQa({ userDataPath: dir })).cards[0]; };
const logOf = async dir => JSON.parse(await fs.promises.readFile(path.join(dir, 'interview-helper-qa', 'answer-edits.json'), 'utf8')).entries;
const edit = (dir, shown, answer, extra = {}) => saveInterviewQaCard({ userDataPath: dir, nodeId: null, scope: 'foundation', card: { id: shown.id, question: shown.question, answer, ...extra } });
const make = (dir, shown, generate) => makeInterviewQaKeyPoints({ userDataPath: dir, nodeId: null, scope: 'foundation', cardId: shown.id, generate });

export default [
  { name: 'key points: the prompt wraps question and answer as untrusted data and the stage and schema are fixed', run() {
    const prompt = interviewKeyPointsPrompt({ question: 'Tell me about a win.', answer: ANSWER });
    assert(/<untrusted-key-points-question-[a-f0-9]+>/u.test(prompt) && /<untrusted-key-points-answer-[a-f0-9]+>/u.test(prompt));
    assert(prompt.includes(ANSWER) && prompt.includes('Tell me about a win.'));
    assert.equal(INTERVIEW_KEY_POINTS_STAGE, 'qa-key-points');
    assert.deepEqual(INTERVIEW_KEY_POINTS_SCHEMA.required, ['points']);
    assert.equal(INTERVIEW_KEY_POINTS_SCHEMA.properties.points.maxItems, 7);
    assert.equal(INTERVIEW_KEY_POINTS_SCHEMA.properties.points.items.maxLength, 60);
  } },
  { name: 'key points: the validator rejects an empty list, more than 7, long, 6-word, multi-line and invented-number points, strips a bullet and keeps the first idea of a list', run() {
    const bad = points => assert.throws(() => validateInterviewKeyPoints({ points }, { answer: ANSWER }), Error, JSON.stringify(points));
    bad([]); bad(Array.from({ length: 8 }, (_, index) => `point ${index}`)); bad(['x'.repeat(61)]);
    assert.throws(() => validateInterviewKeyPoints({ points: ['one two three four five six'] }, { answer: ANSWER }), /over 5 words/u);
    assert.equal(validateInterviewKeyPoints({ points: ['one two three four five'] }, { answer: ANSWER }).length, 1); bad(['two\nlines']); bad(['cut to 9 hours']); bad(['']); bad([7]);
    assert.deepEqual(validateInterviewKeyPoints({ points: ['Ticketing migration, live systems', '- Containment checks, not diffing the two databases', 'Docker'] }, { answer: ANSWER }), ['Ticketing migration', 'Containment checks', 'Docker'], 'a cue that lists several ideas keeps its first');
    bad([', no idea']);
    assert.deepEqual(validateInterviewKeyPoints({ points: ['15,000 devices'] }, { answer: 'over 15,000 devices' }), ['15,000 devices']);
    assert.throws(() => validateInterviewKeyPoints({}, { answer: ANSWER }), Error);
    assert.deepEqual(validateInterviewKeyPoints({ points: ['- Acme: 5 → 2 hours', '• automated exports'] }, { answer: ANSWER }), ['Acme: 5 → 2 hours', 'automated exports']);
  } },
  { name: 'key points: generateInterviewKeyPoints makes one call on the qa-key-points stage with a validator the transport can retry on', async run() {
    const calls = [];
    const callText = async (prompt, options) => { calls.push({ prompt, options }); return { points: ['Acme exports automated'] }; };
    assert.deepEqual(await generateInterviewKeyPoints({ question: 'Q?', answer: ANSWER, callText }), ['Acme exports automated']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.claudeStage, 'qa-key-points'); assert.equal(calls[0].options.task, 'interview-answer-bank');
    assert.equal(calls[0].options.responseSchema, INTERVIEW_KEY_POINTS_SCHEMA);
    assert.throws(() => calls[0].options.responseValidator({ points: ['9 hours'] }), Error);
    calls[0].options.responseValidator({ points: ['Acme'] });
    await assert.rejects(generateInterviewKeyPoints({ question: 'Q?', answer: ANSWER, callText: async () => ({ points: [] }) }), Error);
    await assert.rejects(generateInterviewKeyPoints({ question: 'Q?', answer: ANSWER }), TypeError);
  } },
  { name: 'key points: making them stores them, an edit keeps them visible and marks them stale, and a payload key points field is the person\'s own edit (fresh, not stale)', async run() {
    await userData(async dir => {
      const shown = await seed(dir, generated('w1', 'Tell me about a win.', ANSWER));
      assert.equal(shown.cues, '', 'a new card has no key points'); assert.equal(shown.keyPointsStale, undefined);
      const asked = [];
      const made = await make(dir, shown, async input => { asked.push(input); return ['- Acme', 'report time 5 → 2 hours']; });
      assert.deepEqual(asked, [{ question: 'Tell me about a win.', answer: ANSWER }]);
      assert.equal(made.cards[0].cues, '- Acme\n- report time 5 → 2 hours'); assert.equal(made.cards[0].keyPointsStale, undefined);
      const edited = await edit(dir, shown, `${ANSWER} Edited.`, { keyPoints: '- injected' });
      assert.equal(edited.cards[0].cues, '- injected', 'key points the person edited replace the stored ones');
      assert.equal(edited.cards[0].keyPointsStale, undefined, 'edited key points were reviewed against the saved answer');
      const again = await make(dir, shown, async () => ['Acme edited']);
      assert.equal(again.cards[0].cues, '- Acme edited'); assert.equal(again.cards[0].keyPointsStale, undefined);
      const emptied = await edit(dir, shown, '');
      assert.equal(emptied.cards[0].cues, '', 'an edit that leaves no answer drops the key points');
    });
  } },
  { name: 'key points: a card generated with stored cues keeps showing them, and an edit freezes them as stale', async run() {
    await userData(async dir => {
      const shown = await seed(dir, generated('w1', 'Tell me about a win.', 'I shipped a tool.', { cues: ['shipped tool'] }));
      assert.equal(shown.cues, '- shipped tool'); assert.equal(shown.keyPointsStale, undefined);
      const edited = await edit(dir, shown, 'I shipped a tool and ran it.');
      assert.equal(edited.cards[0].cues, '- shipped tool'); assert.equal(edited.cards[0].keyPointsStale, true);
      const second = await edit(dir, shown, 'I shipped a tool and ran it daily.');
      assert.equal(second.cards[0].cues, '- shipped tool'); assert.equal(second.cards[0].keyPointsStale, true);
    });
  } },
  { name: 'key points: no answer is an error, and an answer that changes while the key points are made is not overwritten', async run() {
    await userData(async dir => {
      const shown = await seed(dir, generated('w1', 'Tell me about a win.', ANSWER));
      const empty = await addInterviewQaCard({ userDataPath: dir, nodeId: null, scope: 'foundation', card: { question: 'An empty one?', answer: '' } });
      const blank = empty.cards.find(item => item.question === 'An empty one?');
      let called = false;
      await assert.rejects(make(dir, blank, async () => { called = true; return ['x']; }), /answer/u);
      assert.equal(called, false, 'nothing is generated for an empty answer');
      await assert.rejects(make(dir, shown, async () => { await edit(dir, shown, 'A different answer.'); return ['Acme']; }), /try again/iu);
      const after = (await loadInterviewGeneralQa({ userDataPath: dir })).cards.find(item => item.id === shown.id);
      assert.equal(after.cues, '', 'the key points of the old answer were not stored');
      await assert.rejects(make(dir, { id: 'missing', question: 'x' }, async () => ['x']), /no longer exists/u);
    });
  } },
  { name: 'key points: an edited generated answer is logged as a generated/saved pair that survives later edits and Clear all', async run() {
    await userData(async dir => {
      const shown = await seed(dir, generated('w1', 'Tell me about a win.', ANSWER));
      await edit(dir, shown, ANSWER);
      await assert.rejects(logOf(dir), 'an unchanged save logs nothing');
      await edit(dir, shown, 'First edit.');
      await edit(dir, shown, 'Second edit.');
      const entries = await logOf(dir);
      assert.equal(entries.length, 1);
      assert.deepEqual({ scope: entries[0].scope, cardId: entries[0].cardId, question: entries[0].question, generated: entries[0].generated, saved: entries[0].saved }, { scope: 'foundation', cardId: shown.id, question: 'Tell me about a win.', generated: ANSWER, saved: 'Second edit.' });
      assert(Number.isFinite(Date.parse(entries[0].at)));
      assert.equal((await fs.promises.stat(path.join(dir, 'interview-helper-qa', 'answer-edits.json'))).mode & 0o777, 0o600);
      const written = await addInterviewQaCard({ userDataPath: dir, nodeId: null, scope: 'foundation', card: { question: 'Mine?', answer: 'Mine.' } });
      await edit(dir, written.cards.find(item => item.question === 'Mine?'), 'Mine, edited.');
      assert.equal((await logOf(dir)).length, 1, 'a card the person wrote is not logged');
      await clearInterviewQaCards({ userDataPath: dir, nodeId: null, scope: 'foundation' });
      assert.equal((await logOf(dir)).length, 1, 'Clear all keeps the log');
    });
  } },
  { name: 'key points: a failed log write never fails the save', async run() {
    await userData(async dir => {
      const cards = Array.from({ length: 3 }, (_, index) => generated(`w${index}`, `Question number ${index}?`, `Answer ${index}.`));
      await fillInterviewQaGeneral({ userDataPath: dir, bank: { cards, evidence: [{ id: 'career-1' }] } });
      const shown = (await loadInterviewGeneralQa({ userDataPath: dir })).cards;
      await fs.promises.mkdir(path.join(dir, 'interview-helper-qa', 'answer-edits.json'), { recursive: true });
      const saved = await edit(dir, shown[0], 'Edited anyway.');
      assert.equal(saved.cards.find(item => item.id === shown[0].id).answer, 'Edited anyway.');
    });
  } },
  { name: 'key points: the IPC handlers validate strictly, call the fake transport on the qa-key-points stage and return the card with its key points', async run() {
    await userData(async root => {
      const handlers = new Map(); const validators = new Map(); const activities = []; const prompts = [];
      registerInterviewPreparationHandlers({
        appInstance: { getPath: () => root },
        aiTransport: {
          callText: async () => { throw new Error('no AI in this suite'); }, callRaw: async () => { throw new Error('no AI in this suite'); },
          withActivity: (key, nodeId) => { activities.push([key, nodeId]); return { callText: async (prompt, options) => { prompts.push(options.claudeStage); return { points: ['Acme exports automated'] }; } }; },
        },
        questionCounts: { counts: async () => ({}), record: async () => {}, adopt: async () => false }, logWarning: () => {},
        registerHandler: (channel, handler, options) => { handlers.set(channel, handler); validators.set(channel, options?.validateArgs); },
      });
      const shown = await seed(root, generated('w1', 'Tell me about a win.', ANSWER));
      const general = validators.get('make-general-qa-key-points');
      general({ cardId: shown.id });
      for (const bad of [{}, { cardId: 'bad id!' }, { cardId: shown.id, nodeId: 'n' }, null, []]) assert.throws(() => general(bad), TypeError, JSON.stringify(bad));
      const interview = validators.get('make-interview-qa-key-points');
      interview({ nodeId: 'node-1', scope: 'company', cardId: shown.id });
      for (const bad of [{ nodeId: 'node-1', scope: 'company' }, { nodeId: 'node-1', scope: 'topics', cardId: shown.id }, { nodeId: 'bad id!', scope: 'company', cardId: shown.id }, { nodeId: 'node-1', scope: 'company', cardId: shown.id, extra: 1 }]) {
        assert.throws(() => interview(bad), TypeError, JSON.stringify(bad));
      }
      const reply = await handlers.get('make-general-qa-key-points')({}, { cardId: shown.id });
      assert.equal(reply.cards[0].cues, '- Acme exports automated'); assert.equal(reply.cards[0].practiced, 0);
      assert.deepEqual(prompts, ['qa-key-points']);
      assert.equal(activities.length, 1); assert.equal(activities[0][1], null);
      await assert.rejects(handlers.get('make-general-qa-key-points')({}, { cardId: 'g-000000000000' }), /no longer exists/u);
    });
  } },
];
