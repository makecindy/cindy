import { isSharedTaskPeer } from '@cindy/device-link';
import { reservedQuotaHold } from '@cindy/maker-shared/error-redaction';
import { i18n } from '@/i18n';

export function reservedQuotaOffer(
  error: string | null | undefined,
  task: { deviceId: string; agentDeviceId?: string | null },
  onPress: () => void,
): { message: string; onPress(): void } | null {
  const hold = error ? reservedQuotaHold(error) : null;
  if (!hold || isSharedTaskPeer(task.deviceId) || (task.agentDeviceId && task.agentDeviceId !== task.deviceId)) return null;
  return { message: i18n.t(hold === 'belowReserve' ? 'models.reserve.held' : 'models.reserve.unreadable'), onPress };
}

export async function grantReservedQuota(
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>,
  deviceId: string,
  taskId: string,
): Promise<void> {
  const receipt = await invoke(deviceId, 'maker:subscription-accounts', [{ action: 'use-reserve', taskId }]);
  if ((receipt as { granted?: unknown } | null)?.granted !== true) throw new Error('Reserved quota was not released');
}
