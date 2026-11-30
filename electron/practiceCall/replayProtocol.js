import { createReadStream as nodeCreateReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Readable } from 'node:stream';

const SCHEME = 'practice-call:';
const AUDIO_NAME = 'call.m4a';
const EXAMPLE_NAME = /^example-\d{1,5}\.wav$/u;
const EXAMPLE_MAX_BYTES = 20 * 1024 * 1024;
const VISUAL_TYPES = Object.freeze({ jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml' });

function notFound() {
  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
}

function parseRange(header, size) {
  if (typeof header !== 'string' || !header) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return { invalid: true };
    if (start >= size) return { invalid: true };
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

/**
 * Privileged `practice-call://<callId>/call.m4a` handler. Only call ids that
 * exist in the store are readable; traversal, symlinks and unknown ids are 404.
 */
export function createReplayHandler({ store, createReadStream = nodeCreateReadStream } = {}) {
  if (!store || typeof store.audioPath !== 'function') throw new TypeError('Replay protocol requires a call store.');
  // A plain file as a body, with range support: GET and HEAD only.
  function serveWithRanges(request, file, entry, contentType) {
    const headers = { 'content-type': contentType, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(entry.size) } });
    if (request.method && request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    // A zero-byte recording is a valid, empty body: a read stream with end -1 throws.
    if (entry.size === 0) return new Response(null, { status: 200, headers: { ...headers, 'content-length': '0' } });
    const range = parseRange(request.headers?.get?.('range'), entry.size);
    if (range?.invalid) return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${entry.size}` } });
    const start = range ? range.start : 0;
    const end = range ? range.end : entry.size - 1;
    const length = end - start + 1;
    const stream = createReadStream(file, { start, end });
    const body = Readable.toWeb(stream);
    return new Response(body, {
      status: range ? 206 : 200,
      headers: { ...headers, 'content-length': String(length), ...(range ? { 'content-range': `bytes ${start}-${end}/${entry.size}` } : {}) },
    });
  }
  // A spoken example answer: one plain `example-<n>.wav` in the call's examples folder, never a symlink.
  async function example(url, request) {
    if (typeof store.examplePath !== 'function') return notFound();
    const name = url.pathname.slice('/examples/'.length);
    if (!EXAMPLE_NAME.test(name) || !url.hostname) return notFound();
    let file;
    let entry;
    try {
      file = await store.examplePath(url.hostname, name);
      if (!file) return notFound();
      entry = await lstat(file);
    } catch { return notFound(); }
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > EXAMPLE_MAX_BYTES) return notFound();
    return serveWithRanges(request, file, entry, 'audio/wav');
  }
  // A shared screen's picture or diagram: one plain file in the call's visuals folder, never a symlink.
  // An SVG is served with a policy that lets nothing in it load or run.
  async function visual(url, request) {
    if (typeof store.visualPath !== 'function') return notFound();
    const name = url.pathname.slice('/visuals/'.length);
    const type = VISUAL_TYPES[name.split('.').pop()];
    if (!type || !url.hostname) return notFound();
    let file;
    let entry;
    try {
      file = await store.visualPath(url.hostname, name);
      if (!file) return notFound();
      entry = await lstat(file);
    } catch { return notFound(); }
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 4 * 1024 * 1024) return notFound();
    if (request.method && request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    const headers = {
      'content-type': type, 'content-length': String(entry.size), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      ...(type === 'image/svg+xml' ? { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } : {}),
    };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(createReadStream(file)), { status: 200, headers });
  }

  return async function handler(request) {
    if (!request || typeof request.url !== 'string') return notFound();
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return notFound();
    }
    if (url.protocol !== SCHEME || url.username || url.password) return notFound();
    if (url.pathname.startsWith('/visuals/') && !url.search) return visual(url, request);
    if (url.pathname.startsWith('/examples/') && !url.search) return example(url, request);
    if (url.pathname !== `/${AUDIO_NAME}` || url.search) return notFound();
    const callId = url.hostname;
    if (!callId) return notFound();
    // audioPath validates the id and the call's real directory; the lstat below checks the file.
    // Range requests arrive many times per playback, so the call record is not parsed here.
    let file;
    let entry;
    try {
      file = await store.audioPath(callId);
      if (!file) return notFound();
      entry = await lstat(file);
    } catch {
      return notFound();
    }
    if (!entry.isFile() || entry.isSymbolicLink()) return notFound();
    return serveWithRanges(request, file, entry, 'audio/mp4');
  };
}

export function createReplayProtocol(deps) {
  return Object.freeze({ handler: createReplayHandler(deps) });
}

export default createReplayProtocol;
