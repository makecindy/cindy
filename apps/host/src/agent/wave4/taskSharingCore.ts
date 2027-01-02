import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { SHARED_TASK_CAPABILITY, type SharedTaskQueueItem } from '@cindy/device-link';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { assertProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { deviceShareCommandSchema } from '../../../../desktop/src/shared/deviceShare.js';
import { prepareDeviceShareBinding } from '../../../../desktop/src/main/device-link/deviceShareBindingCore.js';
import { deviceShareSnapshot } from '../../../../desktop/src/main/device-link/deviceShareManagementCore.js';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { createProjectFromTask, type CreateProjectFromTaskDeps } from '../../../../desktop/src/main/createProjectFromTask.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { sharingVaultFiles, type SharingVaultCodec } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { executeSharedTaskSettingsCommand, isSharedTaskSettingsCommand } from '../../../../desktop/src/main/device-link/sharedTaskAccountCore.js';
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
import { captureDomainAdmission } from '../../assembly/domain-admission.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { startHostSharedTasks, type SharedTaskCaller, type SharedTaskResources } from '../../assembly/shared-tasks-stage5.js';
import type { createHostDeviceLink } from '../../device-link.js';
import { createHostSharedTaskApi } from '../../shared-tasks.js';
import type { HostOrca } from '../orca.js';
import { cutoverSharedTasks, type SharingTransfer } from '../shared-task-cutover.js';
import { sharedTaskSelectionStamp, type SharedTaskNetworkPorts } from '../shared-task-network.js';
import { createSharedTaskResources } from '../shared-task-resources.js';
import { createSharedTaskTransport, type SharedTaskTransportPorts } from '../shared-task-transport.js';
import { captureWindow, type OperationAuthority } from '../m10/deviceOperationOrigin.js';
import { createOrcaProjectGrant } from '../m10/orcaProjectGrant.js';
import { registerSharedTaskDeletion, type DeviceOpsPorts } from './deviceOpsBridge.js';
import type { SharedTaskEncryptedMemberPort } from './sharedTaskSelectionCore.js';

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
> & { released?: () => boolean };
type CutoverRuntime = Awaited<ReturnType<typeof cutoverSharedTasks>>;

export interface TaskSharingTransportSource {
  links: SharedTaskTransportPorts['links'];
  routed?: SharedTaskTransportPorts['routed'];
  dispatch: SharedTaskTransportPorts['dispatch'];
  settings: Pick<ReturnType<typeof createDeviceLinkSettingsStore>, 'updateDeviceLinkSetting' | 'readDeviceLinkSettings'> & {
    inspectDeviceLinkSettings?: ReturnType<typeof createDeviceLinkSettingsStore>['inspectDeviceLinkSettings'];
  };
  getHello: SharedTaskTransportPorts['getHello'];
  deviceId(): string | null;
  generation(): number;
  hasCapability(capability: string): boolean;
  isOnline(): boolean;
  networkId?(): string | undefined;
  encryptedMember?: SharedTaskEncryptedMemberPort;
  closeConnection?(): void | Promise<void>;
  assertCurrent: Check;
  bindSharedTaskHandler?: DeviceLinkTransport['bindSharedTaskHandler'];
  deviceShareOwner?: DeviceLinkTransport['deviceShareOwner'];
  deviceShareGuest?: DeviceLinkTransport['deviceShareGuest'];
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
  readonly mode: 'direct' | 'transfer';
  readonly runtime: SharedRuntime;
  readonly transport: ReturnType<typeof createSharedTaskTransport> | null;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly realm: 'cn' | 'global';
  readonly deviceId: string;
  readonly db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  readonly lease: Lease;
  readonly assertRetained?: Check;
  readonly isConnectionCurrent: () => boolean;
  readonly markRetiring: () => void;
  readonly isReleased: () => boolean;
  readonly unbindDevice: () => void;
  readonly unregisterDeletion: () => void;
  readonly isUnbound: () => boolean;
  readonly disposeTransport: () => void;
}

export function createTaskSharingCore(ports: TaskSharingPorts) {
  const lifetime = new AbortController();
  let closing = false;
  let retired = false;
  let stopping: Promise<void> | undefined;
  let active: ActiveSharing | undefined;
  let retiring: { entry: ActiveSharing; promise?: Promise<void> } | undefined;
  let opening: {
    owner: string;
    ownerGeneration: number;
    db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
    lease: Lease;
    ownerKey: string;
    key: string;
    promise: Promise<ActiveSharing>;
  } | undefined;
  let recovery: { poll(): boolean; retry(): void; dispose(): void } | undefined;
  let delegationRevocationGeneration = 0;
  let localSettingsQueue: Promise<void> = Promise.resolve();
  let localSettingsInFlight = 0;

  function runSerializedLocalSettings<T>(work: () => Promise<T>): Promise<T> {
    localSettingsInFlight++;
    const next = localSettingsQueue.catch(() => undefined).then(work);
    const settled = next.then(() => undefined, () => undefined);
    localSettingsQueue = settled;
    void settled.finally(() => { localSettingsInFlight--; });
    return next;
  }

  async function waitForLocalSettingsDrain(): Promise<void> {
    while (localSettingsInFlight > 0) {
      if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
      await localSettingsQueue.catch(() => undefined);
    }
  }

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

  function ownerStartupKey(
    owner: string,
    ownerGeneration: number,
    realm: string,
    db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>,
    lease: Lease,
  ) {
    return `${owner}\u0000${ownerGeneration}\u0000${realm}\u0000${db.clientEpoch}\u0000${lease.profile}`;
  }

  function retireEntry(entry: ActiveSharing): Promise<void> {
    if (retiring && retiring.entry !== entry) {
      return Promise.reject(throwIpcError('PRECONDITION_FAILED', 'Another shared task runtime retirement is pending'));
    }
    if (retiring?.promise) return retiring.promise;
    entry.markRetiring();
    if (active === entry) recovery?.retry();
    if (active === entry) active = undefined;
    const slot: { entry: ActiveSharing; promise?: Promise<void> } = retiring ?? { entry };
    retiring = slot;
    const run = (async () => {
      entry.unbindDevice();
      entry.unregisterDeletion();
      try {
        await entry.runtime.stop();
      } catch (error) {
        if (entry.isReleased() && entry.isUnbound()) {
          entry.disposeTransport();
          if (retiring === slot) retiring = undefined;
        }
        throw error;
      }
      if (!entry.isReleased()) {
        unavailable('Shared task runtime lock not released');
      }
      if (!entry.isUnbound()) {
        unavailable('Shared task runtime handlers not unbound');
      }
      entry.disposeTransport();
      if (retiring === slot) retiring = undefined;
    })().catch(error => {
      if (slot.promise === run) slot.promise = undefined;
      throw error;
    });
    slot.promise = run;
    return run;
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

  function watchConnection(entry: ActiveSharing, direct: SharedTasksDirectPorts, source: TaskSharingTransportSource, selection: string) {
    let timer: ReturnType<typeof setInterval> | undefined;
    let pending = false;
    const { owner, ownerGeneration, db, lease, deviceId, realm } = entry;
    function poll(): boolean {
      if (recovery !== watch || closing || retired || pending) return true;
      try {
        assertOwnerRetained(owner, ownerGeneration, db, lease);
        if (active === entry && entry.isConnectionCurrent()) return false;
        if (opening || localSettingsInFlight) return true;
        const hold = ports.profileHoldGeneration();
        const target = direct.transport();
        if (!target) return true;
        const connection = target.links.crossAccountConnection();
        const epoch = target.generation();
        const check = () => {
          assertOwnerLive(owner, ownerGeneration, db, lease);
          const link = direct.transport();
          if (recovery !== watch || ports.profileHoldGeneration() !== hold || ports.transfer?.() ||
              direct.realm() !== realm || !link || !link.isOnline() || !link.hasCapability(SHARED_TASK_CAPABILITY) ||
              link.links.crossAccountConnection() !== connection || link.generation() !== epoch ||
              link.deviceId() !== deviceId || (direct.deviceId() ?? link.deviceId()) !== deviceId ||
              sharedTaskSelectionStamp(direct.network.selection()) !== selection) denied();
          link.assertCurrent();
        };
        check();
        pending = true;
        void openDirect(direct, check).catch(error => {
          if (recovery === watch && !closing) direct.refreshFailed(error);
        }).finally(() => { pending = false; });
      } catch {
        return true;
      }
      return true;
    }
    const watch = {
      poll,
      retry() {
        if (timer || closing) return;
        timer = setInterval(poll, 5000);
        timer.unref();
      },
      dispose() {
        clearInterval(timer);
        off?.();
      },
    };
    const off = source.links.crossAccountConnection().onStatusChange?.(status => {
      if (status === 'online') poll();
    });
    recovery?.dispose();
    recovery = watch;
  }

  async function startSharing(): Promise<ActiveSharing> {
    if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
    const transferInput = ports.transfer?.() ?? null;
    if (transferInput) return startFromTransfer(transferInput);
    const direct = ports.sharedTasks;
    if (!direct) unavailable('Shared task ports unavailable');
    return openDirect(direct);
  }

  async function openDirect(direct: SharedTasksDirectPorts, checkReconnect?: Check): Promise<ActiveSharing> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await waitForLocalSettingsDrain();
      checkReconnect?.();
      if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
      const stamp = ports.readOwnerStamp();
      const owner = stamp.dataOwnerId;
      const ownerGeneration = stamp.ownerGeneration;
      const db = getCurrentDbClientSnapshot();
      const lease = ports.admission();
      const realm = direct.realm();
      if (!owner || !db || db.userId !== owner || !lease || ports.isOwnerBoundaryPending()) unavailable();
      assertOwnerLive(owner, ownerGeneration, db, lease);
      const ownerKey = ownerStartupKey(owner, ownerGeneration, realm, db, lease);
      const liveTransport = direct.transport();
      const liveDeviceId = direct.deviceId() ?? liveTransport?.deviceId() ?? null;
      const liveEpoch = liveTransport?.generation() ?? -1;
      const liveSelectionStamp = sharedTaskSelectionStamp(direct.network.selection());
      const key = `${ownerKey}\u0000${liveDeviceId ?? ''}\u0000${liveEpoch}\u0000${liveSelectionStamp}`;

      if (active) {
        if (active.owner !== owner || active.ownerGeneration !== ownerGeneration || active.realm !== realm ||
            active.db !== db || active.lease !== lease) {
          unavailable('Shared task runtime belongs to another owner generation');
        }
        if (active.isConnectionCurrent()) {
          return active;
        }
        if (active.mode !== 'direct') {
          unavailable('Shared task transfer runtime retired');
        }
      }
      if (opening) {
        if (opening.ownerKey !== ownerKey) {
          unavailable('Shared task startup already in flight for another owner');
        }
        if (opening.key === key) {
          const ready = await opening.promise;
          assertOwnerLive(owner, ownerGeneration, db, lease, true);
          if (active !== ready || !ready.isConnectionCurrent()) denied('Shared task authority changed');
          return ready;
        }
        await opening.promise.catch(() => undefined);
        continue;
      }

      const flight = (async (): Promise<ActiveSharing> => {
        if (active) {
          if (active.owner !== owner || active.ownerGeneration !== ownerGeneration || active.realm !== realm ||
              active.db !== db || active.lease !== lease || active.mode !== 'direct') {
            unavailable('Shared task runtime belongs to another owner generation');
          }
          if (active.isConnectionCurrent()) return active;
          await retireEntry(active);
        }
        if (retiring) {
          if (retiring.entry.owner !== owner || retiring.entry.ownerGeneration !== ownerGeneration ||
              retiring.entry.realm !== realm || retiring.entry.db !== db || retiring.entry.lease !== lease) {
            unavailable('Shared task retirement pending for another owner generation');
          }
          await retireEntry(retiring.entry);
        }
        if (retiring || active) unavailable('Previous shared task runtime still active');
        checkReconnect?.();
        assertOwnerLive(owner, ownerGeneration, db, lease);

        const transportSource = direct.transport();
        const deviceId = direct.deviceId() ?? transportSource?.deviceId() ?? null;
        if (!transportSource || !deviceId) unavailable('Device link transport unavailable');
        if (!transportSource.isOnline() || !transportSource.hasCapability(SHARED_TASK_CAPABILITY)) {
          throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Shared task relay is offline');
        }
        transportSource.assertCurrent();
        const initialSelectionStamp = sharedTaskSelectionStamp(direct.network.selection());

        let entryRetiring = false;
        let deviceUnbound = false;
        let deletionUnregistered = false;
        let transportDisposed = false;
        let connectedEpoch: number | undefined;
        let liveRuntime: SharedRuntime | undefined;
        let builtNetwork: SharedTaskResources['network'] | undefined;
        let transport: ReturnType<typeof createSharedTaskTransport> | null = null;
        let rawUnbindDevice = () => {};
        let rawUnregisterDeletion = () => {};
        let started: Awaited<ReturnType<typeof startHostSharedTasks>> | undefined;

        const unbindDevice = () => {
          if (deviceUnbound) return;
          rawUnbindDevice();
          deviceUnbound = true;
        };
        const unregisterDeletion = () => {
          if (deletionUnregistered) return;
          rawUnregisterDeletion();
          deletionUnregistered = true;
        };
        const disposeTransport = () => {
          if (transportDisposed) return;
          transport?.dispose();
          transportDisposed = true;
        };

        const checkRetained = () => {
          assertOwnerRetained(owner, ownerGeneration, db, lease);
          if (!entryRetiring) transportSource.assertCurrent();
        };
        const checkDelivery = () => {
          assertOwnerLive(owner, ownerGeneration, db, lease, true);
          if (entryRetiring) denied('Shared task authority changed');
          transportSource.assertCurrent();
        };
        const resourceAdmission = {
          profile: lease.profile,
          assertCurrent() {
            if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
            if (entryRetiring) denied('Shared task authority changed');
            checkReconnect?.();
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
          const baseConnection = transportSource.links.crossAccountConnection();
          started = await startHostSharedTasks({
            ...resources,
            recoverConnection: () => active?.runtime !== liveRuntime || !!recovery?.poll(),
            async connect(checkBeforeHello) {
              checkReconnect?.();
              checkBeforeHello(owner, deviceId, realm);
              if (!transportSource.isOnline() || !transportSource.hasCapability(SHARED_TASK_CAPABILITY)) {
                throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Shared task relay is offline');
              }
              const epoch = transportSource.generation();
              if (!Number.isSafeInteger(epoch) || epoch < 0) {
                throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Shared task connection generation unavailable');
              }
              connectedEpoch = epoch;
              return {
                owner,
                realm,
                deviceId: () => (closedConnection ? null : transportSource.deviceId()),
                generation: () => (closedConnection ? -1 : transportSource.generation() === epoch ? epoch : -1),
                hasCapability: cap => !closedConnection && transportSource.hasCapability(cap),
                scoped: activeTransport.scoped,
                async close() {
                  closedConnection = true;
                  await transportSource.closeConnection?.();
                },
              };
            },
          });
          liveRuntime = started;
          checkReconnect?.();
          checkDelivery();
          if (connectedEpoch === undefined || !transportSource.isOnline() ||
              transportSource.generation() !== connectedEpoch ||
              transportSource.deviceId() !== deviceId ||
              !transportSource.hasCapability(SHARED_TASK_CAPABILITY) ||
              sharedTaskSelectionStamp(direct.network.selection()) !== initialSelectionStamp) {
            denied('Shared task authority changed');
          }
          const isConnectionCurrent = () => {
            if (entryRetiring || closing || retired || stopping || active !== entry) return false;
            if (!transportSource.isOnline() || transportSource.generation() !== connectedEpoch ||
                transportSource.deviceId() !== deviceId || !transportSource.hasCapability(SHARED_TASK_CAPABILITY)) {
              return false;
            }
            if (!current(() => transportSource.assertCurrent())) return false;
            const currentTransport = direct.transport();
            if (!currentTransport || currentTransport.links.crossAccountConnection() !== baseConnection ||
                !currentTransport.isOnline() || currentTransport.generation() !== connectedEpoch ||
                currentTransport.deviceId() !== deviceId || !currentTransport.hasCapability(SHARED_TASK_CAPABILITY)) {
              return false;
            }
            const currentDevice = direct.deviceId();
            if (currentDevice !== null && currentDevice !== deviceId) return false;
            return sharedTaskSelectionStamp(direct.network.selection()) === initialSelectionStamp;
          };
          const entry: ActiveSharing = {
            mode: 'direct',
            runtime: started,
            transport,
            owner,
            ownerGeneration,
            realm,
            deviceId,
            db,
            lease,
            isConnectionCurrent,
            markRetiring: () => { entryRetiring = true; },
            isReleased: () => started!.released(),
            unbindDevice,
            unregisterDeletion,
            isUnbound: () => deviceUnbound && deletionUnregistered,
            disposeTransport,
          };
          const deletion = Object.freeze({
            withSessionDeletion<T>(caller: SharedTaskCaller, sessionId: string, remove: (check: Check) => Promise<T>) {
              if (caller.kind !== 'document' || caller.owner !== owner) unavailable();
              const check = () => {
                if (retired || stopping) unavailable();
                if (active !== entry || !entry.isConnectionCurrent()) denied('Shared task authority changed');
                assertOwnerLive(owner, ownerGeneration, db, lease);
                caller.assertCurrent();
              };
              check();
              return started!.withSessionDeletion({ kind: 'document', owner, assertCurrent: check }, sessionId, remove);
            },
          });
          rawUnregisterDeletion = registerSharedTaskDeletion(db, source => {
            if (active !== entry || !entry.isConnectionCurrent() || source.originalLease !== lease || source.realm !== realm ||
                source.owner.dataOwnerId !== owner || source.owner.ownerGeneration !== ownerGeneration) return;
            try { checkDelivery(); return deletion; } catch { return undefined; }
          });
          if (transportSource.bindSharedTaskHandler) {
            rawUnbindDevice = transportSource.bindSharedTaskHandler((peer, raw, assertAuthorized) =>
              pairedSharedTaskCommand(peer, raw, assertAuthorized),
            );
          }
          if (entryRetiring || closing || retired || stopping) denied('Shared task authority changed');
          checkReconnect?.();
          checkReconnect = undefined;
          watchConnection(entry, direct, transportSource, initialSelectionStamp);
          active = entry;
          return entry;
        } catch (error) {
          entryRetiring = true;
          try { unbindDevice(); } catch {}
          try { unregisterDeletion(); } catch {}
          if (started) {
            try {
              await started.stop();
            } catch {
              await started.rollback().catch(() => {});
            }
          }
          if (!started || started.released()) disposeTransport();
          throw error;
        }
      })();
      opening = { owner, ownerGeneration, db, lease, ownerKey, key, promise: flight };
      try { return await flight; }
      finally { if (opening?.promise === flight) opening = undefined; }
    }
    denied('Shared task authority changed');
  }

  async function startFromTransfer(input: SharingTransfer): Promise<ActiveSharing> {
    await waitForLocalSettingsDrain();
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
    const ownerKey = ownerStartupKey(owner, ownerGeneration, realm, db, lease);
    const key = `${ownerKey}\u0000transfer\u0000${input.deviceId}`;
    if (active) {
      if (active.mode === 'transfer' && active.owner === owner && active.ownerGeneration === ownerGeneration && active.realm === realm &&
          active.db === db && active.lease === lease && active.isConnectionCurrent()) {
        return active;
      }
      unavailable('Shared task runtime already active for another owner');
    }
    if (retiring) {
      unavailable('Previous shared task runtime retirement pending');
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
      let entryRetiring = false;
      let deviceUnbound = false;
      let deletionUnregistered = false;
      let stoppedTransfer = false;
      let rawUnbindDevice = () => {};
      let rawUnregisterDeletion = () => {};
      const unbindDevice = () => {
        if (deviceUnbound) return;
        rawUnbindDevice();
        deviceUnbound = true;
      };
      const unregisterDeletion = () => {
        if (deletionUnregistered) return;
        rawUnregisterDeletion();
        deletionUnregistered = true;
      };
      const trackedRuntime: SharedRuntime = {
        ...result,
        async stop() {
          await result.stop();
          stoppedTransfer = true;
        },
      };
      const entry: ActiveSharing = {
        mode: 'transfer',
        runtime: trackedRuntime,
        transport: null,
        owner,
        ownerGeneration,
        realm,
        deviceId: input.deviceId,
        db,
        lease,
        assertRetained: retained,
        isConnectionCurrent: () => !entryRetiring && !closing && !retired && !stopping && active === entry && current(retained),
        markRetiring: () => { entryRetiring = true; },
        isReleased: () => stoppedTransfer,
        unbindDevice,
        unregisterDeletion,
        isUnbound: () => deviceUnbound && deletionUnregistered,
        disposeTransport: () => {},
      };
      const deletion = Object.freeze({
        withSessionDeletion<T>(caller: SharedTaskCaller, sessionId: string, remove: (check: Check) => Promise<T>) {
          if (caller.kind !== 'document' || caller.owner !== owner) unavailable();
          const check = () => {
            if (active !== entry || !entry.isConnectionCurrent()) unavailable();
            retained();
            assertOwnerLive(owner, ownerGeneration, db, lease);
            caller.assertCurrent();
          };
          check();
          return result.withSessionDeletion({ kind: 'document', owner, assertCurrent: check }, sessionId, remove);
        },
      });
      rawUnregisterDeletion = registerSharedTaskDeletion(db, source => {
        if (active !== entry || !entry.isConnectionCurrent() || source.originalLease !== lease || source.realm !== realm ||
            source.owner.dataOwnerId !== owner || source.owner.ownerGeneration !== ownerGeneration) return;
        try { retained(); return deletion; } catch { return undefined; }
      });
      if (transportSource?.bindSharedTaskHandler) {
        rawUnbindDevice = transportSource.bindSharedTaskHandler((peer, raw, assertAuthorized) =>
          pairedSharedTaskCommand(peer, raw, assertAuthorized),
        );
      }
      recovery?.dispose();
      recovery = undefined;
      active = entry;
      return entry;
    })();
    opening = { owner, ownerGeneration, db, lease, ownerKey, key, promise: flight };
    try { return await flight; }
    finally { if (opening?.promise === flight) opening = undefined; }
  }

  const USE_ACTIVE_SETTINGS = Symbol('use-active-settings');

  async function runLocalSettingsCommand(
    request: HostIpcHandlerContext,
    scope: ReturnType<typeof captureWindow>,
    raw: unknown,
  ): Promise<unknown | typeof USE_ACTIVE_SETTINGS> {
    const owner = scope.owner.dataOwnerId;
    const ownerGeneration = scope.owner.ownerGeneration;
    const db = getCurrentDbClientSnapshot();
    const rawLease = ports.admission();
    if (!owner || /[/\\\0]/.test(owner) || !db || db.userId !== owner || !rawLease || ports.isOwnerBoundaryPending()) {
      unavailable();
    }
    const lease: Lease = rawLease;
    assertOwnerLive(owner, ownerGeneration, db, lease);
    scope.check();

    const direct = ports.sharedTasks;
    const transferSource = !direct ? (ports.transfer?.() ?? null) : null;
    let settingsStore: TaskSharingTransportSource['settings'];
    let assertSourceCurrent: Check;
    if (direct) {
      const transportSource = direct.transport();
      if (!transportSource) unavailable('Device link settings unavailable');
      transportSource.assertCurrent();
      settingsStore = transportSource.settings;
      assertSourceCurrent = () => {
        transportSource.assertCurrent();
        if (direct.transport()?.settings !== settingsStore) denied('Shared task authority changed');
      };
    } else if (transferSource) {
      if (transferSource.owner !== owner || transferSource.ownerGeneration() !== ownerGeneration || transferSource.db !== db.client) {
        unavailable('Shared task transfer owner mismatch');
      }
      transferSource.assertOwner();
      settingsStore = transferSource.settings;
      assertSourceCurrent = () => {
        transferSource.assertOwner();
        if (ports.transfer?.()?.settings !== settingsStore) denied('Shared task authority changed');
      };
    } else {
      unavailable('Shared task settings unavailable');
    }

    return runSerializedLocalSettings(async () => {
      if (closing || retired || lifetime.signal.aborted || stopping) unavailable();
      if (opening) {
        if (opening.owner !== owner || opening.ownerGeneration !== ownerGeneration || opening.db !== db || opening.lease !== lease) {
          unavailable('Shared task startup already in flight for another owner');
        }
        unavailable('Shared task startup already in flight');
      }
      if (active) {
        if (active.owner !== owner || active.ownerGeneration !== ownerGeneration || active.db !== db || active.lease !== lease) {
          unavailable('Shared task runtime belongs to another owner generation');
        }
        if (active.isConnectionCurrent()) return USE_ACTIVE_SETTINGS;
        if (active.mode !== 'direct') unavailable('Shared task transfer runtime retired');
        await retireEntry(active);
      }
      if (retiring) {
        if (retiring.entry.owner !== owner || retiring.entry.ownerGeneration !== ownerGeneration ||
            retiring.entry.db !== db || retiring.entry.lease !== lease) {
          unavailable('Shared task retirement pending for another owner generation');
        }
        await retireEntry(retiring.entry);
      }
      if (active || retiring || opening) unavailable('Previous shared task runtime still active');
      assertOwnerLive(owner, ownerGeneration, db, lease);
      assertSourceCurrent();
      scope.check();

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
      const admission = captureDomainAdmission(ports.profileDir, resourceAdmission);
      const root = fs.lstatSync(lease.profile, { bigint: true });
      const lockFile = path.join(lease.profile, `device-link-ownership-${owner}.lock.db`);
      let identity: fs.BigIntStats | undefined;
      function checkLockFile() {
        const dir = fs.lstatSync(lease.profile, { bigint: true });
        if (!dir.isDirectory() || dir.ino !== root.ino || dir.dev !== root.dev) denied('Shared task authority changed');
        const now = fs.lstatSync(lockFile, { bigint: true, throwIfNoEntry: false });
        if (!now?.isFile() || now.nlink !== 1n || !now.ino ||
            (identity && (now.ino !== identity.ino || now.dev !== identity.dev))) {
          denied('Shared task authority changed');
        }
        identity = now;
      }
      const lock = createSqliteExclusiveFileLock(lockFile, name => {
        if (fs.lstatSync(name, { bigint: true, throwIfNoEntry: false })) checkLockFile();
        const handle = new Database(name, { timeout: 0 });
        try { checkLockFile(); return handle; } catch (error) { handle.close(); throw error; }
      });
      if (!lock.tryAcquire()) throwIpcError('PRECONDITION_FAILED', 'WRITER_STILL_RUNNING');

      const receipt = { published: false };
      const replyDeliver: Check = () => {
        if (retired || stopping) unavailable('Shared task runtime retired');
        assertOwnerLive(owner, ownerGeneration, db, lease, true);
        resourceAdmission.assertDeliveryCurrent();
        assertSourceCurrent();
        scope.deliver();
      };
      const inLockDeliver: Check = () => {
        replyDeliver();
        if (active || retiring || opening || !lock.isHeld()) denied('Shared task authority changed');
        checkLockFile();
      };
      const check: Check = () => {
        if (closing || retired || lifetime.signal.aborted || stopping) unavailable('Shared task runtime retired');
        if (ports.heldReason()) unavailable('Profile held');
        admission();
        assertOwnerLive(owner, ownerGeneration, db, lease, false);
        inLockDeliver();
        scope.check();
      };
      try {
        request.registerReplyCheck?.(() => current(replyDeliver));
        check();
        const result = await executeSharedTaskSettingsCommand(raw, {
          readGuestDelegation: () => {
            if (receipt.published) inLockDeliver();
            else check();
            return settingsStore.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true;
          },
          async writeGuestDelegation(value: boolean) {
            await settingsStore.updateDeviceLinkSetting(
              'sharedTaskGuestDelegation',
              () => {
                check();
                return value;
              },
              undefined,
              (file, serialized) => {
                sharingVaultFiles.publish(ports.profileDir, file, serialized, check);
                receipt.published = true;
                if (!value) delegationRevocationGeneration++;
              },
            );
          },
        });
        if (receipt.published) inLockDeliver();
        else check();
        return result;
      } finally {
        lock.release();
      }
    });
  }

  async function deviceShareCommand(request: HostIpcHandlerContext, grant: TaskSharingScope, raw: unknown) {
    if (retired || stopping || closing) unavailable();
    const scope = captureWindow(windowAuthority(request, grant), request);
    const { dataOwnerId, ownerGeneration } = scope.owner;
    const direct = ports.sharedTasks;
    const transport = direct?.transport();
    const service = transport?.deviceShareOwner;
    const db = getCurrentDbClientSnapshot();
    const lease = ports.admission();
    if (!dataOwnerId || !direct || !transport || !service || !db || db.userId !== dataOwnerId || !lease) unavailable();
    const assertOwner = () => {
      assertOwnerLive(dataOwnerId, ownerGeneration, db, lease);
      transport.assertCurrent();
      if (direct.transport()?.deviceShareOwner !== service) unavailable();
    };
    request.registerReplyCheck?.(() => current(scope.deliver));
    const command = deviceShareCommandSchema.parse(raw);
    const guest = transport.deviceShareGuest;
    const guard = () => {
      scope.check();
      assertOwner();
      if (!guest || direct.transport()?.deviceShareGuest !== guest) unavailable();
    };
    if (command.op === 'received' || command.op === 'join' || command.op === 'prepare') {
      if (!guest) unavailable();
      guard();
      if (command.op === 'received') return guest.received(guard);
      if (command.op === 'join') return guest.join(command.invitation, guard);
      const remote = await guest.invoke(command.shareId, command, guard);
      guard();
      return prepareDeviceShareBinding(ownerScopedPath(ports.profileDir, dataOwnerId), command, remote);
    }
    if (command.op === 'list' && guest) {
      return deviceShareSnapshot(async () => {
        const result = await service.manage(command, direct, dataOwnerId, assertOwner, scope.check);
        if (!('owned' in result) || !result.owned) unavailable();
        return { shares: result.owned };
      }, () => guest.received(guard), () => { guard(); scope.deliver(); });
    }
    const result = await service.manage(command, direct, dataOwnerId, assertOwner, scope.check);
    scope.deliver();
    return result;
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

    if (channel === 'shared-task:account' && isSharedTaskSettingsCommand(raw)) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (retired || stopping) unavailable();
        const currentActive = active;
        if (
          currentActive &&
          currentActive.owner === scope.owner.dataOwnerId &&
          currentActive.ownerGeneration === scope.owner.ownerGeneration &&
          currentActive.isConnectionCurrent()
        ) {
          const deliver: Check = () => {
            if (retired || stopping) unavailable('Shared task runtime retired');
            if (active !== currentActive || !currentActive.isConnectionCurrent()) denied('Shared task authority changed');
            currentActive.assertRetained?.();
            scope.deliver();
          };
          const check: Check = () => {
            deliver();
            if (ports.heldReason()) unavailable('Profile held');
            scope.check();
          };
          request.registerReplyCheck?.(() => current(deliver));
          check();
          const revoking = (raw as { guestDelegation?: unknown }).guestDelegation === false;
          let result: unknown;
          try {
            result = await currentActive.runtime[channel]({
              kind: 'document',
              owner: scope.owner.dataOwnerId!,
              assertCurrent: check,
              assertDeliveryCurrent: deliver,
            }, raw);
          } finally {
            if (revoking) {
              const store = ports.sharedTasks?.transport()?.settings ?? ports.transfer?.()?.settings;
              if (!store || store.readDeviceLinkSettings(true).sharedTaskGuestDelegation !== true) {
                delegationRevocationGeneration++;
              }
            }
          }
          deliver();
          return result;
        }
        if (opening) {
          const db = getCurrentDbClientSnapshot();
          const lease = ports.admission();
          if (
            !db || !lease ||
            opening.owner !== scope.owner.dataOwnerId ||
            opening.ownerGeneration !== scope.owner.ownerGeneration ||
            opening.db !== db ||
            opening.lease !== lease
          ) {
            unavailable('Shared task startup already in flight for another owner');
          }
          await opening.promise.catch(() => undefined);
          scope.check();
          continue;
        }
        const localResult = await runLocalSettingsCommand(request, scope, raw);
        if (localResult !== USE_ACTIVE_SETTINGS) return localResult;
      }
      denied('Shared task authority changed');
    }

    const currentActive = active;
    const runtimeEntry = currentActive
      && currentActive.owner === scope.owner.dataOwnerId
      && currentActive.ownerGeneration === scope.owner.ownerGeneration
      && currentActive.isConnectionCurrent()
      ? currentActive
      : await startSharing();
    if (runtimeEntry.owner !== scope.owner.dataOwnerId || runtimeEntry.ownerGeneration !== scope.owner.ownerGeneration) {
      unavailable('Shared task owner mismatch');
    }
    const deliver: Check = () => {
      if (retired || stopping) unavailable('Shared task runtime retired');
      if (active !== runtimeEntry || !runtimeEntry.isConnectionCurrent()) denied('Shared task authority changed');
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
    if (!runtimeEntry || !runtimeEntry.isConnectionCurrent()) unavailable('Shared task runtime not started');
    const holdGeneration = ports.profileHoldGeneration();
    const authorize: Check = () => {
      if (retired || stopping) unavailable('Shared task runtime retired');
      if (active !== runtimeEntry || !runtimeEntry.isConnectionCurrent()) denied('Shared task authority changed');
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
    if (!active || retired || stopping || !active.isConnectionCurrent()) return false;
    return active.transport ? active.transport.authorizeTransport(request) : active.runtime.authorizeTransport(request);
  }

  function captureGuestDelegation(peer: string): Check {
    if (!active || retired || stopping || !active.isConnectionCurrent()) unavailable();
    const runtimeEntry = active;
    const capturedRevocation = delegationRevocationGeneration;
    const inner = runtimeEntry.transport
      ? runtimeEntry.transport.captureGuestDelegation(peer)
      : runtimeEntry.runtime.captureGuestDelegation(peer);
    return () => {
      if (
        retired || stopping || active !== runtimeEntry || !runtimeEntry.isConnectionCurrent() ||
        capturedRevocation !== delegationRevocationGeneration
      ) {
        denied('Shared task authority changed');
      }
      inner();
    };
  }

  async function openJoined(request: HostIpcHandlerContext, grant: TaskSharingScope, sharedTaskId: string) {
    if (retired || stopping) unavailable();
    const scope = captureWindow(windowAuthority(request, grant), request);
    const currentActive = active;
    const runtimeEntry = currentActive
      && currentActive.owner === scope.owner.dataOwnerId
      && currentActive.ownerGeneration === scope.owner.ownerGeneration
      && currentActive.isConnectionCurrent()
      ? currentActive
      : await startSharing();
    const deliver: Check = () => {
      if (retired || stopping) unavailable();
      if (active !== runtimeEntry || !runtimeEntry.isConnectionCurrent()) denied('Shared task authority changed');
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
    recovery?.dispose();
    recovery = undefined;
    lifetime.abort();
    return stopping ??= (async () => {
      try {
        const inflight = opening?.promise;
        if (inflight) await inflight.catch(() => {});
        while (localSettingsInFlight > 0) await localSettingsQueue.catch(() => {});
        const pendingEntry = retiring?.entry ?? active;
        if (pendingEntry) {
          try {
            await retireEntry(pendingEntry);
          } catch (error) {
            const stillOwned = current(() => {
              assertOwnerRetained(pendingEntry.owner, pendingEntry.ownerGeneration, pendingEntry.db, pendingEntry.lease);
              if (typeof pendingEntry.lease.assertDeliveryCurrent === 'function') {
                pendingEntry.lease.assertDeliveryCurrent();
              } else {
                pendingEntry.lease.assertCurrent();
              }
            });
            if (stillOwned) throw error;
            if (retiring?.entry === pendingEntry) retiring = undefined;
            if (active === pendingEntry) active = undefined;
            try { pendingEntry.disposeTransport(); } catch {}
          }
        }
        retired = true;
      } catch (error) {
        stopping = undefined;
        throw error;
      }
    })();
  }

  return {
    startSharing,
    deviceShareCommand,
    sharedTaskCommand,
    pairedSharedTaskCommand,
    authorizeTransport,
    captureGuestDelegation,
    openJoined,
    enableOrca,
    createProjectFromTask: createProject,
    hasActiveSharing: () => Boolean(active) && !closing && !retired && !stopping && !retiring && active!.isConnectionCurrent(),
    close,
  };
}
