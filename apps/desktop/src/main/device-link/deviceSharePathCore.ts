import path from 'node:path';

export function isInsideCanonicalRoot(root: string, target: string) {
  if (path.resolve(target) !== target) return false;
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}
