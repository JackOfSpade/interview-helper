// The library voices a call draws: the interviewers' and the candidate's own.
import path from 'node:path';

const MAX_COLLEAGUES = 4;

const VOICE_DESCRIPTION_MAX = 300;

/**
 * The voice's own descriptors as one short line for the planner: the character fields, then the library's description.
 * A part that is only a cut-off copy of a longer one is dropped, and the line is cut at a word under the limit.
 */
export function describeVoice(chosen, raw) {
  const character = chosen?.character;
  const parts = [
    ...(typeof character === 'string' ? [character] : character && typeof character === 'object' ? Object.values(character) : []),
    raw?.description,
  ].filter(part => typeof part === 'string').map(part => part.replace(/\s+/gu, ' ').trim().replace(/[.\s]+$/u, '')).filter(Boolean);
  const kept = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (parts.some(other => other !== part && other.length > part.length && other.toLowerCase().includes(lower))) continue;
    if (kept.some(other => other.toLowerCase() === lower)) continue;
    kept.push(part);
  }
  const joined = kept.length ? `${kept.join('. ')}.` : '';
  if (joined.length <= VOICE_DESCRIPTION_MAX) return joined;
  const room = joined.slice(0, VOICE_DESCRIPTION_MAX - 1);
  const atWord = room.search(/\s\S*$/u);
  return `${(atWord > 0 ? room.slice(0, atWord) : room).replace(/[\s.,;:!?-]+$/u, '')}…`;
}

export function createVoiceDraws({ resolve, userDataPath, warn, note }) {
  /**
   * The practice voice pool lives beside the call records and holds one thing: when each
   * voice was last used. A missing, corrupt or unwritable file is never a reason to fail
   * a call: every error becomes null.
   */
  async function openVoicePool() {
    try {
      const library = await resolve('voiceLibrary');
      if (!library || typeof library.createVoicePoolStore !== 'function') return null;
      // The pool file is the service's own bookkeeping, so it never goes through the
      // call-recording file system the tests (and the journal) watch.
      const store = library.createVoicePoolStore({ filePath: path.join(userDataPath, 'practice-voice-pool.json') });
      let loaded = null;
      try {
        loaded = await store.load();
      } catch { /* an unreadable pool file reads as an empty pool */ }
      const loadedState = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
      const state = {
        version: 1,
        lastUsed: loadedState.lastUsed && typeof loadedState.lastUsed === 'object' ? { ...loadedState.lastUsed } : {},
      };
      return { library, store, state };
    } catch {
      return null;
    }
  }

  /**
   * ElevenLabs' built-in default voices (and the names their library copies keep), so no draw lands on one. If the
   * list cannot be read the draw still goes ahead (they are about one row in a thousand).
   */
  async function builtInVoicesOf({ pool, fetchImpl, key }) {
    try {
      if (typeof pool?.library?.listBuiltInVoices === 'function') {
        const listed = await pool.library.listBuiltInVoices({ fetch: fetchImpl, key });
        return { voiceIds: Array.isArray(listed?.voiceIds) ? listed.voiceIds : [], names: Array.isArray(listed?.names) ? listed.names : [] };
      }
    } catch (error) {
      warn(`[PracticeCall] built-in voice list unavailable: ${error?.message || error}`);
    }
    return { voiceIds: [], names: [] };
  }

  /**
   * The candidate's voices for this call: one female and one male library voice, each drawn at random from the
   * same pool as the interviewers', avoiding every voice already drawn. A failed draw leaves that one out; with
   * neither, sent messages reach the interviewer as typed text, as before the voice.
   */
  async function drawCandidateVoices({ pool, fetchImpl, key, random, builtIn = { voiceIds: [], names: [] }, pageCache = new Map(), options = null, taken, genders = ['female', 'male'], perGender = 1 }) {
    const found = {};
    const avoid = new Set(taken.filter(Boolean));
    for (const gender of genders) {
      for (let at = 0; at < perGender; at += 1) try {
        const drawn = await pool.library.drawVoice({ fetch: fetchImpl, key, random, gender, excludeVoiceIds: [...avoid, ...builtIn.voiceIds], excludeNames: builtIn.names, pageCache });
        const voiceId = drawn?.voice?.voiceId;
        if (!voiceId) continue;
        avoid.add(voiceId);
        const voice = { voiceId, name: String(drawn.voice.voiceName ?? ''), accent: String(drawn.voice.accent ?? ''), age: String(drawn.voice.age ?? '') };
        found[gender] ??= voice;
        options?.push({ key: `${gender === 'female' ? 'F' : 'M'}${at + 1}`, gender, voice, description: [voice.name, String(drawn.voice.description ?? '')].filter(Boolean).join('. ') });
      } catch (error) { warn(`[PracticeCall] candidate ${gender} voice unavailable: ${error?.message || error}`); }
    }
    note(`candidate voices ${JSON.stringify(found)}${options ? ` offered ${JSON.stringify(options.map(item => [item.key, item.voice.name]))}` : ''}`);
    return Object.keys(found).length ? found : null;
  }

  /**
   * Up to four more distinct library voices to offer the planner, each avoiding every voice already
   * taken. A failed draw, an unusable voice or a repeated voice or name only means one voice
   * fewer: the lead alone is enough for a call. No voice is made or warmed here: the planner
   * chooses among them, and only the chosen ones are used.
   */
  async function drawExtraVoices({ pool, catalog, fetchImpl, key, random, personaOf, taken, builtIn = { voiceIds: [], names: [] }, pageCache }) {
    const voices = new Set(taken.filter(Boolean));
    const found = [];
    for (let at = 0; at < MAX_COLLEAGUES; at += 1) {
      try {
        const drawn = await pool.library.drawVoice({ fetch: fetchImpl, key, random, excludeVoiceIds: [...voices, ...builtIn.voiceIds], excludeNames: builtIn.names, pageCache });
        if (!drawn?.voice) continue;
        // A voice carries no name: the planner writes each person's and keeps them distinct.
        const picked = catalog.pickPersonaVoice({ voices: [drawn.voice], random, temperament: null });
        if (!picked?.voiceId || voices.has(picked.voiceId)) continue;
        const persona = personaOf(picked, 'library');
        if (!persona) continue;
        voices.add(picked.voiceId);
        found.push({ persona, chosen: picked, raw: drawn.voice });
      } catch { /* a failed extra draw only means fewer voices */ }
    }
    return found;
  }

  return { openVoicePool, builtInVoicesOf, drawCandidateVoices, drawExtraVoices };
}
