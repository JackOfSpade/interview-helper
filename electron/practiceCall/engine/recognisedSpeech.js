/**
 * The candidate's recognised sentences, keyed by the helper's segment id: newer results replace the guesses they
 * settle, and a sentence can be divided between two answers. Times are on the helper timeline (ms).
 */
import { mostlySameWords, tokens } from './spokenText.js';

export const OVERLAP_LOOKBACK_MS = 250;
const SPLIT_TAIL = '/tail'; // the id of the second part of a segment store() split
const SUPERSEDE_COVER = 0.9; // share of a volatile result's range a newer result must cover to replace it

export function createRecognisedSpeech() {
  const segments = new Map(); // segment id -> { text, startMs, endMs, final }
  let clampedTurn = null; // the turn start a clamp was last reported for: one per turn
  let splitAt = null; // where a new answer begins inside a sentence the recogniser is still hearing (split)

  /** The segments that start at or after `fromMs`, in the order they were first heard. */
  const since = fromMs => [...segments.values()].filter(item => item.startMs >= fromMs);

  /** Their text in speaking order; `keep` leaves some out. */
  const text = (fromMs, keep = () => true) => since(fromMs).filter(keep)
    .sort((a, b) => a.startMs - b.startMs).map(item => item.text.trim()).filter(Boolean).join(' ');

  /**
   * The helper keys a result by the start of its audio range, and a later result for the same speech can start a little
   * earlier or later. A volatile result that a newer one covers is replaced, not kept beside it: found live on
   * 2026-11-21, where every sentence reached the interviewer twice ("First, prevention. First, prevention.").
   * Only volatile results are dropped. A final replaces every volatile result that overlaps its range, even one that
   * runs wider than the final or does not nest in it (found live again the same day: the real ranges did not nest, so
   * the 90% cover test below kept both copies); a volatile that begins at or after the final's end is the next
   * sentence and stays. A volatile event replaces only the volatile results it nearly covers.
   */
  function dropSuperseded(event) {
    const start = Number(event.startMs);
    const end = Number(event.endMs);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    for (const [id, item] of segments) {
      if (id === event.segmentId || item.final || !Number.isFinite(item.startMs) || !Number.isFinite(item.endMs)) continue;
      if (event.final) {
        // A final replaces the guesses it is the settled version of: one that starts inside it, or one it covers at
        // least half of (a guess may start a little before it or run past its end). A guess for the sentence before,
        // which only touches the final's start, stays until its own final arrives.
        const overlap = Math.min(end, item.endMs) - Math.max(start, item.startMs);
        const inside = item.startMs >= start && item.startMs < end;
        // Any overlap at all also counts when the guess is mostly the final's own words: a guess that started earlier
        // and ran past a shorter final ("My day is going well." under "My day's going well.") was kept beside it.
        if (inside || (overlap > 0 && (overlap >= (item.endMs - item.startMs) / 2 || mostlySameWords(item.text, event.text)))) segments.delete(id);
        continue;
      }
      const covered = Math.min(end, item.endMs) - Math.max(start, item.startMs);
      const length = item.endMs - item.startMs;
      const supersedes = length > 0 ? covered >= length * SUPERSEDE_COVER : item.startMs >= start && item.startMs < end;
      if (supersedes) segments.delete(id);
    }
  }

  /**
   * The candidate talks on past a cut-in's window, in a sentence the recogniser began inside it. The words heard up to
   * here are in the cut-off entry; those still to come belong to the new answer, which begins at atMs. Kept as one
   * segment they started before that answer and were lost to it: nothing answered them (call-mwunu4jr).
   */
  function split(atMs) {
    splitAt = null;
    if (!Number.isFinite(atMs)) return;
    let open = null;
    let openId = null;
    let settledMs = -Infinity;
    for (const [id, item] of segments) {
      if (!(item.startMs < atMs) || String(id).endsWith(SPLIT_TAIL)) continue; // a sentence split before counts once, by its start
      if (item.final) settledMs = Math.max(settledMs, Number.isFinite(item.endMs) ? item.endMs : item.startMs);
      else if (!open || item.startMs > open.startMs) { open = item; openId = id; }
    }
    splitAt = { atMs, words: open ? tokens(`${open.text} ${segments.get(`${openId}${SPLIT_TAIL}`)?.text ?? ''}`).length : 0, fromMs: (open ? open.heardFromMs : settledMs) - OVERLAP_LOOKBACK_MS };
  }

  /**
   * Keep a recognised segment, as two when the words of it past the split belong to the new answer.
   * Returns { startMs, turnStartMs, endMs } the first time in a turn a result's start was moved up to it, else null.
   */
  function store(event, turnStartMs) {
    dropSuperseded(event);
    let clamped = null;
    // heardFromMs: the start as it was reported. A clamp below moves startMs, and split() has to know the sentence again.
    const item = { text: String(event.text ?? ''), startMs: event.startMs, endMs: event.endMs, final: !!event.final, heardFromMs: event.startMs };
    // A volatile result's range starts at the end of the last finalized result, usually before the interviewer's reply:
    // counted from the turn start, so its words are part of the answer before the first final arrives.
    // A sentence the recogniser began inside a cut-off entry is divided by the split below, from its own start: it is not clamped.
    const splitHandles = !!splitAt && item.startMs < splitAt.atMs && item.startMs >= splitAt.fromMs;
    // A final one is clamped only when it starts just before the turn (the onset trails the recogniser's start) and lies mostly after it.
    const straddles = Number.isFinite(turnStartMs) && item.startMs < turnStartMs && item.endMs > turnStartMs
      && (!item.final || (turnStartMs - item.startMs <= OVERLAP_LOOKBACK_MS && item.endMs - turnStartMs > turnStartMs - item.startMs));
    if (!splitHandles && straddles) {
      item.startMs = turnStartMs;
      if (clampedTurn !== turnStartMs) {
        clampedTurn = turnStartMs;
        clamped = { startMs: event.startMs, turnStartMs, endMs: event.endMs };
      }
    }
    const cut = splitAt;
    const tailId = `${event.segmentId}${SPLIT_TAIL}`;
    segments.delete(tailId);
    // A guess taken back leaves nothing: an empty entry would pass for a sentence still being heard.
    if (!item.final && !item.text.trim()) { segments.delete(event.segmentId); return clamped; }
    if (cut && item.startMs < cut.atMs && item.startMs >= cut.fromMs) {
      if (item.endMs > cut.atMs + OVERLAP_LOOKBACK_MS) {
        const words = tokens(item.text);
        if (words.length > cut.words) {
          segments.set(event.segmentId, { ...item, text: words.slice(0, cut.words).join(' '), endMs: cut.atMs });
          segments.set(tailId, { ...item, text: words.slice(cut.words).join(' '), startMs: cut.atMs });
          return clamped;
        }
      } else if (item.final) {
        // The sentence before the split settled on its own: what it took of the heard words is no part of the next.
        cut.words = Math.max(0, cut.words - tokens(item.text).length);
        cut.fromMs = item.endMs - OVERLAP_LOOKBACK_MS;
      }
    }
    segments.set(event.segmentId, item);
    return clamped;
  }

  return { since, text, store, split };
}
