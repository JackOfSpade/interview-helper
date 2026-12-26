import { median, measuredLoudness, measuredPitchRange } from './audio/baseline.js';

const TONE_CHUNK_MS = 6000;

async function defaultWavOpen() {
  const module = await import('./audio/wavReader.js');
  return module.openGrowingWav;
}

async function defaultInference({ smartTurnPath, tonePath }) {
  const module = await import('./models/inferenceWorker.js');
  return module.createPracticeInference({ smartTurnPath, tonePath });
}

async function defaultProsody() {
  return (await import('./audio/prosody.js')).turnProsodyAsync;
}

async function defaultBaseline(options) {
  return (await import('./audio/baseline.js')).createVoiceBaseline(options);
}

async function defaultToneNote() {
  return (await import('./audio/toneNote.js')).composeVoiceNote;
}

async function defaultFloorBid(options) {
  return (await import('./audio/floorBid.js')).createFloorBidDetector(options);
}

/**
 * Ear on the candidate track. `endOfTurn` asks the inference worker for the
 * Smart Turn probability; `floorBid` judges an overlap with the user's
 * baseline; `voiceNote` is synchronous and never waits on a model: it composes
 * what `noteSpeech` has already measured of a span, with the latest tone scores.
 */
export function createPracticeEar({
  candidatePath,
  wavOpen = defaultWavOpen,
  inference = defaultInference,
  prosody = defaultProsody,
  baseline = defaultBaseline,
  floorBid = defaultFloorBid,
  toneNote = defaultToneNote,
  smartTurnPath = null,
  tonePath = null,
  minSpeechMs = 20000,
  onToneSample = () => {},
} = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath) throw new TypeError('Practice ear requires the candidate recording path.');
  let wav = null;
  let worker = null;
  let base = null;
  let note = null;
  const toneSamples = [];
  // Every measured answer span, kept so the call record can hold the prosody per turn.
  const measuredTurns = [];
  // R12: noteSpeech runs in the background; settle() can wait for its work.
  const inflight = new Set();
  let speechMs = 0;
  let latestTone = null;
  let closed = false;
  // The synthetic voice heard on the microphone path: its own baseline and tone, never mixed with the person's.
  let voicedBase = null;
  let voicedSpeechMs = 0;
  let voicedLatestTone = null;
  // A synthetic voice's tone model scores drift more than a person's, so its baseline is built from more speech.
  const voicedMinSpeechMs = minSpeechMs * 3;

  // Background work settle() can wait for; it leaves the set when it ends, however it ends.
  function track(work) {
    inflight.add(work);
    const done = () => { inflight.delete(work); };
    work.then(done, done);
    return work;
  }
  /** A measured turn with its word count and pace, both 0 when not known. */
  function withPace(measured, words) {
    const count = words > 0 ? words : 0;
    const spoken = Number(measured?.speechMs) || 0;
    return { ...measured, wordCount: count, wordsPerMinute: count && spoken > 0 ? Math.round((count / spoken) * 60000 * 10) / 10 : 0 };
  }
  /** Several measured segments read as one turn, its pace from all their words over all their speech. */
  function wholeOf(segments) {
    const pauses = segments.flatMap(item => item.pauses ?? []);
    return withPace({
      pauses,
      pauseCount: pauses.length,
      longestPauseMs: pauses.reduce((longest, pause) => Math.max(longest, pause.endMs - pause.startMs), 0),
      speechMs: segments.reduce((sum, item) => sum + (Number(item.speechMs) || 0), 0),
      pitchRangeSt: median(segments.map(measuredPitchRange)),
      loudnessDb: median(segments.map(measuredLoudness)),
    }, segments.reduce((sum, item) => sum + item.wordCount, 0));
  }

  let opening = null;
  function reader() {
    // One shared attempt: two callers arriving together must not each open the file, or the
    // first handle is overwritten and never closed. A failed attempt is forgotten so the next
    // caller tries again (the recording may not exist yet).
    opening ??= (async () => {
      // Every dependency here is a loader (an async function), like the defaults above.
      const open = await wavOpen();
      // The reader uses synchronous file calls, so it takes its own default file system.
      const opened = await open(candidatePath);
      // A recording that finishes opening after close() would never be closed by anyone else.
      if (closed) {
        try { opened?.close?.(); } catch { /* already closed */ }
        throw new Error('Practice ear is closed.');
      }
      wav = opened;
      return wav;
    })().catch(error => { opening = null; throw error; });
    return opening;
  }
  // Each loader caches its pending promise, so callers arriving together share one load. A
  // failed load is forgotten so the next caller tries again.
  const pending = {};
  function loadOnce(key, load) {
    pending[key] ??= load().catch(error => { pending[key] = null; throw error; });
    return pending[key];
  }
  function workerOf() {
    return loadOnce('worker', async () => {
      const created = await inference({ smartTurnPath, tonePath });
      // A worker that finishes loading after close() would never be closed by anyone else.
      if (closed) {
        try { created?.close?.(); } catch { /* worker already gone */ }
        throw new Error('Practice ear is closed.');
      }
      worker = created;
      return worker;
    });
  }
  function prosodyOf() { return loadOnce('prosody', async () => prosody()); }
  function baselineOf() { return loadOnce('baseline', async () => { base = await baseline({ minSpeechMs }); return base; }); }
  function floorOf() { return loadOnce('floor', async () => { return floorBid({ baseline: await baselineOf() }); }); }
  function voicedBaselineOf() { return loadOnce('voicedBaseline', async () => { voicedBase = await baseline({ minSpeechMs: voicedMinSpeechMs }); return voicedBase; }); }
  function noteOf() { return loadOnce('note', async () => { note = await toneNote(); return note; }); }
  // composeVoiceNote is pure and cheap, so load it with the ear: the voice-note
  // path then has it in hand instead of waiting on a model mid-call.
  const noteLoaded = noteOf().catch(() => null);

  async function endOfTurn(atMs) {
    if (closed) return 0.5;
    let readerNow;
    let samples;
    let workerNow;
    try {
      readerNow = await reader();
      const end = Number.isFinite(atMs) ? atMs : readerNow.writtenMs();
      samples = readerNow.readMs(Math.max(0, end - 8000), Math.max(0, end));
      if (!samples.length) return 0.5;
      workerNow = await workerOf();
    } catch (error) {
      if (closed) return 0.5;
      throw error;
    }
    const value = await workerNow.endOfTurn(samples);
    return Number.isFinite(value) ? value : 0.5;
  }

  async function assessFloor({ startMs, endMs, wordCount = 0 } = {}) {
    const readerNow = await reader();
    const end = Number.isFinite(endMs) ? endMs : readerNow.writtenMs();
    const samples = readerNow.readMs(Math.max(0, startMs || 0), Math.max(0, end));
    const detector = await floorOf();
    return detector.assess({ samples, sampleRate: readerNow.sampleRate ?? 16000, overlapMs: Math.max(0, end - (startMs || 0)), wordCount });
  }

  /** Feed an answer span: baseline prosody now, tone scores in the background. */
  function noteSpeech({ startMs, endMs, wordCount = 0, voiced = false } = {}) {
    if (closed || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return;
    const run = async () => {
      // The recording is opened here too: a call may reach its first answer before any
      // end-of-turn check has opened it.
      const samples = (await reader()).readMs(Math.max(0, startMs), Math.max(0, endMs));
      if (!samples.length) return;
      await noteLoaded;
      const measure = await prosodyOf();
      if (closed) return;
      // The default measure is async so a long answer's pitch track never stalls the call.
      const measured = await measure({ samples, sampleRate: 16000, startMs, endMs });
      if (closed) return;
      // Pace is the segment's word count over its speech time.
      const turn = withPace(measured, Number.isFinite(wordCount) && wordCount > 0 ? Math.round(wordCount) : 0);
      measuredTurns.push({ ...turn, startMs, endMs, ...(voiced ? { voiced: true } : {}) });
      // Only the first ~minSpeechMs of candidate speech defines the baseline;
      // later answers are measured against it rather than moving it. A segment the caller says is the synthetic
      // voice (heard on the microphone path) feeds that voice's baseline, never the human's.
      const feedsBaseline = voiced ? voicedSpeechMs < voicedMinSpeechMs : speechMs < minSpeechMs;
      if (voiced) voicedSpeechMs += Number(turn?.speechMs) || 0; else speechMs += Number(turn?.speechMs) || 0;
      const active = voiced ? await voicedBaselineOf() : await baselineOf();
      if (feedsBaseline) active.add(turn, voiced ? voicedLatestTone : latestTone);
      const workerNow = await workerOf();
      for (let offset = 0; offset < endMs - startMs; offset += TONE_CHUNK_MS) {
        if (closed) return;
        const chunkStart = startMs + offset;
        const chunkEnd = Math.min(endMs, chunkStart + TONE_CHUNK_MS);
        if (chunkEnd - chunkStart < 1000) continue;
        const chunk = wav.readMs(chunkStart, chunkEnd);
        if (!chunk.length) continue;
        try {
          const tone = await workerNow.tone(chunk);
          if (!tone) continue;
          if (voiced) voicedLatestTone = tone; else latestTone = tone;
          const sample = { atMs: chunkStart, endMs: chunkEnd, arousal: tone.arousal, dominance: tone.dominance, valence: tone.valence, ...(voiced ? { voiced: true } : {}) };
          toneSamples.push(sample);
          try { onToneSample(sample); } catch { /* observer errors never break the call */ }
        } catch { /* tone is best effort */ }
      }
    };
    track(run());
  }

  /** R12: resolve once background tone/prosody work is done, or after the timeout. */
  async function settle(timeoutMs = 2000) {
    const budget = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 2000;
    const deadline = Date.now() + budget;
    while (inflight.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let timer = null;
      await Promise.race([
        Promise.allSettled([...inflight]),
        new Promise(resolveWaited => { timer = setTimeout(resolveWaited, remaining); timer?.unref?.(); }),
      ]);
      clearTimeout(timer);
    }
  }

  function voiceNote({ startMs, endMs } = {}) {
    if (closed || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
    if (!base?.ready() || !note) return null;
    // Only what noteSpeech has measured, segment by segment as for the baseline: measuring the whole span here would
    // hold up the call, and would count the silence between sentences as pauses.
    const spanned = measuredTurns.filter(item => item.startMs >= startMs - 50 && item.endMs <= endMs + 50);
    const inside = spanned.filter(item => !item.voiced);
    // A span heard only as the synthetic voice is never compared with the person's baseline.
    if (spanned.length && !inside.length) return null;
    let tone = latestTone;
    for (const sample of toneSamples) if (!sample.voiced && sample.atMs >= startMs && sample.atMs < endMs) tone = sample;
    return note(base.relative(inside.length ? wholeOf(inside) : {}, tone));
  }

  return Object.freeze({
    endOfTurn,
    floorBid: assessFloor,
    voiceNote,
    noteSpeech,
    settle,
    toneSamples: () => toneSamples.map(sample => ({ ...sample })).sort((left, right) => left.atMs - right.atMs),
    /** Measured candidate turns in time order, each with its pauses, for the call record. */
    prosodyTurns: () => measuredTurns.map(turn => ({ ...turn })).sort((left, right) => left.startMs - right.startMs),
    /** The voice baseline's medians, or null when no answer has been measured. */
    baselineSnapshot: () => { try { return base?.snapshot?.() ?? null; } catch { return null; } },
    /** The synthetic voice's own baseline medians, or null before any of it was measured. */
    voicedBaselineSnapshot: () => { try { return voicedBase?.snapshot?.() ?? null; } catch { return null; } },
    close: () => {
      closed = true;
      try { wav?.close(); } catch { /* already closed */ }
      try { worker?.close?.(); } catch { /* worker already gone */ }
    },
  });
}

