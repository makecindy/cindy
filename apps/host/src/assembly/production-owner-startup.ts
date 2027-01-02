import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { forgetProvisionalSession } from '../../../desktop/src/main/localDb/provisionalSessions.js';
import { removeSessionModelInterface } from '../../../desktop/src/main/maker-host/session-model-interface.js';
import { removeTurnChangeSetsForSession } from '../../../desktop/src/main/turn-change-set/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createAccountRecordSources } from '../agent/account-record-sources.js';
import { captureSharedTaskDeletion } from '../agent/wave4/deviceOpsBridge.js';
import { createProductionOwnerPorts, type ProductionOwnerInputs } from '../agent/wave4/productionOwnerPorts.js';
import { createRecordFinalization, type RecordFinalizationSources } from '../agent/wave4/recordFinalization.js';
import { publishSessionRecordFinalizationPorts } from '../agent/wave4/sessionRecordFinalizationCore.js';
import type { Wave4OwnerSources } from '../agent/wave4/runtimeOwners.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { RequestDocumentScope } from './request-document.js';

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Production owner runtime unavailable');
}

export type ProductionOwnerStartupInputs = Pick<ProductionOwnerInputs, 'owner' | 'originalLease' | 'database' | 'realm' | 'graph' |
  'queue' | 'current' | 'regional' | 'localRooms' | 'registerWave4OwnerPorts' | 'onCompensationError' | 'iconPartition'> & {
  captureWave4: NonNullable<ProductionOwnerInputs['deviceHistoryQuery']>;
  accountDeletionCommit?: Omit<NonNullable<ProductionOwnerInputs['accountDeletionCommit']>, 'registeredDocument'>;
  worktrees: RecordFinalizationSources['worktrees'];
  sharedTasks?: RecordFinalizationSources['shared'];
  captureSharedTasks?(): RecordFinalizationSources['shared'] | undefined;
  finalization: Omit<RecordFinalizationSources, 'current' | 'busy' | 'publish' | 'shared' | 'worktrees'>;
  assertWritable(): void;
};

export function completeProductionOwnerStartup(complete: (sources: Wave4OwnerSources) => void,
  sources: Wave4OwnerSources, input: ProductionOwnerStartupInputs) {
  const { originalLease, worktrees, captureSharedTasks, queue, current, assertWritable, database } = input;
  const sharedTasks = captureSharedTasks ? captureSharedTasks() : input.sharedTasks;
  const { accountDeletionCommit: deletion, captureWave4: capture } = input;
  if (deletion && sources.batch?.account?.deletion) unavailable();
  const documents = new WeakMap<HostIpcHandlerContext, RequestDocumentScope['registration']>();
  const accountDeletionCommit = deletion && {
    ...deletion,
    registeredDocument(request: HostIpcHandlerContext) {
      if (getDeviceLinkInvokeContext()) return null;
      const original = documents.get(request);
      if (original) return original;
      const grant = capture(request)?.scope;
      if (!grant) return null;
      grant.assertCurrent();
      documents.set(request, grant.registration);
      return grant.registration;
    },
  };
  const second = sources.second ?? unavailable();
  const { publish } = second;
  const records = createAccountRecordSources({
    profileDir: originalLease.profile, assertWritable, publish,
    lease: () => current()?.originalLease === originalLease ? originalLease : unavailable(),
    profileHoldGeneration: () => queue.profileHoldGeneration(),
  });
  const recordFinalization = sharedTasks && createRecordFinalization({
    ...input.finalization, shared: sharedTasks, worktrees, busy: second.records.busy, publish,
    current: () => sources.current() && current()?.database === database &&
      (!captureSharedTasks || captureSharedTasks() === sharedTasks) ? records.current() : null,
  });
  if (!sources.current() || current()?.originalLease !== originalLease) unavailable();
  originalLease.assertCurrent();
  complete(sources);
  return createProductionOwnerPorts({
    ...input, accountDeletionCommit, deviceHistoryQuery: capture,
    marketBackgroundSync: Boolean(sources.batch?.market?.publish && sources.batch.market.plugins),
    recordEffects: { publish }, recordRecycle: worktrees.captureRecordRecycle, recordFinalization,
  });
}

export interface HostProductionOwnerStartup {
  ownerId: string;
  accountEpoch: number;
  accountRealm: string | null | undefined;
  fallbackRegion(): string;
  startupLease: ProductionOwnerInputs['originalLease'] | null;
  originalDatabase: ProductionOwnerInputs['database'] | null;
  originalGraph: ProductionOwnerInputs['graph'];
  readCurrent(): { graph: ProductionOwnerInputs['graph']; lease: ProductionOwnerInputs['originalLease'] | null };
  queue: ProductionOwnerInputs['queue'];
  worktrees(): RecordFinalizationSources['worktrees'];
  assertWritable(): void;
  registerWave4OwnerPorts: ProductionOwnerInputs['registerWave4OwnerPorts'];
  captureWave4: NonNullable<ProductionOwnerInputs['deviceHistoryQuery']>;
  onCompensationError: NonNullable<ProductionOwnerInputs['onCompensationError']>;
  iconPartition: NonNullable<ProductionOwnerInputs['iconPartition']>;
  orca: RecordFinalizationSources['orca'];
  drainHistories: RecordFinalizationSources['drainHistories'];
  closeRuntime: RecordFinalizationSources['closeRuntime'];
  disposeSession(id: string, options: { deleted: true }): Promise<unknown>;
  clearSessionIntent(id: string): void;
  pinned: RecordFinalizationSources['pinned'];
  markManuallyRenamed: RecordFinalizationSources['markManuallyRenamed'];
  acknowledgeSessionRead(id: string, intent: Parameters<RecordFinalizationSources['clearAttention']>[1]): Promise<unknown> | void;
  regional?: ProductionOwnerInputs['regional'];
  localRooms?: ProductionOwnerInputs['localRooms'];
  sharedTasks?: RecordFinalizationSources['shared'];
}

export function startHostProductionOwner(
  complete: (sources: Wave4OwnerSources) => void,
  sources: Wave4OwnerSources,
  input: HostProductionOwnerStartup,
) {
  const { startupLease, originalDatabase, originalGraph, queue } = input;
  if (!startupLease || !originalDatabase) {
    complete(sources);
    return undefined;
  }
  const generation = {
    originalLease: startupLease,
    database: originalDatabase,
    graph: originalGraph,
    queue,
    owner: { dataOwnerId: input.ownerId, ownerGeneration: input.accountEpoch },
    realm: input.accountRealm ?? input.fallbackRegion(),
  };
  const active = () => {
    const live = input.readCurrent();
    return sources.current() && live.graph === originalGraph && live.lease === startupLease ? generation : null;
  };
  const retired = (): never => throwIpcError('PRECONDITION_FAILED', 'Record owner retired');
  const worktrees = input.worktrees();
  const central = Object.freeze({
    worktrees,
    orca: input.orca,
    async acknowledgeSessionRead(id: string, intent: 'explicit') {
      if (!active()) retired();
      await input.acknowledgeSessionRead(id, intent);
    },
    clearSessionIntent(id: string) {
      if (!active()) retired();
      input.clearSessionIntent(id);
    },
  });
  publishSessionRecordFinalizationPorts(originalDatabase, request => {
    const { owner } = generation;
    if (!active() || request.database !== originalDatabase || request.owner.dataOwnerId !== owner.dataOwnerId ||
        request.owner.ownerGeneration !== owner.ownerGeneration) return null;
    return { ...central, sharedTasks: input.sharedTasks ?? captureSharedTaskDeletion(generation) };
  });
  return completeProductionOwnerStartup(complete, sources, {
    ...generation,
    current: active,
    worktrees,
    assertWritable: input.assertWritable,
    registerWave4OwnerPorts: input.registerWave4OwnerPorts,
    captureWave4: input.captureWave4,
    onCompensationError: input.onCompensationError,
    iconPartition: input.iconPartition,
    regional: input.regional,
    localRooms: input.localRooms,
    sharedTasks: input.sharedTasks,
    captureSharedTasks: input.sharedTasks ? undefined : () => captureSharedTaskDeletion(generation),
    finalization: {
      orca: input.orca,
      drainHistories: input.drainHistories,
      closeRuntime: input.closeRuntime,
      pinned: input.pinned,
      markManuallyRenamed: input.markManuallyRenamed,
      async clearAttention(id, intent) {
        if (!active()) throwIpcError('PRECONDITION_FAILED', 'Record owner retired');
        await input.acknowledgeSessionRead(id, intent);
      },
      async softDelete(id, check) {
        check();
        await input.disposeSession(id, { deleted: true });
        check();
        input.clearSessionIntent(id);
        forgetProvisionalSession(id);
        removeSessionModelInterface(id);
        await removeTurnChangeSetsForSession(id);
      },
    },
  });
}
