import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { MaintenanceWindowRole } from '../../../../desktop/src/main/localDb/maintenanceDirectoryPickerCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  cancelWorkspaceMove,
  workspaceMoveStatus,
  type WorkspaceMaintenanceCheck,
} from '../../../../desktop/src/main/workspace-migration/service.js';
import type {
  WorkspaceMigrationRestartOutcomeResult,
  WorkspaceMigrationRestartResult,
  WorkspaceMigrationScheduleInput,
  WorkspaceMigrationScheduleResult,
  WorkspaceMigrationStatus,
} from '../../../../desktop/src/shared/workspaceMigration.js';
import type { MaintenanceStopOutcome } from './hostMaintenanceBootstrapCore.js';
import { assertMaintenanceDelivery } from '../../assembly/maintenance-import-stage5.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import {
  createFixedMaintenanceControl,
  type MaintenanceControlView,
} from '../../maintenance-control.js';
import type {
  createMaintenanceEvidenceStore,
  MaintenanceGeneration,
  MaintenanceMachine,
} from '../../maintenance-exit-proof.js';
import { createMaintenanceWriterCheck, type BoundReceipt } from '../../maintenance-launch.js';
import {
  createObservedRegistration,
  type MaintenanceTreePlatform,
  type prepareTreeObservation,
} from '../../maintenance-observer.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';
import {
  assertAllowedInputKeys,
  capturePhysicalDirectoryIdentity,
  type MaintenanceDirectoryGrantStore,
  type PlatformDirectoryPickResult,
} from './maintenanceDirectoryGrantCore.js';
import { createWorkspaceJobOwner, type WorkspaceJobPorts } from './workspaceJobOwner.js';

type ConfirmationsPort = Pick<
  ReturnType<typeof createHostConfirmations>,
  'captureDocument' | 'confirmDocument'
>;

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export interface WorkspaceMigrationWriteCoordinatorPorts extends WorkspaceJobPorts {
  confirmations: Pick<ConfirmationsPort, 'captureDocument'>;
  directoryGrants?: MaintenanceDirectoryGrantStore;
  stopOutcome?(): Promise<MaintenanceStopOutcome> | undefined;
}

const MAX_RESTART_ATTEMPTS = 8;

export function createWorkspaceMigrationWriteCoordinator(
  ports: WorkspaceMigrationWriteCoordinatorPorts,
) {
  const profile = realpathSync.native(ports.profileDir);
  const lease = ports.lease() ?? unavailable('Workspace maintenance writer unavailable');
  const db = getCurrentDbClientSnapshot() ?? unavailable('Workspace database unavailable');
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  const ownerId = dataOwnerId ?? unavailable('Workspace owner unavailable');
  const scopeKey = activeOwnerScopeKey();
  const ownerRoot = ownerScopedUserDataPath();
  type ChooseTargetState = {
    ctx: HostIpcHandlerContext;
    document: RequestDocumentScope;
    botId: string;
    windowRole: MaintenanceWindowRole;
    picked?: PlatformDirectoryPickResult;
  };
  const activeChoose = new AsyncLocalStorage<ChooseTargetState>();
  const jobs = createWorkspaceJobOwner(
    ports.directoryGrants
      ? {
          ...ports,
          async selectTargetParentDirectory(action) {
            const state = activeChoose.getStore();
            if (!state || state.document.registration !== action.registration) {
              unavailable('Workspace target directory picker scope mismatch');
            }
            const picked = await ports.directoryGrants!.chooseViaPlatformBridge({
              purpose: 'workspace-migration',
              ctx: state.ctx,
              document: state.document,
              expectedWindowRole: state.windowRole,
              botId: state.botId,
              assertCurrent: action.assertCurrent,
            });
            if (picked.cancelled) return null;
            state.picked = picked;
            return {
              registration: action.registration,
              parent: picked.directory.canonicalPath,
            };
          },
        }
      : ports,
  );
  let closed = false;
  let writeTail: Promise<void> = Promise.resolve();
  const pending = new Set<Promise<unknown>>();
  const lifetime = new AbortController();
  const restartAttempts = new Map<string, {
    readonly registration: RequestDocumentScope['registration'];
    readonly role: MaintenanceWindowRole;
    readonly outcome: Promise<MaintenanceStopOutcome>;
  }>();

  function withRestartAttempt<T extends { relaunching: boolean; restartRefused?: true }>(
    reply: T,
    pre: { readonly document: RequestDocumentScope; readonly role: MaintenanceWindowRole },
  ): Omit<T, 'restartRefused'> & { restartAttempt?: string } {
    const { restartRefused, ...result } = reply;
    const outcome = restartRefused
      ? Promise.resolve<MaintenanceStopOutcome>('refused')
      : result.relaunching ? ports.stopOutcome?.() : undefined;
    if (!outcome) return result;
    const restartAttempt = randomUUID();
    restartAttempts.set(restartAttempt, { registration: pre.document.registration, role: pre.role, outcome });
    for (const key of restartAttempts.keys()) {
      if (restartAttempts.size <= MAX_RESTART_ATTEMPTS) break;
      restartAttempts.delete(key);
    }
    return { ...result, restartAttempt };
  }

  function retire() {
    closed = true;
    lifetime.abort();
    restartAttempts.clear();
    jobs.close();
  }

  function track<T>(work: () => Promise<T>): Promise<T> {
    if (closed) unavailable('Workspace maintenance writer retired');
    const task = work();
    pending.add(task);
    return task.finally(() => {
      pending.delete(task);
    });
  }

  function withWriteLock<T>(run: () => Promise<T>): Promise<T> {
    const next = writeTail.then(() => {
      if (closed) unavailable('Workspace maintenance writer retired');
      return run();
    });
    writeTail = next.then(() => undefined, () => undefined);
    return track(() => next);
  }

  function captureDocument(ctx: HostIpcHandlerContext) {
    if (closed || isDeviceLinkInvoke() || ctx.caller !== 'local') {
      throwIpcError('PERMISSION_DENIED', 'Local session document required');
    }
    const document = ports.confirmations.captureDocument(
      ctx,
      () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp()),
      {
        assertCurrent() {
          if (closed || ports.lease() !== lease || getCurrentDbClientSnapshot() !== db) {
            unavailable('Workspace maintenance context retired');
          }
          assertMaintenanceDelivery(lease);
        },
      },
    );
    if (!document) unavailable('Original workspace maintenance document unavailable');
    return document;
  }

  function captureRequest(ctx: HostIpcHandlerContext, requireWritable: boolean) {
    if (!ctx.assertCallerAuthorized || !ctx.registerReplyCheck) {
      unavailable('Reply validation unavailable');
    }
    const document = captureDocument(ctx);
    const { registration } = document;
    const life = getHostDocumentLifetime(ctx);
    const role = ports.documentRole(registration.document);
    const signal = AbortSignal.any([life, document.signal, registration.signal, ctx.signal]);
    const admitted = captureHostTaskWriteAdmission(ports.taskWriteAdmission, {
      owner: ctx.owner,
      signal,
    });
    const homes = ports.homes();
    const assertDelivery = () => {
      if (
        closed ||
        signal.aborted ||
        ctx.caller !== 'local' ||
        isDeviceLinkInvoke() ||
        !ctx.assertCallerAuthorized ||
        (role !== 'main' && role !== 'secondary') ||
        ports.documentRole(registration.document) !== role ||
        ctx.callerDocument !== registration.document ||
        getHostDocumentLifetime(ctx) !== life ||
        isAppSessionBoundaryPending() ||
        activeOwnerScopeKey() !== scopeKey ||
        ownerScopedUserDataPath() !== ownerRoot ||
        [registration.owner, ctx.owner].some(
          (s) => s.dataOwnerId !== ownerId || s.ownerGeneration !== ownerGeneration,
        ) ||
        lease.profile !== profile ||
        ports.lease() !== lease ||
        realpathSync.native(getUserDataDir()) !== profile ||
        db.userId !== ownerId ||
        getCurrentDbClientSnapshot() !== db
      ) {
        unavailable('Workspace maintenance context changed or unavailable');
      }
      document.assertCurrent();
      ctx.assertCallerAuthorized();
      assertMaintenanceDelivery(lease);
    };
    const assertWritable = (botId?: string) => {
      assertDelivery();
      if (!homes || ports.homes() !== homes) {
        unavailable('Buddy workspace registry unavailable');
      }
      if (botId !== undefined && (homes.isShadowed(botId) || !homes.isHomeHere(botId))) {
        unavailable('Buddy workspace is not owned on this computer');
      }
      lease.assertCurrent();
      admitted();
    };
    ctx.registerReplyCheck(() => {
      try {
        assertDelivery();
        return true;
      } catch {
        return false;
      }
    });
    if (requireWritable) assertWritable();
    else assertDelivery();
    return { document, role: role as MaintenanceWindowRole, assertDelivery, assertWritable };
  }

  return {
    chooseTarget(botId: string, useDefault: boolean, ctx: HostIpcHandlerContext) {
      let pre: ReturnType<typeof captureRequest>;
      try {
        pre = captureRequest(ctx, true);
      } catch (error) {
        return Promise.reject(error);
      }
      return track(async () => {
        pre.assertWritable();
        const chooseState: ChooseTargetState = {
          ctx,
          document: pre.document,
          botId,
          windowRole: pre.role,
        };
        const result = await activeChoose.run(chooseState, () =>
          jobs.forCall(ctx, pre.document).chooseTarget(botId, useDefault),
        );
        pre.assertWritable();
        if ('preview' in result && ports.directoryGrants) {
          const parentPath = path.dirname(result.preview.target);
          if (useDefault) {
            const parentIdentity = capturePhysicalDirectoryIdentity(parentPath);
            ports.directoryGrants.issueGrant({
              grantId: result.preview.grantId,
              purpose: 'workspace-migration',
              ctx,
              registration: pre.document.registration,
              windowId: `default:${pre.document.registration.document}`,
              windowRole: pre.role,
              platformPeerId: null,
              directory: parentIdentity,
              botId,
              targetPath: result.preview.target,
              useDefault: true,
            });
          } else {
            const picked = chooseState.picked;
            if (!picked || picked.directory.canonicalPath !== parentPath) {
              unavailable('Trusted native workspace directory selection missing or changed');
            }
            picked.assertBridgeCurrent();
            ports.directoryGrants.issueGrant({
              grantId: result.preview.grantId,
              purpose: 'workspace-migration',
              ctx,
              registration: pre.document.registration,
              windowId: picked.windowId,
              windowRole: picked.windowRole,
              platformPeerId: picked.platformPeerId,
              directory: picked.directory,
              botId,
              targetPath: result.preview.target,
              useDefault: false,
            });
          }
        }
        return result;
      });
    },
    schedule(
      input: WorkspaceMigrationScheduleInput,
      ctx: HostIpcHandlerContext,
    ): Promise<WorkspaceMigrationScheduleResult> {
      let pre: ReturnType<typeof captureRequest>;
      try {
        assertAllowedInputKeys(input, ['botId', 'grantId', 'restartNow'], 'workspace migration schedule');
        pre = captureRequest(ctx, true);
      } catch (error) {
        return Promise.reject(error);
      }
      return withWriteLock(async () => {
        pre.assertWritable(input.botId);
        const verifiedGrant = ports.directoryGrants
          ? ports.directoryGrants.consumeGrant({
              grantId: input.grantId,
              expectedPurpose: 'workspace-migration',
              ctx,
              registration: pre.document.registration,
              expectedWindowRole: pre.role,
              expectedBotId: input.botId,
              assertCurrent: () => pre.assertWritable(input.botId),
            })
          : undefined;
        const result = await jobs.forCall(ctx, pre.document).schedule(input);
        verifiedGrant?.verifyPhysicalDirectory();
        pre.assertDelivery();
        return withRestartAttempt(result, pre);
      });
    },
    restart(botId: string, ctx: HostIpcHandlerContext): Promise<WorkspaceMigrationRestartResult> {
      let pre: ReturnType<typeof captureRequest>;
      try {
        pre = captureRequest(ctx, true);
      } catch (error) {
        return Promise.reject(error);
      }
      return withWriteLock(async () => {
        pre.assertWritable();
        const result = await jobs.forCall(ctx, pre.document).restart(botId);
        pre.assertDelivery();
        return withRestartAttempt(result, pre);
      });
    },
    async restartOutcome(attempt: unknown, ctx: HostIpcHandlerContext): Promise<WorkspaceMigrationRestartOutcomeResult> {
      if (typeof attempt !== 'string' || !attempt || attempt.length > 128) {
        throwIpcError('INVALID_PARAMS', 'Invalid restart attempt');
      }
      if (closed) unavailable('Workspace maintenance writer retired');
      const pre = captureRequest(ctx, false);
      const entry = restartAttempts.get(attempt);
      if (!entry || entry.registration !== pre.document.registration || entry.role !== pre.role) {
        unavailable('Workspace restart attempt unavailable');
      }
      const signal = AbortSignal.any([lifetime.signal, pre.document.signal, ctx.signal]);
      const aborted = Promise.withResolvers<never>();
      const abort = () => aborted.reject(new Error('Workspace restart attempt retired'));
      if (signal.aborted) abort();
      signal.addEventListener('abort', abort, { once: true });
      try {
        const outcome = await Promise.race([entry.outcome, aborted.promise]);
        pre.assertDelivery();
        return { outcome };
      } catch {
        unavailable('Workspace maintenance context changed or unavailable');
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
    cancel(botId: string, ctx: HostIpcHandlerContext): Promise<WorkspaceMigrationStatus> {
      if (typeof botId !== 'string' || !botId || botId.length > 200 || !teammateFolderName(botId)) {
        return Promise.reject(
          (() => {
            try {
              throwIpcError('INVALID_PARAMS', 'Invalid buddy id');
            } catch (error) {
              return error;
            }
          })(),
        );
      }
      let pre: ReturnType<typeof captureRequest>;
      try {
        pre = captureRequest(ctx, true);
      } catch (error) {
        return Promise.reject(error);
      }
      return withWriteLock(async () => {
        const write = () => pre.assertWritable(botId);
        write();
        const row = await db.client.queryOne<{ status: string }>(
          'SELECT status FROM bot_profiles WHERE id = ?',
          [botId],
        );
        if (!row || row.status === 'deleting') throwIpcError('NOT_FOUND', 'BUDDY_NOT_FOUND');
        write();
        await cancelWorkspaceMove(ownerRoot, botId, write);
        pre.assertDelivery();
        const raw = await workspaceMoveStatus(ownerRoot, botId);
        pre.assertDelivery();
        return {
          botId: raw.botId,
          source: raw.source,
          currentTarget: raw.currentTarget,
          workspaceAvailable: raw.workspaceAvailable,
          startupWarning: raw.startupWarning,
          phase: raw.phase,
          target: raw.target,
          error: raw.error,
          backupRemaining: raw.backupRemaining,
          backup: raw.backup,
          canSchedule: ports.canSchedule(),
        };
      });
    },
    startupProgress(ctx: HostIpcHandlerContext) {
      let pre: ReturnType<typeof captureRequest>;
      try {
        pre = captureRequest(ctx, false);
      } catch (error) {
        return Promise.reject(error);
      }
      return track(async () => {
        pre.assertDelivery();
        const result = await jobs.forCall(ctx, pre.document).startupProgress();
        pre.assertDelivery();
        return result;
      });
    },
    close() {
      retire();
    },
    async drain() {
      retire();
      await writeTail;
      await Promise.allSettled(pending);
    },
  };
}

type Observation = ReturnType<typeof prepareTreeObservation>;
type EvidenceStore = ReturnType<typeof createMaintenanceEvidenceStore>;

export interface WorkspaceMaintenanceHandoverBridgeOptions {
  store: EvidenceStore;
  observation: Observation;
  machine: MaintenanceMachine;
  owner: Pick<MaintenanceTarget['receipt'], 'profileIdentity' | 'ownerId'>;
  currentHost: () => Pick<MaintenanceTarget, 'host' | 'ownerGeneration'>;
  assertCompatibleWriters: () => void;
  waitForEndpointRevocation: MaintenanceTreePlatform['verifyEndpointRevoked'];
  readControlCheck: (receiptId: string) => MaintenanceControlView['check'];
  isCurrentOwner: () => boolean;
  onStopThisInstance: (receiptId: string, bound: BoundReceipt) => void | Promise<void>;
}

export function createWorkspaceMaintenanceHandoverBridge(
  options: WorkspaceMaintenanceHandoverBridgeOptions,
) {
  const registered = new Map<string, { target: MaintenanceTarget; stamp: MaintenanceGeneration; retirement: Promise<boolean> }>();
  let retirementTail: Promise<void> = Promise.resolve();
  const receiptGates = new Map<string, Promise<void>>();
  const register = createObservedRegistration({
    store: options.store,
    observation: options.observation,
    machine: options.machine,
    owner: options.owner,
    currentHost: options.currentHost,
    assertCompatibleWriters: options.assertCompatibleWriters,
    waitForEndpointRevocation: async (target) => {
      const prior = receiptGates.get(target.receipt.receiptId);
      if (prior) await prior;
      return options.waitForEndpointRevocation(target);
    },
    trackRetirement(stamp, retirement) {
      pendingStamp = { stamp, retirement };
    },
  });
  let pendingStamp: { stamp: MaintenanceGeneration; retirement: Promise<boolean> } | undefined;
  let activeStopReceiptId: string | undefined;

  const control = createFixedMaintenanceControl({
    store: options.store,
    async withVerifiedReceipt(receiptId, act) {
      const entry = registered.get(receiptId);
      if (!entry) throwIpcError('PRECONDITION_FAILED', 'Unknown workspace maintenance receipt');
      return act(entry.stamp, () => ({
        target: entry.target,
        check: options.readControlCheck(receiptId),
      }));
    },
    stopThisInstance() {
      const receiptId = activeStopReceiptId;
      if (!receiptId) return;
      const entry = registered.get(receiptId);
      if (!entry) return;
      void options.onStopThisInstance(receiptId, { target: entry.target, stamp: entry.stamp });
    },
  });

  const bindMaintenance: WorkspaceMaintenanceCheck = async (receipt) => {
    pendingStamp = undefined;
    receiptGates.set(receipt.id, retirementTail);
    await register(receipt);
    const tracked = pendingStamp as { stamp: MaintenanceGeneration; retirement: Promise<boolean> } | undefined;
    pendingStamp = undefined;
    if (!tracked) {
      receiptGates.delete(receipt.id);
      throwIpcError('PRECONDITION_FAILED', 'Maintenance exit observation missing');
    }
    retirementTail = tracked.retirement.then(() => undefined, () => undefined);
    const current = options.currentHost();
    const target: MaintenanceTarget = {
      ...current,
      receipt: {
        ...options.owner,
        botId: receipt.botId,
        receiptId: receipt.id,
        registrar: current.host,
      },
    };
    registered.set(receipt.id, { target, stamp: tracked.stamp, retirement: tracked.retirement });
  };

  async function requestControlledRestart(receiptId: string) {
    const entry = registered.get(receiptId);
    if (!entry) throwIpcError('PRECONDITION_FAILED', 'Workspace maintenance receipt not registered');
    const hostInstance = entry.target.host.instanceId;
    const response = Object.assign(new EventEmitter(), { destroyed: false });
    const prepared = await control(
      { receiptId, action: 'prepare' },
      hostInstance,
      response,
      options.isCurrentOwner,
      () => {},
    );
    if (!prepared || prepared.status !== 200 || !('ticket' in prepared.body)) {
      throwIpcError('PRECONDITION_FAILED', 'Workspace maintenance restart preparation refused');
    }
    let committedHook: (() => void) | undefined;
    activeStopReceiptId = receiptId;
    const committed = await control(
      { receiptId, action: 'commit', ticket: prepared.body.ticket },
      hostInstance,
      response,
      options.isCurrentOwner,
      (onCommitted) => {
        committedHook = onCommitted;
      },
    );
    if (!committed || committed.status !== 202 || !committedHook) {
      activeStopReceiptId = undefined;
      throwIpcError('PRECONDITION_FAILED', 'Workspace maintenance restart commit refused');
    }
    committedHook();
    response.emit('finish');
    return {
      accepted: true as const,
      bound: { target: entry.target, stamp: entry.stamp } satisfies BoundReceipt,
      retirement: entry.retirement,
    };
  }

  return {
    bindMaintenance,
    requestControlledRestart,
    getBound(receiptId: string): BoundReceipt | undefined {
      const entry = registered.get(receiptId);
      return entry ? { target: entry.target, stamp: entry.stamp } : undefined;
    },
    getAllBound(): BoundReceipt[] {
      return [...registered.values()].map(({ target, stamp }) => ({ target, stamp }));
    },
    getRetirement(receiptId: string): Promise<boolean> | undefined {
      return registered.get(receiptId)?.retirement;
    },
    getAllRetirements(): Promise<boolean>[] {
      return [...registered.values()].map(({ retirement }) => retirement);
    },
    createSuccessorWriterCheck(resolveSuccessor: (receiptId: string) => BoundReceipt | undefined) {
      return createMaintenanceWriterCheck(options.store, options.machine, resolveSuccessor);
    },
  };
}
