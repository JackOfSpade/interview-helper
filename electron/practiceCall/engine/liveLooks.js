/**
 * Looks at the candidate's live speech: when a real interviewer might cut into it. A spoken answer (microphone, a line in
 * the candidate's voice included) that runs on gets looks: from cutInFirstMs after its first speech, then every
 * cutInEveryMs, the interviewer is asked whether to cut in. With sessions.watcher, a fast session answers <listen/> or
 * <cut-in who reason/> for the last few seconds of the answer instead; a yes starts a live look (the main session writes
 * the cut-in), whose commit, hold and stale rules are in cutIn.js.
 */
import { endsSentence, lastSentenceOf, stripAudioTags, tokens } from './spokenText.js';
import { isCancel, attempt } from './shared.js';

// A look at live speech that cannot be sent yet (a reply is being made, no words yet) is tried again this often.
const LIVE_LOOK_RETRY_MS = 1000;

export function createLiveLooks(call) {
  const { th, live, named, transcript, speakers, leadId, formatWatch, parseWatch } = call;
  const watcherOn = !!live.watcher; // the watcher decides when the interviewer cuts into live speech; without it the timed looks run, which only the unit suites and scripts use
  const watch = { running: false, token: 0, controller: null, lastStartAt: null, again: false, restart: null, veto: null, padSeen: null, screenSeen: null }; // the watcher's checks: one at a time; veto: the main's last <listen/> to a cut-in of this answer; padSeen: the pad text the watcher last received
  const entryReplies = new WeakMap(); // an interviewer's transcript entry -> the reply that spoke it
  let answerSince = null; // clock ms the candidate's live answer began (its first speech); null when no answer is going on
  let liveLookAt = null; // clock ms before which no further look at the live answer is sent

  /** The candidate's answer is over (consumed by a reply, or dropped by a pause): the next speech starts a new one. */
  function clearLiveAnswer() {
    answerSince = null;
    liveLookAt = null;
    call.timers.disarm('liveLook');
    cancelWatch();
    watch.lastStartAt = null;
    watch.again = false;
    call.timers.disarm('watch');
  }

  /** Live speech is going on: note when the answer began (its first word, else now) and arm the next look. */
  function armLiveLook() {
    if (call.phase === 'ended') return;
    if (answerSince === null) {
      const first = call.words.candidateText() ? call.timers.toClock(call.words.candidateSpan().startMs) : null;
      answerSince = Math.min(call.timers.now(), first ?? call.timers.now());
    }
    if (watcherOn) { armWatch(); return; }
    if (named.liveLook === null) call.timers.arm('liveLook', Math.max(0, Math.max(answerSince + th.cutInFirstMs, liveLookAt ?? -Infinity) - call.timers.now()), liveLook);
  }

  function liveLook() {
    if (call.phase === 'ended') return;
    if (!call.candidateSpoke || answerSince === null) { clearLiveAnswer(); return; }
    const dueAt = Math.max(answerSince + th.cutInFirstMs, liveLookAt ?? -Infinity);
    if (call.timers.now() < dueAt) { call.timers.arm('liveLook', dueAt - call.timers.now(), liveLook); return; }
    // Still speaking: the microphone is live, or the pause is shorter than the speculation point (a held pause is not).
    const still = call.speaking || (named.spec !== null && !call.audioHint);
    // Nobody is talking and nothing is on its way: the answer is over (a bare noise, or a turn that ended), so stop retrying.
    if (!still && !call.current && !call.cancelling && named.commit === null) { clearLiveAnswer(); return; }
    if (call.current || call.cancelling || call.paused || call.phase !== 'listening' || !still || !tokens(call.words.candidateText()).length) {
      call.timers.arm('liveLook', LIVE_LOOK_RETRY_MS, liveLook);
      return;
    }
    liveLookAt = call.timers.now() + th.cutInEveryMs;
    call.timers.arm('liveLook', th.cutInEveryMs, liveLook);
    const reply = call.replyRun.beginTurn({ text: call.words.candidateText(), channel: 'voice', immediate: true, liveLook: true, candidates: [] });
    afterLiveLook(reply);
  }

  /** What follows asking for a look at live speech, timed or watched. */
  function afterLiveLook(reply) {
    if (call.current !== reply) { if (!call.speaking && call.candidateSpoke) call.scheduleTurnEnd(call.lastVadEndMs); return; } // the voice would not open
    if (call.speaking) return;
    // The look began in a pause: if the pause lasts to the speculation point the look is dropped and the turn ends as usual.
    call.timers.arm('spec', th.speculateMs - call.timers.msSince(call.lastVadEndMs), lookPauseOver);
  }

  /** Still talking: the microphone is live, or the pause is shorter than the speculation point (a held pause is not). */
  const stillTalking = () => call.speaking || (named.spec !== null && !call.audioHint);

  function watchReady() {
    return watcherOn && call.phase === 'listening' && !call.paused && !call.current && !call.cancelling && call.candidateSpoke
      && answerSince !== null && tokens(call.words.candidateText()).length > 0 && stillTalking();
  }

  /** When the main declined this answer's last cut-in, the next watcher check waits (unless much new has been said). */
  function vetoBackoffUntil() {
    const veto = watch.veto;
    if (!veto || veto.answerAt !== answerSince) return -Infinity;
    if (tokens(call.words.candidateText()).length - veto.words >= th.watchVetoWords) return -Infinity;
    return veto.at + th.watchVetoBackoffMs;
  }

  /** Next check: the first at cutInFirstMs into the answer, then at least every watchEveryMs from the start of the last one. */
  const watchDueAt = () => Math.max(answerSince + th.cutInFirstMs, watch.lastStartAt === null ? -Infinity : watch.lastStartAt + th.watchEveryMs, vetoBackoffUntil());

  function armWatch() {
    if (!watcherOn || call.phase === 'ended' || answerSince === null || named.watch !== null || watch.running) return;
    const dueAt = watchDueAt();
    call.timers.arm('watch', Math.max(0, dueAt - call.timers.now()), onWatchDue);
  }

  function onWatchDue() {
    if (call.phase === 'ended') return;
    if (!call.candidateSpoke || answerSince === null) { clearLiveAnswer(); return; }
    const dueAt = watchDueAt();
    if (call.timers.now() < dueAt) { call.timers.arm('watch', dueAt - call.timers.now(), onWatchDue); return; }
    if (watch.running) { watch.again = true; return; }
    if (watchReady()) { runWatch('timer'); return; }
    // Nobody is talking and nothing is on its way: the answer is over, so stop retrying.
    if (!stillTalking() && !call.current && !call.cancelling && named.commit === null) { clearLiveAnswer(); return; }
    call.timers.arm('watch', LIVE_LOOK_RETRY_MS, onWatchDue);
  }

  /** A breath (a VAD end): the next check starts at once, or as soon as the one in flight returns. */
  function watchBreath() {
    if (!call.candidateSpoke || answerSince === null || call.timers.now() < answerSince + th.cutInFirstMs) return;
    if (call.timers.now() < vetoBackoffUntil()) return; // the main just declined a cut-in: the timer armed for the end of the back-off checks next
    if (watch.running) { watch.again = true; return; }
    if (!watchReady()) return;
    call.timers.disarm('watch');
    runWatch('breath');
  }

  /** The answer is over (or the call paused): an in-flight check's result is dropped. */
  function cancelWatch() {
    if (!watch.running) return;
    watch.token += 1;
    watch.running = false;
    watch.again = false;
    attempt(() => watch.controller?.abort());
    watch.controller = null;
  }

  /**
   * A finished reply that was only the quick reaction (a few words of taking it in): nothing the main session added, no
   * question in it, no plan question, no chat or control. It is not a question the candidate is answering, so the watcher
   * keeps the question before it. A reply with any words of its own beyond the reaction, or a "?", is not one.
   */
  function reactionOnly(reply) {
    if (!reply?.done || !reply.entry || !reply.ackText) return false;
    if (Number.isInteger(reply.planNumber) || reply.asked.length || reply.chats.length || reply.controls.length) return false;
    const said = stripAudioTags(reply.entry.text ?? '');
    return !/[?]/u.test(said) && tokens(said).length <= tokens(reply.ackText).length;
  }

  /** The question this answer is for: the last interviewer line before it, who asked it and its plan number (a bare reaction is not one). */
  function watchQuestion() {
    let skipped = false;
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
      const entry = transcript[index];
      if (entry.speaker !== 'interviewer' || entry.channel === 'chat' || entry.overlay || !entry.text) continue;
      const reply = entryReplies.get(entry);
      if (reactionOnly(reply) && transcript.slice(0, index).some(item => item.speaker === 'interviewer' && item.channel !== 'chat' && !item.overlay && item.text)) { skipped = true; continue; }
      const segment = entry.segments?.at(-1);
      // Past a reaction the number is that line's own (latestPlanNumber was reset by the reaction); otherwise as before.
      const number = skipped ? (Number.isInteger(reply?.planNumber) ? reply.planNumber : null) : call.latestPlanNumber;
      return { text: stripAudioTags(segment?.text ?? entry.text), askedBy: segment?.speakerId ?? entry.speakerId ?? leadId, number };
    }
    return { text: '', askedBy: leadId, number: call.latestPlanNumber };
  }

  function runWatch(trigger) {
    if (!watchReady()) { armWatch(); return; }
    if (watch.running) { watch.again = true; return; }
    const text = call.words.candidateText();
    if (call.timers.now() < vetoBackoffUntil()) { armWatch(); return; }
    const question = watchQuestion();
    const heardText = call.words.asHeard(text); // a line in the candidate's injected voice as its words, not the recogniser's
    const mostRecent = lastSentenceOf(heardText);
    const veto = watch.veto?.answerAt === answerSince ? watch.veto : null;
    // The interviewers watch the candidate type, also while they talk: the watcher gets the open pad whenever it
    // changed since its last look (the session keeps what it saw), so a cut-in can come from the code as well.
    const padShown = call.padState.open && call.padText && call.padText !== watch.padSeen ? call.padText : null;
    // The screen the interviewer shares goes once, and again only when it changes.
    const screenKey = call.screenShown ? `${call.screenShown.title}\n${call.screenShown.content}` : null;
    const screenNew = screenKey !== null && screenKey !== watch.screenSeen ? { title: call.screenShown.title, content: call.screenShown.content } : null;
    let message;
    try {
      message = formatWatch({
        elapsedMs: call.timers.elapsed(), questionText: question.text, questionNumber: question.number, ...(question.number === null && call.lastPlanNumber !== null ? { lastPlanNumber: call.lastPlanNumber } : {}),
        askedBy: question.askedBy, answerText: heardText, answerMs: Math.max(0, call.timers.now() - answerSince), mostRecent,
        ...(veto ? { declined: { reason: veto.reason, agoMs: Math.max(0, call.timers.now() - veto.at), count: veto.count } } : {}),
        ...(padShown !== null ? { padText: padShown } : {}),
        ...(screenNew ? { screen: screenNew } : {}),
      });
    } catch { message = null; }
    if (typeof message !== 'string' || !message) { armWatch(); return; }
    if (padShown !== null) watch.padSeen = padShown;
    if (screenNew) watch.screenSeen = screenKey;
    const controller = new AbortController();
    watch.running = true;
    watch.again = false;
    watch.lastStartAt = call.timers.now();
    watch.controller = controller;
    watch.token += 1;
    const token = watch.token;
    const answerAt = answerSince;
    const startedAt = call.timers.now();
    const snapshotWords = tokens(text).length;
    let settled = false;
    let timer = null;
    const finish = parsed => {
      if (settled) return;
      settled = true;
      call.timers.unschedule(timer);
      if (call.phase === 'ended' || watch.token !== token) return; // cancelled: the answer is over
      watch.running = false;
      watch.controller = null;
      const decision = parsed && (parsed.decision === 'cut-in' || parsed.decision === 'listen') ? parsed : { decision: 'listen', who: null, reason: null };
      const ready = answerSince === answerAt && watchReady();
      call.emit({
        type: 'watch', ms: Math.round(call.timers.now() - startedAt), decision: decision.decision, who: decision.who ?? null, reason: decision.reason ?? null, ...(decision.decision === 'cut-in' ? { when: decision.when === 'sentence-end' ? 'sentence-end' : 'now' } : {}),
        wordsSinceSnapshot: Math.max(0, tokens(call.words.candidateText()).length - snapshotWords), trigger, ...(ready ? {} : { ignored: true }),
      });
      if (!ready) { watch.again = false; if (answerSince === answerAt) armWatch(); return; }
      if (decision.decision === 'cut-in') { watch.again = false; startWatchedLook(decision, question.askedBy, heardText); return; }
      // A breath came while this one ran: the check it owed starts as soon as this one returns. A failed or timed-out
      // check never chains straight into another one (review 2026-11-21: a slow watcher ran back to back): the
      // periodic schedule decides when the next one goes.
      if (watch.again && !failed) { watch.again = false; runWatch('again'); return; }
      watch.again = false;
      if (failed) watch.lastStartAt = call.timers.now(); // after a failure the next check waits a full watchEveryMs
      armWatch();
    };
    let failed = false;
    timer = call.timers.schedule(th.watchTimeoutMs, () => { failed = true; attempt(() => controller.abort()); finish(null); });
    Promise.resolve(watch.restart).then(() => live.watcher.turn(message, { signal: controller.signal })).then(
      result => finish(parseWatch(result?.text)),
      error => {
        const crashed = !settled && !isCancel(error) && call.phase !== 'ended';
        failed = true;
        watch.padSeen = null; // it may not have taken the look in: the pad goes again with the next one
        watch.screenSeen = null;
        // The restart is in flight before anything can start the next check, so that check waits for it; one at a time.
        if (crashed && !watch.restart) {
          const restarting = Promise.resolve(call.replyRun.restart('watcher')).catch(() => false);
          watch.restart = restarting;
          restarting.then(() => { if (watch.restart === restarting) watch.restart = null; });
        }
        finish(null);
      },
    );
  }

  /** The watcher said a real interviewer would cut in: the main session gets a look and writes it as that person. */
  function startWatchedLook(decision, askedBy, judgedText) {
    let id = leadId;
    if (speakers) id = call.panel.onCall(decision.who) ? decision.who : (call.panel.onCall(askedBy) ? askedBy : leadId);
    const name = call.panel.castMember(id)?.name;
    const text = call.words.candidateText();
    const reply = call.replyRun.beginTurn({
      text, channel: 'voice', immediate: true, liveLook: true, candidates: [], watched: true,
      mostRecent: lastSentenceOf(call.words.asHeard(text)), cutInBy: { id, ...(name ? { name } : {}), reason: decision.reason ?? undefined, when: decision.when === 'sentence-end' ? 'sentence-end' : 'now' },
    });
    // What the watcher judged (the words it was shown: for an injected line the recogniser can still be a sentence behind
    // them, and its text ended the sentence before): when that already ended a sentence, the moment it meant for "sentence-end" has passed.
    if (call.current === reply && judgedText !== undefined) { reply.judgedWords = tokens(judgedText).length; reply.judgedEndsSentence = endsSentence(judgedText); }
    afterLiveLook(reply);
  }

  /** The candidate paused: a cut-in that was held for the breath goes out now; a look still being written waits out the pause. */
  function holdLookThroughBreath() {
    const reply = call.current;
    call.tryCommit(reply);
    if (call.current !== reply || reply.committed) return;
    call.timers.arm('spec', th.speculateMs, lookPauseOver);
  }

  function lookPauseOver() {
    dropLiveLook();
    if (!call.current && !call.speaking && !call.paused && call.phase === 'listening' && call.candidateSpoke) call.scheduleTurnEnd(call.lastVadEndMs);
  }

  /** The look is at speech that is still going on, never answered as a finished turn: drop it when the candidate stops. */
  function dropLiveLook(markNotSpoken = true, reason = 'look-dropped') {
    if (call.current?.liveLook && !call.current.committed) call.replyRun.discardPending(markNotSpoken, reason);
  }

  /** The candidate was held up by a pause: the time it took is not time they spent answering. */
  const holdAnswerClock = ms => { if (answerSince !== null) answerSince += ms; };

  /** The answer stays open (its start, its words, candidateSpoke); only its looks stop until the candidate speaks again. */
  function stopLooks() {
    liveLookAt = null;
    call.timers.disarm('liveLook');
    watch.again = false;
    call.timers.disarm('watch');
  }

  /** The main declined a cut-in the watcher asked for: remember it so the watcher backs off and is told. */
  function noteDeclined(reply) {
    if (reply.watched && reply.liveLook && answerSince !== null) {
      watch.veto = { answerAt: answerSince, at: call.timers.now(), words: tokens(call.words.candidateText()).length, reason: reply.cutInInfo?.reason ?? null, count: (watch.veto?.answerAt === answerSince ? watch.veto.count : 0) + 1 };
    }
  }

  /** Once the declined cut-in is dropped, the next check is armed; it waits out the back-off. */
  function armAfterDecline(reply) {
    if (watch.veto && reply.watched && reply.liveLook) armWatch();
  }

  /** A cut-in was dropped as out of date: ask the watcher again at once. */
  function checkAgain() {
    if (watcherOn && answerSince !== null) { call.timers.disarm('watch'); runWatch('stale'); }
  }

  /** An interviewer's line is in the transcript: the watcher's question is read from it. */
  const noteSpoken = reply => { entryReplies.set(reply.entry, reply); };

  /** Pad text the interviewer knows already, so the watcher is not shown it as the candidate's work. */
  const notePadSeen = text => { watch.padSeen = text; };

  /** A breath (a VAD end), for the watcher. */
  const breath = () => { if (watcherOn) watchBreath(); };

  /** The call is over. */
  function hangUp() {
    attempt(() => watch.controller?.abort());
    watch.controller = null; watch.running = false;
  }

  return { clearLiveAnswer, armLiveLook, holdLookThroughBreath, dropLiveLook, cancelWatch, holdAnswerClock, stopLooks, noteDeclined, armAfterDecline, checkAgain, noteSpoken, notePadSeen, breath, hangUp };
}
