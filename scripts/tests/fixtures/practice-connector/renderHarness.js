export async function withConsoleCollector(fn) {
  const original = { warn: console.warn, error: console.error };
  const entries = [];
  console.warn = (...args) => entries.push({ level: 'warn', args });
  console.error = (...args) => entries.push({ level: 'error', args });
  try {
    return await fn(entries);
  } finally {
    console.warn = original.warn;
    console.error = original.error;
  }
}
