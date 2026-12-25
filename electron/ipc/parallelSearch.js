// Parallel Search for web research: the MCP server a research call may use, an image search and a
// plain page reader.
// Replaced Tavily 2026-11-14. There are two paths, and the free one always goes first (the owner's
// choice, 2026-12-25):
//  - free: the anonymous MCP at mcp.parallel.ai, no key and no account. Its limit is unpublished and
//    its tools never report remaining usage, so nothing polls for quota. A limit is remembered for an
//    hour, because a limit partway through a Claude research call makes the whole call start again.
//  - paid: the API key from the Keychain. Plain calls use the REST API (/v1/search, /v1/extract,
//    x-api-key); a research call, or a tool with no REST twin, uses the same MCP with the key in the
//    Authorization header. It is used only while free is limited, and for a page the free reader could
//    not read. A paid limit (or empty credit) is remembered for ten minutes, and so is a rejected key.
// Each limit belongs to the path the failing call used, never to "whichever is current": calls
// overlap, and a late free-limit error must not mark the paid path. Research stops, with what is
// finished kept (PARALLEL_SEARCH_EXHAUSTED), only when free is limited and paid cannot be used. Every
// plain call fails soft (an empty result). This app never lets Claude use its built-in
// WebSearch/WebFetch, so nothing else answers during a pause.
// Measured 2026-11-14 (docs/ai-test-runs.md): Parallel alone matched built-in and Parallel merged, so research runs Parallel alone.
// The plain page reader (parallelExtract) only accepts a fresh read: Parallel otherwise falls back to a stored copy of a
// page whose live fetch failed, which can show a removed posting as live (measured 2026-11-15, docs/ai-test-runs.md entry
// 2026-11-15-render-vs-parallel). Never use that reader to decide whether a posting is open.
import crypto from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';

const PARALLEL_MCP_URL = 'https://mcp.parallel.ai/mcp';
const PARALLEL_REST_URL = 'https://api.parallel.ai';
// Optional: a Parallel API key from platform.parallel.ai, used when the free path cannot answer.
const PARALLEL_KEYCHAIN_SERVICE = 'infinite-canvas-parallel-api-key';
const SECURITY_BIN = '/usr/bin/security';
// The six research tools the server offers (tools/list, 2026-11-14: the same six with and without
// an API key). send_feedback is deliberately absent: it files a report with a third party.
export const PARALLEL_RESEARCH_TOOLS = Object.freeze([
  'mcp__parallel__web_search',
  'mcp__parallel__web_fetch',
  'mcp__parallel__web_decisions',
  'mcp__parallel__find_verticals',
  'mcp__parallel__search_vertical',
  'mcp__parallel__image_search',
]);
/**
 * What a research prompt says about the tools above: Claude picks whichever fits (the owner's choice,
 * 2026-12-25). The server's own text tells Claude to wait until web_decisions is asked for by name, so
 * the approval is spelled out here.
 */
export const PARALLEL_TOOL_GUIDE = 'Use the web search tools you have been given to research this. Every one of them is approved, so choose whichever fits: '
  + 'web_search and web_fetch for ordinary pages; find_verticals, then search_vertical, for specialised sources such as places and local businesses; '
  + 'image_search for pictures; web_decisions for a probability, a choice or a score, without waiting to be asked for it by name; '
  + 'and web_research, when you have it, for one question that needs several steps (it costs the most, so use it when searches fall short).';
// Listed only for a signed-in call, so there is no free version of it. The web_monitor tools listed beside it are left out:
// a monitor goes on running, and costing, after the call that made it (tools/list with a key, 2026-12-25).
const PARALLEL_PAID_RESEARCH_TOOL = 'mcp__parallel__web_research';
/** The tools one research call is offered: the call's own (all six), plus web_research when it runs on the paid path (`key` given). */
export function parallelResearchTools(key = '', tools = PARALLEL_RESEARCH_TOOLS) {
  return [...tools, ...(validKey(String(key ?? '')) ? [PARALLEL_PAID_RESEARCH_TOOL] : [])];
}
// Every tool of the Parallel MCP server carries this prefix.
const PARALLEL_TOOL_PREFIX = 'mcp__parallel__';
/** True for any tool of the Parallel MCP server: a limit in its result means research is paused. */
export function isParallelToolName(name) { return typeof name === 'string' && name.startsWith(PARALLEL_TOOL_PREFIX); }
export const PARALLEL_EXHAUSTED_CODE = 'PARALLEL_SEARCH_EXHAUSTED';
/**
 * The error a Parallel limit turns into. Its caller asks again on the other path when that one is
 * usable; only when neither is does the run stop, to be resumed later.
 */
export function parallelExhaustedError() {
  return Object.assign(new Error('Free and paid Parallel Search are both unavailable. Research is paused.'), { code: PARALLEL_EXHAUSTED_CODE });
}
const SEARCH_TIMEOUT_MS = 20_000;
const FREE_LIMIT_MS = 60 * 60_000;
const PAID_LIMIT_MS = 10 * 60_000;
const KEY_REJECTED_MS = 10 * 60_000;
// Limit wording. Deliberately not a bare "exceeded", which also appears in unrelated timeouts.
// Paid, seen 2026-12-24 as a tool-level error inside an HTTP 200: "Error executing tool web_search: 402: Insufficient credit in account, ..."
// Free, seen 2026-11-14 as a JSON-RPC error (code -32000) inside an HTTP 200: "You've hit the free-tier rate limit for Parallel MCP. ..."
const LIMIT_WORDS = /insufficient (?:credit|balance|funds)|rate[\s_-]*limit|quota|too many requests|usage limit|limit (?:reached|exceeded)/iu;
// What the dock says. Nothing is shown while either path still answers, except that a rejected key needs replacing.
const PARALLEL_LIMIT_NOTICE = 'The free Parallel Search has reached its limit and the paid account is out of usage (rate limit or credits), so web research is paused; finished work is kept. Add credits at platform.parallel.ai, then press Resume now, or try again in 10 minutes.';
const PARALLEL_NO_KEY_NOTICE = `The free Parallel Search has reached its limit and no paid key is stored, so web research is paused; finished work is kept. Add a key to the Keychain item ${PARALLEL_KEYCHAIN_SERVICE} and press Resume now, or try again in about an hour.`;
const PARALLEL_BAD_KEY_NOTICE = `The free Parallel Search has reached its limit and the paid key was rejected, so web research is paused; finished work is kept. Replace the key in the Keychain item ${PARALLEL_KEYCHAIN_SERVICE} and press Resume now, or try again in about an hour.`;
const PARALLEL_KEY_NOTICE = `The paid Parallel key in the Keychain item ${PARALLEL_KEYCHAIN_SERVICE} was rejected. Web research goes on with the free search, and will pause if that reaches its limit. Replace the key (platform.parallel.ai).`;
let freeLimitedUntil = 0;
let paidLimitedUntil = 0;
let keyRejectedUntil = 0;
// The key that was rejected (in memory only), so a replaced key is not held to it.
let rejectedKey = '';
// True once a look in the Keychain found no usable key; the next look decides again.
let keyMissing = false;
// Parallel uses this id for its free-tier rate limiting. One per app run, never derived from the user.
const SESSION_ID = crypto.randomBytes(16).toString('hex');

/** True while the free path is being left alone after its limit. */
export function parallelFreeLimited(now = Date.now()) { return now < freeLimitedUntil; }
/** True while the paid path is being left alone after its own limit or empty credit. */
export function parallelPaidLimited(now = Date.now()) { return now < paidLimitedUntil; }
/** True while a rejected API key is being left unused. */
export function parallelKeyRejected(now = Date.now()) { return now < keyRejectedUntil; }
/** True only while neither path can answer: free is limited, and paid is limited, rejected or has no key. */
export function parallelBlocked(now = Date.now()) {
  return parallelFreeLimited(now) && (parallelPaidLimited(now) || parallelKeyRejected(now) || keyMissing);
}
/** The dock line while research is paused or the key needs replacing, or null. */
export function parallelSearchNotice(now = Date.now()) {
  if (!parallelBlocked(now)) return parallelKeyRejected(now) ? PARALLEL_KEY_NOTICE : null;
  if (keyMissing) return PARALLEL_NO_KEY_NOTICE;
  return parallelKeyRejected(now) ? PARALLEL_BAD_KEY_NOTICE : PARALLEL_LIMIT_NOTICE;
}
/** Forget both limits and a rejected or missing key (Resume, and tests). */
export function resetParallelLimit() { freeLimitedUntil = 0; paidLimitedUntil = 0; keyRejectedUntil = 0; rejectedKey = ''; keyMissing = false; }
/**
 * True when a reply says Parallel itself is limiting: HTTP 429 or 402, or limit wording in the
 * error text. A page that fails inside a normal reply (the `errors` list) never reaches this.
 */
export function isParallelLimitSignal({ status = 0, text = '' } = {}) {
  return status === 429 || status === 402 || LIMIT_WORDS.test(String(text ?? '').slice(0, 2000));
}
/**
 * Remember a limit on the path the failing call used ('free' for an hour, 'paid' for ten minutes);
 * true when the reply was one. `now` is the moment it was seen (the caller passes it so its
 * injected clock is honoured), defaulting to the real clock.
 */
export function noteParallelLimit(path, { status = 0, text = '' } = {}, now = Date.now()) {
  if (path !== 'free' && path !== 'paid') throw new TypeError('A Parallel limit needs the path that hit it.');
  if (!isParallelLimitSignal({ status, text })) return false;
  if (path === 'free') freeLimitedUntil = Math.max(freeLimitedUntil, now + FREE_LIMIT_MS);
  else paidLimitedUntil = Math.max(paidLimitedUntil, now + PAID_LIMIT_MS);
  return true;
}
function noteKeyRejected(key, now) {
  rejectedKey = key;
  keyRejectedUntil = Math.max(keyRejectedUntil, now + KEY_REJECTED_MS);
}

// A real key is one printable token. Anything else stored in the Keychain (a pasted sentence, a stray newline) is not a key and must never reach a header.
const validKey = text => (/^[\x21-\x7e]{16,200}$/u.test(text) ? text : '');

/** The API key from the login keychain, or '' when none is stored or the stored value is not key-shaped (the anonymous free endpoint is used then). */
export function readParallelKey({ execFile = nodeExecFile } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(SECURITY_BIN, ['find-generic-password', '-s', PARALLEL_KEYCHAIN_SERVICE, '-w'], { timeout: 10_000 }, (error, stdout) => {
        resolve(error ? '' : validKey(String(stdout ?? '').trim()));
      });
    } catch { resolve(''); }
  });
}

const paidUsable = (key, now) => {
  keyMissing = !validKey(String(key ?? ''));
  if (!keyMissing && key !== rejectedKey) keyRejectedUntil = 0;
  return !keyMissing && !parallelKeyRejected(now) && !parallelPaidLimited(now);
};
/** The path the next call takes: 'free' unless it is limited, then 'paid' when `key` can be used, else null (research pauses). */
export function parallelPath(key = '', now = Date.now()) {
  const paid = paidUsable(key, now);
  if (!parallelFreeLimited(now)) return 'free';
  return paid ? 'paid' : null;
}

/**
 * The one MCP server a Parallel research call is given: signed in with `key`, or anonymous without
 * one. The caller picks the path (parallelPath) and passes the key only for 'paid', so the server a
 * call used is always known. A key goes in the Authorization header, never the URL.
 */
export function parallelMcpServers(key = '') {
  return { parallel: { type: 'http', url: PARALLEL_MCP_URL, ...(validKey(String(key ?? '')) ? { headers: { Authorization: `Bearer ${key}` } } : {}) } };
}

/** The tool result's JSON ({ payload }) or the text of a tool-level failure ({ error }), from a plain JSON reply or a one-event stream. */
function parseToolReply(text) {
  let message = null;
  try { message = JSON.parse(text); } catch {
    const events = String(text ?? '').split('\n').filter(line => line.startsWith('data:'));
    for (let index = events.length - 1; index >= 0 && !message; index -= 1) {
      try { message = JSON.parse(events[index].slice(5).trim()); } catch { /* try the previous event */ }
    }
  }
  const result = message?.result;
  const body = (Array.isArray(result?.content) ? result.content : []).map(part => String(part?.text ?? '')).join('');
  if (message?.error) return { error: String(message.error?.message ?? 'error') };
  if (!result) return {};
  if (result.isError === true) return { error: body || 'error' };
  try { return { payload: JSON.parse(body) }; } catch { return {}; }
}

/** Runs `run(abortSignal)` under the caller's abort signal and a timeout; both are released afterwards. */
async function withAbortAndTimeout({ signal, timeoutMs }, run) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener?.('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(1, Number(timeoutMs) || SEARCH_TIMEOUT_MS));
  try {
    return await run(controller.signal);
  } catch { return null; } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', abort);
  }
}

const LIMITED = Symbol('parallel path limited');

/**
 * One Parallel MCP request on one path (paid when `key` is given): the reply's text, LIMITED when
 * that path is limited, or null on any other failure. The limit is noted for the path used here.
 */
async function postMcp({ method, params, key = '', fetch: fetchImpl = globalThis.fetch, signal, timeoutMs = SEARCH_TIMEOUT_MS, now = Date.now }) {
  if (signal?.aborted) return null;
  const path = key ? 'paid' : 'free';
  return withAbortAndTimeout({ signal, timeoutMs }, async (abortSignal) => {
    const response = await fetchImpl(PARALLEL_MCP_URL, {
      method: 'POST', signal: abortSignal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    });
    const text = await Promise.resolve(response?.text?.()).catch(() => '');
    const status = Number(response?.status) || 0;
    if (key && (status === 401 || status === 403)) { noteKeyRejected(key, now()); return null; }
    if (!response?.ok) return noteParallelLimit(path, { status, text }, now()) ? LIMITED : null;
    return text;
  });
}

/** One MCP tool call on one path: the payload, LIMITED, or null on any other failure (network, non-ok, tool error, bad JSON). */
async function callTool({ name, args, key = '', now = Date.now, ...options }) {
  const text = await postMcp({ method: 'tools/call', params: { name, arguments: { ...args, session_id: SESSION_ID } }, key, now, ...options });
  if (text === null || text === LIMITED) return text;
  const { payload, error } = parseToolReply(text);
  if (error !== undefined) return noteParallelLimit(key ? 'paid' : 'free', { text: error }, now()) ? LIMITED : null;
  return payload ?? null;
}

/** Asks one path for its tool list, which searches nothing, and notes a limit or a rejected key it reports. */
async function listTools({ key, now, ...options }) {
  const text = await postMcp({ method: 'tools/list', key, now, ...options });
  const error = typeof text === 'string' ? parseToolReply(text).error : undefined;
  if (error !== undefined) noteParallelLimit(key ? 'paid' : 'free', { text: error }, now());
}

/**
 * Whether the paid MCP takes this key, asked before a Claude call is started on it: a rejected key
 * would leave that call without any search tool. Lists the tools only, which searches nothing. An
 * unclear answer (a timeout, a network fault) counts as yes, and the call itself then decides.
 */
export async function parallelKeyAccepted({ key = '', now = Date.now, ...options } = {}) {
  if (!paidUsable(key, now())) return false;
  await listTools({ key, now, ...options });
  return paidUsable(key, now());
}
/**
 * Asked when a research call's MCP server did not connect: true when `path` is limited, or its key
 * rejected, which is noted; false when it was something else (an outage), which no other path cures.
 */
export async function parallelPathDown({ path, key = '', now = Date.now, ...options }) {
  await listTools({ key: path === 'paid' ? key : '', now, ...options });
  return path === 'paid' ? !paidUsable(key, now()) : parallelFreeLimited(now());
}

/** One paid REST call: the payload object, or null on any failure. A limit or a rejected key is noted. */
async function callRest({ path, body, key, fetch: fetchImpl = globalThis.fetch, signal, timeoutMs = SEARCH_TIMEOUT_MS, now = Date.now }) {
  if (signal?.aborted) return null;
  return withAbortAndTimeout({ signal, timeoutMs }, async (abortSignal) => {
    const response = await fetchImpl(`${PARALLEL_REST_URL}${path}`, {
      method: 'POST', signal: abortSignal,
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ ...body, session_id: SESSION_ID }),
    });
    const text = await Promise.resolve(response?.text?.()).catch(() => '');
    const status = Number(response?.status) || 0;
    if (status === 401 || status === 403) { noteKeyRejected(key, now()); return null; }
    if (!response?.ok) { noteParallelLimit('paid', { status, text }, now()); return null; }
    try { const payload = JSON.parse(text); return payload && typeof payload === 'object' ? payload : null; } catch { return null; }
  });
}

/**
 * One plain call, free first. The paid path takes it when free is limited, now or by this very call.
 * With `usable`, it also takes a free reply that says too little. `paid` runs the paid request.
 */
async function callParallel({ tool, args, key = '', paid, usable = null, now = Date.now, ...options }) {
  const path = parallelPath(key, now());
  if (!path) return null;
  if (path === 'free') {
    const payload = await callTool({ name: tool, args, now, ...options });
    if (payload !== LIMITED && (!usable || usable(payload))) return payload;
    if (options.signal?.aborted || !paidUsable(key, now())) return null;
  }
  const payload = await paid({ key, now, ...options });
  return payload === LIMITED ? null : payload;
}

/**
 * Images on the web for a shared screen, from Parallel's image search: [{ title, imageUrl, pageUrl, width, height }],
 * best first, or [] on any failure. No AI. The free path runs Parallel's "fast" mode; signed in with the key, used
 * only while free is limited, it runs "advanced" (better results). They are only links: nothing here judges them.
 */
export async function parallelImageSearch({ objective, queries = [], key = '', fetch: fetchImpl = globalThis.fetch, signal, timeoutMs = 20_000, now } = {}) {
  const search_queries = (Array.isArray(queries) ? queries : []).map(item => String(item ?? '').trim().slice(0, 200)).filter(Boolean).slice(0, 3);
  if (!search_queries.length) return [];
  const args = { objective: String(objective ?? '').slice(0, 1000), search_queries };
  const body = await callParallel({
    tool: 'image_search', args, key, fetch: fetchImpl, signal, timeoutMs, now,
    paid: options => callTool({ name: 'image_search', args, ...options }),
  });
  const found = [];
  for (const result of Array.isArray(body?.results) ? body.results : []) {
    let image;
    try { image = new URL(String(result?.image_url ?? '')); } catch { continue; }
    if (image.protocol !== 'https:' || image.username || image.password) continue;
    found.push({
      title: String(result?.title ?? '').trim().slice(0, 200), imageUrl: image.href, pageUrl: String(result?.source_page_url ?? ''),
      width: Number(result?.width) || 0, height: Number(result?.height) || 0,
    });
  }
  return found;
}

/** Newest page copy the reader accepts: an older one is a stored copy, not a read. */
const PARALLEL_EXTRACT_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const pageMs = value => { if (typeof value !== 'string' || !value.trim()) return null; const ms = Date.parse(value); return Number.isFinite(ms) ? ms : null; };

/**
 * The text of one page Parallel's fetch tool read, or '' when it could not read it. No AI: the
 * tool returns the page's own text. A site that blocks the app's download (a bot challenge, a
 * 403) often serves this reader the page anyway. A page that fails inside a successful reply
 * comes back under `errors`, not as a tool error, and is '' here too.
 * The reader only accepts a fresh read: Parallel otherwise falls back to a stored copy that can
 * show a removed posting as live (measured 2026-11-15, docs/ai-test-runs.md entry
 * 2026-11-15-render-vs-parallel). The free call cannot ask for a live fetch, so its `acquired_at` is
 * checked against PARALLEL_EXTRACT_MAX_AGE_MS. When it read nothing, or only an old copy, the page is
 * read again on the paid REST path, which does ask for one (fetch_policy, no cache fallback) and is
 * held to the same age. Never use this reader to decide whether a posting is open.
 */
export async function parallelExtract({ url, key = '', fetch: fetchImpl = globalThis.fetch, signal, timeoutMs = 45_000, now } = {}) {
  let page;
  try { page = new URL(String(url ?? '')); } catch { return ''; }
  if (page.protocol !== 'https:' || page.username || page.password) return '';
  const objective = 'The full text of this job posting page.';
  const clock = typeof now === 'function' ? now : Date.now;
  const pageText = (body) => {
    if (!body) return '';
    const failed = Array.isArray(body.errors) ? body.errors : [];
    if (failed.some(entry => entry?.url && String(entry.url) === page.href)) return '';
    const results = Array.isArray(body.results) ? body.results : [];
    const result = results.find(entry => String(entry?.url ?? '') === page.href) || results[0];
    // An old stored copy is not a read; a missing or unparseable acquired_at is accepted as before.
    const acquiredAt = pageMs(result?.acquired_at);
    if (acquiredAt !== null && clock() - acquiredAt > PARALLEL_EXTRACT_MAX_AGE_MS) return '';
    return String(result?.full_content ?? '').trim();
  };
  return pageText(await callParallel({
    tool: 'web_fetch', args: { urls: [page.href], objective, full_content: true }, usable: body => pageText(body) !== '',
    paid: options => callRest({
      path: '/v1/extract',
      body: { urls: [page.href], objective, advanced_settings: { full_content: true, fetch_policy: { max_age_seconds: 600, disable_cache_fallback: true } } },
      ...options,
    }),
    key, fetch: fetchImpl, signal, timeoutMs, now: clock,
  }));
}
