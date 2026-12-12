export interface DeviceLinkDirectChannel {
  send(text: string): void;
  readonly bufferedAmount?: number;
  readonly asyncQueuedSend?: boolean;
  close(reason: DeviceLinkDirectCloseReason): void;
}

export type DeviceLinkDirectCloseReason =
  | 'replaced'
  | 'channel-closed'
  | 'send-failed'
  | 'ack-timeout'
  | 'buffer-timeout'
  | 'peer-offline'
  | 'link-closed'
  | 'stopped'
  | 'not-eligible';

export interface DeviceLinkDirectPathHandle {
  receive(text: string): void;
  drained(): void;
  closed(): void;
  isActive(): boolean;
}

export type DeviceLinkPeerPath = 'direct' | 'relay';

export interface DeviceLinkPeerLinkSnapshot {
  deviceId: string;
  path: DeviceLinkPeerPath;
  rttMs: number | null;
  open: boolean;
  sentAgoMs: number | null;
  receivedAgoMs: number | null;
}

export interface DeviceLinkPeerPathChanged {
  deviceId: string;
  path: DeviceLinkPeerPath;
  reason?: DeviceLinkDirectCloseReason;
  resent?: number;
}

export const DIRECT_PATH_HIGH_WATER_BYTES = 1024 * 1024;
export const PROVIDER_SHARE_DIRECT_LEASE_MS = 30 * 60_000;

export const DIRECT_PATH_SIGNALING_GRACE_MS = 30 * 60_000;
