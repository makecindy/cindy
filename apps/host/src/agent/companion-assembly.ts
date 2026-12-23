import { botDmThreadAuthoritySql, type BotDmThreadAuthority } from '../../../desktop/src/main/localDb/botDmThreadAuthorityCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { isHostRunnableCompanionLane } from '../feishu-companion-routes.js';
import type WebSocket from 'ws';
import { and, eq } from 'drizzle-orm';
import type { EngineKind } from '@cindy/maker-core';
import { COMPANION_CLOUD_STORE_READ_VERSION, COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION, isScopedPeer } from '@cindy/device-link';
import {
  getCurrentDbClientSnapshot, type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { parseJson } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { loadAgentInputQueueSnapshotCounts, readInputDeliveryReceipts } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { CompanionLog } from '../../../desktop/src/main/companion-cloud/types.js';
import type { createInputQueue } from './input-queue.mjs';
import type { createEventHub } from '../events.mjs';
import type { createHostCompanionEntry } from './companion-entry.js';
import { createHostCompanionLocal, type CompanionProfileSyncOptions } from './companion-local.js';
import {
  createHostCompanionAuthority,
  startHostCompanionRuntime,
  type CompanionProfileSyncResult,
  type HostCompanionReadSource,
} from './companion-runtime.js';
import { createCompanionAttachmentStage, createHostCompanionMedia } from './companion-media.js';

type InputQueue = ReturnType<typeof createInputQueue>;
type CompanionHomeLink = NonNullable<NonNullable<LocalPorts['coordination']>['homeLink']>;
type HandOver = NonNullable<CompanionHomeLink['handOver']>;
type LocalPorts = Parameters<typeof createHostCompanionLocal>[0];
type RuntimePorts = Parameters<typeof startHostCompanionRuntime>[0];
interface AuthorityFacts {
  owner: string;
  device: string | null;
  endpoint: string | undefined;
  realm: 'cn' | 'global';
  snapshot: CurrentDbClientSnapshot | null;
  remoteIdentityReady: boolean;
  authenticated: boolean;
  authClosed: boolean;
  graphReady: boolean;
  runtimeReady: boolean;
  boundaryPending: boolean;
}
type Scope = Pick<AuthorityFacts, 'owner' | 'realm'> & { device: string; endpoint: string; snapshot: CurrentDbClientSnapshot; holdGeneration: number };

export function holdHostCompanionProfile(input: Pick<InputQueue, 'holdForDesktop' | 'isHeldForDesktop'>, message: string, stop: () => void) {
  const newlyHeld = !input.isHeldForDesktop();
  input.holdForDesktop(message);
  if (newlyHeld) stop();
  return newlyHeld;
}

export function subscribeHostCompanionAuth(hub: Pick<ReturnType<typeof createEventHub>, 'subscribe'>, refresh: (authChanged: true) => void) {
  return hub.subscribe((event: { type?: string }) => {
    if (event.type === 'auth_changed') refresh(true);
  });
}

export function createHostCompanionAssembly(ports: {
  facts(): AuthorityFacts;
  input: Pick<InputQueue, 'enqueueCompanion' | 'stopCompanion' | 'isTurnRunning' | 'isTurnRecovering' | 'hasPendingQueuedWork'
    | 'rebuildCompanionContext' | 'closeRuntime' | 'withTaskInputSuspended' | 'wakeSession' | 'profileHoldGeneration' | 'isHeldForDesktop'>
    & Partial<Pick<InputQueue, 'applyCompanionClearBoundary'>>;
  entry: ReturnType<typeof createHostCompanionEntry>;
  request<T>(scope: Scope, ...args: Parameters<RuntimePorts['request']>): Promise<T>;
  openSocket(url: URL): Promise<WebSocket>;
  token(): string | null;
  refreshToken(): Promise<unknown>;
  local(scope: Scope, current: () => boolean): Omit<LocalPorts, 'current' | 'captureDelivery' | 'enqueue' | 'readDelivery' | 'isTurnActive'
    | 'rebuildContext' | 'applySessionClearedAt' | 'closeSession' | 'stopRetiredTask' | 'withTaskInputSuspended' | 'selfDeviceId' | 'coordination'
    | 'onChanged' | 'localChanges' | 'log'>;
  coordination: Pick<NonNullable<LocalPorts['coordination']>, 'listDevices' | 'receiveVersion' | 'homeLink' | 'uploadAvatar'>;
  handOver?: (...args: [...Parameters<HandOver>, write: () => void, trackReply: (check: () => void) => void]) => ReturnType<HandOver>;
  supportsProjectAutomation(): boolean;
  onProfileChanged?(botId: string): void;
  changed(): void;
  accountPreferenceChanged: RuntimePorts['accountPreferenceChanged'];
  peerInboxChanged: RuntimePorts['peerInboxChanged'];
  accountChangesResumed: RuntimePorts['accountChangesResumed'];
  log: CompanionLog;
  media?: RuntimePorts['media'];
}) {
  let bound: {
    scope: Scope;
    runtime: ReturnType<typeof startHostCompanionRuntime>;
    local: ReturnType<typeof createHostCompanionLocal>;
    notifyLocalChange(botId: string, options?: CompanionProfileSyncOptions): void;
  } | null = null;
  type SyncWrite = NonNullable<ReturnType<typeof createHostCompanionLocal>['host']['writeCloudSync']>;
  const observeSync = new AsyncLocalStorage<(write: SyncWrite) => SyncWrite>();
  let binding = Symbol();
  let heldReads: HostCompanionReadSource | null = null;
  let attachmentStage = createCompanionAttachmentStage();
  let readAuthority = createHostCompanionAuthority();
  let knownSnapshot: CurrentDbClientSnapshot | null = null;
  const knownSessions = new Map<string, string>();

  const capture = (allowHeld = false): Scope | null => {
    const f = ports.facts();
    if (!f.remoteIdentityReady || !f.authenticated || f.authClosed || !f.device || !f.endpoint || !f.snapshot || !f.graphReady
      || !f.runtimeReady || f.boundaryPending || (!allowHeld && ports.input.isHeldForDesktop())) return null;
    return { owner: f.owner, realm: f.realm, device: f.device, endpoint: f.endpoint, snapshot: f.snapshot,
      holdGeneration: ports.input.profileHoldGeneration() };
  };
  const isCurrent = (scope: Scope, next = capture()) => !!next && next.owner === scope.owner && next.realm === scope.realm
    && next.device === scope.device && next.endpoint === scope.endpoint && next.snapshot === scope.snapshot
    && next.holdGeneration === scope.holdGeneration;

  const stop = () => {
    binding = Symbol();
    heldReads = null;
    const previous = bound;
    bound = null;
    previous?.runtime.dispose(true);
  };

  const busy = (id: string) => ports.input.isTurnRunning(id) || ports.input.isTurnRecovering(id) || ports.input.hasPendingQueuedWork(id);
  return {
    stop() {
      stop();
      attachmentStage.dispose();
      attachmentStage = createCompanionAttachmentStage();
      readAuthority = createHostCompanionAuthority();
    },
    runtime: () => bound?.runtime ?? null,
    cloudReads: () => bound?.runtime ?? heldReads,
    readAuthority: () => readAuthority,
    captureSyncBinding() {
      const original = bound;
      if (!original || !isCurrent(original.scope)) throwIpcError('PRECONDITION_FAILED', 'Companion unavailable');
      const { scope, runtime } = original;
      const authorized = captureReplyIdentity(() => binding, () => readAuthority, () => readAuthority.capabilityRevision);
      function assertDeliveryCurrent() {
        const next = capture(true);
        if (!authorized() || !next || next.snapshot !== scope.snapshot || next.device !== scope.device ||
          next.endpoint !== scope.endpoint || next.realm !== scope.realm || next.owner !== scope.owner ||
          (bound !== null && bound !== original) ||
          (bound === original && !ports.input.isHeldForDesktop() && !runtime.ready()))
          throwIpcError('PRECONDITION_FAILED', 'Companion binding retired');
      }
      return {
        runtime, snapshot: scope.snapshot, realm: scope.realm, owner: scope.owner,
        assertDeliveryCurrent,
        observeWrite<T>(observe: (write: SyncWrite) => SyncWrite, run: () => Promise<T>) {
          return observeSync.run(observe, run);
        },
        assertCurrent() {
          assertDeliveryCurrent();
          if (original !== bound || !isCurrent(scope)) throwIpcError('PRECONDITION_FAILED', 'Companion writer retired');
        },
      };
    },
    captureWriteReplyScope() {
      return captureReplyIdentity(() => readAuthority, () => readAuthority.capabilityRevision, () => {
        const { owner, realm, device, endpoint, authenticated, authClosed } = ports.facts();
        return JSON.stringify([owner, realm, device, endpoint, authenticated, authClosed]);
      });
    },
    hold() {
      const scope = capture(true);
      const previous = bound;
      const readScopeCurrent = () => !!scope && ports.input.isHeldForDesktop() && isCurrent(scope, capture(true));
      const projection = scope && previous && isCurrent({ ...scope, holdGeneration: previous.scope.holdGeneration }, previous.scope)
        ? previous.runtime.captureHeldCloudReads(readScopeCurrent) : null;
      if (previous) {
        previous.runtime.dispose(true);
        bound = null;
      }
      heldReads = projection;
    },
    local: () => bound?.local ?? null,
    notifyLocalChange(botId: string, options?: CompanionProfileSyncOptions) {
      bound?.notifyLocalChange(botId, options);
    },
    syncProfileNow(botId: string, options?: CompanionProfileSyncOptions): Promise<CompanionProfileSyncResult> {
      return bound?.runtime.syncProfileNow(botId, options) ?? Promise.resolve({ synced: false, reason: 'unavailable' });
    },
    receiveVersion() {
      if (!bound?.runtime.ready()) return 0;
      return ports.supportsProjectAutomation() ? COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION : COMPANION_CLOUD_STORE_READ_VERSION;
    },
    mayDispatch(id: string) {
      const botId = knownSessions.get(id);
      return !botId || bound?.runtime.canRun(botId) === true;
    },
    refresh(authChanged = false) {
      const scope = capture();
      if (!scope) { if (!ports.input.isHeldForDesktop()) stop(); return; }
      if (bound && isCurrent(bound.scope, scope)) {
        if (authChanged) void bound.runtime.authChanged();
        else void bound.runtime.refresh();
        return;
      }
      if (knownSnapshot !== scope.snapshot) {
        knownSessions.clear();
        knownSnapshot = scope.snapshot;
      }
      stop();
      const current = () => isCurrent(scope);
      const assertCurrent = () => { if (!current()) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed'); };
      const listeners = new Set<(botId: string) => void>();
      const notifyLocalChange = (botId: string, options?: CompanionProfileSyncOptions) => {
        if (!current()) return;
        ports.onProfileChanged?.(botId);
        for (const notify of listeners) notify(botId);
        bound?.runtime.notifyProfileChanged(botId, options);
      };
      const local = createHostCompanionLocal({
        ...ports.local(scope, current), current, selfDeviceId: () => scope.device,
        captureDelivery: async botId => (await bound?.runtime.captureHome(botId)) ?? null,
        enqueue: ports.input.enqueueCompanion,
        async readDelivery(id, clientId) {
          assertCurrent();
          const [receipt] = await readInputDeliveryReceipts(id, [clientId], { readOnly: true });
          assertCurrent();
          return !!receipt && receipt.state !== 'unknown';
        },
        async isTurnActive(id) {
          assertCurrent();
          if (busy(id)) return true;
          const snapshot = await loadAgentInputQueueSnapshotCounts([id]);
          assertCurrent();
          return busy(id) || (snapshot[id] ?? 0) > 0;
        },
        async rebuildContext(id, fence) {
          fence.assertCurrent();
          if (ports.input.isTurnRunning(id)) return 'busy';
          return ports.input.rebuildCompanionContext(id, fence.assertCurrent);
        },
        ...(ports.input.applyCompanionClearBoundary ? {
          async applySessionClearedAt(id, clearedAtMs, fence) {
            fence.assertCurrent();
            return ports.input.applyCompanionClearBoundary!(id, clearedAtMs, fence.assertCurrent);
          },
        } : {}),
        closeSession: ports.input.closeRuntime,
        stopRetiredTask: ports.input.stopCompanion,
        withTaskInputSuspended: ports.input.withTaskInputSuspended,
        onChanged: notifyLocalChange,
        localChanges(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        coordination: {
          ...ports.coordination,
          homeLink: ports.coordination.homeLink && {
            ...ports.coordination.homeLink,
            handOver: ports.handOver && ((peer, bot, target, options) => ports.handOver!(peer, bot, target, options,
              () => { bound?.runtime.assertActionAccess(); assertCurrent(); },
              check => bound?.runtime.trackActionReply(check))),
          },
          hasClaimedInput: botId => bound?.runtime.hasClaimedInput(botId) === true,
          async stopTurn(id) {
            await ports.input.stopCompanion(id, () => { assertCurrent(); bound?.runtime.assertActionAccess(); });
          },
        },
        log: ports.log,
      });
      const writeSync = local.host.writeCloudSync;
      const runtime = startHostCompanionRuntime({
        entry: ports.entry, endpoint: scope.endpoint, selfDeviceId: scope.device, current, readAuthority,
        request: (...args) => ports.request(scope, ...args),
        token: ports.token, refreshToken: ports.refreshToken, openSocket: ports.openSocket,
        async readProfiles() {
          const rows = await scope.snapshot.client.drizzle.select({
            id: botProfiles.id,
            status: botProfiles.status,
            canonicalSessionId: botProfiles.canonicalSessionId,
            displayName: botProfiles.displayName,
            avatar: botProfiles.avatar,
            capabilitiesJson: botProfileVersions.capabilitiesJson,
          }).from(botProfiles)
            .leftJoin(botProfileVersions, and(
              eq(botProfileVersions.botId, botProfiles.id),
              eq(botProfileVersions.version, botProfiles.currentVersion),
            ));
          assertCurrent();
          const profiles = rows.map(row => ({
            id: row.id,
            status: row.status,
            canonicalSessionId: row.canonicalSessionId,
            displayName: row.displayName,
            avatar: row.avatar,
            keepCloudAvatar: row.capabilitiesJson ? parseJson(row.capabilitiesJson).cloudAvatarFallback === true : false,
          }));
          for (const profile of profiles) if (profile.canonicalSessionId) knownSessions.set(profile.canonicalSessionId, profile.id);
          return profiles;
        },
        host: { ...local.host, writeCloudSync: writeSync && ((...args) => {
          const observe = observeSync.getStore();
          return (observe ? observe(writeSync) : writeSync)(...args);
        }) },
        deliverClaimed: local.deliverClaimed, syncProfile: local.syncProfile,
        media: ports.media ?? ((api, live) => createHostCompanionMedia(api, live, scope.endpoint, undefined, attachmentStage)),
        readDelivery: local.readDelivery,
        changed: ports.changed,
        accountPreferenceChanged: key => { if (current()) ports.accountPreferenceChanged(key); },
        peerInboxChanged: () => { if (current()) ports.peerInboxChanged(); },
        accountChangesResumed: missed => { if (current()) ports.accountChangesResumed(missed); },
        async removeRetired(botId, disposition, assertRetired) {
          await local.removeRetired(botId, disposition, assertRetired);
          if (!current()) return;
          for (const [id, known] of knownSessions) if (known === botId) knownSessions.delete(id);
        },
        wakeQueued: () => {
          if (!current()) return;
          for (const [id, botId] of knownSessions) {
            if (bound?.runtime.canRun(botId) && ports.input.hasPendingQueuedWork(id))
              ports.input.wakeSession(id, 'companion-authority-refreshed');
          }
        },
        log: ports.log,
      });
      bound = { scope, runtime, local, notifyLocalChange };
    },
  };
}

export function createHostSessionReader(companionCanRun: (botId: string) => boolean, groupCanStart?: (sessionId: string) => boolean) {
  return async (sessionId: string, { forHandoff = false, forUserInput = false, allowInactive = false, forFeishuCard = false, forPrivateTopicHandoff = false } = {}) => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throw new Error('Host account changed');
    const db = snapshot.client.drizzle;
    const [stored] = await db.select({ row: sessions, botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey,
      archivedAt: botSessionLinks.archivedAt, profileStatus: botProfiles.status, profileHidden: botProfiles.hiddenAt })
      .from(sessions).leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId)).where(eq(sessions.id, sessionId)).limit(1);
    if (getCurrentDbClientSnapshot() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
    const task = stored?.row;
    if (forHandoff && (!task || task.status !== 'active' || task.hiddenAt != null)) return null;
    if (forUserInput && (!task || task.status === 'deleted' || (task.status === 'archived' && task.hiddenAt != null)))
      throwIpcError('NOT_FOUND', `Session ${sessionId} not found`);
    if (allowInactive && !task) return null;
    if (!stored || !task || (!allowInactive && task.status !== 'active' && !(forUserInput && task.status === 'archived')))
      throw new Error('session is not active');
    const { botId } = stored;
    const privateTopic = stored.role === 'thread' && (forPrivateTopicHandoff || !forHandoff)
      ? await snapshot.client.queryOne<BotDmThreadAuthority>(botDmThreadAuthoritySql, [sessionId]) : null;
    if (getCurrentDbClientSnapshot() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
    const permittedRole = stored.role === 'canonical' || (!!privateTopic && privateTopic.botId === botId) ||
      (forFeishuCard || !forHandoff && !forUserInput) && isHostRunnableCompanionLane(stored);
    const profileAllowsInput = stored.profileHidden == null || (stored.role === 'canonical' && !forHandoff);
    const companionEligible = task.source === 'bot' && !!botId && permittedRole && stored.archivedAt == null
      && stored.profileStatus === 'active' && profileAllowsInput && task.hiddenAt == null && task.status === 'active';
    const companionReady = companionEligible && companionCanRun(botId);
    if (forHandoff && (task.source === 'bot' || botId) && !companionReady) return null;
    const storedKind = task.agentKind;
    const agentKind: EngineKind = storedKind === 'acp' ? 'acp'
      : storedKind === 'codex' ? 'codex' : storedKind === 'pi' ? 'pi' : 'claude-code';
    const groupLane = task.source === 'bot' && !!botId && stored.role === 'group' && stored.archivedAt == null
      && task.status === 'active' && stored.profileStatus === 'active';
    return {
      id: task.id, status: task.status, source: task.source, parentSessionId: task.parentSessionId, botId, companionEligible, companionReady, groupLane,
      groupReady: groupLane && groupCanStart?.(sessionId) === true,
      remoteHostId: task.remoteHostId, agentDeviceId: task.agentDeviceId, orcaRole: task.orcaRole, orcaRemoteLead: task.orcaRemoteLead,
      agentKind, model: task.model, workingDir: task.workingDir, workspaceKind: task.workspaceKind,
      projectDir: task.projectDir, worktreePath: task.worktreePath,
      activeTurnStartedAt: task.activeTurnStartedAt, lastTurnEndedAt: task.lastTurnEndedAt,
      ...(groupLane ? { companion: { taskProjectDir: task.projectDir ?? (task.workspaceKind === 'project' ? task.workingDir : null) } } : {}),
      providerId: task.providerId, sdkSessionId: task.sdkSessionId,
      effort: task.effort, permissionMode: task.permissionMode, fastMode: task.fastMode, planModeEnabled: task.planModeEnabled,
    };
  };
}

export function createHostCompanionUserInput(ports: {
  readSession: ReturnType<typeof createHostSessionReader>;
  runtime(): Pick<ReturnType<typeof startHostCompanionRuntime>, 'captureHome'> | null;
  enqueue: InputQueue['enqueue'];
}) {
  return async (sessionId: string, input: unknown, options: unknown) => {
    const row = await ports.readSession(sessionId, { forUserInput: true });
    if (!row || (!row.botId && row.source !== 'bot')) return ports.enqueue(sessionId, input, undefined, options);
    const caller = getDeviceLinkInvokeContext();
    if (caller && (caller.sharedTask || isScopedPeer(caller.controllerDeviceId)))
      throwIpcError('PERMISSION_DENIED', 'Companion input requires a same-account device');
    caller?.assertInputDeliveryAccess?.();
    const authority = row.companionEligible && row.botId ? await ports.runtime()?.captureHome(row.botId) : null;
    if (!authority) throwIpcError('UNSUPPORTED_CAPABILITY', 'Companion is unavailable on this computer');
    return ports.enqueue(sessionId, input, undefined, options, undefined, (stored: typeof row) => {
      caller?.assertInputDeliveryAccess?.();
      authority.assertCurrent();
      if (stored.botId !== row.botId) throwIpcError('PRECONDITION_FAILED', 'Companion task changed before delivery');
    });
  };
}
