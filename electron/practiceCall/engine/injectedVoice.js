/**
 * The candidate's voice, injected into the microphone. A sent chat message is synthesised in the candidate's voice and
 * mixed into the microphone signal (after echo cancellation, before level, vad, the recogniser and candidate.wav), and
 * the candidate hears it through a monitor. From there it is the candidate speaking: vad and transcript events, the turn
 * end, Smart Turn, live looks, overlap and interruption rules and the ear all run on the microphone path. This part only
 * runs the line itself: synthesis and retry, the queue behind it, the chat sync, yielding to an interviewer like a person,
 * pause and hang-up. A sent message is never passed on as text: a helper that will not take the line makes it a lost one.
 */
import { chatIdsOf, heardByMessage, heardFor, stripAudioTags, tokens } from './spokenText.js';
import { CANCEL_WAIT_MS, FINISH_SLACK_MS, clamp, attempt } from './shared.js';

export function createInjectedVoice(call) {
  const { th, audio, newId, candidateVoice, random, named } = call;

  const injectMode = () => !!candidateVoice && attempt(() => audio.canInject?.()) === true;

  function injectTyped(item) {
    call.injectQueue.push(item);
    if (!call.injecting) startInject();
  }

  /**
   * Synthesise every queued message as one line and mix it into the microphone as the voice delivers it. During a
   * pause the line is still made, but held: its audio is kept until the resume (releaseHeld), so a line readied
   * while paused plays the moment the call goes on, and the window knows it is ready (state 'ready').
   */
  function startInject(tries = 1) {
    if (!call.injectQueue.length || call.injecting || call.phase === 'ended') return;
    const texts = call.injectQueue;
    call.injectQueue = [];
    const line = texts.map(entry => entry.text).join(' ');
    const utterance = {
      utteranceId: newId(), texts, text: line, tries, words: [], positionMs: 0, positionAt: null, audioBytes: 0, sampleRate: null,
      gotAudio: false, sent: false, voiceDone: false, started: false, startMs: null, ending: false, overInterviewer: false, extraTexts: [],
      holding: call.paused && !call.pause.quiet(), heldAudio: [], // the wand's quiet pause ends as its line is ready, so it holds nothing
      ctl: new AbortController(), stream: null, startTimer: null, finishTimer: null, cancelWait: null, yieldTimer: null, boundaryTimer: null,
    };
    let stream;
    try {
      stream = candidateVoice.open({ utteranceId: utterance.utteranceId, text: line, signal: utterance.ctl.signal });
    } catch {
      return injectLost(texts, tries);
    }
    call.injecting = utterance;
    // Timers from a live pause just before this line must not fire while it plays (its first sound may be a moment away).
    // The turn end they stood for is then owed, like one from a vad end during the line.
    if (named.spec !== null || named.commit !== null) call.injectTurn = true;
    call.timers.disarm('spec');
    call.timers.disarm('commit');
    utterance.stream = stream;
    utterance.sampleRate = stream.sampleRate;
    stream.onAudio(buffer => {
      if (call.injecting !== utterance || utterance.ending || !buffer?.length) return;
      if (!utterance.gotAudio) {
        utterance.gotAudio = true;
        // The line is ready to be heard: playing next, or held for the resume.
        call.emit({ type: 'candidate-voice', state: 'ready', injected: true, held: utterance.holding, chatIds: chatIdsOf(utterance.texts) });
        call.pause.endQuiet();
      }
      if (utterance.holding) { utterance.heldAudio.push(buffer); return; }
      sendInjectAudio(utterance, buffer);
    });
    stream.onWords(list => { if (call.injecting === utterance && Array.isArray(list)) utterance.words.push(...list); });
    utterance.startTimer = call.timers.schedule(th.candidateVoiceStartMs, () => { if (!utterance.gotAudio) injectFailed(utterance); });
    Promise.resolve(stream.done).then(() => injectVoiceDone(utterance, false), () => injectVoiceDone(utterance, true));
    call.emit({ type: 'candidate-voice', state: 'speaking', chars: line.length, injected: true });
  }

  /** Hand a piece of the line to the helper, opening the line with its first piece. False when the helper refused it. */
  function sendInjectAudio(utterance, buffer) {
    if (!utterance.sent) {
      utterance.sent = true;
      // A rate the helper cannot take (inject returns false) is a voice that failed, like one that sent nothing.
      if (attempt(() => audio.inject(utterance.utteranceId, utterance.sampleRate)) === false) { utterance.sent = false; injectFailed(utterance); return false; }
    }
    utterance.audioBytes += buffer.length;
    attempt(() => audio.injectAudio(utterance.utteranceId, buffer));
    return true;
  }

  /** The pause is over: a line held for it is played from its start, with everything it already has. */
  function releaseHeld(utterance) {
    if (call.injecting !== utterance || !utterance.holding || utterance.ending) return;
    utterance.holding = false;
    const held = utterance.heldAudio;
    utterance.heldAudio = [];
    for (const buffer of held) if (!sendInjectAudio(utterance, buffer)) return;
    if (utterance.voiceDone) {
      attempt(() => audio.injectEnd(utterance.utteranceId));
      armInjectWatch(utterance);
    }
  }

  function dropInject(utterance) {
    for (const key of ['startTimer', 'finishTimer', 'cancelWait', 'yieldTimer', 'boundaryTimer']) { call.timers.unschedule(utterance[key]); utterance[key] = null; }
    attempt(() => utterance.ctl.abort());
    attempt(() => utterance.stream?.cancel());
  }

  /** The voice has sent everything it will: tell the helper the line is complete (it ends once every sample is mixed). */
  function injectVoiceDone(utterance, failed) {
    if (call.injecting !== utterance || utterance.ending) return;
    utterance.voiceDone = true;
    if (!utterance.gotAudio) return injectFailed(utterance);
    if (failed) call.emit({ type: 'error', code: 'candidate-voice-failed' });
    if (utterance.holding) return; // ended on the resume (releaseHeld), once its audio has gone to the helper
    attempt(() => audio.injectEnd(utterance.utteranceId));
    armInjectWatch(utterance);
  }

  function armInjectWatch(utterance) {
    call.timers.unschedule(utterance.finishTimer);
    utterance.finishTimer = null;
    if (call.injecting !== utterance || !utterance.voiceDone || utterance.ending) return;
    utterance.finishTimer = call.timers.schedule(call.voiceOut.remainingMs(utterance) + FINISH_SLACK_MS, () => {
      call.emit({ type: 'error', code: 'playback-stalled' });
      stopInjected(utterance);
    });
  }

  /** No sound came out of the line (or the helper refused it): the line is tried once more, then lost. */
  function injectFailed(utterance) {
    if (call.injecting !== utterance) return;
    call.injecting = null;
    const yielding = utterance.yieldTimer !== null;
    dropInject(utterance);
    if (utterance.sent) attempt(() => audio.injectCancel(utterance.utteranceId, 0));
    injectLost(utterance.texts, utterance.tries);
    if (yielding) yieldInjected(); // the second try gives way to the interviewer as the first would have
  }

  /**
   * A line disarms the commit of a reply still being prepared (startInject), as a pause does. When the line ends
   * without being heard (during a pause: at the resume), that reply is still the answer to what the candidate said: it goes out as soon as it has audio.
   */
  function releaseUncommittedReply() {
    if (call.injecting || call.paused || call.speaking || !call.current || call.current.committed || named.commit !== null) return false;
    call.current.commitDue = true;
    call.tryCommit(call.current);
    return true;
  }

  /**
   * A vad end that came while a line was still playing armed nothing (scheduleTurnEnd). When that line ends without
   * being heard whole (cut, stalled or lost), the candidate's turn still has to end: it is scheduled now, the usual
   * way, turn model included, since a cut line is not known to be a finished thought.
   */
  function resumeDeferredTurnEnd() {
    if (!call.injectTurn || call.injecting || call.paused || call.phase !== 'listening' || call.current || call.speaking || call.lastVadEndMs === null) return false;
    if (named.spec !== null || named.commit !== null || !call.words.candidateText()) return false;
    call.scheduleTurnEnd(call.lastVadEndMs);
    return true;
  }

  /**
   * The interviewer only ever hears the candidate: a sent message is never passed on as text. A line the voice could
   * not say is tried once more; after that it is lost, like speech on a line that dropped, and the candidate is told
   * (the message stays in their chat history to send again).
   */
  function injectLost(texts, tries) {
    if (call.phase === 'ended') return;
    if (tries < 2) {
      call.injectQueue = [...texts, ...call.injectQueue];
      return startInject(tries + 1);
    }
    call.emit({ type: 'error', code: 'candidate-voice-failed', chatIds: chatIdsOf(texts) });
    if (call.injectQueue.length) return startInject();
    call.pause.endQuiet();
    if (releaseUncommittedReply() || resumeDeferredTurnEnd()) return;
    call.silence.armSilence();
  }

  function onInject(event) {
    const utterance = call.injecting;
    if (!utterance || utterance.utteranceId !== event.utteranceId) return;
    call.timers.noteHelperTime(event.atMs);
    if (event.state === 'position') {
      if (Number.isFinite(event.positionMs)) utterance.positionMs = event.positionMs;
      utterance.positionAt = call.timers.now();
      armInjectWatch(utterance);
      return;
    }
    if (event.state === 'started') {
      if (utterance.started) return;
      utterance.started = true;
      utterance.startMs = Number.isFinite(event.atMs) ? Math.round(event.atMs) : call.timers.helperTimelineMs();
      utterance.positionAt = call.timers.now();
      call.timers.unschedule(utterance.startTimer);
      utterance.startTimer = null;
      // A line sent while an interviewer is already speaking is talking over them on purpose. One sent before they began
      // is giving way to them already (yieldInjected): it is stopped like any line (call-mwunu4jr).
      utterance.overInterviewer = !!(call.current && call.current.playbackStarted) && !utterance.yieldTimer;
      armInjectWatch(utterance);
      call.emit({ type: 'candidate-voice', state: 'started', injected: true, chatIds: chatIdsOf(utterance.texts) });
      return;
    }
    if (event.state === 'finished') return endInjected(utterance, Infinity);
    // A cancel the wrapper made itself (backpressure) does not know how far the helper got: the last position stands.
    if (event.state === 'cancelled') return endInjected(utterance, event.reason ? utterance.positionMs : event.positionMs);
  }

  /** A person's reaction time before giving way to someone who started speaking (candidateYieldMinMs..MaxMs). */
  function yieldDelayMs() {
    const span = Math.max(0, th.candidateYieldMaxMs - th.candidateYieldMinMs);
    return th.candidateYieldMinMs + clamp(Number(random()) || 0, 0, 1) * span;
  }

  /**
   * An interviewer reply has started playing: a line the candidate was already in the middle of makes them stop like a
   * person. They carry on for a reaction time, then to the end of the word being said, then stop with a short fade.
   * A line that began over an interviewer is never stopped here: the interruption rules decide.
   */
  function yieldInjected(delay = yieldDelayMs()) {
    const utterance = call.injecting;
    if (!utterance || utterance.holding || utterance.ending || utterance.overInterviewer || utterance.yieldTimer || utterance.boundaryTimer) return;
    utterance.yieldTimer = call.timers.schedule(delay, () => {
      utterance.yieldTimer = null;
      if (call.injecting !== utterance || utterance.ending) return;
      if (!utterance.started) return holdBackInjected(utterance);
      utterance.boundaryTimer = call.playback.afterWordBoundary(utterance, () => {
        utterance.boundaryTimer = null;
        if (call.injecting !== utterance) return;
        utterance.yielded = true;
        stopInjected(utterance);
      });
    });
  }

  /**
   * A line not begun when an interviewer took the floor is not started over them. A wand line is left unsaid, since it
   * was written before they spoke (the wand is pressed again to answer); words the candidate typed wait until the
   * interviewer has finished (finishReply). When nobody is speaking any more the line simply goes on.
   */
  function holdBackInjected(utterance) {
    if (!call.current?.playbackStarted) return;
    if (utterance.texts.every(entry => entry.generated)) {
      utterance.yielded = true;
      stopInjected(utterance);
      return;
    }
    call.injecting = null;
    dropInject(utterance);
    if (utterance.sent) attempt(() => audio.injectCancel(utterance.utteranceId, 0));
    call.injectQueue = [...utterance.texts, ...call.injectQueue];
  }

  /** Stop the line now with a short fade; the helper reports where it stopped (or the estimate stands). */
  function stopInjected(utterance) {
    if (call.injecting !== utterance || utterance.ending) return;
    utterance.ending = true;
    for (const key of ['startTimer', 'finishTimer', 'yieldTimer', 'boundaryTimer']) { call.timers.unschedule(utterance[key]); utterance[key] = null; }
    attempt(() => utterance.ctl.abort());
    attempt(() => utterance.stream?.cancel());
    if (!utterance.sent) return endInjected(utterance, utterance.positionMs);
    attempt(() => audio.injectCancel(utterance.utteranceId, th.candidateYieldFadeMs));
    utterance.cancelWait = call.timers.schedule(CANCEL_WAIT_MS + th.candidateYieldFadeMs, () => endInjected(utterance, utterance.started ? call.voiceOut.livePosition(utterance) : utterance.positionMs));
  }

  /** A pause drops speech: the line and everything queued behind it stop, and their chat entries are cut where they stand. */
  function stopInjection() {
    const queued = call.injectQueue;
    call.injectQueue = [];
    if (call.injecting) { call.injecting.extraTexts = [...call.injecting.extraTexts, ...queued]; stopInjected(call.injecting); return; }
    if (queued.length) call.emit({ type: 'candidate-voice', state: 'cut', heardChars: 0, injected: true, messages: heardByMessage(queued, '') });
  }

  /** The helper says the line is over: mixed to the end (positionMs Infinity) or cut at positionMs. */
  function endInjected(utterance, positionMs) {
    if (call.injecting !== utterance) return;
    call.injecting = null;
    dropInject(utterance);
    const heard = stripAudioTags(heardFor(utterance, Number.isFinite(positionMs) ? positionMs : utterance.positionMs));
    const whole = positionMs === Infinity || (!utterance.extraTexts.length && tokens(heard).length >= tokens(stripAudioTags(utterance.text)).length && tokens(heard).length > 0);
    const heardWords = whole ? stripAudioTags(utterance.text) : heard;
    if (utterance.started && Number.isFinite(utterance.startMs) && heardWords.trim()) {
      call.words.noteLineHeard({ startMs: utterance.startMs, endMs: Math.max(utterance.startMs, call.timers.helperTimelineMs()), text: heardWords.replace(/\s+/gu, ' ').trim(), ...(whole ? {} : { next: tokens(stripAudioTags(utterance.text))[tokens(heard).length] ?? '' }) });
    }
    call.emit({
      type: 'candidate-voice', state: whole ? 'finished' : 'cut', injected: true, heardChars: whole ? utterance.text.length : heard.length,
      ...(whole ? { chatIds: chatIdsOf(utterance.texts) } : { messages: heardByMessage([...utterance.texts, ...utterance.extraTexts], heard) }),
    });
    // The line reached its end before the cancel did: what was dropped from behind it is still unsaid.
    if (whole && utterance.extraTexts.length) call.emit({ type: 'candidate-voice', state: 'cut', injected: true, heardChars: 0, messages: heardByMessage(utterance.extraTexts, '') });
    if (whole) {
      call.injectFinishedAt = call.timers.now();
      // The line's last vad end came while it was still playing (scheduleTurnEnd armed nothing then), or the turn model
      // scored it before it finished: a line heard whole is a finished turn, so the timers start on the normal schedule,
      // measured from that vad end. More lines waiting to be said mean the candidate is not done.
      const deferred = call.injectTurn && named.spec === null && named.commit === null;
      const hinted = call.audioHint && named.spec !== null;
      if ((deferred || hinted) && !call.injectQueue.length && !call.paused && call.phase === 'listening' && !call.current && !call.speaking && call.lastVadEndMs !== null) {
        call.audioHint = false;
        call.injectTurn = true;
        call.armTurnEnd(call.lastVadEndMs);
      }
    }
    if (call.phase === 'ended') return;
    // A wand line sent during the pause, while this one was still being cut for it: it is made now and held.
    if (call.paused) { if (call.injectQueue.length) startInject(); return; }
    // A person who gave way to an interviewer does not start the next thing they meant to say over them: the rest
    // waits until the interviewer has finished (finishReply starts it).
    if (call.injectQueue.length && !(utterance.yielded && call.current)) return startInject();
    // The microphone path takes it from here: a turn ends on the vad end; if nothing was recognised the call waits as ever.
    if (!whole && (releaseUncommittedReply() || resumeDeferredTurnEnd())) return;
    if (call.phase === 'listening') call.silence.armSilence();
  }

  /** The injected line being spoken still has a tenth or more of its words to say, or more lines wait behind it. */
  function injectedMoreToSay() {
    const line = call.injecting;
    if (!line || !line.started || line.ending) return false;
    if (call.injectQueue.length) return true;
    const sent = tokens(stripAudioTags(line.text)).length;
    return sent > 0 && line.words.length > 0 && tokens(stripAudioTags(heardFor(line, call.voiceOut.livePosition(line)))).length / sent < 0.9;
  }

  /** The call is over: the line and everything queued behind it are dropped. */
  function hangUp() {
    if (call.injecting) {
      const line = call.injecting;
      call.injecting = null;
      call.injectQueue = [];
      dropInject(line);
      if (line.sent) attempt(() => audio.injectCancel(line.utteranceId, th.candidateYieldFadeMs));
    }
  }

  return { injectMode, injectTyped, startInject, releaseHeld, releaseUncommittedReply, onInject, yieldDelayMs, yieldInjected, stopInjection, injectedMoreToSay, hangUp };
}
