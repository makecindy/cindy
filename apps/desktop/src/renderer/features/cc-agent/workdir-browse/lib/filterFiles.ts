export const FILTER_RESULT_LIMIT = 200;

export function filterFiles(
  query: string,
  files: readonly string[],
  limit = FILTER_RESULT_LIMIT,
): string[] {
  const q = query.trim().toLowerCase().normalize('NFC');
  if (!q) return [];
  const basenameMatches: string[] = [];
  const pathMatches: string[] = [];
  for (const f of files) {
    const lower = f.toLowerCase().normalize('NFC');
    if (!lower.includes(q)) continue;
    const slash = lower.lastIndexOf('/');
    const basename = slash < 0 ? lower : lower.slice(slash + 1);
    if (basename.includes(q)) basenameMatches.push(f);
    else pathMatches.push(f);
    if (basenameMatches.length + pathMatches.length >= limit) break;
  }
  return [...basenameMatches, ...pathMatches];
}
