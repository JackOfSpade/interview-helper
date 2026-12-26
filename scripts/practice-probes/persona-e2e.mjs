// LIVE end-to-end probe of the practice-call interviewer persona pipeline:
// ElevenLabs voice pick -> derived name/gender/accent -> interviewer prompt voice line -> spoken greeting.
//
//   node scripts/practice-probes/persona-e2e.mjs [--seed S] [--speak K] [--speak-all]
//                                               [--library-draws N] [--out DIR]
//
// --library-draws N (default 40) chains N real full-library draws, each avoiding the previous pick,
// and proves every request behind them is a GET to /v1/shared-voices. Step 3 then warms one drawn
// library voice up with a discarded 'Hi.' and measures the greeting that follows. Steps 4 and 5 describe
// the drawn voices to Claude and speak --speak K of them (all of them with --speak-all).
//
// Runs by hand against the real ElevenLabs account (network + macOS Keychain). The API key is read
// from the keychain and is never printed: every error is passed through redact(). Node built-ins only.

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { readElevenLabsKey } from '../../electron/practiceCall/eleven/elevenKey.js';
import {
  createDialogueVoiceFactory, fetchSubscriptionTier, rateForTier,
} from '../../electron/practiceCall/eleven/dialogueVoice.js';
import { redact } from '../../electron/practiceCall/eleven/voiceErrors.js';
import { hasKnownGender, normalizeGender, pickPersonaVoice } from '../../electron/practiceCall/eleven/voiceCatalog.js';
import { drawVoice } from '../../electron/practiceCall/eleven/voiceLibrary.js';
import { buildInterviewerInstructions } from '../../electron/interviewPracticeCallPrompt.js';
import { wavHeader } from '../../electron/practiceCall/audio/wavFormat.js';
import { mulberry32 } from '../lib/prng.mjs';
import { isMainModule } from '../lib/entrypoint.mjs';

const SPEAK_TIMEOUT_MS = 20000;
const greetingFor = firstName => `Hi, I'm ${firstName}. Thanks for making the time today. Shall we get started?`;

// ---------------------------------------------------------------- harness

const state = { key: '' };
const results = [];

const pad = (value, width) => String(value ?? '').padEnd(width).slice(0, width);
const fmtMs = value => (Number.isFinite(value) ? `${Math.round(value)}ms` : 'n/a');

function heading(title) {
  console.log(`\n=== ${title} ===`);
}

function describeError(error) {
  return redact(error?.message ?? String(error), state.key);
}

/** Records and prints one check line; `detail` is always redacted before printing. */
function check(name, ok, detail = '') {
  const safe = redact(detail, state.key);
  results.push({ name, ok });
  console.log(ok ? `PASS ${name}` : `FAIL ${name}${safe ? ` - ${safe}` : ''}`);
  return ok;
}

// ---------------------------------------------------------------- CLI

function countOption(name, value, min) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(`--${name} must be an integer >= ${min}`);
  }
  return parsed;
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      seed: { type: 'string', default: '1' },
      speak: { type: 'string', default: '3' },
      'speak-all': { type: 'boolean', default: false },
      out: { type: 'string' },
      'library-draws': { type: 'string', default: '40' },
    },
  });
  const out = path.resolve(values.out ?? path.join(os.tmpdir(), `persona-e2e-${Date.now()}`));
  return {
    seed: countOption('seed', values.seed, 0),
    speak: countOption('speak', values.speak, 0),
    speakAll: values['speak-all'] === true,
    out,
    libraryDraws: countOption('library-draws', values['library-draws'], 1),
  };
}

// ---------------------------------------------------------------- seeded PRNG

function shuffle(list, random) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

// ---------------------------------------------------------------- voice / name / WAV helpers

// The app keeps no name lists: the call planner writes each person's name to fit the voice. This probe only reports
// the accents a name would have to fit, and greets with a stand-in first name.
const accentKey = accent => String(accent ?? '').trim().toLowerCase() || 'unknown';

// A voice has no name: the planner writes one when it plans a call. The probe's prompts and greetings use this one.
const STAND_IN_NAME = 'Morgan Reyes';

function firstNameOf(fullName) {
  return String(fullName ?? '').trim().split(/\s+/)[0] ?? '';
}

/** Re-parses a 44-byte header and reports whether it is a valid mono/16-bit PCM WAV at `sampleRate`. */
function inspectWav(header, dataBytes, sampleRate) {
  const problems = [];
  if (header.length !== 44) problems.push(`header ${header.length} bytes`);
  if (header.toString('ascii', 0, 4) !== 'RIFF') problems.push('no RIFF');
  if (header.toString('ascii', 8, 12) !== 'WAVE') problems.push('no WAVE');
  if (header.toString('ascii', 12, 16) !== 'fmt ') problems.push('no fmt');
  if (header.readUInt16LE(20) !== 1) problems.push('not PCM');
  if (header.readUInt16LE(22) !== 1) problems.push('not mono');
  if (header.readUInt32LE(24) !== sampleRate) problems.push(`rate ${header.readUInt32LE(24)}`);
  if (header.readUInt16LE(34) !== 16) problems.push('not 16-bit');
  if (header.toString('ascii', 36, 40) !== 'data') problems.push('no data');
  if (header.readUInt32LE(40) !== dataBytes) problems.push('bad data length');
  if (header.readUInt32LE(4) !== 36 + dataBytes) problems.push('bad RIFF length');
  return problems;
}

const slug = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'voice';

// ---------------------------------------------------------------- step 1

async function step1Account() {
  heading('1. account');
  let key;
  try {
    key = await readElevenLabsKey();
  } catch (error) {
    check('account: keychain lookup', false, describeError(error));
    return null;
  }
  state.key = key;
  if (!check('account: keychain lookup', Boolean(key), key ? '' : 'empty key')) return null;
  try {
    const tier = await fetchSubscriptionTier({ fetch, key });
    const rate = rateForTier(tier);
    console.log(`tier=${tier || '(empty)'} sampleRate=${rate}`);
    check('account: tier fetched', Boolean(tier), tier ? '' : 'empty tier string');
    check('account: sample rate is 24000 or 44100', rate === 24000 || rate === 44100, `rate=${rate}`);
    return { tier, rate };
  } catch (error) {
    check('account: subscription request', false, describeError(error));
    return null;
  }
}

// ---------------------------------------------------------------- step 2

function tally(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}:${count}`).join(', ') || '-';
}

function topEntries(values, limit) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => `${value}:${count}`)
    .join(', ') || '-';
}

/**
 * The real uniform draw, chained so each pick avoids the previous one. Every request behind it is
 * recorded: the draw must only ever read /v1/shared-voices, because the app never writes voices.
 */
async function step2FullLibraryDraw({ key, args }) {
  heading(`2. full-library draw (${args.libraryDraws} chained draws, GET only)`);
  const random = mulberry32(args.seed + 9);
  const requests = [];
  const recordingFetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: String(init?.method ?? 'GET').toUpperCase() });
    return fetch(url, init);
  };
  const picks = [];
  let libraryTotal = null;
  for (let index = 0; index < args.libraryDraws; index += 1) {
    const previous = picks.length ? picks.at(-1).voice?.voiceId : null;
    try {
      const drawn = await drawVoice({
        fetch: recordingFetch, key, random,
        excludeVoiceIds: previous ? [previous] : [],
      });
      picks.push(drawn);
      if (Number.isFinite(drawn.libraryTotal)) libraryTotal = drawn.libraryTotal;
    } catch (error) {
      check('draw: drawVoice()', false, describeError(error));
      return null;
    }
  }
  // The draw is library-only, so every pick in this step is a library pick.
  const genders = picks.map(pick => normalizeGender(pick.voice?.gender));
  const accents = picks.map(pick => accentKey(pick.voice?.accent));
  console.log(`libraryTotal=${libraryTotal ?? 'n/a'} split=library:${picks.length} gender=${tally(genders)}`);
  console.log(`top accents: ${topEntries(accents, 6)}`);
  for (const pick of picks) {
    console.log(`  ${pad(pick.source, 8)} ${pad(pick.voice?.voiceId, 24)} ${pad(pick.voice?.voiceName || '-', 28)} `
      + `${pad(pick.voice?.gender || '-', 8)} ${pad(pick.voice?.accent || '-', 14)} attempts=${pick.attempts}`);
  }

  check('draw: libraryTotal > 1000', Number.isFinite(libraryTotal) && libraryTotal > 1000, `libraryTotal=${libraryTotal}`);
  const unknownGender = picks.filter(pick => !hasKnownGender(pick.voice));
  check('draw: every draw has a known gender', unknownGender.length === 0,
    `${unknownGender.length} unknown: ${unknownGender.slice(0, 3).map(pick => pick.voice?.voiceId).join(',') || '-'}`);
  const repeats = [];
  for (let index = 1; index < picks.length; index += 1) {
    if (picks[index].voice?.voiceId === picks[index - 1].voice?.voiceId) repeats.push(index);
  }
  check('draw: no consecutive repeat', repeats.length === 0,
    repeats.length ? `${repeats.length} repeat(s) at draw ${repeats.slice(0, 5).join(',')}` : '');
  const libraryRead = request => request.method === 'GET' && new URL(request.url).pathname === '/v1/shared-voices';
  const others = requests.filter(request => !libraryRead(request));
  check('draw: every request is a GET to /v1/shared-voices', requests.length > 0 && others.length === 0,
    `requests=${requests.length} other=${others.slice(0, 3).map(request => `${request.method} ${request.url}`).join(' | ') || '-'}`);

  return { libraryPicks: picks.map(pick => pick.voice) };
}

// ---------------------------------------------------------------- step 3

/** Speaks one line on a shared factory and reports its first-audio latency and PCM. */
async function speakLine({ factory, key, text, utteranceId }) {
  const stream = factory.open({ utteranceId });
  const chunks = [];
  let words = 0;
  let firstAudioAt = null;
  let audioRate = stream.sampleRate;
  let streamError = '';
  stream.onWords?.(list => { words += Array.isArray(list) ? list.length : 0; });
  stream.onError(error => { streamError = redact(error?.message ?? error, key); });
  stream.onAudio(chunk => {
    if (firstAudioAt === null) {
      firstAudioAt = performance.now();
      audioRate = stream.sampleRate;
    }
    chunks.push(Buffer.from(chunk));
  });
  const sentAt = performance.now();
  const accepted = stream.sendText(text);
  let timedOut = false;
  try {
    await withTimeout(stream.finish(), SPEAK_TIMEOUT_MS, () => { timedOut = true; stream.cancel(); });
  } catch (error) {
    streamError = streamError || redact(error?.message ?? error, key);
  }
  const pcm = Buffer.concat(chunks);
  return {
    accepted,
    pcm,
    sampleRate: audioRate,
    firstAudioMs: firstAudioAt === null ? null : firstAudioAt - sentAt,
    audioMs: (pcm.length / 2 / audioRate) * 1000,
    words,
    error: streamError,
    timedOut,
  };
}

async function step3WarmUpThenSpeak({ key, tier, args, draw }) {
  heading('3. warm-up then speak a library voice');
  if (args.speak === 0) {
    console.log('speech disabled (--speak 0)');
    return;
  }
  const voice = draw?.libraryPicks?.[0];
  if (!voice) {
    check('warm-up: a library voice was drawn', false, 'step 2 produced no library pick');
    return;
  }
  const factory = createDialogueVoiceFactory({ key, voiceId: voice.voiceId, tier });

  const warm = await speakLine({ factory, key, text: 'Hi.', utteranceId: 'warm-up' });
  const warmProblems = [];
  if (warm.pcm.length === 0) warmProblems.push('no audio');
  if (warm.error) warmProblems.push(`stream error: ${warm.error}`);
  if (warm.timedOut) warmProblems.push('completion timeout');
  check(`warm-up: one discarded 'Hi.' on ${voice.voiceName || voice.voiceId}`, warmProblems.length === 0,
    `${warmProblems.join('; ')} firstAudio=${fmtMs(warm.firstAudioMs)}`);

  const firstName = firstNameOf(STAND_IN_NAME);
  const greeting = await speakLine({ factory, key, text: greetingFor(firstName), utteranceId: 'library-greeting' });
  const problems = [];
  if (!greeting.accepted) problems.push('sendText rejected');
  if (greeting.pcm.length === 0) problems.push('no audio');
  if (greeting.error) problems.push(`stream error: ${greeting.error}`);
  if (greeting.timedOut) problems.push('completion timeout');
  check('speech: greeting first audio < 1500ms', greeting.firstAudioMs !== null && greeting.firstAudioMs < 1500,
    `firstAudio=${fmtMs(greeting.firstAudioMs)} voice=${voice.voiceId}`);

  let wavPath = '';
  if (greeting.pcm.length > 0) {
    await fs.mkdir(args.out, { recursive: true });
    const header = wavHeader(greeting.pcm.length, greeting.sampleRate);
    const wavProblems = inspectWav(header, greeting.pcm.length, greeting.sampleRate);
    if (wavProblems.length > 0) problems.push(`bad wav: ${wavProblems.join(',')}`);
    wavPath = path.join(args.out, `library-${slug(voice.voiceName)}-${slug(firstName)}.wav`);
    await fs.writeFile(wavPath, Buffer.concat([header, greeting.pcm]));
  }
  console.log(`warm-up first audio ${fmtMs(warm.firstAudioMs)}; greeting first audio ${fmtMs(greeting.firstAudioMs)}, `
    + `audio ${Math.round(greeting.audioMs)}ms, wav=${wavPath || '-'}`);
  check(`speech: library voice ${voice.voiceName || voice.voiceId} as ${STAND_IN_NAME}`, problems.length === 0,
    problems.join('; '));
  console.log(`WAV file in ${args.out}`);
}

// ---------------------------------------------------------------- step 4

async function step4PromptAlignment({ pool, seed }) {
  heading('4. voice described to Claude');
  if (!pool.length) {
    check('prompt: pool available', false, 'no voice was drawn');
    return;
  }
  const random = mulberry32(seed + 3);
  const voices = shuffle(pool, random).slice(0, 3);
  const brief = { company: 'Example Co', role: 'Software Engineer', roleSummary: '', roleThemes: [], companyFacts: [], recentContext: [] };
  for (const voice of voices) {
    const draw = pickPersonaVoice({ voices: [voice], random });
    const persona = {
      name: STAND_IN_NAME, role: 'Hiring Manager', team: 'Platform', temperament: null,
      voice: { gender: draw.gender, age: draw.age, accent: draw.accent, character: draw.character },
    };
    const text = buildInterviewerInstructions({ persona, brief, plan: [], targetMinutes: [25, 30] });
    const voiceLine = text.split('\n').find(line => line.startsWith('- You speak with')) ?? '';
    console.log(`${voice.voiceName}: ${voiceLine || '(no voice line)'}`);
    const firstName = String(voice.voiceName ?? '').split(/\s[-\u2013\u2014]\s/)[0].trim();
    const leaksName = firstName.length >= 2
      && new RegExp(`(?<![\\p{L}])${firstName.replace(/[^\p{L}'-]/gu, '')}(?![\\p{L}])`, 'iu').test(voiceLine);
    check(`prompt: ${voice.voiceName} has a voice line that does not leak the voice name`,
      text.startsWith(`You are ${STAND_IN_NAME}, `) && Boolean(voiceLine) && !leaksName,
      `voiceLine=${Boolean(voiceLine)} leaksVoiceName=${leaksName}`);
  }
}

// ---------------------------------------------------------------- step 5

/** Distinct-voice pick that prefers covering both genders and different accents. */
function chooseSpeakTargets({ pool, count, random }) {
  const shuffled = shuffle(pool, random);
  const chosen = [];
  const genders = new Set();
  const accents = new Set();
  for (const voice of shuffled) {
    if (chosen.length >= count) break;
    const gender = normalizeGender(voice.gender);
    const accent = String(voice.accent ?? '').trim().toLowerCase();
    if (!genders.has(gender) || !accents.has(accent)) {
      chosen.push(voice);
      genders.add(gender);
      accents.add(accent);
    }
  }
  for (const voice of shuffled) {
    if (chosen.length >= count) break;
    if (!chosen.includes(voice)) chosen.push(voice);
  }
  return chosen;
}

function withTimeout(promise, timeoutMs, onTimeout) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.(); } catch { /* the probe already failed */ }
      reject(new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function speakOne({ key, tier, voice, index, outDir }) {
  const factory = createDialogueVoiceFactory({ key, voiceId: voice.voiceId, tier });
  const firstName = firstNameOf(STAND_IN_NAME);
  const spoken = await speakLine({ factory, key, text: greetingFor(firstName), utteranceId: `e2e-${index}` });
  const { pcm, sampleRate: audioRate } = spoken;
  const wavPath = path.join(outDir, `${slug(voice.voiceName)}-${slug(firstName)}.wav`);
  let wavProblems = [];
  if (pcm.length > 0) {
    await fs.mkdir(outDir, { recursive: true });
    const header = wavHeader(pcm.length, audioRate);
    wavProblems = inspectWav(header, pcm.length, audioRate);
    await fs.writeFile(wavPath, Buffer.concat([header, pcm]));
  }
  const problems = [];
  if (!spoken.accepted) problems.push('sendText rejected');
  if (pcm.length === 0) problems.push('no audio');
  if (spoken.error) problems.push(`stream error: ${spoken.error}`);
  if (spoken.timedOut) problems.push('completion timeout');
  if (wavProblems.length > 0) problems.push(`bad wav: ${wavProblems.join(',')}`);
  return {
    voiceName: voice.voiceName || voice.voiceId,
    name: STAND_IN_NAME,
    sampleRate: audioRate,
    firstAudioMs: spoken.firstAudioMs,
    audioMs: spoken.audioMs,
    words: spoken.words,
    wavPath: pcm.length > 0 ? wavPath : '',
    ok: problems.length === 0,
    problems,
  };
}

async function step5Speech({ key, tier, pool, args }) {
  heading('5. spoken greeting');
  if (args.speak === 0 && !args.speakAll) {
    console.log('speech disabled (--speak 0)');
    return;
  }
  if (!pool.length) {
    check('speech: pool available', false, 'no voice was drawn');
    return;
  }
  const random = mulberry32(args.seed + 4);
  const targets = args.speakAll ? [...pool] : chooseSpeakTargets({ pool, count: args.speak, random });
  console.log(`speaking ${targets.length} voice(s)${args.speakAll ? ' (--speak-all)' : ''}`);
  const rows = [];
  for (let index = 0; index < targets.length; index += 1) {
    const voice = targets[index];
    let row;
    try {
      row = await speakOne({ key, tier, voice, index, outDir: args.out });
    } catch (error) {
      row = {
        voiceName: voice.voiceName || voice.voiceId, name: STAND_IN_NAME, sampleRate: null,
        firstAudioMs: null, audioMs: 0, words: 0, wavPath: '', ok: false,
        problems: [redact(error?.message ?? error, key)],
      };
    }
    rows.push(row);
    check(`speech: ${row.voiceName} as ${row.name}`, row.ok, row.problems.join('; '));
  }
  console.log([
    pad('voice', 28), pad('name', 22), pad('rate', 7), pad('firstAudio', 12),
    pad('audioMs', 10), pad('words', 6), 'wav',
  ].join(' '));
  for (const row of rows) {
    console.log([
      pad(row.voiceName, 28), pad(row.name, 22), pad(String(row.sampleRate ?? '-'), 7),
      pad(fmtMs(row.firstAudioMs), 12), pad(String(Math.round(row.audioMs)), 10),
      pad(String(row.words), 6), row.wavPath || '-',
    ].join(' '));
  }
  console.log(`WAV files in ${args.out}`);
}

// ---------------------------------------------------------------- main

function summarize() {
  heading('summary');
  for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.name}`);
  const failed = results.filter(result => !result.ok).length;
  console.log(`\n${results.length} check(s): ${results.length - failed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`argument error: ${error.message}`);
    return 2;
  }
  console.log(`persona-e2e: seed=${args.seed} speak=${args.speakAll ? 'all' : args.speak} `
    + `libraryDraws=${args.libraryDraws} out=${args.out}`);

  const account = await step1Account();
  if (!account) return summarize();
  const draw = await step2FullLibraryDraw({ key: state.key, args });
  // Before anything else is spoken, so the warm-up meets a voice that is still cold.
  await step3WarmUpThenSpeak({ key: state.key, tier: account.tier, args, draw });
  const pool = [...new Map((draw?.libraryPicks ?? []).map(voice => [voice.voiceId, voice])).values()];
  await step4PromptAlignment({ pool, seed: args.seed });
  await step5Speech({ key: state.key, tier: account.tier, pool, args });
  return summarize();
}

if (isMainModule(import.meta.url)) {
  let exitCode = 1;
  try {
    exitCode = await main();
  } catch (error) {
    console.error(`FATAL ${redact(error?.stack ?? error?.message ?? error, state.key)}`);
    exitCode = 1;
  }
  process.exit(exitCode);
}
