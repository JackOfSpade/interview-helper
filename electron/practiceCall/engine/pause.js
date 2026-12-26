/** The call standing still: the shortcut's pause, the wand's quiet pause, the muted microphone, and an answer held open across a pause. */
import { heardByMessage, tokens } from './spokenText.js';
import { clamp } from './shared.js';

// After a resume that kept a half-finished answer open: how long the candidate has to take up the sentence again before
// what they said is answered as it stands. A person pressing the key needs a moment to start speaking.
const HELD_ANSWER_RESUME_MS = 4000;

export function createPause(call) {
  const { th, named } = call;
  let muted = false; // the candidate's microphone is muted: their voice, AI lines included, goes out to no one
  // A pause taken mid-answer keeps the answer open (the candidate is looking for words): the helper times it held, so
  // speech that began inside it is never part of the turn, even when its words arrive after the resume.
  let heldAnswer = null; // the pauses of the answer still open, [{ fromMs, toMs }] in helper time (toMs null while paused)
  // The wand's quiet pause (wand()): the same stopped clock while its reply is made, with nothing shown for it.
  let quiet = false; // the pause holding now is the wand's own
  let quietWanted = false; // a reply is being written: the pause begins as soon as the call is only waiting on the candidate
  let quietFromMs = null; // helper time it began: words that begin after it are the candidate answering by themselves
  let quietVadAt = null; // the candidate's live sound since it began: its last start and end
  let quietVadEndMs = null;
  let quietTimer = null;

  /** The words at helper time ms began inside the pause that held the open answer. */
  const inHeldPause = ms => heldAnswer !== null && Number.isFinite(ms) && heldAnswer.some(gap => ms >= gap.fromMs && (gap.toMs === null || ms < gap.toMs));
  const openHeldPause = () => (heldAnswer?.at(-1)?.toMs === null ? heldAnswer.at(-1) : null);

  /**
   * The candidate muted or unmuted. A muted mic carries nothing, so a line in their AI voice gets no special treatment:
   * one playing is cut where it stands (heard up to there, like speech stopped by the mute), one still being made and
   * everything queued behind it are dropped, and nothing new is spoken until they unmute and send it again.
   */
  function setMuted(value) {
    const next = !!value;
    if (next === muted) return;
    muted = next;
    if (muted) endQuiet();
    if (muted && call.phase !== 'ended') {
      if (call.injecting) call.injecting.holding = false; // a line held by a pause is dropped too, never played on the resume
      call.injectedVoice.stopInjection();
      // Typed lines still waiting for a reply to stop are dropped too (with a voice none ever wait here).
      if (call.pendingTyped.length) {
        const queued = call.pendingTyped;
        call.pendingTyped = [];
        call.emit({ type: 'candidate-voice', state: 'cut', heardChars: 0, messages: heardByMessage(queued, '') });
      }
    }
    call.emit({ type: 'muted', muted });
  }

  /** Pause or resume the silence clock. Resuming re-arms the wait from zero; the check-in count is kept. */
  function setPaused(value) {
    const next = !!value;
    if (call.phase === 'ended' || call.phase === 'connecting') return;
    if (next && quiet) {
      // The shortcut during the wand's quiet pause: from here it is an ordinary pause, which only the shortcut ends.
      quiet = false;
      clearQuiet();
      if (call.injecting && !call.injecting.sent && !call.injecting.ending) call.injecting.holding = true;
      dropCandidateActivity();
      call.emit({ type: 'paused', paused: true });
      return;
    }
    if (next === call.paused || quiet) return; // the wand's own pause ends with its reply
    call.paused = next;
    if (call.paused) {
      call.pausedAt = call.timers.now();
      call.timers.disarm('silence');
      call.timers.disarm('padIdle'); // the progress wait stands still too: it starts again from zero on resume
      // Speech during a pause is dropped anyway: a line already playing is cut where it stands. One not heard yet is
      // held instead, with whatever is queued behind it, and plays on the resume.
      if (call.injecting && !call.injecting.sent && !call.injecting.ending) call.injecting.holding = true;
      else call.injectedVoice.stopInjection();
      dropCandidateActivity({ keepAnswer: true });
      call.emit({ type: 'paused', paused: true, ...(openHeldPause() ? { answerKept: true } : {}) });
    } else {
      const heldMs = call.timers.now() - call.pausedAt;
      call.pausedTotalMs += heldMs;
      call.pausedAt = null;
      call.emit({ type: 'paused', paused: false }); // told first: a wand reply still being written starts its own pause below
      const gap = openHeldPause();
      const keptAnswer = gap !== null && !call.current && call.candidateSpoke;
      if (keptAnswer) {
        // The answer goes on from where it stood: its clock skips the held time, and speech from inside it stays out.
        gap.toMs = call.timers.helperTimelineMs();
        call.looks.holdAnswerClock(heldMs);
      } else if (!call.current) {
        // Speech that began during the pause can still deliver words after it: they start before this mark.
        call.markTurnConsumed(); call.candidateSpoke = false; call.looks.clearLiveAnswer();
      }
      call.pad.restartPadWait();
      if (call.injecting?.holding) call.injectedVoice.releaseHeld(call.injecting);
      else if (!call.injecting && call.injectQueue.length) call.injectedVoice.startInject(); // anything sent during the pause that is not playing yet
      else if (keptAnswer) armHeldAnswerEnd();
      else if (!call.injectedVoice.releaseUncommittedReply()) call.silence.armSilence();
    }
  }

  /**
   * Just resumed with the answer still open: the pause is not the end of the turn, nor a silence. The candidate gets
   * HELD_ANSWER_RESUME_MS to take the sentence up again (their speech disarms this, and its own end is then the turn end
   * as usual); if they do not, the answer is replied to as it stands, all of it, from before the pause too.
   */
  function armHeldAnswerEnd() {
    if (call.phase !== 'listening' || call.speaking || call.current) return;
    call.timers.disarm('silence');
    call.timers.arm('spec', Math.max(0, HELD_ANSWER_RESUME_MS - (th.commitMs - th.speculateMs)), call.onSpeculate);
    call.timers.arm('commit', HELD_ANSWER_RESUME_MS, call.onCommitDue);
  }

  /**
   * The wand (Suggest a reply) is making a reply: the call stands still meanwhile, as in a pause but with nothing shown
   * for it (the 'paused' events carry quiet), so the time the AI takes is never time the candidate kept an interviewer
   * waiting. It holds only while the call waits on the candidate: an interviewer still speaking, or a turn already
   * ending, goes on first and it begins after (armSilence).
   * 'writing': a reply is being written. 'written': the window has it; the pause goes on until its line's voice is made or
   * its first key is typed (at most wandIdleMs with neither). 'dropped': there is no reply.
   */
  function wand(step) {
    if (call.phase === 'ended') return;
    if (step === 'writing') {
      quietWanted = true;
      call.timers.unschedule(quietTimer);
      quietTimer = null;
      enterQuiet();
      return;
    }
    if (step !== 'written') { endQuiet(); return; }
    quietWanted = false;
    if (!quiet) return;
    call.timers.unschedule(quietTimer);
    quietTimer = call.timers.schedule(th.wandIdleMs, () => { quietTimer = null; if (!call.injecting && !call.injectQueue.length) endQuiet(); });
  }

  function enterQuiet() {
    if (!quietWanted || call.paused || muted || call.phase !== 'listening' || call.current || call.cancelling || call.injecting || call.injectQueue.length
      || call.pendingTyped.length || call.speaking || named.spec || named.commit) return false;
    call.paused = true;
    quiet = true;
    call.pausedAt = call.timers.now();
    quietFromMs = call.timers.helperTimelineMs();
    quietVadAt = null;
    quietVadEndMs = null;
    for (const name of ['silence', 'padIdle', 'quietRelook']) call.timers.disarm(name);
    call.looks.cancelWatch();
    call.emit({ type: 'paused', paused: true, quiet: true });
    return true;
  }

  function clearQuiet() {
    call.timers.unschedule(quietTimer);
    quietTimer = null;
    quietFromMs = null;
    quietVadAt = null;
    quietVadEndMs = null;
  }

  /** The wand's quiet pause is over (if one is holding), and none begins for the reply it was for. */
  function endQuiet({ spoke = false } = {}) {
    quietWanted = false;
    if (!quiet) return;
    const vadAt = quietVadAt;
    // Ended by their own words: they began a moment before the recogniser gave them, and that moment is not paused time.
    const spokeMs = spoke && vadAt !== null ? clamp(Math.round(call.timers.now() - (call.timers.toClock(vadAt) ?? call.timers.now())), 0, call.timers.now() - call.pausedAt) : 0;
    const heldMs = call.timers.now() - call.pausedAt - spokeMs;
    const vadEndMs = quietVadEndMs;
    quiet = false;
    call.paused = false;
    call.pausedAt = null;
    call.pausedTotalMs += heldMs;
    clearQuiet();
    // What was being timed goes on from where it stood.
    if (call.checkInAt !== null) call.checkInAt += heldMs;
    call.looks.holdAnswerClock(heldMs);
    if (call.listenedText !== null && call.lastVadEndMs !== null) call.lastVadEndMs += heldMs; // the quiet look counts from it
    call.pad.restartPadWait();
    call.emit({ type: 'paused', paused: false, quiet: true, ...(spokeMs ? { spokeMs } : {}) });
    if (call.phase === 'ended') return;
    if (call.speaking && vadAt !== null) { call.onVad({ speaking: true, atMs: vadAt }); return; }
    if (spoke && vadEndMs !== null) { call.candidateSpoke = true; call.scheduleTurnEnd(vadEndMs); return; }
    call.silence.armSilence();
  }

  /**
   * A pause stops the candidate's voice from steering the call: end any overlap (a reply the overlap had
   * paused plays on), forget unanswered speech and its timers. A reply already being spoken finishes.
   */
  function dropCandidateActivity({ keepAnswer = false } = {}) {
    // Paused mid-answer (they have spoken this turn and no reply is on air yet): the answer stays open to be finished
    // after the resume. A reply only being prepared is dropped; one already committed goes on as before.
    const keep = keepAnswer && call.candidateSpoke && !call.injecting && !call.injectQueue.length && !call.cancelling
      && (!call.current || (!call.current.committed && !call.current.typed)) && tokens(call.words.candidateText()).length > 0;
    if (keep && call.current) call.replyRun.discardPending(true, 'paused');
    call.speaking = false;
    call.overlap.dropForPause();
    call.timers.disarm('spec');
    call.timers.disarm('commit');
    call.looks.dropLiveLook(false, 'paused'); // a look at speech from before the pause is never spoken
    call.looks.cancelWatch();
    if (keep) {
      call.audioHint = false;
      call.looks.stopLooks();
      heldAnswer = [...(heldAnswer ?? []), { fromMs: call.timers.helperTimelineMs(), toMs: null }];
    } else if (!call.current) { call.candidateSpoke = false; call.audioHint = false; call.markTurnConsumed(); call.looks.clearLiveAnswer(); }
    // The speech the quiet look and the early check-in were about is forgotten too.
    call.timers.disarm('quietRelook');
    call.quietHint = null;
    call.checkInAt = null;
  }

  /** Sound starting or stopping. True when the wand's quiet pause holds it: it is followed up when that pause ends. */
  function quietVad(event) {
    if (!quiet) return false;
    call.speaking = !!event.speaking;
    if (event.speaking) quietVadAt = event.atMs; else quietVadEndMs = event.atMs;
    return true;
  }

  /** Whether newly recognised words go on to the turn; during a pause only the last words of an answer it held open do. */
  function takeWords(event) {
    // Their own words during the wand's quiet pause: they are answering, so the call goes on.
    if (quiet && String(event.text ?? '').trim() && (event.startMs >= quietFromMs || (quietVadAt !== null && event.endMs > quietFromMs))) endQuiet({ spoke: true });
    if (call.paused && !quiet) {
      // The last words of an answer held open by the pause, recognised a moment late: they belong to it.
      const gap = openHeldPause();
      if (gap && Number.isFinite(event.startMs) && event.startMs < gap.fromMs && !inHeldPause(event.startMs) && String(event.text ?? '').trim()) { call.words.store(event); }
      return false; // anything else is dropped: no caption, no stored words, so nothing from the pause reaches a turn
    }
    if (inHeldPause(event.startMs)) return false; // begun inside the pause that held the answer: late words of the pause
    return true;
  }

  /** A turn was consumed or passed: nothing of an earlier pause can reach the next one. */
  const forgetHeldAnswer = () => { heldAnswer = null; };
  /** The wand's reply is being typed into the pad: there is nothing left to wait for. */
  const endQuietIfWritten = () => { if (quiet && !quietWanted) endQuiet(); };

  return { setMuted, setPaused, wand, enterQuiet, endQuiet, endQuietIfWritten, quietVad, takeWords, forgetHeldAnswer, muted: () => muted, quiet: () => quiet };
}
