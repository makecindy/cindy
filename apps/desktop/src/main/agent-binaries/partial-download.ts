import { download } from '../downloader/index.js';
import { deleteMeta, deletePart } from '../downloader/resume.js';
import { DownloadError, type DownloadOptions, type DownloadResult } from '../downloader/types.js';

export type RunDownload = typeof download;

const REJECTED_BY_SERVER_OR_DISK: ReadonlySet<string> = new Set(['HTTP_4XX', 'HTTP_5XX', 'DISK']);

export function discardPartialDownload(targetPath: string): void {
  deletePart(targetPath);
  deleteMeta(targetPath);
}

export async function downloadDiscardingRejected(
  options: DownloadOptions,
  run: RunDownload = download,
): Promise<DownloadResult> {
  try {
    return await run(options);
  } catch (error) {
    if (error instanceof DownloadError && REJECTED_BY_SERVER_OR_DISK.has(error.code)) {
      discardPartialDownload(options.targetPath);
    }
    throw error;
  }
}
