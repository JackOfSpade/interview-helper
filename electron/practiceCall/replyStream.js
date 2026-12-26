// The interviewer's reply as it streams in: cut into sentences, with the control tags read out and never spoken. No I/O.

// Stray dots or dashes on their own are not speech (a cut-in dash with words before it is).
const ONLY_DOTS = /^[.…\s\u2014\u2013-]+$/u;
const LISTEN = '<listen/>';
const PASS = '<pass/>';
const END_CALL = '<end-call/>';
const CHAT_OPEN = '<chat>';
const CHAT_CLOSE = '</chat>';
const SPEAKER_OPEN = '<speaker';
const ASKED_OPEN = '<asked';
const ASKED_TAG = /^<asked\s+n\s*=\s*["']?(\d{1,4})["']?\s*\/?>/;
const WAIT_OPEN = '<wait';
// <wait s="N"/>, or <wait s="N" statement/> for a reply that asked the candidate nothing (the word on either side of s).
const WAIT_TAG = /^<wait(\s+statement)?\s+s\s*=\s*["']?(\d{1,5})["']?(\s+statement)?\s*\/?>/;
const PAUSE_OPEN = '<pause';
const PAUSE_TAG = /^<pause\s+s\s*=\s*["']?(\d{1,5}(?:\.\d+)?)["']?\s*\/?>/;
const OVER_OPEN = '<over';
const OVER_OPEN_TAG = /^<over\s+id\s*=\s*["']?([A-Za-z])["']?\s*(\/?)>/;
const OVER_CLOSE = '</over>';
// A segment is broken off (a cut-in follows) when its last character is an em dash, an en dash or a hyphen.
// A hyphen inside a word ("follow-up") is never the last character, so it cannot count.
const BREAK_CHARS = new Set(['\u2014', '\u2013', '-']);
const OVER_BUF_MAX = 200;
const SPEAKER_TAG = /^<speaker\s+id\s*=\s*["']?([A-Za-z])["']?\s*\/?>/;
const PARTIAL_SPEAKER_MAX = 40;
const SCREEN_CLOSE = '</screen>';
/** True when the text ends inside a fenced code block: an odd number of fence lines so far. */
const insideFence = value => value.split('\n').filter(line => /^\s*```/.test(line)).length % 2 === 1;
export const SCREEN_TITLE_MAX = 120;
export const SCREEN_CONTENT_MAX = 6000;
const PAD_LANG_MAX = 30;
const PARTIAL_TAG_MAX = 300;
const CONTROL_NAME = /^<(screen-stop|screen|pad-open|pad-close)(?=[\s/>]|$)/;
// Attributes (title, delay) in any order, each quoted with either quote mark; a quoted value may hold ">".
const SCREEN_OPEN_TAG = /^<screen((?:\s+[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))*|\s[^>"']*)?\s*>/;
// The self-closing form that shows a prepared screen by reference: <screen ref="p1.2" delay="6"/>.
const SCREEN_REF_TAG = /^<screen((?:\s+[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"'/]+))+)\s*\/>/;
const SCREEN_REF_MAX = 40;
/** True when no ">" outside a quoted attribute value has arrived yet (a quote opens right after an equals sign), so the tag may still be unfinished. */
const lacksUnquotedClose = value => {
  let quote = '';
  let previous = '';
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '>') return false;
    else if ((char === '"' || char === "'") && previous === '=') quote = char;
    if (!/\s/.test(char)) previous = char;
  }
  return true;
};
const SELF_CLOSING = { 'screen-stop': /^<screen-stop\s*\/?>/, 'pad-close': /^<pad-close\s*\/?>/, 'pad-open': /^<pad-open(\s[^>]*?)?\s*\/?>/ };
const CONTROL_PREFIXES = ['<screen-stop', '<screen', '<pad-open', '<pad-close'];
const attr = (source, name) => {
  const match = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`).exec(source || '');
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
};

/** <pad-open fresh/>: the bare word or fresh="true" (not "false"), never a word inside another attribute's value. */
const freshPad = source => {
  const pair = /([A-Za-z-]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+)/g;
  const said = readAttrs(source).fresh;
  return said === undefined ? /(?:^|\s)fresh(?=[\s/]|$)/.test(String(source || '').replace(pair, ' ')) : said.trim().toLowerCase() !== 'false';
};

/** Attributes read one after another, so a value that looks like another attribute (title="delay=3") is never misread. */
export const readAttrs = source => {
  const found = {};
  for (const match of (source || '').matchAll(/([A-Za-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g)) found[match[1]] ??= match[2] ?? match[3] ?? match[4] ?? '';
  return found;
};

/**
 * Incremental parser: one complete spoken sentence per entry, tags never included.
 * `items` lists the same sentences in order together with the speaker switches between them:
 * { sentence }, { speaker } or { speaker, cutIn: true } (an upper-case id; cutIn marks a switch to a different interviewer right after a segment broken off by a dash), { asked } (the plan number of a question the lead marked as asked, never spoken), { pause: seconds } (a <pause s="N"/> tag: N seconds of silence at that point, never spoken), { wait: seconds } or { wait: seconds, statement: true } (a <wait s="N"/> tag: how long silence is normal after this reply; statement when the reply asked the candidate nothing), { over: { speakerId, text, spoken, afterChars } } (a short remark by another interviewer heard over the current speaker, reported after the sentence it sits in; the sentence text is as if the tag were absent; text keeps a leading delivery tag, spoken has bracketed tags removed; afterChars is the count of non-whitespace characters of the current speaker segment's text before the tag), { screen: { ref, delaySeconds } } (a prepared screen shown by reference, written <screen ref="p1.2" delay="6"/>; the consumer resolves the ref) or { screen: { title, content, delaySeconds } } (delaySeconds: the delay attribute as a number of seconds, null when absent or not a number), { screenStop: true }, { pad: { open: true, lang } } or { pad: { open: false } }, so a consumer can keep each sentence with its speaker.
 */
export function createReplyStreamParser() {
  let pending = '';
  let decided = false;
  let control = null;
  let endCall = false;
  let stopped = false;
  let inChat = false;
  let chatBuf = '';
  let inScreen = false;
  let screenTitle = '';
  let screenDelay = null;
  let screenBuf = '';
  let inOver = false;
  let overId = null;
  let overBuf = '';
  let overDropped = false;
  let currentSpeaker = null;
  // Characters of the current speaker segment already emitted as sentences (joined by one space).
  let segLen = 0;
  // Last non-space character of the current speaker segment's text already emitted as sentences.
  let segLast = '';
  // Overlays waiting for the sentence they sit inside: offset is into the unemitted body text.
  let overQueue = [];
  let carry = '';
  let trimNext = false;
  const snapshot = (sentences, chats = [], items = sentences.map(sentence => ({ sentence }))) => ({ control, sentences, endCall, chats, items });

  /** Splits complete sentences off `body`; `flush` also emits the unterminated remainder. */
  function split(body, flush) {
    const sentences = [];
    let start = 0;
    for (let index = 0; index < body.length; index += 1) {
      const char = body[index];
      if (char !== '.' && char !== '?' && char !== '!') continue;
      const next = body[index + 1];
      const terminal = next === undefined
        ? char !== '.' || flush || !/\d/.test(body[index - 1] || '')
        : /\s/.test(next);
      if (!terminal) continue;
      const sentence = body.slice(start, index + 1).trim();
      // An ellipsis that arrives one dot at a time leaves dots behind the sentence already sent.
      // On their own they are not a sentence: spoken or shown, they are just stray full stops.
      if (sentence && !ONLY_DOTS.test(sentence)) sentences.push(sentence);
      start = index + 1;
    }
    const remainder = body.slice(start);
    if (flush) {
      if (remainder.trim() && !ONLY_DOTS.test(remainder.trim())) sentences.push(remainder.trim());
      return { sentences, remainder: '', consumed: body.length };
    }
    return { sentences, remainder, consumed: start };
  }

  /** A tag that failed its strict pattern: dropped when its '>' arrived, held back while still short, else null. */
  function malformedTag(tail, at) {
    const close = tail.indexOf('>');
    if (close >= 0) return { at, kind: 'junk', length: close + 1 };
    if (tail.length < PARTIAL_SPEAKER_MAX) return { at, kind: 'partial' };
    return null;
  }

  /** First tag (complete or a possible partial prefix) in spoken text, or null. */
  function findTag(rest) {
    for (let at = rest.indexOf('<'); at >= 0; at = rest.indexOf('<', at + 1)) {
      const tail = rest.slice(at);
      if (tail.startsWith(END_CALL)) return { at, kind: 'end' };
      if (tail.startsWith(CHAT_OPEN)) return { at, kind: 'open' };
      if (tail.startsWith(SPEAKER_OPEN)) {
        const match = SPEAKER_TAG.exec(tail);
        if (match) return { at, kind: 'speaker', id: match[1].toUpperCase(), length: match[0].length };
        // A broken speaker tag is dropped rather than read aloud; an unfinished one waits for more text.
        const malformed = malformedTag(tail, at);
        if (malformed) return malformed;
        continue;
      }
      if (tail.startsWith(WAIT_OPEN)) {
        const match = WAIT_TAG.exec(tail);
        if (match) return { at, kind: 'wait', seconds: Number(match[2]), statement: !!(match[1] || match[3]), length: match[0].length };
        const malformed = malformedTag(tail, at);
        if (malformed) return malformed;
        continue;
      }
      if (tail.startsWith(PAUSE_OPEN)) {
        // A pause with a value that is not a number is dropped, never read aloud.
        const match = PAUSE_TAG.exec(tail);
        if (match) return { at, kind: 'pause', seconds: Number(match[1]), length: match[0].length };
        const malformed = malformedTag(tail, at);
        if (malformed) return malformed;
        continue;
      }
      if (tail.startsWith(OVER_OPEN) && tail.length > OVER_OPEN.length && /[\s>]/.test(tail[OVER_OPEN.length])) {
        const match = OVER_OPEN_TAG.exec(tail);
        // A self-closing tag has no remark: it is dropped and the speaker's text goes on.
        if (match) return match[2] ? { at, kind: 'junk', length: match[0].length } : { at, kind: 'over', id: match[1].toUpperCase(), length: match[0].length };
        const close = tail.indexOf('>');
        // A broken open tag still hides its text: the remark is dropped, never spoken by the current speaker.
        if (close >= 0) return tail[close - 1] === '/' ? { at, kind: 'junk', length: close + 1 } : { at, kind: 'over', id: null, length: close + 1 };
        if (tail.length < PARTIAL_SPEAKER_MAX) return { at, kind: 'partial' };
        continue;
      }
      // A closing tag with no open remark is removed, never spoken.
      if (tail.startsWith(OVER_CLOSE)) return { at, kind: 'stray', length: OVER_CLOSE.length };
      if (tail.startsWith(ASKED_OPEN)) {
        const match = ASKED_TAG.exec(tail);
        if (match) return { at, kind: 'asked', number: Number(match[1]), length: match[0].length };
        const malformed = malformedTag(tail, at);
        if (malformed) return malformed;
        continue;
      }
      if (CONTROL_NAME.test(tail)) {
        const close = tail.indexOf('>');
        if (close < 0) {
          if (tail.length < PARTIAL_TAG_MAX) return { at, kind: 'partial' };
          continue;
        }
        const name = CONTROL_NAME.exec(tail)[1];
        if (name === 'screen') {
          const byRef = SCREEN_REF_TAG.exec(tail);
          if (byRef) {
            const attrs = readAttrs(byRef[1]);
            const delay = (attrs.delay || '').trim();
            // A self-closing screen with no ref has nothing to show: it is dropped, never spoken.
            if (!(attrs.ref || '').trim()) return { at, kind: 'junk', length: byRef[0].length };
            return { at, kind: 'screen-ref', ref: attrs.ref.trim().slice(0, SCREEN_REF_MAX), delaySeconds: /^\d+(?:\.\d+)?$/.test(delay) ? Number(delay) : null, length: byRef[0].length };
          }
          const match = SCREEN_OPEN_TAG.exec(tail);
          if (match) {
            const attrs = readAttrs(match[1]);
            const delay = (attrs.delay || '').trim();
            return { at, kind: 'screen', title: attrs.title || '', delaySeconds: /^\d+(?:\.\d+)?$/.test(delay) ? Number(delay) : null, length: match[0].length };
          }
          // A ">" inside a quoted attribute value is not the end of the tag: wait for the rest of it.
          if (lacksUnquotedClose(tail) && tail.length < PARTIAL_TAG_MAX) return { at, kind: 'partial' };
        } else {
          const match = SELF_CLOSING[name].exec(tail);
          if (match && name === 'pad-open') return { at, kind: 'pad-open', lang: attr(match[1], 'lang'), fresh: freshPad(match[1]), length: match[0].length };
          if (match) return { at, kind: name, length: match[0].length };
        }
        return { at, kind: 'junk', length: close + 1 };
      }
      if (CONTROL_PREFIXES.some(name => name.startsWith(tail))) return { at, kind: 'partial' };
      if (END_CALL.startsWith(tail) || CHAT_OPEN.startsWith(tail) || SPEAKER_OPEN.startsWith(tail) || ASKED_OPEN.startsWith(tail) || WAIT_OPEN.startsWith(tail) || PAUSE_OPEN.startsWith(tail) || OVER_OPEN.startsWith(tail) || OVER_CLOSE.startsWith(tail)) return { at, kind: 'partial' };
    }
    return null;
  }

  function partialCloseLength(rest, closer = CHAT_CLOSE) {
    for (let size = Math.min(closer.length - 1, rest.length); size > 0; size -= 1) {
      if (rest.endsWith(closer.slice(0, size))) return size;
    }
    return 0;
  }

  function drain(final) {
    const sentences = [];
    const chats = [];
    const items = [];
    if (stopped) return { sentences, chats, items };
    if (!decided) {
      const head = pending.trimStart();
      if (!head) return { sentences, chats, items };
      // "[listen/]" (seen live from the acknowledgement model) is the control too, never a delivery tag.
      // So are "<listen />" and "<listen>": the spaces are taken out before the text is compared.
      const tag = head.replace(/^\[(listen|pass)\s*\/?\]/u, '<$1/>').replace(/^\[(?=[^\]]*$)/u, '<')
        .replace(/^<(listen|pass)\s+(?=\/|>|$)/u, '<$1').replace(/^<(listen|pass)>/u, '<$1/>');
      if (!final && ((tag.length < LISTEN.length && LISTEN.startsWith(tag)) || (tag.length < PASS.length && PASS.startsWith(tag)))) return { sentences, chats, items };
      decided = true;
      if (tag.startsWith(LISTEN)) { control = 'listen'; stopped = true; pending = ''; return { sentences, chats, items }; }
      if (tag.startsWith(PASS)) { control = 'pass'; stopped = true; pending = ''; return { sentences, chats, items }; }
    }
    // A chat is also placed among the items, so the engine can post it when the words before it have been heard.
    const emitChat = value => { const chat = value.trim(); if (chat) { chats.push(chat); items.push({ chat }); } };
    // Text before an unfinished remark waits here, so the remark's own text is not mistaken for it.
    let body = carry;
    carry = '';
    let hold = '';
    let rest = pending;
    pending = '';
    const flushBody = flush => {
      const result = split(body, flush);
      sentences.push(...result.sentences);
      for (const sentence of result.sentences) {
        items.push({ sentence });
        segLen += nonSpace(sentence);
        segLast = sentence.trimEnd().slice(-1);
      }
      // An overlay is reported once the sentence it sits in has been sent, so the voice already has the text.
      const later = [];
      for (const entry of overQueue) {
        if (entry.offset <= result.consumed) items.push(entry.item);
        else later.push({ ...entry, offset: entry.offset - result.consumed });
      }
      overQueue = later;
      body = result.remainder;
    };
    const nonSpace = value => value.replace(/\s/g, '').length;
    const closeOver = value => {
      const remark = value.replace(/\s+/g, ' ').trim();
      // Delivery tags in square brackets are not spoken.
      const spokenText = remark.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!overId || !spokenText || overId === currentSpeaker) return;
      // afterChars: non-whitespace characters this speaker segment has been sent before the tag.
      const afterChars = segLen + split(body, true).sentences.reduce((sum, sentence) => sum + nonSpace(sentence), 0);
      overQueue.push({ offset: body.length, item: { over: { speakerId: overId, text: remark, spoken: spokenText, afterChars } } });
    };
    for (;;) {
      if (inOver) {
        // A remark ends at "</over>"; any other "<" ends the attempt and parsing resumes at it.
        const lt = rest.indexOf('<');
        const piece = lt >= 0 ? rest.slice(0, lt) : rest;
        if (!overDropped) {
          overBuf += piece;
          if (overBuf.length > OVER_BUF_MAX) { overDropped = true; overBuf = ''; }
        }
        if (lt < 0) {
          if (final) { inOver = false; overBuf = ''; overDropped = false; }
          rest = '';
          break;
        }
        const tail = rest.slice(lt);
        if (tail.startsWith(OVER_CLOSE)) {
          if (!overDropped) closeOver(overBuf);
          inOver = false; overBuf = ''; overDropped = false;
          rest = tail.slice(OVER_CLOSE.length);
          // The text around a removed tag reads as if it were not there: no doubled space.
          trimNext = true;
          continue;
        }
        if (!final && OVER_CLOSE.startsWith(tail)) { hold = tail; rest = ''; break; }
        inOver = false; overBuf = ''; overDropped = false;
        rest = tail;
        continue;
      }
      if (trimNext && !inChat && !inScreen) {
        if (/\s$/.test(body)) rest = rest.replace(/^\s+/, '');
        if (rest) trimNext = false;
      }
      if (inChat) {
        const close = rest.indexOf(CHAT_CLOSE);
        if (close >= 0) {
          emitChat(chatBuf + rest.slice(0, close));
          chatBuf = '';
          inChat = false;
          rest = rest.slice(close + CHAT_CLOSE.length);
          continue;
        }
        const keep = partialCloseLength(rest);
        chatBuf += rest.slice(0, rest.length - keep);
        if (final) { emitChat(chatBuf); chatBuf = ''; inChat = false; }
        else hold = rest.slice(rest.length - keep);
        rest = '';
        break;
      }
      if (inScreen) {
        // A closing tag written inside a fenced code block is code, not the end of the screen.
        let close = rest.indexOf(SCREEN_CLOSE);
        while (close >= 0 && insideFence(screenBuf + rest.slice(0, close))) close = rest.indexOf(SCREEN_CLOSE, close + 1);
        const room = Math.max(0, SCREEN_CONTENT_MAX - screenBuf.length);
        if (close >= 0) {
          screenBuf += rest.slice(0, close).slice(0, room);
          const content = screenBuf.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
          if (content.trim()) items.push({ screen: { title: screenTitle.trim().slice(0, SCREEN_TITLE_MAX), content, delaySeconds: screenDelay } });
          screenBuf = '';
          inScreen = false;
          rest = rest.slice(close + SCREEN_CLOSE.length);
          continue;
        }
        const keep = partialCloseLength(rest, SCREEN_CLOSE);
        screenBuf += rest.slice(0, rest.length - keep).slice(0, room);
        // An unclosed screen is dropped: half a problem statement is worse than none.
        if (final) { screenBuf = ''; inScreen = false; }
        else hold = rest.slice(rest.length - keep);
        rest = '';
        break;
      }
      const tag = findTag(rest);
      if (!tag) { body += rest; rest = ''; break; }
      body += rest.slice(0, tag.at);
      if (tag.kind === 'end') { endCall = true; stopped = true; rest = ''; break; }
      if (tag.kind === 'wait') {
        items.push(tag.statement ? { wait: tag.seconds, statement: true } : { wait: tag.seconds });
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'pause') {
        // Flushed first so the words before and after are separate pieces with real silence between them.
        flushBody(true);
        items.push({ pause: tag.seconds });
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'stray') { rest = rest.slice(tag.at + tag.length); trimNext = true; continue; }
      if (tag.kind === 'over') {
        inOver = true;
        overDropped = false;
        overId = tag.id;
        overBuf = '';
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'speaker') {
        // The dash test runs on the text this switch ends, including what is still unemitted in body.
        const ended = body.trimEnd();
        const last = ended ? ended.slice(-1) : segLast;
        const brokenOff = BREAK_CHARS.has(last);
        flushBody(true);
        segLen = 0;
        segLast = '';
        const switchedFrom = currentSpeaker;
        currentSpeaker = tag.id;
        items.push(brokenOff && switchedFrom !== tag.id ? { speaker: tag.id, cutIn: true } : { speaker: tag.id });
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'asked') {
        flushBody(true);
        items.push({ asked: tag.number });
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'screen-ref') {
        flushBody(true);
        items.push({ screen: { ref: tag.ref, delaySeconds: tag.delaySeconds } });
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'screen') {
        flushBody(true);
        inScreen = true;
        screenTitle = tag.title;
        screenDelay = tag.delaySeconds;
        screenBuf = '';
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'screen-stop' || tag.kind === 'pad-close' || tag.kind === 'pad-open') {
        flushBody(true);
        if (tag.kind === 'screen-stop') items.push({ screenStop: true });
        else if (tag.kind === 'pad-close') items.push({ pad: { open: false } });
        else items.push({ pad: { open: true, lang: tag.lang.trim().slice(0, PAD_LANG_MAX), ...(tag.fresh ? { fresh: true } : {}) } });
        rest = rest.slice(tag.at + tag.length);
        continue;
      }
      if (tag.kind === 'junk') { rest = rest.slice(tag.at + tag.length); continue; }
      if (tag.kind === 'partial') { if (!final) hold = rest.slice(tag.at); rest = ''; break; }
      flushBody(true);
      inChat = true;
      chatBuf = '';
      rest = rest.slice(tag.at + CHAT_OPEN.length);
    }
    flushBody(final || stopped);
    if (inOver) { carry = body; pending = hold; } else pending = body + hold;
    return { sentences, chats, items };
  }

  return {
    push(delta) {
      if (stopped) return snapshot([]);
      let chunk = String(delta ?? '');
      // A remark closed at the end of an earlier chunk: the space after it joins the speaker's text only once.
      if (trimNext && chunk && !inChat && !inScreen && !inOver) {
        if (/\s$/.test(pending)) chunk = chunk.replace(/^\s+/, '');
        if (chunk) trimNext = false;
      }
      pending += chunk;
      const result = drain(false);
      return snapshot(result.sentences, result.chats, result.items);
    },
    end() {
      const result = drain(true);
      pending = '';
      stopped = true;
      return snapshot(result.sentences, result.chats, result.items);
    },
  };
}
