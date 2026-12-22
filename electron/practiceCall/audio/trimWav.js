// Cuts the start or the end off finished call tracks.
// The recording begins when the audio helper starts, during setup and ringing, but the call
// begins when it is answered. Dropping that lead from both tracks puts the saved recording,
// the transcript and the chapters on one clock that starts at the answer.
// File I/O only, synchronous like the other track code; both files are read and checked
// before either is rewritten, so a bad track never leaves the pair cut unevenly.
// Each cut track is written beside the original and renamed over it, a block at a time:
// an hour-long track is never held in memory, and a failed write leaves the original whole.
import nodeFs from 'node:fs';

import { HEADER_BYTES } from './wavFormat.js';

const COPY_BYTES = 1 << 20;

/** The header and body size of one 44-byte-header PCM WAV. */
function inspect(path, fs) {
  const fd = fs.openSync(path, 'r');
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    const got = fs.readSync(fd, header, 0, HEADER_BYTES, 0);
    if (got < HEADER_BYTES || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('trim: not a RIFF/WAVE file');
    }
    const sampleRate = header.readUInt32LE(24);
    const blockAlign = header.readUInt16LE(32);
    if (!sampleRate || !blockAlign) throw new Error('trim: unreadable WAV header');
    const { size, mode } = fs.fstatSync(fd);
    return { path, header, sampleRate, blockAlign, mode, bodyBytes: size - HEADER_BYTES };
  } finally { fs.closeSync(fd); }
}

/** Replaces the track with its header plus `length` body bytes from body offset `from`. */
function rewrite({ path, header, mode }, from, length, fs) {
  header.writeUInt32LE(36 + length, 4);
  header.writeUInt32LE(length, 40);
  const temp = `${path}.trim`;
  const source = fs.openSync(path, 'r');
  let target;
  try {
    target = fs.openSync(temp, 'w', mode & 0o777);
    fs.writeSync(target, header, 0, HEADER_BYTES, 0);
    const block = Buffer.alloc(Math.min(COPY_BYTES, length));
    let copied = 0;
    while (copied < length) {
      const read = fs.readSync(source, block, 0, Math.min(block.length, length - copied), HEADER_BYTES + from + copied);
      if (read <= 0) throw new Error('trim: the track ended early');
      let written = 0;
      while (written < read) written += fs.writeSync(target, block, written, read - written, HEADER_BYTES + copied + written);
      copied += read;
    }
    fs.closeSync(target);
    target = undefined;
    fs.renameSync(temp, path);
  } catch (error) {
    if (target !== undefined) { try { fs.closeSync(target); } catch { /* the first error stands */ } }
    try { fs.unlinkSync(temp); } catch { /* never made, or already renamed */ }
    throw error;
  } finally { fs.closeSync(source); }
}

const inspectAll = (paths, fs) => {
  if (!Array.isArray(paths) || !paths.length) throw new Error('trim: no tracks given');
  return paths.map(path => inspect(path, fs));
};

/** Remove the first `startMs` of every 44-byte-header PCM WAV in `paths`, in place. */
export function trimWavStart({ paths, startMs, fs = nodeFs } = {}) {
  const lead = Math.max(0, Math.round(Number(startMs) || 0));
  if (!Array.isArray(paths) || !paths.length) throw new Error('trim: no tracks given');
  if (!lead) return { trimmedMs: 0 };
  for (const track of inspectAll(paths, fs)) {
    const { sampleRate, blockAlign, bodyBytes } = track;
    const skip = Math.min(bodyBytes - (bodyBytes % blockAlign), Math.floor((lead * sampleRate) / 1000) * blockAlign);
    rewrite(track, skip, bodyBytes - skip, fs);
  }
  return { trimmedMs: lead };
}

/**
 * Keep only the first `endMs` of every 44-byte-header PCM WAV in `paths`, in place. A track
 * that is already that short or shorter has nothing to cut and is not rewritten.
 */
export function trimWavEnd({ paths, endMs, fs = nodeFs } = {}) {
  const end = Math.max(0, Math.round(Number(endMs) || 0));
  for (const track of inspectAll(paths, fs)) {
    const keep = Math.floor((end * track.sampleRate) / 1000) * track.blockAlign;
    if (keep < track.bodyBytes) rewrite(track, 0, keep, fs);
  }
  return { endMs: end };
}
