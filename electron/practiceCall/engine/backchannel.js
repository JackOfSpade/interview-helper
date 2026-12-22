/** What the engine decides about short sounds: the classifier's verdict and which quick reactions are spoken. */
import { stripAudioTags, tokens, wordKey } from './spokenText.js';

export function parseVerdict(value) {
  const first = tokens(value)[0] || '';
  return first.toLowerCase().replace(/[^a-z]/g, '') === 'interruption' ? 'interruption' : 'acknowledgement';
}

/**
 * The opener model drifts into the same few reactions however it is told not to (found live on 2026-11-21: the same
 * thanks three times running). The reaction writer is shown its recent reactions to avoid; this is the net under that.
 * It needs no word list: a reaction is a repeat only when its opening (its first two words) is the opening of one of
 * the last few, or when one of its sentences is, case and punctuation aside, a whole sentence of one of them. A word
 * said minutes ago, or a word of the same family, is not a repeat: dropping those left the interviewer silent for
 * seconds while the main reply was written (heard 2026-11-22 and 2026-11-23).
 */
export function repeatsRecentReaction(sentences, recentReactions, guard) {
  const count = Math.max(0, Math.floor(Number(guard) || 0));
  const recent = count ? recentReactions.slice(-count) : [];
  if (!recent.length) return false;
  const key = line => wordKey(stripAudioTags(line));
  const opening = line => key(line).split(' ').slice(0, 2).join(' ');
  const sentencesOf = line => (String(line).match(/[^.!?\u2026]+[.!?\u2026]*/gu) || []).map(key).filter(Boolean);
  const mine = sentences.flatMap(sentencesOf);
  if (!mine.length) return false;
  const head = opening(sentences.join(' '));
  const said = new Set(recent.flatMap(item => sentencesOf(item.text)));
  return (head !== '' && recent.some(item => opening(item.text) === head)) || mine.some(sentence => said.has(sentence));
}

/**
 * A reaction written as a transcript line ("Oliver Bennett: Ah, right."), without the label: the opener model is shown
 * what was said under people's names and copied that shape, and the name was spoken (call-mwuj4kjg). Only a name of
 * someone on this call (whole, first or last) or "Interviewer" is taken off.
 */
export function withoutSpeakerLabel(line, speakers) {
  const found = /^(\s*(?:\[[^\]]*\]\s*)?)([\p{L}][\p{L}\p{M}.'\u2019 -]{0,60}?)\s*:\s*/u.exec(line);
  if (!found) return line;
  const names = (speakers ?? []).flatMap(member => {
    const whole = wordKey(member.name ?? '');
    return [whole, whole.split(' ')[0], whole.split(' ').at(-1)];
  });
  return ['interviewer', ...names].includes(wordKey(found[2])) ? found[1] + line.slice(found[0].length) : line;
}
