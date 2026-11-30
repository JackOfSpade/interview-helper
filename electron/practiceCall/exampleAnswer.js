/**
 * "Hear a good answer" in the replay: the answer a strong candidate would give to one question of a finished call,
 * written by exactly the in-call wand's draft (draftCandidateAnswer, with the context draftContext puts together),
 * spoken in the candidate's AI voice the way the call speaks it, and kept in the call folder for later replays.
 *
 * Off unless the app passes `draftText` in (the service's own guard: a unit suite never calls an AI). The call's
 * own things are handed in by the service as `host`, so nothing here knows the service's internals.
 */
import { loadDraftSources, draftContext } from './draftAnswer.js';
import { wavHeader } from './audio/wavFormat.js';

const NOT_AVAILABLE = 'Example answers are not available.';
const BUSY = 'An example answer is already being written.';
const TOO_OLD = 'Example answers need a call made after this update.';
const FAILED = 'Could not write an example answer. Try again.';
const VOICE_FAILED = 'The answer could not be spoken.';

/** The screen shown at or before the question, in the shape the wand gives (without a picture's pixels). */
function screenAt(screens, atMs) {
  if (!Number.isFinite(atMs)) return null;
  let shown = null;
  for (const entry of Array.isArray(screens) ? screens : []) if (Number.isFinite(entry?.atMs) && entry.atMs <= atMs) shown = entry;
  if (!shown?.content) return null;
  const visual = shown.visual && typeof shown.visual === 'object' ? shown.visual : null;
  return {
    title: shown.title || '', content: shown.content,
    current: !(Number.isFinite(shown.endMs) && shown.endMs <= atMs),
    ...(visual ? { visual: { kind: visual.kind, description: visual.description || '', ...(visual.kind === 'diagram' && visual.svg ? { svg: visual.svg } : {}) } } : {}),
  };
}

/** The transcript the draft reads: up to (not including) the first candidate entry after the question. */
export function transcriptForExample(transcript, questionTurnIndex) {
  const all = Array.isArray(transcript) ? transcript : [];
  let end = all.length;
  for (let index = questionTurnIndex + 1; index < all.length; index += 1) {
    if (all[index]?.speaker === 'candidate') { end = index; break; }
  }
  return all.slice(0, end);
}

/**
 * host: { deps, store, resolve, clock, dbg, warn, userDataPath,
 *   target() -> { callId, replay, busy },
 *   loadParts(startArgs) -> { brief, candidateName, application, pool },
 *   buildVoice({ ids, key, tier, gender, context }) -> the candidate voice (or null); gender pins it, null follows the setting,
 *   settingGender() -> 'female' | 'male' | null (the app setting now),
 *   drawFallbackVoice({ gender, key, exclude }) -> { voiceId, name, ... } or null: a random library voice for a call that kept none }
 */
export function createExampleAnswers(host) {
  const { deps, store, resolve, clock, dbg, warn, userDataPath } = host;
  let writing = false;

  async function startArgsOf(callId, record) {
    if (record?.startArgs && typeof record.startArgs === 'object' && !Array.isArray(record.startArgs)) return record.startArgs;
    try {
      const started = await store.readStartEvent?.(callId);
      if (started?.args && typeof started.args === 'object' && !Array.isArray(started.args)) return started.args;
    } catch { /* an older call without a log: no example */ }
    return null;
  }

  /** The gender for a call without kept voices: what it kept, else what its log heard last, else the setting, else male. */
  async function fallbackGender(callId, record) {
    if (record?.candidateVoiceGender === 'female' || record?.candidateVoiceGender === 'male') return record.candidateVoiceGender;
    let logged = null;
    try { logged = await store.readVoicedGender?.(callId); } catch { logged = null; }
    if (logged === 'female' || logged === 'male') return logged;
    let set = null;
    try { set = host.settingGender?.(); } catch { set = null; }
    return set === 'female' || set === 'male' ? set : 'male';
  }

  /** The voice ids of the call's interviewers (lead and panel): the fallback never sounds like one. */
  function interviewerVoiceIds(record) {
    const ids = [record?.persona?.voiceId, ...(Array.isArray(record?.panel) ? record.panel.map(item => item?.voiceId) : [])];
    return ids.filter(id => typeof id === 'string' && id);
  }

  /** The text spoken in the candidate's voice and saved as a WAV: { audioUrl, voice, voiceNote? } or { audioUrl: null, voiceError? }. */
  async function speak({ callId, number, text, record, transcript, brief }) {
    let ids = record?.candidateVoiceIds;
    if (deps.candidateVoices !== true) return { audioUrl: null };
    const kept = !!ids && typeof ids === 'object' && !Array.isArray(ids) && Object.keys(ids).length > 0;
    let key = null;
    try { key = await (await resolve('readKey'))(); } catch { key = null; }
    if (typeof key !== 'string' || !key) return { audioUrl: null, voiceError: VOICE_FAILED };
    try {
      let tier = 'free';
      try {
        const reported = await (await resolve('subscriptionTier'))({ fetch: deps.fetch ?? globalThis.fetch, key });
        if (typeof reported === 'string' && reported) tier = reported;
      } catch { /* the account rate falls back to the free tier */ }
      // The gender the call's candidate voice was heard in, so the example sounds like the recording; a call that kept
      // none follows the app setting.
      let gender = null;
      let fallback = null;
      if (kept) {
        const heard = record?.candidateVoiceGender;
        gender = (heard === 'female' || heard === 'male') && ids[heard] ? heard : null;
      } else {
        // A call that kept no voices: a random library voice of the right gender, the same one for every example.
        gender = await fallbackGender(callId, record);
        let saved = null;
        try { saved = await store.readExampleVoice?.(callId); } catch { saved = null; }
        if (saved && saved.gender === gender && saved.voiceId) fallback = saved;
        else {
          const drawn = await host.drawFallbackVoice({ gender, key, exclude: interviewerVoiceIds(record) });
          if (!drawn || typeof drawn.voiceId !== 'string' || !drawn.voiceId) throw new Error('no fallback voice');
          fallback = { gender, voiceId: drawn.voiceId, name: String(drawn.name ?? '') };
          await store.writeExampleVoice(callId, fallback);
        }
        ids = { [gender]: { voiceId: fallback.voiceId, name: fallback.name } };
      }
      const voice = await host.buildVoice({ ids, key, tier, gender, context: () => ({ transcript, brief }) });
      if (!voice || typeof voice.open !== 'function') throw new Error('no candidate voice');
      const stream = voice.open({ utteranceId: `example-${number}`, text, signal: new AbortController().signal });
      const chunks = [];
      stream.onAudio(chunk => { chunks.push(Buffer.from(chunk)); });
      await stream.done;
      const pcm = Buffer.concat(chunks);
      if (!pcm.length || !(stream.sampleRate > 0)) throw new Error('the voice sent no audio');
      const name = `example-${number}.wav`;
      await store.writeExampleAudio(callId, name, Buffer.concat([wavHeader(pcm.length, stream.sampleRate), pcm]));
      return {
        audioUrl: `practice-call://${callId}/examples/${name}`,
        voice: { source: fallback ? 'fallback' : 'call', gender, name: fallback ? fallback.name : '' },
        ...(fallback ? { voiceNote: `This call did not keep its candidate voice, so another ${gender} voice reads this answer.` } : {}),
      };
    } catch (error) {
      warn(`[PracticeCall] example answer not spoken: ${error?.code || error?.message || error}`);
      return { audioUrl: null, voiceError: VOICE_FAILED };
    }
  }

  async function exampleAnswer(questionTurnIndex, { fresh = false } = {}) {
    if (typeof deps.draftText !== 'function') return { error: NOT_AVAILABLE };
    const { callId, replay, busy } = host.target();
    if (!replay || typeof callId !== 'string' || !callId) return { error: 'There is no call to look at.' };
    if (busy) return { error: 'A call is in progress.' };
    if (writing) return { error: BUSY };
    writing = true;
    const started = clock.now();
    let outcome = { error: FAILED };
    let voiced = false;
    let heardVoice = null;
    let chars = 0;
    try {
      const record = await store.readRecord(callId);
      const full = Array.isArray(record?.transcript) ? record.transcript : [];
      if (!Number.isInteger(questionTurnIndex) || questionTurnIndex < 0 || full[questionTurnIndex]?.speaker !== 'interviewer') {
        outcome = { error: 'That is not a question to answer.' };
        return outcome;
      }
      const examples = await store.readExamples(callId);
      const stored = examples[String(questionTurnIndex)];
      if (!fresh && stored && typeof stored.text === 'string' && stored.text) {
        outcome = { example: { questionTurnIndex, text: stored.text, audioUrl: stored.audioUrl ?? null, createdAt: stored.createdAt, ...(typeof stored.voiceNote === 'string' && stored.voiceNote ? { voiceNote: stored.voiceNote } : {}) } };
        return outcome;
      }
      const startArgs = await startArgsOf(callId, record);
      if (!startArgs) {
        outcome = { error: TOO_OLD };
        return outcome;
      }
      const transcript = transcriptForExample(full, questionTurnIndex);
      const parts = await host.loadParts(startArgs);
      const sources = await loadDraftSources({ resolve, userDataPath, warn, application: parts.application, args: startArgs, brief: parts.rawBrief });
      const participants = [
        ...(record.persona ? [{ id: 'A', name: record.persona.name }] : []),
        ...(Array.isArray(record.panel) ? record.panel.map(item => ({ id: item.id, name: item.name })) : []),
      ];
      const atMs = Number.isFinite(full[questionTurnIndex].atMs) ? full[questionTurnIndex].atMs : full[questionTurnIndex].startMs;
      const draft = await resolve('draftAnswer');
      const text = await draft({
        callText: deps.draftText, signal: new AbortController().signal,
        ...draftContext({
          brief: parts.brief, sources, application: parts.application, candidateName: parts.candidateName,
          transcript, participants, screen: screenAt(record.screens, atMs), pool: parts.pool,
        }),
      });
      if (typeof text !== 'string' || !text.trim()) throw new Error('the draft was empty');
      chars = text.length;
      const spoken = await speak({ callId, number: questionTurnIndex, text, record, transcript, brief: parts.brief });
      voiced = !!spoken.audioUrl;
      heardVoice = spoken.voice ?? null;
      const createdAt = Date.now();
      const note = spoken.voiceNote ? { voiceNote: spoken.voiceNote } : {};
      await store.writeExamples(callId, { ...examples, [questionTurnIndex]: { text, audioUrl: spoken.audioUrl, createdAt, ...note } });
      outcome = { example: { questionTurnIndex, text, audioUrl: spoken.audioUrl, createdAt, ...note, ...(spoken.voiceError ? { voiceError: spoken.voiceError } : {}) } };
      return outcome;
    } catch (error) {
      warn(`[PracticeCall] example answer failed: ${error?.code || error?.name || 'error'}`);
      outcome = { error: FAILED, code: error?.code || error?.message || 'error' };
      return { error: FAILED };
    } finally {
      writing = false;
      dbg('example-answer', {
        ms: Math.round(clock.now() - started), questionTurnIndex, chars, voiced, fresh: fresh === true,
        ...(heardVoice ? { voice: heardVoice } : {}),
        ...(outcome.error ? { error: outcome.code || outcome.error } : {}),
        ...(outcome.example ? { text: outcome.example.text } : {}),
      });
    }
  }

  return { exampleAnswer };
}
