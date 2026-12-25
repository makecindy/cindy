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
  parseHfRepository,
  pickLlamaCppRelease,
  type DownloadAsset,
  type HfRepository,
  type LlamaCppAcceleration,
  type LlamaCppRelease,
} from './llamaCppAssetsCore.js';
export * from './llamaCppAssetsCore.js';
import { validLlamaCppRepo } from '../../shared/llamaCpp.js';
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

function downloadFailure(error: unknown): unknown {
  if (!(error instanceof DownloadError)) return error;
  const name =
    error.code === 'URL_POLICY'
      ? 'DOWNLOAD_BLOCKED'
      : error.code === 'CHECKSUM'
        ? 'DOWNLOAD_CHECKSUM'
        : error.code === 'SIZE'
          ? 'DOWNLOAD_SIZE'
          : error.code === 'TIMEOUT'
            ? 'DOWNLOAD_TIMEOUT'
            : error.code === 'NETWORK' && error.message === 'Download network request failed'
              ? 'DOWNLOAD_NETWORK'
              : error.code === 'HTTP_4XX' && (error.httpStatus === 401 || error.httpStatus === 403)
                ? 'DOWNLOAD_FORBIDDEN'
                : error.code === 'HTTP_4XX' && (error.httpStatus === 404 || error.httpStatus === 410)
                  ? 'DOWNLOAD_NOT_FOUND'
                  : 'DOWNLOAD_FAILED';
  return new Error(name, { cause: error });
}

export type LlamaCppTransferEvents = Pick<DownloadOptions, 'onRetry' | 'onVerifying' | 'retry'>;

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
    throw downloadFailure(error);
  } finally {
    if (!keep) await cleanupDownload(destination).catch(() => {});
  }
}

export async function resolveHfRepository(
  repo: string,
  signal: AbortSignal,
  ports: LlamaCppDownloadPorts,
): Promise<HfRepository> {
  if (!validLlamaCppRepo(repo)) throw new Error('INVALID_MODEL');
  let url = `https://huggingface.co/api/models/${repo}?blobs=true`;
  let response: Response | undefined;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  for (let hop = 0; hop < 5; hop++) {
    const parsed = new URL(url);
    if (
      parsed.origin !== 'https://huggingface.co' ||
      parsed.username ||
      parsed.password ||
      !validLlamaCppRepo(parsed.pathname.replace(/^\/api\/models\//, '')) ||
      !parsed.pathname.startsWith('/api/models/')
    )
      throw new Error('DOWNLOAD_BLOCKED');
    let next: Response;
    try {
      next = await ports.fetch(url, { signal: timeout, redirect: 'manual' });
    } catch (error) {
      if (signal.aborted) throw error;
      if (
        timeout.aborted ||
        (error instanceof Error && error.name === 'TimeoutError')
      )
        throw new Error('DOWNLOAD_TIMEOUT');
      if (error instanceof TypeError)
        throw new Error('DOWNLOAD_NETWORK');
      throw error;
    }
    if (next.status === 401 || next.status === 403) {
      await next.body?.cancel();
      throw new Error('DOWNLOAD_FORBIDDEN');
    }
    if (next.status >= 300 && next.status < 400) {
      const location = next.headers.get('location');
      await next.body?.cancel();
      if (!location) throw new Error('MODEL_NOT_FOUND');
      url = new URL(location, url).href;
    } else {
      response = next;
      break;
    }
  }
  if (!response?.ok) throw new Error('MODEL_NOT_FOUND');
  return parseHfRepository(await response.json());
}
