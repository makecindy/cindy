import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { readDefaultSubscriptionPoolModelAvailability } from '../../device-link-usage-plugins.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getWorktreeAutoCleanupPolicy } from '../../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { bindSessionRestoreAuthority, type SessionRestoreSources } from '../m10/sessionRestoreAuthority.js';
import { createHostMaintenanceLeafCommands } from '../maintenance/m3-electron-decoupled-sources.js';
import { worktreeMaintenancePolicyStore } from '../maintenance/worktreeMaintenanceCore.js';
import { holdError, type createHostWriteAdmission } from '../profile-hold.js';

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type Call = Pick<HostIpcHandlerContext, 'caller' | 'callerDocument' | 'owner' | 'signal' | 'assertCallerAuthorized'>;
type LeafPorts = Parameters<typeof createHostMaintenanceLeafCommands>[0];
type Agent = NonNullable<ReturnType<SessionRestoreSources['getMaker']>> & {
  getSession(sessionId: string): { isTurnRunning(): boolean } | undefined;
};

export interface MaintenanceRuntimePorts {
  profile: string;
  lease(): Lease | null;
  heldReason: ReturnType<typeof createHostWriteAdmission>['reason'];
  queue: { profileHoldGeneration(): number; isTurnRunning(sessionId: string): boolean; isTurnRecovering(sessionId: string): boolean };
  agent(): Agent | null;
  hasBackgroundActivity(sessionId: string): boolean;
  documentRole(documentId: string): string | null;
  idleMaintenance(): { rescan(): void } | null;
  tidy: Omit<LeafPorts, 'policyChanged' | 'readSubscriptionPoolModelAvailability'>;
}

function unavailable(reason: string): never {
  throwIpcError('PRECONDITION_FAILED', reason);
}

export function createWave4MaintenanceRuntime(ports: MaintenanceRuntimePorts) {
  const stamp = { ...getActiveDataOwnerPushStamp() };
  const profile = realpathSync.native(ports.profile);
  const lease = ports.lease() ?? unavailable('Profile writer unavailable');
  const database = getCurrentDbClientSnapshot();
  const directory = ownerScopedUserDataPath();
  const userData = getUserDataDir();
  let retired = false;
  let tidyRunning = false;
  function owner() {
    const now = getActiveDataOwnerPushStamp();
    if (retired || !stamp.dataOwnerId || isAppSessionBoundaryPending() || now.dataOwnerId !== stamp.dataOwnerId ||
        now.ownerGeneration !== stamp.ownerGeneration || !database || database !== getCurrentDbClientSnapshot() ||
        database.userId !== stamp.dataOwnerId || directory !== ownerScopedUserDataPath() || userData !== getUserDataDir() ||
        ports.lease() !== lease || lease.profile !== profile || realpathSync.native(ports.profile) !== profile)
      unavailable('Original account or writer retired');
  }
  function deliver() {
    owner();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  }
  function write() {
    owner();
    lease.assertCurrent();
    const held = ports.heldReason();
    if (held) throw holdError(held);
  }
  function writer(check: () => void) {
    const generation = ports.queue.profileHoldGeneration();
    return {
      assertAuthorized: check,
      assertWritable() {
        check();
        write();
        if (ports.queue.profileHoldGeneration() !== generation) unavailable('Maintenance writer changed');
      },
    };
  }
  deliver();
  const policyStore = worktreeMaintenancePolicyStore(userData);
  const leaf = createHostMaintenanceLeafCommands({
    ...ports.tidy,
    readSubscriptionPoolModelAvailability: (providerId, model) =>
      readDefaultSubscriptionPoolModelAvailability(providerId, model),
    policyChanged: () => ports.idleMaintenance()?.rescan(),
  });
  const restore = bindSessionRestoreAuthority(() => ({
    profile,
    admission: (() => { try { owner(); return lease; } catch { return null; } })(),
    heldReason: ports.heldReason,
    holdGeneration: ports.queue.profileHoldGeneration,
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    getMaker: ports.agent,
    isTurnPendingCompletion: id => ports.agent()?.getSession(id)?.isTurnRunning() === true ||
      ports.queue.isTurnRunning(id) || ports.queue.isTurnRecovering(id),
    hasBackgroundActivity: ports.hasBackgroundActivity,
  }));
  function document(call: Call) {
    const id = call.callerDocument;
    if (!id || call.caller !== 'local' || !call.assertCallerAuthorized) throwIpcError('PERMISSION_DENIED', 'Local document required');
    const authorized = call.assertCallerAuthorized.bind(call);
    const role = ports.documentRole(id);
    const check = () => {
      deliver();
      call.signal.throwIfAborted();
      if ((role !== 'main' && role !== 'secondary') || ports.documentRole(id) !== role || call.callerDocument !== id ||
          call.owner.dataOwnerId !== stamp.dataOwnerId || call.owner.ownerGeneration !== stamp.ownerGeneration)
        throwIpcError('PERMISSION_DENIED', 'Original document retired');
      authorized();
    };
    check();
    return check;
  }
  return {
    handlers: restore.handlers,
    forCall(call: Call) {
      const check = document(call);
      const grant = writer(check);
      return {
        getPolicy() {
          check();
          const policy = getWorktreeAutoCleanupPolicy(policyStore);
          check();
          return policy;
        },
        async setPolicy(input: unknown) {
          if (!ports.idleMaintenance()) unavailable('Idle worktree scheduler unavailable');
          return leaf['worktree:set-auto-cleanup-policy'](grant, input);
        },
        tidyStatus: () => leaf['maker:memory:tidy-status'](grant),
        async tidyCadence(cadence: unknown) {
          if (!tidyRunning) unavailable('Memory tidy scheduler unavailable');
          return leaf['maker:memory:tidy-set-cadence'](grant, cadence);
        },
      };
    },
    startTidy() {
      if (retired) unavailable('Original account or writer retired');
      leaf.startTidy(() => writer(deliver));
      tidyRunning = true;
    },
    retire() {
      retired = true;
      tidyRunning = false;
      leaf.stopTidy();
    },
  };
}
