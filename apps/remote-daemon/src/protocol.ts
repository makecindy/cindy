import type { DeviceCertificate } from '@cindy/agent-net-protocol';
import type {
  InvokePayload,
  InvokeResultPayload,
  LinkAcceptPayload,
  LinkClosePayload,
  LinkOpenPayload,
  NotifyPayload,
  PresenceSnapshot,
  PushOwnerStamp,
} from '@cindy/device-link';

/**
 * Local bridge protocol between the independent Cindy Remote Daemon
 * and attached Cindy runtimes (Cindy Desktop Electron or cindy-host).
 *
 * Security invariant: loopback / user-private socket only, authenticated with
 * a 0600 per-profile bearer token and instance ID. Never exposed off-host.
 */

export const REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION = 1 as const;
export const REMOTE_DAEMON_SUPPORTED_PROTOCOL_VERSIONS = [1] as const;
export const REMOTE_DAEMON_VERSION = '0.1.0';
export const REMOTE_DAEMON_UPSTREAM_SUPERSEDED = 'superseded';
export const REMOTE_DAEMON_LOAD_VIDEO_ICE = 'daemon:load-video-ice';

export type UpgradeBlockReason =
  | 'remote-desktop-active'
  | 'disconnect-grace-period'
  | 'media-transfer-active'
  | 'away-privacy-cover-active'
  | 'critical-remote-op-in-flight'
  | 'no-staged-update'
  | 'already-applying'
  | `${string}-probe-failed`;

export type DaemonUpgradeStatus =
  | 'idle'
  | 'staged-waiting-idle'
  | 'applying'
  | 'rollback-pending';

export interface UpgradeStateSnapshot {
  runningVersion: string;
  stagedVersion: string | null;
  previousVersion: string | null;
  status: DaemonUpgradeStatus;
  blockReasons: UpgradeBlockReason[];
  stagedAt: number | null;
  lastBusyAt: number | null;
  disconnectGraceMs: number;
  applyAttempts: number;
}

export interface DaemonEndpointRecord {
  protocolVersion: number;
  daemonVersion: string;
  instanceId: string;
  url: string;
  wsUrl: string;
  pid: number;
  startedAt: number;
  installRoot: string;
  activeVersionDir: string | null;
  platform: NodeJS.Platform;
}

export interface ActiveRemoteDesktopSummary {
  lease: string;
  peer: string;
  displayId: string;
  controlling: boolean;
  connectedAt: number;
}

export type DeviceLinkTransportMode = 'agent-net' | 'relay-ws' | 'disconnected';

export type RemoteDaemonEdgeRevokeReason =
  | 'logout'
  | 'account-switch'
  | 'device-removed'
  | 'disabled'
  | 'user';

/**
 * Revocable, remote-connection-only edge authorization passed from an attached
 * Cindy runtime (Desktop or Host) to the independent Remote Daemon.
 *
 * Security boundary (Scheme B-精简):
 * - NEVER contains account refresh tokens (`refreshToken` / `accountRefreshToken`).
 * - `agent-net` & `self-hosted-relay`: revocable device-scoped credentials (device
 *   certificate or self-hosted relay credential) that survive Cindy restarts and can
 *   be revoked per-device (`DEVICE_REVOKED` / 4410 / logout).
 * - `delegated-relay`: legacy official V1 relay compatibility using a short-lived
 *   access token kept STRICTLY IN MEMORY ONLY (never persisted to disk).
 */
export type RemoteDaemonEdgeConfig =
  | {
      mode: 'agent-net';
      deviceName: string;
      relayUrl: string;
      certificate: DeviceCertificate;
      rootPublicKey: string;
      signingPrivateKey: string;
      transportPrivateKey: string;
      /** Optional fallback relay WS URL when Agent-Net is unreachable. */
      fallbackWsUrl?: string;
      fallbackAuthorizationScheme?: 'Bearer' | 'CindyRelay';
      fallbackRelayIdentity?: { relayId: string; deviceId: string; ownerPublicKey: string; signingSeed: string };
      /** Memory-only short-lived fallback token; never persisted to disk. */
      fallbackAccessToken?: string;
      fallbackExpiresAt?: number;
    }
  | {
      mode: 'self-hosted-relay';
      deviceName: string;
      relayId: string;
      baseUrl: string;
      wsUrl: string;
      deviceId: string;
      ownerPublicKey: string;
      credential: string;
      signingSeed?: string;
    }
  | {
      mode: 'delegated-relay';
      deviceName: string;
      wsUrl: string;
      accessToken: string;
      expiresAt?: number;
    };

export interface RemoteDaemonEdgeState {
  connected: boolean;
  transport: DeviceLinkTransportMode;
  selfDeviceId: string | null;
  mode: RemoteDaemonEdgeConfig['mode'] | null;
  issue: string | null;
}

export interface DaemonStatusSnapshot {
  protocolVersion: number;
  supportedProtocolVersions: readonly number[];
  daemonVersion: string;
  instanceId: string;
  pid: number;
  uptimeMs: number;
  deviceLinkConnected: boolean;
  deviceLinkTransport: DeviceLinkTransportMode;
  edgeAuthMode: RemoteDaemonEdgeConfig['mode'] | null;
  edgeIssue: string | null;
  selfDeviceId: string | null;
  activeRemoteDesktop: ActiveRemoteDesktopSummary | null;
  upstream: {
    attached: boolean;
    kind: 'desktop' | 'host' | null;
    appVersion: string | null;
    upgrading: boolean;
    detachedAt: number | null;
  };
  upgrade: UpgradeStateSnapshot;
}

export interface RemoteDaemonSettings {
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean;
  revokedControllers: string[];
}

export interface DaemonInboundLinkSnapshot {
  srcDeviceId: string;
  connectionEpoch: number;
  linkGeneration: number;
  controllerName?: string;
  capabilities: string[];
}

export interface StageUpgradeRequest {
  version: string;
  sourceDir: string;
  sha256: string;
  /** Optional explicit flag for downgrade testing; production upgrades are strictly monotonic. */
  allowSameOrOlder?: boolean;
}

/** Messages sent from Cindy Desktop / cindy-host upstream to Remote Daemon over /ws/upstream. */
export type UpstreamToDaemonMessage =
  | {
      type: 'hello';
      protocolVersion: number;
      kind: 'desktop' | 'host';
      appVersion: string;
      pid: number;
      desktopVideoIce?: true;
      /** Same-account business capabilities supported by this attached upstream. */
      capabilities?: string[];
    }
  | {
      type: 'invoke-result';
      id: string;
      ok: boolean;
      result?: unknown;
      errorCode?: string;
      error?: string;
    }
  | {
      type: 'push';
      targetDeviceId: string;
      channel: string;
      payload: unknown;
      ownerStamp?: PushOwnerStamp;
      connectionEpoch?: number;
      linkGeneration?: number;
    }
  | {
      /** Phone system notification delivered on the daemon-owned edge. */
      type: 'notify';
      payload: NotifyPayload;
    }
  | {
      type: 'outbound-open-link';
      id: string;
      targetDeviceId: string;
      payload: LinkOpenPayload;
      timeoutMs?: number;
      requirePreSend?: boolean;
    }
  | {
      type: 'outbound-invoke';
      id: string;
      targetDeviceId: string;
      payload: InvokePayload;
      timeoutMs?: number;
      requirePreSend?: boolean;
    }
  | {
      type: 'outbound-pre-send-check-result';
      checkId: string;
      ok: boolean;
      errorCode?: string;
      error?: string;
    }
  | {
      type: 'outbound-close-link';
      targetDeviceId: string;
      reason: LinkClosePayload['reason'];
    }
  | {
      type: 'settings-sync';
      settings: Partial<RemoteDaemonSettings>;
    }
  | {
      type: 'edge-config-sync';
      config: RemoteDaemonEdgeConfig;
    }
  | {
      type: 'edge-revoke';
      reason: RemoteDaemonEdgeRevokeReason;
    }
  | {
      type: 'network-changed';
    }
  | {
      type: 'prepare-app-upgrade';
      targetAppVersion: string;
    }
  | {
      type: 'ping';
      id: string;
    };

/** Messages sent from Remote Daemon to attached Cindy Desktop / cindy-host upstream. */
export type DaemonToUpstreamMessage =
  | {
      type: 'welcome';
      protocolVersion: number;
      daemonVersion: string;
      instanceId: string;
      activeRemoteDesktop: ActiveRemoteDesktopSummary | null;
      upgrade: UpgradeStateSnapshot;
      connectionEpoch?: number;
      inboundLinks?: DaemonInboundLinkSnapshot[];
      presenceSnapshots?: PresenceSnapshot[];
      outboundPreSendCheck?: boolean;
    }
  | {
      type: 'invoke';
      id: string;
      srcDeviceId: string;
      channel: string;
      args: unknown[];
    }
  | {
      type: 'inbound-link-accepted';
      link: DaemonInboundLinkSnapshot;
    }
  | {
      type: 'inbound-link-closed';
      srcDeviceId: string;
      connectionEpoch: number;
      linkGeneration: number;
      reason: string;
    }
  | {
      type: 'outbound-open-link-result';
      id: string;
      ok: boolean;
      result?: LinkAcceptPayload;
      errorCode?: string;
      error?: string;
    }
  | {
      type: 'outbound-invoke-result';
      id: string;
      ok: boolean;
      result?: InvokeResultPayload;
      errorCode?: string;
      error?: string;
    }
  | {
      type: 'outbound-pre-send-check';
      id: string;
      checkId: string;
    }
  | {
      type: 'peer-presence';
      snapshot: PresenceSnapshot;
    }
  | {
      type: 'remote-push';
      srcDeviceId: string;
      channel: string;
      payload: unknown;
      ownerStamp?: PushOwnerStamp;
    }
  | {
      type: 'remote-link-close';
      srcDeviceId: string;
      reason?: LinkClosePayload['reason'];
    }
  | {
      type: 'remote-desktop-changed';
      active: ActiveRemoteDesktopSummary | null;
    }
  | {
      type: 'upgrade-state-changed';
      upgrade: UpgradeStateSnapshot;
    }
  | {
      type: 'edge-state-changed';
      edge: RemoteDaemonEdgeState;
    }
  | {
      type: 'pong';
      id: string;
    };

export function isSupportedBridgeProtocol(version: unknown): version is number {
  return (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    (REMOTE_DAEMON_SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(version)
  );
}
