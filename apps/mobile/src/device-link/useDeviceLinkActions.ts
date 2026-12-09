import { useContext } from 'react';
import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from './deviceLinkActions';
import { useDeviceLink } from './DeviceLinkContext';

export function useDeviceLinkActions(): DeviceLinkActionsValue {
  const actions = useContext(DeviceLinkActionsContext);
  if (actions) return actions;
  return useDeviceLink();
}
