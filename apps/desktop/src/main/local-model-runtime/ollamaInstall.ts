import { createReadStream, existsSync, constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';

import {
  download as downloadFile,
  cleanup as cleanupDownload,
  createDownloadProgressReporter,
  type DownloadOptions,
} from '../downloader/index.js';
import { replaceFile } from '../utils/replaceFile.js';

import {
  downloadPhaseOfInstall,
  type LocalRuntimeInstallPhase,
  type LocalRuntimeInstallProgress,
} from '../../shared/localModelRuntime.js';
import {
  isAllowedOllamaDownloadUrl,
  OLLAMA_GITHUB_API_LATEST,
  pickOfficialSidecarAsset,
  type OfficialOllamaAsset,
} from './ollamaRelease.js';
import { findOllamaBinary, ollamaRuntimeRoot, sidecarManifestPath } from './ollamaSidecar.js';

const TAR_BIN_DARWIN = '/usr/bin/tar';
const LINUX_TAR_CANDIDATES = ['/usr/bin/tar', '/bin/tar'] as const;
const EXTRACT_TIMEOUT_MS = 60_000;
const WINDOWS_EXTRACT_TIMEOUT_MS = 15 * 60_000;
const LINUX_EXTRACT_TIMEOUT_MS = 15 * 60_000;
const MAX_TAR_STDERR_BYTES = 2048;

export function windowsTarBin(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  return `${root}\\System32\\tar.exe`;
}

export async function resolveLinuxTarBin(): Promise<string> {
  for (const candidate of LINUX_TAR_CANDIDATES) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      /* try next candidate */
    }
  }
  // Never fall back to a PATH lookup: extraction must not run whatever "tar"
  // an untrusted PATH entry provides (macOS uses a fixed path too).
  throw new Error('system tar not found');
}

export interface SidecarManifest {
  version: string;
  binary: string;
  sha256: string;
}

export async function readSidecarManifest(userDataDir: string): Promise<SidecarManifest | null> {
  try {
    const raw = JSON.parse(
      await readFile(sidecarManifestPath(userDataDir), 'utf8'),
    ) as SidecarManifest;
    if (
      typeof raw.version !== 'string' ||
      typeof raw.binary !== 'string' ||
      typeof raw.sha256 !== 'string'
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export async function resolveOfficialSidecarAsset(
  fetchImpl: typeof fetch = fetch,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
  signal?: AbortSignal,
): Promise<OfficialOllamaAsset> {
  if (signal?.aborted) throw new Error('aborted');
  const response = await fetchImpl(OLLAMA_GITHUB_API_LATEST, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Cindy-Desktop',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal,
  });
  if (!response.ok) {
    throw new Error(`ollama release lookup failed (${response.status})`);
  }
  const asset = pickOfficialSidecarAsset(await response.json(), platform, arch);
  if (!asset) throw new Error('official ollama sidecar asset missing');
  return asset;
}

export async function resolveOfficialDarwinAsset(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<OfficialOllamaAsset> {
  return resolveOfficialSidecarAsset(fetchImpl, 'darwin', process.arch, signal);
}

export async function downloadOfficialAsset(
  asset: OfficialOllamaAsset,
  destPath: string,
  opts: {
    signal?: AbortSignal;
    onProgress?: (completed: number, total: number, speedBps?: number) => void;
  } & Pick<DownloadOptions, 'onRetry' | 'onVerifying'> = {},
): Promise<void> {
  await downloadFile({
    url: asset.url,
    targetPath: destPath,
    sha256: asset.sha256,
    expectedSize: asset.sizeBytes,
    maxBytes: asset.sizeBytes,
    isUrlAllowed: isAllowedOllamaDownloadUrl,
    signal: opts.signal,
    onProgress: ({ loaded, total, speedBps }) =>
      opts.onProgress?.(loaded, total ?? asset.sizeBytes, speedBps),
    onRetry: opts.onRetry,
    onVerifying: opts.onVerifying,
  });
}

function runTar(
  tarBin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(tarBin, args, { timeout: timeoutMs }, (error) => {
      if (error) reject(error);
      else resolve();
    });
    const abort = () => {
      child.kill();
      reject(new Error('aborted'));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

async function extractZstdTarArchive(
  archivePath: string,
  destDir: string,
  tarBin: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('aborted');
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const child = spawn(tarBin, ['-xf', '-', '-C', destDir], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });

  let stderrText = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrText.length < MAX_TAR_STDERR_BYTES) {
      stderrText += chunk.toString('utf8', 0, MAX_TAR_STDERR_BYTES - stderrText.length);
    }
  });

  let childFailedEarly: Error | null = null;
  let pipelineFailed = false;

  const childDone = new Promise<void>((resolve, reject) => {
    child.once('error', (error) => {
      childFailedEarly = error;
      controller.abort();
      reject(error);
    });
    child.once('close', (code, termSignal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = stderrText.trim();
      const err = new Error(
        `tar extraction failed (${code ?? termSignal ?? 'unknown'})${detail ? `: ${detail}` : ''}`,
      );
      if (!pipelineFailed) {
        childFailedEarly = err;
        controller.abort();
      }
      reject(err);
    });
  });

  const killChild = () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  };
  controller.signal.addEventListener('abort', killChild, { once: true });

  const pipePromise = pipeline(
    createReadStream(archivePath),
    createZstdDecompress(),
    child.stdin,
    { signal: controller.signal },
  ).catch((error) => {
    pipelineFailed = true;
    killChild();
    throw error;
  });

  try {
    const [pipeResult, childResult] = await Promise.allSettled([pipePromise, childDone]);
    if (signal?.aborted) throw new Error('aborted');
    if (timedOut) throw new Error('ollama archive extraction timed out');
    if (childFailedEarly) throw childFailedEarly;
    if (pipeResult.status === 'rejected') throw pipeResult.reason;
    if (childResult.status === 'rejected') throw childResult.reason;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    controller.signal.removeEventListener('abort', killChild);
    killChild();
  }
}

export async function extractOfficialArchive(
  archivePath: string,
  destDir: string,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<string> {
  await rm(destDir, { recursive: true, force: true });
  await mkdir(destDir, { recursive: true });
  const isWindows = platform === 'win32';
  if (isWindows) {
    await runTar(
      windowsTarBin(),
      ['-xf', archivePath, '-C', destDir],
      WINDOWS_EXTRACT_TIMEOUT_MS,
      signal,
    );
  } else if (archivePath.endsWith('.tar.zst')) {
    const tarBin = platform === 'linux' ? await resolveLinuxTarBin() : TAR_BIN_DARWIN;
    await extractZstdTarArchive(archivePath, destDir, tarBin, LINUX_EXTRACT_TIMEOUT_MS, signal);
  } else if (platform === 'linux') {
    const tarBin = await resolveLinuxTarBin();
    await runTar(tarBin, ['-xzf', archivePath, '-C', destDir], LINUX_EXTRACT_TIMEOUT_MS, signal);
  } else {
    await runTar(TAR_BIN_DARWIN, ['-xzf', archivePath, '-C', destDir], EXTRACT_TIMEOUT_MS, signal);
  }
  if (signal?.aborted) throw new Error('aborted');
  const binary = findOllamaBinary(destDir);
  if (!binary) throw new Error('extracted ollama binary missing');
  if (!isWindows) await chmod(binary, 0o755);
  return binary;
}

export async function extractDarwinArchive(archivePath: string, destDir: string): Promise<string> {
  return extractOfficialArchive(archivePath, destDir, 'darwin');
}

export async function installOfficialSidecar(
  userDataDir: string,
  opts: {
    platform?: NodeJS.Platform;
    arch?: NodeJS.Architecture;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    onProgress?: (progress: LocalRuntimeInstallProgress) => void;
    download?: typeof downloadOfficialAsset;
    extract?: typeof extractOfficialArchive;
    resolve?: typeof resolveOfficialSidecarAsset;
    onBeforeSwap?: () => Promise<void>;
  } = {},
): Promise<{ version: string; binary: string; alreadyCurrent?: boolean }> {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const emit = (progress: LocalRuntimeInstallProgress) => opts.onProgress?.(progress);
  // Byte-level updates (retries, speed, time left) go out as the standard `download` shape.
  let installPhase: LocalRuntimeInstallPhase = 'resolving';
  let version: string | undefined = undefined; // set once the release is resolved
  const reporter = createDownloadProgressReporter({
    initialPhase: downloadPhaseOfInstall(installPhase),
    emit: (download) => {
      if (opts.signal?.aborted) return;
      if (download.phase === 'downloading' || download.phase === 'retrying') {
        installPhase = 'downloading';
      } else if (download.phase === 'verifying') {
        installPhase = 'verifying';
      }
      emit({
        phase: installPhase,
        ...(version ? { version } : {}),
        ...(download.total !== null ? { total: download.total, completed: download.loaded } : {}),
        ...(download.percent !== null ? { percent: Math.round(download.percent) } : {}),
        ...(download.speedBps > 0 ? { bytesPerSecond: download.speedBps } : {}),
        done: false,
        download,
      });
    },
  });
  const step = (phase: LocalRuntimeInstallPhase) => {
    installPhase = phase;
    reporter.setPhase(downloadPhaseOfInstall(phase));
  };
  emit({ phase: 'resolving', done: false, download: reporter.snapshot() });
  const resolve = opts.resolve ?? resolveOfficialSidecarAsset;
  const asset = await resolve(opts.fetchImpl, platform, arch, opts.signal);
  if (opts.signal?.aborted) throw new Error('aborted');
  version = asset.version;
  const root = ollamaRuntimeRoot(userDataDir);
  const existing = await readSidecarManifest(userDataDir);
  if (existing && existing.version === asset.version && existsSync(existing.binary)) {
    return { version: existing.version, binary: existing.binary, alreadyCurrent: true };
  }
  const previousDir = existing
    ? path.join(root, path.relative(root, existing.binary).split(path.sep)[0] ?? '')
    : undefined;
  const archivePath = path.join(root, 'downloads', asset.assetName);
  const destDir = path.join(root, `v${asset.version}`);
  const manifestPath = sidecarManifestPath(userDataDir);
  let published = false;
  try {
    installPhase = 'downloading';
    reporter.reset('downloading', asset.sizeBytes);
    const download = opts.download ?? downloadOfficialAsset;
    await download(asset, archivePath, {
      signal: opts.signal,
      onProgress: (completed, total, bytesPerSecond) =>
        reporter.setBytes(completed, total, bytesPerSecond ?? 0),
      onRetry: reporter.callbacks.onRetry,
      onVerifying: reporter.callbacks.onVerifying,
    });
    step('verifying');
    if (opts.signal?.aborted) throw new Error('aborted');
    step('extracting');
    const extract = opts.extract ?? extractOfficialArchive;
    const binary = await extract(archivePath, destDir, platform, opts.signal);
    if (opts.signal?.aborted) throw new Error('aborted');
    await opts.onBeforeSwap?.();
    if (opts.signal?.aborted) throw new Error('aborted');
    const manifest: SidecarManifest = {
      version: asset.version,
      binary,
      sha256: asset.sha256,
    };
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(`${manifestPath}.tmp`, `${JSON.stringify(manifest)}\n`, 'utf8');
    await replaceFile(`${manifestPath}.tmp`, manifestPath);
    published = true;
    await rm(archivePath, { force: true }).catch(() => {});
    if (
      previousDir &&
      previousDir !== root &&
      previousDir !== destDir &&
      previousDir.startsWith(`${root}${path.sep}`)
    ) {
      await rm(previousDir, { recursive: true, force: true }).catch(() => {});
    }
    return { version: asset.version, binary };
  } catch (error) {
    await cleanupDownload(archivePath);
    await rm(`${archivePath}.tmp`, { force: true }).catch(() => {});
    await rm(archivePath, { force: true }).catch(() => {});
    await rm(`${manifestPath}.tmp`, { force: true }).catch(() => {});
    if (!published) {
      await rm(destDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function installOfficialDarwinSidecar(
  userDataDir: string,
  opts: Parameters<typeof installOfficialSidecar>[1] = {},
): Promise<{ version: string; binary: string }> {
  return installOfficialSidecar(userDataDir, { ...opts, platform: 'darwin' });
}
