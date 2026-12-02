import type { Session } from './ccAgent.types';

function areValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!areValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
    if (!areValuesEqual(recA[key], recB[key])) return false;
  }
  return true;
}

export function areSessionsStructurallyEqual(a: Session, b: Session): boolean {
  return areValuesEqual(a, b);
}

/**
 * Reuse previous `Session` object references for rows whose contents did not
 * change across a full snapshot refresh, preserving `React.memo` on sidebar rows.
 * Returns the previous array reference itself when order and every item match.
 */
export function reconcileSessionListIdentity(
  previous: readonly Session[] | undefined,
  incoming: Session[],
): { sessions: Session[]; changed: boolean } {
  if (!previous) {
    return { sessions: incoming, changed: true };
  }
  if (previous.length === 0) {
    return incoming.length === 0
      ? { sessions: previous as Session[], changed: false }
      : { sessions: incoming, changed: true };
  }
  const prevById = new Map<string, Session>();
  for (let i = 0; i < previous.length; i += 1) {
    const item = previous[i];
    prevById.set(item.id, item);
  }
  let sameOrderAndRefs = previous.length === incoming.length;
  let reusedAny = false;
  const reconciled = new Array<Session>(incoming.length);
  for (let i = 0; i < incoming.length; i += 1) {
    const next = incoming[i];
    const prev = prevById.get(next.id);
    if (prev && areSessionsStructurallyEqual(prev, next)) {
      reconciled[i] = prev;
      reusedAny = true;
      if (sameOrderAndRefs && previous[i] !== prev) {
        sameOrderAndRefs = false;
      }
    } else {
      reconciled[i] = next;
      sameOrderAndRefs = false;
    }
  }
  if (sameOrderAndRefs) {
    return { sessions: previous as Session[], changed: false };
  }
  return { sessions: reusedAny ? reconciled : incoming, changed: true };
}
