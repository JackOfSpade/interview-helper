/**
 * One voice stream for a panel of interviewers.
 * Each interviewer has their own ElevenLabs voice, so every stretch of speech by one
 * interviewer is a segment on that interviewer's own stream. Segments generate in parallel
 * (text goes out as soon as it is sent), but the audio is released strictly in speaking
 * order so the caller still sees ONE utterance with one running timeline.
 */
import { pcmDurationMs } from './dialogueVoice.js';
import { createRemarkMixer } from './remarkMixer.js';
import { CUT_IN_FADE_MS, CUT_IN_LEVEL_WINDOW_MS, CUT_IN_OVERLAP_MS, CUT_IN_SPEECH_FLOOR, fadeOutTail, mixHeadInto, msSamples, windowRms } from '../audio/cutInMix.js';

const noop = () => {};

// The cut-in sound (overlap, fade, speech level) is shared with the engine's cut into the candidate's voice.
export { CUT_IN_FADE_MS, CUT_IN_LEVEL_WINDOW_MS, CUT_IN_OVERLAP_MS, CUT_IN_SPEECH_FLOOR };
/** The most trailing near-silence a segment followed by a cut-in is expected to carry; held back with the overlap. */
export const CUT_IN_TRAILING_ALLOWANCE_MS = 1200;
/** Level test: speech is a window whose RMS is above the floor and above this share of the segment's loudest window. */
export const CUT_IN_SPEECH_RATIO = 0.05;
/** gap() is clamped to this; the silence is emitted in chunks of at most SILENCE_CHUNK_MS. */
export const GAP_MAX_MS = 20000;
const SILENCE_CHUNK_MS = 100;

const nonSpaceCount = text => String(text ?? '').replace(/\s/g, '').length;
/** Feeds 16-bit LE mono PCM into 20 ms windows: `onWindow(rms, samples)` per window, and for the part one on `flush`. */
function windowMeter(rate, onWindow) {
  const size = Math.max(1, msSamples(rate, CUT_IN_LEVEL_WINDOW_MS));
  let sum = 0;
  let n = 0;
  let odd = null; // half a sample split between two chunks
  const flush = () => {
    if (!n) return;
    onWindow(Math.sqrt(sum / n), n);
    sum = 0;
    n = 0;
  };
  return {
    flush,
    push(buffer) {
      let data = odd ? Buffer.concat([odd, buffer]) : buffer;
      odd = null;
      if (data.length & 1) { odd = Buffer.from(data.subarray(data.length - 1)); data = data.subarray(0, data.length - 1); }
      for (let i = 0; i < data.length; i += 2) {
        const v = data.readInt16LE(i);
        sum += v * v;
        n += 1;
        if (n === size) flush();
      }
    },
  };
}

// Bytes (always even) withheld from a segment that a cut-in follows: the overlap plus the trailing-silence allowance.
const holdBytes = rate => msSamples(rate, CUT_IN_OVERLAP_MS + CUT_IN_TRAILING_ALLOWANCE_MS) * 2;

export function createPanelVoiceFactory({
  factories = {},
  leadId = 'A',
  clock = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle), now: () => Date.now() },
} = {}) {
  if (!factories?.[leadId]) throw new Error('panel voice needs a factory for the lead');

  function open({ utteranceId, signal, speakerId = leadId } = {}) {
    const audioListeners = [];
    const wordListeners = [];
    const speakerListeners = [];
    const overlayListeners = [];
    const errorListeners = [];
    const segments = [];
    let opened = 0;
    let current = null;
    let active = 0; // the segment whose audio may be released now
    let emittedMs = 0; // audio released so far, in the utterance timeline
    let cancelled = false;
    let finished = false;
    let firstError = null;
    let finishPromise = null;
    let inBytes = 0; // bytes the segments have released, including any the mixer still holds back
    let tailTimer = null; // how long a cut-in may wait for its first audio before the old voice's tail plays alone
    const remarks = []; // { remark, host, before }: the segment a remark was asked over, and how far into its text
    const mixer = createRemarkMixer({
      clock,
      write: buffer => emit(audioListeners, buffer),
      onOverlay: event => emit(overlayListeners, event),
    });

    const emit = (list, value) => {
      for (const listener of [...list]) {
        try { listener(value); } catch { /* a listener must not break the stream */ }
      }
    };
    const subscribe = (list, callback) => {
      if (typeof callback !== 'function') return () => {};
      list.push(callback);
      return () => {
        const at = list.indexOf(callback);
        if (at >= 0) list.splice(at, 1);
      };
    };
    const fail = error => {
      if (firstError) return;
      firstError = error instanceof Error ? error : new Error(String(error ?? 'voice error'));
      emit(errorListeners, firstError);
    };

    // The loudest 20 ms window of a segment's own audio, the reference for "is this still speech".
    function trackLevel(segment, buffer) {
      const lv = segment.level;
      lv.meter ||= windowMeter(segment.stream.sampleRate, rms => { lv.peak = Math.max(lv.peak, rms); });
      lv.meter.push(buffer);
    }
    // How much quiet has been released since the last speech of the utterance, measured on the same 20 ms windows and
    // floor as the cut-in logic (a window at or above CUT_IN_SPEECH_FLOOR is speech and resets it). It grows with the
    // quiet windows of released segment audio and with every emitSilence (a gap, a screen-share wait, a hand-over pause),
    // so a colleague's wanted quiet (setSpeaker afterQuietMs) is only topped up by what is already there.
    let quietMeter = null;
    let quietRate = 0;
    let quietMs = 0;
    let spokeAny = false; // some released window of this utterance was speech
    let lastVoiced = null; // the interviewer whose segment last began (had text), so a silent one never makes a pause
    const closeQuietWindow = () => quietMeter?.flush();
    function trackQuiet(rate, buffer) {
      if (quietRate !== rate) {
        closeQuietWindow();
        quietRate = rate;
        quietMeter = windowMeter(rate, (rms, samples) => {
          if (rms >= CUT_IN_SPEECH_FLOOR) { quietMs = 0; spokeAny = true; } else quietMs += (samples / rate) * 1000;
        });
      }
      quietMeter.push(buffer);
    }
    const commitAudio = (segment, buffer) => {
      trackQuiet(segment.stream.sampleRate, buffer);
      if (!segment.spoke) {
        segment.spoke = true;
        emit(speakerListeners, { speakerId: segment.speakerId, startMs: emittedMs });
      }
      emittedMs += pcmDurationMs(buffer.length, segment.stream.sampleRate);
      inBytes += buffer.length;
      trackLevel(segment, buffer);
      feed(segment, buffer);
    };
    // An interrupter's own leading silence is not played: the audio waits for its first speech so its
    // first word lands inside the overlap. Decided on whole 20 ms windows, so chunking never matters.
    function leadDecide(segment, atSample) {
      const lead = segment.lead;
      segment.lead = null;
      segment.skipMs = pcmDurationMs(atSample * 2, segment.stream.sampleRate);
      const rest = lead.buf.subarray(atSample * 2);
      for (const words of lead.words) releaseWords(segment, words);
      commitAudio(segment, Buffer.from(rest));
    }
    function leadScan(segment, final) {
      const lead = segment.lead;
      const win = Math.max(1, msSamples(segment.stream.sampleRate, CUT_IN_LEVEL_WINDOW_MS));
      const total = lead.buf.length >> 1;
      while (lead.scanned < total) {
        const hi = Math.min(total, lead.scanned + win);
        if (hi - lead.scanned < win && !final) return;
        if (windowRms(lead.buf, lead.scanned, hi) >= CUT_IN_SPEECH_FLOOR) {
          let at = lead.scanned;
          while (Math.abs(lead.buf.readInt16LE(at * 2)) < CUT_IN_SPEECH_FLOOR) at += 1;
          leadDecide(segment, at);
          return;
        }
        lead.scanned = hi;
      }
      if (final) leadDecide(segment, 0); // never any speech: nothing to skip
    }
    const releaseAudio = (segment, buffer) => {
      if (!segment.lead) { commitAudio(segment, buffer); return; }
      segment.lead.buf = Buffer.concat([segment.lead.buf, buffer]);
      leadScan(segment, false);
    };

    // Cut-ins. A segment whose successor cuts in (holdTail) keeps its last CUT_IN_OVERLAP_MS back
    // (segment.pending); when it ends that tail becomes the head of the next segment (mixHead), which
    // is summed with it sample by sample as its audio arrives. Segments involved in neither stay a
    // pass-through, byte for byte. Involved segments work on whole samples (segment.odd holds a split one).
    const involved = segment => segment.holdTail || (segment.mixHead && segment.mixHead.length > 0);
    function forward(segment, data) {
      if (!segment.holdTail) { mixer.push(data); return; }
      segment.pending = Buffer.concat([segment.pending, data]);
      const releasable = segment.pending.length - holdBytes(segment.stream.sampleRate);
      if (releasable > 0) {
        mixer.push(segment.pending.subarray(0, releasable));
        segment.pending = segment.pending.subarray(releasable);
      }
    }
    function feed(segment, buffer) {
      if (!involved(segment)) {
        // A split sample kept while the segment was involved is part of this audio: dropping it would shift every later sample.
        if (segment.odd) { buffer = Buffer.concat([segment.odd, buffer]); segment.odd = null; }
        segment.rawBytes += buffer.length;
        mixer.push(buffer);
        return;
      }
      let data = segment.odd ? Buffer.concat([segment.odd, buffer]) : buffer;
      segment.odd = null;
      // Raw bytes sent before this segment became involved can end on half a sample: finish it as it is.
      if (segment.rawBytes & 1 && data.length) { mixer.push(data.subarray(0, 1)); data = data.subarray(1); segment.rawBytes = 0; }
      if (data.length & 1) { segment.odd = Buffer.from(data.subarray(data.length - 1)); data = data.subarray(0, data.length - 1); }
      if (!data.length) return;
      if (segment.mixHead && segment.mixHead.length) {
        const { mixed, rest } = mixHeadInto(data, segment.mixHead);
        segment.mixHead = rest;
        data = mixed;
      }
      forward(segment, data);
    }
    // Where the segment's speech really ends within `pending`: the last 20 ms window that is above the
    // segment's own level threshold, refined to the last loud sample. 0 when the held part is all silence.
    function speechEndSample(segment, pending) {
      const threshold = Math.max(CUT_IN_SPEECH_FLOOR, segment.level.peak * CUT_IN_SPEECH_RATIO);
      const win = Math.max(1, msSamples(segment.stream.sampleRate, CUT_IN_LEVEL_WINDOW_MS));
      for (let hi = pending.length >> 1; hi > 0; hi -= win) {
        const lo = Math.max(0, hi - win);
        if (windowRms(pending, lo, hi) < threshold) continue;
        for (let i = hi - 1; i >= lo; i -= 1) if (Math.abs(pending.readInt16LE(i * 2)) >= threshold) return i + 1;
      }
      return 0;
    }
    // What a cut-in does to the held end of an interrupted segment: `head` plays as it is, `tail` (the
    // last CUT_IN_OVERLAP_MS of speech, faded out) is summed with the interrupter, `dropped` (the trailing
    // silence) is not played. `full` is the untouched end, played when no interrupter mixes after all.
    function planTail(segment, pending) {
      const rate = segment.stream.sampleRate;
      const end = speechEndSample(segment, pending);
      const start = Math.max(0, end - msSamples(rate, CUT_IN_OVERLAP_MS));
      const tail = fadeOutTail(Buffer.from(pending.subarray(start * 2, end * 2)), rate);
      return { full: pending, head: pending.subarray(0, start * 2), tail, dropped: pending.length - end * 2, rate };
    }
    // The segment's audio is over: what is left of its head plays alone, its tail goes to the next segment.
    function endSegment(segment) {
      closeQuietWindow(); // the segment's last part window counts as it is: what follows starts a new one
      if (segment.lead) leadScan(segment, true); // an interrupter with no speech at all plays whole
      segment.odd = null; // half a sample cannot be summed or heard
      if (segment.mixHead && segment.mixHead.length) {
        // Shorter than the overlap: the interrupted tail that was not covered plays on its own.
        const rest = segment.mixHead;
        segment.mixHead = null;
        emittedMs += pcmDurationMs(rest.length, segment.stream?.sampleRate ?? segment.tailRate);
        inBytes += rest.length;
        forward(segment, rest);
      }
      if (segment.holdTail) {
        const pending = segment.pending;
        segment.pending = Buffer.alloc(0);
        const lv = segment.level;
        lv.meter?.flush();
        // A segment with no speech in it has nothing to cut into: the plain switch, nothing dropped.
        if (!segment.stream || lv.peak < CUT_IN_SPEECH_FLOOR) {
          mixer.push(pending);
        } else if (pending.length) {
          segment.overlapTail = planTail(segment, pending);
          segment.tailRate = segment.stream.sampleRate;
        }
      }
    }
    const releaseWords = (segment, words) => {
      const list = [].concat(words ?? []).filter(Boolean);
      if (!list.length) return;
      if (segment.lead) { segment.lead.words.push(list); return; } // times need the skipped leading silence
      const mapped = list.map(word => ({
        ...word,
        startMs: Math.round((Math.max(0, Number(word.startMs) - segment.skipMs) + segment.offsetMs) * 10) / 10,
        endMs: Math.round((Math.max(0, Number(word.endMs) - segment.skipMs) + segment.offsetMs) * 10) / 10,
        speakerId: segment.speakerId,
      }));
      for (const word of mapped) {
        segment.wordLog.push({ before: segment.spoken, startMs: word.startMs });
        segment.spoken += nonSpaceCount(word.word);
        for (const { remark, host, before } of remarks) {
          if (host === segment && segment.spoken - nonSpaceCount(word.word) >= before) {
            mixer.anchor(remark, Math.round((word.startMs / 1000) * remark.rate) * 2);
          }
        }
      }
      emit(wordListeners, mapped);
    };

    // The interrupted voice's last CUT_IN_OVERLAP_MS is withheld until the interrupter's first audio
    // says where to sum it. Waiting costs nothing while earlier speech is still queued for playback,
    // so the wait is bounded by that queue: past it the listener would hear the first voice stop and
    // then a gap, so the tail plays alone and the interrupter simply follows.
    const tailRateMismatch = (segment, before) => Boolean(segment.stream) && Number(segment.stream.sampleRate) !== before.tailRate;
    const clearTailTimer = () => {
      if (tailTimer !== null) clock.clearTimeout(tailTimer);
      tailTimer = null;
    };
    // Mixes the tail under the segment when it can be (same rate, audio present), else plays the whole end alone.
    function settleTail(segment, before, mix) {
      clearTailTimer();
      segment.waiting = false;
      const plan = before.overlapTail;
      before.overlapTail = null;
      // The rate is compared here, once the stream is known to exist, not when the speaker was chosen.
      if (mix && segment.stream && Number(segment.stream.sampleRate) === plan.rate) {
        if (plan.head.length) mixer.push(plan.head);
        // The trailing silence is dropped and the new voice starts under the end of the old speech: the timeline moves back.
        const removed = plan.dropped + plan.tail.length;
        emittedMs -= pcmDurationMs(removed, plan.rate);
        inBytes -= removed;
        segment.mixHead = plan.tail;
        segment.tailRate = plan.rate;
        segment.lead = { buf: Buffer.alloc(0), scanned: 0, words: [] };
      } else {
        mixer.push(plan.full);
      }
    }
    function startTailWait(segment, before) {
      const budget = mixer.waitBudgetMs(before.overlapTail.rate);
      if (!(budget > 0)) return;
      segment.waiting = true;
      tailTimer = clock.setTimeout(() => {
        tailTimer = null;
        if (cancelled || !segment.waiting) return;
        settleTail(segment, before, false);
        pump();
      }, budget);
    }

    // Real silence between two separately synthesised segments: zero samples in the normal audio flow
    // (through the mixer, so a remark can still mix into it), in small chunks, never one big buffer.
    function emitSilence(rate, ms) {
      closeQuietWindow();
      let left = msSamples(rate, ms);
      const chunk = Math.max(1, msSamples(rate, SILENCE_CHUNK_MS));
      while (left > 0 && !cancelled) {
        const count = Math.min(left, chunk);
        left -= count;
        emittedMs += pcmDurationMs(count * 2, rate);
        inBytes += count * 2;
        quietMs += pcmDurationMs(count * 2, rate);
        mixer.push(Buffer.alloc(count * 2));
      }
    }
    const silenceRate = () => [...segments.slice(0, active)].reverse().find(item => item.stream)?.stream.sampleRate ?? segments[0].stream?.sampleRate;

    // A segment with text begins: when a colleague takes the floor from someone who has actually spoken, the quiet the
    // colleague wanted (afterQuietMs) is released first, less the quiet already out since the last speech, so the
    // switch sounds like a person waiting to be sure the other has stopped. Nothing is added when no one has spoken yet
    // in this utterance, for a cut-in (an interruption overlaps), when a withheld overlap tail is mixed (skipQuiet), or
    // when the speaker who last began is the same one (a segment of an interviewer who never spoke was dropped between).
    // A segment that never gets text is never here, so its wanted quiet cannot reach anyone.
    function begin(segment, skipQuiet = false) {
      if (segment.began || !segment.hasText) return false;
      segment.began = true;
      const same = lastVoiced === segment.speakerId;
      lastVoiced = segment.speakerId;
      if (skipQuiet || segment.cutIn || !(segment.afterQuietMs > 0) || !spokeAny || same) return false;
      // Speech is released faster than it plays, but a reply that arrives late finds everything released already
      // played out (a quick reaction by one interviewer, then the reply for another a second or two later): that real
      // silence was heard too, so it counts, or the wait would be heard twice.
      const rate = silenceRate();
      const playedOutMs = Math.max(0, -(mixer.aheadMs(rate) ?? 0));
      const need = segment.afterQuietMs - quietMs - playedOutMs;
      if (!(need > 0)) return false;
      // Nobody is speaking through the wait: the tile of the one who stopped goes dark (speakerId null) until the next voice starts.
      emit(speakerListeners, { speakerId: null, startMs: emittedMs });
      emitSilence(rate, need);
      return true;
    }

    // Moves the release point past finished segments and plays what a waiting one held back.
    const pump = () => {
      while (!cancelled && active < segments.length) {
        const segment = segments[active];
        if (!segment.activated) {
          const before = segments[active - 1];
          const tailHeld = Boolean(before?.overlapTail);
          if (before?.overlapTail) {
            if (segment.cutIn && !segment.gapMs && !segment.done && !segment.heldAudio.length && !tailRateMismatch(segment, before)) {
              // Nothing of the interrupter yet: its first audio decides, but only a limited time.
              if (!segment.waiting) startTailWait(segment, before);
              if (segment.waiting) return;
            }
            // A gap before any text ends the cut-in: the old voice finishes whole, then the silence.
            settleTail(segment, before, segment.heldAudio.length > 0 && !segment.gapMs);
          }
          if (segment.gapMs) { emitSilence(silenceRate(), segment.gapMs); segment.gapMs = 0; }
          if (cancelled) return;
          begin(segment, tailHeld); // after its own gap, which has counted as quiet; before its first words and audio
          if (cancelled) return;
          segment.activated = true;
          segment.offsetMs = emittedMs;
          for (const words of segment.heldWords.splice(0)) releaseWords(segment, words);
          for (const buffer of segment.heldAudio.splice(0)) releaseAudio(segment, buffer);
        }
        if (!segment.done) return;
        endSegment(segment);
        // A speaker who never spoke is dropped: the tail withheld before it goes on to the next segment.
        if (!segment.hasText && !segment.holdTail && segments[active - 1]?.overlapTail) {
          segment.overlapTail = segments[active - 1].overlapTail;
          segment.tailRate = segments[active - 1].tailRate;
          segments[active - 1].overlapTail = null;
        }
        // A remark placed after the last word of a segment starts where that segment ends.
        segment.endBytes = inBytes;
        for (const { remark, host } of remarks) if (host === segment) mixer.anchor(remark, inBytes);
        active += 1;
      }
    };

    const markDone = segment => {
      if (segment.done) return;
      segment.done = true;
      segment.settle();
      pump();
    };

    function startSegment(id, cutIn = false, afterQuietMs = 0) {
      const segment = {
        cutIn, afterQuietMs, began: false, holdTail: false, pending: Buffer.alloc(0), overlapTail: null, mixHead: null, odd: null,
        rawBytes: 0, tailRate: undefined, waiting: false, lead: null, skipMs: 0,
        level: { peak: 0, meter: null },
        speakerId: id, stream: null, hasText: false, done: false, activated: false, spoke: false,
        offsetMs: 0, gapMs: 0, heldAudio: [], heldWords: [], settle: noop, promise: null,
        sent: '', wordLog: [], spoken: 0, endBytes: null,
      };
      segment.promise = new Promise(resolve => { segment.settle = resolve; });
      segments.push(segment);
      current = segment;
      return segment;
    }

    function openStream(segment) {
      const stream = factories[segment.speakerId].open({ utteranceId: `${utteranceId}-s${opened}`, signal });
      opened += 1;
      segment.stream = stream;
      stream.onAudio?.(buffer => {
        if (cancelled || segment.done) return;
        if (segment.activated) { releaseAudio(segment, buffer); return; }
        segment.heldAudio.push(buffer);
        if (segment.waiting && buffer?.length) pump(); // its first audio ends the wait
      });
      stream.onWords?.(words => {
        if (cancelled || segment.done) return;
        if (segment.activated) releaseWords(segment, words);
        else segment.heldWords.push(words);
      });
      stream.onError?.(error => fail(error));
    }

    // Ends a segment: one that got text finishes its stream, an empty one is dropped silently.
    function closeSegment(segment) {
      if (segment.hasText) {
        let result;
        try { result = segment.stream.finish(); } catch (error) { fail(error); markDone(segment); return; }
        Promise.resolve(result).then(() => markDone(segment), error => { fail(error); markDone(segment); });
        return;
      }
      try { segment.stream?.cancel(); } catch { /* already gone */ }
      markDone(segment);
    }

    // The first segment opens at once so `sampleRate` is known before any audio flows.
    startSegment(speakerId);
    openStream(current);
    pump();

    function setSpeaker(id, options) {
      if (cancelled || finished || !factories[id] || id === current.speakerId) return false;
      const cutIn = options?.cutIn === true;
      // Only a segment that has text can be interrupted; its tail is kept back from here on.
      if (cutIn && current.hasText && !current.done) current.holdTail = true;
      closeSegment(current);
      // The quiet is asked for by a plain switch only; GAP_MAX_MS bounds it like a gap.
      const quiet = cutIn ? 0 : Math.min(GAP_MAX_MS, Math.max(0, Number(options?.afterQuietMs) || 0));
      startSegment(id, cutIn, quiet);
      pump();
      return true;
    }

    /**
     * Ends the current segment here (its audio plays out whole), adds ms of silence, and goes on with a new
     * segment for the same speaker. Clamped to 0..GAP_MAX_MS; 0 or a non-finite value does nothing.
     */
    function gap(ms) {
      const value = Math.min(GAP_MAX_MS, Number(ms));
      if (cancelled || finished || !(value > 0)) return false;
      if (current.hasText) {
        closeSegment(current);
        startSegment(current.speakerId);
      } else if (current.activated) {
        // The releasing segment has said nothing yet: the silence goes out now and its words start after it.
        emitSilence(silenceRate(), value);
        current.offsetMs = emittedMs;
        return true;
      }
      current.gapMs += value;
      if (current.waiting) { clearTailTimer(); current.waiting = false; }
      pump();
      return true;
    }

    function sendText(text) {
      const value = String(text ?? '');
      if (cancelled || finished || !value) return false;
      if (!current.stream) {
        // Opened on first text so a speaker who never talks costs no connection.
        try { openStream(current); } catch (error) {
          fail(error);
          markDone(current);
          return false;
        }
      }
      current.hasText = true;
      // A segment that was already releasing when its text came (the one before it had long ended): its quiet goes out now,
      // ahead of any audio, and its words are timed after it.
      if (current.activated && begin(current)) current.offsetMs = emittedMs;
      current.sent += value;
      return current.stream.sendText(value);
    }

    /**
     * A short remark by another interviewer heard over the current speaker, from the point
     * `afterChars` into the current speaker's text. Returns false when it cannot be played.
     * Any number may be asked for in one utterance; they may overlap each other as well as the speaker.
     */
    function overlay({ speakerId: id, text, afterChars } = {}) {
      const value = String(text ?? '').trim();
      if (cancelled || finished || !value || !factories[id] || id === current.speakerId) return false;
      const reference = current.stream ?? segments[0]?.stream;
      let stream;
      try { stream = factories[id].open({ utteranceId: `${utteranceId}-o${remarks.length ? remarks.length + 1 : ''}`, signal }); } catch { return false; }
      const rate = Number(stream?.sampleRate);
      if (!(rate > 0) || rate !== Number(reference?.sampleRate)) {
        try { stream?.cancel(); } catch { /* already gone */ }
        return false;
      }
      // Non-space characters into the host's sent text; matched against word timings, never sliced.
      const before = Math.max(0, Math.floor(Number(afterChars)) || 0);
      const host = current;
      const remark = mixer.addRemark({ speakerId: id, text: value, stream, rate });
      remarks.push({ remark, host, before });
      // The point may already have been spoken, or the host may already be over.
      const seen = host.wordLog.find(word => word.before >= before);
      if (seen) mixer.anchor(remark, Math.round((seen.startMs / 1000) * rate) * 2);
      else if (host.endBytes != null) mixer.anchor(remark, host.endBytes);
      return true;
    }

    /** Ask the current speaker's stream to speak what it has now (a short acknowledgement). */
    function flush() {
      if (cancelled || finished || !current.stream || !current.hasText) return false;
      try { return current.stream.flush?.() ?? false; } catch { return false; }
    }

    // The abort listener goes when the stream is over, as the plain stream does with its own;
    // otherwise every utterance of a call would stay reachable from the call's signal.
    function forget() { try { signal?.removeEventListener?.('abort', cancel); } catch { /* nothing to remove */ } }

    function finish() {
      if (finishPromise) return finishPromise;
      if (!finished && !cancelled) {
        finished = true;
        closeSegment(current);
      }
      finishPromise = Promise.all([...segments.map(segment => segment.promise), mixer.settled()]).then(() => {
        clearTailTimer();
        try { mixer.finalize(); } catch { /* a remark must never break the speech */ }
        forget();
        if (firstError) throw firstError;
        return cancelled ? { cancelled: true } : { ok: true };
      });
      return finishPromise;
    }

    function cancel() {
      if (cancelled) return;
      cancelled = true;
      clearTailTimer();
      mixer.cancel();
      for (const segment of segments) {
        try { segment.stream?.cancel(); } catch { /* already gone */ }
        segment.heldAudio.length = 0;
        segment.heldWords.length = 0;
        segment.pending = Buffer.alloc(0); // nothing is played after a cancel, a withheld tail included
        segment.overlapTail = null;
        segment.mixHead = null;
        segment.done = true;
        segment.settle();
      }
      forget();
    }

    if (signal?.aborted) cancel();
    else signal?.addEventListener?.('abort', cancel);

    return {
      utteranceId,
      get sampleRate() { return segments[0]?.stream?.sampleRate; },
      get closed() { return cancelled || (finished && segments.every(segment => segment.done)); },
      sendText,
      flush,
      finish,
      cancel,
      setSpeaker,
      gap,
      overlay,
      onOverlay: callback => subscribe(overlayListeners, callback),
      onAudio: callback => subscribe(audioListeners, callback),
      onWords: callback => subscribe(wordListeners, callback),
      onSpeaker: callback => subscribe(speakerListeners, callback),
      onError: callback => subscribe(errorListeners, callback),
    };
  }

  return { open };
}
