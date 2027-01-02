import physicalFs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { controlWorktreeRecycle, listWorktreeRecycleStatus } from '../../../../desktop/src/main/worktree/recycleControlsCore.js';
import { verifyWorktreeRecycleRetry, type WorktreeRecycleMaintenance } from '../../../../desktop/src/main/worktree/recycleMaintenanceCore.js';
import type { WorktreeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import type { WorktreeMeta } from '../../../../desktop/src/main/worktree/types.js';
import { readWorktreesForRead } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

interface RecyclePorts extends HostTaskWriteAdmissionDeps {
  admission(): { profile: string; assertCurrent(): void; assertDeliveryCurrent?: () => void } | null;
  maintenance(): Pick<WorktreeRecycleMaintenance, 'isRetrySuspended'> | null;
  withLegacyGuard?<T>(run: (held: () => boolean) => Promise<T>): Promise<T>;
  verifyRecoveryArchive?(archive: NonNullable<WorktreeRecycleRecord['archive']>): Promise<void>;
}

function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Worktree recycle authority is unavailable');
}

export function createWorktreeRecycleSources(ports: RecyclePorts) {
  function capture(caller: HostIpcHandlerContext) {
    const lease = ports.admission();
    const maintenance = ports.maintenance();
    const db = getCurrentDbClientSnapshot();
    const authorized = caller.assertCallerAuthorized;
    if (!lease?.assertDeliveryCurrent || !maintenance || !db || db.userId !== caller.owner.dataOwnerId || !authorized || !caller.callerDocument) unavailable();
    const checkLeaseDelivery = lease.assertDeliveryCurrent.bind(lease);
    const profile = lease.profile;
    const delivery = () => {
      caller.signal.throwIfAborted();
      authorized();
      assertHostTaskOwner(ports, caller.owner);
      if (getCurrentDbClientSnapshot() !== db || ports.admission() !== lease || ports.maintenance() !== maintenance ||
          realpathSync.native(getUserDataDir()) !== profile) unavailable();
      checkLeaseDelivery();
    };
    const checkWrite = captureHostTaskWriteAdmission(ports, caller);
    const write = () => { delivery(); lease.assertCurrent(); checkWrite(); };
    write();
    caller.registerReplyCheck?.(() => { try { delivery(); return true; } catch { return false; } });
    const readRegistry = () => { delivery(); return readWorktreesForRead(profile); };
    return { delivery, write, maintenance, readRegistry };
  }

  return {
    async list(caller: HostIpcHandlerContext) {
      const request = capture(caller);
      const result = await listWorktreeRecycleStatus(record => request.maintenance.isRetrySuspended(record), request.delivery, request.readRegistry());
      request.delivery();
      return result;
    },
    async control(caller: HostIpcHandlerContext, input: unknown) {
      const request = capture(caller);
      const apply = async (held?: () => boolean) => {
        const check = () => { request.write(); if (held && !held()) unavailable(); };
        const prepareRetry = (record: WorktreeRecycleRecord, registry: readonly WorktreeMeta[]) =>
          verifyWorktreeRecycleRetry(record, registry, {
            physicalFs, assertCurrent: check, verifyRecoveryArchive: ports.verifyRecoveryArchive,
          });
        await controlWorktreeRecycle(input, check, { readRegistry: request.readRegistry, assertDeliveryCurrent: request.delivery, prepareRetry });
        request.delivery();
      };
      const action = (input as { action?: unknown } | null)?.action;
      if (action === 'retry' || action === 'discard') {
        if (ports.withLegacyGuard) {
          await ports.withLegacyGuard(apply);
          request.delivery();
          return;
        }
        if (process.platform === 'win32') unavailable();
      }
      return apply();
    },
  };
}
