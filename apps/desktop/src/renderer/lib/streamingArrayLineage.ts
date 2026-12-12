export interface SingleIndexReplacementRoot<T> {
  readonly root: readonly T[];
  readonly index: number;
}

const singleIndexLineage = new WeakMap<readonly unknown[], SingleIndexReplacementRoot<unknown>>();

export function recordSingleIndexReplacement<T>(
  previous: readonly T[],
  next: readonly T[],
  index: number,
): void {
  if (previous === next || previous.length !== next.length || index < 0 || index >= next.length) {
    return;
  }
  const parent = singleIndexLineage.get(previous);
  const root = parent && parent.index === index ? parent.root : previous;
  singleIndexLineage.set(next, { root, index });
}

export function getSingleIndexReplacementRoot<T>(
  array: readonly T[],
): SingleIndexReplacementRoot<T> | undefined {
  return singleIndexLineage.get(array) as SingleIndexReplacementRoot<T> | undefined;
}

export function getSharedSingleIndexReplacement<T>(
  previous: readonly T[],
  next: readonly T[],
): number {
  if (previous === next || previous.length !== next.length) return -1;
  const nextMeta = singleIndexLineage.get(next);
  if (!nextMeta) return -1;
  if (previous === nextMeta.root) return nextMeta.index;
  const prevMeta = singleIndexLineage.get(previous);
  if (prevMeta && prevMeta.root === nextMeta.root && prevMeta.index === nextMeta.index) {
    return nextMeta.index;
  }
  return -1;
}
