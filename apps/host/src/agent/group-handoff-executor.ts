import { createHash } from 'node:crypto';
import path from 'node:path';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';

export interface GroupExecutorScope {
  ownerRoot: string;
  ownerId: string;
  endpoint: string;
  actorId: string;
  deviceId: string;
  roomId: string;
}

export async function withRetiredGroupExecutor<T>(scope: GroupExecutorScope,
  captureRetirement: () => (() => void) | null, work: (assertCurrent: () => void) => Promise<T>) {
  const assertCurrent = captureRetirement();
  if (!assertCurrent) return { status: 'closed' } as const;
  const parts = [scope.ownerId, scope.endpoint, scope.actorId, scope.deviceId, scope.roomId];
  if (parts.some(value => !value.trim()) || !path.isAbsolute(scope.ownerRoot)) return { status: 'closed' } as const;
  assertCurrent();
  const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return withCrossProcessLock(path.join(scope.ownerRoot, `group-executor-${key}.lock`),
    { label: 'group-executor', waitMs: 0, beforeAttempt: assertCurrent }, async lock => {
      if (!lock.held) return { status: 'busy' } as const;
      assertCurrent();
      let held = true;
      const check = () => {
        if (!held) throw new Error('Group room lock has been released');
        assertCurrent();
      };
      try {
        const value = await work(check);
        return { status: 'completed', value } as const;
      } finally {
        held = false;
      }
    });
}
