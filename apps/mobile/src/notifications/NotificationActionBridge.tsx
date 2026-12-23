import { useEffect } from 'react';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { setNotificationActionTransport, type NotificationActionTransport } from './notificationActionRunner';

export function NotificationActionBridge() {
  const { invoke, holdBackgroundConnection } = useDeviceLinkActions();
  useEffect(() => {
    const transport: NotificationActionTransport = {
      makerFor: (deviceId, preSend) => createMobileMakerTransport({
        deviceId,
        invoke: (target, channel, args) => invoke(target, channel, args, { preSend, noResultCache: channel === 'maker:get-pending-interactions' }),
      }),
      holdConnection: () => holdBackgroundConnection?.() ?? (() => {}),
    };
    setNotificationActionTransport(transport);
    return () => setNotificationActionTransport(null);
  }, [invoke, holdBackgroundConnection]);
  return null;
}
