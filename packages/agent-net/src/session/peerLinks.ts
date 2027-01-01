import type { DeviceLinkClient, InvokePayload } from '@cindy/device-link';

export const SESSION_INVOKE_REPLAY = Symbol('session invoke replay');
export type PeerInvokePayload = InvokePayload & { [SESSION_INVOKE_REPLAY]?: true };

export const PEER_LINK_ROUTED_METHODS = ['openLink', 'closeLink', 'invoke', 'isLinkReady', 'needsLinkRecovery',
  'hasPendingRequestsTo', 'isOutboundExplicitlyClosed', 'getPeerLinkGeneration', 'getReliableSendQueueDepth',
  'hasReliableSendProgress', 'canSendPush', 'sendLinkAccept', 'sendInvokeResult', 'sendPush'] as const;

export const PEER_LINK_MERGED_METHODS = ['onFrame', 'onPeerRouteStateChanged', 'onPeerStreamAccepted', 'onInboundPeerReleased',
  'onPeerSendProgress', 'noteRemoteControlDisabled', 'noteRemoteControlEnabled', 'getPeerLinkSnapshots', 'start', 'stop'] as const;

export const PEER_LINK_CONNECTION_METHODS = ['connectNow', 'restartConnection', 'restartConnections', 'suspendConnectionsForSystemSleep', 'endSystemSleepHold', 'connectAllNow',
  'notifyNetworkChanged', 'waitUntilOnline', 'getStatus', 'hasOnlineConnection', 'onStatusChange', 'getConnectionEpoch',
  'getConnectionIssue', 'onConnectionIssue', 'onPresenceChanged', 'sendPresence', 'hasServerCapability', 'getSelfDeviceId',
  'sendNotify', 'onSeparateCrossAccountStatus', 'onSeparateCrossAccountIssue'] as const;

export const PEER_LINK_DEVICE_LINK_TRANSPORT_METHODS = ['attachDirectPath', 'getPeerPath', 'hasOfflineDirectPath',
  'peekOfflineDirectPath', 'onPeerPathChanged', 'getRelayRttMs', 'onReliableFrameBeforeLink', 'onPeerTransportReset',
  'onTransportAttestationRejected', 'confirmRelayForPeerTimeout', 'retireInboundPendingFrames', 'scrubUnauthorizedPending'] as const;

export type PeerLinkRoutedMethod = typeof PEER_LINK_ROUTED_METHODS[number];
export type PeerLinkMergedMethod = typeof PEER_LINK_MERGED_METHODS[number];
export type PeerLinkConnectionMethod = typeof PEER_LINK_CONNECTION_METHODS[number];
export type PeerLinkDeviceLinkTransportMethod = typeof PEER_LINK_DEVICE_LINK_TRANSPORT_METHODS[number];

export type PeerLinks = Pick<DeviceLinkClient,
  PeerLinkRoutedMethod | PeerLinkMergedMethod | PeerLinkConnectionMethod | PeerLinkDeviceLinkTransportMethod> & {
  hasBackgroundTransferPressure?(dst: string): boolean;
  hasPendingInvokeResult?(dst: string, requestId: string): boolean;
  hasPeerViewPackageSupport?(dst: string): boolean;
  hasActiveOutboundLink?(dst: string): boolean;
  canReadFocusedHistory?(dst: string, sessionId: string): boolean;
  canCancelInvokeBeforeWrite?(dst: string): boolean;
  getInboundSessionToken?(dst: string): symbol | undefined;
  hasDetachedInboundSession?(dst: string, token: symbol): boolean;
  connectionFor(peer: string): PeerLinks;
  crossAccountConnection(): PeerLinks;
  getPeerLinkCounters?(peer: string): {
    readonly connection: object;
    readonly connectionEpoch: number;
    readonly deviceLinkGeneration: number;
    readonly sessionGeneration: number;
  };
};
