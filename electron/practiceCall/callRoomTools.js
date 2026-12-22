// The room each interviewer's voice sits in.

/**
 * Each interviewer sits in their own room: their dialogue stream is treated with a room derived
 * from their voice id before the panel voice mixes speakers. The warm-up line is never treated.
 * A processor that cannot be made or that throws leaves the audio untouched, warned once.
 */
export function createRoomTools({ resolve, warn }) {
  let roomWarned = false;
  const warnRoom = error => {
    if (roomWarned) return;
    roomWarned = true;
    warn(`[PracticeCall] call sound unavailable, audio left untreated: ${error?.message || error}`);
  };
  async function roomTools(owner) {
    let createCallSound = null;
    let roomFor = null;
    try { createCallSound = await resolve('callSound'); } catch (error) { warnRoom(error); }
    try { roomFor = await resolve('callRoom'); } catch (error) { warnRoom(error); }
    const rooms = new Map();
    // The amount the plan chose for each voice. It is read when a line's first audio arrives,
    // never when its stream opens, so any real utterance (all of them come after the plan; only the
    // warm-up, which is bypassed, can precede it) is treated with the chosen room.
    const amounts = owner ? (owner.roomAmounts ??= new Map()) : new Map();
    const roomOf = (voiceId, amount = amounts.get(voiceId)) => {
      if (typeof roomFor !== 'function' || !voiceId) return null;
      const given = Number.isFinite(amount) ? amount : null;
      const key = `${voiceId}|${given ?? ''}`;
      if (!rooms.has(key)) { let made = null; try { made = roomFor(String(voiceId), given) ?? null; } catch (error) { warnRoom(error); } rooms.set(key, made); }
      return rooms.get(key);
    };
    const setAmount = (voiceId, amount) => { if (voiceId) { if (Number.isFinite(amount)) amounts.set(voiceId, amount); else amounts.delete(voiceId); } };
    const treat = (stream, voiceId) => {
      if (typeof createCallSound !== 'function' || !stream || typeof stream.onAudio !== 'function') return stream;
      if (!roomOf(voiceId)) return stream;
      // Built when the first audio arrives, not when the stream opens: a stream may open at one
      // sample rate and fall back to another before it sends anything, and filters tuned for the
      // wrong rate would shift every frequency and stretch the room.
      let sound = null;
      let soundRate = 0;
      let failed = false;
      const soundFor = () => {
        const rate = Number(stream.sampleRate) || 24000;
        if (failed || (sound && soundRate === rate)) return sound;
        try { sound = createCallSound({ sampleRate: rate, room: roomOf(voiceId) }) ?? null; soundRate = rate; } catch (error) { warnRoom(error); sound = null; failed = true; }
        return sound;
      };
      // Several listeners may share one chunk; the stateful processor sees each chunk once.
      const done = new WeakMap();
      const apply = chunk => {
        if (!soundFor() || !chunk || typeof chunk !== 'object' || (!chunk.buffer && !Buffer.isBuffer(chunk))) return chunk;
        if (done.has(chunk)) return done.get(chunk);
        let out = chunk;
        try {
          const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          const treated = sound.process(raw);
          if (treated && treated.length === raw.length) out = Buffer.from(treated);
        } catch (error) { warnRoom(error); sound = null; failed = true; }
        done.set(chunk, out);
        return out;
      };
      const original = stream.onAudio;
      try { stream.onAudio = listener => original.call(stream, typeof listener === 'function' ? chunk => listener(apply(chunk)) : listener); } catch (error) { warnRoom(error); }
      return stream;
    };
    const wrap = base => options => {
      const factory = base(options);
      if (!factory || typeof factory.open !== 'function') return factory;
      return new Proxy(factory, {
        get(target, key) {
          if (key !== 'open') { const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value; }
          return (openOptions, ...rest) => {
            const stream = target.open(openOptions, ...rest);
            return openOptions?.utteranceId === 'warm-up' ? stream : treat(stream, options?.voiceId);
          };
        },
      });
    };
    return { wrap, roomOf, setAmount };
  }
  return roomTools;
}
