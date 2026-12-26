/** Who is on the call: speaker tags, the floor, remarks over a speaker, who said which part of a reply, and the notes about people the lead is owed. */
import { nameIndex, nonSpace, stripAudioTags } from './spokenText.js';
import { clamp, attempt } from './shared.js';

export function createPanel(call) {
  const { handoverRandom, th, transcript, speakers, leadId } = call;
  let floor = leadId;
  let joinedQueue = [];
  let unknownPending = false; // the lead wrote lines for someone never on this call; it is told once, like absentQueue
  let absentQueue = []; // ids of cast colleagues the lead gave the floor to before they joined; the lead is told once

  const castMember = id => speakers?.find(item => item.id === id);
  const lineOf = entry => {
    if (entry.speaker === 'interviewer') {
      // On a panel call a restarted session must be able to tell who said what.
      const nameOf = id => castMember(id)?.name || 'Interviewer';
      if (speakers && Array.isArray(entry.segments) && entry.segments.length > 1) return entry.segments.map(item => `${nameOf(item.speakerId)}: '${item.text}'`).join('\n');
      return `${speakers && entry.speakerId ? nameOf(entry.speakerId) : 'Interviewer'}: '${entry.text}'`;
    }
    return `${entry.channel === 'chat' ? 'Candidate (typed in chat)' : 'Candidate'}: '${entry.text}'`;
  };
  const lastSpoken = () => {
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
      const entry = transcript[index];
      if (!(entry.speaker === 'interviewer' && entry.channel !== 'chat' && !entry.overlay && entry.text)) continue;
      // A reply several interviewers spoke in is given by speaker: as one quote it read as one person's words, and the
      // reaction that follows may be voiced by any of them.
      if (speakers && Array.isArray(entry.segments) && entry.segments.length > 1) {
        return entry.segments.map(item => ({ name: castMember(item.speakerId)?.name || 'Interviewer', text: stripAudioTags(item.text) }));
      }
      return stripAudioTags(entry.text);
    }
    return undefined;
  };

  /** Who is on the call and who is not yet, as the lead is told with every message; undefined when everyone is here. */
  function presenceNow() {
    if (!speakers) return undefined;
    const notJoined = speakers.filter(item => !item.present).map(item => item.name);
    if (!notJoined.length) return undefined;
    return { here: speakers.filter(item => item.present).map(item => item.name), notJoined };
  }
  const presenceNote = ({ here, notJoined }) => `[On the call: ${here.join(', ')}. Not joined yet: ${notJoined.join(', ')}.]`;
  /** Names the lead gave the floor to who are still not on the call. */
  const handoverNames = () => absentQueue.map(id => castMember(id)).filter(item => item && !item.present).map(item => item.name);

  /** How much of each note owed to the lead a message being built now carries (none on the connect message). */
  const noteCounts = greeting => ({ joined: greeting ? 0 : joinedQueue.length, absent: greeting ? 0 : absentQueue.length, unknown: greeting ? false : unknownPending });
  const joinedNotes = () => joinedQueue.map(({ name, atMs }) => ({ name, agoMs: Math.max(0, call.timers.elapsed() - atMs) }));
  const unknownSpeakerOwed = () => unknownPending;
  function clearAbsent() { absentQueue = []; }
  const floorId = () => floor;

  /** The notes the delivered message carried are told; what the reply itself raised after it is owed. */
  function markPanelNotesDelivered(reply) {
    joinedQueue = joinedQueue.slice(reply.used.joined);
    absentQueue = absentQueue.slice(reply.used.absent);
    for (const id of reply.absent) if (!absentQueue.includes(id)) absentQueue.push(id);
    if (reply.used.unknown) unknownPending = false;
    if (reply.unknown) unknownPending = true;
  }

  /** A late colleague arrived: the model hears about it with the next message, never on its own. */
  function participantJoined(id) {
    const member = castMember(id);
    if (!member || call.phase === 'ended') return;
    if (member.present) return;
    member.present = true;
    joinedQueue.push({ name: member.name, atMs: call.timers.elapsed() });
  }

  function noteAbsent(reply, member) {
    if (!reply.absent.includes(member.id)) reply.absent.push(member.id);
    // Written after delivery began (commit already ran): the lead still has to be told.
    if (reply.committed && !absentQueue.includes(member.id)) absentQueue.push(member.id);
  }

  function noteUnknown(reply) {
    reply.unknown = true;
    if (reply.committed) unknownPending = true;
  }

  /** Whether what the lead writes next is attributed to a cast colleague who has not joined (a pending tag counts). */
  function absentAt(reply) {
    if (reply.tagged !== null) {
      const member = castMember(reply.tagged);
      if (member) return !member.present;
      return !onCall(reply.tagged); // never cast: nobody is on the call under that id
    }
    return reply.dropping;
  }

  /** Whether an id is a person on the call right now; in a solo call only the lead is. */
  function onCall(id) {
    if (!speakers) return id === leadId;
    return castMember(id)?.present === true;
  }

  /**
   * A speaker tag only counts for an interviewer who is on the call; the lead stays the default. A cast colleague who has
   * not joined gets nothing said in their name: what is attributed to them is dropped until the reply switches to someone
   * on the call, and the lead is told afterwards. An id never cast is treated the same way (the lead is told with no name).
   */
  function applyTag(reply) {
    const id = reply.tagged;
    const cutIn = reply.taggedCutIn;
    reply.tagged = null;
    reply.taggedCutIn = false;
    if (id === null) return;
    const member = castMember(id);
    if (!onCall(id)) {
      reply.dropping = true; reply.heldTag = '';
      if (member) noteAbsent(reply, member); else noteUnknown(reply);
      return;
    }
    if (!speakers) { reply.dropping = false; return; } // the lead's own tag in a solo call
    reply.dropping = false; // the voice never left the speaker before the dropped segment
    if (id === reply.writer) return;
    const from = reply.writer;
    reply.writer = id;
    call.voiceOut.cancelJoinFlush(reply); // the segment that held the first sentence ends here and is voiced whole
    reply.heldTag = ''; // a delivery tag shapes only its own speaker's next words
    reply.segChars = 0;
    reply.openerInSegment = false; // the acknowledgement belongs to the segment that just ended
    // The switch travels with the texts, so it reaches the voice between the same sentences the model wrote it between.
    // The second argument carries the cut-in flag, or for a plain switch the quiet the colleague waits (afterQuietMs); the voice
    // adds only what is not already there, and nothing when no one has spoken yet. A voice that ignores it plays as before.
    const options = cutIn ? { cutIn: true } : { afterQuietMs: handoverQuietMs() };
    if (!cutIn) call.emit({ type: 'handover', speakerId: id, from: from ?? null, quietMs: options.afterQuietMs });
    if (reply.gateOpen) attempt(() => reply.stream.setSpeaker?.(id, options));
    else reply.voiceQueue.push({ speakerId: id, options });
  }

  /** The quiet a colleague leaves before speaking after another interviewer (handoverQuietMinMs..MaxMs), a whole number of ms. */
  function handoverQuietMs() {
    const span = Math.max(0, th.handoverQuietMaxMs - th.handoverQuietMinMs);
    return Math.round(th.handoverQuietMinMs + clamp(Number(handoverRandom()) || 0, 0, 1) * span);
  }

  /** Consecutive parts by the same speaker, as { speakerId, text } segments. */
  function partSegments(reply) {
    const segs = [];
    reply.parts.forEach((part, index) => {
      const speakerId = reply.partSpeakers[index] ?? reply.openSpeaker;
      const last = segs.at(-1);
      if (last && last.speakerId === speakerId) last.parts.push(part);
      else segs.push({ speakerId, parts: [part] });
    });
    return segs.map(item => ({ speakerId: item.speakerId, text: stripAudioTags(item.parts.join(' ')) }));
  }

  /** The words heard up to a playback position, grouped into the segments they belong to. */
  function heardSegments(reply, positionMs) {
    const runs = [];
    for (const word of reply.words) {
      if (word.endMs > positionMs) continue;
      const speakerId = word.speakerId ?? reply.openSpeaker;
      const last = runs.at(-1);
      if (last && last.speakerId === speakerId) last.words.push(word.word);
      else runs.push({ speakerId, words: [word.word] });
    }
    return runs.map(run => ({ speakerId: run.speakerId, text: stripAudioTags(run.words.join(' ')) }));
  }

  /** Who spoke first, and (only when more than one segment was spoken) the segments, on a panel entry. */
  function applyEntrySegments(reply, segs) {
    const entry = reply.entry;
    if (!speakers || !entry) return;
    const kept = segs.filter(item => item.text);
    if (kept.length) entry.speakerId = kept[0].speakerId;
    if (kept.length > 1) entry.segments = kept;
    else delete entry.segments;
  }

  function refreshEntry(reply) {
    const entry = reply.entry;
    if (!entry) return;
    entry.text = stripAudioTags(reply.parts.join(' '));
    if (!entry.interrupted) applyEntrySegments(reply, partSegments(reply));
  }

  function captionEvent(reply, final) {
    const entry = reply.entry;
    const event = { type: 'caption', speaker: 'interviewer', text: entry.text, final };
    if (speakers) {
      event.speakerId = entry.segments?.at(-1)?.speakerId ?? entry.speakerId;
      // Two interviewers in one reply: the caption says who said which part.
      if (Array.isArray(entry.segments) && entry.segments.length > 1) event.segments = entry.segments.map(item => ({ ...item }));
    }
    return event;
  }

  /** The interviewer who spoke last is the one who holds the floor for the next reply. */
  function settleFloor(reply) {
    const entry = reply.entry;
    if (!speakers || !entry) return;
    const id = entry.segments?.at(-1)?.speakerId ?? entry.speakerId;
    if (id) floor = id;
  }

  /** Emit a speaker event when the playback position has reached a segment by a different interviewer. */
  function showSpeaker(reply) {
    if (!speakers || !reply.playbackStarted) return;
    let id = reply.openSpeaker;
    let bestStart = -Infinity;
    for (const item of reply.speakerStarts) {
      if (item.startMs <= reply.positionMs && item.startMs >= bestStart) { id = item.speakerId; bestStart = item.startMs; }
    }
    if (id === reply.shownSpeaker) return;
    reply.shownSpeaker = id;
    call.emit({ type: 'speaker', speakerId: id });
  }

  function addChat(reply, chat) {
    if (reply.chats.includes(chat)) return; // de-duplicated per reply by exact text
    if (absentAt(reply)) return; // written inside a segment attributed to a colleague who has not joined
    reply.chats.push(chat);
    // Posted when playback reaches the words before it, like a screen or pad control.
    call.controls.addControl(reply, { kind: 'chat', text: chat });
  }

  /** The interviewer speaking at this point of the reply, as applyTag would resolve it (without consuming the tag). */
  function writerNow(reply) {
    const id = reply.tagged;
    if (speakers && id && id !== reply.writer && speakers.some(item => item.id === id && item.present)) return id;
    return reply.writer ?? leadId;
  }

  /**
   * A short remark by another interviewer heard over the current speaker. Dropped (never spoken as text) unless the
   * speaker is another interviewer on the call (one who has not joined is also noted for the lead). A reply may carry any number,
   * by the same or different colleagues; they may overlap each other. A voice without overlay support plays nothing.
   */
  function addOverlay(reply, over) {
    const id = over?.speakerId;
    if (!id) return;
    const member = castMember(id);
    if (!member) { if (!onCall(id)) noteUnknown(reply); return; } // nothing is spoken for someone never cast
    if (!member.present) { noteAbsent(reply, member); return; } // nothing is spoken in their name
    if (id === writerNow(reply) || absentAt(reply)) return;
    const text = String(over.text ?? '').trim();
    if (!text) return;
    // The tag sits inside the writer's sentence; a speaker switch still waiting means the new speaker has said nothing yet.
    const sameSegment = writerNow(reply) === reply.writer;
    // The parser counts only the main reply's text in this segment; the acknowledgement already sent on it comes first.
    // The parser knows nothing of gaps and counts from the speaker tag; the voice counts from the latest gap.
    const afterChars = Number.isFinite(over.afterChars)
      ? Math.max(0, over.afterChars - reply.gapParserChars) + (sameSegment && reply.openerInSegment ? reply.openerChars : 0)
      : (sameSegment ? reply.segChars : 0);
    const request = { speakerId: id, text, afterChars };
    // Captions show what is heard: the parser's spoken form, else the text without delivery tags.
    reply.overlayCaptions.push({ speakerId: id, text, caption: typeof over.spoken === 'string' && over.spoken.trim() ? over.spoken.trim() : stripAudioTags(text).trim(), reported: false });
    if (typeof reply.stream?.overlay !== 'function') return;
    if (reply.gateOpen) attempt(() => reply.stream.overlay(request));
    else reply.voiceQueue.push({ overlay: request });
  }

  /** Whether the candidate already knows who a colleague is from earlier in the call: an interviewer named them, or they spoke a line of their own. */
  function introducedEarlier(id) {
    const member = castMember(id);
    return transcript.some(entry => entry?.speaker === 'interviewer' && !entry.overlay
      && (Array.isArray(entry.segments) && entry.segments.length ? entry.segments : [{ speakerId: entry.speakerId, text: entry.text }])
        .some(segment => segment.speakerId === id || nameIndex(segment.text, member) >= 0));
  }

  /**
   * Heard 2026-11-22: a colleague's "Hey Jack." over the lead's opening played before the lead had said who they were,
   * and the lead covered it with "That's Kofi you just heard". A remark over the speaker by a colleague the candidate
   * has not yet been told about waits until this reply names them, and is then heard at the end of the sentence that
   * does; one never named in the reply is not heard at all. Returns true when the remark was taken here.
   */
  function holdUntilIntroduced(reply, over) {
    const id = over?.speakerId;
    const member = castMember(id);
    if (!member || !member.present || id === leadId || id === writerNow(reply) || absentAt(reply)) return false; // addOverlay drops those
    // `introduced` on a speaker: the host says the candidate already knows who they are.
    if (member.introduced === true || introducedEarlier(id)) return false;
    const named = reply.namedAt[id];
    if (named) {
      if (named.seg !== reply.parserSeg || !Number.isFinite(over.afterChars) || over.afterChars >= named.startChars) return false;
      addOverlay(reply, { ...over, afterChars: named.endChars });
      return true;
    }
    reply.heldOvers.push(over);
    return true;
  }

  /** Notes the colleagues a sentence of this reply names, and lets a remark held for that introduction be heard after it. */
  function noteNames(reply, sentence, beforeChars) {
    if (!speakers) return;
    for (const member of speakers) {
      if (member.id === leadId || reply.namedAt[member.id]) continue;
      const at = nameIndex(sentence, member);
      if (at < 0) continue;
      reply.namedAt[member.id] = { seg: reply.parserSeg, startChars: beforeChars + nonSpace(sentence.slice(0, at)), endChars: reply.parserChars };
      const waiting = reply.heldOvers.filter(over => over.speakerId === member.id);
      if (!waiting.length) continue;
      reply.heldOvers = reply.heldOvers.filter(over => over.speakerId !== member.id);
      for (const over of waiting) addOverlay(reply, { ...over, afterChars: reply.parserChars });
    }
  }

  /** Emit the overlays whose audio has started by the playback position (every one when it is Infinity). */
  function showOverlays(reply, positionMs) {
    if (!reply.entry && !reply.committed) return;
    while (reply.overlaysShown < reply.overlayStarts.length) {
      const item = reply.overlayStarts[reply.overlaysShown];
      if (item.offsetMs > positionMs) break;
      reply.overlaysShown += 1;
      if (!castMember(item.speakerId)?.present || !item.text) continue;
      const base = reply.entry && Number.isFinite(reply.entry.startMs) ? reply.entry.startMs + item.offsetMs : call.timers.helperTimelineMs();
      const atMs = Math.round(base);
      call.timedEntry({ speaker: 'interviewer', speakerId: item.speakerId, text: item.text, overlay: true }, atMs);
      call.emit({ type: 'overlay', speakerId: item.speakerId, text: item.text, atMs });
      call.emit({ type: 'caption', speaker: 'interviewer', speakerId: item.speakerId, text: item.text, final: true, overlay: true });
    }
  }

  return { castMember, lineOf, lastSpoken, presenceNow, presenceNote, handoverNames, noteCounts, joinedNotes, unknownSpeakerOwed, clearAbsent, floorId, markPanelNotesDelivered, participantJoined, absentAt, onCall, applyTag, partSegments, heardSegments, applyEntrySegments, refreshEntry, captionEvent, settleFloor, showSpeaker, addChat, writerNow, addOverlay, holdUntilIntroduced, noteNames, showOverlays };
}
