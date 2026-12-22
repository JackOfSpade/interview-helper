/** Constants and small helpers shared by the Prepare modules. */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeInterviewPublicUrl } from '../../src/utils/interviewUrlPrivacy.js';
import { sha256Hex } from '../utils/sha256Hex.js';
import { INTERVIEW_RUN_ID_RE } from '../../src/utils/interviewRunIdGrammar.js';

export const MAX_JOB_URL_CHARS = 2048;
export const MAX_BRIEF_TEXT = 1_200;
export const MAX_BRIEF_ITEMS = 8;
export const ID_RE = /^[a-f0-9]{64}$/u;
export const RUN_ID_RE = INTERVIEW_RUN_ID_RE;
export const sha256 = sha256Hex;
export function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Interview preparation was cancelled.');
}
export function plainObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}
export function hasControl(value) {
  return [...String(value || '')].some(character => {
    const code = character.codePointAt(0);
    // Format characters include invisible bidi overrides and isolates. Treat
    // them like controls at this persistence and prompt/display boundary.
    return code <= 0x1F || (code >= 0x7F && code <= 0x9F) || /\p{Cf}/u.test(character);
  });
}
export function safeString(value, max = MAX_BRIEF_TEXT) {
  // Whitespace controls separate words: turn them into spaces before every
  // other control is removed, or adjacent lines would be glued together.
  return typeof value === 'string' ? [...value.replace(/[\t\n\v\f\r]/gu, ' ')].filter(character => !hasControl(character)).join('').replace(/\s+/gu, ' ').trim().slice(0, max) : '';
}
export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (!plainObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}
export function noFollowFlag() { return fs.constants.O_NOFOLLOW || 0; }

// A job URL read from an application folder is optional: unusable means none.
export function normalizeInterviewPreparationJobUrlOrNull(value) {
  try { return value ? normalizeInterviewPreparationJobUrl(value) : null; } catch { return null; }
}
/** Strictly admit an already-absolute, credential-free job URL. */
export function normalizeInterviewPreparationJobUrl(value) {
  return normalizeInterviewPublicUrl(value);
}

export async function privateStoreRoot(userDataPath, directory, label) {
  if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) throw new Error(`${label} unavailable`);
  const userData = path.resolve(userDataPath);
  const userDataStat = await fs.promises.lstat(userData);
  if (!userDataStat.isDirectory() || userDataStat.isSymbolicLink()) throw new Error(`unsafe ${label}`);
  const realUserData = await fs.promises.realpath(userData);
  const requestedRoot = path.join(realUserData, directory);
  try {
    await fs.promises.mkdir(requestedRoot, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const stat = await fs.promises.lstat(requestedRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`unsafe ${label}`);
  const real = await fs.promises.realpath(requestedRoot);
  if (real !== path.join(realUserData, directory)) throw new Error(`unsafe ${label}`);
  return real;
}
