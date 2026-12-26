/**
 * The output side of the panel voice: everything the caller hears passes through here, so that a short remark by a
 * colleague can be summed over the speaker who holds the floor. With no remark it is a pass-through.
 * Which segment a remark belongs to, and so where it starts, is panelVoice.js's to decide.
 */
import { pcmDurationMs } from './dialogueVoice.js';

// A remark spoken over a colleague plays a little under the main voice.
const OVERLAY_GAIN = 0.85;
// The main speech never waits longer than this for a remark that is not ready yet.
const OVERLAY_HOLD_MS = 250;
/** Never wait for a remark longer than this, however much speech is buffered ahead. */
const OVERLAY_HOLD_MAX_MS = 3000;
/** Audio that must stay queued for playback while waiting, so the speaker never runs dry. */
const OVERLAY_PLAY_MARGIN_MS = 200;

const evenUp = value => value + (value & 1);

/**
 * Adds `count` samples of `remark` (from byte `from`, at OVERLAY_GAIN) into the 16-bit LE `target`
 * (from byte `at`). Both offsets are even. The one place the mixing arithmetic lives.
 */
function mixSamples(target, at, remark, from, count) {
  for (let i = 0; i < count; i += 1) {
    const sum = target.readInt16LE(at + i * 2) + Math.round(remark.readInt16LE(from + i * 2) * OVERLAY_GAIN);
    target.writeInt16LE(Math.max(-32768, Math.min(32767, sum)), at + i * 2);
  }
}

/**
 * @param {object} options
 * @param {object} options.clock setTimeout, clearTimeout and optionally now
 * @param {Function} options.write takes the finished audio
 * @param {Function} options.onOverlay told where a remark turned out to start, once per remark
 */
export function createRemarkMixer({ clock, write, onOverlay }) {
  // Any number of remarks may overlap the main voice and each other: each is summed in from its own anchor.
  const ovs = [];
  let cancelled = false;
  let outBytes = 0; // bytes written, the part of the timeline that can no longer change
  let carry = null; // odd trailing byte held while a remark may mix so a sample is never split
  let heldMain = null; // main audio waiting at a remark's start point
  let holdTimer = null;
  let firstOutAt = null; // when the first audio left, to know how much is still waiting to be played

  const writeOut = buffer => {
    if (!buffer.length) return;
    if (firstOutAt === null && typeof clock.now === 'function') firstOutAt = clock.now();
    outBytes += buffer.length;
    write(buffer);
  };
  /**
   * How much audio written has still to be played (negative once the listener has run out), or null when that cannot
   * be told: nothing written yet, no clock, or no rate.
   */
  const aheadMs = rate => (firstOutAt === null || typeof clock.now !== 'function' || !rate
    ? null : pcmDurationMs(outBytes, rate) - (clock.now() - firstOutAt));
  /**
   * How long something may be waited for without the listener noticing: what is queued ahead, less a margin, at least
   * `floorMs`. The short fixed wait when that cannot be told.
   */
  const waitBudgetMs = (rate, floorMs = 0) => {
    const ahead = aheadMs(rate);
    if (ahead === null) return OVERLAY_HOLD_MS; // nothing heard yet, so no gap to cause
    return Math.max(floorMs, Math.min(ahead - OVERLAY_PLAY_MARGIN_MS, OVERLAY_HOLD_MAX_MS));
  };

  const live = o => Boolean(o && !o.failed && !cancelled);
  const report = (o, at) => {
    if (!o || o.reported) return;
    o.reported = true;
    onOverlay({ speakerId: o.speakerId, text: o.text, offsetMs: Math.round(pcmDurationMs(at, o.rate) * 10) / 10 });
  };
  // A remark whose start point has been reached but which is not all here yet and has not begun to play: the main
  // audio waits for the WHOLE of it, so it is never split around audio already buffered ahead.
  const waiting = o => live(o) && o.anchor != null && o.anchor <= outBytes && !o.started && !o.gaveUp && !o.done;
  // A remark ended or failed: the held speech goes on only once no remark it waits for is still coming.
  const settleHold = () => { if (heldMain && !ovs.some(waiting)) releaseHold(); };
  const releaseHold = () => {
    if (holdTimer !== null) clock.clearTimeout(holdTimer);
    holdTimer = null;
    if (!heldMain) return;
    const data = Buffer.concat(heldMain);
    heldMain = null;
    push(data);
  };
  // Speech is synthesised faster than it is played, so by the time the main audio reaches the
  // remark's start point there are usually seconds of it still waiting to be heard. The main
  // audio can wait that long for the WHOLE remark, which is then mixed in one piece where it
  // belongs. Released on its first sample instead, the remark's first chunk landed at the point
  // and the rest of it seconds later, after everything that had been buffered.
  const hold = data => {
    heldMain = [data];
    holdTimer = clock.setTimeout(() => {
      holdTimer = null;
      if (!heldMain) return;
      // Every remark still waiting at this point plays late rather than holding the speech again.
      for (const o of ovs) if (waiting(o)) o.gaveUp = true;
      releaseHold();
    }, waitBudgetMs(ovs[0]?.rate, OVERLAY_HOLD_MS));
  };

  // The one place main speech leaves. Each remark is a queue (o.queue) consumed in order and
  // summed into whatever main samples go out from its anchor on.
  // Main audio is cut at every anchor still ahead, so a remark always starts exactly at its own point.
  function push(buffer) {
    if (heldMain) { heldMain.push(buffer); return; }
    let data = carry ? Buffer.concat([carry, buffer]) : buffer;
    carry = null;
    if (!ovs.some(live)) { writeOut(data); return; }
    // A remark asked for mid-stream can find the output on half a sample.
    if (outBytes & 1 && data.length) { writeOut(data.subarray(0, 1)); data = data.subarray(1); }
    if (data.length & 1) {
      carry = Buffer.from(data.subarray(data.length - 1));
      data = data.subarray(0, data.length - 1);
    }
    while (data.length) {
      // Wait for a remark whose point has come but whose first audio has not, never longer than the hold budget.
      if (ovs.some(waiting)) {
        if (carry) { data = Buffer.concat([data, carry]); carry = null; }
        hold(data);
        return;
      }
      // The next anchor still ahead bounds this piece; the remarks already under way mix into all of it.
      let piece = data.length;
      for (const o of ovs) {
        if (live(o) && o.anchor != null && o.anchor > outBytes) piece = Math.min(piece, o.anchor - outBytes);
      }
      const chunk = data.subarray(0, piece);
      data = data.subarray(piece);
      const mixing = ovs.filter(o => live(o) && o.anchor != null && o.anchor <= outBytes && o.queue.length >> 1);
      if (!mixing.length) { writeOut(chunk); continue; }
      const mixed = Buffer.from(chunk);
      for (const o of mixing) {
        const count = Math.min(o.queue.length >> 1, chunk.length >> 1);
        mixSamples(mixed, 0, o.queue, 0, count);
        o.queue = o.queue.subarray(count * 2);
        o.started = true;
        report(o, outBytes);
        o.mixEnd = outBytes + count * 2;
      }
      writeOut(mixed);
    }
  }

  /** Where a remark starts, as a byte position; the first call stands, and it cannot start in what has already left. */
  const anchor = (o, bytes) => {
    if (!o || o.anchor != null) return;
    o.anchor = evenUp(Math.max(bytes, outBytes));
  };

  /**
   * Has `stream` speak `text` as a remark. It is heard once it is anchored; the returned handle is what `anchor`
   * takes. A remark whose voice fails is dropped and never breaks the speech.
   */
  function addRemark({ speakerId, text, stream, rate }) {
    const state = {
      speakerId, text, stream, rate, anchor: null, started: false, reported: false,
      done: false, failed: false, gaveUp: false, pad: 0, mixEnd: 0,
      queue: Buffer.alloc(0), settle: null, promise: null,
    };
    state.promise = new Promise(resolve => { state.settle = resolve; });
    ovs.push(state);
    const lose = () => {
      if (state.failed) return;
      state.failed = true;
      state.queue = Buffer.alloc(0);
      state.settle();
      settleHold();
    };
    stream.onAudio?.(buffer => {
      if (cancelled || state.failed || state.done || !buffer?.length) return;
      state.queue = Buffer.concat([state.queue, buffer]);
      // A held start waits for the whole remark (released when it ends, fails, or the wait runs out).
    });
    stream.onError?.(lose);
    try {
      stream.sendText(text);
      Promise.resolve(stream.finish()).then(() => {
        state.done = true;
        // A last half sample is read with a zero high byte so it is mixed where it belongs.
        if (state.queue.length & 1) { state.queue = Buffer.concat([state.queue, Buffer.alloc(1)]); state.pad = 1; }
        state.settle();
        if (!cancelled && !state.failed) settleHold();
      }, lose);
    } catch { lose(); }
    return state;
  }

  // When the main speech is over: free a held start, then write the rest of it and the rest of every remark
  // together, so the total is max(main, each remark's start + its length).
  function finalize() {
    if (!ovs.length || cancelled) return;
    releaseHold();
    const tailCarry = carry;
    carry = null;
    const parts = [];
    for (const o of ovs) {
      let left = live(o) ? o.queue : Buffer.alloc(0);
      // A lone half sample that only became whole after its place had passed is dropped, not moved.
      if (o.started && left.length === 2 && o.pad && outBytes > o.mixEnd) left = Buffer.alloc(0);
      if (!left.length) continue;
      parts.push({ o, left, start: o.started ? outBytes : Math.max(o.anchor ?? outBytes, outBytes) });
    }
    if (!parts.length) {
      if (tailCarry) writeOut(tailCarry);
      return;
    }
    const mainEnd = outBytes + (tailCarry ? 1 : 0);
    const end = Math.max(mainEnd, ...parts.map(({ o, left, start }) => start + left.length - o.pad));
    const tail = Buffer.alloc(evenUp(end - outBytes));
    if (tailCarry) tailCarry.copy(tail);
    for (const { o, left, start } of parts) {
      mixSamples(tail, start - outBytes, left, 0, left.length >> 1);
      o.queue = Buffer.alloc(0);
      o.started = true;
      report(o, start);
    }
    writeOut(tail.subarray(0, end - outBytes));
  }

  /** Nothing more is written, and every remark's voice is stopped. */
  function cancel() {
    cancelled = true;
    if (holdTimer !== null) clock.clearTimeout(holdTimer);
    holdTimer = null;
    heldMain = null;
    carry = null;
    for (const o of ovs) {
      try { o.stream.cancel(); } catch { /* already gone */ }
      o.failed = true;
      o.queue = Buffer.alloc(0);
      o.settle();
    }
  }

  return {
    push,
    addRemark,
    anchor,
    finalize,
    cancel,
    aheadMs,
    waitBudgetMs,
    /** Settles when every remark asked for so far is complete or lost. */
    settled: () => Promise.all(ovs.map(o => o.promise)),
    get outBytes() { return outBytes; },
  };
}
