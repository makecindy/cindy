export const FILTER_RESULT_LIMIT = 200;

function normalizePath(path: string): string {
  return path.toLowerCase().normalize('NFC');
}

function filterNormalizedPaths(
  query: string,
  files: readonly string[],
  limit: number,
  readNormalizedPath: (path: string, index: number) => string,
): string[] {
  const q = normalizePath(query.trim());
  if (!q || limit <= 0) return [];
  const basenameMatches: string[] = [];
  const pathMatches: string[] = [];
  let index = 0;
  for (const f of files) {
    const lower = readNormalizedPath(f, index++);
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

export function filterFiles(
  query: string,
  files: readonly string[],
  limit = FILTER_RESULT_LIMIT,
): string[] {
  return filterNormalizedPaths(query, files, limit, normalizePath);
}

export function createFileFilter(files: readonly string[]) {
  const normalized: string[] = [];
  const readNormalizedPath = (path: string, index: number) =>
    normalized[index] ??= normalizePath(path);
  return (query: string, limit = FILTER_RESULT_LIMIT): string[] =>
    filterNormalizedPaths(query, files, limit, readNormalizedPath);
}
