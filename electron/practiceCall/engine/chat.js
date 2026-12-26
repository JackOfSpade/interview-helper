/** What the candidate types in the chat: sent messages and pictures on their way to a typed turn or their AI voice, and the typing signal. */
export function createChat(call) {
  const { th, candidateVoice } = call;

  /** A sent chat message. `generated`: the text was written by Suggest a reply (spoken, heard, counted and judged like any answer). */
  function typed(value, { generated = false, chatId = null, images = [] } = {}) {
    const text = String(value ?? '').trim();
    // Only the shortcut resumes: a message typed during a pause is refused. A generated line (the wand) is the exception
    // when the voice goes through the microphone: it is made now and held, so it is ready the moment the call resumes.
    if ((!text && !images.length) || (call.paused && !call.pause.quiet() && !(generated === true && call.injectedVoice.injectMode()))) return false;
    // Muted, nothing the candidate says goes out, a line in their AI voice no more than their own voice.
    if (call.pause.muted() && text) return false;
    // A message of their own, or a wand line whose voice cannot say when it is ready, ends the wand's quiet pause; its
    // line through the microphone ends it once its voice is made.
    if (call.pause.quiet() && !(generated === true && call.injectedVoice.injectMode())) call.pause.endQuiet();
    // chatId: the window's chat entry for this message, so a line cut short can be cut short there too.
    if (images.length && call.phase !== 'ended') {
      call.pendingImages.push(...images.map(image => ({ mediaType: image.mediaType, data: image.data, owesTurn: !text })));
      const note = images.length > 1 ? `[Shared ${images.length} pictures in the chat]` : '[Shared a picture in the chat]';
      call.timedEntry({ speaker: 'candidate', channel: 'chat', picture: true, text: note }, call.timers.helperTimelineMs());
    }
    if (!text) {
      call.timers.disarm('silence');
      call.timers.disarm('typing');
      call.typingNow = false;
      call.silence.armSilence();
      return true;
    }
    queueTyped({ text, generated: generated === true, ...(chatId != null ? { chatId: String(chatId) } : {}) });
    return true;
  }

  function queueTyped(item) {
    if (call.phase === 'ended' || call.phase === 'connecting') return;
    call.timers.disarm('silence');
    call.timers.disarm('typing');
    call.typingNow = false;
    call.silence.resetSilence();
    // The candidate's voice is mixed into the microphone: the message is spoken as live speech, and everything that
    // follows (turn end, looks, cut-ins, talking over the interviewer) is the microphone path.
    if (candidateVoice) return call.injectedVoice.injectTyped(item);
    if (call.cancelling && !call.current) {
      // Queue behind the cancel: every typed text ends up in ONE typed turn, never a parallel reply.
      call.pendingTyped.push(item);
      const stopped = call.cancelling;
      const previous = stopped.afterCancel;
      stopped.afterCancel = () => { previous?.(); if (!call.current) beginTyped(); };
      return;
    }
    if (call.current && call.current.committed) {
      // Typed text is never an acknowledgement: whatever its length, the reply stops at a word boundary
      // and the text becomes one typed turn.
      call.pendingTyped.push(item);
      if (!call.current.typed) call.markTurnConsumed(); // what was said aloud before is already answered
      call.playback.boundaryCancel(call.current, null, () => { if (!call.current) beginTyped(); });
      return;
    }
    if (call.current) call.replyRun.discardPending(true);
    beginTyped(item);
  }

  /** Start one typed turn from every typed text not yet committed (plus `text`, if given), in order. */
  function beginTyped(item) {
    if (item !== undefined) call.pendingTyped.push(item);
    if (!call.pendingTyped.length) return;
    call.timers.disarm('spec');
    call.timers.disarm('commit');
    const texts = call.pendingTyped.slice();
    const atMs = call.timers.helperTimelineMs();
    // Words the candidate already said aloud that no reply has answered stay in the turn, ahead of the typed text.
    const spokenText = call.words.candidateText();
    const spoken = call.words.spokenEntries();
    call.replyRun.beginTurn({
      text: texts.map(item => item.text).join('\n'), channel: 'chat', typed: true, immediate: true, spokenText,
      candidates: [
        ...spoken,
        ...texts.map(item => ({ speaker: 'candidate', channel: 'chat', text: item.text, startMs: atMs, endMs: atMs, ...(item.generated ? { generated: true } : {}) })),
      ],
    });
  }

  function typing(isTyping) {
    if (call.phase === 'ended') return;
    call.typingNow = !!isTyping;
    if (call.typingNow) {
      call.timers.disarm('silence');
      call.checkInAt = null; // the candidate is writing: the normal silence wait starts when they stop
      // The panel can vanish without saying it stopped: typing lapses unless it is refreshed.
      call.timers.arm('typing', th.typingExpireMs, () => { call.typingNow = false; call.silence.armSilence(); });
    } else {
      call.timers.disarm('typing');
      call.silence.armSilence();
    }
  }

  return { typed, beginTyped, typing };
}
