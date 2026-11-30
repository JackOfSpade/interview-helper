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
const NO_VOICE = 'This call did not keep its voices, so the answer is text only.';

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
 *   buildVoice({ ids, key, tier, context }) -> the candidate voice (or null) }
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

  /** The text spoken in the candidate's voice and saved as a WAV: { audioUrl } or { audioUrl: null, voiceError? }. */
  async function speak({ callId, number, text, record, transcript, brief }) {
    const ids = record?.candidateVoiceIds;
    if (deps.candidateVoices !== true) return { audioUrl: null };
    // A call recorded before the voices were kept has nothing to speak with: the text still stands.
    if (!ids || typeof ids !== 'object' || !Object.keys(ids).length) return { audioUrl: null, voiceError: NO_VOICE };
    let key = null;
    try { key = await (await resolve('readKey'))(); } catch { key = null; }
    if (typeof key !== 'string' || !key) return { audioUrl: null, voiceError: VOICE_FAILED };
    try {
      let tier = 'free';
      try {
        const reported = await (await resolve('subscriptionTier'))({ fetch: deps.fetch ?? globalThis.fetch, key });
        if (typeof reported === 'string' && reported) tier = reported;
      } catch { /* the account rate falls back to the free tier */ }
      const voice = await host.buildVoice({ ids, key, tier, context: () => ({ transcript, brief }) });
      if (!voice || typeof voice.open !== 'function') throw new Error('no candidate voice');
      const stream = voice.open({ utteranceId: `example-${number}`, text, signal: new AbortController().signal });
      const chunks = [];
      stream.onAudio(chunk => { chunks.push(Buffer.from(chunk)); });
      await stream.done;
      const pcm = Buffer.concat(chunks);
      if (!pcm.length || !(stream.sampleRate > 0)) throw new Error('the voice sent no audio');
      const name = `example-${number}.wav`;
      await store.writeExampleAudio(callId, name, Buffer.concat([wavHeader(pcm.length, stream.sampleRate), pcm]));
      return { audioUrl: `practice-call://${callId}/examples/${name}` };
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
        outcome = { example: { questionTurnIndex, text: stored.text, audioUrl: stored.audioUrl ?? null, createdAt: stored.createdAt } };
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
      const createdAt = Date.now();
      await store.writeExamples(callId, { ...examples, [questionTurnIndex]: { text, audioUrl: spoken.audioUrl, createdAt } });
      outcome = { example: { questionTurnIndex, text, audioUrl: spoken.audioUrl, createdAt, ...(spoken.voiceError ? { voiceError: spoken.voiceError } : {}) } };
      return outcome;
    } catch (error) {
      warn(`[PracticeCall] example answer failed: ${error?.code || error?.name || 'error'}`);
      outcome = { error: FAILED, code: error?.code || error?.message || 'error' };
      return { error: FAILED };
    } finally {
      writing = false;
      dbg('example-answer', {
        ms: Math.round(clock.now() - started), questionTurnIndex, chars, voiced, fresh: fresh === true,
        ...(outcome.error ? { error: outcome.code || outcome.error } : {}),
        ...(outcome.example ? { text: outcome.example.text } : {}),
      });
    }
  }

  return { exampleAnswer };
}
