import type {
  InvokePayload,
  InvokeResultPayload,
  LinkAcceptPayload,
  LinkOpenPayload,
  PresenceSnapshot,
  PushOwnerStamp,
} from '@cindy/device-link';
import { RemoteDaemonBridgeClient, waitForBridgeConnect } from '../../remote-daemon/src/bridgeClient.js';
import { resolveRemoteDaemonRoot } from '../../remote-daemon/src/paths.js';
import type {
  ActiveRemoteDesktopSummary,
  RemoteDaemonEdgeConfig,
  RemoteDaemonEdgeRevokeReason,
  RemoteDaemonEdgeState,
  RemoteDaemonSettings,
  UpgradeStateSnapshot,
} from '../../remote-daemon/src/protocol.js';

export function isHostRemoteDaemonOptIn(): boolean {
  return (
    process.env.CINDY_REMOTE_DAEMON_MODE === '1' ||
    Boolean(process.env.CINDY_REMOTE_DAEMON_ROOT?.trim())
  );
}

export interface HostRemoteDaemonBridgeOptions {
  rootDir?: string;
  hostVersion: string;
  capabilities?: string[];
  onInvoke: (srcDeviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  loadDesktopVideoIce?: ConstructorParameters<typeof RemoteDaemonBridgeClient>[0]['loadDesktopVideoIce'];
  onInboundLinkAccepted?: ConstructorParameters<typeof RemoteDaemonBridgeClient>[0]['onInboundLinkAccepted'];
  onInboundLinkClosed?: ConstructorParameters<typeof RemoteDaemonBridgeClient>[0]['onInboundLinkClosed'];
  onPeerPresence?: ConstructorParameters<typeof RemoteDaemonBridgeClient>[0]['onPeerPresence'];
  onRemotePush?: ConstructorParameters<typeof RemoteDaemonBridgeClient>[0]['onRemotePush'];
  onRemoteLinkClose?: ConstructorParameters<typeof RemoteDaemonBridgeClient>[0]['onRemoteLinkClose'];
  onRemoteDesktopChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  onUpgradeStateChanged?: (upgrade: UpgradeStateSnapshot) => void;
  onEdgeStateChanged?: (edge: RemoteDaemonEdgeState) => void;
  onDisconnected?: (reason: string) => void;
  restart?: { previousInstanceId: string; isCurrent: () => boolean };
}

export interface AttachedHostRemoteDaemonBridge {
  client: RemoteDaemonBridgeClient;
  daemonVersion: string;
  instanceId: string;
  syncSettings(patch: Partial<RemoteDaemonSettings>): void;
  syncEdgeConfig(config: RemoteDaemonEdgeConfig): void;
  configureEdge(config: RemoteDaemonEdgeConfig): Promise<RemoteDaemonEdgeState>;
  revokeEdge(reason: RemoteDaemonEdgeRevokeReason): void;
  revokeEdgeAndWait(reason: RemoteDaemonEdgeRevokeReason): Promise<void>;
  sendPush(
    targetDeviceId: string,
    channel: string,
    payload: unknown,
    guard?: { connectionEpoch: number; linkGeneration: number },
    ownerStamp?: PushOwnerStamp,
  ): void;
  openOutboundLink(
    targetDeviceId: string,
    payload: LinkOpenPayload,
    timeoutMs?: number,
    options?: { preSend?: () => void },
  ): Promise<LinkAcceptPayload>;
  invokeOutbound(
    targetDeviceId: string,
    payload: InvokePayload,
    timeoutMs?: number,
    options?: { preSend?: () => void; onRequestWritten?: () => void },
  ): Promise<InvokeResultPayload>;
  currentPresenceSnapshots(): PresenceSnapshot[];
  notifyNetworkChanged(): void;
  prepareForHostUpgrade(targetVersion: string): void;
  dispose(): void;
}

export async function attachHostToRemoteDaemon(
  options: HostRemoteDaemonBridgeOptions,
): Promise<AttachedHostRemoteDaemonBridge | null> {
  if (options.restart) return waitForBridgeConnect(() => connectHostBridge(options));
  return connectHostBridge(options).catch(() => null);
}

async function connectHostBridge(options: HostRemoteDaemonBridgeOptions): Promise<AttachedHostRemoteDaemonBridge | null> {
  if (options.restart && !options.restart.isCurrent()) return null;
  const rootDir = resolveRemoteDaemonRoot({
    overrideRoot: options.rootDir ?? process.env.CINDY_REMOTE_DAEMON_ROOT,
  });
  const client = new RemoteDaemonBridgeClient({
    rootDir,
    kind: 'host',
    appVersion: options.hostVersion,
    capabilities: options.capabilities,
    onInvoke: options.onInvoke,
    loadDesktopVideoIce: options.loadDesktopVideoIce,
    onInboundLinkAccepted: options.onInboundLinkAccepted,
    onInboundLinkClosed: options.onInboundLinkClosed,
    onPeerPresence: options.onPeerPresence,
    onRemotePush: options.onRemotePush,
    onRemoteLinkClose: options.onRemoteLinkClose,
    onRemoteDesktopChanged: options.onRemoteDesktopChanged,
    onUpgradeStateChanged: options.onUpgradeStateChanged,
    onEdgeStateChanged: options.onEdgeStateChanged,
    onDisconnected: options.onDisconnected,
  });
  const info = await client.connect(options.restart?.previousInstanceId);
  if (options.restart && !options.restart.isCurrent()) {
    client.disconnect();
    return null;
  }
  return {
    client,
    daemonVersion: info.daemonVersion,
    instanceId: info.instanceId,
    syncSettings: (patch) => client.syncSettings(patch),
    syncEdgeConfig: (config) => client.syncEdgeConfig(config),
    configureEdge: (config) => client.configureEdge(config),
    revokeEdge: (reason) => client.revokeEdge(reason),
    revokeEdgeAndWait: (reason) => client.revokeEdgeAndWait(reason),
    sendPush: (targetDeviceId, channel, payload, guard, ownerStamp) =>
      client.sendPush(targetDeviceId, channel, payload, guard, ownerStamp),
    openOutboundLink: (targetDeviceId, payload, timeoutMs, openOptions) =>
      client.openOutboundLink(targetDeviceId, payload, timeoutMs, openOptions),
    invokeOutbound: (targetDeviceId, payload, timeoutMs, invokeOptions) =>
      client.invokeOutbound(targetDeviceId, payload, timeoutMs, invokeOptions),
    currentPresenceSnapshots: () => client.currentPresenceSnapshots,
    notifyNetworkChanged: () => client.notifyNetworkChanged(),
    prepareForHostUpgrade: (targetVersion) => client.prepareForAppUpgrade(targetVersion),
    dispose: () => client.disconnect(),
  };
}
