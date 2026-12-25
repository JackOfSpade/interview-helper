import assert from 'node:assert/strict';
import { LIVE_SCRIBE_MODEL, createLiveTranscriber, listLiveModels, liveScribeUrl } from '../../electron/practiceCall/eleven/liveScribe.js';

const KEY = 'sk-test-live-key';

// A service stand-in, a clock moved by hand and a recording that grows with it.
function world({ options = {}, refuse = false } = {}) {
  const sockets = []; const events = []; const notes = []; const connection = []; const words = [];
  let now = 0; let seq = 0; let timers = [];
  const state = { refuse };
  class Socket {
    constructor(url, init) { this.url = url; this.init = init; this.sent = []; this.closed = false; sockets.push(this); }
    send(text) { assert(!this.closed, 'nothing is sent on a closed connection'); this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; }
    say(type, fields = {}) { this.onmessage?.({ data: JSON.stringify({ message_type: type, ...fields }) }); }
    drop(code = 1006) { this.onclose?.({ code, reason: '' }); }
    partial(text) { this.say('partial_transcript', { text }); }
    // `list`: [text, start s, end s] from the start of this connection's audio.
    commit(text, list) {
      this.say('committed_transcript', { text });
      this.say('committed_transcript_with_timestamps', { text, words: list ? list.map(([word, start, end]) => ({ text: word, start, end, type: 'word' })) : null });
    }
    get sentMs() { return this.sent.reduce((sum, item) => sum + Buffer.from(item.audio_base_64, 'base64').length / 32, 0); }
  }
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => { seq += 1; timers.push({ id: seq, at: now + ms, fn }); return seq; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
  };
  const wav = { closed: false, writtenMs: () => now, close() { wav.closed = true; }, readPcm: (start, count) => Buffer.alloc(Math.max(0, Math.min(count, now * 16 - start)) * 2) };
  const live = createLiveTranscriber({
    key: KEY, path: '/synthetic/candidate.wav', WebSocket: Socket, clock, openWav: () => wav,
    onEvent: event => events.push(event), onNote: (name, fields) => notes.push({ name, ...fields }), onConnection: up => connection.push(up), onWords: list => words.push(...list),
    ...options,
  });
  function to(ms) {
    for (;;) {
      const next = timers.filter(timer => timer.at <= ms).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      timers = timers.filter(timer => timer !== next);
      now = Math.max(now, next.at);
      next.fn();
      if (state.refuse) for (const socket of sockets) if (!socket.closed) socket.drop();
    }
    now = ms;
  }
  /** Silence: the service still answers now and then. */
  const quietTo = ms => { while (now < ms) { to(Math.min(ms, now + 3000)); sockets.at(-1).partial(''); } };
  const vad = (speaking, atMs) => live.helperEvent({ type: 'vad', speaking, atMs });
  const begin = (fromMs = 0) => { to(fromMs); live.start({ fromMs }); sockets[0].say('session_started'); };
  return { live, sockets, events, notes, connection, words, wav, to, quietTo, vad, begin, state, timers: () => timers, last: () => sockets.at(-1) };
}
const finals = events => events.filter(event => event.final).map(({ text, segmentId, startMs, endMs }) => ({ text, segmentId, startMs, endMs }));

export default [
  {
    name: 'live transcript: audio goes out from the answer on, and guesses and the settled words share one segment on the recording clock',
    run() {
      const w = world();
      w.begin(4000);
      const { url, init } = w.sockets[0];
      assert.equal(new URL(url).searchParams.get('model_id'), LIVE_SCRIBE_MODEL);
      assert(!url.includes(KEY) && init.headers['xi-api-key'] === KEY, 'the key is a header, never part of the address');
      w.to(5000); w.vad(true, 5000); w.to(6000);
      assert.equal(w.sockets[0].sentMs, 2000, 'nothing from before the answer is sent');
      w.last().partial('I worked');
      w.last().partial('I worked'); // the service repeats itself
      w.to(7000); w.vad(false, 6900); w.last().partial('I worked with Priya');
      w.to(7500); w.last().commit('I worked with Priya.', [['I', 1.02, 1.1], ['worked', 1.2, 1.6], ['with', 1.7, 1.9], ['Priya.', 2, 2.8]]);
      assert.deepEqual(w.events, [
        { type: 'transcript', text: 'I worked', segmentId: 's1', final: false, startMs: 5000, endMs: 6000 },
        { type: 'transcript', text: 'I worked with Priya', segmentId: 's1', final: false, startMs: 5000, endMs: 6900 },
        { type: 'transcript', text: 'I worked with Priya.', segmentId: 's1', final: true, startMs: 5000, endMs: 6800 },
      ]);
      assert.deepEqual(w.words[0], { text: 'I', startMs: 5020, endMs: 5100, type: 'word' });
      w.live.stop(); w.live.stop();
      assert(w.wav.closed && w.last().closed && !w.timers().length, 'nothing is left running');
      w.last().partial('late'); w.vad(true, 9000);
      assert.equal(w.events.length, 3);
    },
  },
  {
    name: 'live transcript: a first guess on a moment of sound waits for more, unless they have already stopped',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.vad(true, 1000); w.to(1400);
      w.last().partial('Mm-hmm.');
      assert.equal(w.events.length, 0);
      w.to(1700); w.last().partial('Priya');
      assert.deepEqual(w.events.map(event => event.text), ['Priya']);
      const short = world();
      short.begin(); short.to(1000); short.vad(true, 1000); short.to(1400); short.last().partial('Sure.');
      short.to(1500); short.vad(false, 1450);
      assert.deepEqual(short.events.map(event => event.text), ['Sure.'], 'a one-word answer comes out as it ends');
    },
  },
  {
    name: 'live transcript: empty results say nothing, and take back a guess that came to nothing',
    run() {
      const w = world();
      w.begin(); w.quietTo(36000);
      w.last().partial(''); w.last().commit('', null);
      assert.equal(w.events.length, 0);
      w.last().partial('Bye.');
      w.last().commit('', null);
      assert.deepEqual(w.events.map(({ text, final, segmentId }) => [text, final, segmentId]), [['Bye.', false, 's1'], ['', false, 's1']]);
      w.vad(true, 36500); w.to(37500); w.last().partial('So here is'); w.last().commit('So here is it.', [['So', 36.6, 36.8], ['it.', 37, 37.3]]);
      assert.deepEqual(finals(w.events), [{ text: 'So here is it.', segmentId: 's2', startMs: 36500, endMs: 37300 }]);
    },
  },
  {
    name: 'live transcript: settled text without its word times still counts',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.vad(true, 1000); w.to(2500); w.vad(false, 2300); w.last().partial('Yes it did');
      w.last().say('committed_transcript', { text: 'Yes, it did.' });
      w.last().partial('And');
      assert.deepEqual(finals(w.events), [{ text: 'Yes, it did.', segmentId: 's1', startMs: 1000, endMs: 2300 }]);
    },
  },
  {
    name: 'live transcript: their own words and a line in the AI voice are kept apart, in guesses and once settled',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.vad(true, 1000); w.to(3000);
      w.last().partial('My own words');
      w.live.helperEvent({ type: 'inject', state: 'started', utteranceId: 'a', positionMs: 0, atMs: 3000 });
      w.to(4500); w.last().partial('My own words then the line');
      w.live.helperEvent({ type: 'inject', state: 'finished', utteranceId: 'a', positionMs: 1500, atMs: 4500 });
      const guesses = w.events.filter(event => !event.final);
      assert.deepEqual(guesses.at(-1), { type: 'transcript', text: 'then the line', segmentId: 's1.1', final: false, startMs: 3000, endMs: 4500 });
      w.vad(false, 4500); w.to(5200);
      w.last().commit('My own words, then the line.', [['My', 1.1, 1.3], ['own', 1.4, 1.6], ['words,', 1.8, 2.6], ['then', 3.1, 3.3], ['the', 3.4, 3.5], ['line.', 3.6, 4.4]]);
      assert.deepEqual(finals(w.events), [
        { text: 'My own words,', segmentId: 's1', startMs: 1000, endMs: 2600 },
        { text: 'then the line.', segmentId: 's1.1', startMs: 3000, endMs: 4400 },
      ]);
    },
  },
  {
    name: 'live transcript: a dropped connection starts again from the first unsettled word and replaces the guess',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.vad(true, 1000); w.to(3000); w.vad(false, 2800);
      w.last().commit('First part.', [['First', 1.1, 1.5], ['part.', 1.6, 2.7]]);
      w.vad(true, 3500); w.to(6000); w.last().partial('The second');
      w.last().drop();
      w.to(6000);
      assert.equal(w.sockets.length, 2);
      w.to(8000); // two more seconds are said while it reconnects
      w.last().say('session_started');
      w.to(8900);
      assert.equal(w.last().sent[0].previous_text, 'First part.');
      assert.equal(w.last().sentMs, 8900 - 3200, 'from just before the open words, and caught up');
      assert(w.last().sent.slice(1).every(item => !('previous_text' in item)));
      w.last().commit('The second part.', [['The', 0.4, 0.6], ['second', 0.7, 1.2], ['part.', 4, 5]]);
      assert.deepEqual(finals(w.events).at(-1), { text: 'The second part.', segmentId: 's2', startMs: 3500, endMs: 8200 });
      assert.deepEqual(w.connection, [], 'a short drop is not worth a word');
    },
  },
  {
    name: 'live transcript: a long outage is told, comes back by itself, and ends the call only after half a minute',
    run() {
      const w = world();
      w.begin(); w.to(1000);
      w.state.refuse = true; w.last().drop();
      w.to(8000);
      assert.deepEqual(w.connection, [false]);
      w.state.refuse = false; w.to(12600);
      w.last().say('session_started');
      assert.deepEqual(w.connection, [false], 'connected is not yet heard');
      w.last().partial('');
      assert.deepEqual(w.connection, [false, true]);
      w.state.refuse = true; w.last().drop();
      w.to(12600 + 29000);
      assert(!w.events.length);
      w.to(12600 + 31000);
      assert.deepEqual(w.events, [{ type: 'error', code: 'recognition-failed', cause: 'voice-network' }]);
      assert(!w.timers().length && w.wav.closed);
    },
  },
  {
    name: 'live transcript: after a drop, unsettled words from before a short pause are sent again too',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.vad(true, 1000); w.to(4200); w.vad(false, 4000); w.to(4300); w.vad(true, 4300);
      w.to(5000); w.last().partial('I led the migration and then'); // the first guess, late
      w.last().drop(); w.to(5000); w.last().say('session_started'); w.to(6000);
      assert.equal(w.last().sentMs, 6000 - 700);
    },
  },
  {
    name: 'live transcript: a drop between a settled text and its word times loses nothing and says nothing twice',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.vad(true, 1000); w.to(2500); w.vad(false, 2300); w.last().partial('First sentence');
      w.to(3000); w.vad(true, 3000); w.to(3200);
      w.last().say('committed_transcript', { text: 'First sentence.' });
      w.last().drop(); w.to(3200);
      assert.equal(finals(w.events).length, 0);
      w.last().say('session_started'); w.to(4000);
      assert.equal(w.last().sentMs, 4000 - 700);
      w.last().commit('First sentence.', [['First', 0.35, 0.8], ['sentence.', 0.9, 1.5]]);
      assert.deepEqual(finals(w.events), [{ text: 'First sentence.', segmentId: 's1', startMs: 1000, endMs: 2200 }]);
    },
  },
  {
    name: 'live transcript: an empty result while catching up settles nothing that is still on its way',
    run() {
      const w = world();
      w.begin(); w.to(1000); w.state.refuse = true; w.last().drop();
      w.to(2000); w.vad(true, 2000); w.to(5000); w.vad(false, 5000); w.to(8000);
      w.state.refuse = false; w.to(12600);
      w.last().say('session_started'); w.to(14000);
      w.last().commit('', null);
      const first = w.last();
      const baseMs = 1700;
      first.drop(); w.to(14000);
      w.last().say('session_started'); w.to(17000);
      assert.equal(w.last().sentMs, 17000 - baseMs, 'the speech is sent again');
      w.last().commit('Here it is.', [['Here', 0.35, 0.8], ['it', 1, 1.2], ['is.', 1.3, 3.2]]);
      assert.deepEqual(finals(w.events), [{ text: 'Here it is.', segmentId: 's1', startMs: 2000, endMs: 4900 }]);
    },
  },
  {
    name: 'live transcript: connections that open and then fail every time count as no connection',
    run() {
      const w = world();
      w.begin();
      for (let at = 500; at < 45000 && !w.events.length; at += 500) {
        w.to(at);
        if (!w.last().closed) { w.last().say('session_started'); w.last().say('transcriber_error'); }
      }
      assert.deepEqual(w.events, [{ type: 'error', code: 'recognition-failed', cause: 'voice-network' }]);
      assert.deepEqual(w.connection, [false], 'one notice, no flicker');
    },
  },
  {
    name: 'live transcript: a connection that has gone quiet is replaced',
    run() {
      const w = world();
      w.begin(); w.to(9000); w.last().partial(''); w.to(18000);
      assert.equal(w.sockets.length, 1);
      w.to(19500);
      assert.equal(w.sockets.length, 2);
      assert.equal(w.notes.at(-1).why, 'silent');
    },
  },
  {
    name: 'live transcript: a refused key, terms or credit end it at once; other refusals are tried again',
    run() {
      for (const [type, cause] of [['auth_error', 'voice-auth'], ['unaccepted_terms', 'voice-auth'], ['quota_exceeded', 'voice-quota'], ['invalid_request', 'voice-protocol']]) {
        const w = world();
        w.begin(); w.last().say(type, { error: `no ${KEY}` });
        assert.deepEqual(w.events, [{ type: 'error', code: 'recognition-failed', cause }], type);
        assert(!JSON.stringify(w.notes).includes(KEY), 'the key is never logged');
      }
      for (const type of ['rate_limited', 'session_time_limit_exceeded', 'transcriber_error', 'something_new']) {
        const w = world();
        w.begin(); w.to(1000); w.last().say(type, { error: 'x' }); w.to(1100);
        assert.equal(w.sockets.length, 2, type); assert.equal(w.events.length, 0, type);
      }
      const w = world(); w.begin(); w.last().say('commit_throttled'); w.to(500);
      assert.equal(w.sockets.length, 1);
    },
  },
  {
    name: 'live transcript: hung up on for a long silence, it connects again when they next speak',
    run() {
      const w = world();
      w.begin(); w.quietTo(60000);
      w.last().say('insufficient_audio_activity'); w.to(70000);
      assert.equal(w.sockets.length, 1);
      w.vad(true, 70000); w.to(70100);
      assert.equal(w.sockets.length, 2);
      w.last().say('session_started'); w.to(71000);
      assert.equal(w.last().sentMs, 71000 - 69700, 'the first word is not cut');
      assert.deepEqual(w.connection, []);
    },
  },
  {
    name: 'live transcript: a newer model that is refused or keeps failing gives way to the built-in one; an outage does not count',
    run() {
      const modelOf = socket => new URL(socket.url).searchParams.get('model_id');
      const failed = [];
      const options = { modelId: 'scribe_v9_live', onModelFailed: (id, code) => failed.push([id, code]) };
      const refused = world({ options });
      refused.begin(); refused.last().say('invalid_request', { error: 'x' }); refused.to(100);
      assert.equal(modelOf(refused.last()), LIVE_SCRIBE_MODEL);
      const faulty = world({ options });
      faulty.begin();
      for (const at of [1000, 3000, 6000]) { faulty.to(at); faulty.last().say('transcriber_error'); faulty.to(at + 1500); faulty.last().say('session_started'); }
      assert.equal(modelOf(faulty.last()), LIVE_SCRIBE_MODEL);
      assert.deepEqual(failed, [['scribe_v9_live', 'voice-protocol'], ['scribe_v9_live', 'voice-network']]);
      const outage = world({ options });
      outage.begin(); outage.state.refuse = true; outage.last().drop(); outage.to(20000);
      assert(outage.sockets.length > 4); assert.equal(modelOf(outage.last()), 'scribe_v9_live'); assert.equal(failed.length, 2);
    },
  },
  {
    name: 'live transcript: without a key it cannot be made, and the models on offer are read from a refusal',
    async run() {
      assert.throws(() => createLiveTranscriber({ path: 'x' }), error => error.code === 'voice-auth');
      assert.match(liveScribeUrl(), /^wss:\/\/api\.elevenlabs\.io\//u);
      class Listing { constructor() { queueMicrotask(() => this.onmessage({ data: JSON.stringify({ message_type: 'invalid_request', error: "Supported models: 'scribe_v3_live'." }) })); } close() {} }
      assert.match(await listLiveModels({ key: KEY, WebSocket: Listing }), /scribe_v3_live/u);
      class Broken { constructor() { queueMicrotask(() => this.onerror({})); } close() {} }
      await assert.rejects(listLiveModels({ key: KEY, WebSocket: Broken }), error => error.code === 'voice-network');
    },
  },
];
