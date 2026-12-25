import assert from 'node:assert/strict';
import {
  CHECK_EVERY_MS, RETEST_AFTER_MS, RETRY_AFTER_MS, SMART_TURN_LIST_URL, TONE_LATEST_URL, TONE_RECORD_ID, ELEVEN_MODELS_URL,
  createModelUpgrades, isNewer, modelVersion, newerLiveModels, newerTranscriptModels, newerVoiceModels, newestSmartTurn, upgradingLiveTranscriber, upgradingTranscriber, upgradingVoiceFactory,
} from '../../electron/practiceCall/modelUpgrades.js';
import { SPOKEN_ANSWER, VOICE_LINES, createModelSelfTests, judgeTranscript, plainWords } from '../../electron/practiceCall/modelSelfTests.js';
import { MODEL_ID, createDialogueVoiceFactory } from '../../electron/practiceCall/eleven/dialogueVoice.js';
import { LIVE_SCRIBE_MODEL } from '../../electron/practiceCall/eleven/liveScribe.js';
import { SCRIBE_MODEL, SCRIBE_URL } from '../../electron/practiceCall/eleven/scribe.js';
import { registerAiModelNoticeHandlers } from '../../electron/interviewApp/aiModelNotices.js';

const KEY = 'sk-test-key';
const speech = (id, cost = 0.5, extra = {}) => ({ model_id: id, name: id.replace('eleven_', 'Eleven '), can_do_text_to_speech: true, requires_alpha_access: false, model_rates: { character_cost_multiplier: cost }, ...extra });
const answer = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const unknownModel = ids => answer({ detail: { message: `'scribe_newest' is not a valid model_id. Available models: ${ids.map(id => `'${id}'`).join(', ')}` } }, 400);

function world({ voices = [speech(MODEL_ID)], scribes = [SCRIBE_MODEL], lives = null, smartTurn = 'smart-turn-v3.2-gpu.onnx', tone = TONE_RECORD_ID, tests = {}, files = {}, busy = () => false, fail = {} } = {}) {
  const log = { tested: [], requests: [], changes: 0 };
  const clock = { now: 1_800_000_000_000 };
  const listing = { voices, scribes, smartTurn, tone };
  const make = () => createModelUpgrades({
    filePath: '/data/ai-models.json', readKey: async () => KEY, now: () => clock.now, isBusy: busy,
    fs: { readFileSync: name => { if (!(name in files)) throw new Error('missing'); return files[name]; } },
    write: async (name, data) => { files[name] = data; },
    onChange: () => { log.changes += 1; },
    fetch: async (url, options) => {
      log.requests.push({ url, headers: options?.headers });
      if (fail[url]) throw new Error('offline');
      if (url === ELEVEN_MODELS_URL) return answer(listing.voices);
      if (url === SCRIBE_URL) return unknownModel(listing.scribes);
      if (url === SMART_TURN_LIST_URL) return answer([{ id: 'pipecat-ai/smart-turn-v3', siblings: [{ rfilename: listing.smartTurn }] }]);
      if (url === TONE_LATEST_URL) return answer({ id: Number(listing.tone) });
      throw new Error(`unexpected ${url}`);
    },
    ...(lives ? { listLive: async ({ key }) => { assert.equal(key, KEY); return `Supported models: ${lives.map(id => `'${id}'`).join(', ')}.`; } } : {}),
    tests: Object.fromEntries(['voice', 'transcript', 'live'].map(part => [part, async options => { log.tested.push(options.id); return (tests[part] ?? (() => ({ ok: true })))(options); }])),
  });
  return { make, log, clock, files, listing };
}

export default [
  {
    name: 'model upgrades: only newer, general-purpose models are candidates, newest first',
    run() {
      assert.deepEqual(['eleven_v4_turbo', 'scribe_v3_5', 'smart-turn-v3.2-gpu.onnx', 'eleven_storytel'].map(modelVersion), [[4, 0], [3, 5], [3, 2], null]);
      assert.equal(isNewer('scribe_v10', 'scribe_v9'), true, 'versions compare as numbers');
      assert.equal(isNewer('eleven_v4', 'eleven_v4_turbo'), false, 'another variant of the same version is not an upgrade');
      const models = [speech('eleven_v4', 1), speech('eleven_v4_turbo'), speech('eleven_v5', 1), speech('eleven_v5_turbo'), speech('eleven_v6_turbo', 0.5, { requires_alpha_access: true }),
        speech('eleven_v7_turbo', 0.5, { can_do_text_to_speech: false }), speech('eleven_ttv_v9'), speech('eleven_multilingual_v9'), null];
      assert.deepEqual(newerVoiceModels(models, 'eleven_v4_turbo').map(item => [item.id, item.costsMore]), [['eleven_v5_turbo', false], ['eleven_v5', true]]);
      assert.deepEqual(newerTranscriptModels("no. Available models: 'scribe_v3', 'scribe_v4', 'scribe_v4_5', 'scribe_v5_medical', 'scribe_v9_experimental'", 'scribe_v3').map(item => [item.id, item.name]), [['scribe_v4_5', 'Scribe v4.5'], ['scribe_v4', 'Scribe v4']]);
      assert.equal(newestSmartTurn([{ id: 'pipecat-ai/smart-turn-v3', siblings: [{ rfilename: 'smart-turn-v3.0.onnx' }, { rfilename: 'smart-turn-v3.2-gpu.onnx' }] }, { id: 'pipecat-ai/smart-turn-v2' }]), 'v3.2');
      assert.equal(newestSmartTurn({ error: 'x' }), null);
    },
  },
  {
    name: 'model upgrades: a newer live transcription model is tested, used in calls, and dropped again when it fails there',
    async run() {
      assert.deepEqual(newerLiveModels("Supported models: 'scribe_v2_realtime', 'scribe_v3_live', 'scribe_v4_live', 'scribe_v5', 'scribe_v4_5_realtime'.", LIVE_SCRIBE_MODEL).map(item => [item.id, item.name]),
        [['scribe_v4_5_realtime', 'Scribe v4.5 Live'], ['scribe_v4_live', 'Scribe v4 Live']]);
      const { make, log } = world({ lives: ['scribe_v2_realtime', LIVE_SCRIBE_MODEL, 'scribe_v40_live'] });
      const upgrades = make();
      assert.equal(await upgrades.check(), true);
      assert.deepEqual(log.tested, ['scribe_v40_live']);
      let used;
      upgradingLiveTranscriber(options => { used = options; }, upgrades)({ path: 'a' });
      assert.equal(used.path, 'a'); assert.equal(used.modelId, 'scribe_v40_live');
      used.onModelFailed('scribe_v40_live', 'voice-protocol');
      assert.equal(upgrades.liveModel(), LIVE_SCRIBE_MODEL);
      assert.match(upgrades.notices()[0].title, /Stopped using Scribe v40 Live/u);
      assert.equal(world().make().liveModel(), LIVE_SCRIBE_MODEL);
    },
  },
  {
    name: 'model upgrades: nothing new means nothing is tested and the next check is a day later',
    async run() {
      const { make, log, clock } = world();
      const upgrades = make();
      assert.equal(upgrades.due(), true);
      assert.equal(await upgrades.check(), true);
      assert.deepEqual(log.tested, []);
      assert.deepEqual(upgrades.notices(), []);
      assert.equal(upgrades.due(), false);
      clock.now += CHECK_EVERY_MS;
      assert.equal(upgrades.due(), true);
      assert.match(log.requests.find(item => item.url === TONE_LATEST_URL).headers['User-Agent'], /./u, 'Zenodo refuses a client with no name');
      for (const request of log.requests.filter(item => !item.url.includes('elevenlabs'))) assert.equal(JSON.stringify(request).includes(KEY), false, 'the key goes to ElevenLabs only');
    },
  },
  {
    name: 'model upgrades: a newer model that passes is used, kept across restarts and announced once',
    async run() {
      const { make, log, files } = world({ voices: [speech(MODEL_ID), speech('eleven_v50_turbo')], scribes: [SCRIBE_MODEL, 'scribe_v40'] });
      const first = make();
      await first.check(); await first.settled();
      assert.deepEqual(log.tested, ['scribe_v40', 'eleven_v50_turbo'], 'transcription first: the voice test listens with it');
      assert.equal(first.voiceModel(), 'eleven_v50_turbo'); assert.equal(first.transcriptModel(), 'scribe_v40');
      assert.equal(files['/data/ai-models.json'].includes(KEY), false);
      const second = make();
      assert.equal(second.voiceModel(), 'eleven_v50_turbo');
      const handlers = new Map();
      registerAiModelNoticeHandlers({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guarded: handler => async (_event, ...args) => handler(...args), upgrades: second });
      const list = await handlers.get('interview-app:get-ai-model-notices')({});
      assert.deepEqual(list.map(item => item.title), ['Now using Scribe v40', 'Now using Eleven v50_turbo']);
      const left = await handlers.get('interview-app:dismiss-ai-model-notice')({}, { id: list[0].id });
      assert.deepEqual(left.map(item => item.id), [list[1].id]);
      for (const bad of [undefined, 'x', {}, { id: 1 }, { id: 'x', extra: 1 }]) await assert.rejects(handlers.get('interview-app:dismiss-ai-model-notice')({}, bad), TypeError);
      assert.equal(make().notices().length, 1, 'a dismissed notice stays dismissed');
    },
  },
  {
    name: 'model upgrades: a built-in model that has caught up replaces the saved choice, and a damaged file is ignored',
    run() {
      const saved = id => JSON.stringify({ version: 1, adopted: { voice: { id, name: 'x', at: 1 } } });
      assert.equal(world({ files: { '/data/ai-models.json': saved('eleven_v2_turbo') } }).make().voiceModel(), MODEL_ID);
      assert.equal(world({ files: { '/data/ai-models.json': saved('eleven_v50_turbo&x=1') } }).make().voiceModel(), MODEL_ID);
      assert.equal(world({ files: { '/data/ai-models.json': '{ not json' } }).make().voiceModel(), MODEL_ID);
    },
  },
  {
    name: 'model upgrades: a model that fails the test is not used and is tested again only after two weeks',
    async run() {
      let ok = false;
      const { make, log, clock } = world({ voices: [speech(MODEL_ID), speech('eleven_v50_turbo')], tests: { voice: () => (ok ? { ok } : { ok, reason: 'it reads delivery notes aloud' }) } });
      const upgrades = make();
      await upgrades.check();
      assert.equal(upgrades.voiceModel(), MODEL_ID);
      assert.match(upgrades.notices()[0].text, /it reads delivery notes aloud/u);
      clock.now += CHECK_EVERY_MS; ok = true;
      await upgrades.check();
      assert.equal(log.tested.length, 1, 'a failed model does not spend credit every day');
      clock.now += RETEST_AFTER_MS;
      await upgrades.check();
      assert.equal(upgrades.voiceModel(), 'eleven_v50_turbo');
      assert.deepEqual(upgrades.notices().map(item => item.title), ['Now using Eleven v50_turbo'], 'the old refusal goes');
    },
  },
  {
    name: 'model upgrades: trouble with the network or the account condemns no model and is tried again later',
    async run() {
      const { make, clock, files } = world({ voices: [speech(MODEL_ID), speech('eleven_v50_turbo')], tests: { voice: () => { throw Object.assign(new Error('out of credit'), { code: 'voice-quota' }); } } });
      const upgrades = make();
      assert.equal(await upgrades.check(), false); await upgrades.settled();
      assert.deepEqual(upgrades.notices(), []);
      assert.deepEqual(JSON.parse(files['/data/ai-models.json']).rejected, {});
      assert.equal(upgrades.due(), false);
      clock.now += RETRY_AFTER_MS;
      assert.equal(upgrades.due(), true);
    },
  },
  {
    name: 'model upgrades: one source being down does not stop the others',
    async run() {
      const { make } = world({ smartTurn: 'smart-turn-v90.1.onnx', fail: { [ELEVEN_MODELS_URL]: true, [SCRIBE_URL]: true } });
      const upgrades = make();
      assert.equal(await upgrades.check(), false);
      assert.deepEqual(upgrades.notices().map(item => item.title), ['Smart Turn v90.1 is out']);
    },
  },
  {
    name: 'model upgrades: nothing is checked during a call, and one that opens during a test keeps the model it has',
    async run() {
      let open = true;
      const held = world({ voices: [speech(MODEL_ID), speech('eleven_v50_turbo')], busy: () => open, tests: { voice: () => { open = true; return { ok: true }; } } });
      const upgrades = held.make();
      assert.equal(await upgrades.check(), false);
      assert.deepEqual(held.log.requests, []);
      open = false;
      assert.equal(await upgrades.check(), false);
      assert.equal(upgrades.voiceModel(), MODEL_ID);
    },
  },
  {
    name: 'model upgrades: a dearer model is announced, not taken',
    async run() {
      const { make, log } = world({ voices: [speech(MODEL_ID), speech('eleven_v50', 1)] });
      const upgrades = make();
      await upgrades.check();
      assert.deepEqual(log.tested, []);
      assert.match(upgrades.notices()[0].title, /costs more/u);
    },
  },
  {
    name: 'model upgrades: the on-device models are only announced',
    async run() {
      const { make, log, listing } = world({ smartTurn: 'smart-turn-v90.onnx', tone: '99999999' });
      const upgrades = make();
      await upgrades.check();
      assert.deepEqual(log.tested, []);
      assert.deepEqual(upgrades.notices().map(item => item.title), ['Smart Turn v90.0 is out', 'A newer tone-of-voice model is out']);
      listing.smartTurn = 'smart-turn-v3.2-gpu.onnx'; listing.tone = TONE_RECORD_ID;
      await upgrades.check();
      assert.deepEqual(upgrades.notices(), []);
    },
  },
  {
    name: 'model upgrades: a spoken line whose new model fails is finished by the built-in one, and the app goes back to it',
    async run() {
      const { make } = world({ voices: [speech(MODEL_ID), speech('eleven_v50_turbo')] });
      const upgrades = make();
      await upgrades.check();
      const sockets = [];
      class Socket {
        constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
        send(text) { this.sent.push(JSON.parse(text)); }
        close() {}
      }
      const factory = upgradingVoiceFactory(createDialogueVoiceFactory, upgrades)({ key: KEY, voiceId: 'v1', WebSocket: Socket });
      const line = factory.open({ utteranceId: 'a' });
      const heard = []; const errors = [];
      line.onAudio(chunk => heard.push(chunk.length)); line.onError(error => errors.push(error));
      line.sendText('Hello there.');
      const done = line.finish();
      const listen = (socket, name, event) => socket[`on${name}`]?.(event);
      assert.match(sockets[0].url, /eleven_v50_turbo/u);
      listen(sockets[0], 'open', {});
      listen(sockets[0], 'message', { data: JSON.stringify({ error: 'model_error', message: 'The model could not be run' }) });
      assert.equal(sockets.length, 2);
      assert.match(sockets[1].url, new RegExp(MODEL_ID, 'u'));
      assert.equal(upgrades.voiceModel(), 'eleven_v50_turbo', 'not blamed until the built-in model has spoken');
      listen(sockets[1], 'open', {});
      assert.ok(sockets[1].sent.some(frame => frame.inputs?.[0]?.text.startsWith('Hello there.')), 'the whole line is sent again');
      listen(sockets[1], 'message', { data: JSON.stringify({ audio: Buffer.alloc(480).toString('base64') }) });
      listen(sockets[1], 'message', { data: JSON.stringify({ is_final: true }) });
      await done;
      assert.deepEqual([heard, errors], [[480], []]);
      assert.equal(upgrades.voiceModel(), MODEL_ID);
      assert.match(upgrades.notices()[0].title, /^Stopped using/u);
      factory.open({ utteranceId: 'b' });
      assert.match(sockets[2].url, new RegExp(MODEL_ID, 'u'), 'the next line of the same call uses the built-in model');
    },
  },
  {
    name: 'model upgrades: a lost connection is not blamed on the model the first time',
    async run() {
      const { make } = world({ voices: [speech(MODEL_ID), speech('eleven_v50_turbo')] });
      const upgrades = make();
      await upgrades.check();
      upgrades.reportFailure('voice', 'eleven_v50_turbo', 'voice-network');
      assert.equal(upgrades.voiceModel(), 'eleven_v50_turbo');
      upgrades.reportFailure('voice', 'eleven_v50_turbo', 'voice-network');
      assert.equal(upgrades.voiceModel(), MODEL_ID);
    },
  },
  {
    name: 'model upgrades: a call transcript falls back to the built-in model, except for account trouble',
    async run() {
      const { make } = world({ scribes: [SCRIBE_MODEL, 'scribe_v40'] });
      const upgrades = make();
      await upgrades.check();
      const used = [];
      let error = Object.assign(new Error('no credit'), { code: 'voice-quota' });
      const transcribe = upgradingTranscriber(async ({ modelId }) => {
        used.push(modelId);
        if (modelId !== SCRIBE_MODEL) { if (error) throw error; return { words: [] }; }
        return { words: [{ text: 'hello' }] };
      }, upgrades);
      await assert.rejects(transcribe({ path: 'a' }), /no credit/u);
      assert.deepEqual(used, ['scribe_v40']); assert.equal(upgrades.transcriptModel(), 'scribe_v40');
      error = null;
      assert.equal((await transcribe({ path: 'a' })).words.length, 1);
      assert.equal(upgrades.transcriptModel(), SCRIBE_MODEL);
      await transcribe({ path: 'a' });
      assert.deepEqual(used, ['scribe_v40', 'scribe_v40', SCRIBE_MODEL, SCRIBE_MODEL]);
    },
  },
  {
    name: 'model self-test: a transcript has to keep fillers, false starts, words and times',
    run() {
      const words = (drop = () => false, timing = word => word) => {
        let at = 0;
        return SPOKEN_ANSWER.split(/(\[\[.*?\]\])/u).flatMap(part => {
          if (part.startsWith('[[')) { at += 2500; return []; }
          return part.split(/\s+/u).filter(Boolean).map(text => { const word = { text, type: 'word', startMs: at, endMs: at + 200 }; at += 250; return timing(word); });
        }).filter((word, index) => !drop(word.text, index));
      };
      assert.deepEqual(judgeTranscript(words()), { ok: true });
      assert.match(judgeTranscript(words(text => /^u[mh],$/u.test(text))).reason, /um/u);
      let dropped = false;
      assert.match(judgeTranscript(words(text => text === 'I,' && !dropped && (dropped = true))).reason, /false start/u);
      assert.match(judgeTranscript(words(undefined, word => ({ ...word, startMs: undefined }))).reason, /word times/u);
      assert.match(judgeTranscript(words(undefined, word => ({ ...word, startMs: 0, endMs: 0 }))).reason, /pause/u);
      assert.match(judgeTranscript([]).reason, /no words/u);
    },
  },
  {
    name: 'model self-test: a live model has to hear the answer in time; a lost connection or a refused key is no verdict',
    async run() {
      const answerWords = (lateMs = 0) => {
        let at = -lateMs;
        return SPOKEN_ANSWER.split(/(\[\[.*?\]\])/u).flatMap(part => {
          if (part.startsWith('[[')) { at += 2500; return []; }
          return part.split(/\s+/u).filter(Boolean).map(text => { at += 250; return { text, type: 'word', startMs: at - 250, endMs: at }; });
        });
      };
      const run = async (play, id = 'scribe_v50_live') => {
        let stops = 0;
        const tests = createModelSelfTests({
          fs: { mkdtemp: async () => '/tmp/x', rm: async () => {}, readFile: async () => Buffer.concat([Buffer.from('data0000'), Buffer.alloc(320)]) },
          execFile: (_file, _args, _options, done) => done(null), liveTailMs: 20,
          liveTranscriber: options => { assert.equal(options.modelId, id); assert.equal(options.fallbackModelId, id, 'the test never falls back'); return { start: () => play(options), stop: () => { stops += 1; } }; },
        });
        try { return await tests.live({ id, key: KEY }); } finally { assert.equal(stops, 1); }
      };
      assert.deepEqual(await run(options => options.onWords(answerWords())), { ok: true });
      assert.match((await run(options => options.onWords(answerWords(60_000)))).reason, /too slow/u);
      assert.match((await run(() => {})).reason, /no words/u);
      assert.match((await run(options => options.onEvent({ type: 'error', cause: 'voice-protocol' }))).reason, /refused/u);
      await assert.rejects(run(options => options.onNote('live-transcript-lost')), error => error.code === 'voice-network');
      await assert.rejects(run(options => options.onEvent({ type: 'error', cause: 'voice-auth' })), error => error.code === 'voice-auth');
    },
  },
  {
    name: 'model self-test: a voice has to speak the words, not the delivery notes, in time and with word times',
    async run() {
      const judge = async ({ wait = 200, timed = true, hear = text => text.replace(/\[[^\]]*\]/gu, ''), refuse = null, refuseAll = false } = {}) => {
        const clock = { now: 0 };
        const said = [];
        const tests = createModelSelfTests({
          now: () => clock.now,
          fs: { mkdtemp: async () => '/tmp/x', rm: async () => {}, writeFile: async () => {} },
          fetch: async () => answer({ voices: [{ voice_id: 'mine', category: 'cloned' }, { voice_id: 'stock', category: 'premade' }] }),
          voiceFactory: ({ voiceId, modelId }) => ({ open: () => {
            assert.equal(voiceId, 'stock');
            let audio; let words; let text = '';
            return {
              sampleRate: 24000, onAudio: fn => { audio = fn; }, onWords: fn => { words = fn; }, sendText: value => { text += value; },
              finish: async () => {
                if (refuse && (modelId || refuseAll)) throw Object.assign(new Error('no'), { code: refuse });
                said.push(text); clock.now += wait; audio(Buffer.alloc(24000 * 2 * 4));
                if (timed) words(plainWords(text.replace(/\[[^\]]*\]/gu, '')).map((word, index) => ({ word, startMs: index * 200, endMs: index * 200 + 150 })));
                return { ok: true };
              },
            };
          } }),
          transcribe: async ({ modelId }) => { assert.equal(modelId, 'scribe_v3'); return { text: hear(said.at(-1)) }; },
        });
        return tests.voice({ id: 'eleven_v50_turbo', key: KEY, transcriptModel: 'scribe_v3' });
      };
      assert.deepEqual(await judge(), { ok: true });
      assert.match((await judge({ hear: text => text })).reason, /aloud/u);
      assert.match((await judge({ hear: () => 'something else' })).reason, /words it is given/u);
      assert.match((await judge({ wait: 900 })).reason, /too slow/u);
      assert.match((await judge({ timed: false })).reason, /word times/u);
      assert.match((await judge({ refuse: 'voice-protocol' })).reason, /refused/u);
      assert.match((await judge({ refuse: 'voice-network' })).reason, /live voice connection/u, 'the current model still answers');
      await assert.rejects(judge({ refuse: 'voice-network', refuseAll: true }), 'the network itself is down: no verdict');
      await assert.rejects(judge({ refuse: 'voice-quota' }));
      assert.equal(VOICE_LINES.every(line => line.tags.every(tag => line.text.includes(`[${tag}]`))), true);
    },
  },
];
