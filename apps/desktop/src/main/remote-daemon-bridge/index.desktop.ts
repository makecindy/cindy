import { app } from 'electron';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RemoteDaemonBridgeClient } from '../../../../remote-daemon/src/bridgeClient.js';
import {
  isPathInsideDirectory,
  resolveRemoteDaemonRoot,
} from '../../../../remote-daemon/src/paths.js';
import type {
  ActiveRemoteDesktopSummary,
  RemoteDaemonSettings,
  StageUpgradeRequest,
  UpgradeStateSnapshot,
} from '../../../../remote-daemon/src/protocol.js';
import {
  compareSemver,
  computeDirectorySha256,
  VersionedDaemonStore,
} from '../../../../remote-daemon/src/upgrade/versionedStore.js';
import {
  installPlatformService,
  spawnDetachedCurrentDaemon,
} from '../../../../remote-daemon/src/service/serviceManager.js';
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

export interface BundledRemoteDaemonRelease {
  version: string;
  sourceDir: string;
  sha256: string;
}

let activeClient: RemoteDaemonBridgeClient | null = null;
let delegatedToDaemon = false;
let activeViewerTargetProvider: (() => ActiveViewerTargetSnapshot | null) | null = null;

export function isIndependentRemoteDaemonOptIn(): boolean {
  return (
    process.env.CINDY_REMOTE_DAEMON_MODE === '1' ||
    Boolean(process.env.CINDY_REMOTE_DAEMON_ROOT?.trim())
  );
}

export function isRemoteDesktopDelegatedToDaemon(): boolean {
  return delegatedToDaemon && activeClient?.isConnected === true;
}

export function getActiveRemoteDaemonBridge(): RemoteDaemonBridgeClient | null {
  return activeClient;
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

/**
 * Resolve an independent Node.js runtime OUTSIDE the Cindy Electron app bundle.
 * NEVER falls back to Electron's `process.execPath` (which has RunAsNode=false
 * in packaged builds and holds an install-directory file lock during upgrades).
 */
export function resolveIndependentNodeExecutable(explicitPath?: string): string | null {
  const appInstallDir = app.isPackaged ? path.dirname(process.execPath) : null;
  const isAcceptable = (candidate: string | undefined): candidate is string => {
    if (!candidate?.trim()) return false;
    const resolved = path.resolve(candidate.trim());
    if (!fsSync.existsSync(resolved)) return false;
    if (appInstallDir && isPathInsideDirectory(resolved, appInstallDir)) return false;
    return true;
  };

  if (isAcceptable(explicitPath)) return path.resolve(explicitPath.trim());
  if (isAcceptable(process.env.CINDY_REMOTE_DAEMON_NODE)) {
    return path.resolve(process.env.CINDY_REMOTE_DAEMON_NODE!.trim());
  }
  // In pure Node unit tests (non-Electron), process.execPath is real Node.
  if (!process.versions.electron && isAcceptable(process.execPath)) {
    return process.execPath;
  }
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
      if (isAcceptable(line)) return path.resolve(line.trim());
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
  fallbackVersion?: string;
} = {}): Promise<BundledRemoteDaemonRelease | null> {
  const candidates: string[] = [];
  if (options.packagedDir) {
    candidates.push(options.packagedDir);
  } else if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'remote-daemon'));
  }

  if (options.devDir) {
    candidates.push(options.devDir);
  } else {
    const devReleaseBase = path.resolve(app.getAppPath(), '../remote-daemon/dist/release');
    try {
      const entries = await fs.readdir(devReleaseBase, { withFileTypes: true });
      const versions = entries
        .filter((e) => e.isDirectory())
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
    try {
      await fs.access(path.join(dir, 'daemon.mjs'));
    } catch {
      continue;
    }
    let version = options.fallbackVersion ?? '0.1.0';
    let sha256 = '';
    try {
      const versionRaw = await fs.readFile(path.join(dir, 'version.json'), 'utf8');
      const parsed = JSON.parse(versionRaw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.length > 0) {
        version = parsed.version;
      }
    } catch {
      /* optional */
    }
    for (const manifestPath of [
      path.join(dir, 'release-manifest.json'),
      path.join(path.dirname(dir), `${version}.manifest.json`),
    ]) {
      try {
        const manifestRaw = await fs.readFile(manifestPath, 'utf8');
        const manifest = JSON.parse(manifestRaw) as { version?: unknown; sha256?: unknown };
        if (typeof manifest.version === 'string' && manifest.version.length > 0) {
          version = manifest.version;
        }
        if (typeof manifest.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(manifest.sha256)) {
          sha256 = manifest.sha256.toLowerCase();
          break;
        }
      } catch {
        /* optional */
      }
    }
    if (!sha256) {
      sha256 = await computeDirectorySha256(dir);
    }
    return { version, sourceDir: dir, sha256 };
  }
  return null;
}

async function waitForBridgeConnect(
  client: RemoteDaemonBridgeClient,
  attempts = 15,
  delayMs = 150,
): Promise<Awaited<ReturnType<RemoteDaemonBridgeClient['connect']>> | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await client.connect();
    } catch {
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  return null;
}

/**
 * Connect Cindy Desktop (Electron) to an already-running independent Cindy Remote Daemon.
 * Opt-in when `CINDY_REMOTE_DAEMON_MODE=1` or `CINDY_REMOTE_DAEMON_ROOT` is set.
 * Returns false (keeping embedded Desktop remote-desktop untouched) when not enabled
 * or no independent daemon is running.
 */
export async function attachToIndependentRemoteDaemon(options: {
  rootDir?: string;
  onInvoke: (srcDeviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  onRemoteDesktopChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  onUpgradeStateChanged?: (upgrade: UpgradeStateSnapshot) => void;
  initialSettings?: Partial<RemoteDaemonSettings>;
  /** Automatically stage a newer bundled daemon release for idle-only upgrade once attached. */
  bundledRelease?: BundledRemoteDaemonRelease | null;
}): Promise<boolean> {
  if (!options.rootDir && !isIndependentRemoteDaemonOptIn()) {
    return false;
  }

  const rootDir = options.rootDir ?? resolveDesktopRemoteDaemonRoot();
  const client = new RemoteDaemonBridgeClient({
    rootDir,
    kind: 'desktop',
    appVersion: app.getVersion(),
    onInvoke: options.onInvoke,
    onRemoteDesktopChanged: options.onRemoteDesktopChanged,
    onUpgradeStateChanged: options.onUpgradeStateChanged,
    onDisconnected: (reason) => {
      log.info('detached from independent remote daemon', { reason });
      if (activeClient === client) {
        activeClient = null;
        delegatedToDaemon = false;
      }
    },
  });

  try {
    const info = await client.connect();
    if (activeClient && activeClient !== client) {
      activeClient.disconnect();
    }
    activeClient = client;
    delegatedToDaemon = true;
    if (options.initialSettings) {
      client.syncSettings(options.initialSettings);
    }
    log.info('attached to independent remote daemon', {
      daemonVersion: info.daemonVersion,
      hasActiveRemoteDesktop: Boolean(info.activeRemoteDesktop),
    });

    const bundled = options.bundledRelease;
    if (bundled && compareSemver(bundled.version, info.daemonVersion) > 0) {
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
    return true;
  } catch (err) {
    log.warn('independent remote daemon unavailable; falling back to embedded mode', {
      error: err instanceof Error ? err.message : String(err),
    });
    delegatedToDaemon = false;
    return false;
  }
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
export async function ensureAndAttachIndependentRemoteDaemon(options: {
  rootDir?: string;
  onInvoke: (srcDeviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  onRemoteDesktopChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  onUpgradeStateChanged?: (upgrade: UpgradeStateSnapshot) => void;
  initialSettings?: Partial<RemoteDaemonSettings>;
  bundledRelease?: BundledRemoteDaemonRelease | null;
  autoStart?: boolean;
  registerService?: boolean;
  nodeExecutable?: string;
}): Promise<boolean> {
  if (!options.rootDir && !isIndependentRemoteDaemonOptIn()) {
    return false;
  }
  const rootDir = options.rootDir ?? resolveDesktopRemoteDaemonRoot();
  const bundled =
    options.bundledRelease !== undefined
      ? options.bundledRelease
      : await resolveBundledRemoteDaemonRelease();

  if (
    await attachToIndependentRemoteDaemon({
      rootDir,
      onInvoke: options.onInvoke,
      onRemoteDesktopChanged: options.onRemoteDesktopChanged,
      onUpgradeStateChanged: options.onUpgradeStateChanged,
      initialSettings: options.initialSettings,
      bundledRelease: bundled,
    })
  ) {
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
    if (options.registerService) {
      await installPlatformService({
        daemonRoot: rootDir,
        nodeExecutable,
        release: {
          version: bundled.version,
          sourceDir: bundled.sourceDir,
          sha256: bundled.sha256,
        },
        registerWithOs: true,
      });
    } else {
      const store = new VersionedDaemonStore(rootDir);
      await store.ensureLayout();
      if (!(await store.readActiveVersion())) {
        await store.stageVersion({
          version: bundled.version,
          sourceDir: bundled.sourceDir,
          expectedSha256: bundled.sha256,
          runningVersion: '0.0.0',
        });
        await store.activateStagedVersion('0.0.0');
        await store.commitRunningVersion(bundled.version);
      }
      spawnDetachedCurrentDaemon({
        daemonRoot: rootDir,
        nodeExecutable,
        version: bundled.version,
      });
    }

    const client = new RemoteDaemonBridgeClient({
      rootDir,
      kind: 'desktop',
      appVersion: app.getVersion(),
      onInvoke: options.onInvoke,
      onRemoteDesktopChanged: options.onRemoteDesktopChanged,
      onUpgradeStateChanged: options.onUpgradeStateChanged,
      onDisconnected: (reason) => {
        log.info('detached from independent remote daemon', { reason });
        if (activeClient === client) {
          activeClient = null;
          delegatedToDaemon = false;
        }
      },
    });
    const info = await waitForBridgeConnect(client);
    if (!info) return false;

    if (activeClient && activeClient !== client) {
      activeClient.disconnect();
    }
    activeClient = client;
    delegatedToDaemon = true;
    if (options.initialSettings) {
      client.syncSettings(options.initialSettings);
    }
    return true;
  } catch (err) {
    log.warn('failed to bootstrap independent remote daemon; keeping embedded mode', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function syncSettingsToRemoteDaemon(settings: Partial<RemoteDaemonSettings>): void {
  activeClient?.syncSettings(settings);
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
