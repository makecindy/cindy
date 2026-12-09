import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withCrossProcessLock } from '../device-link/crossProcessLock';

export interface PrecreatedCancellationPorts {
  app: { getPath(name: 'userData'): string };
  readOwnerId?: () => string | null;
}

export function createPrecreatedCancellation(ports: PrecreatedCancellationPorts) {
const { app } = ports;

function marker(sessionId: string, ownerId?: string | null): string {
  return path.join(app.getPath('userData'), 'worktree-cancelled-creations',
    createHash('sha256').update(ownerId ? JSON.stringify([ownerId, sessionId]) : sessionId).digest('hex'));
}

async function withPrecreatedSessionOperationLock<T>(
  sessionId: string,
  task: () => Promise<T>,
  assertWriteAllowed?: () => void,
): Promise<T> {
  const lockPath = `${marker(sessionId)}.lock`;
  assertWriteAllowed?.();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  return withCrossProcessLock(lockPath, {
    label: 'precreated-worktree', waitMs: 10_000, beforeAttempt: assertWriteAllowed,
  }, async (status) => {
    if (!status.held) throw new Error('PRECONDITION_FAILED: Worktree creation or cancellation is still in progress');
    return task();
  });
}

function assertPrecreatedSessionNotCancelled(sessionId: string): void {
  const ownerId = ports.readOwnerId?.();
  const files = ownerId ? [marker(sessionId, ownerId), marker(sessionId)] : [marker(sessionId)];
  for (const file of files) assertNotCancelled(file);
}

function assertNotCancelled(file: string): void {
  try {
    const root = fs.lstatSync(path.dirname(file));
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Invalid worktree cancellation store');
    fs.statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('PRECONDITION_FAILED: Worktree creation was cancelled; create a new task');
}

function sealPrecreatedSessionCancellation(sessionId: string, ownerId?: string): void {
  const file = marker(sessionId, ownerId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

return { withPrecreatedSessionOperationLock, assertPrecreatedSessionNotCancelled, sealPrecreatedSessionCancellation };
}
