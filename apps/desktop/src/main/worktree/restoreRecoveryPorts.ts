/**
 * Platform ports for worktree restore recovery (`restoreRecovery.ts`).
 *
 * Desktop binds the Electron legacy Windows runtime barrier and `safeStorage`
 * encrypted-archive helpers in `restoreRecoveryPorts.desktop.ts`. The Node Host
 * binds pure-Node inventory and refuses legacy encrypted archives in
 * `apps/host/src/agent/worktree-lifecycle.ts`, while modern Git snapshot
 * recovery works identically on both launchers.
 */

import {
  inventoryWorktree as inventoryWorktreeDirect,
  type FileEvidence,
  type WorktreeRecoveryArchive,
} from './recoveryArchiveIO.js';

export interface RestoreRecoveryPorts {
  supportsEncryptedArchive: boolean;
  withLegacyWorktreeRuntimeGuard<T>(task: (isHeld: () => boolean) => Promise<T>): Promise<T>;
  inventoryWorktree(root: string): Promise<Record<string, FileEvidence>>;
  verifyRecoveryArchive(archive: WorktreeRecoveryArchive): Promise<void>;
  extractRecoveryArchive(archive: WorktreeRecoveryArchive, staging: string, keep?: boolean): Promise<void>;
}

const defaultPorts: RestoreRecoveryPorts = {
  supportsEncryptedArchive: false,
  withLegacyWorktreeRuntimeGuard: (task) => task(() => true),
  inventoryWorktree: (root) => inventoryWorktreeDirect(root),
  verifyRecoveryArchive: async () => {
    throw new Error('Legacy encrypted recovery archives require the desktop app');
  },
  extractRecoveryArchive: async () => {
    throw new Error('Legacy encrypted recovery archives require the desktop app');
  },
};

let configuredPorts: RestoreRecoveryPorts | null = null;

/** Called by each launcher's composition root before restore recovery runs. */
export function configureRestoreRecoveryPorts(ports: RestoreRecoveryPorts): void {
  configuredPorts = ports;
}

export function restoreRecoveryPorts(): RestoreRecoveryPorts {
  return configuredPorts ?? defaultPorts;
}
