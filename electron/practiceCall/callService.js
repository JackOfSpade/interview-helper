import nodeFs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { PRACTICE_AUDIO_MESSAGES } from '../interviewPracticeAudio.js';
import { DEFAULTS, MODELS, MODULES, defaultModelSizes } from './callDefaults.js';
import { logNote, logWarn } from './logNote.js';
import { createCallCandidateVoice, warmUpVoice } from './callCandidateVoice.js';
import { createCallDebugLog } from './callDebugLog.js';
import { createCallPlanStage, initialsOf, voiceView } from './callPlanStage.js';
import { createPlanLoad, sha256 } from './callPlanLoad.js';
import { createCallReview, recallReviewOf } from './callReview.js';
import { CLASSIFIER_INSTRUCTIONS, createCallSessions } from './callSessions.js';
import { createCallStage } from './callStage.js';
import { createCallWand } from './callWand.js';
import { RECORDINGS_KEPT } from './callStore.js';
import { poolForDraft } from './draftAnswer.js';
import { createExampleAnswers } from './exampleAnswer.js';
import { buildCallRecord, clampedEndOfCutSegment } from './transcriptRecord.js';
import { askedNotesOf, preparedAnswerText, promptBrief, targetMinutesOf } from './planFacts.js';
import { createPlaybackMirror } from './playbackMirror.js';
import { createRoomTools } from './callRoomTools.js';
import { createVoiceDraws, describeVoice } from './voiceDraws.js';
import { createRecordingFiles } from './recordingFiles.js';
import { GENERAL_COUNTS_KEY } from './questionHistory.js';
import { createSavedInterviewStore, isSavedInterviewId } from './savedInterviews.js';
import { DEFAULT_CALL_THRESHOLDS } from '../interviewPracticeCallEngine.js';
import { RECALL_THRESHOLDS, recallCallPlan } from '../recall/interviewer.js';

const PHASES = Object.freeze(['consent', 'downloading', 'precheck', 'ringing', 'missed', 'calling', 'connecting', 'in-call', 'ended', 'analyzing', 'replay', 'error']);
// Shown on the setup card. It names no vendor or tool: the call window reads as a real call.
const USAGE_LIMIT_MESSAGE = 'Your feedback after this call may take longer than usual.';
// The setup steps in the order they run; the window lists them and marks the one in progress.
const SETUP_STEPS = Object.freeze(['account', 'voices', 'plan', 'voice', 'audio', 'screens', 'sessions']);
// How long after Ready the call rings: long enough to feel like someone dialling in, short enough not to drag.
const RING_DELAY_MIN_MS = 3000;
const RING_DELAY_MAX_MS = 7000;
// An unanswered ring gives up after this long and becomes a missed call (the owner's choice: three rings of the chime).
const RING_TIMEOUT_MS = 10000;
// A missed call can be returned for this long. The microphone, the recording and the three
// warm sessions stay up meanwhile, so the wait is bounded; after it the interviewer is gone.
const MISSED_HOLD_MS = 10 * 60 * 1000;
// How long the interviewer takes to pick up a returned call: they were just trying to reach the
// candidate, so the phone is in their hand. Usually long enough to hear it ring once on their side.
const CALLBACK_PICKUP_MIN_MS = 2000;
const CALLBACK_PICKUP_MAX_MS = 5000;
const PRECHECK_FAILED_MESSAGE = 'Something went wrong while getting your interview ready. Try starting the call again.';
// An interviewer who stays on after the call is over leaves 1.0 to 3.0 s later, in steps of 0.1 s, each on their own draw.
const LEAVE_MIN_MS = 1000;
const LEAVE_STEP_MS = 100;
const LEAVE_STEPS = 21;
// A recording of a call everyone has left ends this long after the last interviewer went, like a meeting that closes.
const LEFT_TAIL_MS = 1500;

function practiceAudioMessage(code) {
  return PRACTICE_AUDIO_MESSAGES[code] || PRACTICE_AUDIO_MESSAGES['capture-failed'];
}

function plainArgs(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Practice call requires a valid request.');
  return value;
}
/** The candidate's optional steering text; kept apart from the strict six-key load args. */
function steeringText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    const error = new TypeError('Practice call steering must be a string.');
    error.code = 'practice-call-args';
    throw error;
  }
  const trimmed = value.trim();
  return trimmed;
}
/** The pool keeps one stamp per voice; the newest one is the voice to avoid on the next call. */
function mostRecentlyUsed(lastUsed) {
  let best = null;
  for (const [voiceId, at] of Object.entries(lastUsed && typeof lastUsed === 'object' ? lastUsed : {})) {
    const value = Number(at);
    if (!voiceId || !Number.isFinite(value)) continue;
    if (!best || value > best.at) best = { voiceId, at: value };
  }
  return best ? best.voiceId : null;
}
// Where the planner starts looking for a person's first name: a letter that differs from call to call and voice to
// voice, so the same few names are not written every time. Taken from the call and voice ids, not from the call's
// random draws, which other draws depend on.
const NAME_START_LETTERS = 'ABCDEFGHIJKLMNOPRSTVWYZ';
function nameStartOf(callId, voiceId) {
  return NAME_START_LETTERS[Number.parseInt(sha256(`${callId}:${voiceId}`).slice(0, 8), 16) % NAME_START_LETTERS.length];
}
function teamFor(brief) {
  const role = brief?.role ?? {};
  const named = String(role.team ?? role.department ?? '').trim();
  return named;
}
/**
 * The lead's temperament when the request or the brief gives one, as written (the live interviewer's prompt prints it
 * as given); otherwise null, and the planner writes the lead's temperament itself.
 */
function temperamentFor({ request, brief } = {}) {
  const asked = String(request?.temperament ?? brief?.practice?.temperament ?? brief?.temperament ?? '').trim();
  return asked || null;
}

// The reply's model. Measured live 2026-11-19 (scripts/practice-probes/main-latency-breakdown.mjs, the real
// instructions of call-mwnvhypn-666sq7, 12 turns in order, low effort): Opus waits p50 2.4 to 2.6 s for its
// first stream event and reaches its first clause at p75 3.3 to 3.6 s; Sonnet starts at p50 0.65 s and has its
// first clause at p75 0.76 s, first sentence 0.93 s. The earlier blind-judged benchmark (docs section 10) rated
// Opus low 83% and Sonnet low 77%. Rechecked 2026-11-19 on the 26 real turns of that call, blind: Opus won 43 turn
// votes to Sonnet's 22 (13 ties) and both whole-conversation judges preferred it (8.0 and 7.8 against 6.5); Sonnet
// also numbered the planned questions in its own order instead of the plan's, which breaks question tracking.
export const MAIN_REPLY_MODELS = Object.freeze({
  opus: Object.freeze({ model: 'opus', effort: 'low' }),
  sonnet: Object.freeze({ model: 'sonnet', effort: 'low' }),
});
export const DEFAULT_MAIN_REPLY_MODEL = 'opus';
const CHAT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** The pictures pasted into a chat message, checked: at most four, of a kind and size the interviewer can be sent. */
function chatImagesOf(value) {
  if (value === undefined) return [];
  const fine = Array.isArray(value) && value.length <= 4 && value.every(image => CHAT_IMAGE_TYPES.has(image?.mediaType)
    && typeof image.data === 'string' && image.data.length <= 5_000_000 && BASE64_RE.test(image.data)
    && typeof image.thumb === 'string' && image.thumb.length <= 500_000 && /^data:image\/(png|jpeg);base64,/.test(image.thumb));
  if (!fine) throw new TypeError('sendChat expects at most 4 pictures');
  return value;
}

// How many library voices of each gender the planner chooses the candidate's voice among.
const CANDIDATE_VOICE_OFFERS = 3;

function freshState() {
  return {
    phase: 'precheck', callId: null, persona: null, meetingTitle: '', floor: null, candidateVoicing: false, elapsedMs: 0, muted: false, mutedHint: null, microphoneUnavailable: false, microphoneFailed: false, microphoneReconnecting: false, level: 0, speaking: null, candidateSpeaking: false,
    typing: false, paused: false, chat: [], captions: [], modelDownload: null, usageWarning: null, setup: null, error: null, notice: null, analysisStage: null,
    interviewerLeft: false, connectionLost: false, feedbackRequested: true, feedbackChoice: null, missed: null, participants: [], speakingId: null, overSpeakingId: null,
    screen: null, sharing: null, pad: { open: false, lang: '', text: '', choice: '', options: [] },
  };
}
const ENGINE_NOTICES = Object.freeze({
  'voice-open-failed': 'Your connection is unstable. They may take a moment to respond.',
  'voice-failed': 'Your connection is unstable. They may take a moment to respond.',
  'playback-stalled': 'Poor connection. Audio may be choppy.',
  // The candidate's voice could not say a sent message, twice: nobody heard it (it stays in the chat history).
  'candidate-voice-failed': "Your audio didn't go through. Send your message again.",
});
// The live transcript lost its connection: what is said meanwhile arrives late, once it is back.
const HEARING_NOTICE = Object.freeze({ code: 'live-transcript-lost', message: 'Your connection is unstable. They may not hear you clearly.' });
const NO_CREDIT_MESSAGE = 'Your ElevenLabs credit has run out, so your answers could no longer be heard and the call ended.';
/** Why the audio helper or the live transcript ended the call, in words. */
function helperErrorState(event) {
  const code = typeof event?.code === 'string' && event.code ? event.code : 'capture-failed';
  return errorState(code, event?.cause === 'voice-quota' ? NO_CREDIT_MESSAGE : practiceAudioMessage(code));
}
const wordCountOf = text => String(text ?? '').trim().split(/\s+/u).filter(Boolean).length;
function errorState(code, message) {
  return { code, message: typeof message === 'string' && message ? message : 'The call could not continue.' };
}

/**
 * Main-process call orchestrator. Every side effect (audio, models, ElevenLabs,
 * Claude, analysis, clock) is injected; the default imports are resolved lazily
 * so tests and non-Electron hosts never load them.
 */
export function createPracticeCallService(deps = {}) {
  if (!deps.store || typeof deps.store.ensure !== 'function') throw new TypeError('Practice call service requires a call store.');
  // The model that writes the reply.
  const mainReply = MAIN_REPLY_MODELS[deps.mainModel] ?? MAIN_REPLY_MODELS[DEFAULT_MAIN_REPLY_MODEL];
  // The last background tidy of leftover raw audio (tidyLeftoverAudio), so a test or a shutdown can wait for it.
  let tidying = Promise.resolve();
  // The per-call debug log (callDebugLog.js): best effort, a no-op while no call has a folder.
  let debug = null;
  const dbg = (event, fields) => { try { debug?.log(event, fields); } catch { /* logging is best effort */ } };
  const warn = message => { logWarn(deps.logger, message); dbg('warn', { message }); };
  const userDataPath = deps.userDataPath;
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('Practice call service requires the user data path.');
  const clock = deps.clock ?? { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle) };
  const newId = deps.newId ?? (() => `call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  const fs = deps.fs ?? fsPromises;
  // The track writer and the mixdown use synchronous file calls, which the promise API lacks.
  const audioFs = deps.fs ?? nodeFs;
  const store = deps.store;
  // Interviews kept for holding again (savedInterviews.js): plain files, so the real store is the default.
  const savedInterviews = deps.savedInterviews ?? createSavedInterviewStore({ rootDir: path.join(userDataPath, 'practice-interviews'), fs });
  const roomTools = createRoomTools({ resolve, warn });
  const { questionHistory, postingCountsKey, loadPlanParts, loadPlan } = createPlanLoad({ deps, resolve, userDataPath, fs, warn });
  const { openVoicePool, builtInVoicesOf, drawCandidateVoices, drawExtraVoices } = createVoiceDraws({ resolve, userDataPath, warn, note });
  const { tidyLeftoverAudio, encodeRecording } = createRecordingFiles({ store, fs, audioFs, resolve, logger: deps.logger, currentCall: () => call });
  let state = freshState();
  let call = null;
  let starting = false;
  let finishing = false;
  let elapsedTimer = null;
  const stateListeners = new Set();
  const eventListeners = new Set();
  const replayListeners = new Set();
  const snapshot = () => ({
    ...state, chat: state.chat.map(item => ({ ...item })), captions: state.captions.map(item => ({ ...item })),
    notice: state.notice ? { ...state.notice } : null, setup: state.setup ? { ...state.setup } : null, participants: state.participants.map(item => ({ ...item })),
    screen: state.screen ? { ...state.screen, ...(state.screen.visual ? { visual: { ...state.screen.visual } } : {}) } : null, sharing: state.sharing ? { ...state.sharing } : null, pad: { ...state.pad },
  });
  const publish = () => { const next = snapshot(); for (const listener of stateListeners) { try { listener(next); } catch { /* listeners stay isolated */ } } };
  const emitEvent = event => {
    const payload = event && typeof event === 'object' && event.kind === undefined && typeof event.type === 'string'
      ? { ...event, kind: event.type } : event;
    for (const listener of eventListeners) { try { listener(payload); } catch { /* listeners stay isolated */ } }
  };
  const emitReplay = replay => { for (const listener of replayListeners) { try { listener(replay); } catch { /* listeners stay isolated */ } } };
  const {
    readAnalysis, reviewTextOf, recordRecall, overruleRecall, recallRetryArgs, analysisEvent,
    transcriberFor, storeAnalysis, retryAnalysis, recordHistory, currentRetry,
  } = createCallReview({
    deps, store, fs, resolve, clock, dbg, warn, savedInterviews, postingCountsKey, getReplay, emitReplay, emitEvent,
    getState: () => state,
    host: {
      isBusy: () => !!(starting || finishing || (call && !call.finished)),
      lock: () => { finishing = true; },
      unlock: () => { finishing = false; },
      // Returns what puts the earlier log back.
      swapDebug: log => { const previous = debug; debug = log; return () => { if (debug === log) debug = previous; }; },
    },
  });
  const callStage = createCallStage({ getState: () => state, getCall: () => call, clock, dbg, emitEvent, publish, presenterNameOf });
  const { callMs, closeScreenEntry, snapshotPad, cancelPendingShare, sharedScreenForDraft, visualView, onStageEvent } = callStage;
  const { settingGender, warmCandidateVoice, buildCandidateVoice, makeCandidateVoice } = createCallCandidateVoice({ deps, resolve, clock, dbg, warn });
  // The remark heard over the current speaker lasts about as long as its words take to say.
  let overTimer = null;
  function clearOver() {
    if (overTimer !== null) { clock.clearTimeout(overTimer); overTimer = null; }
    state.overSpeakingId = null;
  }
  const setPhase = phase => {
    if (!PHASES.includes(phase)) return;
    dbg('phase', { from: state.phase, phase, elapsedMs: state.elapsedMs });
    state.phase = phase;
    if (phase !== 'precheck') state.setup = null;
    if (phase === 'ended' || phase === 'analyzing' || phase === 'replay' || phase === 'error') { state.speaking = null; state.candidateSpeaking = false; state.candidateVoicing = false; state.speakingId = null; clearOver(); }
    publish();
  };
  /** Names the setup step now running (and the planner's attempt) for the window's progress list. */
  const setSetupStep = (step, attempt = 1) => {
    if (!SETUP_STEPS.includes(step)) return;
    dbg('setup-step', { step, attempt });
    state.setup = { step, attempt };
    publish();
  };
  function stopElapsedTimer() {
    if (elapsedTimer === null) return;
    try { clock.clearTimeout(elapsedTimer); } catch { /* already cleared */ }
    elapsedTimer = null;
  }
  /** Time the pause has held the call so far, finished stretches plus the one still open. */
  const pausedTotalMs = self => Math.max(0, Math.round((self?.pausedMs || 0) + (self?.pausedSince ? clock.now() - self.pausedSince : 0)));
  /** The call timer the window shows: wall time without paused time, so it freezes and never jumps back. */
  const onScreenMs = self => Math.max(0, Math.round(clock.now() - self.startedAt) - pausedTotalMs(self));
  function setPausedState(self, paused, quiet = false, spokeMs = 0) {
    if (!self) return;
    const wasPaused = !!self.pausedSince;
    if (paused && !self.pausedSince) {
      self.pausedSince = clock.now();
      // The span sits on the recording's clock like the transcript (the lead is trimmed off at finish).
      (self.pauseSpans ||= []).push({ startMs: callMs(self) });
    }
    if (!paused && self.pausedSince) {
      const open = self.pauseSpans?.at(-1);
      if (open && open.endMs === undefined) open.endMs = Math.max(open.startMs, callMs(self) - spokeMs); // they spoke that long before the pause was ended by it
      self.pausedMs = (self.pausedMs || 0) + Math.max(0, Math.round(clock.now() - self.pausedSince - spokeMs));
      self.pausedSince = 0;
    }
    state.paused = !!paused && !quiet; // the wand's quiet pause stops the clock like any pause but shows nothing
    // A late colleague's wait runs on the call clock: a pause holds it, and the resume picks it up where it stopped.
    if (paused && !wasPaused) clearLateJoins(self);
    else if (!paused && wasPaused) armJoinTimers(self);
  }
  function startElapsedTimer() {
    stopElapsedTimer();
    const tick = () => {
      elapsedTimer = null;
      if (!call || call.finished) return;
      state.elapsedMs = onScreenMs(call);
      publish();
      elapsedTimer = clock.setTimeout(tick, 1000);
    };
    elapsedTimer = clock.setTimeout(tick, 1000);
  }
  function clearLateJoins(self) {
    for (const handle of self?.joinTimers || []) { try { clock.clearTimeout(handle); } catch { /* already fired */ } }
    if (self) self.joinTimers = [];
  }
  function clearJoinTimers(self) {
    for (const handle of [...(self?.joinTimers || []), ...(self?.leaveTimers || [])]) { try { clock.clearTimeout(handle); } catch { /* already fired */ } }
    if (self) { self.joinTimers = []; self.leaveTimers = []; }
  }
  /** The ids of the interviewers who have joined, the lead first. */
  const joinedIds = self => [...(self.persona ? ['A'] : []), ...(self.panel || []).filter(entry => entry.joined).map(entry => entry.id)];
  /** The interviewers shown on the call: the lead first, then each colleague who has joined. */
  function showParticipants(self) {
    // Each interviewer leaves on their own once the call is over; everyone is gone when the line dropped.
    const statusOf = id => (self.interviewerLeft || Number.isFinite(self.leftAt?.[id]) ? 'left' : 'joined');
    const lead = self.persona ? [{ id: 'A', name: self.persona.name, role: self.persona.role, focus: '', status: statusOf('A') }] : [];
    state.participants = [...lead, ...(self.panel || []).filter(entry => entry.joined).map(entry => ({
      id: entry.id, name: entry.name, role: entry.role, focus: entry.focus, status: statusOf(entry.id),
    }))];
  }
  /** Each interviewer on the call at its end draws their own leaving delay: 1.0 to 3.0 s in steps of 0.1 s. */
  function armDepartures(self) {
    const random = deps.random ?? Math.random;
    const ids = joinedIds(self);
    self.leftAt = {};
    self.leaveTimers = [];
    const draws = ids.map(id => {
      const value = Number(random());
      const step = Number.isFinite(value) ? Math.min(LEAVE_STEPS - 1, Math.max(0, Math.floor(value * LEAVE_STEPS))) : 0;
      return { id, delayMs: LEAVE_MIN_MS + step * LEAVE_STEP_MS };
    });
    dbg('departures', { delays: draws });
    if (!draws.length) { everyoneLeft(self); return; }
    for (const { id, delayMs } of draws) self.leaveTimers.push(clock.setTimeout(() => interviewerLeaves(self, id), delayMs));
  }
  function interviewerLeaves(self, id) {
    if (call !== self || self.finished || self.interviewerLeft || Number.isFinite(self.leftAt?.[id])) return;
    const atMs = Math.max(0, Math.round(clock.now() - self.startedAt));
    self.leftAt[id] = atMs;
    const everyone = joinedIds(self);
    if (everyone.every(other => Number.isFinite(self.leftAt[other]))) everyoneLeft(self, atMs, false);
    else showParticipants(self);
    publish();
    dbg('participant-left', { id, atMs });
    emitEvent({ type: 'participant-left', id, name: presenterNameOf(self, id), atMs });
  }
  /** The last interviewer is gone (or the line dropped): the notice, the full-stage candidate tile and the closed chat follow from this. */
  function everyoneLeft(self, atMs = Math.max(0, Math.round(clock.now() - self.startedAt)), publishNow = true) {
    self.interviewerLeft = true;
    self.interviewerLeftAtMs = atMs;
    state.interviewerLeft = true;
    state.typing = false;
    showParticipants(self);
    if (publishNow) publish();
  }
  /** The name of whoever has the floor under this id: a colleague, else the lead. */
  function presenterNameOf(self, id) {
    const shown = state.participants.find(item => item.id === id);
    if (shown?.name) return shown.name;
    const colleague = (self?.panel || []).find(entry => entry.id === id);
    if (colleague?.name) return colleague.name;
    return id === 'A' ? self?.persona?.name || '' : '';
  }
  /**
   * How much of [startMs, endMs] (recording clock) falls in paused time: the finished pauses, and the one
   * still open, which runs to now.
   */
  function pausedOverlapMs(self, startMs, endMs) {
    let total = 0;
    for (const span of self?.pauseSpans || []) {
      if (!Number.isFinite(span.startMs)) continue;
      const spanEnd = Number.isFinite(span.endMs) ? span.endMs : (self.pausedSince ? callMs(self) : span.startMs);
      total += Math.max(0, Math.min(spanEnd, endMs) - Math.max(span.startMs, startMs));
    }
    return Math.round(total);
  }
  /**
   * Where each sent message stands with the candidate's voice: 'waiting' (queued, its voice not made yet), 'ready'
   * (made: about to play, or held for the end of a pause), 'playing' (its line has started) or 'failed' (never spoken).
   * A message on a call without a voice has no `voice` at all. The window's wand spins only while its message waits.
   */
  function settleVoice(chatIds, voice) {
    const ids = new Set(Array.isArray(chatIds) ? chatIds : []);
    if (!ids.size) return;
    const open = entry => entry.voice === 'waiting' || (entry.voice === 'ready' && voice !== 'ready');
    state.chat = state.chat.map(entry => (entry.from === 'candidate' && ids.has(entry.id) && open(entry) ? { ...entry, voice } : entry));
  }
  /** Nothing more will be spoken: every message still waiting on the voice is let go. */
  function releaseWaitingVoices() {
    const open = entry => entry.voice === 'waiting' || entry.voice === 'ready';
    if (!state.chat.some(open)) return;
    state.chat = state.chat.map(entry => (open(entry) ? { ...entry, voice: 'failed' } : entry));
  }
  function joinColleague(self, entry) {
    // Nobody joins a paused call: the resume re-arms the wait for what is left of it.
    if (call !== self || self.finished || self.interviewerEnded || self.interviewerLeft || entry.joined || self.pausedSince) return;
    entry.joined = true;
    entry.joinedAtMs = Math.max(0, Math.round(clock.now() - self.startedAt));
    // A session restarted later reads the panel from self.panel, so it sees this colleague as on the call.
    showParticipants(self);
    publish();
    dbg('participant-joined', { id: entry.id, name: entry.name, atMs: entry.joinedAtMs });
    emitEvent({ type: 'participant-joined', id: entry.id, name: entry.name });
    try { self.engine?.participantJoined?.(entry.id); } catch { /* the engine may be stopping */ }
  }
  /**
   * Each late colleague joins joinDelayMs into the call as the window's clock counts it, without paused time: none is
   * armed while paused, and re-arming (on resume) waits only for what is left of each delay.
   */
  function armJoinTimers(self) {
    clearLateJoins(self);
    if (call !== self || self.finished || !self.inCall || self.interviewerEnded || self.interviewerLeft || self.pausedSince) return;
    const elapsed = onScreenMs(self);
    for (const entry of self.panel || []) {
      if (entry.joins !== 'late' || entry.joined) continue;
      self.joinTimers.push(clock.setTimeout(() => joinColleague(self, entry), Math.max(0, entry.joinDelayMs - elapsed)));
    }
  }
  const fail = (code, cause, detail = cause) => {
    // The window shows a plain message; the cause goes to the app log so a failed call can be diagnosed.
    warn(`[PracticeCall] ${code}: ${detail?.message || detail?.userMessage || 'no detail'}`);
    // A setup failure with no plain message of its own gets a general one: its own text (a network error, a planner
    // check) is for the log, not the window.
    const message = cause?.userMessage || (code === 'voice-key-missing' ? 'Your ElevenLabs key could not be read on this Mac. Check that it is saved, then start the call again.'
      : code === 'precheck-failed' ? PRECHECK_FAILED_MESSAGE : cause?.message);
    dbg('fail', { code, message: detail?.message || detail?.userMessage || null, stack: typeof detail?.stack === 'string' ? detail.stack.split('\n').slice(0, 6).join('\n') : undefined });
    const failed = call;
    call = null;
    starting = false;
    stopElapsedTimer();
    state.modelDownload = null;
    if (failed) {
      failed.finished = true;
      failed.pendingPad = null;
      cancelPendingShare(failed);
      // A call that failed before it was answered has no record: its empty folder goes too.
      releaseCall(failed).catch(() => {}).then(() => closeDebug(failed)).then(() => (failed.inCall ? null : store.remove?.(failed.callId))).catch(() => {});
    }
    state.error = errorState(code, message);
    setPhase('error');
    return snapshot();
  };
  const alreadyRunning = () => ({
    ...snapshot(), phase: 'error', error: { code: 'already-running', message: 'A call is already running.' },
  });

  async function resolve(name) {
    if (deps[name] !== undefined && deps[name] !== null) return deps[name];
    const factory = DEFAULTS[name] ?? MODULES[name];
    if (typeof factory !== 'function') throw new Error(`practice call service: ${name} is unavailable`);
    return factory();
  }

  async function downloadModels() {
    const self = call;
    if (!self || self.finished) return snapshot();
    const modelStore = self.modelStore;
    self.downloadAbort = new AbortController();
    setPhase('downloading');
    // The bar covers both models: bytes of the finished ones stay in the sum while the next one downloads.
    const sizeOf = name => {
      const value = self.modelSizes?.[name];
      const bytes = Number(value && typeof value === 'object' ? value.bytes : value);
      return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    };
    let doneReceived = 0;
    let doneTotal = 0;
    try {
      const initial = await modelStore.status();
      const pending = MODELS.filter(name => initial[name] !== 'ready');
      const knownTotal = pending.length && pending.every(name => sizeOf(name) > 0) ? pending.reduce((sum, name) => sum + sizeOf(name), 0) : 0;
      for (const name of MODELS) {
        if ((await modelStore.status())[name] === 'ready') continue;
        let lastReceived = 0;
        let lastTotal = 0;
        state.modelDownload = { receivedBytes: doneReceived, totalBytes: knownTotal || doneTotal, name, sizes: self.modelSizes ?? null };
        publish();
        await modelStore.ensure(name, {
          signal: self.downloadAbort.signal,
          onProgress: progress => {
            lastReceived = Number(progress?.receivedBytes) || 0;
            lastTotal = Number(progress?.totalBytes) || 0;
            state.modelDownload = {
              receivedBytes: doneReceived + lastReceived, totalBytes: knownTotal || doneTotal + lastTotal, name, sizes: self.modelSizes ?? null,
            };
            publish();
          },
        });
        doneReceived += sizeOf(name) || lastTotal || lastReceived;
        doneTotal += sizeOf(name) || lastTotal || lastReceived;
      }
    } catch (error) {
      if (error?.name === 'AbortError' || call !== self || self.finished) return snapshot();
      // The cause (an HTTP status, a failed check) is for the log; the window says what to do.
      return fail('model-download-failed', {
        userMessage: 'The call files could not be downloaded. Check your internet connection and start the call again; the download continues with the files still missing.',
      }, error);
    }
    if (call !== self || self.finished) return snapshot();
    state.modelDownload = null;
    return prepare();
  }

  function closeEar(self) {
    try { self.ear?.close?.(); } catch { /* ear is best effort */ }
  }

  async function closeWarmSessions(self) {
    const sessions = self.sessions ? Object.values(self.sessions) : [];
    await Promise.all(sessions.map(session => {
      try {
        // Only the first of these a session has is called: a synchronous close() must not also be cancelled and stopped.
        const method = ['close', 'cancel', 'stop'].find(name => typeof session?.[name] === 'function');
        return Promise.resolve(method ? session[method]() : undefined).catch(() => {});
      } catch { return Promise.resolve(); }
    }));
  }

  /** R12: let in-flight tone work settle (bounded) before the tone samples are snapshotted. */
  async function settleNotes(self) {
    try { await self.ear?.settle?.(2000); } catch { /* bounded wait */ }
  }

  /** Stops the setup and suggestion work still running for a call. */
  function abortWork(self) {
    for (const name of ['downloadAbort', 'planAbort', 'visualsAbort', 'draftAbort']) {
      try { self[name]?.abort?.(); } catch { /* already aborted */ }
    }
  }

  /** R3: stop every owner a failed or abandoned call may still hold. */
  async function releaseCall(self) {
    stopElapsedTimer();
    clearJoinTimers(self);
    clearCallTimers(self);
    try { self.engine?.hangUp?.(); } catch { /* engine already stopping */ }
    stopLiveTranscript(self);
    closeEar(self);
    abortWork(self);
    try { await self.helper?.stop?.(); } catch { /* audio owner already stopped */ }
    await closeWarmSessions(self);
  }

  let mutedHintSeq = 0;
  /** "You're muted": the candidate spoke into a muted mic, or pressed the wand or sent a line while muted. */
  function noteMutedHint(reason) {
    // Ids never restart, so a hint after an unmute is never mistaken for one the window already let fade.
    mutedHintSeq += 1;
    state.mutedHint = { id: mutedHintSeq, reason };
    dbg('muted-hint', { reason });
    publish();
  }

  /** The interviewer playing wins over the candidate's voice activity: the highlight follows who has the floor. */
  function refreshSpeaking(self) {
    state.speaking = self.interviewerPlaying ? 'interviewer' : self.candidateVad ? 'candidate' : null;
    // The candidate's own tile lights whenever their voice is going out, whoever has the floor: the
    // microphone's voice activity, or a line in their AI voice mixed into the microphone.
    state.candidateSpeaking = !!self.candidateVad || !!self.injecting?.size;
    publish();
  }

  function onHelperEvent(event) {
    const self = call;
    if (!self) return;
    if (event?.type === 'vad' || event?.type === 'status' || event?.type === 'error' || event?.type === 'recording' || (event?.type === 'transcript' && event.final)) { const { type, ...fields } = event; dbg('helper', { type, ...fields }); }
    // Injected-line states (never the 50 ms positions), no text and no audio: tells in the debug log that a line went through the microphone.
    if (event?.type === 'inject' && typeof event.utteranceId === 'string') {
      const lines = (self.injecting ||= new Set());
      const had = lines.size;
      if (event.state === 'started') lines.add(event.utteranceId);
      else if (event.state === 'finished' || event.state === 'cancelled') lines.delete(event.utteranceId);
      if (lines.size !== had) refreshSpeaking(self);
    }
    // Where each injected line sat on the recording's clock, and whether it was generated, for stamping the transcript.
    if (event?.type === 'inject' && typeof event.utteranceId === 'string' && Number.isFinite(event.atMs)) {
      const spans = (self.injectSpans ||= new Map());
      const span = spans.get(event.utteranceId) ?? { startMs: event.atMs, endMs: event.atMs };
      if (event.state === 'started') span.startMs = event.atMs;
      if (event.state === 'finished' || event.state === 'cancelled') { span.endMs = event.atMs; span.whole = event.state === 'finished'; }
      if (event.state !== 'position') spans.set(event.utteranceId, span);
    }
    if (event?.type === 'inject' && event.state !== 'position') dbg('inject', { state: event.state, utteranceId: event.utteranceId, positionMs: event.positionMs, atMs: event.atMs, ...(event.reason ? { reason: event.reason } : {}) });
    try { self.audioMirror?.helperEvent(event); } catch { /* track writer is best effort */ }
    self.live?.helperEvent(event);
    // The recording's clock starts when capture starts, a few seconds after the helper is
    // launched. The newest helper time and when it arrived tell where that clock is now.
    if (Number.isFinite(event?.atMs)) self.helperClock = { atMs: event.atMs, at: clock.now() };
    // The helper runs on silence when macOS refused the microphone: the call says so instead of failing quietly
    // (found 2026-11-21: every call had run unheard and nothing on screen told the candidate).
    if (event?.type === 'muted-speech') { if (state.muted && self.inCall && !self.finished) noteMutedHint('speech'); return; }
    if (event?.type === 'status' && event.state === 'ready') { state.microphoneUnavailable = event.microphone === false; publish(); }
    // The microphone stopped working, or came back after Reconnect: the call goes on either way, and the window says which.
    if (event?.type === 'status' && event.state === 'microphone') {
      state.microphoneUnavailable = !event.available;
      state.microphoneFailed = !event.available && !event.reason;
      state.microphoneReconnecting = false;
      stopTimer(self, 'reconnectTimer');
      publish();
      return;
    }
    if (event?.type === 'level') { state.level = Math.max(0, Math.min(1, Number(event.rms) || 0)); publish(); }
    if (event?.type === 'vad') {
      self.candidateVad = !!event.speaking;
      refreshSpeaking(self);
    }
    // What the microphone hears before the call is answered (the ready and ringing screens) is not the candidate in it.
    if (event?.type === 'transcript' && event.final && self.inCall && Number.isFinite(event.startMs) && Number.isFinite(event.endMs)) {
      // A segment of the voice's own cut line that stayed open past the cut ends at the cut: the entry, the answer timings and the tone notes all read it.
      const clampedEnd = clampedEndOfCutSegment(event, self.injectSpans?.values());
      if (clampedEnd !== null) { dbg('transcript-clamped', { segmentId: event.segmentId, fromMs: event.endMs, toMs: clampedEnd }); event = { ...event, endMs: clampedEnd }; }
      // Speech mostly inside a pause (muttering while reading) is kept out of the transcript by the engine, so it stays out
      // of the answer timings and the voice baseline too.
      const pausedMs = pausedOverlapMs(self, event.startMs, event.endMs);
      if (pausedMs * 2 > event.endMs - event.startMs) {
        dbg('paused-speech-skipped', { startMs: event.startMs, endMs: event.endMs, pausedMs });
      } else {
        self.timings.answers.push({ startMs: event.startMs, endMs: event.endMs });
        try {
          // Speech that overlaps an injected AI-voice line is that voice, not the candidate's microphone: it feeds the
          // voiced baseline, so the mic baseline (and the tone notes built on it) never compares a synthetic voice with a person.
          const voiced = [...(self.injectSpans?.values() ?? [])].some(span => Number.isFinite(span.startMs) && span.startMs <= event.endMs && (Number.isFinite(span.endMs) ? span.endMs : Infinity) >= event.startMs);
          const work = Promise.resolve(self.ear?.noteSpeech({ startMs: event.startMs, endMs: event.endMs, wordCount: wordCountOf(event.text), ...(voiced ? { voiced: true } : {}) })).catch(() => {});
          (self.noteWork ||= new Set()).add(work);
          work.finally(() => self.noteWork?.delete(work));
        } catch { /* tone is best effort */ }
      }
    }
    if (event?.type === 'recording' && event.state === 'closed') self.recordingClosed?.();
    if (event?.type === 'error') {
      self.helperError = event;
      self.engine?.helperEvent?.(event);
      finishCall('helper-error').catch(() => {});
      return;
    }
    self.engine?.helperEvent?.(event);
  }

  /**
   * The live transcript begins when the call is answered: nothing said on the ready and ringing screens is sent anywhere.
   * Its events take the audio helper's path, on the same clock.
   */
  function startLiveTranscript(self) {
    if (typeof deps.liveTranscriber !== 'function') return; // off in the unit suites
    const ours = fn => value => { if (call === self && !self.finished) fn(value); };
    self.live = deps.liveTranscriber({
      key: self.key, path: self.candidatePath, clock,
      onEvent: ours(onHelperEvent),
      onNote: (name, fields) => dbg(name, fields),
      onConnection: ours(connected => {
        self.hearingLost = !connected;
        if (!connected) state.notice = { ...HEARING_NOTICE };
        else if (state.notice?.code === HEARING_NOTICE.code) state.notice = null;
        else return;
        publish();
      }),
    });
    // Already talking as the call is answered: the helper told of it before there was anyone to listen.
    if (self.candidateVad) self.live.helperEvent({ type: 'vad', speaking: true, atMs: self.recordingLeadMs });
    self.live.start({ fromMs: self.recordingLeadMs });
  }
  function stopLiveTranscript(self) {
    try { self.live?.stop(); } catch { /* already stopped */ }
  }

  /** Best-effort log line: info when the logger has it, else warn. A logging fault never reaches the call. */
  function note(message) { logNote(deps.logger, message); dbg('note', { message }); }
  /** Setup step durations: each mark logs the time since the previous one. */
  function mark(self, name, extra) {
    const at = clock.now();
    dbg('setup-timing', { name, ms: Math.round(at - (self.markAt ?? self.startedAt)), ...(extra ?? {}) });
    self.markAt = at;
  }
  /** The log of a finished call: everything queued is written, later lines are ignored. */
  async function closeDebug(self) {
    try { await self.debug?.close(); } catch { /* logging is best effort */ }
  }
  const thresholdsOf = self => ({ ...(self.recall ? RECALL_THRESHOLDS : {}), ...(deps.thresholds || {}) });

  const {
    planInterview, settlePlan, prepareVisuals, settleVisuals, heldSetup, heldVisuals, usableSaved, keepInterview, callPlanOf, unpreparedOf,
  } = createCallPlanStage({ deps, resolve, getState: () => state, getCall: () => call, clock, fs, store, savedInterviews, dbg, warn, note, mark, fail, setSetupStep, visualView });
  const wand = createCallWand({ deps, resolve, getState: () => state, getCall: () => call, clock, dbg, warn, userDataPath, noteMutedHint, sharedScreenForDraft });

  const { createSessions } = createCallSessions({ deps, resolve, clock, dbg, note, publish, mainReply, showParticipants, warmCandidateVoice, callPlanOf });

  async function precheck() {
    const self = call;
    if (!self || self.finished) return snapshot();
    state.setup = { step: 'account', attempt: 1 };
    setPhase('precheck');
    const usageLimit = await resolve('usageLimit');
    self.usageLimit = await usageLimit();
    if (call !== self || self.finished) return snapshot();
    state.usageWarning = self.usageLimit ? USAGE_LIMIT_MESSAGE : null;
    publish();
    const readKey = await resolve('readKey');
    const key = await readKey();
    if (call !== self || self.finished) return snapshot();
    if (typeof key !== 'string' || !key) return fail('voice-key-missing', { message: 'No ElevenLabs key.' });
    self.key = key;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const fetchTier = await resolve('subscriptionTier');
    let tier = 'free';
    try {
      const reported = await fetchTier({ fetch: fetchImpl, key });
      if (typeof reported === 'string' && reported) tier = reported;
    } catch { /* account rate falls back to the free tier */ }
    const rateForTier = await resolve('rateForTier');
    const voiceRate = Number(rateForTier(tier)) || 24000;
    self.tier = tier;
    setSetupStep('voices');
    const catalog = await resolve('catalog');
    // The pool file only names the voices used before; it never grows, because the app
    // never writes to the ElevenLabs account.
    const pool = await openVoicePool();
    const recentVoiceId = mostRecentlyUsed(pool?.state.lastUsed);
    const random = deps.random ?? Math.random;
    const temperament = temperamentFor({ request: self.args, brief: self.brief });
    const tools = await roomTools(self);
    const voiceFactory = tools.wrap(await resolve('voiceFactory'));
    const personaOf = (chosen, voiceSource) => {
      return {
        name: chosen?.name || '', role: '', team: teamFor(self.brief),
        temperament, temperamentFrom: temperament ? 'request' : null,
        voice: chosen ? { gender: chosen.gender, age: chosen.age, accent: chosen.accent, character: chosen.character } : null,
        voiceId: chosen?.voiceId, voiceSource, initials: initialsOf(chosen?.name),
        room: tools.roomOf(chosen?.voiceId),
      };
    };
    let drawnVoices; let planned; let targetMinutes; let joinDraws = null;
    if (self.repeat) {
      // The same interview again: the voices, plan, join draws and screens it was made from, so nothing is drawn or planned.
      const held = heldSetup(self);
      drawnVoices = held.drawnVoices;
      self.candidateVoiceIds = deps.candidateVoices === true ? held.candidateVoiceIds : null;
      // A kept interview whose candidate voice was taken out (a voice of the wrong gender) gets that one drawn again.
      const keptVoices = self.candidateVoiceIds ?? {};
      const missing = ['female', 'male'].filter(gender => !keptVoices[gender]?.voiceId);
      if (deps.candidateVoices === true && missing.length && pool?.library && typeof pool.library.drawVoice === 'function') {
        // Drawn as a new call draws them: never a built-in voice or one already on this interview.
        const builtIn = await builtInVoicesOf({ pool, fetchImpl, key });
        if (call !== self || self.finished) return snapshot();
        const more = await drawCandidateVoices({ pool, fetchImpl, key, random, builtIn, genders: missing,
          taken: [recentVoiceId, ...drawnVoices.map(item => item.voiceId), ...Object.values(keptVoices).map(item => item?.voiceId)] });
        if (call !== self || self.finished) return snapshot();
        // Kept with the interview once the call is answered (keepInterview), so the next retake has them.
        if (more) { self.candidateVoiceIds = { ...keptVoices, ...more }; self.candidateVoicesRedrawn = true; }
      }
      mark(self, 'voices', { drawn: drawnVoices.length, repeated: true });
      note(`voices kept ${JSON.stringify(drawnVoices.map(voiceView))}`);
      self.promptBrief = promptBrief(self.brief);
      targetMinutes = held.targetMinutes;
      setSetupStep('plan');
      planned = held.planned;
      joinDraws = held.joinDraws;
      dbg('plan-repeated', { savedInterviewId: self.repeat.id, questions: (planned.plan.questions || []).map(question => question.number) });
      note(`plan repeated ${JSON.stringify({ kind: planned.plan.interviewKind, questions: (planned.plan.questions || []).length, problems: (planned.plan.problems || []).map(problem => problem.ref) })}`);
      mark(self, 'plan', { planMs: 0, failedAttempts: 0, repeated: true });
    } else {
      // The interviewer voice comes only from the shared library: the account's own voices
      // are never candidates and nothing here falls back to them. ElevenLabs' built-in default
      // voices are skipped as well, including the copies of them published in the library.
      const builtIn = await builtInVoicesOf({ pool, fetchImpl, key });
      if (call !== self || self.finished) return snapshot();
      let drawn = null;
      // The draws of one setup share the library pages already read.
      const pageCache = new Map();
      try {
        if (pool?.library && typeof pool.library.drawVoice === 'function') {
          drawn = await pool.library.drawVoice({
            fetch: fetchImpl, key, random,
            excludeVoiceIds: [...(recentVoiceId ? [recentVoiceId] : []), ...builtIn.voiceIds], excludeNames: builtIn.names, pageCache,
          });
        }
      } catch { drawn = null; }
      let chosen = null;
      if (drawn?.voice) {
        try { chosen = catalog.pickPersonaVoice({ voices: [drawn.voice], random, temperament }); } catch { chosen = null; }
        // A drawn voice with no usable id cannot speak, and there is no second choice.
        if (!chosen?.voiceId) chosen = null;
      }
      if (call !== self || self.finished) return snapshot();
      if (!chosen) {
        return fail('voice-library-unavailable', {
          userMessage: 'Your interviewer could not be set up. Check your internet connection and try again.',
        });
      }
      const leadBase = personaOf(chosen, 'library');
      // Up to four more voices for the planner to choose among; the planner makes do with these.
      const extras = !self.recall && pool?.library && typeof pool.library.drawVoice === 'function'
        ? await drawExtraVoices({ pool, catalog, fetchImpl, key, random, personaOf, taken: [recentVoiceId, leadBase.voiceId], builtIn, pageCache })
        : [];
      if (call !== self || self.finished) return snapshot();
      // The candidate's own voices: one female and one male, drawn the same way and never one an interviewer may use.
      const candidateOptions = [];
      self.candidateVoiceIds = deps.candidateVoices === true && pool?.library && typeof pool.library.drawVoice === 'function'
        ? await drawCandidateVoices({ pool, fetchImpl, key, random, builtIn, pageCache, perGender: CANDIDATE_VOICE_OFFERS, options: candidateOptions, taken: [recentVoiceId, leadBase.voiceId, ...extras.map(item => item.persona.voiceId)] })
        : null;
      if (call !== self || self.finished) return snapshot();
      drawnVoices = [{ persona: leadBase, chosen, raw: drawn.voice }, ...extras].map((item, at) => ({
        key: `V${at + 1}`, name: item.persona.name, nameStart: nameStartOf(self.callId, item.persona.voiceId), voiceId: item.persona.voiceId, persona: item.persona,
        gender: String(item.chosen?.gender ?? ''), age: String(item.chosen?.age ?? ''), accent: String(item.chosen?.accent ?? ''),
        description: describeVoice(item.chosen, item.raw),
      }));
      mark(self, 'voices', { drawn: drawnVoices.length });
      note(`voices drawn ${JSON.stringify(drawnVoices.map(voiceView))}`);
      self.promptBrief = promptBrief(self.brief);
      // The plan decides the length of the call, the cast, the questions and the problems before any interviewer session exists.
      planned = self.recall
        ? { plan: recallCallPlan({ items: self.recall.items, voice: drawnVoices[0], random }), attempts: [], ms: 0 }
        : await planInterview(self, { drawnVoices, candidateOptions });
      if (!planned) return snapshot();
      // The planner's pick among those offered; without one the first drawn stays.
      for (const [gender, picked] of Object.entries(planned.plan.candidateVoice ?? {})) {
        const choice = candidateOptions.find(item => item.key === picked && item.gender === gender);
        if (choice && self.candidateVoiceIds) self.candidateVoiceIds = { ...self.candidateVoiceIds, [gender]: choice.voice };
      }
      if (self.candidateVoiceIds) note(`candidate voices chosen ${JSON.stringify(Object.fromEntries(Object.entries(self.candidateVoiceIds).map(([gender, voice]) => [gender, voice.name])))}`);
      targetMinutes = deps.targetMinutes ?? targetMinutesOf(planned.plan);
      mark(self, 'plan', { planMs: planned.ms, failedAttempts: planned.attempts.length });
    }
    setSetupStep('voice');
    const settled = await settlePlan(self, { planned, drawnVoices, tools, voiceFactory, tier, temperament, joinDraws });
    if (!settled) return snapshot();
    mark(self, 'cast');
    // Kept so the interview can be saved for holding again once it is answered.
    self.drawnVoices = drawnVoices;
    self.joinDraws = settled.joinDraws;
    self.plannedMs = planned.ms;
    // Pictures and diagrams for the prepared screens are made while the rest of setup runs; the
    // interviewer sessions start only once they are settled, so every screen is ready before the ring.
    // An interview held again brings the ones it had.
    self.visualsTask = self.repeat ? Promise.resolve(heldVisuals(self.repeat)) : prepareVisuals(self);
    const { persona, factory } = settled;
    // Warm the unsaved library voice up before the call can ring, so its first real line is not
    // the slow one. A voice that does not answer is a failed call, not a second pick. Only the
    // voices the plan chose are warmed: the lead here, each colleague beside the session starts.
    const warmed = await warmUpVoice({ factory, clock });
    if (call !== self || self.finished) return snapshot();
    mark(self, 'voice-warm-up', { warmed: !!warmed });
    if (!warmed) {
      return fail('voice-warmup-failed', {
        userMessage: 'The interviewer voice did not respond. Try starting the call again.',
      });
    }
    self.persona = persona;
    self.panel = settled.panel;
    self.picked = settled.picked;
    self.prepared = settled.prepared;
    self.setup = settled.setup;
    self.targetMinutes = targetMinutes;
    // How long before the end the interviewer starts closing: the plan's own number (an interview kept from before has none).
    self.wrapUpMinutes = Number(planned.plan.wrapUpMinutes) > 0 ? Number(planned.plan.wrapUpMinutes) : undefined;
    state.persona = { name: persona.name, initials: persona.initials, role: persona.role, team: persona.team };
    // The meeting's own name, as the calendar invite would have it: the position being interviewed for, not anyone's
    // job title (shown beside the clock, it otherwise read as the role of whoever was presenting).
    { const title = String(self.brief?.role?.title || '').trim(); const company = String(self.brief?.role?.company || '').trim();
      state.meetingTitle = title ? `Interview: ${title}${company ? ` · ${company}` : ''}` : company ? `Interview · ${company}` : ''; }
    // call.voice is always the factory of the voice actually used.
    self.voice = factory;
    showParticipants(self);
    publish();
    if (pool && persona.voiceId) {
      // A stale pool file must never cost the call its voice.
      pool.state.lastUsed[persona.voiceId] = clock.now();
      try { await pool.store.save(pool.state); } catch { /* a stale pool file must never cost the call */ }
    }
    const helperFactory = await resolve('helperFactory');
    const trackFactory = await resolve('trackFactory');
    if (call !== self || self.finished) return snapshot();
    setSetupStep('audio');
    self.voiceRate = voiceRate;
    self.track = trackFactory({ sampleRate: voiceRate });
    const helper = helperFactory({ onEvent: onHelperEvent });
    self.helper = helper;
    let createCodec = null;
    try { createCodec = await resolve('callCodec'); } catch (error) { warn(`[PracticeCall] call codec unavailable, audio left untreated: ${error?.message || error}`); }
    self.audioMirror = createPlaybackMirror(helper, self.track, createCodec, warn);
    const candidatePath = path.join(self.dir, 'candidate.wav');
    self.candidatePath = candidatePath;
    self.recordingClosed = null;
    const closed = new Promise(resolveClosed => { self.recordingClosed = resolveClosed; });
    self.recordingClosedPromise = closed;
    const started = await helper.start({ recordingPath: candidatePath });
    self.helperStartedAt = clock.now();
    mark(self, 'audio-helper', { ok: started?.ok !== false });
    // The call was torn down while the helper was starting: its stop may have run before the start finished,
    // so the helper is stopped again here, and a refused start is no failure of any call still running.
    if (call !== self || self.finished) {
      try { await helper.stop?.(); } catch { /* audio owner already stopped */ }
      return snapshot();
    }
    // R4: a refused helper start is a failed call, not a silent one.
    if (started && started.ok === false) {
      const code = typeof started.code === 'string' && started.code ? started.code : 'capture-failed';
      return fail(code, { userMessage: practiceAudioMessage(code) });
    }
    if (call !== self || self.finished) return snapshot();
    const earFactory = await resolve('earFactory');
    if (call !== self || self.finished) return snapshot();
    // The worker entry is built as its own bundle entry, so only the service
    // knows its built path: hand the ear a factory that names it.
    const inference = async ({ smartTurnPath, tonePath }) => {
      const createInference = await resolve('inference');
      return createInference({ smartTurnPath, tonePath, workerPath: deps.inferenceWorkerPath });
    };
    self.ear = earFactory({
      candidatePath, smartTurnPath: self.modelStore.pathOf('smartTurn'), tonePath: self.modelStore.pathOf('tone'),
      inference,
      onToneSample: sample => { self.toneSamples.push(sample); },
    });
    setSetupStep('screens');
    await settleVisuals(self);
    if (call !== self || self.finished) return snapshot();
    setSetupStep('sessions');
    try {
      await createSessions(self);
    } finally {
      // The teardown may have run before these sessions existed, so they are closed here, whether or not they started.
      if (call !== self || self.finished) await closeWarmSessions(self);
    }
    mark(self, 'sessions');
    if (call !== self || self.finished) return snapshot();
    self.timings.precheckMs = Math.round(clock.now() - self.startedAt);
    if (deps.readyGate === false) { ring(self); return snapshot(); }
    // Setup can take minutes and the candidate may have walked away: nothing rings until they say they are ready.
    state.setup = { step: 'ready', attempt: 1 };
    publish();
    return snapshot();
  }

  /** The candidate pressed Ready: the interviewer calls a few seconds later, as a person dialling in would. */
  function ready() {
    const self = call;
    if (!self || self.finished || state.phase !== 'precheck' || state.setup?.step !== 'ready' || state.setup.calling) return snapshot();
    state.setup = { step: 'ready', attempt: 1, calling: true };
    publish();
    const random = deps.random ?? Math.random;
    const delayMs = Math.round(RING_DELAY_MIN_MS + random() * (RING_DELAY_MAX_MS - RING_DELAY_MIN_MS));
    stopTimer(self, 'readyTimer');
    self.readyTimer = clock.setTimeout(() => {
      self.readyTimer = null;
      if (call !== self || self.finished || state.phase !== 'precheck' || !state.setup?.calling) return;
      ring(self);
    }, delayMs);
    return snapshot();
  }

  const stopTimer = (self, name) => {
    if (self[name] !== undefined && self[name] !== null) clock.clearTimeout?.(self[name]);
    self[name] = null;
  };
  /** Every timer of a call's own that is not the elapsed clock or a colleague's join and leave: ring, hold, pickup, ready and reconnect. */
  const clearCallTimers = self => { for (const name of ['readyTimer', 'ringTimer', 'holdTimer', 'pickupTimer', 'reconnectTimer']) stopTimer(self, name); };
  /** The call rings. Nobody rings for ever: an unanswered ring becomes a missed call. */
  function ring(self) {
    setPhase('ringing');
    stopTimer(self, 'ringTimer');
    self.ringTimer = clock.setTimeout(() => {
      self.ringTimer = null;
      if (call === self && !self.finished && state.phase === 'ringing') missCall('unanswered');
    }, RING_TIMEOUT_MS);
  }
  /** Keeps the interviewer reachable for a while after a missed call, then lets them go. */
  function holdMissed(self) {
    stopTimer(self, 'holdTimer');
    self.holdTimer = clock.setTimeout(() => {
      self.holdTimer = null;
      if (call !== self || self.finished || state.phase !== 'missed') return;
      // Counts as a call being finished, so a new call cannot start until everything is let go.
      self.finished = true;
      finishing = true;
      const task = abandonCall(self, null, { stay: true }).catch(() => {}).then(() => snapshot());
      finishTask = task;
      task.finally(() => { finishing = false; if (finishTask === task) finishTask = null; });
    }, MISSED_HOLD_MS);
  }
  /**
   * The ring was declined ('declined') or rang out ('unanswered'). Nothing is torn down: the
   * window shows the missed call and the candidate can call back.
   */
  function missCall(how) {
    const self = call;
    if (!self || self.finished || self.engine || state.phase !== 'ringing') return snapshot();
    stopTimer(self, 'ringTimer');
    self.missedCall = { how, at: clock.now() };
    state.missed = how;
    holdMissed(self);
    setPhase('missed');
    return snapshot();
  }
  /** The candidate returns the missed call: it rings on the interviewer's side for a few seconds, then they pick up. */
  function callBack() {
    const self = call;
    if (!self || self.finished || self.engine || state.phase !== 'missed' || !self.missedCall) return snapshot();
    stopTimer(self, 'holdTimer');
    setPhase('calling');
    const random = deps.random ?? Math.random;
    const delayMs = Math.round(CALLBACK_PICKUP_MIN_MS + random() * (CALLBACK_PICKUP_MAX_MS - CALLBACK_PICKUP_MIN_MS));
    self.pickupTimer = clock.setTimeout(() => {
      self.pickupTimer = null;
      if (call === self && !self.finished && state.phase === 'calling') connectCall().catch(() => {});
    }, delayMs);
    return snapshot();
  }
  /** The candidate hung up before the interviewer picked up: back to the missed call. */
  function cancelCallBack() {
    const self = call;
    if (!self || self.finished || state.phase !== 'calling') return snapshot();
    stopTimer(self, 'pickupTimer');
    holdMissed(self);
    setPhase('missed');
    return snapshot();
  }

  function onEngineEvent(event) {
    if (!event || typeof event !== 'object') return;
    // Every engine event, whatever its type, so a new type needs no code here.
    { const { type, ...fields } = event; dbg('engine', { type, ...fields }); }
    if (event.type === 'phase') {
      const self = call;
      if (self && ['listening', 'ended'].includes(event.phase)) for (const release of self.turnWaiters?.splice(0) ?? []) release();
      if (self) {
        if (event.phase === 'playing') {
          self.interviewerPlaying = true;
          state.notice = self.hearingLost ? { ...HEARING_NOTICE } : null;
        } else if (['listening', 'speculating', 'committed', 'ended'].includes(event.phase)) { self.interviewerPlaying = false; state.speakingId = null; clearOver(); }
        refreshSpeaking(self);
      } else publish();
      return;
    }
    // An interviewer started speaking: the window's wand gives way like a person (its typing stops after `yieldMs`).
    // A count, so each new start is seen even when two come close together.
    if (event.type === 'floor') {
      state.floor = { n: (state.floor?.n ?? 0) + 1, yieldMs: Number.isFinite(event.yieldMs) ? event.yieldMs : 600, speakerId: event.speakerId ?? null };
      publish();
      emitEvent(event);
      return;
    }
    // A line heard to its end: its messages are 'heard' (the wand working an exercise types its next piece after it).
    // The candidate's AI voice is being heard: the window's wand does nothing until the line is over.
    if (event.type === 'candidate-voice' && ['started', 'finished', 'cut'].includes(event.state)) state.candidateVoicing = event.state === 'started';
    if (event.type === 'candidate-voice' && event.state === 'finished' && Array.isArray(event.chatIds) && event.chatIds.length) {
      const ids = new Set(event.chatIds);
      state.chat = state.chat.map(entry => (entry.from === 'candidate' && ids.has(entry.id) && entry.voice && entry.voice !== 'failed' ? { ...entry, voice: 'heard' } : entry));
    }
    if (event.type === 'candidate-voice' && event.state === 'finished') publish(); // the wand is back at once
    // A candidate-voice line is made (ready), started playing, or was given up on: its messages no longer wait on the voice.
    if ((event.type === 'candidate-voice' && (event.state === 'started' || event.state === 'ready')) || (event.type === 'error' && event.code === 'candidate-voice-failed')) {
      settleVoice(event.chatIds, event.type === 'error' ? 'failed' : event.state === 'ready' ? 'ready' : 'playing');
      if (event.type === 'candidate-voice') { publish(); emitEvent(event); return; }
    }
    if (event.type === 'error' && ENGINE_NOTICES[event.code]) {
      state.notice = { code: event.code, message: ENGINE_NOTICES[event.code] };
      publish();
      emitEvent(event);
      return;
    }
    if (event.type === 'speaker') {
      state.speakingId = typeof event.speakerId === 'string' && event.speakerId ? event.speakerId : null;
      publish();
      emitEvent(event);
      return;
    }
    if (event.type === 'overlay') {
      const speakerId = typeof event.speakerId === 'string' && event.speakerId ? event.speakerId : null;
      const text = String(event.text ?? '').trim();
      if (!speakerId || !text) return;
      clearOver();
      state.overSpeakingId = speakerId;
      const ms = Math.min(4000, Math.max(600, wordCountOf(text) * 350));
      overTimer = clock.setTimeout(() => { overTimer = null; state.overSpeakingId = null; publish(); }, ms);
      const last = state.captions.at(-1);
      if (!(last && last.overlay && last.speakerId === speakerId && last.text === text)) {
        state.captions.push({ speaker: 'interviewer', text, final: true, speakerId, overlay: true });
        state.captions = state.captions.slice(-6);
      }
      publish();
      emitEvent(event);
      return;
    }
    if (event.type === 'caption') {
      // The engine may also caption the overlaid remark; the overlay event already did.
      const prior = state.captions.at(-1);
      if (prior && prior.overlay && event.speaker === 'interviewer' && event.speakerId === prior.speakerId && event.text === prior.text) return;
      const caption = {
        speaker: event.speaker, text: event.text, final: !!event.final, ...(event.speakerId ? { speakerId: event.speakerId } : {}),
        ...(Array.isArray(event.segments) && event.segments.length > 1 ? { segments: event.segments.map(item => ({ speakerId: item.speakerId, text: item.text })) } : {}),
      };
      // A running hypothesis replaces the one before it instead of adding a row.
      // A remark spoken over the speaker sits after the speaker's running line. The running line is
      // still the one to update, or the window would show it twice with the remark in between.
      const at = state.captions.findLastIndex(item => !item.overlay);
      const last = at >= 0 ? state.captions[at] : null;
      if (last && last.speaker === caption.speaker && !last.final) state.captions[at] = caption;
      else state.captions.push(caption);
      state.captions = state.captions.slice(-6);
      // Fallback for the pad record: a finished spoken candidate turn carries the pad text to the interviewer.
      if (call && caption.speaker === 'candidate' && caption.final && state.pad.open) snapshotPad(call, undefined);
      publish();
      emitEvent({ type: 'caption', ...event });
      return;
    }
    if (onStageEvent(call, event)) return;
    // The candidate's voice was cut off: the chat keeps what was actually said, broken off with a dash, as a
    // transcript would. A message the voice never reached is marked unsent rather than removed.
    if (event.type === 'candidate-voice' && event.state === 'cut' && Array.isArray(event.messages)) {
      // The words heard of the line that was just cut go on its inject span, for the transcript's sentText.
      try {
        const heardAll = event.messages.map(item => String(item?.heard ?? '').trim()).filter(Boolean).join(' ');
        const cutSpan = [...(call?.injectSpans?.values() ?? [])].filter(span => span.generated === true && span.whole !== true && span.heardText === undefined && Number.isFinite(span.startMs))
          .sort((left, right) => right.startMs - left.startMs)[0];
        if (cutSpan && heardAll) cutSpan.heardText = heardAll;
      } catch { /* sentText is best effort */ }
      for (const item of event.messages) {
        const index = state.chat.findIndex(entry => entry.id === item?.chatId && entry.from === 'candidate');
        if (index < 0) continue;
        const heard = String(item.heard ?? '').trim().replace(/[\s,;:.!?…—–-]+$/u, '');
        const voice = state.chat[index].voice === 'waiting' || state.chat[index].voice === 'ready' ? { voice: heard ? 'playing' : 'failed' } : {};
        state.chat[index] = heard
          ? { ...state.chat[index], text: `${heard} —`, cutOff: true, sent: state.chat[index].sent ?? state.chat[index].text, ...voice }
          : { ...state.chat[index], unsaid: true, ...voice };
      }
      publish();
      emitEvent(event);
      return;
    }
    if (event.type === 'chat') {
      state.chat.push({ from: event.from || 'interviewer', text: String(event.text ?? ''), atMs: Math.round(clock.now() - (call?.startedAt || clock.now())) });
      publish();
      emitEvent({ type: 'chat', ...event });
      return;
    }
    if (event.type === 'paused') {
      if (call && !call.finished) { setPausedState(call, event.paused === true, event.quiet === true, Number(event.spokeMs) || 0); state.elapsedMs = onScreenMs(call); publish(); }
      return;
    }
    if (event.type === 'ended') {
      // The interviewer hanging up leaves the candidate in the call window: the
      // call is only finished, and feedback only generated, when they choose to.
      // A reply that failed twice is the interviewer's side dropping out: the same thing on screen, with its own wording.
      if ((event.reason === 'interviewer' || event.reason === 'session-error') && call && !call.finished && call.inCall) {
        if (event.reason === 'session-error') { call.connectionLost = true; state.connectionLost = true; }
        // The call is over for the interviewers from here: the engine has ended, so no line, silence check or
        // typed message reaches a session. The farewell has finished playing when 'ended' arrives.
        call.interviewerEnded = true;
        stopLiveTranscript(call); // nobody is listening any more
        call.hearingLost = false;
        if (state.notice?.code === HEARING_NOTICE.code) state.notice = null;
        releaseWaitingVoices();
        call.interviewerPlaying = false;
        cancelPendingShare(call);
        setPausedState(call, false);
        // The interviewer gave up on a silent line: kept with the call so the replay and review can say so.
        if (event.cause === 'silence') call.endedBySilence = true;
        state.speaking = null;
        state.speakingId = null;
        clearOver();
        clearJoinTimers(call);
        if (event.reason === 'session-error') {
          // A dropped line drops everyone at once.
          const droppedAt = Math.max(0, Math.round(clock.now() - call.startedAt));
          call.leftAt = Object.fromEntries(joinedIds(call).map(id => [id, droppedAt]));
          everyoneLeft(call, droppedAt);
        } else {
          // A rehearsal is over with its last answer: nothing is left to say, so it goes on to its feedback by itself.
          if (call.recall) {
            const self = call;
            const leftAt = Math.max(0, Math.round(clock.now() - self.startedAt));
            self.leftAt = { A: leftAt };
            everyoneLeft(self, leftAt);
            self.leaveTimers = [clock.setTimeout(() => { if (call === self) finishCall('interviewer').catch(() => {}); }, LEFT_TAIL_MS)];
          } else { armDepartures(call); publish(); }
        }
        return;
      }
      finishCall(event.reason || 'ended').catch(() => {});
      return;
    }
    emitEvent(event);
  }

  /** R8: a call that never reached 'in-call' is torn down without a record, mix or analysis. */
  async function abandonCall(self, failure = null, { stay = false } = {}) {
    await releaseCall(self);
    state.modelDownload = null;
    setPausedState(self, false);
    state.elapsedMs = onScreenMs(self);
    dbg('abandon', { failure: failure?.code ?? null, stay });
    // The log is on disk before the folder is cleared, so it is what the folder keeps.
    try { await self.debug?.flush(); } catch { /* best effort */ }
    try { await store.remove?.(self.callId); } catch { /* nothing to delete */ }
    if (failure) {
      // A call lost before it was answered because of an error says so; only a plain decline ends quietly.
      if (call === self) call = null;
      state.error = failure;
      setPhase('error');
      await closeDebug(self);
      return snapshot();
    }
    if (stay) {
      // A missed call nobody returned: the interviewer is gone, and the window keeps saying so.
      if (call !== self) return snapshot();
      call = null;
      state.missed = 'expired';
      setPhase('missed');
      await closeDebug(self);
      return snapshot();
    }
    setPhase('replay');
    const replay = await getReplay(self.callId).catch(() => null);
    if (call === self) call = null;
    emitReplay(replay);
    await closeDebug(self);
    return snapshot();
  }

  /** The line opens: the engine starts and the interviewer speaks first. Reached by answering the ring or by a returned call being picked up. */
  async function connectCall() {
    if (!call || call.engine || call.connecting || !['ringing', 'calling', 'connecting'].includes(state.phase)) return snapshot();
    const self = call;
    self.connecting = true; // a second Answer while the voices load must not open a second line
    for (const name of ['ringTimer', 'holdTimer', 'pickupTimer']) stopTimer(self, name);
    setPhase('connecting');
    try {
      const engineFactory = await resolve('engineFactory');
      if (call !== self || self.finished) return snapshot();
      const panel = self.panel || [];
      // Always a panel voice, a solo call included: only it can put real silence between two segments (the share setup).
      // With the lead alone it adds no speakers, so the engine neither sees a panel nor reports speaker changes.
      const panelVoiceFactory = await resolve('panelVoiceFactory');
      if (call !== self || self.finished) return snapshot();
      const voice = panelVoiceFactory({ factories: { A: self.voice, ...Object.fromEntries(panel.map(entry => [entry.id, entry.factory])) }, leadId: 'A' });
      const candidateVoice = await makeCandidateVoice(self);
      self.candidateVoice = candidateVoice;
      if (call !== self || self.finished) return snapshot();
      // With a voice every sent message is spoken, and its chat entry waits until the line starts playing.
      self.hasCandidateVoice = !!candidateVoice;
      self.engine = engineFactory({
        clock, sessions: self.sessions, restartSession: self.restartSession, audio: self.audioMirror,
        voice, ear: self.ear, onEvent: onEngineEvent, newId,
        prepared: self.prepared ?? {},
        ...(candidateVoice ? { candidateVoice } : {}),
        // A returned call: the interviewer is told the first ring was missed, and how long ago.
        ...(self.missedCall ? { callback: { how: self.missedCall.how, agoMs: Math.max(0, clock.now() - self.missedCall.at) } } : {}),
        ...(panel.length ? { panel: { leadId: 'A', speakers: [{ id: 'A', name: self.persona.name, role: self.persona.role || '', present: true, joined: true }, ...panel.map(entry => ({ id: entry.id, name: entry.name, role: entry.role || '', present: entry.joined, joined: entry.joined }))] } } : {}),
        ...(deps.thresholds || self.recall ? { thresholds: thresholdsOf(self) } : {}),
      });
      if (state.muted) { try { self.engine.setMuted?.(true); } catch { /* engine already ended */ } } // muted before the call connected
      // The call clock starts when the call is answered; the setup time stays in timings.precheckMs.
      note(`rooms ${JSON.stringify([{ id: 'A', amount: self.persona.roomAmount ?? null, room: self.persona.room ?? null }, ...panel.map(entry => ({ id: entry.id, amount: entry.roomAmount ?? null, room: entry.room ?? null }))])}`);
      const answeredAt = clock.now();
      self.startedAt = answeredAt;
      self.debug?.startCallClock(answeredAt);
      // How far into the recording the answer falls, read off the helper's own clock. Counting
      // from the helper's launch instead put the lead about 2.5 s too long (measured in the
      // built app), so that is only the fallback before any helper time has arrived.
      self.recordingLeadMs = self.helperClock
        ? Math.max(0, Math.round(self.helperClock.atMs + (answeredAt - self.helperClock.at)))
        : Math.max(0, Math.round(answeredAt - (self.helperStartedAt ?? answeredAt)));
      state.elapsedMs = 0;
      self.engine.start();
      self.inCall = true;
      startLiveTranscript(self);
      keepInterview(self);
      armJoinTimers(self);
      setPhase('in-call');
      // R11: the elapsed clock is published once a second while the call runs.
      startElapsedTimer();
    } catch (error) {
      // A call already torn down has nothing to fail, and whatever replaced it must be left alone.
      if (call === self && !self.finished) fail('engine-failed', { userMessage: 'Couldn’t join the call. Close this window and try again.' }, error);
    }
    return snapshot();
  }

  let finishTask = null;
  // Set while a finished call waits for the candidate to say whether they want feedback.
  let settleFeedback = null;
  const chooseFeedback = wants => {
    dbg('feedback-choice', { wants: !!wants, pending: !!settleFeedback });
    const settle = settleFeedback;
    settleFeedback = null;
    if (settle) settle(!!wants);
    // A "no" given while the call is still being saved (the window closed, the app quitting) holds: nobody can be asked later.
    else if (!wants && finishTask && call) call.declinedFeedback = true;
  };
  function finishCall(requestedReason = 'candidate', options = {}) {
    if (!call || call.finished) return Promise.resolve(snapshot());
    const task = runFinishCall(requestedReason, options);
    finishTask = task;
    const forget = () => { if (finishTask === task) finishTask = null; };
    task.then(forget, forget);
    return task;
  }
  async function runFinishCall(requestedReason = 'candidate', { analyze = true } = {}) {
    if (!call || call.finished) return snapshot();
    const self = call;
    // A call the interviewer's side dropped out of keeps that as its reason, so the review does not fault the candidate for it.
    const reason = (self.interviewerLeft || self.interviewerEnded) ? (self.connectionLost ? 'session-error' : 'interviewer') : requestedReason;
    // 'ask' leaves the choice to the candidate, on the screen after the call.
    // A recall interview is held for its feedback, so there is nothing to ask.
    const asks = analyze === 'ask' && self.inCall && !self.recall;
    dbg('finish', { requestedReason, reason, analyze, inCall: self.inCall, interviewerLeft: !!self.interviewerLeft });
    let wantsAnalysis = asks ? true : !!analyze;
    state.feedbackRequested = wantsAnalysis;
    // R7: everything below reads `self`, never the shared `call` handle.
    self.finished = true;
    finishing = true;
    self.pendingPad = null;
    cancelPendingShare(self);
    stopElapsedTimer();
    setPausedState(self, false);
    // A suggestion still being written has nobody to read it.
    try { self.draftAbort?.abort?.(); } catch { /* already aborted */ }
    clearJoinTimers(self);
    clearCallTimers(self);
    try {
      if (!self.inCall) {
        const quiet = reason === 'candidate' || reason === 'window-closed';
        return await abandonCall(self, quiet ? null : reason === 'helper-error' ? helperErrorState(self.helperError) : errorState('call-ended', 'The call ended before it started.'));
      }
      // Hung up first: that is when the engine files what the candidate had said and nobody had replied to yet.
      try { self.engine?.hangUp?.(); } catch { /* timers are already stopping */ }
      stopLiveTranscript(self);
      const engineState = self.engine?.state?.() || { transcript: [], elapsedMs: onScreenMs(self) };
      // The warm Claude sessions are finished with once the engine stops.
      closeWarmSessions(self).catch(() => {});
      state.elapsedMs = engineState.elapsedMs || onScreenMs(self);
      // The engine's elapsed time leaves pauses out already: the length the ended screen shows.
      state.pausedMs = pausedTotalMs(self);
      state.activeMs = state.elapsedMs;
      // Ended by a fault and not by the candidate: the screen after the call says which.
      if (self.helperError) state.error = helperErrorState(self.helperError);
      setPhase('ended');
      try { await self.helper?.stop?.(); } catch { /* audio owner already stopped */ }
      let recordingWait;
      try {
        await Promise.race([self.recordingClosedPromise, new Promise(resolveWait => { recordingWait = clock.setTimeout(resolveWait, 5000); })]);
      } catch { /* bounded wait */ }
      if (recordingWait !== undefined) clock.clearTimeout?.(recordingWait);
      await settleNotes(self);
      const wallDurationMs = Math.max(0, Math.round(clock.now() - self.startedAt));
      let durationMs = wallDurationMs;
      const interviewerPath = path.join(self.dir, 'interviewer.wav');
      let finalizeError = null;
      // Playback times sit on the helper timeline, which began before the call was answered.
      const leadMs = Math.max(0, Math.round(self.recordingLeadMs || 0));
      // A call every interviewer has left ends there: the recording keeps a short tail after the last departure and
      // not the empty room until the candidate hung up. The cut is on the recording's clock, the departure time is not.
      let cutMs = null;
      if (Number.isFinite(self.interviewerLeftAtMs) && self.interviewerLeftAtMs + LEFT_TAIL_MS < wallDurationMs) {
        durationMs = Math.max(0, Math.round(self.interviewerLeftAtMs + LEFT_TAIL_MS));
        cutMs = leadMs + durationMs;
      }
      // The interviewer track is written whole, like the candidate's: the end trim below cuts both alike, or neither.
      try { await self.track.finalize(interviewerPath, { durationMs: wallDurationMs + leadMs, fs: audioFs }); } catch (error) { finalizeError = error; }
      let candidateProsody = [];
      let voiceBaseline = null;
      let voicedBaseline = null;
      try { const turns = self.ear?.prosodyTurns?.(); if (Array.isArray(turns)) candidateProsody = turns; } catch { /* prosody is best effort */ }
      try { voiceBaseline = self.ear?.baselineSnapshot?.() ?? null; } catch { /* baseline is best effort */ }
      // The synthetic voice has a baseline of its own: an AI-voice answer is never compared with the microphone's.
      try { voicedBaseline = self.ear?.voicedBaselineSnapshot?.() ?? null; } catch { /* baseline is best effort */ }
      closeEar(self);
      // The tracks began during setup, before the call was answered. Cutting that lead off both
      // and moving every time back by it puts the recording, the transcript and the chapters on
      // the call's own clock. If the tracks cannot be cut, everything stays on the recording's
      // clock and the record says how long the lead is.
      // The end is cut first, while both files are still on the recording's clock. If it cannot be cut the tracks stay
      // whole and nothing else is clamped, so the record still matches the audio.
      if (cutMs !== null && !finalizeError) {
        try {
          const trimEnd = await resolve('trimEnd');
          await trimEnd({ paths: [self.candidatePath, interviewerPath], endMs: cutMs, fs: audioFs });
        } catch (error) {
          warn(`[PracticeCall] recording end not trimmed: ${error?.message || error}`);
          cutMs = null;
          durationMs = wallDurationMs;
        }
      }
      let trimmedMs = 0;
      if (leadMs > 0 && !finalizeError) {
        try {
          const trimStart = await resolve('trimStart');
          await trimStart({ paths: [self.candidatePath, interviewerPath], startMs: leadMs, fs: audioFs });
          trimmedMs = leadMs;
        } catch (error) {
          warn(`[PracticeCall] recording lead not trimmed: ${error?.message || error}`);
        }
      }
      // The pad as it stands at hang-up, and the screen still shown, close on the call's own timeline.
      // The engine's elapsed time leaves paused time out, but the recording kept running through a
      // pause, so the end of the call on the audio timeline is elapsed plus paused.
      const hangUpOnTimelineMs = leadMs + ((engineState.elapsedMs + (Number(engineState.pausedMs) || 0)) || durationMs);
      const endOnTimelineMs = cutMs !== null ? Math.min(hangUpOnTimelineMs, cutMs) : hangUpOnTimelineMs;
      closeScreenEntry(self, endOnTimelineMs);
      if (!self.padRecord?.snapshots.at(-1)?.closed) snapshotPad(self, undefined, endOnTimelineMs); // a closed pad already holds its last text
      const unprepared = unpreparedOf(self);
      const { record, answered, droppedEntries } = buildCallRecord(self, {
        engineState, reason, durationMs, endOnTimelineMs, cutMs, trimmedMs, leadMs, candidateProsody, voiceBaseline, voicedBaseline, wantsAnalysis, asks, unprepared,
        // The gender the candidate voice was heard in on this call (the last line's); with no line spoken, the setting now.
        candidateVoiceGender: self.candidateVoiceIds ? (self.candidateVoiceGenderUsed ?? settingGender()) : null,
        thresholds: { ...DEFAULT_CALL_THRESHOLDS, ...thresholdsOf(self) }, now: clock.now(),
      });
      if (cutMs !== null) dbg('recording-cut', { leftAtMs: self.interviewerLeftAtMs, cutMs, droppedEntries });
      self.record = record;
      await store.writeRecord(self.callId, record);
      dbg('record-saved', { durationMs, transcriptEntries: (record.transcript || []).length, reason, finalizeError: finalizeError?.message ?? null });
      // A call with no answer from the candidate has nothing to review: nothing to ask, no transcription, no score.
      const nothingSaid = !(engineState.transcript || []).some(entry => entry?.speaker === 'candidate' && !entry.acknowledgement);
      if (asks && !nothingSaid) {
        if (self.declinedFeedback) wantsAnalysis = false;
        else {
          state.feedbackChoice = 'pending';
          publish();
          wantsAnalysis = await new Promise(resolveChoice => { settleFeedback = resolveChoice; });
        }
        state.feedbackChoice = null;
        state.feedbackRequested = wantsAnalysis;
        dbg('feedback-decided', { wantsAnalysis });
      }
      if (asks && wantsAnalysis) { delete record.feedbackSkipped; await store.writeRecord(self.callId, record); }
      // What was asked and answered feeds the next call's choice, whether or not feedback was requested.
      // It costs no AI call and a failure here never fails the hang-up.
      if (!self.recall && (answered.length || Object.hasOwn(engineState.askedTexts || {}, 0))) {
        try {
          const history = await questionHistory();
          const askedEntries = answered.map(n => self.plan[n - 1]).filter(entry => typeof entry?.id === 'string' && entry.id);
          const general = askedEntries.filter(entry => entry.scope === 'foundation').map(entry => entry.id);
          const own = askedEntries.filter(entry => entry.scope !== 'foundation').map(entry => entry.id);
          if (general.length) await history.record(GENERAL_COUNTS_KEY, general);
          // What a topic's made-up question or exercise was, and the planner's own question, for the job only. Never stops the wrap-up.
          let notes = null;
          try { notes = typeof history.notes === 'function' ? askedNotesOf(self, engineState, answered, unprepared) : null; } catch (error) { warn(`[PracticeCall] question notes not kept: ${error?.message || error}`); }
          if (own.length || notes) await history.record(self.countsKey || self.args.nodeId, own, ...(notes ? [notes] : []));
          dbg('question-history', { counted: own, countedGeneral: general, noted: notes ? { asked: notes.asked, own: notes.own || null } : null });
        } catch (error) {
          dbg('question-history', { error: error?.message || String(error) });
          warn(`[PracticeCall] question history not saved: ${error?.message || error}`);
        }
      }
      // The window shows these steps while the review is prepared.
      const reviewStartedAt = clock.now();
      const setStage = stage => { dbg('analysis-stage', { stage, ms: Math.round(clock.now() - reviewStartedAt) }); state.analysisStage = stage; publish(); };
      state.analysisStage = 'recording';
      setPhase('analyzing');
      let audio = false;
      const recordingStartedAt = clock.now();
      const recordingLog = { mixMs: null, encodeMs: null, mixedDurationMs: null, m4aBytes: null };
      try {
        if (finalizeError) throw finalizeError;
        const mixdown = await resolve('mixdown');
        const mixedPath = path.join(self.dir, 'call.wav');
        const mixed = await mixdown({ candidatePath: self.candidatePath, interviewerPath, outPath: mixedPath, fs: audioFs });
        recordingLog.mixMs = Math.round(clock.now() - recordingStartedAt);
        recordingLog.mixedDurationMs = Number.isFinite(Number(mixed?.durationMs)) ? Math.round(Number(mixed.durationMs)) : null;
        // The mix is as long as the timeline the transcript sits on, cut or not, so it is the length to show.
        record.durationMs = Math.max(0, Number(mixed?.durationMs)) || durationMs;
        const produced = await encodeRecording(mixedPath, self.dir);
        await fs.unlink(mixedPath).catch(() => {});
        recordingLog.encodeMs = Math.round(clock.now() - recordingStartedAt) - recordingLog.mixMs;
        recordingLog.m4aBytes = produced?.size ?? null;
        audio = !!produced;
        if (!audio) warn('[PracticeCall] recording-missing: the encoder finished but call.m4a is not a regular file');
        await store.writeRecord(self.callId, record);
      } catch (error) {
        warn(`[PracticeCall] recording-failed: ${error?.message || error}`);
        state.error = errorState('recording-failed', 'The call recording could not be finished.');
      }
      dbg('recording', { recorded: audio, ...recordingLog, ms: Math.round(clock.now() - recordingStartedAt), finalizeError: finalizeError?.message ?? null });
      let analysis = { status: 'failed', error: 'analysis unavailable' };
      let feedback = null;
      let analysisWritten = false;
      // Leaving without feedback spends nothing on transcription or the review.
      if (wantsAnalysis && nothingSaid) analysis = { status: 'ready', tooShort: true };
      if (wantsAnalysis && !nothingSaid) {
      try {
        setStage('transcribing');
        const analyze = await resolve('analyze');
        const produced = await analyze({
          callDir: self.dir, callRecord: record, plan: self.plan, brief: self.brief,
          ...(self.recall ? { review: recallReviewOf(self.recall.items) } : {}),
          deps: {
            ...(reviewTextOf(self) ? { callText: reviewTextOf(self) } : {}), transcribe: transcriberFor(self.key), onStage: setStage,
            clock: () => clock.now(),
            onEvent: analysisEvent,
          },
        });
        const read = readAnalysis(produced, self.callId, { feedbackInReport: true });
        dbg('analysis-produced', { ms: Math.round(clock.now() - reviewStartedAt), status: read.report?.status ?? null, error: read.report?.error ?? null });
        ({ feedback, analysis } = self.recall ? await recordRecall(self.callId, read) : read);
      } catch (error) {
        warn(`[PracticeCall] analysis-failed: ${error?.message || error}`);
        analysis = { status: 'failed', error: 'The call review could not be written.' };
        state.error = errorState('analysis-failed', analysis.error);
      }
      }
      if (wantsAnalysis) {
      setStage('saving');
      const { stored, written } = await storeAnalysis(self.callId, analysis);
      analysisWritten = written;
      self.analysis = stored;
      if (feedback && !self.recall) {
        await recordHistory({ nodeId: self.args?.nodeId ?? null, company: String(self.brief?.role?.company || ''), role: String(self.brief?.role?.title || '') }, feedback);
      }
      }
      // R9: keep the WAV sources only when the mixdown exists and the review was stored.
      // A failed review keeps them too, so "Try again" can transcribe the call (a successful retry deletes them).
      if (audio && (analysisWritten || !wantsAnalysis) && !(wantsAnalysis && analysis.status === 'failed')) {
        for (const name of ['candidate.wav', 'interviewer.wav']) {
          const file = path.join(self.dir, name);
          try {
            const entry = await fs.lstat(file);
            if (entry.isFile() && !entry.isSymbolicLink()) await fs.unlink(file);
          } catch { /* already gone */ }
        }
      }
      state.analysisStage = null;
      setPhase('replay');
      const replay = await getReplay(self.callId).catch(() => null);
      if (call === self) call = null;
      emitReplay(replay);
      dbg('wrapped-up', { replay: !!replay, recorded: audio, analysisWritten, wantsAnalysis: !!wantsAnalysis });
      return snapshot();
    } catch (error) {
      // Every caller drops this rejection, so the reason is written here or nowhere.
      dbg('finish-failed', { error: error?.message ?? String(error), code: error?.code ?? null, phase: state.phase, stack: typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 6).join('\n') : undefined });
      warn(`[PracticeCall] finishing the call failed in phase ${state.phase}: ${error?.message || error}`);
      if (call === self) {
        call = null;
        state.analysisStage = null;
        state.error = errorState('call-not-saved');
        setPhase('error');
      }
      throw error;
    } finally {
      finishing = false;
      // The call's log is complete: written out, then the logs of older calls beyond the newest ten are pruned.
      await closeDebug(self);
      try { await store.pruneDebugLogs?.({ protect: self.callId }); } catch { /* left for the next call */ }
      // Raw audio left by earlier calls, in the background; the call that just ended keeps its own until the next one.
      tidying = tidyLeftoverAudio(self.callId).catch(() => {});
    }
  }

  async function getReplay(callId = state.callId) {
    if (typeof callId !== 'string' || !callId) return null;
    const record = call?.callId === callId ? call.record || null : await store.readRecord(callId);
    if (!record) return null;
    const analysis = call?.callId === callId && call.analysis ? call.analysis : await store.readAnalysis(callId);
    const hasAudio = await store.hasAudio(callId);
    // A review being run again reads as running, with the step it is on.
    const retrying = currentRetry();
    const rerun = retrying?.callId === callId && retrying.stage ? retrying : null;
    const status = rerun ? 'analyzing' : analysis?.status === 'ready' || analysis?.status === 'failed' ? analysis.status : 'missing';
    return {
      callId,
      ...(record.recall ? { recall: true } : {}),
      audioUrl: hasAudio ? `practice-call://${callId}/call.m4a` : null,
      // The recording was removed because only the newest calls keep theirs.
      ...(!hasAudio && record.recordingPruned === true ? { recordingPruned: true, recordingsKept: RECORDINGS_KEPT } : {}),
      durationMs: Number(record.durationMs) || 0,
      // When the call took place, for the replay's header.
      ...(Number.isFinite(record.startedAt) ? { startedAt: record.startedAt } : {}),
      // Pauses on the audio timeline, and the call's length without them.
      pauseSpans: Array.isArray(record.pauseSpans) ? record.pauseSpans : [],
      pausedMs: Number(record.pausedMs) || 0,
      activeMs: Math.max(0, (Number(record.durationMs) || 0) - (Number(record.pausedMs) || 0)),
      transcript: record.transcript || [],
      // Who was on the call, so the replay can name each speaker.
      persona: record.persona ? { name: record.persona.name, role: record.persona.role } : null,
      panel: Array.isArray(record.panel) ? record.panel.map(entry => ({ id: entry.id, name: entry.name, role: entry.role })) : [],
      chapters: Array.isArray(analysis?.chapters) ? analysis.chapters : [],
      screens: Array.isArray(record.screens) ? record.screens : [],
      pad: record.pad && typeof record.pad === 'object' ? record.pad : { lang: '', snapshots: [] },
      // The example answers written so far, by question turn index ({} when none).
      examples: typeof store.readExamples === 'function' ? await store.readExamples(callId).catch(() => ({})) : {},
      feedback: analysis?.feedback ?? null,
      analysis: { status, ...(rerun?.stage ? { stage: rerun.stage } : {}), ...(analysis?.error && !rerun ? { error: analysis.error } : {}), ...(analysis?.tooShort ? { tooShort: true } : {}), ...(analysis?.metrics?.typedOnly === true ? { metrics: { typedOnly: true } } : {}) },
    };
  }

  async function start(args) {
    // R5: the guard is synchronous, so a second start never touches the store.
    if (starting || finishing || (call && !call.finished)) return alreadyRunning();
    starting = true;
    try {
      state = freshState();
      call = null;
      debug = null;
      const { steering: rawSteering, repeatInterviewId, ...request } = plainArgs(args);
      const callId = newId();
      // A call with no folder (the store could not make one) has no debug log; the app log still has its warnings.
      const dir = await store.ensure(callId);
      debug = createCallDebugLog({ fs: deps.debugFs ?? fs, dir, now: () => clock.now() });
      dbg('start', { callId, args: request, steering: typeof rawSteering === 'string' ? rawSteering : '', ...(repeatInterviewId ? { repeatInterviewId } : {}) });
      try { await store.pruneDebugLogs?.({ protect: callId }); } catch { /* an old log left for the next call */ }
      const self = { callId, dir, args: { ...request }, steering: '', startedAt: clock.now(), timings: { answers: [], precheckMs: 0 }, toneSamples: [], finished: false, inCall: false, record: null,
        screens: [], padRecord: { lang: '', snapshots: [], lastText: '' }, debug };
      call = self;
      state.callId = callId;
      state.elapsedMs = 0;
      try {
        self.steering = steeringText(rawSteering);
        if (repeatInterviewId !== undefined && repeatInterviewId !== null && !isSavedInterviewId(repeatInterviewId)) {
          const error = new TypeError('Practice call repeat must name a saved interview.');
          error.code = 'practice-call-args';
          throw error;
        }
        const loaded = await loadPlan(request);
        if (call !== self || self.finished) return snapshot();
        if (repeatInterviewId) {
          // The same interview again: one kept for this job and company, read before anything is drawn.
          let saved = null;
          try { saved = await savedInterviews.read(repeatInterviewId); } catch (error) { warn(`[PracticeCall] saved interview unreadable: ${error?.code || error?.message || error}`); }
          if (call !== self || self.finished) return snapshot();
          if (!usableSaved(saved, loaded.countsKey)) return fail('saved-interview-unavailable', { userMessage: 'That saved interview is no longer available. Start a new one instead.' });
          self.repeat = saved;
          // It is the interview it was: the steering it was planned with stands.
          self.steering = typeof saved.steering === 'string' ? saved.steering : '';
        }
        self.recall = loaded.recall ?? null;
        self.brief = loaded.brief;
        self.plan = loaded.plan;
        self.countsKey = loaded.countsKey;
        self.earlierOwnQuestions = loaded.earlierOwnQuestions || [];
        self.application = loaded.application || { resume: '', coverLetter: '' };
        self.candidateName = loaded.candidateName || '';
        const modelStore = (deps.modelStore ?? await DEFAULTS.modelStore())({ rootDir: path.join(userDataPath, 'practice-models'), fetch: deps.fetch, fs, unzip: deps.unzip });
        self.modelStore = modelStore;
        const status = await modelStore.status();
        if (call !== self || self.finished) return snapshot();
        const needs = MODELS.some(name => status[name] !== 'ready');
        self.modelSizes = status.sizes ?? await defaultModelSizes();
        if (needs) {
          state.modelDownload = { receivedBytes: 0, totalBytes: 0, sizes: self.modelSizes };
          setPhase('consent');
          return snapshot();
        }
        return await prepare();
      } catch (error) {
        if (call !== self || self.finished) return snapshot();
        return fail(error?.code === 'practice-call-args' ? 'invalid-request' : 'start-failed', error);
      }
    } finally {
      starting = false;
    }
  }

  async function prepare() {
    const self = call;
    if (!self || self.finished) return snapshot();
    try { return await precheck(); } catch (error) {
      // A call already being torn down (the audio helper failed, the window closed) closes its
      // sessions, which rejects their pending start with CANCELLED. That is the teardown, not the
      // cause: the real reason is already on its way to the window and must not be replaced.
      if (call !== self || self.finished) return snapshot();
      return fail('precheck-failed', error);
    }
  }

  // The replay's example answers: written by the wand's own draft, from the same loaders (see exampleAnswer.js).
  const examples = createExampleAnswers({
    deps, store, resolve, clock, dbg, warn, userDataPath,
    target: () => ({ callId: state.callId, replay: state.phase === 'replay', busy: !!(starting || finishing || (call && !call.finished)) }),
    async loadParts(startArgs) {
      const { brief, candidateName, application, cards } = await loadPlanParts(startArgs);
      return {
        rawBrief: brief, brief: promptBrief(brief), candidateName, application,
        pool: poolForDraft(cards.map(card => ({ id: card.id, question: card.question, answer: preparedAnswerText(card) }))),
      };
    },
    buildVoice: buildCandidateVoice,
    settingGender,
    // A random library voice of `gender` for a call that kept none, never one of `exclude` (the call's interviewers).
    async drawFallbackVoice({ gender, key, exclude = [] }) {
      const pool = await openVoicePool();
      const fetchImpl = deps.fetch ?? globalThis.fetch;
      const builtIn = await builtInVoicesOf({ pool, fetchImpl, key });
      const drawn = await drawCandidateVoices({ pool, fetchImpl, key, random: deps.random ?? Math.random, builtIn, genders: [gender], taken: exclude });
      return drawn?.[gender] ?? null;
    },
  });

  return Object.freeze({
    start,
    exampleAnswer: (questionTurnIndex, options) => examples.exampleAnswer(questionTurnIndex, { fresh: options?.fresh === true }),
    // Run after every call by itself; exposed so it can be run (and waited for) on its own.
    tidyLeftoverAudio: () => tidyLeftoverAudio(call?.callId ?? null),
    whenTidied: () => tidying,
    agreeModelDownload: async () => {
      if (!call || state.phase !== 'consent') return snapshot();
      return downloadModels();
    },
    ready,
    // A line from the call window's own event capture (clicks, errors, console warnings), for the call's debug log.
    logWindowEvent: line => { if (typeof line === 'string' && line) dbg('window', { line: line.slice(0, 600) }); },
    answer: async () => (dbg('user', { action: 'answer', phase: state.phase }), state.phase === 'ringing' || state.phase === 'connecting' ? connectCall() : snapshot()),
    decline: () => (dbg('user', { action: 'decline' }), missCall('declined')),
    callBack,
    cancelCallBack,
    // The candidate's answer to "feedback on this call?", asked after the call. Resolves when the call is fully wrapped up.
    chooseFeedback: async wants => {
      chooseFeedback(wants === true);
      return finishTask ? finishTask.then(() => snapshot(), () => snapshot()) : snapshot();
    },
    // A call already being finished (the window was closed, the app is quitting) is waited for, so
    // whoever asks again gets the state after the recording and record are saved.
    // feedback: true or false decides now; 'ask' saves the call and asks on the screen after it.
    hangUp: async options => {
      dbg('user', { action: 'hang-up', feedback: options?.feedback ?? null });
      if (finishTask) {
        // Asked to end without feedback (the app is quitting) while the choice is still open: that is the choice.
        if (options?.feedback === false) chooseFeedback(false);
        return finishTask.then(() => snapshot(), () => snapshot());
      }
      return finishCall('candidate', { analyze: options?.feedback === 'ask' ? 'ask' : options?.feedback !== false });
    },
    // The window was closed without choosing how to leave. Nobody is there to read a review, so none
    // is written: the recording and transcript are saved and nothing more is spent on transcription or Claude.
    abandon: async () => {
      dbg('user', { action: 'window-closed' });
      chooseFeedback(false);
      return call && !call.finished ? finishCall('window-closed', { analyze: false }) : snapshot();
    },
    // The microphone stopped working (or access was refused, then granted): ask the audio helper to try it again.
    reconnectMicrophone: () => {
      dbg('user', { action: 'reconnect-microphone' });
      const self = call;
      if (!self || self.finished || !state.microphoneUnavailable || state.microphoneReconnecting) return snapshot();
      let sent = false;
      try { sent = self.helper?.reconnectMicrophone?.() === true; } catch { sent = false; }
      if (!sent) return snapshot();
      state.microphoneReconnecting = true;
      // The helper always answers; this only keeps the button from spinning forever if it never does.
      self.reconnectTimer = clock.setTimeout(() => {
        self.reconnectTimer = null;
        if (call === self && state.microphoneReconnecting) { state.microphoneReconnecting = false; publish(); }
      }, 15000);
      publish();
      return snapshot();
    },
    setMuted: muted => {
      dbg('user', { action: 'mute', muted: !!muted });
      state.muted = !!muted;
      try { call?.audioMirror?.mute(!!muted); } catch { /* mute is best effort */ }
      // A muted mic carries the AI voice no more than the candidate's own: the line playing is cut, and a suggestion
      // still being written is dropped unspent (the wand is pressed again after unmuting).
      try { call?.engine?.setMuted?.(!!muted); } catch { /* engine already ended */ }
      if (muted) { try { call?.draftAbort?.abort(); } catch { /* already settled */ } } else state.mutedHint = null;
      publish();
      return snapshot();
    },
    // options.generated: the text came from Suggest a reply. It is heard the same, but never counts as practice.
    sendChat: (text, options) => {
      // Nobody is listening once the interviewer has left, so nothing is recorded as delivered.
      if (state.interviewerLeft) return snapshot();
      const generated = options?.generated === true;
      // Paused: only the shortcut resumes, so a message is neither recorded nor sent. A generated line (the wand) is
      // the exception when the voice can hold it: it is made now and plays on the resume (the window holds it otherwise).
      let holdsVoice = false;
      try { holdsVoice = state.paused && generated && call?.engine?.canHoldVoice?.() === true; } catch { holdsVoice = false; }
      if (state.paused && !holdsVoice) return snapshot();
      // Muted, nothing the candidate says goes out, typed lines spoken in their voice included: the call shows
      // "You're muted" and the window keeps the text.
      const value = typeof text === 'string' ? text.trim() : '';
      const images = chatImagesOf(options?.images);
      // A picture on its own says nothing, so muting does not refuse it.
      if (state.muted && (value || !images.length)) { noteMutedHint(generated ? 'wand' : 'chat'); return snapshot(); }
      if ((!value && !images.length) || value.length > 2000) throw new TypeError('sendChat expects 1-2000 characters');
      dbg('user', { action: 'chat', text: value, ...(generated ? { generated } : {}), ...(images.length ? { pictures: images.length } : {}) });
      if (call && value) (call.sentLines ||= []).push({ text: value, generated });
      const chatId = `m${(state.chat.length + 1).toString(36)}-${clock.now().toString(36)}`;
      // The window keeps only the small copies; the full pictures go to the engine alone.
      state.chat.push({ id: chatId, from: 'candidate', text: value, ...(images.length ? { images: images.map(image => image.thumb) } : {}), atMs: Math.round(clock.now() - (call?.startedAt || clock.now())) });
      // While the interviewers are still leaving the line is typed into as in a real call: the message shows
      // in the chat, nobody answers it, and the interviewer sessions are never sent it.
      if (!call?.interviewerEnded) {
        // Marked before the engine hears of it: a voice that fails at once reports the failure while typed() runs.
        const entry = state.chat.at(-1);
        if (call?.hasCandidateVoice && value) entry.voice = 'waiting';
        let queued;
        try { queued = call?.engine?.typed?.(value, { generated, chatId, ...(images.length ? { images: images.map(({ mediaType, data }) => ({ mediaType, data })) } : {}) }); } catch { queued = false; /* engine already ended */ }
        if (queued === false && entry.voice === 'waiting') settleVoice([chatId], 'failed');
        // A typed message carries the pad text along, so it counts as sent.
        if (call && state.pad.open) snapshotPad(call, undefined);
      }
      publish();
      return snapshot();
    },
    setPadLanguage: name => { callStage.setPadLanguage(name); return snapshot(); },
    updatePad: (text, sheet) => { callStage.updatePad(text, sheet); return snapshot(); },
    setTyping: typing => {
      state.typing = !!typing;
      try { call?.engine?.typing?.(!!typing); } catch { /* engine already ended */ }
      publish();
      return snapshot();
    },
    // Hidden pause (the P key): the engine holds its silence check-ins and the call clock.
    setPaused: paused => {
      if (!call || call.finished || !call.inCall || call.interviewerEnded || state.interviewerLeft) return snapshot();
      dbg('user', { action: 'pause', paused: !!paused });
      try { call.engine?.setPaused?.(!!paused); } catch { /* engine already ended */ }
      return snapshot();
    },
    draftAnswer: wand.draftAnswer,
    getState: () => snapshot(),
    showReplay: callId => {
      // A review being run again holds no call, so another call's replay can be looked at meanwhile.
      if (starting || (finishing && !currentRetry()) || (call && !call.finished)) return snapshot();
      state = freshState();
      state.phase = 'replay';
      state.callId = typeof callId === 'string' && callId ? callId : null;
      publish();
      return snapshot();
    },
    // The saved answers stay out of sight in a recall interview.
    /** A call, or a review of an earlier one, is still being worked on: a new call would be refused. */
    busy: () => !!(starting || finishing || (call && !call.finished)),
    getPreparedCards: () => (call?.recall ? [] : call?.plan || []).map(card => ({ ...card })),
    getReplay,
    retryAnalysis,
    overruleRecall,
    recallRetryArgs,
    deleteRecording: async callId => {
      const target = typeof callId === 'string' && callId ? callId : state.callId;
      if (!target) return null;
      // R9: a live call's recording is never deleted underneath the call.
      if (call && !call.finished && call.callId === target) return null;
      const result = await store.deleteRecording(target);
      const replay = await getReplay(target).catch(() => null);
      emitReplay(replay);
      return result;
    },
    list: nodeId => store.list(nodeId),
    /** `{ busy: true }` while a call of this interview is running or one of its reviews is run again, so it cannot be deleted under either. */
    interviewRunning: nodeId => {
      const retry = currentRetry();
      // A review still reading its record could be any interview's.
      return { busy: (!!call && (!call.finished || !!finishing) && call.args?.nodeId === nodeId) || (!!retry && (retry.nodeId === null || retry.nodeId === nodeId)) };
    },
    /** The interviews kept for this job and company (savedInterviews.js), most recently held first. */
    listSaved: async nodeId => savedInterviews.list(await postingCountsKey(nodeId)),
    /** Forgets one kept interview of this job and company; an id of another job is left alone. */
    removeSaved: async (nodeId, id) => {
      if (!isSavedInterviewId(id)) return false;
      const key = await postingCountsKey(nodeId);
      if (!(await savedInterviews.list(key)).some(item => item.id === id)) return false;
      await savedInterviews.remove(id);
      return true;
    },
    onState(listener) {
      if (typeof listener !== 'function') throw new TypeError('onState expects a function');
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onEvent(listener) {
      if (typeof listener !== 'function') throw new TypeError('onEvent expects a function');
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onReplayUpdated(listener) {
      if (typeof listener !== 'function') throw new TypeError('onReplayUpdated expects a function');
      replayListeners.add(listener);
      return () => replayListeners.delete(listener);
    },
  });
}

export { CLASSIFIER_INSTRUCTIONS, DEFAULTS, MODULES };
export default createPracticeCallService;
