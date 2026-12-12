import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { DiagnosticQueueStorage } from '@cindy/maker-shared/diagnostic-events';

export const MAX_QUEUE_FILE_BYTES = 64 * 1024;

export function createDiagnosticQueueFileStorage(file: string): DiagnosticQueueStorage {
  return {
    async getItem(): Promise<string | null> {
      let handle: fs.promises.FileHandle;
      try {
        handle = await fs.promises.open(file, 'r');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
      try {
        const { size } = await handle.stat();
        if (size > MAX_QUEUE_FILE_BYTES) return null;
        return await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    },
    async setItem(_key: string, value: string): Promise<void> {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.promises.writeFile(temp, value, { flag: 'wx', mode: 0o600 });
        await fs.promises.rename(temp, file);
      } catch (err) {
        await fs.promises.rm(temp, { force: true }).catch(() => undefined);
        throw err;
      }
    },
    async removeItem(): Promise<void> {
      await fs.promises.rm(file, { force: true });
    },
  };
}
