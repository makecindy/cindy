import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { SHARED_TASK_CAPABILITY, type SharedTaskQueueItem } from '@cindy/device-link';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { assertProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { createProjectFromTask, type CreateProjectFromTaskDeps } from '../../../../desktop/src/main/createProjectFromTask.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { SharingVaultCodec } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { SharedTaskInteractionCapture } from '../../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import type { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { isManagedDialogueWorkspace } from '../../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { touchRecentWorkdir, upsertRecentWorkdir } from '../../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import {
  assertReviewSessionPatchAllowed,
  assertSessionWorkspaceKindPatch,
  normalizeSessionWorkingDirPatch,
  prepareSessionWorkingDirMove,
  recordRecentWorkdirForMove,
  relocateClaudeTranscriptsForMove,
  withSessionWorkingDirMoveLocks,
  type SessionWorktreeBindingLookup,
} from '../../../../desktop/src/main/localDb/ipc/sessionWorkingDirMove.js';
import { sessionPatchToRow, sessionToCamel } from '../../../../desktop/src/main/localDb/mapper.js';
import { botSessionLinks, imBindings, orcaTeams, orcaWorkers, sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { withSessionRouteLock } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { createOrcaMemberCommands } from '../../../../desktop/src/main/maker-ipc/orcaMemberCommandsCore.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import {
  validateExistingLocalProjectDirectory,
  validateLocalProjectDirectory,
  withLocalProjectContext,
} from '../../../../desktop/src/main/mcp-integrations/createProjectCore.js';
import { resolveProjectsRoot, validateTaskProject } from '../../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { createProjectsRootStore, PROJECTS_ROOT_SETTINGS_FILE } from '../../../../desktop/src/main/ownerDirectorySettingsCore.js';
import { setProjectHidden } from '../../../../desktop/src/main/sidebarSettingsStoreCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcErrorCode } from '../../../../desktop/src/shared/ipc-errors.js';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { startHostSharedTasks, type SharedTaskCaller, type SharedTaskResources } from '../../assembly/shared-tasks-stage5.js';
import type { createHostDeviceLink } from '../../device-link.js';
import { createHostSharedTaskApi } from '../../shared-tasks.js';
import type { HostOrca } from '../orca.js';
import { cutoverSharedTasks, type SharingTransfer } from '../shared-task-cutover.js';
import type { SharedTaskNetworkPorts } from '../shared-task-network.js';
import { createSharedTaskResources } from '../shared-task-resources.js';
import { createSharedTaskTransport, type SharedTaskTransportPorts } from '../shared-task-transport.js';
import { captureWindow, type OperationAuthority } from '../m10/deviceOperationOrigin.js';
import { createOrcaProjectGrant } from '../m10/orcaProjectGrant.js';
import { registerSharedTaskDeletion, type DeviceOpsPorts } from './deviceOpsBridge.js';

export type TaskSharingChannel = 'shared-task:account' | 'maker:shared-task';
export type TaskSharingScope = {
  readonly registration: DocumentRegistration;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertBeforeCommit(): void;
};

type Check = () => void;
type Lease = NonNullable<ReturnType<DeviceOpsPorts['admission']>>;
type DeviceLinkTransport = NonNullable<ReturnType<ReturnType<typeof createHostDeviceLink>['captureSharedTaskTransport']>>;
type SharedRuntime = Pick<
  Awaited<ReturnType<typeof startHostSharedTasks>>,
  'stop' | 'rollback' | 'maker:shared-task' | 'shared-task:account' | 'authorizeTransport' | 'captureGuestDelegation' | 'openJoined' | 'withSessionDeletion'
>;
type CutoverRuntime = Awaited<ReturnType<typeof cutoverSharedTasks>>;

export interface TaskSharingTransportSource {
  links: SharedTaskTransportPorts['links'];
  routed?: SharedTaskTransportPorts['routed'];
  dispatch: SharedTaskTransportPorts['dispatch'];
  settings: Pick<ReturnType<typeof createDeviceLinkSettingsStore>, 'updateDeviceLinkSetting' | 'readDeviceLinkSettings'>;
  getHello: SharedTaskTransportPorts['getHello'];
  deviceId(): string | null;
  generation(): number;
  hasCapability(capability: string): boolean;
  isOnline(): boolean;
  networkId?(): string | undefined;
  assertCurrent: Check;
  bindSharedTaskHandler?: DeviceLinkTransport['bindSharedTaskHandler'];
}

export interface SharedTasksDirectPorts {
  deviceId(): string | null;
  realm(): 'cn' | 'global';
  credentials(authorize: Check): SharingVaultCodec | null;
  network: SharedTaskNetworkPorts;
  transport(): TaskSharingTransportSource | null;
  invitations?(): readonly string[];
  queue(sessionId: string, clientId: string): (SharedTaskQueueItem & { attachments?: unknown }) | undefined;
  interaction(requestId: string): SharedTaskInteractionCapture | undefined;
  changed(id: string): void;
  refreshFailed(error: unknown): void;
}

export interface TaskSharingPorts {
  profileDir: string;
  admission(): Lease | null;
  profileHoldGeneration(): number;
  assertWritable(): void;
  readOwnerStamp(): HostIpcOwnerStamp;
  isOwnerBoundaryPending(): boolean;
  heldReason: DeviceOpsPorts['heldReason'];
  orca(): Pick<HostOrca, 'workerRoles' | 'workerRolesOwnerId' | 'workerLifecyclePorts' | 'captureMemberRequest' | 'memberPorts' | 'controllerInvoke'> | null;
  captureDeviceAuthority?: DeviceOpsPorts['captureDeviceAuthority'];
  sessionBusy?(): ((sessionId: string) => boolean) | null;
  moveSession?: {
    lookupSessionWorktreeBinding: SessionWorktreeBindingLookup;
    closeIdleSessionForMove(sessionId: string, storedAgentKind: string): Promise<boolean>;
    broadcastRecentWorkdirsChanged(path: string): void;
  };
  publishSessionUpdated?(
    sessionId: string,
    patch: Record<string, unknown>,
    status: string,
    owner: HostIpcOwnerStamp,
  ): void;
  publishProjectAliasesChanged?(owner: HostIpcOwnerStamp): void;
  sharedTasks?: SharedTasksDirectPorts;
  transfer?(): SharingTransfer | null;
  warn?(message: string, meta?: Record<string, unknown>): void;
}

function unavailable(message = 'Task sharing runtime unavailable'): never {
  return throwIpcError('PRECONDITION_FAILED', message);
}

function denied(message = 'Task sharing authority denied'): never {
  return throwIpcError('PERMISSION_DENIED', message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pathKey(dir: string): string {
  const normalized = path.normalize(dir);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function current(fn: Check): boolean {
  try { fn(); return true; } catch { return false; }
}

async function assertSessionMovableHost(
  client: DbClient,
  sessionId: string,
  isSessionRunning: (sessionId: string) => boolean,
  assertCurrent: Check,
): Promise<void> {
  assertCurrent();
  const [target] = await client.drizzle
    .select()
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  assertCurrent();
  if (!target) throwIpcError('NOT_FOUND', 'Task does not exist in this account.');
  if (target.remoteHostId) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote tasks cannot be moved.');
  }
  if (target.status !== 'active') {
    throwIpcError('PRECONDITION_FAILED', 'Only active tasks can be moved.');
  }
  if (target.source === 'review') {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task.');
  }
  const [botLink] = await client.drizzle
    .select({ botId: botSessionLinks.botId })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  assertCurrent();
  if (target.source === 'bot' || botLink) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Bot tasks use their own managed workspace.');
  }
  const workers = await client.drizzle
    .select({ sessionId: orcaWorkers.sessionId })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
    .where(and(eq(orcaTeams.leadSessionId, sessionId), eq(orcaTeams.status, 'active')));
  assertCurrent();
  if (isSessionRunning(sessionId) || workers.some(worker => isSessionRunning(worker.sessionId))) {
    throwIpcError('PRECONDITION_FAILED', 'Running tasks or leads with running workers cannot be moved.');
  }
  const [binding] = await client.drizzle
    .select({ targetSessionId: imBindings.targetSessionId })
    .from(imBindings)
    .where(eq(imBindings.targetSessionId, sessionId))
    .limit(1);
  assertCurrent();
  if (binding) {
    throwIpcError('PRECONDITION_FAILED', 'IM-controlled tasks cannot be moved.');
  }
}

interface ActiveSharing {
  readonly runtime: SharedRuntime;
  readonly transport: ReturnType<typeof createSharedTaskTransport> | null;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly realm: 'cn' | 'global';
  readonly db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  readonly lease: Lease;
  readonly assertRetained?: Check;
  readonly unbindDevice: () => void;
  readonly unregisterDeletion: () => void;
}

export function createTaskSharingCore(ports: TaskSharingPorts) {
  const lifetime = new AbortController();
  let closing = false;
  let retired = false;
  let stopping: Promise<void> | undefined;
  let active: ActiveSharing | undefined;
  let opening: { key: string; promise: Promise<ActiveSharing> } | undefined;

  function windowAuthority(request: HostIpcHandlerContext, grant: TaskSharingScope): OperationAuthority {
    return {
      profileDir: ports.profileDir,
      admission: ports.admission,
      profileHoldGeneration: ports.profileHoldGeneration,
      assertWritable: ports.assertWritable,
      readOwnerStamp: ports.readOwnerStamp,
      isOwnerBoundaryPending: ports.isOwnerBoundaryPending,
      controller: () => null,
      document: ctx => ctx !== request ? null : {
        connection: grant.registration,
        assertCurrent() {
          if (closing || retired) unavailable();
          grant.assertCurrent();
        },
      },
    };
  }

  function startupKey(owner: string, ownerGeneration: number, realm: string, db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>, lease: Lease) {
    return `${owner}\u0000${ownerGeneration}\u0000${realm}\u0000${db.clientEpoch}\u0000${lease.profile}`;
  }

  function assertOwnerRetained(
    owner: string,
    ownerGeneration: number,
    db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>,
    lease: Lease,
  ) {
    if (retired) unavailable();
    if (ports.isOwnerBoundaryPending() || ports.admission() !== lease) unavailable();
    const live = ports.readOwnerStamp();
    if (live.dataOwnerId !== owner || live.ownerGeneration !== ownerGeneration) unavailable('Task sharing owner changed');
    if (getCurrentDbClientSnapshot() !== db) unavailable('Task sharing database changed');
  }

  function assertOwnerLive(
    owner: string,
    ownerGeneration: number,
    db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>,
    lease: Lease,
    published = false,
  ) {
    if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
    assertOwnerRetained(owner, ownerGeneration, db, lease);
    if (published && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else {
      if (ports.heldReason()) unavailable('Profile held');
      lease.assertCurrent();
      ports.assertWritable();
    }
  }

  async function startSharing(): Promise<ActiveSharing> {
    if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
    const transferInput = ports.transfer?.() ?? null;
    if (transferInput) return startFromTransfer(transferInput);
    const direct = ports.sharedTasks;
    if (!direct) unavailable('Shared task ports unavailable');
    const stamp = ports.readOwnerStamp();
    const owner = stamp.dataOwnerId;
    const ownerGeneration = stamp.ownerGeneration;
    const db = getCurrentDbClientSnapshot();
    const lease = ports.admission();
    const realm = direct.realm();
    if (!owner || !db || db.userId !== owner || !lease || ports.isOwnerBoundaryPending()) unavailable();
    assertOwnerLive(owner, ownerGeneration, db, lease);
    const key = startupKey(owner, ownerGeneration, realm, db, lease);
    if (active) {
      if (active.owner === owner && active.ownerGeneration === ownerGeneration && active.realm === realm &&
          active.db === db && active.lease === lease) {
        return active;
      }
      unavailable('Shared task runtime belongs to another owner generation');
    }
    if (opening) {
      if (opening.key !== key) unavailable('Shared task startup already in flight for another owner');
      const ready = await opening.promise;
      assertOwnerLive(owner, ownerGeneration, db, lease, true);
      if (active !== ready) unavailable();
      return ready;
    }
    const flight = (async (): Promise<ActiveSharing> => {
      const transportSource = direct.transport();
      const deviceId = direct.deviceId() ?? transportSource?.deviceId() ?? null;
      if (!transportSource || !deviceId) unavailable('Device link transport unavailable');
      const checkRetained = () => {
        assertOwnerRetained(owner, ownerGeneration, db, lease);
        transportSource.assertCurrent();
      };
      const checkDelivery = () => {
        assertOwnerLive(owner, ownerGeneration, db, lease, true);
        transportSource.assertCurrent();
      };
      const resourceAdmission = {
        profile: lease.profile,
        assertCurrent() {
          if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
          if (ports.heldReason()) unavailable('Profile held');
          lease.assertCurrent();
          ports.assertWritable();
        },
        assertDeliveryCurrent() {
          if (retired) unavailable();
          if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
          else lease.assertCurrent();
        },
      };
      const codec = direct.credentials(checkDelivery);
      if (!codec) unavailable('Shared task credentials unavailable');
      let liveRuntime: SharedRuntime | undefined;
      let builtNetwork: SharedTaskResources['network'] | undefined;
      let transport: ReturnType<typeof createSharedTaskTransport> | null = null;
      let unbindDevice = () => {};
      let unregisterDeletion = () => {};
      let started: SharedRuntime | undefined;
      try {
        const resources = await createSharedTaskResources({
          profile: ports.profileDir,
          owner,
          deviceId,
          admission: resourceAdmission,
          db: db.client,
          credentials: codec,
          settings: transportSource.settings,
          network: direct.network,
          assertLocked: checkRetained,
          assertOwner: checkRetained,
          invitations: () => direct.invitations?.() ?? [],
          queue: direct.queue,
          interaction: direct.interaction,
          changed: direct.changed,
          revoke: (id, member) => { transport?.revoke(id, member); },
          refreshFailed: direct.refreshFailed,
        });
        builtNetwork = resources.network;
        transport = createSharedTaskTransport({
          links: transportSource.links,
          routed: transportSource.routed,
          owner,
          realm,
          deviceId,
          assertCurrent: checkDelivery,
          allowLegacy: () => builtNetwork!.allowLegacy(),
          getHello: transportSource.getHello,
          source: () => createHostSharedTaskApi(ports.profileDir, owner, deviceId, codec, builtNetwork!, checkDelivery),
          runtime: () => liveRuntime,
          networkId: () => transportSource.networkId?.(),
          dispatch: transportSource.dispatch,
        });
        let closedConnection = false;
        const activeTransport = transport;
        started = await startHostSharedTasks({
          ...resources,
          async connect(checkBeforeHello) {
            checkBeforeHello(owner, deviceId, realm);
            if (!transportSource.isOnline() || !transportSource.hasCapability(SHARED_TASK_CAPABILITY)) {
              throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Shared task relay is offline');
            }
            const epoch = transportSource.generation();
            return {
              owner,
              realm,
              deviceId: () => (closedConnection ? null : transportSource.deviceId()),
              generation: () => (closedConnection ? -1 : transportSource.generation() === epoch ? epoch : -1),
              hasCapability: cap => !closedConnection && transportSource.hasCapability(cap),
              scoped: activeTransport.scoped,
              async close() { closedConnection = true; },
            };
          },
        });
        liveRuntime = started;
        checkDelivery();
        const entry: ActiveSharing = {
          runtime: started,
          transport,
          owner,
          ownerGeneration,
          realm,
          db,
          lease,
          unbindDevice: () => unbindDevice(),
          unregisterDeletion: () => unregisterDeletion(),
        };
        const deletion = Object.freeze({
          withSessionDeletion<T>(caller: SharedTaskCaller, sessionId: string, remove: (check: Check) => Promise<T>) {
            if (caller.kind !== 'document' || caller.owner !== owner) unavailable();
            const check = () => {
              if (active !== entry || retired || stopping) unavailable();
              assertOwnerLive(owner, ownerGeneration, db, lease);
              caller.assertCurrent();
            };
            check();
            return started!.withSessionDeletion({ kind: 'document', owner, assertCurrent: check }, sessionId, remove);
          },
        });
        unregisterDeletion = registerSharedTaskDeletion(db, source => {
          if (active !== entry || source.originalLease !== lease || source.realm !== realm ||
              source.owner.dataOwnerId !== owner || source.owner.ownerGeneration !== ownerGeneration) return;
          try { checkDelivery(); return deletion; } catch { return undefined; }
        });
        if (transportSource.bindSharedTaskHandler) {
          unbindDevice = transportSource.bindSharedTaskHandler((peer, raw, assertAuthorized) =>
            pairedSharedTaskCommand(peer, raw, assertAuthorized),
          );
        }
        active = entry;
        return entry;
      } catch (error) {
        unbindDevice();
        unregisterDeletion();
        transport?.dispose();
        await started?.stop().catch(() => {});
        throw error;
      }
    })();
    opening = { key, promise: flight };
    try { return await flight; }
    finally { if (opening?.promise === flight) opening = undefined; }
  }

  async function startFromTransfer(input: SharingTransfer): Promise<ActiveSharing> {
    const db = getCurrentDbClientSnapshot();
    const stamp = ports.readOwnerStamp();
    const lease = ports.admission();
    const owner = input.owner;
    const ownerGeneration = input.ownerGeneration();
    const realm = input.network.realm;
    if (!owner || !db || db.userId !== owner || db.client !== input.db || !lease ||
        stamp.dataOwnerId !== owner || stamp.ownerGeneration !== ownerGeneration) {
      unavailable('Shared task transfer owner mismatch');
    }
    const key = startupKey(owner, ownerGeneration, realm, db, lease);
    if (active) {
      if (active.owner === owner && active.ownerGeneration === ownerGeneration && active.realm === realm &&
          active.db === db && active.lease === lease) {
        return active;
      }
      unavailable('Shared task runtime already active for another owner');
    }
    if (opening) {
      if (opening.key !== key) unavailable('Shared task transfer already in flight');
      return opening.promise;
    }
    const flight = (async (): Promise<ActiveSharing> => {
      const hold = ports.profileHoldGeneration();
      let acquired: Lease | undefined;
      const assertTransfer = () => {
        if (closing || retired || lifetime.signal.aborted || stopping || ports.isOwnerBoundaryPending() ||
            ports.heldReason() || ports.profileHoldGeneration() !== hold || getCurrentDbClientSnapshot() !== db) {
          unavailable('Shared task transfer interrupted');
        }
        input.assertTransfer();
      };
      const assertOwner = () => {
        if (retired || ports.isOwnerBoundaryPending() || getCurrentDbClientSnapshot() !== db) {
          unavailable('Shared task owner changed');
        }
        const live = ports.readOwnerStamp();
        if (live.dataOwnerId !== owner || live.ownerGeneration !== ownerGeneration) unavailable();
        input.assertOwner();
      };
      const transfer: SharingTransfer = input.mode === 'borrowed' ? {
        ...input,
        assertTransfer,
        assertOwner,
        async borrow(check: Check) {
          const loan = await input.borrow(check);
          acquired = loan.admission as Lease;
          return { admission: loan.admission, releaseBorrow: loan.releaseBorrow.bind(loan) };
        },
      } : {
        ...input,
        assertTransfer,
        assertOwner,
        async acquire(check) {
          const admission = await input.acquire(check);
          acquired = admission as Lease;
          return admission;
        },
      };
      const result: CutoverRuntime = await cutoverSharedTasks(transfer);
      if (input.mode === 'borrowed') {
        try {
          assertTransfer();
          result.assertRetained();
          if (!acquired || acquired !== lease) unavailable();
        } catch (error) {
          await result.rollback();
          throw error;
        }
      }
      const retained = () => {
        result.assertRetained();
        if (retired || lifetime.signal.aborted || stopping || ports.admission() !== lease) unavailable();
        if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      };
      const transportSource = ports.sharedTasks?.transport() ?? null;
      let unbindDevice = () => {};
      let unregisterDeletion = () => {};
      const entry: ActiveSharing = {
        runtime: result,
        transport: null,
        owner,
        ownerGeneration,
        realm,
        db,
        lease,
        assertRetained: retained,
        unbindDevice: () => unbindDevice(),
        unregisterDeletion: () => unregisterDeletion(),
      };
      const deletion = Object.freeze({
        withSessionDeletion<T>(caller: SharedTaskCaller, sessionId: string, remove: (check: Check) => Promise<T>) {
          if (caller.kind !== 'document' || caller.owner !== owner) unavailable();
          const check = () => {
            if (active !== entry) unavailable();
            retained();
            assertOwnerLive(owner, ownerGeneration, db, lease);
            caller.assertCurrent();
          };
          check();
          return result.withSessionDeletion({ kind: 'document', owner, assertCurrent: check }, sessionId, remove);
        },
      });
      unregisterDeletion = registerSharedTaskDeletion(db, source => {
        if (active !== entry || source.originalLease !== lease || source.realm !== realm ||
            source.owner.dataOwnerId !== owner || source.owner.ownerGeneration !== ownerGeneration) return;
        try { retained(); return deletion; } catch { return undefined; }
      });
      if (transportSource?.bindSharedTaskHandler) {
        unbindDevice = transportSource.bindSharedTaskHandler((peer, raw, assertAuthorized) =>
          pairedSharedTaskCommand(peer, raw, assertAuthorized),
        );
      }
      active = entry;
      return entry;
    })();
    opening = { key, promise: flight };
    try { return await flight; }
    finally { if (opening?.promise === flight) opening = undefined; }
  }

  async function sharedTaskCommand(
    request: HostIpcHandlerContext,
    grant: TaskSharingScope,
    channel: TaskSharingChannel,
    raw: unknown,
  ) {
    if (retired || stopping) unavailable();
    if (getDeviceLinkInvokeContext()) denied('Local native document required');
    const scope = captureWindow(windowAuthority(request, grant), request);
    const runtimeEntry = active ?? await startSharing();
    if (runtimeEntry.owner !== scope.owner.dataOwnerId || runtimeEntry.ownerGeneration !== scope.owner.ownerGeneration) {
      unavailable('Shared task owner mismatch');
    }
    const deliver: Check = () => {
      if (active !== runtimeEntry || retired || stopping) unavailable('Shared task runtime retired');
      runtimeEntry.assertRetained?.();
      scope.deliver();
    };
    const check: Check = () => {
      deliver();
      if (ports.heldReason()) unavailable('Profile held');
      scope.check();
    };
    request.registerReplyCheck?.(() => current(deliver));
    check();
    const result = await runtimeEntry.runtime[channel]({
      kind: 'document',
      owner: scope.owner.dataOwnerId!,
      assertCurrent: check,
      assertDeliveryCurrent: deliver,
    }, raw);
    deliver();
    return result;
  }

  async function pairedSharedTaskCommand(peer: string, raw: unknown, assertAuthorized: Check) {
    if (retired || stopping) unavailable();
    const origin = getDeviceLinkInvokeContext();
    if (!peer || !origin || origin.sharedTask || origin.controllerDeviceId !== peer) {
      denied('Only the paired account owner can manage shared tasks');
    }
    const runtimeEntry = active;
    if (!runtimeEntry) unavailable('Shared task runtime not started');
    const holdGeneration = ports.profileHoldGeneration();
    const authorize: Check = () => {
      if (retired || stopping || active !== runtimeEntry) unavailable('Shared task runtime retired');
      assertAuthorized();
      runtimeEntry.assertRetained?.();
      if (getDeviceLinkInvokeContext() !== origin || origin.sharedTask || origin.controllerDeviceId !== peer) denied();
      assertOwnerLive(runtimeEntry.owner, runtimeEntry.ownerGeneration, runtimeEntry.db, runtimeEntry.lease, true);
    };
    const authority = ports.captureDeviceAuthority?.(peer, 'write', authorize);
    if (ports.captureDeviceAuthority && !authority) denied('Controller access denied');
    const deliver: Check = () => {
      authorize();
      authority?.assertDeliveryCurrent();
    };
    const check: Check = () => {
      deliver();
      if (ports.heldReason() || ports.profileHoldGeneration() !== holdGeneration) unavailable('Profile held');
      authority?.check();
      assertOwnerLive(runtimeEntry.owner, runtimeEntry.ownerGeneration, runtimeEntry.db, runtimeEntry.lease);
    };
    check();
    const result = await runtimeEntry.runtime['maker:shared-task']({
      kind: 'paired',
      owner: runtimeEntry.owner,
      assertCurrent: check,
      assertDeliveryCurrent: deliver,
    }, raw);
    deliver();
    return result;
  }

  async function authorizeTransport(request: DelegationRequest): Promise<boolean> {
    if (!active || retired || stopping) return false;
    return active.transport ? active.transport.authorizeTransport(request) : active.runtime.authorizeTransport(request);
  }

  function captureGuestDelegation(peer: string): Check {
    if (!active || retired || stopping) unavailable();
    return active.transport ? active.transport.captureGuestDelegation(peer) : active.runtime.captureGuestDelegation(peer);
  }

  async function openJoined(request: HostIpcHandlerContext, grant: TaskSharingScope, sharedTaskId: string) {
    if (retired || stopping) unavailable();
    const scope = captureWindow(windowAuthority(request, grant), request);
    const runtimeEntry = active ?? await startSharing();
    const deliver: Check = () => {
      if (active !== runtimeEntry || retired || stopping) unavailable();
      scope.deliver();
    };
    const check: Check = () => {
      deliver();
      scope.check();
    };
    check();
    const caller: SharedTaskCaller = {
      kind: 'document',
      owner: scope.owner.dataOwnerId!,
      assertCurrent: check,
      assertDeliveryCurrent: deliver,
    };
    const result = runtimeEntry.transport
      ? await runtimeEntry.transport.openJoined(caller, sharedTaskId)
      : await runtimeEntry.runtime.openJoined(caller, sharedTaskId);
    deliver();
    return result;
  }

  async function enableOrca(
    request: HostIpcHandlerContext,
    grant: TaskSharingScope,
    leadSessionIdRaw: unknown,
    optionsRaw: unknown,
  ) {
    if (retired || stopping) unavailable();
    if (getDeviceLinkInvokeContext()) denied('Local native document required');
    if (typeof leadSessionIdRaw !== 'string' || !leadSessionIdRaw.trim()) {
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    }
    if (optionsRaw !== undefined && !isPlainRecord(optionsRaw)) {
      throwIpcError('INVALID_PARAMS', 'Orca options must be an object');
    }
    const leadSessionId = leadSessionIdRaw;
    const body = optionsRaw ?? {};
    const authority = windowAuthority(request, grant);
    const scope = captureWindow(authority, request);
    const orca = ports.orca();
    if (!orca || orca.workerRolesOwnerId !== scope.owner.dataOwnerId) unavailable('Collaboration service unavailable');
    const deliver: Check = () => {
      if (retired || stopping || ports.orca() !== orca) unavailable('Collaboration service retired');
      scope.deliver();
    };
    const check: Check = () => {
      deliver();
      if (ports.heldReason()) unavailable('Profile held');
      scope.check();
    };
    request.registerReplyCheck?.(() => current(deliver));
    check();
    const localProjectRequested =
      body.projectPath !== undefined ||
      body.worktree !== undefined ||
      (body.workingDir !== undefined && !body.executionDeviceId);
    if (body.workerDialogue !== undefined) {
      if (body.workerDialogue !== true || body.workingDir !== undefined || body.projectPath !== undefined ||
          body.worktree !== undefined || body.executionDeviceId !== undefined) {
        throwIpcError('INVALID_PARAMS', 'Worker dialogue requires local execution without project or worktree options');
      }
      const guard = orca.captureMemberRequest(check);
      const commands = createOrcaMemberCommands({
        ...orca.memberPorts,
        async projectOptions() {
          guard();
          return { fields: { workerDialogue: true as const }, async remember() {} };
        },
      }, guard);
      const result = await orca.controllerInvoke(guard, () => commands.enable(request, leadSessionId, body));
      deliver();
      return result;
    }
    if (localProjectRequested) {
      let execute: Awaited<ReturnType<ReturnType<typeof createOrcaProjectGrant>['authorize']>>;
      try {
        execute = await createOrcaProjectGrant(authority).authorize(request, 'maker:session:enable-orca', leadSessionId, body);
      } catch (error) {
        if (error instanceof Error) {
          if (error.message.startsWith('[PERMISSION_DENIED] ')) {
            denied(error.message.slice('[PERMISSION_DENIED] '.length));
          }
          if (error.message.includes('Project directory changed')) {
            denied('Selected project directory changed');
          }
        }
        throw error;
      }
      const guard = orca.captureMemberRequest(check);
      const result = await orca.controllerInvoke(guard, () => execute(orca.memberPorts));
      deliver();
      return result;
    }
    const guard = orca.captureMemberRequest(check);
    const commands = createOrcaMemberCommands({
      ...orca.memberPorts,
      async projectOptions() {
        guard();
        return { fields: {}, async remember() {} };
      },
    }, guard);
    const result = await orca.controllerInvoke(guard, () => commands.enable(request, leadSessionId, body));
    deliver();
    return result;
  }

  async function createProject(
    request: HostIpcHandlerContext,
    grant: TaskSharingScope,
    raw: unknown,
  ) {
    if (retired || stopping) unavailable();
    if (getDeviceLinkInvokeContext()) denied('Local native document required');
    if (!isPlainRecord(raw)) throwIpcError('INVALID_PARAMS', 'Project creation payload required');
    const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() && raw.sessionId.length <= 256
      ? raw.sessionId : throwIpcError('INVALID_PARAMS', 'sessionId must be a task id.');
    if (typeof raw.parentDir !== 'string' || !raw.parentDir.trim() || !path.isAbsolute(raw.parentDir)) {
      throwIpcError('INVALID_PARAMS', 'parentDir is required.');
    }
    if (raw.remember !== undefined && typeof raw.remember !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'remember must be a boolean.');
    }
    const busy = ports.sessionBusy?.();
    if (!busy) unavailable('Task busy guard unavailable');
    const scope = captureWindow(windowAuthority(request, grant), request);
    const ownerId = scope.owner.dataOwnerId;
    const snapshot = getCurrentDbClientSnapshot();
    if (!ownerId || !snapshot || snapshot.userId !== ownerId) unavailable('Project storage unavailable');
    const deliver: Check = () => {
      if (retired || stopping || getCurrentDbClientSnapshot() !== snapshot) unavailable('Project owner changed');
      scope.deliver();
    };
    let selectedPick: ProjectRootIdentity | undefined;
    const check: Check = () => {
      deliver();
      if (ports.heldReason()) unavailable('Profile held');
      scope.check();
      if (selectedPick) assertProjectRootSync(selectedPick);
    };
    request.registerReplyCheck?.(() => current(deliver));
    check();
    const parentDir = path.normalize(raw.parentDir);
    const root = await resolveProjectsRoot(snapshot.client);
    check();
    const isRoot = pathKey(parentDir) === pathKey(root.path);
    if (!isRoot) {
      const picked = request.pickedProject;
      if (!picked || pathKey(picked.path) !== pathKey(parentDir)) {
        throwIpcError('INVALID_PARAMS', 'Choose the project location with the folder picker.');
      }
      selectedPick = { path: picked.path, canonical: picked.canonical, ancestors: [...picked.ancestors] };
      try {
        assertProjectRootSync(selectedPick);
      } catch {
        denied('Selected project parent directory changed');
      }
    }
    const inTaskContext = async <T extends object>(
      id: string,
      run: Parameters<typeof withLocalProjectContext<T>>[1],
    ): Promise<T> => {
      const result = await withLocalProjectContext(id, run);
      if (result.ok) return result;
      throwIpcError(isIpcErrorCode(result.errorCode) ? result.errorCode : 'INTERNAL', result.message);
    };
    const service: CreateProjectFromTaskDeps = {
      withTaskLock: withSessionRouteLock,
      readTask: id => inTaskContext(id, async ({ client, assertCurrent }) => {
        deliver();
        const [row] = await client.drizzle
          .select({ title: sessions.title, projectDir: sessions.projectDir, workingDir: sessions.workingDir, workspaceKind: sessions.workspaceKind })
          .from(sessions)
          .where(eq(sessions.id, id))
          .limit(1);
        assertCurrent();
        deliver();
        if (!row) throwIpcError('NOT_FOUND', 'Task does not exist in this account.');
        return { ok: true as const, ...row };
      }),
      assertMovable: async id => {
        await inTaskContext(id, async ({ client, assertCurrent }) => {
          check();
          await assertSessionMovableHost(client, id, busy, () => { assertCurrent(); check(); });
          return { ok: true as const };
        });
      },
      isManagedDialogueWorkspace,
      validateProjectDirectory: validateExistingLocalProjectDirectory,
      async registerProject(id, workingDir, guard) {
        let writeDispatched = false;
        const result = await withLocalProjectContext<{ workingDir: string }>(id, async ({ client, owner, assertCurrent }) => {
          const checkWrite = () => { assertCurrent(); check(); guard?.(); };
          checkWrite();
          const registered = await upsertRecentWorkdir(workingDir, Date.now(), process.platform, client, checkWrite, () => {
            writeDispatched = true;
          });
          checkWrite();
          if (!registered) return { ok: false, errorCode: 'INTERNAL', message: 'Project registration failed' };
          await setProjectHidden({ ...owner, projectKey: workingDir, hidden: false }, { assertWritable: checkWrite });
          checkWrite();
          ports.publishProjectAliasesChanged?.(scope.owner);
          return { ok: true, workingDir };
        });
        return { ...result, writeDispatched };
      },
      hideProject: async (directory, guard) => {
        const checkWrite = () => { check(); guard?.(); };
        await setProjectHidden({ ...scope.owner, projectKey: directory, hidden: true }, { assertWritable: checkWrite });
      },
      moveTask: async (id, directory, guard) => {
        const movePorts = ports.moveSession;
        if (!movePorts) {
          return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Session move runtime ports unavailable.' };
        }
        const validated = validateLocalProjectDirectory(directory);
        if (!validated.ok) return validated;
        const targetDir = validated.workingDir;
        return withLocalProjectContext(id, async context => {
          const checkWrite = () => {
            context.assertCurrent();
            check();
            guard?.();
          };
          const assertMoveAllowed = async () => {
            await assertSessionMovableHost(context.client, id, busy, checkWrite);
            const physical = await validateTaskProject(context, targetDir);
            if (!physical.ok) throwIpcError('INVALID_PARAMS', physical.message);
            checkWrite();
          };
          const patch: Record<string, unknown> = { workspaceKind: 'project', workingDir: targetDir };
          const moveGuard = {
            assertCurrent: checkWrite,
            beforeWrite: assertMoveAllowed,
            preSend: checkWrite,
          };
          return withSendToSessionLock(id, () =>
            withSessionWorkingDirMoveLocks({
              sid: id,
              p: patch,
              moveGuard,
              db: context.client.drizzle,
              update: async () => {
                await assertMoveAllowed();
                assertSessionWorkspaceKindPatch(patch);
                normalizeSessionWorkingDirPatch(patch);
                await assertReviewSessionPatchAllowed({ db: context.client.drizzle, sid: id, p: patch });
                const beforeMove = await prepareSessionWorkingDirMove({
                  db: context.client.drizzle,
                  sid: id,
                  p: patch,
                  moveGuard,
                  opts: { closeIdleSessionForMove: movePorts.closeIdleSessionForMove },
                  sessionWorktreeBindingLookup: movePorts.lookupSessionWorktreeBinding,
                });
                const setObj = sessionPatchToRow({
                  projectDir: patch.projectDir,
                  workingDir: patch.workingDir,
                  workspaceKind: patch.workspaceKind,
                  status: undefined,
                } as Parameters<typeof sessionPatchToRow>[0], { bumpUpdatedAt: false });
                await relocateClaudeTranscriptsForMove({
                  sid: id,
                  p: patch,
                  beforeMove,
                  moveGuard,
                  dbClient: context.client,
                  setObj,
                });
                await assertMoveAllowed();
                await context.client.drizzle
                  .update(sessions)
                  .set({ updatedAt: Date.now(), ...setObj })
                  .where(eq(sessions.id, id));
                const [row] = await context.client.drizzle
                  .select()
                  .from(sessions)
                  .where(eq(sessions.id, id))
                  .limit(1);
                if (!row) throwIpcError('NOT_FOUND', 'Task does not exist in this account.');
                checkWrite();
                await recordRecentWorkdirForMove({
                  projectTargetChanged: true,
                  row,
                  dbClient: context.client,
                  ownerScope: null,
                  touchRecentWorkdir,
                  broadcastRecentWorkdirsChanged: nextPath => movePorts.broadcastRecentWorkdirsChanged(nextPath),
                });
                const updated = sessionToCamel({ ...row, messageCount: 0 });
                ports.publishSessionUpdated?.(
                  id,
                  { ...patch, projectDir: row.projectDir },
                  row.status,
                  scope.owner,
                );
                return {
                  ok: true as const,
                  sessionId: updated.id,
                  projectDir: updated.projectDir ?? null,
                  workingDir: updated.workingDir ?? null,
                  workspaceKind: updated.workspaceKind ?? 'project',
                };
              },
            }),
          );
        });
      },
    };
    const result = await createProjectFromTask(service, {
      sessionId,
      name: typeof raw.name === 'string' ? raw.name : '',
      parentDir,
      createParent: isRoot && root.source === 'default',
    }, {
      document: grant.registration,
      assertCurrent: check,
      assertDelivery: deliver,
    });
    if (raw.remember === true && !(isRoot && root.source === 'setting')) {
      const store = createProjectsRootStore({
        filePath: () => ownerScopedPath(ports.profileDir, ownerId, PROJECTS_ROOT_SETTINGS_FILE),
        scopeKey: activeOwnerScopeKey,
        log: createLogger('projects-root-settings'),
      });
      await store.updateAtomic(() => ({ directory: parentDir }), { assertWritable: check }).catch((error: unknown) => {
        ports.warn?.('could not save projects root after creating project', {
          code: (error as NodeJS.ErrnoException)?.code,
        });
      });
    }
    deliver();
    return result;
  }

  function close(): Promise<void> {
    closing = true;
    lifetime.abort();
    return stopping ??= (async () => {
      try {
        const inflight = opening?.promise;
        if (inflight) await inflight.catch(() => {});
        const currentActive = active;
        active = undefined;
        if (currentActive) {
          currentActive.unbindDevice();
          currentActive.unregisterDeletion();
          try {
            await currentActive.runtime.stop();
          } catch (error) {
            const stillOwned = current(() => {
              assertOwnerRetained(currentActive.owner, currentActive.ownerGeneration, currentActive.db, currentActive.lease);
              if (typeof currentActive.lease.assertDeliveryCurrent === 'function') {
                currentActive.lease.assertDeliveryCurrent();
              } else {
                currentActive.lease.assertCurrent();
              }
            });
            if (stillOwned) throw error;
          } finally {
            currentActive.transport?.dispose();
          }
        }
      } finally {
        retired = true;
      }
    })().catch(error => {
      stopping = undefined;
      throw error;
    });
  }

  return {
    startSharing,
    sharedTaskCommand,
    pairedSharedTaskCommand,
    authorizeTransport,
    captureGuestDelegation,
    openJoined,
    enableOrca,
    createProjectFromTask: createProject,
    hasActiveSharing: () => Boolean(active) && !closing && !retired && !stopping,
    close,
  };
}
