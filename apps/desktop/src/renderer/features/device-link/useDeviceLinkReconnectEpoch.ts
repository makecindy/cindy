import { useEffect, useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';

export function useDeviceLinkReconnectEpoch(
  deviceId: string | undefined,
  initialOnline?: boolean,
): number {
  const [epoch, setEpoch] = useState(0);
  const targetOnlineRef = useRef<boolean | null>(null);
  const relayStatusRef = useRef<'stopped' | 'connecting' | 'online' | null>(null);

  useEffect(() => {
    targetOnlineRef.current = initialOnline ?? null;
    relayStatusRef.current = null;
    if (!deviceId) return;

    const bump = (): void => setEpoch((current) => current + 1);
    const offPresence = window.electronAPI.deviceLink.onPresenceChanged((snapshot) => {
      if (snapshot.deviceId !== deviceId) return;
      const wasOnline = targetOnlineRef.current;
      targetOnlineRef.current = snapshot.online;
      if (snapshot.online && wasOnline !== true) bump();
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged(({ status }) => {
      if (isSharedTaskPeer(deviceId)) return;
      const previous = relayStatusRef.current;
      relayStatusRef.current = status;
      if (status !== 'online') targetOnlineRef.current = null;
      if (status === 'online' && previous !== 'online') {
        if (initialOnline === true) targetOnlineRef.current = true;
        bump();
      }
    });

    const offPeerReset = window.electronAPI.deviceLink.onPeerLinkReset?.((event) => {
      if (event.deviceId === deviceId) bump();
    });

    const offReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.((event) => {
      if (event.deviceId === deviceId) bump();
    });

    return () => {
      offPresence();
      offStatus();
      offPeerReset?.();
      offReopened?.();
    };
  }, [deviceId, initialOnline]);

  return epoch;
}
