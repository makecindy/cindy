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

// Compute the shortest distinct suffix for each path without resplitting the full
// directory list for every row. Exact duplicate paths do not collide.
export function extractDisplayNames(workingDirs: readonly string[]): string[] {
  const names = new Map<string, string>();
  let candidates: { path: string; parts: string[]; tail: string }[] = [];
  let maxSegments = 0;
  for (const path of new Set(workingDirs)) {
    const parts = splitPathSegments(path);
    if (parts.length === 0) {
      names.set(path, path);
      continue;
    }
    maxSegments = Math.max(maxSegments, parts.length);
    candidates.push({ path, parts, tail: '' });
  }

  for (let depth = 1; candidates.length > 0; depth += 1) {
    const counts = new Map<string, number>();
    for (const candidate of candidates) {
      const head = candidate.parts[candidate.parts.length - depth];
      if (head !== undefined) {
        candidate.tail = candidate.tail ? head + '/' + candidate.tail : head;
      }
      counts.set(candidate.tail, (counts.get(candidate.tail) ?? 0) + 1);
    }
    // Equal longer suffixes must also have equal shorter suffixes, so resolved
    // paths cannot collide with any of the remaining candidates.
    candidates = candidates.filter(({ path, tail }) => {
      if (depth < maxSegments && counts.get(tail) !== 1) return true;
      names.set(path, tail);
      return false;
    });
  }
  return workingDirs.map((path) => names.get(path) ?? path);
}

export function splitPathSegments(workingDir: string): string[] {
  return workingDir.split('/').filter(Boolean);
}

export function tailJoin(parts: readonly string[], n: number): string {
  return parts.slice(Math.max(0, parts.length - n)).join('/');
}
