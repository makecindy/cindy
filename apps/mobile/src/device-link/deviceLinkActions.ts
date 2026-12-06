import { createContext } from 'react';
import type { DeviceLinkContextValue } from './DeviceLinkContext';

/**
 * Stable action methods from DeviceLinkProvider that do not change on
 * presence snapshots, subscription ACKs, or recovery-set churn.
 */
export type DeviceLinkActionsValue = Pick<
  DeviceLinkContextValue,
  | 'beginBackgroundTransition'
  | 'holdBackgroundConnection'
  | 'getDeviceConnections'
  | 'getConnectionEpoch'
  | 'getPeerLinkIdentity'
  | 'getSubscriptionIdentity'
  | 'getPresenceAvailability'
  | 'getDevicePresenceEpoch'
  | 'readDeviceList'
  | 'openLink'
  | 'recoverWaitingPeer'
  | 'reopenLink'
  | 'getUserCloseEpoch'
  | 'onUserClose'
  | 'closeLink'
  | 'invoke'
  | 'subscribe'
  | 'unsubscribe'
  | 'onAgentsChanged'
  | 'onRemoteResourceChanged'
>;

export const DeviceLinkActionsContext = createContext<DeviceLinkActionsValue | null>(null);
