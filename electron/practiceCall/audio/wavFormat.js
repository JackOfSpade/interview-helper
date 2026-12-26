// The 44-byte PCM16 mono WAV layout shared by the practice call audio files.
export const HEADER_BYTES = 44;
const TWO_POW_15 = 32768;

/** A 44-byte header for `dataBytes` of PCM16 mono audio at `sampleRate`. */
export function wavHeader(dataBytes, sampleRate) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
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
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** 16-bit little-endian mono PCM bytes as floats in [-1, 1). A trailing odd byte is ignored. */
export function pcm16ToFloat(pcm) {
  if (!pcm || typeof pcm.length !== 'number') return new Float32Array(0);
  const bytes = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer ?? pcm, pcm.byteOffset ?? 0, pcm.byteLength ?? pcm.length);
  const frames = bytes.length >> 1;
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) out[i] = bytes.readInt16LE(i * 2) / TWO_POW_15;
  return out;
}

/**
 * Writes a block of floats as PCM16 at byte `position`, each sample shaped by `curve` and clamped to full scale.
 * Returns the position after it.
 */
export function writePcm16Floats(fd, fs, block, position, curve = value => value) {
  const chunk = Buffer.alloc(block.length * 2);
  for (let i = 0; i < block.length; i += 1) {
    const value = Math.max(-1, Math.min(1, curve(block[i])));
    chunk.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  fs.writeSync(fd, chunk, 0, chunk.length, position);
  return position + chunk.length;
}

/** Whole frames of PCM16 mono audio in a file of `size` bytes. */
export function pcm16FrameCount(size) {
  return Math.max(0, Math.floor((size - HEADER_BYTES) / 2));
}

/**
 * Reads and checks the header of an open PCM16 mono WAV. Errors start with `prefix`, then the
 * `subject` (the track's name) when there is one.
 */
export function readPcm16MonoHeader(fd, fs, { prefix, subject = '' } = {}) {
  const where = subject ? `${prefix}: ${subject}` : prefix;
  const header = Buffer.alloc(HEADER_BYTES);
  if (fs.readSync(fd, header, 0, HEADER_BYTES, 0) < HEADER_BYTES) throw new Error(`${where} header incomplete`);
  if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(subject ? `${where} is not a RIFF/WAVE file` : `${prefix}: not a RIFF/WAVE file`);
  }
  const audioFormat = header.readUInt16LE(20);
  const channels = header.readUInt16LE(22);
  const sampleRate = header.readUInt32LE(24);
  const bits = header.readUInt16LE(34);
  if (audioFormat !== 1 || bits !== 16 || channels !== 1) {
    throw new Error(`${where} must be PCM16 mono, got format ${audioFormat} channels ${channels} bits ${bits}`);
  }
  return { sampleRate, channels, header };
}

/**
 * Reads `count` frames of an open PCM16 mono WAV, starting at frame `startFrame`, as they are in the file.
 * A short read (the file is still growing, or ended early) returns only the frames that were there.
 */
export function readPcm16(fd, fs, startFrame, count) {
  if (!(count > 0)) return Buffer.alloc(0);
  const raw = Buffer.alloc(count * 2);
  let got = 0;
  while (got < raw.length) {
    const n = fs.readSync(fd, raw, got, raw.length - got, HEADER_BYTES + startFrame * 2 + got);
    if (n <= 0) break;
    got += n;
  }
  return raw.subarray(0, got - (got % 2));
}

/** The same frames as floats in [-1, 1). */
export function readPcm16Floats(fd, fs, startFrame, count) {
  const raw = readPcm16(fd, fs, startFrame, count);
  const out = new Float32Array(raw.length >> 1);
  for (let i = 0; i < out.length; i += 1) out[i] = raw.readInt16LE(i * 2) / TWO_POW_15;
  return out;
}
