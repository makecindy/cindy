import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  cleanup as cleanupDownload,
  type createDownloader,
  DownloadError,
  type DownloadOptions,
  type ProgressEvent,
} from '../downloader/service.js';
import { createLogger } from '../logger.js';
import {
  allowedDownloadUrl,
  pickLlamaCppRelease,
  type DownloadAsset,
  type HfRepository,
  type LlamaCppAcceleration,
  type LlamaCppRelease,
} from './llamaCppAssetsCore.js';
export * from './llamaCppAssetsCore.js';
import { downloadFailure, resolveHfRepositoryCore } from './llamaCppDownloadsCore.js';
import { probeWindowsAcceleration } from './windowsGpuProbe.js';

const RELEASES = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10';
export async function resolveLlamaCppRelease(
  signal: AbortSignal,
  ports: LlamaCppDownloadPorts,
  host: { platform: NodeJS.Platform; arch: string } = {
    platform: process.platform,
    arch: process.arch,
  },
): Promise<LlamaCppRelease> {
  const probeController = new AbortController();
  const probeSignal = AbortSignal.any([signal, probeController.signal]);
  const probe =
    host.platform === 'win32' && host.arch === 'arm64'
      ? (ports.probeAcceleration ?? probeWindowsAcceleration)(probeSignal).catch(() => ({
          cuda: null,
          vulkan: false,
        }))
      : Promise.resolve<LlamaCppAcceleration | undefined>(undefined);
  try {
    const res = await ports.fetch(RELEASES, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      redirect: 'error',
      headers: { 'User-Agent': 'Cindy-Desktop', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error('RELEASE_UNAVAILABLE');
    const [data, acceleration] = await Promise.all([res.json(), probe]);
    return pickLlamaCppRelease(data, host.platform, host.arch, acceleration);
  } finally {
    probeController.abort();
  }
}

export class LlamaCppResumeReadError extends Error {
  constructor(cause: unknown) {
    super('DOWNLOAD_RESUME_READ_FAILED', { cause });
  }
}

export interface LlamaCppDownloadPorts {
  fetch: typeof fetch;
  transfer: ReturnType<typeof createDownloader>;
  probeAcceleration?: (signal: AbortSignal) => Promise<LlamaCppAcceleration>;
}
const log = createLogger('llamacpp-download');

export type LlamaCppTransferEvents = Pick<DownloadOptions, 'onRetry' | 'onVerifying' | 'retry'>;

export function isInterruptedDownload(error: unknown): boolean {
  const source = error instanceof DownloadError ? error : (error as Error | undefined)?.cause;
  return (
    source instanceof DownloadError && ['NETWORK', 'HTTP_5XX', 'TIMEOUT'].includes(source.code)
  );
}

export async function downloadLlamaCppAsset(
  asset: DownloadAsset,
  destination: string,
  source: 'github' | 'hf',
  signal: AbortSignal,
  progress: (bytes: number, event?: ProgressEvent) => void,
  resume = false,
  events: LlamaCppTransferEvents = {},
  ports: LlamaCppDownloadPorts,
): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  let savedPrefix = false;
  if (resume) {
    try {
      savedPrefix = (await stat(`${destination}.part`)).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new LlamaCppResumeReadError(error);
    }
  }
  let keep = false;
  try {
    await ports.transfer({
      url: asset.url,
      targetPath: destination,
      sha256: asset.sha256,
      expectedSize: asset.size,
      maxBytes: asset.size,
      isUrlAllowed: (url) => allowedDownloadUrl(url, source),
      request: async (url, init) => ({
        response: await ports.fetch(url, { ...init, redirect: 'manual' }),
      }),
      resume,
      signal,
      logger: log,
      timeout: { connectMs: 30_000 },
      onProgress: (event) => progress(event.loaded, event),
      ...events,
    });
  } catch (error) {
    if (signal.aborted) {
      keep = resume && signal.reason === 'DOWNLOAD_PAUSED';
      throw new DOMException('Download aborted', 'AbortError');
    }
    const diskFull = ['ENOSPC', 'EDQUOT'].includes(
      (error instanceof DownloadError &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code) ||
        '',
    );
    if (savedPrefix && error instanceof DownloadError && error.code === 'DISK' && !diskFull) {
      keep = true;
      throw new LlamaCppResumeReadError(error);
    }
    keep = resume && isInterruptedDownload(error);
    throw error instanceof DownloadError ? downloadFailure(error) : error;
  } finally {
    if (!keep) await cleanupDownload(destination).catch(() => {});
  }
}

let nextInvalidJsonWarning = 0;
function warnInvalidMetadataJson(): void {
  const now = Date.now();
  if (now < nextInvalidJsonWarning) return;
  nextInvalidJsonWarning = now + 60_000;
  log.warn('HF_METADATA_INVALID_JSON');
}

export async function resolveHfRepository(
  repo: string,
  signal: AbortSignal,
  ports: LlamaCppDownloadPorts,
): Promise<HfRepository> {
  return resolveHfRepositoryCore(repo, signal, ports, warnInvalidMetadataJson);
}
