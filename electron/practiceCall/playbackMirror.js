// The interviewer's audio on its way to the speakers: each chunk passes the call codec once, and the same bytes go
// to the helper (what the candidate hears) and to the interviewer track (what the recording keeps).

export function createPlaybackMirror(helper, track, createCodec, warn) {
  const chunks = new Map();
  // One codec per utterance: its frame buffer and encoder state belong to that line alone.
  const codecs = new Map();
  let codecWarned = false;
  const codecFor = (id, rate) => {
    if (typeof createCodec !== 'function') return null;
    if (codecs.has(id)) return codecs.get(id);
    let made = null;
    try {
      made = createCodec({ sampleRate: rate, onError: error => {
        if (codecWarned) return;
        codecWarned = true;
        warn(`[PracticeCall] call codec unavailable, audio left untreated: ${error?.message || error}`);
      } }) ?? null;
    } catch (error) {
      made = null;
      if (!codecWarned) { codecWarned = true; warn(`[PracticeCall] call codec unavailable, audio left untreated: ${error?.message || error}`); }
    }
    codecs.set(id, made);
    return made;
  };
  // What the codec still holds when the line ends or is cut off. Empty when there is no codec.
  const drainCodec = id => {
    const codec = codecs.get(id);
    codecs.delete(id);
    if (!codec) return null;
    try { const tail = codec.flush?.(); return tail && tail.length ? Buffer.from(tail) : null; } catch { return null; }
  };
  // A track that takes chunks as they come joins and converts them once; any other gets the whole line each time.
  const appends = typeof track?.appendUtterance === 'function';
  const record = (id, buffer, rate) => {
    if (appends) {
      rates.set(id, rate);
      safe(() => track.appendUtterance(id, buffer, rate));
      return;
    }
    const list = chunks.get(id) || [];
    list.push(Buffer.from(buffer));
    chunks.set(id, list);
    rates.set(id, rate);
    // R1: keep the writer's duration current so pause/ended positions are valid.
    register(id, Buffer.concat(list), rate);
  };
  const rates = new Map();
  const safe = (fn, ...args) => { try { return fn?.(...args); } catch { return undefined; } };
  // R1: the track writer throws 'unknown utterance' unless the id is registered first.
  const register = (id, pcm, sampleRate) => safe(() => track?.addUtterance?.(id, pcm, sampleRate));
  const free = id => { chunks.delete(id); rates.delete(id); codecs.delete(id); };
  return {
    play(id, sampleRate) {
      const result = helper.play?.(id, sampleRate);
      const rate = sampleRate || rates.get(id) || 24000;
      rates.set(id, rate);
      chunks.set(id, chunks.get(id) || []);
      if (appends) safe(() => track.appendUtterance(id, Buffer.alloc(0), rate));
      else register(id, Buffer.alloc(0), rate);
      return result;
    },
    pushAudio(id, pcm, sampleRate) {
      const raw = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm?.buffer ?? pcm, pcm?.byteOffset ?? 0, pcm?.byteLength ?? 0);
      // The audio is already treated per interviewer (see roomTools), so what the candidate hears
      // and what the interviewer track records is this same buffer.
      const rate = sampleRate || rates.get(id) || 24000;
      // Then the call codec, which every interviewer chunk passes through exactly once; the
      // candidate hears and the track records the same bytes. A codec that fails passes through.
      let buffer = raw;
      const codec = codecFor(id, rate);
      if (codec) {
        try { const coded = codec.process(raw); if (coded && coded.length === raw.length) buffer = Buffer.from(coded); } catch (error) { codecs.set(id, null); if (!codecWarned) { codecWarned = true; warn(`[PracticeCall] call codec unavailable, audio left untreated: ${error?.message || error}`); } }
      }
      record(id, buffer, rate);
      return helper.pushAudio?.(id, buffer, sampleRate);
    },
    endUtterance(id) {
      const tail = drainCodec(id);
      if (tail) { record(id, tail, rates.get(id) || 24000); helper.pushAudio?.(id, tail, rates.get(id) || 24000); }
      if (!appends) register(id, Buffer.concat(chunks.get(id) || []), rates.get(id) || 24000);
      free(id);
      return helper.endUtterance?.(id);
    },
    cancel(id) {
      const tail = drainCodec(id);
      if (tail) { const rate = rates.get(id) || 24000; record(id, tail, rate); try { helper.pushAudio?.(id, tail, rate); } catch { /* the line is being cut off anyway */ } }
      free(id);
      return helper.cancel?.(id);
    },
    pause(id) { return helper.pause?.(id); },
    resume(id) { return helper.resume?.(id); },
    mute(muted) { return helper.mute?.(muted); },
    // The candidate's voice mixed into the microphone signal: it goes on the candidate's own track (candidate.wav),
    // so nothing here is recorded on the interviewer track and no codec touches it. An older helper cannot inject.
    canInject() { return helper.canInject?.() === true; },
    inject(id, sampleRate) { return helper.inject?.(id, sampleRate); },
    injectAudio(id, pcm) { return helper.injectAudio?.(id, pcm); },
    injectEnd(id) { return helper.injectEnd?.(id); },
    injectCancel(id, fadeMs) { return helper.injectCancel?.(id, fadeMs); },
    // R2: the helper forwards `utteranceId`; track timing follows the helper clock, not ours.
    helperEvent(event) {
      if (event?.type !== 'playback') return;
      const id = event.utteranceId;
      if (!id) return;
      const atMs = Number.isFinite(event.atMs) ? event.atMs : 0;
      const positionMs = Number.isFinite(event.positionMs) ? event.positionMs : 0;
      if (event.state === 'started') safe(() => track?.started?.(id, atMs));
      else if (event.state === 'paused') safe(() => track?.paused?.(id, positionMs, atMs));
      else if (event.state === 'resumed') safe(() => track?.resumed?.(id, atMs));
      else if (event.state === 'finished' || event.state === 'cancelled') safe(() => track?.ended?.(id, positionMs, atMs));
    },
  };
}
