import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openGrowingWav } from '../../electron/practiceCall/audio/wavReader.js';
import { trackPitch } from '../../electron/practiceCall/audio/pitch.js';
import { turnProsody, turnProsodyAsync } from '../../electron/practiceCall/audio/prosody.js';
import { createVoiceBaseline } from '../../electron/practiceCall/audio/baseline.js';
import { composeVoiceNote, VOICE_NOTE_THRESHOLDS } from '../../electron/practiceCall/audio/toneNote.js';
import { createFloorBidDetector, FLOOR_BID_THRESHOLDS } from '../../electron/practiceCall/audio/floorBid.js';
import { createInterviewerTrack } from '../../electron/practiceCall/audio/trackWriter.js';
import { mixTracks } from '../../electron/practiceCall/audio/mixdown.js';
import { callMetrics, prosodyByEntry } from '../../electron/practiceCall/audio/callMetrics.js';
import { createPracticeEar } from '../../electron/practiceCall/ear.js';
import { pcm16To16k, resample } from '../../electron/practiceCall/audio/resample.js';
import { trimWavEnd, trimWavStart } from '../../electron/practiceCall/audio/trimWav.js';

// All fixtures here are synthetic: generated sines, seeded noise, silence and
// scripted word timings. No real recording is read.
const RATE = 16000;
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'practice-call-audio-'));

const median = values => {
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

function sine(hz, ms, sampleRate = RATE, amplitude = 0.3) {
  const frames = Math.round((sampleRate * ms) / 1000);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate);
  return out;
}

function pcm16(samples) {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
  return out;
}
const crossings = samples => { let count = 0; for (let i = 1; i < samples.length; i += 1) if (samples[i - 1] < 0 && samples[i] >= 0) count += 1; return count; };

// A steady tone with short gaps, so the speech detector (which needs quieter frames to judge against) sees speech.
function voiceLine(ms, sampleRate, hz = 200) {
  const parts = [];
  for (let spent = 0; spent < ms; spent += 1000) parts.push(sine(hz, Math.min(850, ms - spent), sampleRate), silence(Math.min(150, Math.max(0, ms - spent - 850)), sampleRate));
  return concat(...parts);
}

const silence = (ms, sampleRate = RATE) => new Float32Array(Math.round((sampleRate * ms) / 1000));

function seededNoise(ms, { sampleRate = RATE, amplitude = 0.3, seed = 7 } = {}) {
  let state = seed >>> 0;
  const out = new Float32Array(Math.round((sampleRate * ms) / 1000));
  for (let i = 0; i < out.length; i += 1) {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    out[i] = ((state / 0xffffffff) * 2 - 1) * amplitude;
  }
  return out;
}

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function writeWav(filePath, samples, sampleRate) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, data]));
  return filePath;
}

function readWav(filePath) {
  const bytes = fs.readFileSync(filePath);
  const sampleRate = bytes.readUInt32LE(24);
  const frames = Math.floor((bytes.length - 44) / 2);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) samples[i] = bytes.readInt16LE(44 + i * 2) / 32768;
  return { sampleRate, samples, dataBytes: bytes.length - 44 };
}

const int16Pcm = (samples, amplitude) => {
  const bytes = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) bytes.writeInt16LE(Math.round(amplitude * 32767), i * 2);
  return bytes;
};

export default [
  { name: 'practice ear: closing while the recording is still opening closes it, and the pending check answers neutrally', async run() {
    let release;
    let closed = 0;
    const ear = createPracticeEar({
      candidatePath: '/nowhere/candidate.wav',
      wavOpen: async () => () => new Promise(resolve => { release = () => resolve({ writtenMs: () => 1000, readMs: () => new Float32Array(16), close: () => { closed += 1; } }); }),
    });
    const pending = ear.endOfTurn(500);
    await new Promise(resolve => setImmediate(resolve));
    ear.close();
    release();
    assert.equal(await pending, 0.5);
    assert.equal(closed, 1);
  } },
  {
    name: 'practice call audio: pitch recovers synthetic sines and marks silence and noise unvoiced',
    run() {
      for (const hz of [100, 180, 300]) {
        const { hopMs, f0 } = trackPitch(sine(hz, 600), RATE);
        assert.equal(hopMs, 10);
        const voiced = Array.from(f0).filter(value => value > 0);
        assert.ok(voiced.length >= 40, `synthetic ${hz} Hz sine should be voiced in most frames`);
        const measured = median(voiced);
        assert.ok(Math.abs(measured - hz) / hz <= 0.02, `YIN on synthetic ${hz} Hz sine measured ${measured} Hz`);
      }
      const quiet = trackPitch(sine(180, 400, RATE, 0.001), RATE);
      assert.deepEqual(Array.from(quiet.f0).filter(value => value !== 0), [], 'a -60 dBFS sine is below the voicing gate');
      const empty = trackPitch(silence(300), RATE);
      assert.deepEqual(Array.from(empty.f0), Array.from(new Float32Array(empty.f0.length)), 'silence is unvoiced');
      const noise = trackPitch(seededNoise(500), RATE);
      assert.deepEqual(Array.from(noise.f0).filter(value => value !== 0), [], 'seeded white noise is unvoiced');
    },
  },
  {
    name: 'practice call audio: prosody measures pauses, pace, pitch range and loudness on a synthetic turn',
    run() {
      const samples = concat(sine(120, 1000), silence(500), sine(240, 1000), silence(800), sine(120, 1000));
      const labels = ['synthetic', 'tone', 'turn', 'with', 'eight', 'scripted', 'timing', 'marks'];
      const words = labels.map((text, index) => ({ text, startMs: index * 375, endMs: index * 375 + 300 }));
      const prosody = turnProsody({ samples, sampleRate: RATE, startMs: 0, words });
      assert.deepEqual(prosody.pauses, [{ startMs: 1000, endMs: 1500 }, { startMs: 2500, endMs: 3300 }]);
      assert.equal(prosody.pauseCount, 2);
      assert.equal(prosody.longestPauseMs, 800);
      assert.ok(Math.abs(prosody.speechMs - 3000) <= 20, `synthetic turn speechMs ${prosody.speechMs}`);
      assert.ok(Math.abs(prosody.wordsPerMinute - 160) <= 2, `synthetic turn wpm ${prosody.wordsPerMinute}`);
      assert.ok(Math.abs(prosody.pitchRangeSt - 12) <= 1.5, `synthetic 120->240 Hz turn range ${prosody.pitchRangeSt} st`);
      const expectedDb = 20 * Math.log10(0.3 / Math.SQRT2);
      assert.ok(Math.abs(prosody.loudnessDb - expectedDb) <= 1, `synthetic -13.5 dBFS turn measured ${prosody.loudnessDb}`);
      assert.equal(prosody.restarts, 0, 'distinct synthetic tokens are not restarts');

      const silent = turnProsody({ samples: silence(600), sampleRate: RATE, startMs: 0, words: [] });
      assert.equal(silent.speechMs, 0);
      assert.deepEqual(silent.pauses, []);
      assert.equal(silent.wordsPerMinute, 0);
      assert.equal(silent.restarts, 0);
    },
  },
  {
    name: 'practice call audio: the async prosody gives the sync result and frees the event loop during a long turn',
    async run() {
      const samples = concat(...Array.from({ length: 10 }, (_, index) => concat(sine(110 + index * 15, 2500), silence(400))));
      const words = Array.from({ length: 40 }, (_, index) => ({ text: `w${index}`, startMs: index * 700, endMs: index * 700 + 500 }));
      const expected = turnProsody({ samples, sampleRate: RATE, startMs: 250, words });
      let ticks = 0;
      const ticker = setInterval(() => { ticks += 1; }, 1);
      let measured;
      try { measured = await turnProsodyAsync({ samples, sampleRate: RATE, startMs: 250, words }); } finally { clearInterval(ticker); }
      assert.deepEqual(measured, expected);
      assert.ok(ticks > 0, 'timers ran while the pitch track was computed');
    },
  },
  {
    name: 'practice call audio: prosody restarts count immediately repeated tokens and pairs without word lists',
    run() {
      const samples = sine(150, 2000);
      const scripted = (texts) => texts.map((text, index) => ({ text, startMs: index * 100, endMs: index * 100 + 80 }));
      const prosody = turnProsody({
        samples, sampleRate: RATE, startMs: 0,
        words: scripted(['I', 'i.', 'think', 'I', 'THINK', 'so']),
      });
      assert.equal(prosody.restarts, 2, 'one repeated token and one repeated adjacent pair');
      const distinct = turnProsody({ samples, sampleRate: RATE, startMs: 0, words: scripted(['alpha', 'beta', 'gamma']) });
      assert.equal(distinct.restarts, 0);
      const triple = turnProsody({ samples, sampleRate: RATE, startMs: 0, words: scripted(['go', 'go', 'go']) });
      assert.equal(triple.restarts, 2, 'two immediate repeats in a triple');
    },
  },
  {
    name: 'practice call audio: a long answer with only breaths between phrases is not "more long pauses", however long it runs',
    run() {
      // As in call-mwqscir3-3yraup: a baseline of short greeting fragments with no pauses, then a 100 s answer with
      // six 320 to 400 ms breaths. Counted raw, that was seven times the baseline and every long answer got the note.
      const baseline = createVoiceBaseline({ minSpeechMs: 2000 });
      for (let i = 0; i < 4; i += 1) baseline.add({ speechMs: 950, wordsPerMinute: 160, pauseCount: 0, pauses: [], longestPauseMs: 0, pitchRangeSt: 6, loudnessDb: -20 });
      const breaths = Array.from({ length: 6 }, (_, i) => ({ startMs: i * 15000, endMs: i * 15000 + 320 + i * 15 }));
      const answer = baseline.relative({ speechMs: 100000, wordsPerMinute: 160, pauseCount: 6, pauses: breaths, pitchRangeSt: 6, loudnessDb: -20 });
      assert.equal(answer.pauseRatio, null, 'breaths are not long pauses, so there is no pause ratio to note');
      // Real hesitation does show: five 1.5 s gaps in a minute of speech.
      const halting = Array.from({ length: 5 }, (_, i) => ({ startMs: i * 10000, endMs: i * 10000 + 1500 }));
      assert(baseline.relative({ speechMs: 60000, wordsPerMinute: 120, pauses: halting, pauseCount: 5 }).pauseRatio >= 1.6);
    },
  },
  {
    name: 'practice call audio: baseline stays null until enough speech then reports medians and relative deltas',
    run() {
      const baseline = createVoiceBaseline({ minSpeechMs: 2000 });
      assert.equal(baseline.ready(), false);
      assert.equal(baseline.snapshot(), null);
      const idle = baseline.relative({ wordsPerMinute: 150, pauseCount: 2, pitchRangeSt: 6, loudnessDb: -18 });
      assert.deepEqual(Object.values(idle), [null, null, null, null, null, null, null, null], 'nothing is relative before the baseline is ready');
      const turn = { speechMs: 1000, wordsPerMinute: 120, pauseCount: 1, longestPauseMs: 400, pitchRangeSt: 8, loudnessDb: -20, pitchMedianHz: 150 };
      baseline.add(turn, { arousal: 0.5, dominance: 0.5, valence: 0.5 });
      assert.equal(baseline.ready(), false, 'one 1 s turn is under minSpeechMs');
      baseline.add(turn, { arousal: 0.5, dominance: 0.5, valence: 0.5 });
      assert.equal(baseline.ready(), true);
      const snapshot = baseline.snapshot();
      assert.equal(snapshot.wordsPerMinute, 120);
      assert.equal(snapshot.loudnessDb, -20);
      assert.equal(snapshot.arousal, 0.5);
      // 15 s of speech with two long (>= 700 ms) pauses is 8 per minute. The baseline turns give only a count (one
      // pause in a second of speech, counted over the 15 s floor: 4 per minute): (1 + 8) / (2 + 4).
      const relative = baseline.relative(
        { speechMs: 15000, wordsPerMinute: 150, pauseCount: 3, pauses: [{ startMs: 0, endMs: 800 }, { startMs: 2000, endMs: 2400 }, { startMs: 5000, endMs: 6000 }], pitchRangeSt: 6, loudnessDb: -18, restarts: 1 },
        { arousal: 0.6, dominance: 0.4, valence: 0.5 },
      );
      assert.equal(relative.rateRatio, 1.25);
      assert.equal(relative.pauseRatio, 1.5);
      assert.equal(relative.pitchRangeDeltaSt, -2);
      assert.equal(relative.loudnessDeltaDb, 2);
      assert.equal(relative.arousalDelta, 0.1);
      assert.equal(relative.dominanceDelta, -0.1);
      assert.equal(relative.valenceDelta, 0);
      assert.equal(relative.restarts, 1);
      const missingTone = baseline.relative({ wordsPerMinute: 150, pauseCount: 2, pitchRangeSt: 6, loudnessDb: -18 });
      assert.equal(missingTone.arousalDelta, null, 'tone deltas need both sides');
    },
  },
  {
    name: 'practice call audio: tone note thresholds are frozen and notes stay sparse and relative',
    run() {
      assert.ok(Object.isFrozen(VOICE_NOTE_THRESHOLDS), 'voice note thresholds are one frozen object');
      assert.equal(VOICE_NOTE_THRESHOLDS.rateRatioFast, 1.2);
      assert.equal(VOICE_NOTE_THRESHOLDS.rateRatioSlow, 0.8);
      assert.equal(VOICE_NOTE_THRESHOLDS.pauseRatio, 1.6);
      assert.throws(() => { VOICE_NOTE_THRESHOLDS.pauseRatio = 9; }, TypeError, 'frozen thresholds reject writes');
      const normal = { rateRatio: 1.1, pauseRatio: 1.2, pitchRangeDeltaSt: -1, loudnessDeltaDb: 2, arousalDelta: 0.01, dominanceDelta: -0.01, valenceDelta: 0.2, restarts: 1 };
      assert.equal(composeVoiceNote(normal), null, 'normal speech relative to the user gets no note');
      assert.equal(composeVoiceNote(null), null);
      assert.equal(composeVoiceNote({ rateRatio: 1.2, pauseRatio: 1.6, pitchRangeDeltaSt: -2, dominanceDelta: -0.08, arousalDelta: 0.08, restarts: 3 }),
        'faster than your usual pace; more long pauses than usual; less confident than your usual', 'exactly at threshold counts, ties keep measure order');
      assert.equal(composeVoiceNote({ pitchRangeDeltaSt: -6, restarts: 6, rateRatio: 1.3 }),
        'flatter than usual; restarted several times; faster than your usual pace', 'the most salient measure comes first');
      assert.equal(composeVoiceNote({ rateRatio: 0.8 }), 'slower than your usual pace');
      assert.equal(composeVoiceNote({ rateRatio: 0.79 }), 'slower than your usual pace');
      assert.equal(composeVoiceNote({ rateRatio: 1.19 }), null);
      assert.equal(composeVoiceNote({ arousalDelta: 0.09 }), 'more tense/energetic than usual');
      assert.equal(composeVoiceNote({ pitchRangeDeltaSt: -2.01 }), 'flatter than usual');
      const custom = { ...VOICE_NOTE_THRESHOLDS, rateRatioFast: 1.05, maxPhrases: 1 };
      assert.equal(composeVoiceNote({ rateRatio: 1.1, pauseRatio: 4 }, custom), 'more long pauses than usual', 'custom thresholds cap at one phrase');
    },
  },
  {
    name: 'practice call audio: floor bid continues only for a quiet short sound and pauses otherwise',
    run() {
      assert.ok(Object.isFrozen(FLOOR_BID_THRESHOLDS));
      assert.equal(FLOOR_BID_THRESHOLDS.quietBelowBaselineDb, 8);
      assert.equal(FLOOR_BID_THRESHOLDS.shortMs, 300);
      assert.equal(FLOOR_BID_THRESHOLDS.onsetSharpDb, 12);
      const baseline = createVoiceBaseline({ minSpeechMs: 1000 });
      baseline.add({ speechMs: 1000, wordsPerMinute: 120, pauseCount: 1, pitchRangeSt: 8, loudnessDb: -20 });
      const detector = createFloorBidDetector({ baseline });
      const quiet = detector.assess({ samples: sine(200, 150, RATE, 0.02), sampleRate: RATE, overlapMs: 120, wordCount: 0 });
      assert.equal(quiet.decision, 'continue');
      assert.equal(quiet.reason, 'quiet-short-overlap');
      assert.ok(Math.abs(quiet.features.loudnessDb - 20 * Math.log10(0.02 / Math.SQRT2)) <= 1);
      assert.equal(quiet.features.quietDb, -28, 'baseline loudness minus 8 dB');
      assert.equal(quiet.features.quietReference, 'baseline');
      const loud = detector.assess({ samples: sine(200, 150, RATE, 0.3), sampleRate: RATE, overlapMs: 120, wordCount: 0 });
      assert.equal(loud.decision, 'pause');
      assert.equal(loud.reason, 'loud');
      const long = detector.assess({ samples: sine(200, 500, RATE, 0.02), sampleRate: RATE, overlapMs: 400, wordCount: 0 });
      assert.equal(long.decision, 'pause');
      assert.equal(long.reason, 'long');
      const sharp = detector.assess({ samples: concat(sine(200, 40, RATE, 0.002), sine(200, 260, RATE, 0.03)), sampleRate: RATE, overlapMs: 120, wordCount: 0 });
      assert.equal(sharp.decision, 'pause');
      assert.equal(sharp.reason, 'sharp-onset');
      assert.ok(sharp.features.onsetRiseDb > 12);
      const words = detector.assess({ samples: sine(200, 150, RATE, 0.02), sampleRate: RATE, overlapMs: 120, wordCount: 2 });
      assert.equal(words.decision, 'pause');
      assert.equal(words.reason, 'words');
      const absolute = createFloorBidDetector({ baseline: null });
      const cold = absolute.assess({ samples: sine(200, 150, RATE, 0.01), sampleRate: RATE, overlapMs: 120, wordCount: 1 });
      assert.equal(cold.decision, 'continue', 'without a baseline the absolute -38 dBFS fallback applies');
      assert.equal(cold.features.quietReference, 'absolute');
      assert.equal(cold.features.quietDb, -38);
      const coldLoud = absolute.assess({ samples: sine(200, 150, RATE, 0.05), sampleRate: RATE, overlapMs: 120, wordCount: 0 });
      assert.equal(coldLoud.decision, 'pause');
    },
  },
  {
    name: 'practice call audio: track writer gives identical output for audio appended in chunks as for the whole line',
    run() {
      const dir = tempDir();
      const whole = Buffer.alloc(24000 * 2);
      for (let i = 0; i < 24000; i += 1) whole.writeInt16LE(Math.round(Math.sin(i / 7) * 20000), i * 2);
      const render = (name, feed) => {
        const track = createInterviewerTrack({ sampleRate: 24000 });
        feed(track);
        track.started('a', 100);
        track.paused('a', 300, 400);
        track.resumed('a', 700);
        track.ended('a', 900, 1500);
        const out = path.join(dir, name);
        track.finalize(out, { durationMs: 1800, fs });
        return fs.readFileSync(out);
      };
      const reference = render('whole.wav', track => track.addUtterance('a', whole, 24000));
      // Odd-sized chunks split samples across boundaries, as a stream does.
      const chunked = render('chunked.wav', track => {
        track.appendUtterance('a', Buffer.alloc(0), 24000);
        for (let at = 0; at < whole.length; at += 1001) track.appendUtterance('a', whole.subarray(at, at + 1001), 24000);
      });
      assert.ok(chunked.equals(reference), 'chunked input renders the same bytes as the whole line');
      // Bytes appended after a whole line, and a render between appends, keep what came before.
      const mixed = render('mixed.wav', track => {
        track.addUtterance('a', whole.subarray(0, 5000), 24000);
        track.appendUtterance('a', whole.subarray(5000, 20001), 24000);
        track.appendUtterance('a', whole.subarray(20001), 24000);
      });
      assert.ok(mixed.equals(reference), 'appending after addUtterance keeps the earlier audio');
    },
  },
  {
    name: 'practice call audio: track writer aligns played spans to the helper timeline sample by sample',
    run() {
      const dir = tempDir();
      const quantize = value => Math.round(Math.max(-1, Math.min(1, value)) * 32767) / 32768;
      const out = path.join(dir, 'interviewer.wav');
      const track = createInterviewerTrack({ sampleRate: 24000 });
      track.addUtterance('first', int16Pcm(24000, 0.5), 24000);
      track.started('first', 100);
      track.ended('first', 600, 700);
      track.addUtterance('second', int16Pcm(24000, 0.25), 24000);
      track.started('second', 500);
      track.paused('second', 400, 900);
      track.resumed('second', 1200);
      track.ended('second', 1000, 2200);
      const result = track.finalize(out, { durationMs: 2000, fs });
      assert.equal(result.sampleRate, 24000);
      const { sampleRate, samples } = readWav(out);
      assert.equal(sampleRate, 24000);
      assert.equal(samples.length, 48000, 'two seconds at 24 kHz');
      const expected = new Float32Array(48000);
      const place = (startMs, endMs, value) => {
        for (let i = Math.round(startMs * 24); i < Math.min(expected.length, Math.round(endMs * 24)); i += 1) expected[i] += value;
      };
      place(100, 700, 0.5);
      place(500, 900, 0.25);
      place(1200, 1800, 0.25);
      for (let i = 0; i < samples.length; i += 1) assert.equal(samples[i], quantize(expected[i]), `synthetic sample ${i} differs`);

      // A 16 kHz utterance is linearly resampled onto the 24 kHz timeline.
      const resampledPath = path.join(dir, 'resampled.wav');
      const resampled = createInterviewerTrack({ sampleRate: 24000 });
      resampled.addUtterance('low', int16Pcm(1600, 0.4), 16000);
      resampled.started('low', 0);
      resampled.finalize(resampledPath, { durationMs: 200, fs });
      const low = readWav(resampledPath);
      assert.equal(low.samples.length, 4800);
      assert.equal(low.samples[0], quantize(0.4));
      assert.equal(low.samples[2399], quantize(0.4));
      assert.equal(low.samples[2400], 0, 'the 100 ms utterance ends there');
      assert.equal(low.samples[4799], 0);

      // Overlapping utterances are summed and clipped to full scale.
      const loudPath = path.join(dir, 'overlap.wav');
      const loud = createInterviewerTrack({ sampleRate: 24000 });
      loud.addUtterance('a', int16Pcm(2400, 0.8), 24000);
      loud.addUtterance('b', int16Pcm(2400, 0.8), 24000);
      loud.started('a', 0);
      loud.started('b', 0);
      loud.finalize(loudPath, { durationMs: 100, fs });
      const clipped = readWav(loudPath);
      assert.equal(clipped.samples.length, 2400);
      for (const value of clipped.samples) assert.equal(value, 32767 / 32768, 'summed overlap clips at full scale');
    },
  },
  {
    name: 'practice call audio: mixdown upsamples the candidate, soft clips and reports the longer duration',
    run() {
      const dir = tempDir();
      const candidatePath = writeWav(path.join(dir, 'candidate.wav'), new Float32Array(4800).fill(0.2), 16000);
      const interviewerPath = writeWav(path.join(dir, 'interviewer.wav'), new Float32Array(4800).fill(0.3), 24000);
      const outPath = path.join(dir, 'mix.wav');
      const result = mixTracks({ candidatePath, interviewerPath, outPath, fs });
      assert.equal(result.durationMs, 300, 'the longer of the two tracks');
      const mixed = readWav(outPath);
      assert.equal(mixed.sampleRate, 24000);
      assert.equal(mixed.samples.length, 7200);
      const candidateValue = readWav(candidatePath).samples[0];
      const interviewerValue = readWav(interviewerPath).samples[0];
      for (let i = 0; i < 7200; i += 1) {
        const expected = Math.tanh(i < 4800 ? candidateValue + interviewerValue : candidateValue);
        assert.ok(Math.abs(mixed.samples[i] - expected) <= 2 / 32768, `mix sample ${i} ${mixed.samples[i]} vs ${expected}`);
      }
      const loudOut = path.join(dir, 'loud.wav');
      const loud = mixTracks({
        candidatePath: writeWav(path.join(dir, 'loud-candidate.wav'), new Float32Array(1600).fill(0.9), 16000),
        interviewerPath: writeWav(path.join(dir, 'loud-interviewer.wav'), new Float32Array(2400).fill(0.9), 24000),
        outPath: loudOut, fs,
      });
      assert.equal(loud.durationMs, 100);
      const clipped = readWav(loudOut);
      for (const value of clipped.samples) {
        assert.ok(value < 1, 'soft clip stays inside full scale');
        assert.ok(Math.abs(value - Math.tanh(1.8)) <= 2 / 32768, `soft clipped ${value}`);
      }
    },
  },
  {
    name: 'practice call audio: wav reader follows a still growing helper file and clamps to written audio',
    run() {
      const dir = tempDir();
      const file = path.join(dir, 'candidate.wav');
      writeWav(file, new Float32Array(0), 16000);
      const reader = openGrowingWav(file, { fs });
      assert.equal(reader.sampleRate, 16000);
      assert.equal(reader.writtenMs(), 0);
      assert.equal(reader.readMs(0, 100).length, 0, 'nothing written yet');
      const block = (value, frames) => {
        const bytes = Buffer.alloc(frames * 2);
        for (let i = 0; i < frames; i += 1) bytes.writeInt16LE(Math.round(value * 32768), i * 2);
        return bytes;
      };
      fs.appendFileSync(file, block(0.5, 760));
      assert.equal(reader.writtenMs(), 47.5);
      const first = reader.readMs(0, 47.5);
      assert.equal(first.length, 760);
      assert.equal(first[0], 0.5);
      fs.appendFileSync(file, block(0.25, 760));
      assert.equal(reader.writtenMs(), 95);
      const whole = reader.readMs(0, 1000);
      assert.equal(whole.length, 1520, 'reads clamp to the bytes written so far');
      assert.equal(whole[759], 0.5);
      assert.equal(whole[760], 0.25);
      const middle = reader.readMs(40, 55);
      assert.equal(middle.length, 240, '15 ms of audio crossing the block boundary');
      assert.equal(middle.slice(0, 120).filter(value => value !== 0.5).length, 0, 'first half is the 0.5 block');
      assert.equal(middle.slice(120).filter(value => value !== 0.25).length, 0, 'second half is the 0.25 block');
      reader.close();
    },
  },
  {
    name: 'practice call audio: call metrics score a synthetic transcript per answer and across the call',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Tell me about a synthetic project.', startMs: 0, endMs: 3000 },
        { speaker: 'candidate', text: 'one two three four five six seven eight nine ten', startMs: 4000, endMs: 40000 },
        { speaker: 'interviewer', text: 'And a longer synthetic question?', startMs: 41000, endMs: 43000 },
        { speaker: 'candidate', text: 'alpha beta gamma delta epsilon', startMs: 45000, endMs: 230000 },
        { speaker: 'candidate', channel: 'chat', text: 'typed note here', startMs: 240000, endMs: 245000 },
        { speaker: 'interviewer', text: 'What about the end?', startMs: 250000, endMs: 254000 },
        { speaker: 'candidate', text: 'sorry could you say that again', startMs: 253000, endMs: 258000 },
      ];
      const prosodyByTurn = {
        1: { speechMs: 30000, pauses: [{ startMs: 10000, endMs: 11200 }, { startMs: 20000, endMs: 23000 }], pitchRangeSt: 10, loudnessDb: -20 },
        3: { speechMs: 100000, pauses: [{ startMs: 60000, endMs: 61500 }], pitchRangeSt: 8, loudnessDb: -22 },
        6: { speechMs: 4000, pauses: [], pitchRangeSt: 9, loudnessDb: -21 },
      };
      const metrics = callMetrics({ transcript, candidateProsodyByTurn: prosodyByTurn, baselineSnapshot: { pitchRangeSt: 8, loudnessDb: -20 } });
      assert.equal(metrics.answerCount, 3);
      assert.equal(metrics.typedAnswerCount, 1);
      assert.deepEqual(metrics.typedAnswers, [{ startMs: 240000, endMs: 245000, wordCount: 3, text: 'typed note here' }]);
      const [first, second, third] = metrics.answers;
      assert.equal(first.wordsPerMinute, 16.7, '10 synthetic words over the 36 s the answer ran (wall clock, pauses included)');
      assert.equal(first.fastest20sWindowWpm, 18);
      assert.equal(first.pausesOver1s, 2);
      assert.equal(first.pausesOver2s, 1);
      assert.equal(first.longestPauseMs, 3000);
      assert.equal(first.responseLatencyMs, 1000);
      assert.equal(first.longAnswer, false);
      assert.equal(first.pitchRangeDeltaSt, 2);
      assert.equal(first.loudnessDeltaDb, 0);
      assert.equal(second.wordsPerMinute, 1.6, '5 words over 185 s of answer');
      assert.equal(second.articulationWpm, 3, 'the voiced-time rate is kept apart');
      assert.equal(second.longAnswer, true, '185 s is over the two minute flag');
      assert.equal(second.responseLatencyMs, 2000);
      assert.equal(second.pausesOver1s, 1);
      assert.equal(second.pausesOver2s, 0);
      assert.equal(third.wordsPerMinute, 72);
      assert.equal(third.fastest20sWindowWpm, 72, 'a short answer is one window');
      assert.equal(third.responseLatencyMs, 0, 'negative latency clamps to zero');
      assert.equal(metrics.talkRatio, 0.962);
      assert.equal(metrics.candidateTalkMs, 226000, 'spoken answer spans, on the same wall-clock basis as the interviewer');
      assert.equal(metrics.interviewerTalkMs, 9000);
      assert.deepEqual(metrics.candidateInterruptions, [{
        turnIndex: 6, atMs: 253000, interviewerFirstIndex: 5, interviewerEndMs: 254000, overlapMs: 1000, beforeQuestionFinished: true,
      }]);
      assert.equal(metrics.longAnswerCount, 1);
      assert.equal(metrics.pausesOver1s, 3);
      assert.equal(metrics.pausesOver2s, 1);
      assert.equal(metrics.fastest20sWindowWpm, 72);
      const runOf = candidateStartMs => callMetrics({
        transcript: [
          { speaker: 'interviewer', text: 'Before we start, a quick note.', startMs: 0, endMs: 4000 },
          { speaker: 'interviewer', text: 'Tell me about a hard project.', startMs: 5000, endMs: 9000 },
          { speaker: 'candidate', text: 'Sure, so', startMs: candidateStartMs, endMs: candidateStartMs + 3000 },
        ],
      }).candidateInterruptions[0];
      assert.equal(runOf(2000).beforeQuestionFinished, false, 'started over earlier interviewer speech: talked over');
      assert.equal(runOf(7000).beforeQuestionFinished, true, 'started inside the question itself');
      assert.equal(runOf(4500).beforeQuestionFinished, true, 'started in a gap before the question ended');
      const backchannel = callMetrics({
        transcript: [
          { speaker: 'interviewer', text: 'Synthetic question, still going.', startMs: 0, endMs: 5000 },
          { speaker: 'candidate', text: 'mm-hm', startMs: 1000, endMs: 1400, acknowledgement: true },
        ],
      });
      assert.equal(backchannel.interruptionCount, 0, 'acknowledgements are not interruptions');
    },
  },
  {
    name: 'practice call audio: no response latency after an interviewer line that asked nothing',
    run() {
      const statement = { speaker: 'interviewer', statement: true, text: 'Synthetic statement.', startMs: 0, endMs: 20000 };
      const answer = { speaker: 'candidate', text: 'Synthetic reaction here.', startMs: 38000, endMs: 45000 };
      assert.equal(callMetrics({ transcript: [statement, answer] }).answers[0].responseLatencyMs, null);
      // The interviewer picked it up with a question: that question is what the answer responds to.
      const followUp = { speaker: 'interviewer', text: 'Did that answer it?', startMs: 25000, endMs: 27000 };
      assert.equal(callMetrics({ transcript: [statement, followUp, answer] }).answers[0].responseLatencyMs, 0 + 38000 - 27000);
    },
  },
  {
    name: 'practice call audio: response latency leaves out paused time and ignores overlay back-channels',
    run() {
      const question = { speaker: 'interviewer', text: 'Synthetic question.', startMs: 0, endMs: 20000 };
      const answer = { speaker: 'candidate', text: 'Synthetic answer here.', startMs: 50000, endMs: 60000 };
      const plain = callMetrics({ transcript: [question, answer] });
      assert.equal(plain.answers[0].responseLatencyMs, 30000);
      // A pause inside the gap (and one that starts before the question ended, and one after the answer began) counts only where it overlaps.
      const paused = callMetrics({
        transcript: [question, answer],
        pauseSpans: [{ startMs: 25000, endMs: 45000 }, { startMs: 15000, endMs: 22000 }, { startMs: 49000, endMs: 70000 }],
      });
      assert.equal(paused.answers[0].responseLatencyMs, 30000 - 20000 - 2000 - 1000);
      assert.equal(callMetrics({ transcript: [question, answer], pauseSpans: [{ startMs: 0, endMs: 100000 }] }).answers[0].responseLatencyMs, 0, 'clamped at zero');
      // A colleague's "Hi" laid over the question ends mid-question: latency runs from the question's real end.
      const overlaid = callMetrics({
        transcript: [question, { speaker: 'interviewer', overlay: true, text: 'Hi.', startMs: 11000, endMs: 11000 }, answer],
      });
      assert.equal(overlaid.answers[0].responseLatencyMs, 30000);
      const overlayFirst = callMetrics({
        transcript: [{ speaker: 'interviewer', overlay: true, text: 'Hi.', startMs: 1000, endMs: 1000 }, question, answer],
      });
      assert.equal(overlayFirst.answers[0].responseLatencyMs, 30000);
      // A back-channel from the candidate right after the question still measures from the question's end.
      const acked = callMetrics({
        transcript: [question, { speaker: 'candidate', acknowledgement: true, text: 'Mm-hm.', startMs: 20500, endMs: 21000 }, answer],
      });
      assert.equal(acked.answers.at(-1).responseLatencyMs, 30000);
    },
  },
  {
    name: 'practice call audio: an answer the AI voice gave is measured like any other answer',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Synthetic question one.', startMs: 0, endMs: 10000 },
        { speaker: 'candidate', voiced: true, generated: true, text: 'Say it. Say it. Plan two words.', sentText: 'Say it. Plan two words.', startMs: 15000, endMs: 20000 },
        { speaker: 'interviewer', text: 'Synthetic question two.', startMs: 21000, endMs: 30000 },
        { speaker: 'candidate', text: 'one two three four five six', startMs: 33000, endMs: 39000 },
      ];
      const prosody = { 1: [{ speechMs: 4000, pitchRangeSt: 9, loudnessDb: -20, pauses: [{ startMs: 16000, endMs: 17500 }] }], 3: [{ speechMs: 5000, pauses: [] }] };
      const metrics = callMetrics({ transcript, candidateProsodyByTurn: prosody, baselineSnapshot: { pitchRangeSt: 8, loudnessDb: -20 } });
      const [generated] = metrics.answers;
      assert.equal(generated.generatedOnly, undefined, 'no special flag');
      assert.equal(generated.wordCount, 5, 'the known sent words, not the repeating recogniser text');
      assert.equal(generated.responseLatencyMs, null, 'the wait before a line the aid wrote is the aid\'s, not the candidate\'s');
      assert.equal(generated.speechMs, 4000);
      assert.equal(generated.pausesOver1s, 1);
      assert.equal(metrics.responseLatencyMs, 3000, 'the median takes only the answer the candidate gave themselves');
      assert.equal(metrics.pausesOver1s, 1);
      assert.equal(metrics.candidateTalkMs, 11000, 'both answers count as talk time, by their spans like the interviewer\'s');
    },
  },
  {
    name: 'practice call audio: call-mwx0uj25: a voiced line\'s sent words are timed over its playback, not the shorter span the recogniser kept',
    run() {
      const sentText = 'Thanks, that helps. On your own team, when a pull request goes up for review, what do you and the other reviewers push hardest on before it gets merged?';
      const transcript = [
        { speaker: 'interviewer', text: 'Does that answer it?', startMs: 382500, endMs: 386400 },
        // The recogniser lost "Thanks, that helps.": its entry starts 1.9 s into the line.
        { speaker: 'candidate', voiced: true, generated: true, text: 'On your own team, when a pool request goes up for review, what do you and the other reviewers push hardest on before it gets merged?', sentText, lineSpans: [{ startMs: 386223, endMs: 396091 }], startMs: 388100, endMs: 395900 },
      ];
      const [answer] = callMetrics({ transcript }).answers;
      assert.equal(answer.startMs, 386223);
      assert.equal(answer.endMs, 396091);
      assert.equal(answer.wordCount, 29);
      assert.ok(answer.wordsPerMinute > 170 && answer.wordsPerMinute < 180, String(answer.wordsPerMinute));
      assert.ok(answer.fastest20sWindowWpm < 180, String(answer.fastest20sWindowWpm));
    },
  },
  {
    name: 'practice call audio: the gap between two generated lines is not the candidate\'s pause, a gap next to a live line is',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Question.', startMs: 0, endMs: 5000 },
        { speaker: 'candidate', generated: true, voiced: true, text: 'First line.', startMs: 6000, endMs: 9000 },
        { speaker: 'candidate', generated: true, voiced: true, text: 'Second line.', startMs: 13000, endMs: 16000 },
        { speaker: 'candidate', text: 'And a live word.', startMs: 20000, endMs: 22000 },
      ];
      const prosody = { 1: [{ startMs: 6000, endMs: 9000, speechMs: 2500, pauses: [] }], 2: [{ startMs: 13000, endMs: 16000, speechMs: 2500, pauses: [] }], 3: [{ startMs: 20000, endMs: 22000, speechMs: 1500, pauses: [] }] };
      const [answer] = callMetrics({ transcript, candidateProsodyByTurn: prosody }).answers;
      assert.equal(answer.pauseCount, 1, 'only the 4 s gap between the generated line and the live one');
      assert.equal(answer.longestPauseMs, 4000);
      assert.equal(answer.responseLatencyMs, null);
      const live = transcript.map(entry => ({ ...entry, generated: undefined }));
      assert.equal(callMetrics({ transcript: live, candidateProsodyByTurn: prosody }).answers[0].pauseCount, 2, 'without the aid both gaps are pauses');
      assert.equal(callMetrics({ transcript: live, candidateProsodyByTurn: prosody }).answers[0].responseLatencyMs, 1000);
      const liveFirst = callMetrics({ transcript: [transcript[0], { speaker: 'candidate', text: 'Live.', startMs: 7000, endMs: 9000 }, transcript[2]], candidateProsodyByTurn: { 1: [{ startMs: 7000, endMs: 9000, speechMs: 1500, pauses: [] }], 2: prosody[2] } }).answers[0];
      assert.equal(liveFirst.responseLatencyMs, 2000, 'an answer that starts live keeps its response time');
    },
  },
  {
    name: 'practice call audio: a silence inside one generated line is a pause, the gap between two lines is not',
    run() {
      const prosody = { 0: [[6000, 9000], [10500, 12000], [15000, 17000]].map(([startMs, endMs]) => ({ startMs, endMs, speechMs: endMs - startMs, pauses: [] })) };
      const entry = { speaker: 'candidate', generated: true, voiced: true, text: 'one two three four', startMs: 6000, endMs: 17000,
        lineSpans: [{ startMs: 5900, endMs: 12300 }, { startMs: 14900, endMs: 17200 }] };
      const [answer] = callMetrics({ transcript: [entry], candidateProsodyByTurn: prosody }).answers;
      assert.equal(answer.pauseCount, 1, 'the 1.5 s inside the first line');
      assert.equal(answer.activeMs, 8000, 'only the 3 s between the lines comes off the clock');
    },
  },
  {
    name: 'practice call audio: pace leaves out the delivery gap between two generated lines but keeps the same gap in a live answer',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Question.', startMs: 0, endMs: 5000 },
        { speaker: 'candidate', generated: true, voiced: true, text: 'one two three', startMs: 6000, endMs: 9000 },
        { speaker: 'candidate', generated: true, voiced: true, text: 'four five six', startMs: 12000, endMs: 15000 },
      ];
      const prosody = { 1: [{ startMs: 6000, endMs: 9000, speechMs: 2500, pauses: [] }], 2: [{ startMs: 12000, endMs: 15000, speechMs: 2500, pauses: [] }] };
      const [aid] = callMetrics({ transcript, candidateProsodyByTurn: prosody }).answers;
      assert.equal(aid.durationMs, 9000);
      assert.equal(aid.activeMs, 6000, 'the 3 s between the two generated lines is not the candidate\'s time');
      assert.equal(aid.wordsPerMinute, 60, '6 words over 6 s');
      assert.equal(aid.fastest20sWindowWpm, 60);
      const live = transcript.map(entry => ({ ...entry, generated: undefined, voiced: undefined }));
      const [own] = callMetrics({ transcript: live, candidateProsodyByTurn: prosody }).answers;
      assert.equal(own.wordsPerMinute, 40, 'the same gap in a live answer stays on the wall clock');
      // A pause through the gap is taken off once, not twice.
      const [paused] = callMetrics({ transcript, candidateProsodyByTurn: prosody, pauseSpans: [{ startMs: 9000, endMs: 12000 }] }).answers;
      assert.equal(paused.activeMs, 6000);
    },
  },
  {
    name: 'practice call audio: only the file modules touch fs and every module has its contract export',
    run() {
      const source = name => fs.readFileSync(new URL(`../../electron/practiceCall/audio/${name}`, import.meta.url), 'utf8');
      const pure = ['pitch.js', 'prosody.js', 'baseline.js', 'toneNote.js', 'floorBid.js', 'callMetrics.js'];
      for (const name of pure) {
        assert.equal(source(name).includes('node:fs'), false, `${name} must stay pure`);
        assert.equal(source(name).includes('require('), false, `${name} is ESM only`);
      }
      const contracts = {
        'wavReader.js': 'openGrowingWav',
        'pitch.js': 'trackPitch',
        'prosody.js': 'turnProsody',
        'baseline.js': 'createVoiceBaseline',
        'toneNote.js': 'composeVoiceNote',
        'floorBid.js': 'createFloorBidDetector',
        'trackWriter.js': 'createInterviewerTrack',
        'mixdown.js': 'mixTracks',
        'callMetrics.js': 'callMetrics',
      };
      for (const [name, exported] of Object.entries(contracts)) {
        const text = source(name);
        assert.ok(text.includes(`export function ${exported}`), `${name} exports ${exported}`);
        assert.ok(text.includes('export default'), `${name} has a default export`);
      }
      assert.ok(source('wavReader.js').includes('fs = nodeFs'), 'wavReader defaults to node:fs and accepts an injected fs');
      assert.ok(source('wavReader.js').includes('readPcm16Floats(fd, fs'), 'wavReader reads through the injected fs');
      assert.ok(source('wavFormat.js').includes('fs.readSync'), 'the shared frame reader reads through fs');
      assert.equal(source('mixdown.js').includes('node:fs'), false, 'mixdown touches only the fs it is given');
      assert.ok(source('mixdown.js').includes('mixTracks requires fs'), 'mixdown requires an injected fs');
      assert.ok(source('mixdown.js').includes('writeSync'), 'mixdown streams through fs');
      assert.ok(source('trackWriter.js').includes('writeSync'), 'trackWriter writes through the injected fs');
      assert.equal(source('trackWriter.js').includes('node:fs'), false, 'trackWriter only touches the fs it is given');
    },
  },
  {
    name: "practice call audio: mixdown resamples a 44.1 kHz interviewer onto the 24 kHz timeline",
    run() {
      const dir = tempDir();
      const candidatePath = writeWav(path.join(dir, "candidate.wav"), silence(100, 16000), 16000);
      const interviewer = concat(silence(100, 44100), new Float32Array(4410).fill(0.5), silence(200, 44100));
      const interviewerPath = writeWav(path.join(dir, "interviewer.wav"), interviewer, 44100);
      const outPath = path.join(dir, "mix.wav");
      const result = mixTracks({ candidatePath, interviewerPath, outPath, fs });
      assert.equal(result.durationMs, 400);
      const mixed = readWav(outPath);
      assert.equal(mixed.samples.length, 9600);
      let first = -1;
      let last = -1;
      for (let i = 0; i < mixed.samples.length; i += 1) {
        if (mixed.samples[i] > 0.2) { if (first < 0) first = i; last = i; }
      }
      assert.ok(first >= 2399 && first <= 2401, "tone starts at 100 ms, not 183.75 ms: " + first);
      assert.ok(last >= 4798 && last <= 4800, "tone ends at 200 ms: " + last);
    },
  },

  {
    // The ear has only ever been built with stand-ins. With its own default reader, prosody,
    // baseline and note parts (only the model worker is a stand-in here) it must still read
    // the recording and return plain values, never a function or a promise.
    name: 'practice ear works with its real default parts on a real recording file',
    async run() {
      const dir = tempDir();
      const file = path.join(dir, 'candidate.wav');
      const voiced = [];
      for (let i = 0; i < 6; i += 1) voiced.push(sine(140 + i * 10, 4000), silence(400));
      const total = voiced.reduce((sum, part) => sum + part.length, 0);
      const samples = new Float32Array(total);
      let at = 0;
      for (const part of voiced) { samples.set(part, at); at += part.length; }
      writeWav(file, samples, RATE);
      const seenByModel = [];
      const tones = [];
      const ear = createPracticeEar({
        candidatePath: file, minSpeechMs: 3000,
        inference: async () => ({
          endOfTurn: async chunk => { seenByModel.push(chunk.length); return 0.9; },
          tone: async () => ({ arousal: 0.6, dominance: 0.5, valence: 0.4 }),
          close() {},
        }),
        onToneSample: sample => tones.push(sample),
      });
      try {
        // A first answer can arrive before any end-of-turn check has opened the recording.
        ear.noteSpeech({ startMs: 0, endMs: 12000 });
        await ear.settle(5000);
        assert.ok(tones.length >= 1, 'tone samples were taken from the recording');
        assert.equal(await ear.endOfTurn(10000), 0.9);
        assert.equal(seenByModel[0], 8 * RATE, 'the model saw the last 8 s of real samples');
        ear.noteSpeech({ startMs: 12000, endMs: 24000 });
        await ear.settle(5000);
        const note = ear.voiceNote({ startMs: 12000, endMs: 24000 });
        assert.ok(note === null || typeof note === 'string', `voice note is text or nothing, got ${Object.prototype.toString.call(note)}`);
      } finally {
        ear.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  {
    name: 'practice ear: callers arriving together share one inference worker, and a worker that loads after close is closed',
    async run() {
      const dir = tempDir();
      const file = path.join(dir, 'candidate.wav');
      writeWav(file, concat(sine(150, 3000), silence(500)), RATE);
      let created = 0;
      let closedCount = 0;
      const ear = createPracticeEar({
        candidatePath: file, minSpeechMs: 3000,
        inference: async () => {
          created += 1;
          await new Promise(resolveLoaded => setTimeout(resolveLoaded, 20));
          return { endOfTurn: async () => 0.9, tone: async () => null, close() { closedCount += 1; } };
        },
      });
      try {
        const values = await Promise.all([ear.endOfTurn(3000), ear.endOfTurn(3000), ear.endOfTurn(3000)]);
        assert.deepEqual(values, [0.9, 0.9, 0.9]);
        assert.equal(created, 1, 'one worker serves every caller');
        ear.close();
        assert.equal(closedCount, 1);
      } finally {
        ear.close();
      }
      closedCount = 0;
      let loading;
      const loadStarted = new Promise(resolveStarted => { loading = resolveStarted; });
      const late = createPracticeEar({
        candidatePath: file,
        inference: async () => {
          loading();
          await new Promise(resolveLoaded => setTimeout(resolveLoaded, 20));
          return { endOfTurn: async () => 0.9, tone: async () => null, close() { closedCount += 1; } };
        },
      });
      try {
        const pendingValue = late.endOfTurn(3000);
        await loadStarted; // close() while the worker is loading (one closed earlier never loads it at all)
        late.close();
        assert.equal(await pendingValue, 0.5, 'a turn check that outlives close() answers neutrally');
        assert.equal(closedCount, 1, 'the worker that finished loading after close() was closed');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  {
    name: 'call metrics: only the candidate\'s own typed lines are typed answers, and a typed-only call measures no delivery',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Hi there', startMs: 0, endMs: 2000 },
        { speaker: 'interviewer', channel: 'chat', text: 'Link to the doc', startMs: 2500, endMs: 2500 },
        { speaker: 'candidate', channel: 'chat', acknowledgement: true, text: 'ok', startMs: 3000, endMs: 3000 },
        { speaker: 'candidate', channel: 'chat', text: 'I led the migration at Acme', startMs: 9000, endMs: 9000 },
      ];
      const metrics = callMetrics({ transcript });
      assert.equal(metrics.typedAnswerCount, 1, 'interviewer chat and acknowledgements are not typed answers');
      assert.equal(metrics.typedAnswers[0].text, 'I led the migration at Acme');
      assert.equal(metrics.typedOnly, true);
      assert.equal(metrics.answerCount, 0);
      assert.equal(metrics.interviewerTalkMs, 2000, 'typed interviewer messages add no talk time');
      const spoken = callMetrics({ transcript: [...transcript, { speaker: 'candidate', text: 'And then I spoke', startMs: 12000, endMs: 15000 }] });
      assert.equal(spoken.typedOnly, false);
      assert.equal(spoken.answerCount, 1);
    },
  },

  {
    name: 'call metrics: measured turns from the ear attach to the spoken answer they overlap in time',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Question', startMs: 0, endMs: 3000 },
        { speaker: 'candidate', text: 'one two three four five six', startMs: 4000, endMs: 10000 },
        { speaker: 'interviewer', text: 'Next', startMs: 11000, endMs: 12000 },
        { speaker: 'candidate', text: 'seven eight', startMs: 13000, endMs: 15000 },
      ];
      const turns = [
        { startMs: 4100, endMs: 9900, speechMs: 5000, pauses: [{ startMs: 6000, endMs: 8500 }] },
        { startMs: 13000, endMs: 15000, speechMs: 1500, pauses: [] },
        { startMs: 40000, endMs: 42000, speechMs: 1000, pauses: [] },
      ];
      const metrics = callMetrics({ transcript, candidateProsody: turns });
      assert.equal(metrics.answers[0].speechMs, 5000);
      assert.equal(metrics.answers[0].pausesOver2s, 1, 'the pause came from the turn that overlaps the first answer');
      assert.equal(metrics.answers[1].speechMs, 1500);
      assert.equal(metrics.answers[1].pauseCount, 0);
    },
  },

  {
    name: 'practice ear: keeps each measured turn with its pace from the segment word count, plus the baseline snapshot',
    async run() {
      const dir = tempDir();
      const file = path.join(dir, 'candidate.wav');
      const parts = [];
      for (let i = 0; i < 4; i += 1) parts.push(sine(140 + i * 10, 3000), silence(500));
      writeWav(file, concat(...parts), RATE);
      const ear = createPracticeEar({
        candidatePath: file, minSpeechMs: 3000,
        inference: async () => ({ endOfTurn: async () => 0.9, tone: async () => ({ arousal: 0.6, dominance: 0.5, valence: 0.4 }), close() {} }),
      });
      try {
        assert.deepEqual(ear.prosodyTurns(), []);
        assert.equal(ear.baselineSnapshot(), null);
        ear.noteSpeech({ startMs: 0, endMs: 7000, wordCount: 14 });
        await ear.settle(5000);
        ear.noteSpeech({ startMs: 7000, endMs: 14000, wordCount: 0 });
        await ear.settle(5000);
        const turns = ear.prosodyTurns();
        assert.deepEqual(turns.map(turn => [turn.startMs, turn.endMs]), [[0, 7000], [7000, 14000]], 'time order');
        const first = turns[0];
        assert.ok(first.speechMs > 0);
        assert.equal(first.wordsPerMinute, Math.round((14 / first.speechMs) * 60000 * 10) / 10, 'pace is words over speech time');
        assert.equal(turns[1].wordsPerMinute, 0, 'no word count, no pace claim');
        for (const key of ['pauseCount', 'longestPauseMs', 'pitchMedianHz', 'pitchRangeSt', 'loudnessDb', 'restarts']) assert.ok(key in first, `turn has ${key}`);
        const snapshot = ear.baselineSnapshot();
        assert.ok(snapshot && snapshot.turns === 1, 'only the first speech feeds the baseline');
        assert.ok(snapshot.wordsPerMinute > 0, 'the baseline now has a pace to compare against');
      } finally {
        ear.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  {
    name: 'practice call audio: cutting the lead drops exactly that much from each track and keeps both headers valid',
    async run() {
      const dir = tempDir();
      try {
        const candidate = path.join(dir, 'candidate.wav');
        const interviewer = path.join(dir, 'interviewer.wav');
        writeWav(candidate, new Float32Array([...silence(1000), ...sine(200, 500)]), RATE);
        writeWav(interviewer, new Float32Array([...silence(1000, 24000), ...sine(300, 250, 24000)]), 24000);
        assert.deepEqual(trimWavStart({ paths: [candidate, interviewer], startMs: 1000 }), { trimmedMs: 1000 });
        const first = readWav(candidate);
        const second = readWav(interviewer);
        assert.equal(first.samples.length, RATE / 2, 'the candidate track keeps its 500 ms of sound');
        assert.equal(second.samples.length, 24000 / 4, 'the interviewer track keeps its 250 ms of sound');
        assert.ok(Math.abs(first.samples[20]) > 0.2, 'the sound now starts at the beginning');
        assert.equal(fs.statSync(candidate).size, 44 + first.samples.length * 2, 'the header sizes match the file');
        // A track that is not a WAV stops the cut before either file is rewritten.
        const broken = path.join(dir, 'broken.wav');
        fs.writeFileSync(broken, Buffer.from('not audio'));
        const before = fs.statSync(candidate).size;
        assert.throws(() => trimWavStart({ paths: [candidate, broken], startMs: 100 }), /not a RIFF/u);
        assert.equal(fs.statSync(candidate).size, before, 'the good track is left alone');
        assert.deepEqual(trimWavStart({ paths: [candidate], startMs: 0 }), { trimmedMs: 0 });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  },

  {
    name: 'practice call audio: cutting the end keeps exactly the first endMs of each track and a header that matches',
    async run() {
      const dir = tempDir();
      try {
        const candidate = path.join(dir, 'candidate.wav');
        const interviewer = path.join(dir, 'interviewer.wav');
        writeWav(candidate, new Float32Array([...sine(200, 500), ...silence(1500)]), RATE);
        writeWav(interviewer, new Float32Array([...sine(300, 400, 24000), ...silence(1700, 24000)]), 24000);
        assert.deepEqual(trimWavEnd({ paths: [candidate, interviewer], endMs: 1000 }), { endMs: 1000 });
        const first = readWav(candidate);
        const second = readWav(interviewer);
        assert.equal(first.samples.length, RATE, 'the candidate track is one second long');
        assert.equal(second.samples.length, 24000, 'the interviewer track is one second long');
        assert.ok(Math.abs(first.samples[20]) > 0.2, 'the start of the sound is untouched');
        assert.equal(fs.statSync(candidate).size, 44 + RATE * 2, 'the file is the header plus one second of samples');
        const header = fs.readFileSync(candidate);
        assert.equal(header.readUInt32LE(4), 36 + RATE * 2, 'the RIFF size matches');
        assert.equal(header.readUInt32LE(40), RATE * 2, 'the data size matches');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  },

  {
    name: 'practice call audio: cutting the end leaves a shorter track as it is, and a track that is not a WAV stops the cut before any file is rewritten',
    async run() {
      const dir = tempDir();
      try {
        const candidate = path.join(dir, 'candidate.wav');
        const short = path.join(dir, 'short.wav');
        writeWav(candidate, new Float32Array([...sine(200, 2000)]), RATE);
        writeWav(short, new Float32Array([...sine(200, 300)]), RATE);
        const shortBefore = fs.readFileSync(short);
        trimWavEnd({ paths: [candidate, short], endMs: 1000 });
        assert.equal(readWav(candidate).samples.length, RATE, 'the long track is cut');
        assert.ok(fs.readFileSync(short).equals(shortBefore), 'the shorter track is byte for byte the same');
        const broken = path.join(dir, 'broken.wav');
        fs.writeFileSync(broken, Buffer.from('not audio'));
        const before = fs.readFileSync(candidate);
        assert.throws(() => trimWavEnd({ paths: [candidate, broken], endMs: 100 }), /not a RIFF/u);
        assert.ok(fs.readFileSync(candidate).equals(before), 'the good track is not rewritten');
        assert.throws(() => trimWavEnd({ paths: [], endMs: 100 }), /no tracks/u);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  },


  {
    name: 'resample: 24 kHz and 44.1 kHz voice audio comes out at 16 kHz with the same length in time and the same pitch',
    run() {
      for (const rate of [24000, 44100]) {
        const out = pcm16To16k(pcm16(sine(200, 1000, rate)), rate);
        assert.ok(Math.abs(out.length - 16000) <= 1, `${rate} Hz: one second stays one second`);
        assert.ok(Math.abs(crossings(out) - 200) <= 2, `${rate} Hz: 200 Hz stays 200 Hz`);
        const peak = out.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
        assert.ok(peak > 0.25 && peak < 0.35, `${rate} Hz: level kept (${peak})`);
      }
      // Energy above the new Nyquist is filtered out, not folded down into the band.
      const high = resample(sine(11000, 500, 44100), 44100, 16000);
      assert.ok(high.reduce((max, value) => Math.max(max, Math.abs(value)), 0) < 0.15, 'a 11 kHz tone is attenuated rather than aliased');
      assert.equal(resample(new Float32Array(0), 24000).length, 0);
      assert.equal(resample(Float32Array.of(0.1, 0.2), 16000).length, 2, 'already 16 kHz');
      assert.throws(() => resample(Float32Array.of(0.1), 0, 16000), RangeError);
    },
  },

  {
    name: 'practice ear: an AI-voice line is measured from its own audio against a baseline of its own, never the microphone baseline',
    async run() {
      const dir = tempDir();
      const file = path.join(dir, 'candidate.wav');
      writeWav(file, concat(sine(150, 3000), silence(300)), RATE);
      const tones = [];
      const toneCalls = [];
      // Like the real worker, the stand-in takes the chunk's buffer, which empties every view of it here.
      const ear = createPracticeEar({
        candidatePath: file, minSpeechMs: 5000, voicedMinSpeechMs: 5000,
        inference: async () => ({ endOfTurn: async () => 0.9, tone: async chunk => { toneCalls.push(chunk.length); structuredClone(chunk.buffer, { transfer: [chunk.buffer] }); return { arousal: 0.5, dominance: 0.5, valence: 0.5 }; }, close() {} }),
        onToneSample: sample => tones.push(sample),
      });
      try {
        // The microphone feeds its baseline first.
        ear.noteSpeech({ startMs: 0, endMs: 3000, wordCount: 8 });
        await ear.settle(5000);
        const micBefore = JSON.stringify(ear.baselineSnapshot());
        const micTones = tones.length;
        assert.equal(ear.voicedBaselineSnapshot(), null, 'no voiced line measured yet');
        // Three lines at 24 kHz: 10, 10 and 30 words over three seconds each.
        const lines = [['a', 10], ['b', 10], ['c', 30]];
        lines.forEach(([id, wordCount]) => ear.prepareVoiced({ id, pcm: pcm16(voiceLine(3000, 24000, 220)), sampleRate: 24000, wordCount }));
        await ear.settle(5000);
        assert.ok(toneCalls.every(length => length >= 15000 && length <= 16000 * 6), 'the tone model gets 16 kHz chunks');
        const first = await ear.voicedNote({ id: 'a', startMs: 10000, endMs: 13000, heardMs: 3000 });
        assert.equal(first, null, 'the synthetic baseline is not ready after 3 s of its speech');
        const second = await ear.voicedNote({ id: 'b', startMs: 14000, endMs: 17000, heardMs: 3000 });
        assert.equal(second, null, 'ready, but the line sits on the baseline');
        const pendingThird = ear.voicedNote({ id: 'c', startMs: 18000, endMs: 21000, heardMs: 3000 });
        await ear.settle(5000);
        assert.ok(ear.prosodyTurns().some(turn => turn.startMs === 18000 && turn.voiced), 'settle() waits for a voiced note, so the record has its line');
        const third = await pendingThird;
        assert.match(third, /faster than your usual pace/u, 'a faster line is noted against the synthetic voice\'s own pace');
        assert.equal(JSON.stringify(ear.baselineSnapshot()), micBefore, 'the microphone baseline never moved');
        const voiced = ear.voicedBaselineSnapshot();
        assert.equal(voiced.turns, 2, 'only the first speech (up to the threshold) defines the synthetic baseline');
        assert.ok(voiced.pitchMedianHz > 190 && voiced.pitchMedianHz < 250, `its pitch is the synthetic voice's, not the microphone's (${voiced.pitchMedianHz})`);
        // The call record holds the measured lines, marked, on the transcript timeline.
        const turns = ear.prosodyTurns();
        assert.deepEqual(turns.map(turn => [turn.startMs, turn.endMs, turn.voiced === true]), [[0, 3000, false], [10000, 13000, true], [14000, 17000, true], [18000, 21000, true]]);
        assert.equal(turns[3].wordCount, 30);
        assert.ok(turns[3].wordsPerMinute > 0);
        assert.ok(turns[1].pitchMedianHz > 190, 'measured on the 24 kHz audio after conversion');
        const samples = tones.slice(micTones);
        assert.ok(samples.length >= 3 && samples.every(sample => sample.voiced === true), 'voiced tone samples reach the call record');
        assert.ok(samples.every(sample => sample.atMs >= 10000 && sample.endMs <= 21000), 'on the transcript timeline');
        assert.equal(ear.toneSamples().length, tones.length, 'toneSamples lists both');
        // The microphone's own note never uses a voiced sample.
        assert.equal(ear.voiceNote({ startMs: 0, endMs: 3000, wordCount: 8 }), null);
      } finally {
        ear.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  },

  {
    name: 'practice ear: a voiced note covers only the heard part of a cut-off line; unknown ids, bad input and a closed ear give null without throwing',
    async run() {
      const ear = createPracticeEar({
        candidatePath: path.join(os.tmpdir(), 'no-such-candidate.wav'), minSpeechMs: 1000,
        inference: async () => ({ endOfTurn: async () => 0.9, tone: async () => ({ arousal: 0.5, dominance: 0.5, valence: 0.5 }), close() {} }),
      });
      try {
        assert.equal(await ear.voicedNote({ id: 'never', startMs: 0, endMs: 1000, heardMs: 500 }), null, 'unknown id');
        assert.doesNotThrow(() => ear.prepareVoiced());
        assert.doesNotThrow(() => ear.prepareVoiced({ id: 'x', pcm: null, sampleRate: 24000 }));
        assert.doesNotThrow(() => ear.prepareVoiced({ id: 'y', pcm: Buffer.alloc(8), sampleRate: 0 }));
        ear.prepareVoiced({ id: 'cut', pcm: pcm16(concat(voiceLine(2000, 24000), silence(2000, 24000))), sampleRate: 24000, wordCount: 20 });
        await ear.settle(5000);
        assert.equal(await ear.voicedNote({ id: 'cut', startMs: 5000, endMs: 9000, heardMs: 2000 }), null);
        const turn = ear.prosodyTurns()[0];
        assert.deepEqual([turn.startMs, turn.endMs], [5000, 9000]);
        assert.equal(turn.wordCount, 10, 'half the line was heard: half its words');
        assert.ok(turn.speechMs > 1500 && turn.speechMs <= 2000, `speech time of the heard 2 s only (${turn.speechMs})`);
        assert.equal(await ear.voicedNote({ id: 'cut', startMs: 5000, endMs: 5000 }), null, 'an empty span');
        assert.equal(ear.prosodyTurns().length, 1, 'asking again does not add a second turn');
      } finally { ear.close(); }
      assert.equal(await ear.voicedNote({ id: 'cut', startMs: 5000, endMs: 9000, heardMs: 2000 }), null, 'closed');
      assert.doesNotThrow(() => ear.prepareVoiced({ id: 'late', pcm: pcm16(sine(200, 500, 24000)), sampleRate: 24000 }));
    },
  },

  {
    name: 'practice ear: settle waits for voiced tone work, a note is not held up past a slow model, and the late tone still lands in the record',
    async run() {
      let release;
      const gate = new Promise(resolveGate => { release = resolveGate; });
      const tones = [];
      const ear = createPracticeEar({
        candidatePath: path.join(os.tmpdir(), 'no-such-candidate.wav'), minSpeechMs: 1000,
        inference: async () => ({ endOfTurn: async () => 0.9, tone: async () => { await gate; return { arousal: 0.4, dominance: 0.4, valence: 0.4 }; }, close() {} }),
        onToneSample: sample => tones.push(sample),
      });
      try {
        ear.prepareVoiced({ id: 'slow', pcm: pcm16(voiceLine(2500, 24000, 180)), sampleRate: 24000, wordCount: 6 });
        const started = Date.now();
        await ear.settle(60);
        assert.ok(Date.now() - started >= 50, 'settle waited for the voiced work until its timeout');
        assert.deepEqual(tones, []);
        const pending = ear.voicedNote({ id: 'slow', startMs: 0, endMs: 2500, heardMs: 2500 });
        release();
        assert.equal(await pending, null);
        await ear.settle(2000);
        assert.ok(tones.length >= 1 && tones.every(sample => sample.voiced === true), 'the tone arrived and was recorded once');
        const count = tones.length;
        await ear.voicedNote({ id: 'slow', startMs: 0, endMs: 2500, heardMs: 2500 });
        assert.equal(tones.length, count, 'a second note does not record the same tone again');
      } finally { ear.close(); }
    },
  },

  {
    name: 'call metrics: a voiced chat line is a spoken answer, never a typed one, and a typed line stays typed',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Tell me about a mistake.', startMs: 0, endMs: 3000 },
        { speaker: 'candidate', text: 'The short version is that I was wrong about the cache and we fixed it together', channel: 'chat', voiced: true, startMs: 5000, endMs: 11000 },
        { speaker: 'interviewer', text: 'And the number?', startMs: 12000, endMs: 13000 },
        { speaker: 'candidate', text: 'Forty two percent', channel: 'chat', startMs: 14000, endMs: 14000 },
      ];
      const prosody = [{ startMs: 5000, endMs: 11000, speechMs: 5000, pitchRangeSt: 6, loudnessDb: -20, pauses: [{ startMs: 7000, endMs: 8500 }], voiced: true }];
      const metrics = callMetrics({ transcript, candidateProsody: prosody, baselineSnapshot: { pitchRangeSt: 1, loudnessDb: -40 }, voicedBaselineSnapshot: { pitchRangeSt: 4, loudnessDb: -22 } });
      assert.equal(metrics.answerCount, 1);
      assert.equal(metrics.typedAnswerCount, 1, 'only the unvoiced line is typed');
      assert.equal(metrics.typedOnly, false);
      const answer = metrics.answers[0];
      assert.equal(answer.speechMs, 5000, 'talk time from the measured prosody');
      assert.equal(answer.wordCount, 16);
      assert.equal(answer.wordsPerMinute, 160, 'pace over the 6 s the line ran');
      assert.equal(answer.articulationWpm, 192, 'the rate over its 5 s of voiced time');
      assert.equal(answer.pausesOver1s, 1);
      assert.equal(answer.responseLatencyMs, 2000, 'latency from transcript times');
      assert.equal(answer.pitchRangeDeltaSt, 2, 'compared with the synthetic baseline, not the microphone one');
      assert.equal(answer.loudnessDeltaDb, 2);
      assert.equal(metrics.candidateTalkMs, 6000, 'the span of the line, the same basis as the interviewer');
      const voicedOnly = callMetrics({ transcript: transcript.slice(0, 2) });
      assert.equal(voicedOnly.typedOnly, false, 'a call answered only by voice is not typed-only');
      assert.equal(voicedOnly.typedAnswerCount, 0);
      const typedOnly = callMetrics({ transcript: [transcript[0], transcript[3]] });
      assert.equal(typedOnly.typedOnly, true);
    },
  },

  {
    name: 'call metrics: a candidate line the interviewer cut in on is counted, spoken live or by voice',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'Go on.', startMs: 0, endMs: 1000 },
        { speaker: 'candidate', text: 'So first I', channel: 'chat', voiced: true, interrupted: true, cutOffBy: 'interviewer', startMs: 2000, endMs: 4000 },
        { speaker: 'interviewer', text: 'Sorry, quickly.', startMs: 3800, endMs: 5000 },
        { speaker: 'candidate', text: 'Right', interrupted: true, cutOffBy: 'interviewer', startMs: 6000, endMs: 7000 },
        { speaker: 'candidate', text: 'Fine', interrupted: true, startMs: 8000, endMs: 9000 },
      ];
      const metrics = callMetrics({ transcript });
      assert.deepEqual(metrics.interviewerCutIns.map(item => item.turnIndex), [1, 3]);
      assert.equal(metrics.interviewerCutInCount, 2);
    },
  },

  {
    name: 'call metrics: measured turns attach to a voiced chat line they overlap, not to a typed one',
    run() {
      const transcript = [
        { speaker: 'candidate', text: 'spoken by the voice', channel: 'chat', voiced: true, startMs: 1000, endMs: 5000 },
        { speaker: 'candidate', text: 'typed', channel: 'chat', startMs: 6000, endMs: 6000 },
      ];
      const byEntry = prosodyByEntry(transcript, [{ startMs: 1000, endMs: 5000, speechMs: 3000 }, { startMs: 5900, endMs: 6100, speechMs: 100 }]);
      assert.deepEqual(Object.keys(byEntry), ['0']);
    },
  },

  {
    name: 'call metrics: pace is over wall-clock answer time less paused time; articulation rate is its own field',
    run() {
      const words = Array.from({ length: 100 }, () => 'word').join(' ');
      const transcript = [{ speaker: 'candidate', text: words, startMs: 0, endMs: 60000 }];
      const prosody = [{ startMs: 0, endMs: 30000, speechMs: 30000 }, { startMs: 31000, endMs: 60000, speechMs: 20000 }];
      const plain = callMetrics({ transcript, candidateProsody: prosody }).answers[0];
      assert.equal(plain.wordsPerMinute, 100);
      assert.equal(plain.articulationWpm, 120);
      const paused = callMetrics({ transcript, candidateProsody: prosody, pauseSpans: [{ startMs: 10000, endMs: 30000 }] }).answers[0];
      assert.equal(paused.wordsPerMinute, 150);
      assert.ok(paused.fastest20sWindowWpm >= paused.wordsPerMinute);
    },
  },

  {
    name: 'call metrics: talk ratio uses wall-clock spans for both sides, merged and without paused time',
    run() {
      const transcript = [
        { speaker: 'interviewer', text: 'q', startMs: 0, endMs: 10000 },
        { speaker: 'candidate', text: 'a b c', startMs: 10000, endMs: 30000 },
        { speaker: 'candidate', text: 'd', startMs: 20000, endMs: 40000 },
      ];
      const metrics = callMetrics({ transcript, candidateProsody: [{ startMs: 10000, endMs: 12000, speechMs: 500 }] });
      assert.equal(metrics.candidateTalkMs, 30000);
      assert.equal(metrics.interviewerTalkMs, 10000);
      assert.equal(metrics.talkRatio, 0.75);
    },
  },

  {
    name: 'call metrics: gaps between recogniser segments are pauses, except across a paused span or interviewer speech',
    run() {
      const transcript = [
        { speaker: 'candidate', text: 'one two three four', startMs: 0, endMs: 20000 },
        { speaker: 'interviewer', text: 'mm', startMs: 9000, endMs: 9500, overlay: true },
      ];
      const prosody = [
        { startMs: 0, endMs: 3000, speechMs: 3000, pauses: [] },
        { startMs: 3600, endMs: 6000, speechMs: 2400, pauses: [] },
        { startMs: 6100, endMs: 8000, speechMs: 1900, pauses: [] },
        { startMs: 10000, endMs: 12000, speechMs: 2000, pauses: [] },
        { startMs: 13000, endMs: 15000, speechMs: 2000, pauses: [] },
      ];
      const answer = callMetrics({ transcript, candidateProsody: prosody, pauseSpans: [{ startMs: 12500, endMs: 12900 }] }).answers[0];
      // 3.0-3.6 s counts; 6.0-6.1 s is too short; 8-10 s holds the interviewer; 12-13 s holds a paused span.
      assert.equal(answer.pauseCount, 1);
      assert.equal(answer.longestPauseMs, 600);
    },
  },

  {
    name: 'call metrics: cut-ins are counted by reason and a cut that fell in a gap is not one',
    run() {
      const cut = extra => ({ speaker: 'candidate', text: 'x', channel: 'chat', voiced: true, interrupted: true, cutOffBy: 'interviewer', startMs: 0, endMs: 1000, ...extra });
      const metrics = callMetrics({ transcript: [cut({ cutInReason: 'rambling' }), cut({ cutInReason: 'rambling' }), cut({ cutInReason: 'off-topic' }), cut({ cutWhileSpeaking: false, cutInReason: 'rambling' }), cut({})] });
      assert.equal(metrics.interviewerCutInCount, 4);
      assert.deepEqual(metrics.interviewerCutInsByReason, { rambling: 2, 'off-topic': 1, unspecified: 1 });
    },
  },

  {
    name: 'call metrics: a voiced-only answer with no synthetic baseline is compared with its own voice, not left null',
    run() {
      const transcript = [{ speaker: 'candidate', text: 'a b', channel: 'chat', voiced: true, startMs: 0, endMs: 40000 }];
      const prosody = [{ startMs: 0, endMs: 20000, speechMs: 20000, pitchRangeSt: 10, loudnessDb: -20 }, { startMs: 25000, endMs: 40000, speechMs: 15000, pitchRangeSt: 6, loudnessDb: -22 }];
      const answer = callMetrics({ transcript, candidateProsody: prosody }).answers[0];
      assert.equal(typeof answer.pitchRangeDeltaSt, 'number');
      assert.equal(typeof answer.loudnessDeltaDb, 'number');
    },
  },

  {
    name: 'voice baseline: a single long pause never reads as more pauses, against a zero-pause baseline either',
    run() {
      const baseline = createVoiceBaseline({ minSpeechMs: 1000 });
      baseline.add({ speechMs: 5000, wordsPerMinute: 150, pauses: [] });
      const one = baseline.relative({ speechMs: 40000, wordsPerMinute: 150, pauses: [{ startMs: 0, endMs: 900 }] });
      assert.equal(one.pauseRatio, null);
      const two = baseline.relative({ speechMs: 40000, wordsPerMinute: 150, pauses: [{ startMs: 0, endMs: 900 }, { startMs: 5000, endMs: 5900 }] });
      assert.ok(two.pauseRatio >= VOICE_NOTE_THRESHOLDS.pauseRatio);
    },
  },

  {
    name: 'practice call audio: a trim that cannot write leaves the track whole and no partial file',
    run() {
      const dir = tempDir();
      try {
        const candidate = path.join(dir, 'candidate.wav');
        writeWav(candidate, sine(200, 2000), RATE);
        const before = fs.readFileSync(candidate);
        const full = { ...fs, writeSync: (fd, buffer, offset, length, position) => {
          if (position >= 44) throw new Error('ENOSPC');
          return fs.writeSync(fd, buffer, offset, length, position);
        } };
        for (const trim of [() => trimWavStart({ paths: [candidate], startMs: 500, fs: full }), () => trimWavEnd({ paths: [candidate], endMs: 500, fs: full })]) {
          assert.throws(trim, /ENOSPC/u);
          assert.ok(fs.readFileSync(candidate).equals(before), 'the recording is untouched');
          assert.deepEqual(fs.readdirSync(dir), ['candidate.wav']);
        }
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  },

  {
    name: 'voice baseline: an unmeasured pitch, pace or loudness is neither a baseline value nor a difference',
    run() {
      // What prosody.js reports for a span it could measure nothing in, and for one with no word count.
      const unmeasured = { speechMs: 0, wordsPerMinute: 0, pauses: [], pitchMedianHz: 0, pitchRangeSt: 0, loudnessDb: -120 };
      const measured = { speechMs: 20000, wordsPerMinute: 150, pauses: [], pitchMedianHz: 140, pitchRangeSt: 6, loudnessDb: -20 };
      const baseline = createVoiceBaseline({ minSpeechMs: 1000 });
      baseline.add(measured);
      baseline.add(unmeasured);
      const snapshot = baseline.snapshot();
      assert.deepEqual([snapshot.wordsPerMinute, snapshot.pitchMedianHz, snapshot.pitchRangeSt, snapshot.loudnessDb], [150, 140, 6, -20]);
      const relative = baseline.relative(unmeasured);
      assert.deepEqual([relative.rateRatio, relative.pitchRangeDeltaSt, relative.loudnessDeltaDb], [null, null, null]);
      assert.equal(composeVoiceNote(relative), null, 'a span with no voiced sound is not "flatter than usual"');
      const answer = callMetrics({ transcript: [{ speaker: 'candidate', text: 'a b', startMs: 0, endMs: 4000 }],
        candidateProsody: [{ startMs: 0, endMs: 2000, ...unmeasured }], baselineSnapshot: snapshot }).answers[0];
      assert.deepEqual([answer.pitchRangeSt, answer.pitchRangeDeltaSt, answer.loudnessDeltaDb], [null, null, null]);
    },
  },

];
