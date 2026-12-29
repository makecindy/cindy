import { useEffect, useRef } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import type { ListStatusFilter } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { shouldRefreshLocalSessionsOnRouteChange } from '../lib/sidebarSessionStatusFilter';

export function useSyncActiveSessionList(params: {
  activeSessionId: string | undefined;
  activeViewedDeviceId: string | undefined;
  includeArchived: ListStatusFilter;
  visibleLocalSessions: readonly Pick<Session, 'id'>[];
  allLocalSessions: readonly Pick<Session, 'id' | 'status'>[];
}): void {
  const {
    activeSessionId,
    activeViewedDeviceId,
    includeArchived,
    visibleLocalSessions,
    allLocalSessions,
  } = params;
  const contextRef = useRef({
    activeViewedDeviceId,
    includeArchived,
    visibleLocalSessions,
    allLocalSessions,
  });
  contextRef.current = {
    activeViewedDeviceId,
    includeArchived,
    visibleLocalSessions,
    allLocalSessions,
  };
  const prevSessionRef = useRef(activeSessionId);

  useEffect(() => {
    if (!activeSessionId || activeSessionId === prevSessionRef.current) return;
    prevSessionRef.current = activeSessionId;
    const context = contextRef.current;
    if (
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId,
        ...context,
      })
    ) {
      sessionsStore.refreshInBackground(
        context.includeArchived,
        'sidebar-active-session-switch',
      );
    }
  }, [activeSessionId]);
}
