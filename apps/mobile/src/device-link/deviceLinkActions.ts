import { createContext } from 'react';
import type { DeviceLinkContextValue } from './DeviceLinkContext';

export type DeviceLinkActionsValue = Pick<
  DeviceLinkContextValue,
  | 'beginBackgroundTransition'
  | 'holdBackgroundConnection'
  | 'getDeviceConnections'
  | 'getConnectionEpoch'
  | 'getPeerLinkIdentity'
  | 'getSubscriptionIdentity'
  | 'onSubscriptionChanged'
  | 'trackSubscriptionWait'
  | 'getPresenceAvailability'
  | 'isDeviceConnectionSlow'
  | 'getPresenceSnapshots'
  | 'getDevicePresenceEpoch'
  | 'readDeviceList'
  | 'beginTaskSync'
  | 'openLink'
  | 'recoverWaitingPeer'
  | 'reopenLink'
  | 'getUserCloseEpoch'
  | 'onUserClose'
  | 'prepareViewPackageLink'
  | 'closeLink'
  | 'invoke'
  | 'subscribe'
  | 'unsubscribe'
  | 'onAgentsChanged'
  | 'onRemoteResourceChanged'
>;

export const DeviceLinkActionsContext = createContext<DeviceLinkActionsValue | null>(null);
