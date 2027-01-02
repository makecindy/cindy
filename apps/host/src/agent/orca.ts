import { createOrcaCompanionAccess, type HostOrcaCompanions } from './orca-companions.js';
import type { OrcaOkResult } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import type { MemberTarget } from '../assembly/orca-profile-operations.js';
import type { SavedTeamBatchApproval, SavedTeamStart, SavedTeamWorkerCreation } from '@cindy/mcps';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { Maker } from '@cindy/maker-core';
import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { readHostCollaborationSettings } from '../../../desktop/src/main/maker-host/collaborationSettingsCore.js';
import type { ProviderView } from '@cindy/model-providers';
import { and, desc, eq, gte, isNull } from 'drizzle-orm';

import { dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { ORCA_PEER_BOARD_CHANGED, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  getCachedOrcaPeerCollabSettingsService,
  resolveOrcaPeerCollabEnvMode,
} from '../../../desktop/src/main/maker-host/orcaPeerCollabSettingsCore.js';
import { isOrcaPeerDeliveryItem, type AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { DEFAULT_ORCA_WORKER_PERMISSION_MODE, resolveOrcaWorkerPermissionMode, type OrcaWorkerPermissionMode } from '../../../desktop/src/shared/orca-worker-permission-mode.js';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  listQueuedOrcaReportSessionIds,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createOrcaPeerCollabStore } from '../../../desktop/src/main/localDb/orcaPeerCollabStore.js';
import {
  createDbOrcaTeamResolvers,
  createOrcaPeerCollabHub,
} from '../../../desktop/src/main/maker-ipc/orcaPeerCollabHub.js';
import { isManagedDialogueWorkspace } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import * as store from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { createOrcaRemoteWorkers, type OrcaRemoteWorkersDeps } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkers.js';
import { createOrcaRemoteWorkerBridge } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkerBridge.js';
import { ORCA_EXECUTION_DEVICES_CHANNEL, ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_WORKER_PERMISSION_PREFERENCE, type InvokeResultPayload } from '@cindy/device-link';
import { messages, orcaTeams, orcaWorkers, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getWorkerDefaultsFromNewMaker } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { sendToSessionLocks, hasSendToSessionLock as hasSessionRouteLock, withSendToSessionLock as withSessionRouteLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { assertCollabProjectEnabled, readCollabEnableState } from '../../../desktop/src/main/maker-ipc/collabProjectPolicy.js';
import { createQueueReorderAdapter } from '../../../desktop/src/main/maker-ipc/sessionQueueControl.js';
import { createOrcaTeamEnd } from '../../../desktop/src/main/maker-ipc/orcaTeamEnd.js';
import { visibleMessageTextForConversationSearch } from '../../../desktop/src/main/localDb/conversationSearch.pure.js';
import { getOrcaWorkspaceInfoReadOnly, withRemoteWorkerDiagnostics } from '../../../desktop/src/main/maker-ipc/orcaDiagnostics.js';
import { readLatestWorkerTurnError } from '../../../desktop/src/main/maker-ipc/orcaTurnErrorQuery.js';
import { createOrcaLifecycleService, ORCA_WORKER_READY_MESSAGE } from '../../../desktop/src/main/maker-ipc/orcaLifecycleService.js';
import { createOrcaWorkerReportQueue } from '../../../desktop/src/main/maker-ipc/orcaWorkerReportQueue.js';
import { createOrcaInterAgentDispatcher, type DispatchOrcaInterAgentMessageResult } from '../../../desktop/src/main/maker-ipc/orcaInterAgentDispatcher.js';
import { readSessionSenderMessageAnchor } from '../../../desktop/src/main/maker-ipc/senderMessageAnchor.js';
import { hasCurrentOrcaReportMembers, readOrcaReportMembers } from '../../../desktop/src/main/maker-ipc/orcaReportRestore.js';
import { resolveOrcaImageAttachment } from '../../../desktop/src/main/maker-ipc/orcaImageAttachmentsCore.js';
import { createGhostAttachmentResolver } from '../../../desktop/src/main/mcp-integrations/ghostAttachmentResolveCore.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { hostBlobStore } from '../media-store.js';
import {
  clearManualInterrupt, forgetKnownOrcaWorkerSession, getManualInterrupt, markKnownOrcaWorkerSession,
  markManualInterrupt, restoreManualInterrupt,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import {
  clearOrcaMcpHydrated, isOrcaMcpHydrated, knownNonOrcaSessionIds,
  markOrcaMcpHydratedIfNeeded,
} from '../../../desktop/src/main/maker-ipc/orcaMcpHydrationCache.js';
import {
  acpLeadBriefings, appendOrcaDiscoveryPrompt, applyLeadVendorOptions, prepareAcpRoleBriefingForStart,
  preparePersistedOrcaSessionStart, synthesizeOrcaVendorOptionsFromDb,
} from '../../../desktop/src/main/maker-ipc/orcaSessionStartOptions.js';
import { readHostModelVisibility } from '../ipc-bindings/model-visibility.js';
import { buildLocalProviderRoutingContext, visibleDiscoveryProviders } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import {
  captureOrcaDeliveryBaselines, createOrcaTeamService, evaluateOrcaDeliveryScope, findFocusTargetWorker,
  type OrcaTeamServiceDeps,
} from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import { buildOrcaLeadSessionSnapshot, createOrcaWorkerCreationService } from '../../../desktop/src/main/maker-ipc/orcaWorkerCreationService.js';
import { listPluginEngineViewsForAdmission } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { createOrcaWorkerResumeScheduler } from '../../../desktop/src/main/maker-ipc/orcaWorkerResumeScheduler.js';
import {
  createWorkerWorktree, getWorkerOwnedWorktree, resolveWorkerWorktreeSourceSelection,
} from '../../../desktop/src/main/maker-ipc/orcaWorkerWorktreeCore.js';
import type { OrcaMemberCommandPorts } from '../../../desktop/src/main/maker-ipc/orcaMemberCommandsCore.js';
import { registerOrcaTeamUiHandlers } from '../../../desktop/src/main/maker-ipc/orcaTeamUiHandlers.js';
import { readWorkerUpdatePayload, registerOrcaWorkerControlHandlers } from '../../../desktop/src/main/maker-ipc/orcaWorkerControlHandlers.js';
import {
  assertWorkerPermissionReset,
  describeWorkerPermissionPreference,
  readWorkerPermissionResetConfirmation,
} from '../../../desktop/src/main/maker-ipc/workerPermissionPreference.js';
import { createOrcaUiAssignmentDispatchClaims, createOrcaUiAssignmentHistoryGate } from '../../../desktop/src/main/maker-ipc/orcaUiAssignmentHistoryGate.js';
import { throwOrcaServiceFailure } from '../../../desktop/src/main/maker-ipc/orcaServiceFailure.js';
import { OrcaWorkerPermissionConfirmBridge } from '../../../desktop/src/main/maker-ipc/orcaWorkerPermissionConfirmBridge.js';
import { approveSavedTeamBatch, startOrcaTeamWithPermissionGate } from '../../../desktop/src/main/maker-ipc/orcaStartTeamPermissionGate.js';
import type { IpcHandlerRegistry } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import type { MakerSessionCreateOpts } from '../../../desktop/src/main/maker-ipc/sessionRequest.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { cancelPrecreatedWorktree } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createOrcaWorkerSettings, workerPermissionAfter, type WorkerRolesStorage } from '../../../desktop/src/main/maker-ipc/workerRolesCore.js';
import { storedSessionOptions, type createInputQueue } from './input-queue.mjs';
import { assertHostOrcaRouteSupported, assertHostTaskExecutionSupported } from './send-preflight.js';
import { getNewMakerWorktreeBranchPreference } from './worktree-branch-preferences.js';
import type { createHostRuntimeSelection } from './runtime-selection.js';
import type { createHostModelGroups } from './model-groups.js';

import { createMemberProjectReader } from '../../../desktop/src/main/maker-ipc/orcaMemberProjectsCore.js';
import { createWorkerChangePublisher } from './orcaWorkerIndex.js';

const log = createLogger('host-orca');
type InputQueue = ReturnType<typeof createInputQueue>;
type Row = NonNullable<Awaited<ReturnType<typeof getSessionRowSnapshotStrict>>>;
type CreatePorts = Parameters<typeof createOrcaWorkerCreationService>[0];

interface HostOrcaPorts {
  companions?: HostOrcaCompanions;
  captureNewWork?: (deferUntilNewInput?: boolean) => () => void;
  profileDir: string;
  ownerDir: string;
  current(): boolean;
  getMaker(): Maker | undefined;
  input: InputQueue;
  selection: Pick<ReturnType<typeof createHostRuntimeSelection>, 'admitLocalRoute' | 'assertReviewSettingsUnlocked' | 'pendingSwitches'>;
  modelGroups: ReturnType<typeof createHostModelGroups>['sessionStart'];
  assertProviderExecutionSupported(sessionId: string, providerId?: string | null): void;
  readProviderViews(): Promise<ProviderView[]>;
  readClaudeApiKey(): string | null;
  admitPluginEngine: NonNullable<CreatePorts['admitPluginEngineWorker']>;
  selfDeviceId(): string | null;
  remoteInvoke(deviceId: string, channel: string, args: unknown[], assertRequestCurrent?: () => void): Promise<InvokeResultPayload>;
  listDevices: OrcaRemoteWorkersDeps['listDevices'];
  hasConfirmationChannel(sessionId: string): boolean;
  confirmationTimeoutMs?: number;
  t(key: string): string;
  readOwnerStamp?: () => HostIpcOwnerStamp | null;
  publish(event: Record<string, unknown>): void;
}

export function createHostOrca(ports: HostOrcaPorts) {
  const owner = getCurrentDbClientSnapshot();
  const controllerAuthority = new AsyncLocalStorage<() => void>();
  const agentPreferenceChange = new AsyncLocalStorage<{ confirmedUpgrade: boolean }>();
  const focusClaims = new Map<string, Set<object>>();
  const pendingTeamStarts = new Map<string, { count: number }>();
  const closingTeams = new Map<string, Promise<{ ok: true }>>();
  const workerCreations = new Set<Promise<unknown>>();
  let closed = false;
  const ownerDbIsCurrent = () => !!owner && getCurrentDbClientSnapshot() === owner;
  const current = () => !closed && ownerDbIsCurrent() && ports.current();
  function assertRollbackStorage() {
    if (!ownerDbIsCurrent()) throwIpcError('PRECONDITION_FAILED', 'The Worker creation database is no longer open');
  }
  function assertOwner() {
    if (!current()) throwIpcError('PRECONDITION_FAILED', 'Account changed');
    ports.input.assertOrcaDispatchAllowed();
  }
  function captureAuthority(assertLease?: () => void) {
    const controller = controllerAuthority.getStore();
    const holdGeneration = ports.input.profileHoldGeneration();
    const assertCurrent = () => {
      assertLease?.();
      assertOwner();
      if (ports.input.profileHoldGeneration() !== holdGeneration)
        throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed');
      controller?.();
    };
    assertCurrent();
    return assertCurrent;
  }
  function maker() {
    const value = ports.getMaker();
    if (!value) throwIpcError('PRECONDITION_FAILED', 'Agent runtime is unavailable');
    return value;
  }
  const coordinator = () => ports.input.orcaCoordinator() as import('../../../desktop/src/main/maker-ipc/agent-input-coordinator.js').AgentInputCoordinator;
  const publishWorkerChanged = createWorkerChangePublisher(current, ports.publish);
  const publishCreated = (sessionId: string) => ports.publish({ type: 'session_changed', action: 'create', sessionId });
  const confirm = new OrcaWorkerPermissionConfirmBridge({
    timeoutMs: ports.confirmationTimeoutMs,
    broadcast: (channel, payload) => {
      if (current()) ports.publish({ ...(payload as Record<string, unknown>),
        type: channel === MAKER_PUSH.INTERACTION_REQUEST ? 'interaction_request' : 'interaction_dismissed' });
    },
    logger: log,
  });

  const permissions = createOrcaWorkerSettings(ports.profileDir, ports.ownerDir);
  let permissionMode = resolveOrcaWorkerPermissionMode(undefined);
  let permissionGeneration = -1;
  let permissionAlignment: { generation: number; done: Promise<void> } | null = null;
  const readSettings = () => readHostCollaborationSettings(ports.profileDir);
  async function initialize() {
    const heldAtStart = ports.input.isHeldForDesktop();
    const generation = ports.input.profileHoldGeneration();
    const override = await permissions.read();
    if (!heldAtStart && !ports.input.isHeldForDesktop() && ports.input.profileHoldGeneration() === generation) {
      permissionMode = resolveOrcaWorkerPermissionMode(override);
      permissionGeneration = generation;
    }
    if (current()) store.setRemoteWorkerStatusProvider(remoteWorkers.workerStatusProjection);
    if (current() && resolveOrcaPeerCollabEnvMode() === 'on') {
      await peerCollabHub.reconcileMissedDisableOnTakeover().catch(() => undefined);
    }
  }

  const isPluginEnabled = (pluginId: 'collab', directory?: string) =>
    createPluginRegistry().isEnabled(pluginId, directory);
  async function assertLocalExecution(id: string, row: Pick<Row, 'orcaRole' | 'orcaRemoteLead'>) {
    assertHostOrcaRouteSupported(row, true);
    if (row.orcaRole === 'worker' && await store.getRemoteWorkerByProxySession(id))
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This Worker runs on another computer');
  }
  const companions = createOrcaCompanionAccess(ports.companions, captureAuthority);
  async function assertOrcaTaskExecution(id: string, row: Row) {
    assertHostTaskExecutionSupported(row, true, row.source === 'bot' && await companions.canLead(id));
    await assertLocalExecution(id, row);
  }
  async function admitLead(id: string, assertCurrent = captureAuthority()) {
    const row = await getSessionRowSnapshotStrict(id);
    if (!row || row.status !== 'active') throwIpcError('NOT_FOUND', 'Lead task is unavailable');
    await assertOrcaTaskExecution(id, row);
    if (row.orcaRole === 'worker' || row.orcaRemoteLead)
      throwIpcError('PRECONDITION_FAILED', '[WORKER_CANNOT_NEST] a worker task cannot start collaboration');
    assertCollabProjectEnabled(row, isPluginEnabled, isManagedDialogueWorkspace);
    await ports.selection.assertReviewSettingsUnlocked(id);
    assertCurrent();
    return dbToMakerEngineKind(row.agentKind);
  }
  function assertWorkerOptions(input: { executionDeviceId?: string; agentDeviceId?: string | null }) {
    const self = ports.selfDeviceId();
    if (!input.executionDeviceId || input.executionDeviceId === 'local' || input.executionDeviceId === self) {
      if (input.agentDeviceId && input.agentDeviceId !== 'local' && input.agentDeviceId !== self)
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Choose this computer for the Worker Agent');
    }
  }
  const localExecution = (id?: string) => !id || id === 'local' || id === ports.selfDeviceId();
  const peerCollabSettings = getCachedOrcaPeerCollabSettingsService(ports.profileDir);
  const peerCollabStore = createOrcaPeerCollabStore();
  async function assertPeerExecution(
    targetSessionId: string,
    senderSessionId: string,
    expectedLinkEpoch?: number,
  ): Promise<void> {
    if (!peerCollabSettings.isEffectiveEnabled()) {
      throwIpcError('PERMISSION_DENIED', 'Peer collaboration is disabled');
    }
    if (!senderSessionId || senderSessionId === targetSessionId) {
      throwIpcError('PERMISSION_DENIED', 'Peer collaboration sender is invalid');
    }
    const [targetTeam, senderTeam] = await Promise.all([
      store.getTeamByWorkerSession(targetSessionId),
      store.getTeamByWorkerSession(senderSessionId),
    ]);
    if (!targetTeam || !senderTeam || targetTeam.status !== 'active' || targetTeam.id !== senderTeam.id) {
      throwIpcError('PERMISSION_DENIED', 'Peer collaboration team is not active');
    }
    const workers = await store.listWorkersByTeamIncludingArchived(targetTeam.id);
    const targetWorker = workers.find((w) => w.sessionId === targetSessionId);
    const senderWorker = workers.find((w) => w.sessionId === senderSessionId);
    const isActiveLocalWorker = (worker: typeof targetWorker): boolean =>
      Boolean(worker && worker.archived !== true && !worker.executionDevice);
    if (!isActiveLocalWorker(targetWorker) || !isActiveLocalWorker(senderWorker)) {
      throwIpcError('PERMISSION_DENIED', 'Peer collaboration worker is not active');
    }
    const link = await peerCollabStore.getLink({
      teamId: targetTeam.id,
      memberASessionId: senderSessionId,
      memberBSessionId: targetSessionId,
    });
    if (
      !link
      || link.status !== 'active'
      || (expectedLinkEpoch !== undefined && link.linkEpoch !== expectedLinkEpoch)
    ) {
      throwIpcError('PERMISSION_DENIED', 'Peer collaboration link is not active');
    }
  }
  async function assertQueuedExecution(id: string, origin: Extract<AgentInputQueuedMessage['origin'], { kind: 'orca' }>,
    item?: AgentInputQueuedMessage) {
    assertOwner();
    const row = await getSessionRowSnapshotStrict(id);
    if (row?.orcaRemoteLead) {
      const lead = parseOrcaRemoteLead(row.orcaRemoteLead);
      const expectedLeadSenderIds = lead
        ? [lead.leadSessionId, `${lead.leadDeviceId}::${lead.leadSessionId}`]
        : [];
      if (row.status !== 'active' || !lead || lead.releasedAt !== undefined ||
          !origin.senderSessionId || !expectedLeadSenderIds.includes(origin.senderSessionId) || item?.fromDeviceLinkClient !== true)
        throwIpcError('PERMISSION_DENIED', 'Collaboration assignment is no longer active');
      await assertOrcaTaskExecution(id, row);
      assertOwner();
      return;
    }
    if (item && isOrcaPeerDeliveryItem(item)) {
      if (!row || row.status !== 'active' || row.orcaRole !== 'worker' || !origin.senderSessionId) {
        throwIpcError('PERMISSION_DENIED', 'Peer collaboration target is unavailable');
      }
      await assertOrcaTaskExecution(id, row);
      await assertPeerExecution(id, origin.senderSessionId, item.orcaPeerDelivery?.linkEpoch);
      assertOwner();
      return;
    }
    if (!row || row.status !== 'active' || !origin.senderSessionId ||
        (row.orcaRole !== 'lead' && row.orcaRole !== 'worker'))
      throwIpcError('PERMISSION_DENIED', 'Collaboration assignment is no longer active');
    await assertOrcaTaskExecution(id, row);
    const workerSessionId = row.orcaRole === 'worker' ? id : origin.senderSessionId;
    const leadSessionId = row.orcaRole === 'worker' ? origin.senderSessionId : id;
    const workers = await store.listWorkersByLead(leadSessionId);
    const members = item && readOrcaReportMembers(item);
    if (item?.orcaReportDelivery ? !members || !hasCurrentOrcaReportMembers(members, workers)
      : !workers.some(worker => worker.sessionId === workerSessionId))
      throwIpcError('PERMISSION_DENIED', 'Collaboration assignment is no longer active');
    assertOwner();
  }

  async function readStartOptions(id: string): Promise<MakerSessionCreateOpts> {
    const row = await getSessionRowSnapshotStrict(id);
    if (!row || row.status !== 'active') throwIpcError('NOT_FOUND', 'Task is unavailable');
    await assertOrcaTaskExecution(id, row);
    const options = { ...storedSessionOptions(row), id, workspaceKind: row.workspaceKind } as MakerSessionCreateOpts;
    await synthesize(id, options, row);
    return options;
  }
  async function synthesize(id: string, opts: MakerSessionCreateOpts, row: Pick<Row, 'orcaRole'>) {
    delete opts.orcaRole;
    if (opts.vendorOptions) {
      const { orcaRole, orcaRemoteLead, orcaRemoteWorker, orcaWorkflowId, orcaLeadSessionId,
        orcaWorkerSessionId, orcaWorkerId, initialWorker, ...common } = opts.vendorOptions;
      opts.vendorOptions = common;
    }
    if (row.orcaRole === 'worker' || row.orcaRole === 'lead') opts.orcaRole = row.orcaRole;
    if (row.orcaRole === 'worker') markKnownOrcaWorkerSession(id);
    const hasRole = await synthesizeOrcaVendorOptionsFromDb(id, opts);
    if (opts.orcaRole && !hasRole) throwIpcError('PRECONDITION_FAILED', 'Collaboration assignment is unavailable');
    return hasRole;
  }

  const hasPendingAgentSwitch = (id: string) => !!ports.selection.pendingSwitches.get(id);
  const resume = createOrcaWorkerResumeScheduler<store.OrcaWorkerRecord>({
    withSessionLock: withSessionRouteLock,
    hasActiveSend: hasSessionRouteLock,
    async resume({ sessionId }, cancelled, assertCurrent, assertStartup) {
      if (cancelled() || hasPendingAgentSwitch(sessionId) || maker().getSession(sessionId)) return false;
      const opts = await readStartOptions(sessionId);
      await assertCurrent?.();
      assertOwner();
      if (cancelled()) return false;
      try {
        await controllerAuthority.exit(() => ports.input.startPorts().bootstrapSession(opts, () => {
          assertOwner();
          assertStartup?.();
          if (cancelled()) throw new Error('Worker resume cancelled');
        }, false, ports.input.profileRouteStartupSignal()));
        await assertCurrent?.();
        assertOwner();
        if (cancelled()) throw new Error('Worker resume cancelled');
        return true;
      } catch (error) {
        if (current()) await ports.input.closeRuntime(sessionId);
        throw error;
      }
    },
  });

  const resolveAttachment = createGhostAttachmentResolver(hostBlobStore, createImageCacheStore(() => ports.profileDir));
  let restoredReportAcceptance: Parameters<typeof createOrcaInterAgentDispatcher>[0]['prepareRestoredReportAcceptance'];
  const dispatcher = createOrcaInterAgentDispatcher({
    isOrcaPeerCollabEnabled: () => peerCollabSettings.isEffectiveEnabled(),
    planOrcaRosterNote: id => store.orcaTeamRosterNotes.plan(id),
    directWorkerRecovery: {
      getInputAbortSignal: id => coordinator().getInputAbortSignal(id),
      tagDirectWorkerCreateOpts: (id, createOpts) => ports.input.tagDirectWorkerCreateOpts(id, createOpts),
      rememberDirectWorkerInput: (runtime, generation, item, signal) =>
        ports.input.rememberDirectWorkerInput(runtime, generation, item, signal),
    },
    prepareRestoredReportAcceptance: id => restoredReportAcceptance?.(id),
    createId: randomUUID,
    getSessionMeta: id => maker().getSessionMeta(id),
    getSessionRowSnapshot: getSessionRowSnapshotStrict,
    getLiveSession: id => maker().getSession(id),
    needsOrcaRuntimeRefresh: id => !isOrcaMcpHydrated(id) && maker().getSession(id)?.agentKind === 'acp',
    shouldQueueNewTurn: (id, report) => coordinator().shouldQueueNewTurn(id, report),
    hasSendToSessionLock: hasSessionRouteLock,
    withSendToSessionLock: withSessionRouteLock,
    steerControlInput: (id, item, expectedTurn) => {
      const assertRequest = controllerAuthority.getStore();
      const check = ports.captureNewWork?.();
      return coordinator().steerControlInput(id, { item }, { ...expectedTurn,
        beforeMutation: async () => { assertRequest?.(); check?.(); } });
    },
    steerControlInputWithOutcome: (id, item, expectedTurn) => {
      const assertRequest = controllerAuthority.getStore();
      const check = ports.captureNewWork?.();
      return coordinator().steerControlInputWithOutcome(id, { item }, { ...expectedTurn,
        beforeMutation: async () => { assertRequest?.(); check?.(); } });
    },
    checkPeerDeliveryReceipt: (id, clientId) => coordinator().checkPeerDeliveryReceipt(id, clientId),
    buildCreateOptsForQueuedSession: readStartOptions,
    enqueueQueuedMessage(id, item, own) {
      const assertCurrent = captureAuthority();
      return controllerAuthority.exit(() => ports.input.enqueueOrca(id, item, own, assertCurrent));
    },
    async reserveNextQueuedMessage(id, item, onReserved, beforeReserve) {
      const assertCurrent = captureAuthority();
      const queue = coordinator();
      const beforeNewInput = ports.captureNewWork?.(true);
      await queue.ensureQueueRestored(id);
      if (!queue.isQueueRestored(id)) throw new Error('Worker input queue is unavailable');
      await beforeReserve?.();
      assertCurrent();
      return controllerAuthority.exit(() => queue.reserveNextInput(id, item, {
        onReserved, beforeNewInput: () => { assertCurrent(); beforeNewInput?.(); },
      }).reserved);
    },
    useHostSendTransaction: true,
    async sendToSessionInternal(params) {
      const { targetSessionId: id, clientId, persistedContent, origin, onAccepted } = params;
      const assertCurrent = captureAuthority();
      const opts = await readStartOptions(id);
      if (origin?.kind === 'orca') {
        await assertQueuedExecution(
          id,
          origin,
          params.orcaPeerDelivery
            ? ({ origin, orcaPeerDelivery: params.orcaPeerDelivery } as AgentInputQueuedMessage)
            : undefined,
        );
      }
      assertCurrent();
      const wasLive = !!maker().getSession(id);
      let writeStarted = false;
      const unknown = { ok: false as const, errorCode: 'DELIVERY_UNKNOWN' as const,
        message: 'The message may have arrived. Check the task history and queue before sending again.' };
      try {
        const result = await controllerAuthority.exit(() => ports.input.send(id, params.userMessage ?? { type: 'user', content: params.message }, opts, {
          assertOrcaAuthority: assertCurrent,
          persistUserMessage: {
            clientId, content: persistedContent, origin, delivery: 'turn',
            onPersisting: () => { assertCurrent(); writeStarted = true; },
            onPersisted: async () => { assertCurrent(); await onAccepted?.(); },
            autoReviewUserText: params.autoReviewUserText,
          },
        }));
        if (result?.kind !== 'session-dispatch' || !result.dispatched) {
          if (writeStarted) return unknown;
          return { ok: false, errorCode: result?.code === 'SESSION_RUNNING' ? 'BUSY' : 'INTERNAL',
            message: result?.message ?? 'Orca message was not accepted' };
        }
        const row = await getSessionRowSnapshotStrict(id);
        return { ok: true, targetSessionId: id, agentKind: opts.agentKind,
          wakeKind: wasLive ? 'already-active' : 'resumed',
          targetTitle: row?.title ?? null,
          targetLastUserSendAt: row?.userSendAt == null ? null : new Date(row.userSendAt).toISOString() };
      } catch (error) {
        if (writeStarted) return unknown;
        if (isIpcError(error) && error.code === 'SESSION_RUNNING')
          return { ok: false, errorCode: 'BUSY', message: error.message };
        throw error;
      }
    },
    async createDbMessage() { throw new Error('Orca dispatch must use the send transaction'); },
    async beginDirectTurnChangeSet() { throw new Error('Orca dispatch must use the send transaction'); },
    abortDirectTurnChangeSet() {},
    async resolveWorkerSenderLabel(workerId, fallback) {
      const link = await store.getWorkerLink({ workerId });
      return link ? (await store.listWorkersByLead(link.leadSessionId)).find(w => w.id === workerId)?.role ?? fallback : fallback;
    },
    resolveWorkerSessionLink: workerId => store.getWorkerLink({ workerId }),
    async resolveSenderMessageClientId(senderSessionId, candidateOrRemoteClientId) {
      if (await remoteWorkers.isRemoteWorker(senderSessionId).catch(() => false)) {
        return sanitizeSourceMessageClientId(candidateOrRemoteClientId);
      }
      const candidates = [
        candidateOrRemoteClientId,
        coordinator().getActiveInputClientId(senderSessionId),
        coordinator().getAcceptedInputProvenance(senderSessionId)?.retrySourceClientId,
      ];
      return readSessionSenderMessageAnchor(getCurrentDbClientSnapshot()?.client.drizzle, senderSessionId, {
        candidateClientIds: candidates,
      });
    },
    async validateImageAttachments(inputs) {
      const images = [];
      for (const input of inputs) {
        const resolved = resolveOrcaImageAttachment(input, resolveAttachment);
        if (!resolved) return { ok: false, message: 'An Orca image is unavailable on this computer' };
        const file = await fs.stat(resolved.absPath).catch(() => null);
        if (!file?.isFile()) return { ok: false, message: 'An Orca image is unavailable on this computer' };
        images.push({ path: resolved.absPath, name: path.basename(resolved.absPath),
          ext: path.extname(resolved.absPath).toLowerCase(), size: file.size, mimeType: resolved.mimeType });
      }
      return { ok: true, images };
    },
    isSessionRunningError: error => error instanceof Error && /SESSION_RUNNING/.test(error.message),
    log,
  });
  const dispatch = dispatcher.dispatchOrEnqueueOrcaInterAgentMessage;
  const remoteWorkers = createOrcaRemoteWorkers({
    getOwnerToken: getCurrentDbClientSnapshot,
    runInBackground: run => controllerAuthority.exit(() => runOutsideDeviceLinkInvokeContext(run)),
    remoteInvoke(deviceId, channel, args) {
      const assertRequestCurrent = channel === ORCA_REMOTE_WORKER_OPEN_CHANNEL || channel === MAKER_INVOKE.INPUT_ENQUEUE
        ? controllerAuthority.getStore() : undefined;
      return ports.remoteInvoke(deviceId, channel, args, assertRequestCurrent);
    },
    listDevices: ports.listDevices,
    getTeamService: () => team,
    async notifyBlockedInput(ref, clientId, message, isCurrent) {
      const result = await dispatch({ targetSessionId: ref.leadSessionId, workerId: ref.workerId,
        source: 'worker', senderLabel: 'Worker', rawContent: message, reportClientId: clientId,
        queueNoticeIfCurrent: isCurrent, meta: { source: 'orca-remote-worker', context: 'blocked-input' } });
      return result.ok;
    },
    broadcastOrcaWorkerChanged: publishWorkerChanged,
    async readLeadTitle(id) { return (await getSessionRowSnapshotStrict(id))?.title ?? ''; },
    resolveSenderMessageClientId: id =>
      readSessionSenderMessageAnchor(getCurrentDbClientSnapshot()?.client.drizzle, id, {
        candidateClientIds: [
          coordinator().getActiveInputClientId(id),
          coordinator().getAcceptedInputProvenance(id)?.retrySourceClientId,
        ],
      }),
    log,
  });
  let remoteWorkerBridge: ReturnType<typeof createOrcaRemoteWorkerBridge> | null = null;

  const queueReorder = createQueueReorderAdapter({
    getCoordinator: coordinator,
    getLiveSession: id => maker().getSession(id),
    hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false,
  });
  async function closeWorker(id: string, assertCurrent?: () => Promise<void>) {
    await assertCurrent?.();
    await ports.getMaker()?.getSession(id)?.abort();
    await assertCurrent?.();
    await ports.input.closeRuntime(id);
  }
  const queueTools = {
    async getSessionQueueSnapshot(id) {
      const queue = coordinator();
      await queue.ensureQueueRestored(id);
      const snapshot = queue.getQueueControlSnapshot(id);
      const inspection = queue.getQueueInspection(id);
      const orcaSources = queue.getOrcaQueueInspectionSources(id);
      return {
        pendingQueue: snapshot.pendingQueue, steeringClientIds: snapshot.steeringQueueClientIds,
        consumingClientIds: inspection.filter(item => item.consuming).map(item => item.queuedMessageId),
        inspectionMessages: inspection.map(item => ({ ...item, source:
          item.source === 'orca'
            ? orcaSources.get(item.queuedMessageId) === 'peer' || orcaSources.get(item.queuedMessageId) === 'worker' ? 'worker' as const : 'lead' as const
            : item.source === 'scheduler' ? 'scheduler' as const : 'user' as const })),
        isWorking: ports.input.isTurnRunning(id), willQueue: queue.shouldQueueNewTurn(id) || hasSessionRouteLock(id),
        queuePaused: queue.isQueuePaused(id),
      };
    },
    async ensureWorkerQueueRestored(id) {
      const queue = coordinator();
      await queue.ensureQueueRestored(id);
      return queue.isQueueRestored(id);
    },
    removeQueuedMessage(id, clientId, expected) {
      const queue = coordinator();
      if (!queue.hasQueuedItemWhere(id, item => item.clientId === clientId && (!expected || item === expected))) return false;
      queue.remove(id, clientId);
      return !queue.hasQueuedItemWhere(id, item => item.clientId === clientId);
    },
    replaceQueuedMessage: (id, clientId, next, expected) =>
      (!expected || coordinator().hasQueuedItemWhere(id, item => item === expected)) && coordinator().replaceQueuedMessage(id, clientId, next),
    mergeQueuedMessages: (id, ids, build) => coordinator().mergeQueuedMessagesAtomically(id, ids, build).merged,
    holdQueuedMessage: (id, clientId, gate) => ports.input.setHold(id, clientId, gate),
    releaseQueueHold: (id, gate, clientId) => ports.input.setHold(id, null, clientId === undefined ? gate : { ...gate, releaseClientId: clientId }),
  } satisfies Pick<OrcaTeamServiceDeps, 'getSessionQueueSnapshot' | 'ensureWorkerQueueRestored' |
    'removeQueuedMessage' | 'replaceQueuedMessage' | 'mergeQueuedMessages' |
    'holdQueuedMessage' | 'releaseQueueHold'>;
  function workerDispatchResult(result: DispatchOrcaInterAgentMessageResult) {
    return result.ok ? { ...result, targetTitle: result.targetTitle ?? null,
      targetLastUserSendAt: result.targetLastUserSendAt ?? null } : result;
  }
  const peerCollabHub = createOrcaPeerCollabHub({
    store: peerCollabStore,
    isEnabled: () => peerCollabSettings.isEffectiveEnabled(),
    getDisableEpoch: () => peerCollabSettings.getDisableEpoch(),
    getDisableEpochState: () => peerCollabSettings.getDisableEpochState(),
    getAccountScopeId: () => owner?.userId ?? '',
    onBoardChanged: (event) => {
      if (!current()) return;
      const ownerStamp = ports.readOwnerStamp?.() ?? { dataOwnerId: owner?.userId ?? null, ownerGeneration: 0 };
      if (!ownerStamp.dataOwnerId) return;
      ports.publish({ type: 'plugin_push', channel: ORCA_PEER_BOARD_CHANGED, payload: event, ownerStamp });
    },
    ...createDbOrcaTeamResolvers(),
    getCoordinator: () => coordinator(),
    dispatchPeerMessage: (params) =>
      dispatch({
        targetSessionId: params.targetSessionId,
        rawContent: params.body,
        initialTaskClientId: params.messageId,
        source: 'worker',
        senderLabel: params.senderLabel,
        senderSessionId: params.senderSessionId,
        ...(params.senderWorkerId ? { workerId: params.senderWorkerId } : {}),
        delivery: params.delivery,
        peerDelivery: true,
        peerDeliveryMeta: {
          messageKind: params.messageKind,
          expectsReply: params.expectsReply,
          ...(params.replyToMessageIds?.length
            ? {
                replyToMessageId: params.replyToMessageIds[0],
                replyToMessageIds: params.replyToMessageIds,
              }
            : {}),
          ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
          ...(params.assignmentId ? { assignmentId: params.assignmentId } : {}),
          linkEpoch: params.linkEpoch,
          teamMessageId: params.messageId,
          teamMessageRevision: 1,
        },
        meta: {
          source: 'host-orca/peer-collab',
          context: `peer_message/${params.senderSessionId}/${params.targetSessionId}`,
        },
      }),
    dispatchHostNotice: (params) =>
      dispatch({
        targetSessionId: params.targetSessionId,
        rawContent: params.rawContent,
        initialTaskClientId: params.clientId,
        source: params.targetRole === 'lead' ? 'worker' : 'lead',
        senderLabel: params.senderLabel,
        ...(params.senderSessionId ? { senderSessionId: params.senderSessionId } : {}),
        followUpEvent: { agentText: params.agentText, preserveTools: true },
        meta: {
          source: 'host-orca/peer-collab-notice',
          context: params.context,
        },
      }),
    isSessionWorking: (sessionId) => ports.input.isTurnRunning(sessionId) || coordinator().getProjection(sessionId).turnInProgress,
    resumeWorkerQueueForRecovery: (sessionId) => coordinator().resumeRestoredQueueForStartup(sessionId),
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    isActiveContext: () => !closed && ownerDbIsCurrent() && current(),
  });
  const team = createOrcaTeamService(remoteWorkers.wrapTeamDeps({
    captureControlAuthority: async () => {
      const assertCurrent = captureAuthority();
      return async () => { assertCurrent(); };
    },
    async captureDeliveryAuthority(id) {
      const assertCurrent = captureAuthority();
      const baselines = captureOrcaDeliveryBaselines({
        row: await deliveryRow(id),
        live: maker().getSession(id) ?? null,
      });
      assertCurrent();
      return async () => {
        const row = await deliveryRow(id);
        assertCurrent();
        const verdict = evaluateOrcaDeliveryScope({ ...baselines, row, live: maker().getSession(id) ?? null });
        if (verdict !== 'ok') throwIpcError('PERMISSION_DENIED', 'Collaboration delivery authority changed');
      };
    },
    getWorkerLinkBySessionId: workerSessionId => store.getWorkerLink({ workerSessionId }),
    getWorkerLinkByWorkerId: workerId => store.getWorkerLink({ workerId }),
    listWorkersByLead: store.listWorkersByLead,
    getLiveSession: id => maker().getSession(id) ?? null,
    hasPendingAgentSwitch,
    resumeWorkerSession: async (worker) => {
      const target = (await store.listWorkersByLead(worker.leadSessionId)).find(item => item.id === worker.id);
      if (target) await resume.request(target, { assertCurrent: async () => { assertOwner(); } });
    },
    cancelWorkerResume: resume.cancel,
    updateWorkerStatus: store.updateWorkerStatus,
    updateWorkerIdentity: store.updateWorkerIdentity,
    async markWorkerIdle(id) {
      const now = Date.now();
      await owner!.client.drizzle.update(orcaWorkers).set({ status: 'idle', idleSince: now, updatedAt: now })
        .where(eq(orcaWorkers.id, id));
    },
    markWorkerIdleIfStatus: store.markWorkerIdleIfStatus,
    restoreWorkerDoneIfIdle: store.restoreWorkerDoneIfIdle,
    closeWorkerSession: closeWorker,
    closeWorkerSessionIfIdle: async (id, lockHeld) =>
      (!lockHeld && hasSessionRouteLock(id)) ? false : await (maker().getSession(id)?.closeIfIdle() ?? true),
    async hasPendingWorkerInput(id) {
      const queue = coordinator();
      await queue.ensureQueueRestored(id);
      return !queue.isQueueRestored(id) || queue.hasPendingQueuedWork(id)
        || queue.hasQueuedItemWhere(id, () => true, { includeRecovery: true });
    },
    hasSendToSessionLock: hasSessionRouteLock,
    withSessionSendLock: withSessionRouteLock,
    archiveWorkerSession: async (sessionId, beforeMutation, assertCurrent) => {
      assertCurrent?.();
      await store.archiveSingleWorkerSession(sessionId, beforeMutation, assertCurrent);
      await beforeMutation?.();
      assertCurrent?.();
      await peerCollabHub.handleWorkerArchivedOrRemoved({ workerSessionId: sessionId }).catch(() => undefined);
    },
    getManualInterrupt, clearManualInterrupt,
    restoreManualInterrupt: (id, snapshot) => restoreManualInterrupt(id, snapshot as Parameters<typeof restoreManualInterrupt>[1]),
    forgetWorkerSession: forgetKnownOrcaWorkerSession,
    broadcastOrcaWorkerChanged: publishWorkerChanged,
    dispatchWorkerMessage: async ({ message, dispatchMeta, ...input }) =>
      workerDispatchResult(await dispatch({ ...input, rawContent: message, source: 'lead', senderLabel: 'Lead', meta: dispatchMeta })),
    reserveWorkerMessage: async ({ message, dispatchMeta, ...input }) =>
      workerDispatchResult(await dispatcher.reserveNextOrcaInterAgentMessage({ ...input, rawContent: message, source: 'lead', senderLabel: 'Lead', meta: dispatchMeta })),
    async requestWorkerInterrupt(id) {
      markManualInterrupt(id, 'lead_interrupt');
      const session = maker().getSession(id);
      const result = await session?.requestGracefulStop();
      return { stopOutcome: result?.status ?? 'no-active-turn', queuePaused: coordinator().isQueuePaused(id) };
    },
    getWorkerQueuePaused: id => coordinator().isQueuePaused(id),
    getActiveInputClientId: (id, vendorGeneration) => coordinator().getActiveInputClientId(id, vendorGeneration),
    getActiveTurnDeliveredInputs: (id, opts) => coordinator().getActiveTurnDeliveredInputs(id, opts),
    getPeerCollabHub: () => peerCollabHub,
    async sendAutoBridgeToLead(id, message, workerId, _report, reportClientId, sourceMessageClientId) {
      const result = await dispatch({ targetSessionId: id, rawContent: message, workerId, reportClientId,
        ...(sourceMessageClientId ? { senderMessageClientId: sourceMessageClientId } : {}),
        source: 'worker', senderLabel: 'Worker', autoBridge: true,
        meta: { source: 'maker-ipc/auto-bridge', context: `worker_auto_bridge/${id}/${workerId}` } });
      if (result.ok) {
        return {
          accepted: true,
          ...(result.mode === 'queued' && result.clientId ? { queuedMessageId: result.clientId } : {}),
          ...(result.mode !== 'queued' ? { delivered: true as const } : {}),
        };
      }
      if (result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'DELIVERY_UNKNOWN')
        return { accepted: false, deliveryUnknown: true as const };
      return { accepted: false, ...(result.reportRejected ? { reportRejected: true as const } : {}) };
    },
    steerStoredQueuedMessage: queueReorder.steerStoredControlMessage,
    moveQueuedMessage: queueReorder.moveStoredControlMessage,
    ...queueTools,
    log,
  }));

  const workerReportQueue = createOrcaWorkerReportQueue({
    ...queueTools,
    ensureQueueRestored: queueTools.ensureWorkerQueueRestored,
    async resolveWorkerRole(id) {
      const link = await store.getWorkerLink({ workerId: id });
      return link ? (await store.listWorkersByLead(link.leadSessionId)).find(w => w.id === id)?.role : undefined;
    },
    reportWithdrawalStanding: team.resolveWorkerReportWithdrawalStanding,
    adoptQueuedReport: team.adoptWorkerQueuedReport,
    log,
  });
  async function discardWorkerWorktree(id: string, check?: () => void) {
    const meta = getWorkerOwnedWorktree(id);
    if (!meta || !ownerDbIsCurrent()) return;
    await cancelPrecreatedWorktree(id, { path: meta.path }, {
      assertWriteAllowed: () => { assertRollbackStorage(); check?.(); },
      canRemove: async () => {
        if (!ownerDbIsCurrent() || ports.getMaker()?.getSession(id)) return false;
        const row = await getSessionRowSnapshotStrict(id);
        return ownerDbIsCurrent() && (!row || row.status === 'archived');
      },
    });
  }

  async function deliveryRow(id: string) {
    const row = await getSessionRowSnapshotStrict(id);
    return row && { ...row, clearedAt: row.clearedAt ?? null,
      permissionMode: row.permissionMode ?? '', planModeEnabled: row.planModeEnabled === true };
  }

  async function archiveFailedWorker(id: string, beforeMutation?: () => Promise<void>, assertCurrent = assertRollbackStorage) {
    assertRollbackStorage();
    await store.archiveSingleWorkerSession(id, async () => {
      assertRollbackStorage();
      await beforeMutation?.();
      assertRollbackStorage();
    }, assertCurrent);
  }

  const creation = createOrcaWorkerCreationService({
    ...companions.workers,
    withLeadSendLock: withSessionRouteLock,
    getActiveTeamByLead: id => store.getActiveTeamByLead(id, controllerAuthority.getStore()),
    listWorkersByLead: store.listWorkersByLead,
    isActiveWorkerStatus: store.isActiveWorkerStatus,
    readCollaborationSettings: readSettings,
    getLeadSessionRow: async id => {
      const row = await getSessionRowSnapshotStrict(id);
      if (!row || (row.workspaceKind !== 'project' && row.workspaceKind !== 'dialogue')) return null;
      return buildOrcaLeadSessionSnapshot({ ...row, id, workspaceKind: row.workspaceKind,
        agentKind: dbToMakerEngineKind(row.agentKind), model: row.model ?? '', effort: row.effort ?? null,
        permissionMode: row.permissionMode ?? '' });
    },
    getWorkerDefaults: getWorkerDefaultsFromNewMaker,
    modelGroupStart: {
      async prepare(...args) {
        const prepared = await ports.modelGroups.prepare(...args);
        if (prepared?.route) assertWorkerOptions(prepared.route);
        return prepared;
      },
    },
    getWorkerPermissionMode: currentWorkerPermissionMode,
    async resolveWorkerWorkingDir(dir, lead) {
      const real = await fs.realpath(dir);
      if (!(await fs.stat(real)).isDirectory()) throw new Error('A Worker needs a directory');
      assertCollabProjectEnabled({ ...lead, workingDir: real, workspaceKind: 'project' }, isPluginEnabled, () => false);
      return real;
    },
    canonicalizeDirectory: (dir) => fs.realpath(dir).catch(() => dir),
    resolveWorkerWorktreeSource: (dir, source, leadDir) =>
      resolveWorkerWorktreeSourceSelection(dir, source, undefined, leadDir, getNewMakerWorktreeBranchPreference),
    getWorkerWorktree: getWorkerOwnedWorktree,
    createWorkerWorktree,
    discardWorkerWorktree,
    getAvailableModels: kind => maker().getCapabilities(kind).availableModels,
    getProviderRoutingContext: async () => buildLocalProviderRoutingContext(await ports.readProviderViews(), undefined,
      async views => visibleDiscoveryProviders(views, readHostModelVisibility)),
    isSelfDeviceId: id => id === 'local' || id === ports.selfDeviceId(),
    readClaudeApiKey: ports.readClaudeApiKey,
    reserveWorkerCreation: input => store.reserveWorkerCreation(input, controllerAuthority.getStore()),
    renewWorkerCreationReservation: (id, ms) => store.renewWorkerCreationReservation(id, ms, controllerAuthority.getStore()),
    releaseWorkerCreationReservation: id => store.releaseWorkerCreationReservation(id, assertRollbackStorage),
    createId: randomUUID,
    createSessionId: randomUUID,
    buildCreateOptsWithStderr: opts => ports.input.startPorts().buildCreateOptsWithStderr(opts),
    async bootstrapSession(opts, check) {
      const assertCurrent = captureAuthority(check);
      const id = opts.id!;
      assertHostTaskExecutionSupported(opts, true);
      ports.assertProviderExecutionSupported(id, opts.providerId);
      const startToken = opts.modelGroupStart;
      await ports.selection.admitLocalRoute(opts);
      assertCurrent();
      const taskMaker = maker();
      let created: Awaited<ReturnType<typeof taskMaker.createSession>> | undefined;
      try {
        const session = await companions.bootstrap(id, opts.vendorOptions?.collabBotId, assertCurrent,
          () => controllerAuthority.exit(() => taskMaker.createSession(
            opts, ports.input.profileRouteStartupSignal(), { assertStartCurrent: assertCurrent },
          )));
        created = session;
        assertCurrent();
        const worktree = getWorkerOwnedWorktree(id);
        if (worktree) {
          await owner!.client.drizzle.update(sessions).set({ worktreePath: worktree.path })
            .where(eq(sessions.id, id));
          assertCurrent();
        }
        if (startToken) await ports.modelGroups.attach(session.id, startToken);
        assertCurrent();
        controllerAuthority.exit(() => ports.input.startPorts().bindSession(id, session));
        return {
          session, didInjectOrcaInstructions: true, didInjectProjectContext: false,
          async releaseIfCurrent() {
            if (ports.getMaker() === taskMaker && taskMaker.getSession(id) === session) await ports.input.closeRuntime(id);
            else await taskMaker.closeSessionIfCurrent(session);
          },
        };
      } catch (error) {
        try {
          assertCurrent();
        } catch (leaseError) {
          if (created) await taskMaker.closeSessionIfCurrent(created).catch(() => {});
          throw leaseError;
        }
        if (created) await taskMaker.closeSessionIfCurrent(created).catch(() => {});
        await archiveFailedWorker(id, async () => { assertCurrent(); }, assertCurrent).catch(() => {});
        throw error;
      }
    },
    admitPluginEngineWorker: ports.admitPluginEngine,
    readLocalPluginEngines: (providerId, model) => listPluginEngineViewsForAdmission(providerId, model),
    readLocalPluginHostCatalog: async () => ({
      providers: await ports.readProviderViews(),
      access: readModelDisableOverrides(),
      visibilityOverride: readHostModelVisibility,
    }),
    readRemotePluginEngineSupport: deviceId => remoteWorkers.readRemotePluginEngineSupport(deviceId),
    addOrUpdateWorker: async (input, check) => { await store.addOrUpdateWorker(input, check); },
    async markOrcaRoleIfNeeded(id, role, check) {
      const assertCurrent = captureAuthority(check);
      await store.setSessionOrcaRole(id, role, { owner: owner!, assertCurrent });
      assertCurrent();
      markKnownOrcaWorkerSession(id);
    },
    closeWorkerSession: id => ports.input.closeRuntime(id),
    archiveWorkerSession: archiveFailedWorker,
    forgetWorkerSession: forgetKnownOrcaWorkerSession,
    removeWorker: store.removeWorker,
    dispatchWorkerTask: params => team.dispatchWorkerTask(params),
    broadcastSessionCreated: publishCreated,
    broadcastOrcaWorkerChanged: publishWorkerChanged,
    openRemoteWorker: input => remoteWorkers.openRemoteWorker(input, captureAuthority()),
    recordRemoteWorker: input => remoteWorkers.recordRemoteWorker(input),
    discardRemoteWorker: input => remoteWorkers.discardRemoteWorker(input),
  });

  async function clearLeadVendorOptions(id: string) {
    acpLeadBriefings.revoke(id);
    clearOrcaMcpHydrated(id);
    await ports.getMaker()?.getSession(id)?.setVendorOptions({
      orcaRole: null, orcaWorkflowId: null, orcaLeadSessionId: null, initialWorker: null,
    });
  }
  async function getLeadPermissionMode(id: string): Promise<string | null> {
    const liveMode = ports.getMaker()?.getSession(id)?.stablePermissionModeState?.mode;
    if (typeof liveMode === 'string' && liveMode) return liveMode;
    const row = await getSessionRowSnapshotStrict(id);
    return typeof row?.permissionMode === 'string' ? row.permissionMode : null;
  }

  const markOrcaTeamEnded: typeof store.markTeamEnded = async (id, status) => {
    await store.markTeamEnded(id, status, controllerAuthority.getStore());
    confirm.cleanupForTeam(id);
  };
  const lifecycle = createOrcaLifecycleService({
    getActiveTeamByLead: id => store.getActiveTeamByLead(id, controllerAuthority.getStore()),
    getTeamByLeadSession: store.getTeamByLeadSession,
    async createActiveTeam(leadSessionId) {
      const cleanup = confirm.captureCleanupForReplacedTeam(leadSessionId);
      const created = await store.createActiveTeam({ leadSessionId }, controllerAuthority.getStore());
      cleanup(created.id);
      return created;
    },
    setTeamWorkerPermissionMode: (teamId, mode) => store.setTeamWorkerPermissionMode(teamId, mode, controllerAuthority.getStore()),
    isOrphanedTeamInit: store.isOrphanedTeamInit,
    getWorkerPermissionMode: currentWorkerPermissionMode,
    getLeadPermissionMode,
    getWorkerPermissionModeOverride: async () => {
      const assertCurrent = captureAuthority();
      return { assertCurrent: async () => { assertCurrent(); } };
    },
    async setWorkerPermissionMode(mode) {
      const assertCurrent = captureAuthority();
      const agentChange = agentPreferenceChange.getStore();
      await permissions.update(previous => {
        assertCurrent();
        if (agentChange && mode === 'bypassPermissions' && resolveOrcaWorkerPermissionMode(previous) !== mode && !agentChange.confirmedUpgrade)
          throwIpcError('PERMISSION_DENIED', 'Worker permission preference changed during the request');
        return mode;
      }, assertCurrent);
      assertCurrent();
      permissionMode = mode;
      permissionGeneration = ports.input.profileHoldGeneration();
    },
    createWorkerInTeam: creation.createWorkerInTeam,
    dispatchWorkerTask: (params, assertCurrent) => team.dispatchWorkerTask(params, assertCurrent),
    markTeamEnded: markOrcaTeamEnded,
    setSessionOrcaRole: (id, role) => store.setSessionOrcaRole(id, role, { owner: owner!, assertCurrent: captureAuthority() }),
    clearKnownNonOrcaSession: id => { knownNonOrcaSessionIds.delete(id); },
    setLeadVendorOptions: input => applyLeadVendorOptions(acpLeadBriefings, input, ports.getMaker()?.getSession(input.leadSessionId), clearOrcaMcpHydrated),
    clearLeadVendorOptions,
    async sendWorkerReadyPlaceholder({ workerSessionId: id }, assertCurrent) {
      if (await remoteWorkers.isRemoteWorker(id)) return;
      const assertOwnerCurrent = captureAuthority();
      const opts = await readStartOptions(id);
      await assertCurrent?.();
      const result = await controllerAuthority.exit(() => ports.input.send(id, { type: 'user', content: ORCA_WORKER_READY_MESSAGE }, opts, {
        assertOrcaAuthority: assertOwnerCurrent,
      }));
      if (result?.kind !== 'session-dispatch' || !result.dispatched) throw new Error('Worker ready turn was not accepted');
    },
    async rollbackCreatedWorker({ workerId, workerSessionId: id, releaseCreatedSession }, check) {
      if (!ownerDbIsCurrent()) return false;
      check?.();
      if (await remoteWorkers.rollbackCreatedWorker(id, check)) return false;
      check?.();
      const released = await (releaseCreatedSession ? releaseCreatedSession() : ports.input.closeRuntime(id))
        .then(() => true, () => false);
      assertRollbackStorage();
      check?.();
      forgetKnownOrcaWorkerSession(id);
      await store.removeWorker(workerId, () => { assertRollbackStorage(); check?.(); });
      check?.();
      await discardWorkerWorktree(id, check);
      return released && ownerDbIsCurrent() && !maker().getSession(id) && !getWorkerOwnedWorktree(id);
    },
    broadcastSessionCreated: publishCreated,
    broadcastOrcaWorkerChanged: publishWorkerChanged,
  });

  function trackCreation<T>(start: () => Promise<T>): Promise<T> {
    const work = start();
    workerCreations.add(work);
    return work.finally(() => { workerCreations.delete(work); });
  }
  const createWorker: typeof lifecycle.createWorker = (params, check) =>
    trackCreation(async () => {
      if (params.worktree !== undefined && params.executionDeviceId !== undefined)
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'This Lead host does not support remote Worker worktrees' };
      const checkNew = ports.captureNewWork?.();
      await alignWorkerPermissionMode();
      checkNew?.();
      return lifecycle.createWorker(localExecution(params.executionDeviceId)
        ? { ...params, executionDeviceId: undefined } : params, check);
    });

  const end = createOrcaTeamEnd({
    getActiveTeamByLead: id => store.getActiveTeamByLead(id, controllerAuthority.getStore()),
    getSessionOrcaRole: store.getSessionOrcaRole,
    listWorkersByLead: store.listWorkersByLead,
    clearAutoBridgeState: team.clearAutoBridgeState,
    cancelWorkerResume: resume.cancel,
    getSession: id => ports.getMaker()?.getSession(id),
    closeSession: id => ports.input.closeRuntime(id),
    reconcileInactiveTeamWorkersForLead: (id, beforeMutation) => store.reconcileInactiveTeamWorkersForLead(id, beforeMutation, controllerAuthority.getStore()),
    captureSessionRecycleScope: () => undefined,
    async recycleSessionWorktreeForStatusChange() {},
    cleanupPendingInteractionsForSession: id => confirm.cleanupForSession(id, 'session_closed'),
    forgetKnownOrcaWorkerSession,
    markTeamEnded: markOrcaTeamEnded,
    markWorkersStatusByTeam: (id, status) => store.markWorkersStatusByTeam(id, status, controllerAuthority.getStore()),
    archiveWorkersByTeam: (id, beforeMutation) => store.archiveWorkersByTeam(id, beforeMutation, controllerAuthority.getStore()),
    releaseEnded: ids => remoteWorkers.releaseEnded(ids),
    async clearLeadOrcaRoleState(id, assertCurrent) {
      await assertCurrent?.();
      const check = captureAuthority();
      const [row] = await owner!.client.drizzle.select({
        source: sessions.source, pending: sessions.sideChatClosePending,
      }).from(sessions).where(eq(sessions.id, id)).limit(1);
      await assertCurrent?.();
      check();
      if (!(row?.source === 'side-chat' && row.pending)) {
        await store.setSessionOrcaRole(id, null, { owner: owner!, assertCurrent: check });
      }
      knownNonOrcaSessionIds.delete(id);
      await clearLeadVendorOptions(id);
    },
    log,
  });
  function cancelTeamStarts(id: string, preserveTeamBatches = false) {
    pendingTeamStarts.delete(id);
    confirm.cleanupForSession(id, 'session_closed', preserveTeamBatches);
  }

  async function endTeam(id: string, check?: () => void) {
    const assertCurrent = captureAuthority(check);
    const inProgress = closingTeams.get(id);
    if (inProgress) {
      const result = await inProgress;
      assertCurrent();
      return result;
    }
    cancelTeamStarts(id, true);
    const finish = withSessionRouteLock(id, async () => { assertCurrent(); })
      .then(() => controllerAuthority.run(assertCurrent, () => end(id, async () => { assertCurrent(); }, true)));
    closingTeams.set(id, finish);
    try {
      return await finish;
    } finally {
      closingTeams.delete(id);
    }
  }

  const historyGate = createOrcaUiAssignmentHistoryGate({
    async hasUserMessageSince(id, since) {
      assertOwner();
      const [row] = await owner!.client.drizzle.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.sessionId, id), eq(messages.role, 'user'), gte(messages.createdAt, since), isNull(messages.rewindAt))).limit(1);
      return current() && !!row;
    },
  });
  const claims = createOrcaUiAssignmentDispatchClaims();
  async function switchFocus(id: string, workerIdOrLabel: string) {
    const assertCurrent = captureAuthority();
    const target = findFocusTargetWorker(await store.listWorkersByLead(id), workerIdOrLabel);
    if (!target) return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: 'Worker not found' };
    assertCurrent();
    const claims = focusClaims.get(target.sessionId) ?? new Set<object>();
    focusClaims.set(target.sessionId, claims);
    const claim = {};
    claims.add(claim);
    const release = () => {
      claims.delete(claim);
      if (!claims.size && focusClaims.get(target.sessionId) === claims) focusClaims.delete(target.sessionId);
    };
    try {
      await store.setWorkerFocus(target.teamId, target.id, id, assertCurrent);
      publishWorkerChanged(id);
      assertCurrent();
      if (target.status === 'idle' && claims.has(claim)) {
        const assertStartup = () => {
          assertCurrent();
          if (!claims.has(claim)) throwIpcError('PRECONDITION_FAILED', 'Worker session closed');
        };
        void controllerAuthority.exit(() => resume.request(target, { assertStartup, assertCurrent: async () => assertStartup() })).catch(error => log.warn('Worker focus resume failed', { error: String(error) })).finally(release);
      } else release();
    } catch (error) { release(); throw error; }
    return { ok: true as const, workerId: target.id };
  }
  function resumeFocusedWorker(target: store.OrcaWorkerRecord) {
    const assertCurrent = captureAuthority();
    if (target.status === 'idle') controllerAuthority.exit(() => resume.requestInBackground(target, err =>
      log.warn('Worker focus resume failed', { err: String(err) }), { assertStartup: assertCurrent, assertCurrent: async () => { assertCurrent(); } }));
  }

  function projectContext(id: unknown, directory?: unknown,
    request?: Pick<import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext, 'pickedProject' | 'checkBeforeReply'>) {
    const controller = controllerAuthority.getStore();
    const generation = ports.input.profileHoldGeneration();
    const readProjects = createMemberProjectReader(ports.profileDir, owner, { checkMigration() {
      assertOwner();
      if (generation !== ports.input.profileHoldGeneration()) throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed');
    } });
    return readProjects(id, directory, !!getDeviceLinkInvokeContext(), () => {
      if (!current()) throwIpcError('OWNER_CHANGED', 'Member project account changed');
      controller?.();
    }, request?.pickedProject, request?.checkBeforeReply ?? getDeviceLinkInvokeContext()?.prepareMemberReply);
  }
  async function markMemberRole(id: unknown, role: unknown) {
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || (role !== 'worker' && role !== 'lead'))
      throwIpcError('INVALID_PARAMS', 'Session and team role required');
    const check = captureAuthority();
    await withSessionRouteLock(id, async () => {
      check();
      await ports.selection.assertReviewSettingsUnlocked(id);
      check();
      const result = await owner!.client.tx('orca.markMemberRole', { sessionId: id, role }, [], check);
      if (current()) {
        if (role === 'worker') markKnownOrcaWorkerSession(id);
        if (result.changed) {
          ports.publish({ type: 'session_changed', sessionId: id, patch: { orcaRole: role } });
          publishWorkerChanged(result.lead);
        }
      }
      check();
    });
  }
  async function updateMember(raw: unknown) {
    const { leadSessionId, ...fields } = readWorkerUpdatePayload(raw);
    const check = captureAuthority();
    const result = await team.updateWorker({ callerLeadSessionId: leadSessionId, ...fields }, check);
    check();
    if (!result.ok) throwOrcaServiceFailure(result);
    return result;
  }
  const memberPorts: Omit<OrcaMemberCommandPorts, 'disableOrca'> = {
    async projectOptions(_event, _id, body) {
      if (body.projectPath !== undefined || body.worktree !== undefined ||
          (body.workingDir !== undefined && !body.executionDeviceId))
        throwIpcError('PERMISSION_DENIED', 'Worker project options require a local project selection');
      assertWorkerOptions({ executionDeviceId: typeof body.executionDeviceId === 'string' ? body.executionDeviceId.trim() : undefined,
        agentDeviceId: typeof body.agentDeviceId === 'string' ? body.agentDeviceId.trim() : null });
      return { fields: {}, async remember() {} };
    },
    assertLead: admitLead,
    async enableOrca(id, opts, check) {
      const admittedLeadAgentKind = await admitLead(id);
      await alignWorkerPermissionMode();
      const result = await trackCreation(() => lifecycle.enableTeam({ ...opts,
        ...(localExecution(opts.executionDeviceId) ? { executionDeviceId: undefined } : {}),
        leadSessionId: id, admittedLeadAgentKind }, check));
      if (!result.ok) throwOrcaServiceFailure(result);
      const { ok: _ok, ...receipt } = result;
      return receipt;
    },
    createWorker,
    sendToWorker: team.sendToWorker,
    async captureAuthority() {
      const assertCurrent = captureAuthority();
      return { assertCurrent: async () => { assertCurrent(); } };
    },
    waitForLeadHistory: historyGate.waitUntilQueryable,
    runAssignmentOnce: claims.runOnce,
    isRemoteWorker: id => remoteWorkers.runtime.isRemote(id),
  };

  type WorkerPreferenceMode = Awaited<ReturnType<typeof permissions.read>>;
  const workerPreference = {
    read: () => permissions.read(),
    async reset(assertWrite: () => void, validate?: (mode: WorkerPreferenceMode) => void) {
      const check = captureAuthority(assertWrite);
      const generation = ports.input.profileHoldGeneration();
      await permissions.reset(check, validate);
      if (!current()) throwIpcError('PRECONDITION_FAILED', 'Worker preference owner changed');
      permissionGeneration = -1;
      if (ports.input.profileHoldGeneration() !== generation) return;
      try { check(); } catch { return; }
      permissionMode = DEFAULT_ORCA_WORKER_PERMISSION_MODE;
      permissionGeneration = generation;
    },
  };

  function register(registry: IpcHandlerRegistry) {
    registry.handle('maker:worker:project-context', (_e, id, directory) => projectContext(id, directory));
    registry.handle(MAKER_INVOKE.MARK_ORCA_ROLE, (_e, id, role) => markMemberRole(id, role));
    registry.handle(ORCA_WORKER_PERMISSION_PREFERENCE, async (_event, raw: unknown) => {
      const assertCurrent = captureAuthority();
      if (raw === undefined) {
        const override = await permissions.read();
        assertCurrent();
        return describeWorkerPermissionPreference(override);
      }
      const confirmed = readWorkerPermissionResetConfirmation(raw);
      await workerPreference.reset(assertCurrent, confirmed ? undefined : override => assertWorkerPermissionReset(false, override));
      assertCurrent();
      return describeWorkerPermissionPreference(null);
    });
    registry.handle(MAKER_INVOKE.PLUGINS_GET_STATE, (_event, id, dir, kind) => {
      if (id !== 'collab') throwIpcError('UNSUPPORTED_CAPABILITY', 'This plugin setting is unavailable here');
      return readCollabEnableState(id, dir, kind,
        (pluginId, policyDir) => createPluginRegistry().getEnableState(pluginId, policyDir), isManagedDialogueWorkspace);
    });
    registerOrcaTeamUiHandlers(registry, {
      ...memberPorts,
      disableOrca: endTeam,
      switchFocus,
      listWorkersByLead: store.listWorkersByLead,
      async setWorkerFocus(teamId, id) { captureAuthority()(); await store.setWorkerFocus(teamId, id); },
      resumeFocusedWorker,
      broadcastWorkerChanged: publishWorkerChanged,
    });
    registerOrcaWorkerControlHandlers(registry, {
      idleWorker: params => {
        if (params.expectedStatus) return workerLifecyclePorts().idleWorker(params);
        const check = captureAuthority();
        return team.idleWorker(params, { assertCurrent: async () => check() });
      },
      archiveWorker: params => workerLifecyclePorts().archiveWorker(params),
      updateWorker: input => team.updateWorker(input, captureAuthority()),
      logInfo: (message, fields) => log.info(message, fields),
    });
    registry.handle(MAKER_INVOKE.COLLABORATION_SETTINGS_GET, readSettings);
    registry.handle(ORCA_EXECUTION_DEVICES_CHANNEL, async () => ({ devices: await remoteWorkers.listExecutionDevices() }));
    for (const [channel, read] of [
      ['local-db:orca-workflows:get-by-lead', store.getTeamByLeadSession],
      ['local-db:orca-workflows:get-by-worker-session', store.getTeamByWorkerSession],
      ['local-db:orca-workflows:list-workers-by-lead', store.listWorkersByLead],
    ] as const) {
      registry.handle(channel, (_e, id) => {
        if (typeof id !== 'string' || !id) throwIpcError('INVALID_PARAMS', 'Task id required');
        return read(id);
      });
    }
  }
  async function reloadWorkerPermissionMode(assertCurrent = captureAuthority()) {
    const override = await permissions.read();
    assertCurrent();
    permissionMode = resolveOrcaWorkerPermissionMode(override);
    permissionGeneration = ports.input.profileHoldGeneration();
  }
  function alignWorkerPermissionMode() {
    const generation = ports.input.profileHoldGeneration();
    if (permissionGeneration === generation) return Promise.resolve();
    const pending = permissionAlignment;
    if (pending && pending.generation === generation) return pending.done;
    const done: Promise<void> = controllerAuthority.exit(() => reloadWorkerPermissionMode()).finally(() => {
      if (permissionAlignment?.done === done) permissionAlignment = null;
    });
    permissionAlignment = { generation, done };
    return done;
  }
  function currentWorkerPermissionMode() {
    if (permissionGeneration === ports.input.profileHoldGeneration()) return permissionMode;
    void alignWorkerPermissionMode().catch(() => undefined);
    return throwIpcError('PRECONDITION_FAILED', 'Worker permissions are reloading after the profile hold');
  }
  async function seedWorkerPermissionMode(mode: unknown) {
    if (mode !== 'auto') return false;
    const assertCurrent = captureAuthority();
    const seeded = await permissions.createIfMissing(mode, assertCurrent);
    await reloadWorkerPermissionMode(assertCurrent);
    return seeded;
  }
  function workerLifecyclePorts(checkLease?: () => void, assertRequest = controllerAuthority.getStore()) {
    const delivery = () => {
      if (!current()) throwIpcError('PRECONDITION_FAILED', 'Account changed');
      assertRequest?.();
    };
    const execute = async (leadId: string, operation: (writer: store.WorkerLifecycleWriter) => Promise<OrcaOkResult>) => {
      const checkMaintenance = ports.captureNewWork?.();
      const check = captureAuthority(() => { checkLease?.(); checkMaintenance?.(); });
      const writer = store.captureWorkerLifecycleWriter(owner, leadId, check, delivery);
      try {
        const result = await operation(writer);
        delivery();
        return result;
      } catch (error) {
        delivery();
        try { writer.write(); }
        catch {
          const workerId = writer.readReceipt();
          if (workerId) return { ok: true as const, workerId };
        }
        throw error;
      }
    };
    return {
      assertDeliveryCurrent: delivery,
      idleWorker: (params: Parameters<typeof team.idleWorker>[0]) =>
        execute(params.callerLeadSessionId, writer => team.idleWorker({ ...params, expectedStatus: 'done' }, {
          writer, assertCurrent: async () => writer.write(),
        })),
      archiveWorker: (params: { callerLeadSessionId: string; workerId: string }) =>
        execute(params.callerLeadSessionId, writer => team.archiveWorker({ ...params, writer, beforeArchive: async () => writer.write() })),
      logInfo: (message: string, fields?: Record<string, unknown>) => log.info(message, fields),
    };
  }

  function captureMemberRequest(assertAccess: () => void, target?: MemberTarget) {
    const check = captureAuthority(assertAccess);
    if (!target) return check;
    const { lead, worker } = target;
    if (typeof lead !== 'string' || typeof worker !== 'string') throwIpcError('INVALID_PARAMS', 'Expected Lead and Worker session IDs');
    const member = owner!.client.drizzle.select({
      id: orcaWorkers.id, team: orcaTeams.id, device: orcaWorkers.executionDeviceId, remote: orcaWorkers.remoteSessionId,
    }).from(orcaWorkers).innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
      .where(and(eq(orcaTeams.leadSessionId, lead), eq(orcaTeams.status, 'active'), eq(orcaWorkers.sessionId, worker))).prepare();
    const original = member.get();
    if (!original) throwIpcError('PERMISSION_DENIED', 'The assignment target is not a member of this team');
    return () => {
      check();
      const now = member.get();
      if (!now || now.id !== original.id || now.team !== original.team || now.device !== original.device || now.remote !== original.remote)
        throwIpcError('PERMISSION_DENIED', 'The assignment target changed');
    };
  }

  return {
    workerLifecyclePorts,
    memberPorts: { ...memberPorts, disableOrca: endTeam }, captureMemberRequest,
    publishWorkerChanged,
    projectContext, markMemberRole, updateMember, initialize, register, team, peerCollabHub, createWorker, dispatcher, workerReportQueue, admitLead, assertWorkerOptions, switchFocus, endTeam,
    remoteWorkers, seedWorkerPermissionMode, workerPreference, readSettings,
    workerRolesOwnerId: owner?.userId ?? null,
    workerRoles: {
      read: check => permissions.workerRoles.read(captureAuthority(check)),
      async apply(operation, check) {
        const assertCurrent = captureAuthority(check);
        const generation = ports.input.profileHoldGeneration();
        const result = await permissions.workerRoles.apply(operation, assertCurrent);
        const mode = workerPermissionAfter(null, operation);
        if (mode) {
          permissionGeneration = -1;
          if (ports.input.profileHoldGeneration() !== generation) return result;
          try { assertCurrent(); } catch { return result; }
          permissionMode = mode;
          permissionGeneration = generation;
        }
        return result;
      },
    } satisfies WorkerRolesStorage,
    selfDeviceId: ports.selfDeviceId,
    startRemoteWorkers: () => remoteWorkers.start(),
    bindRemoteWorkerBridge(invokeTool: Parameters<typeof createOrcaRemoteWorkerBridge>[0]['invokeTool']) {
      remoteWorkerBridge = createOrcaRemoteWorkerBridge({
        getOwnerToken: getCurrentDbClientSnapshot,
        readSession: store.getRemoteOrcaSession,
        listWorkers: store.listWorkersByLead,
        activeTeamId: async id => (await store.getActiveTeamByLead(id))?.id ?? null,
        remoteInvoke: ports.remoteInvoke,
        invokeTool,
        deliverReport: (sessionId, ids, send) => remoteWorkers.runReportDelivery(sessionId, ids, send, result => !result.isError),
        captureReportSettlement: (id, ids) => remoteWorkers.captureReportSettlement(id, ids),
      });
    },
    handleRemoteWorkerBridge(raw: unknown, caller: { controllerDeviceId: string; sharedTask?: unknown } | null) {
      if (!remoteWorkerBridge) throwIpcError('PRECONDITION_FAILED', 'Worker bridge is unavailable');
      return remoteWorkerBridge.handle(raw, caller);
    },
    getSessionQueueSnapshot: queueTools.getSessionQueueSnapshot,
    async getWorkerFlowStatus(id: string) {
      const snapshot = await queueTools.getSessionQueueSnapshot(id);
      return {
        isWorking: snapshot.isWorking,
        willQueue: snapshot.willQueue,
        queuedCount: snapshot.pendingQueue.length,
        queuePaused: snapshot.queuePaused,
      };
    },
    readPluginWorkspace(leadSessionId: string, options?: { includeArchived?: boolean }) {
      const diagnostics = withRemoteWorkerDiagnostics({
        getWorkerWorktree: getWorkerOwnedWorktree,
        async readActiveTeam(id) {
          assertOwner();
          const [row] = await owner!.client.drizzle
            .select({ id: orcaTeams.id, leadSessionId: orcaTeams.leadSessionId, status: orcaTeams.status })
            .from(orcaTeams)
            .where(and(eq(orcaTeams.leadSessionId, id), eq(orcaTeams.status, 'active')))
            .limit(1);
          return row ?? null;
        },
        async readLatestTeam(id) {
          assertOwner();
          const [row] = await owner!.client.drizzle
            .select({ id: orcaTeams.id, leadSessionId: orcaTeams.leadSessionId, status: orcaTeams.status })
            .from(orcaTeams)
            .where(eq(orcaTeams.leadSessionId, id))
            .orderBy(desc(orcaTeams.updatedAt), desc(orcaTeams.createdAt))
            .limit(1);
          return row ?? null;
        },
        listWorkersByLead: store.listWorkersByLead,
        listWorkersByTeamIncludingArchived: store.listWorkersByTeamIncludingArchived,
        getSessionStatus: id => ports.getMaker()?.getSession(id)?.getStatus() ?? 'not_running',
        async getWorkerFlowStatus(id) {
          const snapshot = await queueTools.getSessionQueueSnapshot(id);
          return {
            isWorking: snapshot.isWorking,
            willQueue: snapshot.willQueue,
            queuedCount: snapshot.pendingQueue.length,
            queuePaused: snapshot.queuePaused,
          };
        },
        async readLatestAssistantMessage(id) {
          assertOwner();
          const [row] = await owner!.client.drizzle
            .select({ content: messages.content })
            .from(messages)
            .where(and(eq(messages.sessionId, id), eq(messages.role, 'assistant'), isNull(messages.rewindAt)))
            .orderBy(desc(messages.createdAt), desc(messages.id))
            .limit(1);
          return visibleMessageTextForConversationSearch('assistant', row?.content ?? '');
        },
        readLatestTurnError: readLatestWorkerTurnError,
      }, remoteWorkers.runtime);
      return getOrcaWorkspaceInfoReadOnly(diagnostics, leadSessionId, undefined, undefined, options);
    },
    async startPluginTeam(
      id: string,
      mode?: OrcaWorkerPermissionMode,
      assertPluginCurrent?: (activationStarted?: boolean) => Promise<void>,
    ) {
      const checkNew = ports.captureNewWork?.();
      const assertCurrent = captureAuthority();
      if (closingTeams.has(id)) throwIpcError('PRECONDITION_FAILED', 'Collaboration is ending');
      const scope = pendingTeamStarts.get(id) ?? { count: 0 };
      pendingTeamStarts.set(id, scope);
      scope.count += 1;
      const assertStartCurrent = () => {
        assertCurrent();
        if (pendingTeamStarts.get(id) !== scope) {
          throwIpcError('PRECONDITION_FAILED', 'Collaboration ended before the Worker permission change');
        }
      };
      try {
        await alignWorkerPermissionMode();
        assertStartCurrent();
        const admittedLeadAgentKind = await admitLead(id, assertStartCurrent);
        return await withSessionRouteLock(id, async () => {
          assertStartCurrent();
          checkNew?.();
          await assertPluginCurrent?.(false);
          assertStartCurrent();
          return controllerAuthority.run(assertStartCurrent, () => lifecycle.startTeam(
            {
              leadSessionId: id,
              admittedLeadAgentKind,
              workerPermissionMode: mode,
              persistWorkerPermissionMode: false,
            },
            async () => {
              assertStartCurrent();
              await assertPluginCurrent?.(true);
              assertStartCurrent();
            },
          ));
        });
      } finally {
        scope.count -= 1;
        if (scope.count === 0 && pendingTeamStarts.get(id) === scope) pendingTeamStarts.delete(id);
      }
    },
    archivePluginWorker(params: {
      callerLeadSessionId: string;
      workerId: string;
      beforeArchive: () => Promise<void>;
    }) {
      const assertCurrent = captureAuthority(ports.captureNewWork?.());
      return controllerAuthority.run(assertCurrent, () => team.archiveWorker({
        callerLeadSessionId: params.callerLeadSessionId,
        workerId: params.workerId,
        onlyIfIdle: true,
        preserveErrorStatus: true,
        assertCurrent,
        beforeArchive: async () => {
          assertCurrent();
          await params.beforeArchive();
          assertCurrent();
        },
      }));
    },
    bindRestoredReportAcceptance(prepare: typeof restoredReportAcceptance) { restoredReportAcceptance = prepare; },
    withInputAttempt<T>(run: () => Promise<T>): Promise<T> { return ports.input.withInputAttempt(run); },
    captureAuthority, assertLocalExecution, assertOrcaTaskExecution, assertQueuedExecution, synthesize,
    isHydrated: isOrcaMcpHydrated,
    async prepareStart(id: string, opts: MakerSessionCreateOpts, stored?: Parameters<typeof appendOrcaDiscoveryPrompt>[1]) {
      const row = stored === undefined ? await getSessionRowSnapshotStrict(id) : stored;
      if (row) await assertLocalExecution(id, row);
      await preparePersistedOrcaSessionStart(id, opts);
      await prepareAcpRoleBriefingForStart(opts, acpLeadBriefings);
      appendOrcaDiscoveryPrompt(opts, row, isPluginEnabled, isManagedDialogueWorkspace, id);
    },
    started(id: string, opts: MakerSessionCreateOpts) {
      markOrcaMcpHydratedIfNeeded(id, opts);
      if (opts.orcaRole === 'worker' || opts.vendorOptions?.orcaRemoteWorker === true) markKnownOrcaWorkerSession(id);
    },
    maintenanceStarts: () => workerCreations.size + [...pendingTeamStarts.values()].reduce((n, scope) => n + scope.count, 0),
    async approveSavedTeamBatch(batch: SavedTeamBatchApproval) {
      await alignWorkerPermissionMode();
      return approveSavedTeamBatch(batch, {
        confirm, getActiveTeam: store.getActiveTeamByLead, getCurrentWorkerPermissionMode: currentWorkerPermissionMode, getLeadPermissionMode,
        hasConfirmationChannel: id => ports.hasConfirmationChannel(id),
        copy: {
          title: ports.t('newChat.chatInput.fullAccessConfirmation.title'),
          description: `${ports.t('newChat.chatInput.fullAccessConfirmation.description')} ${ports.t('newChat.chatInput.fullAccessConfirmation.note')}`,
        },
      });
    },
    createWorkerFromSavedTeam(params: Parameters<typeof createWorker>[0], savedTeam: SavedTeamWorkerCreation) {
      return createWorker({
        ...params, savedTeamId: savedTeam.teamId, workerPermissionMode: savedTeam.permissionMode, workerDialogue: savedTeam.workerDialogue, carriedFast: savedTeam.carriedFast,
        useCreationPrefs: false,
      }, savedTeam.assertCurrent);
    },
    async startTeam(id: string, mode?: typeof permissionMode, savedTeam?: SavedTeamStart) {
      const checkNew = ports.captureNewWork?.();
      const assertCurrent = captureAuthority();
      if (closingTeams.has(id)) throwIpcError('PRECONDITION_FAILED', 'Collaboration is ending');
      const scope = pendingTeamStarts.get(id) ?? { count: 0 };
      pendingTeamStarts.set(id, scope);
      scope.count += 1;
      const assertStartCurrent = () => {
        assertCurrent();
        savedTeam?.assertCurrent();
        if (pendingTeamStarts.get(id) !== scope)
          throwIpcError('PRECONDITION_FAILED', 'Collaboration ended before the Worker permission change');
      };
      const approval = { confirmedUpgrade: savedTeam?.confirmedUpgrade ?? false };
      let confirmationUnavailable = false;
      try {
        await alignWorkerPermissionMode();
        assertStartCurrent();
        await admitLead(id, assertStartCurrent);
        if (savedTeam && await store.getActiveTeamByLead(id)) {
          return { ok: false as const, errorCode: 'ALREADY_ENABLED' as const, message: '当前协同已开启，请使用 create_workers。' };
        }
        const startTeam = (params: Parameters<typeof lifecycle.startTeam>[0]) => withSessionRouteLock(id, async () => {
          if (savedTeam && !await savedTeam.checkRevision())
            return { ok: false as const, errorCode: 'CONFLICT' as const, message: '常用团队在确认期间发生变化，请重新读取并确认。' };
          const admittedLeadAgentKind = await admitLead(id, assertStartCurrent);
          assertStartCurrent();
          checkNew?.();
          return agentPreferenceChange.run(approval,
            () => lifecycle.startTeam({ ...params, admittedLeadAgentKind, ...(savedTeam ? { requireNewTeam: true as const } : {}) },
              async () => { assertCurrent(); savedTeam?.assertCurrent(); }));
        });
        if (savedTeam) return await startTeam({ leadSessionId: id, workerPermissionMode: mode,
          persistWorkerPermissionMode: savedTeam.persistWorkerPermissionMode });
        const result = await startOrcaTeamWithPermissionGate({ leadSessionId: id, workerPermissionMode: mode }, {
          getCurrentWorkerPermissionMode: currentWorkerPermissionMode,
          getLeadPermissionMode,
          requestFullAccessConfirmation: async sessionId => {
            assertStartCurrent();
            if (!ports.hasConfirmationChannel(sessionId)) {
              confirmationUnavailable = true;
              return { confirmed: false, reason: 'cancelled' };
            }
            const decision = await confirm.request(sessionId, {
              title: ports.t('newChat.chatInput.fullAccessConfirmation.title'),
              description: `${ports.t('newChat.chatInput.fullAccessConfirmation.description')} ${ports.t('newChat.chatInput.fullAccessConfirmation.note')}`,
            });
            approval.confirmedUpgrade = decision.confirmed;
            return decision;
          },
          startTeam,
        });
        return confirmationUnavailable && !result.ok
          ? { ...result, message: 'Open this task on a connected device to confirm the Worker permission change' }
          : result;
      } finally {
        scope.count -= 1;
        if (scope.count === 0 && pendingTeamStarts.get(id) === scope) pendingTeamStarts.delete(id);
      }
    },
    controllerInvoke<T>(assertAccess: () => void, run: () => T): T {
      return controllerAuthority.run(assertAccess, run);
    },
    async restoreReportQueues() {
      if (!current() || !ports.getMaker() || !ports.input.canSettleTurnControls()) return;
      try {
        const assertCurrent = captureAuthority();
        for (const id of await listQueuedOrcaReportSessionIds()) {
          assertCurrent();
          await ports.input.restoreOrcaReportQueue(id);
        }
      } catch {
        if (current() && ports.input.canSettleTurnControls()) log.warn('Orca report queue restore deferred');
      }
    },
    canRestoreReport: async (id: string, item: AgentInputQueuedMessage) => {
      const members = readOrcaReportMembers(item);
      if (!current() || !members) return false;
      const row = await getSessionRowSnapshotStrict(id);
      if (row?.status !== 'active' || row.orcaRole !== 'lead' || row.orcaRemoteLead || row.agentDeviceId || row.remoteHostId)
        return false;
      const workers = await store.listWorkersByLead(id);
      return current() && hasCurrentOrcaReportMembers(members, workers);
    },
    discardQueued(id: string, item: AgentInputQueuedMessage) {
      dispatcher.discardQueuedOrcaInterAgentAcceptedCallback(item.clientId);
      if (item.orcaReportDelivery && item.origin?.kind === 'orca' && item.origin.senderSessionId)
        team.forgetWorkerQueuedReports(item.origin.senderSessionId, [item.clientId]);
    },
    handleRejectedInput(
      sessionId: string,
      clientId: string,
      error: string | null,
      location?: 'queue-head' | 'active-turn',
    ) {
      if (!current()) return;
      void team.handleWorkerRejectedInput({ sessionId, clientId, error, location }).catch(() => {
        log.warn('Orca worker undispatched input settlement failed', { sessionId, clientId });
      });
    },
    noteUserMessageQueryable: historyGate.notifyUserMessagePersisted,
    maintenanceConfirmationCount: () => confirm.pendingSnapshots().length,
    pendingConfirmations(id?: string) {
      return getDeviceLinkInvokeContext()?.sharedTask ? [] : confirm.pendingSnapshots(id);
    },
    respond(id: string | null, requestId: string, decision: unknown) {
      const pending = confirm.pendingSnapshots().find(item => item.request.requestId === requestId);
      if (!pending) return undefined;
      const caller = getDeviceLinkInvokeContext();
      return current() && !caller?.sharedTask && (!id || id === pending.sessionId)
        && confirm.resolve(requestId, decision);
    },
    detach(id: string) {
      cancelTeamStarts(id);
      clearOrcaMcpHydrated(id);
    },
    captureDetach(id: string) {
      const scope = pendingTeamStarts.get(id);
      const cleanup = confirm.captureCleanupForSession(id, 'session_closed');
      return () => {
        if (!current()) return;
        focusClaims.get(id)?.clear();
        if (pendingTeamStarts.get(id) !== scope) return;
        pendingTeamStarts.delete(id);
        cleanup();
        clearOrcaMcpHydrated(id);
      };
    },
    async close() {
      for (const id of pendingTeamStarts.keys()) cancelTeamStarts(id);
      if (!closed && ownerDbIsCurrent()) store.setRemoteWorkerStatusProvider(null);
      closed = true;
      peerCollabHub.dispose();
      remoteWorkers.stop();
      await Promise.allSettled(workerCreations);
      await permissions.idle();
    },
  };
}

export type HostOrca = ReturnType<typeof createHostOrca>;
