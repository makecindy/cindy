import { getSessionDeviceId } from './remoteProjectsStore';

export function resolveSessionViewDeviceId(args: {
  sessionId: string | null | undefined;
  rawRouteDeviceId: string | null;
  hasLocalSession: boolean;
  remoteSessions: ReadonlyArray<{ id: string; deviceLinkDeviceId?: string | null }>;
}): string | undefined {
  const { sessionId, rawRouteDeviceId, hasLocalSession, remoteSessions } = args;
  if (!sessionId) return undefined;
  if (rawRouteDeviceId === 'local') return undefined;
  if (rawRouteDeviceId) return rawRouteDeviceId;
  if (hasLocalSession) return undefined;
  return getSessionDeviceId(sessionId)
    ?? remoteSessions.find((session) => session.id === sessionId)?.deviceLinkDeviceId
    ?? undefined;
}
