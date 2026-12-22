import { isSharedTaskPeer } from '@cindy/device-link';

import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';

export {
  stopAgentTaskFor as stopBackgroundTask,
  stopSessionBackgroundTasksFor as stopAllBackgroundTasks,
} from './makerTransport';

export function canManageBackgroundTasks(sessionId: string): boolean {
  return !isSharedTaskPeer(getStickySessionDeviceId(sessionId) ?? '');
}
