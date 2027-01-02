import { realpathSync } from 'node:fs';
import type { Maker, Session } from '@cindy/maker-core';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import type { CompanionHomeRegistry } from '../../../../desktop/src/main/companion-cloud/homes.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { readDefaultSubscriptionPoolModelAvailability } from '../../device-link-usage-plugins.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getWorktreeAutoCleanupPolicy } from '../../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { createWorkspaceMaintenance } from '../../assembly/maintenance-import-stage5.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { bindSessionRestoreAuthority, type SessionRestoreSources } from '../m10/sessionRestoreAuthority.js';
import { captureDbWorkspaceMaintenance, captureMaintenanceRequest } from '../maintenance/db-workspace-maintenance-sources.js';
import { createHostMaintenanceLeafCommands } from '../maintenance/m3-electron-decoupled-sources.js';
import { createWorktreeMaintenanceSources } from '../maintenance/worktree-maintenance-sources.js';
import { worktreeMaintenancePolicyStore } from '../maintenance/worktreeMaintenanceCore.js';
import { createWorktreeRecycleRuntime, type WorktreeRecycleRuntimePorts } from '../maintenance/worktreeRecycleRuntimeCore.js';
import { holdError, type createHostWriteAdmission } from '../profile-hold.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type Call = Pick<HostIpcHandlerContext, 'caller' | 'callerDocument' | 'owner' | 'signal' | 'assertCallerAuthorized'>;
type LeafPorts = Parameters<typeof createHostMaintenanceLeafCommands>[0];
type AgentSession = Pick<Session, 'isTurnRunning'>
  & Partial<Pick<Session, 'listBackgroundTasks' | 'getTurnControlSnapshot'>>;
type Agent = NonNullable<ReturnType<SessionRestoreSources['getMaker']>> & {
  getSession(sessionId: string): AgentSession | undefined;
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
    getRunningSessionChecker: ports.tidy.getRunningSessionChecker ?? (() => {
      const maker = ports.agent();
      if (!maker) return null;
      return (sessionId: string) => {
        const session = maker.getSession(sessionId);
        return session?.isTurnRunning() === true
          || session?.getTurnControlSnapshot?.().active === true
          || (session?.listBackgroundTasks?.().length ?? 0) > 0
          || ports.queue.isTurnRunning(sessionId)
          || ports.queue.isTurnRecovering(sessionId)
          || ports.hasBackgroundActivity(sessionId);
      };
    }),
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
        tidyRunDetail: (runId: unknown) => leaf['maker:memory:tidy-run-detail'](grant, runId),
        tidyRunUndo: (runId: unknown) => leaf['maker:memory:tidy-run-undo'](grant, runId),
        cindyMemoryStatus: () => leaf['maker:memory:cindy-tidy-status'](grant),
        cindyMemoryRun: () => leaf['maker:memory:cindy-tidy-run'](grant),
        cindyMemoryUndo: (id: unknown) => leaf['maker:memory:cindy-tidy-undo'](grant, id),
        cindyMemoryEnabled: (enabled: unknown) => leaf['maker:memory:cindy-tidy-set-enabled'](grant, enabled),
        async tidyRun() {
          if (!tidyRunning) unavailable('Memory tidy scheduler unavailable');
          return leaf['maker:memory:tidy-run'](grant);
        },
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

export interface DbWorkspaceMaintenancePorts {
  profileDir: string;
  lease(): Lease | null;
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  getMaker(): Pick<Maker, 'listActiveSessions'> | null;
  queueBusy(sessionId: string): boolean;
  homes(): CompanionHomeRegistry | null;
  documentRole(documentId: string): string | null;
  canSchedule?(): boolean;
  recycleCredentials?: WorktreeRecycleRuntimePorts['credentials'];
  recycleMaintenance?: WorktreeRecycleRuntimePorts['maintenance'];
  publishWorktreeChanged?: WorktreeRecycleRuntimePorts['onRecycleChanged'];
}

export function createDbWorkspaceMaintenancePorts(ports: DbWorkspaceMaintenancePorts) {
  const profileDir = realpathSync.native(ports.profileDir);
  const lease = ports.lease() ?? unavailable('Profile writer unavailable');
  function original(request: HostIpcHandlerContext) {
    const id = request.callerDocument;
    const role = id ? ports.documentRole(id) : null;
    const authorize = request.assertCallerAuthorized;
    if (!id || (role !== 'main' && role !== 'secondary') || !authorize)
      throwIpcError('PERMISSION_DENIED', 'Original document required');
    const current = () => {
      if (ports.lease() !== lease || ports.documentRole(id) !== role) unavailable('Original document or writer retired');
    };
    current();
    const view = {
      profile: lease.profile,
      assertCurrent() { current(); lease.assertCurrent(); },
      assertDeliveryCurrent() {
        current();
        if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      },
    };
    const caller = { ...request, assertCallerAuthorized() { current(); authorize!.call(request); } };
    return [profileDir, view, ports.taskWriteAdmission, caller] as const;
  }
  const refuse = (action: string) => throwIpcError('UNSUPPORTED_CAPABILITY', `${action} is not available on the Host`);
  const canSchedule = ports.canSchedule ?? (() => false);
  return {
    async lastResult(request: HostIpcHandlerContext) {
      return captureDbWorkspaceMaintenance(...original(request)).lastResult();
    },
    async status(request: HostIpcHandlerContext, botId: unknown) {
      return captureDbWorkspaceMaintenance(...original(request)).status(botId, ports.homes, canSchedule);
    },
    async cleanupIdle(request: HostIpcHandlerContext, input: unknown) {
      const capture = captureMaintenanceRequest(...original(request));
      return createWorktreeMaintenanceSources(capture, ports.getMaker, ports.queueBusy).cleanupIdle(input);
    },
    async recycleList(request: HostIpcHandlerContext) {
      const [dir, view, taskWriteAdmission, caller] = original(request);
      return createWorktreeRecycleRuntime({
        profileDir: dir,
        lease: () => view,
        taskWriteAdmission,
        credentials: ports.recycleCredentials,
        maintenance: ports.recycleMaintenance,
      }).list(caller);
    },
    async recycleControl(request: HostIpcHandlerContext, input: unknown) {
      const [dir, view, taskWriteAdmission, caller] = original(request);
      return createWorktreeRecycleRuntime({
        profileDir: dir,
        lease: () => view,
        taskWriteAdmission,
        credentials: ports.recycleCredentials,
        maintenance: ports.recycleMaintenance,
        onRecycleChanged: ports.publishWorktreeChanged,
      }).control(caller, input);
    },
    async cancel(request: HostIpcHandlerContext, botId: unknown) {
      const capture = captureDbWorkspaceMaintenance(...original(request));
      const registrar = ports.homes() ?? unavailable('Buddy directory unavailable');
      const ownerId = request.owner.dataOwnerId ?? unavailable('Maintenance owner unavailable');
      const owner = { ownerId, ownerRoot: ownerScopedPath(profileDir, ownerId), scopeKey: String(request.owner.ownerGeneration) };
      const workspace = createWorkspaceMaintenance(capture.scope, {
        captureOwner: () => owner,
        isOwnerCurrent: captured => captured === owner && ports.homes() === registrar,
        canSchedule,
        async assertLocalBuddy(id) { await capture.status(id, () => registrar, canSchedule); },
        selectTargetParentDirectory: async () => refuse('Choosing a folder'),
        relaunch: () => refuse('Restarting Cindy'),
        bindMaintenance: async () => refuse('Scheduling a workspace move'),
      });
      return workspace.cancel(botId);
    },
  };
}
