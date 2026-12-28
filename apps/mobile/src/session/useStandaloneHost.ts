import { useEffect, useState } from 'react';
import {
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  parseDeviceRemoteSettingsOpenReply,
} from '@cindy/device-link';

import type { DeviceLinkInvokeOptions } from '@/device-link/DeviceLinkContext';

export function useStandaloneHost({ deviceId, enabled, connectionEpoch, devicePresenceEpoch, invoke }: {
  deviceId: string;
  enabled: boolean;
  connectionEpoch: number;
  devicePresenceEpoch: number;
  invoke: (deviceId: string, channel: string, args?: unknown[], opts?: DeviceLinkInvokeOptions) => Promise<unknown>;
}): boolean {
  const key = deviceId ? JSON.stringify([deviceId, connectionEpoch, devicePresenceEpoch]) : '';
  const [resolved, setResolved] = useState<{ key: string; isHost: boolean } | null>(null);
  const known = !!key && resolved?.key === key;
  useEffect(() => {
    if (!enabled || !key || known) return;
    let current = true;
    void invoke(deviceId, DEVICE_REMOTE_SETTINGS_CHANNEL, [{ op: 'open' }], { background: true, noResultCache: true })
      .then((reply) => {
        const kind = parseDeviceRemoteSettingsOpenReply(reply)?.runtimeKind;
        if (current && (kind === 'host' || kind === 'desktop')) {
          setResolved({ key, isHost: kind === 'host' });
        }
      })
      .catch(() => undefined);
    return () => { current = false; };
  }, [deviceId, enabled, invoke, key, known]);
  return known && resolved.isHost;
}
