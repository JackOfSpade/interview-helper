// The short tests a new ElevenLabs model has to pass before the app uses it (modelUpgrades.js).
// They check what a practice call depends on and what a new model could change without any error:
// delivery tags spoken aloud, missing word times, a slow start, fillers or false starts tidied away.
// The lines are fixed and made up: nothing of the person's is sent.
import { execFile as nodeExecFile } from 'node:child_process';
import { promises as nodeFs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDialogueVoiceFactory, pcmDurationMs } from './eleven/dialogueVoice.js';
import { createLiveTranscriber } from './eleven/liveScribe.js';
import { transcribeVerbatim } from './eleven/scribe.js';

const VOICES_URL = 'https://api.elevenlabs.io/v1/voices';
// A reply that starts later than this is heard as a pause. v4 Turbo took 0.2 s on 2026-12-21, plain v4 (not made for live use) 0.64 s.
const MAX_FIRST_AUDIO_MS = 600;
const LINE_TIMEOUT_MS = 30_000;
// A live transcript has to settle an answer soon after its last word. v3 Live took 0.7 to 0.9 s on 2026-12-25.
const MAX_SETTLE_MS = 2000;
const LIVE_TAIL_MS = 3000;
const withTimeout = signal => AbortSignal.any([AbortSignal.timeout(LINE_TIMEOUT_MS), ...(signal ? [signal] : [])]);
const WORDS_KEPT = 0.9;

export const VOICE_LINES = Object.freeze([
  { text: '[warmly] Thanks for joining us today. Shall we begin with your last project?', tags: ['warmly'] },
  { text: '[thoughtful] That makes sense. [curious] What would you change if you built it again?', tags: ['thoughtful', 'curious'] },
  { text: '[laughs] Fair enough. Tell me how the team decided which problem to solve first.', tags: ['laughs'] },
]);
const PAUSE = '[[slnc 2500]]'; // the macOS speech command for 2.5 s of silence
export const SPOKEN_ANSWER = `So, um, the hardest part was, uh, the database. I, I did not know who owned it. We started by, um, we made a list of every service first. ${PAUSE} After that, uh, we moved them slowly and, um, nothing broke.`;

const FILLER = /^(?:u+m+|u+h+|e+r+m*|h+m+)$/u;
export const plainWords = text => (String(text ?? '').toLowerCase().replace(/’/gu, "'").match(/[\p{L}\p{N}']+/gu) ?? []);
const spokenOnly = text => plainWords(String(text).replace(/\[\[?[^\]]*\]?\]/gu, ' '));

/** How many of `expected` appear in `heard` in the same order. */
function wordsInOrder(expected, heard) {
  let row = new Array(heard.length + 1).fill(0);
  for (const word of expected) {
    const next = [0];
    for (let index = 0; index < heard.length; index += 1) next.push(word === heard[index] ? row[index] + 1 : Math.max(row[index + 1], next[index]));
    row = next;
  }
  return row[heard.length];
}

/** 16-bit mono PCM as a WAV file. */
function wavOf(pcm, sampleRate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const failed = reason => ({ ok: false, reason });
// The account's or the network's trouble says nothing about the model, so it is thrown: the test runs again later.
const notTheModel = error => error?.code === 'voice-auth' || error?.code === 'voice-quota' || error?.code === 'voice-network';

export function judgeTranscript(words) {
  const list = (Array.isArray(words) ? words : []).filter(word => word?.type === 'word');
  if (!list.length) return failed('it returned no words');
  if (list.some((word, index) => !Number.isFinite(word.startMs) || !Number.isFinite(word.endMs) || word.endMs < word.startMs || (index > 0 && word.startMs < list[index - 1].startMs))) return failed('its word times are missing or out of order');
  const heard = list.flatMap(word => plainWords(word.text));
  const expected = spokenOnly(SPOKEN_ANSWER);
  const fillers = values => values.filter(word => FILLER.test(word)).length;
  if (fillers(heard) < fillers(expected)) return failed(`it left out "um" and "uh" (kept ${fillers(heard)} of ${fillers(expected)})`);
  const joined = ` ${heard.filter(word => !FILLER.test(word)).join(' ')} `;
  if (!joined.includes(' i i did ') || !joined.includes(' we started by we made ')) return failed('it tidied away a repeated word or a false start');
  const plain = expected.filter(word => !FILLER.test(word));
  if (wordsInOrder(plain, heard) < plain.length * WORDS_KEPT) return failed('it got too many words wrong');
  if (!list.some((word, index) => index > 0 && word.startMs - list[index - 1].endMs > 1500)) return failed('its word times miss a long pause');
  return { ok: true };
}

export function createModelSelfTests({
  fetch = globalThis.fetch, execFile = nodeExecFile, fs = nodeFs, tmpdir = os.tmpdir, now = Date.now,
  voiceFactory = createDialogueVoiceFactory, transcribe = transcribeVerbatim, liveTranscriber = createLiveTranscriber, liveTailMs = LIVE_TAIL_MS,
} = {}) {
  const run = (file, args) => new Promise((resolve, reject) => { execFile(file, args, { timeout: 30_000 }, error => (error ? reject(error) : resolve())); });
  async function withFolder(work) {
    const folder = await fs.mkdtemp(path.join(tmpdir(), 'ih-model-test-'));
    try { return await work(folder); } finally { await fs.rm(folder, { recursive: true, force: true }).catch(() => {}); }
  }

  async function speakAnswer(folder) {
    const file = path.join(folder, 'answer.wav');
    const args = ['-r', '175', '-o', file, '--data-format=LEI16@16000', SPOKEN_ANSWER];
    // A fixed English voice; the Mac's own default when it is not installed.
    await run('/usr/bin/say', ['-v', 'Samantha', ...args]).catch(() => run('/usr/bin/say', args));
    return file;
  }

  /** The same answer, heard as it is spoken: right words, and soon enough for a conversation. */
  async function live({ id, key, signal }) {
    return withFolder(async folder => {
      const file = await fs.readFile(await speakAnswer(folder));
      const pcm = file.subarray(file.indexOf('data') + 8);
      const lengthMs = pcm.length / 32;
      const words = []; let slowestMs = 0; let startedAt = 0; let dropped = false;
      const elapsed = () => Math.min(lengthMs + liveTailMs, Date.now() - startedAt);
      const failure = await new Promise((resolve, reject) => {
        const finish = (settle, value) => { clearTimeout(timer); signal?.removeEventListener('abort', aborted); transcriber.stop(); settle(value); };
        const stopped = () => Object.assign(new Error('the live transcription test was stopped'), { code: 'voice-network' });
        const aborted = () => finish(reject, stopped());
        const transcriber = liveTranscriber({
          key, path: file, modelId: id, fallbackModelId: id,
          // The recording as a call writes it: at the pace of speech, then silence.
          openWav: () => ({
            writtenMs: elapsed, close() {},
            readPcm(startFrame, count) {
              const frames = Math.max(0, Math.min(count, Math.floor(elapsed() * 16) - startFrame));
              const part = pcm.subarray(startFrame * 2, (startFrame + frames) * 2);
              return Buffer.concat([part, Buffer.alloc(frames * 2 - part.length)]);
            },
          }),
          onNote: name => { if (name === 'live-transcript-lost') dropped = true; },
          onWords: list => { words.push(...list); slowestMs = Math.max(slowestMs, Date.now() - startedAt - list.at(-1).endMs); },
          onEvent: event => {
            if (event.type !== 'error') return;
            if (event.cause === 'voice-protocol') finish(resolve, failed('it refused the live connection'));
            else finish(reject, Object.assign(new Error('the live connection could not be used'), { code: event.cause }));
          },
        });
        const timer = setTimeout(() => finish(resolve, null), lengthMs + liveTailMs);
        if (signal?.aborted) { aborted(); return; }
        signal?.addEventListener('abort', aborted);
        startedAt = Date.now();
        transcriber.start({ fromMs: 0 });
      });
      if (failure) return failure;
      const judged = judgeTranscript(words);
      const verdict = judged.ok && slowestMs > MAX_SETTLE_MS ? failed(`it is too slow for a live call (${(slowestMs / 1000).toFixed(1)} s after the last word)`) : judged;
      // A connection lost on the way says nothing about the model.
      if (!verdict.ok && dropped) throw Object.assign(new Error('the live connection was lost during the test'), { code: 'voice-network' });
      return verdict;
    });
  }

  async function transcript({ id, key, signal }) {
    return withFolder(async folder => {
      const file = await speakAnswer(folder);
      let result;
      try { result = await transcribe({ path: file, key, fetch, modelId: id, signal }); } catch (error) {
        if (notTheModel(error)) throw error;
        return failed('it refused the recording');
      }
      return judgeTranscript(result.words);
    });
  }

  async function speak({ id, key, voiceId, text, signal }) {
    const started = now();
    const stream = voiceFactory({ key, voiceId, modelId: id }).open({ utteranceId: 'model-test', signal: withTimeout(signal) });
    const chunks = []; const words = []; let firstAudioMs = null;
    stream.onAudio(chunk => { firstAudioMs ??= now() - started; chunks.push(chunk); });
    stream.onWords(list => words.push(...list));
    stream.sendText(text);
    const end = await stream.finish();
    if (end?.cancelled) throw Object.assign(new Error('the voice test was stopped'), { code: 'voice-network' });
    return { pcm: Buffer.concat(chunks), sampleRate: stream.sampleRate, words, firstAudioMs };
  }

  async function voice({ id, key, transcriptModel, signal }) {
    const response = await fetch(VOICES_URL, { headers: { 'xi-api-key': key }, signal: withTimeout(signal) });
    if (!response.ok) throw new Error(`the voices could not be listed (HTTP ${response.status})`);
    const voiceId = (await response.json())?.voices?.find(item => item?.category === 'premade')?.voice_id;
    if (!voiceId) throw new Error('there is no built-in voice to test with');
    return withFolder(async folder => {
      const starts = [];
      for (const [index, line] of VOICE_LINES.entries()) {
        let spoken;
        try { spoken = await speak({ id, key, voiceId, text: line.text, signal }); } catch (error) {
          // The live connection drops a model it does not serve, which looks like a lost network.
          if (error?.code === 'voice-network' && !signal?.aborted) {
            await speak({ key, voiceId, text: 'Hello.', signal }); // throws too when it really is the network
            return failed('it does not work on the live voice connection');
          }
          if (notTheModel(error)) throw error;
          return failed('it refused a line');
        }
        const expected = spokenOnly(line.text);
        if (!spoken.pcm.length || spoken.firstAudioMs === null) return failed('it made no sound');
        if (spoken.words.length < expected.length || spoken.words.some(word => !Number.isFinite(word.startMs) || word.endMs > pcmDurationMs(spoken.pcm.length, spoken.sampleRate) + 1000)) return failed('it gives no usable word times');
        starts.push(spoken.firstAudioMs);
        const file = path.join(folder, `line-${index}.wav`);
        await fs.writeFile(file, wavOf(spoken.pcm, spoken.sampleRate));
        const heard = plainWords((await transcribe({ path: file, key, fetch, modelId: transcriptModel, signal })).text);
        if (line.tags.some(tag => heard.includes(tag))) return failed('it reads delivery notes such as "[warmly]" aloud');
        if (wordsInOrder(expected, heard) < expected.length * WORDS_KEPT) return failed('it does not say the words it is given');
      }
      const typical = starts.sort((a, b) => a - b)[Math.floor(starts.length / 2)];
      if (typical > MAX_FIRST_AUDIO_MS) return failed(`it is too slow for a live call (${(typical / 1000).toFixed(1)} s before it speaks)`);
      return { ok: true };
    });
  }

  return Object.freeze({ transcript, live, voice });
}
