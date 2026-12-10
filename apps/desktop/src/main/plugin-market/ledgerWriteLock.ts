import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { throwIpcError } from '../utils/ipcValidate.js';

const waitLimitMs = 3_000;

export class LedgerBusy extends Error {}

function openLock(file: string): DatabaseSync {
  const root = path.dirname(file);
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return new DatabaseSync(file);
}

function begin(db: DatabaseSync): Disposable {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    const code = (error as { errcode?: number }).errcode;
    if (code === 5 || code === 6) throw new LedgerBusy('Plugin market ledger is busy', { cause: error });
    throw error;
  }
  return { [Symbol.dispose]: () => db.close() };
}

export function acquireSqliteWriteLock(file: string, wait = true): Disposable {
  const db = openLock(file);
  try {
    if (wait && !process.versions.electron) db.exec('PRAGMA busy_timeout = 3000');
    return begin(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function retryLedgerAdmission<T>(attempt: () => T | Promise<T>): Promise<T> {
  const deadline = performance.now() + waitLimitMs;
  for (;;) {
    try {
      return attempt();
    } catch (error) {
      if (!(error instanceof LedgerBusy)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throwIpcError('PRECONDITION_FAILED', error.message);
      await delay(Math.min(25, remaining));
    }
  }
}

export async function acquireSqliteWriteLockAsync(file: string, check: () => void): Promise<Disposable> {
  check();
  const db = openLock(file);
  try {
    return await retryLedgerAdmission(() => { check(); return begin(db); });
  } catch (error) {
    db.close();
    throw error;
  }
}

export function acquireLedgerWriteLock(mainFile: string): Disposable {
  return acquireSqliteWriteLock(path.join(path.dirname(mainFile), 'ledger-write-lock.sqlite'));
}

export function acquireLedgerWriteLockAsync(mainFile: string, check: () => void): Promise<Disposable> {
  return acquireSqliteWriteLockAsync(path.join(path.dirname(mainFile), 'ledger-write-lock.sqlite'), check);
}
