// The pure steps between what the call heard and said and what its record keeps: cuts, shifts and stamps.

/**
 * The entries of a list that sit on the recording's clock, cut at `cutMs`: one that starts at or after the cut
 * is dropped, and one that runs past it ends at it. An entry with no start time is kept as it is.
 */
export function entriesCutAt(entries, cutMs) {
  if (!Array.isArray(entries) || !Number.isFinite(cutMs)) return entries;
  const kept = [];
  for (const entry of entries) {
    if (Number.isFinite(entry?.startMs) && entry.startMs >= cutMs) continue;
    kept.push(Number.isFinite(entry?.endMs) && entry.endMs > cutMs ? { ...entry, endMs: cutMs } : entry);
  }
  return kept;
}

const TIME_KEYS = new Set(['startMs', 'endMs', 'atMs']);

/** A copy of `value` with every time field moved `byMs` earlier (never below zero). */
export function shiftTimes(value, byMs) {
  if (!byMs) return value;
  if (Array.isArray(value)) return value.map(item => shiftTimes(item, byMs));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (TIME_KEYS.has(key) && Number.isFinite(item)) out[key] = Math.max(0, Math.round(item - byMs));
    else out[key] = item && typeof item === 'object' ? shiftTimes(item, byMs) : item;
  }
  return out;
}

/**
 * Whether the sent messages that make up `line` were all written by Suggest a reply. The engine joins the messages
 * waiting to be spoken into one line with spaces, so the line is matched against a run of consecutive sent messages.
 * Null when no run matches (a line the service did not see sent).
 */
export function generatedRunFor(sent, line) {
  const target = String(line ?? '').trim();
  // Newest first, and a run once matched is used up: the same words sent twice (typed once, suggested once) each get their own flag.
  for (let first = sent.length - 1; first >= 0; first -= 1) {
    let joined = '';
    for (let last = first; last < sent.length && !sent[last].used; last += 1) {
      joined = joined ? `${joined} ${sent[last].text}` : sent[last].text;
      if (joined === target) {
        const run = sent.slice(first, last + 1);
        for (const item of run) item.used = true;
        return run.every(item => item.generated);
      }
      if (joined.length >= target.length) break;
    }
  }
  return null;
}

/**
 * Stamp the candidate's recognised speech that is really an AI-voice line. The voice goes out through the microphone
 * path, so the recogniser records it like live speech with no flag; the helper's inject events say when each line
 * played. A candidate entry mostly inside a generated line's span is that line: `voiced` and `generated` are set
 * (never over a value already there), so the metrics and the review know which voice spoke (both are judged alike).
 * A line recognised as a single entry also carries `sentText`, the known words (the whole line, or for a cut line the
 * part that was heard), which are counted and shown to the review instead of the recogniser's text.
 * Seen 2026-11-22: the recogniser joined the seven lines of a worked exercise (with the typing between them) into one
 * 116 s entry that no single line covered half of, so it went unstamped and the review judged the wand's typing gaps
 * as the candidate's silences. An entry counts as generated when the generated lines together cover half of it, and
 * one made of several whole lines (each in no other entry) carries their texts joined, with the heard part of a cut last
 * line at the end (call-mwt3ga4p-jo97ab: three lines, the third cut, went unstamped and the review read the recogniser's words).
 */
export function stampInjectedLines(transcript, spans) {
  const entries = Array.isArray(transcript) ? transcript : [];
  const generatedSpans = (Array.isArray(spans) ? spans : []).filter(span => span?.generated === true && Number.isFinite(span.startMs) && Number.isFinite(span.endMs));
  if (!generatedSpans.length) return entries;
  const overlapOf = (entry, span) => Math.min(entry.endMs, span.endMs) - Math.max(entry.startMs, span.startMs);
  // How much of the entry the spans cover together, overlapping spans counted once.
  const coveredBy = (entry, list) => {
    let covered = 0;
    let reach = -Infinity;
    for (const span of [...list].sort((a, b) => a.startMs - b.startMs)) {
      const from = Math.max(entry.startMs, span.startMs, reach);
      const to = Math.min(entry.endMs, span.endMs);
      if (to > from) covered += to - from;
      reach = Math.max(reach, to);
    }
    return covered;
  };
  const mine = entries.map(entry => {
    if (!(entry?.speaker === 'candidate' && !entry.acknowledgement && entry.channel !== 'chat' && Number.isFinite(entry.startMs) && Number.isFinite(entry.endMs))) return [];
    const touching = generatedSpans.filter(span => overlapOf(entry, span) > 0);
    return touching.length && coveredBy(entry, touching) >= (entry.endMs - entry.startMs) / 2 ? touching : [];
  });
  return entries.map((entry, index) => {
    const spansHere = mine[index];
    if (!spansHere.length) return entry;
    const own = spansHere.every(span => mine.filter(list => list.includes(span)).length === 1);
    const sole = spansHere.length === 1 && own ? spansHere[0] : null;
    // A whole line is its full text; a cut line is the part the engine reported heard (never the unplayed rest).
    let sent = sole && sole.whole === true && typeof sole.text === 'string' ? sole.text
      : sole && sole.whole !== true && typeof sole.heardText === 'string' && sole.heardText.trim() ? sole.heardText.trim() : '';
    if (!sole && own) {
      // Whole lines, then at most one cut last line, which counts as the part heard (a cut line before the end, or one
      // with nothing heard, leaves the entry unstamped: its sent text is not known).
      const ordered = [...spansHere].sort((a, b) => a.startMs - b.startMs);
      const parts = ordered.map((span, at) => (span.whole === true && typeof span.text === 'string' ? span.text
        : at === ordered.length - 1 && span.whole !== true && typeof span.heardText === 'string' ? span.heardText : null));
      if (parts.every(part => part !== null)) sent = parts.map(part => part.trim()).filter(Boolean).join(' ');
    }
    return {
      ...entry,
      voiced: entry.voiced ?? true,
      generated: entry.generated ?? true,
      // Where each line sat, so a pause inside one line is told apart from the aid's gap between two.
      lineSpans: spansHere.map(span => ({ startMs: span.startMs, endMs: span.endMs })),
      ...(sent && entry.sentText === undefined ? { sentText: sent } : {}),
    };
  });
}

const CUT_CLAMP_MARGIN_MS = 500;

const NUMBER_WORDS = Object.freeze({ zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12' });

const wordsOfText = text => String(text ?? '').toLowerCase().replace(/'/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/u).filter(Boolean).map(word => NUMBER_WORDS[word] ?? word);

/**
 * A final recogniser segment that ran on past the cut of a line in the candidate's AI voice, clamped to the cut. The
 * recogniser closes a segment only on silence, so it stays open through the interviewer's whole reply and the record
 * showed the candidate talking for seconds after they were cut (call-mwt3ga4p-jo97ab: 7.5 s). It is clamped only when
 * that is provably safe: every word of the segment is a word of the cut line's sent text (in order, the recogniser's
 * digits for number words, the last word possibly a partial one), so nothing in it is the candidate's own speech. A
 * segment with any other word, one that starts after the cut, and a whole line are left as they are.
 * Returns the end to use, or null to leave the segment alone.
 */
export function clampedEndOfCutSegment(event, spans) {
  if (!(Number.isFinite(event?.startMs) && Number.isFinite(event?.endMs))) return null;
  const list = [...(spans ?? [])].filter(span => Number.isFinite(span?.startMs) && Number.isFinite(span?.endMs));
  const cut = list.filter(span => span.whole === false && typeof span.text === 'string' && event.startMs < span.endMs && event.endMs > span.startMs)
    .sort((left, right) => right.startMs - left.startMs)[0];
  const limit = cut ? cut.endMs + CUT_CLAMP_MARGIN_MS : NaN;
  if (!cut || !(event.endMs > limit)) return null;
  // The segment began before the line did, or another injected line touches it: it holds more than this line.
  if (event.startMs < cut.startMs || list.some(span => span !== cut && span.startMs < event.endMs && span.endMs > event.startMs)) return null;
  const sent = wordsOfText(`${cut.text} ${cut.heardText ?? ''}`);
  const said = wordsOfText(event.text);
  if (!said.length || !sent.length) return null;
  let at = 0;
  for (let index = 0; index < said.length; index += 1) {
    let found = -1;
    for (let next = at; next < sent.length; next += 1) {
      if (sent[next] === said[index] || (index === said.length - 1 && said[index].length >= 2 && sent[next].startsWith(said[index]))) { found = next; break; }
    }
    if (found < 0) return null;
    at = found + 1;
  }
  return Math.max(event.startMs, limit);
}

/** The pauses as {startMs, endMs} on the call's timeline; one still open ends at the end of the call. */
export function pauseSpansOf(self, endOnTimelineMs, trimmedMs, cutMs = null) {
  // A pause that starts at or after the cut is outside the recording; one running past it ends at it.
  const spans = cutMs === null ? (self.pauseSpans || []) : (self.pauseSpans || []).filter(span => !(span.startMs >= cutMs));
  return spans.map(span => {
    const startMs = Math.max(0, Math.round(span.startMs - trimmedMs));
    const endsAt = span.endMs ?? endOnTimelineMs;
    const endMs = Math.max(startMs, Math.round((cutMs === null ? endsAt : Math.min(endsAt, cutMs)) - trimmedMs));
    return { startMs, endMs };
  });
}
