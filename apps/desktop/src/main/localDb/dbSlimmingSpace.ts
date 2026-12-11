import fs from 'node:fs';
import path from 'node:path';

export const TEMP_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

export function dbSlimmingTemporaryBytesRequired(databaseBytes: number): number {
  return Math.max(0, Math.ceil(databaseBytes * 2 + TEMP_SPACE_MARGIN_BYTES));
}

export function dbVolumeFreeBytes(dbFilePath: string): number | null {
  return directoryFreeBytes(path.dirname(dbFilePath));
}

export function estimateDbFilesBytes(dbFilePath: string): number {
  let total = 0;
  for (const candidate of [dbFilePath, `${dbFilePath}-wal`]) {
    try {
      total += fs.statSync(candidate).size;
    } catch {
    }
  }
  return total;
}

export function directoryFreeBytes(directory: string): number | null {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const stat = fs.statfsSync(directory);
    return stat.bsize * stat.bavail;
  } catch {
    return null;
  }
}
