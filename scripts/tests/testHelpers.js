export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// CPU time rather than wall time, and the best of a few runs: a loaded machine must not fail a speed limit.
export async function bestCpuMs(run, { limitMs, runs = 3 }) {
  let best = Infinity;
  for (let i = 0; i < runs && best >= limitMs; i += 1) {
    const before = process.cpuUsage();
    await run();
    const { user, system } = process.cpuUsage(before);
    best = Math.min(best, (user + system) / 1000);
  }
  return best;
}
