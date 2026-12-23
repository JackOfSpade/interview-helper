/** Recall practice progress: one file beside the General set, keyed by card id. It never changes a card. */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../utils/atomicWrite.js';
import { MAX_STORE_BYTES, serialized, storeRoot } from '../ipc/interviewQaStorage.js';
import { emptyRecord, MAX_LEVEL } from './schedule.js';

const FILE = 'recall.json';
export const MAX_ATTEMPTS = 12;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const dayOrNull = value => (typeof value === 'string' && DAY.test(value) ? value : null);
function readRecord(value) {
  const level = Number.isInteger(value.level) ? Math.min(MAX_LEVEL, Math.max(0, value.level)) : 0;
  return {
    ...emptyRecord(), ...(value.rewritten === true ? { rewritten: true } : {}), level, levelDay: dayOrNull(value.levelDay), due: dayOrNull(value.due),
    plan: isObject(value.plan) && Array.isArray(value.plan.parts) && value.plan.parts.length ? value.plan : null,
    attempts: Array.isArray(value.attempts) ? value.attempts.filter(isObject).slice(-MAX_ATTEMPTS) : [],
  };
}

async function read(userDataPath) {
  const file = path.join(await storeRoot(userDataPath), FILE);
  let text;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STORE_BYTES) throw new Error('Your recall practice progress file is unsafe to read.');
    text = await fs.promises.readFile(file, 'utf8');
  } catch (error) { if (error?.code === 'ENOENT') return { file, state: { version: 1, lastCallId: null, cards: {} } }; throw error; }
  let parsed;
  // Unreadable progress is reported, never replaced by an empty file.
  try { parsed = JSON.parse(text); } catch { throw new Error('Your recall practice progress file is damaged.'); }
  if (parsed?.version !== 1 || !isObject(parsed.cards)) throw new Error('Your recall practice progress file is damaged.');
  const lastCallId = typeof parsed.lastCallId === 'string' ? parsed.lastCallId : null;
  return { file, state: { version: 1, lastCallId, cards: Object.fromEntries(Object.entries(parsed.cards).filter(([, value]) => isObject(value)).map(([id, value]) => [id, readRecord(value)])) } };
}

export async function loadRecall({ userDataPath }) { return (await read(userDataPath)).state; }

/** Changes the file in its own queue. `change(state)` edits it in place; its return value is passed on. */
export function updateRecall({ userDataPath }, change) {
  return serialized(`${userDataPath}\u0000recall`, async () => {
    const { file, state } = await read(userDataPath);
    const result = await change(state);
    await atomicWriteFile(file, JSON.stringify(state));
    return result;
  });
}

export const recordOf = (state, cardId) => { state.cards[cardId] ??= { ...emptyRecord(), plan: null, attempts: [] }; return state.cards[cardId]; };
