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
  let countA = 0;
  for (const key in recA) {
    if (!Object.prototype.hasOwnProperty.call(recA, key)) continue;
    countA += 1;
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
    if (!areValuesEqual(recA[key], recB[key])) return false;
  }
  let countB = 0;
  for (const key in recB) {
    if (!Object.prototype.hasOwnProperty.call(recB, key)) continue;
    countB += 1;
    if (countB > countA) return false;
  }
  return countA === countB;
}

export function areSessionsStructurallyEqual(a: Session, b: Session): boolean {
  return areValuesEqual(a, b);
}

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
  const sameLength = previous.length === incoming.length;
  let prevById: Map<string, Session> | null = null;
  let reconciled: Session[] | null = null;
  let sameOrderAndRefs = sameLength;
  let reusedAny = false;
  for (let i = 0; i < incoming.length; i += 1) {
    const next = incoming[i];
    let prev: Session | undefined;
    if (i < previous.length && previous[i].id === next.id) {
      prev = previous[i];
    } else {
      if (!prevById) {
        prevById = new Map<string, Session>();
        for (let j = 0; j < previous.length; j += 1) {
          const item = previous[j];
          prevById.set(item.id, item);
        }
      }
      prev = prevById.get(next.id);
    }
    if (prev && areSessionsStructurallyEqual(prev, next)) {
      reusedAny = true;
      if (sameOrderAndRefs && previous[i] !== prev) {
        sameOrderAndRefs = false;
      }
      if (reconciled) {
        reconciled[i] = prev;
      } else if (!sameOrderAndRefs) {
        reconciled = new Array<Session>(incoming.length);
        for (let j = 0; j < i; j += 1) reconciled[j] = previous[j];
        reconciled[i] = prev;
      }
    } else {
      sameOrderAndRefs = false;
      if (!reconciled) {
        reconciled = new Array<Session>(incoming.length);
        for (let j = 0; j < i; j += 1) reconciled[j] = previous[j];
      }
      reconciled[i] = next;
    }
  }
  if (sameOrderAndRefs) {
    return { sessions: previous as Session[], changed: false };
  }
  return { sessions: reusedAny && reconciled ? reconciled : incoming, changed: true };
}
