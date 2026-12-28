import { useEffect, useState } from 'react';
import { useIsFocused } from 'expo-router';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { CloudHomeUnreachableNotice } from './CloudHomeUnreachableNotice';
import { useHomeRosterReader } from './HomeRosterContext';

export function PendingCloudHomeNotice({ host, sessionReady, networkAvailable, sendUnreachable, onSwitch }: {
  host: RemoteResourceHostTarget; sessionReady: boolean; networkAvailable: boolean; sendUnreachable: boolean; onSwitch(): void;
}) {
  const focused = useIsFocused();
  const [connected, setConnected] = useState(false);
  const observing = focused && networkAvailable && !connected && !sessionReady;
  const shared = useHomeRosterReader(observing);
  const online = shared?.roster.isOnline(host) === true;
  useEffect(() => {
    if (sessionReady || online) setConnected(true);
  }, [online, sessionReady]);
  const unreachable = observing && !online && shared?.roster.isHostPending(host) === false;
  if (!unreachable && !sendUnreachable) return null;
  return <CloudHomeUnreachableNotice deviceName={host.deviceName} sendUnreachable={sendUnreachable} onSwitch={onSwitch} />;
}
