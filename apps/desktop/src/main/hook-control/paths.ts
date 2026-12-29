import path from 'node:path';

export function isPathWithin(
  base: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (base.trim() === '' || target.trim() === '') return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalize = (value: string): string => {
    const resolved = pathApi.resolve(value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = pathApi.relative(normalize(base), normalize(target));
  return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
}

export function availableProjectRoots(
  roots: readonly string[],
  removedRoots: readonly string[],
  target: string,
): string[] {
  const containing = roots.filter((root) => isPathWithin(root, target));
  const underRemoved = removedRoots.some(
    (removed) => isPathWithin(removed, target) && !containing.some((root) => isPathWithin(removed, root)),
  );
  return underRemoved ? [] : containing;
}
