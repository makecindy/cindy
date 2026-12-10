import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { SlackShareJournal } from '@cindy/mcps';

export function slackShareJournal(root: string, sessionId: string, inputId: string): SlackShareJournal {
  const file = (key: string) =>
    path.join(
      root,
      createHash('sha256')
        .update(JSON.stringify([sessionId, inputId, key]))
        .digest('hex'),
    );
  const lookup = async (key: string) => {
    try {
      const id = await fs.readFile(file(key), 'utf8');
      return /^F[A-Z0-9]+\n$/.test(id) ? id.trimEnd() : 'unknown';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  return {
    lookup,
    async claim(key) {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      try {
        const handle = await fs.open(file(key), 'wx', 0o600);
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
    async confirm(key, fileId) {
      if (!/^F[A-Z0-9]+$/.test(fileId)) throw new Error('INVALID_FILE_ID');
      await fs.writeFile(file(key), fileId + '\n', { flag: 'r+', flush: true });
    },
  };
}
