/** The quiet after a turn: how long the interviewer waits, the check-ins, carrying on after a statement, and giving up on a dead line. */
import { clamp } from './shared.js';

// What to do about a quiet candidate is the interviewer's choice at every check-in (wait on, speak, check the line, offer
// to rearrange, end the call). These two limits are only a backstop so a dead call cannot run on whatever the model says,
// set well above what a person would do: eight unanswered check-ins, or ten minutes without the candidate saying a word.
// Reaching either gives the interviewer one last check-in that says the line is about to drop, so it can close the call
// in words; only a quiet that outlasts that ends it.
const MAX_SILENCE_CHECKS = 8;
const MAX_SILENCE_MS = 10 * 60 * 1000;

export function createSilence(call) {
  const { th, named } = call;
  let carriedOn = false; // the uncounted turn after a statement (floorOpen) has been used since the candidate last did anything
  let silenceTotalMs = 0;
  let silenceSinceMs = null; // call-clock (elapsed) time the quiet stretch's first check-in counted from
  let silenceLastCall = false; // the last check-in before the backstop has been given
  let nextGapMs = null; // a check-in reply's own <wait>: the gap to the next check-in, once

  /** The candidate said, typed or wrote something: the quiet, and everything counted about it, starts over. */
  function resetSilence() {
    call.silencePrompts = 0;
    silenceLastCall = false;
    carriedOn = false;
    silenceTotalMs = 0;
    nextGapMs = null;
    call.checkInAt = null;
  }

  function armSilence() {
    call.timers.disarm('silence');
    if (call.pause.enterQuiet()) return;
    if (call.paused || call.phase !== 'listening' || call.typingNow || call.speaking || call.current || call.injecting || named.spec || named.commit) return;
    // A typed line held back for an interviewer who was then stopped is said now.
    if (call.injectQueue.length) { call.injectedVoice.startInject(); return; }
    // A picture sent with no words is looked at once nobody else has the floor.
    if (call.pendingImages.some(image => image.owesTurn)) { call.replyRun.beginTurn({ typed: true, channel: 'chat', immediate: true }); return; }
    call.armOwedQuietRelook();
    if (call.pad.maybeSendPadProgress()) return;
    // Like a person: the first check comes after a while, the next ones come further apart.
    // The interviewer judges the first wait (<wait>); the later gaps widen with it, like a person who gives more room.
    const first = call.patienceS === null ? th.silencePromptMs : call.patienceS * 1000;
    // After two unfinished verdicts the first check comes at checkInAt; a wait the interviewer chose itself still wins.
    const listenCheck = call.silencePrompts === 0 && call.patienceS === null && call.checkInAt !== null;
    const waitMs = listenCheck ? Math.max(0, call.checkInAt - call.timers.now()) : call.silencePrompts === 0 ? first
      : silenceLastCall ? clamp(first, 12000, 30000) // after the last call the line drops soon, whatever wait was set
      : nextGapMs !== null ? nextGapMs
        : call.silencePrompts === 1 ? clamp(first, 12000, 30000) : clamp(first * 1.5, 20000, 45000);
    call.timers.arm('silence', waitMs, () => {
      if (call.paused || call.phase !== 'listening' || call.typingNow || call.speaking || call.current || call.injecting) return;
      // The last line asked nothing: the interviewer picks the conversation up, once, and it is not a check-in.
      if (call.silencePrompts === 0 && call.floorOpen && !carriedOn && !listenCheck) {
        call.floorOpen = false;
        carriedOn = true;
        call.patienceS = null; // a carry-on that stays silent waits the usual time before the first check-in
        call.replyRun.beginTurn({ silenceMs: waitMs, carryOn: true, immediate: true });
        return;
      }
      // A backstop, never the interviewer's script: only a dead call runs this long, whatever the model would say.
      // The quiet is counted on the call clock from where the first check-in counted it from (the vad end for a listen
      // check), so the time each check-in took to make and say is in the total too: call-mwx4sj3o was told 62 s of
      // silence at its fourth check-in after about 96 s, because only the waits were added up.
      const counted = call.silencePrompts === 0 ? (listenCheck ? th.listenCheckInMs : waitMs)
        : Math.max(silenceTotalMs + waitMs, silenceSinceMs === null ? 0 : call.timers.elapsed() - silenceSinceMs);
      const overLimit = call.silencePrompts >= MAX_SILENCE_CHECKS || counted >= MAX_SILENCE_MS;
      if (overLimit && silenceLastCall) return call.end('interviewer', undefined, { cause: 'silence' });
      const lastCall = overLimit;
      if (lastCall) silenceLastCall = true;
      nextGapMs = null;
      if (call.silencePrompts === 0) silenceSinceMs = call.timers.elapsed() - counted;
      call.silencePrompts += 1;
      silenceTotalMs = counted;
      if (listenCheck) call.checkInAt = null;
      call.replyRun.beginTurn({ silenceMs: silenceTotalMs, immediate: true, lastCall });
    });
  }

  /** The gap to the next check-in that a reply asked for (null: the schedule's own). */
  const setNextGap = ms => { nextGapMs = ms; };

  return { resetSilence, armSilence, setNextGap };
}
