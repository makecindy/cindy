import fs from 'node:fs';
import { atomicWriteFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import type { StandbyFileIo } from '../agent/wave4/providerShareStandbyFileCore.js';

function statOrNull(file: string) {
  try {
    return fs.statSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function createNodeStandbyFileIo(file: () => string): StandbyFileIo {
  return {
    stamp() {
      const main = statOrNull(file());
      const stat = main ?? statOrNull(`${file()}.bak`);
      return stat ? `${main ? 'main' : 'bak'}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : null;
    },
    read(maxBytes) {
      for (const candidate of [file(), `${file()}.bak`]) {
        let fd: number;
        try {
          fd = fs.openSync(candidate, 'r');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        try {
          const buffer = Buffer.alloc(maxBytes + 1);
          let length = 0;
          for (;;) {
            const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
            if (count === 0) break;
            length += count;
            if (length === buffer.length) break;
          }
          return buffer.subarray(0, length);
        } finally { fs.closeSync(fd); }
      }
      return null;
    },
    async write(bytes, beforePublish) {
      atomicWriteFileSync(file(), Buffer.from(bytes).toString('utf8'), { durable: true, beforeWrite: beforePublish });
    },
  };
}
