import { useContext } from 'react';
import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from './deviceLinkActions';
import { useDeviceLink } from './DeviceLinkContext';

/**
 * Subscribe only to stable DeviceLink action callbacks (invoke, openLink,
 * readDeviceList, subscribe, etc.) without re-rendering on presenceVersion,
 * lastPresenceSnapshot, recoveringDeviceIds, or subscriptionVersion updates.
 *
 * Falls back to `useDeviceLink()` only when a test mocks `DeviceLinkContext`
 * without mounting `DeviceLinkProvider`.
 */
export function useDeviceLinkActions(): DeviceLinkActionsValue {
  const actions = useContext(DeviceLinkActionsContext);
  if (actions) return actions;
  return useDeviceLink();
}
