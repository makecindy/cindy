import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';

export function botGroupRoute(host: RemoteResourceHostTarget, groupId: string, sessionEntry?: 'drillDown') {
  return {
    pathname: '/companions/groups/[groupId]' as const,
    params: {
      groupId,
      ...(host.deviceId ? { deviceId: host.deviceId, deviceName: host.deviceName } : {}),
      ...(sessionEntry ? { sessionEntry } : {}),
    },
  };
}

export function botGroupRouteKey(params: { deviceId?: unknown; groupId?: unknown; threadRootId?: unknown }) {
  const first = (value: unknown) => Array.isArray(value) ? value[0] ?? '' : value ?? '';
  return JSON.stringify([first(params.deviceId), first(params.groupId), first(params.threadRootId)]);
}
