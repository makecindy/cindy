import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES } from '@cindy/plugin-protocol';
import { createDownloader, DownloadError, type DownloadOptions } from '../downloader/index.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { pluginObjectUrlAllowed, pluginObjectUrlOptions } from './objectUrlPolicy.js';

// Market installs share one slot, independent of background app updates.
const download = createDownloader();

/** Plugin policy only; transport, timeouts, byte limits and hashing are shared. */
export async function downloadVerifiedPlugin(
  url: string,
  expected: { sizeBytes: number; sha256: string },
  targetPath: string,
  /** Display-only progress callbacks; they never change how the package is fetched or checked. */
  progress?: Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>,
): Promise<void> {
  if (
    !Number.isSafeInteger(expected.sizeBytes) ||
    expected.sizeBytes <= 0 ||
    expected.sizeBytes > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES ||
    !/^[a-f0-9]{64}$/i.test(expected.sha256)
  ) {
    throw createIpcError('GHOST_FILE_INVALID', 'Plugin Release size or SHA-256 is invalid');
  }
  try {
    const urlOptions = pluginObjectUrlOptions();
    await download({
      url,
      isUrlAllowed: (candidate) => pluginObjectUrlAllowed(candidate, urlOptions),
      targetPath,
      sha256: expected.sha256,
      expectedSize: expected.sizeBytes,
      maxBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
      redirect: 'error',
      resume: false,
      existingTarget: 'error',
      // Keep retries bounded; allow large archives time to transfer at 256 KiB/s.
      retry: { maxAttempts: 3 },
      timeout: {
        connectMs: 60_000,
        idleMs: 60_000,
        totalMs: Math.max(120_000, 60_000 + Math.ceil(expected.sizeBytes / (256 * 1024)) * 1000),
      },
      ...progress,
    });
  } catch (error) {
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
}
