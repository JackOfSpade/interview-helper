import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCallStore } from '../../electron/practiceCall/callStore.js';
import { createExampleAnswers, transcriptForExample } from '../../electron/practiceCall/exampleAnswer.js';
import { createReplayHandler } from '../../electron/practiceCall/replayProtocol.js';

const cases = [];
const test = (name, run) => cases.push({ name: `practice call example answer: ${name}`, run });
export default cases;

const START = { nodeId: 'node-1', snapshotId: 'snap-1', bundleArtifactId: 'bundle-1' };
const TRANSCRIPT = [
  { speaker: 'interviewer', text: 'Hello.' },
  { speaker: 'candidate', text: 'Hi.' },
  { speaker: 'interviewer', text: 'Tell me about a launch.' },
  { speaker: 'interviewer', text: 'And how big was it?' },
  { speaker: 'candidate', text: 'Big.' },
  { speaker: 'interviewer', text: 'Thanks.' },
];

async function setup({ record = {}, draftText = async () => 'x', voice, voices = true, key = 'k' } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'example-answer-'));
  const store = createCallStore({ rootDir: path.join(tmp, 'calls') });
  await store.writeRecord('call-1', { startedAt: 1, transcript: TRANSCRIPT, screens: [], ...record });
  const drafts = [];
  const loads = [];
  const events = [];
  const resolvers = {
    draftAnswer: async request => { drafts.push(request); return `Answer ${drafts.length}`; },
    readKey: async () => key,
    subscriptionTier: async () => 'paid',
    loadCareerDocuments: async () => 'Career text.',
    loadListing: async () => 'Listing text.',
  };
  const host = {
    deps: { draftText, candidateVoices: voices },
    store, userDataPath: tmp, clock: { now: () => 5 },
    resolve: async name => resolvers[name],
    dbg: (name, data) => events.push({ name, data }), warn: () => {},
    target: () => ({ callId: 'call-1', replay: true, busy: false }),
    loadParts: async args => { loads.push(args); return { rawBrief: { inputs: {} }, brief: { company: 'Acme' }, candidateName: 'Sam', application: { resume: 'R', coverLetter: '' }, pool: [{ question: 'Q?', answer: 'A.' }] }; },
    buildVoice: async () => voice,
  };
  if (voice === undefined) host.buildVoice = async () => null;
  return { tmp, store, drafts, loads, events, service: createExampleAnswers(host), host };
}

const withStart = { startArgs: START, candidateVoiceIds: { female: { voiceId: 'v', name: 'Ada' } } };

test('off without draftText', async () => {
  const { host } = await setup({ record: withStart });
  host.deps.draftText = undefined;
  assert.deepEqual(await createExampleAnswers(host).exampleAnswer(0), { error: 'Example answers are not available.' });
});

test('refused for an index that is not an interviewer entry', async () => {
  const { service, drafts } = await setup({ record: withStart });
  for (const index of [1, 99, -1, 1.5, '2']) assert.equal((await service.exampleAnswer(index)).error, 'That is not a question to answer.');
  assert.equal(drafts.length, 0);
});

test('transcript is cut before the next candidate entry and carries the wand context', async () => {
  assert.deepEqual(transcriptForExample(TRANSCRIPT, 2).map(item => item.text), ['Hello.', 'Hi.', 'Tell me about a launch.', 'And how big was it?']);
  const { service, drafts, loads } = await setup({ record: withStart });
  const { example } = await service.exampleAnswer(2);
  assert.equal(example.text, 'Answer 1');
  assert.deepEqual(loads, [START]);
  const [request] = drafts;
  assert.equal(request.transcript.length, 4);
  assert.equal(request.transcript.at(-1).text, 'And how big was it?');
  assert.equal(request.careerText, 'Career text.');
  assert.equal(request.listingText, 'Listing text.');
  assert.equal(request.brief.company, 'Acme');
  assert.equal(request.candidateName, 'Sam');
  assert.deepEqual(request.pool, [{ question: 'Q?', answer: 'A.' }]);
});

test('a repeat reads the stored example; fresh replaces it', async () => {
  const { service, drafts, store } = await setup({ record: withStart });
  const first = await service.exampleAnswer(2);
  const again = await service.exampleAnswer(2);
  assert.equal(again.example.text, first.example.text);
  assert.equal(again.example.createdAt, first.example.createdAt);
  assert.equal(drafts.length, 1, 'no second AI call');
  assert.equal((await store.readExamples('call-1'))['2'].text, 'Answer 1');
  const fresh = await service.exampleAnswer(2, { fresh: true });
  assert.equal(fresh.example.text, 'Answer 2');
  assert.equal((await store.readExamples('call-1'))['2'].text, 'Answer 2');
});

test('the voice path writes a WAV with the voice sample rate and the collected PCM', async () => {
  const pcm = [Buffer.from([1, 0, 2, 0]), Buffer.from([3, 0])];
  const voice = { open: ({ text }) => ({ sampleRate: 22050, onAudio: listener => { for (const chunk of pcm) listener(chunk); }, done: Promise.resolve(text) }) };
  const { service, store } = await setup({ record: withStart, voice });
  const { example } = await service.exampleAnswer(2);
  assert.equal(example.audioUrl, 'practice-call://call-1/examples/example-2.wav');
  const bytes = await readFile(await store.examplePath('call-1', 'example-2.wav'));
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(24), 22050);
  assert.equal(bytes.readUInt32LE(40), 6);
  assert.deepEqual(bytes.subarray(44), Buffer.concat(pcm));
  assert.equal((await store.readExamples('call-1'))['2'].audioUrl, example.audioUrl);
});

test('a voice failure keeps the text with audioUrl null and voiceError', async () => {
  const voice = { open: () => ({ sampleRate: 22050, onAudio() {}, done: Promise.reject(new Error('boom')) }) };
  const { service } = await setup({ record: withStart, voice });
  const { example } = await service.exampleAnswer(2);
  assert.equal(example.text, 'Answer 1');
  assert.equal(example.audioUrl, null);
  assert.equal(example.voiceError, 'The answer could not be spoken.');
});

test('a call without startArgs falls back to the debug log start event, else says it needs a newer call', async () => {
  const old = await setup({ record: {} });
  assert.equal((await old.service.exampleAnswer(2)).error, 'Example answers need a call made after this update.');
  const logged = await setup({ record: {} });
  await writeFile(path.join(logged.tmp, 'calls', 'call-1', 'debug.jsonl'), `${JSON.stringify({ event: 'start', data: { args: START } })}\n`);
  assert.equal((await logged.service.exampleAnswer(2)).example.text, 'Answer 1');
  assert.deepEqual(logged.loads, [START]);
});

test('one request at a time', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service, host } = await setup({ record: withStart });
  const original = host.loadParts;
  host.loadParts = async args => { await gate; return original(args); };
  const slow = createExampleAnswers(host);
  const first = slow.exampleAnswer(2);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await slow.exampleAnswer(2)).error, 'An example answer is already being written.');
  release();
  assert.equal((await first).example.text, 'Answer 1');
  assert(service);
});

test('the protocol serves only valid example names', async () => {
  const { store, tmp } = await setup({ record: withStart });
  await mkdir(path.join(tmp, 'calls', 'call-1', 'examples'), { recursive: true });
  await writeFile(path.join(tmp, 'calls', 'call-1', 'examples', 'example-3.wav'), Buffer.from('RIFFdata'));
  await writeFile(path.join(tmp, 'calls', 'call-1', 'examples', 'other.wav'), Buffer.from('nope'));
  assert.equal(await store.examplePath('call-1', 'example-3.wav'), path.join(tmp, 'calls', 'call-1', 'examples', 'example-3.wav'));
  for (const bad of ['other.wav', 'example-3.mp3', 'example-123456.wav', '../call.json', 'example-3.wav/x']) assert.equal(await store.examplePath('call-1', bad), null);
  const handle = createReplayHandler({ store });
  const ok = await handle(new Request('practice-call://call-1/examples/example-3.wav'));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'audio/wav');
  assert.equal(await ok.text(), 'RIFFdata');
  assert.equal((await handle(new Request('practice-call://call-1/examples/other.wav'))).status, 404);
  assert.equal((await handle(new Request('practice-call://call-1/examples/example-9.wav'))).status, 404);
});
