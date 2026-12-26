/** A reply from the look to the voice: its state, the opener and main sessions, session restarts, and dropping it. */
import { SCREEN_CONTENT_MAX, SCREEN_TITLE_MAX, createReplyStreamParser } from '../../interviewPracticeCallPrompt.js';
import { repeatsRecentReaction, withoutSpeakerLabel } from './backchannel.js';
import { preparedQuestion, resolvePrepared } from './preparedScreens.js';
import { nonSpace, spokenChars, stripAudioTags, tokens, unheardFor } from './spokenText.js';
import { clamp, isCancel, attempt, connectedMarker } from './shared.js';

// A written pause (<pause s="4"/>) is silence the lead chose: kept within what a call can plausibly hold.
const PAUSE_MIN_MS = 300;
const PAUSE_MAX_MS = 15000;
const RECENT_REACTIONS = 4; // spoken quick reactions kept for the opener message

export function createReplyRun(call) {
  const { restartSession, audio, voice, ear, newId, formatTurn, createParser, prepared, callback, th, live, transcript, askedQuestions, speakers, leadId } = call;
  let mainRestart = null;
  let recentReactions = []; // the last spoken quick reactions { speaker, text }, so the next one is not the same words again

  // ---- replies -------------------------------------------------------------
  function abortReply(reply) {
    call.timers.unschedule(reply.cancelTimer);
    reply.cancelTimer = null;
    call.timers.unschedule(reply.startTimer);
    reply.startTimer = null;
    call.timers.unschedule(reply.finishTimer);
    reply.finishTimer = null;
    call.timers.unschedule(reply.gateTimer);
    reply.gateTimer = null;
    call.timers.unschedule(reply.openerTimer);
    reply.openerTimer = null;
    call.timers.unschedule(reply.holdTimer);
    reply.holdTimer = null;
    call.timers.unschedule(reply.sentenceTimer);
    reply.sentenceTimer = null;
    call.voiceOut.cancelJoinFlush(reply);
    reply.voiceQueue = [];
    reply.buffered = [];
    attempt(() => reply.ctl.opener.abort());
    attempt(() => reply.ctl.main.abort());
    attempt(() => reply.ctl.voice.abort());
    attempt(() => reply.stream?.cancel());
  }

  function emitDiscarded(reply, reason) {
    call.emit({ type: 'discarded', voiceCharsSent: reply.voiceCharsSent, reason });
  }

  /** The reply had written something to speak (parsed text, or voice characters already sent), not only tags or nothing. */
  function producedWords(reply) {
    return reply.voiceCharsSent > 0 || reply.parts.some(part => stripAudioTags(part)) || reply.controls.length > 0 || reply.endCall; // a screen or pad change that never went up is lost too
  }

  function discardPending(markNotSpoken, reason = 'resumed') {
    const reply = call.current;
    call.current = null;
    if (reply) { abortReply(reply); emitDiscarded(reply, reason); }
    // Only a reply that had words to speak is a lost reply: a silent look (pad progress) or a bare <listen/> is not.
    if (markNotSpoken && reply && producedWords(reply)) call.notSpoken = true;
    call.setPhase('listening');
  }

  async function restart(kind, pending = []) {
    call.emit({ type: 'session-restart', kind });
    try {
      // `pending` are entries of the turn being answered that are not in the transcript yet.
      const lines = [...transcript, ...pending].map(call.panel.lineOf);
      if (kind === 'main') {
        // A new main session knows only what the history says: what it is showing and that the pad is open.
        if (call.screenShown) lines.push(`[Your shared screen is showing "${call.screenShown.title}":\n${call.screenShown.content}\n]`);
        if (call.padState.open) lines.push('[The coding pad is open.]');
        call.padSent = null; // the pad text goes out again with the next turn
      }
      const history = lines.join('\n');
      const next = await restartSession(kind, { transcriptText: history });
      if (call.phase === 'ended') { attempt(() => next?.close?.()); return false; }
      live[kind] = next; // always adopt: only the resend is fenced by the caller
      return true;
    } catch {
      return false;
    }
  }

  function createReply({ immediate, greeting, typed, candidates, lastWordAt, respeculated, specTokens, handover = false }) {
    return {
      handover, absent: [], unknown: false, dropping: false, voiceFailed: false,
      utteranceId: newId(), greeting, typed, candidates, respeculated, specTokens,
      mainSentences: [], positionAt: null, startTimer: null, finishTimer: null, audioBytes: 0,
      commitDue: immediate, committed: false, done: false, silent: false, gotAudio: false,
      buffered: [], words: [], parts: [], chats: [], controls: [], deliveredControls: 0, padSnapshot: null, pictures: [], endCall: false,
      voiceDone: false, finishCalled: false, endSent: false,
      gateOpen: immediate, gateTimer: null, voiceQueue: [], voiceCharsSent: 0, finishDeferred: false,
      mainDone: false, mainListen: false, mainPass: false,
      openerSettled: greeting, noteSettled: true, mainStarted: false, voiceNote: '', ackText: '', openerTimer: null,
      ctl: { opener: new AbortController(), main: new AbortController(), voice: new AbortController() },
      stream: null, sampleRate: null, entry: null, heardText: undefined,
      wait: null, heldPause: null, textSinceGap: false, unknownScreens: [], heldTurn: false, checkIn: false, padProgress: false, segChars: 0, parserChars: 0, parserSeg: 0, namedAt: {}, heldOvers: [], gapParserChars: 0, heldTag: '', openerChars: 0, openerInSegment: false, joinFlushTimer: null, joinFlushAtGate: false, joinPauseMs: 0, overlayCaptions: [], overlayStarts: [], overlaysShown: 0,
      asked: [], writer: null, tagged: null, taggedCutIn: false, partSpeakers: [], speakerStarts: [], shownSpeaker: null,
      positionMs: 0, playbackStarted: false, audioPaused: false, shownInOrder: null, cancelTimer: null, boundaryAfter: [], cancelWait: null, afterCancel: null,
      used: { acks: 0, interruption: null, notSpoken: false },
      spec: { at: call.timers.now(), lastWordAt, openerFirstDeltaMs: null, mainFirstSentenceMs: null, firstAudioAt: null },
    };
  }

  function beginTurn({
    greeting = false, typed = false, candidates = [], text = '', channel, silenceMs = null, padProgress = null, immediate = false, carryOn = false,
    lastWordAt = null, respeculated = 0, specTokens = null, pausedAck = null, spokenText = '', handover = false, lastCall = false, liveLook = false, mostRecent = '', cutInBy = null, watched = false,
  }) {
    call.listenedText = null; // any new look supersedes the one that listened
    call.timers.disarm('spec');
    call.timers.disarm('silence');
    call.timers.disarm('quietRelook');
    const quiet = call.quietHint;
    call.quietHint = null;
    call.checkInAt = null; // any turn supersedes an earlier check-in; the check-in turn itself has already used it
    if (immediate) call.timers.disarm('commit');
    if (call.current) { const old = call.current; call.current = null; abortReply(old); } // never leave an orphan reply
    const reply = createReply({ immediate, greeting, typed, candidates, lastWordAt, respeculated, specTokens, handover });
    reply.quietLook = quiet !== null && !greeting; // the look a quiet stretch after an unfinished verdict asked for
    reply.heldTurn = call.audioHint && !greeting; // the ear heard unfinished audio: a listen then means "still mid-thought"
    reply.checkIn = silenceMs !== null && silenceMs !== undefined;
    reply.carryOn = reply.checkIn && carryOn === true;
    reply.padProgress = padProgress !== null && padProgress !== undefined;
    reply.liveLook = liveLook; // the look is at speech from the microphone, which is still going on
    // A look the watcher asked for: how many words the answer had when it began (the stale guard), and the hold at the next breath.
    reply.watched = watched;
    reply.snapshotWords = tokens(text).length;
    reply.judgedWords = reply.snapshotWords; // what the watcher judged (startWatchedLook sets it when that was earlier than this look)
    reply.judgedEndsSentence = false;
    reply.cutInInfo = cutInBy ? { who: cutInBy.id ?? null, reason: cutInBy.reason ?? null, when: cutInBy.when === 'sentence-end' ? 'sentence-end' : 'now' } : null;
    reply.holdAt = null;
    reply.holdTimer = null;
    reply.sentenceHeld = false;
    reply.sentenceTimer = null;
    reply.sentenceDone = false;
    reply.sentenceGaveUp = false;
    reply.breathHeld = false;
    call.current = reply;
    call.setPhase('speculating');
    reply.used = { acks: call.pendingAcks.length, interruption: call.pendingInterruption, notSpoken: call.notSpoken, cutOff: call.cutOffNote, ...call.panel.noteCounts(greeting), unknownScreens: greeting ? [] : call.controls.unknownScreensOwed() };
    // The connect message carries no markers: names stay queued for the first real turn.
    const joined = greeting ? [] : call.panel.joinedNotes();
    const prefix = call.cutOffNote ?? '';
    reply.mainPrefix = prefix;
    const heldTurn = call.audioHint && !greeting; // Smart Turn hold: the voice gate is re-armed with the held schedule below
    const hint = heldTurn ? '[audio: sounds unfinished]' : null;
    call.audioHint = false;
    const presence = call.panel.presenceNow();
    const absentHandover = greeting ? [] : call.panel.handoverNames();
    const unknownSpeaker = !greeting && call.panel.unknownSpeakerOwed();
    const unknownScreen = greeting ? [] : call.controls.unknownScreensOwed();
    if (greeting) reply.messages = { main: `${prefix}[elapsed 00:00] ${connectedMarker(callback)}${presence ? ` ${call.panel.presenceNote(presence)}` : ''}` };
    else {
      const base = {
        elapsedMs: call.timers.elapsed(), candidateText: call.words.asHeard(text), channel, silenceMs, acknowledgements: call.pendingAcks.slice(),
        interruption: call.pendingInterruption ? { heardText: call.pendingInterruption.reply.heardText ?? '', unheardText: unheardFor(call.pendingInterruption.reply) } : null,
        notSpoken: call.notSpoken, typing: call.typingNow, spokenText, ...(liveLook ? { stillSpeaking: true, ...(mostRecent ? { mostRecent } : {}), ...(cutInBy ? { cutInBy } : {}) } : {}), ...(reply.checkIn && !reply.carryOn ? { silenceCheck: call.silencePrompts, ...(lastCall ? { lastCall: true } : {}) } : {}), ...(reply.carryOn ? { carryOn: true } : {}), ...(reply.padProgress ? { padProgress } : {}), ...(joined.length ? { joined } : {}),
        ...(presence ? { presence } : {}), ...(absentHandover.length ? { absentHandover } : {}), ...(unknownSpeaker ? { unknownSpeaker: true } : {}), ...(unknownScreen.length ? { unknownScreen } : {}),
        ...(call.padText !== call.padSent ? { padText: call.padText } : {}),
        ...(quiet !== null && !greeting ? { quietMs: quiet } : {}),
        // Still typing as this line ends, or work left unfinished when an interviewer spoke over the typing: both are
        // what an interviewer watching the pad would see. Pad progress looks carry their own note.
        ...(!reply.padProgress && call.pad.padTypingNow() ? { padTyping: true } : {}),
        ...(!reply.padProgress && !call.pad.padTypingNow() && call.pad.padHalted() ? { padHalted: true } : {}),
      };
      reply.pictures = call.pendingImages.slice();
      if (reply.pictures.length) base.pictures = reply.pictures.length;
      for (const image of reply.pictures) image.owesTurn = false; // one reply is made for it, never a loop of them
      reply.padSnapshot = call.padText;
      reply.padCarried = call.padText !== call.padSent && pausedAck === null;
      reply.turnBase = base;
      reply.rawCandidateText = text; // what a later look compares with (recognised words, as candidateText gives them)
      // A silence prompt or pad progress answers nothing the candidate said, so there is nothing to acknowledge first.
      // Nor does a cut-in: the interviewer is taking the floor, not reacting to a finished answer.
      // Nor a line said while the candidate is still typing: a reaction is the interviewer taking the floor, and the
      // candidate stops typing to listen. Whether to speak into their work at all is the main reply's call.
      const withOpener = !reply.checkIn && !reply.padProgress && !handover && !liveLook && !base.padTyping && !(base.pictures && !text);
      reply.pausedAck = pausedAck;
      reply.messages = {
        // The short opening reaction never needs the pad's code or the unheard rest of a cut-off reply, so only the main message carries them.
        ...(withOpener ? { opener: formatTurn({ ...base, ...(base.interruption ? { interruption: { heardText: base.interruption.heardText } } : {}), padText: undefined, pictures: 0, unknownScreen: undefined, lastSpoken: call.panel.lastSpoken(), audioHint: hint, recentReactions: recentReactions.slice(), ...(speakers && call.panel.floorId() !== leadId && call.panel.castMember(call.panel.floorId()) ? { reactingAs: { name: call.panel.castMember(call.panel.floorId()).name, role: call.panel.castMember(call.panel.floorId()).role } } : {}) }) } : {}),
      };
      if (!withOpener) reply.openerSettled = true;
    }
    if (pausedAck !== null) reply.openerSettled = true;
    // A turn with no speech behind it (typed, or the engine's own prompt) or a look at speech still going on has no tone note.
    reply.noteSettled = typed || greeting || pausedAck !== null || handover || liveLook;
    try {
      reply.stream = voice.open({ utteranceId: reply.utteranceId, signal: reply.ctl.voice.signal, ...(speakers ? { speakerId: call.panel.floorId() } : {}) });
    } catch {
      call.current = null;
      abortReply(reply);
      call.emit({ type: 'error', code: 'voice-open-failed' });
      // A pad look is still due after a failure, so armSilence would begin it again at once, and again: let this one go.
      if (reply.padProgress) call.padDirty = false;
      call.setPhase('listening');
      call.silence.armSilence();
      return reply;
    }
    reply.sampleRate = reply.stream.sampleRate;
    reply.stream.onAudio(buffer => onVoiceAudio(reply, buffer));
    reply.stream.onWords(list => {
      if (call.current !== reply || !Array.isArray(list)) return;
      reply.words.push(...list);
      // Timings that arrive after playback began may be the ones a waiting control needed.
      if (reply.playbackStarted) call.controls.deliverDueControls(reply, reply.positionMs);
    });
    if (speakers) {
      reply.writer = call.panel.floorId();
      reply.openSpeaker = call.panel.floorId();
      // The voice says when a remark spoken over the current speaker starts; playback position decides when it is shown.
      attempt(() => reply.stream.onOverlay?.(info => {
        if (call.current !== reply || !info) return;
        // Each remark's caption is the one written for it: the first not yet reported with the same speaker and text.
        const own = reply.overlayCaptions.find(item => !item.reported && item.speakerId === info.speakerId && item.text === info.text);
        if (own) own.reported = true;
        const item = { speakerId: info.speakerId, text: own?.caption ?? stripAudioTags(String(info.text ?? '')).trim(), offsetMs: Number.isFinite(info.offsetMs) ? info.offsetMs : 0 };
        // Remarks can be reported out of order (a later one may start first): those not shown yet stay in start order.
        let at = reply.overlayStarts.length;
        while (at > reply.overlaysShown && reply.overlayStarts[at - 1].offsetMs > item.offsetMs) at -= 1;
        reply.overlayStarts.splice(at, 0, item);
        call.panel.showOverlays(reply, reply.playbackStarted ? reply.positionMs : -1);
      }));
      // The stream says when each speaker's audio starts in the utterance; playback position decides when it is shown.
      attempt(() => reply.stream.onSpeaker?.(info => {
        if (call.current !== reply || !info || !Number.isFinite(info.startMs)) return;
        reply.speakerStarts.push({ speakerId: info.speakerId, startMs: info.startMs });
        if (reply.playbackStarted) call.panel.showSpeaker(reply);
      }));
    }
    if (!reply.gateOpen) {
      // Spoken turn: hold text back until the candidate has been silent for voiceGateMs (from the vad end, like commit).
      // On a Smart Turn hold the gate is re-armed at max(voiceGateMs, holdSpeculateMs) from the vad end, so a held turn
      // never reaches its held commit with the text still gated (which would commit a reply the voice never spoke).
      const gateMs = heldTurn ? Math.max(th.voiceGateMs, th.holdSpeculateMs) : th.voiceGateMs;
      const since = call.timers.msSince(call.lastVadEndMs);
      reply.gateTimer = call.timers.schedule(gateMs - since, () => { reply.gateTimer = null; call.voiceOut.openGate(reply); });
    }
    // The main message waits for the acknowledgement's words (so the reply never repeats it) and, on a spoken
    // turn, for the ear's note; both are awaited at once.
    if (reply.messages.opener !== undefined) {
      const openerDue = () => {
        reply.openerTimer = null;
        if (call.current !== reply || reply.openerSettled) return;
        // Already being written (call-mwu3jble: aborted 74 ms after its first words, then 4.6 s of silence): one short wait.
        if (!reply.openerGraced && reply.spec.openerFirstDeltaMs !== null && th.openerGraceMs > 0) {
          reply.openerGraced = true;
          reply.openerTimer = call.timers.schedule(th.openerGraceMs, openerDue);
          return;
        }
        attempt(() => reply.ctl.opener.abort());
        finishOpener(reply, 'timeout');
      };
      reply.openerTimer = call.timers.schedule(th.openerDeadlineMs, openerDue);
      runOpener(reply);
    }
    if (!reply.noteSettled) requestVoiceNote(reply);
    else maybeStartMain(reply);
    return reply;
  }

  /** The acknowledgement is known (spoken, dropped, passed, timed out or failed): report it once and release the main reply. */
  function finishOpener(reply, outcome, written = '', words = 0, cutFrom = '') {
    if (reply.openerSettled) return;
    reply.openerSettled = true;
    call.timers.unschedule(reply.openerTimer);
    reply.openerTimer = null;
    if (outcome === 'spoken') reply.ackText = stripAudioTags(written);
    if (outcome === 'spoken' && written) {
      recentReactions.push({ speaker: speakers ? call.panel.castMember(reply.openSpeaker)?.name || 'Interviewer' : 'Interviewer', text: stripAudioTags(written).trim() });
      recentReactions = recentReactions.slice(-RECENT_REACTIONS);
    }
    call.emit({ type: 'opener', text: written, spoken: outcome === 'spoken', words, ms: Math.round(call.timers.now() - reply.spec.at), outcome, ...(cutFrom ? { cutFrom } : {}) });
    if (outcome === 'listen') return;
    maybeStartMain(reply);
    settle(reply);
  }

  /** Start the main session once both the acknowledgement and (spoken turns) the voice note are known. */
  function maybeStartMain(reply) {
    if (call.current !== reply || reply.mainStarted || !reply.openerSettled || !reply.noteSettled) return;
    reply.mainStarted = true;
    // Built now, once, so it can carry the acknowledgement's words and the ear's note (the greeting's is set at the start).
    if (reply.turnBase) {
      reply.messages.main = reply.mainPrefix + formatTurn({
        ...reply.turnBase, pausedAck: reply.pausedAck, ...(reply.voiceNote ? { voiceNote: reply.voiceNote } : {}), ...(reply.ackText ? { acknowledgement: reply.ackText } : {}),
        ...(reply.ackText && speakers && call.panel.castMember(reply.openSpeaker) ? { ackSpeaker: { id: reply.openSpeaker, name: call.panel.castMember(reply.openSpeaker).name } } : {}),
      });
    }
    runMain(reply);
  }

  /** Ask the ear how the candidate sounded; a note decorates the MAIN message only. */
  function requestVoiceNote(reply) {
    if (typeof ear?.voiceNote !== 'function') { reply.noteSettled = true; maybeStartMain(reply); return; }
    const startMs = Number.isFinite(call.turnStartMs) ? call.turnStartMs : 0;
    const endMs = Number.isFinite(call.lastVadEndMs) ? call.lastVadEndMs : startMs;
    awaitNote(reply, Promise.resolve().then(() => ear.voiceNote({ startMs, endMs })), th.voiceNoteTimeoutMs);
  }

  /** The reply's tone note, if `pending` gives one within `waitMs`, else none; then the main session may start. */
  function awaitNote(reply, pending, waitMs) {
    let settled = false;
    let timer = null;
    const settle = note => {
      if (settled) return;
      settled = true;
      call.timers.unschedule(timer);
      if (call.current !== reply) return; // a stale note never reaches a newer turn
      reply.voiceNote = typeof note === 'string' ? note.trim() : '';
      reply.noteSettled = true;
      maybeStartMain(reply);
    };
    timer = call.timers.schedule(waitMs, () => settle(null));
    Promise.resolve(pending).then(settle, () => settle(null));
  }

  /**
   * One session turn with a deadline: a turn that has produced no output by turnTimeoutMs is aborted and rejected
   * (even by a session that ignores the signal), with `state.timedOut` set so the caller can tell it from a cancel.
   */
  function guardedTurn(session, message, parentSignal, onDelta, images = []) {
    const control = new AbortController();
    const state = { timedOut: false };
    let timer = null;
    let over = false;
    let expire = null;
    const stopTimer = () => { call.timers.unschedule(timer); timer = null; };
    // Every streamed delta restarts the deadline, so a turn that stalls mid-stream times out like one that never started.
    const armTimer = () => {
      stopTimer();
      if (!over && expire) timer = call.timers.schedule(th.turnTimeoutMs, () => { state.timedOut = true; expire(); });
    };
    const gone = new Promise((resolve, reject) => {
      const abortNow = () => {
        over = true;
        attempt(() => control.abort());
        reject(Object.assign(new Error('turn aborted'), { name: 'AbortError', code: 'CANCELLED' }));
      };
      if (parentSignal.aborted) { abortNow(); return; }
      parentSignal.addEventListener('abort', abortNow, { once: true });
      expire = abortNow;
      armTimer();
    });
    let run;
    try {
      run = Promise.resolve(session.turn(message, {
        signal: control.signal,
        onDelta: delta => { armTimer(); onDelta?.(delta); },
        ...(images.length ? { images: images.map(({ mediaType, data }) => ({ mediaType, data })) } : {}),
      }));
    } catch (error) { run = Promise.reject(error); }
    return { state, promise: Promise.race([run, gone]).finally(() => { over = true; stopTimer(); }) };
  }

  /** A typed line is finished (a sent message is never "unfinished"), so <listen/> on it counts as <pass/>. */
  function controlFor(reply, control) {
    // A cut-in look sees part of a line still being spoken: letting it go on is listening, never a finished line.
    if (reply.liveLook) return control === 'pass' ? 'listen' : control;
    return reply.typed && control === 'listen' ? 'pass' : control;
  }

  async function runOpener(reply) {
    for (let tries = 0; ; tries += 1) {
      if (call.current !== reply || reply.openerSettled) return;
      let guard = null;
      try {
        guard = guardedTurn(live.opener, reply.messages.opener, reply.ctl.opener.signal,
          () => { if (call.current === reply && reply.spec.openerFirstDeltaMs === null) reply.spec.openerFirstDeltaMs = call.timers.now() - reply.spec.at; });
        const result = await guard.promise;
        if (call.current !== reply || reply.openerSettled) return;
        if (reply.spec.openerFirstDeltaMs === null) reply.spec.openerFirstDeltaMs = call.timers.now() - reply.spec.at;
        const parser = createReplyStreamParser();
        const head = parser.push(withoutSpeakerLabel(String(result?.text ?? ''), speakers));
        const tail = parser.end();
        const control = controlFor(reply, tail.control ?? result?.control);
        if (control === 'listen') {
          finishOpener(reply, 'listen');
          return call.discardSilent(reply, 'listen');
        }
        // A pass from the acknowledgement session only means it makes no sound. Whether the line gets a reply is the
        // main session's decision alone: found live on 2026-11-18, where this session's pass cancelled a real reply.
        const sentences = [...head.sentences, ...tail.sentences].map(item => String(item).trim()).filter(Boolean);
        const written = sentences.join(' ').trim();
        // The acknowledgement chooses its own length and is spoken as written, however long (the owner's call,
        // 2026-11-19: a word cap was arbitrary and untested). A bare delivery tag with no words makes no sound.
        const words = tokens(stripAudioTags(written)).length;
        // A reaction that repeats a recent one is cut at the first sentence that does, so what comes before it is still
        // said. Heard 2026-11-22: "Right. That's followed." was dropped whole for "followed" (said earlier in "Yep,
        // followed."), and the interviewer was silent 3.1 s instead of about 1.7 s while the main reply was written.
        const kept = [];
        for (const sentence of sentences) {
          if (repeatsRecentReaction([...kept, sentence], recentReactions, th.reactionGuard)) break;
          kept.push(sentence);
        }
        const keptText = kept.join(' ').trim();
        const spoken = words >= 1 && tokens(stripAudioTags(keptText)).length >= 1 ? keptText : '';
        if (spoken) {
          call.voiceOut.sendVoice(reply, spoken);
          reply.openerChars = nonSpace(spoken);
          reply.openerSpoken = spokenChars(spoken);
          reply.openerInSegment = true;
          // An acknowledgement is far below what the voice service waits for before it makes a sound.
          // Ask for it now, or it would only be heard once the reply arrives.
          reply.flushAfter = spoken;
          if (reply.gateOpen) attempt(() => reply.stream.flush?.());
        }
        return finishOpener(reply, spoken ? 'spoken' : control === 'pass' ? 'pass' : 'dropped', spoken || written, words, spoken && spoken !== written ? written : '');
      } catch (error) {
        if (call.current !== reply || reply.openerSettled || (isCancel(error) && !guard?.state.timedOut)) return;
        if (tries >= 1) return finishOpener(reply, 'error');
        const restarted = await restart('opener');
        if (call.current !== reply) return;
        if (!restarted) return finishOpener(reply, 'error');
      }
    }
  }

  /** Main failed after it already forwarded output: finish with what was produced, restart for the next turn. */
  function cutOffMain(reply) {
    const forwarded = reply.mainSentences.length ? reply.mainSentences.join(' ') : reply.chats.join(' ');
    call.cutOffNote = `[Your previous reply was cut off by a connection problem after: '${forwarded}'.] `;
    reply.mainDone = true;
    reply.mainListen = false;
    reply.mainPass = false;
    reply.endCall = false;
    mainRestart = restart('main', reply.candidates).then(() => { mainRestart = null; });
    settle(reply);
  }

  async function runMain(reply) {
    if (mainRestart) await mainRestart;
    for (let tries = 0; ; tries += 1) {
      if (call.current !== reply) return;
      const parser = createParser();
      reply.asked = []; // a retried attempt starts clean: tags of a failed attempt never count
      reply.dropping = false;
      reply.absent = [];
      reply.unknown = false;
      reply.unknownScreens = [];
      reply.heldPause = null;
      reply.wait = null;
      let fed = false;
      let guard = null;
      const take = snapshot => {
        const items = snapshot.items ?? snapshot.sentences.map(sentence => ({ sentence }));
        // A parser that places chats among the items gives their exact position; otherwise they sit where the reply has reached.
        if (!items.some(item => item.chat !== undefined)) for (const chat of snapshot.chats) call.panel.addChat(reply, chat);
        for (const item of items) {
          if (item.asked !== undefined) {
            reply.asked.push(item.asked);
            if (Number.isInteger(item.asked) && item.asked >= 0) {
              reply.planNumber = item.asked;
              if (reply.committed) { call.latestPlanNumber = item.asked; call.lastPlanNumber = item.asked; }
            }
            // A tag that arrives once the reply is already being delivered counts at once.
            if (reply.committed) call.noteAsked(reply);
          }
          else if (item.wait !== undefined) {
            reply.wait = Number.isFinite(item.wait) ? item.wait : reply.wait; // the last one counts
            reply.statement = item.statement === true;
            // The tag is written last, so it usually arrives after commit: it still sets the next gap.
            if (reply.committed) call.noteWait(reply);
          }
          else if (item.pause !== undefined) {
            if (!call.panel.absentAt(reply) && Number.isFinite(item.pause) && reply.textSinceGap && reply.heldPause === null) reply.heldPause = Math.round(clamp(item.pause * 1000, PAUSE_MIN_MS, PAUSE_MAX_MS));
          }
          else if (item.over) { if (!call.panel.holdUntilIntroduced(reply, item.over)) call.panel.addOverlay(reply, item.over); }
          else if (item.chat !== undefined) call.panel.addChat(reply, String(item.chat));
          else if (item.speaker) {
            reply.tagged = item.speaker; reply.taggedCutIn = item.cutIn === true;
            reply.parserChars = 0; reply.gapParserChars = 0; reply.parserSeg += 1; // the parser restarts its count at every speaker tag
          }
          else if (item.screen) {
            if (!call.panel.absentAt(reply)) {
              let shown = item.screen;
              if (shown.ref !== undefined) {
                const found = resolvePrepared(prepared, shown.ref);
                if (!found) { call.controls.noteUnknownScreen(reply, String(shown.ref)); continue; }
                shown = { ...found, delaySeconds: shown.delaySeconds };
                // A prepared problem belongs to a plan question, so showing it asks that question even when the reply
                // left out its <asked> tag. Seen 2026-11-22 (call-mwsri09o-h5eah0): a colleague shared the exercise for
                // a topic card with no tag, and the review listed the exercise as never asked.
                const number = preparedQuestion(prepared, item.screen.ref);
                if (number !== null && !reply.asked.includes(number) && !askedQuestions.includes(number)) {
                  reply.asked.push(number);
                  if (!Number.isInteger(reply.planNumber)) reply.planNumber = number;
                  if (reply.committed) { call.latestPlanNumber = number; call.lastPlanNumber = number; call.noteAsked(reply); }
                }
              }
              const control = {
                kind: 'screen', speakerId: call.panel.writerNow(reply),
                title: String(shown.title ?? '').slice(0, SCREEN_TITLE_MAX),
                content: String(shown.content ?? '').slice(0, SCREEN_CONTENT_MAX),
                delaySeconds: typeof shown.delaySeconds === 'number' ? shown.delaySeconds : null,
                ...(shown.visualId ? { visualId: shown.visualId } : {}),
              };
              call.controls.noteScreen(reply, control);
              call.controls.addControl(reply, control);
            }
          }
          else if (item.screenStop) { if (!call.panel.absentAt(reply)) { reply.shownInOrder = false; call.controls.addControl(reply, { kind: 'screen-stop' }); } }
          else if (item.pad) { if (!call.panel.absentAt(reply)) call.controls.addControl(reply, { kind: 'pad', open: item.pad.open === true, lang: String(item.pad.lang ?? '').slice(0, 40), ...(item.pad.fresh === true ? { fresh: true } : {}) }); }
          else {
            const before = reply.parserChars;
            reply.parserChars += nonSpace(item.sentence);
            call.voiceOut.forwardMain(reply, item.sentence);
            if (!reply.dropping) call.panel.noteNames(reply, item.sentence, before);
          }
        }
      };
      try {
        guard = guardedTurn(live.main, reply.messages.main, reply.ctl.main.signal,
          delta => { if (call.current === reply) { fed = true; take(parser.push(delta)); } }, reply.pictures);
        const result = await guard.promise;
        if (call.current !== reply) return;
        if (!fed) take(parser.push(String(result?.text ?? '')));
        const tail = parser.end();
        take(tail);
        reply.heldPause = null; // nothing was spoken after it
        reply.mainDone = true;
        const control = controlFor(reply, tail.control ?? result?.control);
        reply.mainListen = control === 'listen';
        reply.mainPass = control === 'pass';
        reply.endCall = tail.endCall || result?.endCall === true;
        return settle(reply);
      } catch (error) {
        if (call.current !== reply || (isCancel(error) && !guard?.state.timedOut)) return;
        if (reply.mainSentences.length > 0 || reply.chats.length > 0 || reply.controls.length > 0) return cutOffMain(reply);
        if (tries >= 1) { call.end('session-error'); return; }
        const restarted = await restart('main');
        if (call.current !== reply) return;
        if (!restarted) { call.end('session-error'); return; }
      }
    }
  }

  function settle(reply) {
    if (call.current !== reply || !reply.mainDone || !reply.openerSettled || reply.finishCalled) return;
    reply.finishCalled = true;
    // The main reply chose silence for a finished line and the opener's short reaction has not started playing:
    // nothing is spoken (a reaction already playing is committed and simply finishes).
    const silentKind = reply.mainPass ? 'pass' : 'listen';
    if ((reply.mainListen || reply.mainPass) && reply.candidates.length && !reply.committed && (!reply.heldTurn || reply.typed) && reply.mainSentences.length === 0 && reply.chats.length === 0 && reply.controls.length === 0) {
      return call.discardSilent(reply, silentKind);
    }
    if (!reply.parts.length) {
      if (reply.mainListen || reply.mainPass) {
        if (reply.checkIn || (reply.padProgress && reply.wait !== null)) call.noteWait(reply); // a quiet check-in or pad progress still says how long to wait next
        return call.discardSilent(reply, silentKind);
      }
      attempt(() => reply.stream.cancel());
      reply.silent = true;
      reply.voiceDone = true;
      return call.tryCommit(reply);
    }
    if (!reply.gateOpen) { reply.finishDeferred = true; return; } // finish only after the queue was flushed
    callFinish(reply);
  }

  function callFinish(reply) {
    call.voiceOut.cancelJoinFlush(reply); // finishing voices everything sent, so a pending first-sentence flush has nothing left to do
    const done = failed => {
      if (call.current !== reply) return;
      if (!reply.gotAudio) return voiceNotSpoken(reply);
      if (failed) { reply.voiceFailed = true; call.emit({ type: 'error', code: 'voice-failed' }); }
      reply.voiceDone = true;
      afterVoiceDone(reply);
    };
    let pending;
    try { pending = reply.stream.finish(); } catch { pending = undefined; }
    Promise.resolve(pending).then(() => done(false), () => done(true));
  }

  /** The voice produced no audio for a reply with text: it was not spoken (end-call is not honoured). */
  function voiceNotSpoken(reply) {
    if (call.current !== reply) return;
    call.current = null;
    reply.done = true;
    abortReply(reply);
    call.emit({ type: 'error', code: 'voice-failed' });
    call.notSpoken = true;
    call.timers.disarm('commit');
    call.setPhase('listening');
    call.silence.armSilence();
  }

  function afterVoiceDone(reply) {
    if (reply.committed) {
      if (!reply.endSent) call.playback.sendEnd(reply);
      return;
    }
    call.tryCommit(reply);
  }

  function onVoiceAudio(reply, buffer) {
    if (call.current !== reply) return;
    reply.gotAudio = true;
    reply.audioBytes += buffer?.length ?? 0;
    if (reply.spec.firstAudioAt === null) reply.spec.firstAudioAt = call.timers.now();
    if (reply.committed) audio.pushAudio(reply.utteranceId, buffer);
    else { reply.buffered.push(buffer); call.tryCommit(reply); }
  }

  return { abortReply, emitDiscarded, producedWords, discardPending, restart, beginTurn, callFinish };
}
