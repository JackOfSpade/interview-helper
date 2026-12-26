/**
 * Pure, injectable conversation engine for the live practice-interview call.
 * No I/O: time, sessions, audio and voice are all injected. No word lists: decisions use counts, durations and the classifier.
 */
import { createReplyStreamParser, formatTurnMessage, formatWatchMessage, parseWatchDecision } from './interviewPracticeCallPrompt.js';
import { endsSentence, sentencesOver, sameWords, stripAudioTags, tokens } from './practiceCall/engine/spokenText.js';
import { DEFAULT_CALL_THRESHOLDS } from './practiceCall/engine/thresholds.js';
import { clamp, attempt } from './practiceCall/engine/shared.js';
import { createTimers } from './practiceCall/engine/timers.js';
import { createPanel } from './practiceCall/engine/panel.js';
import { createControls } from './practiceCall/engine/controls.js';
import { createVoiceOut } from './practiceCall/engine/voiceOut.js';
import { createReplyRun } from './practiceCall/engine/replyRun.js';
import { createPlayback } from './practiceCall/engine/playback.js';
import { createChat } from './practiceCall/engine/chat.js';
import { createSilence } from './practiceCall/engine/silence.js';
import { createPad } from './practiceCall/engine/pad.js';
import { createCutIn } from './practiceCall/engine/cutIn.js';
import { createLiveLooks } from './practiceCall/engine/liveLooks.js';
import { createPause } from './practiceCall/engine/pause.js';
import { createInjectedVoice } from './practiceCall/engine/injectedVoice.js';
import { createOverlap } from './practiceCall/engine/overlap.js';
import { createWords } from './practiceCall/engine/words.js';

export { JOIN_PAUSE_MS, joinPauseMs } from './practiceCall/engine/spokenText.js';
export { DEFAULT_CALL_THRESHOLDS };
export { connectedMarker } from './practiceCall/engine/shared.js';

const START_WATCH_MS = 3000;
// A question was practised once this much followed it; fewer words is a greeting, a "say that again?" or nothing.
const ANSWER_MIN_WORDS = 15;
const ANSWER_MIN_PAD_CHARS = 20;
const WAIT_MIN_S = 6;
// A reply that asked nothing (<wait s="N" statement/>) may leave less room: a person who has made a point, answered the
// candidate's question or told them something picks the conversation up again themselves after a few seconds.
const STATEMENT_WAIT_MIN_S = 3;
const WAIT_MAX_S = 300;
const INJECT_END_MS = 1500;
const INJECT_FINAL_POLL_MS = 80; // a candidate-voice line that finished this near a vad end is what that end was

export function createPracticeCallEngine({
  clock, sessions, restartSession, audio, voice, ear = null,
  thresholds = DEFAULT_CALL_THRESHOLDS, onEvent = () => {}, newId, panel = null,
  formatTurn = formatTurnMessage, // seam for tests: they assert on the options passed
  createParser = createReplyStreamParser, // seam for tests; the main reply is the only stream that carries asked tags
  prepared = {}, // { [ref]: { parts: [{ title, content }] } }: screens written before the call, shown by reference
  callback = null, // { how: 'declined' | 'unanswered', agoMs }: the candidate is returning a call they missed
  // The candidate's voice: when given, a sent chat message is spoken on the call and the interviewer hears it as a
  // spoken line. `open({ utteranceId, text, signal })` → { sampleRate, onAudio, onWords, cancel, done }.
  candidateVoice = null,
  random = Math.random, // seam for tests: the candidate's reaction time before yielding to an interviewer
  handoverRandom = Math.random, // seam for tests: the quiet between two interviewers (its own seam, so `random` draws stay where tests count on them)
  formatWatch = formatWatchMessage, // seams for tests: the watcher check message and the reading of its decision
  parseWatch = parseWatchDecision,
}) {
  const th = { ...DEFAULT_CALL_THRESHOLDS, ...thresholds };
  const live = { opener: sessions.opener, main: sessions.main, classifier: sessions.classifier, watcher: sessions.watcher };
  const transcript = [];
  const named = { spec: null, commit: null, quietRelook: null, silence: null, typing: null, padIdle: null, padTyping: null, liveLook: null, watch: null };
  const askedQuestions = []; // plan numbers in first-asked order
  const answeredQuestions = []; // asked questions the candidate went on to answer
  // What the interviewer said in the reply that first asked each plan number (0: its own question), delivery tags stripped.
  // Only the service reads it, to note what a topic's made-up question was for the next call's choice.
  const askedTexts = {};
  let openQuestions = []; // the questions asked last, still waiting for an answer
  let answerWords = 0; // words the candidate has said or typed since those were asked
  let padAtAsk = 0; // length of the pad text when they were asked
  // The one look that a quiet stretch after an unfinished verdict gets (onQuietRelook): used until the candidate speaks
  // again.
  let quietRelookUsed = false;
  // Panel calls only: who is on the call.
  const speakers = panel && Array.isArray(panel.speakers) ? panel.speakers.map(item => ({ ...item })) : null;
  const leadId = panel?.leadId ?? 'A';

  // ---- context ----
  // What more than one part of the engine reads or writes. The parts (engine/*.js) take this object and add their own
  // functions to it under their name (call.timers, call.playback, ...), looked up at call time.
  const call = {
    // What the engine was built with.
    clock, // time and timeouts
    restartSession, // replaces a session that failed
    audio, // the helper: playback and the microphone injection
    voice, // the interviewers' speech synthesis
    candidateVoice, // speaks sent messages as the candidate (null: there is no such voice)
    random, // draws the candidate's reaction time before giving way
    ear, // optional audio judgements: turn end, tone, floor bid
    newId, // utterance ids
    formatTurn, // writes a turn's message
    formatWatch, // writes a watcher check's message
    parseWatch, // reads the watcher's decision
    createParser, // parses the main reply's stream
    prepared, // screens written before the call, by reference
    callback, // the missed ring the candidate is returning, if any
    handoverRandom, // draws the quiet between two interviewers
    th, // the thresholds in force
    live, // the sessions in use: opener, main, classifier, watcher (replaced on restart)

    // The record of the call.
    transcript, // entries said, typed and heard, in order
    speakers, // the panel cast (null on a solo call)
    leadId, // the lead interviewer's id
    askedQuestions, // plan numbers in first-asked order

    // Call state and timing.
    named, // the named timer handles (call.timers.arm and disarm)
    phase: 'connecting', // connecting, listening, speculating, committed, playing or ended
    startedAt: null, // clock ms the call started
    offset: null, // clock ms minus helper ms
    paused: false, // the silence clock and elapsed time stand still
    pausedAt: null, // clock ms the current pause began
    pausedTotalMs: 0, // time spent in finished pauses

    // The reply on the way or on air.
    current: null, // reply being generated, committed or played
    cancelling: null, // reply stopped, waiting for the helper's cancelled event

    // The candidate's turn.
    speaking: false, // the microphone hears them now
    candidateSpoke: false, // they have spoken in the turn still to be answered
    turnStartMs: -Infinity, // helper ms the turn still to be answered began
    lastVadEndMs: null, // helper ms their sound last stopped
    typingNow: false, // they are typing in the chat
    pendingTyped: [], // sent messages not yet committed: { text, generated } (generated: written by Suggest a reply)
    // Pasted pictures the interviewer has not been sent yet: { mediaType, data, owesTurn } (owesTurn: sent with no words,
    // so no line of the candidate's will bring on the reply that looks at it).
    pendingImages: [],
    injecting: null, // their voice line being mixed into the microphone
    injectQueue: [], // sent messages waiting for the line before them: { text, generated, chatId? }
    // Candidate-voice lines are the engine's own audio, which the turn model scores by prosody and finds unfinished: when
    // the vad end is theirs the verdict is sure.
    injectFinishedAt: null, // clock ms of the last line heard whole
    injectTurn: false, // the current turn ended on such a line
    audioHint: false, // Smart Turn said they sound unfinished: opener-only [audio: ...] hint
    // The answer text an "unfinished" verdict (<listen/>) judged at a turn end. The recogniser can still be finishing the
    // last words when the turn is looked at (found live on 2026-11-21: the look saw "...rather than be surpris", the
    // final "...rather than be surprised." came a moment later, and with the candidate done nothing looked again).
    // A final result that changes the answer after such a verdict gets the answer looked at again.
    listenedText: null,
    quietHint: null, // how long they had been quiet, for the one look a quiet stretch gets after that verdict
    checkInAt: null, // clock ms of the earlier first silence check after that quiet look also listened

    // What the interviewer is still to be told.
    pendingAcks: [], // acknowledgements they said over a reply
    pendingInterruption: null, // { reply } that was cut off
    notSpoken: false, // a reply with words was never spoken
    cutOffNote: null, // prefix for the next main message after a partial main failure

    // Silence.
    silencePrompts: 0, // silence prompts sent since the candidate last said or typed anything
    // The last reply asked the candidate nothing (a statement), so a silence after it is nobody's failure: the interviewer
    // carries the conversation on once, uncounted, before any check-in; a second quiet stretch is a real silence.
    floorOpen: false,
    patienceS: null, // seconds of normal silence after the last delivered reply (its <wait>); null = the default

    // The plan.
    // What the interviewer's latest line was, for the watcher: the plan number it asked (0 for the interviewer's own
    // question), or null when it asked nothing from the plan (a follow-up, small talk, the closing). Seen 2026-11-22:
    // every line after the exercise was given as "plan question 19", so the watcher judged a 2.5-minute question and the
    // follow-ups against the exercise's 7 minutes.
    latestPlanNumber: null,
    lastPlanNumber: null, // the plan question asked most recently, whatever came after it

    // The coding pad and the shared screen.
    padText: '', // the candidate's current pad text (capped)
    padSent: '', // the pad text the main session last received
    padDirty: false, // the pad was edited since the interviewer last received its text
    padState: { open: false, lang: '' },
    // The pad text as it stood when an interviewer began speaking while the candidate was still typing in it (they stop
    // to listen); null once the pad changes again or closes. While it stands, the work in the pad was left unfinished.
    padHaltText: null,
    padHaltUntil: 0, // clock ms until which the keys still typed after the halt belong to it
    padHaltReplies: 0, // interviewer replies heard since then; the note stops after a few (the interviewer has decided)
    screenShown: null, // { title, content, speakerId } while the interviewer shares their screen
  };

  const emit = event => { attempt(() => onEvent(event)); };

  function setPhase(next) {
    if (call.phase === next || call.phase === 'ended') return;
    call.phase = next;
    emit({ type: 'phase', phase: call.phase });
  }

  const addEntry = entry => { transcript.push(entry); return entry; };
  const timedEntry = (entry, atMs) => addEntry({ ...entry, startMs: atMs, endMs: atMs });
  // An interviewer entry spans playback start to playback end (or the cut point).
  function setEntryEnd(reply, endMs) {
    if (!reply.entry || !Number.isFinite(endMs)) return;
    reply.entry.endMs = Math.max(reply.entry.startMs, Math.round(endMs));
  }

  /** The interviewer has now been sent these pictures. */
  function markPicturesReceived(reply) {
    if (reply.pictures.length) call.pendingImages = call.pendingImages.filter(image => !reply.pictures.includes(image));
  }

  /**
   * A line the interviewer answered with only <pass/> is finished and needs no reply ("okay", "thanks"): it is kept in the
   * transcript as its own entry and the message that carried it counts as delivered. It is never joined to what the
   * candidate says next, never resent, never carried by a later typed message. The interviewer's last <wait> stays in
   * force unless this reply wrote its own. (<listen/> is the other silence: the line is unfinished and is not kept here.)
   * A typed line follows the same rule: a sent message is finished, so <listen/> on it counts as <pass/>.
   */
  function keepPassedLine(reply) {
    const span = call.words.candidateSpan();
    noteAnswer(reply.candidates);
    for (const entry of reply.candidates) addEntry({ ...entry }); // a typed turn's entries include any spoken words it overtook
    call.turnStartMs = Math.max(call.turnStartMs, span.endMs + 1);
    call.pause.forgetHeldAnswer();
    if (reply.typed) { call.pendingTyped = []; markTurnConsumed(); }
    call.candidateSpoke = false;
    call.looks.clearLiveAnswer();
    markNotesDelivered(reply);
    if (reply.padSnapshot !== null) call.pad.markPadReceived(reply);
    markPicturesReceived(reply);
    if (reply.wait !== null) noteWait(reply);
  }

  /**
   * The reply is dropped and nothing is spoken. kind 'listen': the candidate sounds unfinished, so the words stay
   * unconsumed and join whatever the candidate says next, however long the pause. kind 'pass': the line is finished.
   */
  function discardSilent(reply, kind) {
    if (call.current !== reply) return;
    // Watched in silence: it left no trace, but it did see the text. A line the main session itself answered with <listen/>
    // showed it the pad too (call-mwvfxv2u: the same pad went out again as a progress look under a second later); the
    // quick reaction's own <listen/> did not, as it never gets the pad.
    if (reply.padProgress || (kind === 'listen' && reply.mainListen)) { call.pad.markPadReceived(reply); markPicturesReceived(reply); }
    // The main has been told once that its previous reply was not spoken: a <listen/> is not a lost reply, so the note is
    // not repeated on every later look (found 2026-11-21: 11 looks in a row carried it).
    if (call.notSpoken && reply.used?.notSpoken) call.notSpoken = false;
    if (kind === 'listen') call.looks.noteDeclined(reply);
    call.current = null;
    call.replyRun.abortReply(reply);
    call.replyRun.emitDiscarded(reply, kind);
    call.timers.disarm('commit');
    if (kind === 'pass' && reply.candidates.length) keepPassedLine(reply);
    setPhase('listening');
    call.silence.armSilence();
    call.looks.armAfterDecline(reply);
    if (kind === 'listen' && answerLook(reply)) {
      call.listenedText = reply.rawCandidateText ?? reply.turnBase?.candidateText ?? null;
      if (reply.quietLook) {
        // Still not done after the quiet look: wait on, and check in sooner than a normal silence would.
        call.checkInAt = (call.timers.toClock(call.lastVadEndMs) ?? call.timers.now()) + th.listenCheckInMs;
        call.silence.armSilence();
      }
      armQuietRelook();
      relookIfRevised(); // the final words may already have arrived while the look was being made
    }
  }

  /** A look at an answer the candidate finished speaking (a turn end), not a check-in, a live look or a typed line. */
  const answerLook = reply => !reply.greeting && !reply.typed && !reply.liveLook && !reply.checkIn && !reply.padProgress;

  /**
   * After an "unfinished" verdict at a turn end: once the recogniser's final result has changed the answer and the
   * candidate is still quiet, the answer is looked at again on the normal schedule (speculate now, commit after the
   * usual gap). An unchanged answer is never looked at twice, so a second <listen/> waits for the candidate as ever.
   */
  function relookIfRevised() {
    if (call.listenedText === null) return;
    if (call.paused || call.phase !== 'listening' || call.current || call.speaking || call.injecting || call.typingNow || !call.candidateSpoke) return;
    const text = call.words.candidateText();
    if (!text || sameWords(text, call.listenedText) || !call.words.newestSegmentFinal()) return;
    call.listenedText = null;
    emit({ type: 'relook', words: tokens(text).length });
    call.timers.arm('spec', 0, onSpeculate);
    call.timers.arm('commit', Math.max(0, th.commitMs - th.speculateMs), onCommitDue);
  }

  /** After an unfinished verdict: one more look once the candidate has been quiet quietRelookMs from the vad end. */
  function armQuietRelook() {
    // An injected line heard whole is known to be over: nothing to wait out, unless the recogniser never settled its last
    // words, which leaves the look on a cut-off sentence that only a later look can see past (found 2026-11-21: with
    // the mic muted the final never came, and the interviewer waited until the wand was pressed again).
    if (quietRelookUsed || (call.injectTurn && call.words.newestSegmentFinal()) || !(th.quietRelookMs > 0)) return;
    const since = call.timers.msSince(call.lastVadEndMs);
    call.timers.arm('quietRelook', Math.max(th.quietRelookMinGapMs, th.quietRelookMs - since), onQuietRelook);
  }

  /**
   * The candidate stayed quiet after an unfinished verdict: the answer is looked at again, told how long they have been
   * quiet, and the reply commits as soon as it has audio (the pause is already well past the commit point). Once per
   * quiet stretch: a second unfinished verdict waits for the candidate or the silence check, as before.
   */
  function onQuietRelook() {
    if (call.listenedText === null) return; // superseded: the candidate went on, or another look already ran
    if (call.paused || call.phase !== 'listening' || call.current || call.speaking || call.injecting || call.typingNow || !call.candidateSpoke) return;
    const text = call.words.candidateText();
    if (!text) return;
    quietRelookUsed = true;
    call.quietHint = Math.round(call.timers.msSince(call.lastVadEndMs));
    emit({ type: 'quiet-relook', words: tokens(text).length, quietMs: call.quietHint });
    call.timers.arm('spec', 0, onSpeculate);
    call.timers.arm('commit', 0, onCommitDue);
  }

  /** A quiet look that something held off when it was due (typing, a reply in flight) is due again now. */
  function armOwedQuietRelook() {
    if (call.listenedText !== null && !quietRelookUsed && named.quietRelook === null) armQuietRelook();
  }

  function tryCommit(reply) {
    if (call.current !== reply || reply.committed || !reply.commitDue) return;
    if (call.paused) return; // nothing new is said during a pause: the resume lets it go out
    if (!(reply.buffered.length || reply.silent)) return;
    if (reply.watched && reply.liveLook && !reply.silent && !call.cutIn.gate(reply)) return;
    commit(reply);
  }

  function markTurnConsumed() {
    const helperNow = call.offset === null ? null : call.timers.now() - call.offset;
    if (helperNow !== null) call.turnStartMs = Math.max(call.turnStartMs, helperNow);
    call.pause.forgetHeldAnswer(); // a new turn starts after it: nothing of the old pause can reach it
  }

  function startSpokenTurn(immediate, respeculated) {
    const text = call.words.candidateText();
    call.replyRun.beginTurn({
      text, candidates: call.words.spokenEntries(), lastWordAt: call.words.lastWordClock(), immediate,
      respeculated, specTokens: tokens(text).length,
    });
  }

  /** The candidate said more since the speculation: drop it and speculate again on the fresh text, committing at once. */
  function respeculate(reply) {
    call.current = null;
    call.replyRun.abortReply(reply);
    call.replyRun.emitDiscarded(reply, 'respeculated');
    if (call.replyRun.producedWords(reply)) call.notSpoken = true;
    startSpokenTurn(true, reply.respeculated + 1);
  }

  /** Answered questions, counting words and pad edits no reply has been committed for yet (a hang-up mid-answer). */
  let answeredAtEnd = null;
  function answeredNow() {
    if (answeredAtEnd) return [...answeredAtEnd];
    // A reply being played has already counted the words it answers, though the turn only moves past them when it ends.
    const spoken = call.current?.committed ? 0 : tokens(call.words.candidateText()).length;
    const pending = spoken + call.pendingTyped.reduce((sum, item) => sum + tokens(item.text).length, 0);
    const open = answerWords + pending >= ANSWER_MIN_WORDS || Math.abs(call.padText.length - padAtAsk) >= ANSWER_MIN_PAD_CHARS ? openQuestions : [];
    return [...answeredQuestions, ...open.filter(number => !answeredQuestions.includes(number))];
  }

  /** What the reply that first asked each plan number said, as it stands now (whole once finished, the heard part if cut). */
  function askedTextsNow() {
    const out = {};
    for (const [number, reply] of Object.entries(askedTexts)) {
      const said = stripAudioTags(String(reply.entry?.text ?? reply.heardText ?? reply.parts.join(' '))).replace(/\s+/gu, ' ').trim();
      if (said) out[number] = said;
    }
    return out;
  }

  function noteAsked(reply) {
    const fresh = [];
    // The reply itself is kept, not its text so far: this runs at commit, when a slow reply has only its first sentences
    // (a lead-in before the question), and an interruption later cuts the text to what was heard. Read in askedTextsNow.
    for (const number of reply.asked) if (Number.isInteger(number) && number >= 0 && !Object.hasOwn(askedTexts, number)) askedTexts[number] = reply;
    for (const number of reply.asked) {
      if (!Number.isInteger(number) || number < 1 || askedQuestions.includes(number)) continue;
      askedQuestions.push(number);
      fresh.push(number);
      emit({ type: 'question-asked', kind: 'question-asked', number });
    }
    reply.asked = [];
    if (fresh.length) { openQuestions = fresh; answerWords = 0; padAtAsk = call.padText.length; }
  }

  /**
   * A question counts as answered once the candidate has said or typed a real answer's worth of
   * words after it, or written in the pad. "Could you repeat that?" is not an answer, and neither
   * is hanging up straight after the question.
   */
  function noteAnswer(entries = []) {
    if (!openQuestions.length) return;
    // Every answer counts the same, spoken aloud or in the candidate's voice, written by the candidate or by Suggest a reply.
    for (const entry of entries) if (entry?.speaker === 'candidate' && !entry.acknowledgement) answerWords += tokens(entry.text).length;
    if (answerWords < ANSWER_MIN_WORDS && Math.abs(call.padText.length - padAtAsk) < ANSWER_MIN_PAD_CHARS) return;
    for (const number of openQuestions) if (!answeredQuestions.includes(number)) answeredQuestions.push(number);
    openQuestions = [];
  }

  /** The pad was filled for the candidate: only what they add counts towards an answer. */
  const notePadSeeded = length => { padAtAsk = length; };

  /** Only a delivered reply sets how long the interviewer waits next; a check-in without its own <wait> keeps the schedule. */
  function noteWait(reply) {
    const statement = reply.statement === true && !reply.endCall;
    const own = reply.wait === null ? null : clamp(Math.round(reply.wait), statement ? STATEMENT_WAIT_MIN_S : WAIT_MIN_S, WAIT_MAX_S);
    // A check-in keeps the check-in schedule; the turn that carried the conversation on is an ordinary reply.
    // Called at commit and again when the tag arrives after it: logged once for each value applied.
    const applied = `${own}:${statement}`;
    const logged = reply.waitLogged === applied;
    reply.waitLogged = applied;
    if (reply.checkIn && !reply.carryOn) {
      if (!logged) emit({ type: 'wait', seconds: own, statement: false, checkIn: true }); // the gap to the next check-in (null: the schedule's own)
      call.silence.setNextGap(own === null ? null : own * 1000);
      return;
    }
    if (!logged) emit({ type: 'wait', seconds: own, statement });
    call.patienceS = own;
    call.silence.setNextGap(null);
    call.floorOpen = statement;
    if (reply.entry) {
      if (statement) reply.entry.statement = true;
      else delete reply.entry.statement;
    }
  }

  /** The notes the delivered message carried (acknowledgements, joins, absences, interruption...) are told: forget them. */
  function markNotesDelivered(reply) {
    call.pendingAcks = call.pendingAcks.slice(reply.used.acks);
    call.panel.markPanelNotesDelivered(reply);
    call.controls.markScreenNotesDelivered(reply);
    if (call.pendingInterruption === reply.used.interruption) call.pendingInterruption = null;
    if (call.notSpoken && reply.used.notSpoken) call.notSpoken = false;
    if (call.cutOffNote !== null && call.cutOffNote === reply.used.cutOff) call.cutOffNote = null;
  }

  function commit(reply) {
    if (reply.specTokens !== null && tokens(call.words.candidateText()).length > reply.specTokens) return respeculate(reply);
    reply.committed = true;
    if (reply.watched && reply.liveLook && !reply.silent) {
      emit({ type: 'cut-in', state: 'committed', ...(reply.cutInInfo ?? {}), wordsSinceSnapshot: call.cutIn.wordsSinceLook(reply), heldMs: reply.holdAt === null ? 0 : Math.round(call.timers.now() - reply.holdAt) });
    }
    // A cut-in on live speech: the candidate is still talking, so the words so far (more than when the look began) are
    // what the interviewer cut into. A reply with nothing to say takes nothing from the candidate.
    if (reply.liveLook && !reply.silent && call.words.candidateText()) {
      const heard = call.words.spokenEntries();
      reply.candidates = [...heard.slice(0, -1), { ...heard.at(-1), interrupted: true, cutOffBy: 'interviewer',
        // Why, and whether the candidate was still talking: an answer that had essentially finished is not one the interviewer had to stop.
        // A voice line at a breath between two of its sentences is not finished while it has more to say (call-mwua5djj: cut with
        // a tenth of the answer unsaid and reported as no cut-in).
        ...(reply.cutInInfo?.reason ? { cutInReason: reply.cutInInfo.reason } : {}), cutWhileSpeaking: !call.paused && (call.speaking || call.injectedVoice.injectedMoreToSay()) }];
    }
    // A check-in after <listen/>: the half-given answer it was waiting on is in no entry yet, and the turn moves on past it.
    if ((reply.checkIn || reply.carryOn || reply.padProgress) && !reply.candidates.length) reply.candidates = call.words.spokenEntries();
    // Commit is the one point where a reply is certain to be delivered: a speculative reply thrown away
    // (resumed, respeculated, listen) or one the voice never spoke never gets here, so it counts nothing.
    noteAnswer(reply.candidates); // these words answer what was asked before this reply, so they are counted first
    noteAsked(reply);
    call.latestPlanNumber = Number.isInteger(reply.planNumber) ? reply.planNumber : null;
    if (call.latestPlanNumber !== null) call.lastPlanNumber = call.latestPlanNumber;
    noteWait(reply);
    call.timers.disarm('commit');
    markNotesDelivered(reply);
    const fromMs = call.turnStartMs;
    let cutEntry = null;
    for (const entry of reply.candidates) cutEntry = addEntry({ ...entry });
    if (reply.typed) call.pendingTyped = []; // the typed turn carried every message queued so far
    if (reply.padSnapshot !== null) {
      // The main session has now been told this text. A paused-acknowledgement message carries no
      // pad note, so it leaves the text owed for the next turn.
      call.pad.markPadReceived(reply);
    }
    markPicturesReceived(reply);
    if (reply.candidates.length) { call.candidateSpoke = false; call.looks.clearLiveAnswer(); }
    // Words said after this join the entry that was cut, so with several entries it is only that one's words that are re-read.
    if (reply.liveLook && cutEntry) call.cutIn.open(reply, cutEntry, reply.candidates.length > 1 ? Math.max(fromMs, cutEntry.startMs - 1) : fromMs);
    if (reply.parts.length) {
      const at = call.timers.helperTimelineMs();
      reply.entry = addEntry({ speaker: 'interviewer', text: stripAudioTags(reply.parts.join(' ')), startMs: at, endMs: at, ...(reply.statement === true && (!reply.checkIn || reply.carryOn) ? { statement: true } : {}) });
      call.looks.noteSpoken(reply);
      call.panel.refreshEntry(reply);
      emit(call.panel.captionEvent(reply, false));
    }
    if (reply.silent) {
      call.controls.deliverControls(reply); // no audio to wait for

      if (reply.typed || reply.candidates.length) markTurnConsumed();
      return call.playback.finishReply(reply, null);
    }
    if (reply.typed) markTurnConsumed();
    setPhase('committed');
    audio.play(reply.utteranceId, reply.sampleRate);
    for (const buffer of reply.buffered) audio.pushAudio(reply.utteranceId, buffer);
    reply.buffered = [];
    reply.startTimer = call.timers.schedule(START_WATCH_MS, () => call.playback.playbackStalled(reply));
    if (call.speaking && !call.overlap.heard() && !reply.liveLook && call.offset !== null) call.overlap.start(call.timers.now() - call.offset); // committed over ongoing speech (a cut-in on live speech protects it instead: openLiveCut)
    if (reply.voiceDone && !reply.endSent) call.playback.sendEnd(reply);
  }

  // ---- candidate turns ------------------------------------------------------
  function scheduleTurnEnd(atMs) {
    call.timers.noteHelperTime(atMs);
    call.lastVadEndMs = atMs;
    call.timers.disarm('silence');
    // A pause inside a line the candidate's own voice is still playing is not the end of their turn: nothing is
    // armed (a speculative reply would be thrown away, and a commit would talk over the line). The turn ends when
    // the line finishes whole (endInjected arms the normal schedule from this vad end) or at the next vad end.
    if (call.injecting) { call.injectTurn = true; call.timers.disarm('spec'); call.timers.disarm('commit'); return; }
    armTurnEnd(atMs);
    requestEndOfTurn(atMs);
  }

  /** Look at and commit the turn that ended at `atMs` on the normal schedule. */
  function armTurnEnd(atMs) {
    const since = call.timers.msSince(atMs);
    call.timers.arm('spec', th.speculateMs - since, onSpeculate);
    call.timers.arm('commit', th.commitMs - since, onCommitDue);
  }

  /** The vad end at atMs is the end of a line in the candidate's own injected voice, heard whole just now. */
  function injectEnds(atMs) {
    if (call.injectFinishedAt === null) return false;
    return Math.abs(call.injectFinishedAt - (call.timers.toClock(atMs) ?? call.timers.now())) <= INJECT_END_MS;
  }

  /**
   * Smart Turn: ask the ear, right away, whether the audio that just ended sounds like a finished turn.
   * A held end pushes both timers out (still measured from the vad end) and flags the opener as unfinished audio.
   */
  function requestEndOfTurn(atMs) {
    call.injectTurn = false;
    if (injectEnds(atMs)) { call.injectTurn = true; return; }
    if (typeof ear?.endOfTurn !== 'function') return;
    let settled = false;
    let timer = null;
    const settle = probability => {
      if (settled) return;
      settled = true;
      call.timers.unschedule(timer);
      const value = typeof probability === 'number' && Number.isFinite(probability) ? probability : null;
      // Fenced against a stale answer: the candidate resumed, a newer vad end arrived, or the fast path already began.
      const stale = call.speaking || call.lastVadEndMs !== atMs || named.spec === null || call.current !== null;
      // The line ended after the question was asked: still the engine's own audio, so the finish is sure.
      if (!stale && injectEnds(atMs)) { call.injectTurn = true; return; }
      const held = value !== null && value < th.smartTurnHoldBelow && !stale;
      // An unsure finish: looked at as usual (a listen costs nothing yet) but committed later, so a thinking pause
      // after a complete sentence has more room before the interviewer speaks.
      const unsure = value !== null && !held && !stale && value < th.smartTurnSureAbove;
      emit({ type: 'turn-model', probability: value, held, ...(unsure ? { unsure: true } : {}) });
      const since = call.timers.msSince(atMs);
      if (unsure) { call.timers.arm('commit', th.unsureCommitMs - since, onCommitDue); return; }
      if (!held) return;
      call.audioHint = true;
      call.timers.arm('spec', th.holdSpeculateMs - since, onSpeculate);
      call.timers.arm('commit', th.holdCommitMs - since, onCommitDue);
    };
    timer = call.timers.schedule(th.smartTurnTimeoutMs, () => settle(null));
    Promise.resolve().then(() => ear.endOfTurn(atMs)).then(settle, () => settle(null));
  }

  function beginSpoken() {
    if (!call.words.candidateText()) { call.silence.armSilence(); return false; }
    startSpokenTurn(false, 0);
    return true;
  }

  function onSpeculate() {
    if (call.paused || call.phase !== 'listening' || call.current || call.injecting) return;
    // A voice line just heard whole: the recogniser's final for its last words comes a moment after the line ends (0.6 to
    // 1 s in call-mwqscir3). A look started before it was built on the cut-short text and thrown away when the final
    // came, which added a second or two of dead air. The look waits for that final, a little while at most.
    const sinceLine = call.injectFinishedAt === null ? null : call.timers.now() - call.injectFinishedAt;
    if (sinceLine !== null && sinceLine < th.injectFinalWaitMs && !call.words.lineHeardToItsEnd()) {
      call.timers.arm('spec', Math.min(INJECT_FINAL_POLL_MS, th.injectFinalWaitMs - sinceLine), onSpeculate);
      return;
    }
    beginSpoken();
  }

  function onCommitDue() {
    // A pause pressed after a verdict can still let its follow-up arm a turn end: nothing is answered while paused.
    if (call.paused || call.injecting) return; // injecting: the candidate's own voice is still speaking
    if (call.phase === 'listening' && !call.current && !beginSpoken()) return;
    if (call.current && !call.current.committed) { call.current.commitDue = true; tryCommit(call.current); }
  }

  // ---- helper events --------------------------------------------------------
  function onVad(event) {
    call.timers.noteHelperTime(event.atMs);
    // While the call is paused the candidate's voice starts nothing; the recording still has it.
    // In the wand's quiet pause it is kept, and followed up when that pause ends: a sound alone does not end it.
    if (call.pause.quietVad(event)) return;
    if (call.paused) { if (!event.speaking) call.speaking = false; return; }
    if (event.speaking) {
      call.speaking = true; // a bare sound postpones the check-in but is not an answer: the counters stay
      call.listenedText = null; // the candidate went on: their next pause is a turn end of its own, judged the normal way
      call.audioHint = false; // the candidate resumed: no stale Smart Turn hint
      call.injectTurn = false;
      if (!call.injecting) call.injectFinishedAt = null; // live speech after a line: its end is judged as live speech
      quietRelookUsed = false; // a new quiet stretch gets its own look
      call.quietHint = null;
      call.checkInAt = null;
      call.timers.disarm('quietRelook');
      call.timers.disarm('silence');
      if (call.current && call.current.committed) {
        if (call.cutIn.protects(call.current)) { call.cutIn.sync(); return; } // trailing speech over a cut-in: not an interruption
        if (!call.overlap.heard()) call.overlap.start(event.atMs);
        return;
      }
      if (call.current && call.current.liveLook) {
        // A look at speech that is still going on: the candidate keeping talking is what it is looking at.
        call.timers.disarm('spec');
        call.timers.disarm('commit');
        call.candidateSpoke = true;
        call.looks.armLiveLook();
        return;
      }
      if (call.current && !call.current.typed) {
        call.timers.disarm('spec');
        call.timers.disarm('commit');
        call.candidateSpoke = true;
        call.replyRun.discardPending(true);
        call.looks.armLiveLook();
        return;
      }
      if (!call.current) {
        call.timers.disarm('spec');
        call.timers.disarm('commit');
        call.candidateSpoke = true;
        call.looks.armLiveLook();
      }
      return;
    }
    call.speaking = false;
    if (call.overlap.heard()) call.overlap.end(event.atMs);
    if (call.cutIn.protects(call.current)) call.cutIn.sync(); // the trailing speech stopped: never a turn end while the cut-in plays
    // The candidate stopped: the whole answer goes the normal way. A look the watcher asked for is kept through a breath
    // (a cut-in waiting for it goes out now) and dropped only if the pause lasts to the speculation point.
    if (call.current?.liveLook && call.current.watched && !call.current.committed) call.looks.holdLookThroughBreath();
    else call.looks.dropLiveLook();
    if (call.phase === 'listening' && !call.current && call.candidateSpoke) scheduleTurnEnd(event.atMs);
    else if (call.phase === 'listening') call.silence.armSilence();
    call.looks.breath();
  }

  function onTranscript(event) {
    if (!call.pause.takeWords(event)) return;
    call.words.store(event);
    emit({ type: 'caption', speaker: 'candidate', text: String(event.text ?? ''), final: !!event.final });
    if (String(event.text ?? '').trim()) call.silence.resetSilence(); // the candidate actually said something
    if (call.cutIn.protects(call.current)) call.cutIn.sync();
    else if (call.candidateSpoke && call.speaking) call.looks.armLiveLook();
    // A cut-in waiting for the end of the sentence on live speech: a final that ends one is that moment. Speech without a
    // pause is not settled for a long time, so a sentence that is over with the next one begun counts as well.
    if (call.current && !call.current.committed && call.current.sentenceHeld && !call.current.sentenceGaveUp
      && (event.final ? endsSentence(event.text) : sentencesOver(call.words.candidateText()) > call.current.heldSentences)) {
      call.current.sentenceDone = true;
      tryCommit(call.current);
    }
    call.overlap.onWords();
    if (event.final) relookIfRevised();
  }

  function helperEvent(event) {
    if (call.phase === 'ended' || !event || typeof event !== 'object') return;
    if (event.type === 'error') return end('audio-error', event.code);
    if (call.phase === 'connecting') { call.timers.noteHelperTime(event.atMs); return; }
    switch (event.type) {
      case 'vad': return onVad(event);
      case 'transcript': return onTranscript(event);
      case 'playback': return call.playback.onPlayback(event);
      case 'inject': return call.injectedVoice.onInject(event);
      case 'level': call.timers.noteHelperTime(event.atMs); return;
      default: return;
    }
  }

  // ---- end of call ----------------------------------------------------------
  /**
   * What the candidate had said when the call ended, and no reply had taken yet, is part of the conversation: without it
   * a call hung up right after an answer has no answer (call-my33fyxq, 2026-12-25). Words over a reply on air are not:
   * the turn they would belong to has not begun.
   */
  function keepUnansweredWords() {
    if (call.current?.committed || call.cancelling || !transcript.some(entry => entry.speaker === 'interviewer')) return;
    if (call.current?.typed) { for (const entry of call.current.candidates) addEntry({ ...entry }); return; }
    for (const entry of call.words.spokenEntries()) addEntry(entry);
  }

  function end(reason, code, extra = {}) {
    if (call.phase === 'ended') return;
    answeredAtEnd = answeredNow(); // while it is still known which words the reply on air has counted
    // An interviewer who ends the call does it with a reply that has taken them, unless they gave up on a silent line.
    if (reason !== 'interviewer' || extra.cause === 'silence') keepUnansweredWords();
    const reply = call.current;
    call.current = null;
    if (reply) {
      const played = reply.committed && !reply.done;
      call.replyRun.abortReply(reply);
      if (played) attempt(() => audio.cancel(reply.utteranceId));
    }
    if (call.cancelling) { call.replyRun.abortReply(call.cancelling); call.cancelling = null; }
    call.injectedVoice.hangUp();
    call.phase = 'ended';
    call.timers.clearTimers();
    for (const name of Object.keys(named)) named[name] = null;
    call.looks.hangUp();
    call.cutIn.hangUp();
    call.overlap.hangUp();
    emit({ type: 'phase', phase: call.phase });
    emit(code === undefined ? { type: 'ended', reason, ...extra } : { type: 'ended', reason, code, ...extra });
  }

  // The functions here that the parts call back into.
  Object.assign(call, { emit, armOwedQuietRelook, notePadSeeded, markTurnConsumed, onVad, onSpeculate, onCommitDue, armTurnEnd, addEntry, setPhase, timedEntry, setEntryEnd, discardSilent, tryCommit, noteAsked, noteWait, scheduleTurnEnd, end });
  call.timers = createTimers(call);
  call.panel = createPanel(call);
  call.controls = createControls(call);
  call.voiceOut = createVoiceOut(call);
  call.replyRun = createReplyRun(call);
  call.playback = createPlayback(call);
  call.chat = createChat(call);
  call.silence = createSilence(call);
  call.pad = createPad(call);
  call.cutIn = createCutIn(call);
  call.looks = createLiveLooks(call);
  call.pause = createPause(call);
  call.injectedVoice = createInjectedVoice(call);
  call.overlap = createOverlap(call);
  call.words = createWords(call);

  return {
    start() {
      if (call.phase !== 'connecting') return;
      call.startedAt = call.timers.now();
      call.replyRun.beginTurn({ greeting: true, immediate: true });
    },
    helperEvent,
    typed: call.chat.typed,
    /** Whether a generated line sent during a pause is made and held for the resume (typed accepts it then). */
    canHoldVoice: () => call.injectedVoice.injectMode(),
    typing: call.chat.typing,
    setPaused: call.pause.setPaused,
    wand: call.pause.wand,
    setMuted: call.pause.setMuted,
    setPadText: call.pad.setPadText,
    seedPadText: call.pad.seedPadText,
    participantJoined: call.panel.participantJoined,
    hangUp() { end('candidate'); },
    // `pending`: what the candidate has said that no reply has taken yet, so it is in no entry.
    state: () => ({ phase: call.phase, transcript: transcript.map(entry => ({ ...entry })), pending: call.phase === 'ended' || call.current?.committed ? '' : call.words.asHeard(call.words.candidateText()), elapsedMs: call.timers.elapsed(), paused: call.paused, pausedMs: call.timers.currentPauseMs(), askedQuestions: [...askedQuestions], askedTexts: askedTextsNow(), answeredQuestions: answeredNow(),
      screen: call.screenShown ? { ...call.screenShown } : null, pad: { ...call.padState } }),
  };
}
