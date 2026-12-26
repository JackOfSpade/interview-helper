import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerInterviewPreparationHandlers } from '../../electron/ipc/interviewPreparation.js';
import { validateInterviewPrepareArgs, validateGeneralQaGenerateArgs, validateGeneralQaCancelArgs } from '../../electron/ipc/interviewPreparationArgs.js';
import { addInterviewQaCard, fillInterviewQaGeneral, interviewQaPostingKey, interviewQaStoreKey } from '../../electron/ipc/interviewQaStore.js';
import { createQuestionHistory } from '../../electron/practiceCall/questionHistory.js';

const SNAPSHOT = 'a'.repeat(64);
const BUNDLE = 'b'.repeat(64);
const URL_A = 'https://jobs.example.test/role-a';
const noAi = { callText: async () => { throw new Error('no AI in this suite'); }, callRaw: async () => { throw new Error('no AI in this suite'); } };

async function withHandlers(fn, { bundles = {} } = {}) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-qa-handlers-')));
  const handlers = new Map(); const validators = new Map(); const warnings = [];
  const counts = new Map(); const adopted = []; const recorded = [];
  const questionCounts = {
    counts: async key => ({ ...(counts.get(key) || {}) }),
    record: async (key, ids) => { recorded.push([key, ids]); },
    adopt: async (from, to) => { adopted.push([from, to]); if (counts.has(from) && !counts.has(to)) { counts.set(to, { ...counts.get(from) }); return true; } return false; },
  };
  registerInterviewPreparationHandlers({
    appInstance: { getPath: () => root }, aiTransport: noAi, questionCounts, logWarning: message => warnings.push(message),
    registerHandler: (channel, handler, options) => { handlers.set(channel, handler); validators.set(channel, options?.validateArgs); },
    loadBundle: async ({ artifactId }) => bundles[artifactId] ?? null,
  });
  try { return await fn({ root, call: (channel, args) => handlers.get(channel)({}, args), validators, counts, adopted, recorded, warnings }); }
  finally { await fs.promises.rm(root, { recursive: true, force: true }); }
}
const card = question => ({ question, variants: [], answer: 'A headline.' });
const qaArgs = (extra = {}) => ({ nodeId: 'node-1', snapshotId: null, canonicalJobUrl: null, bundleArtifactId: null, ...extra });
const bundleFor = company => ({ job: { company, title: 'Engineer' } });

// General Q&A: no interview, its own run. Every AI seam is a fake the test controls.
async function withGeneral(fn, seams = {}) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-general-handlers-')));
  const handlers = new Map(); const validators = new Map(); const warnings = []; const changes = []; const activities = []; const counts = new Map();
  const questionCounts = { counts: async key => ({ ...(counts.get(key) || {}) }), record: async () => {}, adopt: async () => false };
  const aiTransport = { callText: noAi.callText, callRaw: noAi.callRaw,
    withActivity: (key, nodeId) => { activities.push([key, nodeId]); return { callText: async () => 'text', callRaw: async () => 'raw' }; } };
  registerInterviewPreparationHandlers({
    appInstance: { getPath: () => root }, aiTransport, questionCounts, logWarning: message => warnings.push(message),
    onQaChanged: change => changes.push(change),
    registerHandler: (channel, handler, options) => { handlers.set(channel, handler); validators.set(channel, options?.validateArgs); },
    ...seams,
  });
  try { return await fn({ root, call: (channel, args, signal) => handlers.get(channel)({}, args, signal), validators, warnings, changes, activities, counts }); }
  finally { await fs.promises.rm(root, { recursive: true, force: true }); }
}
const generalCard = (id, question, text) => ({ ...card(question), id, set: 'general', kind: 'other',
  headline: { text, evidenceIds: [], quotes: [] }, bullets: [], example: { text: '', evidenceIds: [], quotes: [] }, extensions: [], consistency: { consistentWithResume: false, resumeQuote: '' }, thinEvidence: false });
const generalBank = () => ({ bank: { cards: [generalCard('w1', 'Tell me about work you are proud of?', 'I shipped a tool.'), generalCard('w2', 'How do you handle a disagreement at work?', 'I listen first.')], evidence: [{ id: 'career-1' }] } });
const RUN = 'interview-general-abc123';
const generalArgs = (extra = {}) => ({ snapshotId: SNAPSHOT, runId: RUN, replace: false, ...extra });

export default [
  { name: 'Q&A rewrite handlers: no steer key is accepted', async run() {
    await withGeneral(async ({ validators }) => {
      const company = { nodeId: 'node-1', scope: 'company', cardId: 'c1', snapshotId: SNAPSHOT, bundleArtifactId: null };
      const general = { cardId: 'c1', snapshotId: SNAPSHOT };
      for (const [channel, args] of [['rewrite-interview-qa-answer', company], ['rewrite-general-qa-answer', general]]) {
        validators.get(channel)(args);
        for (const bad of ['', 'x', 123, null, ['a'], { a: 1 }]) assert.throws(() => validators.get(channel)({ ...args, steer: bad }), TypeError, `${channel} ${JSON.stringify(bad)}`);
      }
      assert.equal(validators.has('restore-interview-qa-answer') && validators.has('restore-general-qa-answer'), false, 'no restore channels exist');
    });
  } },
  { name: 'General Q&A handlers: every channel validates its arguments strictly and takes no interview', async run() {
    await withGeneral(async ({ validators }) => {
      for (const channel of ['load-general-qa', 'clear-general-qa-cards']) {
        validators.get(channel)({});
        for (const bad of [{ nodeId: 'node-1' }, { extra: 1 }, null, undefined, []]) assert.throws(() => validators.get(channel)(bad), TypeError, `${channel} ${JSON.stringify(bad)}`);
      }
      for (const channel of ['save-general-qa-card', 'add-general-qa-card']) {
        validators.get(channel)({ card: { id: 'g-1', question: 'Q?' } });
        for (const bad of [{}, { card: 'x' }, { card: {}, nodeId: 'node-1' }, { card: {}, scope: 'foundation' }, { card: { big: 'x'.repeat(70 * 1024) } }]) assert.throws(() => validators.get(channel)(bad), TypeError, channel);
      }
      assert.throws(() => validators.get('save-general-qa-card')({ card: { question: 'no id' } }), TypeError, 'saving needs the card id');
      assert.throws(() => validators.get('save-general-qa-card')({ card: { id: 'bad id!' } }), TypeError);
      validators.get('delete-general-qa-card')({ cardId: 'g-0123456789ab' });
      for (const bad of [{}, { cardId: 5 }, { cardId: 'bad id!' }, { cardId: 'g-1', nodeId: 'n' }]) assert.throws(() => validators.get('delete-general-qa-card')(bad), TypeError);
      validateGeneralQaGenerateArgs(generalArgs()); validateGeneralQaGenerateArgs(generalArgs({ replace: true }));
      for (const bad of [{}, generalArgs({ replace: 1 }), generalArgs({ replace: undefined }), generalArgs({ snapshotId: 'short' }), generalArgs({ runId: 'bad run!' }), generalArgs({ runId: '' }), generalArgs({ extra: 1 }), { snapshotId: SNAPSHOT, runId: RUN }]) {
        assert.throws(() => validators.get('generate-general-qa')(bad), TypeError, JSON.stringify(bad));
      }
      validateGeneralQaCancelArgs({ runId: RUN });
      for (const bad of [{}, { runId: 'bad run!' }, { runId: RUN, nodeId: 'n' }]) assert.throws(() => validators.get('cancel-general-qa')(bad), TypeError);
    });
  } },
  { name: 'General Q&A handlers: load, add, save, delete and clear work with no interview and count practice from the general bucket', async run() {
    await withGeneral(async ({ call, counts }) => {
      assert.deepEqual(await call('load-general-qa', {}), { status: 'missing', cards: [], generatedAt: null, careerSnapshotId: null });
      const added = await call('add-general-qa-card', { card: card('Tell me about yourself.') });
      const id = added.cards[0].id;
      assert.deepEqual([added.status, added.cards.length, added.cards[0].practiced], ['ready', 1, 0]);
      counts.set('general', { [id]: 4 }); counts.set('node-1', { [id]: 9 });
      const saved = await call('save-general-qa-card', { card: { ...added.cards[0], answer: 'Edited.' } });
      assert.equal(saved.cards[0].answer, 'Edited.');
      assert.equal(saved.cards[0].practiced, 4, 'General counts come from the general bucket');
      assert.equal((await call('load-general-qa', {})).cards[0].practiced, 4);
      await call('add-general-qa-card', { card: card('What do you do when plans change?') });
      assert.equal((await call('delete-general-qa-card', { cardId: id })).cards.length, 1);
      assert.deepEqual((await call('clear-general-qa-cards', {})).cards, []);
      await assert.rejects(() => call('delete-general-qa-card', { cardId: id }), /no longer exists/u);
    });
  } },
  { name: 'General Q&A handlers: moving a card reorders the saved set and rejects bad requests', async run() {
    await withGeneral(async ({ call, validators }) => {
      for (const bad of [{}, { cardId: 'g-1', targetId: 'g-2' }, { cardId: 'g-1', targetId: 'bad id!', after: true }, { cardId: 'g-1', targetId: 'g-2', after: 'yes' }, { cardId: 'g-1', targetId: 'g-2', after: true, nodeId: 'n' }]) assert.throws(() => validators.get('move-general-qa-card')(bad), TypeError, JSON.stringify(bad));
      let reply;
      for (const question of ['One?', 'Two?', 'Three?']) reply = await call('add-general-qa-card', { card: card(question) });
      const [one, two, three] = reply.cards.map(item => item.id);
      const order = async () => (await call('load-general-qa', {})).cards.map(item => item.id);
      assert.deepEqual((await call('move-general-qa-card', { cardId: three, targetId: one, after: false })).cards.map(item => item.id), [three, one, two]);
      await call('move-general-qa-card', { cardId: three, targetId: two, after: true });
      assert.deepEqual(await order(), [one, two, three], 'the order is saved');
      await assert.rejects(() => call('move-general-qa-card', { cardId: one, targetId: 'g-gone', after: true }), /no longer exists/u);
      assert.deepEqual(await order(), [one, two, three]);
    });
  } },
  { name: 'General Q&A handlers: a plain Generate on a set that has cards is kept without any AI call', async run() {
    let built = 0;
    await withGeneral(async ({ call, changes, activities }) => {
      await call('add-general-qa-card', { card: card('Tell me about yourself.') });
      const kept = await call('generate-general-qa', generalArgs());
      assert(kept.kept === true && kept.written === 0 && kept.cards.length === 1 && kept.status === 'ready', JSON.stringify(kept));
      assert.deepEqual([built, changes, activities], [0, [], []], 'no writer call, no activity, no change notice');
    }, { buildGeneralAnswers: async () => { built += 1; return generalBank(); } });
  } },
  { name: 'General Q&A handlers: Generate writes the set from career data, then the optional steps for General alone, and says what changed', async run() {
    const log = []; let received = null;
    await withGeneral(async ({ call, root, changes, activities }) => {
      const result = await call('generate-general-qa', generalArgs());
      assert.equal(received.snapshotId, SNAPSHOT); assert.equal(received.userDataPath, root); assert.equal(typeof received.callText, 'function'); assert(received.signal instanceof AbortSignal);
      assert.deepEqual(activities, [[`interview-general:${RUN}`, null]], 'the side panel run status is keyed by the run, with no interview');
      assert.deepEqual(log, ['fill:false:' + SNAPSHOT, 'approaches:foundation:null', 'gaps:foundation:null']);
      assert(result.written === 2 && result.cards.length === 2 && result.status && result.careerSnapshotId === SNAPSHOT && Number.isFinite(Date.parse(result.generatedAt)) && !('qaWarning' in result), JSON.stringify(result));
      assert(result.cards.every(item => item.practiced === 0 && /^g-/u.test(item.id)));
      assert.deepEqual(changes, [{ scope: 'foundation' }], 'a window showing General is told, with no interview id');
      // Writing again needs the person's confirmation: replace calls the writer even though cards exist.
      const again = await call('generate-general-qa', generalArgs({ replace: true, runId: 'interview-general-two' }));
      assert(again.written === 2 && !again.kept, 'replace writes a new set over the old one');
      assert.equal(log.filter(entry => entry === `fill:true:${SNAPSHOT}`).length, 1, 'the store was told to replace');
      assert.equal(changes.length, 2);
    }, {
      buildGeneralAnswers: async args => { received = args; return generalBank(); },
      fillGeneral: async request => { log.push(`fill:${request.replace}:${request.careerSnapshotId}`); return fillInterviewQaGeneral(request); },
      fillApproaches: async request => { log.push(`approaches:${request.scopes.join()}:${request.nodeId}`); },
      fillGaps: async request => { log.push(`gaps:${request.scopes.join()}:${request.nodeId}`); },
    });
  } },
  { name: 'General Q&A handlers: a card that appeared while the set was written keeps it as it is', async run() {
    await withGeneral(async ({ call, root, changes }) => {
      const result = await call('generate-general-qa', generalArgs());
      assert(result.kept === true && result.written === 0 && result.cards.length === 1 && changes.length === 0, JSON.stringify(result));
      assert.equal(result.cards[0].question, 'A card typed meanwhile?', 'the typed card is untouched');
      assert(root);
    }, { buildGeneralAnswers: async ({ userDataPath }) => {
      const { addInterviewQaCard: add } = await import('../../electron/ipc/interviewQaStore.js');
      await add({ userDataPath, nodeId: null, scope: 'foundation', card: card('A card typed meanwhile?') });
      return generalBank();
    } });
  } },
  { name: 'General Q&A handlers: a failing optional step becomes a warning and the run continues; a failing writer is a generic error with its code', async run() {
    const ran = [];
    await withGeneral(async ({ call, warnings }) => {
      const result = await call('generate-general-qa', generalArgs());
      assert.equal(result.written, 2, 'the cards stay written');
      assert(/Approach reminders could not be written/u.test(result.qaWarning) && ran.join() === 'approaches,gaps', `${result.qaWarning} ${ran}`);
      assert(warnings.some(line => line.includes('General approach reminders skipped')), 'the reason is logged, not shown');
    }, {
      buildGeneralAnswers: async () => generalBank(),
      fillApproaches: async () => { ran.push('approaches'); throw new Error('private provider diagnostic'); },
      fillGaps: async () => { ran.push('gaps'); },
    });
    for (const [thrown, code] of [[Object.assign(new Error('private detail'), { code: 'CLAUDE_USAGE_LIMIT' }), 'CLAUDE_USAGE_LIMIT'], [Object.assign(new Error('private detail'), { code: 'not a code!' }), undefined], [new Error('private detail'), undefined]]) {
      await withGeneral(async ({ call, changes }) => {
        const error = await call('generate-general-qa', generalArgs()).catch(caught => caught);
        assert(error instanceof Error && error.message === 'General Q&A could not be written safely.' && !error.message.includes('private'), 'the message stays generic');
        assert.equal(error.code, code);
        assert.deepEqual(changes, [], 'a failed write changes nothing, so nothing is announced');
        assert.deepEqual(await call('load-general-qa', {}).then(section => section.cards), [], 'no cards were written');
      }, { buildGeneralAnswers: async () => { throw thrown; } });
    }
  } },
  { name: 'General Q&A handlers: Cancel stops the run, leaves the old cards, and an unknown run is simply not there', async run() {
    let seenSignal = null; let filled = false; let started;
    const writerStarted = new Promise(resolve => { started = resolve; });
    await withGeneral(async ({ call, changes }) => {
      await call('add-general-qa-card', { card: card('Tell me about yourself.') });
      const running = call('generate-general-qa', generalArgs({ replace: true }));
      await writerStarted;
      assert.deepEqual(await call('cancel-general-qa', { runId: 'interview-general-other' }), { cancelled: false });
      assert.deepEqual(await call('cancel-general-qa', { runId: RUN }), { cancelled: true });
      assert.deepEqual(await running, { cancelled: true });
      assert(seenSignal.aborted && !filled && changes.length === 0, 'the writer was stopped and nothing was written');
      assert.deepEqual(await call('cancel-general-qa', { runId: RUN }), { cancelled: false }, 'a finished run is no longer there');
      assert.equal((await call('load-general-qa', {})).cards.length, 1, 'the old cards stay');
    }, {
      buildGeneralAnswers: ({ signal }) => new Promise((_resolve, reject) => { seenSignal = signal; started(); signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted'))); }),
      fillGeneral: async () => { filled = true; return { written: 0 }; },
    });
  } },
  { name: 'General Q&A handlers: Cancel after the cards were written ends the run but still tells the windows', async run() {
    let release; let reached;
    const optionalReached = new Promise(resolve => { reached = resolve; });
    await withGeneral(async ({ call, changes }) => {
      const running = call('generate-general-qa', generalArgs());
      await optionalReached;
      assert.deepEqual(await call('cancel-general-qa', { runId: RUN }), { cancelled: true });
      release();
      const reply = await running;
      assert(reply.cancelled === true && reply.written === 2 && reply.cards.length === 2, `a late cancel says the new cards were saved and carries them: ${JSON.stringify(reply)}`);
      assert.deepEqual(changes, [{ scope: 'foundation' }], 'the written cards are announced');
      assert.equal((await call('load-general-qa', {})).cards.length, 2);
    }, {
      buildGeneralAnswers: async () => generalBank(),
      fillApproaches: () => new Promise(resolve => { release = resolve; reached(); }),
    });
  } },
  { name: 'interview Q&A handlers: load-interview-qa validates the four keys strictly', async run() {
    await withHandlers(async ({ validators }) => {
      const validate = validators.get('load-interview-qa');
      validate(qaArgs()); validate(qaArgs({ snapshotId: SNAPSHOT, canonicalJobUrl: URL_A, bundleArtifactId: BUNDLE }));
      for (const bad of [{ nodeId: 'node-1' }, qaArgs({ extra: 1 }), qaArgs({ snapshotId: 'short' }), qaArgs({ canonicalJobUrl: 'https://jobs.example.test/x?utm_source=y#frag' }), qaArgs({ bundleArtifactId: 'nope' }), qaArgs({ nodeId: 'bad id!' })]) {
        assert.throws(() => validate(bad), TypeError, JSON.stringify(bad));
      }
      assert.throws(() => validators.get('add-interview-qa-topic')({ nodeId: 'node-1' }), TypeError);
      assert.throws(() => validators.get('add-interview-qa-topic')({ nodeId: 'node-1', text: 'x', extra: 1 }), TypeError);
      assert.throws(() => validators.get('delete-interview-qa-topic')({ nodeId: 'node-1', topicId: 'topic-xyz' }), TypeError);
      validators.get('delete-interview-qa-topic')({ nodeId: 'node-1', topicId: 'topic-0123456789ab' });
      validateInterviewPrepareArgs({ nodeId: 'node-1', snapshotId: SNAPSHOT, canonicalJobUrl: URL_A, bundleArtifactId: BUNDLE, manualAiRunId: 'interview-helper:prepare:1' });
      validateInterviewPrepareArgs({ nodeId: 'node-1', snapshotId: SNAPSHOT, canonicalJobUrl: URL_A, bundleArtifactId: BUNDLE, manualAiRunId: 'interview-helper:prepare:1', reuseExisting: true });
      assert.throws(() => validateInterviewPrepareArgs({ nodeId: 'node-1', snapshotId: SNAPSHOT, canonicalJobUrl: URL_A, bundleArtifactId: BUNDLE, manualAiRunId: 'interview-helper:prepare:1', reuseExisting: 1 }), TypeError);
    });
  } },
  { name: 'interview Q&A handlers: load-interview-qa returns cards and topics with practiced counts from the right buckets', async run() {
    await withHandlers(async ({ root, call, counts }) => {
      await call('add-interview-qa-topic', { nodeId: 'node-1', text: 'SQL tuning' });
      const topics = (await call('load-interview-qa', qaArgs())).company.topics;
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'company', card: card('Why Acme?') });
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'foundation', card: card('Tell me about yourself.') });
      const before = await call('load-interview-qa', qaArgs());
      const general = before.foundation.cards[0]; const own = before.company.cards[0];
      assert.deepEqual([general.practiced, own.practiced, before.company.topics[0].practiced], [0, 0, 0], 'never practised reads as zero');
      counts.set('general', { [general.id]: 3, [own.id]: 9 });
      counts.set('node-1', { [own.id]: 2, [topics[0].id]: 4, [general.id]: 7 });
      const after = await call('load-interview-qa', qaArgs());
      assert.equal(after.foundation.cards[0].practiced, 3, 'General cards count from the general bucket');
      assert.equal(after.company.cards[0].practiced, 2, 'company cards count from the store key bucket');
      assert.equal(after.company.topics[0].practiced, 4, 'topics count from the store key bucket');
      assert.equal(after.company.topics[0].text, 'SQL tuning');
    });
  } },
  { name: 'interview Q&A handlers: both keys bind the posting, node-2 shares the set, and the first bind moves its counts', async run() {
    await withHandlers(async ({ root, call, counts, adopted }) => {
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'company', card: card('Why Acme?') });
      const own = (await call('load-interview-qa', qaArgs())).company.cards[0];
      counts.set('node-1', { [own.id]: 5 });
      const keys = { snapshotId: SNAPSHOT, canonicalJobUrl: URL_A, bundleArtifactId: BUNDLE };
      const first = await call('load-interview-qa', qaArgs(keys));
      const postingKey = interviewQaPostingKey({ company: 'Acme', jobUrl: URL_A, title: 'Engineer' });
      assert.equal(await interviewQaStoreKey({ userDataPath: root, nodeId: 'node-1' }), `posting:${postingKey}`, 'the interview is now filed under its posting');
      assert.deepEqual(adopted, [['node-1', `posting:${postingKey}`]], 'the first bind hands the interview counts to the posting');
      assert.equal(first.company.cards[0].practiced, 5, 'the adopted counts show on the shared set');
      const second = await call('load-interview-qa', qaArgs({ ...keys, nodeId: 'node-2' }));
      assert.deepEqual(second.company.cards.map(item => item.question), ['Why Acme?'], 'a second interview for the posting shares the set');
      assert.equal(adopted.length, 1, 'a later node adopts no counts');
      assert.equal(second.company.cards[0].practiced, 5);
    }, { bundles: { [BUNDLE]: bundleFor('Acme') } });
  } },
  { name: 'interview Q&A handlers: only one of the two posting keys binds nothing', async run() {
    await withHandlers(async ({ root, call, warnings }) => {
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'company', card: card('Why Acme?') });
      await call('load-interview-qa', qaArgs({ canonicalJobUrl: URL_A }));
      await call('load-interview-qa', qaArgs({ bundleArtifactId: BUNDLE }));
      assert.equal(await interviewQaStoreKey({ userDataPath: root, nodeId: 'node-1' }), 'node-1');
      assert(Array.isArray(warnings));
    });
  } },
  { name: 'interview Q&A handlers: add and delete topic return the topic list with practiced counts', async run() {
    await withHandlers(async ({ call, counts }) => {
      const added = await call('add-interview-qa-topic', { nodeId: 'node-1', text: 'Kubernetes basics' });
      assert.deepEqual(added.topics.map(({ text, author, practiced }) => [text, author, practiced]), [['Kubernetes basics', 'user', 0]]);
      counts.set('node-1', { [added.topics[0].id]: 2 });
      const second = await call('add-interview-qa-topic', { nodeId: 'node-1', text: 'Terraform' });
      assert.deepEqual(second.topics.map(topic => [topic.text, topic.practiced]), [['Kubernetes basics', 2], ['Terraform', 0]]);
      await assert.rejects(call('add-interview-qa-topic', { nodeId: 'node-1', text: 'terraform' }), /already listed/u);
      const left = await call('delete-interview-qa-topic', { nodeId: 'node-1', topicId: added.topics[0].id });
      assert.deepEqual(left.topics.map(topic => topic.text), ['Terraform']);
      await assert.rejects(call('delete-interview-qa-topic', { nodeId: 'node-1', topicId: added.topics[0].id }), /no longer listed/u);
    });
  } },
  { name: 'interview Q&A handlers: clear all validates strictly and empties the cards of one scope or the topics', async run() {
    await withHandlers(async ({ root, call, validators }) => {
      validators.get('clear-interview-qa-cards')({ nodeId: 'node-1', scope: 'foundation' });
      validators.get('clear-interview-qa-topics')({ nodeId: 'node-1' });
      for (const bad of [{ nodeId: 'node-1' }, { nodeId: 'node-1', scope: 'topics' }, { nodeId: 'bad id!', scope: 'company' }, { nodeId: 'node-1', scope: 'company', extra: 1 }]) assert.throws(() => validators.get('clear-interview-qa-cards')(bad), TypeError, JSON.stringify(bad));
      for (const bad of [{}, { nodeId: 'bad id!' }, { nodeId: 'node-1', scope: 'company' }]) assert.throws(() => validators.get('clear-interview-qa-topics')(bad), TypeError, JSON.stringify(bad));
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'company', card: card('Why Acme?') });
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'foundation', card: card('Tell me about yourself.') });
      await call('add-interview-qa-topic', { nodeId: 'node-1', text: 'Terraform' });
      assert.deepEqual((await call('clear-interview-qa-cards', { nodeId: 'node-1', scope: 'foundation' })).cards, []);
      assert.deepEqual((await call('clear-interview-qa-topics', { nodeId: 'node-1' })).topics, []);
      const after = await call('load-interview-qa', qaArgs());
      assert.deepEqual([after.foundation.cards.length, after.company.cards.length, after.company.topics.length], [0, 1, 0]);
    });
  } },
  { name: 'interview Q&A handlers: a broken counts file reads as never practised', async run() {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-qa-handlers-broken-')));
    try {
      const handlers = new Map();
      registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, aiTransport: noAi, registerHandler: (channel, handler) => handlers.set(channel, handler),
        questionCounts: { counts: async () => { throw new Error('unreadable'); }, record: async () => {}, adopt: async () => false } });
      await addInterviewQaCard({ userDataPath: root, nodeId: 'node-1', scope: 'foundation', card: card('Tell me about yourself.') });
      const reply = await handlers.get('load-interview-qa')({}, qaArgs());
      assert.equal(reply.foundation.cards[0].practiced, 0);
      // The default store is the real question history file under the user data folder.
      const history = createQuestionHistory({ filePath: path.join(root, 'practice-question-history.json') });
      await history.record('general', ['g1']); await history.record('node-x', ['c1']);
      assert.equal(await history.adopt('node-x', 'posting:abc'), true);
      assert.deepEqual(await history.counts('posting:abc'), { c1: 1 });
      assert.equal(await history.adopt('node-x', 'posting:abc'), false, 'a key that already has counts keeps them');
      assert.equal(await history.adopt('missing', 'posting:def'), false);
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  } },
  { name: 'interview Q&A handlers: undo, redo and every other company reply keep the practiced counts of cards and topics', async run() {
    await withHandlers(async ({ call, counts }) => {
      const added = await call('add-interview-qa-card', { nodeId: 'node-1', scope: 'company', card: card('Why this role?') });
      const cardId = added.cards[0].id;
      const withTopic = await call('add-interview-qa-topic', { nodeId: 'node-1', text: 'Rate limiting' });
      const topicId = withTopic.topics[0].id;
      counts.set('node-1', { [cardId]: 2, [topicId]: 3 });
      const practiced = reply => [reply.cards.map(item => item.practiced), reply.topics.map(item => item.practiced)];
      const args = { nodeId: 'node-1', scope: 'company' };
      assert.deepEqual(practiced(await call('save-interview-qa-card', { ...args, card: { ...added.cards[0], answer: 'Edited.' } })), [[2], [3]], 'save');
      assert.deepEqual(practiced(await call('undo-interview-qa', args)), [[2], [3]], 'undo');
      assert.deepEqual(practiced(await call('redo-interview-qa', args)), [[2], [3]], 'redo');
      await call('clear-interview-qa-cards', args);
      assert.deepEqual(practiced(await call('undo-clear-interview-qa-cards', args)), [[2], [3]], 'undo clear');
      assert.deepEqual(practiced(await call('add-interview-qa-topic', { nodeId: 'node-1', text: 'Caching' })), [[2], [3, 0]], 'a topic reply keeps the card counts too');
      assert.deepEqual(practiced(await call('delete-interview-qa-card', { ...args, cardId })), [[], [3, 0]], 'delete');
    });
  } },
  { name: 'Q&A rewrite handlers: cancelling the task stops the AI call and leaves the answer as it was', async run() {
    const snapshot = { snapshotId: SNAPSHOT, profile: { roles: [], otherEvidence: [{ id: 'career-text-0001', kind: 'career-text', label: 'Work', text: 'I built release tooling.', evidenceSegmentIds: [] }] } };
    let onCall = null;
    const aiTransport = { ...noAi, withActivity: () => ({ callText: (prompt, options) => onCall(options), callRaw: noAi.callRaw }) };
    await withGeneral(async ({ call }) => {
      const added = await call('add-general-qa-card', { card: card('Tell me about yourself.') });
      const args = { cardId: added.cards[0].id, snapshotId: SNAPSHOT };
      const during = new AbortController();
      onCall = ({ signal }) => new Promise((resolve, reject) => {
        if (!signal) { reject(new Error('the AI call was given no signal')); return; }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        during.abort(new Error('Node deleted'));
      });
      await assert.rejects(() => call('rewrite-general-qa-answer', args, during.signal), /Node deleted/u);
      // Cancelled as the reply arrived: nothing is written.
      const late = new AbortController();
      onCall = async () => { late.abort(new Error('Node deleted')); return { answer: 'A wholly new answer about tools.' }; };
      await assert.rejects(() => call('rewrite-general-qa-answer', args, late.signal), /Node deleted/u);
      assert.equal((await call('load-general-qa', {})).cards[0].answer, 'A headline.');
    }, { aiTransport, loadCareer: async () => snapshot });
  } },
  { name: 'interview typed job: the default page reader is a plain fetch, then the Parallel reader, with no rendered-browser step', async run() {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-typed-reader-')));
    try {
      const handlers = new Map(); const composed = [];
      const typedJob = {
        composeReadPage: options => { composed.push(options); return async () => ({ ok: false }); },
        resolveTypedJob: async ({ readPage }) => { assert.equal(typeof readPage, 'function'); return { kind: 'generated', job: { title: 'Engineer', company: 'Acme', location: 'Remote' }, organization: 'Acme', listingText: 'A listing.', jobUrl: URL_A, notes: [] }; },
      };
      registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, aiTransport: noAi, typedJob, registerHandler: (channel, handler) => handlers.set(channel, handler),
        publishTypedBundle: async () => ({ bundle: { artifactId: BUNDLE }, jobUrl: URL_A }) });
      const reply = await handlers.get('resolve-interview-typed-job')({}, { nodeId: 'node-1', text: 'Engineer at Acme' });
      assert.equal(reply.kind, 'generated');
      assert.deepEqual(Object.keys(composed[0]).sort(), ['fetchPage', 'readerPage'], 'the plain fetch and the reader, and nothing else');
      assert.equal(typeof composed[0].fetchPage, 'function'); assert.equal(typeof composed[0].readerPage, 'function');
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  } },
];
