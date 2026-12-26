/** Sound heard over an interviewer's reply: the floor bid, the pause at a word boundary, the classifier's verdict, and resuming or stopping. */
import { parseVerdict } from './backchannel.js';
import { OVERLAP_LOOKBACK_MS } from './recognisedSpeech.js';
import { sentenceAt, sentenceBefore, stripAudioTags, tokens } from './spokenText.js';
import { isCancel, attempt } from './shared.js';

const OVERLAP_WORD_WAIT_MS = 600;

export function createOverlap(call) {
  const { th, live, ear, audio } = call;
  const classifierControllers = new Set();
  let overlap = null; // record of the sound now heard over a reply on air
  let overlapWait = null; // the record still waiting for the recogniser's first word
  let overlapRecord = null; // the live overlap record, kept after the vad ends so a pause can end it

  // The helper's VAD onset can trail the recogniser's start, so look back a little.
  const overlapText = record => call.words.candidateText(record.startMs - OVERLAP_LOOKBACK_MS);

  function endOverlapRecord(record) {
    if (!record) return;
    record.active = false;
    for (const key of ['timer', 'bidTimer', 'boundaryTimer', 'maxPausedTimer', 'resumeTimer']) call.timers.unschedule(record[key]);
    record.timer = null; record.bidTimer = null; record.boundaryTimer = null;
    record.maxPausedTimer = null; record.resumeTimer = null;
    if (overlapRecord === record) overlapRecord = null;
  }

  const earFloorBid = () => (typeof ear?.floorBid === 'function' ? ear.floorBid : null);

  function armOverlapDuration(record) {
    call.timers.unschedule(record.timer);
    const startClock = call.timers.toClock(record.startMs) ?? call.timers.now();
    record.timer = call.timers.schedule(th.interruptMs + 1 - Math.max(0, call.timers.now() - startClock), () => {
      if (!record.active || record.paused) return;
      // Echo residue has duration but no words: only stop on duration once a transcript word was counted.
      if (tokens(overlapText(record)).length >= 1) immediateStop(record);
      else record.durationElapsed = true;
    });
  }

  function overlapStart(atMs) {
    if (overlapWait) { call.timers.unschedule(overlapWait.timer); overlapWait = null; }
    const held = overlapRecord;
    if (held?.active && held.paused && !held.speaking && held.reply === call.current && tokens(overlapText(held)).length === 0) {
      // Another sound while the reply is still stopped for a wordless one: the same pause goes on, judged from this sound.
      held.startMs = atMs;
      held.endMs = null;
      held.speaking = true;
      call.timers.unschedule(held.maxPausedTimer);
      held.maxPausedTimer = call.timers.schedule(th.maxPausedMs, () => onMaxPaused(held));
      overlap = held;
      return;
    }
    const record = {
      startMs: atMs, endMs: null, speaking: true, reply: call.current, timer: null, durationElapsed: false,
      active: true, decision: earFloorBid() ? null : 'continue', paused: false, pausedAt: null,
      bidTimer: null, boundaryTimer: null, maxPausedTimer: null, resumeTimer: null,
    };
    if (earFloorBid()) record.bidTimer = call.timers.schedule(th.floorBidAfterMs, () => requestFloorBid(record));
    else armOverlapDuration(record);
    overlap = record;
    overlapRecord = record;
  }

  /** Pause-then-decide: ask the ear at floorBidAfterMs whether the candidate is bidding for the floor. */
  function requestFloorBid(record) {
    record.bidTimer = null;
    if (!record.active) return;
    const reply = record.reply;
    if (!reply || call.current !== reply) { endOverlapRecord(record); return; }
    if (!record.speaking && tokens(overlapText(record)).length < 1) return; // echo residue: leave it to the word wait
    const endMs = record.endMs ?? (call.offset === null ? record.startMs : call.timers.now() - call.offset);
    const bid = earFloorBid();
    const args = {
      overlapStartMs: record.startMs, overlapMs: Math.max(0, endMs - record.startMs),
      wordCount: tokens(overlapText(record)).length,
    };
    Promise.resolve().then(() => bid(args)).then(
      result => onFloorBid(record, result?.decision === 'pause' ? 'pause' : 'continue'),
      () => onFloorBid(record, 'continue'),
    );
  }

  function onFloorBid(record, decision) {
    if (!record.active || record.decision !== null) return;
    const reply = record.reply;
    if (!reply || call.current !== reply) { endOverlapRecord(record); return; }
    record.decision = decision;
    if (decision === 'continue') {
      if (overlap === record) armOverlapDuration(record);
      else if (tokens(overlapText(record)).length) evaluateOverlap(record, reply);
      return;
    }
    pauseAtBoundary(record, reply);
  }

  function immediateStop(record) {
    const reply = call.current;
    if (overlap === record) overlap = null;
    endOverlapRecord(record);
    if (!reply || reply !== record.reply) return;
    call.turnStartMs = record.startMs;
    call.candidateSpoke = true;
    call.playback.stopPlayback(reply);
  }

  function overlapEnd(atMs) {
    const record = overlap;
    overlap = null;
    call.timers.unschedule(record.timer);
    record.speaking = false;
    record.endMs = atMs;
    record.timer = null;
    const reply = record.reply;
    if (!record.active || !reply || call.current !== reply) return;
    if (record.paused) {
      if (clearInterruption(record)) return stopFromOverlap(record);
      if (tokens(overlapText(record)).length >= 1) return classify(record, reply, overlapText(record));
      // Echo residue, or a noise that has stopped: once the recogniser has had its time to find words, the reply plays on.
      call.timers.unschedule(record.maxPausedTimer);
      record.maxPausedTimer = call.timers.schedule(Math.min(OVERLAP_WORD_WAIT_MS, Math.max(0, th.maxPausedMs - (call.timers.now() - record.pausedAt))), () => onMaxPaused(record));
      return;
    }
    if (record.decision === null) return; // the floor bid is still in flight: it applies the decision
    if (record.decision === 'pause') return; // the boundary pause applies the decision, then the classifier
    if (tokens(overlapText(record)).length) return evaluateOverlap(record, reply);
    awaitOverlapWords(record);
  }

  /** No words yet: the recogniser can trail the VAD, so wait a little before ignoring the overlap. */
  function awaitOverlapWords(record) {
    if (overlap && overlap !== record) return; // a newer sound is being judged
    call.timers.unschedule(record.timer);
    record.timer = call.timers.schedule(OVERLAP_WORD_WAIT_MS, () => { if (overlapWait === record) overlapWait = null; });
    overlapWait = record;
  }

  function evaluateOverlap(record, reply) {
    if (!record.active || call.current !== reply) return;
    const count = tokens(overlapText(record)).length;
    if (record.endMs - record.startMs > th.interruptMs || count > th.interruptWords) {
      call.turnStartMs = record.startMs;
      call.candidateSpoke = true;
      endOverlapRecord(record);
      call.playback.stopPlayback(reply);
    } else if (count >= 1) {
      classify(record, reply, overlapText(record));
    }
  }

  /** A clear interruption by the counts alone: too many words, or a long enough stretch of overlap. */
  function clearInterruption(record) {
    const endMs = record.endMs ?? (call.offset === null ? record.startMs : call.timers.now() - call.offset);
    return tokens(overlapText(record)).length > th.interruptWords || endMs - record.startMs > th.interruptMs;
  }

  function pauseAtBoundary(record, reply) {
    if (record.paused || !record.active) return;
    const pause = () => {
      record.boundaryTimer = null;
      if (!record.active || call.current !== reply) return;
      // The sound that asked for the floor is already over and had no words (a click, a cough): they talk on, as a person
      // would. Words the recogniser still owes are judged as an overlap that never paused. In call-mwwe9usa-p82te0 a
      // 180 ms noise stopped the interviewer for 2.5 s in the middle of a question.
      if (!record.speaking && !clearInterruption(record) && tokens(overlapText(record)).length === 0) {
        record.decision = 'continue';
        awaitOverlapWords(record);
        return;
      }
      record.paused = true;
      record.pausedAt = call.timers.now();
      call.timers.unschedule(reply.finishTimer); // a paused utterance is not stalled
      reply.finishTimer = null;
      // An earlier sound's pause may still hold it: this one then takes it over as it stands.
      if (!reply.audioPaused) {
        reply.positionMs = call.voiceOut.livePosition(reply);
        reply.positionAt = call.timers.now();
        reply.audioPaused = true;
        attempt(() => audio.pause?.(reply.utteranceId));
        call.emit({ type: 'playback', state: 'paused', utteranceId: reply.utteranceId });
      }
      record.maxPausedTimer = call.timers.schedule(th.maxPausedMs, () => onMaxPaused(record));
      if (clearInterruption(record)) return stopFromOverlap(record);
      if (!record.speaking && tokens(overlapText(record)).length >= 1) classify(record, reply, overlapText(record));
    };
    const delay = call.playback.boundaryDelay(reply);
    if (delay <= 0) pause();
    else record.boundaryTimer = call.timers.schedule(delay, pause);
  }

  /**
   * Stop the reply for a paused overlap that turned out to be an interruption. The candidate has often stopped speaking
   * by then (the vad end is what asked for the verdict), so no later vad end will end their turn: once the stop lands,
   * their words are answered the usual way, or, with none, the silence check is armed. In call-mx3sy1k6-oqnls6
   * (2026-11-30) "That's okay." stopped the interviewer mid-instructions and nothing answered it for 20 s.
   */
  function stopFromOverlap(record) {
    const reply = record.reply;
    if (overlap === record) overlap = null;
    endOverlapRecord(record);
    if (!reply || call.current !== reply) return;
    call.turnStartMs = record.startMs;
    call.candidateSpoke = true;
    call.playback.stopPlayback(reply, () => {
      if (call.speaking || call.phase !== 'listening' || call.current) return;
      if (call.words.candidateText()) call.scheduleTurnEnd(record.endMs ?? call.timers.helperTimelineMs());
      else call.silence.armSilence();
    });
  }

  /** Put a paused utterance back on air and forget the overlap that paused it. */
  function resumePlayback(record, reply) {
    if (record) record.paused = false;
    reply.audioPaused = false;
    attempt(() => audio.resume?.(reply.utteranceId));
    call.emit({ type: 'playback', state: 'resumed', utteranceId: reply.utteranceId });
    reply.positionAt = call.timers.now();
    call.playback.armFinishWatch(reply);
  }

  function onMaxPaused(record) {
    record.maxPausedTimer = null;
    if (!record.active || !record.paused) return;
    const reply = record.reply;
    if (!reply || call.current !== reply) { endOverlapRecord(record); return; }
    if (!reply.audioPaused) return; // a later sound's verdict put the reply back on air
    if (tokens(overlapText(record)).length === 0 && !clearInterruption(record)) {
      // Only a wordless noise paused the reply and nothing followed it: carry on speaking.
      if (overlap === record) overlap = null;
      resumePlayback(record, reply);
      if (record.speaking) { endOverlapRecord(record); return; }
      record.decision = 'continue'; // words the recogniser delivers later still are judged, over the reply playing on
      awaitOverlapWords(record);
      return;
    }
    // No decision in time: the pause counts as an interruption, and the call must not go quiet afterwards.
    stopFromOverlap(record);
  }

  function classify(record, reply, text) {
    const sentence = stripAudioTags(sentenceAt(reply, reply.positionMs));
    // The words often answer the sentence before ("give me a second" heard, "That's okay." said over the next one):
    // in call-mx3sy1k6-oqnls6, judged against the current sentence alone, that was taken for an interruption.
    const before = stripAudioTags(sentenceBefore(reply, reply.positionMs));
    const message = `${before ? `Interviewer sentence just before: '${before}'\n` : ''}Interviewer sentence being spoken: '${sentence}'\nCandidate's words: '${text}'\n`
      + 'Reply with exactly one word: acknowledgement or interruption.';
    const controller = new AbortController();
    classifierControllers.add(controller);
    let settled = false;
    let timer = null;
    const finish = verdict => {
      if (settled) return;
      settled = true;
      call.timers.unschedule(timer);
      classifierControllers.delete(controller);
      onVerdict(record, reply, verdict, text);
    };
    timer = call.timers.schedule(th.classifierTimeoutMs, () => { attempt(() => controller.abort()); finish('acknowledgement'); });
    Promise.resolve().then(() => live.classifier.turn(message, { signal: controller.signal })).then(
      result => finish(parseVerdict(result?.text)),
      error => {
        const wasSettled = settled;
        finish('acknowledgement');
        if (!wasSettled && !isCancel(error) && call.phase !== 'ended') call.replyRun.restart('classifier');
      },
    );
  }

  function storeAck(record, text) {
    call.pendingAcks.push(text);
    const startMs = Math.round(record.startMs ?? call.timers.helperTimelineMs());
    const endMs = Math.round(Math.max(startMs, record.endMs ?? call.timers.helperTimelineMs()));
    call.addEntry({ speaker: 'candidate', acknowledgement: true, text, startMs, endMs });
    call.emit({ type: 'acknowledgement', text });
  }

  /** The classifier answered for an overlap that was paused at a word boundary. */
  function pausedVerdict(record, reply, verdict, text) {
    if (!record.active) return;
    if (verdict === 'interruption') return stopFromOverlap(record);
    const pausedMs = record.pausedAt === null ? 0 : call.timers.now() - record.pausedAt;
    if (pausedMs > th.maxResumePauseMs) return cancelAfterPause(record, reply, text);
    call.timers.unschedule(record.maxPausedTimer);
    record.maxPausedTimer = null;
    storeAck(record, text);
    record.resumeTimer = call.timers.schedule(th.resumeDelayMs, () => {
      record.resumeTimer = null;
      record.active = false;
      if (call.current !== reply) return; // fence: a stale resume never touches a newer reply
      // A newer sound has the reply paused too and is still being judged: its own verdict resumes or stops it.
      if (overlapRecord && overlapRecord !== record && overlapRecord.paused && overlapRecord.reply === reply) return;
      resumePlayback(record, reply);
    });
  }

  /** The pause ran too long to resume in place: drop the rest and tell the main model where it stopped. */
  function cancelAfterPause(record, reply, text) {
    endOverlapRecord(record);
    call.playback.stopPlayback(reply, () => beginPausedAckTurn(text));
  }

  function beginPausedAckTurn(text) {
    if (call.phase === 'ended' || call.paused) return; // paused before the stop landed: the note of where it stopped is kept
    if (call.pendingInterruption?.reply) call.pendingInterruption = null; // the paused message already explains the stop
    call.replyRun.beginTurn({ immediate: true, candidates: [], text: '', pausedAck: text });
  }

  function onVerdict(record, reply, verdict, text) {
    if (call.phase === 'ended' || call.paused) return; // a verdict on speech from before a pause finds the overlap already ended
    // Judged as a paused reply only while it is still held: a later sound's verdict may have put it back on air.
    if (record.paused && reply.audioPaused && call.current === reply && reply.committed) return pausedVerdict(record, reply, verdict, text);
    const playing = call.current === reply && reply.committed;
    const finished = reply.done && !call.current && call.phase === 'listening';
    if (!playing && !finished) return;
    if (verdict !== 'interruption') return storeAck(record, text);
    if (playing) {
      call.playback.boundaryCancel(reply, () => { call.turnStartMs = record.startMs; call.candidateSpoke = true; }, () => {
        if (!call.speaking && call.phase === 'listening' && !call.current) call.scheduleTurnEnd(record.endMs);
      });
      return;
    }
    // The reply already finished: this is an ordinary candidate turn.
    call.candidateSpoke = true;
    call.turnStartMs = Math.min(call.turnStartMs, record.startMs);
    if (!call.speaking) call.scheduleTurnEnd(record.endMs);
  }

  /** The sound being heard over the reply now, or null. */
  const heard = () => overlap;

  /** The reply it was heard over is finished or stopped. */
  function release() {
    if (!overlap) return;
    endOverlapRecord(overlap);
    overlap = null;
  }

  /** New words: they may be what a waiting overlap needed, or make a clear interruption of one still sounding. */
  function onWords() {
    if (overlapWait && call.current === overlapWait.reply && tokens(overlapText(overlapWait)).length >= 1) {
      const record = overlapWait;
      overlapWait = null;
      call.timers.unschedule(record.timer);
      evaluateOverlap(record, record.reply);
    }
    const speakingOverlap = overlap?.speaking ? overlap : null;
    if (speakingOverlap && call.current && call.current === speakingOverlap.reply) {
      const count = tokens(overlapText(speakingOverlap)).length;
      if (speakingOverlap.paused) {
        if (count > th.interruptWords) stopFromOverlap(speakingOverlap); // a clear interruption while paused cancels as today
      } else if (speakingOverlap.decision === 'continue' && (count > th.interruptWords || (speakingOverlap.durationElapsed && count >= 1))) {
        immediateStop(speakingOverlap);
      }
    }
  }

  /** A pause: the sound is forgotten, and a reply it had paused plays on. */
  function dropForPause() {
    if (overlapWait) { call.timers.unschedule(overlapWait.timer); overlapWait = null; }
    overlap = null;
    if (overlapRecord) endOverlapRecord(overlapRecord);
    // The newest record may not be the one that paused it.
    if (call.current?.audioPaused && call.current.committed) resumePlayback(null, call.current);
  }

  /** The call is over. */
  function hangUp() {
    for (const controller of classifierControllers) attempt(() => controller.abort());
    classifierControllers.clear();
    release();
    overlapWait = null;
  }

  return { start: overlapStart, end: overlapEnd, heard, release, onWords, dropForPause, hangUp };
}
