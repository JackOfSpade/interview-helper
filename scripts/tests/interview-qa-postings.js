import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addInterviewQaCard, addInterviewQaTopic, bindInterviewQaPosting, clearInterviewQaCards, clearInterviewQaTopics, deleteInterviewQaTopic, fillInterviewQaTopics,
  interviewQaPostingKey, interviewQaStoreKey, interviewQaTopicId, loadInterviewQa, loadInterviewQaTopics, undoClearInterviewQaCards, undoClearInterviewQaTopics, saveInterviewQaCard, rewriteInterviewQaAnswer, deleteInterviewQa, deleteInterviewQaCard,
} from '../../electron/ipc/interviewQaStore.js';

async function userData(fn) {
  const directory = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-qa-postings-')));
  try { return await fn(directory); } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
}
const card = question => ({ question, variants: [], headline: 'A headline.', bullets: [], example: '', extensions: [] });
const companyQuestions = async (dir, nodeId) => (await loadInterviewQa({ userDataPath: dir, nodeId })).company.cards.map(item => item.question);
const KEY_A = interviewQaPostingKey({ company: 'Acme', jobUrl: 'https://jobs.example.test/1', title: 'Engineer' });
const KEY_B = interviewQaPostingKey({ company: 'Acme', jobUrl: 'https://jobs.example.test/2', title: 'Engineer' });

export default [
  { name: 'interview Q&A postings: the key follows company, link and title, and needs a link', run() {
    assert.match(KEY_A, /^[a-f0-9]{64}$/u);
    assert.notEqual(KEY_A, KEY_B, 'the same title at different links is a different posting');
    assert.equal(KEY_A, interviewQaPostingKey({ company: 'ACME, Inc.', jobUrl: ' https://jobs.example.test/1 ', title: 'engineer' }), 'company suffix, case and spacing do not matter');
    assert.notEqual(KEY_A, interviewQaPostingKey({ company: 'Acme', jobUrl: 'https://jobs.example.test/1', title: 'Designer' }), 'the title is part of the identity');
    assert.equal(interviewQaPostingKey({ company: 'Acme', jobUrl: '', title: 'Engineer' }), null, 'no link, no posting');
  } },
  { name: 'interview Q&A postings: the first bind adopts the interview set and a later node shares it without overwriting', async run() {
    await userData(async dir => {
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'node-1', scope: 'company', card: card('Why Acme?') });
      assert.equal(await interviewQaStoreKey({ userDataPath: dir, nodeId: 'node-1' }), 'node-1', 'an unbound interview files under its own id');
      const first = await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'node-1', postingKey: KEY_A });
      assert.deepEqual(first, { adopted: true, storeKey: `posting:${KEY_A}` });
      assert.deepEqual(await companyQuestions(dir, 'node-1'), ['Why Acme?'], 'the interview keeps the cards it already had');
      assert.equal(await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'node-1', postingKey: KEY_A }), false, 'binding again changes nothing');
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'node-2', scope: 'company', card: card('A private question') });
      const second = await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'node-2', postingKey: KEY_A });
      assert.deepEqual(second, { adopted: false, storeKey: `posting:${KEY_A}` }, 'a later node does not overwrite the posting set');
      assert.deepEqual(await companyQuestions(dir, 'node-2'), ['Why Acme?'], 'the later node now reads the shared set');
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'node-2', scope: 'company', card: card('Added from node 2') });
      assert.deepEqual(await companyQuestions(dir, 'node-1'), ['Why Acme?', 'Added from node 2'], 'a write from one node shows in the other');
    });
  } },
  { name: 'interview Q&A postings: an unbound node keeps its own set and different postings keep separate sets', async run() {
    await userData(async dir => {
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'solo', scope: 'company', card: card('Only mine') });
      await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'a', postingKey: KEY_A });
      await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'b', postingKey: KEY_B });
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'a', scope: 'company', card: card('Posting A question') });
      assert.deepEqual(await companyQuestions(dir, 'solo'), ['Only mine']);
      assert.deepEqual(await companyQuestions(dir, 'a'), ['Posting A question']);
      assert.deepEqual(await companyQuestions(dir, 'b'), [], 'a posting with the same title but another link has its own set');
      assert.equal(await interviewQaStoreKey({ userDataPath: dir, nodeId: 'solo' }), 'solo');
      assert.notEqual(await interviewQaStoreKey({ userDataPath: dir, nodeId: 'a' }), await interviewQaStoreKey({ userDataPath: dir, nodeId: 'b' }));
      assert.equal(await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'a', postingKey: 'not-a-key' }), false, 'a malformed key binds nothing');
    });
  } },
  { name: 'interview Q&A postings: bindings survive a restart', async run() {
    await userData(async dir => {
      await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'a', postingKey: KEY_A });
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'a', scope: 'company', card: card('Kept') });
      const aliasFile = path.join(dir, 'interview-helper-qa', 'company', 'aliases.json');
      assert.equal(JSON.parse(await fs.promises.readFile(aliasFile, 'utf8')).aliases.a, KEY_A);
      assert.equal((await fs.promises.stat(aliasFile)).mode & 0o077, 0, 'private file');
    });
  } },
  { name: 'interview Q&A topics: add, duplicate, delete, and the 40 limit', async run() {
    await userData(async dir => {
      const added = await addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: '  SQL   query tuning ' });
      assert.deepEqual(added.topics.map(({ text, author }) => [text, author]), [['SQL query tuning', 'user']], 'a topic is trimmed and marked as the user\'s');
      assert.equal(added.topics[0].id, interviewQaTopicId('sql query tuning'), 'the id follows the normalised text');
      await assert.rejects(addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'sql QUERY tuning' }), /already listed/u);
      await assert.rejects(addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: '   ' }), /Write a topic/u);
      await assert.rejects(addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'x'.repeat(161) }), /Write a topic/u);
      const after = await deleteInterviewQaTopic({ userDataPath: dir, nodeId: 'n', topicId: added.topics[0].id });
      assert.deepEqual(after.topics, []);
      await assert.rejects(deleteInterviewQaTopic({ userDataPath: dir, nodeId: 'n', topicId: added.topics[0].id }), /no longer listed/u);
      for (let index = 0; index < 40; index += 1) await addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: `Topic number ${index}` });
      await assert.rejects(addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'One too many' }), /at most 40/u);
      assert.equal((await loadInterviewQaTopics({ userDataPath: dir, nodeId: 'n' })).length, 40);
      assert.equal((await loadInterviewQa({ userDataPath: dir, nodeId: 'n' })).company.topics.length, 40, 'the company section carries the topics');
    });
  } },
  { name: 'interview Q&A: clear all empties one tab or the topics in one write and leaves the rest', async run() {
    await userData(async dir => {
      const own = question => ({ question, variants: [], headline: 'A headline.', bullets: [], example: '', extensions: [] });
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'n', scope: 'foundation', card: own('Tell me about yourself.') });
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'n', scope: 'company', card: own('Why Acme?') });
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'n', scope: 'company', card: own('What would you change?') });
      await addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'My own topic' });
      await fillInterviewQaTopics({ userDataPath: dir, nodeId: 'n', generate: async () => ({ topics: ['Caching'], technical: [] }) });
      const cleared = await clearInterviewQaCards({ userDataPath: dir, nodeId: 'n', scope: 'company' });
      assert.deepEqual(cleared.cards, [], 'the posting tab is empty');
      assert.equal(cleared.topics.length, 2, 'clearing cards keeps the topics');
      let qa = await loadInterviewQa({ userDataPath: dir, nodeId: 'n' });
      assert.deepEqual([qa.foundation.cards.length, qa.company.cards.length], [1, 0], 'General is untouched');
      assert.deepEqual((await clearInterviewQaCards({ userDataPath: dir, nodeId: 'n', scope: 'company' })).cards, [], 'clearing an empty tab is not an error');
      await addInterviewQaCard({ userDataPath: dir, nodeId: 'n', scope: 'company', card: own('Why Acme?') });
      await assert.rejects(clearInterviewQaCards({ userDataPath: dir, nodeId: 'n', scope: 'other' }));
      assert.deepEqual((await clearInterviewQaTopics({ userDataPath: dir, nodeId: 'n' })).topics, []);
      await fillInterviewQaTopics({ userDataPath: dir, nodeId: 'n', generate: async () => ({ topics: ['Caching'], technical: [] }) });
      qa = await loadInterviewQa({ userDataPath: dir, nodeId: 'n' });
      assert.deepEqual([qa.company.topics.length, qa.company.cards.length, qa.foundation.cards.length], [0, 1, 1], 'cleared topics are not generated again and the cards stay');
      await addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'Caching' });
      assert.equal((await loadInterviewQaTopics({ userDataPath: dir, nodeId: 'n' })).length, 1, 'a cleared topic can be added back by hand');
    });
  } },
  { name: 'interview Q&A: undo puts back what clear all removed while the list is still empty', async run() {
    await userData(async dir => {
      const at = { userDataPath: dir, nodeId: 'n' };
      const questions = async () => (await loadInterviewQa(at)).company.cards.map(item => item.question);
      await addInterviewQaCard({ ...at, scope: 'company', card: card('Why Acme?') });
      await addInterviewQaTopic({ ...at, text: 'Caching' });
      assert.equal((await clearInterviewQaCards({ ...at, scope: 'company' })).undoCount, 1);
      assert.equal((await clearInterviewQaCards({ ...at, scope: 'company' })).undoCount, 1, 'clearing the empty tab keeps the copy');
      assert.equal((await clearInterviewQaTopics(at)).topicsUndoCount, 1);
      assert.deepEqual((await undoClearInterviewQaCards({ ...at, scope: 'company' })).cards.map(item => item.question), ['Why Acme?']);
      assert.equal((await undoClearInterviewQaTopics(at)).topics[0].text, 'Caching');
      await assert.rejects(undoClearInterviewQaCards({ ...at, scope: 'company' }), /nothing to undo/);
      await assert.rejects(undoClearInterviewQaTopics(at), /nothing to undo/);
      await clearInterviewQaCards({ ...at, scope: 'company' });
      await addInterviewQaCard({ ...at, scope: 'company', card: card('A new one?') });
      await assert.rejects(undoClearInterviewQaCards({ ...at, scope: 'company' }), /nothing to undo/, 'a tab with new cards is never overwritten');
      assert.deepEqual(await questions(), ['A new one?']);
    });
  } },
  { name: 'interview Q&A: a stored card with a legacy previous field still loads, edits and saves, and offers no restore', async run() {
    await userData(async dir => {
      const at = { userDataPath: dir, nodeId: 'n', scope: 'company' };
      const added = await addInterviewQaCard({ ...at, card: { question: 'Why Acme?', answer: 'Current answer.' } });
      const files = [];
      const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { const full = path.join(directory, entry.name); if (entry.isDirectory()) walk(full); else if (entry.name.endsWith('.json')) files.push(full); } };
      walk(dir);
      const stored = files.filter(file => Array.isArray(JSON.parse(fs.readFileSync(file, 'utf8')).cards));
      assert.equal(stored.length, 1);
      const data = JSON.parse(fs.readFileSync(stored[0], 'utf8'));
      data.cards[0].previous = { id: data.cards[0].id, question: 'Why Acme?', answer: 'Older answer.' };
      fs.writeFileSync(stored[0], JSON.stringify(data));
      const loaded = (await loadInterviewQa({ userDataPath: dir, nodeId: 'n' })).company.cards;
      assert.deepEqual(loaded.map(item => [item.question, item.answer, 'canRestore' in item, 'previous' in item]), [['Why Acme?', 'Current answer.', false, false]]);
      const saved = await saveInterviewQaCard({ ...at, card: { id: added.cards[0].id, question: 'Why Acme?', answer: 'Edited answer.' } });
      assert.deepEqual(saved.cards.map(item => [item.answer, 'canRestore' in item]), [['Edited answer.', false]]);
    });
  } },
  { name: 'interview Q&A: regenerating keeps the whole passedOn history, passes siblings, and never returns either to the renderer', async run() {
    await userData(async dir => {
      const at = { userDataPath: dir, nodeId: 'n', scope: 'company' };
      const files = [];
      const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { const full = path.join(directory, entry.name); if (entry.isDirectory()) walk(full); else if (entry.name.endsWith('.json')) files.push(full); } };
      const storedCard = id => { files.length = 0; walk(dir); const file = files.find(item => Array.isArray(JSON.parse(fs.readFileSync(item, 'utf8')).cards)); return JSON.parse(fs.readFileSync(file, 'utf8')).cards.find(item => item.id === id); };
      const first = (await addInterviewQaCard({ ...at, card: { question: 'Why Acme?', answer: 'Answer 0.' } })).cards[0];
      await addInterviewQaCard({ ...at, card: { question: 'Other?', answer: 'Other answer.' } });
      await addInterviewQaCard({ ...at, card: { question: 'Blank?', answer: '' } });
      const seen = [];
      const rewrite = async text => rewriteInterviewQaAnswer({ ...at, cardId: first.id, generate: async args => { seen.push(args); return text; } });
      let result = await rewrite('Answer 1.');
      assert.deepEqual(seen[0].passedOn, [], 'the first rewrite has no history');
      assert.equal(seen[0].answer, 'Answer 0.');
      assert.deepEqual(seen[0].siblings, ['Other answer.'], 'siblings are the other non-empty answers, not the card own');
      assert.deepEqual(storedCard(first.id).passedOn, ['Answer 0.']);
      await rewrite('Answer 2.');
      assert.deepEqual(seen[1].passedOn, ['Answer 0.'], 'generate gets the list as it was before appending the current answer');
      assert.deepEqual(storedCard(first.id).passedOn, ['Answer 0.', 'Answer 1.']);
      // A hand edit keeps the history.
      await saveInterviewQaCard({ ...at, card: { id: first.id, question: 'Why Acme?', answer: 'Hand edit.' } });
      assert.deepEqual(storedCard(first.id).passedOn, ['Answer 0.', 'Answer 1.']);
      // Passing on an answer already listed adds nothing.
      await rewrite('Answer 1.');
      assert.deepEqual(seen.at(-1).passedOn, ['Answer 0.', 'Answer 1.', 'Answer 2.'], 'a hand-edited card also differs from the answer as generated');
      assert.equal(seen.at(-1).answer, 'Hand edit.');
      await rewrite('Answer 4.');
      assert.deepEqual(storedCard(first.id).passedOn, ['Answer 0.', 'Answer 1.', 'Answer 2.', 'Hand edit.'], 'a repeated answer is not listed twice');
      for (const text of ['Answer 5.', 'Answer 6.', 'Answer 7.', 'Answer 8.']) await rewrite(text);
      assert.deepEqual(storedCard(first.id).passedOn, ['Answer 0.', 'Answer 1.', 'Answer 2.', 'Hand edit.', 'Answer 4.', 'Answer 5.', 'Answer 6.', 'Answer 7.'], 'no cap: every passed-on answer is kept, newest last');
      result = await loadInterviewQa({ userDataPath: dir, nodeId: 'n' });
      for (const item of result.company.cards) assert.equal('passedOn' in item || 'previous' in item || 'canRestore' in item, false);
      assert.equal('passedOn' in (await rewrite('Answer 9.')).cards[0], false, 'the rewrite reply carries no history');
      const mine = (await rewriteInterviewQaAnswer({ ...at, cardId: first.id, generate: async args => { seen.push(args); return 'Answer 10.'; } })).cards[0];
      assert.equal(mine.answer, 'Answer 10.');
      assert.deepEqual(seen.at(-1).siblings, ['Other answer.'], 'the card own answer is not a sibling');
      assert.equal(seen.at(-1).answer, 'Answer 9.');
    });
  } },
  { name: 'interview Q&A: a hand-added duplicate question is its own clean card', async run() {
    await userData(async dir => {
      const at = { userDataPath: dir, nodeId: 'n', scope: 'company' };
      const one = (await addInterviewQaCard({ ...at, card: { question: 'Why Acme?', answer: 'First.' } })).cards[0];
      const twoCards = (await addInterviewQaCard({ ...at, card: { question: ' why acme? ', answer: 'Second.', passedOn: ['x'], generatedAnswer: 'g', keyPoints: '- k' } })).cards;
      assert.equal(twoCards.length, 2, 'the duplicate is added');
      const two = twoCards[1];
      assert.notEqual(two.id, one.id);
      assert.match(two.id, /^user-[a-f0-9]{12}$/u);
      const files = [];
      const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { const full = path.join(directory, entry.name); if (entry.isDirectory()) walk(full); else if (entry.name.endsWith('.json')) files.push(full); } };
      walk(dir);
      const file = files.find(item => Array.isArray(JSON.parse(fs.readFileSync(item, 'utf8')).cards));
      const stored = JSON.parse(fs.readFileSync(file, 'utf8')).cards.find(item => item.id === two.id);
      for (const key of ['passedOn', 'generatedAnswer', 'keyPoints', 'keyPointsFor']) assert.equal(key in stored, false, `no ${key}`);
      // Editing a duplicate's answer saves.
      const saved = await saveInterviewQaCard({ ...at, card: { id: two.id, question: 'Why Acme?', answer: 'Edited second.' } });
      assert.equal(saved.cards.find(item => item.id === two.id).answer, 'Edited second.');
      // Changing a question into another card's question is rejected.
      const other = (await addInterviewQaCard({ ...at, card: { question: 'Other?', answer: 'Other answer.' } })).cards[2];
      await assert.rejects(saveInterviewQaCard({ ...at, card: { id: other.id, question: 'why acme?', answer: 'Other answer.' } }), /already in this section/);
      // Rewrite: a user card gets no same-question siblings, but keeps the others.
      let seen;
      await rewriteInterviewQaAnswer({ ...at, cardId: two.id, generate: async args => { seen = args; return 'Fresh.'; } });
      assert.deepEqual(seen.siblings, ['Other answer.'], 'same-question card excluded, other kept');
      // Delete: tombstone only for the last card of a question.
      await deleteInterviewQaCard({ ...at, cardId: two.id });
      const sets = () => {
        files.length = 0; walk(dir);
        const found = files.find(item => Array.isArray(JSON.parse(fs.readFileSync(item, 'utf8')).cards));
        return JSON.parse(fs.readFileSync(found, 'utf8')).tombstones;
      };
      assert.deepEqual(sets(), [], 'no tombstone while a same-question card remains');
      await deleteInterviewQaCard({ ...at, cardId: one.id });
      assert.equal(sets().length, 1, 'the last card of the question leaves a tombstone');
    });
  } },
  { name: 'interview Q&A: passedOn drops empty and duplicate answers and ignores a malformed stored value', async run() {
    await userData(async dir => {
      const at = { userDataPath: dir, nodeId: 'n', scope: 'company' };
      const added = (await addInterviewQaCard({ ...at, card: { question: 'Why Acme?', answer: 'Now.' } })).cards[0];
      const files = [];
      const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { const full = path.join(directory, entry.name); if (entry.isDirectory()) walk(full); else if (entry.name.endsWith('.json')) files.push(full); } };
      walk(dir);
      const file = files.find(item => Array.isArray(JSON.parse(fs.readFileSync(item, 'utf8')).cards));
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.cards[0].passedOn = ['a', 3];
      fs.writeFileSync(file, JSON.stringify(data));
      let seen;
      await rewriteInterviewQaAnswer({ ...at, cardId: added.id, generate: async args => { seen = args; return 'Next.'; } });
      assert.deepEqual(seen.passedOn, [], 'a passedOn that is not a list of strings is dropped');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cards[0].passedOn, ['Now.']);
    });
  } },
  { name: 'interview Q&A topics: generation runs once, a deleted generated topic stays deleted and user topics survive', async run() {
    await userData(async dir => {
      await addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'My own topic' });
      const calls = [];
      const generate = async args => { calls.push(args); return { topics: ['REST API design', 'Caching', 'my own topic'], technical: [] }; };
      const first = await fillInterviewQaTopics({ userDataPath: dir, nodeId: 'n', generate });
      assert.equal(first.generated, true); assert.deepEqual(calls, [{ needList: true, questions: [] }]);
      assert.deepEqual(first.topics.map(topic => [topic.text, topic.author]), [['My own topic', 'user'], ['REST API design', 'generated'], ['Caching', 'generated']], 'a topic the user already has is not added twice');
      const second = await fillInterviewQaTopics({ userDataPath: dir, nodeId: 'n', generate });
      assert.equal(calls.length, 1, 'the second call does not call generate');
      assert.deepEqual([second.generated, second.converted], [false, 0]);
      const caching = first.topics.find(topic => topic.text === 'Caching');
      await deleteInterviewQaTopic({ userDataPath: dir, nodeId: 'n', topicId: caching.id });
      await fillInterviewQaTopics({ userDataPath: dir, nodeId: 'n', generate });
      assert.deepEqual((await loadInterviewQaTopics({ userDataPath: dir, nodeId: 'n' })).map(topic => topic.text), ['My own topic', 'REST API design'], 'a deleted generated topic is not re-added and the user topic survives');
      await addInterviewQaTopic({ userDataPath: dir, nodeId: 'n', text: 'Caching' });
      assert((await loadInterviewQaTopics({ userDataPath: dir, nodeId: 'n' })).some(topic => topic.text === 'Caching'), 'adding it by hand lifts the deletion');
    });
  } },
  { name: 'interview Q&A topics: a reported unanswered technical question becomes a topic and its card is removed for good', async run() {
    await userData(async dir => {
      const { fillInterviewQaFromPreparation } = await import('../../electron/ipc/interviewQaStore.js');
      const bank = { cards: [] };
      const mapping = [
        { question: 'Design a rate limiter.', sourceUrl: 'https://example.test/c', sourceDate: 'unknown', evidenceQuote: 'q', target: 'none', cardQuestion: '' },
        { question: 'Why Acme?', sourceUrl: 'https://example.test/b', sourceDate: '2026', evidenceQuote: 'q2', target: 'none', cardQuestion: '' },
      ];
      await fillInterviewQaFromPreparation({ userDataPath: dir, nodeId: 'n', bank, company: 'Acme', disclosureMapping: mapping });
      const seen = [];
      const generate = async ({ needList, questions }) => { seen.push(questions); return { topics: [], technical: [{ question: 'Design a rate limiter.', topic: 'Rate limiting' }], needList }; };
      const result = await fillInterviewQaTopics({ userDataPath: dir, nodeId: 'n', generate });
      assert.equal(result.converted, 1);
      assert.deepEqual(seen[0].slice().sort(), ['Design a rate limiter.', 'Why Acme?']);
      assert.deepEqual(await companyQuestions(dir, 'n'), ['Why Acme?']);
      assert.deepEqual((await loadInterviewQaTopics({ userDataPath: dir, nodeId: 'n' })).map(topic => topic.text), ['Rate limiting']);
    });
  } },
  { name: 'interview Q&A postings: deleting an interview removes its Q&A, and a posting set only once nothing else shares it', async run() {
    await userData(async dir => {
      const files = () => fs.readdirSync(path.join(dir, 'interview-helper-qa', 'company')).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).length;
      const add = nodeId => addInterviewQaCard({ userDataPath: dir, nodeId, scope: 'company', card: card(`Question of ${nodeId}`) });
      await add('solo');
      await add('a');
      await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'a', postingKey: KEY_A });
      await bindInterviewQaPosting({ userDataPath: dir, nodeId: 'b', postingKey: KEY_A });
      assert.equal(files(), 3, 'solo, the copy under a, and the posting');
      await assert.rejects(deleteInterviewQa({ userDataPath: dir, nodeId: 'a', remainingNodeIds: ['a'] }), /still in the list/u);
      assert.deepEqual(await deleteInterviewQa({ userDataPath: dir, nodeId: 'a', remainingNodeIds: ['b', 'solo'] }), { shared: true });
      assert.equal(files(), 2, 'the copy under a goes, the shared posting stays');
      assert.deepEqual(await companyQuestions(dir, 'b'), ['Question of a']);
      assert.deepEqual(await deleteInterviewQa({ userDataPath: dir, nodeId: 'b', remainingNodeIds: ['solo'] }), { shared: false });
      assert.equal(files(), 1, 'the last interview of the posting takes its set');
      assert.deepEqual(await companyQuestions(dir, 'solo'), ['Question of solo']);
      await deleteInterviewQa({ userDataPath: dir, nodeId: 'solo' });
      assert.equal(files(), 0);
      const aliases = JSON.parse(fs.readFileSync(path.join(dir, 'interview-helper-qa', 'company', 'aliases.json'), 'utf8')).aliases;
      assert.deepEqual(aliases, {});
    });
  } },
];
