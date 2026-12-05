import { app } from 'electron';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RemoteDaemonBridgeClient, waitForBridgeConnect, type RemoteDaemonBridgeClientOptions } from '../../../../remote-daemon/src/bridgeClient.js';
import { REMOTE_DAEMON_UPSTREAM_SUPERSEDED } from '../../../../remote-daemon/src/protocol.js';
import {
  assertDaemonRootOutsideAppInstall,
  isPathInsideDirectory,
  isSafeVersionString,
  resolveRemoteDaemonRoot,
} from '../../../../remote-daemon/src/paths.js';
import {
  DeviceLinkError,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type LinkClosePayload,
  type LinkOpenPayload,
  type NotifyPayload,
  type PushOwnerStamp,
} from '@cindy/device-link';
import type {
  ActiveRemoteDesktopSummary,
  RemoteDaemonEdgeConfig,
  RemoteDaemonEdgeRevokeReason,
  RemoteDaemonEdgeState,
  RemoteDaemonSettings,
  StageUpgradeRequest,
  UpgradeStateSnapshot,
} from '../../../../remote-daemon/src/protocol.js';
import {
  compareSemver,
  VersionedDaemonStore,
} from '../../../../remote-daemon/src/upgrade/versionedStore.js';
import { readDaemonRelease, type DaemonRelease } from '../../../../remote-daemon/src/service/release.js';
import {
  installDaemonSupervisor,
  installPlatformService,
  spawnDetachedCurrentDaemon,
} from '../../../../remote-daemon/src/service/serviceManager.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import {
  consumeViewerUpgradeResumeHint,
  saveViewerUpgradeResumeHint,
  saveViewerUpgradeResumeHintSync,
  type ViewerUpgradeResumeHint,
} from './viewerUpgradeResume.js';

const log = createLogger('remote-daemon-bridge');

export interface ActiveViewerTargetSnapshot {
  ownerKey: string;
  deviceId: string;
  deviceName?: string;
  displayId?: string;
}

export type BundledRemoteDaemonRelease = DaemonRelease;

let activeClient: RemoteDaemonBridgeClient | null = null;
let syncActiveSettings: (() => void) | null = null;
let activeEdgeState: RemoteDaemonEdgeState | null = null;
let activeViewerTargetProvider: (() => ActiveViewerTargetSnapshot | null) | null = null;

export function isIndependentRemoteDaemonOptIn(): boolean {
  return (
    process.env.CINDY_REMOTE_DAEMON_MODE === '1' ||
    Boolean(process.env.CINDY_REMOTE_DAEMON_ROOT?.trim())
  );
}

export function isRemoteDesktopDelegatedToDaemon(): boolean {
  return activeClient?.isConnected === true;
}

export function getActiveRemoteDaemonBridge(): RemoteDaemonBridgeClient | null {
  return activeClient;
}

export function getRemoteDaemonEdgeState(): RemoteDaemonEdgeState | null {
  return activeEdgeState;
}

export function resolveDesktopRemoteDaemonRoot(): string {
  return resolveRemoteDaemonRoot({
    overrideRoot: process.env.CINDY_REMOTE_DAEMON_ROOT,
  });
}

export function viewerResumeHintPath(): string {
  return path.join(app.getPath('userData'), 'remote-desktop-viewer-resume.json');
}

export function registerActiveViewerTargetProvider(
  provider: (() => ActiveViewerTargetSnapshot | null) | null,
): void {
  activeViewerTargetProvider = provider;
}

function packagedAppInstallDirectory(): string | null {
  if (!app.isPackaged) return null;
  const executableDir = path.dirname(app.getPath('exe'));
  return process.platform === 'darwin' ? path.resolve(executableDir, '../..') : executableDir;
}

function resolvePathBeforeCreation(candidate: string): string {
  try {
    return fsSync.realpathSync.native(candidate);
  } catch (error) {
    const parent = path.dirname(candidate);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === candidate) throw error;
    return path.join(resolvePathBeforeCreation(parent), path.basename(candidate));
  }
}

function isIndependentDaemonRoot(rootDir: string): boolean {
  const installDir = packagedAppInstallDirectory();
  if (!installDir) return true;
  try {
    assertDaemonRootOutsideAppInstall(rootDir, installDir);
    assertDaemonRootOutsideAppInstall(
      resolvePathBeforeCreation(path.resolve(rootDir)),
      fsSync.realpathSync.native(installDir),
    );
    return true;
  } catch (error) {
    log.warn('refusing remote daemon root without independent installation', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Resolve an independent Node.js runtime OUTSIDE the Cindy Electron app bundle.
 * NEVER falls back to Electron's `process.execPath` (which has RunAsNode=false
 * in packaged builds and holds an install-directory file lock during upgrades).
 */
export function resolveIndependentNodeExecutable(explicitPath?: string): string | null {
  const appInstallDir = packagedAppInstallDirectory();
  const resolveCandidate = (candidate: string | undefined): string | null => {
    if (!candidate?.trim()) return null;
    try {
      const candidatePath = path.resolve(candidate.trim());
      const resolved = fsSync.realpathSync.native(candidatePath);
      if (appInstallDir && (
        isPathInsideDirectory(candidatePath, appInstallDir) ||
        isPathInsideDirectory(resolved, fsSync.realpathSync.native(appInstallDir))
      )) return null;
      if (process.versions.electron && resolved === fsSync.realpathSync.native(process.execPath)) return null;
      return fsSync.statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  };

  const configured = resolveCandidate(explicitPath) ?? resolveCandidate(process.env.CINDY_REMOTE_DAEMON_NODE);
  if (configured) return configured;
  const currentNode = !process.versions.electron ? resolveCandidate(process.execPath) : null;
  if (currentNode) return currentNode;
  // Look up system `node` on PATH (outside Electron's app install directory).
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['node'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    for (const line of out.split(/\r?\n/)) {
      const candidate = resolveCandidate(line);
      if (candidate) return candidate;
    }
  } catch {
    /* ignore lookup failure */
  }
  return null;
}

/**
 * Locate the bundled `@cindy/remote-daemon` release directory shipped inside
 * `resources/remote-daemon` (packaged) or `apps/remote-daemon/dist/release/<ver>` (dev).
 */
export async function resolveBundledRemoteDaemonRelease(options: {
  packagedDir?: string;
  devDir?: string;
} = {}): Promise<BundledRemoteDaemonRelease | null> {
  const target = { platform: process.platform, arch: process.arch };
  if (options.packagedDir || app.isPackaged) {
    const resourceRoot = options.packagedDir ?? path.join(process.resourcesPath, 'remote-daemon');
    return readDaemonRelease(
      path.join(resourceRoot, 'release'),
      path.join(resourceRoot, 'release-manifest.json'),
      target,
    ).catch(() => null);
  }

  const candidates: string[] = [];
  if (options.devDir) {
    candidates.push(options.devDir);
  } else {
    const devReleaseBase = path.resolve(app.getAppPath(), '../remote-daemon/dist/release');
    try {
      const entries = await fs.readdir(devReleaseBase, { withFileTypes: true });
      const versions = entries
        .filter((e) => e.isDirectory() && isSafeVersionString(e.name))
        .map((e) => e.name)
        .sort((a, b) => compareSemver(b, a));
      for (const ver of versions) {
        candidates.push(path.join(devReleaseBase, ver));
      }
    } catch {
      /* optional dev release dir */
    }
  }

  for (const dir of candidates) {
    const manifest = path.join(path.dirname(dir), path.basename(dir) + '.manifest.json');
    const release = await readDaemonRelease(dir, manifest, target).catch(() => null);
    if (release?.version === path.basename(dir)) return release;
  }
  return null;
}

interface DesktopBridgeOptions {
  rootDir?: string;
  capabilities?: string[];
  onInvoke: (srcDeviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  loadDesktopVideoIce?: RemoteDaemonBridgeClientOptions['loadDesktopVideoIce'];
  onInboundLinkAccepted?: RemoteDaemonBridgeClientOptions['onInboundLinkAccepted'];
  onInboundLinkClosed?: RemoteDaemonBridgeClientOptions['onInboundLinkClosed'];
  onPeerPresence?: RemoteDaemonBridgeClientOptions['onPeerPresence'];
  onRemotePush?: RemoteDaemonBridgeClientOptions['onRemotePush'];
  onRemoteLinkClose?: RemoteDaemonBridgeClientOptions['onRemoteLinkClose'];
  onRemoteDesktopChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  onUpgradeStateChanged?: (upgrade: UpgradeStateSnapshot) => void;
  onEdgeStateChanged?: (edge: RemoteDaemonEdgeState | null) => void;
  onDelegationChanged?: (delegated: boolean) => void;
  getSettings?: () => RemoteDaemonSettings;
  /** Build revocable, remote-connection-only edge authorization (never refreshToken). */
  getEdgeConfig?: () => Promise<RemoteDaemonEdgeConfig | null>;
  /** Automatically stage a newer bundled daemon release for idle-only upgrade once attached. */
  bundledRelease?: BundledRemoteDaemonRelease | null;
}

/**
 * Connect Cindy Desktop (Electron) to an already-running independent Cindy Remote Daemon.
 * Opt-in when `CINDY_REMOTE_DAEMON_MODE=1` or `CINDY_REMOTE_DAEMON_ROOT` is set.
 * Returns false (keeping embedded Desktop remote-desktop untouched) when not enabled
 * or no independent daemon is running.
 */
export async function attachToIndependentRemoteDaemon(options: DesktopBridgeOptions): Promise<boolean> {
  if (!options.rootDir && !isIndependentRemoteDaemonOptIn()) {
    return false;
  }

  const rootDir = options.rootDir ?? resolveDesktopRemoteDaemonRoot();
  if (!isIndependentDaemonRoot(rootDir)) return false;
  try {
    return (await connectDesktopBridge(options, rootDir)) !== null;
  } catch (err) {
    log.warn('independent remote daemon unavailable; falling back to embedded mode', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function connectDesktopBridge(
  options: DesktopBridgeOptions,
  rootDir: string,
  restartingClient?: RemoteDaemonBridgeClient,
): Promise<RemoteDaemonBridgeClient | null> {
  if (restartingClient && activeClient !== restartingClient) return null;
  const loadIce = options.loadDesktopVideoIce;
  const client = new RemoteDaemonBridgeClient({
    rootDir,
    kind: 'desktop',
    appVersion: app.getVersion(),
    capabilities: options.capabilities,
    onInvoke: options.onInvoke,
    loadDesktopVideoIce: loadIce && (async (peerDeviceId) => {
      const owner = activeOwnerScopeKey();
      if (activeClient !== client || isAppSessionBoundaryPending()) return { kind: 'stun' };
      const ice = await loadIce(peerDeviceId);
      return activeClient === client && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()
        ? ice : { kind: 'stun' };
    }),
    onInboundLinkAccepted: (link) => {
      if (activeClient === client) options.onInboundLinkAccepted?.(link);
    },
    onInboundLinkClosed: (event) => {
      if (activeClient === client) options.onInboundLinkClosed?.(event);
    },
    onPeerPresence: (snapshot) => {
      if (activeClient === client) options.onPeerPresence?.(snapshot);
    },
    onRemotePush: (event) => {
      if (activeClient === client) options.onRemotePush?.(event);
    },
    onRemoteLinkClose: (event) => {
      if (activeClient === client) options.onRemoteLinkClose?.(event);
    },
    onRemoteDesktopChanged: (active) => {
      if (activeClient === client) options.onRemoteDesktopChanged?.(active);
    },
    onUpgradeStateChanged: options.onUpgradeStateChanged,
    onEdgeStateChanged: (edge) => {
      if (activeClient !== client) return;
      activeEdgeState = edge;
      options.onEdgeStateChanged?.(edge);
    },
    onDisconnected: (reason) => {
      if (activeClient !== client) return;
      syncActiveSettings = null;
      options.onRemoteDesktopChanged?.(null);
      log.info('detached from independent remote daemon', { reason });
      if (reason === 'daemon-shutdown') {
        void waitForBridgeConnect(() => connectDesktopBridge(options, rootDir, client)).then((next) => {
          if (!next && activeClient === client) {
            activeClient = null;
            activeEdgeState = null;
            options.onDelegationChanged?.(false);
          }
        });
      } else {
        activeClient = null;
        activeEdgeState = null;
        if (reason === REMOTE_DAEMON_UPSTREAM_SUPERSEDED) {
          options.onEdgeStateChanged?.(null);
        } else {
          options.onDelegationChanged?.(false);
        }
      }
    },
  });

  let lastSentSettings: string | null = null;
  const syncSettings = () => {
    if (!client.isConnected || !options.getSettings) return;
    const { remoteControlEnabled, remoteDesktopEnabled, revokedControllers } = options.getSettings();
    const settings = { remoteControlEnabled, remoteDesktopEnabled, revokedControllers };
    const fingerprint = JSON.stringify(settings);
    if (fingerprint === lastSentSettings) return;
    client.syncSettings(settings);
    lastSentSettings = fingerprint;
  };
  const info = await client.connect();
  if (restartingClient && activeClient !== restartingClient) {
    client.disconnect();
    return null;
  }
  try {
    syncSettings();
  } catch (error) {
    client.disconnect();
    throw error;
  }
  activeClient?.disconnect();
  activeClient = client;
  syncActiveSettings = syncSettings;
  activeEdgeState = client.currentEdgeState;
  options.onDelegationChanged?.(true);
  options.onRemoteDesktopChanged?.(client.currentRemoteDesktop);
  if (activeEdgeState) {
    options.onEdgeStateChanged?.(activeEdgeState);
  }
  if (options.getEdgeConfig) {
    void Promise.resolve()
      .then(() => options.getEdgeConfig!())
      .then((edgeConfig) => {
        if (edgeConfig && activeClient === client && client.isConnected) {
          client.syncEdgeConfig(edgeConfig);
        }
      })
      .catch((err) => {
        log.warn('failed to sync edge config to independent remote daemon', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
  log.info('attached to independent remote daemon', {
    daemonVersion: info.daemonVersion,
    hasActiveRemoteDesktop: Boolean(info.activeRemoteDesktop),
  });

  const bundled = options.bundledRelease;
  if (!restartingClient && bundled && compareSemver(bundled.version, info.daemonVersion) > 0) {
    void client
      .stageDaemonUpgrade({
        version: bundled.version,
        sourceDir: bundled.sourceDir,
        sha256: bundled.sha256,
      })
      .then((snap) => {
        log.info('staged newer independent remote daemon release for idle-only upgrade', {
          runningVersion: snap.runningVersion,
          stagedVersion: snap.stagedVersion,
          status: snap.status,
          blockReasons: snap.blockReasons,
        });
      })
      .catch((err) => {
        log.warn('failed to stage independent remote daemon upgrade', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
  return client;
}

/**
 * Full Desktop startup helper:
 *   1. Connects to an already-running independent Remote Daemon if present.
 *   2. Otherwise (when `autoStart` is true and a bundled release exists),
 *      atomically installs the release into `<root>/versions/<ver>` + `current`
 *      symlink, launches it in an independent detached process group (or OS
 *      supervisor when `registerService` is true), and attaches.
 *   3. Syncs initial remote-control / remote-desktop / revoked-controllers
 *      settings and stages any newer bundled daemon release for idle-only upgrade.
 */
export async function ensureAndAttachIndependentRemoteDaemon(options: DesktopBridgeOptions & {
  autoStart?: boolean;
  registerService?: boolean;
  nodeExecutable?: string;
}): Promise<boolean> {
  if (!options.rootDir && !isIndependentRemoteDaemonOptIn()) {
    return false;
  }
  const rootDir = options.rootDir ?? resolveDesktopRemoteDaemonRoot();
  if (!isIndependentDaemonRoot(rootDir)) return false;
  const bundled =
    options.bundledRelease !== undefined
      ? options.bundledRelease
      : await resolveBundledRemoteDaemonRelease();

  const bridgeOptions = { ...options, rootDir, bundledRelease: bundled };
  if (await attachToIndependentRemoteDaemon(bridgeOptions)) {
    return true;
  }

  if (options.autoStart === false || !bundled) {
    return false;
  }

  const nodeExecutable = resolveIndependentNodeExecutable(options.nodeExecutable);
  if (!nodeExecutable) {
    log.warn(
      'no independent Node.js runtime found outside Cindy install directory; refusing to spawn Electron as daemon',
    );
    return false;
  }

  try {
    const store = new VersionedDaemonStore(rootDir);
    await fs.mkdir(store.paths.stateDir, { recursive: true, mode: 0o700 });
    const attachAfterStart = async () =>
      (await waitForBridgeConnect(() => connectDesktopBridge(bridgeOptions, rootDir))) !== null;
    return await withCrossProcessLock(
      path.join(store.paths.stateDir, 'desktop-bootstrap.lock'),
      { label: 'remote-daemon desktop bootstrap', waitMs: 0 },
      async (status) => {
        if (!status.held) return status.reason === 'busy' ? attachAfterStart() : false;
        if (await attachToIndependentRemoteDaemon(bridgeOptions)) return true;

        await bootstrapIndependentRemoteDaemon(store, bundled, nodeExecutable, options.registerService);
        return attachAfterStart();
      },
    );
  } catch (err) {
    log.warn('failed to bootstrap independent remote daemon; keeping embedded mode', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function bootstrapIndependentRemoteDaemon(
  store: VersionedDaemonStore,
  bundled: BundledRemoteDaemonRelease,
  nodeExecutable: string,
  registerService?: boolean,
): Promise<void> {
  if (registerService) {
    await installPlatformService({
      daemonRoot: store.paths.root,
      nodeExecutable,
      release: {
        version: bundled.version,
        sourceDir: bundled.sourceDir,
        sha256: bundled.sha256,
      },
      registerWithOs: true,
    });
    return;
  }

  await store.ensureLayout();
  if (!(await store.readActiveVersion())) {
    await store.stageVersion({
      version: bundled.version,
      sourceDir: bundled.sourceDir,
      expectedSha256: bundled.sha256,
      runningVersion: '0.0.0',
    });
    await store.activateStagedVersion('0.0.0');
  }
  await installDaemonSupervisor(store);
  spawnDetachedCurrentDaemon({ daemonRoot: store.paths.root, nodeExecutable });
}

export function syncSettingsToRemoteDaemon(): void {
  syncActiveSettings?.();
}

export function syncEdgeConfigToRemoteDaemon(config: RemoteDaemonEdgeConfig | null): void {
  if (config) activeClient?.syncEdgeConfig(config);
  else activeClient?.revokeEdge('disabled');
}

export async function revokeRemoteDaemonEdge(reason: RemoteDaemonEdgeRevokeReason): Promise<void> {
  if (!activeClient) return;
  try {
    await activeClient.revokeEdgeAndWait(reason);
  } catch {
    activeClient.revokeEdge(reason);
  }
  activeEdgeState = null;
}

export function sendPushViaRemoteDaemon(
  targetDeviceId: string,
  channel: string,
  payload: unknown,
  guard?: { connectionEpoch: number; linkGeneration: number },
  ownerStamp?: PushOwnerStamp,
): boolean {
  if (!activeClient || !activeClient.isConnected) return false;
  activeClient.sendPush(targetDeviceId, channel, payload, guard, ownerStamp);
  return true;
}

/** Phone system notification delivered on the daemon-owned edge. */
export function sendNotifyViaRemoteDaemon(payload: NotifyPayload): boolean {
  if (!activeClient || !activeClient.isConnected) return false;
  return activeClient.sendNotify(payload);
}

export function openOutboundLinkViaRemoteDaemon(
  targetDeviceId: string,
  payload: LinkOpenPayload,
  timeoutMs?: number,
  options?: { preSend?: () => void },
): Promise<LinkAcceptPayload> {
  if (!activeClient || !activeClient.isConnected) {
    return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'Remote daemon bridge is not connected'));
  }
  return activeClient.openOutboundLink(targetDeviceId, payload, timeoutMs, options);
}

export function invokeOutboundViaRemoteDaemon(
  targetDeviceId: string,
  payload: InvokePayload,
  timeoutMs?: number,
  options?: { preSend?: () => void },
): Promise<InvokeResultPayload> {
  if (!activeClient || !activeClient.isConnected) {
    return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'Remote daemon bridge is not connected'));
  }
  return activeClient.invokeOutbound(targetDeviceId, payload, timeoutMs, options);
}

export function closeOutboundLinkViaRemoteDaemon(
  targetDeviceId: string,
  reason: LinkClosePayload['reason'],
): boolean {
  if (!activeClient || !activeClient.isConnected) return false;
  activeClient.closeOutboundLink(targetDeviceId, reason);
  return true;
}

export function notifyRemoteDaemonNetworkChanged(): void {
  activeClient?.notifyNetworkChanged();
}

/**
 * Called right before Cindy Desktop quits to apply an app upgrade.
 * 1. Signals the independent Remote Daemon to keep host remote desktop sessions
 *    100% alive while Cindy Desktop restarts.
 * 2. If Cindy Desktop is currently viewing another computer over remote desktop,
 *    persists a non-secret, 5-minute TTL, owner-scoped resume hint so the upgraded
 *    Cindy can automatically offer/restore the viewer session on relaunch.
 */
export function prepareRemoteDaemonForDesktopUpgrade(targetAppVersion: string): void {
  const attached = Boolean(activeClient && activeClient.isConnected);
  if (attached && activeClient) {
    try {
      activeClient.prepareForAppUpgrade(targetAppVersion);
    } catch (err) {
      log.warn('failed to notify remote daemon before upgrade', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!attached && !isIndependentRemoteDaemonOptIn()) {
    return;
  }

  try {
    const viewerTarget = activeViewerTargetProvider?.();
    if (viewerTarget && viewerTarget.ownerKey && viewerTarget.deviceId) {
      // Write synchronously so `app.exit(0)` immediately after cannot drop the hint.
      saveViewerUpgradeResumeHintSync(viewerResumeHintPath(), {
        ownerKey: viewerTarget.ownerKey,
        deviceId: viewerTarget.deviceId,
        deviceName: viewerTarget.deviceName,
        displayId: viewerTarget.displayId,
        savedAt: Date.now(),
      });
    }
  } catch (err) {
    log.warn('failed to persist viewer upgrade resume hint', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function stageRemoteDaemonUpgradeFromDesktop(
  request: StageUpgradeRequest,
): Promise<UpgradeStateSnapshot | null> {
  if (!activeClient || !activeClient.isConnected) return null;
  return activeClient.stageDaemonUpgrade(request);
}

export async function persistViewerResumeBeforeUpgrade(
  hint: Omit<ViewerUpgradeResumeHint, 'version' | 'savedAt'>,
): Promise<void> {
  await saveViewerUpgradeResumeHint(viewerResumeHintPath(), {
    ...hint,
    savedAt: Date.now(),
  });
}

export async function restoreViewerResumeAfterUpgrade(
  ownerKey: string,
): Promise<ViewerUpgradeResumeHint | null> {
  return consumeViewerUpgradeResumeHint(viewerResumeHintPath(), { ownerKey });
}
