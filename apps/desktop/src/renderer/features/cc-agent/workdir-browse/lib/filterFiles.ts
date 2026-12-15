export const FILTER_RESULT_LIMIT = 200;

export function filterFiles(
  query: string,
  files: readonly string[],
  limit = FILTER_RESULT_LIMIT,
): string[] {
  const q = query.trim().toLowerCase().normalize('NFC');
  if (!q || limit <= 0) return [];
  const basenameMatches: string[] = [];
  const pathMatches: string[] = [];
  for (const f of files) {
    const lower = f.toLowerCase().normalize('NFC');
    if (!lower.includes(q)) continue;
    const slash = lower.lastIndexOf('/');
    const basename = slash < 0 ? lower : lower.slice(slash + 1);
    if (basename.includes(q)) {
      basenameMatches.push(f);
      if (basenameMatches.length >= limit) return basenameMatches;
    } else if (pathMatches.length < limit) {
      pathMatches.push(f);
      if (pathMatches.length >= limit && q.includes('/')) return pathMatches;
    }
  }
  return [...basenameMatches, ...pathMatches.slice(0, limit - basenameMatches.length)];
}
