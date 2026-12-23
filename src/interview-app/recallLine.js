/** What the next recall interview asks, in a few words. */
export function recallLine(session) {
  if (!session?.total) return '';
  const next = [session.due ? `${session.due} to review` : '', session.fresh ? `${session.fresh} to learn` : ''].filter(Boolean).join(' · ') || 'Nothing due today';
  return `${next} · ${session.ready} of ${session.total} ready for a mock interview`;
}
