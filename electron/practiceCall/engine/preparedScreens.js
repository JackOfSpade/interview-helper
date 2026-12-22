/** Sharing a screen: the screens prepared before the call, and how long a share takes to come up. */

// Starting to share takes a moment (finding the window, clicking share); swapping what is already shared is quick.
const SCREEN_FIRST_DELAY = { minMs: 2000, maxMs: 20000, defaultMs: 6000 };
const SCREEN_SWAP_DELAY = { minMs: 0, maxMs: 3000, defaultMs: 400 };
// A share that takes this long to set up is real silence in the interviewer's speech: a person busy finding the
// document stays quiet. The voice synthesises the text after the tag as its own segment, so nothing is ever cut.
export const SHARE_GAP_MIN_MS = 1000;

/** The prepared screen a reference names ("p1" is part 1, "p1.2" part 2), or null. */
export function resolvePrepared(prepared, ref) {
  const text = String(ref ?? '').trim();
  const dot = text.lastIndexOf('.');
  const numbered = dot > 0 && /^\d+$/.test(text.slice(dot + 1));
  const key = numbered ? text.slice(0, dot) : text;
  const index = numbered ? Number(text.slice(dot + 1)) : 1;
  if (!prepared || !Object.hasOwn(prepared, key)) return null;
  const part = prepared[key]?.parts?.[index - 1];
  if (!part || typeof part.content !== 'string') return null;
  // A picture or diagram made for this part during setup travels with it by id.
  return { title: String(part.title ?? ''), content: part.content, ...(part.visual?.id ? { visualId: String(part.visual.id) } : {}) };
}

/** The plan question (1 or more) the prepared problem a reference names belongs to, or null. */
export function preparedQuestion(prepared, ref) {
  const text = String(ref ?? '').trim();
  const dot = text.lastIndexOf('.');
  const key = dot > 0 && /^\d+$/.test(text.slice(dot + 1)) ? text.slice(0, dot) : text;
  const number = prepared && Object.hasOwn(prepared, key) ? prepared[key]?.question : null;
  return Number.isInteger(number) && number >= 1 ? number : null;
}

/** How long a screen takes to set up, clamped to the range for a first share or a swap. */
export function screenDelayMs(control, shown) {
  const range = shown ? SCREEN_SWAP_DELAY : SCREEN_FIRST_DELAY;
  const asked = Number.isFinite(control.delaySeconds) ? control.delaySeconds * 1000 : range.defaultMs;
  return Math.round(Math.min(range.maxMs, Math.max(range.minMs, asked)));
}
