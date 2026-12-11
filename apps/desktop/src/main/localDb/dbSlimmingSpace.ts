import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
    if (process.platform === 'linux') {
      const target = directory.replace(/^\/proc\/self\/fd\//, '/proc/' + process.pid + '/fd/');
      const output = execFileSync('/usr/bin/stat', ['-f', '-c', '%S %a', '--', target], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000,
      });
      const values = /^(\d+) (\d+)$/.exec(output.trim());
      return values && Number(BigInt(values[1]) * BigInt(values[2]));
    }
    if (typeof fs.statfsSync !== 'function') return null;
    const stat = fs.statfsSync(directory);
    return stat.bsize * stat.bavail;
  } catch {
    return null;
  }
}
