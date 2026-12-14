import type { BigIntStats } from 'node:fs';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, parsePluginObjectUrl, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { createDownloader, DownloadError, type DownloadOptions } from '../downloader/service.js';
import { createIpcError } from '../../shared/ipc-errors.js';

const download = createDownloader();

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
      request,
      ...(publication && { assertBeforeWrite() {
        try { publication.assertBeforeWrite(); }
        catch (error) { refusal = { error }; throw error; }
      } }),
    });
    publishedStat = result.publishedStat;
  } catch (error) {
    if (refusal && error === refusal.error) throw error;
    if (error instanceof DownloadError) {
      if (error.code === 'EXISTS')
        throw Object.assign(new Error('Download target already exists'), { code: 'EEXIST' });
      if (error.code === 'TIMEOUT')
        throw createIpcError('GHOST_DOWNLOAD_TIMEOUT', 'Plugin download timed out');
      if (error.code === 'SIZE')
        throw createIpcError(
          'GHOST_FILE_INVALID',
          'Plugin 下载字节数或 Content-Length 与 Release 不一致，可能超过声明大小',
        );
      if (error.code === 'CHECKSUM')
        throw createIpcError('GHOST_FILE_INVALID', 'Plugin 下载 SHA-256 校验失败');
    }
    throw createIpcError('GHOST_DOWNLOAD_FAILED', 'Plugin download failed');
  }
  if (publication) {
    if (!publishedStat) throw createIpcError('GHOST_DOWNLOAD_FAILED', 'Download file identity unavailable');
    publication.onPublished(publishedStat);
  }
}
