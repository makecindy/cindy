export function appendScheduleSleepCatchUpNote(result: string | undefined, plannedAt: number): string {
  const note = `Catch-up after sleep. Originally scheduled for ${new Date(plannedAt).toISOString().slice(0, 19).replace('T', ' ')} UTC.`;
  return result ? `${result}\n\n${note}` : note;
}

export function readScheduleSleepCatchUpNote(result: string | undefined, firedAt: number): { plannedAt: number; result: string } | undefined {
  const match = /(?:^|\n\n)Catch-up after sleep\. Originally scheduled for (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC\.$/.exec(result ?? '');
  if (!match || result === undefined) return undefined;
  const plannedAt = Date.parse(match[1].replace(' ', 'T') + 'Z');
  if (!Number.isFinite(plannedAt) || plannedAt >= firedAt) return undefined;
  return { plannedAt, result: result.slice(0, match.index) };
}
