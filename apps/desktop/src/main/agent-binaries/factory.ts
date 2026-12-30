import { engineRoot } from './managed-root.js';
import path from 'node:path';
import fs from 'node:fs';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { extract as extractTar } from 'tar';

import {
  type BinaryProvisioner,
  type BinaryProvisionerConfig,
  type VendorRuntimeState,
} from './types.js';
import { findPreferredLocalBinary as findPreferredLocalBinaryIn } from './local-version-selection.js';
import { getVendorAsset, resolveVendorAssetUrl, type VendorAsset } from './manifest.js';
import {
  clearPreparedBinaryDownloads,
  copyPreparedBinaryDownload,
  hasPreparedBinaryDownload,
  prefetchBinaryDownload,
} from './download-cache.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { DownloadError, type ProgressEvent } from '../downloader/index.js';
import { createDownloadProgressReporter } from '../downloader/progressReporter.js';
import { decideResumeOffset } from '../downloader/resume.js';
import { discardPartialDownload, downloadDiscardingRejected, warnPartialDownloadKept } from './partial-download.js';
import {
  fetchManifest,
  getCachedManifest,
  getBaseUrl,
  getPlatformKey,
} from '../manifestService.js';

function getInstallRoot(installSubdir: string): string {
  const dir = path.join(engineRoot(installSubdir), installSubdir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getVersionDir(installSubdir: string, version: string): string {
  return path.join(getInstallRoot(installSubdir), version);
}

function getFinalBinPath(installSubdir: string, version: string, binaryName: string): string {
  return path.join(getVersionDir(installSubdir, version), binaryName);
}

function getVerifiedMarker(installSubdir: string, version: string): string {
  return path.join(getVersionDir(installSubdir, version), '.verified');
}

function findLatestVerifiedBinary(
  installSubdir: string,
  binaryName: string,
): { version: string; binaryPath: string } | null {
  try {
    const root = getInstallRoot(installSubdir);
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const verified: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        fs.accessSync(getVerifiedMarker(installSubdir, entry.name));
        verified.push(entry.name);
      } catch { }
    }
    if (verified.length === 0) return null;
    verified.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of verified) {
      const binPath = getFinalBinPath(installSubdir, v, binaryName);
      try {
        fs.accessSync(binPath, fs.constants.X_OK);
        return { version: v, binaryPath: binPath };
      } catch { }
    }
  } catch { }
  return null;
}

async function findPreferredLocalBinary(
  installSubdir: string,
  binaryName: string,
  manifestVersion: string | undefined,
  resolveVersion:
    ((binaryPath: string, signal?: AbortSignal) => Promise<string | null>) | undefined,
  signal?: AbortSignal,
): Promise<{ version: string; binaryPath: string } | null> {
  return findPreferredLocalBinaryIn(() => getInstallRoot(installSubdir), binaryName, manifestVersion, resolveVersion, signal);
}

function isInstalled(installSubdir: string, version: string, binaryName: string): boolean {
  try {
    fs.accessSync(getFinalBinPath(installSubdir, version, binaryName), fs.constants.X_OK);
    fs.accessSync(getVerifiedMarker(installSubdir, version));
    return true;
  } catch {
    return false;
  }
}

function cleanupOldVersions(installSubdir: string, keepVersion: string): void {
  try {
    const root = getInstallRoot(installSubdir);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== keepVersion) {
        try {
          fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
        } catch { }
      }
    }
  } catch { }
}

function removePartialDownloads(installSubdir: string, archiveName: string, keepVersion?: string): void {
  try {
    const root = getInstallRoot(installSubdir);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === keepVersion) continue;
      discardPartialDownload(engineRoot(installSubdir), path.join(root, entry.name, archiveName));
    }
  } catch (error) {
    warnPartialDownloadKept(error);
  }
}

async function decompressGz(srcGz: string, destBin: string): Promise<void> {
  const src = fs.createReadStream(srcGz);
  const dest = fs.createWriteStream(destBin);
  const gunzip = createGunzip();
  await pipeline(src, gunzip, dest);
}

async function extractTarGzDir(srcTarGz: string, destDir: string, binaryName: string): Promise<void> {
  await extractTar({ file: srcTarGz, cwd: destDir });
  const finalBin = path.join(destDir, binaryName);
  const isFileAt = (p: string): boolean => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  };
  if (!isFileAt(finalBin)) {
    const nestedName = binaryName.replace(/\.exe$/i, '');
    const nested = path.join(destDir, nestedName);
    if (fs.existsSync(nested) && fs.statSync(nested).isDirectory()) {
      const tmp = path.join(destDir, '.dist-extract-tmp');
      fs.renameSync(nested, tmp);
      for (const name of fs.readdirSync(tmp)) {
        fs.renameSync(path.join(tmp, name), path.join(destDir, name));
      }
      fs.rmdirSync(tmp);
    }
  }
  if (!isFileAt(finalBin)) {
    throw new Error(`dir-dist archive missing main executable: ${binaryName}`);
  }
}

export function createBinaryProvisioner(config: BinaryProvisionerConfig): BinaryProvisioner {
  let state: VendorRuntimeState = { status: 'not_installed' };
  let preparing: ReturnType<BinaryProvisioner['prepare']> | undefined;
  const localVersionCache = new Map<string, { mtimeMs: number; size: number; version: string }>();

  async function resolveLocalVersion(
    binaryPath: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!config.localVersionResolver) return null;
    let identity: { mtimeMs: number; size: number };
    try {
      const stat = fs.statSync(binaryPath);
      identity = { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
    const cached = localVersionCache.get(binaryPath);
    if (cached && cached.mtimeMs === identity.mtimeMs && cached.size === identity.size) {
      return cached.version;
    }
    let version: string | null = null;
    try {
      version = await config.localVersionResolver(binaryPath, signal);
    } catch {
    }
    if (version !== null) {
      localVersionCache.set(binaryPath, { ...identity, version });
    }
    return version;
  }

  function emit(patch: Partial<VendorRuntimeState>, onProgress?: (p: VendorRuntimeState) => void): void {
    state = { ...state, ...patch };
    onProgress?.({ ...state });
  }

  function deriveBinaryName(): string {
    return config.artifact.binaryName;
  }

  async function findUsableLocalBinary(signal?: AbortSignal) {
    return config.localVersionResolver
      ? findPreferredLocalBinary(
          config.installSubdir,
          deriveBinaryName(),
          undefined,
          resolveLocalVersion,
          signal,
        )
      : findLatestVerifiedBinary(config.installSubdir, deriveBinaryName());
  }

  function exclusivelyPrepare(
    opts: Parameters<BinaryProvisioner['prepare']>[0],
    install: () => ReturnType<BinaryProvisioner['prepare']>,
  ): ReturnType<BinaryProvisioner['prepare']> {
    if (preparing) return preparing;
    let root: string;
    try {
      root = getInstallRoot(config.installSubdir);
    } catch (error) {
      if (config.installSubdir === 'pi') throw error;
      const code = 'engine_directory_unavailable';
      emit({ status: 'failed', error: { code, message: code } }, opts?.onProgress);
      return Promise.resolve({ ready: false, binaryPath: '', error: code });
    }
    const task = withCrossProcessLock(
      path.join(root, 'install.lock'),
      { label: 'agent-binary-install', waitMs: 0 },
      async status => {
        if (status.held) return install();
        const local = config.optionalAsset ? null : await findUsableLocalBinary(opts?.signal);
        if (local) {
          emit({ status: 'ready', installedVersion: local.version, binaryPath: local.binaryPath }, opts?.onProgress);
          return { ready: true, binaryPath: local.binaryPath };
        }
        return { ready: false, binaryPath: '', error: 'install_busy' };
      },
      opts?.signal,
    );
    preparing = task;
    const clear = () => { if (preparing === task) preparing = undefined; };
    void task.then(clear, clear);
    return task;
  }

  return {
    async prefetch(opts) {
      try {
        const manifest = opts?.manifest ?? getCachedManifest();
        if (!manifest) return false;
        const asset = getVendorAsset(manifest, config.manifestField);
        if (!asset) {
          await clearPreparedBinaryDownloads(config.vendorKey);
          return false;
        }
        const assetPlatform = asset.file.match(/\/(linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64|win32-arm64)\//)?.[1];
        if (assetPlatform && assetPlatform !== getPlatformKey()) return false;
        const preferred = await findPreferredLocalBinary(
          config.installSubdir, deriveBinaryName(), asset.version,
          config.localVersionResolver ? resolveLocalVersion : undefined, opts?.signal,
        );
        if (preferred || (!config.localVersionResolver && isInstalled(config.installSubdir, asset.version, deriveBinaryName()))) {
          await clearPreparedBinaryDownloads(config.vendorKey);
          return true;
        }
        return await prefetchBinaryDownload(config.vendorKey, asset, opts?.signal);
      } catch {
        return false;
      }
    },

    async getState(): Promise<VendorRuntimeState> {
      return { ...state };
    },

    prepare: (opts) => exclusivelyPrepare(opts, async () => {
      const onProgress = opts?.onProgress;
      let failedInstallDirectory: string | undefined;
      let canResumeDownload: (() => boolean) | undefined;
      let preparedUpdateFallback: { version: string; binaryPath: string } | undefined;
      try {
        const binaryName = deriveBinaryName();
        if (opts?.localOnly) {
          const local = await findUsableLocalBinary(opts.signal);
          const cached = getCachedManifest();
          const asset = cached && getVendorAsset(cached, config.manifestField);
          if (!asset || !hasPreparedBinaryDownload(config.vendorKey, asset)) {
            if (!local) return { ready: false, binaryPath: '', error: 'runtime_not_installed' };
            emit({ status: 'ready', installedVersion: local.version, binaryPath: local.binaryPath }, onProgress);
            return { ready: true, binaryPath: local.binaryPath };
          }
          opts = { ...opts, allowDownload: false, checkForUpdates: false };
        }
        let manifest = opts?.manifest ?? getCachedManifest();
        if (!manifest) manifest = await fetchManifest(undefined, opts?.signal);
        
        if (!manifest) {
          const local = config.optionalAsset
            ? null
            : findLatestVerifiedBinary(config.installSubdir, binaryName);
          if (local) {
            emit({ status: 'ready', installedVersion: local.version, binaryPath: local.binaryPath }, onProgress);
            return { ready: true, binaryPath: local.binaryPath };
          }
          emit({
            status: 'failed',
            error: { code: 'manifest_failed', message: 'Failed to fetch manifest from CDN' },
          }, onProgress);
          return { ready: false, binaryPath: '', error: 'manifest_failed' };
        }

        const asset: VendorAsset | undefined = getVendorAsset(manifest, config.manifestField);
        if (!asset) {
          emit({
            status: 'failed',
            error: {
              code: 'asset_missing',
              message: `manifest field "${config.manifestField}" missing or malformed`,
            },
          }, onProgress);
          return { ready: false, binaryPath: '', error: 'asset_missing' };
        }
        const assetPlatform = asset.file.match(/\/(linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64|win32-arm64)\//)?.[1];
        if (assetPlatform && assetPlatform !== getPlatformKey()) {
          emit({
            status: 'failed',
            error: {
              code: 'asset_platform_mismatch',
              message: `manifest field "${config.manifestField}" points to non-${getPlatformKey()} asset`,
            },
          }, onProgress);
          return { ready: false, binaryPath: '', error: 'asset_platform_mismatch' };
        }
        emit({ availableVersion: asset.version }, onProgress);

        const usableLocal = opts?.checkForUpdates === false ? await findUsableLocalBinary(opts.signal) : null;
        if (usableLocal && !hasPreparedBinaryDownload(config.vendorKey, asset)) {
          emit({ status: 'ready', installedVersion: usableLocal.version, binaryPath: usableLocal.binaryPath }, onProgress);
          return { ready: true, binaryPath: usableLocal.binaryPath };
        }
        if (usableLocal) preparedUpdateFallback = usableLocal;

        const preferredLocal = await findPreferredLocalBinary(
          config.installSubdir,
          binaryName,
          asset.version,
          config.localVersionResolver ? resolveLocalVersion : undefined,
          opts?.signal,
        );
        if (preferredLocal) {
          emit({
            status: 'ready',
            installedVersion: preferredLocal.version,
            binaryPath: preferredLocal.binaryPath,
          }, onProgress);
          return { ready: true, binaryPath: preferredLocal.binaryPath };
        }

        const finalBinPath = getFinalBinPath(config.installSubdir, asset.version, binaryName);
        if (
          !config.localVersionResolver &&
          isInstalled(config.installSubdir, asset.version, binaryName)
        ) {
          emit({
            status: 'ready',
            installedVersion: asset.version,
            binaryPath: finalBinPath,
          }, onProgress);
          return { ready: true, binaryPath: finalBinPath };
        }

        const versionDir = getVersionDir(config.installSubdir, asset.version);
        const alreadyVerified = fs.existsSync(getVerifiedMarker(config.installSubdir, asset.version));
        if (opts?.preserveExistingVersions && alreadyVerified) {
          throw new Error('existing_version_dir_protected');
        }
        if (!alreadyVerified) failedInstallDirectory = versionDir;
        fs.mkdirSync(versionDir, { recursive: true });

        const url = resolveVendorAssetUrl(getBaseUrl(), asset);
        const useGzMid = config.artifact.kind === 'gz' && asset.file.endsWith('.gz');
        const archiveName = config.artifact.kind === 'tar-gz-dir'
          ? `${binaryName}.dist.tar.gz`
          : useGzMid ? `${binaryName}.gz` : binaryName;
        const downloadDest = path.join(versionDir, archiveName);
        const sha256 = asset.sha256.toLowerCase();

        const prepared = await copyPreparedBinaryDownload(config.vendorKey, asset, downloadDest, opts?.signal);
        if (!prepared && usableLocal) {
          emit({ status: 'ready', installedVersion: usableLocal.version, binaryPath: usableLocal.binaryPath }, onProgress);
          if (failedInstallDirectory) fs.rmSync(failedInstallDirectory, { recursive: true, force: true });
          return { ready: true, binaryPath: usableLocal.binaryPath };
        }
        if (!prepared && opts?.allowDownload === false) throw new Error('prepared_download_unavailable');
        removePartialDownloads(config.installSubdir, archiveName, prepared ? undefined : asset.version);
        const reporter = createDownloadProgressReporter({
          initialPhase: 'downloading',
          total: asset.size,
          emit: (progress) => {
            if (progress.phase === 'retrying') emit({ download: progress }, onProgress);
            else if (progress.phase === 'verifying')
              emit({ status: 'verifying', download: progress }, onProgress);
          },
        });
        if (!prepared) canResumeDownload = () => decideResumeOffset(downloadDest, url, asset.size, sha256) !== null;
        if (!prepared) await downloadDiscardingRejected(engineRoot(config.installSubdir), {
          url,
          targetPath: downloadDest,
          sha256,
          expectedSize: asset.size,
          signal: opts?.signal,
          retry: config.optionalAsset ? { maxAttempts: 1 } : undefined,
          onProgress: (e: ProgressEvent) => {
            reporter.callbacks.onProgress(e);
            emit({
              status: 'downloading',
              downloadProgress: {
                received: e.loaded,
                total: e.total ?? asset.size,
                speedBps: e.speedBps,
              },
              download: reporter.snapshot(),
            }, onProgress);
          },
          onRetry: reporter.callbacks.onRetry,
          onVerifying: reporter.callbacks.onVerifying,
        }, opts?.download);

        canResumeDownload = undefined;

        emit({ status: 'extracting' }, onProgress);
        switch (config.artifact.kind) {
          case 'gz': {
            await decompressGz(downloadDest, finalBinPath);
            try { fs.unlinkSync(downloadDest); } catch { }
            break;
          }
          case 'tar-gz-dir': {
            await extractTarGzDir(downloadDest, versionDir, binaryName);
            try { fs.unlinkSync(downloadDest); } catch { }
            break;
          }
          case 'raw':
            throw new Error('NOT_IMPLEMENTED');
        }

        if (process.platform !== 'win32') {
          try { fs.chmodSync(finalBinPath, 0o755); } catch { }
        }
        if (opts?.verifyBinary) {
          const valid = await opts.verifyBinary(finalBinPath, opts.signal);
          if (!valid) {
            if (!opts.signal?.aborted) {
              await clearPreparedBinaryDownloads(config.vendorKey).catch(() => undefined);
            }
            throw new Error('extracted_binary_verification_failed');
          }
        }
        fs.writeFileSync(getVerifiedMarker(config.installSubdir, asset.version), '', 'utf-8');
        failedInstallDirectory = undefined;

        if (!opts?.preserveExistingVersions) {
          cleanupOldVersions(config.installSubdir, asset.version);
        }

        emit({
          status: 'ready',
          installedVersion: asset.version,
          binaryPath: finalBinPath,
          downloadProgress: undefined,
          download: undefined,
        }, onProgress);
        return { ready: true, binaryPath: finalBinPath };

      } catch (err) {
        if (failedInstallDirectory && !canResumeDownload?.()) {
          try { fs.rmSync(failedInstallDirectory, { recursive: true, force: true }); } catch { }
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message === 'NOT_IMPLEMENTED_BOSS_4' || message === 'NOT_IMPLEMENTED') {
          emit({
            status: 'failed',
            error: { code: message, message },
          }, opts?.onProgress);
          throw err;
        }
        const code = err instanceof DownloadError ? err.code : 'unknown';
        const localFallback = preparedUpdateFallback ?? (config.optionalAsset
          ? null
          : findLatestVerifiedBinary(config.installSubdir, config.artifact.binaryName));
        if (localFallback) {
          emit({
            status: 'ready',
            installedVersion: localFallback.version,
            binaryPath: localFallback.binaryPath,
          }, opts?.onProgress);
          return { ready: true, binaryPath: localFallback.binaryPath };
        }
        emit({
          status: 'failed',
          error: { code, message },
        }, opts?.onProgress);
        return { ready: false, binaryPath: '', error: code };
      }
    }),

    async peekNeedsDownload(opts): Promise<boolean> {
      try {
        let manifest = getCachedManifest();
        if (!manifest && config.optionalAsset) return true;
        if (!manifest) manifest = await fetchManifest();
        if (!manifest) return true;
        const asset = getVendorAsset(manifest, config.manifestField);
        if (!asset) return config.optionalAsset !== true;
        if (opts?.checkForUpdates === false) return await findUsableLocalBinary() === null;
        return !isInstalled(config.installSubdir, asset.version, deriveBinaryName());
      } catch {
        return true;
      }
    },

    async discardPartialDownloads(): Promise<void> {
      if (preparing) return;
      await withCrossProcessLock(
        path.join(getInstallRoot(config.installSubdir), 'install.lock'),
        { label: 'agent-binary-install', waitMs: 0 },
        async (status) => {
          if (!status.held || preparing) return;
          const extension = config.artifact.kind === 'tar-gz-dir' ? '.dist.tar.gz' : '.gz';
          removePartialDownloads(config.installSubdir, `${deriveBinaryName()}${extension}`);
        },
      );
    },

    async cleanup(keepVersion: string): Promise<void> {
      if (preparing) return;
      await withCrossProcessLock(
        path.join(getInstallRoot(config.installSubdir), 'install.lock'),
        { label: 'agent-binary-install', waitMs: 0 },
        async (status) => {
          if (!status.held || preparing) return;
          cleanupOldVersions(config.installSubdir, keepVersion);
        },
      );
    },
  };
}
