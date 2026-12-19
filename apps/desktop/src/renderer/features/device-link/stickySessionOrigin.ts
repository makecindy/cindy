import { getSessionDeviceId } from './remoteProjectsStore';

const lastKnown = new Map<string, string>();

export function clearStickySessionOrigin(sessionId: string): void {
  lastKnown.delete(sessionId);
}

export function peekStickySessionDeviceId(sessionId: string): string | undefined {
  return lastKnown.get(sessionId);
}

export function getStickySessionDeviceId(sessionId: string | null | undefined): string | undefined {
  if (!sessionId) return undefined;
  const fresh = getSessionDeviceId(sessionId);
  if (fresh !== undefined) {
    lastKnown.set(sessionId, fresh);
    return fresh;
  }
  return lastKnown.get(sessionId);
}

export function __resetStickySessionOriginForTest(): void {
  lastKnown.clear();
}
