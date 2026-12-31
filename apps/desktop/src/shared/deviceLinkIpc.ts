export type CachedAutomaticProjectIcon =
  import('@cindy/maker-shared/project-alias-sync').AutomaticProjectIcon & { cacheExpiresAt?: number };

export const DEVICE_LINK_INVOKE = {
  GET_STATE: 'device-link:get-state',
  SET_ENABLED: 'device-link:set-enabled',
  SET_REMOTE_TERMINAL_ENABLED: 'device-link:set-remote-terminal-enabled',
  SET_KEEP_AWAKE: 'device-link:set-keep-awake',
  SET_DEVICE_CONTROL_ENABLED: 'device-link:set-device-control-enabled',
  CLOUD_COMPUTER_ENTRY: 'device-link:cloud-computer-entry',
  CLOUD_COMPUTER_LIST: 'device-link:cloud-computer-list',
  CLOUD_COMPUTER_RESTORED_MODEL: 'device-link:cloud-computer-restored-model',
  CLOUD_COMPUTER_POWER: 'device-link:cloud-computer-power',
  CLOUD_COMPUTER_RECONNECT: 'device-link:cloud-computer-reconnect',
  CLOUD_COMPUTER_HOST_UPDATE_STATUS: 'device-link:cloud-computer-host-update-status',
  CLOUD_COMPUTER_HOST_UPDATE: 'device-link:cloud-computer-host-update',
  LIST_DEVICES: 'device-link:list-devices',
  GET_PEER_LINKS: 'device-link:get-peer-links',
  SET_PEER_PATH_PREFERENCE: 'device-link:set-peer-path-preference',
  RENAME_DEVICE: 'device-link:rename-device',
  DELETE_DEVICE: 'device-link:delete-device',
  REJOIN: 'device-link:rejoin',
  REPLACE_DEVICE_IDENTITY: 'device-link:replace-device-identity',
  OPEN_LINK: 'device-link:open-link',
  CLOSE_LINK: 'device-link:close-link',
  INVOKE: 'device-link:invoke',
  SUBSCRIBE: 'device-link:topic-subscribe',
  UNSUBSCRIBE: 'device-link:topic-unsubscribe',
  DISCONNECT_ALL: 'device-link:disconnect-all',
  REVOKE: 'device-link:revoke',
  RESTORE: 'device-link:restore',
  MIRROR_CACHE_GET_MESSAGES: 'device-link:mirror-cache:messages:get',
  MIRROR_CACHE_PUT_MESSAGES: 'device-link:mirror-cache:messages:put',
  MIRROR_CACHE_GET_SESSION_LIST: 'device-link:mirror-cache:session-list:get',
  MIRROR_CACHE_PUT_SESSION_LIST: 'device-link:mirror-cache:session-list:put',
  MIRROR_CACHE_CLEAR: 'device-link:mirror-cache:clear',
  MIRROR_CACHE_GET_PLUGIN_ICONS: 'device-link:mirror-cache:plugin-icons:get',
  MIRROR_CACHE_PUT_PLUGIN_ICONS: 'device-link:mirror-cache:plugin-icons:put',
  OFFLINE_INBOX_INTENTS_LIST: 'device-link:offline-inbox-intents:list',
  OFFLINE_INBOX_INTENTS_UPSERT: 'device-link:offline-inbox-intents:upsert',
  OFFLINE_INBOX_INTENTS_REMOVE: 'device-link:offline-inbox-intents:remove',
  OFFLINE_INBOX_INTENTS_CLEAR_DEVICE: 'device-link:offline-inbox-intents:clear-device',
  WOL_GET_STATUS: 'device-link:wol:get-status',
  WOL_WAKE_DEVICE: 'device-link:wol:wake-device',
  WOL_SET_REMOTE_POWER_ENABLED: 'device-link:wol:set-remote-power-enabled',
  WOL_REMOTE_POWER_DEVICE: 'device-link:wol:remote-power-device',
  WOL_SET_TRUSTED_PROXY: 'device-link:wol:set-trusted-proxy',
  REMOTE_CONTROL_CONSENT_ANSWER: 'device-link:remote-control-consent:answer',
  REQUEST_REMOTE_CONTROL_CONSENT: 'device-link:remote-control-consent:request-peer',
} as const;

export const DEVICE_LINK_PUSH = {
  CONTROL_ENABLED_CHANGED: 'device-link:control-enabled-changed',
  REMOTE_CONTROL_CONSENT_REQUEST: 'device-link:remote-control-consent:request',
  REMOTE_CONTROL_CONSENT_DISMISSED: 'device-link:remote-control-consent:dismissed',
  REMOTE_TERMINAL_ENABLED_CHANGED: 'device-link:remote-terminal-enabled-changed',
  PEER_LINK_RESET: 'device-link:peer-link-reset',
  PEER_LINK_REOPENED: 'device-link:peer-link-reopened',
  PEER_LINK_CLOSED: 'device-link:peer-link-closed',
  PEER_LINKS_CHANGED: 'device-link:peer-links-changed',
  SHARED_TASK_HOST_SESSION: 'device-link:shared-task-host-session',
  PRESENCE_CHANGED: 'device-link:presence-changed',
  STATUS_CHANGED: 'device-link:status-changed',
  DEVICE_DIRECTORY_INVALIDATED: 'device-link:device-directory-invalidated',
  CONNECTION_ISSUE: 'device-link:connection-issue',
  REMOTE_PUSH: 'device-link:remote-push',
  CONTROLLED_STATE: 'device-link:controlled-state',
  ACCESS_REVOKED: 'device-link:access-revoked',
  CONTROL_TARGET_CHANGED: 'device-link:control-target-changed',
  KEEP_AWAKE_CHANGED: 'device-link:keep-awake-changed',
  OWNERSHIP_CHANGED: 'device-link:ownership-changed',
  IDENTITY_CONFLICT: 'device-link:identity-conflict',
  RESPONSIVENESS_CHANGED: 'device-link:responsiveness-changed',
  UNTRUSTED_TRANSPORT_CHANGED: 'device-link:untrusted-transport-changed',
  OFFLINE_INBOX_INTENTS_CHANGED: 'device-link:offline-inbox-intents:changed',
  REMOTE_POWER_CONTROL_CHANGED: 'device-link:remote-power-control-changed',
} as const;

export interface SharedTaskHostSessionState {
  deviceId: string;
  connected: boolean;
}

export type ControlledByActivity = 'viewing' | 'executing';

export interface ControlledByDevice {
  deviceId: string;
  name: string;
  activity?: ControlledByActivity;
}

export type DeviceLinkStatus = 'stopped' | 'connecting' | 'online';

export type DeviceLinkConnectionIssueKind =
  | 'auth-failed'
  | 'device-removed'
  | 'replaced'
  | 'too-many-connections'
  | 'version-mismatch'
  | 'unstable'
  | 'agent-net-relay-down';

export interface DeviceLinkConnectionIssue {
  kind: DeviceLinkConnectionIssueKind;
  closeCode?: number;
  detail?: string;
  at: number;
}

export interface DeviceLinkDeviceInfo {
  cpuLabel?: string;
  memoryGb?: number;
  osVersion?: string;
  modelLabel?: string;
}

export interface DeviceLinkIdentityConflict {
  otherDeviceName: string;
  detectedAt: number;
  replaceBlockedBy: 'self-hosted-relay' | null;
}

export type KeepAwakePowerSource = 'ac' | 'battery';

export interface KeepAwakeState {
  keepAwake: boolean;
  keepAwakeOnBattery?: boolean;
  hasBattery?: boolean;
}

export interface DeviceLinkState extends KeepAwakeState {
  remoteControlEnabled: boolean;
  remoteTerminalEnabled?: boolean;
  remotePowerControlEnabled?: boolean;
  linkStatus: DeviceLinkStatus;
  directDataDeviceIds?: string[];
  connectionIssue: DeviceLinkConnectionIssue | null;
  standby: boolean;
  identityConflict?: DeviceLinkIdentityConflict | null;
  controlledBy: ControlledByDevice[];
  revokedControllers: string[];
  disabledControlDeviceIds: string[];
  revokedByRemoteDeviceIds?: string[];
  unresponsiveDeviceIds: string[];
  untrustedTransportDeviceIds?: string[];
}

export interface DeviceRejoinHints {
  target?: string;
  phones: string[];
  computers: string[];
  uncertain: boolean;
}

export interface DeviceLinkDeviceView {
  deviceId: string;
  name: string;
  selfName?: string | null;
  deviceInfo?: DeviceLinkDeviceInfo | null;
  platform: string | null;
  app?: string;
  appVersion: string | null;
  lastSeenAt: string | null;
  online: boolean;
  busy: boolean;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled?: boolean;
  controlEnabled: boolean;
  isSelf: boolean;
}

export type DeviceLinkPeerPath = 'direct' | 'relay';
export interface DeviceLinkPeerLinkView {
  deviceId: string;
  encrypted?: boolean;
  path: DeviceLinkPeerPath;
  rttMs: number | null;
  open: boolean;
  sentAgoMs: number | null;
  receivedAgoMs: number | null;
}

export type DeviceLinkPeerPathPreference = 'auto' | 'direct' | 'relay';

export interface DeviceLinkAgentNetPeerRouteView {
  deviceId: string;
  path: DeviceLinkPeerPath | 'connecting';
  rttMs: number | null;
  directRttMs?: number | null;
  relayRttMs?: number | null;
  pathPreference?: DeviceLinkPeerPathPreference;
  peerRelayVia?: 'udp' | 'websocket' | 'webrtc';
  directTransport?: 'udp' | 'webrtc';
}

export interface DeviceLinkProviderShareRouteView {
  shareId: string;
  path: DeviceLinkPeerPath | 'connecting' | null;
  protocol?: 'agent-net' | 'device-link';
  rttMs: number | null;
  sentAgoMs: number | null;
  receivedAgoMs: number | null;
  relayKind: 'official' | 'self-hosted' | 'sharer-relay';
  relayHost: string | null;
  relayTransport?: 'udp' | 'websocket';
  relayRttMs: number | null;
  region?: string | null;
}

export interface LinkTrafficBytes {
  sent: number;
  received: number;
}

export type LinkTrafficTotals = Record<'agent-net' | 'device-link', LinkTrafficBytes>;
export type LinkTrafficSnapshot = Record<'last5m' | 'lastHour' | 'lastDay', LinkTrafficTotals>;

export interface DeviceLinkPeerLinksSnapshot {
  traffic?: LinkTrafficSnapshot;
  links: DeviceLinkPeerLinkView[];
  agentNetRoutes?: DeviceLinkAgentNetPeerRouteView[];
  providerShareRoutes?: DeviceLinkProviderShareRouteView[];
  relayProtocol?: 'agent-net' | 'device-link';
  relayTransport?: 'udp' | 'websocket';
  relayRttMs: number | null;
}

export interface DeviceLinkWolOfflineTargetView {
  deviceId: string;
  canWake: boolean;
  proxyDeviceIds: string[];
  proxyUpdateRequired: boolean;
}

export interface DeviceLinkWolStatusSnapshot {
  offlineTargets: Record<string, DeviceLinkWolOfflineTargetView>;
  remotePowerEnabledDeviceIds: string[];
  remotePowerDisabledDeviceIds?: string[];
  remotePowerActionsByDeviceId?: Record<string, DeviceLinkWolPowerAction[]>;
  outdatedProxyDeviceIds: string[];
  trustedProxyDeviceIds?: string[];
}

export interface DeviceLinkWolWakeResult {
  ok: boolean;
  alreadyOnline?: boolean;
  proxyDeviceId?: string;
  packetsSent?: number;
  errorCode?: string;
  message?: string;
}

export type DeviceLinkWolPowerAction = 'sleep' | 'restart' | 'shutdown';

export interface DeviceLinkWolPowerResult {
  ok: boolean;
  action?: DeviceLinkWolPowerAction;
  errorCode?: string;
  message?: string;
}

export interface RemoteControlConsentPrompt {
  requestId: string;
  title: string;
  detail: string;
  confirmText: string;
  cancelText: string;
}

export type RemoteControlConsentResult =
  | 'enabled'
  | 'declined'
  | 'expired'
  | 'unavailable'
  | 'busy'
  | 'failed'
  | 'no_response';
