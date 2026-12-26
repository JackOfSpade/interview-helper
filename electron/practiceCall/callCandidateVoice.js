// Voice warm-up, and the candidate's own AI voice for a call and for a replay's example answer.
import { promptBrief } from './planFacts.js';
import { generatedRunFor } from './transcriptRecord.js';

// The candidate voice's genders (candidateVoice.js CANDIDATE_VOICE_GENDERS; that module is loaded lazily, so they are named here).
const CANDIDATE_GENDERS = Object.freeze(['female', 'male']);

/**
 * One discarded 'Hi.' keeps an unsaved library voice fast: live tests on 2026-11-08
 * measured ~4.5 s for its first line but ~0.25 s for every line after it, even after
 * 180 s of silence. The audio is counted and thrown away, never played or transcribed.
 */
const WARM_UP_TIMEOUT_MS = 15000;
export async function warmUpVoice({ factory, clock }) {
  let stream;
  try { stream = factory?.open?.({ utteranceId: 'warm-up' }); } catch { return false; }
  if (!stream) return false;
  let bytes = 0;
  let failed = false;
  const cancel = () => { try { stream.cancel?.(); } catch { /* stream already closed */ } };
  try {
    stream.onAudio?.(chunk => { bytes += chunk?.byteLength ?? chunk?.length ?? 0; });
    // Fakes may not implement onError; the optional call keeps them usable.
    stream.onError?.(() => { failed = true; });
    stream.sendText?.('Hi.');
    let timer = null;
    const finished = Promise.resolve(stream.finish?.()).then(() => true, () => false);
    const timeout = new Promise(resolveTimeout => {
      try { timer = clock.setTimeout(() => { cancel(); resolveTimeout(false); }, WARM_UP_TIMEOUT_MS); } catch { resolveTimeout(false); }
    });
    const settled = await Promise.race([finished, timeout]);
    try { if (timer !== null) clock.clearTimeout(timer); } catch { /* the timer already fired */ }
    if (!settled) return false;
  } catch {
    cancel();
    return false;
  }
  return bytes > 0 && !failed;
}

export function createCallCandidateVoice({ deps, resolve, clock, dbg, warn }) {
  /** The candidate-voice gender the app setting names now, or null when it names none. */
  function settingGender() {
    let value;
    try { value = typeof deps.candidateVoiceGender === 'function' ? deps.candidateVoiceGender() : undefined; } catch { value = undefined; }
    return CANDIDATE_GENDERS.includes(value) ? value : null;
  }

  /** One discarded line on the candidate's voice (the gender in use, else each), so its first real line is not the slow one. Never fails the call. */
  async function warmCandidateVoice(self) {
    const ids = self.candidateVoiceIds;
    if (!ids || !self.key) return;
    try {
      const gender = settingGender();
      const entries = gender && ids[gender] ? [[gender, ids[gender]]] : Object.entries(ids);
      const voiceFactory = await resolve('voiceFactory');
      const started = clock.now();
      const results = await Promise.all(entries.map(([, voice]) => warmUpVoice({ factory: voiceFactory({ key: self.key, voiceId: voice.voiceId, tier: self.tier }), clock })));
      dbg('candidate-voice-warm-up', { ms: Math.round(clock.now() - started), warmed: results });
    } catch (error) {
      dbg('candidate-voice-warm-up', { error: error?.message || String(error) });
    }
  }

  /**
   * The candidate voice from the drawn voice ids, the key and the tier: one construction for the call and for a replay's
   * example answer. `gender` pins the voice (a replay speaks in the gender its call was heard in); without it the app
   * setting is read for every line. `onLine` sees each line's event (the call notes which gender it was said in).
   */
  async function buildCandidateVoice({ ids, key, tier, context, gender = null, onLine = null }) {
    const voiceFactory = await resolve('voiceFactory');
    const createCandidateVoice = await resolve('candidateVoice');
    const factories = {};
    for (const [name, voice] of Object.entries(ids)) factories[name] = voiceFactory({ key, voiceId: voice.voiceId, tier });
    return createCandidateVoice({
      factories, clock,
      gender: () => gender ?? (typeof deps.candidateVoiceGender === 'function' ? deps.candidateVoiceGender() : undefined),
      tagText: typeof deps.candidateTagText === 'function' ? deps.candidateTagText : null,
      context,
      onEvent: event => {
        dbg('candidate-voice-line', event);
        try { onLine?.(event); } catch { /* noting is best effort */ }
      },
    });
  }

  /**
   * The candidate's voice for the engine, or null (no voices drawn: sent messages stay typed). The voice is plain,
   * with no room treatment: it is the candidate's own side of the line. Tags come from `candidateTagText`, which the
   * app passes in; without it the lines are spoken untagged.
   */
  async function makeCandidateVoice(self) {
    const ids = self.candidateVoiceIds;
    if (!ids || !self.key) return null;
    try {
      const voice = await buildCandidateVoice({
        ids, key: self.key, tier: self.tier, context: () => ({ transcript: self.engine?.state?.().transcript ?? [], brief: self.promptBrief || promptBrief(self.brief) }),
        // The gender each line was actually said in (the setting can change mid-call): the last one is kept in call.json,
        // so a replay's example answer sounds like the candidate voice heard in the recording.
        onLine: event => { if (event?.type === 'candidate-voice' && CANDIDATE_GENDERS.includes(event.gender)) self.candidateVoiceGenderUsed = event.gender; },
      });
      // The engine names each line it speaks; the sent messages it was made from say whether Suggest a reply wrote it.
      if (!voice || typeof voice.open !== 'function') return voice;
      return {
        ...voice,
        open(args) {
          try {
            const generated = generatedRunFor(self.sentLines || [], args?.text);
            if (generated !== null && typeof args?.utteranceId === 'string') {
              const spans = (self.injectSpans ||= new Map());
              spans.set(args.utteranceId, { ...(spans.get(args.utteranceId) ?? { startMs: NaN, endMs: NaN }), generated, text: String(args.text).trim() });
            }
          } catch { /* stamping is best effort */ }
          return voice.open(args);
        },
      };
    } catch (error) {
      warn(`[PracticeCall] candidate voice unavailable: ${error?.message || error}`);
      return null;
    }
  }

  return { settingGender, warmCandidateVoice, buildCandidateVoice, makeCandidateVoice };
}
