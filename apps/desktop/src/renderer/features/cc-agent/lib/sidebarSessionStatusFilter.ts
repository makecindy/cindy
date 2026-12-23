import type { Session } from '@/lib/ccAgent.types';
import type { ListStatusFilter } from '@/lib/sessionService';

import type { FilterStatus } from '../hooks/useSidebarFilter';

export function matchesSidebarSessionStatus(
  session: Pick<Session, 'status' | 'deviceLinkDeviceId'>,
  selectedStatus: FilterStatus,
  effectiveLocalStatus: ListStatusFilter,
): boolean {
  const desiredStatus =
    session.deviceLinkDeviceId || effectiveLocalStatus === 'all'
      ? selectedStatus
      : effectiveLocalStatus;
  return desiredStatus === 'all' || session.status === desiredStatus;
}

const NON_SESSION_ROUTE_SEGMENTS = new Set([
  'boot',
  'files',
  'new',
  'new-dialogue',
  'scheduled',
]);

export function shouldRefreshLocalSessionsOnRouteChange(params: {
  activeSessionId: string | undefined;
  activeViewedDeviceId: string | undefined;
  includeArchived: ListStatusFilter;
  visibleLocalSessions: readonly Pick<Session, 'id'>[];
  allLocalSessions: readonly Pick<Session, 'id' | 'status'>[];
}): boolean {
  const {
    activeSessionId,
    activeViewedDeviceId,
    includeArchived,
    visibleLocalSessions,
    allLocalSessions,
  } = params;
  if (!activeSessionId) return false;
  if (NON_SESSION_ROUTE_SEGMENTS.has(activeSessionId)) return false;
  if (activeViewedDeviceId) return false;
  if (visibleLocalSessions.some((session) => session.id === activeSessionId)) return false;
  if (
    includeArchived !== 'all' &&
    allLocalSessions.some(
      (session) => session.id === activeSessionId && session.status !== includeArchived,
    )
  ) {
    return false;
  }
  return true;
}
