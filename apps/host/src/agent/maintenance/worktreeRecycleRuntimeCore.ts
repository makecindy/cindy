import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { verifyRecoveryArchive as verifyRecoveryArchiveOnDisk } from '../../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import type { WorktreeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import type { WorktreeRecycleMaintenance } from '../../../../desktop/src/main/worktree/recycleMaintenanceCore.js';
import { createWorktreeRecycleSources } from '../m3/worktreeRecycleSources.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { withWindowsWorktreeGuard } from '../worktree-restore.js';

type RecycleLease = Pick<AdmissionLease, 'profile' | 'assertCurrent'> & { assertDeliveryCurrent?(): void };
type RecycleMaintenanceView = Pick<WorktreeRecycleMaintenance, 'isRetrySuspended'>;
type RecoveryArchive = NonNullable<WorktreeRecycleRecord['archive']>;

export interface WorktreeRecycleRuntimePorts {
  profileDir: string;
  lease(): RecycleLease | null;
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  credentials?: () => { decrypt(value: string): string } | null;
  maintenance?: () => RecycleMaintenanceView | null;
  withLegacyGuard?: <T>(assertCurrent: () => void, run: (held: () => boolean) => Promise<T>) => Promise<T>;
  verifyRecoveryArchive?: (archive: RecoveryArchive, assertCurrent: () => void) => Promise<void>;
  onRecycleChanged?: () => void;
}

const PASSIVE_MAINTENANCE: RecycleMaintenanceView = Object.freeze({
  isRetrySuspended: () => false,
});

export function createWorktreeRecycleRuntime(ports: WorktreeRecycleRuntimePorts) {
  const profileDir = realpathSync.native(ports.profileDir);
  const archiveDir = path.join(profileDir, 'worktree-recycle');
  const readMaintenance = ports.maintenance ?? (() => PASSIVE_MAINTENANCE);

  function bindSources() {
    const original = ports.lease();
    if (!original) return null;
    const assertDeliveryCurrent = () => {
      if (ports.lease() !== original) throw new Error('Worktree recycle writer retired');
      if (typeof original.assertDeliveryCurrent === 'function') original.assertDeliveryCurrent();
      else original.assertCurrent();
    };
    const assertCurrent = () => {
      if (ports.lease() !== original) throw new Error('Worktree recycle writer retired');
      original.assertCurrent();
    };
    const lease = { profile: original.profile, assertCurrent, assertDeliveryCurrent };
    const isHeld = () => {
      try {
        assertCurrent();
        return true;
      } catch {
        return false;
      }
    };
    const withLegacyGuard = ports.withLegacyGuard
      ? <T>(run: (held: () => boolean) => Promise<T>) => ports.withLegacyGuard!(assertCurrent, run)
      : process.platform === 'win32'
        ? <T>(run: (held: () => boolean) => Promise<T>) => withWindowsWorktreeGuard(profileDir, isHeld, run)
        : <T>(run: (held: () => boolean) => Promise<T>) => run(isHeld);
    const activeCredentials = ports.credentials?.() ?? null;
    const verifyRecoveryArchive = ports.verifyRecoveryArchive
      ? (archive: RecoveryArchive) => ports.verifyRecoveryArchive!(archive, assertCurrent)
      : activeCredentials
        ? async (archive: RecoveryArchive) => {
          assertCurrent();
          if (ports.credentials?.() !== activeCredentials) throw new Error('Worktree recycle credentials retired');
          const key = Buffer.from(activeCredentials.decrypt(archive.encryptedKey), 'base64');
          try {
            assertCurrent();
            await verifyRecoveryArchiveOnDisk(archive, archiveDir, key);
          } finally {
            key.fill(0);
          }
        }
        : undefined;
    return {
      assertDeliveryCurrent,
      sources: createWorktreeRecycleSources({
        ...ports.taskWriteAdmission,
        admission: () => (ports.lease() === original ? lease : null),
        maintenance: readMaintenance,
        withLegacyGuard,
        ...(verifyRecoveryArchive && { verifyRecoveryArchive }),
      }),
    };
  }

  return {
    async list(caller: HostIpcHandlerContext) {
      const bound = bindSources();
      if (!bound) {
        return createWorktreeRecycleSources({
          ...ports.taskWriteAdmission,
          admission: () => null,
          maintenance: readMaintenance,
        }).list(caller);
      }
      return bound.sources.list(caller);
    },
    async control(caller: HostIpcHandlerContext, input: unknown) {
      const bound = bindSources();
      if (!bound) {
        return createWorktreeRecycleSources({
          ...ports.taskWriteAdmission,
          admission: () => null,
          maintenance: readMaintenance,
        }).control(caller, input);
      }
      await bound.sources.control(caller, input);
      bound.assertDeliveryCurrent();
      ports.onRecycleChanged?.();
    },
  };
}
