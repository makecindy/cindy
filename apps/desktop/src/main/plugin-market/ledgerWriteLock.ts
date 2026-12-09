import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function acquireLedgerWriteLock(mainFile: string): Disposable {
  const root = path.dirname(mainFile);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(root, 'ledger-write-lock.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec('BEGIN IMMEDIATE');
    return { [Symbol.dispose]: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
