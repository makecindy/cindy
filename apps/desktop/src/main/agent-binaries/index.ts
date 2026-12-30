import { localEngine, windowsSource } from './windows-local.js';
import fs from 'node:fs';
import {
  activeEngineRoot,
  configuredEngineRoot,
  engineRoot,
  isOwnedCustomEngineRoot,
  usesCustomEngineRoot,
} from './managed-root.js';
import {
  hasManagedCliFilesOnDisk,
  isManagedCliKind,
  parseEnvDisabledEngines,
  readDisabledEnginesFile,
  removeManagedCliFiles,
  writeDisabledEnginesFile,
  type ManagedCliCleanupFailure,
  type ManagedCliKind,
} from './disabledEnginesCore.js';
import { createPiKernelManager, type PiKernelManager } from './pi-kernel-manager.js';

import path from 'node:path';
import { app, BrowserWindow } from 'electron';

import { createBinaryProvisioner } from './factory.js';
import { isBinaryVersionNotOlder, normalizeBinaryVersion, probeBinaryVersion } from './binary-version-probe.js';
import { findDevBinary } from './dev-fallback.js';
import { readCachedBinaryStatus } from './binaryStatus.js';
import {
  findCachedLinuxRuntimeFallbackBinary,
  findUsableLinuxRuntimeFallbackBinary,
  prepareLinuxRuntimeFallback,
} from './linux-runtime-fallback.js';
import { getVendorAsset } from './manifest.js';
import {
  fetchManifest,
  getCachedManifest,
  getPlatformKey,
  type Manifest,
} from '../manifestService.js';
import { ProgressNormalizer } from '../updateProgressNormalizer.js';
import { createDownloader } from '../downloader/index.js';
import { createDownloadProgressReporter } from '../downloader/progressReporter.js';
import { warnPartialDownloadKept, type RunDownload } from './partial-download.js';
import { createLogger } from '../logger.js';
import { consumeStartupBinaryUpdateMarker, type StartupBinaryUpdateScope } from './startup-update.js';
import { clearPreparedBinaryDownloads, hasPreparedBinaryDownload } from './download-cache.js';

let startupUpdateScope: StartupBinaryUpdateScope | undefined;

function resolveUpdateCheck(kind: AgentBinaryKind, checkForUpdates?: boolean): boolean {
  startupUpdateScope ??= app.isPackaged
    && consumeStartupBinaryUpdateMarker(app.getPath('userData'), app.getVersion());
  if (checkForUpdates !== undefined) return checkForUpdates;
  return Array.isArray(startupUpdateScope) && startupUpdateScope.includes(kind);
}

const LINUX_CDN_LEG_TIMEOUT_MS = 180_000;

const LINUX_SHARED_STARTUP_DEADLINE_MS = 5 * 60_000;

const LINUX_FALLBACK_RESERVE_MS = 60_000;

const LINUX_PEEK_MANIFEST_PROBE_TIMEOUT_MS = 3_000;

let peekManifestProbe: Promise<Manifest | null> | null = null;

let skipCdnUntilNextProbeSuccess = false;

let lastPeekProbeStartMs = 0;

function probeManifestForPeek(): Promise<Manifest | null> {
  if (peekManifestProbe) return peekManifestProbe;
  lastPeekProbeStartMs = Date.now();
  const probe = fetchManifest(LINUX_PEEK_MANIFEST_PROBE_TIMEOUT_MS).then(
    (manifest) => {
      skipCdnUntilNextProbeSuccess = manifest === null;
      return manifest;
    },
    () => {
      skipCdnUntilNextProbeSuccess = true;
      return null;
    },
  );
  peekManifestProbe = probe;
  return probe;
}

function resetPeekManifestProbe(): void {
  peekManifestProbe = null;
}

const linuxRoundStartBySignal = new WeakMap<object, number>();

function linuxCdnBudgetForSignal(sharedSignal: AbortSignal | undefined): number {
  if (!sharedSignal) return LINUX_CDN_LEG_TIMEOUT_MS;
  const now = Date.now();
  let roundStart = linuxRoundStartBySignal.get(sharedSignal);
  if (roundStart === undefined) {
    roundStart = now;
    linuxRoundStartBySignal.set(sharedSignal, roundStart);
  }
  const elapsedMs = now - roundStart;
  const remainingMs = LINUX_SHARED_STARTUP_DEADLINE_MS - elapsedMs;
  if (remainingMs <= LINUX_FALLBACK_RESERVE_MS) return 0;
  return Math.min(LINUX_CDN_LEG_TIMEOUT_MS, remainingMs - LINUX_FALLBACK_RESERVE_MS);
}

const log = createLogger('agent-binaries');

import type { DownloadProgress } from '../../shared/downloadProgress.js';
import type {
  BinaryProvisioner,
  BinaryDownloadProgressPayload,
  CachedBinaryStatus,
  HotUpdateResult,
  PrepareOpts,
  PrepareResult,
  ReadyBinaryChangeEvent,
  VendorKey,
  VendorRuntimeState,
} from './types.js';

export type AgentBinaryKind = 'claude-code' | 'codex' | 'pi';

interface AgentBinaryConfig {
  vendorKey: VendorKey;
  manifestField: string;
  installSubdir: string;
  binaryName: string;
  devBinDir: string;
  devBinaryName?: string;
  vendorTag: VendorKey;
  artifactKind: 'gz' | 'tar-gz-dir';
  optionalAsset?: boolean;
  preserveLocalVersion?: boolean;
}

const CONFIG: Record<AgentBinaryKind, AgentBinaryConfig> = {
  'claude-code': {
    vendorKey: 'claude',
    manifestField: 'claudeCode',
    installSubdir: 'claude-code',
    binaryName: process.platform === 'win32' ? 'claude.exe' : 'claude',
    devBinDir: 'claude-code-bin',
    vendorTag: 'claude',
    artifactKind: 'gz',
    preserveLocalVersion: true,
  },
  codex: {
    vendorKey: 'codex',
    manifestField: 'codexPackage',
    installSubdir: 'codex-package',
    binaryName: path.join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex'),
    devBinDir: 'codex-package-bin',
    devBinaryName: path.join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex'),
    vendorTag: 'codex',
    artifactKind: 'tar-gz-dir',
    preserveLocalVersion: true,
  },
  pi: {
    vendorKey: 'pi',
    manifestField: 'pi',
    installSubdir: 'pi',
    binaryName: process.platform === 'win32' ? 'pi.exe' : 'pi',
    devBinDir: 'pi-bin',
    vendorTag: 'pi',
    artifactKind: 'tar-gz-dir',
    optionalAsset: true,
    preserveLocalVersion: true,
  },
};

const baseProvisioners = new Map<AgentBinaryKind, BinaryProvisioner>();

function getBase(kind: AgentBinaryKind): BinaryProvisioner {
  let base = baseProvisioners.get(kind);
  if (!base) {
    const cfg = CONFIG[kind];
    base = createBinaryProvisioner({
      vendorKey: cfg.vendorKey,
      manifestField: cfg.manifestField,
      installSubdir: cfg.installSubdir,
      artifact: { kind: cfg.artifactKind, binaryName: cfg.binaryName },
      optionalAsset: cfg.optionalAsset,
      localVersionResolver: cfg.preserveLocalVersion ? probeBinaryVersion : undefined,
    });
    baseProvisioners.set(kind, base);
  }
  return base;
}

const lastReadyPath = new Map<AgentBinaryKind, { binary: string; identity?: string }>();

function customBinaryIdentity(kind: 'claude-code' | 'codex', binary: string): string | undefined {
  try {
    const root = engineRoot(kind);
    const directory = fs.statSync(root, { bigint: true });
    const managed = resolveManagedVersionDir(kind, binary, root);
    if (managed) {
      const version = path.join(managed.installRoot, managed.versionDir);
      if (!fs.lstatSync(version, { bigint: true }).isDirectory()) return;
      if (!fs.lstatSync(path.join(version, '.verified'), { bigint: true }).isFile()) return;
    } else if (process.platform !== 'linux') {
      return;
    }
    fs.accessSync(binary, fs.constants.X_OK);
    const file = fs.statSync(binary, { bigint: true });
    if (!file.isFile()) return;
    return [directory.dev, directory.ino, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
  } catch {
    return undefined;
  }
}

function rememberReadyPath(kind: AgentBinaryKind, binary: string, downloaded?: boolean): PrepareResult {
  if (isManagedCliDisabled(kind)) {
    lastReadyPath.delete(kind);
    return { ready: false, error: 'engine_disabled', downloaded: false };
  }
  if (kind !== 'pi' && app.isPackaged && usesCustomEngineRoot()) {
    const identity = customBinaryIdentity(kind, binary);
    if (!identity) {
      lastReadyPath.delete(kind);
      log.warn('Cannot verify managed engine binary');
      return { ready: false, error: 'engine_directory_unavailable', downloaded: false };
    }
    lastReadyPath.set(kind, { binary, identity });
  } else {
    lastReadyPath.set(kind, { binary });
  }
  return { ready: true, path: binary, ...(downloaded === undefined ? {} : { downloaded }) };
}

export function invalidateCodexBinary(binary: string): void {
  if (lastReadyPath.get('codex')?.binary === binary) lastReadyPath.delete('codex');
}

const hotUpdatedKinds = new Set<'claude-code' | 'codex'>();
const readyBinaryChangeListeners = new Set<(event: ReadyBinaryChangeEvent) => void>();

export function onReadyBinaryChanged(
  listener: (event: ReadyBinaryChangeEvent) => void,
): () => void {
  readyBinaryChangeListeners.add(listener);
  return () => {
    readyBinaryChangeListeners.delete(listener);
  };
}

function notifyReadyBinaryChanged(event: ReadyBinaryChangeEvent): void {
  for (const listener of readyBinaryChangeListeners) {
    try {
      listener(event);
    } catch (error) {
      log.warn(`ready binary change listener failed for ${event.kind}: ${String((error as Error)?.message ?? error)}`);
    }
  }
}

let piKernelManager: PiKernelManager | undefined;
export function getPiKernelManager(): PiKernelManager {
  return piKernelManager ??= createPiKernelManager(path.join(app.getPath('userData'), 'pi'),
    () => lastReadyPath.get('pi')?.binary, binary => { rememberReadyPath('pi', binary); });
}

export async function updateReadyPiBinary(force: boolean): Promise<string> {
  return getPiKernelManager().install({ source: 'upstream', force });
}

let cachedDisabledEngines: { userDataDir: string; kinds: Set<ManagedCliKind> } | null = null;

function readStoredDisabledEngines(): Set<ManagedCliKind> {
  const userDataDir = app.getPath('userData');
  if (cachedDisabledEngines?.userDataDir === userDataDir) {
    return cachedDisabledEngines.kinds;
  }
  const kinds = readDisabledEnginesFile(userDataDir);
  cachedDisabledEngines = { userDataDir, kinds };
  return kinds;
}

export function isManagedCliEnvDisabled(kind: ManagedCliKind): boolean {
  return parseEnvDisabledEngines(process.env.CINDY_DISABLED_ENGINES).has(kind);
}

export function isManagedCliDisabled(kind: AgentBinaryKind): boolean {
  if (!isManagedCliKind(kind)) return false;
  return isManagedCliEnvDisabled(kind) || readStoredDisabledEngines().has(kind);
}

export function setManagedCliDisabled(kind: ManagedCliKind, disabled: boolean): void {
  const userDataDir = app.getPath('userData');
  const next = new Set(readStoredDisabledEngines());
  if (next.has(kind) !== disabled) {
    if (disabled) next.add(kind);
    else next.delete(kind);
    const persisted = writeDisabledEnginesFile(userDataDir, next);
    cachedDisabledEngines = { userDataDir, kinds: new Set(persisted) };
  }
  if (disabled) {
    lastReadyPath.delete(kind);
    hotUpdatedKinds.delete(kind);
  }
}

const activeManagedCliOps = new Map<
  ManagedCliKind,
  Set<{ controller: AbortController; promise: Promise<unknown> }>
>();
const managedCliInstalls = new Set<ManagedCliKind>();
const managedCliInstallDownloads = new Map<ManagedCliKind, RunDownload>();

function managedCliInstallDownload(kind: ManagedCliKind): RunDownload {
  let run = managedCliInstallDownloads.get(kind);
  if (!run) {
    run = createDownloader();
    managedCliInstallDownloads.set(kind, run);
  }
  return run;
}

function trackManagedCliOp<T>(
  kind: ManagedCliKind,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  let set = activeManagedCliOps.get(kind);
  if (!set) {
    set = new Set();
    activeManagedCliOps.set(kind, set);
  }
  let entry!: { controller: AbortController; promise: Promise<unknown> };
  const promise = Promise.resolve()
    .then(() => run(signal))
    .finally(() => {
      const current = activeManagedCliOps.get(kind);
      current?.delete(entry);
      if (current && current.size === 0) activeManagedCliOps.delete(kind);
    });
  entry = { controller, promise };
  set.add(entry);
  return promise;
}

export async function abortManagedCliOperations(kind: ManagedCliKind): Promise<void> {
  while (true) {
    const active = activeManagedCliOps.get(kind);
    if (!active || active.size === 0) break;
    const entries = [...active];
    for (const entry of entries) {
      entry.controller.abort(new Error('Managed CLI uninstalled'));
    }
    await Promise.allSettled(entries.map((entry) => entry.promise));
  }
}

function resolveManagedCliCleanupRoots(): {
  userDataDir: string;
  verifiedRoots: string[];
  unverifiedCustomRoots: string[];
} {
  const userDataDir = path.resolve(app.getPath('userData'));
  const verifiedRoots = [userDataDir];
  const unverifiedCustomRoots: string[] = [];
  const seenCustomRoots = new Set<string>([userDataDir]);

  for (const rawCustomRoot of [activeEngineRoot(), configuredEngineRoot()]) {
    if (!rawCustomRoot) continue;
    const resolved = path.resolve(rawCustomRoot);
    if (seenCustomRoots.has(resolved)) continue;
    seenCustomRoots.add(resolved);
    if (isOwnedCustomEngineRoot(resolved)) {
      verifiedRoots.push(resolved);
    } else {
      unverifiedCustomRoots.push(resolved);
    }
  }

  return { userDataDir, verifiedRoots, unverifiedCustomRoots };
}

export function hasResidualManagedCliFiles(kind: ManagedCliKind): boolean {
  const { userDataDir, verifiedRoots, unverifiedCustomRoots } = resolveManagedCliCleanupRoots();
  if (unverifiedCustomRoots.length > 0) return true;
  return hasManagedCliFilesOnDisk(kind, verifiedRoots, [userDataDir]);
}

export async function uninstallManagedCli(
  kind: ManagedCliKind,
): Promise<{
  removedPaths: string[];
  failedPaths: string[];
  failures: ManagedCliCleanupFailure[];
}> {
  setManagedCliDisabled(kind, true);
  await abortManagedCliOperations(kind);
  if (process.platform === 'win32') {
    await windowsSource(kind, 'reset', true).catch(() => undefined);
  }
  const { userDataDir, verifiedRoots, unverifiedCustomRoots } = resolveManagedCliCleanupRoots();
  const result = await removeManagedCliFiles({
    kind,
    roots: verifiedRoots,
    legacyRoots: [userDataDir],
  });
  if (unverifiedCustomRoots.length === 0) return result;

  const ownershipFailures: ManagedCliCleanupFailure[] = unverifiedCustomRoots.map((root) => ({
    path: root,
    targetKind: 'custom-root',
    stage: 'ownership',
    code: 'UNVERIFIED_ROOT',
  }));
  return {
    removedPaths: result.removedPaths,
    failedPaths: [...result.failedPaths, ...unverifiedCustomRoots],
    failures: [...result.failures, ...ownershipFailures],
  };
}

export async function installManagedCli(
  kind: ManagedCliKind,
  signal?: AbortSignal,
): Promise<PrepareResult> {
  if (isManagedCliEnvDisabled(kind)) {
    return { ready: false, error: 'engine_disabled_by_env', downloaded: false };
  }
  if (managedCliInstalls.has(kind)) return { ready: false, error: 'install_busy', downloaded: false };
  const wasDisabled = readStoredDisabledEngines().has(kind);
  setManagedCliDisabled(kind, false);
  managedCliInstalls.add(kind);
  const earlier = [...(activeManagedCliOps.get(kind) ?? [])];
  let ready = false;
  try {
    const result = await trackManagedCliOp(kind, signal, async (installSignal) => {
      for (const entry of earlier) entry.controller.abort(new Error('Managed CLI reinstall started'));
      await Promise.allSettled(earlier.map((entry) => entry.promise));
      return prepareInternal(kind, {
        signal: installSignal,
        broadcastProgress: false,
        broadcastFailure: false,
        download: managedCliInstallDownload(kind),
      }, signal);
    });
    ready = result.ready;
    return result;
  } finally {
    managedCliInstalls.delete(kind);
    if (!ready && wasDisabled) setManagedCliDisabled(kind, true);
  }
}

export function resolveCodexCatalogBinary() {
  if (isManagedCliDisabled('codex')) return undefined;
  const local = localEngine('codex');
  if (local !== undefined) return local ?? undefined;
  return getReadyBinaryPath('codex') ?? getCachedBinaryStatus('codex').binaryPath;
}

export function getReadyBinaryPath(kind: AgentBinaryKind): string | undefined {
  if (isManagedCliDisabled(kind)) {
    lastReadyPath.delete(kind);
    return undefined;
  }
  const local = localEngine(kind);
  if (local !== undefined) return local?.binary;
  const ready = lastReadyPath.get(kind);
  if (kind !== 'pi' && ready?.identity && ready.identity !== customBinaryIdentity(kind, ready.binary)) {
    lastReadyPath.delete(kind);
    log.warn('Managed engine directory or binary changed');
    return undefined;
  }
  return ready?.binary;
}

export async function prefetch(
  kind: AgentBinaryKind,
  opts: { manifest?: Manifest; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (isManagedCliDisabled(kind)) return false;
  if (localEngine(kind) !== undefined) return false;
  if (!app.isPackaged) return false;
  if (kind === 'pi' && getPiKernelManager().hasSelection()) {
    await clearPreparedBinaryDownloads('pi').catch(() => undefined);
    return true;
  }
  if (!isManagedCliKind(kind)) {
    return getBase(kind).prefetch(opts);
  }
  return trackManagedCliOp(kind, opts.signal, (signal) => {
    if (isManagedCliDisabled(kind) || signal.aborted) return Promise.resolve(false);
    return getBase(kind).prefetch({ ...opts, signal });
  });
}

export async function hotUpdate(
  kind: 'claude-code' | 'codex',
  opts: { manifest?: Manifest; signal?: AbortSignal } = {},
): Promise<HotUpdateResult> {
  return trackManagedCliOp(kind, opts.signal, async (signal) => {
    if (isManagedCliDisabled(kind) || signal.aborted) return { ready: false, applied: false, changed: false };
    if (localEngine(kind) !== undefined) return { ready: false, applied: false, changed: false };
    if (!app.isPackaged || !availableEngineRoot(kind)) return { ready: false, applied: false, changed: false };
    const manifest = opts.manifest ?? getCachedManifest();
    if (!manifest) return { ready: false, applied: false, changed: false };
    const cfg = CONFIG[kind];
    const asset = getVendorAsset(manifest, cfg.manifestField);
    if (!asset) {
      await clearPreparedBinaryDownloads(cfg.vendorKey).catch(() => undefined);
      return { ready: false, applied: false, changed: false };
    }
    const assetPlatform = asset.file.match(/\/(linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64|win32-arm64)\//)?.[1];
    if (assetPlatform && assetPlatform !== getPlatformKey()) {
      return { ready: false, applied: false, changed: false };
    }
    const targetVersion = normalizeBinaryVersion(asset.version);
    if (!targetVersion) return { ready: false, applied: false, changed: false };

    const previousPath = getReadyBinaryPath(kind);
    const previousVersion = previousPath
      ? await probeBinaryVersion(previousPath, signal).catch(() => null)
      : null;
    if (isManagedCliDisabled(kind) || signal.aborted) return { ready: false, applied: false, changed: false };
    if (previousPath && !previousVersion) {
      return {
        ready: hasPreparedBinaryDownload(cfg.vendorKey, asset),
        applied: false,
        changed: false,
      };
    }
    if (previousPath && previousVersion && isBinaryVersionNotOlder(previousVersion, targetVersion)) {
      await clearPreparedBinaryDownloads(cfg.vendorKey).catch(() => undefined);
      return { ready: true, applied: true, changed: false, path: previousPath, version: previousVersion };
    }

    const base = getBase(kind);
    const prefetched = await base.prefetch({ manifest, signal });
    if (!prefetched || isManagedCliDisabled(kind) || signal.aborted) {
      return { ready: false, applied: false, changed: false };
    }

    const prepared = await base.prepare({
      manifest,
      checkForUpdates: true,
      allowDownload: false,
      preserveExistingVersions: true,
      verifyBinary: async (binaryPath, verifySignal) => {
        const version = await probeBinaryVersion(binaryPath, verifySignal).catch(() => null);
        if (!version) return false;
        if (!isBinaryVersionNotOlder(version, targetVersion)) return false;
        if (previousVersion && !isBinaryVersionNotOlder(version, previousVersion)) return false;
        return true;
      },
      signal,
    });
    if (isManagedCliDisabled(kind) || signal.aborted) return { ready: false, applied: false, changed: false };
    const candidatePath = prepared.ready ? prepared.binaryPath : '';
    const installedVersion = candidatePath
      ? await probeBinaryVersion(candidatePath, signal).catch(() => null)
      : null;
    if (isManagedCliDisabled(kind) || signal.aborted) return { ready: false, applied: false, changed: false };
    if (
      !candidatePath
      || !installedVersion
      || !isBinaryVersionNotOlder(installedVersion, targetVersion)
      || (previousVersion && !isBinaryVersionNotOlder(installedVersion, previousVersion))
    ) {
      return {
        ready: hasPreparedBinaryDownload(cfg.vendorKey, asset),
        applied: false,
        changed: false,
      };
    }

    const currentReadyPath = getReadyBinaryPath(kind);
    if (currentReadyPath && currentReadyPath !== previousPath) {
      const currentVersion = await probeBinaryVersion(currentReadyPath, signal).catch(() => null);
      if (isManagedCliDisabled(kind) || signal.aborted) {
        return { ready: false, applied: false, changed: false };
      }
      if (!currentVersion) {
        return {
          ready: hasPreparedBinaryDownload(cfg.vendorKey, asset),
          applied: false,
          changed: false,
        };
      }
      if (isBinaryVersionNotOlder(currentVersion, installedVersion)) {
        return {
          ready: true,
          applied: true,
          changed: false,
          path: currentReadyPath,
          version: currentVersion,
        };
      }
    }

    const changed = candidatePath !== currentReadyPath;
    if (!rememberReadyPath(kind, candidatePath).ready) {
      return { ready: false, applied: false, changed: false };
    }
    if (changed) {
      hotUpdatedKinds.add(kind);
      notifyReadyBinaryChanged({
        kind,
        previousPath: currentReadyPath,
        binaryPath: candidatePath,
        version: installedVersion,
      });
    }
    return {
      ready: true,
      applied: true,
      changed,
      path: candidatePath,
      version: installedVersion,
    };
  });
}

function resolveManagedVersionDir(
  kind: 'claude-code' | 'codex',
  binaryPath: string,
  root = engineRoot(kind),
): { installRoot: string; versionDir: string } | null {
  const cfg = CONFIG[kind];
  const installRoot = path.resolve(root, cfg.installSubdir);
  const resolvedBinary = path.resolve(binaryPath);
  const relative = path.relative(installRoot, resolvedBinary);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const versionDir = relative.split(path.sep)[0];
  if (!versionDir) return null;
  if (path.resolve(installRoot, versionDir, cfg.binaryName) !== resolvedBinary) return null;
  return { installRoot, versionDir };
}

export async function cleanupObsoleteVersions(
  kind: 'claude-code' | 'codex',
  activeBinaryPath: string,
): Promise<void> {
  if (isManagedCliDisabled(kind)) return;
  if (localEngine(kind) !== undefined) return;
  if (!app.isPackaged || !activeBinaryPath || hotUpdatedKinds.has(kind)) return;
  const managed = resolveManagedVersionDir(kind, activeBinaryPath);
  if (!managed) return;
  await getBase(kind).cleanup(managed.versionDir);
}

export function isVettedAgentBinaryPath(kind: AgentBinaryKind, candidate: string): boolean {
  if (!candidate) return false;
  const status = getCachedBinaryStatus(kind);
  return status.binaryReady === true && status.binaryPath === candidate;
}

export function broadcastBinaryDownloadProgress(data: BinaryDownloadProgressPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('binary-download-progress', data);
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function availableEngineRoot(kind: AgentBinaryKind): string | undefined {
  try {
    return engineRoot(kind);
  } catch {
    lastReadyPath.delete(kind);
    log.warn('Managed engine directory unavailable');
    return undefined;
  }
}

export function getCachedBinaryStatus(kind: AgentBinaryKind): CachedBinaryStatus {
  if (isManagedCliDisabled(kind)) {
    lastReadyPath.delete(kind);
    return { binaryReady: false };
  }
  const local = localEngine(kind);
  if (local !== undefined) return local ? { binaryReady: true, binaryPath: local.binary } : { binaryReady: false };
  const cfg = CONFIG[kind];
  const root = availableEngineRoot(kind);
  if (!root) return { binaryReady: false };
  const cachedReadyPath = getReadyBinaryPath(kind);
  const devPath = app.isPackaged
    ? null
    : findDevBinary({
        vendorBinDir: cfg.devBinDir,
        binaryName: cfg.devBinaryName ?? cfg.binaryName,
      });
  const status = readCachedBinaryStatus({
    kind,
    isPackaged: app.isPackaged,
    userDataDir: root,
    devCandidates: devPath ? [devPath] : [],
    cachedPath: cachedReadyPath,
    extraCandidate: kind === 'pi'
      ? undefined
      : () => findCachedLinuxRuntimeFallbackBinary(kind),
  });
  if (!status.binaryReady && cachedReadyPath) lastReadyPath.delete(kind);
  return status;
}

export async function prepare(
  kind: AgentBinaryKind,
  opts: PrepareOpts = {},
): Promise<PrepareResult> {
  if (isManagedCliDisabled(kind)) {
    lastReadyPath.delete(kind);
    return { ready: false, error: 'engine_disabled', downloaded: false };
  }
  if (!isManagedCliKind(kind)) {
    return prepareInternal(kind, opts);
  }
  if (managedCliInstalls.has(kind)) return { ready: false, error: 'install_busy', downloaded: false };
  return trackManagedCliOp(kind, opts.signal, (signal) => {
    if (isManagedCliDisabled(kind) || signal.aborted) {
      lastReadyPath.delete(kind);
      return Promise.resolve({ ready: false, error: 'engine_disabled', downloaded: false });
    }
    return prepareInternal(kind, { ...opts, signal }, opts.signal);
  });
}

async function prepareInternal(
  kind: AgentBinaryKind,
  opts: PrepareOpts = {},
  budgetSignal: AbortSignal | undefined = opts.signal,
): Promise<PrepareResult> {
  if (isManagedCliDisabled(kind)) {
    lastReadyPath.delete(kind);
    return { ready: false, error: 'engine_disabled', downloaded: false };
  }
  const local = localEngine(kind);
  if (local !== undefined) return local
    ? { ready: true, path: local.binary, downloaded: false }
    : { ready: false, error: 'local_engine_unavailable', downloaded: false };
  const cfg = CONFIG[kind];
  const { step, totalSteps, broadcastProgress = true, broadcastFailure = true } = opts;

  if (kind === 'pi') {
    try {
      const manager = getPiKernelManager();
      if (manager.hasSelection()) {
        if (!opts.localOnly && app.isPackaged && !await fetchManifest(undefined, opts.signal).catch(() => null)) {
          lastReadyPath.delete('pi');
          return { ready: false, error: 'manifest_failed', downloaded: false };
        }
        const selected = await manager.selectedBinary(opts.signal);
        if (selected) {
          rememberReadyPath('pi', selected);
          return { ready: true, path: selected, downloaded: false };
        }
      }
    } catch {
      lastReadyPath.delete('pi');
      return { ready: false, error: 'pi_selection_invalid', downloaded: false };
    }
  }

  if (!app.isPackaged) {
    const devPath = findDevBinary({
      vendorBinDir: cfg.devBinDir,
      binaryName: cfg.devBinaryName ?? cfg.binaryName,
    });
    if (devPath) {
      console.log(`[agent-binaries/${kind}] dev fallback hit: ${devPath}`);
      console.warn(`[agent-binaries/${kind}] dev fallback: SHA256 check SKIPPED — for development only`);
      return rememberReadyPath(kind, devPath, false);
    }
    return { ready: false, error: `${kind} dev binary not found for ${getPlatformKey()}`, downloaded: false };
  }

  if (opts.localOnly) {
    const local = await getBase(kind).prepare({ localOnly: true, signal: opts.signal });
    if (local.error === 'engine_directory_unavailable') {
      lastReadyPath.delete(kind);
      return { ready: false, error: local.error, downloaded: false };
    }
    let localPath = local.ready ? local.binaryPath : null;
    if (process.platform === 'linux' && kind !== 'pi') {
      const fallback = await findUsableLinuxRuntimeFallbackBinary(kind, opts.signal);
      if (fallback && fallback !== localPath) {
        const fallbackVersion = await probeBinaryVersion(fallback, opts.signal);
        const managedVersion = localPath && await probeBinaryVersion(localPath, opts.signal);
        if (!managedVersion || !fallbackVersion || isBinaryVersionNotOlder(fallbackVersion, managedVersion)) {
          localPath = fallback;
        }
      }
    }
    if (localPath) {
      return rememberReadyPath(kind, localPath, false);
    }
    return { ready: false, error: local.error ?? 'runtime_not_installed', downloaded: false };
  }

  if (kind !== 'pi' && !availableEngineRoot(kind)) {
    return { ready: false, error: 'engine_directory_unavailable', downloaded: false };
  }
  opts = { ...opts, checkForUpdates: resolveUpdateCheck(kind, opts.checkForUpdates) };

  if (process.platform === 'linux' && app.isPackaged && kind !== 'pi') {
    if (opts.checkForUpdates === false && !getCachedManifest()) await probeManifestForPeek();
    if (budgetSignal && !linuxRoundStartBySignal.has(budgetSignal)) {
      linuxRoundStartBySignal.set(budgetSignal, lastPeekProbeStartMs > 0 ? lastPeekProbeStartMs : Date.now());
    }
    lastPeekProbeStartMs = 0;
    resetPeekManifestProbe();
    if (getCachedManifest()) skipCdnUntilNextProbeSuccess = false;
    const cdnSkipped = skipCdnUntilNextProbeSuccess;
    let usableLocalFallbackPath: string | undefined;
    if (opts.checkForUpdates === false) {
      const hasLocalCdnRuntime = getCachedManifest() && !await getBase(kind).peekNeedsDownload(opts);
      if (!hasLocalCdnRuntime) {
        const localPath = await findUsableLinuxRuntimeFallbackBinary(kind, opts.signal);
        if (localPath) {
          const manifest = getCachedManifest();
          const asset = manifest && getVendorAsset(manifest, cfg.manifestField);
          let usePreparedDownload = false;
          if (asset && hasPreparedBinaryDownload(cfg.vendorKey, asset)) {
            const localVersion = await probeBinaryVersion(localPath, opts.signal);
            const targetVersion = normalizeBinaryVersion(asset.version);
            usePreparedDownload = Boolean(localVersion && targetVersion
              && !isBinaryVersionNotOlder(localVersion, targetVersion));
          }
          if (!usePreparedDownload) {
            return rememberReadyPath(kind, localPath, false);
          }
          usableLocalFallbackPath = localPath;
          opts = { ...opts, allowDownload: false };
        }
      }
    }
    let cdnResult: PrepareResult = { ready: false, error: 'cdn_skipped_probe_failed', downloaded: false };
    if (!cdnSkipped) {
      try {
        cdnResult = await prepareViaCdn(kind, opts, {
          broadcastProgress,
          broadcastFailure: false,
          linuxCdnBudget: true,
          budgetSignal,
        });
      } catch (err) {
        log.warn(`CDN chain failed, falling back to linux runtime fallback: ${String((err as Error)?.message ?? err)}`);
        cdnResult = { ready: false, error: 'cdn_chain_error', downloaded: false };
      }
    }
    if (cdnResult.ready || (cdnResult.error === 'engine_directory_unavailable' && usesCustomEngineRoot())) return cdnResult;
    if (usableLocalFallbackPath) {
      return rememberReadyPath(kind, usableLocalFallbackPath, false);
    }

    if (broadcastProgress) {
      broadcastBinaryDownloadProgress({
        progress: 0,
        step,
        totalSteps,
        vendor: cfg.vendorTag,
      });
    }
    try {
      const reporter = broadcastProgress
        ? createDownloadProgressReporter({
            initialPhase: 'downloading',
            emit: (download) => {
              broadcastBinaryDownloadProgress({
                progress: download.percent ?? 0,
                speed: download.speedBps > 0 ? `${formatBytes(download.speedBps)}/s` : undefined,
                downloaded: download.loaded > 0 ? formatBytes(download.loaded) : undefined,
                total: download.total && download.total > 0 ? formatBytes(download.total) : undefined,
                step,
                totalSteps,
                vendor: cfg.vendorTag,
                download,
              });
            },
          })
        : null;
      const fallback = await prepareLinuxRuntimeFallback(kind, {
        signal: opts.signal,
        download: opts.download,
        ...(reporter?.callbacks ?? {}),
      });
      if (fallback.ready) {
        await getBase(kind).discardPartialDownloads().catch(warnPartialDownloadKept);
        if (broadcastProgress && fallback.installed) {
          broadcastBinaryDownloadProgress({
            progress: 100,
            step,
            totalSteps,
            vendor: cfg.vendorTag,
          });
        }
        return rememberReadyPath(kind, fallback.binaryPath, fallback.installed);
      }
      return { ready: false, error: fallback.error ?? 'unknown', downloaded: false };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (broadcastProgress && broadcastFailure) {
        broadcastBinaryDownloadProgress({
          progress: 0,
          failed: true,
          error: message,
          step,
          totalSteps,
          vendor: cfg.vendorTag,
        });
      }
      return { ready: false, error: message, downloaded: false };
    }
  }

  return prepareViaCdn(kind, opts, { broadcastProgress, broadcastFailure, linuxCdnBudget: false });
}

async function prepareViaCdn(
  kind: AgentBinaryKind,
  opts: PrepareOpts,
  {
    broadcastProgress,
    broadcastFailure,
    linuxCdnBudget,
    budgetSignal = opts.signal,
  }: {
    broadcastProgress: boolean;
    broadcastFailure: boolean;
    linuxCdnBudget: boolean;
    budgetSignal?: AbortSignal;
  },
): Promise<PrepareResult> {
  const cfg = CONFIG[kind];
  const { step, totalSteps } = opts;
  const base = getBase(kind);

  if (!broadcastProgress) {
    const result = await base.prepare({ signal: opts.signal, checkForUpdates: opts.checkForUpdates, allowDownload: opts.allowDownload, download: opts.download });
    if (result.ready) {
      return rememberReadyPath(kind, result.binaryPath);
    }
    return { ready: false, error: result.error ?? 'unknown' };
  }

  let lastReceived = 0;
  let lastTotal = 0;
  let lastSpeed: string | undefined;
  let lastDownload: DownloadProgress | undefined;
  let lastBarProgress = 0;
  let didDownload = false;

  if (linuxCdnBudget && linuxCdnBudgetForSignal(budgetSignal) <= 0) {
    return { ready: false, error: 'cdn_budget_exhausted', downloaded: false };
  }
  const cdnBudget = linuxCdnBudget ? new AbortController() : null;
  let budgetTimer: ReturnType<typeof setTimeout> | null = null;
  const startCdnBudget = (): void => {
    if (!cdnBudget || budgetTimer) return;
    const budgetMs = linuxCdnBudgetForSignal(budgetSignal);
    if (budgetMs <= 0) {
      cdnBudget.abort();
      return;
    }
    budgetTimer = setTimeout(() => cdnBudget.abort(), budgetMs);
  };
  const effectiveSignal = cdnBudget
    ? opts.signal
      ? AbortSignal.any([opts.signal, cdnBudget.signal])
      : cdnBudget.signal
    : opts.signal;

  const normalizer = new ProgressNormalizer({
    onIpc: (progress) => {
      lastBarProgress = progress;
      broadcastBinaryDownloadProgress({
        progress,
        speed: lastSpeed,
        downloaded: lastReceived > 0 ? formatBytes(lastReceived) : undefined,
        total: lastTotal > 0 ? formatBytes(lastTotal) : undefined,
        step,
        totalSteps,
        vendor: cfg.vendorTag,
        download: lastDownload,
      });
    },
  });

  try {
    const result = await base.prepare({
      signal: effectiveSignal,
      checkForUpdates: opts.checkForUpdates,
      allowDownload: opts.allowDownload,
      download: opts.download,
      onProgress: (p: VendorRuntimeState) => {
        if (p.status === 'downloading') {
          didDownload = true;
          startCdnBudget();
        }
        const phaseChanged = p.download !== undefined && p.download.phase !== lastDownload?.phase;
        if (p.download) lastDownload = p.download;
        if (phaseChanged && p.download) {
          broadcastBinaryDownloadProgress({
            progress: lastBarProgress,
            speed: p.download.phase === 'downloading' ? lastSpeed : undefined,
            downloaded: lastReceived > 0 ? formatBytes(lastReceived) : undefined,
            total: lastTotal > 0 ? formatBytes(lastTotal) : undefined,
            step,
            totalSteps,
            vendor: cfg.vendorTag,
            download: p.download,
          });
        }
        if (p.downloadProgress) {
          lastReceived = p.downloadProgress.received;
          lastTotal = p.downloadProgress.total;
          lastSpeed = p.downloadProgress.speedBps > 0
            ? `${formatBytes(p.downloadProgress.speedBps)}/s`
            : undefined;
          normalizer.handle({
            loaded: lastReceived,
            total: lastTotal > 0 ? lastTotal : null,
            percent: lastTotal > 0 ? (lastReceived / lastTotal) * 100 : null,
            speedBps: p.downloadProgress.speedBps,
          });
        }
        if (p.status === 'downloading' && lastReceived === 0) {
          broadcastBinaryDownloadProgress({
            progress: 0,
            total: lastTotal > 0 ? formatBytes(lastTotal) : undefined,
            step,
            totalSteps,
            vendor: cfg.vendorTag,
          });
        }
      },
    });

    if (result.ready) {
      if (didDownload) {
        normalizer.flush();
        broadcastBinaryDownloadProgress({
          progress: 100,
          downloaded: lastReceived > 0 ? formatBytes(lastReceived) : undefined,
          total: lastTotal > 0 ? formatBytes(lastTotal) : undefined,
          step,
          totalSteps,
          vendor: cfg.vendorTag,
          ...(lastDownload
            ? {
                download: {
                  ...lastDownload,
                  phase: 'completed' as const,
                  loaded: lastDownload.total ?? lastDownload.loaded,
                  percent: 100,
                  speedBps: 0,
                  etaSeconds: null,
                  retryReason: undefined,
                },
              }
            : {}),
        });
      }
      return rememberReadyPath(kind, result.binaryPath, didDownload);
    }

    if (broadcastFailure) {
      broadcastBinaryDownloadProgress({
        progress: normalizer.getCurrent(),
        failed: true,
        error: result.error ?? 'unknown',
        step,
        totalSteps,
        vendor: cfg.vendorTag,
      });
    }
    return { ready: false, error: result.error ?? 'unknown', downloaded: didDownload };
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }
}

export async function peekNeedsDownload(
  kind: AgentBinaryKind,
  opts: Pick<PrepareOpts, 'checkForUpdates'> = {},
): Promise<boolean> {
  if (isManagedCliDisabled(kind)) return false;
  if (localEngine(kind) !== undefined) return false;
  if (!app.isPackaged) return false;
  if (kind !== 'pi' && !availableEngineRoot(kind)) return false;
  opts = { ...opts, checkForUpdates: resolveUpdateCheck(kind, opts.checkForUpdates) };
  if (process.platform === 'linux' && kind !== 'pi') {
    let manifest = getCachedManifest();
    if (manifest) {
      skipCdnUntilNextProbeSuccess = false;
    } else {
      manifest = await probeManifestForPeek();
    }
    if (manifest && getVendorAsset(manifest, CONFIG[kind].manifestField)) {
      const needsDownload = await getBase(kind).peekNeedsDownload(opts);
      if (!needsDownload || opts.checkForUpdates) return needsDownload;
    }
    if (opts.checkForUpdates === false) return await findUsableLinuxRuntimeFallbackBinary(kind) === null;
    return findCachedLinuxRuntimeFallbackBinary(kind) === null;
  }
  return getBase(kind).peekNeedsDownload(opts);
}

export async function getInstallState(kind: AgentBinaryKind): Promise<VendorRuntimeState> {
  return getBase(kind).getState();
}

export function broadcastResetForStep(
  kind: AgentBinaryKind,
  step: 1 | 2 | 3,
  totalSteps: 2 | 3,
): void {
  broadcastBinaryDownloadProgress({
    progress: 0,
    step,
    totalSteps,
    reset: true,
    vendor: CONFIG[kind].vendorTag,
  });
}

export function getBaseProvisioner(kind: AgentBinaryKind): BinaryProvisioner {
  return getBase(kind);
}

export type {
  BinaryProvisioner,
  BinaryDownloadProgressPayload,
  CachedBinaryStatus,
  HotUpdateResult,
  PrepareOpts,
  PrepareResult,
  ReadyBinaryChangeEvent,
};
