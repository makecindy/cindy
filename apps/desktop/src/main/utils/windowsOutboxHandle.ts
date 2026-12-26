import path from 'node:path';
import { createLogger } from '../logger.js';
import { throwIpcError } from './ipcValidate.js';

type Stage = 'CreateFileW' | 'GetFileType' | 'GetFileInformationByHandleEx';
const log = createLogger('outbox');
const lastWarning = new Map<Stage, number>();

export function createWindowsOutboxHandle(api: {
  open: (...args: unknown[]) => number | bigint;
  lastError: () => number;
}, file: string, createExclusive: boolean) {
  const genericRead = 0x80000000, genericWrite = 0x40000000, readAttributes = 0x80;
  const createNew = 1, openExisting = 3, shareReadWriteDelete = 7;
  const openReparsePoint = 0x00200000;
  const handle = api.open(path.toNamespacedPath(file), createExclusive ? genericWrite | readAttributes : genericRead,
    shareReadWriteDelete, null, createExclusive ? createNew : openExisting, openReparsePoint, 0);
  if (handle === -1 || handle === -1n) windowsOutboxFailure('CreateFileW', api.lastError());
  return handle;
}

export function windowsOutboxFailure(stage: Stage, win32Code: number): never {
  const cause = { stage, win32Code };
  const now = Date.now();
  const previous = lastWarning.get(stage);
  if (previous === undefined || now - previous >= 60_000) {
    lastWarning.set(stage, now);
    log.warn('Windows outbox file operation failed', cause);
  }
  return throwIpcError('PRECONDITION_FAILED', 'Outbox identity changed', { cause });
}
