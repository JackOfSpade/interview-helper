/** What a reply puts on screen: shares, the coding pad, chat messages and written silences, delivered as playback reaches them. */
import { SHARE_GAP_MIN_MS, screenDelayMs } from './preparedScreens.js';
import { heardChars, nonSpace, spokenChars } from './spokenText.js';
import { attempt } from './shared.js';

export function createControls(call) {
  let unknownScreens = []; // prepared-screen refs the lead named that do not exist; told once, like unknownPending

  /**
   * A screen that takes a while to set up becomes real silence between two separately synthesised segments. Whether one
   * is already shown is judged in reply order as the item is read: shown before this reply, or by an earlier screen
   * item here not followed by a stop. The gap travels with the texts and speaker switches, so it sits between the
   * same sentences the model wrote the tag between.
   */
  function noteScreen(reply, control) {
    const shown = reply.shownInOrder ?? !!call.screenShown;
    reply.shownInOrder = true;
    flushHeldPause(reply); // a share after a pause counts as what follows it, so the order stays
    const delayMs = screenDelayMs(control, shown);
    if (delayMs < SHARE_GAP_MIN_MS) return;
    queueGap(reply, delayMs);
  }

  /**
   * A written pause is held until words follow it: one with no words before it, or with nothing spoken after it by the
   * end of the reply, adds only dead air and is never sent to the voice (a gap cannot be taken back once sent).
   * `pendingChars`: parser characters already counted for a sentence that will be sent after this pause.
   */
  function flushHeldPause(reply, pendingChars = 0) {
    if (reply.heldPause === null) return;
    const delayMs = reply.heldPause;
    reply.heldPause = null;
    queueGap(reply, delayMs, pendingChars);
  }

  function noteUnknownScreen(reply, ref) {
    if (!reply.unknownScreens.includes(ref)) reply.unknownScreens.push(ref);
    if (reply.committed && !unknownScreens.includes(ref)) unknownScreens.push(ref);
  }

  const unknownScreensOwed = () => unknownScreens.slice();
  function markScreenNotesDelivered(reply) {
    unknownScreens = unknownScreens.filter(ref => !reply.used.unknownScreens.includes(ref));
    for (const ref of reply.unknownScreens) if (!unknownScreens.includes(ref)) unknownScreens.push(ref);
  }

  /** Real silence between the words before and after this point, in order with the text, speaker switches and gates. */
  function queueGap(reply, delayMs, pendingChars = 0) {
    if (typeof reply.stream?.gap !== 'function') return;
    call.voiceOut.cancelJoinFlush(reply); // a gap ends the segment that held the first sentence, which voices it
    // The voice starts a new segment: the overlay anchors count characters from here, as after a speaker switch.
    reply.textSinceGap = false;
    reply.segChars = 0;
    reply.openerInSegment = false;
    // A held delivery tag was counted by the parser here but is sent after the gap, so it belongs to the new segment;
    // so does a sentence already counted that is sent after it (a held pause is let out ahead of its sentence).
    reply.gapParserChars = reply.parserChars - nonSpace(reply.heldTag) - pendingChars;
    if (reply.gateOpen) attempt(() => reply.stream.gap(delayMs));
    else reply.voiceQueue.push({ gap: delayMs });
  }

  function addControl(reply, control) {
    // The anchor is the main reply's spoken characters before the tag; the acknowledgement spoken first is added when it is checked.
    const added = { ...control, afterMain: spokenChars(reply.mainSentences.join(' ')) };
    reply.controls.push(added);
    // A pad that comes with a screen already shared in this reply goes up with it (see deliverOneControl).
    if (added.kind === 'pad' && added.open && reply.sharedAt != null && padWithScreen(reply, reply.sharedAt + 1) === added) deliverPulledPad(reply, added);
    if (reply.playbackStarted && reply === call.current) deliverDueControls(reply, reply.positionMs);
  }

  /**
   * The pad opening that belongs with a screen: the first pad open after the controls index `from`, with no other
   * screen, screen stop or pad change before it. Seen 2026-11-22: the interviewer shared the problem, then said
   * "there's a coding pad open beside it too" at the end of the line, so the pad came up 13 s after the problem.
   * In a real coding interview the problem and the pad arrive together.
   */
  function padWithScreen(reply, from) {
    for (let index = from; index < reply.controls.length; index += 1) {
      const control = reply.controls[index];
      if (control.kind === 'pad' && control.open && !control.pulled) return control;
      if (control.kind === 'screen' || control.kind === 'screen-stop' || control.kind === 'pad') return null;
    }
    return null;
  }

  function deliverPulledPad(reply, control) {
    control.pulled = true;
    emitPad(control, call.timers.helperTimelineMs());
  }

  function emitPad(control, atMs) {
    // Opening an open pad keeps its text; a label given again replaces the old one.
    call.padState = control.open ? { open: true, lang: control.lang || (call.padState.open ? call.padState.lang : '') } : { open: false, lang: call.padState.lang };
    if (!call.padState.open) call.padHaltText = null;
    call.emit({ type: 'pad', open: call.padState.open, lang: call.padState.lang, ...(control.open && control.fresh ? { fresh: true } : {}), ...(control.open && !control.lang && call.padState.lang ? { labelKept: true } : {}), atMs });
  }

  /** Whether playback has heard everything spoken before this control's tag (see deliverDueControls for the fallbacks). */
  function controlReached(reply, control, positionMs) {
    const anchor = (reply.openerSpoken ?? 0) + control.afterMain;
    if (anchor <= 0) return true;
    if (reply.words.length) return heardChars(reply, positionMs) >= anchor;
    // No word timings: place the tag in proportion to its characters over the audio length, once the whole reply is known.
    const total = spokenChars(reply.parts.join(' '));
    const audioMs = call.voiceOut.audioLengthMs(reply);
    return reply.voiceDone && total > 0 && audioMs > 0 && positionMs >= (anchor / total) * audioMs;
  }

  /**
   * Deliver, in order, the controls whose position in the reply playback has reached. Word timings decide when they
   * arrive; without any, the position is proportional to characters; a tag never reached waits for the reply to
   * finish (everything is delivered then) or, if the reply is cut off, never takes effect.
   */
  function deliverDueControls(reply, positionMs) {
    if (!reply.committed || reply.done) return;
    while (reply.deliveredControls < reply.controls.length) {
      if (!controlReached(reply, reply.controls[reply.deliveredControls], positionMs)) break;
      deliverOneControl(reply);
    }
  }

  function deliverControls(reply) {
    while (reply.deliveredControls < reply.controls.length) deliverOneControl(reply);
  }

  /**
   * The reply has played to its end. When the voice failed part way, only the controls whose preceding words were
   * actually spoken are delivered; the rest never take effect.
   */
  function deliverRemaining(reply) {
    if (!reply.voiceFailed) { deliverControls(reply); return; }
    deliverDueControls(reply, Infinity);
    reply.deliveredControls = reply.controls.length;
  }

  function deliverOneControl(reply) {
    const control = reply.controls[reply.deliveredControls];
    reply.deliveredControls += 1;
    if (control.pulled) return; // already went up with its screen
    const atMs = call.timers.helperTimelineMs();
    if (control.kind === 'chat') {
      call.emit({ type: 'chat', from: 'interviewer', text: control.text });
      call.timedEntry({ speaker: 'interviewer', channel: 'chat', text: control.text }, atMs);
    } else if (control.kind === 'screen') {
      const delayMs = screenDelayMs(control, !!call.screenShown);
      const visual = control.visualId ? { visualId: control.visualId } : {};
      call.screenShown = { title: control.title, content: control.content, speakerId: control.speakerId, ...visual };
      call.emit({ type: 'screen', title: control.title, content: control.content, speakerId: control.speakerId, delayMs, atMs, ...visual });
      reply.sharedAt = reply.deliveredControls - 1;
      const pad = padWithScreen(reply, reply.sharedAt + 1);
      if (pad) deliverPulledPad(reply, pad);
    } else if (control.kind === 'screen-stop') {
      call.screenShown = null;
      call.emit({ type: 'screen-stop', atMs });
    } else if (control.kind === 'pad') {
      emitPad(control, atMs);
    }
  }

  return { noteScreen, flushHeldPause, noteUnknownScreen, unknownScreensOwed, markScreenNotesDelivered, queueGap, addControl, deliverDueControls, deliverControls, deliverRemaining };
}
