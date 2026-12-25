import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addInterviewQaCard, clearInterviewQaCards, fillInterviewQaFromPreparation, fillInterviewQaGeneral, loadInterviewGeneralQa, rewriteInterviewQaAnswer, saveInterviewQaCard,
} from '../../electron/ipc/interviewQaStore.js';

const ANSWER = 'At Acme I cut report time from 5 hours to 2 hours by automating the exports.';
const stmt = text => ({ text, evidenceIds: [], quotes: [] });
const generated = (id, question, headline, extra = {}) => ({ id, set: 'general', kind: 'other', question, headline: stmt(headline), bullets: [], example: stmt(''), extensions: [], consistency: { consistentWithResume: false, resumeQuote: '' }, thinEvidence: false, ...extra });
async function userData(fn) {
  const directory = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ic-answer-edits-')));
  try { return await fn(directory); } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
}
const seed = async (dir, card) => { await fillInterviewQaGeneral({ userDataPath: dir, bank: { cards: [card], evidence: [{ id: 'career-1' }] } }); return (await loadInterviewGeneralQa({ userDataPath: dir })).cards[0]; };
const logOf = async dir => JSON.parse(await fs.promises.readFile(path.join(dir, 'interview-helper-qa', 'answer-edits.json'), 'utf8')).entries;
const edit = (dir, shown, answer, extra = {}) => saveInterviewQaCard({ userDataPath: dir, nodeId: null, scope: 'foundation', card: { id: shown.id, question: shown.question, answer, ...extra } });
const storeFile = dir => path.join(dir, 'interview-helper-qa', 'foundation.json');
const storedCard = async dir => JSON.parse(await fs.promises.readFile(storeFile(dir), 'utf8')).cards[0];

export default [
  { name: 'stored key points: never sent to the window, and kept in the file through edits, an emptied answer and a rewrite', async run() {
    await userData(async dir => {
      const shown = await seed(dir, generated('w1', 'Tell me about a win.', ANSWER, { cues: ['Acme exports'] }));
      const kept = { keyPoints: '- Acme\n- 5 to 2 hours', keyPointsFor: 'a'.repeat(64), cues: ['Acme exports'] };
      const store = JSON.parse(await fs.promises.readFile(storeFile(dir), 'utf8'));
      Object.assign(store.cards[0], kept);
      await fs.promises.writeFile(storeFile(dir), JSON.stringify(store));
      const check = async (reply, step) => {
        const card = await storedCard(dir);
        assert.deepEqual({ keyPoints: card.keyPoints, keyPointsFor: card.keyPointsFor, cues: card.cues }, kept, `${step}: kept in the file`);
        for (const key of ['cues', 'keyPoints', 'keyPointsFor', 'keyPointsStale']) assert(!(key in reply.cards[0]), `${step}: ${key} is not sent to the window`);
      };
      await check(await loadInterviewGeneralQa({ userDataPath: dir }), 'load');
      await check(await edit(dir, shown, 'Edited.', { keyPoints: '- injected', cues: ['injected'] }), 'edit');
      await check(await edit(dir, shown, ''), 'emptied answer');
      await check(await rewriteInterviewQaAnswer({ userDataPath: dir, nodeId: null, scope: 'foundation', cardId: shown.id, generate: async () => 'Written again.' }), 'rewrite');
      assert.equal((await storedCard(dir)).answer, 'Written again.');
    });
  } },
  { name: 'stored key points: a Prepare that answers an emptied card keeps them', async run() {
    await userData(async dir => {
      const at = { userDataPath: dir, nodeId: 'h', scope: 'company' };
      const prepare = (company, headline) => fillInterviewQaFromPreparation({ userDataPath: dir, nodeId: 'h', company, bank: { cards: [generated('w1', 'Why this company?', headline, { set: 'posting' })], evidence: [{ id: 'career-1' }] } });
      const [shown] = (await prepare('Acme', 'First.')).company.cards;
      const folder = path.join(dir, 'interview-helper-qa', 'company');
      const file = path.join(folder, (await fs.promises.readdir(folder)).find(name => name.endsWith('.json')));
      const read = async () => JSON.parse(await fs.promises.readFile(file, 'utf8'));
      const store = await read();
      store.cards[0].keyPoints = '- kept';
      await fs.promises.writeFile(file, JSON.stringify(store));
      await saveInterviewQaCard({ ...at, card: { id: shown.id, question: shown.question, answer: '' } });
      const again = await prepare('Other Co', 'Second.');
      assert.equal(again.company.cards[0].answer, 'Second.');
      assert.equal((await read()).cards[0].keyPoints, '- kept');
    });
  } },
  { name: 'answer edits: an edited generated answer is logged as a generated/saved pair that survives later edits and Clear all', async run() {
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
  { name: 'answer edits: a failed log write never fails the save', async run() {
    await userData(async dir => {
      const cards = Array.from({ length: 3 }, (_, index) => generated(`w${index}`, `Question number ${index}?`, `Answer ${index}.`));
      await fillInterviewQaGeneral({ userDataPath: dir, bank: { cards, evidence: [{ id: 'career-1' }] } });
      const shown = (await loadInterviewGeneralQa({ userDataPath: dir })).cards;
      await fs.promises.mkdir(path.join(dir, 'interview-helper-qa', 'answer-edits.json'), { recursive: true });
      const saved = await edit(dir, shown[0], 'Edited anyway.');
      assert.equal(saved.cards.find(item => item.id === shown[0].id).answer, 'Edited anyway.');
    });
  } },
];
