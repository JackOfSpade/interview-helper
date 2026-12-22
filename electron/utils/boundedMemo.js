/**
 * Remembers the results of a pure function of one string. Holds at most `limit`
 * entries, dropping the oldest first. The result is shared between callers, so
 * `compute` must return a primitive or a frozen value.
 */
export function boundedMemo(compute, limit = 5000) {
  const results = new Map();
  return key => {
    let result = results.get(key);
    if (result === undefined) {
      result = compute(key);
      if (results.size >= limit) results.delete(results.keys().next().value);
      results.set(key, result);
    }
    return result;
  };
}
