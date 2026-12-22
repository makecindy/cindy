import type { WorktreeMeta } from './types';

export interface WorktreeManagerPorts {
  withPrecreatedSessionOperationLock<T>(sessionId: string, task: () => Promise<T>, assertWriteAllowed?: () => void): Promise<T>;
  assertPrecreatedSessionNotCancelled(sessionId: string): void;
  sealPrecreatedSessionCancellation(sessionId: string, ownerId?: string): void;
  recycleManagedWorktree(
    meta: WorktreeMeta,
    options: {
      canRemove?: () => Promise<boolean>;
      isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
      onRemoved?: () => Promise<void>;
    },
  ): Promise<unknown>;
}

let ports: WorktreeManagerPorts | null = null;

export function configureWorktreeManagerPorts(next: WorktreeManagerPorts): void {
  ports = next;
}

export function worktreeManagerPorts(): WorktreeManagerPorts {
  if (!ports) throw new Error('Worktree platform ports are not configured');
  return ports;
}
