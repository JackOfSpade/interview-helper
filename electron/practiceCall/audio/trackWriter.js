// Interviewer track rebuilt from what the engine sent and what the helper
// reported. Each utterance keeps its own PCM; events place the played spans on
// the helper timeline. File I/O only happens in finalize.
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { HEADER_BYTES, pcm16ToFloat, wavHeader, writePcm16Floats } from './wavFormat.js';

const msToFrames = (ms, rate) => Math.round((ms * rate) / 1000);

// Writes `frames` samples as a PCM16 mono WAV, asking `render` for one block at a time, so an
// hour-long track is never held in memory whole, and freeing the event loop between blocks.
async function writeRenderedWav(filePath, frames, sampleRate, render, fs) {
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.writeSync(fd, wavHeader(frames * 2, sampleRate), 0, HEADER_BYTES, 0);
    const blockFrames = sampleRate;
    let position = HEADER_BYTES;
    for (let start = 0; start < frames; start += blockFrames) {
      const count = Math.min(blockFrames, frames - start);
      position = writePcm16Floats(fd, fs, render(start, count), position);
      await yieldToEventLoop();
    }
  } finally { fs.closeSync(fd); }
}

export function createInterviewerTrack({ sampleRate = 24000 } = {}) {
  if (!(sampleRate > 0)) throw new Error('trackWriter: sampleRate must be positive');
  const utterances = new Map();

  const utteranceOf = id => {
    const utterance = utterances.get(id);
    if (!utterance) throw new Error(`trackWriter: unknown utterance ${String(id)}`);
    return utterance;
  };
  const closeSegment = (utterance, audioEndMs) => {
    const open = utterance.open;
    if (!open) return;
    utterance.segments.push({ wallStartMs: open.wallStartMs, audioStartMs: open.audioStartMs, audioEndMs: Math.max(open.audioStartMs, audioEndMs) });
    utterance.open = null;
  };

  return {
    // Adds bytes to the end of an utterance without converting anything: the chunks are joined and
    // converted once, when the audio is rendered. Only the duration is kept current, from the byte count.
    appendUtterance(id, pcm16le, rate) {
      if (!(rate > 0)) throw new Error('trackWriter: utterance sampleRate must be positive');
      if (typeof pcm16le === 'string') throw new Error('trackWriter: pcm16le must be bytes, not a string');
      let bytes = pcm16le instanceof ArrayBuffer ? new Uint8Array(pcm16le) : pcm16le;
      if (!bytes || typeof bytes.length !== 'number') throw new Error('trackWriter: pcm16le must be a byte buffer');
      if (bytes instanceof Int16Array) bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength ?? bytes.length);
      let utterance = utterances.get(id);
      if (!utterance) {
        utterance = { samples: null, parts: [], byteLength: 0, sampleRate: rate, durationMs: 0, segments: [], open: null };
        utterances.set(id, utterance);
      }
      utterance.parts.push(Buffer.from(buffer));
      utterance.byteLength += buffer.length;
      utterance.samples = null;
      utterance.sampleRate = rate;
      utterance.durationMs = ((utterance.byteLength >> 1) * 1000) / rate;
    },
    started(id, atMs) {
      const utterance = utteranceOf(id);
      if (utterance.open) closeSegment(utterance, utterance.durationMs);
      utterance.open = { wallStartMs: Math.max(0, atMs ?? 0), audioStartMs: 0 };
    },
    paused(id, positionMs, atMs) {
      const utterance = utteranceOf(id);
      if (!utterance.open) throw new Error('trackWriter: paused before started');
      const position = Math.min(utterance.durationMs, Math.max(utterance.open.audioStartMs, positionMs ?? 0));
      closeSegment(utterance, position);
      utterance.resume = { positionMs: position, atMs: Math.max(0, atMs ?? 0) };
    },
    resumed(id, atMs) {
      const utterance = utteranceOf(id);
      const resume = utterance.resume ?? { positionMs: utterance.segments.at(-1)?.audioEndMs ?? 0, atMs: 0 };
      utterance.resume = null;
      utterance.open = { wallStartMs: Math.max(0, atMs ?? resume.atMs), audioStartMs: resume.positionMs };
    },
    ended(id, positionMs, atMs) {
      const utterance = utteranceOf(id);
      if (!utterance.open) return;
      const position = Math.min(utterance.durationMs, Math.max(utterance.open.audioStartMs, positionMs ?? utterance.durationMs));
      closeSegment(utterance, position);
      utterance.endedAtMs = Math.max(0, atMs ?? 0);
    },
    segments(id) {
      const utterance = utteranceOf(id);
      return utterance.segments.map(segment => ({ ...segment }));
    },
    async finalize(path, { durationMs, fs } = {}) {
      if (!fs) throw new Error('trackWriter: finalize requires fs');
      const duration = Math.max(0, Math.round(durationMs ?? 0));
      const frames = msToFrames(duration, sampleRate);
      const spans = [];
      for (const utterance of utterances.values()) {
        if (utterance.open) closeSegment(utterance, utterance.durationMs);
        for (const segment of utterance.segments) spans.push({ utterance, segment, ...targetSpan(utterance, segment, sampleRate) });
      }
      await writeRenderedWav(path, frames, sampleRate, (blockStart, count) => {
        const block = new Float32Array(count);
        for (const span of spans) {
          if (span.start >= blockStart + count || span.start + span.length <= blockStart) continue;
          renderSegment(block, blockStart, span, sampleRate);
          // Converted audio of appended chunks is dropped once its span is written; the bytes remain.
          if (span.start + span.length <= blockStart + count) span.utterance.samples = null;
        }
        return block;
      }, fs);
      return { durationMs: duration, sampleRate, frames };
    },
  };
}

// The utterance's samples, converted once from its appended chunks.
function samplesOf(utterance) {
  if (!utterance.samples) {
    const joined = Buffer.concat(utterance.parts);
    utterance.samples = pcm16ToFloat(joined);
    // The joined bytes stand in for the chunks, so later bytes continue after them.
    utterance.parts = [joined];
  }
  return utterance.samples;
}

// Where one played span falls in the output timeline, in frames.
function targetSpan({ sampleRate: sourceRate }, segment, targetRate) {
  const spanSource = ((segment.audioEndMs - segment.audioStartMs) * sourceRate) / 1000;
  return { start: msToFrames(segment.wallStartMs, targetRate), length: Math.round((spanSource * targetRate) / sourceRate) };
}

// Sum the part of one played span that falls inside this block of the output.
function renderSegment(block, blockStart, { utterance, segment, start, length }, targetRate) {
  const { sampleRate: sourceRate } = utterance;
  const samples = samplesOf(utterance);
  const startSource = (segment.audioStartMs * sourceRate) / 1000;
  const step = sourceRate / targetRate;
  const last = Math.min(length, blockStart + block.length - start);
  for (let k = Math.max(0, blockStart - start); k < last; k += 1) {
    const position = startSource + k * step;
    const index = Math.floor(position);
    if (index >= samples.length) break;
    const next = Math.min(index + 1, samples.length - 1);
    const fraction = position - index;
    block[start + k - blockStart] += samples[index] * (1 - fraction) + samples[next] * fraction;
  }
}

export default createInterviewerTrack;
