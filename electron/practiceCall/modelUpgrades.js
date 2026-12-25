// Keeps the practice call's voice, transcription and on-device models current.
//
// Claude and DeepSeek move to a new version behind an alias. ElevenLabs has no such alias, so once a day this
// looks at the models it offers. A newer voice or transcription model is put through a short test
// (modelSelfTests.js) and used from then on only when it passes; if it later fails in a real call, the call
// carries on with the built-in model and the app goes back to it. The two on-device models are files checked by
// checksum whose input format can change between versions, so a newer one is only reported.
import nodeFs from 'node:fs';
import { atomicWriteFile } from '../utils/atomicWrite.js';
import { MODEL_ID } from './eleven/dialogueVoice.js';
import { LIVE_SCRIBE_MODEL } from './eleven/liveScribe.js';
import { SCRIBE_MODEL, SCRIBE_URL } from './eleven/scribe.js';
import { SMART_TURN_URL, TONE_URL } from './models/modelStore.js';

export const ELEVEN_MODELS_URL = 'https://api.elevenlabs.io/v1/models';
export const SMART_TURN_LIST_URL = 'https://huggingface.co/api/models?author=pipecat-ai&search=smart-turn&full=true';
export const TONE_RECORD_ID = /records\/(\d+)\//u.exec(TONE_URL)[1];
export const TONE_LATEST_URL = `https://zenodo.org/api/records/${TONE_RECORD_ID}/versions/latest`;

const HOUR_MS = 60 * 60 * 1000;
export const CHECK_EVERY_MS = 24 * HOUR_MS;
export const RETRY_AFTER_MS = 6 * HOUR_MS; // after a check that could not finish (offline, out of credit, a call opened)
export const RETEST_AFTER_MS = 14 * 24 * HOUR_MS; // a model that failed may be mended under the same name
const FIRST_CHECK_AFTER_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
// Zenodo refuses a request that names no client (403, 2026-12-21). The name says nothing about the app or its owner.
const CLIENT = Object.freeze({ 'User-Agent': 'model-version-check/1.0' });
// A refused socket looks the same as a lost connection, so one of those alone does not condemn a model.
const NETWORK_STRIKES = 2;

/** 'eleven_v4_turbo' -> [4, 0]; 'smart-turn-v3.2-gpu.onnx' -> [3, 2]; null when the name holds no version. */
export function modelVersion(name) {
  const match = /(?:^|[_-])v(\d+)(?:[._](\d+))?(?![\d])/u.exec(String(name ?? ''));
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : null;
}
export function isNewer(name, than) {
  const [a, b] = [modelVersion(name), modelVersion(than)];
  if (!a || !b) return false;
  return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
}
const newestFirst = (a, b) => (isNewer(a, b) ? -1 : isNewer(b, a) ? 1 : 0);

/** The general-purpose voice models newer than `current`, newest first. Voice design, voice changing and partner models have other names. */
export function newerVoiceModels(models, current) {
  const list = Array.isArray(models) ? models : [];
  const costOf = model => { const value = Number(model?.model_rates?.character_cost_multiplier); return Number.isFinite(value) ? value : null; };
  const currentCost = costOf(list.find(model => model?.model_id === current));
  return list
    .filter(model => /^eleven_v\d+(?:_\d+)?(?:_(?:turbo|flash|conversational|realtime))?$/u.test(model?.model_id ?? '')
      && model.can_do_text_to_speech === true && model.requires_alpha_access !== true && isNewer(model.model_id, current))
    .map(model => ({
      id: model.model_id, name: typeof model.name === 'string' && model.name ? model.name.slice(0, 80) : model.model_id,
      costsMore: currentCost !== null && costOf(model) !== null && costOf(model) > currentCost,
    }))
    // Of one version, the cheaper (real-time) one is tried before the one that costs more.
    .sort((a, b) => newestFirst(a.id, b.id) || Number(a.costsMore) - Number(b.costsMore));
}

/** The refusal of an unknown model names every model there is: "Available models: 'scribe_v2', 'scribe_v3'". */
export function newerTranscriptModels(message, current) {
  const listed = /available models:(.*)$/isu.exec(String(message ?? ''))?.[1] ?? '';
  return [...listed.matchAll(/'([^']+)'/gu)].map(match => match[1])
    .filter(id => /^scribe_v\d+(?:_\d+)?$/u.test(id) && isNewer(id, current)).sort(newestFirst)
    .map(id => ({ id, name: transcriptName(id), costsMore: false }));
}
/** The live transcription models, from the same kind of refusal: "Supported models: 'scribe_v2_realtime', 'scribe_v3_live'". */
export function newerLiveModels(message, current) {
  const listed = /supported models:(.*)$/isu.exec(String(message ?? ''))?.[1] ?? '';
  return [...listed.matchAll(/'([^']+)'/gu)].map(match => match[1])
    .filter(id => /^scribe_v\d+(?:_\d+)?_(?:live|realtime)$/u.test(id) && isNewer(id, current)).sort(newestFirst)
    .map(id => ({ id, name: `${transcriptName(id.replace(/_(?:live|realtime)$/u, ''))} Live`, costsMore: false }));
}
const transcriptName = id => id.replace(/^scribe_v(\d+)(?:_(\d+))?$/u, (_all, major, minor) => `Scribe v${major}${minor ? `.${minor}` : ''}`);

/** The newest Smart Turn version published, as 'v3.2', from the repository names and the files in them. */
export function newestSmartTurn(repositories) {
  const names = (Array.isArray(repositories) ? repositories : []).flatMap(repository => [
    String(repository?.id ?? '').split('/').pop(),
    ...(Array.isArray(repository?.siblings) ? repository.siblings.map(file => String(file?.rfilename ?? '').split('/').pop()) : []),
  ]).filter(name => /^smart-turn-v\d/u.test(name) && modelVersion(name)).sort(newestFirst);
  if (!names.length) return null;
  const [major, minor] = modelVersion(names[0]);
  return `v${major}.${minor}`;
}

const PARTS = Object.freeze({
  voice: { base: MODEL_ID, use: 'the voices in practice calls' },
  transcript: { base: SCRIBE_MODEL, use: 'call transcripts' },
  live: { base: LIVE_SCRIBE_MODEL, use: 'live transcription in calls' },
});
const emptyState = () => ({ version: 1, checkedAt: 0, triedAt: 0, adopted: {}, rejected: {}, notices: {}, dismissed: [] });
const plainObject = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

function readState(filePath, fs) {
  let saved;
  try { saved = plainObject(JSON.parse(fs.readFileSync(filePath, 'utf8'))); } catch { return emptyState(); }
  const state = emptyState();
  for (const name of ['checkedAt', 'triedAt']) if (Number.isFinite(saved[name])) state[name] = saved[name];
  for (const part of Object.keys(PARTS)) {
    const id = plainObject(saved.adopted)[part]?.id;
    // An app update can bring a built-in model that has caught up; the older saved choice is then dropped.
    if (typeof id === 'string' && /^[a-z0-9_]{1,60}$/u.test(id) && isNewer(id, PARTS[part].base)) state.adopted[part] = { id, name: String(saved.adopted[part].name ?? id).slice(0, 80), at: Number(saved.adopted[part].at) || 0 };
  }
  for (const [id, entry] of Object.entries(plainObject(saved.rejected))) if (Number.isFinite(entry?.at)) state.rejected[id] = { at: entry.at, reason: String(entry.reason ?? '').slice(0, 300) };
  for (const [id, entry] of Object.entries(plainObject(saved.notices))) {
    if (typeof entry?.title === 'string' && typeof entry?.text === 'string') state.notices[id] = { id, title: entry.title.slice(0, 200), text: entry.text.slice(0, 600), ...(typeof entry.seen === 'string' ? { seen: entry.seen } : {}) };
  }
  if (Array.isArray(saved.dismissed)) state.dismissed = saved.dismissed.filter(id => typeof id === 'string').slice(-100);
  return state;
}

/**
 * @param {object} options
 * @param {string} options.filePath where the choice, the refusals and the notices are kept
 * @param {Function} options.readKey resolves the ElevenLabs key
 * @param {{ voice: Function, transcript: Function }} options.tests `({ id, key, transcriptModel, signal }) -> { ok, reason }`; a throw means "could not tell"
 * @param {Function} [options.listLive] `({ key })` -> the service's list of live transcription models; without it they are not checked
 * @param {Function} [options.isBusy] true while a call window is open: nothing is checked, tested or switched then
 */
export function createModelUpgrades({
  filePath, readKey, tests, listLive = null, isBusy = () => false, fetch = globalThis.fetch, now = Date.now, logger = null, onChange = null,
  fs = nodeFs, write = atomicWriteFile,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle) },
} = {}) {
  if (typeof filePath !== 'string' || !filePath) throw new TypeError('The model check needs a file path.');
  const state = readState(filePath, fs);
  const strikes = new Map();
  let saving = Promise.resolve();
  let running = null;
  let timer = null;
  let stopped = false;
  const controller = new AbortController();

  const modelFor = part => state.adopted[part]?.id ?? PARTS[part].base;
  const save = () => {
    const data = `${JSON.stringify(state, null, 2)}\n`;
    saving = saving.then(() => write(filePath, data, { mkdir: true })).catch(error => logger?.warn?.(`[AiModels] the model choice was not saved: ${error?.message || error}`));
    return saving;
  };
  const notices = () => Object.values(state.notices).filter(notice => !state.dismissed.includes(notice.id)
    // A device notice goes away by itself once the app ships that version.
    && (notice.id.startsWith('smart-turn:') ? isNewer(`-${notice.seen}`, SMART_TURN_URL.split('/').pop()) : notice.id.startsWith('tone:') ? notice.seen !== TONE_RECORD_ID : true))
    .map(({ id, title, text }) => ({ id, title, text }));
  const changed = () => { void save(); try { onChange?.(); } catch { /* a listener must not stop the check */ } };
  const notify = (id, title, text, extra = {}) => { state.notices[id] = { id, title, text, ...extra }; };
  const clearNotices = prefix => { for (const id of Object.keys(state.notices)) if (id.startsWith(prefix)) delete state.notices[id]; };

  function reject(part, id, name, reason, title) {
    state.rejected[id] = { at: now(), reason };
    if (state.adopted[part]?.id === id) delete state.adopted[part];
    clearNotices(`${part}:`);
    notify(`${part}:failed:${id}`, title, reason);
    logger?.warn?.(`[AiModels] ${name} is not used for ${PARTS[part].use}: ${reason}`);
    changed();
  }

  /** A model adopted here failed in a real call and the built-in one did the job. */
  function reportFailure(part, id, code) {
    if (state.adopted[part]?.id !== id) return;
    const count = (strikes.get(id) ?? 0) + 1;
    strikes.set(id, count);
    if (code === 'voice-network' && count < NETWORK_STRIKES) return;
    const { name } = state.adopted[part];
    reject(part, id, name, `It failed during a call, so ${PARTS[part].use} are back on the model from before. It is tested again in two weeks.`, `Stopped using ${name}`);
  }

  async function getJson(url, headers) {
    const response = await fetch(url, { headers: { ...CLIENT, ...headers }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }
  async function transcriptListing(key) {
    // No audio is sent: the service answers a model it does not know with the names of those it has.
    const form = new FormData();
    form.append('model_id', 'scribe_newest');
    const response = await fetch(SCRIBE_URL, { method: 'POST', headers: { 'xi-api-key': key }, body: form, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
    const detail = (await response.json().catch(() => null))?.detail;
    const message = typeof detail === 'string' ? detail : detail?.message;
    if (!/available models:/iu.test(String(message ?? ''))) throw new Error(`the transcription models could not be listed (HTTP ${response.status})`);
    return message;
  }

  const inTheWay = () => stopped || isBusy();
  async function upgrade(part, candidates, key) {
    for (const candidate of candidates) {
      if (inTheWay()) return false;
      const refused = state.rejected[candidate.id];
      if (refused && now() - refused.at < RETEST_AFTER_MS) continue;
      if (candidate.costsMore) {
        notify(`${part}:price:${candidate.id}`, `${candidate.name} is out, but costs more`, `The app was not switched to it by itself. ${PARTS[part].use[0].toUpperCase()}${PARTS[part].use.slice(1)} stay on the current model.`);
        continue;
      }
      logger?.info?.(`[AiModels] testing ${candidate.name} for ${PARTS[part].use}`);
      const result = await tests[part]({ id: candidate.id, key, transcriptModel: modelFor('transcript'), signal: controller.signal });
      // A call that opened meanwhile keeps the model it started with; the test runs again later.
      if (inTheWay()) return false;
      if (!result?.ok) {
        reject(part, candidate.id, candidate.name, `It did not pass the app's test: ${result?.reason || 'no reason given'}. ${PARTS[part].use[0].toUpperCase()}${PARTS[part].use.slice(1)} stay on the current model, and it is tested again in two weeks.`, `${candidate.name} is out, but is not used yet`);
        continue;
      }
      delete state.rejected[candidate.id];
      strikes.delete(candidate.id);
      state.adopted[part] = { id: candidate.id, name: candidate.name, at: now() };
      clearNotices(`${part}:`);
      notify(`${part}:adopted:${candidate.id}`, `Now using ${candidate.name}`, `It is the newest model for ${PARTS[part].use}, and it passed the app's test.`);
      logger?.info?.(`[AiModels] now using ${candidate.name} for ${PARTS[part].use}`);
      return true;
    }
    return true;
  }

  async function runCheck() {
    let complete = true;
    const attempt = async (label, step) => {
      if (inTheWay()) { complete = false; return; }
      try { if (await step() === false) complete = false; } catch (error) {
        complete = false;
        logger?.warn?.(`[AiModels] ${label} not checked: ${error?.code ? `${error.code}: ` : ''}${error?.message || error}`);
      }
    };
    state.triedAt = now();
    let key = null;
    try { key = await readKey(); } catch { /* no ElevenLabs account: there is nothing of it to keep current */ }
    if (key) {
      // Transcription first: the voice test listens with it.
      await attempt('transcription', async () => upgrade('transcript', newerTranscriptModels(await transcriptListing(key), modelFor('transcript')), key));
      if (listLive) await attempt('live transcription', async () => upgrade('live', newerLiveModels(await listLive({ key }), modelFor('live')), key));
      await attempt('voices', async () => upgrade('voice', newerVoiceModels(await getJson(ELEVEN_MODELS_URL, { 'xi-api-key': key }), modelFor('voice')), key));
    }
    await attempt('Smart Turn', async () => {
      const newest = newestSmartTurn(await getJson(SMART_TURN_LIST_URL));
      if (!newest) throw new Error('no version was listed');
      clearNotices('smart-turn:');
      if (isNewer(newest, SMART_TURN_URL.split('/').pop())) notify(`smart-turn:${newest}`, `Smart Turn ${newest} is out`, 'It is the model on this Mac that tells when you have finished speaking. It has to be tested and added by hand, so the app stays on the current one.', { seen: newest });
    });
    await attempt('tone', async () => {
      const latest = String((await getJson(TONE_LATEST_URL))?.id ?? '');
      if (!/^\d+$/u.test(latest)) throw new Error('no version was listed');
      clearNotices('tone:');
      if (latest !== TONE_RECORD_ID) notify(`tone:${latest}`, 'A newer tone-of-voice model is out', 'It is the model on this Mac that hears how you sound. It has to be tested and added by hand, so the app stays on the current one.', { seen: latest });
    });
    if (complete) state.checkedAt = now();
    changed();
    return complete;
  }

  /** One check at a time; resolves false when it could not finish and is to be tried again. */
  function check() {
    if (inTheWay()) return Promise.resolve(false);
    running ??= runCheck().finally(() => { running = null; });
    return running;
  }
  const due = () => now() - state.checkedAt >= CHECK_EVERY_MS && (state.triedAt <= state.checkedAt || now() - state.triedAt >= RETRY_AFTER_MS);

  function schedule(ms) {
    timer = timers.setTimeout(async () => {
      try { if (due()) await check(); } catch (error) { logger?.warn?.(`[AiModels] the check failed: ${error?.message || error}`); }
      if (!stopped) schedule(HOUR_MS);
    }, ms);
    timer?.unref?.();
  }

  return Object.freeze({
    start() { if (!timer && !stopped) schedule(FIRST_CHECK_AFTER_MS); },
    stop() { stopped = true; controller.abort(); if (timer) timers.clearTimeout(timer); timer = null; },
    check, due, notices, reportFailure,
    voiceModel: () => modelFor('voice'),
    transcriptModel: () => modelFor('transcript'),
    liveModel: () => modelFor('live'),
    async dismiss(id) {
      if (typeof id !== 'string' || !id || id.length > 200) throw new TypeError('That notice is not known.');
      if (!state.dismissed.includes(id)) state.dismissed = [...state.dismissed, id].slice(-100);
      await save();
    },
    settled: () => saving,
  });
}

/** The voice factory on the model in use, falling back to the built-in one inside the same spoken line. */
export function upgradingVoiceFactory(createFactory, upgrades) {
  return options => createFactory({
    ...options, modelId: () => upgrades.voiceModel(), fallbackModelId: MODEL_ID,
    onModelFailed: (id, code) => upgrades.reportFailure('voice', id, code),
  });
}

/** The live transcript on the model in use, falling back to the built-in one inside the same call. */
export function upgradingLiveTranscriber(create, upgrades) {
  return options => create({ ...options, modelId: upgrades.liveModel(), onModelFailed: (id, code) => upgrades.reportFailure('live', id, code) });
}

/** Transcription on the model in use. A failure other than the account's own is tried again on the built-in model. */
export function upgradingTranscriber(transcribe, upgrades) {
  return async options => {
    const modelId = upgrades.transcriptModel();
    if (modelId === SCRIBE_MODEL) return transcribe({ ...options, modelId });
    let failure;
    try {
      const result = await transcribe({ ...options, modelId });
      if (result?.words?.length) return result;
      failure = { code: 'voice-protocol' };
    } catch (error) {
      if (options?.signal?.aborted || error?.code === 'voice-auth' || error?.code === 'voice-quota') throw error;
      failure = error;
    }
    const result = await transcribe({ ...options, modelId: SCRIBE_MODEL });
    // Both hearing nothing means there was nothing to hear.
    if (result?.words?.length) upgrades.reportFailure('transcript', modelId, failure.code);
    return result;
  };
}
