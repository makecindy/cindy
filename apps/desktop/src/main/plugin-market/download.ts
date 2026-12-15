import '../downloader/transport.desktop.js';
import type { DownloadOptions } from '../downloader/index.js';
import { pluginObjectUrlOptions } from './objectUrlPolicy.js';
import { downloadVerifiedPluginObject } from './downloadVerifiedPluginCore.js';

export async function downloadVerifiedPlugin(
  url: string,
  expected: { sizeBytes: number; sha256: string },
  targetPath: string,
  progress?: Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>,
): Promise<void> {
  return downloadVerifiedPluginObject(url, expected, targetPath, pluginObjectUrlOptions(), progress);
}
