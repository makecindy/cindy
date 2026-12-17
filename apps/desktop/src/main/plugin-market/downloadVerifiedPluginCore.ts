import type { BigIntStats } from 'node:fs';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, parsePluginObjectUrl, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { createDownloader, DownloadError, type DownloadOptions } from '../downloader/service.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';

const download = createDownloader();
const log = createLogger('plugin-market-download');

export async function downloadVerifiedPluginObject(
  url: string,
  expected: { sizeBytes: number; sha256: string },
  targetPath: string,
  urlOptions: PluginObjectUrlOptions | undefined,
  progress?: Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>,
  request?: DownloadOptions['request'],
  publication?: { assertBeforeWrite(): void; onPublished(stat: BigIntStats): void },
): Promise<void> {
  if (
    !Number.isSafeInteger(expected.sizeBytes) ||
    expected.sizeBytes <= 0 ||
    expected.sizeBytes > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES ||
    !/^[a-f0-9]{64}$/i.test(expected.sha256)
  ) {
    throw createIpcError('GHOST_FILE_INVALID', 'Plugin Release size or SHA-256 is invalid');
  }
  let refusal: { error: unknown } | undefined;
  let publishedStat: BigIntStats | undefined;
  try {
    const result = await download({
      url,
      isUrlAllowed(candidate) {
        try { parsePluginObjectUrl(candidate, 'download.url', urlOptions); return true; } catch { return false; }
      },
      targetPath,
      sha256: expected.sha256,
      expectedSize: expected.sizeBytes,
      maxBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
      redirect: 'error',
      resume: false,
      existingTarget: 'error',
      retry: { maxAttempts: 3 },
      timeout: { connectMs: 60_000, idleMs: 60_000, totalMs: 120_000 },
      ...progress,
      logger: {},
      request,
      ...(publication && { assertBeforeWrite() {
        try { publication.assertBeforeWrite(); }
        catch (error) { refusal = { error }; throw error; }
      } }),
    });
    publishedStat = result.publishedStat;
  } catch (error) {
    if (refusal && error === refusal.error) throw error;
    const downloadError = error instanceof DownloadError ? error : undefined;
    const code = downloadError?.code ?? extractSafeTransportErrorCode(error);
    if (code !== 'ABORTED' && !(error instanceof Error && error.name === 'AbortError')) {
      const { httpStatus, timeoutReason } = downloadError ?? {};
      log.warn('plugin market package download failed', {
        code,
        ...(httpStatus !== undefined && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 && { httpStatus }),
        ...(timeoutReason !== undefined && { timeoutReason }),
      });
    }
    if (downloadError) {
      if (downloadError.code === 'EXISTS')
        throw Object.assign(new Error('Download target already exists'), { code: 'EEXIST' });
      if (downloadError.code === 'TIMEOUT')
        throw createIpcError('GHOST_DOWNLOAD_TIMEOUT', 'Plugin download timed out');
      if (downloadError.code === 'SIZE')
        throw createIpcError(
          'GHOST_FILE_INVALID',
          'Plugin 下载字节数或 Content-Length 与 Release 不一致，可能超过声明大小',
        );
      if (downloadError.code === 'CHECKSUM')
        throw createIpcError('GHOST_FILE_INVALID', 'Plugin 下载 SHA-256 校验失败');
    }
    throw createIpcError('GHOST_DOWNLOAD_FAILED', 'Plugin download failed');
  }
  if (publication) {
    if (!publishedStat) throw createIpcError('GHOST_DOWNLOAD_FAILED', 'Download file identity unavailable');
    publication.onPublished(publishedStat);
  }
}
