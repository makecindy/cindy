import fs, { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const id = z.string().uuid();
const receipt = z.object({ roomId: id, sequence: z.number().int().nonnegative().safe(), version: z.literal(2).optional() }).strict();
export function chatMigrationReceipts(endpoint: string, actorId: string, current: () => boolean) {
  const root = ownerScopedUserDataPath('chat-upgrades', createHash('sha256').update(`${endpoint}\n${actorId}`).digest('hex'));
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  return {
    inspect(groupId: string) {
      const file = path.join(root, `${id.parse(groupId)}.json`);
      for (const source of ['primary', 'backup'] as const) {
        check();
        const name = source === 'primary' ? file : `${file}.bak`;
        try {
          const bytes = readBoundedFileNoFollowSync(name, 4096, { containWithin: fs.realpathSync(ownerScopedUserDataPath()) });
          if (!bytes) return { source: 'failed', path: name } as const;
          const value = receipt.parse(JSON.parse(bytes.toString('utf8')));
          if (source === 'backup') {
            try {
              fs.lstatSync(file);
              return { source: 'failed', path: file } as const;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { source: 'failed', path: file } as const;
            }
          }
          check();
          return { source, value };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { source: 'failed', path: name } as const;
        }
      }
      check();
      return { source: 'missing' } as const;
    },
    read(groupId: string) {
      check();
      const raw = readAtomicFileSync(path.join(root, `${id.parse(groupId)}.json`));
      return raw ? receipt.parse(JSON.parse(raw)) : null;
    },
    save(groupId: string, value: z.infer<typeof receipt>) {
      check();
      mkdirSync(root, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(path.join(root, `${id.parse(groupId)}.json`), JSON.stringify(receipt.parse(value)));
    },
  };
}
