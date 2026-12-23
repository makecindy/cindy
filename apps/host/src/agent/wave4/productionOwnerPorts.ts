import { DL_HISTORY_QUERY_CHANNEL } from '@cindy/device-link';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DispatchHistoryQuery } from '../deviceHistoryQuery.js';
import { createAccountDeletionCommit } from './accountDeletionCommit.js';
import { createIconPartitionRuntime, type IconPartitionPorts } from './iconPartition.js';
import { createRecordEffects, type RecordEffectSources } from './recordEffects.js';
import { createRestoreWorkspace } from './restoreWorkspace.js';
import type { createWave4RuntimeOwners } from './runtimeOwners.js';
import type { SessionRecordLifecycle } from './sessionRecordExecutionRuntime.js';

type Owners = ReturnType<typeof createWave4RuntimeOwners>;
type Register = Owners['registerOwnerPorts'];
type Native = Parameters<Register>[2];
type Deletion = Parameters<typeof createAccountDeletionCommit>[0];

interface Generation {
  owner: Parameters<Register>[0];
  originalLease: Parameters<Register>[1];
  realm: string;
  database: CurrentDbClientSnapshot;
  graph: object | null;
  queue: { profileHoldGeneration(): number };
}

export interface ProductionOwnerInputs extends Generation, Pick<Native,
  'regional' | 'recordFinalization' | 'recordRecycle' | 'commitSignedOut' | 'icons' | 'localRooms' | 'discovery' | 'onClaudeModels' | 'marketBackgroundSync'> {
  current(): Generation | null;
  registerWave4OwnerPorts: Register;
  recordEffects?: RecordEffectSources;
  recordLifecycle?: Omit<SessionRecordLifecycle, 'recycle'>;
  onCompensationError?: Parameters<typeof createRestoreWorkspace>[0];
  iconPartition?: Pick<IconPartitionPorts, 'credentials' | 'outbound'>;
  accountDeletionCommit?: Deletion;
  deviceHistoryQuery?: Owners['capture'];
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Wave 4 owner ports expired');
}

export function createProductionOwnerPorts(inputs: ProductionOwnerInputs) {
  const { originalLease, database, graph, queue, realm, current, accountDeletionCommit, deviceHistoryQuery,
    recordEffects, recordRecycle, recordLifecycle, onCompensationError, iconPartition, regional } = inputs;
  const owner = Object.freeze({ ...inputs.owner });
  const { dataOwnerId, ownerGeneration } = owner;
  const { client, clientEpoch } = database;
  let closed = false;
  const check = () => {
    if (closed || !dataOwnerId || !realm || !Number.isSafeInteger(ownerGeneration) || isAppSessionBoundaryPending()) expired();
    const live = current();
    const stamp = getActiveDataOwnerPushStamp();
    if (!live || live.owner.dataOwnerId !== dataOwnerId || live.owner.ownerGeneration !== ownerGeneration ||
        stamp.dataOwnerId !== dataOwnerId || stamp.ownerGeneration !== ownerGeneration ||
        live.originalLease !== originalLease || live.realm !== realm || live.graph !== graph || live.queue !== queue ||
        live.database !== database || database !== getCurrentDbClientSnapshot() || database.userId !== dataOwnerId ||
        database.client !== client || database.clientEpoch !== clientEpoch) expired();
  };
  const deliver = () => {
    check();
    if (typeof originalLease.assertDeliveryCurrent === 'function') originalLease.assertDeliveryCurrent();
    else originalLease.assertCurrent();
  };
  check();
  originalLease.assertCurrent();
  const profile = originalLease.profile;
  const icons = !inputs.icons && iconPartition
    ? createIconPartitionRuntime({
      ...iconPartition, profile, realm: () => realm,
      current() {
        deliver();
        return { owner: dataOwnerId, ownerGeneration, holdGeneration: queue.profileHoldGeneration() };
      },
    }) : undefined;
  let deletion: ReturnType<typeof createAccountDeletionCommit> | undefined;
  const pending = new Set<Promise<unknown>>();
  async function close() {
    closed = true;
    icons?.close();
    deletion?.close();
    await Promise.allSettled(pending);
  }
  async function track<T>(run: () => Promise<T>) {
    check();
    originalLease.assertCurrent();
    const generation = queue.profileHoldGeneration();
    const result = Promise.resolve().then(() => {
      check();
      originalLease.assertCurrent();
      if (generation !== queue.profileHoldGeneration()) expired();
      return run();
    });
    pending.add(result);
    try { return await result; } finally { pending.delete(result); }
  }
  const dispatchHistoryQuery: DispatchHistoryQuery | undefined = deviceHistoryQuery && (async (request, input) => {
    deliver();
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || context.channel !== DL_HISTORY_QUERY_CHANNEL) return expired();
    const operation = deviceHistoryQuery(request)?.operation('records', DL_HISTORY_QUERY_CHANNEL) ?? expired();
    const result = await operation(input);
    deliver();
    return result;
  });
  try {
    if (accountDeletionCommit) {
      const account = accountDeletionCommit.owner();
      if (account.id !== dataOwnerId || account.epoch !== ownerGeneration || account.realm !== realm ||
          accountDeletionCommit.profileDir !== profile || accountDeletionCommit.admission() !== originalLease) expired();
      deletion = createAccountDeletionCommit({
        ...accountDeletionCommit,
        admission: () => accountDeletionCommit.admission() === originalLease ? originalLease : null,
        assertWritable() { check(); accountDeletionCommit.assertWritable(); },
      });
    }
    const effects = recordEffects && createRecordEffects({ publish: recordEffects.publish.bind(recordEffects) });
    const ports: Native = {
      icons: inputs.icons, iconBinding: icons, commitSignedOut: inputs.commitSignedOut,
      regional, localRooms: inputs.localRooms, discovery: inputs.discovery, onClaudeModels: inputs.onClaudeModels,
      marketBackgroundSync: inputs.marketBackgroundSync,
      effects: effects || recordLifecycle ? { ...effects, ...recordLifecycle } : undefined,
      recordRecycle, recordFinalization: inputs.recordFinalization,
      restoreWorkspace: graph && onCompensationError ? createRestoreWorkspace(onCompensationError) : undefined,
      binding: { assertCurrent: check, close },
    };
    check();
    const dispose = inputs.registerWave4OwnerPorts(owner, originalLease, ports);
    const coordinator = deletion;
    return {
      dispose, dispatchHistoryQuery,
      accountDeletionCommit: coordinator && {
        requestChallenge: (request: Parameters<typeof coordinator.requestChallenge>[0]) =>
          track(() => coordinator.requestChallenge(request)),
        confirm: (request: Parameters<typeof coordinator.confirm>[0], input: unknown) =>
          track(() => coordinator.confirm(request, input)),
        recover: () => track(coordinator.recover),
      },
    };
  } catch (error) {
    void close();
    throw error;
  }
}
