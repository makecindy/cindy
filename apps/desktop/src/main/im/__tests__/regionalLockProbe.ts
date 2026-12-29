import fs from 'node:fs';
import path from 'node:path';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import Database from 'better-sqlite3';

export function heldRegionalLocks(dirs: readonly string[]): string[] {
  const held: string[] = [];
  for (const dir of dirs) {
    for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.sqlite'))) {
      const probe = createSqliteExclusiveFileLock(path.join(dir, file), name =>
        new Database(name, { fileMustExist: true, timeout: 0 }));
      try {
        if (!probe.tryAcquire()) held.push(path.join(dir, file));
      } finally {
        probe.release();
      }
    }
  }
  return held;
}
