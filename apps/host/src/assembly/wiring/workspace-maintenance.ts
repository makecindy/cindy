import { AsyncLocalStorage } from 'node:async_hooks';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  onAppSessionInvalidated,
} from '../../../../desktop/src/main/appSessionState.js';
import {
  companionHomes,
  type CompanionHomeRegistry,
} from '../../../../desktop/src/main/companion-cloud/homes.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import {
  getCurrentDbClientSnapshot,
  onCurrentDbClientInstalled,
} from '../../../../desktop/src/main/localDb/client/current.js';
import type { MaintenanceWindowRole } from '../../../../desktop/src/main/localDb/maintenanceDirectoryPickerCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  WorkspaceMigrationChooseTargetResult,
  WorkspaceMigrationRestartOutcomeResult,
  WorkspaceMigrationRestartResult,
  WorkspaceMigrationScheduleInput,
  WorkspaceMigrationScheduleResult,
} from '../../../../desktop/src/shared/workspaceMigration.js';
import type { HostMaintenanceBridge } from '../../agent/wave4/hostMaintenanceBootstrapCore.js';
import {
  createMaintenanceDirectoryGrantStore,
  type MaintenanceDirectoryGrantStore,
} from '../../agent/wave4/maintenanceDirectoryGrantCore.js';
import { createWorkspaceMigrationWriteCoordinator } from '../../agent/wave4/workspaceMaintenanceWriteCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { WorkspaceMaintenancePickersPort } from '../workspace-maintenance-pickers.js';
import type { WorkspaceMaintenanceWritesPort } from '../workspace-maintenance-writes.js';
import type { SharedWiringServices } from './services.js';

export type WorkspaceMaintenanceServices = Pick<
  SharedWiringServices,
  'admission' | 'captureDocument' | 'hostWriteRefusal' | 'profileHolds' | 'taskWriteAdmission'
> & {
  readonly profileDir?: SharedWiringServices['profileDir'];
  readonly companionAssembly?: { local(): { host: { homes: CompanionHomeRegistry } } | null } | null;
  readonly maintenanceBridge?: HostMaintenanceBridge;
  readonly targetedConfirmations?: SharedWiringServices['targetedConfirmations'];
  readonly documentRole?: (document: string) => MaintenanceWindowRole | undefined;
  readonly canSchedule?: () => boolean;
  readonly homes?: () => CompanionHomeRegistry | null;
};

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function localSessionOnly(): void {
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
}

interface OwnerWorkspaceSlot {
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly scopeKey: string;
  readonly lease: NonNullable<WorkspaceMaintenanceServices['admission']>;
  readonly database: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  readonly grantStore: MaintenanceDirectoryGrantStore;
  coordinator: ReturnType<typeof createWorkspaceMigrationWriteCoordinator> | null;
  retired: boolean;
}

export function canScheduleWorkspaceMaintenance(
  ports: Pick<
    WorkspaceMaintenanceServices,
    'hostWriteRefusal' | 'taskWriteAdmission' | 'maintenanceBridge' | 'canSchedule'
  >,
): boolean {
  if (ports.canSchedule) return ports.canSchedule();
  return (
    ports.maintenanceBridge?.isSupervised() === true &&
    !ports.hostWriteRefusal() &&
    !ports.taskWriteAdmission.isOwnerBoundaryPending() &&
    process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1'
  );
}

export function wireWorkspaceMaintenance(ports: WorkspaceMaintenanceServices) {
  let ownerSlot: OwnerWorkspaceSlot | null = null;
  let listenersBound = false;

  const resolveDocumentRole = (document: string) =>
    ports.documentRole?.(document) ?? ports.targetedConfirmations?.documentWindowRole?.(document);

  const canSchedule = () => canScheduleWorkspaceMaintenance(ports);

  const resolveHomes = (): CompanionHomeRegistry | null => {
    if (ports.homes) return ports.homes();
    if (getActiveAppSession().mode === 'local') return companionHomes;
    return ports.companionAssembly?.local()?.host.homes ?? null;
  };

  function retireOwnerSlot(): void {
    const prior = ownerSlot;
    ownerSlot = null;
    if (!prior || prior.retired) return;
    prior.retired = true;
    prior.grantStore.clear();
    void prior.coordinator?.drain().catch(() => undefined);
    ports.maintenanceBridge?.cancelPendingCommit();
  }

  function bindListenersOnce(): void {
    if (listenersBound) return;
    listenersBound = true;
    onAppSessionInvalidated(() => retireOwnerSlot());
    onCurrentDbClientInstalled(() => retireOwnerSlot());
    ports.profileHolds.subscribe(() => retireOwnerSlot());
  }

  function ensureOwnerSlot(): OwnerWorkspaceSlot {
    bindListenersOnce();
    if (ports.hostWriteRefusal() || ports.taskWriteAdmission.isOwnerBoundaryPending()) {
      unavailable('Workspace maintenance unavailable');
    }
    const stamp = ports.taskWriteAdmission.readOwnerStamp();
    const ownerId = stamp.dataOwnerId;
    const lease = ports.admission;
    const database = getCurrentDbClientSnapshot();
    const profileDir = ports.profileDir ?? lease?.profile;
    if (!ownerId || !lease || !database || database.userId !== ownerId || !profileDir) {
      unavailable('Workspace maintenance owner unavailable');
    }
    const scopeKey = activeOwnerScopeKey();
    if (
      ownerSlot &&
      !ownerSlot.retired &&
      ownerSlot.ownerId === ownerId &&
      ownerSlot.ownerGeneration === stamp.ownerGeneration &&
      ownerSlot.scopeKey === scopeKey &&
      ownerSlot.lease === lease &&
      ownerSlot.database === database
    ) {
      return ownerSlot;
    }
    retireOwnerSlot();
    const slot: OwnerWorkspaceSlot = {
      ownerId,
      ownerGeneration: stamp.ownerGeneration,
      scopeKey,
      lease,
      database,
      grantStore: createMaintenanceDirectoryGrantStore({
        profileDir,
        ownerId,
        ownerGeneration: stamp.ownerGeneration,
        scopeKey,
      }),
      coordinator: null,
      retired: false,
    };
    ownerSlot = slot;
    return slot;
  }

  const scheduleBinding = new AsyncLocalStorage<{ receiptId: string | null }>();

  function ensureCoordinator(): {
    slot: OwnerWorkspaceSlot;
    coordinator: ReturnType<typeof createWorkspaceMigrationWriteCoordinator>;
  } {
    const slot = ensureOwnerSlot();
    if (!slot.coordinator) {
      const confirmations = ports.targetedConfirmations;
      if (!confirmations) unavailable('Workspace maintenance confirmations unavailable');
      slot.coordinator = createWorkspaceMigrationWriteCoordinator({
        profileDir: ports.profileDir ?? slot.lease.profile,
        lease: () => ports.admission,
        taskWriteAdmission: ports.taskWriteAdmission,
        confirmations: {
          captureDocument: (ctx, readOwner, leaseCheck) =>
            confirmations.captureDocument(ctx, readOwner, leaseCheck),
        },
        documentRole: (documentId) => resolveDocumentRole(documentId) ?? null,
        homes: resolveHomes,
        canSchedule,
        directoryGrants: slot.grantStore,
        selectTargetParentDirectory: async () => null,
        stopOutcome: () => ports.maintenanceBridge?.currentStopOutcome(),
        async bindMaintenance(receipt, action) {
          action.assertCurrent();
          const bridge = ports.maintenanceBridge;
          if (!bridge) {
            unavailable('Workspace migration schedule requires a registered Host maintenance supervisor');
          }
          const binding = scheduleBinding.getStore();
          if (binding) binding.receiptId = receipt.id;
          await bridge.registerWorkspaceReceipt(slot.ownerId, slot.ownerGeneration, receipt);
        },
        async relaunchDesktop(_botId, receipt, action) {
          action.assertCurrent();
          const bridge = ports.maintenanceBridge;
          if (!bridge) {
            unavailable('Workspace migration restart requires a registered Host maintenance supervisor');
          }
          await bridge.prepareSupervisedRestart(receipt.id, action.signal);
        },
      });
    }
    return { slot, coordinator: slot.coordinator };
  }

  function armReplyCommit(request: HostIpcHandlerContext, attemptId: symbol, shouldCommit: () => boolean): void {
    const bridge = ports.maintenanceBridge;
    if (!bridge) return;
    const ownerAtArm = ports.taskWriteAdmission.readOwnerStamp();
    request.onReplyFinished?.((reply?: { readonly delivered?: boolean }) => {
      if (!bridge.hasPendingCommit(attemptId)) return;
      const liveOwner = ports.taskWriteAdmission.readOwnerStamp();
      const sameOwner =
        Boolean(ownerAtArm.dataOwnerId) &&
        liveOwner.dataOwnerId === ownerAtArm.dataOwnerId &&
        liveOwner.ownerGeneration === ownerAtArm.ownerGeneration;
      if (
        reply?.delivered === true &&
        shouldCommit() &&
        sameOwner &&
        !request.signal.aborted &&
        !ports.hostWriteRefusal() &&
        !ports.taskWriteAdmission.isOwnerBoundaryPending()
      ) {
        bridge.flushPendingCommit(attemptId);
      } else {
        bridge.cancelPendingCommit(attemptId);
      }
    });
  }

  function withReplyCommit<T extends { relaunching: boolean; restartAttempt?: string }>(
    request: HostIpcHandlerContext,
    act: (onFailure: () => Promise<void>) => Promise<T>,
    discardOnFailure: () => Promise<void>,
  ): Promise<T> {
    const bridge = ports.maintenanceBridge;
    const run = async (attemptId?: symbol): Promise<T> => {
      let relaunching = false;
      if (attemptId) armReplyCommit(request, attemptId, () => relaunching);
      try {
        const result = await act(discardOnFailure);
        relaunching = result.relaunching === true;
        if (!relaunching && attemptId) bridge?.cancelPendingCommit(attemptId);
        return result;
      } catch (error) {
        if (attemptId) bridge?.cancelPendingCommit(attemptId);
        await discardOnFailure();
        throw error;
      }
    };
    return bridge ? bridge.withCommitAttempt((attemptId) => run(attemptId)) : run();
  }

  const workspaceMaintenancePickers: WorkspaceMaintenancePickersPort = {
    chooseWorkspaceMigrationTarget(
      botId: string,
      useDefault: boolean,
      request: HostIpcHandlerContext,
    ): Promise<WorkspaceMigrationChooseTargetResult> {
      localSessionOnly();
      return ensureCoordinator().coordinator.chooseTarget(botId, useDefault, request);
    },
  };

  const workspaceMaintenanceWrites: WorkspaceMaintenanceWritesPort = {
    scheduleWorkspaceMigration(
      input: WorkspaceMigrationScheduleInput,
      request: HostIpcHandlerContext,
    ): Promise<WorkspaceMigrationScheduleResult> {
      localSessionOnly();
      const { coordinator } = ensureCoordinator();
      const binding: { receiptId: string | null } = { receiptId: null };
      return scheduleBinding.run(binding, () =>
        withReplyCommit(
          request,
          async () => {
            const result = await coordinator.schedule(input, request);
            binding.receiptId = null;
            return result;
          },
          async () => {
            const failedReceiptId = binding.receiptId;
            binding.receiptId = null;
            if (failedReceiptId) await ports.maintenanceBridge?.discardRegisteredReceipt(failedReceiptId);
          },
        ),
      );
    },
    restartWorkspaceMigration(botId: string, request: HostIpcHandlerContext): Promise<WorkspaceMigrationRestartResult> {
      localSessionOnly();
      const { coordinator } = ensureCoordinator();
      return withReplyCommit(request, () => coordinator.restart(botId, request), async () => {});
    },
    restartWorkspaceMigrationOutcome(attempt: unknown, request: HostIpcHandlerContext): Promise<WorkspaceMigrationRestartOutcomeResult> {
      localSessionOnly();
      const coordinator = ensureOwnerSlot().coordinator;
      if (!coordinator) unavailable('Workspace restart attempt unavailable');
      return coordinator.restartOutcome(attempt, request);
    },
  };

  return { workspaceMaintenancePickers, workspaceMaintenanceWrites };
}
