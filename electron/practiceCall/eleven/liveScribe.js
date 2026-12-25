/**
 * The live transcript of the candidate during a call (ElevenLabs Scribe, live model).
 *
 * The audio is read from the recording the audio helper is writing (candidate.wav), so what is heard is exactly what is
 * recorded: muted time is silence, a line in the candidate's AI voice is in it, and a position in the file is a time on
 * the helper's clock. It also means a lost connection loses no words: the next one starts again from the first words
 * that were not settled yet, and catches up faster than speech.
 *
 * Events, on the helper's clock: { type: 'transcript', text, segmentId, final, startMs, endMs }. A result that is not
 * final replaces the one before it with the same segmentId; an empty one takes a guess back. A connection that cannot
 * be had ends with one { type: 'error', code: 'recognition-failed', cause }.
 */
import { openGrowingWav } from '../audio/wavReader.js';
import { redact, voiceError } from './voiceErrors.js';

export const LIVE_SCRIBE_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
export const LIVE_SCRIBE_MODEL = 'scribe_v3_live';

const RATE = 16000;
const TICK_MS = 100;
const CHUNK_FRAMES = RATE / 10;
const MAX_CHUNKS_PER_TICK = 8; // catching up after a reconnect: measured 2026-12-25 at eight times speech, no words lost
const SETTLE_SILENCE_S = '0.5'; // a pause this long settles the words before it
const CAUGHT_UP_MS = 5000; // after sending has caught up, the service has by then answered for the backlog too
const KEEPALIVE_MS = 3000; // the service answers at least this often, so a dead connection is noticed
const SILENT_LINK_MS = 10_000;
const CONNECT_TIMEOUT_MS = 6000;
const RETRY_MS = Object.freeze([0, 500, 1000, 2000, 4000]);
const NOTICE_AFTER_MS = 2500;
const GIVE_UP_AFTER_MS = 30_000;
const LEAD_IN_MS = 300; // sent before the first word when starting again, so that it is not cut
const FIRST_GUESS_MS = 250; // the least speech behind a first guess
// A first guess on less speech than this is held back while they are still talking: it is often made up ("Mm-hmm." for "Priya").
const SURE_GUESS_MS = 600;
const GUESS_LAG_MS = 450; // about how long after a word is said a guess has it
const SAME_START_MS = 400; // a settled start this near the guessed one is the same: it stays, so nothing kept by time moves
const CONTEXT_CHARS = 50;
const RUNS_KEPT = 64;
const MODEL_FAULTS = 3;
const NOT_RETRIED = Object.freeze({ auth_error: 'voice-auth', unaccepted_terms: 'voice-auth', quota_exceeded: 'voice-quota' });

const wordsOf = text => text.split(/\s+/u).filter(Boolean);
const framesOf = ms => Math.max(0, Math.round((ms * RATE) / 1000));
const msOf = frames => (frames * 1000) / RATE;

function parse(data) {
  try {
    const value = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

export function liveScribeUrl(modelId = LIVE_SCRIBE_MODEL, base = LIVE_SCRIBE_URL) {
  const query = new URLSearchParams({
    model_id: modelId, audio_format: 'pcm_16000', language_code: 'en', commit_strategy: 'vad',
    vad_silence_threshold_secs: SETTLE_SILENCE_S, include_timestamps: 'true', keepalive_interval_ms: String(KEEPALIVE_MS),
  });
  return `${base}?${query}`;
}

/** The live models the service offers, as its refusal of an unknown one lists them. No audio is sent. */
export function listLiveModels({ key, WebSocket = globalThis.WebSocket, url = LIVE_SCRIBE_URL, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(liveScribeUrl('scribe_newest', url), { headers: { 'xi-api-key': key } });
    let timer = null;
    const end = (settle, value) => { clearTimeout(timer); try { socket.close(); } catch { /* already closed */ } settle(value); };
    const failed = () => end(reject, voiceError('voice-network', 'the live transcription models could not be listed'));
    timer = setTimeout(failed, timeoutMs);
    socket.onmessage = event => { const text = String(parse(event.data)?.error ?? ''); if (/supported models:/iu.test(text)) end(resolve, text); };
    socket.onerror = failed;
    socket.onclose = failed;
  });
}

/**
 * @param {object} options
 * @param {string} options.key API key; never echoed
 * @param {string} options.path the recording being written
 * @param {Function} options.onEvent
 * @param {Function} [options.onConnection] told false when the connection has been gone a while, true once it is back
 * @param {Function} [options.onNote] diagnostics (name, fields), never any words
 * @param {Function} [options.onWords] the timed words of every settled result
 * @param {string} [options.modelId] another live model than the built-in one, with `fallbackModelId` behind it
 */
export function createLiveTranscriber({
  key, path, onEvent, onConnection = () => {}, onNote = () => {}, onWords = () => {}, onModelFailed = () => {},
  modelId = LIVE_SCRIBE_MODEL, fallbackModelId = LIVE_SCRIBE_MODEL, url = LIVE_SCRIBE_URL,
  WebSocket = globalThis.WebSocket, openWav = openGrowingWav,
  clock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle) },
} = {}) {
  if (!key) throw voiceError('voice-auth', 'no ElevenLabs API key');
  if (typeof WebSocket !== 'function') throw voiceError('voice-network', 'no WebSocket implementation available');

  let model = modelId;
  let wav = null;
  let phase = 'new'; // new | running | stopped
  let tickTimer = null;
  let retryTimer = null;
  let link = null; // { socket, ready, baseMs, sentFrame, openedAt, heardAt, first }
  let attempts = 0; // connections opened since the last one that heard something
  let faults = 0; // connections that opened and failed without hearing anything, in a row
  let downSince = null; // when the connection was lost, until the next one is up
  let failingSince = null; // when connections began to fail, until one of them hears something again
  let toldDown = false;
  let idle = false; // the service hung up on a long silence: the next speech opens a new connection
  let runs = []; // stretches of voice activity { startMs, endMs | null }, from the helper
  let settledMs = 0; // everything up to here is settled
  let settledText = '';
  let count = 0;
  // The words not settled yet { id, startMs, text, parts }. The service settles by pauses, so one result can hold their own
  // words and an AI-voice line; it is divided at the `cuts`, and `parts` are the pieces reported of it so far.
  let segment = null;
  let held = null; // a first guess held back
  let cuts = []; // { atMs, words }: where a line began or ended, and how many words of the guess came before it (null: not known yet)
  let lineEnded = false; // an AI-voice line ended and nothing has been settled since
  let untimed = null; // a settled text still waiting for its word times

  const say = (fn, ...args) => { try { fn(...args); } catch { /* a listener must not stop the transcript */ } };
  const writtenFrames = () => framesOf(wav.writtenMs());
  const sentMs = () => (link?.ready ? msOf(link.sentFrame) : settledMs);
  const openRuns = () => runs.filter(run => (run.endMs ?? Infinity) > settledMs);

  /** Where the unsettled words began: the voice activity they follow, or shortly before now when there was none. */
  function guessStart() {
    const latest = sentMs() - FIRST_GUESS_MS;
    const candidates = openRuns().map(run => Math.max(run.startMs, settledMs));
    const start = candidates.filter(ms => ms <= latest).at(-1) ?? candidates[0] ?? latest - LEAD_IN_MS;
    return Math.round(Math.max(settledMs, Math.min(start, sentMs())));
  }
  function guessEnd(startMs) {
    const last = runs.at(-1);
    return Math.round(Math.max(startMs, last && last.endMs !== null && last.endMs > startMs ? Math.min(last.endMs, sentMs()) : sentMs()));
  }

  /** Report the pieces of a result. A piece reported before that is no longer there is taken back. */
  function report(id, pieces, before, final) {
    before.slice(pieces.length).forEach((piece, index) => {
      if (piece.text) say(onEvent, { type: 'transcript', text: '', segmentId: partId(id, pieces.length + index), final: false, startMs: piece.startMs, endMs: piece.startMs });
    });
    pieces.forEach((piece, index) => {
      const was = before[index];
      if (!piece.text && !was?.text) return;
      if (!final && was && was.text === piece.text) return;
      say(onEvent, { type: 'transcript', text: piece.text, segmentId: partId(id, index), final: final && piece.text !== '', startMs: piece.startMs, endMs: Math.max(piece.startMs, piece.endMs) });
    });
  }
  const partId = (id, index) => (index ? `${id}.${index}` : id);
  const cutsAfter = startMs => cuts.filter(cut => cut.atMs > startMs);

  function guess(text) {
    const said = text.trim();
    if (!segment) {
      held = null;
      if (!said) return;
      const startMs = guessStart();
      const run = runs.at(-1);
      if (run && run.endMs === null && sentMs() - startMs < SURE_GUESS_MS) { held = said; return; }
      segment = { id: `s${count += 1}`, startMs, text: '', parts: [] };
    }
    if (said === segment.text) return; // a keepalive repeats the latest guess
    segment.text = said;
    const words = wordsOf(said);
    const pieces = [];
    let startMs = segment.startMs;
    let from = 0;
    for (const cut of cutsAfter(segment.startMs)) {
      // Guesses have no times: the words heard by the time a cut could be heard are the ones before it.
      if (cut.words === null || sentMs() <= cut.atMs + GUESS_LAG_MS) { cut.words = words.length; }
      const to = Math.max(from, Math.min(cut.words, words.length));
      if (to >= words.length) break;
      pieces.push({ text: words.slice(from, to).join(' '), startMs, endMs: cut.atMs });
      startMs = Math.round(cut.atMs);
      from = to;
    }
    pieces.push({ text: words.slice(from).join(' '), startMs, endMs: guessEnd(startMs) });
    const before = segment.parts;
    segment.parts = pieces;
    report(segment.id, pieces, before, false);
  }

  function settle(text, words) {
    const said = text.trim();
    const baseMs = link.baseMs;
    const timed = (Array.isArray(words) ? words : []).filter(word => (word?.type ?? 'word') === 'word' && Number.isFinite(word.start) && Number.isFinite(word.end))
      .map(word => ({ text: String(word.text ?? '').trim(), startMs: Math.round(baseMs + word.start * 1000), endMs: Math.round(baseMs + word.end * 1000), type: 'word' }));
    const was = segment;
    const before = was?.parts ?? [];
    segment = null;
    held = null;
    if (!said) {
      report(was?.id, [], before, true);
      // Nothing was said so far. Speech that has just begun is still to be heard, so it stays unsettled.
      // Nor does it say anything about a backlog still being worked through: what was sent is then ahead of what was heard.
      if (link.caughtUpAt === null || clock.now() - link.caughtUpAt < CAUGHT_UP_MS) return;
      const speaking = runs.at(-1);
      settledMs = Math.max(settledMs, Math.min(sentMs(), speaking && speaking.endMs === null ? speaking.startMs : sentMs() - LEAD_IN_MS));
      return;
    }
    const firstMs = was?.startMs ?? guessStart();
    let pieces;
    if (timed.length) {
      const groups = [[]];
      const left = cutsAfter(Math.min(firstMs, timed[0].startMs));
      for (const word of timed) {
        while (left.length && (word.startMs + word.endMs) / 2 >= left[0].atMs) { left.shift(); if (groups.at(-1).length) groups.push([]); }
        groups.at(-1).push(word);
      }
      pieces = groups.map((group, index) => {
        const heardMs = Math.max(group[0].startMs, settledMs);
        const guessedMs = before[index]?.startMs ?? (index ? heardMs : firstMs);
        const startMs = Math.abs(heardMs - guessedMs) > SAME_START_MS ? heardMs : guessedMs;
        return { text: groups.length === 1 ? said : group.map(word => word.text).join(' '), startMs, endMs: group.at(-1).endMs };
      });
    } else pieces = [{ text: said, startMs: firstMs, endMs: guessEnd(firstMs) }];
    settledMs = Math.max(settledMs, pieces.at(-1).endMs);
    settledText = said;
    lineEnded = false;
    runs = runs.filter(run => run.endMs === null || run.endMs > settledMs);
    cuts = cuts.filter(cut => cut.atMs > settledMs);
    if (timed.length) say(onWords, timed);
    report(was?.id ?? `s${count += 1}`, pieces, before, true);
  }
  function settleUntimed() {
    if (untimed === null) return;
    const text = untimed;
    untimed = null;
    settle(text, null);
  }

  function dropLink() {
    const old = link;
    link = null;
    if (!old) return;
    clock.clearTimeout(old.timer);
    try { old.socket.close(); } catch { /* already closed */ }
  }
  function giveUp(cause) {
    if (phase !== 'running') return;
    onNoteSafe('live-transcript-failed', { cause });
    stop();
    say(onEvent, { type: 'error', code: 'recognition-failed', cause });
  }
  const onNoteSafe = (name, fields) => say(onNote, name, fields);

  /** The connection is gone: open another, sooner or later. The words it had not settled are sent again. */
  function lost(why, detail = '') {
    if (phase !== 'running') return;
    // Settled words whose times did not come any more: the guess stands, and they are sent and settled again.
    untimed = null;
    if (link?.ready) faults += 1;
    held = null;
    dropLink();
    downSince ??= clock.now();
    failingSince ??= clock.now();
    const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)];
    attempts += 1;
    // A newer model that connects and then keeps failing (an outage never gets that far): the built-in one takes over.
    if (model !== fallbackModelId && faults >= MODEL_FAULTS) { const failedModel = model; model = fallbackModelId; say(onModelFailed, failedModel, 'voice-network'); }
    onNoteSafe('live-transcript-lost', { why, ...(detail ? { detail: redact(detail, key).slice(0, 300) } : {}), retryMs: wait });
    clock.clearTimeout(retryTimer);
    retryTimer = clock.setTimeout(() => { retryTimer = null; connect(); }, wait);
  }

  function resumeMs() {
    // The service settles after a longer pause than the voice activity ends on, so unsettled words can go back further
    // than the start of the guess. A run that only just outlasts the settled words is theirs.
    const run = openRuns().find(item => (item.endMs ?? Infinity) > settledMs + LEAD_IN_MS);
    const from = Math.min(segment?.startMs ?? Infinity, run?.startMs ?? Infinity, msOf(writtenFrames()));
    return Math.max(settledMs, from - LEAD_IN_MS);
  }

  function connect(fromMs = resumeMs()) {
    if (phase !== 'running') return;
    dropLink();
    idle = false;
    const baseFrame = Math.min(framesOf(fromMs), writtenFrames());
    let socket;
    try { socket = new WebSocket(liveScribeUrl(model, url), { headers: { 'xi-api-key': key } }); } catch (error) { lost('open', error?.message); return; }
    const mine = { socket, ready: false, baseMs: msOf(baseFrame), sentFrame: baseFrame, openedAt: clock.now(), heardAt: clock.now(), first: true, caughtUpAt: null, timer: null };
    link = mine;
    mine.timer = clock.setTimeout(() => { if (link === mine && !mine.ready) lost('connect-timeout'); }, CONNECT_TIMEOUT_MS);
    let problem = '';
    socket.onmessage = event => { if (link === mine) receive(mine, parse(event?.data)); };
    socket.onerror = event => { problem = String(event?.message || event?.error?.message || ''); };
    socket.onclose = event => { if (link === mine) lost('closed', `${event?.code ?? ''} ${event?.reason || problem}`.trim()); };
  }

  /** The service is hearing the call: a connection alone is not enough, it can be taken and then fail. */
  function heard() {
    attempts = 0;
    faults = 0;
    failingSince = null;
    if (toldDown) { toldDown = false; say(onConnection, true); }
  }

  function receive(mine, message) {
    if (!message) return;
    mine.heardAt = clock.now();
    switch (message.message_type) {
      case 'session_started':
        mine.ready = true;
        clock.clearTimeout(mine.timer);
        onNoteSafe('live-transcript-connected', { model, ms: Math.round(clock.now() - mine.openedAt), fromMs: Math.round(mine.baseMs) });
        downSince = null;
        return;
      case 'partial_transcript':
        heard();
        settleUntimed();
        guess(String(message.text ?? ''));
        return;
      case 'committed_transcript':
        heard();
        settleUntimed();
        untimed = String(message.text ?? '');
        return;
      case 'committed_transcript_with_timestamps':
        untimed = null;
        settle(String(message.text ?? ''), message.words);
        return;
      default: refused(String(message.message_type ?? ''), String(message.error ?? message.message ?? ''));
    }
  }

  function refused(type, detail) {
    if (!type || type === 'commit_throttled') { if (type) onNoteSafe('live-transcript-note', { type }); return; }
    if (Object.hasOwn(NOT_RETRIED, type)) { giveUp(NOT_RETRIED[type]); return; }
    if (type === 'invalid_request') {
      if (model === fallbackModelId) { onNoteSafe('live-transcript-refused', { detail: redact(detail, key).slice(0, 300) }); giveUp('voice-protocol'); return; }
      const failedModel = model;
      model = fallbackModelId;
      say(onModelFailed, failedModel, 'voice-protocol');
      lost('model-refused', detail);
      return;
    }
    if (type === 'insufficient_audio_activity' && !segment && runs.at(-1)?.endMs !== null) {
      onNoteSafe('live-transcript-idle', {});
      settleUntimed();
      failingSince = null;
      settledMs = Math.max(settledMs, sentMs() - LEAD_IN_MS);
      dropLink();
      idle = true;
      return;
    }
    // Every other message comes before the service hangs up (busy, a time limit, a fault of its own).
    lost(type, detail);
  }

  function sendAudio() {
    const until = writtenFrames();
    if (link.caughtUpAt === null && until - link.sentFrame <= 2 * CHUNK_FRAMES) link.caughtUpAt = clock.now();
    for (let sent = 0; sent < MAX_CHUNKS_PER_TICK && link?.ready && link.sentFrame < until; sent += 1) {
      const pcm = wav.readPcm(link.sentFrame, CHUNK_FRAMES);
      if (!pcm.length) return;
      const mine = link;
      try {
        mine.socket.send(JSON.stringify({
          message_type: 'input_audio_chunk', audio_base_64: pcm.toString('base64'), commit: false, sample_rate: RATE,
          ...(mine.first && settledText ? { previous_text: settledText.slice(-CONTEXT_CHARS) } : {}),
        }));
      } catch (error) { lost('send', error?.message); return; }
      mine.first = false;
      mine.sentFrame += pcm.length / 2;
    }
  }

  function tick() {
    if (phase !== 'running') return;
    tickTimer = clock.setTimeout(tick, TICK_MS);
    const now = clock.now();
    try {
      if (link?.ready) {
        sendAudio();
        if (link?.ready && now - link.heardAt > SILENT_LINK_MS) lost('silent');
      }
    } catch (error) { onNoteSafe('live-transcript-read', { detail: String(error?.code || error?.name || 'error') }); giveUp('recording'); return; }
    if (failingSince !== null && now - failingSince >= GIVE_UP_AFTER_MS) { giveUp('voice-network'); return; }
    if (downSince === null) return;
    if (!toldDown && now - downSince >= NOTICE_AFTER_MS) { toldDown = true; say(onConnection, false); }
    if (now - downSince >= GIVE_UP_AFTER_MS) giveUp('voice-network');
  }

  /** What is said after `atMs` is someone else's than what was said before it. */
  function cutAt(atMs) {
    if (atMs <= settledMs || cuts.some(cut => cut.atMs === atMs)) return;
    cuts.push({ atMs, words: segment ? wordsOf(segment.text).length : null });
    cuts.sort((a, b) => a.atMs - b.atMs);
    if (cuts.length > RUNS_KEPT) cuts.shift();
  }

  function helperEvent(event) {
    if (phase === 'stopped' || !Number.isFinite(event?.atMs)) return;
    if (event.type === 'vad') {
      const last = runs.at(-1);
      if (event.speaking) {
        if (last && last.endMs === null) return;
        // Their own words right after an AI-voice line: apart from it, or one text would be taken for both.
        if (lineEnded && phase === 'running') { lineEnded = false; cutAt(event.atMs); }
        runs.push({ startMs: event.atMs, endMs: null });
        if (runs.length > RUNS_KEPT) runs.shift();
        if (idle) connect();
      } else if (last && last.endMs === null) {
        last.endMs = Math.max(last.startMs, event.atMs);
        if (held && link?.ready) guess(held); // a short answer: there is no more of it to wait for
      }
      return;
    }
    if (event.type !== 'inject' || phase !== 'running') return;
    if (event.state === 'started') { lineEnded = false; cutAt(event.atMs); }
    else if (event.state === 'finished' || event.state === 'cancelled') lineEnded = true;
  }

  /** Listen from here on, or from `fromMs` of the recording. */
  function start({ fromMs } = {}) {
    if (phase !== 'new') return;
    phase = 'running';
    try { wav = openWav(path); } catch (error) { onNoteSafe('live-transcript-read', { detail: String(error?.code || error?.name || 'error') }); giveUp('recording'); return; }
    settledMs = Number.isFinite(fromMs) ? Math.max(0, fromMs) : wav.writtenMs();
    downSince = clock.now();
    connect(settledMs);
    tick();
  }

  function stop() {
    if (phase === 'stopped') return;
    phase = 'stopped';
    clock.clearTimeout(tickTimer);
    clock.clearTimeout(retryTimer);
    dropLink();
    try { wav?.close(); } catch { /* already closed */ }
  }

  return Object.freeze({ start, stop, helperEvent });
}
