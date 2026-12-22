export function extractDisplayName(
  workingDir: string,
  allWorkingDirs: readonly string[],
  minSegments: number = 1,
): { name: string; segments: number } {
  const segs = splitPathSegments(workingDir);
  const ownSegs = segs;
  const ownBasename = ownSegs[ownSegs.length - 1] ?? workingDir;

  const others: string[][] = [];
  let maxSegments = Math.max(1, ownSegs.length, minSegments);
  for (const w of allWorkingDirs) {
    if (w === workingDir) continue;
    const parts = splitPathSegments(w);
    if (parts.length > 0) {
      others.push(parts);
      maxSegments = Math.max(maxSegments, parts.length);
    }
  }

  for (let n = minSegments; n <= maxSegments; n += 1) {
    const myTail = tailJoin(ownSegs, n);
    const collision = others.some((parts) => tailJoin(parts, n) === myTail);
    if (!collision) {
      return { name: myTail || ownBasename, segments: n };
    }
  }

  const fallback = tailJoin(ownSegs, maxSegments) || ownBasename;
  return { name: fallback, segments: maxSegments };
}

export function splitPathSegments(workingDir: string): string[] {
  return workingDir.split('/').filter(Boolean);
}

export function tailJoin(parts: readonly string[], n: number): string {
  return parts.slice(Math.max(0, parts.length - n)).join('/');
}
