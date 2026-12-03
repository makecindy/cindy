import { RemoteDaemonBridgeClient } from '../../remote-daemon/src/bridgeClient.js';
import { resolveRemoteDaemonRoot } from '../../remote-daemon/src/paths.js';
import type {
  ActiveRemoteDesktopSummary,
  RemoteDaemonSettings,
  UpgradeStateSnapshot,
} from '../../remote-daemon/src/protocol.js';

export interface HostRemoteDaemonBridgeOptions {
  rootDir?: string;
  hostVersion: string;
  onInvoke: (srcDeviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  onRemoteDesktopChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  onUpgradeStateChanged?: (upgrade: UpgradeStateSnapshot) => void;
}

/**
 * Attaches `cindy-host` as the upstream runtime behind an independent Cindy Remote Daemon.
 * Enables cloud desktops and Host-mode machines to serve native WebRTC remote desktop
 * through the independent daemon while keeping `cindy-host` free to upgrade independently.
 */
export async function attachHostToRemoteDaemon(
  options: HostRemoteDaemonBridgeOptions,
): Promise<{
  client: RemoteDaemonBridgeClient;
  daemonVersion: string;
  syncSettings(patch: Partial<RemoteDaemonSettings>): void;
  prepareForHostUpgrade(targetVersion: string): void;
  dispose(): void;
} | null> {
  const rootDir = resolveRemoteDaemonRoot({
    overrideRoot: options.rootDir ?? process.env.CINDY_REMOTE_DAEMON_ROOT,
  });
  const client = new RemoteDaemonBridgeClient({
    rootDir,
    kind: 'host',
    appVersion: options.hostVersion,
    onInvoke: options.onInvoke,
    onRemoteDesktopChanged: options.onRemoteDesktopChanged,
    onUpgradeStateChanged: options.onUpgradeStateChanged,
  });
  try {
    const info = await client.connect();
    return {
      client,
      daemonVersion: info.daemonVersion,
      syncSettings: (patch) => client.syncSettings(patch),
      prepareForHostUpgrade: (targetVersion) => client.prepareForAppUpgrade(targetVersion),
      dispose: () => client.disconnect(),
    };
  } catch {
    return null;
  }
}
