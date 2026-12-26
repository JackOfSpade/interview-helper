/** The coding pad: what the candidate writes, what the interviewer has received of it, the progress looks, and work left unfinished. */

// How many interviewer replies the note that the candidate's pad work was left unfinished goes with: the reply that
// stopped them and the next two. By then the interviewer has handed back or moved on, and saying it again is noise.
const PAD_HALT_TURNS = 3;
const PAD_TEXT_CAP = 20000;

export function createPad(call) {
  const { th, named } = call;
  let padEditedAt = null; // clock ms of the last pad edit that changed the text
  let padDirtySince = null; // clock ms of the first such edit
  let padSentAt = null; // clock ms the interviewer last received the pad text, by any route

  /** The interviewer has now been told this pad text (by a delivered turn, or by a progress message it watched in silence). */
  function markPadReceived(reply) {
    if (reply.padSnapshot === null || !reply.padCarried) return;
    if (reply.padSnapshot !== call.padSent) call.emit({ type: 'pad-sent', text: reply.padSnapshot, atMs: call.timers.helperTimelineMs() });
    call.padSent = reply.padSnapshot;
    padSentAt = call.timers.now();
    call.padDirty = call.padText !== call.padSent; // edits made while the reply was being made are still owed
    padDirtySince = call.padDirty ? padSentAt : null;
  }

  /** The exercise's own code, put in the pad when it opens: the interviewer knows it from the plan, so it is not the candidate's work. */
  function seedPadText(value) {
    const next = String(value ?? '').slice(0, PAD_TEXT_CAP);
    call.padText = next;
    call.padSent = next;
    call.padDirty = false;
    padDirtySince = null;
    padEditedAt = null;
    call.padHaltText = null;
    call.notePadSeeded(next.length);
    call.looks.notePadSeen(next);
    // A reply in flight that carried the pad as it was before must not bring that text back when it is delivered.
    if (call.current) { call.current.padSnapshot = next; call.current.padCarried = false; }
  }

  function setPadText(value) {
    const next = String(value ?? '').slice(0, PAD_TEXT_CAP);
    if (next === call.padText) return;
    call.padText = next;
    // The wand has its reply and is typing it: there is nothing left to wait for.
    call.pause.endQuietIfWritten();
    // Keys typed while they gave way (the yield time, the end of the word) are still the halted work: the note follows
    // the text. Any edit after that is the candidate going back to it.
    if (call.padHaltText !== null && call.timers.now() < call.padHaltUntil) call.padHaltText = next; else call.padHaltText = null;
    // An edit during a pause or before the call is live opens no burst: the text simply goes with the next turn.
    if (call.phase === 'ended' || call.phase === 'connecting' || call.paused) return;
    // The first edit of a burst of typing is logged (not every key), so a report shows when the typing reached the engine.
    if (padEditedAt === null || call.timers.now() - padEditedAt >= th.padTypingMs) call.emit({ type: 'pad-edit', chars: next.length, atMs: call.timers.helperTimelineMs() });
    padEditedAt = call.timers.now();
    if (!call.padDirty) { call.padDirty = true; padDirtySince = padEditedAt; }
    // Writing in the pad is the candidate working, not the candidate being silent: every edit
    // holds the silence checks by itself (the window sends no typing signal for the pad, because
    // that signal means chat typing and holds the progress messages back). The hold lapses a
    // little after the last edit, and the normal silence wait starts from there.
    call.timers.disarm('silence');
    call.silence.resetSilence(); // the candidate is working: the normal silence wait starts after the edits
    call.timers.arm('padTyping', th.typingExpireMs, () => { call.silence.armSilence(); });
    schedulePadProgress();
  }

  /** The candidate is typing in the open pad right now (it changed within padTypingMs). */
  function padTypingNow() {
    return call.padState.open && !call.paused && padEditedAt !== null && call.timers.now() - padEditedAt < th.padTypingMs;
  }

  /** The work in the pad stopped when an interviewer began speaking over the typing, and the pad has not changed since. */
  function padHalted() {
    return call.padState.open && call.padHaltText !== null && call.padHaltText === call.padText && call.padHaltReplies < PAD_HALT_TURNS;
  }

  /**
   * Pad progress: the interviewer watches the candidate write, so it gets the pad text every padProgressMs while
   * the text keeps changing (from the last time it had the text), and once when typing stops for padIdleMs.
   * Not a check-in (not counted, nothing acknowledged first). When it is held back (the interviewer speaking,
   * a reply being made, the candidate speaking, a pause) it is simply tried again when that ends, so at most one is pending.
   */
  function padProgressDueAt() {
    if (!call.padDirty || !call.padText || call.padText === call.padSent || padEditedAt === null) return null;
    const base = Math.max(padSentAt ?? -Infinity, padDirtySince ?? -Infinity);
    return Math.min(base + th.padProgressMs, padEditedAt + th.padIdleMs);
  }

  function schedulePadProgress() {
    call.timers.disarm('padIdle');
    const dueAt = padProgressDueAt();
    if (dueAt === null || call.phase === 'ended' || call.paused) return;
    call.timers.arm('padIdle', Math.max(0, dueAt - call.timers.now()), maybeSendPadProgress);
  }

  function maybeSendPadProgress() {
    if (call.paused || call.phase !== 'listening' || call.typingNow || call.speaking || call.current || call.injecting || call.injectQueue.length || named.spec || named.commit) return false;
    const dueAt = padProgressDueAt();
    if (dueAt === null) { call.padDirty = call.padDirty && call.padText !== call.padSent; return false; }
    if (call.timers.now() < dueAt) { schedulePadProgress(); return false; }
    const idleMs = call.timers.now() - padEditedAt;
    call.replyRun.beginTurn({ padProgress: { typing: idleMs < th.padIdleMs, idleMs }, immediate: true });
    return true;
  }

  /** After a pause the wait on unfinished pad work starts again from zero. */
  function restartPadWait() {
    if (!call.padDirty) return;
    padEditedAt = call.timers.now();
    padDirtySince = padEditedAt;
    schedulePadProgress();
  }

  return { markPadReceived, seedPadText, setPadText, padTypingNow, padHalted, maybeSendPadProgress, restartPadWait };
}
