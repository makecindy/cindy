import type { SshAccessBlock, SshAccessEndpoint } from '@cindy/device-link';

export const SSH_ACCESS_IPC_CHANNEL = 'ssh-access:request';
export const SSH_ACCESS_MAX_MANUAL_KEYS = 32;
export const SSH_ACCESS_CHANGED_CHANNEL = 'ssh-access:changed';

export interface SshAccessDeviceRow {
  deviceId: string;
  deviceName?: string;
  fingerprint: string;
  enrolledAt: number;
  active: boolean;
}

export interface SshAccessManualKeyRow {
  fingerprint: string;
  label: string;
  addedAt: number;
  active: boolean;
}

export interface SshAccessSessionCleanup {
  at: number;
  supported: boolean;
  terminated: number;
  unmapped: number;
}

export interface SshAccessLocalState {
  supported: boolean;
  remoteControlEnabled: boolean;
  setting: boolean;
  defaultSetting: boolean;
  customized: boolean;
  cloudGuest: boolean;
  enabled: boolean;
  blocked: SshAccessBlock | null;
  endpoint: SshAccessEndpoint | null;
  devices: SshAccessDeviceRow[];
  manualKeys: SshAccessManualKeyRow[];
  recordUnreadable: boolean;
  lastSessionCleanup: SshAccessSessionCleanup | null;
  endsDeviceSessions: boolean;
}

export type SshAccessLocalRequest =
  | { operation: 'read' }
  | { operation: 'set-enabled'; enabled: boolean | null }
  | { operation: 'add-key'; publicKey: string; label?: string }
  | { operation: 'remove-key'; fingerprint: string }
  | { operation: 'remove-device'; deviceId: string }
  | { operation: 'end-sessions' };

export interface SshAccessRemoveDeviceResult {
  pending?: true;
  state: SshAccessLocalState;
  revoked: boolean;
  sessions: SshAccessSessionCleanup | null;
}

export interface SshAccessEndSessionsResult {
  state: SshAccessLocalState;
  sessions: SshAccessSessionCleanup;
}

export interface SshAccessApi {
  read(): Promise<SshAccessLocalState>;
  setEnabled(enabled: boolean): Promise<SshAccessLocalState>;
  restoreDefault(): Promise<SshAccessLocalState>;
  addKey(publicKey: string, label?: string): Promise<{ state: SshAccessLocalState; fingerprint: string }>;
  removeKey(fingerprint: string): Promise<SshAccessLocalState>;
  removeDevice(deviceId: string): Promise<SshAccessRemoveDeviceResult>;
  endAllSessions(): Promise<SshAccessEndSessionsResult>;
  onChanged(callback: () => void): () => void;
}

export const SSH_DEVICE_HOSTS_IPC_CHANNEL = 'ssh-device-hosts:request';
export const SSH_DEVICE_HOSTS_CHANGED_CHANNEL = 'ssh-device-hosts:changed';

export type SshDeviceHostState = 'ready' | 'pending' | 'unavailable' | 'user-deleted' | 'needs-update' | 'control-off' | 'error';
export type SshDeviceHostUnavailableReason = 'off' | 'blocked' | 'revoked' | 'removed';

export interface SshDeviceHostView {
  deviceId: string;
  alias: string | null;
  hostId: string | null;
  state: SshDeviceHostState;
  reason: SshDeviceHostUnavailableReason | null;
  blocked: SshAccessBlock | 'UNKNOWN' | null;
}

export type SshDeviceHostsRequest = { operation: 'read' } | { operation: 'restore'; deviceId: string };

export interface SshDeviceHostsApi {
  read(): Promise<SshDeviceHostView[]>;
  restore(deviceId: string): Promise<SshDeviceHostView[]>;
  onChanged(callback: () => void): () => void;
}

export function deviceAliasSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

export interface SshHostDeviceLabel {
  deviceId: string;
  available: boolean;
}
