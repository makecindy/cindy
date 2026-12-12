import { useEffect, useState } from 'react';

import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';

import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';

import { parseSessionProviderGroup, type MobileProviderGroupEntry } from './remoteProviderGroups';

export function useSessionProviderGroup(input: {
  enabled: boolean;
  hostDeviceId: string;
  sessionId: string;
  routeKey: string;
}): MobileProviderGroupEntry | null {
  const { invoke } = useDeviceLinkActions();
  const [state, setState] = useState<{ key: string; entry: MobileProviderGroupEntry | null } | null>(null);
  const key = JSON.stringify([input.hostDeviceId, input.sessionId, input.routeKey]);
  useEffect(() => {
    if (!input.enabled || !input.hostDeviceId || !input.sessionId) return;
    let cancelled = false;
    invoke(input.hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'session-group', sessionId: input.sessionId }])
      .then(
        (raw) => {
          if (!cancelled) setState({ key, entry: parseSessionProviderGroup(raw, input.hostDeviceId) });
        },
        () => {
          if (!cancelled) setState({ key, entry: null });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [input.enabled, input.hostDeviceId, input.sessionId, invoke, key]);
  return input.enabled && state?.key === key ? state.entry : null;
}
