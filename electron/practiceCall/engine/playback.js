/** A reply on air: the helper's playback events, finishing, stalling, and stopping it at a word boundary. */
import { heardFor, stripAudioTags, unheardFor } from './spokenText.js';
import { CANCEL_WAIT_MS, FINISH_SLACK_MS, attempt } from './shared.js';

// The hands finish the word they are on after an interviewer takes the floor (the yield time, then a moment more); those
// last keys still belong to the halted work, so they do not count as going back to it.
const PAD_HALT_GRACE_MS = 2000;

export function createPlayback(call) {
  const { audio, transcript, named } = call;

  function sendEnd(reply) {
    reply.endSent = true;
    attempt(() => audio.endUtterance(reply.utteranceId));
    armFinishWatch(reply);
  }

  /** After endUtterance, `finished` must arrive within the remaining audio plus a slack. */
  function armFinishWatch(reply) {
    call.timers.unschedule(reply.finishTimer);
    reply.finishTimer = null;
    if (call.current !== reply || !reply.endSent || !reply.playbackStarted) return;
    reply.finishTimer = call.timers.schedule(call.voiceOut.remainingMs(reply) + FINISH_SLACK_MS, () => playbackStalled(reply));
  }

  function playbackStalled(reply) {
    if (call.current !== reply) return;
    call.emit({ type: 'error', code: 'playback-stalled' });
    attempt(() => audio.cancel(reply.utteranceId));
    reply.endCall = false;
    finishInterrupted(reply, reply.positionMs, null);
  }

  /** The reply's text, and its entry, cut to the words heard by positionMs. */
  function trimEntryToHeard(reply, positionMs) {
    reply.heardText = stripAudioTags(heardFor(reply, positionMs));
    if (!reply.entry) return;
    Object.assign(reply.entry, { text: reply.heardText, interrupted: true, heardText: reply.heardText });
    call.panel.applyEntrySegments(reply, call.panel.heardSegments(reply, positionMs));
  }

  /** The reply ended early with the heard part only and no candidate turn behind it. */
  function finishInterrupted(reply, positionMs, atMs) {
    call.controls.deliverDueControls(reply, positionMs);
    trimEntryToHeard(reply, positionMs);
    if (reply.entry && !reply.heardText) { removeEntry(reply.entry); reply.entry = null; }
    call.pendingInterruption = { reply };
    call.emit({ type: 'interrupted', heardText: reply.heardText });
    const parts = reply.parts;
    reply.parts = reply.heardText ? [reply.heardText] : [];
    finishReply(reply, atMs);
    reply.parts = parts;
  }

  function removeEntry(entry) {
    const index = transcript.indexOf(entry);
    if (index >= 0) transcript.splice(index, 1);
  }

  /** The reply is over (played to the end, or had nothing to play). */
  function finishReply(reply, atMs) {
    if (call.current !== reply) return;
    call.current = null;
    reply.done = true;
    call.replyRun.abortReply(reply);
    if (reply.entry) {
      call.setEntryEnd(reply, reply.playbackStarted ? (atMs ?? call.timers.helperTimelineMs()) : reply.entry.startMs);
      call.panel.refreshEntry(reply);
      call.emit(call.panel.captionEvent(reply, true));
      call.panel.settleFloor(reply);
    }
    if (atMs !== null && atMs !== undefined) {
      call.timers.noteHelperTime(atMs);
      const over = call.overlap.heard();
      call.turnStartMs = call.words.injectedTurnFloor(over?.speaking ? over.startMs : Math.max(call.turnStartMs, atMs));
    }
    if (call.overlap.heard()) {
      if (call.overlap.heard().speaking) call.candidateSpoke = true;
      call.overlap.release();
    }
    const answering = call.cutIn.over(reply);
    if (reply.endCall) return call.end('interviewer');
    call.setPhase('listening');
    // The candidate began answering the cut-in before it ended: their words are a new answer, ended the usual way.
    if (answering === 'ended' && !call.current && !call.pendingTyped.length) { call.scheduleTurnEnd(call.lastVadEndMs); return; }
    // A candidate line held back while they gave way to this reply is spoken now.
    if (call.injectQueue.length && !call.injecting && !call.current) { call.injectedVoice.startInject(); return; }
    // A typed message queued behind this reply is answered now: the stop that would have started it is gone.
    if (call.pendingTyped.length && !call.current) { call.chat.beginTyped(); return; }
    // The lead handed the floor to a colleague who has not joined; one chain only, so it cannot loop on itself.
    if (!reply.handover && startAbsentHandover()) return;
    call.silence.armSilence();
  }

  /** The lead is told right away (when the candidate has not started to speak or type) that nothing was said for the absent colleague. */
  function startAbsentHandover() {
    if (call.phase === 'ended' || call.current || call.injecting || call.injectQueue.length || call.paused || call.speaking || call.typingNow || named.spec || named.commit || call.pendingTyped.length) return false;
    if (!call.panel.handoverNames().length && !call.panel.unknownSpeakerOwed()) { call.panel.clearAbsent(); return false; }
    call.replyRun.beginTurn({ immediate: true, handover: true });
    return true;
  }

  function emitTiming(reply, atMs) {
    const playbackStartedAt = call.timers.toClock(atMs) ?? call.timers.now();
    const { lastWordAt } = reply.spec;
    call.emit({
      type: 'timing', ...(reply.respeculated ? { respeculated: reply.respeculated } : {}),
      voiceCharsSent: reply.voiceCharsSent,
      lastWordAt, speculatedAt: reply.spec.at,
      openerFirstDeltaMs: reply.spec.openerFirstDeltaMs, mainFirstSentenceMs: reply.spec.mainFirstSentenceMs,
      firstAudioAt: reply.spec.firstAudioAt, playbackStartedAt,
      lastWordToFirstSoundMs: lastWordAt === null || lastWordAt === undefined ? null : playbackStartedAt - lastWordAt,
    });
  }

  // ---- stopping playback ---------------------------------------------------
  function stopPlayback(reply, afterCancel = null) {
    if (call.current !== reply) return;
    call.current = null;
    call.overlap.release();
    call.cancelling = reply;
    // Follow-ups queued for the word-boundary stop belong to whichever stop actually happens.
    const followUps = [afterCancel, ...reply.boundaryAfter].filter(Boolean);
    reply.boundaryAfter = [];
    reply.afterCancel = followUps.length ? () => followUps.forEach(fn => fn()) : null;
    call.replyRun.abortReply(reply);
    attempt(() => audio.cancel(reply.utteranceId));
    trimEntryToHeard(reply, reply.positionMs);
    if (reply.entry) {
      // Nobody who was not heard takes the floor.
      if (reply.heardText) call.panel.settleFloor(reply);
      call.setEntryEnd(reply, reply.playbackStarted ? call.timers.helperTimelineMs() : reply.entry.startMs);
    }
    call.pendingInterruption = { reply };
    reply.cancelWait = call.timers.schedule(CANCEL_WAIT_MS, () => resolveCancel(reply, null));
    call.setPhase('listening');
  }

  function resolveCancel(reply, positionMs) {
    if (call.cancelling !== reply) return;
    call.cancelling = null;
    call.timers.unschedule(reply.cancelWait);
    if (positionMs === Infinity) {
      // The helper finished the whole utterance before the cancel landed: it was fully heard, not interrupted.
      reply.heardText = stripAudioTags(reply.parts.join(' '));
      call.controls.deliverRemaining(reply);
      if (reply.entry) {
        reply.entry.text = reply.heardText;
        delete reply.entry.interrupted;
        delete reply.entry.heardText;
        call.panel.applyEntrySegments(reply, call.panel.partSegments(reply));
        call.panel.settleFloor(reply);
      }
      if (call.pendingInterruption?.reply === reply) call.pendingInterruption = null;
    } else {
      if (positionMs !== null && positionMs !== undefined) {
        // The final heard position can be a little past the last position event: controls inside the heard text still count.
        call.controls.deliverDueControls(reply, positionMs);
        if (reply.playbackStarted && reply.entry && Number.isFinite(positionMs)) call.setEntryEnd(reply, reply.entry.startMs + positionMs);
        trimEntryToHeard(reply, positionMs);
      }
      if (reply.entry) {
        if (reply.heardText) call.panel.settleFloor(reply);
        else { removeEntry(reply.entry); reply.entry = null; }
      }
      forgetUnheardWait(reply);
      call.emit({ type: 'interrupted', heardText: reply.heardText });
    }
    const next = reply.afterCancel;
    reply.afterCancel = null;
    if (next) next();
  }

  /**
   * The <wait> is written last and is meant for after the whole reply. Cut off before its end, the interviewer never
   * gave the candidate what the wait was for, so it no longer sets the silence: in call-mx3sy1k6-oqnls6 a 120 s wait
   * for "have a read" outlived the cut before those words.
   */
  function forgetUnheardWait(reply) {
    if (reply.wait === null || reply.checkIn || !unheardFor(reply)) return;
    call.patienceS = null;
    call.floorOpen = false;
  }

  function onPlayback(event) {
    const reply = [call.current, call.cancelling].find(item => item && item.utteranceId === event.utteranceId);
    if (!reply) return;
    call.timers.noteHelperTime(event.atMs);
    if (event.state === 'position') {
      reply.positionMs = event.positionMs;
      reply.positionAt = call.timers.now();
      armFinishWatch(reply);
      call.panel.showSpeaker(reply);
      call.panel.showOverlays(reply, reply.positionMs);
      if (reply === call.current) call.controls.deliverDueControls(reply, reply.positionMs);
      return;
    }
    if (event.state === 'paused' || event.state === 'resumed') {
      // Helper playback states: keep the position the helper reports (heard text uses it when paused).
      if (Number.isFinite(event.positionMs)) reply.positionMs = event.positionMs;
      reply.positionAt = call.timers.now();
      return;
    }
    if (event.state === 'started') {
      if (reply === call.current && !reply.playbackStarted) {
        reply.playbackStarted = true;
        call.cutIn.onAir(reply);
        if (reply.entry && Number.isFinite(event.atMs)) {
          reply.entry.startMs = Math.round(event.atMs);
          reply.entry.endMs = reply.entry.startMs;
        }
        reply.positionAt = call.timers.now();
        call.timers.unschedule(reply.startTimer);
        reply.startTimer = null;
        armFinishWatch(reply);
        call.setPhase('playing');
        emitTiming(reply, event.atMs);
        call.panel.showSpeaker(reply);
        call.controls.deliverDueControls(reply, reply.positionMs);
        // An interviewer has the floor: the candidate gives way like a person, after a reaction time. A voice line
        // stops at a word boundary (yieldInjected); the window's wand typing in the pad stops the same way.
        const yieldMs = call.injectedVoice.yieldDelayMs();
        if (call.pad.padTypingNow()) { call.padHaltText = call.padText; call.padHaltReplies = 0; call.padHaltUntil = call.timers.now() + yieldMs + PAD_HALT_GRACE_MS; } else if (call.padHaltText !== null) call.padHaltReplies += 1;
        call.emit({ type: 'floor', speakerId: reply.writer ?? null, yieldMs: Math.round(yieldMs) });
        call.injectedVoice.yieldInjected(yieldMs);
      }
      return;
    }
    if (reply === call.cancelling) {
      resolveCancel(reply, event.state === 'finished' ? Infinity : event.positionMs);
      return;
    }
    if (event.state === 'finished') {
      if (reply === call.current) { call.panel.showOverlays(reply, Infinity); call.controls.deliverRemaining(reply); }
      return finishReply(reply, event.atMs);
    }
    if (event.state === 'cancelled') {
      // Not requested by the engine (for example helper backpressure, which reports no position): trim to what was
      // heard, by the last position known.
      finishInterrupted(reply, Number.isFinite(event.positionMs) ? event.positionMs : reply.positionMs, event.atMs);
    }
  }

  function boundaryDelay(reply) {
    if (reply.audioPaused) return 0; // nothing is being spoken
    // Estimate the live position from the last position event, capped at the utterance length.
    const lastEnd = reply.words.reduce((max, item) => Math.max(max, item.endMs), 0);
    const estimate = call.voiceOut.livePosition(reply);
    const position = reply.words.length ? Math.min(estimate, lastEnd) : estimate;
    return atBoundary(reply, position) ? 0 : (reply.words.find(item => item.endMs > position)?.endMs ?? position) - position;
  }

  /** Playback sits in a stretch with no word being spoken (the share silence), so a stop can happen at once. */
  function atBoundary(reply, position) {
    const next = reply.words.find(item => item.endMs > position);
    if (!next) return true;
    // Before the first word nothing is mid-speech either, but only a word already heard marks a silence between speech.
    return reply.words.some(item => item.endMs <= position) && next.startMs - position > 200;
  }

  function boundaryCancel(reply, onStop, afterCancel = null) {
    // Follow-ups wait on the reply, not on this timer: whichever stop happens first runs them.
    if (afterCancel) reply.boundaryAfter.push(afterCancel);
    if (reply.cancelTimer !== null) return; // a stop is already waiting for the word boundary
    const go = () => {
      reply.cancelTimer = null;
      if (call.current !== reply) return;
      onStop?.();
      stopPlayback(reply);
    };
    reply.cancelTimer = afterWordBoundary(reply, go);
  }

  /**
   * Run `fn` once the utterance reaches the end of the word being spoken (at once between words). Shared by every
   * voice that is cut off: the interviewer's when the candidate cuts in, the candidate's when an interviewer does.
   * Returns the timer, or null when `fn` already ran.
   */
  function afterWordBoundary(utterance, fn) {
    const delay = boundaryDelay(utterance);
    if (delay <= 0) { fn(); return null; }
    return call.timers.schedule(delay, fn);
  }

  return { sendEnd, armFinishWatch, playbackStalled, finishReply, stopPlayback, onPlayback, boundaryDelay, boundaryCancel, afterWordBoundary };
}
