import { realpathSync } from 'node:fs';
import { isScopedPeer } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { createInboundDispatch } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { createHostDeviceLink } from '../../device-link.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import type { IdleProjectWorktreePorts } from '../../../../desktop/src/main/mcp-integrations/idleImWorktrees.js';
import { getWorktreeAutoCleanupPolicy } from '../../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostSessionTools, type SessionToolsPorts } from '../../assembly/session-tools-stage5.js';
import { createHostBotMemoryAndState, createHostCollaborationSettings, type BotRuntimeAuthority } from '../m8/botMemoryAndState.js';
import { createHostBotLifecycleResources } from '../m8/botLifecycleResources.js';
import { createBotDmThreadSource } from '../m9/botDmThreadSource.js';
import { openSessionHistoryForkSources } from '../m9/sessionHistoryForkSources.js';
import { worktreeMaintenancePolicyStore } from '../maintenance/worktreeMaintenanceCore.js';
import { createHostMaintenanceLeafCommands } from '../maintenance/m3-electron-decoupled-sources.js';

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type MemoryPorts = Parameters<typeof createHostBotMemoryAndState>[0];
type BotPorts = Omit<MemoryPorts, keyof BotRuntimeAuthority | 'makerMemory'>;
type History = Parameters<typeof openSessionHistoryForkSources>[0];
type Dm = Parameters<typeof createBotDmThreadSource>[0];
type Call = Pick<HostIpcHandlerContext, 'caller' | 'callerDocument' | 'owner' | 'signal' | 'assertCallerAuthorized'>;
type Confirmations = { pendingSnapshots(sessionId: string): readonly unknown[] };
type Protection = Pick<IdleProjectWorktreePorts, 'client' | 'assertCurrent'> & {
  inputQueue: { hasPendingQueuedWork(sessionId: string): boolean };
  interactionBroker: { hasPending(sessionId: string): boolean };
  fileConfirmation: Confirmations;
  pluginConfirmation: Confirmations | null;
};

interface Ports {
  profile: string;
  lease(): Lease | null;
  holdGeneration(): number;
  assertWritable(): void;
  makerMemory: MemoryPorts['makerMemory'];
  documentRole: BotRuntimeAuthority['documentRole'];
  deviceLink(): Pick<ReturnType<typeof createHostDeviceLink>, 'getSelfDeviceId' | 'captureRemoteAgentAccess' | 'captureOrcaCatalogAuthority'> | null;
  inboundDispatch?(): Pick<ReturnType<typeof createInboundDispatch>, 'captureInboundController' | 'remoteInvokeEpoch'> | null;
  worktreeProtection(): Protection | null;
  session: Pick<SessionToolsPorts, 'branchPreferences' | 'workerPermission' | 'help' | 'issues' | 'publish' | 'setQueueExpanded'>;
  history?: Omit<History, 'admission' | 'assertWritable' | 'profileHoldGeneration'>;
  maintenance?: Parameters<typeof createHostMaintenanceLeafCommands>[0];
  workspaceRestart?(): { canSchedule(): boolean; relaunch(botId: string): void } | null;
}

function unavailable(reason: string): never {
  throwIpcError('PRECONDITION_FAILED', reason);
}

export function createWave4SessionToolsBridge(ports: Ports) {
  const stamp = { ...getActiveDataOwnerPushStamp() };
  const profile = realpathSync.native(ports.profile);
  const lease = ports.lease() ?? unavailable('Profile writer unavailable');
  const database = getCurrentDbClientSnapshot();
  const directory = ownerScopedUserDataPath();
  function owner() {
    const now = getActiveDataOwnerPushStamp();
    if (!stamp.dataOwnerId || isAppSessionBoundaryPending() || now.dataOwnerId !== stamp.dataOwnerId ||
        now.ownerGeneration !== stamp.ownerGeneration || database !== getCurrentDbClientSnapshot() ||
        (database && database.userId !== stamp.dataOwnerId) || directory !== ownerScopedUserDataPath() ||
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
    ports.assertWritable();
  }
  deliver();
  const policyStore = worktreeMaintenancePolicyStore(profile);
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => ports.holdGeneration(), assertWritable: write };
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
  const memoryManager = ports.makerMemory();
  function originalManager() {
    deliver();
    if (ports.makerMemory() !== memoryManager) unavailable('Original memory manager retired');
    return memoryManager;
  }
  const tools = createHostSessionTools({
    ...ports.session, authority, profileDir: () => profile, ownerDir: () => directory,
    profileLease: () => Object.assign(write, { assertDeliveryCurrent: deliver }),
    memory() {
      const manager = originalManager();
      if (!manager) return null;
      const current = originalManager;
      return { async resetAll(check) {
        const writable = () => { current(); write(); check?.(); };
        writable();
        const result = await manager.resetAll(writable);
        current();
        return result;
      } };
    },
  });
  const accountLease: AdmissionLease = { profile, assertCurrent: deliver, release: () => lease.release() };
  let maintenance: ReturnType<typeof createHostMaintenanceLeafCommands> | undefined;
  const botRuntime: BotRuntimeAuthority = {
    ...authority, profileDir: profile, documentRole: id => ports.documentRole(id),
    admission: () => ports.lease() === lease ? accountLease : null,
  };
  function device(link = ports.deviceLink()) {
    deliver();
    const id = link?.getSelfDeviceId();
    if (!link || !id) unavailable('Original device unavailable');
    return { id, assertCurrent() {
      deliver();
      if (ports.deviceLink() !== link || link.getSelfDeviceId() !== id) unavailable('Original device changed');
    } };
  }
  return {
    forDocument(call: Call) {
      const check = document(call);
      const scoped = { ...call, assertCallerAuthorized: check };
      return {
        getPolicy() { check(); const result = getWorktreeAutoCleanupPolicy(policyStore); check(); return result; },
        branchPreference: (input: unknown) => tools['maker:apply-new-maker-worktree-branch-pref'](scoped, input),
        workerPreference: (input?: unknown) => tools['maker:worker-permission-preference'](scoped, input),
        resetMemory: () => tools['maker:maker-memory:reset'](scoped),
        detect: (dir: string, agent: string) => tools['maker:cross-agent:detect'](scoped, dir, agent),
        convert: () => unavailable('Conversion writer lacks final file admission'),
      };
    },
    captureDeviceIdentity: device,
    captureTargetRead(peer: string) {
      const link = ports.deviceLink() ?? unavailable('Original device unavailable');
      const identity = device(link);
      const access = link.captureRemoteAgentAccess(peer, true);
      const route = link.captureOrcaCatalogAuthority()(peer) ?? unavailable('Original device route unavailable');
      const check = () => {
        identity.assertCurrent();
        access();
        if (!route()) unavailable('Original device route changed');
      };
      check();
      return check;
    },
    captureWorktreeProtection() {
      deliver();
      const original = ports.worktreeProtection() ?? unavailable('Worktree activity unavailable');
      if (!database || original.client !== database.client) unavailable('Original worktree database unavailable');
      const { inputQueue, interactionBroker, fileConfirmation, pluginConfirmation } = original;
      const hold = ports.holdGeneration();
      const projectProtected = (sessionId: string) => {
        write();
        const now = ports.worktreeProtection();
        if (!sessionId || hold !== ports.holdGeneration() || now !== original || now.client !== database.client ||
            now.inputQueue !== inputQueue || now.interactionBroker !== interactionBroker ||
            now.fileConfirmation !== fileConfirmation || now.pluginConfirmation !== pluginConfirmation ||
            pluginConfirmation === undefined) unavailable('Worktree activity changed');
        original.assertCurrent();
        return inputQueue.hasPendingQueuedWork(sessionId) || interactionBroker.hasPending(sessionId) ||
          fileConfirmation.pendingSnapshots(sessionId).length > 0 || (pluginConfirmation?.pendingSnapshots(sessionId).length ?? 0) > 0;
      };
      return { projectProtected, assertRemovable(sessionId: string) {
        if (projectProtected(sessionId)) unavailable('Worktree is protected');
      } };
    },
    collaboration(log: MemoryPorts['log']) {
      deliver();
      return createHostCollaborationSettings({ ...botRuntime, log });
    },
    botRecords(resources: BotPorts) {
      deliver();
      return createHostBotMemoryAndState({ ...resources, ...botRuntime, makerMemory: originalManager });
    },
    lifecycle(resources: Omit<Parameters<typeof createHostBotLifecycleResources>[0], keyof BotRuntimeAuthority>) {
      deliver();
      if (typeof resources.deleteProjectSchedules !== 'function' || typeof resources.detachConnections !== 'function')
        unavailable('Original companion services unavailable');
      return createHostBotLifecycleResources({ ...resources, ...botRuntime });
    },
    dmThread(resources: Omit<Dm, 'current'>) {
      const identity = device();
      if (!database) unavailable('Companion database unavailable');
      let checkPeer: (() => void) | undefined;
      if (resources.caller.origin === 'device') {
        const origin = getDeviceLinkInvokeContext();
        const peer = origin?.controllerDeviceId;
        if (!origin || !peer || origin.sharedTask || isScopedPeer(peer) ||
            !['local-db:bots:dm-thread:ensure', 'local-db:bots:dm-thread:list'].includes(origin.channel))
          unavailable('Original inbound device request required');
        const dispatch = ports.inboundDispatch?.() ?? unavailable('Original device connection unavailable');
        const connected = dispatch.captureInboundController(peer);
        const epoch = dispatch.remoteInvokeEpoch(peer);
        checkPeer = () => {
          if (ports.inboundDispatch?.() !== dispatch || !connected() || dispatch.remoteInvokeEpoch(peer) !== epoch)
            unavailable('Original inbound device connection changed');
          resources.caller.assertAuthorized(origin.channel);
        };
      }
      const caller = resources.caller;
      const command = getDeviceLinkInvokeContext()?.channel;
      const { document, origin, signal, sharedTask } = caller;
      return createBotDmThreadSource({ ...resources, caller: { document, origin, signal, sharedTask, assertAuthorized(channel) {
        if (caller.document !== document || caller.origin !== origin || caller.signal !== signal ||
            caller.sharedTask !== sharedTask || (origin === 'device' && channel !== command))
          unavailable('Original caller changed');
        caller.assertAuthorized(channel);
      } }, current() {
        identity.assertCurrent();
        checkPeer?.();
        return { ownerId: database.userId, generation: stamp.ownerGeneration, clientEpoch: database.clientEpoch,
          db: database.client, profile, accountDirectory: directory, holdGeneration: ports.holdGeneration(), lease };
      } });
    },
    async openHistory() {
      write();
      const history = ports.history ?? unavailable('Original history executor unavailable');
      const runtime = history.runtime();
      const executor = runtime?.executor;
      if (!executor || typeof executor.sessionBinding !== 'function' || typeof executor.isRecovering !== 'function' ||
          typeof executor.pendingExclusiveSettlement !== 'function' || typeof executor.restoreSession !== 'function' ||
          typeof executor.isRunning !== 'function' || typeof executor.isSettling !== 'function' ||
          typeof executor.autoResumeHistory !== 'function' || typeof executor.closeRuntime !== 'function')
        unavailable('Original history executor unavailable');
      return openSessionHistoryForkSources({ ...history, profileHoldGeneration: authority.profileHoldGeneration,
        assertWritable: write, admission: { profile, current: () => ports.lease() } });
    },
    maintenance(call: Call) {
      const check = document(call);
      const generation = ports.holdGeneration();
      const grant = { assertAuthorized: check, assertWritable() {
        check(); write();
        if (ports.holdGeneration() !== generation) unavailable('Maintenance writer changed');
      } };
      const commands = maintenance ??= createHostMaintenanceLeafCommands(ports.maintenance ?? unavailable('Maintenance runtime unavailable'));
      return {
        policy: (input: unknown) => commands['worktree:set-auto-cleanup-policy'](grant, input),
        status: () => commands['maker:memory:tidy-status'](grant),
        cadence: (value: unknown) => commands['maker:memory:tidy-set-cadence'](grant, value),
        run: () => commands['maker:memory:tidy-run'](grant),
      };
    },
    captureWorkspaceRestart(call: Call) {
      const check = document(call);
      const generation = ports.holdGeneration();
      const original = ports.workspaceRestart?.() ?? unavailable('Workspace relaunch executor unavailable');
      const canSchedule = () => {
        check(); write();
        return ports.holdGeneration() === generation && ports.workspaceRestart?.() === original && original.canSchedule();
      };
      return { canSchedule, relaunch(botId: string) {
        if (!canSchedule()) unavailable('Workspace relaunch permission changed');
        original.relaunch(botId);
      } };
    },
  };
}
