// Runs interviewer audio through a real phone codec (Opus, VoIP mode) so it
// carries the band limit and light coding artefacts of a live call.
//
// Stream contract: process() returns exactly as many bytes as it is given.
// The audio comes out one 20 ms frame late (the first frame is silence), so
// the byte count is always complete and flush() returns audio only after a
// failure left some still owed. Any failure turns the
// instance into a pass-through for the rest of its life (reported once) and
// never loses or adds a byte.
import { createRequire } from 'node:module';

// Constants from opus_defines.h (libopus 1.4).
export const OPUS_SET_MAX_BANDWIDTH_REQUEST = 4004;
export const OPUS_BANDWIDTH_WIDEBAND = 1103; // 8 kHz audio bandwidth (16 kHz sampling)
const CALL_CODEC_BITRATE = 24000;
const CALL_CODEC_FRAME_MS = 20;
const CALL_CODEC_RATES = Object.freeze([8000, 12000, 16000, 24000, 48000]);

// Synchronous default: a plain `require` inside the CJS main bundle (the
// package is an external there), createRequire when run as source in Node.
function defaultLoad() {
  if (typeof require === 'function') return require('opusscript');
  return createRequire(import.meta.url)('opusscript');
}

export function createCallCodec({ sampleRate, onError, load = defaultLoad } = {}) {
  const frameSamples = Math.round((sampleRate || 0) * CALL_CODEC_FRAME_MS / 1000);
  const frameBytes = frameSamples * 2;
  let mode = CALL_CODEC_RATES.includes(sampleRate) ? 'codec' : 'pass';
  let enc = null;
  let queue = Buffer.alloc(mode === 'codec' ? frameBytes : 0); // decoded audio waiting to go out (starts as one silent frame)
  let pending = Buffer.alloc(0); // input bytes not yet forming a whole frame
  let hold = Buffer.alloc(0); // after a failure: audio still owed, released one call late
  let silence = mode === 'codec' ? frameBytes : 0; // silent lead-in bytes still at the front of queue
  let debt = 0;
  let reported = false;

  const report = err => {
    if (reported) return;
    reported = true;
    try { onError?.(err); } catch { /* a reporter must never break audio */ }
  };
  const free = () => {
    const e = enc; enc = null;
    try { e?.delete(); } catch { /* already gone */ }
  };
  const fail = err => {
    // Everything held (decoded queue plus raw pending) stays owed, so no byte is lost.
    hold = Buffer.concat([queue.subarray(silence), pending]); // the lead-in is not audio, so it is not owed
    debt = frameBytes - silence; // lead-in already sent displaced this much audio; the stream tail is dropped to keep the count
    silence = 0;
    queue = Buffer.alloc(0); pending = Buffer.alloc(0);
    mode = 'pass';
    free();
    report(err);
  };
  const ensure = () => {
    if (enc) return;
    const Ctor = load();
    const e = new Ctor(sampleRate, 1, Ctor.Application.VOIP);
    try {
      e.setBitrate(CALL_CODEC_BITRATE);
      e.encoderCTL(OPUS_SET_MAX_BANDWIDTH_REQUEST, OPUS_BANDWIDTH_WIDEBAND);
    } catch (err) { try { e.delete(); } catch { /* ignore */ } throw err; }
    enc = e;
  };
  const drain = () => {
    while (pending.length >= frameBytes) {
      const decoded = enc.decode(enc.encode(Buffer.from(pending.subarray(0, frameBytes)), frameSamples));
      if (decoded.length !== frameBytes) throw new Error('codec frame size mismatch');
      queue = Buffer.concat([queue, decoded]);
      pending = pending.subarray(frameBytes);
    }
  };
  const passThrough = buffer => {
    if (!hold.length) return buffer;
    const all = Buffer.concat([hold, buffer]);
    hold = all.subarray(buffer.length);
    return all.subarray(0, buffer.length);
  };

  return {
    process(buffer) {
      if (!buffer || !buffer.length) return buffer || Buffer.alloc(0);
      if (mode === 'pass') return passThrough(buffer);
      pending = Buffer.concat([pending, buffer]);
      try {
        ensure();
        drain();
      } catch (err) {
        fail(err);
        // hold already contains this call's bytes: release the owed amount, keep the lead-in held.
        const out = hold.subarray(0, buffer.length);
        hold = hold.subarray(buffer.length);
        return out;
      }
      const out = queue.subarray(0, buffer.length);
      queue = queue.subarray(buffer.length);
      silence = Math.max(0, silence - buffer.length);
      return Buffer.from(out);
    },
    flush() {
      if (mode === 'pass') { const h = hold.subarray(0, Math.max(0, hold.length - debt)); hold = Buffer.alloc(0); return h; }
      // Every input byte has already been answered; what is queued is the one frame of lag, which is dropped.
      queue = Buffer.alloc(0); pending = Buffer.alloc(0);
      free();
      return Buffer.alloc(0);
    },
  };
}
