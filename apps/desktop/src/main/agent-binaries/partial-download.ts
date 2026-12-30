import fs from 'node:fs';
import path from 'node:path';
import { download } from '../downloader/index.js';
import { metaPath, partPath, readMeta } from '../downloader/resume.js';
import { DownloadError, type DownloadOptions, type DownloadResult } from '../downloader/types.js';

export type RunDownload = typeof download;

const REJECTED_BY_SERVER_OR_DISK: ReadonlySet<string> = new Set(['HTTP_4XX', 'HTTP_5XX', 'DISK']);

const SENDABLE_VALIDATOR = /^[\x20-\x7e]{1,1024}$/;

function hasUnsendableValidator(targetPath: string): boolean {
  const meta = readMeta(targetPath);
  return [meta?.etag, meta?.lastModified].some(
    (value: unknown) => value != null && (typeof value !== 'string' || !SENDABLE_VALIDATOR.test(value)),
  );
}

function hasRedirectedParent(trustedDirectory: string, targetPath: string): boolean {
  let current = trustedDirectory;
  for (const segment of path.dirname(path.relative(trustedDirectory, targetPath)).split(path.sep)) {
    current = path.join(current, segment);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!entry) return false;
    if (!entry.isDirectory()) return true;
  }
  return false;
}

export function warnPartialDownloadKept(error: unknown): void {
  console.warn('Unfinished engine download could not be removed', {
    code: (error as NodeJS.ErrnoException)?.code ?? 'unknown',
  });
}

export function discardPartialDownload(trustedDirectory: string, targetPath: string): void {
  try {
    if (hasRedirectedParent(trustedDirectory, targetPath)) return;
  } catch (error) {
    warnPartialDownloadKept(error);
    return;
  }
  for (const file of [partPath(targetPath), metaPath(targetPath)]) {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      warnPartialDownloadKept(error);
    }
  }
}

export async function downloadDiscardingRejected(
  trustedDirectory: string,
  options: DownloadOptions,
  run: RunDownload = download,
): Promise<DownloadResult> {
  if (hasUnsendableValidator(options.targetPath)) discardPartialDownload(trustedDirectory, options.targetPath);
  const recordKept = hasUnsendableValidator(options.targetPath);
  try {
    return await run(recordKept ? { ...options, resume: false } : options);
  } catch (error) {
    if (error instanceof DownloadError && REJECTED_BY_SERVER_OR_DISK.has(error.code)) {
      discardPartialDownload(trustedDirectory, options.targetPath);
    }
    throw error;
  }
}
