/** A cut-in on live speech: held for a breath or a sentence end, dropped when out of date, and protected once it is on air. */
import { endsSentence, sentencesOver, tokens } from './spokenText.js';

export function createCutIn(call) {
  const { th } = call;
  let liveCut = null; // { reply, entry, fromMs, timer }: the interviewer cut into live speech; the trailing speech is protected

  const wordsSinceLook = reply => Math.max(0, tokens(call.words.candidateText()).length - reply.snapshotWords);

  /** A watched cut-in is about something said too long ago: many words and several seconds since the look began (or very many words). */
  const cutInIsStale = reply => {
    const fresh = wordsSinceLook(reply);
    return fresh > th.cutInStaleHardWords || (fresh > th.cutInStaleWords && call.timers.now() - reply.spec.at > th.cutInStaleMs);
  };

  /** Drop a cut-in that is about something said too long ago, and ask the watcher again at once. Returns false: nothing to commit. */
  function dropStaleCutIn(reply, extra = {}) {
    call.emit({ type: 'cut-in', state: 'stale', ...(reply.cutInInfo ?? {}), ...extra, wordsSinceSnapshot: wordsSinceLook(reply) });
    call.replyRun.discardPending(true, 'stale-cut-in');
    call.looks.checkAgain();
    return false;
  }

  /**
   * The watcher chose when the person comes in (cutInInfo.when), from how they interrupt. "now": at the next breath, at
   * most cutInHoldMs. "sentence-end": once what was heard ends a sentence (a final ending in . ? ! during the hold, the
   * first word after such an end, or a breath after it), at most cutInSentenceMaxMs, after which it comes in at the next breath as "now" does.
   * A cut-in the watcher asked for is ready to commit: this returns whether to. While the candidate is mid-sentence it waits
   * for the next breath (the VAD end commits it), at most cutInHoldMs; then, if more than cutInStaleWords words have been said
   * since the look began, it is about something said sentences ago: dropped unspoken, and the watcher is asked again at once.
   * Both are judged only from what the microphone path hears, so the injected voice is treated exactly as live speech
   * (owner's request: the AI voice stands in for a real one, nothing special about it). Only a cut-in still fresh when the
   * hold begins waits; one already stale goes the "now" way and is dropped there. Words said while waiting for the
   * sentence end are expected, so they never make it stale.
   */
  function gateWatchedCutIn(reply) {
    const info = reply.cutInInfo ?? {};
    // The sentence the watcher judged was already over when it answered: waiting for "the end of the sentence" would
    // release it into whatever is said next. Once speech has resumed it is about something said before, so it is dropped
    // and the watcher asked again; if they have not spoken on, it goes the "now" way (at the next breath).
    const sentenceOver = info.when === 'sentence-end' && !reply.sentenceHeld && reply.judgedEndsSentence;
    if (sentenceOver && !call.paused && tokens(call.words.asHeard(call.words.candidateText())).length > reply.judgedWords) {
      return dropStaleCutIn(reply, { dropped: 'sentence-over' });
    }
    if (info.when === 'sentence-end' && !sentenceOver && !call.paused && !reply.sentenceGaveUp) {
      if (!reply.sentenceHeld && !cutInIsStale(reply)) {
        reply.sentenceHeld = true;
        reply.heldSentences = sentencesOver(call.words.candidateText());
        reply.holdAt ??= call.timers.now();
        reply.sentenceTimer = call.timers.schedule(th.cutInSentenceMaxMs, () => {
          reply.sentenceTimer = null;
          reply.sentenceGaveUp = true; // no sentence end heard in time: the next breath
          call.tryCommit(reply);
        });
        call.emit({ type: 'cut-in', state: 'held', until: 'sentence-end', ...info, wordsSinceSnapshot: wordsSinceLook(reply) });
      }
      if (reply.sentenceHeld && !reply.sentenceGaveUp) {
        const over = reply.sentenceDone || (!call.speaking && endsSentence(call.words.candidateText()));
        if (!over) return false;
        call.timers.unschedule(reply.sentenceTimer);
        reply.sentenceTimer = null;
        call.timers.unschedule(reply.holdTimer);
        reply.holdTimer = null;
        return true;
      }
    }
    if (call.speaking && !call.paused) {
      if (reply.holdAt === null || (reply.sentenceGaveUp && reply.holdTimer === null && !reply.breathHeld)) {
        reply.holdAt ??= call.timers.now();
        reply.breathHeld = true;
        reply.holdTimer = call.timers.schedule(th.cutInHoldMs, () => { reply.holdTimer = null; call.tryCommit(reply); });
        call.emit({ type: 'cut-in', state: 'held', ...info, wordsSinceSnapshot: wordsSinceLook(reply) });
      }
      if (reply.holdTimer !== null) return false;
    }
    call.timers.unschedule(reply.holdTimer);
    reply.holdTimer = null;
    if (cutInIsStale(reply) && !reply.sentenceHeld) {
      return dropStaleCutIn(reply);
    }
    return true;
  }

  /** The candidate's trailing speech is protected: it cannot stop, pause, floor-bid or classify against this cut-in. */
  const liveCutProtects = reply => !!liveCut && liveCut.reply === reply && call.current === reply;

  /** The cut-in has committed over live speech: the words so far are an entry, and speech that follows is added to it. */
  function openLiveCut(reply, entry, fromMs) {
    if (liveCut) call.timers.unschedule(liveCut.timer);
    liveCut = { reply, entry, fromMs, timer: null };
    call.markTurnConsumed();
    armLiveCutEnd();
  }

  function armLiveCutEnd() {
    if (!liveCut) return;
    call.timers.unschedule(liveCut.timer);
    liveCut.timer = call.timers.schedule(th.cutInYieldMs, endLiveCut);
  }

  /**
   * The cut-in is over (played out, or cut off itself): its protected window closes with it, so words said after this
   * are a new answer, never added to the cut-off entry (call-review 2026-11-21: a short "Go on." finished inside the
   * window and the start of the answer was swallowed into the old entry). Returns 'speaking' when the candidate is
   * talking now, 'ended' when they already said something since and stopped, else null.
   */
  function liveCutOver(reply) {
    if (!liveCut || liveCut.reply !== reply) return null;
    call.timers.unschedule(liveCut.timer);
    liveCut = null;
    if (call.speaking && !call.paused) { call.words.split(call.turnStartMs); call.candidateSpoke = true; call.looks.clearLiveAnswer(); call.looks.armLiveLook(); return 'speaking'; }
    if (!call.paused && tokens(call.words.candidateText()).length) { call.candidateSpoke = true; return 'ended'; }
    return null;
  }

  /** The trailing words join the candidate's cut-off entry; the next turn starts after them. */
  function syncLiveCut() {
    if (!liveCut) return;
    const text = call.words.candidateText(liveCut.fromMs, item => !call.words.brokenOffWord(item));
    if (text) {
      liveCut.entry.text = text;
      liveCut.entry.endMs = Math.max(liveCut.entry.endMs, call.words.candidateSpan(liveCut.fromMs).endMs);
    }
    call.markTurnConsumed();
  }

  /**
   * The protected window is over. Speech that is still going is a candidate pushing back: an ordinary overlap judged by
   * the usual rules, measured from here. If the cut-in is already over, the candidate carries on with a new answer.
   */
  function endLiveCut() {
    const cut = liveCut;
    if (!cut || call.current !== cut.reply) return; // a cut-in that is over closed its window itself (liveCutOver)
    syncLiveCut();
    liveCut = null;
    call.timers.unschedule(cut.timer);
    if (!call.speaking || call.paused) return;
    const atMs = call.offset === null ? call.timers.helperTimelineMs() : call.timers.now() - call.offset;
    call.words.split(atMs);
    if (call.current === cut.reply && cut.reply.committed) { if (!call.overlap.heard()) call.overlap.start(atMs); return; }
    if (!call.current) { call.candidateSpoke = true; call.timers.disarm('silence'); call.looks.armLiveLook(); }
  }

  /** Playback of a reply began: a cut-in's protected window runs from when it is heard. */
  const onAir = reply => { if (liveCut?.reply === reply) armLiveCutEnd(); };

  /** The call is over. */
  const hangUp = () => { liveCut = null; };

  return { wordsSinceLook, gate: gateWatchedCutIn, protects: liveCutProtects, open: openLiveCut, over: liveCutOver, sync: syncLiveCut, onAir, hangUp };
}
