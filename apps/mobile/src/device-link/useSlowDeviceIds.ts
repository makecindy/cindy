import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { subscribeMobileAgentNetReachability } from './agentNetRuntime';

const NO_SLOW_DEVICES: ReadonlySet<string> = new Set();

export function useSlowDeviceIds(
  deviceIds: readonly string[],
  isDeviceConnectionSlow: ((deviceId: string) => boolean) | undefined,
): ReadonlySet<string> {
  const read = useCallback(
    () => (isDeviceConnectionSlow ? JSON.stringify(deviceIds.filter(isDeviceConnectionSlow)) : '[]'),
    [deviceIds, isDeviceConnectionSlow],
  );
  const key = useSyncExternalStore(subscribeMobileAgentNetReachability, read, read);
  return useMemo(() => (key === '[]' ? NO_SLOW_DEVICES : new Set(JSON.parse(key) as string[])), [key]);
}
