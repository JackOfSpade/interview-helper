/** The candidate's words: recognised sentences, the lines heard in their AI voice, and the turn's text and transcript entries made of both. */
import { createRecognisedSpeech } from './recognisedSpeech.js';
import { heardFor, stripAudioTags, tokens } from './spokenText.js';
import { ACK_WORD_ESTIMATE_MS } from './shared.js';

// A recognised segment belongs to an injected line when its middle falls inside the line's playback, give or take these.
const INJECTED_MATCH_EARLY_MS = 300;
const INJECTED_MATCH_LATE_MS = 800;
const INJECTED_HEARD_MAX = 30;
const INJECTED_PLAYING_MARGIN_WORDS = 1; // words past what was heard that a look at a line still playing may show
const INJECT_FINAL_REACH_MS = 800; // a final ending this close to a line's end holds the line's last words
const INJECT_CUT_TAIL_MS = 1000; // a word that began this near a line's cut can be the line's own next word, broken off

export function createWords(call) {
  const { transcript } = call;
  const speech = createRecognisedSpeech(); // the candidate's recognised sentences
  let injectedHeard = []; // lines said in the candidate's injected voice: { startMs, endMs, text } on the helper timeline, newest last

  /** Helper-timeline span of the spoken words since `fromMs`: first word start to last word end. */
  function candidateSpan(fromMs = call.turnStartMs) {
    let start = null;
    let end = null;
    for (const item of speech.since(fromMs)) {
      if (start === null || item.startMs < start) start = item.startMs;
      if (Number.isFinite(item.endMs) && (end === null || item.endMs > end)) end = item.endMs;
    }
    const fallback = Number.isFinite(call.lastVadEndMs) ? call.lastVadEndMs : call.timers.helperTimelineMs();
    const from = start ?? fallback;
    return { startMs: Math.round(from), endMs: Math.round(Math.max(from, end ?? from)) };
  }

  const candidateText = (fromMs = call.turnStartMs, keep) => speech.text(fromMs, keep);

  function storeRecognised(event) {
    const clamped = speech.store(event, call.turnStartMs);
    if (clamped) call.emit({ type: 'volatile-clamped', ...clamped });
  }

  /** From here on, what is being said is a new sentence. */
  const split = atMs => speech.split(atMs);

  function newestSegmentFinal() {
    let newest = null;
    for (const item of speech.since(call.turnStartMs)) if (!newest || item.startMs >= newest.startMs) newest = item;
    return !!newest?.final;
  }

  /**
   * The recogniser has settled the last words of the voice line just heard whole. The newest segment being final is not
   * enough: in call-mwua5djj the last sentence (2.2 s) had no segment at all yet when the line ended, so the final before
   * it passed for the last one and the look was thrown away when the real one came.
   */
  function lineHeardToItsEnd() {
    if (!newestSegmentFinal()) return false;
    const lineEndMs = injectedHeard.at(-1)?.endMs;
    if (!Number.isFinite(lineEndMs)) return true;
    const ends = speech.since(call.turnStartMs).map(item => item.endMs);
    return ends.some(endMs => !Number.isFinite(endMs) || endMs >= lineEndMs - INJECT_FINAL_REACH_MS);
  }

  /** Clock time of the latest word end among this turn's candidate segments, else the vad end. */
  function lastWordClock() {
    let max = null;
    for (const item of speech.since(call.turnStartMs)) {
      if (Number.isFinite(item.endMs) && (max === null || item.endMs > max)) max = item.endMs;
    }
    return call.timers.toClock(max) ?? call.timers.toClock(call.lastVadEndMs);
  }

  /** The injected line being spoken now, as { startMs, text }: the words sent, up to what has been heard so far and a small margin. */
  function playingLine() {
    const line = call.injecting;
    if (!line || !line.started || line.ending || !Number.isFinite(line.startMs)) return null; // a line being cut is left to its ending
    const sent = tokens(stripAudioTags(line.text));
    if (!sent.length) return null;
    const position = call.voiceOut.livePosition(line);
    // The voice times its delivery tags as words too, so the heard words are counted with the tags taken out.
    const heard = line.words.length ? tokens(stripAudioTags(heardFor(line, position))).length : Math.floor(position / ACK_WORD_ESTIMATE_MS);
    return { startMs: line.startMs, text: sent.slice(0, Math.min(sent.length, heard + INJECTED_PLAYING_MARGIN_WORDS)).join(' ') };
  }

  /**
   * The candidate's words as the interviewer would hear them: recognised speech, except that a line said in the
   * candidate's injected voice is given as the words that were sent (or, for a cut line, heard), not as the recogniser
   * wrote them. Heard 2026-11-22: "A self-loop counts as a cycle" reached the interviewer as "A cell loop counters a
   * cycle", and "Kahn's" as "Khan's"; a person on the call would have heard the words. Only for the messages to the
   * sessions: every count and comparison keeps using candidateText.
   */
  function heardCandidateText(fromMs = call.turnStartMs) {
    const used = new Set();
    const out = [];
    // Read once: each call builds a new object, and `used` tells lines apart by identity (call-mwu3jble: the watcher was
    // given the line being spoken once per recognised sentence of it, up to four times over).
    const playing = playingLine();
    for (const item of speech.since(fromMs).sort((a, b) => a.startMs - b.startMs)) {
      const said = item.text.trim();
      if (!said) continue;
      const mid = Number.isFinite(item.endMs) ? (item.startMs + item.endMs) / 2 : item.startMs;
      let line = injectedHeard.find(entry => mid >= entry.startMs - INJECTED_MATCH_EARLY_MS && mid <= entry.endMs + INJECTED_MATCH_LATE_MS);
      // A line still being spoken is not in injectedHeard yet: its sent words, as far as it has been heard.
      if (!line && playing && mid >= playing.startMs - INJECTED_MATCH_EARLY_MS) line = playing;
      if (!line) { out.push(said); continue; }
      if (!used.has(line)) { used.add(line); out.push(line.text); }
    }
    return out.join(' ');
  }

  /** `text` as the interviewer hears it, when it is the recognised speech since `fromMs`; anything else as it is. */
  const asHeard = (text, fromMs = call.turnStartMs) => (hasLines() && text && text === candidateText(fromMs) ? heardCandidateText(fromMs) || text : text);

  /**
   * The words of this turn as transcript entries: one, unless the candidate spoke and a line in their injected voice was
   * said as well. Those are apart, so that a line written for them is never taken for their own words, or theirs for it.
   */
  function spokenEntries() {
    const playing = playingLine();
    const groups = [];
    for (const item of speech.since(call.turnStartMs).sort((a, b) => a.startMs - b.startMs)) {
      const words = item.text.trim();
      if (!words) continue;
      const mid = Number.isFinite(item.endMs) ? (item.startMs + item.endMs) / 2 : item.startMs;
      const voiced = injectedHeard.some(line => mid >= line.startMs - INJECTED_MATCH_EARLY_MS && mid <= line.endMs + INJECTED_MATCH_LATE_MS)
        || (!!playing && mid >= playing.startMs - INJECTED_MATCH_EARLY_MS);
      const endMs = Math.max(item.startMs, Number.isFinite(item.endMs) ? item.endMs : item.startMs);
      const last = groups.at(-1);
      if (last?.voiced === voiced) { last.words.push(words); last.endMs = Math.max(last.endMs, endMs); } else groups.push({ voiced, words: [words], startMs: item.startMs, endMs });
    }
    if (!groups.length) return [];
    if (groups.length === 1) return [{ speaker: 'candidate', text: candidateText(), ...candidateSpan() }];
    return groups.map(group => ({ speaker: 'candidate', text: group.words.join(' '), startMs: Math.round(group.startMs), endMs: Math.round(group.endMs) }));
  }

  /** A line in the candidate's voice has been heard, whole or up to its cut. */
  function noteLineHeard(line) {
    injectedHeard.push(line);
    if (injectedHeard.length > INJECTED_HEARD_MAX) injectedHeard = injectedHeard.slice(-INJECTED_HEARD_MAX);
  }

  /** Lines in the candidate's voice have been said, or one is being said. */
  const hasLines = () => !!(injectedHeard.length || call.injecting?.started);

  /**
   * The start of the word a cut voice line was about to say, heard as a word of its own ("ST" of "STP 4" in
   * call-mwua5djj): it is no part of what was said. Anything else heard then is the candidate's own.
   */
  function brokenOffWord(item) {
    const key = value => String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const said = key(item.text);
    return said !== '' && tokens(item.text).length === 1 && injectedHeard.some(line => line.next && key(line.next).startsWith(said)
      && item.startMs >= line.endMs - INJECT_CUT_TAIL_MS && item.startMs <= line.endMs + INJECTED_MATCH_LATE_MS);
  }

  /**
   * The start of the candidate's turn, `candidateMs`, unless a line in the candidate's voice had already begun: then
   * from just before that line, so its first sentence stays theirs. The recogniser dates a segment from a little before
   * the line's own start. Never earlier than the turn already began. Seen call-mwx0uj25: a wand line started 0.1 s
   * before the interviewer's line ended, and its "Thanks, that helps." was left out of the candidate's entry.
   */
  function injectedTurnFloor(candidateMs) {
    const line = call.injecting;
    if (!line?.started || !Number.isFinite(line.startMs)) return candidateMs;
    let floor = Math.max(call.turnStartMs, line.startMs - INJECTED_MATCH_EARLY_MS);
    // Words of the line already taken as a back-channel over the interviewer ("Right.") have their own entry: not twice.
    for (const entry of transcript) {
      if (entry.speaker === 'candidate' && entry.acknowledgement && Number.isFinite(entry.endMs) && entry.endMs >= floor) floor = entry.endMs;
    }
    return Math.min(candidateMs, floor);
  }

  return { candidateSpan, candidateText, store: storeRecognised, split, newestSegmentFinal, lineHeardToItsEnd, lastWordClock, asHeard, spokenEntries, noteLineHeard, brokenOffWord, injectedTurnFloor };
}
