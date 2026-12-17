import type { DeviceView } from '@cindy/device-link';
import type { ApiFetchOptions } from '@/api/client';
import type { MobileUser } from '@/auth/AuthContext';
import type { MobileAgentNetSharedTaskTransportBlocker } from '@/device-link/agentNetSharing';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';

const DEFAULT_AGENT_NET_PREFERENCES = Object.freeze({
  enabled: false,
  onlyEncrypted: false,
});

function noop(): void {}

function unavailable(): never {
  throw new Error('visual mock fixtures are excluded from production builds');
}

export const VISUAL_MOCK_DEVICE_ID = '';
export const VISUAL_MOCK_DEVICE_NAME = '';
export const VISUAL_MOCK_WINDOWS_DEVICE_ID = '';
export const VISUAL_MOCK_LAPTOP_DEVICE_ID = '';
export const VISUAL_MOCK_OFFLINE_DEVICE_ID = '';
export const VISUAL_MOCK_SESSION_ID = '';
export const VISUAL_REALDATA_TIMEOUT_MS = 0;

export const visualMockUser: MobileUser = Object.freeze({
  id: '',
  name: '',
  avatar: null,
  email: null,
  membershipKind: 'personal',
  membershipRole: 'owner',
  orgId: null,
  orgName: null,
  orgLogoUrl: null,
  passportId: '',
});

export function visualMockDevices(_includeManagementSamples = false): DeviceView[] {
  return unavailable();
}

export function seedVisualMockStore(): void {
  unavailable();
}

export function prepareVisualMockDeviceLinkContext(): Promise<DeviceLinkContextValue> {
  return unavailable();
}

export function createVisualMockDeviceLinkContext(): DeviceLinkContextValue {
  return unavailable();
}

export function subscribeVisualPeerReconnect(_listener: () => void): () => void {
  return () => {};
}

export function getVisualMockAgentNetPreferences(): { enabled: boolean; onlyEncrypted: boolean } {
  return DEFAULT_AGENT_NET_PREFERENCES;
}

export function setVisualMockAgentNetPreferences(
  _patch: { enabled?: boolean; onlyEncrypted?: boolean },
): void {}

export function subscribeVisualMockAgentNetPreferences(_listener: () => void): () => void {
  return noop;
}

export function visualMockSharedTaskTransportBlocker(
  _sharedTaskId: string,
  _options?: { isOwner?: boolean },
): MobileAgentNetSharedTaskTransportBlocker | null {
  return null;
}

export async function visualMockApiFetch<T>(
  _path: string,
  _options?: Omit<ApiFetchOptions, 'token'>,
  _includeManagementSamples = false,
): Promise<T> {
  return unavailable();
}
