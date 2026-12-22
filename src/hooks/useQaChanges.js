import { useCallback, useRef, useState } from 'react';

/** The blank card an Add card form starts from. */
export const newQaCard = scope => Object.freeze({ scope, question: '', answer: '', origin: 'user', source: null, author: 'user', status: 'empty' });

/** Calls one Q&A card channel and returns its reply, which carries the changed section's cards. */
export async function requestQaChange(method, args, operation, unavailableMessage) {
  if (!window.electronAPI?.[method]) throw new Error(unavailableMessage);
  const reply = await window.electronAPI[method](args);
  const kept = operation === 'save' || operation === 'add' ? ' Your text has been kept.' : '';
  if (reply?.success === false) throw new Error(`${reply.error || 'Q&A update failed.'}${kept}`);
  if (!Array.isArray(reply?.cards)) throw new Error(`Q&A update response was invalid.${kept}`);
  return reply;
}

/**
 * One Q&A change at a time: each reply carries a whole section, so racing writes could put back older cards.
 * A button's change is refused while another runs. A typed edit (`wait`) is queued behind it instead, so an
 * autosave made during a long Regenerate is not dropped. `onStart` runs as each change begins.
 */
export function useQaChanges({ busyMessage, blocked, onStart }) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(0); // changes running or queued
  const tail = useRef(Promise.resolve());
  const skippedReload = useRef(false);
  const [missedReloads, setMissedReloads] = useState(0);
  const change = (operation, { wait = false } = {}) => {
    if (blocked || (pending.current && !wait)) return Promise.reject(new Error(busyMessage));
    pending.current += 1;
    const start = async () => {
      onStart(); setBusy(true);
      try { return await operation(); }
      finally {
        pending.current -= 1;
        if (!pending.current) {
          setBusy(false);
          if (skippedReload.current) { skippedReload.current = false; setMissedReloads(count => count + 1); }
        }
      }
    };
    const result = pending.current === 1 ? start() : tail.current.then(start);
    tail.current = result.catch(() => {});
    return result;
  };
  const changing = useCallback(() => pending.current > 0, []);
  // A reload asked for while a change is under way would race its reply. It is skipped, and
  // `missedReloads` counts up once the changes are done, for the caller's load effect to read again.
  const skipReload = useCallback(() => {
    if (pending.current) skippedReload.current = true;
    return pending.current > 0;
  }, []);
  return { busy, change, changing, skipReload, missedReloads };
}
