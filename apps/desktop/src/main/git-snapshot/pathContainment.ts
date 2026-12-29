import path from 'node:path';

type ContainmentPathOps = Pick<typeof path, 'resolve' | 'parse' | 'sep'>;

function normalizeForContainment(value: string, pathOps: ContainmentPathOps): string {
  const resolved = pathOps.resolve(value);
  const root = pathOps.parse(resolved).root;
  const normalizedRoot = /^[A-Za-z]:/.test(root) ? root[0].toLowerCase() + root.slice(1) : root;
  return normalizedRoot + resolved.slice(root.length);
}

function isChildPath(normalizedParent: string, normalizedChild: string, pathOps: ContainmentPathOps): boolean {
  const prefix = normalizedParent.endsWith(pathOps.sep)
    ? normalizedParent
    : `${normalizedParent}${pathOps.sep}`;
  return normalizedChild.startsWith(prefix);
}

export function isSameOrInside(
  parent: string,
  child: string,
  pathOps: ContainmentPathOps = path,
): boolean {
  if (!parent || !child) return false;
  const normalizedParent = normalizeForContainment(parent, pathOps);
  const normalizedChild = normalizeForContainment(child, pathOps);
  return normalizedParent === normalizedChild || isChildPath(normalizedParent, normalizedChild, pathOps);
}

export function isStrictlyInside(
  parent: string,
  child: string,
  pathOps: ContainmentPathOps = path,
): boolean {
  if (!parent || !child) return false;
  const normalizedParent = normalizeForContainment(parent, pathOps);
  const normalizedChild = normalizeForContainment(child, pathOps);
  return normalizedParent !== normalizedChild && isChildPath(normalizedParent, normalizedChild, pathOps);
}
