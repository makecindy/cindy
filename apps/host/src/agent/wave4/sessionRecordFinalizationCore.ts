import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { forgetProvisionalSession } from '../../../../desktop/src/main/localDb/provisionalSessions.js';
import { removeSessionModelInterface } from '../../../../desktop/src/main/maker-host/session-model-interface.js';
import { removeTurnChangeSetsForSession } from '../../../../desktop/src/main/turn-change-set/store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { assembleAccountRecordOperations } from '../../assembly/account-record-operations-stage5.js';
import type { startHostSharedTasks } from '../../assembly/shared-tasks-stage5.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createAccountRecordSources } from '../account-record-sources.js';
import type { createHostOrca } from '../orca.js';
import type { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createRecordFinalization } from './recordFinalization.js';

export const SESSION_RECORD_FINALIZATION_CHANNELS = [
  'local-db:sessions:discard-unused',
  'local-db:sessions:patch-meta',
  'local-db:sessions:project-archive',
] as const;

export type SessionRecordFinalizationChannel = (typeof SESSION_RECORD_FINALIZATION_CHANNELS)[number];

export type SessionRecordFinalizationWriteLease = {
  readonly profile: string;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
};

export interface SessionRecordFinalizationGeneration {
  readonly owner: HostIpcOwnerStamp;
  readonly database: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  readonly originalLease: SessionRecordFinalizationWriteLease;
}

type SharedTaskDeletion = Pick<Awaited<ReturnType<typeof startHostSharedTasks>>, 'withSessionDeletion'>;

const OPEN_SHARED_TASK_SQL = `SELECT 1 AS open FROM shared_task_events AS source
  WHERE source.session_id = ? AND NOT EXISTS (
    SELECT 1 FROM shared_task_events AS closed WHERE closed.shared_task_id = source.shared_task_id AND closed.terminal = 1
  ) LIMIT 1`;

export function createSessionSharedClosure(
  database: SessionRecordFinalizationGeneration['database'],
  live: () => SharedTaskDeletion | null | undefined,
): SharedTaskDeletion & { assertClosable(id: string, check: () => void): Promise<void> } {
  async function assertNoOpenShare(id: string, check: () => void) {
    check();
    let rows: readonly unknown[];
    try {
      rows = await database.client.query<{ open: number }>(OPEN_SHARED_TASK_SQL, [id]);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'Shared task state unavailable');
    }
    check();
    if (rows.length > 0) throwIpcError('PRECONDITION_FAILED', 'Shared task service unavailable for this task');
  }
  return Object.freeze({
    async assertClosable(id: string, check: () => void) {
      if (live()) return;
      await assertNoOpenShare(id, check);
    },
    async withSessionDeletion<T>(
      caller: Parameters<SharedTaskDeletion['withSessionDeletion']>[0],
      id: string,
      remove: (check: () => void) => Promise<T>,
    ): Promise<T> {
      const writer = live();
      if (writer) return writer.withSessionDeletion(caller, id, remove);
      const check = () => caller.assertCurrent();
      await assertNoOpenShare(id, check);
      return remove(check);
    },
  });
}

export interface SessionRecordFinalizationCentralPorts {
  readonly sharedTasks: SharedTaskDeletion;
  readonly worktrees: Pick<ReturnType<typeof createHostWorktreeLifecycle>, 'captureRecordRecycle'>;
  readonly orca: Pick<ReturnType<typeof createHostOrca>, 'endTeam'>;
  readonly acknowledgeSessionRead: (id: string, intent: 'explicit') => Promise<unknown> | void;
  readonly clearSessionIntent: (id: string) => void;
  readonly busyForArchive?: (sessionId: string) => boolean;
}

export type SessionRecordFinalizationMissingCapability =
  | 'captureWave4'
  | 'eventHub'
  | 'admission'
  | 'busy.forArchive'
  | 'drainHistories'
  | 'closeRuntime'
  | 'disposeSession'
  | 'pinned'
  | 'markManuallyRenamed'
  | 'worktrees.captureRecordRecycle'
  | 'orca.endTeam'
  | 'acknowledgeSessionRead'
  | 'clearSessionIntent';

export type SessionRecordFinalizationServices = Pick<
  SharedWiringServices,
  'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'profileDir'
> & {
  readonly captureWave4?: SharedWiringServices['captureWave4'];
  readonly eventHub?: Pick<SharedWiringServices['eventHub'], 'publish'>;
  readonly hostSessionStop?: { readonly busy?: { readonly forArchive?: (sessionId: string) => boolean } };
  readonly inputQueue?: {
    readonly drainHistories?: () => Promise<void>;
    readonly closeRuntime?: Parameters<typeof createRecordFinalization>[0]['closeRuntime'];
    readonly disposeSession?: (id: string, options: { deleted: true }) => Promise<unknown>;
  };
  readonly hostAutoTitle?: { readonly markManuallyRenamed?: (id: string) => void };
  readonly hostTaskSummary?: { readonly pinned?: (id: string) => void };
  readonly resolveFinalizationPorts?: (
    generation: SessionRecordFinalizationGeneration,
  ) => Partial<SessionRecordFinalizationCentralPorts> | null | undefined;
  readonly recordFinalizationFactory?: typeof createRecordFinalization;
};

export type SessionRecordFinalizationPortsResolver = (
  generation: SessionRecordFinalizationGeneration,
) => Partial<SessionRecordFinalizationCentralPorts> | null | undefined;

const generations = new WeakMap<SessionRecordFinalizationGeneration['database'], SessionRecordFinalizationPortsResolver>();

export function publishSessionRecordFinalizationPorts(
  database: SessionRecordFinalizationGeneration['database'],
  resolve: SessionRecordFinalizationPortsResolver,
): () => void {
  generations.set(database, resolve);
  return () => {
    if (generations.get(database) === resolve) generations.delete(database);
  };
}

export function resolveSessionRecordFinalizationPorts(generation: SessionRecordFinalizationGeneration) {
  return generations.get(generation.database)?.(generation) ?? null;
}

function resolverOf(ports: SessionRecordFinalizationServices): SessionRecordFinalizationPortsResolver {
  return ports.resolveFinalizationPorts ?? resolveSessionRecordFinalizationPorts;
}

export interface SessionRecordFinalizationReadiness {
  readonly ready: boolean;
  readonly missing: readonly SessionRecordFinalizationMissingCapability[];
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Session record finalization request expired');
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Operation unavailable in session record finalization');
}

function readLease(ports: SessionRecordFinalizationServices): SessionRecordFinalizationWriteLease | null | undefined {
  return ports.sessionControlAdmission?.current() ?? ports.admission;
}

export function inspectSessionRecordFinalizationReadiness(
  ports: SessionRecordFinalizationServices,
  generation?: SessionRecordFinalizationGeneration,
): SessionRecordFinalizationReadiness {
  const missing: SessionRecordFinalizationMissingCapability[] = [];
  if (typeof ports.captureWave4 !== 'function') missing.push('captureWave4');
  if (typeof ports.eventHub?.publish !== 'function') missing.push('eventHub');
  const lease = generation?.originalLease ?? readLease(ports);
  if (!lease) missing.push('admission');
  if (typeof ports.inputQueue?.drainHistories !== 'function') missing.push('drainHistories');
  if (typeof ports.inputQueue?.closeRuntime !== 'function') missing.push('closeRuntime');
  if (typeof ports.inputQueue?.disposeSession !== 'function') missing.push('disposeSession');
  if (typeof ports.hostTaskSummary?.pinned !== 'function') missing.push('pinned');
  if (typeof ports.hostAutoTitle?.markManuallyRenamed !== 'function') missing.push('markManuallyRenamed');

  const resolved = generation ? resolverOf(ports)(generation) : undefined;
  const busyForArchive = resolved?.busyForArchive ?? ports.hostSessionStop?.busy?.forArchive;
  if (typeof busyForArchive !== 'function') missing.push('busy.forArchive');
  if (typeof resolved?.worktrees?.captureRecordRecycle !== 'function') missing.push('worktrees.captureRecordRecycle');
  if (typeof resolved?.orca?.endTeam !== 'function') missing.push('orca.endTeam');
  if (typeof resolved?.acknowledgeSessionRead !== 'function') missing.push('acknowledgeSessionRead');
  if (typeof resolved?.clearSessionIntent !== 'function') missing.push('clearSessionIntent');

  return Object.freeze({ ready: missing.length === 0, missing: Object.freeze(missing) });
}

export function createSessionRecordFinalizationExecutor(ports: SessionRecordFinalizationServices) {
  return async function executeSessionRecordFinalization(
    request: HostIpcHandlerContext,
    channel: SessionRecordFinalizationChannel,
    args: readonly unknown[],
  ): Promise<unknown> {
    if (getDeviceLinkInvokeContext()) {
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    }
    if (request.caller !== 'local' || !request.callerDocument || !request.registerReplyCheck || !request.assertCallerAuthorized) {
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    }
    const resolve = resolverOf(ports);
    const authority = ports.taskWriteAdmission;
    const initialOwner = authority.readOwnerStamp();
    const initialLease = readLease(ports);
    const initialDatabase = getCurrentDbClientSnapshot();
    const captured = ports.captureWave4?.(request);
    const grant = captured?.scope;
    if (!initialOwner?.dataOwnerId || !initialLease || !initialDatabase || !grant) {
      throwIpcError('PRECONDITION_FAILED', 'Original session record writer unavailable');
    }
    if (initialOwner.dataOwnerId !== request.owner.dataOwnerId || initialOwner.ownerGeneration !== request.owner.ownerGeneration) {
      expired();
    }

    const generation: SessionRecordFinalizationGeneration = Object.freeze({
      owner: Object.freeze({ ...initialOwner }),
      database: initialDatabase,
      originalLease: initialLease,
    });
    const readiness = inspectSessionRecordFinalizationReadiness(ports, generation);
    if (!readiness.ready) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Missing session record finalization capabilities: ' + readiness.missing.join(', '));
    }

    const central = resolve(generation);
    const hub = ports.eventHub;
    const busyForArchive = central?.busyForArchive ?? ports.hostSessionStop?.busy?.forArchive;
    const drainHistories = ports.inputQueue?.drainHistories;
    const closeRuntime = ports.inputQueue?.closeRuntime;
    const disposeSession = ports.inputQueue?.disposeSession;
    const pinned = ports.hostTaskSummary?.pinned;
    const markManuallyRenamed = ports.hostAutoTitle?.markManuallyRenamed;
    const sharedTasks = createSessionSharedClosure(initialDatabase, () => resolve(generation)?.sharedTasks);
    const worktrees = central?.worktrees;
    const orca = central?.orca;
    const acknowledgeSessionRead = central?.acknowledgeSessionRead;
    const clearSessionIntent = central?.clearSessionIntent;
    if (!hub || !busyForArchive || !drainHistories || !closeRuntime || !disposeSession || !pinned || !markManuallyRenamed ||
        !worktrees || !orca || !acknowledgeSessionRead || !clearSessionIntent) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Session record finalization ports unavailable');
    }

    const isSharedCurrent = () => {
      const latest = resolve(generation);
      return latest?.worktrees === worktrees
        && latest?.orca === orca
        && getCurrentDbClientSnapshot() === initialDatabase;
    };

    const assertDeliveryCurrent = () => {
      grant.assertCurrent();
      if (readLease(ports) !== initialLease) expired();
      if (typeof initialLease.assertDeliveryCurrent === 'function') initialLease.assertDeliveryCurrent();
      else initialLease.assertCurrent();
    };

    const boundLease: SessionRecordFinalizationWriteLease = {
      profile: initialLease.profile,
      assertDeliveryCurrent,
      assertCurrent() {
        assertDeliveryCurrent();
        grant.assertBeforeCommit();
        authority.assertWritable();
        initialLease.assertCurrent();
        if (!isSharedCurrent()) expired();
      },
    };

    const publish = (event: Record<string, unknown>) => {
      assertDeliveryCurrent();
      const owner = authority.readOwnerStamp();
      if (!owner || owner.dataOwnerId !== initialOwner.dataOwnerId || owner.ownerGeneration !== initialOwner.ownerGeneration) {
        expired();
      }
      hub.publish({ ...event, ownerStamp: owner });
    };

    const source = createAccountRecordSources({
      profileDir: ports.profileDir,
      lease: () => (readLease(ports) === initialLease ? boundLease : null),
      profileHoldGeneration: () => authority.profileHoldGeneration(),
      assertWritable: () => boundLease.assertCurrent(),
      publish,
    });

    const current = () => (isSharedCurrent() ? source.current() : null);

    const buildFinalization = ports.recordFinalizationFactory ?? createRecordFinalization;
    const finalization = buildFinalization({
      current,
      busy: id => Boolean(busyForArchive(id)),
      publish,
      worktrees,
      orca,
      shared: sharedTasks,
      markManuallyRenamed: id => markManuallyRenamed(id),
      closeRuntime,
      pinned: id => pinned(id),
      drainHistories: () => drainHistories(),
      async clearAttention(id, intent) {
        boundLease.assertCurrent();
        await acknowledgeSessionRead(id, intent);
        boundLease.assertCurrent();
      },
      async softDelete(id, check) {
        check();
        await disposeSession(id, { deleted: true });
        check();
        clearSessionIntent(id);
        forgetProvisionalSession(id);
        removeSessionModelInterface(id);
        await removeTurnChangeSetsForSession(id);
      },
    });

    const target = finalization(channel, {
      document: grant.registration,
      origin: 'document',
      signal: grant.signal,
      sharedTask: false,
      registerReplyCheck: check => request.registerReplyCheck!(check),
      assertAuthorized(name) {
        if (name !== channel) expired();
        request.assertCallerAuthorized!();
        grant.assertCurrent();
      },
    });

    const actions = assembleAccountRecordOperations(current, () => ({
      records: {
        ...target.records,
        projectAccess: source.projectAccess,
        assertTopicWriter: unsupported,
        ensureTopic: unsupported,
        listTopics: unsupported,
        updateProfile: unsupported,
        approveAdditions: unsupported,
        generateDraft: unsupported,
        generateAvatar: unsupported,
      },
      shares: { prepareUnlock: unsupported, cancel: unsupported, commit: unsupported, observeCommitted: unsupported },
      outbox: { now: Date.now, withMediaLock: unsupported, assertMediaAvailable: unsupported },
    }));

    return Reflect.apply(actions.attach(target.caller)[channel], undefined, [...args]);
  };
}
