import {
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  SHARED_TASK_CAPABILITY,
  type DeviceLinkClientOptions,
  type DeviceLinkTiming,
} from '@cindy/device-link';

export type ProfileId = 'phone' | 'desktop';

export interface ControllerProfile {
  id: ProfileId;
  deviceId: string;
  deviceName: string;
  platform: 'ios' | 'darwin';
  helloCapabilities: string[];
  controllerCapabilities: string[];
  remoteControlEnabled: boolean;
  peerFailurePolicy: DeviceLinkClientOptions['peerFailurePolicy'];
  peerResetReadRetry: boolean;
  timing: Partial<DeviceLinkTiming>;
  subscribeArgs(topics: string[], capabilities: readonly string[]): unknown;
  historyViewOptions(before?: string): Record<string, unknown>;
  prefetchViewOptions(): Record<string, unknown>;
}

const MOBILE_CONTROLLER_CAPABILITIES = [
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
];

const DESKTOP_CONTROLLER_CAPABILITIES = [
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1,
  PROVIDER_SHARE_RELAY_CAPABILITY,
];

export const PHONE: ControllerProfile = {
  id: 'phone',
  deviceId: 'baseline-phone',
  deviceName: 'Baseline phone',
  platform: 'ios',
  helloCapabilities: [SHARED_TASK_CAPABILITY],
  controllerCapabilities: MOBILE_CONTROLLER_CAPABILITIES,
  remoteControlEnabled: false,
  peerFailurePolicy: 'isolate-peer',
  peerResetReadRetry: false,
  timing: { pingIntervalMs: 10_000, pongMissLimit: 1, getTokenTimeoutMs: 10_000, handshakeTimeoutMs: 12_000, requestTimeoutMs: 15_000 },
  subscribeArgs: (topics, capabilities) => ({ topics, controllerName: 'Baseline phone', capabilities: [...capabilities] }),
  historyViewOptions: (before) => ({ before, lazyDetails: true, workLines: true }),
  prefetchViewOptions: () => ({ lazyDetails: true, workLines: true }),
};

export const DESKTOP: ControllerProfile = {
  id: 'desktop',
  deviceId: 'baseline-desktop',
  deviceName: 'Baseline desktop',
  platform: 'darwin',
  helloCapabilities: [SHARED_TASK_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY, 'provider-share-availability-v1'],
  controllerCapabilities: DESKTOP_CONTROLLER_CAPABILITIES,
  remoteControlEnabled: false,
  peerFailurePolicy: 'legacy',
  peerResetReadRetry: true,
  timing: { pingIntervalMs: 15_000 },
  subscribeArgs: (topics, capabilities) => ({ topics, controllerName: 'Baseline desktop', capabilities: [...capabilities] }),
  historyViewOptions: (before) => ({ before, lazyDetails: true, workLines: true }),
  prefetchViewOptions: () => ({ lazyDetails: true }),
};

export const PROFILES: readonly ControllerProfile[] = [PHONE, DESKTOP];

export type NetworkProfileId = 'loopback' | 'inflight-weak';

export interface NetworkProfile {
  id: NetworkProfileId;
  label: string;
  rttMs: number;
  oneWayDelayMs: number;
  jitterMs: number;
  bandwidthBytesPerSec: number | null;
  defaultTimeScale: number;
  transportRetryIntervalMs: number;
}

export const LOOPBACK_NETWORK: NetworkProfile = {
  id: 'loopback',
  label: 'Unshaped loopback',
  rttMs: 0,
  oneWayDelayMs: 0,
  jitterMs: 0,
  bandwidthBytesPerSec: null,
  defaultTimeScale: 1,
  transportRetryIntervalMs: 2_000,
};

export const INFLIGHT_WEAK_NETWORK: NetworkProfile = {
  id: 'inflight-weak',
  label: 'In-flight Wi-Fi weak network (~1000 ms RTT, 28 KiB/s)',
  rttMs: 1_000,
  oneWayDelayMs: 500,
  jitterMs: 100,
  bandwidthBytesPerSec: 28 * 1024,
  defaultTimeScale: 0.02,
  transportRetryIntervalMs: 2_000,
};

export const NETWORK_PROFILES: readonly NetworkProfile[] = [LOOPBACK_NETWORK, INFLIGHT_WEAK_NETWORK];

export function resolveNetworkProfile(id: string | undefined): NetworkProfile {
  if (!id) return LOOPBACK_NETWORK;
  const found = NETWORK_PROFILES.find((profile) => profile.id === id);
  if (!found) {
    throw new Error(`Unknown network profile "${id}"; expected one of: ${NETWORK_PROFILES.map((p) => p.id).join(', ')}`);
  }
  return found;
}
