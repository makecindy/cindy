import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteResourceManifestResponse,
} from '@cindy/device-link';
import { REMOTE_VOICE_ACTION } from '../../../../shared/remoteCompanionVoice';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export function useRemoteVoiceCapability(deviceId?: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [confirmed, setConfirmed] = useState<{ deviceId: string; owner: typeof owner }>();
  useEffect(() => {
    let current = true;
    setConfirmed(undefined);
    if (deviceId)
      void window.electronAPI.deviceLink
        .invoke(deviceId, REMOTE_RESOURCE_MANIFEST_CHANNEL, [
          { client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] } },
        ])
        .then((raw) => {
          const manifest = raw as RemoteResourceManifestResponse;
          if (
            current &&
            getDataOwnerGeneration() === owner &&
            manifest.collections?.some(
              (c) => c.id === 'teammates' && c.actions?.some((a) => a.id === REMOTE_VOICE_ACTION),
            )
          )
            setConfirmed({ deviceId, owner });
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [deviceId, owner]);
  return !!deviceId && confirmed?.deviceId === deviceId && confirmed.owner === owner;
}
