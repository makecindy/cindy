import { useEffect, useState } from 'react';
import { DeviceLinkError } from '@cindy/device-link';
import type { useDeviceLink } from '@/device-link/DeviceLinkContext';

type BackgroundTaskQuery = {
  enabled: boolean;
  deviceId: string;
  sessionId: string;
  invoke: ReturnType<typeof useDeviceLink>['invoke'];
  accountGeneration: number;
  connectionEpoch: number;
};

export function useSessionBackgroundTaskCount({
  enabled, deviceId, sessionId, invoke, accountGeneration, connectionEpoch,
}: BackgroundTaskQuery): number {
  const scope = enabled ? JSON.stringify([accountGeneration, deviceId, sessionId, connectionEpoch]) : null;
  const [snapshot, setSnapshot] = useState<{ scope: string; count: number } | null>(null);

  useEffect(() => {
    if (!scope) {
      setSnapshot(null);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const result = await invoke<{ tasks?: unknown } | null>(
          deviceId, 'maker:session-background-tasks:list', [sessionId], {
            background: true,
            preSend: () => {
              if (disposed) throw new Error('Background task status is no longer visible');
            },
          },
        );
        if (disposed) return;
        const count = Array.isArray(result?.tasks) ? result.tasks.length : 0;
        setSnapshot(previous => previous?.scope === scope && previous.count === count ? previous : { scope, count });
      } catch (error) {
        if (disposed) return;
        setSnapshot(null);
        if (error instanceof DeviceLinkError &&
          (error.code === 'CHANNEL_NOT_ALLOWED' || error.code === 'ACCESS_REVOKED')) return;
      }
      timer = setTimeout(read, 15_000);
    };
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [deviceId, invoke, scope, sessionId]);

  return snapshot && snapshot.scope === scope ? snapshot.count : 0;
}
