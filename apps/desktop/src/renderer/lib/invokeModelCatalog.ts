import { isRemoteDeviceMarkedDisconnected } from '@/features/device-link/remoteProjectsStore';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, parseModelCatalogKey } from '../../shared/controlledModelCatalog';

export const MODEL_CATALOG_TARGET_OFFLINE = '[DEVICE_LINK_DEVICE_OFFLINE] Remote device is offline';

/** Routed reads use the task host as their first hop. An unknown peer can still be probed. */
export function isModelCatalogTargetDisconnected(key: string): boolean {
  return isRemoteDeviceMarkedDisconnected(parseModelCatalogKey(key)?.taskDeviceId ?? key);
}

export function invokeModelCatalog(
  link: { invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown> },
  key: string,
  channel: string,
  args: unknown[],
): Promise<unknown> {
  const route = parseModelCatalogKey(key);
  return route
    ? link.invoke(route.taskDeviceId, CONTROLLED_MODEL_CATALOG_CHANNEL, [{
        op: 'read', agentDeviceId: route.agentDeviceId, channel, args,
      }])
    : link.invoke(key, channel, args);
}
