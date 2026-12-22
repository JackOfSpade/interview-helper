/** The practice call engine's timings and counts (docs/interview-practice-call.md says how each was chosen). */

export const DEFAULT_CALL_THRESHOLDS = Object.freeze({
  // How many recent quick reactions a new one must not repeat (see repeatsRecentReaction); 0 turns the guard off.
  reactionGuard: 3,
  speculateMs: 500,
  commitMs: 1200,
  interruptWords: 2,
  interruptMs: 700,
  silencePromptMs: 20000, // default patience after a reply that carries no <wait>
  typingExpireMs: 6000,
  padIdleMs: 12000, // the candidate stopped typing in the coding pad this long ago: the interviewer, who can see it, gets one look
  padProgressMs: 25000, // while the pad keeps changing, the interviewer sees it this often (from the last time it had the text)
  // The pad changed this recently when a candidate turn begins: they are still typing as they speak or just after. The
  // wand types a key every 45 to 140 ms and a line end in under half a second; a person pausing to think stops longer.
  // Heard 2026-11-22 (call-mwsri09o-h5eah0): the candidate said "I'll add that as a comment" and kept typing, and the
  // interviewer, told nothing of it, asked about the half-typed code at once; the typing stopped and was never finished.
  padTypingMs: 2500,
  turnTimeoutMs: 20000,
  classifierTimeoutMs: 2500,
  voiceGateMs: 1200,
  smartTurnHoldBelow: 0.5,
  smartTurnTimeoutMs: 300,
  holdSpeculateMs: 1500,
  holdCommitMs: 2500,
  // Smart Turn between smartTurnHoldBelow and this is an unsure "finished": the turn is looked at on the normal schedule
  // but only commits unsureCommitMs after the vad end. Measured on call-mwqbzwjm-yv242w (2026-11-21): most mid-answer
  // pauses scored 0.6 to 0.99, the real ends 0.96 and 0.99, so only a confident score keeps the 1.2 s commit.
  smartTurnSureAbove: 0.85,
  unsureCommitMs: 1800,
  // After an "unfinished" verdict (<listen/>) at a turn end, the answer is looked at once more when the candidate has
  // been quiet quietRelookMs from the vad end (never sooner than quietRelookMinGapMs after the verdict), the way an
  // interviewer waits a beat and then takes the turn. Without it a wrong verdict waits for the 20 s silence check.
  quietRelookMs: 3000,
  quietRelookMinGapMs: 1000,
  // That second look listened too: the candidate was plainly partway through, so the interviewer keeps waiting, and the
  // first silence check comes this long after the vad end (sooner than silencePromptMs) unless it set its own <wait>.
  listenCheckInMs: 10000,
  floorBidAfterMs: 250,
  resumeDelayMs: 250,
  maxResumePauseMs: 1200,
  maxPausedMs: 2500,
  voiceNoteTimeoutMs: 150,
  openerGraceMs: 400, // once the acknowledgement has begun to arrive, the deadline is put off by this much, once
  openerDeadlineMs: 1500, // from the start of the turn: an acknowledgement not known by then is aborted and none is spoken
  // Joining the acknowledgement and the reply. The reply's first sentence is flushed to the voice (spoken without
  // waiting for more text, which the service otherwise does until it has about 8 words) only when the acknowledgement
  // is about to run out: joinFlushLeadMs before its audio ends. When the reply is ready earlier, a natural pause is
  // left after the acknowledgement (JOIN_PAUSE_MS, by how it ended), but only with at least joinGapMinLeadMs of the
  // acknowledgement still to play, since the pause starts a new voice segment that must connect in time.
  joinFlushLeadMs: 900,
  joinGapMinLeadMs: 900,
  // The quiet a colleague leaves after another interviewer stops, before speaking (a plain speaker switch inside one reply):
  // the same two waits the engine itself keeps before answering the candidate (commitMs for a sure end, unsureCommitMs for an
  // unsure one), measured from the end of the other's speech. Drawn uniformly per switch. In call-mwtb4q1v-9xcsen every hand-over
  // had only the segment's own 0.18 to 0.38 s of trailing near-silence, which the owner heard as one mind: nobody knows when a
  // colleague will finish. A cut-in is not given it, an interruption overlaps.
  handoverQuietMinMs: 1200,
  handoverQuietMaxMs: 1800,
  // The candidate's voice (a sent chat message spoken on the call). Once this much of a line has been heard, the
  // interviewer is asked whether a real interviewer would cut in, and again every cutInEveryMs after that, while at
  // least cutInMinLeftMs of the line is still to come. A voice that has sent no audio by candidateVoiceStartMs (the
  // tags and the first audio) has failed, and the message reaches the interviewer as typed text instead.
  cutInFirstMs: 12000,
  cutInEveryMs: 10000,
  cutInMinLeftMs: 2500,
  candidateVoiceStartMs: 15000,
  // The interviewer cutting into the candidate's LIVE speech (the microphone): the first look comes once the answer has run
  // cutInFirstMs, then one every cutInEveryMs while the candidate is still speaking. A person cannot stop at once, so for
  // cutInYieldMs after such a cut-in starts playing, the candidate's trailing speech is never taken as an interruption of it.
  cutInYieldMs: 2500,
  // With a watcher session (sessions.watcher) the timed looks above are replaced by watcher checks: the first once the answer
  // has run cutInFirstMs, then one at every breath and at least one every watchEveryMs while the candidate talks without a
  // break, one at a time. A check not answered within watchTimeoutMs counts as <listen/>. A cut-in written while the
  // candidate is mid-sentence is held to the next breath, at most cutInHoldMs; if more than cutInStaleWords words have been
  // said since the look began, it is dropped unspoken and the watcher is asked again at once.
  // Stale is judged in time, not words alone (a fast voice, the AI one included, says 12 words while the main writes its
  // first sentence): the cut-in is stale once more than cutInStaleWords words AND more than cutInStaleMs have passed since the
  // look began, or at once past cutInStaleHardWords words.
  // When the main session declines a watcher cut-in (<listen/>), the watcher is not asked again for watchVetoBackoffMs
  // (unless the candidate has said watchVetoWords more words), and its next message says B was asked and declined.
  watchEveryMs: 2500,
  watchVetoBackoffMs: 10000,
  watchVetoWords: 40,
  watchTimeoutMs: 2500,
  cutInHoldMs: 1500,
  cutInStaleWords: 12,
  cutInStaleMs: 5000,
  cutInStaleHardWords: 30,
  // A cut-in the watcher timed for the end of the sentence waits at most this long for one to be heard, then comes in at
  // the next breath.
  cutInSentenceMaxMs: 5000,
  // After a voice line heard whole, the first look waits up to this long (from the line's end) for the recogniser's
  // final on its last words.
  injectFinalWaitMs: 1200,
  // The tone note of a line spoken in the candidate's voice (ear.voicedNote) is waited for at most this long.
  voicedNoteWaitMs: 300,
  // The candidate's voice injected into the microphone (the helper can mix it into the mic signal): the line is then
  // the candidate speaking, not an app-played utterance. When an interviewer reply starts playing over such a line, the
  // candidate stops the way a person does: after a reaction time drawn from candidateYieldMinMs..candidateYieldMaxMs,
  // at the end of the word being said, with a short fade (candidateYieldFadeMs, also used for a pause or hang-up).
  candidateYieldMinMs: 300,
  candidateYieldMaxMs: 900,
  candidateYieldFadeMs: 60,
  // The wand's reply is written but no line of it has come (the window dropped it): its quiet pause ends this much later.
  wandIdleMs: 5000,
});
