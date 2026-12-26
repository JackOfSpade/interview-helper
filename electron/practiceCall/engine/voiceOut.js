/** The text on its way to the voice: the silence gate, the join after an acknowledgement, and where playback stands in an utterance. */
import { joinPauseMs, nonSpace, stripAudioTags, tokens } from './spokenText.js';
import { attempt, ACK_WORD_ESTIMATE_MS } from './shared.js';

// Joining the reply to the acknowledgement: the near-silence after its last word is taken as this until known, and a
// pause shorter than JOIN_GAP_MIN_MS is not worth a new voice segment.
const ACK_TAIL_ESTIMATE_MS = 150;
const JOIN_GAP_MIN_MS = 60;
const LEADING_TAGS = /^(?:\s*\[[^\]]*\])+\s*/u;

export function createVoiceOut(call) {
  const { th } = call;

  function transmit(reply, text) {
    reply.voiceCharsSent += text.length;
    attempt(() => reply.stream.sendText(text));
  }

  /** Ask the voice to speak what it has now; behind the silence gate the request waits in the queue with the texts. */
  function flushVoice(reply) {
    if (reply.gateOpen) attempt(() => reply.stream.flush?.());
    else reply.voiceQueue.push({ flush: true });
  }

  /** The silence gate fired: flush the queued texts in order, then run a finish that was waiting on the flush. */
  function openGate(reply) {
    if (call.current !== reply || reply.gateOpen) return;
    reply.gateOpen = true;
    const queued = reply.voiceQueue;
    reply.voiceQueue = [];
    for (const text of queued) {
      if (typeof text === 'string') transmit(reply, text);
      else if (text.flush) attempt(() => reply.stream.flush?.());
      else if (text.overlay) attempt(() => reply.stream.overlay?.(text.overlay));
      else if (text.gap !== undefined) attempt(() => reply.stream.gap?.(text.gap));
      else attempt(() => reply.stream.setSpeaker?.(text.speakerId, text.options));
    }
    // Only the acknowledgement was waiting: speak it now (see runOpener).
    if (queued.length === 1 && queued[0] === reply.flushAfter) attempt(() => reply.stream.flush?.());
    // The reply's first sentence waited with it: flush it joinFlushLeadMs before the acknowledgement and the pause end.
    if (reply.joinFlushAtGate) {
      reply.joinFlushAtGate = false;
      scheduleJoinFlush(reply, Math.max(0, ackRemainingMs(reply) + (reply.joinPauseMs || 0) - th.joinFlushLeadMs));
    }
    if (reply.finishDeferred) { reply.finishDeferred = false; call.replyRun.callFinish(reply); }
  }

  function sendVoice(reply, sentence) {
    reply.parts.push(sentence);
    reply.textSinceGap = true;
    reply.partSpeakers.push(reply.writer);
    reply.segChars += nonSpace(sentence);
    if (reply.gateOpen) transmit(reply, sentence);
    else reply.voiceQueue.push(sentence);
    if (reply.entry) {
      call.panel.refreshEntry(reply);
      call.emit(call.panel.captionEvent(reply, false));
    }
  }

  /** How long the audio received for an utterance (a reply, or a line in the candidate's voice) lasts. */
  const audioLengthMs = utterance => (utterance.sampleRate ? (utterance.audioBytes / 2 / utterance.sampleRate) * 1000 : 0);

  /** Playback position now: extrapolated from the last position event while audio runs. */
  function livePosition(reply) {
    // Audio held by an overlap stands still.
    const since = reply.positionAt === null || reply.audioPaused ? 0 : Math.max(0, call.timers.now() - reply.positionAt);
    return reply.positionMs + since;
  }

  /** How long the acknowledgement still has to play: its audio not yet played, plus an estimate for words not yet voiced. */
  function ackRemainingMs(reply) {
    const audioMs = audioLengthMs(reply);
    const played = reply.playbackStarted ? Math.min(livePosition(reply), audioMs) : 0;
    const count = tokens(reply.ackText).length;
    // Until every word is voiced (or when the voice reports no words), the whole acknowledgement is estimated from its
    // word count, and the audio already received stands in for it once it is longer: never the two added together.
    const total = reply.words.length >= count ? audioMs : Math.max(audioMs, count * ACK_WORD_ESTIMATE_MS);
    return Math.max(0, total - played);
  }

  function cancelJoinFlush(reply) {
    if (reply.joinFlushTimer) call.timers.unschedule(reply.joinFlushTimer);
    reply.joinFlushTimer = null;
    reply.joinFlushAtGate = false;
  }

  /** Flush the first sentence `ms` from now (at once for 0), unless its segment ends first. */
  function scheduleJoinFlush(reply, ms) {
    cancelJoinFlush(reply);
    if (ms <= 0) { flushVoice(reply); return; }
    reply.joinFlushTimer = call.timers.schedule(ms, () => { reply.joinFlushTimer = null; if (call.current === reply) flushVoice(reply); });
  }

  /** Near-silence the voice already left after the acknowledgement's last word; an assumed typical value until it is all voiced. */
  function ackTailMs(reply) {
    const audioMs = audioLengthMs(reply);
    const done = reply.words.length > 0 && reply.words.length >= tokens(reply.ackText).length;
    return done ? Math.max(0, audioMs - Math.max(...reply.words.map(word => word.endMs))) : ACK_TAIL_ESTIMATE_MS;
  }

  /**
   * Before the reply's first sentence goes to the voice: when the acknowledgement still has time to play, leave a
   * natural pause after it (a new voice segment, so only with joinGapMinLeadMs to spare). Returns when to flush the
   * first sentence: at once when nothing is playing ahead of it, else joinFlushLeadMs before the acknowledgement (and
   * the pause) ends, so a sentence that arrives early waits for the next one and the two are voiced together.
   */
  function joinAfterAcknowledgement(reply, parsedChars) {
    if (!reply.ackText || !reply.openerInSegment) return 0; // nothing ahead, or a pause or a switch already parted them
    const remaining = ackRemainingMs(reply);
    let pause = 0;
    const report = flushInMs => { call.emit({ type: 'join', utteranceId: reply.utteranceId, remainingMs: Math.round(remaining), pauseMs: pause, flushInMs: flushInMs === null ? null : Math.round(flushInMs), gated: !reply.gateOpen }); return flushInMs; };
    // Behind the voice gate nothing has played yet, so the whole acknowledgement is still ahead (its words estimated).
    if (remaining >= th.joinGapMinLeadMs) {
      pause = Math.round(Math.max(0, joinPauseMs(reply.ackText) - ackTailMs(reply)));
      if (pause >= JOIN_GAP_MIN_MS) {
        call.controls.queueGap(reply, pause);
        // The parser has already counted this sentence, but it is sent after the gap, in the new segment.
        reply.gapParserChars = reply.parserChars - parsedChars;
      } else pause = 0;
    }
    reply.joinPauseMs = pause;
    // Behind the gate nothing plays yet: the flush is timed when the gate opens and the acknowledgement starts.
    if (!reply.gateOpen) { report(null); reply.joinFlushAtGate = true; return null; }
    return report(Math.max(0, remaining + pause - th.joinFlushLeadMs));
  }

  function forwardMain(reply, sentence) {
    if (reply.spec.mainFirstSentenceMs === null) reply.spec.mainFirstSentenceMs = call.timers.now() - reply.spec.at;
    // A held pause goes out ahead of the next words (and of a speaker switch before them), unless nobody will say them.
    if (reply.heldPause !== null && /[\p{L}\p{N}]/u.test(stripAudioTags(sentence)) && !call.panel.absentAt(reply)) call.controls.flushHeldPause(reply, nonSpace(sentence));
    call.panel.applyTag(reply); // before the sentence is counted: a switch sits ahead of it
    if (reply.dropping) return; // attributed to a colleague who has not joined: said by no voice, counted nowhere
    // Delivery tags alone make no sound: they wait for the next words of this speaker, also across a gap.
    if (!/[\p{L}\p{N}]/u.test(stripAudioTags(sentence))) { reply.heldTag = reply.heldTag ? `${reply.heldTag} ${sentence}` : sentence; return; }
    if (reply.heldTag) { sentence = `${reply.heldTag} ${sentence}`; reply.heldTag = ''; }
    // Heard 2026-11-19: a mood tag on the reply's first sentence made the voice flip tone straight after the
    // acknowledgement, and the instruction alone did not stop it (24 of 25 replies kept one). Right after an
    // acknowledgement in the same voice, the first sentence is voiced in the same mood: its leading tags are dropped
    // (later sentences keep theirs, so a real change of tone still comes, one sentence on).
    const first = reply.mainSentences.length === 0;
    const parsedChars = nonSpace(sentence); // as the parser counted it, held tag included
    let droppedChars = 0;
    if (first && reply.ackText && reply.openerInSegment) {
      const plain = sentence.replace(LEADING_TAGS, '');
      if (/[\p{L}\p{N}]/u.test(plain)) { droppedChars = parsedChars - nonSpace(plain); sentence = plain; }
    }
    const flushInMs = first ? joinAfterAcknowledgement(reply, parsedChars) : null;
    // Overlay anchors are in parser characters: the dropped tag was counted there but never reaches the voice.
    reply.gapParserChars += droppedChars;
    reply.mainSentences.push(sentence);
    sendVoice(reply, sentence);
    // The voice waits for about 8 words before it speaks, and a first sentence is often shorter ("Good to hear.").
    if (flushInMs !== null) scheduleJoinFlush(reply, flushInMs);
  }

  /** Audio of an utterance still to play: what has arrived (or been timed) past the live position. */
  function remainingMs(utterance) {
    const wordsMs = utterance.words.reduce((max, word) => Math.max(max, word.endMs), 0);
    return Math.max(0, Math.max(audioLengthMs(utterance), wordsMs) - livePosition(utterance));
  }

  return { openGate, sendVoice, audioLengthMs, livePosition, cancelJoinFlush, forwardMain, remainingMs };
}
