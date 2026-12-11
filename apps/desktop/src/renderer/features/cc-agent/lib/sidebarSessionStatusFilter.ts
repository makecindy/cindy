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
