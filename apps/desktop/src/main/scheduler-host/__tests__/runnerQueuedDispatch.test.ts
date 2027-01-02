import { DeviceLinkError } from '@cindy/device-link';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { loadSqliteVec } from '../../localDb/__tests__/sqliteVecTestUtils';
import { runMigrationReplay } from '../../localDb/migrationRunner';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current';
import * as schema from '../../localDb/schema';
import { restoreRotatedBotCanonicalSessions } from '../../localDb/ipc/botCanonicalRotationCore';
import { DrizzleScheduleStorage } from '../storage';
import * as scheduleGrants from '../feishuDeliveryStore';
import { createScheduleReplyOriginFiles } from '../replyOriginFilesCore';
import { Scheduler, ScheduleQueueInterruptedError } from '@cindy/maker-scheduler';
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import { isScheduleFailureSupersededBySession, scheduleFailureMessageKey } from '@cindy/maker-shared/schedule-model';
import type { PluginEngineView } from '../../../shared/pluginEngines';
import { admitPluginEngineSwitchTarget } from '../../maker-ipc/pluginEngineSessionAdmission';
import { remotePluginEngineNotice } from '../../remote-agent/controller/pluginEngineNotice';
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cindy-scheduler-test' } }));
vi.mock('electron-store', () => ({ default: class {
  get(): unknown { return undefined; }
  set(): void {}
  delete(): void {}
} }));
vi.mock('original-fs', async () => {
  const fs = await import('node:fs');
  return { ...fs, default: fs };
});

import { AcceptedCallbackDispatchCancelled } from '../../maker-ipc/acceptedCallbackRunner.js';
import { acceptSessionRuntimeMutation, clearSessionRuntimeControlState } from '../../maker-ipc/sessionRuntimeControl.js';
import { INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS } from '../../maker-ipc/interruptedTurnAutoResume.js';

import { Session as RealSession } from '@cindy/maker-core';
import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import { SCHEDULER_RUN_ID_VENDOR_OPTION } from '@cindy/maker-scheduler';
import type { FireContext, Logger, Notifier, Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import { withQuietRunArchive } from '../quietRunArchive.js';
import {
  applyScheduledModelSelection,
  createScheduledModelScope,
  resolveScheduledModelSelection,
  type ScheduledModelSelection,
  ScheduledModelSelectionApplyError,
  ScheduledModelSelectionBusyError,
} from '../../maker-ipc/scheduledModelSelection';
import { createScheduledSessionBootstrap, ScheduledOwnerChangedError } from '../../maker-ipc/scheduledSessionBootstrap';
import {
  registerCodexScopedCustomProviderRoutes,
  setCodexAppliedCustomProviderRoutes,
  type CodexCustomProviderRoute,
} from '../../maker-host/codex-custom-provider-route.js';
const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  getSessionFsSnapshot: vi.fn(),
  ensureDialogueWorkspaceDir: vi.fn(),
  wireSessionToIpc: vi.fn(),
  resolveWorkingDir: vi.fn(),
  backfillSessionMeta: vi.fn(),
  getSessionProvider: vi.fn(),
  hasSessionProvider: vi.fn(),
  setSessionProvider: vi.fn(),
  hydrateSessionProvider: vi.fn(),
  setSessionFastMode: vi.fn(),
  getSessionFastMode: vi.fn(() => false),
  setSessionEffort: vi.fn(),
  executePreRunHook: vi.fn(),
  movedTask: vi.fn(),
  isSessionInTurn: vi.fn(() => false),
}));

const sharedProduction = vi.hoisted(() => ({
  backfill: undefined as typeof import('../runners/_shared').backfillSessionMeta | undefined,
}));

vi.mock('../pre-run-hook', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pre-run-hook')>()),
  executePreRunHook: mocks.executePreRunHook,
}));

vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: mocks.getSessionProvider,
  hasSessionProvider: mocks.hasSessionProvider,
  setSessionProvider: mocks.setSessionProvider,
  hydrateSessionProvider: mocks.hydrateSessionProvider,
}));

vi.mock('../../maker-host/session-effort-store.js', () => ({
  setSessionFastMode: mocks.setSessionFastMode,
  getSessionFastMode: mocks.getSessionFastMode,
  setSessionEffort: mocks.setSessionEffort,
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  getSessionRowSnapshotStrict: mocks.getSessionRowSnapshot,
  restoreArchivedSessionForSend: vi.fn(),
  getSessionFsSnapshot: mocks.getSessionFsSnapshot,
  touchUserSendInDb: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../localDb/dialogueWorkspace', () => ({
  ensureDialogueWorkspaceDir: mocks.ensureDialogueWorkspaceDir,
}));

vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: mocks.wireSessionToIpc,
  isSessionInTurn: mocks.isSessionInTurn,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));

vi.mock('../workdir-resolver', () => ({
  resolveWorkingDir: mocks.resolveWorkingDir,
}));

vi.mock('../../device-link/deviceName.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../device-link/deviceName.js')>()),
  deviceName: () => 'Mac Studio',
}));

vi.mock('../../device-link/settings-store.desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../device-link/settings-store.desktop.js')>()),
  readLastKnownDeviceNames: () => ({ ['a0a1a2a3'.repeat(8)]: 'Mac mini' }),
}));

vi.mock('../../task-migration/moveFence', () => ({
  readTaskMoveStateSafely: mocks.movedTask,
  taskMoveInputMessage: () => 'TASK_MOVING: please wait',
}));

vi.mock('../runners/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runners/_shared')>();
  sharedProduction.backfill = actual.backfillSessionMeta;
  return { backfillSessionMeta: mocks.backfillSessionMeta };
});

import {
  MakerScheduleRunner,
  ScheduledFireDeferredError,
  QUEUED_DISPATCH_MAX_WAIT_MS,
  QUEUED_DISPATCH_TRACK_POLL_MS,
  type MakerScheduleRunnerDeps,
  type SchedulerQueueDeps,
} from '../runner.desktop';
import { isHeadlessGhostSetupTurn } from '../../mcp-integrations/ghostSetupInteractionSurface';
import { installSleepAware } from '../../sleepAware.js';
import { withScheduleLock } from '../scheduleLock';
import { ScheduleReplyOrigins, withScheduleReplyOrigin } from '../replyOrigin';
import { scheduledReplyRequest, shouldSendScheduleOwnerNotification, scheduleReplyOrigins } from '../replyOrigin.desktop';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.desktop.js';
import { GitSnapshotCoordinator } from '../../git-snapshot/gitSnapshotCoordinator.js';
import { SnapshotOperationDeadlineError } from '../../utils/operationBudget.js';
import { createSchedulerQueueBridge, prepareQueuedPromptSnapshot, type SchedulerQueuedPromptObserver } from '../../maker-ipc/schedulerQueueBridge.js';
import { createSchedulerDispatchRecoveryHarness, createInputEnqueueHarness, createUsageLimitedTurnErrorHarness } from '../../maker-ipc/__tests__/inputEnqueueHarness.js';
import { createQueuedAcceptedCallbacks } from '../../maker-ipc/queuedAcceptedCallbacks.js';
import { runSchedulerQueuedPreparation, type SchedulerQueuedPreparation } from '../../maker-ipc/schedulerQueuedPreparation.js';
import { createInterruptedTurnAutoResumeHooks } from '../../maker-ipc/interruptedTurnAutoResumeHooks.js';
import { InterruptedTurnAutoResumeGuard, type InterruptedTurnErrorSignals } from '../../maker-ipc/interruptedTurnAutoResume.js';
import { AutoResumeBookkeeping } from '../../maker-ipc/autoResumeBookkeeping.js';
import { computeScheduleRunCostDeltas } from '../runCostLedger.js';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../shared/interruptedTurn.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { bindPoolExecutionRoute } from '../../subscription-accounts/session.js';
import type { ProviderGroupTurnErrorHooks } from '../../provider-group/service.js';
import {
  isUnattendedTurn,
  noteUnattendedAsyncQuestionOpened,
  noteUnattendedPlanReviewDeclined,
} from '../../mcp-integrations/unattendedTurn';

type SessionSendOptions = Parameters<Session['send']>[1];
type SessionStatus = Parameters<Parameters<Session['onStatusChange']>[0]>[0];
type MakerEventListener = Parameters<Maker['on']>[0];
type SendImpl = (
  message: Parameters<Session['send']>[0],
  opts?: SessionSendOptions,
) => Promise<SessionSendResult>;

const SESSION_ID = 'bound-session';
const queuedImageGenerationRoutes: readonly CodexCustomProviderRoute[] = [
  {
    providerId: 'provider-a',
    routeId: 'a'.repeat(20),
    modelProviderId: `cindy_custom_${'a'.repeat(20)}`,
    capabilities: { imageGeneration: true },
    responseModels: ['shared-model', 'a-alt-model'],
    routing: {
      upstream: 'https://a.invalid/v1',
      wireProtocol: 'openai-responses',
      authStrategy: 'none',
    },
    responseRoutingByModel: {},
    responseEffortsByModel: {},
    credentialRevision: 1,
  },
  {
    providerId: 'provider-b',
    routeId: 'b'.repeat(20),
    modelProviderId: `cindy_custom_${'b'.repeat(20)}`,
    capabilities: { imageGeneration: true },
    responseModels: ['shared-model'],
    routing: {
      upstream: 'https://b.invalid/v1',
      wireProtocol: 'openai-responses',
      authStrategy: 'none',
    },
    responseRoutingByModel: {},
    responseEffortsByModel: {},
    credentialRevision: 1,
  },
];
const SCHEDULER_TURN_ORIGIN = {
  kind: 'scheduler',
  scheduleId: 'schedule-hb',
  scheduleName: 'PR #971 心跳',
  runId: 'run-q1',
} as const;

interface FakeSessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn<SendImpl>>;
  setModel: ReturnType<typeof vi.fn>;
  setEffort: ReturnType<typeof vi.fn>;
  setFastMode: ReturnType<typeof vi.fn>;
  setVendorOptions: ReturnType<typeof vi.fn>;
  cancelPendingSend: ReturnType<typeof vi.fn>;
  vendorOptions: Record<string, unknown>;
  emit(event: AgentEvent): void;
  emitStatus(status: SessionStatus): void;
  listenerCount(): number;
  statusListenerCount(): number;
}

function createSessionHarness(sendImpl: SendImpl): FakeSessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const statusListeners: Array<(status: SessionStatus) => void> = [];
  const send = vi.fn<SendImpl>(sendImpl);
  const setModel = vi.fn(
    async (_model: string, _opts?: { providerId?: string | null }) => undefined,
  );
  const setEffort = vi.fn(async () => undefined);
  const setFastMode = vi.fn(async () => undefined);
  const vendorOptions: Record<string, unknown> = {};
  const setVendorOptions = vi.fn(async (patch: Record<string, unknown>) => {
    Object.assign(vendorOptions, patch);
  });
  const cancelPendingSend = vi.fn(() => true);
  const session = {
    id: SESSION_ID,
    agentKind: 'claude-code',
    model: 'claude-opus-4-6',
    remoteHostId: null,
    codexProxyActive: undefined,
    getStatus: () => 'active',
    hasStartedClosing: () => false,
    manageAsyncUserQuestions: () => ({ questions: [] }),
    setModel,
    setEffort,
    setFastMode,
    setVendorOptions,
    send,
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        const idx = listeners.indexOf(listener);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    onStatusChange(listener: (status: SessionStatus) => void) {
      statusListeners.push(listener);
      return () => {
        const idx = statusListeners.indexOf(listener);
        if (idx >= 0) statusListeners.splice(idx, 1);
      };
    },
    stablePermissionModeState: { mode: 'ask', generation: 0 },
    stablePlanModeState: { enabled: false, generation: 0 },
    cancelPendingSend,
    abort: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  return {
    session,
    send,
    setModel,
    setEffort,
    setFastMode,
    setVendorOptions,
    cancelPendingSend,
    vendorOptions,
    emit(event: AgentEvent) {
      const emitted = { turnOrigin: SCHEDULER_TURN_ORIGIN, ...event };
      for (const listener of [...listeners]) listener(emitted);
    },
    emitStatus(status: SessionStatus) {
      for (const listener of [...statusListeners]) listener(status);
    },
    listenerCount() {
      return listeners.length;
    },
    statusListenerCount() {
      return statusListeners.length;
    },
  };
}

function createLogger(): Logger & {
  warn: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
} {
  return {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  } as never;
}

function heartbeatSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-hb',
    name: 'PR #971 心跳',
    prompt: 'PR #971 heartbeat prompt',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Hong_Kong',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'project',
    workingDir: '',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    targetSessionId: SESSION_ID,
    silentWhenIdle: true,
    ...overrides,
  } as Schedule;
}

function createFireContext(): FireContext & { abortController: AbortController } {
  const abortController = new AbortController();
  return {
    runId: 'run-q1',
    firedAt: 1_700_000_000_100,
    signal: abortController.signal,
    onSessionBound: vi.fn(async () => undefined),
    onTurnActive: vi.fn(),
    abortController,
  } as never;
}

function enqueueLast(queue: QueueHarness): Parameters<SchedulerQueueDeps['enqueuePrompt']>[0] {
  const last = queue.enqueueCalls.at(-1);
  if (!last) throw new Error('no enqueue call recorded');
  return last;
}

interface QueueHarness {
  deps: SchedulerQueueDeps;
  enqueueCalls: Array<Parameters<SchedulerQueueDeps['enqueuePrompt']>[0]>;
  removeCalls: Array<{ sessionId: string; clientId: string }>;
  cancelAutoResumeCalls: Array<{ sessionId: string; runId: string }>;
  accept(permissions?: { permissionMode?: string; planMode?: boolean }): Promise<void>;
  acceptRaw(permissions?: { permissionMode?: string; planMode?: boolean }): Promise<void>;
  discard(): void;
  failAutoResume(error?: string): void;
  startQuotaWait(): void;
  resumeQuotaWait(): boolean;
}

function createQueueHarness(opts: {
  busy: boolean;
  hasQueued?: boolean;
  enqueueDuplicate?: boolean;
  enqueueRetry?: boolean;
  removeTriggersDiscard?: boolean;
  tracked?: () => boolean;
  acceptBeforeEnqueueResolves?: boolean;
  autoResumePending?: () => boolean;
  sharedReconnectPending?: () => boolean;
}): QueueHarness {
  const enqueueCalls: QueueHarness['enqueueCalls'] = [];
  const removeCalls: QueueHarness['removeCalls'] = [];
  const cancelAutoResumeCalls: QueueHarness['cancelAutoResumeCalls'] = [];
  const autoResumeFailureListeners = new Set<(error?: string) => void>();
  let quotaWait: { start(): void; resume(): boolean } | undefined;
  return {
    enqueueCalls,
    removeCalls,
    cancelAutoResumeCalls,
    deps: {
      isSessionBusy: () => opts.busy,
      hasQueuedPrompt: () => opts.hasQueued ?? false,
      enqueuePrompt: vi.fn(async (req) => {
        if (opts.enqueueRetry) return { retry: true as const };
        if (opts.enqueueDuplicate) return { duplicate: true as const };
        enqueueCalls.push(req);
        if (opts.acceptBeforeEnqueueResolves) {
          try { await req.onPreparing?.(); }
          catch (error) { req.onPreparationFailed?.(error); throw error; }
          await req.onAccepted({ permissionMode: 'ask', planMode: false });
        }
        return { clientId: `client-${enqueueCalls.length}` };
      }),
      removeQueuedPrompt: (sessionId, clientId) => {
        removeCalls.push({ sessionId, clientId });
        if (opts.removeTriggersDiscard !== false) {
          enqueueCalls.at(-1)?.onDiscarded?.();
        }
      },
      isPromptTracked: () => (opts.tracked ? opts.tracked() : true),
      isAutoResumePending: () => opts.autoResumePending?.() ?? false,
      isSharedReconnectPending: () => opts.sharedReconnectPending?.() ?? false,
      onAutoResumeFailed: (_sessionId, _runId, listener, wait) => {
        quotaWait = wait;
        autoResumeFailureListeners.add(listener);
        return () => autoResumeFailureListeners.delete(listener);
      },
      cancelAutoResume: (sessionId, runId) => {
        cancelAutoResumeCalls.push({ sessionId, runId });
      },
    },
    async accept(permissions = { permissionMode: 'ask', planMode: false }) {
      try {
        await this.acceptRaw(permissions);
      } catch (error) {
        if (!(error instanceof AcceptedCallbackDispatchCancelled)) throw error;
      }
    },
    async acceptRaw(permissions = { permissionMode: 'ask', planMode: false }) {
      const request = enqueueCalls.at(-1);
      request?.onQueuedPermissions?.(permissions);
      try { await request?.onPreparing?.(); }
      catch (error) { request?.onPreparationFailed?.(error); return; }
      await enqueueCalls.at(-1)?.onAccepted(permissions);
    },
    discard() {
      enqueueCalls.at(-1)?.onDiscarded?.();
    },
    failAutoResume(error) {
      for (const listener of [...autoResumeFailureListeners]) listener(error);
    },
    startQuotaWait() { quotaWait?.start(); },
    resumeQuotaWait() { return quotaWait?.resume() ?? false; },
  };
}

function createRunnerHarness(
  session: Session,
  schedulerQueue: SchedulerQueueDeps,
  opts: {
    availableModels?: Array<{
      id: string;
      efforts?: readonly string[];
      defaultEffort?: string | null;
    }>;
    metaEffort?: string;
    metaFastMode?: boolean | 'ultrafast';
    metaModel?: string;
    readSessionRuntimeProfile?: MakerScheduleRunnerDeps['readSessionRuntimeProfile'];
    checkModelRoute?: MakerScheduleRunnerDeps['checkModelRoute'];
    acquirePendingAgentSwitch?: MakerScheduleRunnerDeps['acquirePendingAgentSwitch'];
    applyQueuedModelSelection?: MakerScheduleRunnerDeps['applyQueuedModelSelection'];
    prepareModelPreferences?: MakerScheduleRunnerDeps['prepareModelPreferences'];
    resolveModelSelection?: MakerScheduleRunnerDeps['resolveModelSelection'];
    bootstrapSession?: MakerScheduleRunnerDeps['bootstrapSession'];
    replyRequest?: MakerScheduleRunnerDeps['replyRequest'];
    applyPiModelSelectionUnderLock?: MakerScheduleRunnerDeps['applyPiModelSelectionUnderLock'];
    admitPluginEngine?: MakerScheduleRunnerDeps['admitPluginEngine'];
    resolvePluginSkillProjection?: MakerScheduleRunnerDeps['resolvePluginSkillProjection'];
    hookEnv?: MakerScheduleRunnerDeps['hookEnv'];
    modelGroupStart?: MakerScheduleRunnerDeps['modelGroupStart'];
    resolveBoundModelGroup?: MakerScheduleRunnerDeps['resolveBoundModelGroup'];
    remoteSourceName?: MakerScheduleRunnerDeps['remoteSourceName'];
  } = {},
) {
  const logger = createLogger();
  const notifier: Notifier & { notify: ReturnType<typeof vi.fn> } = {
    notify: vi.fn(async () => undefined),
  };
  let liveSession = session;
  const makerListeners = new Set<MakerEventListener>();
  const maker = {
    createSession: vi.fn(async () => liveSession),
    getSession: vi.fn(() => liveSession),
    getSessionMeta: vi.fn(async () => ({
      id: SESSION_ID,
      agentKind: session.agentKind,
      workDir: '/tmp/bound',
      model: opts.metaModel ?? 'claude-opus-4-6',
      effort: opts.metaEffort,
      fastMode: opts.metaFastMode,
      sdkSessionId: 'sdk-1',
    })),
    isSessionAlive: vi.fn(() => true),
    closeSession: vi.fn(async () => undefined),
    listActiveSessions: vi.fn(() => [liveSession]),
    on: vi.fn((listener: MakerEventListener) => {
      makerListeners.add(listener);
      return () => makerListeners.delete(listener);
    }),
    getCapabilities: vi.fn((_agent: string) => ({ availableModels: opts.availableModels ?? [] })),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  } as unknown as Maker;
  const runner = new MakerScheduleRunner({
    maker,
    getDb: () => ({}) as never,
    notifier,
    logger,
    schedulerQueue,
    bootstrapSession: opts.bootstrapSession,
    replyRequest: opts.replyRequest,
    checkModelRoute: opts.checkModelRoute,
    acquirePendingAgentSwitch: opts.acquirePendingAgentSwitch,
    applyQueuedModelSelection: opts.applyQueuedModelSelection,
    prepareModelPreferences: opts.prepareModelPreferences,
    applyPiModelSelectionUnderLock: opts.applyPiModelSelectionUnderLock ?? (async (_id, model, providerId) => {
      await liveSession.setModel(model, { providerId });
      mocks.getSessionProvider.mockReturnValue(providerId);
      return { status: 'applied' as const };
    }),
    resolveModelSelection: opts.resolveModelSelection,
    readSessionRuntimeProfile: opts.readSessionRuntimeProfile ?? (async () => null),
    admitPluginEngine: opts.admitPluginEngine,
    resolvePluginSkillProjection: opts.resolvePluginSkillProjection,
    hookEnv: opts.hookEnv,
    modelGroupStart: opts.modelGroupStart,
    resolveBoundModelGroup: opts.resolveBoundModelGroup,
    remoteSourceName: opts.remoteSourceName,
  });
  return {
    runner,
    logger,
    notifier,
    maker,
    replaceLiveSession(nextSession: Session) {
      liveSession = nextSession;
      for (const listener of [...makerListeners]) {
        listener({ type: 'session:created', session: nextSession });
      }
    },
    makerListenerCount() {
      return makerListeners.size;
    },
  };
}

function latestNotifiedRun(notifier: Notifier & { notify: ReturnType<typeof vi.fn> }): ScheduleRun {
  return notifier.notify.mock.calls.at(-1)?.[1] as ScheduleRun;
}

beforeEach(() => {
  clearSessionRuntimeControlState(SESSION_ID);
  setCodexAppliedCustomProviderRoutes([]);
  vi.clearAllMocks();
  mocks.isSessionInTurn.mockReturnValue(false);
  mocks.backfillSessionMeta.mockReset();
  mocks.getSessionRowSnapshot.mockResolvedValue({
    status: 'active',
    userSendAt: null,
    providerId: null,
  });
  mocks.getSessionProvider.mockReturnValue(null);
  mocks.hasSessionProvider.mockImplementation(() => mocks.getSessionProvider() !== null);
  mocks.setSessionProvider.mockReset();
  mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'ask', planModeEnabled: false });
  mocks.movedTask.mockReset();
});

describe('MakerScheduleRunner queued dispatch (busy bound session)', () => {
  it.each([true, false])('runs a restored schedule once after a client ID collision (channel input: %s)', async channel => {
    const root = mkdtempSync(join(tmpdir(), 'canonical-schedule-'));
    const sqlite = createBetterSqliteDatabase(':memory:');
    const db = drizzle(sqlite, { schema });
    const client = createDbClientForHandle({ db: sqlite, drizzle: db });
    const origins = new ScheduleReplyOrigins(() => createScheduleReplyOriginFiles(root, () => {}));
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockImplementation(origins.read.bind(origins));
    const grants = vi.spyOn(scheduleGrants, 'retargetScheduleGrants').mockResolvedValue(0);
    const storage = new DrizzleScheduleStorage(() => db, vi.fn(), undefined, undefined, origins);
    const session = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(session.session, queue.deps, { replyRequest: scheduledReplyRequest });
    const scheduler = new Scheduler({ storage, runner });
    const schedule = heartbeatSchedule({ targetSessionId: 'rotated', silentWhenIdle: false });
    try {
      loadSqliteVec(sqlite);
      runMigrationReplay(sqlite, { drizzleDir: join(__dirname, '../../../..', 'drizzle') });
      setCurrentDbClient(client, 'test-owner');
      sqlite.exec(`
        INSERT INTO sessions (id, source, status, created_at, updated_at)
        VALUES ('bound-session', 'bot', 'archived', 1, 2), ('rotated', 'bot', 'active', 2, 3);
        INSERT INTO bot_profiles (id, display_name, canonical_session_id, created_at, updated_at)
        VALUES ('companion', 'Companion', 'rotated', 1, 2);
        INSERT INTO bot_profile_versions (id, bot_id, version, created_at)
        VALUES ('companion-v1', 'companion', 1, 1);
        INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at, archived_at)
        VALUES ('history', 'companion', 'bound-session', 'history', 1, 2), ('active', 'companion', 'rotated', 'canonical', 2, NULL);
        INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES ('rotation', 'companion', 'rotated', 'canonical-rotated', '{"previousCanonicalSessionId":"bound-session"}', 2);
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES ('original', 'shared', 'bound-session', 'user', 'original', '{"imSource":{"im":"telegram"}}', 1),
               ('input', 'shared', 'rotated', 'user', 'new', '{"imSource":{"im":"feishu"}}', 3);
      `);
      await withScheduleReplyOrigin({
        targetSessionId: 'rotated', request: channel ? { sessionId: 'rotated', clientId: 'shared' } : undefined,
      }, () => storage.insert(schedule));
      await expect(restoreRotatedBotCanonicalSessions({
        pendingHandoff: { readGeneration: () => 0, clear: vi.fn() },
        client, getScheduleReplyOrigins: () => origins, onScheduleChanged: vi.fn(), assertCurrent() {}, closeSession: async () => {},
        ensureQueueRestored: async () => true, hasPendingInput: () => false,
      })).resolves.toHaveLength(1);
      expect(await storage.get(schedule.id)).toMatchObject({ id: schedule.id, targetSessionId: SESSION_ID });
      const run = scheduler.runNow(schedule.id);
      await Promise.race([vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1)), run]);
      expect(enqueueLast(queue)).toMatchObject({
        sessionId: SESSION_ID,
        origin: { scheduleId: schedule.id },
      });
      expect(enqueueLast(queue).origin.replyRequest).toEqual(
        channel ? { sessionId: SESSION_ID, clientId: 'restored:rotated:input:shared' } : undefined,
      );
      await queue.accept();
      await vi.waitFor(() => expect(session.listenerCount()).toBe(1));
      session.emit({ type: 'done', turnOrigin: enqueueLast(queue).origin, data: { text: 'received' }, source: 'claude-code' });
      await run;
      expect(queue.enqueueCalls).toHaveLength(1);
      expect(sqlite.prepare('SELECT schedule_id, status FROM schedule_runs').all()).toEqual([
        { schedule_id: schedule.id, status: 'success' },
      ]);
    } finally {
      await scheduler.stop();
      read.mockRestore();
      grants.mockRestore();
      clearCurrentDbClient(client);
      await client.dispose();
      sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['imessage', 'discord'])(
    'migrates reply provenance for %s channel messages during canonical restore',
    async (im) => {
      const root = mkdtempSync(join(tmpdir(), 'canonical-schedule-im-'));
      const sqlite = createBetterSqliteDatabase(':memory:');
      const db = drizzle(sqlite, { schema });
      const client = createDbClientForHandle({ db: sqlite, drizzle: db });
      const origins = new ScheduleReplyOrigins(() => createScheduleReplyOriginFiles(root, () => {}));
      const read = vi.spyOn(scheduleReplyOrigins, 'read').mockImplementation(origins.read.bind(origins));
      const grants = vi.spyOn(scheduleGrants, 'retargetScheduleGrants').mockResolvedValue(0);
      const storage = new DrizzleScheduleStorage(() => db, vi.fn(), undefined, undefined, origins);
      const session = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: false });
      const { runner } = createRunnerHarness(session.session, queue.deps, { replyRequest: scheduledReplyRequest });
      const scheduler = new Scheduler({ storage, runner });
      const schedule = heartbeatSchedule({ targetSessionId: 'rotated', silentWhenIdle: false });
      try {
        loadSqliteVec(sqlite);
        runMigrationReplay(sqlite, { drizzleDir: join(__dirname, '../../../..', 'drizzle') });
        setCurrentDbClient(client, 'test-owner');
        const imSource = JSON.stringify({ imSource: { im } });
        sqlite.exec(`
          INSERT INTO sessions (id, source, status, created_at, updated_at)
          VALUES ('bound-session', 'bot', 'archived', 1, 2), ('rotated', 'bot', 'active', 2, 3);
          INSERT INTO bot_profiles (id, display_name, canonical_session_id, created_at, updated_at)
          VALUES ('companion', 'Companion', 'rotated', 1, 2);
          INSERT INTO bot_profile_versions (id, bot_id, version, created_at)
          VALUES ('companion-v1', 'companion', 1, 1);
          INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at, archived_at)
          VALUES ('history', 'companion', 'bound-session', 'history', 1, 2), ('active', 'companion', 'rotated', 'canonical', 2, NULL);
          INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
          VALUES ('rotation', 'companion', 'rotated', 'canonical-rotated', '{"previousCanonicalSessionId":"bound-session"}', 2);
          INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
          VALUES ('input', 'im-msg-1', 'rotated', 'user', 'hello', '${imSource}', 3);
        `);
        await withScheduleReplyOrigin(
          { targetSessionId: 'rotated', request: { sessionId: 'rotated', clientId: 'im-msg-1' } },
          () => storage.insert(schedule),
        );
        await expect(restoreRotatedBotCanonicalSessions({
          pendingHandoff: { readGeneration: () => 0, clear: vi.fn() },
          client, getScheduleReplyOrigins: () => origins, onScheduleChanged: vi.fn(), assertCurrent() {}, closeSession: async () => {},
          ensureQueueRestored: async () => true, hasPendingInput: () => false,
        })).resolves.toHaveLength(1);
        expect(await storage.get(schedule.id)).toMatchObject({ id: schedule.id, targetSessionId: SESSION_ID });
        expect(await origins.read(schedule.id, SESSION_ID)).toEqual({ sessionId: SESSION_ID, clientId: 'im-msg-1' });
        const run = scheduler.runNow(schedule.id);
        await Promise.race([vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1)), run]);
        expect(enqueueLast(queue)).toMatchObject({
          sessionId: SESSION_ID,
          origin: { scheduleId: schedule.id },
        });
        expect(enqueueLast(queue).origin.replyRequest).toBeUndefined();
        await queue.accept();
        await vi.waitFor(() => expect(session.listenerCount()).toBe(1));
        session.emit({ type: 'done', turnOrigin: enqueueLast(queue).origin, data: { text: 'received' }, source: 'claude-code' });
        await run;
        expect(sqlite.prepare('SELECT schedule_id, status FROM schedule_runs').all()).toEqual([
          { schedule_id: schedule.id, status: 'success' },
        ]);
      } finally {
        await scheduler.stop();
        read.mockRestore();
        grants.mockRestore();
        clearCurrentDbClient(client);
        await client.dispose();
        sqlite.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([{ busy: false, grouped: false }, { busy: true, grouped: false },
    { busy: false, grouped: true }, { busy: true, grouped: true }])(
    'inherits an ACP companion model without a temporary override (busy=$busy, grouped=$grouped)', async ({ busy, grouped }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'companion-model' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', source: 'bot', agentKind: 'acp',
      model: 'companion-model', providerId: 'acp-plugin:fixture:engine', agentDeviceId: null, remoteHostId: null });
    const queue = createQueueHarness({ busy });
    const prepareModelPreferences = vi.fn(async () => {});
    const modelGroupStart = { prepare: vi.fn(async () => null), canRoute: async () => false, exists: async () => true };
    const { runner } = createRunnerHarness(h.session, queue.deps, { metaModel: 'companion-model',
      ...(grouped ? { modelGroupStart } : {}),
      prepareModelPreferences, admitPluginEngine: async () => ({ model: 'companion-model', effort: '' }) });
    const fire = runner.fire(heartbeatSchedule({ model: undefined, modelAgentKind: undefined,
      providerId: undefined, effort: undefined, fastMode: false,
      ...(grouped ? { modelGroup: 'daily', model: 'inactive-fallback', modelAgentKind: 'codex',
        providerId: 'fallback-provider', modelAgentDeviceId: 'fallback-device', fastMode: 'ultrafast' } as const : {}) }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await fire).toMatchObject({ sessionId: SESSION_ID });
    expect(prepareModelPreferences).toHaveBeenCalledWith(SESSION_ID, false);
    expect(prepareModelPreferences).not.toHaveBeenCalledWith(SESSION_ID, true);
    expect(h.setModel).not.toHaveBeenCalled();
    expect(modelGroupStart.prepare).not.toHaveBeenCalled();
  });

  it('keeps a recovered queued ACP pre-dispatch timeout eligible for a quiet recheck settlement', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'companion-model', agentDeviceId: 'remote-test-device' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', source: 'bot', agentKind: 'acp',
      model: 'companion-model', providerId: 'acp-plugin:fixture:engine', agentDeviceId: 'remote-test-device', remoteHostId: null });
    mocks.executePreRunHook.mockResolvedValue({ status: 'passed', decision: 'run', exitCode: 0, recheckPending: true,
      timedOut: false, durationMs: 1, stdout: 'CINDY_PRECHECK_OK', stderr: '',
      stdoutTruncated: false, stderrTruncated: false, aborted: false });
    const queue = createQueueHarness({ busy: true });
    const timeout = new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 10000ms');
    const admitPluginEngine = vi.fn()
      .mockResolvedValueOnce({ model: 'companion-model', effort: '', permissionMode: 'ask' })
      .mockRejectedValueOnce(timeout);
    const tryQuietRecheckDispatchFailure = vi.fn(async () => true);
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'companion-model', admitPluginEngine,
    });
    const fire = runner.fire(heartbeatSchedule({
      model: undefined, modelAgentKind: undefined, providerId: undefined, effort: undefined, fastMode: false,
      preRunHook: { command: 'node check.mjs' },
    }), { ...createFireContext(), tryQuietRecheckDispatchFailure });
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(admitPluginEngine).toHaveBeenCalledOnce();
    const request = enqueueLast(queue);
    request.onQueuedPermissions?.({ permissionMode: 'ask', planMode: false });
    await request.onPreparing?.();
    await expect(Promise.resolve(request.onAccepted?.({ permissionMode: 'ask', planMode: false, recovered: true })))
      .rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    await expect(fire).rejects.toThrow(`schedule route unavailable: ${timeout.message}`);
    expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    expect(tryQuietRecheckDispatchFailure).toHaveBeenCalledTimes(1);
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('defers a queue rejection from the move fence even when the move has already failed', async () => {
    const session = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(session.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule({ recurring: false }), { ...createFireContext(), timed: true });
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));

    enqueueLast(queue).onPersistedFailure?.('TASK_MOVING: please wait', false);

    await expect(fire).resolves.toMatchObject({ deferred: true, deferReason: 'task-moving' });
    expect(session.send).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it.each(['preparing', 'accepted'] as const)('defers an enqueued one-shot when its task starts moving (%s)', async (phase) => {
    const session = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(session.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule({ recurring: false }), { ...createFireContext(), timed: true });
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    mocks.movedTask.mockReturnValue({ state: 'moving', deviceId: 'studio', sessionId: 'new-task' });

    if (phase === 'preparing') {
      await queue.acceptRaw();
    } else {
      await expect(enqueueLast(queue).onAccepted({ permissionMode: 'ask', planMode: false }))
        .rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    }
    await expect(fire).resolves.toMatchObject({ deferred: true, deferReason: 'task-moving' });
    expect(session.send).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it.each(['refusal', 'silent-completion', 'silent-run', 'prepare-error', 'desktop'] as const)(
    'settles the queued model turn separately from Feishu delivery: %s', async mode => {
    const delivery = await import('../feishuDelivery.js');
    const match = vi.spyOn(delivery, 'scheduledFeishuTarget').mockReturnValue(mode === 'desktop' ? undefined : 'official');
    const finish = vi.fn(async () => mode === 'refusal' ? 'Feishu delivery refused' : undefined);
    const release = vi.fn();
    const begin = vi.spyOn(delivery, 'beginScheduledFeishuDelivery').mockResolvedValue({ finish, release });
    if (mode === 'prepare-error') begin.mockRejectedValueOnce(new Error('offline'));
    try {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner, notifier } = createRunnerHarness(h.session, queue.deps);
      const schedule = heartbeatSchedule();
      runner.attachScheduler({ get: async () => schedule, isRunSilenced: () => mode === 'silent-run' } as unknown as Scheduler);
      const fire = runner.fire(schedule, createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      h.emit({ type: 'text', data: { text: 'final', isFinal: true, isFullText: true }, source: 'claude-code' });
      h.emit({ type: 'done', data: { status: 'success' }, source: 'claude-code',
        agentMeta: { silentCompletion: mode === 'silent-completion' } });
      if (mode === 'refusal' || mode === 'prepare-error') {
        const error = mode === 'refusal' ? 'Feishu delivery refused' : expect.stringMatching(/连接|connect|CONNECTION/i);
        await expect(fire).rejects.toMatchObject({ message: error });
        expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: error });
      } else await expect(fire).resolves.toBeDefined();
      if (mode === 'desktop' || mode === 'prepare-error') expect(finish).not.toHaveBeenCalled();
      else {
        const silent = mode !== 'refusal';
        expect(finish).toHaveBeenCalledExactlyOnceWith(silent ? '' : 'final', silent);
        expect(release).toHaveBeenCalledOnce();
      }
      if (mode === 'desktop') expect(begin).not.toHaveBeenCalled();
    } finally { begin.mockRestore(); match.mockRestore(); }
  });

  it('releases a late-resolving Feishu delivery handle when signal aborts during preparation', async () => {
    const delivery = await import('../feishuDelivery.js');
    const match = vi.spyOn(delivery, 'scheduledFeishuTarget').mockReturnValue('official');
    const release = vi.fn();
    let resolveDelivery!: (value: { finish: () => Promise<undefined>; release: () => void }) => void;
    const begin = vi.spyOn(delivery, 'beginScheduledFeishuDelivery').mockImplementation(
      () => new Promise((resolve) => { resolveDelivery = resolve; }),
    );
    try {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: false });
      const { runner } = createRunnerHarness(h.session, queue.deps);
      const schedule = heartbeatSchedule();
      runner.attachScheduler({ get: async () => schedule, isRunSilenced: () => false } as unknown as Scheduler);
      const ctx = createFireContext();
      const fire = runner.fire(schedule, ctx);
      await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
      ctx.abortController.abort();
      await expect(fire).rejects.toThrow();
      expect(release).not.toHaveBeenCalled();
      resolveDelivery({ finish: async () => undefined, release });
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    } finally { begin.mockRestore(); match.mockRestore(); }
  });

  it.each([
    { result: '  NO_REPLY  ', group: true, stop: true },
    { result: 'The literal NO_REPLY is documented', group: true, stop: false },
    { result: 'NO_REPLY', group: false, stop: false },
  ])('settles a Feishu-bound run with Cindy delivery=$group: $result', async ({ result, group, stop }) => {
    const feishu = await import('../feishuDelivery.js');
    const cindy = await import('../cindyGroupDelivery.js');
    const match = vi.spyOn(feishu, 'scheduledFeishuTarget').mockReturnValue('official');
    const finishFeishu = vi.fn(async () => undefined);
    const finishCindy = vi.fn(async () => group && !stop ? { needsConfirmation: true } as const : undefined);
    const beginFeishu = vi.spyOn(feishu, 'beginScheduledFeishuDelivery').mockResolvedValue({ finish: finishFeishu, release: vi.fn() });
    const groupId = '20000000-0000-4000-8000-000000000100';
    const beginCindy = vi.spyOn(cindy, 'beginScheduledCindyGroupDelivery').mockResolvedValue({
      targetRoute: { groupId, sender: 'assistant', threadRootId: null, botId: null, implicit: false },
      finish: finishCindy, advanceHostScheduleUpdate: vi.fn(),
    });
    try {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner, notifier } = createRunnerHarness(h.session, queue.deps);
      const schedule = heartbeatSchedule(group ? { groupDelivery: { groupId, sender: 'assistant' } } : {});
      runner.attachScheduler({ get: async () => schedule, isRunSilenced: () => false } as unknown as Scheduler);
      const fire = runner.fire(schedule, createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      h.emit({ type: 'text', data: { text: result, isFinal: true, isFullText: true }, source: 'claude-code' });
      h.emit({ type: 'done', data: { status: 'success' }, source: 'claude-code' });
      expect((await fire).resultText).toBe(stop ? undefined : result);
      const prompt = enqueueLast(queue).text;
      expect(prompt.includes('Reply with exactly NO_REPLY')).toBe(group);
      expect(prompt.includes('NO_REPLY would appear in chat')).toBe(!group);
      expect(finishFeishu).toHaveBeenCalledExactlyOnceWith(stop ? '' : result, stop);
      if (group) {
        expect(finishCindy).toHaveBeenCalledExactlyOnceWith(
          stop ? '' : result,
          stop,
          expect.objectContaining({
            sessionId: 'bound-session',
            inputClientId: 'client-1',
            workingDir: null,
            turnStartedAt: expect.any(Number),
            turnEndedAt: expect.any(Number),
          }),
        );
      }
      else expect(beginCindy).not.toHaveBeenCalled();
      if (stop) expect(notifier.notify).not.toHaveBeenCalled();
      else if (group) expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success', resultText: result, groupNeedsConfirmation: true });
    } finally { beginCindy.mockRestore(); beginFeishu.mockRestore(); match.mockRestore(); }
  });

  it.each(['deadline', 'deadline-without-recovery', 'permission', 'stop', 'clear', 'pause', 'delete', 'unknown-send'] as const)(
    'settles pre-accept snapshot preparation through the real queue: %s', async (outcome) => {
    vi.useFakeTimers();
    const h = createSessionHarness(async () => ({ accepted: true }));
    const ctx = createFireContext();
    const watchers = new Map<string, SchedulerQueuedPromptObserver>();
    const preparations = new Map<string, SchedulerQueuedPreparation>();
    let accepted: (() => void | Promise<void>) | undefined;
    let releaseIntent!: (value: { attemptId: string }) => void;
    const stalled = new Promise<{ attemptId: string }>(resolve => { releaseIntent = resolve; });
    const recordTurnAttempt = vi.fn(() => outcome === 'permission'
      ? Promise.reject(new Error('permission denied'))
      : outcome === 'unknown-send' ? Promise.resolve({ attemptId: 'original' }) : stalled);
    const snapshots = new GitSnapshotCoordinator({
      snapshotTimeoutMs: 50, recordTurnAttempt, readAutoSnapshotEnabled: () => false,
      detectRepoRoot: vi.fn(), getSessionContext: vi.fn(), resolveAnchor: vi.fn(),
      createShadowSavepoint: vi.fn(), createShadowMarker: vi.fn(),
      logger: { ...createLogger(), debug: vi.fn() },
    });
    const vendorSend = vi.fn();
    const persisted = vi.fn();
    const takeOver = vi.fn(() => ({ sessionTotal: 1, attempt: 1, maxAttempts: 3 }));
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_sid, _message, _opts, sendOpts) => {
        await preparations.get('snapshot-run-input')?.onPreparing();
        sendOpts.persistUserMessage?.onPersisting?.();
        persisted(sendOpts.persistUserMessage?.clientId);
        await sendOpts.persistUserMessage?.onPersisted?.();
        vendorSend();
        if (outcome === 'unknown-send') throw new Error('Snapshot operation deadline exceeded');
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
      beforeDispatchUserTurn: (sid, item, signal) => prepareQueuedPromptSnapshot(snapshots, watchers, sid, item, signal),
      onAcceptedQueuedMessage: async () => { watchers.delete('snapshot-run-input'); await accepted?.(); },
      onPersistedSendRejected: (sid, message, item, recovering) => queue.onPersistedSendRejected(sid, message, item, recovering),
      isResumableTurnErrorCandidate: signals => outcome !== 'deadline-without-recovery'
        && signals.reason === 'scheduler-snapshot-preparation',
      onResumableTurnError: takeOver,
      onDiscardedQueuedMessage: (_sid, item) => { watchers.get(item.clientId)?.onDiscarded(); watchers.delete(item.clientId); },
      steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => false,
      hasPendingInteraction: () => false, getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => 'sdk-1', emitProjection: () => {},
    });
    const queue = createSchedulerQueueBridge({
      coordinator, isSessionBusy: () => true, getSessionMeta: async () => ({}),
      getSessionRowSnapshot: mocks.getSessionRowSnapshot, createId: () => 'snapshot-run-input',
      discardWatchers: watchers, preparations,
      enqueue: async req => {
        accepted = () => req.onAccepted({ permissionMode: 'ask', planMode: false });
        coordinator.enqueue(req.targetSessionId, {
          clientId: req.clientId, text: req.message, persistedContent: req.persistedContent,
          model: 'claude-opus-4-6', effort: '', permissionMode: 'ask', workingDir: '/repo',
          origin: req.origin,
          createOpts: { agentKind: 'claude-code', model: 'claude-opus-4-6', workingDir: '/repo',
            permissionMode: 'ask', planMode: false, userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
          chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent, createdAt: new Date().toISOString() },
        });
      },
    });
    const { runner } = createRunnerHarness(h.session, queue);
    const fire = runner.fire(heartbeatSchedule(), ctx);
    const settled = fire.then(result => ({ result, error: undefined }), error => ({ result: undefined, error }));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(persisted).toHaveBeenCalledExactlyOnceWith('snapshot-run-input');
      if (outcome === 'stop') coordinator.stop(SESSION_ID, { keepQueue: false, pauseQueue: true });
      if (outcome === 'clear') coordinator.clearSession(SESSION_ID);
      if (outcome === 'pause' || outcome === 'delete') ctx.abortController.abort();
      await vi.advanceTimersByTimeAsync(100);
      expect(recordTurnAttempt).toHaveBeenCalledOnce();
      if (outcome === 'deadline') {
        expect(takeOver).toHaveBeenCalledOnce();
        expect(coordinator.isAutoResumePending(SESSION_ID)).toBe(true);
        expect(vendorSend).not.toHaveBeenCalled();
        expect(persisted).toHaveBeenCalledOnce();
        return;
      }
      expect(coordinator.isAutoResumePending(SESSION_ID)).toBe(false);
      expect(takeOver).not.toHaveBeenCalled();
      if (outcome === 'unknown-send') h.emit({ type: 'error', data: { message: 'Snapshot operation deadline exceeded' }, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      const result = await settled;
      expect(vendorSend).toHaveBeenCalledTimes(outcome === 'unknown-send' ? 1 : 0);
      expect(result.error).toBeInstanceOf(Error);
      if (outcome === 'permission') expect(result.error.message).toBe('permission denied');
      if (outcome === 'deadline-without-recovery') {
        expect(result.error.message).toMatch(/^\[SNAPSHOT_DISPATCH_INTENT_TIMEOUT\]/);
      }
      expect(persisted).toHaveBeenCalledOnce();
      releaseIntent({ attemptId: 'late' });
      await vi.advanceTimersByTimeAsync(0);
      expect(vendorSend).toHaveBeenCalledTimes(outcome === 'unknown-send' ? 1 : 0);
      expect(h.listenerCount()).toBe(0);
    } finally {
      ctx.abortController.abort(); coordinator.clearSession(SESSION_ID); snapshots.onSessionClosed(SESSION_ID);
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS); await settled;
      vi.useRealTimers();
    }
  });

  it.each(['callback', 'terminal', 'both'] as const)('preserves the quota cause from %s when recovery fails', async (source) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => true });
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    const rejected = expect(fire).rejects.toThrow("You've hit your usage limit");
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    const detail = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage, token=synthetic-test-secret path='/home/example/private/data'\n    at internal-frame";
    if (source !== 'callback') {
      h.emit({ type: 'error', source: 'claude-code', data: {
        message: source === 'terminal' ? detail : 'Earlier request failed', isTerminal: true,
      } });
      await Promise.resolve();
    }
    queue.failAutoResume(source === 'terminal' ? undefined : detail);
    await rejected;
    expect(latestNotifiedRun(notifier).errorMsg).toContain("scheduled task auto-resume failed: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage,");
    expect(latestNotifiedRun(notifier).errorMsg).not.toMatch(/synthetic-test-secret|example|internal-frame|Earlier request failed/);
    expect(h.listenerCount()).toBe(0);
  });

  function persistedFailureRun(options: { enabled?: boolean; progress?: boolean; replacementFails?: boolean } = {}) {
    const session = createSessionHarness(async () => ({ accepted: true }));
    const accepted = createQueuedAcceptedCallbacks();
    const preparations = new Map<string, SchedulerQueuedPreparation>();
    const discarded = new Map<string, SchedulerQueuedPromptObserver>();
    const pending = new Map<string, { runId: string; attemptToken: number }>();
    const listeners = new Set<() => void>();
    const persisted: string[] = [];
    const dispatched: AgentInputQueuedMessage['origin'][] = [];
    const recoveryLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => options.enabled !== false,
      log: recoveryLog, random: () => 0.5 });
    const failRecovery = () => { pending.clear(); for (const fn of [...listeners]) fn(); };
    const book = new AutoResumeBookkeeping({
      persistSuppressedError: (_id, detail) => { persisted.push(detail.message ?? ''); },
      markOutcome: vi.fn(), rollbackGuardPendingResume: (id, token) => { if (token !== undefined) guard.noteResumeSendFailed(id, token); },
      abandonTakeover: (id, error, token) => coordinator.abandonAutoResume(id, error, token),
      onAutoResumeFailed: failRecovery,
    });
    let attempts = 0;
    let scheduledItem: AgentInputQueuedMessage;
    const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (id, _text, _opts, sendOpts) => {
        const clientId = sendOpts.persistUserMessage!.clientId;
        try {
          await runSchedulerQueuedPreparation(clientId, preparations, () => discarded.delete(clientId));
          await sendOpts.persistUserMessage!.onPersisted?.();
          expect(session.vendorOptions[SCHEDULER_RUN_ID_VENDOR_OPTION]).toBe('run-q1');
          dispatched.push(sendOpts.origin);
          const result = { kind: 'session-dispatch', source: 'test', dispatched: true } as const;
          await accepted.settle(id, sendOpts, result);
          return result;
        } catch (error) { await accepted.rollback(id, clientId); throw error; }
      },
      beforeDispatchUserTurn: async () => {
        if (++attempts === 1) throw new SnapshotOperationDeadlineError();
        if (options.replacementFails) throw new Error('[MODEL_SELECTION_UNAVAILABLE] Replacement unavailable');
      },
      onAcceptedQueuedMessage: async (id, item) => { await accepted.run(id, item, bridge.recoverySourceClientId(id, item)); },
      onPersistedSendRejected: (id, error, item, recovering) => bridge.onPersistedSendRejected(id, error, item, recovering),
      persistTerminalSendError: (id, error, token) => {
        if (token === undefined) persisted.push(error);
        else book.stashSuppressedError(id, { message: error }, token);
      },
      isResumableTurnErrorCandidate: (signals, item) => hooks.canRecoverTurn(signals, item),
      onResumableTurnError: (id, signals, item) => hooks.onResumableTurnError(id, signals, item),
      onUiRetry: (id, clientId, source, token) => {
        book.claimSuppressedErrorForRetry(id, clientId, source);
        if (token !== undefined) book.bindSuppressedErrorToClient(id, token, clientId);
      },
      onDispatchedUserTurn: (id, item) => { book.discardSuppressedErrorForRetry(id, item.clientId); pending.delete(id); },
      onUndispatchedUserTurn: (id, item) => {
        if (item.autoResume) book.finalizeSuppressedError(id, item.autoResumeInfo!.sessionTotal, { surfaceBanner: true });
      },
      onUserEnqueue: id => { book.supersedeUnclaimedErrorForUserIntervention(id); failRecovery(); },
      onDiscardedQueuedMessage: (_id, item) => { accepted.discard(item.clientId); discarded.get(item.clientId)?.onDiscarded(); discarded.delete(item.clientId); },
      hasAssistantProgressAfter: async () => options.progress === true,
      steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => false,
      hasPendingInteraction: () => false, getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => 'sdk-1', emitProjection: () => {},
    });
    const hooks: ReturnType<typeof createInterruptedTurnAutoResumeHooks<Session>> = createInterruptedTurnAutoResumeHooks<Session>({
      inputCoordinator: coordinator, interruptedTurnAutoResumeGuard: guard, autoResumeBookkeeping: book,
      botFallbackInputs: new WeakSet(), saveTurnStartedAtForDeferred: vi.fn(),
      beginSchedulerAutoResume: (id, runId, attemptToken) => { pending.set(id, { runId, attemptToken }); },
      getStableSessionForTurnBoundary: () => session.session,
      pendingContinuationOnlyAutoResumeRebuilds: new Map(), pendingSessionRuntimeFallbackRebuilds: new Set(),
      maybeApplySessionRuntimeFallback: async () => ({ session: null, outcome: 'unchanged' }),
      providerGroupHeldErrors: { stash: vi.fn() }, providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: pending, notifySchedulerAutoResumeFailed: failRecovery,
      autoResumeAttemptToken: item => item.autoResumeInfo?.sessionTotal ?? null, log: recoveryLog,
    });
    const bridge = createSchedulerQueueBridge({
      coordinator, isSessionBusy: () => true, getSessionMeta: async () => ({ id: SESSION_ID }),
      getSessionRowSnapshot: mocks.getSessionRowSnapshot, createId: () => 'persisted-scheduler-input',
      preparations, discardWatchers: discarded, discardAcceptedCallback: accepted.discard,
      enqueue: async req => {
        const createOpts = { agentKind: 'claude-code' as const, model: 'claude-opus-4-6',
          workingDir: '.', permissionMode: 'ask' as const, planMode: false, userPrompt: '',
          makerMemoryEnabled: true, displayReasoning: 'summarized' as const };
        accepted.register(req.clientId, () => req.onAccepted(createOpts), req.onAcceptedRollback);
        scheduledItem = { clientId: req.clientId, text: req.message,
          persistedContent: req.persistedContent, origin: req.origin, createOpts,
          model: createOpts.model, workingDir: '.', effort: '', permissionMode: 'ask',
          chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent, createdAt: new Date().toISOString() } };
        coordinator.enqueue(req.targetSessionId, scheduledItem);
      },
    });
    const { runner, notifier } = createRunnerHarness(session.session, { ...bridge,
      isAutoResumePending: (id, runId) => pending.get(id)?.runId === runId,
      onAutoResumeFailed: (_id, _run, fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
      cancelAutoResume: (id, runId) => { if (pending.get(id)?.runId === runId) book.teardown(id); },
    });
    const ctx = createFireContext();
    const fire = runner.fire(heartbeatSchedule(), ctx);
    void fire.catch(() => {});
    return { session, bridge, coordinator, book, ctx, fire, notifier, persisted, dispatched,
      takeOver: () => {
        coordinator.setExecutionPaused(SESSION_ID, true);
        coordinator.enqueue(SESSION_ID, { ...scheduledItem, clientId: 'human-input', origin: undefined,
          chatMessage: { ...scheduledItem.chatMessage, clientId: 'human-input' } });
      },
      cleanup: async () => { ctx.abortController.abort(); book.teardown(SESSION_ID); coordinator.clearSession(SESSION_ID); await fire.catch(() => {}); } };
  }

  it.each([false, true])('keeps persisted snapshot recovery in the original run (prior progress=%s)', async progress => {
    vi.useFakeTimers();
    const h = persistedFailureRun({ progress });
    let settled = false;
    void h.fire.then(() => { settled = true; }, () => { settled = true; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(h.coordinator.isAutoResumePending(SESSION_ID)).toBe(true);
      expect(h.bridge.isPromptTracked(SESSION_ID, 'persisted-scheduler-input')).toBe(true);
      expect(h.dispatched).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.dispatched).toEqual([SCHEDULER_TURN_ORIGIN]);
      h.session.emit({ type: 'done', data: { text: 'unrelated' }, source: 'claude-code', turnOrigin: undefined });
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      expect(settled).toBe(false);
      h.session.emit({ type: 'text', data: { text: 'Recovered heartbeat', isFinal: true }, source: 'claude-code' });
      h.session.emit({ type: 'done', data: {}, source: 'claude-code' });
      await expect(h.fire).resolves.toMatchObject({ sessionId: SESSION_ID, resultText: 'Recovered heartbeat' });
      expect(latestNotifiedRun(h.notifier)).toMatchObject({ id: 'run-q1', status: 'success', resultText: 'Recovered heartbeat' });
      expect(h.persisted).toEqual([]);
      expect(computeScheduleRunCostDeltas({}, { origin: h.dispatched[0], turnCostUsd: 0.25 })).toEqual([
        expect.objectContaining({ runId: 'run-q1', costAmountDelta: 0.25 }),
      ]);
      expect(h.session.vendorOptions[SCHEDULER_RUN_ID_VENDOR_OPTION]).toBeUndefined();
    } finally { await h.cleanup(); vi.useRealTimers(); }
  });

  it.each(['disabled', 'replacement-failed', 'user', 'stop', 'clear', 'pause-delete'] as const)(
    'settles a persisted snapshot failure without borrowing another turn: %s', async action => {
      vi.useFakeTimers();
      const h = persistedFailureRun({ enabled: action !== 'disabled', replacementFails: action === 'replacement-failed' });
      try {
        await vi.advanceTimersByTimeAsync(0);
        if (action === 'user') h.takeOver();
        if (action === 'stop') { h.coordinator.stop(SESSION_ID); h.book.teardown(SESSION_ID); }
        if (action === 'clear') { h.coordinator.clearSession(SESSION_ID); h.book.teardown(SESSION_ID); }
        if (action === 'pause-delete') h.ctx.abortController.abort();
        await vi.advanceTimersByTimeAsync(30_000);
        const expected = action === 'disabled' ? /^Snapshot operation deadline exceeded$/
          : action === 'replacement-failed' ? /^scheduled task auto-resume failed: \[MODEL_SELECTION_UNAVAILABLE\] Replacement unavailable$/
          : action === 'pause-delete' ? /aborted/
          : /^scheduled task auto-resume failed: Snapshot operation deadline exceeded$/;
        await expect(h.fire).rejects.toThrow(expected);
        expect(h.dispatched).toEqual([]);
        expect(h.bridge.hasQueuedPrompt(SESSION_ID, 'schedule-hb')).toBe(false);
        expect(h.session.listenerCount()).toBe(0);
      } finally { await h.cleanup(); vi.useRealTimers(); }
    },
  );

  it.each([false, true, 'snapshot-failed'] as const)('continues a saved plan-mode task through the input handler and real runner (busy=%s)', async (mode) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const planState = { enabled: true, generation: 0 };
    Object.defineProperty(h.session, 'stablePlanModeState', { value: planState });
    mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'ask', planModeEnabled: true });
    const queue = createQueueHarness({ busy: mode === true });
    const { runner } = createRunnerHarness(h.session, queue.deps);
    const ctx = { ...createFireContext(), resumeSessionId: SESSION_ID };
    const vendorPlans: boolean[] = [];
    let input!: ReturnType<typeof createInputEnqueueHarness>;
    let completion: Promise<{ runId: string }> | undefined;
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_sid, _message, createOpts, sendOpts) => {
        await input.preparations.get(sendOpts.persistUserMessage!.clientId)?.onPreparing?.();
        planState.enabled = createOpts.planMode === true;
        await sendOpts.persistUserMessage?.onPersisted?.();
        if (vi.mocked(h.session.abort).mock.calls.length > 0) {
          return { kind: 'session-dispatch', source: 'test', dispatched: false,
            reason: 'cancelled-before-dispatch', context: 'permission check', message: 'dispatch cancelled' };
        }
        vendorPlans.push(createOpts.planMode === true);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
      onAcceptedQueuedMessage: async (_sid, item) => { await input.acceptedCallbacks.get(item.clientId)?.(); },
      beforeDispatchUserTurn: async () => { if (mode === 'snapshot-failed') throw new SnapshotOperationDeadlineError(); },
      onPersistedSendRejected: (id, message, item, recovering) => input.schedulerBridge.onPersistedSendRejected(id, message, item, recovering),
      steerToAgent: async () => {},
      abortSession: async () => {},
      isTurnRunning: () => false,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => 'sdk-1',
      emitProjection: () => {},
    });
    input = createInputEnqueueHarness(coordinator, {
      remote: false,
      getSessionFsSnapshot: mocks.getSessionFsSnapshot,
      resumeInterruptedScheduleRun: async (_sid, enqueue) => {
        completion = runner.fireManualContinuation(heartbeatSchedule(), ctx, enqueue).then(() => ({ runId: ctx.runId }));
        return { completion };
      },
    });
    const item: AgentInputQueuedMessage = {
      clientId: 'continue-plan-task', text: CONTINUE_AFTER_APP_EXIT_PROMPT,
      persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT, model: 'claude-opus-4-6',
      effort: '', permissionMode: 'ask', workingDir: '/tmp/bound',
      createOpts: { agentKind: 'claude-code', model: 'claude-opus-4-6', workingDir: '/tmp/bound',
        permissionMode: 'ask', planMode: false, userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
      chatMessage: { clientId: 'continue-plan-task', role: 'user', content: CONTINUE_AFTER_APP_EXIT_PROMPT,
        createdAt: '2026-10-30T00:00:00.000Z' },
    };
    try {
      await input.enqueue({}, SESSION_ID, item);
      if (mode === 'snapshot-failed') {
        await expect(completion).rejects.toThrow('Snapshot operation deadline exceeded');
        expect(vendorPlans).toEqual([]);
        expect(input.acceptedCallbacks.size).toBe(0);
        return;
      }
      await vi.waitFor(() => expect(vendorPlans).toEqual([true]));
      expect(ctx.onTurnActive).toHaveBeenCalledWith(SESSION_ID);
      expect(h.session.abort).not.toHaveBeenCalled();
      h.emit({ type: 'done', data: {}, source: 'claude-code' });
      await completion;
    } finally {
      ctx.abortController.abort();
      coordinator.clearSession(SESSION_ID);
      await completion?.catch(() => {});
    }
  });

  it.each(['release', 'cancel'] as const)('shares the schedule lock for manual continuation: %s', async (action) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps);
    const schedule = heartbeatSchedule();
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const ordinary = withScheduleLock(schedule.id, new AbortController().signal, async () => {
      entered(); await held;
    });
    await ready;
    const controller = new AbortController();
    const ctx = { ...createFireContext(), signal: controller.signal, resumeSessionId: SESSION_ID };
    const resumed = runner.fireManualContinuation(schedule, ctx, queue.deps.enqueuePrompt);
    void resumed.catch(() => {});
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(queue.enqueueCalls).toHaveLength(0);
      expect(maker.createSession).not.toHaveBeenCalled();
      if (action === 'cancel') {
        controller.abort();
        await expect(resumed).rejects.toThrow(/aborted/);
        expect(queue.enqueueCalls).toHaveLength(0);
      } else {
        release();
        await ordinary;
        await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
        await queue.accept();
        h.emit({ type: 'done', data: {}, source: 'claude-code' });
        await expect(resumed).resolves.toMatchObject({ sessionId: SESSION_ID });
      }
    } finally {
      controller.abort();
      release();
      await ordinary;
      await resumed.catch(() => {});
    }
  });

  it.each([true, false])('checks standalone ownership before admitting a detached continuation: %s', async active => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const ctx = { ...createFireContext(), resumeSessionId: SESSION_ID };
    const schedule = heartbeatSchedule({ targetSessionId: undefined });
    const isActiveStandaloneRun = vi.fn(() => active);
    let record: string | null = null;
    const origins = new ScheduleReplyOrigins(() => ({
      assertCurrent() {}, async read() { return record; }, async write(_, next) { record = next; },
    }));
    await withScheduleReplyOrigin({ targetSessionId: 'old', request: { sessionId: 'old', clientId: 'input' } }, async () => {
      await (await origins.prepare(schedule.id, 'old'))();
    });
    await (await origins.prepare(schedule.id, undefined, true))();
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockImplementation(origins.read.bind(origins));
    const { runner } = createRunnerHarness(h.session, queue.deps, { replyRequest: scheduledReplyRequest });
    runner.attachScheduler({ isActiveStandaloneRun, isRunSilenced: () => false } as unknown as Scheduler);
    const fire = runner.fireManualContinuation(schedule, ctx, queue.deps.enqueuePrompt);
    const outcome = fire.catch(error => error);
    try {
      if (active) {
        await Promise.race([vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1)), fire]);
        expect(enqueueLast(queue).origin.replyRequest).toBeUndefined();
        await queue.accept();
        h.emit({ type: 'done', data: {}, source: 'claude-code' });
        await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
      } else {
        await expect(fire).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        expect(queue.enqueueCalls).toHaveLength(0);
      }
      expect(isActiveStandaloneRun).toHaveBeenCalledWith(schedule.id, ctx.runId, SESSION_ID);
    } finally {
      read.mockRestore();
      ctx.abortController.abort();
      await outcome;
    }
  });

  it('delivers the owner notification for a recovered standalone task after unbound reply origin', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const ctx = { ...createFireContext(), resumeSessionId: SESSION_ID };
    const schedule = heartbeatSchedule({
      targetSessionId: undefined, silentWhenIdle: false,
      notify: { desktop: false, feishu: true },
    });
    let record: string | null = null;
    const origins = new ScheduleReplyOrigins(() => ({
      assertCurrent() {}, async read() { return record; }, async write(_, next) { record = next; },
    }));
    await withScheduleReplyOrigin({ targetSessionId: 'old', request: { sessionId: 'old', clientId: 'input' } }, async () => {
      await (await origins.prepare(schedule.id, 'old'))();
    });
    await (await origins.prepare(schedule.id, undefined, true))();
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockImplementation((id, target, isActive) => origins.read(id, target, isActive));
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, { replyRequest: scheduledReplyRequest });
    runner.attachScheduler({
      isActiveStandaloneRun: () => true, isRunSilenced: () => false,
    } as unknown as Scheduler);
    let ownerNotified = false;
    notifier.notify.mockImplementation(async (notifiedSchedule) => {
      if (await shouldSendScheduleOwnerNotification(notifiedSchedule)) ownerNotified = true;
    });
    const fire = runner.fireManualContinuation(schedule, ctx, queue.deps.enqueuePrompt);
    const outcome = fire.catch(error => error);
    try {
      await Promise.race([vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1)), fire]);
      await queue.accept();
      h.emit({ type: 'done', data: {}, source: 'claude-code' });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(ownerNotified).toBe(true);
    } finally {
      read.mockRestore();
      ctx.abortController.abort();
      await outcome;
    }
  });

  it('delivers the failure notification for a recovered standalone task after unbound reply origin', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const ctx = { ...createFireContext(), resumeSessionId: SESSION_ID };
    const schedule = heartbeatSchedule({
      targetSessionId: undefined, silentWhenIdle: false,
      notify: { desktop: false, feishu: true },
    });
    let record: string | null = null;
    const origins = new ScheduleReplyOrigins(() => ({
      assertCurrent() {}, async read() { return record; }, async write(_, next) { record = next; },
    }));
    await withScheduleReplyOrigin({ targetSessionId: 'old', request: { sessionId: 'old', clientId: 'input' } }, async () => {
      await (await origins.prepare(schedule.id, 'old'))();
    });
    await (await origins.prepare(schedule.id, undefined, true))();
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockImplementation((id, target, isActive) => origins.read(id, target, isActive));
    mocks.getSessionRowSnapshot.mockResolvedValue(null);
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, { replyRequest: scheduledReplyRequest });
    runner.attachScheduler({
      isActiveStandaloneRun: () => true, isRunSilenced: () => false, isRunAbandoned: () => false,
      pause: vi.fn(async () => undefined),
    } as unknown as Scheduler);
    let ownerNotified = false;
    notifier.notify.mockImplementation(async (notifiedSchedule) => {
      if (await shouldSendScheduleOwnerNotification(notifiedSchedule)) ownerNotified = true;
    });
    try {
      await expect(runner.fireManualContinuation(schedule, ctx, queue.deps.enqueuePrompt))
        .rejects.toThrow('target session not available');
      expect(ownerNotified).toBe(true);
    } finally {
      read.mockRestore();
      ctx.abortController.abort();
    }
  });

  it('resumes the original task without replaying its initial prompt or precheck', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps);
    const ctx = { ...createFireContext(), resumeSessionId: SESSION_ID };
    const fire = runner.fireManualContinuation(heartbeatSchedule({ targetSessionId: undefined,
      preRunHook: { command: 'already-passed-check' } }), ctx, queue.deps.enqueuePrompt);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const input = enqueueLast(queue);
    expect(input.text).toContain('continue from where it left off');
    expect(input.text).not.toContain('PR #971 heartbeat prompt');
    expect(input.origin).toMatchObject({ runId: ctx.runId });
    expect(input.sessionId).toBe(SESSION_ID);
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
    expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION_ID }));
    await queue.accept();
    h.emit({ type: 'done', data: { text: 'recovered' }, source: 'claude-code' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('defers a heartbeat after recent human recovery instead of enqueueing it', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    queue.deps.getLastUserActionAt = () => Date.now();
    const { runner, logger } = createRunnerHarness(h.session, queue.deps);
    mocks.isSessionInTurn.mockReturnValue(true);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active', userSendAt: Date.now() - 30 * 60_000, providerId: null,
    });
    await expect(runner.fire(heartbeatSchedule(), createFireContext()))
      .resolves.toMatchObject({ deferred: true });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('defer fire (user-active)'));
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(h.session.send).not.toHaveBeenCalled();
  });

  it.each([
    { age: 10 * 60_000, inTurn: true },
    { age: 0, inTurn: false },
  ])('does not yield for expired recovery or an idle turn: %j', async ({ age, inTurn }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, hasQueued: true });
    queue.deps.getLastUserActionAt = () => Date.now() - age;
    const { runner, logger } = createRunnerHarness(h.session, queue.deps);
    mocks.isSessionInTurn.mockReturnValue(inTurn);
    await runner.fire(heartbeatSchedule(), createFireContext());
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('defer fire (user-active)'));
  });

  it('defers a routine with a passed precheck while its canonical user turn is active', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, maker, notifier, logger } = createRunnerHarness(h.session, queue.deps);
    mocks.isSessionInTurn.mockReturnValue(true);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', userSendAt: Date.now(), providerId: null });
    mocks.executePreRunHook.mockResolvedValue({ status: 'passed', decision: 'run', exitCode: 0,
      timedOut: false, durationMs: 1, stdout: 'pending', stderr: '',
      stdoutTruncated: false, stderrTruncated: false, aborted: false });
    const ctx = { ...createFireContext(), deferToCaller: true };
    await expect(runner.fire(heartbeatSchedule({ source: 'bot', manual: true,
      preRunHook: { command: 'check' } }), ctx)).resolves.toMatchObject({ deferred: true });
    expect(mocks.executePreRunHook).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('defer fire (user-active)'));
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(h.session.send).not.toHaveBeenCalled();
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('uses the restored owner route when a queued run follows the task model', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    Object.assign(h.session, { model: 'automatic-model' });
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(
      async () => ({ kind: 'pass' }),
    );
    const opts = {
      metaModel: 'automatic-model', checkModelRoute,
      prepareModelPreferences: vi.fn(async (_id: string, override: boolean) => {
        expect(override).toBe(false);
        opts.metaModel = 'owner-model';
        Object.assign(h.session, { model: 'owner-model' });
      }),
    };
    const { runner } = createRunnerHarness(h.session, queue.deps, opts);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(opts.prepareModelPreferences).not.toHaveBeenCalled();
    await queue.accept();
    expect(checkModelRoute).toHaveBeenLastCalledWith('claude-code', 'owner-model', null);
    expect(h.session.setModel).not.toHaveBeenCalledWith('automatic-model', expect.anything());
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(opts.prepareModelPreferences).toHaveBeenCalledTimes(1);
  });

  it.each([
    { effort: 'high' as const },
    { fastMode: false },
    { fastMode: true },
    { fastMode: 'ultrafast' as const },
  ])('refreshes inherited queued axes after settling the owner route: %j', async (override) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    h.setModel.mockImplementation(async (model: string) => { Object.assign(h.session, { model }); });
    Object.assign(h.session, { agentKind: 'pi', model: 'queued-old-model' });
    mocks.getSessionProvider.mockReturnValue('queued-old-source');
    const queue = createQueueHarness({ busy: true });
    const opts = {
      metaModel: 'queued-old-model',
      metaFastMode: false,
      availableModels: [{ id: 'owner-new-model', efforts: ['low', 'high'], defaultEffort: 'low' }],
      prepareModelPreferences: vi.fn(async (_id: string, hasOverride: boolean) => {
        expect(hasOverride).toBe(override.fastMode !== false);
        opts.metaModel = 'owner-new-model';
        opts.metaFastMode = true;
        Object.assign(h.session, { model: 'owner-new-model' });
        mocks.getSessionProvider.mockReturnValue('owner-new-source');
      }),
    };
    const { runner } = createRunnerHarness(h.session, queue.deps, opts);
    const schedule = heartbeatSchedule({ agentKind: 'pi', ...override });
    const fire = runner.fire(schedule, createFireContext());
    const outcome = fire.catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(outcome).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(h.setModel).toHaveBeenLastCalledWith('owner-new-model', { providerId: 'owner-new-source' });
    expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(SESSION_ID, override.fastMode === 'ultrafast' ? 'ultrafast' : true);
    if (override.effort) expect(h.setEffort).toHaveBeenLastCalledWith(override.effort);
    expect(opts.prepareModelPreferences).toHaveBeenCalledOnce();
  });

  it('preserves disabled fastMode when refreshing a bound queued group route', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const route = { agentKind: 'pi' as const, model: 'group-model', providerId: 'group-source' };
    Object.assign(h.session, { agentKind: route.agentKind, model: route.model });
    mocks.getSessionProvider.mockReturnValue(route.providerId);
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      metaModel: route.model,
      metaFastMode: true,
      resolveBoundModelGroup: async () => ({ kind: 'route', route: { ...route, agentDeviceId: null } }),
      acquirePendingAgentSwitch: async (_id, _signal, selection) => {
        if (!selection) throw new Error('Expected a group selection');
        return { release: vi.fn(), selection };
      },
      modelGroupStart: {
        prepare: async () => null,
        canRoute: async () => true,
        exists: async () => true,
        isBound: () => true,
      },
    });
    const fire = runner.fire(heartbeatSchedule({
      ...route, modelGroup: 'g', modelAgentKind: 'pi', fastMode: false, recurring: false,
    }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(SESSION_ID, false);
    expect(mocks.backfillSessionMeta.mock.calls.at(-1)?.[2]).toMatchObject({ fastMode: false });
  });

  it.each([
    { override: { effort: 'high' as const, fastMode: false }, ownerFastMode: true },
    { override: { effort: 'high' as const, fastMode: false }, ownerFastMode: 'ultrafast' as const },
    { override: { providerId: 'owner-new-source', fastMode: false }, ownerFastMode: true },
  ])('keeps owner fastMode when a queued schedule overrides another axis with default fastMode=false: $override / $ownerFastMode', async ({ override, ownerFastMode }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    h.setModel.mockImplementation(async (model: string) => { Object.assign(h.session, { model }); });
    Object.assign(h.session, { agentKind: 'pi', model: 'queued-old-model' });
    mocks.getSessionProvider.mockReturnValue('queued-old-source');
    const queue = createQueueHarness({ busy: true });
    const opts = {
      metaModel: 'queued-old-model',
      metaFastMode: false as boolean | 'ultrafast',
      availableModels: [{ id: 'owner-new-model', efforts: ['low', 'high'], defaultEffort: 'low' }],
      prepareModelPreferences: vi.fn(async (_id: string, hasOverride: boolean) => {
        expect(hasOverride).toBe(true);
        opts.metaModel = 'owner-new-model';
        opts.metaFastMode = ownerFastMode;
        Object.assign(h.session, { model: 'owner-new-model' });
        mocks.getSessionProvider.mockReturnValue('owner-new-source');
      }),
    };
    const { runner } = createRunnerHarness(h.session, queue.deps, opts);
    const schedule = heartbeatSchedule({ agentKind: 'pi', ...override });
    const fire = runner.fire(schedule, createFireContext());
    const outcome = fire.catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(outcome).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(SESSION_ID, ownerFastMode);
    if ('effort' in override && override.effort) expect(h.setEffort).toHaveBeenLastCalledWith(override.effort);
    expect(opts.prepareModelPreferences).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'recurring', overrides: {}, deferToCaller: false, deferred: true },
    { name: 'manual', overrides: { manual: true }, deferToCaller: false, deferred: false },
    { name: 'one-off', overrides: { recurring: false }, deferToCaller: false, deferred: false },
    { name: 'caller-owned', overrides: { manual: true }, deferToCaller: true, deferred: true },
  ])('preserves $name retry ownership when queued route preparation is busy', async ({ overrides, deferToCaller, deferred }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const prepareModelPreferences = vi.fn(async () => {
      throw new ScheduledModelSelectionBusyError('route is still settling');
    });
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, { prepareModelPreferences });
    const ctx = { ...createFireContext(), deferToCaller };
    const fire = runner.fire(heartbeatSchedule({ model: 'scheduled-model', ...overrides }), ctx);
    const outcome = fire.then(value => ({ value }), (error: Error) => ({ error }));
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    const result = await outcome;
    if (deferred) {
      expect(result).toMatchObject({ value: { sessionId: SESSION_ID, deferred: true } });
      expect(notifier.notify).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ error: { message: expect.stringContaining('SESSION_RUNNING') } });
      expect(notifier.notify).toHaveBeenCalledOnce();
    }
    expect(prepareModelPreferences).toHaveBeenCalledOnce();
    expect(h.session.send).not.toHaveBeenCalled();
    expect(h.session.setModel).not.toHaveBeenCalled();
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(h.listenerCount()).toBe(0);
  });

  it.each(['enabled', 'disabled', 'model not applied'] as const)('checks a fresh ACP run before dispatch (%s)', async (scenario) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: scenario === 'model not applied' ? undefined : 'plugin-model' });
    mocks.setSessionProvider.mockImplementation((_id, providerId) => {
      mocks.getSessionProvider.mockReturnValue(providerId);
    });
    const queue = createQueueHarness({ busy: false });
    const admitPluginEngine = vi.fn(() => ({ model: 'plugin-model', effort: '' }));
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, { admitPluginEngine });
    vi.mocked(maker.isSessionAlive).mockReturnValue(false);
    const ctx = createFireContext();
    const fire = runner.fire(heartbeatSchedule({
      agentKind: 'acp', modelAgentKind: 'acp', targetSessionId: undefined, workingDir: '/work',
      model: 'plugin-model', providerId: 'acp-plugin:test:engine',
    }), ctx);
    const outcome = fire.then(result => ({ result }), error => ({ error }));
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    if (scenario === 'disabled') admitPluginEngine.mockImplementation(() => { throw new Error('plugin disabled'); });
    await queue.accept();
    if (scenario === 'enabled') {
      await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
      h.emit({ type: 'done', data: {} });
      expect(await outcome).toMatchObject({ result: { sessionId: SESSION_ID } });
      expect(ctx.onTurnActive).toHaveBeenCalledOnce();
    } else {
      const message = scenario === 'disabled' ? 'plugin disabled' : 'the plugin engine did not apply the scheduled model';
      expect(await outcome).toMatchObject({ error: { message: expect.stringContaining(message) } });
      expect(ctx.onTurnActive).not.toHaveBeenCalled();
      expect(h.session.send).not.toHaveBeenCalled();
    }
    expect(admitPluginEngine).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('runs a linked plugin-engine task as a queued message on its own model (busy=%s)', async (busy) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'plugin-model' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active', agentKind: 'acp', userSendAt: null, providerId: 'acp-plugin:test:engine',
    });
    const queue = createQueueHarness({ busy });
    const prepareModelPreferences = vi.fn(async () => undefined);
    const admitPluginEngine = vi.fn(() => ({ model: 'plugin-model', effort: '' }));
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'plugin-model', prepareModelPreferences, admitPluginEngine,
    });
    const ctx = createFireContext();
    if (busy) ctx.sleepCatchUpPlannedAt = ctx.firedAt - 90_000;
    const outcome = runner.fire(heartbeatSchedule(), ctx).then(result => ({ result }), error => ({ error }));
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(queue.enqueueCalls[0]).toMatchObject({ sessionId: SESSION_ID, persistedContent: 'PR #971 heartbeat prompt' });
    if (busy) {
      expect(queue.enqueueCalls[0].text).toContain('started 90 seconds late.');
    } else {
      expect(queue.enqueueCalls[0].text).not.toContain('Catch-up after computer sleep');
    }
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await outcome).toMatchObject({ result: { sessionId: SESSION_ID } });
    expect(ctx.onTurnActive).toHaveBeenCalledOnce();
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(h.session.setModel).not.toHaveBeenCalled();
    expect(prepareModelPreferences).toHaveBeenCalledWith(SESSION_ID, false);
    expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    expect(admitPluginEngine).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'acp-plugin:test:engine', model: 'plugin-model',
    }));
  });

  it('keeps the bound model through a missing local catalog and only queues the next scheduled run once', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const model = 'model-a';
    const engine: PluginEngineView = {
      key: 'test:engine', providerId: 'acp-plugin:test:engine', ghostId: 'test', harnessId: 'engine',
      name: 'Test engine', availability: { state: 'available' }, permissionModes: [], defaultPermissionMode: 'ask',
      defaultModelAllowed: false, models: [{ id: model, displayName: 'A' }],
      disabledModels: [{ id: 'model-b', displayName: 'B' }],
    };
    Object.assign(h.session, { agentKind: 'acp', model });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active', agentKind: 'acp', userSendAt: null, providerId: engine.providerId,
    });
    mocks.getSessionProvider.mockReturnValue(engine.providerId);
    const queue = createQueueHarness({ busy: false });
    let view = engine;
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      metaModel: model,
      admitPluginEngine: route => admitPluginEngineSwitchTarget(route, [view], undefined,
        route.boundSession ? () => ({ disabledModels: ['model-b'] }) : undefined),
    });
    const schedule = heartbeatSchedule();
    const fire = (runId: string) => runner.fire(schedule, { ...createFireContext(), runId });
    const complete = async (runId: string) => {
      const pending = fire(runId);
      await vi.waitFor(() => expect(queue.enqueueCalls.at(-1)?.origin.runId).toBe(runId));
      await queue.acceptRaw();
      h.emit({ type: 'done', data: {}, turnOrigin: enqueueLast(queue).origin });
      await expect(pending).resolves.toMatchObject({ sessionId: SESSION_ID });
    };

    await complete('before');
    view = { ...engine, models: [], disabledModels: undefined };
    await expect(fire('missing')).rejects.toMatchObject({ code: 'MODEL_CATALOG_UNCONFIRMED' });
    expect(queue.enqueueCalls).toHaveLength(1);
    const failed = latestNotifiedRun(notifier);
    expect(failed).toMatchObject({ id: 'missing', sessionId: SESSION_ID, status: 'failed' });
    expect(scheduleFailureMessageKey({ ...failed, runId: failed.id })).toBe('modelCatalogUnconfirmed');
    expect(failed.errorMsg).not.toMatch(/没有开放|重新选择/);
    expect(failed.errorMsg).not.toContain('重新选择模型');
    view = engine;
    await complete('after');
    expect(queue.enqueueCalls.map(call => call.origin.runId)).toEqual(['before', 'after']);
    expect(h.session.setModel).not.toHaveBeenCalled();
    expect(h.session.model).toBe(model);
  });

  it('keeps the MODEL_CATALOG_UNCONFIRMED code for an unbound local plugin schedule', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'plugin-model' });
    const queue = createQueueHarness({ busy: false });
    const admitPluginEngine = vi.fn(() => {
      throw Object.assign(
        new Error('[MODEL_CATALOG_UNCONFIRMED] The model list could not be confirmed. The saved model selection has been kept.'),
        { code: 'MODEL_CATALOG_UNCONFIRMED' },
      );
    });
    const { runner } = createRunnerHarness(h.session, queue.deps, { admitPluginEngine });
    await expect(runner.fire(heartbeatSchedule({
      agentKind: 'acp', modelAgentKind: 'acp', targetSessionId: undefined, workingDir: '/work',
      model: 'plugin-model', providerId: 'acp-plugin:test:engine',
    }), createFireContext())).rejects.toMatchObject({ code: 'MODEL_CATALOG_UNCONFIRMED' });
  });

  it.each([
    { recovered: false, liveModel: '', expected: 'plugin-model' },
    { recovered: true, liveModel: '  ', expected: 'plugin-model' },
    { recovered: false, liveModel: 'other', expected: 'other' },
    { recovered: true, liveModel: 'default', expected: 'default' },
  ])('rechecks the linked engine with $expected during cold start (recovered=$recovered)', async ({ recovered, liveModel, expected }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'plugin-model' });
    const providerId = 'acp-plugin:test:engine';
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'acp', userSendAt: null, providerId });
    const queue = createQueueHarness({ busy: true });
    const admitPluginEngine = vi.fn(({ model }: { model: string }) => ({ model, effort: '' }));
    const { runner } = createRunnerHarness(h.session, queue.deps, { metaModel: 'plugin-model', admitPluginEngine });
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    Object.assign(h.session, { model: liveModel });
    const [item] = queue.enqueueCalls;
    await item.onPreparing?.();
    await item.onAccepted({ permissionMode: 'ask', planMode: false, recovered });
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(admitPluginEngine).toHaveBeenLastCalledWith(expect.objectContaining({ providerId, model: expected }));
    expect(h.session.setModel).not.toHaveBeenCalled();
  });

  it.each([
    { start: '', stored: 'stored', expected: 'stored' },
    { start: 'saved', stored: '', expected: 'saved' },
    { start: 'saved', stored: 'new-choice', expected: 'new-choice' },
  ])('preserves the linked model when metadata goes blank (stored=$stored)', async ({ start, stored, expected }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: start });
    const providerId = 'acp-plugin:test:engine';
    const snapshot = { status: 'active', agentKind: 'acp', userSendAt: null, providerId };
    mocks.getSessionRowSnapshot.mockResolvedValue({ ...snapshot, model: start || stored });
    const queue = createQueueHarness({ busy: true });
    const admitPluginEngine = vi.fn(({ model }: { model: string }) => ({ model, effort: '' }));
    const opts = { metaModel: start, prepareModelPreferences: vi.fn(async () => undefined), admitPluginEngine };
    const { runner } = createRunnerHarness(h.session, queue.deps, opts);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    opts.metaModel = '';
    Object.assign(h.session, { model: '' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ ...snapshot, model: stored });
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(admitPluginEngine.mock.calls.map(([route]) => route.model)).toEqual([start || stored, expected]);
  });

  it.each(['provider', 'device'] as const)('does not use the previous model or default on a recovered empty %s switch', async drift => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'saved' });
    const providerId = 'acp-plugin:test:engine';
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'acp', userSendAt: null, providerId });
    const queue = createQueueHarness({ busy: true });
    const admitPluginEngine = vi.fn(({ model }: { model: string }) => ({ model, effort: '' }));
    const { runner } = createRunnerHarness(h.session, queue.deps, { metaModel: 'saved', admitPluginEngine });
    const ctx = createFireContext();
    const outcome = runner.fire(heartbeatSchedule(), ctx).catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const [item] = queue.enqueueCalls;
    await item.onPreparing?.();
    Object.assign(h.session, { model: '', agentDeviceId: drift === 'device' ? 'new-device' : null });
    if (drift === 'provider') mocks.getSessionProvider.mockReturnValue('acp-plugin:other:engine');
    try {
      await item.onAccepted({ permissionMode: 'ask', planMode: false, recovered: true });
    } catch (error) {
      if (!(error instanceof AcceptedCallbackDispatchCancelled)) throw error;
    }
    h.emit({ type: 'done', data: {} });
    expect(String(await outcome)).toContain('Scheduled model route changed');
    expect(admitPluginEngine).toHaveBeenCalledOnce();
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it.each([
    { recovered: false, queuedOn: 'studio-device' },
    { recovered: true, queuedOn: 'old-device' },
  ])('names the computer checked after queueing when its app disconnects (recovered=$recovered)', async ({ recovered, queuedOn }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'plugin-model', agentDeviceId: queuedOn });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active', agentKind: 'acp', userSendAt: null, providerId: 'acp-plugin:test:engine', agentDeviceId: queuedOn,
    });
    const queue = createQueueHarness({ busy: true });
    const refusal = remotePluginEngineNotice({ code: 'IPC_ERROR', message: 'CINDY_UPSTREAM_DISCONNECTED' })!;
    const admitPluginEngine = vi.fn((_route: { agentDeviceId?: string | null }) => ({ model: 'plugin-model', effort: '' }));
    const remoteSourceName = vi.fn((id: string) => id === 'studio-device' ? 'Studio' : 'Old computer');
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'plugin-model', admitPluginEngine, remoteSourceName,
    });
    const ctx = createFireContext();
    const outcome = runner.fire(heartbeatSchedule(), ctx).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const [item] = queue.enqueueCalls;
    await item.onPreparing?.();
    Object.assign(h.session, { agentDeviceId: 'studio-device' });
    admitPluginEngine.mockImplementation(() => { throw refusal; });
    try {
      await item.onAccepted({ permissionMode: 'ask', planMode: false, recovered });
    } catch (error) {
      if (!(error instanceof AcceptedCallbackDispatchCancelled)) throw error;
    }
    const detail = `schedule route unavailable: ${refusal.message}\nSource: Studio`;
    expect(await outcome).toBe(detail);
    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: detail });
    expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    expect(admitPluginEngine).toHaveBeenLastCalledWith(expect.objectContaining({ agentDeviceId: 'studio-device' }));
    expect(queue.enqueueCalls).toHaveLength(1);
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it.each(['before queueing', 'while queued'] as const)('fails a linked plugin-engine run whose engine was turned off %s', async (when) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'plugin-model' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active', agentKind: 'acp', userSendAt: null, providerId: 'acp-plugin:test:engine',
    });
    const queue = createQueueHarness({ busy: false });
    const turnedOff = () => { throw new Error('model turned off'); };
    const admitPluginEngine = vi.fn(when === 'before queueing' ? turnedOff : () => ({ model: 'plugin-model', effort: '' }));
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, { metaModel: 'plugin-model', admitPluginEngine });
    const ctx = createFireContext();
    const outcome = runner.fire(heartbeatSchedule(), ctx).then(result => ({ result }), error => ({ error }));
    if (when === 'while queued') {
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      admitPluginEngine.mockImplementation(turnedOff);
      await queue.accept();
    }
    expect(await outcome).toMatchObject({ error: { message: expect.stringContaining('model turned off') } });
    expect(queue.enqueueCalls).toHaveLength(when === 'before queueing' ? 0 : 1);
    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: expect.stringContaining('model turned off') });
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(h.session.setModel).not.toHaveBeenCalled();
  });

  it('refuses a linked plugin-engine task when the automation has a legacy model-only override', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'plugin-model' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'acp', userSendAt: null, providerId: null });
    const queue = createQueueHarness({ busy: false });
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps);
    await expect(runner.fire(heartbeatSchedule({ model: 'claude-opus-4-6' }), createFireContext())).rejects.toMatchObject({
      code: 'PLUGIN_ENGINE_UNSUPPORTED', message: expect.stringContaining('uses the task\'s own model'),
    });
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed' });
  });

  it.each(['builtin-to-plugin', 'plugin-to-plugin'] as const)(
    'dispatches a bound plugin-engine switch when %s closes the old live session before lazy-create',
    async (transition) => {
      const h = createSessionHarness(async () => ({ accepted: true }));
      let currentKind: 'codex' | 'acp' = transition === 'builtin-to-plugin' ? 'codex' : 'acp';
      let currentProviderId: string | null = transition === 'builtin-to-plugin' ? 'openai' : 'acp-plugin:old:old';
      let currentModel = transition === 'builtin-to-plugin' ? 'gpt-5.4' : 'old-model';
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        source: 'desktop',
        agentKind: currentKind,
        providerId: currentProviderId,
        model: currentModel,
        userSendAt: null,
        agentDeviceId: null,
        remoteHostId: null,
      }));
      mocks.getSessionProvider.mockImplementation(() => currentProviderId);
      const queue = createQueueHarness({ busy: false });
      const admitPluginEngine = vi.fn(() => ({ model: 'gemini-4', effort: 'high' }));
      let liveSession: Session | undefined = h.session;
      const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
        admitPluginEngine,
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          expect(selection).toMatchObject({
            agentKind: 'acp',
            providerId: 'acp-plugin:agy:agy',
            model: 'gemini-4',
            effort: 'high',
            fastMode: false,
            agentDeviceId: null,
          });
          liveSession = undefined;
          currentKind = 'acp';
          currentProviderId = 'acp-plugin:agy:agy';
          currentModel = 'gemini-4';
          return { release: () => {}, selection: selection! };
        },
      });
      vi.mocked(maker.getSession).mockImplementation((id) => (id === SESSION_ID ? liveSession : undefined));
      vi.mocked(maker.getSessionMeta).mockImplementation(async () => (
        liveSession ? { agentKind: liveSession.agentKind, model: liveSession.model } as never : null
      ));
      const ctx = createFireContext();
      const fire = runner.fire(heartbeatSchedule({
        agentKind: 'acp',
        modelAgentKind: 'acp',
        modelAgentDeviceId: '',
        providerId: 'acp-plugin:agy:agy',
        model: 'gemini-4',
        effort: 'high',
        fastMode: false,
      }), ctx);
      const outcome = fire.then(result => ({ result }), error => ({ error }));
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      const req = enqueueLast(queue);
      await req.onPreparing?.();
      Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4' });
      liveSession = h.session;
      await req.onAccepted({ permissionMode: 'ask', planMode: false });
      await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
      h.emit({ type: 'done', data: {} });
      expect(await outcome).toMatchObject({ result: { sessionId: SESSION_ID } });
      expect(admitPluginEngine).toHaveBeenCalledTimes(2);
      expect(currentModel).toBe('gemini-4');
    },
  );

  it.each(['engine', 'provider', 'model'] as const)(
    'rejects a lazy-started plugin-engine switch in onPreparing when the persisted %s changed',
    async (drift) => {
      const h = createSessionHarness(async () => ({ accepted: true }));
      let currentKind: 'codex' | 'acp' = 'codex';
      let currentProviderId: string | null = 'openai';
      let currentModel = 'gpt-5.4';
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        source: 'desktop',
        agentKind: currentKind,
        providerId: currentProviderId,
        model: currentModel,
        userSendAt: null,
        agentDeviceId: null,
        remoteHostId: null,
      }));
      mocks.getSessionProvider.mockImplementation(() => currentProviderId);
      const queue = createQueueHarness({ busy: false });
      let liveSession: Session | undefined = h.session;
      const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
        admitPluginEngine: vi.fn(() => ({ model: 'gemini-4', effort: 'high' })),
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          liveSession = undefined;
          currentKind = 'acp';
          currentProviderId = 'acp-plugin:agy:agy';
          currentModel = 'gemini-4';
          return { release: () => {}, selection: selection! };
        },
      });
      vi.mocked(maker.getSession).mockImplementation((id) => (id === SESSION_ID ? liveSession : undefined));
      const fire = runner.fire(heartbeatSchedule({
        agentKind: 'acp',
        modelAgentKind: 'acp',
        providerId: 'acp-plugin:agy:agy',
        model: 'gemini-4',
        effort: 'high',
        fastMode: false,
      }), createFireContext()).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      if (drift === 'engine') currentKind = 'codex';
      if (drift === 'provider') currentProviderId = 'acp-plugin:other:other';
      if (drift === 'model') currentModel = 'other-model';
      await queue.accept();
      expect(await fire).toBeInstanceOf(Error);
      expect(String(await fire)).toContain('Scheduled model route changed');
    },
  );

  it('restores saved model preferences in onPreparing for a follow-task run queued while on acp', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4' });
    let currentKind: 'codex' | 'acp' = 'acp';
    let currentProviderId: string | null = 'acp-plugin:agy:agy';
    let currentModel = 'gemini-4';
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: 'active',
      source: 'desktop',
      agentKind: currentKind,
      providerId: currentProviderId,
      model: currentModel,
      userSendAt: null,
      agentDeviceId: null,
      remoteHostId: null,
    }));
    mocks.getSessionProvider.mockImplementation(() => currentProviderId);
    const prepareModelPreferences = vi.fn(async () => {
      currentKind = 'codex';
      currentProviderId = 'openai';
      currentModel = 'gpt-5.4';
      Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    });
    const queue = createQueueHarness({ busy: true });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      admitPluginEngine: vi.fn(() => ({ model: 'gemini-4', effort: 'high' })),
      prepareModelPreferences,
    });
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => ({
      agentKind: currentKind,
      model: currentModel,
      effort: 'high',
      fastMode: false,
    }) as never);
    const fire = runner.fire(heartbeatSchedule({ model: undefined, modelAgentKind: undefined }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    expect(prepareModelPreferences).toHaveBeenCalledWith(SESSION_ID, false);
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'codex' });
    expect(await fire).toMatchObject({ sessionId: SESSION_ID });
  });

  it('queues and dispatches a follow-task run on a remote plugin-engine task and rejects device drift', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-3-pro', agentDeviceId: 'studio' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'acp',
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-3-pro',
      userSendAt: null,
      agentDeviceId: 'studio',
      remoteHostId: null,
    });
    mocks.getSessionProvider.mockReturnValue('acp-plugin:agy:agy');
    const admitPluginEngine = vi.fn(async (route: { model: string; agentDeviceId?: string | null }) => ({
      model: route.model,
      effort: '',
    }));
    const queue = createQueueHarness({ busy: false });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, { admitPluginEngine });
    vi.mocked(maker.getSessionMeta).mockResolvedValue({
      agentKind: 'acp',
      model: 'gemini-3-pro',
      effort: 'high',
    } as never);

    const fire = runner.fire(heartbeatSchedule({ model: undefined, modelAgentKind: undefined }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await fire).toMatchObject({ sessionId: SESSION_ID });
    expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    expect(admitPluginEngine).toHaveBeenNthCalledWith(1, expect.objectContaining({
      providerId: 'acp-plugin:agy:agy',
      agentDeviceId: 'studio',
    }));
    expect(admitPluginEngine).toHaveBeenNthCalledWith(2, expect.objectContaining({
      providerId: 'acp-plugin:agy:agy',
      agentDeviceId: 'studio',
    }));

    const queue2 = createQueueHarness({ busy: true });
    const { runner: runner2 } = createRunnerHarness(h.session, queue2.deps, { admitPluginEngine });
    const drifted = runner2.fire(heartbeatSchedule({ model: undefined, modelAgentKind: undefined }), createFireContext())
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue2.enqueueCalls).toHaveLength(1));
    Object.assign(h.session, { agentDeviceId: 'other-mac' });
    await queue2.accept();
    expect(String(await drifted)).toContain('Scheduled model route changed');

    Object.assign(h.session, { agentDeviceId: 'studio' });
    const queue3 = createQueueHarness({ busy: true });
    const { runner: runner3 } = createRunnerHarness(h.session, queue3.deps, {
      admitPluginEngine,
      modelGroupStart: {
        prepare: vi.fn(async () => null),
        canRoute: vi.fn(async () => true),
        exists: vi.fn(async () => true),
        isBound: vi.fn(() => true),
      },
    });
    const smartSwitched = runner3.fire(
      heartbeatSchedule({ model: undefined, modelAgentKind: undefined, modelGroup: 'src:acp-route' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue3.enqueueCalls).toHaveLength(1));
    Object.assign(h.session, { agentDeviceId: 'other-mac' });
    await queue3.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await smartSwitched).toMatchObject({ sessionId: SESSION_ID });
    expect(admitPluginEngine).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'acp-plugin:agy:agy',
      agentDeviceId: 'other-mac',
    }));
  });

  it('dispatches a bound switch onto a remote plugin engine with its agentDeviceId intact', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    let currentKind: 'codex' | 'acp' = 'codex';
    let currentProviderId: string | null = 'openai';
    let currentModel = 'gpt-5.4';
    let currentDeviceId: string | null = null;
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: 'active',
      source: 'desktop',
      agentKind: currentKind,
      providerId: currentProviderId,
      model: currentModel,
      userSendAt: null,
      agentDeviceId: currentDeviceId,
      remoteHostId: null,
    }));
    mocks.getSessionProvider.mockImplementation(() => currentProviderId);
    const queue = createQueueHarness({ busy: false });
    const admitPluginEngine = vi.fn(async () => ({ model: 'gemini-4', effort: 'high' }));
    let liveSession: Session | undefined = h.session;
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      admitPluginEngine,
      acquirePendingAgentSwitch: async (_id, _signal, selection) => {
        expect(selection).toMatchObject({
          agentKind: 'acp',
          agentDeviceId: 'studio',
          providerId: 'acp-plugin:agy:agy',
          model: 'gemini-4',
        });
        liveSession = undefined;
        currentKind = 'acp';
        currentProviderId = 'acp-plugin:agy:agy';
        currentModel = 'gemini-4';
        currentDeviceId = 'studio';
        return { release: () => {}, selection: selection! };
      },
    });
    vi.mocked(maker.getSession).mockImplementation((id) => (id === SESSION_ID ? liveSession : undefined));
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => (
      liveSession ? { agentKind: liveSession.agentKind, model: liveSession.model } as never : null
    ));
    const fire = runner.fire(heartbeatSchedule({
      agentKind: 'acp',
      modelAgentKind: 'acp',
      modelAgentDeviceId: 'studio',
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-4',
      effort: 'high',
      fastMode: false,
    }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const req = enqueueLast(queue);
    await req.onPreparing?.();
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4', agentDeviceId: 'studio' });
    liveSession = h.session;
    await req.onAccepted({ permissionMode: 'ask', planMode: false });
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await fire).toMatchObject({ sessionId: SESSION_ID });
    expect(admitPluginEngine).toHaveBeenNthCalledWith(1, expect.objectContaining({ agentDeviceId: 'studio' }));
    expect(admitPluginEngine).toHaveBeenNthCalledWith(2, expect.objectContaining({ agentDeviceId: 'studio' }));
  });

  it('uses the active fallback route for an inherited heartbeat after automatic model fallback', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'xd',
      agentKind: 'codex',
      agentDeviceId: null,
      remoteHostId: null,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async (model: string) => model === 'auto');
    Object.assign(harness.session as unknown as Record<string, unknown>, {
      agentKind: 'codex',
      model: 'deepseek/deepseek-v4-pro',
      requiresModelSwitchRebuild,
    });
    acceptSessionRuntimeMutation({
      sessionId: SESSION_ID,
      source: 'fallback',
      deferred: false,
      profile: {
        agentKind: 'codex',
        model: 'deepseek/deepseek-v4-pro',
        providerId: 'xd',
        agentDeviceId: null,
        effort: 'high',
        fastMode: false,
      },
    });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      metaEffort: 'max',
      prepareModelPreferences: vi.fn(async () => undefined),
    });
    const fire = runner.fire(
      heartbeatSchedule({ agentKind: 'codex', model: undefined, modelAgentKind: undefined, providerId: undefined }),
      createFireContext(),
    );

    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    harness.emit({ type: 'done', data: {} });

    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('deepseek/deepseek-v4-pro', { providerId: 'xd' });
  });

  it('does not backfill effort when a fallback override activates before heartbeat refresh', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'xd',
      agentKind: 'codex',
      agentDeviceId: null,
      remoteHostId: null,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async () => false);
    const setEffort = vi.fn(async () => undefined);
    Object.assign(harness.session as unknown as Record<string, unknown>, {
      agentKind: 'codex',
      model: 'deepseek/deepseek-v4-pro',
      requiresModelSwitchRebuild,
      setEffort,
    });
    const prepareModelPreferences = vi.fn(async () => undefined);
    prepareModelPreferences.mockImplementationOnce(async () => {
      acceptSessionRuntimeMutation({
        sessionId: SESSION_ID,
        source: 'fallback',
        deferred: false,
        profile: {
          agentKind: 'codex',
          model: 'deepseek/deepseek-v4-pro',
          providerId: 'xd',
          agentDeviceId: null,
          effort: 'low',
          fastMode: false,
        },
      });
    });
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      metaEffort: 'max',
      prepareModelPreferences,
    });
    const fire = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        effort: 'high',
        model: undefined,
        modelAgentKind: undefined,
        providerId: undefined,
      }),
      createFireContext(),
    );

    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    harness.emit({ type: 'done', data: {} });

    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(prepareModelPreferences).toHaveBeenNthCalledWith(1, SESSION_ID, true);
    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('deepseek/deepseek-v4-pro', { providerId: 'xd' });
    expect(setEffort).toHaveBeenCalledWith('high');
    expect(mocks.backfillSessionMeta.mock.calls[0]?.[2]).toMatchObject({ effort: undefined, model: undefined });
    for (const call of mocks.backfillSessionMeta.mock.calls) {
      expect(call[2]?.effort).toBeUndefined();
    }
  });

  it('backfills effort when a fallback override clears before heartbeat refresh', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'xd',
      agentKind: 'codex',
      agentDeviceId: null,
      remoteHostId: null,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async () => false);
    const setEffort = vi.fn(async () => undefined);
    Object.assign(harness.session as unknown as Record<string, unknown>, {
      agentKind: 'codex',
      model: 'auto',
      requiresModelSwitchRebuild,
      setEffort,
    });
    acceptSessionRuntimeMutation({
      sessionId: SESSION_ID,
      source: 'fallback',
      deferred: false,
      profile: {
        agentKind: 'codex',
        model: 'deepseek/deepseek-v4-pro',
        providerId: 'xd',
        agentDeviceId: null,
        effort: 'low',
        fastMode: false,
      },
    });
    const prepareModelPreferences = vi.fn(async () => undefined);
    prepareModelPreferences.mockImplementationOnce(async () => {
      clearSessionRuntimeControlState(SESSION_ID);
    });
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      metaEffort: 'max',
      prepareModelPreferences,
    });
    const fire = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        effort: 'high',
        model: undefined,
        modelAgentKind: undefined,
        providerId: undefined,
      }),
      createFireContext(),
    );

    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    harness.emit({ type: 'done', data: {} });

    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(prepareModelPreferences).toHaveBeenNthCalledWith(1, SESSION_ID, true);
    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('auto', { providerId: 'xd' });
    expect(setEffort).toHaveBeenCalledWith('high');
    expect(mocks.backfillSessionMeta.mock.calls[0]?.[2]).toMatchObject({ effort: 'high', model: undefined });
    expect(mocks.backfillSessionMeta.mock.calls.at(-1)?.[2]).toMatchObject({ effort: 'high', model: undefined });
  });

  it('runs a bound follow-up on a scheduler-created plugin-engine task and refuses persistentSession', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    let currentKind: 'acp' | 'codex' = 'acp';
    let currentProviderId: string | null = 'acp-plugin:agy:agy';
    let currentModel = 'gemini-4-neon';
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: 'active',
      source: 'scheduler',
      agentKind: currentKind,
      providerId: currentProviderId,
      model: currentModel,
      userSendAt: null,
      agentDeviceId: null,
      remoteHostId: null,
    }));
    mocks.getSessionProvider.mockImplementation(() => currentProviderId);
    const queue = createQueueHarness({ busy: false });
    const admitPluginEngine = vi.fn(async () => ({ model: 'gemini-4-neon', effort: '' }));
    const { runner, maker, notifier } = createRunnerHarness(h.session, queue.deps, {
      admitPluginEngine,
      acquirePendingAgentSwitch: async (_id, _signal, selection) => {
        if (!selection) return () => {};
        currentKind = 'codex';
        currentProviderId = 'openai';
        currentModel = selection.model;
        Object.assign(h.session, { agentKind: 'codex', model: selection.model });
        return { release: () => {}, selection };
      },
    });
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => ({
      agentKind: currentKind,
      model: currentModel,
      effort: 'high',
    }) as never);

    const followTask = runner.fire(
      heartbeatSchedule({ model: undefined, modelAgentKind: undefined }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await followTask).toMatchObject({ sessionId: SESSION_ID });

    const persistentTask = runner.fire(
      heartbeatSchedule({ persistentSession: true, model: undefined, modelAgentKind: undefined }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(2));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await persistentTask).toMatchObject({ sessionId: SESSION_ID });
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });

    const overrideQueue = createQueueHarness({ busy: false });
    const acquireOverrideSwitch = vi.fn(async (
      _id: string,
      _signal?: AbortSignal,
      selection?: Parameters<NonNullable<MakerScheduleRunnerDeps['acquirePendingAgentSwitch']>>[2],
    ) => {
      currentKind = 'codex';
      currentProviderId = 'openai';
      currentModel = selection!.model;
      Object.assign(h.session, { agentKind: 'codex', model: selection!.model });
      return { release: () => {}, selection: selection! };
    });
    const { runner: overrideRunner, maker: overrideMaker } = createRunnerHarness(h.session, overrideQueue.deps, {
      admitPluginEngine,
      acquirePendingAgentSwitch: acquireOverrideSwitch,
    });
    vi.mocked(overrideMaker.getSessionMeta).mockImplementation(async () => ({
      id: SESSION_ID,
      agentKind: currentKind,
      workDir: '/tmp/bound',
      model: currentModel,
      effort: 'medium',
      sdkSessionId: 'sdk-1',
    }) as never);
    const overrideRun = overrideRunner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        effort: 'medium',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(overrideQueue.enqueueCalls).toHaveLength(1));
    expect(acquireOverrideSwitch).toHaveBeenCalledWith(
      SESSION_ID,
      expect.any(AbortSignal),
      expect.objectContaining({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }),
      undefined,
      expect.any(Function),
    );
    await overrideQueue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'codex' });
    expect(await overrideRun).toMatchObject({ sessionId: SESSION_ID });
  });

  it('dispatches a fresh implicit provider route using the resolved fire-local schedule', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'pi', model: 'shared-model' });
    mocks.setSessionProvider.mockImplementationOnce((_sessionId, providerId) => {
      mocks.getSessionProvider.mockReturnValue(providerId);
    });
    const providers: ProviderView[] = [
      {
        id: 'selected',
        name: 'Selected',
        connected: true,
        agents: ['pi'],
        source: 'user',
        auth: { method: 'apiKey' },
        routing: {
          pi: {
            upstream: 'https://selected.invalid/v1',
            authStrategy: 'none',
            wireProtocol: 'openai-responses',
          },
        },
        models: {
          pi: [
            {
              id: 'shared-model',
              name: 'Shared',
              mode: 'chat',
              contextWindow: 128_000,
              efforts: ['high'],
              defaultEffort: 'high',
              supportsFastMode: false,
            },
          ],
        },
      },
    ];
    const resolveModelSelection = vi.fn<
      NonNullable<MakerScheduleRunnerDeps['resolveModelSelection']>
    >(async (choice) => resolveScheduledModelSelection(choice, providers));
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(
      async () => ({ kind: 'pass' }),
    );
    const queue = createQueueHarness({ busy: false });
    const { runner, maker, notifier } = createRunnerHarness(h.session, queue.deps, {
      resolveModelSelection,
      checkModelRoute,
    });
    vi.mocked(maker.isSessionAlive).mockReturnValue(false);
    const schedule = heartbeatSchedule({
      targetSessionId: undefined,
      workingDir: '/work',
      agentKind: 'pi',
      modelAgentKind: 'pi',
      model: 'shared-model',
      fastMode: true,
    });
    const saved = structuredClone(schedule);
    const fire = runner.fire(schedule, createFireContext());
    const result = fire.catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(resolveModelSelection).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: null }),
    );
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'pi',
        model: 'shared-model',
        providerId: 'selected',
        effort: 'high',
        fastMode: false,
      }),
    );
    expect(mocks.setSessionProvider).toHaveBeenLastCalledWith(SESSION_ID, 'selected');
    expect(mocks.setSessionProvider.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(queue.deps.enqueuePrompt).mock.invocationCallOrder[0],
    );
    await queue.accept();
    expect(checkModelRoute).toHaveBeenLastCalledWith('pi', 'shared-model', 'selected');
    expect(mocks.setSessionProvider).toHaveBeenLastCalledWith(SESSION_ID, 'selected');
    expect(mocks.backfillSessionMeta.mock.calls.at(-1)?.[2]).toMatchObject({
      providerId: 'selected',
      effort: 'high',
      fastMode: false,
    });
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(result).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(latestNotifiedRun(notifier).status).toBe('success');
    expect(schedule).toEqual(saved);
  });

  describe('fresh provider-group startup receipt', () => {
    function setup(groupDeviceId: string | null, memberDeviceId: string | null, memberProviderId: string,
      agentKind: 'codex' | 'pi' = 'codex', unexpectedStartupDevice?: string) {
      const h = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(h.session, { agentKind, model: 'shared-model', setFastMode: vi.fn() });
      mocks.setSessionProvider.mockImplementation((_id, providerId) => {
        mocks.getSessionProvider.mockReturnValue(providerId);
      });
      const bootstrapSession = createScheduledSessionBootstrap(async (options, assertCurrent) => {
        assertCurrent();
        expect(options.agentDeviceId ?? null).toBe(groupDeviceId);
        expect(options.providerId).toBe('group-source');
        options.agentDeviceId = memberDeviceId ?? undefined;
        options.providerId = memberProviderId;
        Object.assign(h.session, { agentDeviceId: unexpectedStartupDevice ?? memberDeviceId });
        return { session: h.session };
      });
      const queue = createQueueHarness({ busy: false });
      const harness = createRunnerHarness(h.session, queue.deps, {
        bootstrapSession, resolveModelSelection: async choice => choice,
        checkModelRoute: async () => ({ kind: 'pass' }),
      });
      vi.mocked(harness.maker.isSessionAlive).mockReturnValue(false);
      const schedule = heartbeatSchedule({ targetSessionId: undefined, workingDir: '/work',
        agentKind, modelAgentKind: agentKind, modelAgentDeviceId: groupDeviceId ?? '',
        model: 'shared-model', providerId: 'group-source', effort: 'high', fastMode: false });
      const saved = structuredClone(schedule);
      const result = harness.runner.fire(schedule, createFireContext()).catch((error: unknown) => error);
      return { h, queue, ...harness, result, schedule, saved };
    }

    it.each([
      [null, null, 'group-source', 'codex'],
      [null, 'member', 'group-source', 'codex'],
      [null, 'shared:member', 'member-source', 'codex'],
      ['group-owner', 'member', 'member-source', 'codex'],
      ['group-owner', null, 'member-source', 'codex'],
      ['shared:owner', 'shared:owner', 'group-source', 'codex'],
      ['group-owner', 'member', 'member-source', 'pi'],
      ['group-owner', null, 'member-source', 'pi'],
    ] as const)('dispatches group %s on member %s with source %s (%s)', async (group, member, provider, agentKind) => {
      const { h, queue, result, schedule, saved, notifier } = setup(group, member, provider, agentKind);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      h.emit({ type: 'done', data: {}, source: agentKind });
      expect(await result).toMatchObject({ sessionId: SESSION_ID });
      expect(latestNotifiedRun(notifier).status).toBe('success');
      expect(mocks.getSessionProvider(SESSION_ID)).toBe(provider);
      expect(mocks.backfillSessionMeta.mock.calls.at(-1)?.[2]).toMatchObject({ providerId: provider });
      expect(schedule).toEqual(saved);
    });

    it('rejects a live startup location that differs from the host receipt', async () => {
      const { h, queue, result } = setup(null, 'member', 'member-source', 'codex', 'unselected-member');
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      h.emit({ type: 'done', data: {}, source: 'codex' });
      expect(String(await result)).toContain('Scheduled model route changed');
      expect(await result).toBeInstanceOf(Error);
    });

    it.each([
      ['preparing', 'device'], ['preparing', 'provider'], ['preparing', 'model'],
      ['accepted', 'device'], ['accepted', 'provider'], ['accepted', 'model'],
    ])('rejects a subsequent %s boundary %s change', async (boundary, axis) => {
      const { h, queue, result } = setup(null, 'member', 'member-source');
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      const request = enqueueLast(queue);
      if (boundary === 'accepted') await request.onPreparing?.();
      if (axis === 'device') Object.assign(h.session, { agentDeviceId: 'unselected-member' });
      if (axis === 'provider') mocks.getSessionProvider.mockReturnValue('unselected-source');
      if (axis === 'model') Object.assign(h.session, { model: 'unselected-model' });
      if (boundary === 'accepted') {
        await expect(request.onAccepted({ permissionMode: 'ask', planMode: false }))
          .rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      } else await queue.accept();
      h.emit({ type: 'done', data: {}, source: 'codex' });
      expect(String(await result)).toContain('Scheduled model route changed');
      expect(await result).toBeInstanceOf(Error);
      expect(h.setModel).not.toHaveBeenCalled();
    });
  });

  it.each([
    { agentKind: 'pi' as const, effort: 'high' as const, fastMode: false },
    { agentKind: 'pi' as const, effort: null, fastMode: false },
    { agentKind: 'pi' as const, effort: 'high' as const, fastMode: true },
    { agentKind: 'codex' as const, effort: 'high' as const, fastMode: false },
    { agentKind: 'pi' as const, effort: 'high' as const, fastMode: false, agentDeviceId: 'shared:owner' },
    { agentKind: 'codex' as const, effort: 'high' as const, fastMode: false, agentDeviceId: 'shared:owner' },
  ])('keeps the resolved selection through queue acceptance: %j', async (axes) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const setFastMode = vi.fn(async () => {});
    Object.assign(h.session, { agentKind: axes.agentKind, model: 'shared-model', setFastMode,
      agentDeviceId: 'agentDeviceId' in axes ? axes.agentDeviceId : null });
    mocks.getSessionProvider.mockReturnValue('selected');
    const queue = createQueueHarness({ busy: false });
    const release = vi.fn();
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'shared-model',
      metaEffort: 'ultra',
      metaFastMode: true,
      availableModels: [{ id: 'shared-model', efforts: ['low'], defaultEffort: 'low' }],
      acquirePendingAgentSwitch: async () => ({
        release,
        selection: {
          model: 'shared-model',
          providerId: 'selected',
          ...axes,
        },
      }),
    });
    const schedule = heartbeatSchedule({
      agentKind: axes.agentKind,
      modelAgentKind: axes.agentKind,
      modelAgentDeviceId: 'agentDeviceId' in axes ? axes.agentDeviceId : undefined,
      model: 'shared-model',
      effort: 'ultra',
      fastMode: true,
    });
    const saved = structuredClone(schedule);
    const fire = runner.fire(schedule, createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(release).toHaveBeenCalledTimes(1);
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        effort: axes.effort ?? undefined,
        fastMode: axes.fastMode,
        providerId: 'selected',
      }),
    );
    h.setEffort.mockClear();
    mocks.setSessionFastMode.mockClear();
    await queue.accept();
    if (axes.agentKind === 'pi')
      expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(SESSION_ID, axes.fastMode);
    else expect(setFastMode).toHaveBeenLastCalledWith(axes.fastMode);
    expect(mocks.setSessionEffort).toHaveBeenLastCalledWith(SESSION_ID, axes.effort);
    if (axes.effort) expect(h.setEffort).toHaveBeenLastCalledWith(axes.effort);
    else expect(h.setEffort).not.toHaveBeenCalled();
    expect(mocks.backfillSessionMeta.mock.calls.at(-1)?.[2]).toMatchObject({
      effort: axes.effort ?? undefined,
      fastMode: axes.fastMode,
      providerId: 'selected',
    });
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await fire;
    expect(schedule).toEqual(saved);
  });

  it.each([
    { boundary: 'preparing', recurring: true, manual: false },
    { boundary: 'accepted', recurring: true, manual: false },
    { boundary: 'preparing', recurring: true, manual: true },
    { boundary: 'accepted', recurring: false, manual: false },
  ])('settles a bound model change before dispatch: %j', async ({ boundary, recurring, manual }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const selection = { agentKind: 'codex' as const, model: 'scheduled-model', providerId: 'selected',
      effort: null, fastMode: false };
    Object.assign(h.session, selection);
    mocks.getSessionProvider.mockReturnValue(selection.providerId);
    const queue = createQueueHarness({ busy: false });
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      metaModel: selection.model,
      acquirePendingAgentSwitch: async () => {
        Object.assign(h.session, { model: selection.model });
        return { release: vi.fn(), selection };
      },
    });
    const schedule = heartbeatSchedule({ ...selection, effort: undefined, modelAgentKind: 'codex', recurring, manual });
    const ctx = createFireContext();
    const result = runner.fire(schedule, ctx).catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const request = enqueueLast(queue);
    if (boundary === 'accepted') await request.onPreparing?.();
    Object.assign(h.session, { model: 'interactive-model' });
    if (boundary === 'accepted') {
      await expect(request.onAccepted({ permissionMode: 'ask', planMode: false }))
        .rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    } else await queue.accept();

    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(h.session.model).toBe('interactive-model');
    if (manual || !recurring) {
      expect(await result).toBeInstanceOf(Error);
      expect(latestNotifiedRun(notifier).status).toBe('failed');
      return;
    }
    expect(await result).toMatchObject({ sessionId: SESSION_ID, deferred: true, deferRetryMs: expect.any(Number) });
    expect(notifier.notify).not.toHaveBeenCalled();

    const retry = runner.fire(schedule, { ...createFireContext(), runId: 'retry' });
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(2));
    await queue.accept();
    expect(h.session.model).toBe(selection.model);
    h.emit({ type: 'done', data: {}, source: 'codex', turnOrigin: enqueueLast(queue).origin });
    await expect(retry).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(latestNotifiedRun(notifier).status).toBe('success');
  });

  describe('bound task whose provider group picks another computer', () => {
    const automation: ScheduledModelSelection = { agentKind: 'claude-code', agentDeviceId: 'mac-mini',
      model: 'automation-model', providerId: 'anthropic', effort: 'high', fastMode: false };
    const boundSchedule = () => heartbeatSchedule({ modelAgentKind: 'claude-code', modelAgentDeviceId: 'mac-mini',
      model: automation.model, providerId: 'anthropic', effort: 'high', fastMode: false });

    it.each([
      { actual: {}, actualDevice: 'Mac Studio (this computer)' },
      { actual: { agentDeviceId: 'share:b0b1b2b3-0000-4000-8000-000000000001' }, actualDevice: 'a shared computer (share:b0b1b2b3)' },
      { actual: { agentDeviceId: 'f0'.repeat(32) }, actualDevice: 'another computer (f0f0f0f0)' },
    ])('names the required and actual computer when the task moves while queued: $actualDevice', async ({ actual, actualDevice }) => {
      const required = 'a0a1a2a3'.repeat(8);
      const h = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(h.session, { model: automation.model, agentDeviceId: required });
      mocks.getSessionProvider.mockReturnValue('anthropic');
      const queue = createQueueHarness({ busy: false });
      const { runner, logger } = createRunnerHarness(h.session, queue.deps, {
        acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection: { ...automation, agentDeviceId: required } }),
      });
      const result = runner.fire(boundSchedule(), createFireContext()).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      Object.assign(h.session, { agentDeviceId: null, ...actual });
      await queue.accept();
      expect(String(await result)).toContain(
        `Scheduled model route changed before queued dispatch (device): required Mac mini (a0a1a2a3), actual ${actualDevice}`,
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('different computer'), {
        scheduleId: 'schedule-hb', runId: 'run-q1', sessionId: SESSION_ID,
        requiredDevice: 'Mac mini (a0a1a2a3)', actualDevice,
      });
    });

    it('keeps running after a user message restored the task onto a different group member', async () => {
      const owner: ScheduledModelSelection = { ...automation, model: 'owner-model' };
      let row: ScheduledModelSelection = { ...automation, agentDeviceId: 'previous-member' };
      let baseline: string | null = JSON.stringify({ ...owner, scopeId: 'earlier-run' });
      const h = createSessionHarness(async () => ({ accepted: true }));
      const place = (next: ScheduledModelSelection) => {
        row = next;
        Object.assign(h.session, { model: next.model, agentDeviceId: next.agentDeviceId ?? null });
      };
      const apply = (selection: ScheduledModelSelection) => applyScheduledModelSelection(selection, {
        getTarget: async () => ({ ...row, status: 'active' }),
        isBusy: () => false,
        resolveSelection: async value => value,
        switchHarness: async value => {
          place({ ...value, agentDeviceId: null });
          return { engineReady: true };
        },
        applyModel: async value => {
          row = { ...row, model: value.model, providerId: value.providerId };
          Object.assign(h.session, { model: value.model });
        },
      });
      const scope = createScheduledModelScope({
        read: async () => ({ profile: row, baseline }),
        write: async (_id, next, _revision, _expected, restored) => {
          if (!next) row = restored ?? row;
          baseline = next ? JSON.stringify(next) : null;
        },
        isBusy: () => false,
        createId: () => 'this-run',
        apply: async (_id, profile) => apply(profile),
      });
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ status: 'active', ...row, agentKind: 'cc' }));
      mocks.getSessionProvider.mockImplementation(() => row.providerId);

      await scope.restoreBeforeSend(SESSION_ID);
      expect(h.session).toMatchObject({ model: 'owner-model', agentDeviceId: null });

      const queue = createQueueHarness({ busy: false });
      const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          await scope.begin(SESSION_ID);
          return { release: vi.fn(), selection: await apply(selection!) };
        },
      });
      const result = runner.fire(boundSchedule(), createFireContext()).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      h.emit({ type: 'done', data: {}, source: 'claude-code' });
      expect(await result).toMatchObject({ sessionId: SESSION_ID });
      expect(latestNotifiedRun(notifier).status).toBe('success');
    });

    it.each([
      { pinned: false, saved: 'mac-mini' },
      { pinned: true, saved: null },
    ])('follows the member that started instead of the saved computer unless pinned to the primary host: %j', async ({ pinned, saved }) => {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const requested = { ...automation, agentDeviceId: saved };
      let row: ScheduledModelSelection = requested;
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ status: 'active', ...row, agentKind: 'cc' }));
      mocks.getSessionProvider.mockImplementation(() => row.providerId);
      const queue = createQueueHarness({ busy: false });
      const { runner, maker, notifier } = createRunnerHarness(h.session, queue.deps, {
        acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection: requested }),
        bootstrapSession: createScheduledSessionBootstrap(async options => {
          expect(options.agentDeviceId ?? null).toBe(saved);
          row = { ...row, agentDeviceId: 'next-member', providerId: 'member-source' };
          options.agentDeviceId = 'next-member';
          options.providerId = 'member-source';
          Object.assign(h.session, { model: automation.model, agentDeviceId: 'next-member' });
          return { session: h.session };
        }),
      });
      vi.mocked(maker.isSessionAlive).mockReturnValue(false);
      const result = runner.fire({ ...boundSchedule(), modelAgentDeviceId: saved ?? '',
        ...(pinned ? { primaryHostKey: 'plugin:rule' } : {}) }, createFireContext()).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      if (pinned) {
        expect(String(await result)).toContain('(device): required Mac Studio (this computer), actual another computer (next-member)');
        return;
      }
      h.emit({ type: 'done', data: {}, source: 'claude-code' });
      expect(await result).toMatchObject({ sessionId: SESSION_ID });
      expect(latestNotifiedRun(notifier).status).toBe('success');
    });

    it('uses the provider chosen by the group when the bound task starts on another computer', async () => {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const requested = { ...automation, agentDeviceId: 'mac-mini' };
      let row: ScheduledModelSelection = requested;
      let storedProvider: string | null = 'anthropic';
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ status: 'active', ...row, agentKind: 'cc' }));
      mocks.getSessionProvider.mockImplementation(() => storedProvider);
      mocks.setSessionProvider.mockImplementation((_sessionId: string, providerId: string | null) => {
        storedProvider = providerId;
      });
      const queue = createQueueHarness({ busy: false });
      const { runner, maker, notifier } = createRunnerHarness(h.session, queue.deps, {
        acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection: requested }),
        bootstrapSession: createScheduledSessionBootstrap(async options => {
          row = { ...row, agentDeviceId: 'next-member', providerId: 'member-source' };
          options.agentDeviceId = 'next-member';
          options.providerId = 'member-source';
          Object.assign(h.session, { model: automation.model, agentDeviceId: 'next-member' });
          storedProvider = 'member-source';
          return { session: h.session };
        }),
      });
      vi.mocked(maker.isSessionAlive).mockReturnValue(false);
      const result = runner.fire(boundSchedule(), createFireContext()).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      h.emit({ type: 'done', data: {}, source: 'claude-code' });
      const outcome = await result;
      expect(outcome).toMatchObject({ sessionId: SESSION_ID });
      expect(latestNotifiedRun(notifier).status).toBe('success');
      expect(storedProvider).toBe('member-source');
    });
  });

  it.each(['same route', 'changed saved provider', 'changed replacement model', 'SSH replacement'] as const)(
    'dispatches the queued Codex turn after a relink only on its selected route: %s', async (scenario) => {
      const selection = { agentKind: 'codex' as const, model: 'selected-model',
        providerId: 'selected-source', effort: null, fastMode: false };
      const original = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(original.session, selection);
      mocks.getSessionProvider.mockReturnValue(selection.providerId);
      const queue = createQueueHarness({ busy: false });
      const { runner, maker, replaceLiveSession } = createRunnerHarness(original.session, queue.deps, {
        metaModel: selection.model,
        acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection }),
      });
      const result = runner.fire(heartbeatSchedule({ ...selection, effort: undefined, modelAgentKind: 'codex' }),
        createFireContext()).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      const request = enqueueLast(queue);
      vi.mocked(maker.getSession).mockReturnValue(undefined);
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', ...selection,
        providerId: scenario === 'changed saved provider' ? 'other-source' : selection.providerId });
      if (scenario === 'changed saved provider') {
        await queue.accept();
        expect(String(await result)).toContain('provider');
        return;
      }
      await request.onPreparing?.();
      const replacement = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(replacement.session, selection, {
        model: scenario === 'changed replacement model' ? 'other-model' : selection.model,
        remoteHostId: scenario === 'SSH replacement' ? 'other-host' : null,
      });
      replaceLiveSession(replacement.session);
      vi.mocked(maker.getSession).mockReturnValue(replacement.session);
      const accept = request.onAccepted({ permissionMode: 'ask', planMode: false });
      if (scenario !== 'same route') {
        await expect(accept).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
        expect(String(await result)).toContain(scenario === 'SSH replacement' ? '(device)' : '(model)');
        return;
      }
      await accept;
      replacement.emit({ type: 'done', data: {}, source: 'codex' });
      expect(await result).toMatchObject({ sessionId: SESSION_ID });
      expect(queue.enqueueCalls).toHaveLength(1);
    },
  );

  it.each([
    { agentKind: 'pi' as const, boundary: 'preparing', nextDevice: 'shared:other' },
    { agentKind: 'codex' as const, boundary: 'preparing', nextDevice: null },
    { agentKind: 'pi' as const, boundary: 'accepted', nextDevice: null },
    { agentKind: 'codex' as const, boundary: 'accepted', nextDevice: 'shared:other' },
  ])('rejects a changed Agent location at queue dispatch: %j', async ({ agentKind, boundary, nextDevice }) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const selection = { agentKind, agentDeviceId: 'shared:selected', model: 'shared-model',
      providerId: 'selected', effort: null, fastMode: false };
    Object.assign(h.session, selection);
    mocks.getSessionProvider.mockReturnValue('selected');
    const queue = createQueueHarness({ busy: false });
    const { runner, replaceLiveSession } = createRunnerHarness(h.session, queue.deps, {
      metaModel: selection.model,
      acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection }),
    });
    const result = runner.fire(heartbeatSchedule({ agentKind, modelAgentKind: agentKind,
      modelAgentDeviceId: selection.agentDeviceId, model: selection.model, providerId: selection.providerId }),
    createFireContext()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const request = enqueueLast(queue);
    if (boundary === 'accepted') await request.onPreparing?.();
    const changed = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(changed.session, selection, { agentDeviceId: nextDevice,
      setFastMode: vi.fn(async () => {}), setEffort: vi.fn(async () => {}) });
    replaceLiveSession(changed.session);
    if (boundary === 'accepted') {
      await expect(request.onAccepted({ permissionMode: 'ask', planMode: false }))
        .rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    } else await queue.accept();
    changed.emit({ type: 'done', data: {}, source: agentKind });
    expect(await result).toBeInstanceOf(Error);
    expect(String(await result)).toContain('Scheduled model route changed');
    expect(changed.setModel).not.toHaveBeenCalled();
    if (boundary === 'accepted') expect(changed.session.abort).not.toHaveBeenCalled();
  });

  it.each(['harness-changed', 'effort-failed', 'fast-failed'] as const)(
    'blocks queued dispatch if the resolved selection cannot be honored (%s)',
    async (failure) => {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const setFastMode = vi.fn(async () => {});
      Object.assign(h.session, { agentKind: 'codex', model: 'shared-model', setFastMode });
      mocks.getSessionProvider.mockReturnValue('selected');
      const queue = createQueueHarness({ busy: false });
      const { runner } = createRunnerHarness(h.session, queue.deps, {
        metaModel: 'shared-model',
        metaEffort: 'high',
        acquirePendingAgentSwitch: async () => ({
          release: vi.fn(),
          selection: {
            agentKind: 'codex',
            model: 'shared-model',
            providerId: 'selected',
            effort: 'high',
            fastMode: false,
          },
        }),
      });
      const fire = runner.fire(
        heartbeatSchedule({
          agentKind: 'codex',
          modelAgentKind: 'codex',
          model: 'shared-model',
          effort: 'ultra',
          fastMode: true,
        }),
        createFireContext(),
      );
      const result = fire.catch((error: unknown) => error);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      if (failure === 'harness-changed') Object.assign(h.session, { agentKind: 'pi' });
      if (failure === 'effort-failed') h.setEffort.mockRejectedValue(new Error('unavailable'));
      if (failure === 'fast-failed') setFastMode.mockRejectedValue(new Error('unavailable'));
      await queue.accept();
      expect(await result).toBeInstanceOf(Error);
      expect(h.send).not.toHaveBeenCalled();
      expect(h.session.abort).not.toHaveBeenCalled();
    },
  );

  it.each(
    ['user', 'bot'].flatMap((source) =>
      [
        'permission',
        'plan',
        'switching',
        'plan-switching',
        'plan-durable-mismatch',
        'missing',
        'replaced',
      ].map((change) => ({ source: source as 'user' | 'bot', change })),
    ),
  )(
    'defers queued $source acceptance after $change changes and runs with a fresh snapshot',
    async ({ source, change }) => {
      const h = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const f = createRunnerHarness(h.session, queue.deps);
      const ctx = { ...createFireContext(), deferToCaller: true };
      const fire = f.runner.fire(heartbeatSchedule({ source, manual: true }), ctx);
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      const queuedPermissions = {
        permissionMode:
          change === 'permission' || change === 'replaced' ? 'bypassPermissions' : 'ask',
        planMode: false,
      };
      const currentPlan = change === 'plan';
      mocks.getSessionFsSnapshot.mockResolvedValue(
        change === 'missing' ? null : { permissionMode: 'ask', planModeEnabled: currentPlan },
      );
      if (change === 'switching') Object.assign(h.session, { stablePermissionModeState: null });
      if (change === 'plan-switching') Object.assign(h.session, { stablePlanModeState: null });
      if (change === 'plan-durable-mismatch')
        Object.assign(h.session, { stablePlanModeState: { enabled: true, generation: 1 } });
      let acceptedSession = h;
      if (change === 'replaced') {
        acceptedSession = createSessionHarness(async () => ({ accepted: true }));
        f.replaceLiveSession(acceptedSession.session);
      }
      await queue.accept(queuedPermissions);
      expect(await fire).toMatchObject({ deferred: true });
      expect(acceptedSession.session.abort).not.toHaveBeenCalled();
      expect(ctx.onTurnActive).not.toHaveBeenCalled();
      expect(f.notifier.notify).not.toHaveBeenCalled();
      expect(acceptedSession.listenerCount()).toBe(0);

      Object.assign(acceptedSession.session, {
        stablePermissionModeState: { mode: 'ask', generation: 1 },
        stablePlanModeState: { enabled: currentPlan, generation: 1 },
      });
      mocks.getSessionFsSnapshot.mockResolvedValue({
        permissionMode: 'ask',
        planModeEnabled: currentPlan,
      });
      const retry = f.runner.fire(heartbeatSchedule({ source, manual: true }), {
        ...createFireContext(),
        deferToCaller: true,
      });
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(2));
      await queue.accept({ permissionMode: 'ask', planMode: currentPlan });
      acceptedSession.emit({
        type: 'done',
        data: {},
        turnOrigin: SCHEDULER_TURN_ORIGIN,
      } as AgentEvent);
      expect(await retry).not.toMatchObject({ deferred: true });
    },
  );

  it('defers a queued routine when its live session disappears before acceptance', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, maker, notifier } = createRunnerHarness(h.session, queue.deps);
    const ctx = { ...createFireContext(), deferToCaller: true };
    const fire = runner.fire(heartbeatSchedule({ source: 'bot', manual: true }), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    vi.mocked(maker.getSession).mockReturnValue(undefined);
    await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    expect(await fire).toMatchObject({ deferred: true });
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(h.listenerCount()).toBe(0);
  });

  it('cancels an edited routine revision at queued acceptance without aborting the session', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const f = createRunnerHarness(h.session, queue.deps);
    let valid = true;
    const ctx = { ...createFireContext(), deferToCaller: true, canDispatch: () => valid };
    const fire = f.runner.fire(heartbeatSchedule({ source: 'bot', manual: true }), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    valid = false;
    await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    expect(await fire).toMatchObject({ deferred: true });
    expect(h.session.abort).not.toHaveBeenCalled();
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(f.notifier.notify).not.toHaveBeenCalled();
  });

  it.each(['user', 'bot'] as const)(
    '%s enqueues without direct send and preserves routine plan mode',
    async (source) => {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule({ source }), createFireContext());

      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      const req = queue.enqueueCalls[0]!;
      expect(req.sessionId).toBe(SESSION_ID);
      expect(req.text).toContain('PR #971 heartbeat prompt');
      expect(req.text).toContain('[Scheduled run context]');
      expect(req.text).toContain('Unattended: nobody is watching this run. Do not call blocking ask_user_question / request_user_input');
      expect(req.text).toContain('request_user_input_async or ask_user_question_async');
      expect(req.text).toContain(
        '\nschedule: 「PR #971 心跳」(schedule_id: schedule-hb)\nfiredAtEpochMs: 1700000000100',
      );
      expect(req.text).toContain('firedAtUtc: 2023-11-14T22:13:20.100Z');
      expect(req.text).toContain('firedAtInScheduleTimezone: 2023-11-15T06:13:20[Asia/Hong_Kong]');
      expect(req.text).toContain('[Silent scheduled run]');
      expect(req.text.includes('briefly state what you checked and what you found')).toBe(source === 'user');
      expect(req.text.includes('NO_REPLY would appear in chat')).toBe(source === 'user');
      expect(req.inheritTargetPlanMode).toBe(true);
      expect(req.persistedContent).toContain('PR #971 heartbeat prompt');
      expect(req.persistedContent).toBe(
        source === 'bot'
          ? '[UI_ACTION_TRIGGER]PR #971 heartbeat prompt'
          : 'PR #971 heartbeat prompt',
      );
      expect(req.origin).toEqual({
        kind: 'scheduler',
        scheduleId: 'schedule-hb',
        scheduleName: 'PR #971 心跳',
        runId: 'run-q1',
      });
      expect(harness.send).not.toHaveBeenCalled();
      expect(mocks.createMessage).not.toHaveBeenCalled();
      expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
      expect(isUnattendedTurn(SESSION_ID)).toBe(false);

      await queue.accept();
      expect(harness.setVendorOptions).toHaveBeenCalledWith({
        [SCHEDULER_RUN_ID_VENDOR_OPTION]: 'run-q1',
      });
      await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
      expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(true);
      expect(isUnattendedTurn(SESSION_ID)).toBe(true);
      harness.emit({
        type: 'text',
        data: { text: 'heartbeat summary', isFinal: true },
        source: 'claude-code',
      });
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });

      const result = await firePromise;
      expect(result.sessionId).toBe(SESSION_ID);
      expect(result.resultText).toBe('heartbeat summary');
      expect(harness.listenerCount()).toBe(0);
      expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
      expect(isUnattendedTurn(SESSION_ID)).toBe(false);
      expect(harness.setVendorOptions).toHaveBeenLastCalledWith({
        [SCHEDULER_RUN_ID_VENDOR_OPTION]: undefined,
      });
      expect(harness.vendorOptions[SCHEDULER_RUN_ID_VENDOR_OPTION]).toBeUndefined();
      expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });
    },
  );

  it('reports a plan review it had to decline in the run result', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    noteUnattendedPlanReviewDeclined(SESSION_ID);
    harness.emit({
      type: 'text',
      data: { text: 'plan: do the thing', isFinal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });

    const result = await fire;
    expect(result.resultText).toContain('plan: do the thing');
    expect(result.resultText).toContain('[plan review declined]');
  });

  it('unsilences a silent scheduled run when a non-blocking async question is opened', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    let silenced = true;
    const notifyRun = vi.fn((runId: string) => {
      if (runId !== 'run-q1') return false;
      silenced = false;
      return true;
    });
    runner.attachScheduler({
      isRunSilenced: () => silenced,
      notifyRun,
    } as unknown as Scheduler);

    const fire = runner.fire(heartbeatSchedule({ silentWhenIdle: true }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    expect(isUnattendedTurn(SESSION_ID)).toBe(true);

    noteUnattendedAsyncQuestionOpened(SESSION_ID);
    noteUnattendedAsyncQuestionOpened(SESSION_ID);
    expect(notifyRun).toHaveBeenCalledTimes(1);
    expect(notifyRun).toHaveBeenCalledWith('run-q1');

    harness.emit({
      type: 'text',
      data: { text: 'Need your decision on wardrobe scope.', isFinal: true },
      source: 'codex',
    });
    harness.emit({ type: 'done', data: {}, source: 'codex' });

    const result = await fire;
    expect(result.resultText).toBe('Need your decision on wardrobe scope.');
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });
  });

  it('releases the unattended mark when the turn ends, not when the run finishing notifying', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    let releaseNotify!: () => void;
    const notifyGate = new Promise<void>((resolve) => { releaseNotify = resolve; });
    notifier.notify.mockImplementation(async () => { await notifyGate; });

    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    expect(isUnattendedTurn(SESSION_ID)).toBe(true);

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await vi.waitFor(() => expect(isUnattendedTurn(SESSION_ID)).toBe(false));
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(true);

    releaseNotify();
    await fire;
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
    expect(isUnattendedTurn(SESSION_ID)).toBe(false);
  });

  it.each(
    ['result', 'finalText'].flatMap((field) =>
      ['none', 'partial', 'matching'].map((stream) => ({ field, stream })),
    ),
  )('preserves queued $field after $stream text', async ({ field, stream }) => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    if (stream !== 'none')
      harness.emit({
        type: 'text',
        data: { text: stream === 'partial' ? 'Starting' : 'Final reply', isFinal: true },
        source: 'claude-code',
      });
    harness.emit({ type: 'done', data: { [field]: 'Final reply' }, source: 'claude-code' });
    await fire;
    if (stream === 'matching') {
      expect(mocks.createMessage).not.toHaveBeenCalled();
      return;
    }
    expect(mocks.createMessage).toHaveBeenCalledExactlyOnceWith(
      SESSION_ID,
      expect.objectContaining({
        role: 'assistant',
        content: 'Final reply',
        clientId: 'schedule-result:run-q1',
      }),
      expect.anything(),
    );
  });

  it('ignores events from a user turn or a different scheduler run', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    harness.emit({
      type: 'text',
      data: { text: 'manual compact output', isFinal: true },
      source: 'claude-code',
      turnOrigin: { kind: 'user' },
    });
    harness.emit({
      type: 'done',
      data: {},
      source: 'claude-code',
      turnOrigin: { kind: 'user' },
    });
    harness.emit({
      type: 'done',
      data: {},
      source: 'claude-code',
      turnOrigin: {
        kind: 'scheduler',
        scheduleId: 'schedule-hb',
        scheduleName: 'PR #971 心跳',
        runId: 'other-run',
      },
    });
    harness.emit({
      type: 'text',
      data: { text: 'originless standalone output', isFinal: true },
      source: 'claude-code',
      turnOrigin: undefined,
    });
    harness.emit({
      type: 'done',
      data: {},
      source: 'claude-code',
      turnOrigin: undefined,
    });
    await Promise.resolve();
    expect(harness.listenerCount()).toBe(1);

    harness.emit({
      type: 'text',
      data: { text: 'owned result', isFinal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });

    await expect(firePromise).resolves.toMatchObject({ resultText: 'owned result' });
  });

  it('keeps the same run open when ordinary auto-resume claims a capacity interruption', async () => {
    let autoResumePending = true;
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => autoResumePending });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    harness.emit({
      type: 'error',
      data: { message: 'Selected model is at capacity.', isTerminal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await Promise.resolve();
    expect(harness.listenerCount()).toBe(1);
    expect(harness.vendorOptions[SCHEDULER_RUN_ID_VENDOR_OPTION]).toBe('run-q1');

    autoResumePending = false;
    harness.emit({
      type: 'text',
      data: { text: 'continued result', isFinal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });

    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'continued result',
    });
    expect(harness.vendorOptions[SCHEDULER_RUN_ID_VENDOR_OPTION]).toBeUndefined();
  });

  it.each(['next turn', 'replacement session'] as const)(
    'finishes a fast scheduled fallback on the %s when the failed turn emits no paired done',
    async scenario => {
      vi.useFakeTimers();
      try {
        let pending = true;
        const original = createSessionHarness(async () => ({ accepted: true }));
        Object.assign(original.session, { agentKind: 'pi', model: 'retired-model' });
        const queue = createQueueHarness({ busy: true, autoResumePending: () => pending });
        const { runner, notifier, replaceLiveSession } = createRunnerHarness(original.session, queue.deps, {
          metaModel: original.session.model,
        });
        const fire = runner.fire(heartbeatSchedule({ agentKind: 'pi' }), createFireContext());
        await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
        await queue.accept();
        original.emit({
          type: 'error',
          data: { message: '410 Gone', isTerminal: true },
          source: 'pi',
          sessionTurnGeneration: 1,
        });
        await vi.advanceTimersByTimeAsync(120);
        const resumed = scenario === 'next turn' ? original : createSessionHarness(async () => ({ accepted: true }));
        Object.assign(resumed.session, { agentKind: 'pi', model: 'fallback-model' });
        if (resumed !== original) replaceLiveSession(resumed.session);
        pending = false;
        const sessionTurnGeneration = resumed === original ? 2 : 1;
        resumed.emit({ type: 'text', source: 'pi', sessionTurnGeneration, data: { text: 'recovered', isFinal: true } });
        resumed.emit({ type: 'done', source: 'pi', sessionTurnGeneration, data: { status: 'success' } });

        expect(resumed.listenerCount()).toBe(0);
        await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID, resultText: 'recovered' });
        expect(latestNotifiedRun(notifier).status).toBe('success');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([1, undefined])('discards the paired done of generation %s even after dispatch resumes', async generation => {
    let pending = true;
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => pending });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    harness.emit({
      type: 'error',
      data: { message: 'capacity', isTerminal: true },
      sessionTurnGeneration: 1,
    });
    await Promise.resolve();
    pending = false;
    harness.emit({ type: 'done', data: { result: 'interrupted' }, sessionTurnGeneration: generation });
    expect(harness.listenerCount()).toBe(1);
    harness.emit({ type: 'done', data: { result: 'resumed' }, sessionTurnGeneration: 2 });
    await expect(fire).resolves.toMatchObject({ resultText: 'resumed' });
  });

  it('waits for the replacement session when shared reconnect recovery claims the scheduled run', async () => {
    let recoveryPending = true;
    const original = createSessionHarness(async () => ({ accepted: true }));
    const replacement = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, sharedReconnectPending: () => recoveryPending });
    const { runner, replaceLiveSession } = createRunnerHarness(original.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();

    original.emit({ type: 'error', source: 'claude-code', data: { message: 'stopped open', isTerminal: true } });
    original.emit({ type: 'done', source: 'claude-code', data: { status: 'failed' } });
    await Promise.resolve();
    expect(original.listenerCount()).toBe(1);
    original.emitStatus('closed');
    expect(original.listenerCount()).toBe(0);
    replaceLiveSession(replacement.session);
    expect(original.listenerCount()).toBe(0);
    expect(replacement.listenerCount()).toBe(1);

    recoveryPending = false;
    replacement.emit({ type: 'text', source: 'claude-code', data: { text: 'recovered scheduled result', isFinal: true } });
    replacement.emit({ type: 'done', source: 'claude-code', data: {} });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID, resultText: 'recovered scheduled result' });
    expect(replacement.listenerCount()).toBe(0);
  });

  it.each([
    { outcome: 'switch', target: 'bound-busy' },
    { outcome: 'switch', target: 'bound-idle' },
    { outcome: 'switch', target: 'fresh' },
    ...(['exhausted', 'unknown-reset', 'cancelled', 'consecutive-budget', 'episode-budget'] as const)
      .map(outcome => ({ outcome, target: 'bound-busy' as const })),
  ] as const)(
    'tries the selected provider group before scheduled quota waiting: $outcome ($target)', async ({ outcome, target }) => {
    const budgetLimit = outcome === 'consecutive-budget'
      ? 5
      : outcome === 'episode-budget'
        ? INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS
        : 0;
    const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug: vi.fn(), warn: vi.fn() } });
    const pending = new Map<string, { retryClientId?: string }>();
    let releaseGroup!: () => void;
    const groupGate = new Promise<void>(resolve => { releaseGroup = resolve; });
    const onTurnError = vi.fn(async (id: string, signals: InterruptedTurnErrorSignals, token: number, hooks?: ProviderGroupTurnErrorHooks) => {
      await groupGate;
      if (outcome === 'exhausted' || outcome === 'unknown-reset') {
        if (hooks?.fallback) hooks.fallback(token + 1);
        else await handler.fallback(id, signals, token + 1);
      }
      else if (outcome === 'switch' || budgetLimit) pending.get(id)!.retryClientId = 'replacement-input';
    });
    const waitForReset = vi.fn(async () => outcome !== 'unknown-reset');
    const finish = vi.fn(() => { pending.clear(); queue.failAutoResume('usage limit'); });
    const handler = createUsageLimitedTurnErrorHarness({
      pendingSchedulerAutoResumeRunBySession: pending,
      schedulerFailureDetail: (message: string) => message,
      schedulerAutoResumeFailureListeners: new Map([['run', [{ quotaWait: { start: () => queue.startQuotaWait() } }]]]),
      schedulerAutoResumeRunKey: () => 'run',
      inputCoordinator: {
        scheduledQuotaOrigin: () => undefined,
        getProviderGroupSwitchHoldId: () => null,
        isDirectAcpLeadUsageLimitRecovery: () => false,
      },
      providerGroupService: { onTurnError },
      interruptedTurnAutoResumeGuard: guard,
      usageLimitAutoResume: { onTurnError: waitForReset },
      finishSchedulerUsageLimitWait: finish,
      log: createLogger(),
    });
    const session = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: target === 'bound-busy', autoResumePending: () => pending.has(SESSION_ID) });
    const { runner, maker } = createRunnerHarness(session.session, queue.deps);
    const context = createFireContext();
    if (target === 'fresh') vi.mocked(maker.isSessionAlive).mockReturnValue(false);
    const fire = runner.fire(target === 'fresh'
      ? heartbeatSchedule({ targetSessionId: undefined, workingDir: '/work', model: 'claude-opus-4-6', providerId: 'anthropic' })
      : heartbeatSchedule(), context);
    const settled = fire.then(result => result.resultText, () => 'failed');
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    expect(maker.createSession).toHaveBeenCalledTimes(target === 'bound-busy' ? 0 : 1);
    const signals = { codexErrorInfo: 'usageLimitExceeded', message: 'usage limit' };
    const item: AgentInputQueuedMessage = {
      clientId: 'scheduled', text: 'original work', persistedContent: 'original work', model: 'gpt-6.2-astra',
      effort: '', permissionMode: 'ask', workingDir: process.cwd(),
      chatMessage: { clientId: 'scheduled', role: 'user', content: 'original work', createdAt: '2026-11-01T00:00:00.000Z' },
      createOpts: { agentKind: 'codex', model: 'gpt-6.2-astra', workingDir: process.cwd() }, origin: SCHEDULER_TURN_ORIGIN,
    };
    handler(SESSION_ID, signals, item, 1);
    session.emit({ type: 'error', source: 'codex', data: { message: 'usage limit', isTerminal: true } });
    session.emit({ type: 'done', source: 'codex', data: { status: 'failed' } });
    const groupStarted = onTurnError.mock.calls.length;
    const resetStarted = waitForReset.mock.calls.length;
    const waiting = session.listenerCount();
    if (outcome === 'cancelled') { context.abortController.abort(); pending.clear(); }
    releaseGroup();
    await vi.waitFor(() => expect(onTurnError.mock.settledResults[0]?.type).toBe('fulfilled'));
    if (budgetLimit) {
      for (let attempt = 2; attempt <= budgetLimit + 1; attempt += 1) {
        if (outcome === 'episode-budget') guard.noteProgress(SESSION_ID);
        handler(SESSION_ID, signals, item, attempt);
        await vi.waitFor(() => expect(onTurnError.mock.settledResults.at(-1)?.type).toBe('fulfilled'));
        session.emit({ type: 'error', source: 'codex', data: { message: 'usage limit', isTerminal: true } });
        session.emit({ type: 'done', source: 'codex', data: { status: 'failed' } });
      }
      expect(onTurnError).toHaveBeenCalledTimes(budgetLimit);
      expect(waitForReset).toHaveBeenCalledOnce();
      expect(session.listenerCount()).toBe(1);
      expect(queue.enqueueCalls).toHaveLength(1);
    }
    if (outcome === 'unknown-reset' || outcome === 'cancelled') {
      expect(await settled).toBe('failed');
      if (outcome === 'unknown-reset') expect(finish).toHaveBeenCalledWith(SESSION_ID, 2);
    } else {
      if (outcome === 'exhausted') expect(waitForReset).toHaveBeenCalledOnce();
      if (outcome === 'switch') expect(waitForReset).not.toHaveBeenCalled();
    }
    pending.clear();
    session.emit({ type: 'text', source: 'codex', data: { text: 'same-model result', isFinal: true } });
    session.emit({ type: 'done', source: 'codex', data: {} });
    if (outcome === 'switch' || outcome === 'exhausted' || budgetLimit) expect(await settled).toBe('same-model result');
    expect(groupStarted).toBe(1);
    expect(resetStarted).toBe(0);
    expect(waiting).toBe(1);
  });

  it.each(['late-group', 'same-token', 'abandoned', 'late-reset'] as const)(
    'fences a scheduled quota fallback to its original run: %s', async mode => {
    const gate = () => {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    };
    const oldGroup = gate();
    const newGroup = gate();
    const oldReset = gate();
    const pending = new Map<string, { runId: string; usageLimitToken: number; providerGroupPending: boolean; retryClientId?: string }>();
    const tokenB = mode === 'late-reset' ? 9 : mode === 'late-group' ? 2 : 1;
    const waitA = vi.fn();
    const waitB = vi.fn(() => queue.startQuotaWait());
    const waitForReset = vi.fn(async (_id: string, _signals: InterruptedTurnErrorSignals, token: number) => {
      if (token !== 9) return true;
      if (mode === 'late-reset') await oldReset.promise;
      return false;
    });
    const finish = vi.fn((id: string, token: number) => {
      if (pending.get(id)?.usageLimitToken !== token) return;
      pending.delete(id);
      queue.failAutoResume('old quota failure');
    });
    let groupCall = 0;
    const onTurnError = vi.fn(async (id: string, signals: InterruptedTurnErrorSignals, _token: number, hooks?: ProviderGroupTurnErrorHooks) => {
      const first = groupCall++ === 0;
      await (first ? oldGroup.promise : newGroup.promise);
      if (first && mode === 'abandoned') return;
      const token = first ? 9 : tokenB + 1;
      if (hooks?.fallback) hooks.fallback(token);
      else await handler.fallback(id, signals, token);
    });
    const handler = createUsageLimitedTurnErrorHarness({
      pendingSchedulerAutoResumeRunBySession: pending,
      schedulerFailureDetail: (message: string) => message,
      schedulerAutoResumeFailureListeners: new Map([
        ['old-run', [{ quotaWait: { start: waitA } }]],
        [SCHEDULER_TURN_ORIGIN.runId, [{ quotaWait: { start: waitB } }]],
      ]),
      schedulerAutoResumeRunKey: (_id: string, runId: string) => runId,
      inputCoordinator: {
        scheduledQuotaOrigin: () => undefined,
        getProviderGroupSwitchHoldId: () => null,
        isDirectAcpLeadUsageLimitRecovery: () => false,
      },
      providerGroupService: { onTurnError },
      interruptedTurnAutoResumeGuard: new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug: vi.fn(), warn: vi.fn() } }),
      usageLimitAutoResume: { onTurnError: waitForReset },
      finishSchedulerUsageLimitWait: finish,
      log: createLogger(),
    });
    const makeInput = (runId: string): AgentInputQueuedMessage => ({
      clientId: runId, text: 'work', persistedContent: 'work', model: 'gpt-6.2-astra', effort: '',
      permissionMode: 'ask', workingDir: process.cwd(),
      chatMessage: { clientId: runId, role: 'user', content: 'work', createdAt: '2026-11-01T00:00:00.000Z' },
      createOpts: { agentKind: 'codex', model: 'gpt-6.2-astra', workingDir: process.cwd() },
      origin: { ...SCHEDULER_TURN_ORIGIN, runId },
    });
    const session = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => pending.has(SESSION_ID) });
    const signals = { codexErrorInfo: 'usageLimitExceeded', message: 'usage limit' };
    handler(SESSION_ID, signals, makeInput('old-run'), 1);
    if (mode === 'late-reset') {
      oldGroup.release();
      await vi.waitFor(() => expect(waitForReset).toHaveBeenCalledOnce());
    }
    pending.delete(SESSION_ID);
    const { runner } = createRunnerHarness(session.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    const settled = fire.then(result => result.resultText, () => 'failed');
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    handler(SESSION_ID, signals, makeInput(SCHEDULER_TURN_ORIGIN.runId), tokenB);
    const current = pending.get(SESSION_ID);
    session.emit({ type: 'error', source: 'codex', data: { message: 'usage limit', isTerminal: true } });
    session.emit({ type: 'done', source: 'codex', data: { status: 'failed' } });
    oldGroup.release();
    oldReset.release();
    if (mode === 'late-reset') await waitForReset.mock.results[0]!.value;
    await onTurnError.mock.results[0]!.value;
    await Promise.resolve();
    await Promise.resolve();
    expect(pending.get(SESSION_ID)).toBe(current);
    expect(current?.usageLimitToken).toBe(tokenB);
    expect(waitA).toHaveBeenCalledTimes(mode === 'late-reset' ? 1 : 0);
    expect(waitB).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect(waitForReset).toHaveBeenCalledTimes(mode === 'late-reset' ? 1 : 0);
    expect(session.listenerCount()).toBe(1);
    newGroup.release();
    await onTurnError.mock.results[1]!.value;
    expect(waitB).toHaveBeenCalledOnce();
    expect(current?.usageLimitToken).toBe(tokenB + 1);
    pending.delete(SESSION_ID);
    session.emit({ type: 'text', source: 'codex', data: { text: 'new run result', isFinal: true } });
    session.emit({ type: 'done', source: 'codex', data: {} });
    expect(await settled).toBe('new run result');
    expect(queue.enqueueCalls).toHaveLength(1);
  });

  it.each(['local session', 'shared send without an offer'] as const)(
    'fails promptly when %s closes without claimed shared recovery', async () => {
      const session = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, sharedReconnectPending: () => false });
      const { runner } = createRunnerHarness(session.session, queue.deps);
      const fire = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      session.emitStatus('closed');
      await expect(fire).rejects.toThrow('session ended without a terminal event');
      expect(session.listenerCount()).toBe(0);
    },
  );

  it.each(['resume', 'cancel', 'no-slot'] as const)('settles a scheduled quota wait on %s', async (outcome) => {
    let pending = true;
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => pending });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = { ...createFireContext(), onQueueWaitStart: vi.fn(), endQueueWait: vi.fn(() => true) };
    const fire = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    ctx.onQueueWaitStart.mockClear();
    ctx.endQueueWait.mockClear();
    queue.startQuotaWait();
    queue.startQuotaWait();
    harness.emit({ type: 'error', source: 'claude-code', data: { message: 'weekly limit', sdkError: 'rate_limit' } });
    harness.emit({ type: 'done', source: 'claude-code', data: {} });
    await Promise.resolve();
    expect(ctx.onQueueWaitStart).toHaveBeenCalledOnce();
    expect(ctx.endQueueWait).not.toHaveBeenCalled();
    if (outcome === 'cancel') {
      pending = false;
      queue.failAutoResume();
      await expect(fire).rejects.toThrow('scheduled task auto-resume failed');
      expect(ctx.endQueueWait).toHaveBeenCalledExactlyOnceWith(false);
    } else if (outcome === 'no-slot') {
      ctx.endQueueWait.mockReturnValue(false);
      expect(queue.resumeQuotaWait()).toBe(false);
      expect(ctx.endQueueWait).toHaveBeenCalledExactlyOnceWith(true);
      ctx.endQueueWait.mockReturnValue(true);
      expect(queue.resumeQuotaWait()).toBe(true);
      pending = false;
      harness.emit({ type: 'text', source: 'claude-code', data: { text: 'continued', isFinal: true } });
      harness.emit({ type: 'done', source: 'claude-code', data: {} });
      await expect(fire).resolves.toMatchObject({ resultText: 'continued' });
      expect(ctx.endQueueWait.mock.calls).toEqual([[true], [true]]);
    } else {
      expect(queue.resumeQuotaWait()).toBe(true);
      pending = false;
      harness.emit({ type: 'text', source: 'claude-code', data: { text: 'continued', isFinal: true } });
      harness.emit({ type: 'done', source: 'claude-code', data: {} });
      await expect(fire).resolves.toMatchObject({ resultText: 'continued' });
      expect(ctx.endQueueWait).toHaveBeenCalledExactlyOnceWith(true);
    }
  });

  it("rebinds the same run to Maker's replacement Session while auto-resume still owns it", async () => {
    vi.useFakeTimers();
    try {
      let autoResumePending = true;
      const original = createSessionHarness(async () => ({ accepted: true }));
      const replacement = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, autoResumePending: () => autoResumePending });
      const { runner, notifier, replaceLiveSession, makerListenerCount } = createRunnerHarness(
        original.session,
        queue.deps,
      );

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      const settled = vi.fn();
      void firePromise.then(
        () => settled('resolved'),
        () => settled('rejected'),
      );
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await queue.accept();

      original.emit({
        type: 'error',
        data: { message: 'backend unreachable', isTerminal: true },
        source: 'claude-code',
      });
      await Promise.resolve();
      original.emitStatus('closed');
      await Promise.resolve();

      expect(settled).not.toHaveBeenCalled();
      expect(original.listenerCount()).toBe(0);
      expect(original.statusListenerCount()).toBe(0);
      expect(makerListenerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(251);
      replaceLiveSession(replacement.session);
      expect(replacement.listenerCount()).toBe(1);
      expect(replacement.statusListenerCount()).toBe(1);

      autoResumePending = false;
      replacement.emit({
        type: 'text',
        data: { text: 'recovered result', isFinal: true },
        source: 'claude-code',
      });
      replacement.emit({ type: 'done', data: {}, source: 'claude-code' });

      await expect(firePromise).resolves.toMatchObject({
        sessionId: SESSION_ID,
        resultText: 'recovered result',
      });
      expect(latestNotifiedRun(notifier).status).toBe('success');
      expect(replacement.listenerCount()).toBe(0);
      expect(replacement.statusListenerCount()).toBe(0);
      expect(makerListenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a recovered cross-engine route when a bound scheduled modelGroup switches engines before dispatch', async () => {
    const acpSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(acpSession.session, {
      agentKind: 'acp',
      model: 'claude-sonnet-5-5',
      agentDeviceId: 'mac-mini',
    });
    const claudeReplacement = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(claudeReplacement.session, {
      agentKind: 'claude-code',
      model: 'claude-sonnet-5-5',
      agentDeviceId: null,
    });
    const queue = createQueueHarness({ busy: false });
    const prepareModelPreferences = vi.fn(async () => {});
    const resolvedSelection = {
      agentKind: 'acp' as const,
      agentDeviceId: 'mac-mini',
      model: 'claude-sonnet-5-5',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      modelGroupId: 'src:sonnet',
      effort: null,
      fastMode: false as const,
    };
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'acp',
      providerId: resolvedSelection.providerId,
      model: resolvedSelection.model,
      agentDeviceId: 'mac-mini',
      permissionMode: 'ask',
      planModeEnabled: false,
    });
    mocks.getSessionProvider.mockReturnValue(resolvedSelection.providerId);
    const { runner, notifier, replaceLiveSession } = createRunnerHarness(acpSession.session, queue.deps, {
      metaModel: 'claude-sonnet-5-5',
      admitPluginEngine: vi.fn(async () => ({ model: 'claude-sonnet-5-5', effort: '' })),
      prepareModelPreferences,
      resolveBoundModelGroup: vi.fn(async () => ({
        kind: 'route' as const,
        route: {
          agentKind: 'acp' as const,
          model: 'claude-sonnet-5-5',
          providerId: resolvedSelection.providerId,
          agentDeviceId: 'mac-mini',
        },
      })),
      acquirePendingAgentSwitch: vi.fn(async (_id, _signal, selection) => ({
        release: vi.fn(),
        selection: selection ?? resolvedSelection,
      })),
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ modelGroup: 'src:sonnet' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

    await queue.enqueueCalls[0].onPreparing?.();
    expect(prepareModelPreferences).toHaveBeenCalledWith(SESSION_ID, true, 'src:sonnet');

    replaceLiveSession(claudeReplacement.session);
    mocks.getSessionProvider.mockReturnValue('anthropic');
    await queue.enqueueCalls[0].onAccepted({
      permissionMode: 'ask',
      planMode: false,
      recovered: true,
    });

    claudeReplacement.emit({
      type: 'text',
      data: { text: 'switched to anthropic', isFinal: true },
      source: 'claude-code',
    });
    claudeReplacement.emit({ type: 'done', data: {}, source: 'claude-code' });

    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'switched to anthropic',
    });
    expect(latestNotifiedRun(notifier).status).toBe('success');
  });

  it('still fails when the Session closes without an auto-resume claim', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => false });
    const { runner, makerListenerCount } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    harness.emitStatus('closed');

    await expect(firePromise).rejects.toThrow(
      'scheduler session ended without a terminal event (closed)',
    );
    expect(harness.listenerCount()).toBe(0);
    expect(harness.statusListenerCount()).toBe(0);
    expect(makerListenerCount()).toBe(0);
  });

  it('lets the existing auto-resume failure signal settle a run after its Session closed', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => true });
    const { runner, makerListenerCount } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    harness.emit({
      type: 'error',
      data: { message: 'backend unreachable', isTerminal: true },
      source: 'claude-code',
    });
    await Promise.resolve();
    harness.emitStatus('closed');
    queue.failAutoResume();

    await expect(firePromise).rejects.toThrow('scheduled task auto-resume failed');
    expect(harness.listenerCount()).toBe(0);
    expect(harness.statusListenerCount()).toBe(0);
    expect(makerListenerCount()).toBe(0);
  });

  it('ignores a delayed done while the same run still owns the auto-resume claim', async () => {
    vi.useFakeTimers();
    try {
      let autoResumePending = true;
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, autoResumePending: () => autoResumePending });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await queue.accept();
      harness.emit({
        type: 'error',
        data: { message: 'Selected model is at capacity.', isTerminal: true },
        source: 'claude-code',
      });
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(251);
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });
      expect(harness.listenerCount()).toBe(1);

      autoResumePending = false;
      harness.emit({
        type: 'done',
        data: {},
        source: 'claude-code',
        turnOrigin: undefined,
      });
      expect(harness.listenerCount()).toBe(1);
      harness.emit({
        type: 'text',
        data: { text: 'delayed continuation result', isFinal: true },
        source: 'claude-code',
      });
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });

      await expect(firePromise).resolves.toMatchObject({
        sessionId: SESSION_ID,
        resultText: 'delayed continuation result',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('preserves Codex model access denial through queued dispatch (auto-resume=%s)', async pending => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => pending });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    harness.emit({ type: 'error', source: 'codex', data: {
      message: CODEX_MODEL_ACCESS_DENIED_MESSAGE, reason: 'model_unavailable', isTerminal: true, errorStatus: 403,
    } });
    await Promise.resolve();
    if (pending) queue.failAutoResume();
    await expect(fire).rejects.toThrow();
    const failed = latestNotifiedRun(notifier);
    expect(failed.errorMsg).toBe((pending ? 'scheduled task auto-resume failed: ' : '') +
      CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)');
    expect(scheduleFailureMessageKey({ ...failed, runId: failed.id })).toBe('modelAccessDenied');
    const finishedAt = failed.finishedAt!;
    const nextTurn = { activeTurnStartedAt: finishedAt + 20, lastTurnEndedAt: finishedAt + 30 };
    expect(isScheduleFailureSupersededBySession(failed, { ...nextTurn, hasErrorTail: true })).toBe(false);
    expect(isScheduleFailureSupersededBySession(failed, { ...nextTurn, hasErrorTail: false })).toBe(true);
  });

  it.each([false, true])('retains provider failure details with auto-resume pending=%s', async (pending) => {
    const detail = 'API Error: Request rejected (429) · [1308][已达到 5 小时的使用上限。您的限额将在 2026-11-06 18:54:03 重置。]';
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => pending });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    harness.emit({ type: 'error', source: 'claude-code', data: { message: detail, isTerminal: true } });
    await Promise.resolve();
    if (pending) queue.failAutoResume();

    const expected = pending ? `scheduled task auto-resume failed: ${detail}` : detail;
    await expect(fire).rejects.toThrow(expected);
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: expected });
    expect(harness.listenerCount()).toBe(0);
  });

  it.each([false, true])('retains the latest owned error across Session replacement (new error=%s)', async (newError) => {
    const original = createSessionHarness(async () => ({ accepted: true }));
    const replacement = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => true });
    const { runner, notifier, replaceLiveSession } = createRunnerHarness(original.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    original.emit({ type: 'error', source: 'claude-code', data: { message: 'original 429', isTerminal: true } });
    await Promise.resolve();
    original.emitStatus('closed');
    replaceLiveSession(replacement.session);
    if (newError) {
      replacement.emit({ type: 'error', source: 'claude-code', data: { message: 'retry overloaded 503', isTerminal: true } });
      await Promise.resolve();
    }
    original.emit({ type: 'error', source: 'claude-code', data: { message: 'stale instance', isTerminal: true } });
    for (const turnOrigin of [undefined, { kind: 'user' } as const, { ...SCHEDULER_TURN_ORIGIN, runId: 'other-run' }]) {
      replacement.emit({ type: 'error', source: 'claude-code', turnOrigin, data: { message: 'unrelated error', isTerminal: true } });
    }
    queue.failAutoResume();
    const expected = `scheduled task auto-resume failed: ${newError ? 'retry overloaded 503' : 'original 429'}`;
    await expect(fire).rejects.toThrow(expected);
    expect(latestNotifiedRun(notifier).errorMsg).toBe(expected);
    expect(replacement.listenerCount()).toBe(0);
  });

  it('does not reuse a previous run error when recovery fails before any owned error', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const first = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    harness.emit({ type: 'error', source: 'claude-code', data: { message: 'previous run 429', isTerminal: true } });
    await Promise.resolve();
    queue.failAutoResume();
    await expect(first).rejects.toThrow('scheduled task auto-resume failed');

    const second = runner.fire(heartbeatSchedule(), { ...createFireContext(), runId: 'run-q2' });
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(2));
    await queue.accept();
    harness.emit({ type: 'error', source: 'claude-code', data: { message: 'previous run 429', isTerminal: true } });
    queue.failAutoResume();
    await expect(second).rejects.toThrow(/^scheduled task auto-resume failed$/);
    expect(latestNotifiedRun(notifier).errorMsg).toBe('scheduled task auto-resume failed');
  });

  it('fails the same run when a claimed auto-resume cannot be dispatched', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    harness.emit({
      type: 'error',
      data: { message: 'Selected model is at capacity.', isTerminal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await Promise.resolve();
    queue.failAutoResume();

    await expect(firePromise).rejects.toThrow('scheduled task auto-resume failed');
    expect(harness.listenerCount()).toBe(0);
  });

  it('cancels a claimed auto-resume when the schedule is paused or deleted', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    harness.emit({
      type: 'error',
      data: { message: 'Selected model is at capacity.', isTerminal: true },
      source: 'claude-code',
    });
    await Promise.resolve();

    ctx.abortController.abort();

    await expect(firePromise).rejects.toThrow(/abort/i);
    expect(queue.cancelAutoResumeCalls).toEqual([{ sessionId: SESSION_ID, runId: 'run-q1' }]);
    expect(harness.listenerCount()).toBe(0);
  });

  it('cancels recovery and aborts the replacement after an idle coordinator dispatch', async () => {
    const original = createSessionHarness(async () => ({ accepted: true }));
    const replacement = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({
      busy: false,
      acceptBeforeEnqueueResolves: true,
      autoResumePending: () => true,
    });
    const { runner, replaceLiveSession } = createRunnerHarness(original.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(original.listenerCount()).toBe(1));
    expect(queue.enqueueCalls).toHaveLength(1);
    expect(original.send).not.toHaveBeenCalled();
    original.emit({
      type: 'error',
      data: { message: 'backend unreachable', isTerminal: true },
      source: 'claude-code',
    });
    await Promise.resolve();
    original.emitStatus('closed');
    replaceLiveSession(replacement.session);
    replacement.cancelPendingSend.mockReturnValue(false);
    expect(replacement.listenerCount()).toBe(1);

    ctx.abortController.abort();

    await expect(firePromise).rejects.toThrow(/aborted/i);
    expect(queue.cancelAutoResumeCalls).toEqual([{ sessionId: SESSION_ID, runId: 'run-q1' }]);
    expect(
      (replacement.session as unknown as { abort: ReturnType<typeof vi.fn> }).abort,
    ).toHaveBeenCalledTimes(1);
    expect(
      (original.session as unknown as { abort: ReturnType<typeof vi.fn> }).abort,
    ).not.toHaveBeenCalled();
    expect(replacement.listenerCount()).toBe(0);
  });

  it('does not let the previous auto-resume claim hide a deterministic error from the resumed turn', async () => {
    let autoResumePending = true;
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, autoResumePending: () => autoResumePending });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    harness.emit({
      type: 'error',
      data: { message: 'Selected model is at capacity.', isTerminal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await Promise.resolve();
    expect(harness.listenerCount()).toBe(1);

    autoResumePending = false;
    harness.emit({
      type: 'error',
      data: { message: 'authentication failed', isTerminal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });

    await expect(firePromise).rejects.toThrow('authentication failed');
    expect(harness.listenerCount()).toBe(0);
  });

  it.each([['Desktop', 'schedule'], ['Host', 'schedule'], ['Desktop', 'session'], ['Host', 'session']] as const)(
    '%s prepares the selected Pi provider and model after queued Codex preparation (%s group)', async (entry, binding) => {
    const codex = createSessionHarness(async () => ({ accepted: true }));
    const pi = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(codex.session, { agentKind: 'codex', model: 'first' });
    Object.assign(pi.session, { agentKind: 'pi', model: 'second' });
    const queue = createQueueHarness({ busy: true });
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(async () => ({ kind: 'pass' }));
    const opts = {
      metaModel: 'first', checkModelRoute, prepareModelPreferences: entry === 'Desktop' ? vi.fn(async () => {}) : undefined,
      modelGroupStart: { prepare: async () => null, canRoute: async () => true, exists: async () => true },
    };
    const { runner, replaceLiveSession } = createRunnerHarness(codex.session, queue.deps, opts);
    mocks.getSessionProvider.mockReturnValue('primary-provider');
    const fire = runner.fire(heartbeatSchedule(binding === 'schedule'
      ? { modelGroup: 'daily', modelAgentKind: 'codex', model: 'saved-default' }
      : { model: undefined, modelAgentKind: undefined, providerId: undefined, effort: undefined, fastMode: false }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const request = queue.enqueueCalls[0]!;
    expect(request.explicitModelRoute).toBe(false);
    await request.onPreparing?.();
    replaceLiveSession(pi.session);
    opts.metaModel = 'second';
    mocks.getSessionProvider.mockReturnValue('backup-provider');
    await request.onPreparing?.('model-switched');
    await request.onAccepted({ permissionMode: 'ask', planMode: false });
    if (opts.prepareModelPreferences) expect(opts.prepareModelPreferences).toHaveBeenCalledTimes(2);
    expect(checkModelRoute).toHaveBeenCalledWith('pi', 'second', 'backup-provider');
    pi.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it.each(['accepted', 'rejected'] as const)('settles the recovered scheduler queue head when Pi is %s', async outcome => {
    const wiring = createSchedulerDispatchRecoveryHarness();
    const pi = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(pi.session, { agentKind: 'pi', model: 'backup' });
    const queue = createQueueHarness({ busy: true, autoResumePending: () => wiring.isSchedulerAutoResumePending(SESSION_ID, 'run-q1') });
    const { runner, notifier } = createRunnerHarness(pi.session, queue.deps, { metaModel: 'backup' });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'pi', model: 'backup' }), createFireContext());
    void fire.catch(() => {});
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const req = queue.enqueueCalls[0]!;
    const item: AgentInputQueuedMessage = {
      clientId: 'client-1', text: 'work', persistedContent: 'work', model: 'backup', effort: '',
      permissionMode: 'ask', workingDir: '/repo', origin: SCHEDULER_TURN_ORIGIN,
      chatMessage: { clientId: 'client-1', role: 'user', content: 'work', createdAt: new Date().toISOString() },
      createOpts: { agentKind: 'pi', model: 'backup', workingDir: '/repo' },
    };
    wiring.beginSchedulerAutoResume(SESSION_ID, 'run-q1', 2);
    wiring.onSchedulerQueueHeadRetryClaim(SESSION_ID, item.clientId, 'run-q1', 2);
    if (outcome === 'rejected') {
      req.onPersistedFailure?.('Backup model refused startup', false);
      await expect(fire).rejects.toThrow('Backup model refused startup');
      expect(pi.listenerCount()).toBe(0);
      return;
    }
    await queue.accept();
    await wiring.onDispatchedUserTurn(SESSION_ID, item, Date.now(), 1);
    await wiring.onDispatchedUserTurn(SESSION_ID, { ...item, clientId: 'other' }, Date.now(), 2);
    expect(wiring.isSchedulerAutoResumePending(SESSION_ID, 'run-q1')).toBe(true);
    await wiring.onDispatchedUserTurn(SESSION_ID, item, Date.now(), 2);
    expect(wiring.isSchedulerAutoResumePending(SESSION_ID, 'run-q1')).toBe(false);
    pi.emit({ type: 'done', source: 'pi', data: { status: 'success' } });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });
  });

  it.each(['queue-head', 'active-turn'] as const)('settles fast done before %s retry send returns', async kind => {
    const wiring = createSchedulerDispatchRecoveryHarness();
    const queue = createQueueHarness({ busy: true });
    queue.deps.isAutoResumePending = wiring.isSchedulerAutoResumePending;
    const retryTurn = { sessionInstanceId: 'backup-pi', turnGeneration: 4 };
    const clientId = kind === 'queue-head' ? 'client-1' : 'continuation-1';
    const send = async (): Promise<{ accepted: true }> => {
      wiring.bindSchedulerRetryDispatch(SESSION_ID, 'run-q1', 2, clientId, kind === 'active-turn', retryTurn);
      pi.emit({ type: 'done', source: 'pi', data: {}, sessionInstanceId: 'prior', sessionTurnGeneration: 4 });
      pi.emit({ type: 'done', source: 'pi', data: {}, sessionInstanceId: 'backup-pi', sessionTurnGeneration: 3 });
      expect(pi.listenerCount()).toBe(1);
      pi.emit({ type: 'error', source: 'pi', data: { message: 'previous attempt', isTerminal: true },
        sessionInstanceId: 'backup-pi', sessionTurnGeneration: 3 });
      pi.emit({ type: 'done', source: 'pi', data: {}, sessionInstanceId: 'backup-pi', sessionTurnGeneration: 4 });
      expect(pi.listenerCount()).toBe(0);
      return { accepted: true } as const;
    };
    const pi = createSessionHarness(send);
    Object.assign(pi.session, { instanceId: 'backup-pi', agentKind: 'pi' });
    const { runner, notifier } = createRunnerHarness(pi.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    wiring.beginSchedulerAutoResume(SESSION_ID, 'run-q1', 2);
    if (kind === 'queue-head') wiring.onSchedulerQueueHeadRetryClaim(SESSION_ID, clientId, 'run-q1', 2);
    await queue.accept();
    await send();
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });
  });

  it('reports a terminal error from the dispatched retry before send returns', async () => {
    const wiring = createSchedulerDispatchRecoveryHarness();
    const queue = createQueueHarness({ busy: true });
    queue.deps.isAutoResumePending = wiring.isSchedulerAutoResumePending;
    const pi = createSessionHarness(async () => ({ accepted: true }));
    const { runner } = createRunnerHarness(pi.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    wiring.beginSchedulerAutoResume(SESSION_ID, 'run-q1', 2);
    const turn = { sessionInstanceId: 'pi', turnGeneration: 4 };
    wiring.onSchedulerQueueHeadRetryClaim(SESSION_ID, 'original', 'run-q1', 2);
    expect(wiring.bindSchedulerRetryDispatch(SESSION_ID, 'run-q1', 1, 'original', false, turn)).toBeUndefined();
    expect(wiring.bindSchedulerRetryDispatch(SESSION_ID, 'run-q1', 2, 'other', false, turn)).toBeUndefined();
    const undo = wiring.bindSchedulerRetryDispatch(SESSION_ID, 'run-q1', 2, 'original', false, turn);
    expect(wiring.isSchedulerAutoResumePending(SESSION_ID, 'run-q1', turn)).toBe(false);
    undo?.();
    expect(wiring.isSchedulerAutoResumePending(SESSION_ID, 'run-q1', turn)).toBe(true);
    wiring.bindSchedulerRetryDispatch(SESSION_ID, 'run-q1', 2, 'original', false, turn);
    pi.emit({ type: 'error', source: 'pi', data: { message: 'backup failed', isTerminal: true },
      sessionInstanceId: 'pi', sessionTurnGeneration: 4 });
    await expect(fire).rejects.toThrow('backup failed');
  });

  it('prepares a queued Pi that went cold using its persisted route before acceptance', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    (h.session as { agentKind: string }).agentKind = 'pi';
    (h.session as { model: string }).model = 'old-model';
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const queue = createQueueHarness({ busy: true });
    const transaction = vi.fn(async () => {
      (h.session as { model: string }).model = 'new-model';
      mocks.getSessionProvider.mockReturnValue('byom-b');
      return { status: 'applied' as const };
    });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'old-model', applyPiModelSelectionUnderLock: transaction,
    });
    const fire = runner.fire(heartbeatSchedule({
      agentKind: 'pi', model: 'new-model', providerId: 'byom-b',
    }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    expect(queue.enqueueCalls[0]?.explicitModelRoute).toBe(true);
    vi.mocked(maker.getSession).mockReturnValueOnce(undefined);
    await queue.accept();
    expect(transaction).toHaveBeenCalledWith(SESSION_ID, 'new-model', 'byom-b',
      { model: 'old-model', providerId: 'byom-a' },
      { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true, scheduledQueuePreparation: true,
        routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } });
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it.each([
    ['switch-failed', 'model switch failed'],
    ['superseded', 'the selection was superseded'],
    ['context-window-confirmation', 'the context window change requires confirmation'],
  ] as const)('keeps the queued Pi preparation diagnostic for %s and rejects dispatch', async (reason, message) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'pi', model: 'old-model' });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const queue = createQueueHarness({ busy: true });
    const model = 'alias.gsk_' + 'X'.repeat(52);
    const providerId = 'alias.xai-' + 'X'.repeat(80);
    const transaction = vi.fn(async () => {
      if (reason === 'switch-failed') throw new Error('Upstream abort: https://example.invalid/?token=fixture-secret');
      throw new ScheduledModelSelectionApplyError({ model, providerId }, reason);
    });
    const { runner, logger } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'old-model', applyPiModelSelectionUnderLock: transaction,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'pi', model, providerId }), createFireContext())
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    const diagnostic = `Scheduled model selection could not be applied (model: [redacted], source: [redacted]; reason: ${message})`;
    const error = await fire;
    expect(error).toBeInstanceOf(ScheduledModelSelectionApplyError);
    expect(error).toHaveProperty('message', diagnostic);
    expect(error).not.toHaveProperty('cause');
    expect(transaction).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(`[runner] ${diagnostic}`, { scheduleId: 'schedule-hb', runId: 'run-q1' });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('fixture-secret');
  });

  it.each([
    ['Pi', 'profile hold', new (class extends ScheduledFireDeferredError {})('profile held')],
    ['Pi', 'owner scope changed', new ScheduledOwnerChangedError()],
    ['Pi', 'queue cancelled', new AcceptedCallbackDispatchCancelled('queue cancelled')],
    ['Pi', 'abort', new DOMException('aborted', 'AbortError')],
    ['Codex', 'profile hold', new ScheduledFireDeferredError('profile held')],
    ['Codex', 'owner scope changed', new ScheduledOwnerChangedError()],
    ['Codex', 'abort', new DOMException('aborted', 'AbortError')],
  ] as const)('preserves %s queued routing control error for %s', async (engine, _reason, controlError) => {
    const agentKind = engine === 'Pi' ? 'pi' : 'codex';
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind, model: 'old-model' });
    h.setModel.mockRejectedValue(controlError);
    mocks.getSessionProvider.mockReturnValue('openai');
    const queue = createQueueHarness({ busy: true });
    const transaction = vi.fn(async () => { throw controlError; });
    const { runner, logger } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'old-model', applyPiModelSelectionUnderLock: transaction,
    });
    const outcome = runner.fire(heartbeatSchedule({
      agentKind, model: 'new-model', providerId: 'openai',
    }), createFireContext()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    expect(await outcome).toBe(controlError);
    expect(agentKind === 'pi' ? transaction : h.setModel).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('Scheduled model selection could not be applied');
  });

  it('cancels queued acceptance when the final route check requests deferral', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'pi', model: 'bound-model' });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const queue = createQueueHarness({ busy: true });
    const deferred = new ScheduledFireDeferredError();
    let prepared = false;
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'bound-model',
      checkModelRoute: async () => {
        if (prepared) throw deferred;
        return { kind: 'pass' };
      },
      applyPiModelSelectionUnderLock: async () => {
        prepared = true;
        return { status: 'applied' };
      },
    });
    const outcome = runner.fire(heartbeatSchedule({ agentKind: 'pi' }), createFireContext())
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    try {
      await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    } finally {
      h.emit({ type: 'done', data: {}, source: 'pi' });
    }
    expect(await outcome).toBe(deferred);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('允许 provider-thread relink 期间暂时没有 live session 的排队心跳继续派发', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.6-sol' });
    const queue = createQueueHarness({ busy: true });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'gpt-5.6-sol',
    });
    const fire = runner.fire(heartbeatSchedule({
      agentKind: 'codex', model: 'gpt-5.6-sol', providerId: 'openai-0b90b56c',
    }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));

    vi.mocked(maker.getSession).mockReturnValueOnce(undefined);
    await queue.accept();
    h.emit({ type: 'done', data: {}, source: 'codex' });

    const result = await fire;
    expect(result).toMatchObject({ sessionId: SESSION_ID });
    expect(result.deferred).not.toBe(true);
  });

  it('排队 Pi 跨 proxy 身份时在发送前热切到目标来源', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'byom-a',
    });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    (harness.session as { agentKind: string }).agentKind = 'pi';
    (harness.session as { model: string }).model = 'gpt-5.6-sol';
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'gpt-5.6-sol',
      metaFastMode: true,
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'pi',
        model: 'gpt-5.6-sol',
        providerId: 'byom-b',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('gpt-5.6-sol', { providerId: 'byom-b' });
    expect(mocks.setSessionProvider).toHaveBeenCalledWith(SESSION_ID, 'byom-b');
    harness.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('排队 Pi 同身份时即使模型不变也同步原生 provider-model，并在派发前写 Fast', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'byom-a',
    });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    (harness.session as { agentKind: string }).agentKind = 'pi';
    (harness.session as { model: string }).model = 'gpt-5.6-sol';
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'gpt-5.6-sol',
      metaFastMode: true,
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'pi',
        model: 'gpt-5.6-sol',
        providerId: 'byom-a',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('gpt-5.6-sol', { providerId: 'byom-a' });
    expect(mocks.setSessionProvider).toHaveBeenCalledWith(SESSION_ID, 'byom-a');
    expect(mocks.setSessionFastMode).toHaveBeenCalledWith(SESSION_ID, true);
    harness.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('排队 Pi 同身份的原生路由同步失败时在 vendor dispatch 前 fail-closed', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'byom-a',
    });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    (harness.session as { agentKind: string }).agentKind = 'pi';
    (harness.session as { model: string }).model = 'gpt-5.6-sol';
    harness.setModel.mockRejectedValue(new Error('set_model rejected'));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'gpt-5.6-sol',
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'pi',
        model: 'gpt-5.6-sol',
        providerId: 'byom-a',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    await expect(firePromise).rejects.toThrow(
      'Scheduled model selection could not be applied (model: gpt-5.6-sol, source: byom-a; reason: model switch failed)',
    );
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
    expect(mocks.setSessionProvider).not.toHaveBeenCalled();
  });

  it('排队 Codex 的 thread/store 身份错配时在 vendor dispatch 前 fail-closed', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'deepseek',
    });
    mocks.getSessionProvider.mockReturnValue('deepseek');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.defineProperties(harness.session, {
      agentKind: { value: 'codex' },
      model: { value: 'deepseek/deepseek-v4-pro', writable: true },
      codexProxyActive: { value: true },
      codexThreadModelProviderId: { value: 'cindy_openai' },
    });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'deepseek/deepseek-v4-pro',
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        model: 'deepseek/deepseek-v4-pro',
        providerId: 'deepseek',
      }),
      createFireContext(),
    );
    const fireRejected = expect(firePromise).rejects.toThrow(
      'queued heartbeat Codex thread provider identity does not match the current session route',
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    await fireRejected;
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.setModel).not.toHaveBeenCalled();
    expect(harness.setEffort).not.toHaveBeenCalled();
    expect(mocks.setSessionProvider).not.toHaveBeenCalled();
  });

  it.each(['low', null] as const)('keeps the preferred settings intact when resuming a cold Codex fallback with effort %s', async effort => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    Object.assign(h.session, { agentKind: 'codex', model: 'runtime-model' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'codex', providerId: 'xd' });
    mocks.getSessionProvider.mockReturnValue('xd');
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'saved-model', metaEffort: 'xhigh', metaFastMode: true,
      availableModels: [{ id: 'runtime-model', efforts: ['low', 'medium'] }],
    });
    vi.mocked(maker.isSessionAlive).mockReturnValue(false);
    acceptSessionRuntimeMutation({
      sessionId: SESSION_ID, source: 'fallback', deferred: false,
      profile: { agentKind: 'codex', providerId: 'xd', model: 'runtime-model', effort, fastMode: false },
    });
    try {
      const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
      h.emit({ type: 'done', data: {}, source: 'codex', turnOrigin: enqueueLast(queue).origin });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
        model: 'runtime-model', providerId: 'xd', effort: effort ?? undefined, fastMode: false,
      }));
      expect(h.setEffort).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalled();
      for (const [, , patch] of mocks.backfillSessionMeta.mock.calls) {
        expect(patch.model).toBeUndefined();
        expect(patch.effort).toBeUndefined();
        expect(patch.fastMode).toBeUndefined();
      }
    } finally {
      clearSessionRuntimeControlState(SESSION_ID);
    }
  });

  it.each([true, false])('follows the active Codex fallback across heartbeats without restoring the saved model (busy=%s)', async busy => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy });
    const requiresModelSwitchRebuild = vi.fn(async (model: string) => model !== 'runtime-model');
    Object.assign(h.session, { agentKind: 'codex', model: 'runtime-model', requiresModelSwitchRebuild });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'codex', providerId: 'xd' });
    mocks.getSessionProvider.mockReturnValue('xd');
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(async () => ({ kind: 'pass' }));
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'saved-model', checkModelRoute, prepareModelPreferences: vi.fn(async () => undefined),
    });
    acceptSessionRuntimeMutation({
      sessionId: SESSION_ID, source: 'fallback', deferred: false,
      profile: { agentKind: 'codex', providerId: 'xd', model: 'runtime-model', effort: null, fastMode: false },
    });
    try {
      for (const [index, runId] of ['first', 'second'].entries()) {
        const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), { ...createFireContext(), runId });
        const outcome = fire.catch((error: unknown) => error);
        await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(index + 1));
        await queue.accept();
        await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
        h.emit({ type: 'done', data: {}, source: 'codex', turnOrigin: enqueueLast(queue).origin });
        await expect(outcome).resolves.toMatchObject({ sessionId: SESSION_ID });
      }
      expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('runtime-model', { providerId: 'xd' });
      expect(checkModelRoute).not.toHaveBeenCalledWith('codex', 'saved-model', 'xd');
      expect(h.setModel).not.toHaveBeenCalled();
      expect(maker.closeSession).not.toHaveBeenCalled();
      expect(await maker.getSessionMeta(SESSION_ID)).toMatchObject({ model: 'saved-model' });
    } finally {
      clearSessionRuntimeControlState(SESSION_ID);
    }
  });

  it.each([
    { model: 'scheduled-model', providerId: 'xd', agentDeviceId: null, expected: 'scheduled-model' },
    { model: undefined, providerId: 'other', agentDeviceId: null, expected: 'saved-model' },
    { model: undefined, providerId: 'xd', agentDeviceId: 'other-device', expected: 'saved-model' },
  ])('keeps the queued route fence for a nonmatching fallback or explicit model %o', async scenario => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const requiresModelSwitchRebuild = vi.fn(async () => true);
    Object.assign(h.session, { agentKind: 'codex', model: 'runtime-model', requiresModelSwitchRebuild });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'codex', providerId: 'xd' });
    mocks.getSessionProvider.mockReturnValue('xd');
    const { runner } = createRunnerHarness(h.session, queue.deps, { metaModel: 'saved-model' });
    acceptSessionRuntimeMutation({
      sessionId: SESSION_ID, source: 'fallback', deferred: false,
      profile: {
        agentKind: 'codex', providerId: scenario.providerId, agentDeviceId: scenario.agentDeviceId,
        model: 'runtime-model', effort: null, fastMode: false,
      },
    });
    try {
      const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex', model: scenario.model }), createFireContext());
      const rejected = expect(fire).rejects.toThrow('queued heartbeat model switch requires rebuilding');
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      await rejected;
      expect(requiresModelSwitchRebuild).toHaveBeenCalledWith(scenario.expected, { providerId: 'xd' });
      expect(h.setModel).not.toHaveBeenCalled();
    } finally {
      clearSessionRuntimeControlState(SESSION_ID);
    }
  });

  it('排队 Codex 需要重建 context Host 时在 vendor dispatch 前 fail-closed', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'mygpt',
    });
    mocks.getSessionProvider.mockReturnValue('mygpt');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async () => true);
    Object.assign(harness.session as unknown as Record<string, unknown>, {
      agentKind: 'codex',
      model: 'gpt-5.6-sol',
      requiresModelSwitchRebuild,
    });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'gpt-5.6-sol',
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
        providerId: 'mygpt',
      }),
      createFireContext(),
    );
    const fireRejected = expect(firePromise).rejects.toThrow(
      'queued heartbeat model switch requires rebuilding the session before dispatch',
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    await fireRejected;
    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('gpt-5.6-sol', {
      providerId: 'mygpt',
    });
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.setModel).not.toHaveBeenCalled();
    expect(harness.setEffort).not.toHaveBeenCalled();
    expect(mocks.setSessionProvider).not.toHaveBeenCalled();
  });

  it('排队 Codex 的 context Host 身份在 preflight 后变化时仍 fail-closed', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'mygpt',
    });
    mocks.getSessionProvider.mockReturnValue('mygpt');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async () => false);
    const rebuildError = Object.assign(
      new Error('Codex model switch requires rebuilding the current session handle'),
      { code: 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD' },
    );
    Object.assign(harness.session as unknown as Record<string, unknown>, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      requiresModelSwitchRebuild,
    });
    harness.setModel.mockRejectedValue(rebuildError);
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'gpt-5.4',
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
        providerId: 'mygpt',
      }),
      createFireContext(),
    );
    const fireRejected = expect(firePromise).rejects.toThrow(
      'queued heartbeat model switch requires rebuilding the session before dispatch',
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    await fireRejected;
    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('gpt-5.6-sol', {
      providerId: 'mygpt',
    });
    expect(harness.setModel).toHaveBeenCalledWith('gpt-5.6-sol');
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.setEffort).not.toHaveBeenCalled();
    expect(mocks.setSessionProvider).not.toHaveBeenCalled();
  });

  it('指定模型时先恢复排队快照，重启后的假忙不再空转顺延', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const setFastMode = vi.fn(async () => {});
    Object.assign(h.session, { agentKind: 'codex', model: 'shared-model', setFastMode });
    mocks.getSessionProvider.mockReturnValue('selected');
    let restored = false;
    const queue = createQueueHarness({ busy: true });
    queue.deps.isSessionBusy = () => !restored;
    queue.deps.ensureQueueRestored = vi.fn(async () => {
      restored = true;
      return true;
    });
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'shared-model',
      acquirePendingAgentSwitch: async () => ({
        release: vi.fn(),
        selection: {
          agentKind: 'codex',
          model: 'shared-model',
          providerId: 'selected',
          effort: 'high',
          fastMode: false,
        },
      }),
    });

    const fire = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'shared-model',
      }),
      createFireContext(),
    );

    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(queue.deps.ensureQueueRestored).toHaveBeenCalledWith(SESSION_ID);
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('排队快照恢复失败时顺延，不把未恢复误记成会话正忙后空转', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    queue.deps.ensureQueueRestored = vi.fn(async () => false);
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new Error('should not switch before restore');
      },
    });

    const result = await runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'shared-model',
      }),
      createFireContext(),
    );

    expect(result).toMatchObject({ sessionId: SESSION_ID, deferred: true });
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(queue.deps.ensureQueueRestored).toHaveBeenCalledWith(SESSION_ID);
  });

  it('恢复后会话仍在跑时，指定模型的心跳继续顺延且不入队', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    queue.deps.ensureQueueRestored = vi.fn(async () => true);
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new Error('should not switch while the session is still busy');
      },
    });

    const result = await runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'shared-model',
      }),
      createFireContext(),
    );

    expect(result).toMatchObject({ sessionId: SESSION_ID, deferred: true });
    expect(queue.enqueueCalls).toHaveLength(0);
  });

  it('一次性触发撞上忙碌会话:保留本轮进排队窗口,空闲后按本轮模型恰好投递一次', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    const queue = createQueueHarness({ busy: true });
    const acquirePendingAgentSwitch = vi.fn(async () => {
      throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
    });
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch,
      availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: null }],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'high',
      }),
      createFireContext(),
    );

    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    expect(acquirePendingAgentSwitch).toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();

    await queue.accept();
    expect(h.setModel).toHaveBeenCalledWith('gpt-6.2-astra');
    expect(h.setEffort).toHaveBeenCalledWith('high');
    expect(mocks.setSessionProvider).toHaveBeenCalledWith(SESSION_ID, 'openai');

    h.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(queue.enqueueCalls).toHaveLength(1);
  });

  it('一次性触发一直忙到排队窗口上限:记未派发(可补跑),不迟发', async () => {
    vi.useFakeTimers();
    try {
      const h = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
      const queue = createQueueHarness({ busy: true });
      const { runner } = createRunnerHarness(h.session, queue.deps, {
        acquirePendingAgentSwitch: async () => {
          throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
        },
        availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: null }],
      });

      const firePromise = runner.fire(
        heartbeatSchedule({
          recurring: false,
          agentKind: 'codex',
          modelAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
        }),
        createFireContext(),
      );
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );

      await expect(firePromise).resolves.toMatchObject({
        sessionId: SESSION_ID,
        skipped: true,
        resultText: expect.stringContaining('[QUEUE_WAIT_TIMEOUT]'),
      });
      await queue.accept();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.setModel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('跨引擎的显式选择排队路径应用不了:维持原语义(可见失败,不排队)', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
    });

    await expect(runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
      }),
      createFireContext(),
    )).rejects.toThrow(/SESSION_RUNNING/);

    expect(queue.enqueueCalls).toHaveLength(0);
    expect(notifier.notify).toHaveBeenCalled();
  });

  it('一次性排队派发:本轮没配 Fast 也要把会话的 Fast 关掉(标准速度)', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const setFastMode = vi.fn(async () => {});
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4', setFastMode });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: null }],
    });
    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    expect(setFastMode).toHaveBeenCalledWith(false);
    h.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('一次性排队派发:本轮的 Fast 应用失败就不发出去,也不回填 Fast', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const setFastMode = vi.fn(async () => {
      throw new Error('native unavailable');
    });
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4', setFastMode });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: null }],
    });
    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    await expect(firePromise).rejects.toThrow(/Fast selection could not be applied/);
    expect(
      mocks.backfillSessionMeta.mock.calls.some(
        call => (call[2] as { fastMode?: unknown } | undefined)?.fastMode !== undefined,
      ),
    ).toBe(false);
  });

  it('一次性排队派发:等待期间会话迁到别的电脑就不发出去', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    const queue = createQueueHarness({ busy: true });
    const { runner, replaceLiveSession } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: null }],
    });
    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    const moved = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(moved.session, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      agentDeviceId: 'shared:other',
      setFastMode: vi.fn(async () => {}),
    });
    replaceLiveSession(moved.session);
    await queue.accept();
    await expect(firePromise).rejects.toThrow(/Scheduled model route changed/);
    expect(moved.setModel).not.toHaveBeenCalled();
  });

  it.each(['gpt-6.2-astra', 'meta/llama-4-405b', 'qwen2.5:7b', 'xd/codex/gpt-5.6-sol'])('一次性排队派发:本轮的模型应用失败就不发出去 (%s)', async (model) => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    h.setModel.mockRejectedValue(new Error('Upstream abort: https://example.invalid/?token=fixture-secret'));
    mocks.getSessionProvider.mockReturnValue('openai');
    const queue = createQueueHarness({ busy: true });
    const { runner, logger } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      availableModels: [{ id: model, efforts: ['high'], defaultEffort: null }],
    });
    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model,
        providerId: 'openai',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    const diagnostic = `Scheduled model selection could not be applied (model: ${model}, source: openai; reason: model switch failed)`;
    await expect(firePromise).rejects.toThrow(diagnostic);
    expect(h.send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(`[runner] ${diagnostic}`, {
      scheduleId: 'schedule-hb', runId: 'run-q1',
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('fixture-secret');
  });

  it('一次性触发:租约被拒后会话空闲下来时重新取租约,按本轮解析出的路由直发', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    const queue = createQueueHarness({ busy: true });
    let busy = true;
    queue.deps.isSessionBusy = () => busy;
    const selection = {
      agentKind: 'codex' as const,
      model: 'gpt-6.2-astra',
      providerId: null,
      effort: 'high' as const,
      fastMode: true,
    };
    const acquirePendingAgentSwitch = vi.fn(async () => {
      if (busy) {
        busy = false;
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      }
      Object.assign(h.session, { model: selection.model });
      return { release: vi.fn(), selection };
    });
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch,
      metaModel: selection.model,
      availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: 'high' }],
    });
    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        effort: 'high',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2));
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'codex', model: 'gpt-6.2-astra', fastMode: true }),
    );
    await queue.accept();
    h.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('busy 心跳跨 dynamic identity 时不入旧 thread 队列，而是顺延到安全重建点', async () => {
    const [routeA, routeB] = queuedImageGenerationRoutes;
    setCodexAppliedCustomProviderRoutes(queuedImageGenerationRoutes);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: routeA!.providerId,
    });
    mocks.getSessionProvider.mockReturnValue(routeA!.providerId);
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.defineProperties(harness.session, {
      agentKind: { value: 'codex' },
      model: { value: 'shared-model', writable: true },
      codexProxyActive: { value: true },
      codexThreadModelProviderId: { value: routeA!.modelProviderId },
    });
    const queue = createQueueHarness({ busy: true });
    const { runner, maker } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'shared-model',
    });

    const result = await runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        model: 'shared-model',
        providerId: routeB!.providerId,
      }),
      createFireContext(),
    );

    expect(result).toMatchObject({ sessionId: SESSION_ID, deferred: true });
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(maker.closeSession).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('排队期间目标变为另一个 dynamic Provider 时在 vendor dispatch 前 fail-closed', async () => {
    const [routeA, routeB] = queuedImageGenerationRoutes;
    setCodexAppliedCustomProviderRoutes(queuedImageGenerationRoutes);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: routeA!.providerId,
    });
    mocks.getSessionProvider.mockReturnValue(routeA!.providerId);
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.defineProperties(harness.session, {
      agentKind: { value: 'codex' },
      model: { value: 'shared-model', writable: true },
      codexProxyActive: { value: true },
      codexThreadModelProviderId: { value: routeA!.modelProviderId },
    });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'shared-model',
    });
    const schedule = heartbeatSchedule({
      agentKind: 'codex',
      model: 'shared-model',
      providerId: routeA!.providerId,
    });

    const firePromise = runner.fire(schedule, createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    schedule.providerId = routeB!.providerId;
    const rejected = expect(firePromise).rejects.toThrow(
      'queued heartbeat Codex thread provider identity does not match the target session route',
    );
    await queue.accept();

    await rejected;
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.setModel).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('仅登记在按范围代理的自定义图片供应商在排队心跳与空闲心跳下均不误报身份不一致', async () => {
    const routeA = queuedImageGenerationRoutes[0]!;
    const release = registerCodexScopedCustomProviderRoutes('scoped-proxy:hb', queuedImageGenerationRoutes);
    try {
      setCodexAppliedCustomProviderRoutes([]);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        userSendAt: null,
        providerId: routeA.providerId,
      });
      mocks.getSessionProvider.mockReturnValue(routeA.providerId);

      const busyHarness = createSessionHarness(async () => ({ accepted: true }));
      Object.defineProperties(busyHarness.session, {
        agentKind: { value: 'codex' },
        model: { value: 'shared-model', writable: true },
        codexProxyActive: { value: true },
        codexThreadModelProviderId: { value: routeA.modelProviderId },
      });
      const busyQueue = createQueueHarness({ busy: true });
      const { runner: busyRunner, maker: busyMaker } = createRunnerHarness(busyHarness.session, busyQueue.deps, {
        metaModel: 'shared-model',
      });

      const busyFire = busyRunner.fire(
        heartbeatSchedule({
          agentKind: 'codex',
          model: 'shared-model',
          providerId: routeA.providerId,
        }),
        createFireContext(),
      );
      await vi.waitFor(() => expect(busyQueue.enqueueCalls).toHaveLength(1));
      await busyQueue.accept();
      await vi.waitFor(() => expect(busyHarness.listenerCount()).toBe(1));
      busyHarness.emit({ type: 'done', data: {}, source: 'codex' });

      await expect(busyFire).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(busyMaker.closeSession).not.toHaveBeenCalled();

      const idleHarness = createSessionHarness(async () => ({ accepted: true }));
      Object.defineProperties(idleHarness.session, {
        agentKind: { value: 'codex' },
        model: { value: 'shared-model', writable: true },
        codexProxyActive: { value: true },
        codexThreadModelProviderId: { value: routeA.modelProviderId },
      });
      const idleQueue = createQueueHarness({ busy: false });
      const { runner: idleRunner, maker: idleMaker } = createRunnerHarness(idleHarness.session, idleQueue.deps, {
        metaModel: 'shared-model',
      });
      (idleMaker as unknown as { listActiveSessions: () => unknown[] }).listActiveSessions = vi.fn(() => [
        idleHarness.session,
      ]);

      const idleFire = idleRunner.fire(
        heartbeatSchedule({
          agentKind: 'codex',
          model: 'shared-model',
          providerId: routeA.providerId,
        }),
        createFireContext(),
      );
      await vi.waitFor(() => expect(idleQueue.enqueueCalls).toHaveLength(1));
      await idleQueue.accept();
      await vi.waitFor(() => expect(idleHarness.listenerCount()).toBe(1));
      idleHarness.emit({ type: 'done', data: {}, source: 'codex' });

      await expect(idleFire).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(idleMaker.closeSession).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it.each(['valid', 'revoked', 'changed-group', 'independent-source'] as const)(
    'dispatches a mixed-pool heartbeat exactly once only on a valid reservation (%s)', async mode => {
      vi.useFakeTimers();
      const model = 'gpt-6';
      const providerId = 'openai';
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', userSendAt: null, providerId });
      mocks.getSessionProvider.mockReturnValue(providerId);
      const h = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(h.session, { agentKind: 'codex', model, codexProxyActive: true,
        codexThreadModelProviderId: 'cindy_gateway' });
      let valid = true;
      const unbind = bindPoolExecutionRoute(SESSION_ID, {
        providerId, connectionId: 'openai-api',
        assertCurrent: () => { if (!valid) throw new Error('pool reservation unavailable'); },
        captureTurnRejection: () => undefined,
      });
      let busy = true;
      const preparation = new Map<string, SchedulerQueuedPreparation>();
      const discarded = new Map<string, SchedulerQueuedPromptObserver>();
      const accepted = createQueuedAcceptedCallbacks();
      const coordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async (id, _text, _opts, sendOpts) => {
          const clientId = sendOpts.persistUserMessage!.clientId;
          try {
            await runSchedulerQueuedPreparation(clientId, preparation, () => discarded.delete(clientId));
            await sendOpts.persistUserMessage!.onPersisted?.();
            await h.send({ type: 'user', content: 'scheduled heartbeat' });
            const result = { kind: 'session-dispatch', source: 'test', dispatched: true } as const;
            await accepted.settle(id, sendOpts, result);
            return result;
          } catch (error) { await accepted.rollback(id, clientId); throw error; }
        },
        onAcceptedQueuedMessage: async (id, item) => { await accepted.run(id, item); },
        onDiscardedQueuedMessage: (_id, item) => { accepted.discard(item.clientId); discarded.get(item.clientId)?.onDiscarded(); },
        onPersistedSendRejected: (id, error, item, recovering) => bridge.onPersistedSendRejected(id, error, item, recovering),
        steerToAgent: async () => {}, abortSession: async () => {},
        isTurnRunning: () => busy, hasPendingInteraction: () => false,
        getAgentKind: () => 'codex', getSdkSessionId: async () => 'sdk-1', emitProjection: () => {},
      });
      const bridge = createSchedulerQueueBridge({
        coordinator, isSessionBusy: () => busy, getSessionMeta: async () => ({ id: SESSION_ID }),
        getSessionRowSnapshot: mocks.getSessionRowSnapshot, createId: () => 'mixed-pool-heartbeat',
        preparations: preparation, discardWatchers: discarded, discardAcceptedCallback: accepted.discard,
        enqueue: async req => {
          const createOpts = { agentKind: 'codex' as const, model, workingDir: '.',
            permissionMode: 'ask' as const, planMode: false, userPrompt: '',
            makerMemoryEnabled: true, displayReasoning: 'summarized' as const };
          accepted.register(req.clientId, () => req.onAccepted(createOpts), req.onAcceptedRollback);
          coordinator.enqueue(req.targetSessionId, {
            clientId: req.clientId, text: req.message, persistedContent: req.persistedContent,
            origin: req.origin, createOpts, model, workingDir: '.', effort: '', permissionMode: 'ask',
            chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent, createdAt: new Date().toISOString() },
          });
        },
      });
      const { runner, maker } = createRunnerHarness(h.session, bridge, { metaModel: model });
      const ctx = createFireContext();
      const schedule = heartbeatSchedule({ agentKind: 'codex', model, providerId });
      const fire = runner.fire(schedule, ctx);
      const settled = fire.then(result => ({ result, error: undefined }), error => ({ result: undefined, error }));
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(bridge.hasQueuedPrompt(SESSION_ID, schedule.id)).toBe(true);
        expect(h.send).not.toHaveBeenCalled();
        if (mode === 'revoked') valid = false;
        if (mode === 'changed-group') mocks.getSessionProvider.mockReturnValue('another-pool');
        if (mode === 'independent-source') schedule.providerId = 'xd';
        busy = false;
        coordinator.wakeSession(SESSION_ID, 'busy-turn-finished');
        await vi.advanceTimersByTimeAsync(0);
        if (mode === 'valid') {
          expect(h.send).toHaveBeenCalledOnce();
          h.emit({ type: 'done', data: {}, source: 'codex' });
          expect((await settled).result).toMatchObject({ sessionId: SESSION_ID });
        } else {
          expect(h.send).not.toHaveBeenCalled();
          expect((await settled).error).toBeInstanceOf(Error);
        }
        expect(maker.closeSession).not.toHaveBeenCalled();
        expect(maker.createSession).not.toHaveBeenCalled();
      } finally {
        ctx.abortController.abort(); coordinator.clearSession(SESSION_ID); unbind();
        await vi.advanceTimersByTimeAsync(0); await settled; vi.useRealTimers();
      }
    },
  );

  it('排队 Cindy Codex 在独立 Subagent 不兼容时接受正确的本地压缩身份', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: 'xd',
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.defineProperties(harness.session, {
      agentKind: { value: 'codex' },
      model: { value: 'codex/gpt-5.6-sol', writable: true },
      codexProxyActive: { value: true },
      codexThreadModelProviderId: { value: 'cindy_gateway' },
      codexCindyRemoteCompactionCompatible: { value: false },
    });
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'codex/gpt-5.6-sol',
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        agentKind: 'codex',
        model: 'codex/gpt-5.6-sol',
        providerId: 'xd',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    harness.emit({ type: 'done', data: {}, source: 'codex' });

    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('排队 Pi 每次派发都写 Fast=false，清掉复用会话的旧 bridge 状态', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    (harness.session as { agentKind: string }).agentKind = 'pi';
    (harness.session as { model: string }).model = 'gpt-5.6-sol';
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'gpt-5.6-sol',
      metaFastMode: false,
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ agentKind: 'pi', model: undefined, providerId: undefined }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(mocks.setSessionFastMode).toHaveBeenCalledWith(SESSION_ID, false);
    harness.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('正常排队项 accept 时 live session 已消失 → 在路由/Fast 同步前阻止 vendor dispatch', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner, maker } = createRunnerHarness(harness.session, queue.deps);
    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    const fireRejected = expect(firePromise).rejects.toThrow(
      'queued heartbeat live session unavailable before route sync and vendor dispatch',
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

    (maker.getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    await fireRejected;
    expect(harness.setModel).not.toHaveBeenCalled();
    expect(mocks.setSessionFastMode).not.toHaveBeenCalled();
  });

  it('defers (no duplicate enqueue) when the schedule already has a queued prompt', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, hasQueued: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const result = await runner.fire(heartbeatSchedule(), createFireContext());
    expect(result).toMatchObject({ deferred: true });
    expect(queue.enqueueCalls.length).toBe(0);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'manual busy dispatch defers only when the caller owns retries: %s',
    async (deferToCaller) => {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, hasQueued: true });
      const { runner } = createRunnerHarness(harness.session, queue.deps);
      const result = runner.fire(heartbeatSchedule({ manual: true, source: 'bot' }), {
        ...createFireContext(),
        deferToCaller,
      });
      if (deferToCaller) await expect(result).resolves.toMatchObject({ deferred: true });
      else await expect(result).rejects.toThrow('HEARTBEAT_ALREADY_QUEUED');
      expect(queue.enqueueCalls).toHaveLength(0);
      expect(harness.send).not.toHaveBeenCalled();
    },
  );

  it('settles the run as aborted-style failure when the queued prompt is discarded', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    queue.discard();

    await expect(firePromise).rejects.toThrow(/aborted/i);
    expect(harness.listenerCount()).toBe(0);
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
  });

  it('removes the queued prompt when ctx.signal aborts while waiting', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    ctx.abortController.abort();

    await expect(firePromise).rejects.toThrow(/aborted/i);
    expect(queue.removeCalls).toEqual([{ sessionId: SESSION_ID, clientId: 'client-1' }]);
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
  });

  it('defers when enqueuePrompt reports an authoritative duplicate (restored snapshot)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, enqueueDuplicate: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const result = await runner.fire(heartbeatSchedule(), createFireContext());
    expect(result).toMatchObject({ deferred: true });
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('unblocks the dispatch wait on abort even when remove cannot trigger onDiscarded', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    ctx.abortController.abort();

    await expect(firePromise).rejects.toThrow(/abort/i);
    expect(queue.removeCalls.length).toBe(1);
  });

  it('settles the run as interrupted when the queued prompt silently disappears from the coordinator', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      let tracked = true;
      const queue = createQueueHarness({ busy: true, tracked: () => tracked });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      const rejection = expect(firePromise).rejects.toMatchObject({
        constructor: ScheduleQueueInterruptedError,
        message: expect.stringMatching(/dropped before dispatch \(aborted/i),
      });
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

      tracked = false;
      await vi.advanceTimersByTimeAsync(61_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers when the crash-recovery snapshot has not been restored yet (retry result)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, enqueueRetry: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const result = await runner.fire(heartbeatSchedule(), createFireContext());
    expect(result).toMatchObject({ deferred: true });
    expect(queue.enqueueCalls.length).toBe(0);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('cancels the late accepted dispatch after schedule pause/delete without aborting the session', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
    const { runner, maker } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    ctx.abortController.abort();
    await expect(firePromise).rejects.toThrow(/abort/i);

    await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    expect((maker as unknown as { getSession: () => Session }).getSession).toBeDefined();
    expect(
      (harness.session as unknown as { abort: ReturnType<typeof vi.fn> }).abort,
    ).not.toHaveBeenCalled();
    expect(harness.listenerCount()).toBe(0);
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
  });

  it('applies schedule model override to the live session at dispatch-accept time', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-8' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    expect(harness.setModel).toHaveBeenCalledWith('claude-opus-4-8');
    expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
      expect.anything(),
      SESSION_ID,
      expect.objectContaining({ model: 'claude-opus-4-8' }),
      expect.anything(),
    );

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('leaves session routing untouched when the schedule has no explicit model', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    expect(harness.setModel).not.toHaveBeenCalled();

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it.each([false, true])('runs consecutive override-free Codex heartbeats on the active fallback runtime (busy=%s)', async busy => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async (model: string) => model !== 'deepseek/deepseek-v4-pro');
    Object.assign(harness.session, {
      agentKind: 'codex',
      model: 'deepseek/deepseek-v4-pro',
      requiresModelSwitchRebuild,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy });
    const prepareModelPreferences = vi.fn(async () => {});
    const readSessionRuntimeProfile = vi.fn(async () => ({
      effective: {
        agentKind: 'codex' as const,
        agentDeviceId: null,
        model: 'deepseek/deepseek-v4-pro',
        providerId: 'xd',
        effort: 'high',
        fastMode: false as const,
      },
    }));
    const { runner, maker } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      metaEffort: 'max',
      prepareModelPreferences,
      readSessionRuntimeProfile,
    });
    const schedule = heartbeatSchedule({ agentKind: 'codex' });

    for (let round = 1; round <= 2; round++) {
      const fire = runner.fire(schedule, createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(round));
      await queue.accept();
      harness.emit({ type: 'done', data: {}, source: 'codex' });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    }

    expect(queue.enqueueCalls).toHaveLength(2);
    expect(harness.setModel).not.toHaveBeenCalled();
    expect(harness.setEffort).not.toHaveBeenCalled();
    expect(maker.closeSession).not.toHaveBeenCalled();
    expect(requiresModelSwitchRebuild).toHaveBeenCalled();
    expect(requiresModelSwitchRebuild.mock.calls.every(([model]) => model === 'deepseek/deepseek-v4-pro')).toBe(true);
    expect(readSessionRuntimeProfile).toHaveBeenCalledWith(SESSION_ID);
    expect(mocks.backfillSessionMeta.mock.calls.every(([, , patch]) => patch.model === undefined && patch.effort === undefined)).toBe(true);
  });

  it('treats an empty scheduled effort as inherited for an override-free heartbeat', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    Object.assign(h.session, { agentKind: 'codex', model: 'fallback-model' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'saved-model',
      providerId: 'xd',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    const readSessionRuntimeProfile = vi.fn(async () => ({
      effective: {
        agentKind: 'codex' as const,
        agentDeviceId: null,
        model: 'saved-model',
        providerId: 'xd',
        effort: 'low',
        fastMode: false as const,
      },
    }));
    const { runner, maker } = createRunnerHarness(h.session, queue.deps, {
      metaModel: 'saved-model',
      metaEffort: 'high',
      availableModels: [{ id: 'saved-model', efforts: ['low', 'high'] }],
      readSessionRuntimeProfile,
    });
    vi.mocked(maker.isSessionAlive).mockReturnValue(false);
    try {
      const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex', effort: '' }), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
      h.emit({ type: 'done', data: {}, source: 'codex', turnOrigin: enqueueLast(queue).origin });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
        model: 'saved-model', providerId: 'xd', effort: 'low',
      }));
    } finally {
      clearSessionRuntimeControlState(SESSION_ID);
    }
  });

  it('refreshes inherited runtime routing after a pending selection rebuilds the session before acceptance', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    let effectiveModel = 'fallback-model';
    const requiresModelSwitchRebuild = vi.fn(async (model: string) => model !== 'saved-model');
    Object.assign(harness.session, {
      agentKind: 'codex',
      model: 'fallback-model',
      requiresModelSwitchRebuild,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'saved-model',
      providerId: 'xd',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn(async () => ({
      effective: {
        agentKind: 'codex' as const,
        agentDeviceId: null,
        model: effectiveModel,
        providerId: 'xd',
        effort: 'high',
        fastMode: false as const,
      },
    }));
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'saved-model',
      readSessionRuntimeProfile,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await enqueueLast(queue).onPreparing?.();
    effectiveModel = 'saved-model';
    Object.assign(harness.session, { model: 'saved-model' });
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(requiresModelSwitchRebuild.mock.calls.every(([model]) => model === 'saved-model')).toBe(true);
  });

  it('keeps the live route when the final runtime profile refresh fails before acceptance', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    let liveModel = 'fallback-model';
    let failRead = false;
    const requiresModelSwitchRebuild = vi.fn(async (model: string) => model !== 'saved-model');
    Object.assign(harness.session, {
      agentKind: 'codex',
      model: 'fallback-model',
      requiresModelSwitchRebuild,
    });
    mocks.getSessionProvider.mockReturnValue('xd');
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'saved-model',
      providerId: 'xd',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn(async () => {
      if (failRead) throw new Error('profile read failed');
      return {
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: liveModel,
          providerId: 'xd',
          effort: 'high',
          fastMode: false as const,
        },
      };
    });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'saved-model',
      readSessionRuntimeProfile,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await enqueueLast(queue).onPreparing?.();
    liveModel = 'saved-model';
    failRead = true;
    Object.assign(harness.session, { model: 'saved-model' });
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(requiresModelSwitchRebuild.mock.calls.every(([model]) => model === 'saved-model')).toBe(true);
  });

  it('preserves an explicit null provider in the failed-read fallback', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    let failRead = false;
    Object.assign(harness.session, {
      agentKind: 'codex',
      model: 'fallback-model',
      requiresModelSwitchRebuild: vi.fn(async (model: string) => model !== 'default-only-model'),
    });
    mocks.getSessionProvider.mockReturnValue(null);
    mocks.hasSessionProvider.mockReturnValue(true);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'default-only-model',
      providerId: 'custom-provider',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn(async () => {
      if (failRead) throw new Error('profile read failed');
      return {
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: 'fallback-model',
          providerId: 'custom-provider',
          effort: 'high',
          fastMode: false as const,
        },
      };
    });
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(async (_agent, _model, providerId) =>
      providerId === null ? { kind: 'pass' } : { kind: 'reject', reason: 'model-disabled' });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'default-only-model',
      checkModelRoute,
      readSessionRuntimeProfile,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await enqueueLast(queue).onPreparing?.();
    failRead = true;
    Object.assign(harness.session, { model: 'default-only-model' });
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(checkModelRoute.mock.calls.every(([, , providerId]) => providerId === null)).toBe(true);
  });

  it('reconciles the prepared Pi route when the final runtime profile refresh fails', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    let failRead = false;
    Object.assign(harness.session, { agentKind: 'pi', model: 'fallback-model' });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      model: 'saved-model',
      providerId: 'byom-a',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn(async () => {
      if (failRead) throw new Error('profile read failed');
      return {
        effective: {
          agentKind: 'pi' as const,
          agentDeviceId: null,
          model: 'fallback-model',
          providerId: 'byom-a',
          effort: null,
          fastMode: false as const,
        },
      };
    });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'saved-model',
      readSessionRuntimeProfile,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'pi' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await enqueueLast(queue).onPreparing?.();
    failRead = true;
    Object.assign(harness.session, { model: 'saved-model' });
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('refreshes Pi Fast state from the runtime store when the final profile refresh fails', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    let failRead = false;
    let runtimeFast = true;
    Object.assign(harness.session, { agentKind: 'pi', model: 'fallback-model' });
    mocks.getSessionFastMode.mockImplementation(() => runtimeFast);
    mocks.getSessionProvider.mockReturnValue('byom-a');
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      model: 'saved-model',
      providerId: 'byom-a',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn(async () => {
      if (failRead) throw new Error('profile read failed');
      return {
        effective: {
          agentKind: 'pi' as const,
          agentDeviceId: null,
          model: 'fallback-model',
          providerId: 'byom-a',
          effort: null,
          fastMode: true as const,
        },
      };
    });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'saved-model',
      readSessionRuntimeProfile,
    });
    mocks.setSessionFastMode.mockClear();
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'pi' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await enqueueLast(queue).onPreparing?.();
    failRead = true;
    runtimeFast = false;
    Object.assign(harness.session, { model: 'saved-model' });
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(SESSION_ID, false);
  });

  it('reconciles Pi preparation after a pending selection restores the saved runtime before acceptance', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    let effectiveModel = 'fallback-model';
    let inTurn = false;
    Object.assign(harness.session, { agentKind: 'pi', model: 'fallback-model' });
    mocks.getSessionProvider.mockReturnValue('byom-a');
    const queue = createQueueHarness({ busy: true });
    const applyPiModelSelectionUnderLock = vi.fn(async (_id: string, model: string, providerId: string | null) => {
      if (inTurn) return { status: 'deferred' as const };
      Object.assign(harness.session, { model });
      mocks.getSessionProvider.mockReturnValue(providerId);
      return { status: 'applied' as const };
    });
    const readSessionRuntimeProfile = vi.fn(async () => ({
      effective: {
        agentKind: 'pi' as const,
        agentDeviceId: null,
        model: effectiveModel,
        providerId: 'byom-a',
        effort: null,
        fastMode: false as const,
      },
    }));
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'saved-model',
      readSessionRuntimeProfile,
      applyPiModelSelectionUnderLock,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'pi' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const request = enqueueLast(queue);
    request.onQueuedPermissions?.({ permissionMode: 'ask', planMode: false });
    await request.onPreparing?.();
    expect(applyPiModelSelectionUnderLock).toHaveBeenLastCalledWith(
      SESSION_ID, 'fallback-model', 'byom-a',
      { model: 'fallback-model', providerId: 'byom-a' },
      expect.objectContaining({ refreshPiConfiguration: true, scheduledQueuePreparation: true }),
    );
    effectiveModel = 'saved-model';
    inTurn = true;
    Object.assign(harness.session, { model: 'saved-model' });
    await request.onAccepted?.({ permissionMode: 'ask', planMode: false });
    expect(applyPiModelSelectionUnderLock).toHaveBeenCalledTimes(1);
    expect(applyPiModelSelectionUnderLock).toHaveBeenLastCalledWith(
      SESSION_ID, 'fallback-model', 'byom-a',
      { model: 'fallback-model', providerId: 'byom-a' },
      expect.objectContaining({ refreshPiConfiguration: true, scheduledQueuePreparation: true }),
    );
    harness.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('keeps an explicit null runtime provider for an override-free heartbeat', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(harness.session, {
      agentKind: 'codex',
      model: 'default-only-model',
    });
    mocks.getSessionProvider.mockReturnValue(null);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'auto',
      providerId: 'saved-provider',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(async (_agent, _model, providerId) =>
      providerId === null ? { kind: 'pass' } : { kind: 'reject', reason: 'model-disabled' });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      checkModelRoute,
      readSessionRuntimeProfile: async () => ({
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: 'default-only-model',
          providerId: null,
          effort: 'high',
          fastMode: false as const,
        },
      }),
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(checkModelRoute.mock.calls.every(([, , providerId]) => providerId === null)).toBe(true);
  });

  it('keeps the saved provider route when the runtime baseline read is incomplete', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(harness.session, { agentKind: 'codex', model: 'custom-model' });
    mocks.getSessionProvider.mockReturnValue(undefined as never);
    mocks.hasSessionProvider.mockReturnValue(false);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'custom-model',
      providerId: 'custom-provider',
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const checkModelRoute = vi.fn<NonNullable<MakerScheduleRunnerDeps['checkModelRoute']>>(async (_agent, _model, providerId) =>
      providerId === 'custom-provider' ? { kind: 'pass' } : { kind: 'reject', reason: 'model-disabled' });
    const readSessionRuntimeProfile = vi.fn()
      .mockResolvedValue({
        baselineIncomplete: true,
        baselineError: 'Error: database is locked',
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: 'custom-model',
          providerId: null,
          effort: 'high',
          fastMode: false as const,
        },
      });
    const { runner, logger } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'custom-model',
      checkModelRoute,
      readSessionRuntimeProfile,
    });
    const schedule = heartbeatSchedule({ agentKind: 'codex' });
    for (let round = 1; round <= 3; round++) {
      const fire = runner.fire(schedule, createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(round));
      await queue.accept();
      harness.emit({ type: 'done', data: {}, source: 'codex' });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    }
    const warnings = logger.warn.mock.calls.filter(([message]) => message.includes('runtime profile read failed'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[1]).toMatchObject({ error: expect.stringContaining('database is locked') });
    expect(logger.info.mock.calls.filter(([message]) => message.includes('runtime profile read recovered'))).toHaveLength(0);
    readSessionRuntimeProfile.mockResolvedValue({
      effective: {
        agentKind: 'codex' as const,
        agentDeviceId: null,
        model: 'custom-model',
        providerId: 'custom-provider',
        effort: 'high',
        fastMode: false as const,
      },
    });
    const fire = runner.fire(schedule, createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(4));
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(logger.info.mock.calls.filter(([message]) => message.includes('runtime profile read recovered'))).toHaveLength(1);
    expect(checkModelRoute.mock.calls.every(([, , providerId]) => providerId === 'custom-provider')).toBe(true);
  });

  it('throttles repeated runtime profile read failures and logs recovery', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(harness.session, { agentKind: 'codex', model: 'auto' });
    mocks.getSessionProvider.mockReturnValue(null);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'auto',
      providerId: null,
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn()
      .mockRejectedValueOnce(new Error('db busy'))
      .mockRejectedValueOnce(new Error('db busy'))
      .mockResolvedValue({
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: 'auto',
          providerId: null,
          effort: 'high',
          fastMode: false as const,
        },
      });
    const { runner, logger } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      readSessionRuntimeProfile,
    });
    const schedule = heartbeatSchedule({ agentKind: 'codex' });
    for (let round = 1; round <= 3; round++) {
      const fire = runner.fire(schedule, createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(round));
      await queue.accept();
      harness.emit({ type: 'done', data: {}, source: 'codex' });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    }
    expect(logger.warn.mock.calls.filter(([message]) => message.includes('runtime profile read failed'))).toHaveLength(1);
    expect(logger.info.mock.calls.filter(([message]) => message.includes('runtime profile read recovered'))).toHaveLength(1);
  });

  it('dispatches queued heartbeat when runtime routing preparation reads fail', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(harness.session, { agentKind: 'codex', model: 'auto' });
    mocks.getSessionProvider.mockReturnValue(null);
    const queue = createQueueHarness({ busy: true });
    const { runner, maker, logger } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      readSessionRuntimeProfile: async () => null,
    });
    const schedule = heartbeatSchedule({ agentKind: 'codex' });
    for (let round = 1; round <= 3; round++) {
      const fire = runner.fire(schedule, createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(round));
      if (round !== 2) {
        vi.mocked(maker.getSessionMeta).mockRejectedValueOnce(new Error('db busy'));
        mocks.getSessionRowSnapshot.mockResolvedValue({
          status: 'active', agentKind: 'codex', model: 'auto', providerId: null,
          agentDeviceId: null, remoteHostId: null, userSendAt: null,
        });
        mocks.getSessionRowSnapshot.mockRejectedValueOnce(new Error('db busy'));
      } else {
        mocks.getSessionProvider.mockReturnValue(undefined);
      }
      await queue.accept();
      if (round === 2) mocks.getSessionProvider.mockReturnValue(null);
      harness.emit({ type: 'done', data: {}, source: 'codex' });
      await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    }
    expect(logger.warn.mock.calls.filter(([message, detail]) =>
      message.includes('queued preparation read failed') && detail.stage === 'row-snapshot')).toHaveLength(2);
    expect(logger.info.mock.calls.filter(([message, detail]) =>
      message.includes('queued preparation read recovered') && detail.stage === 'row-snapshot')).toHaveLength(1);
  });

  it('refreshes queued runtime routing without prepareModelPreferences', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const requiresModelSwitchRebuild = vi.fn(async (model: string) => model !== 'current-model');
    Object.assign(harness.session, {
      agentKind: 'codex',
      model: 'current-model',
      requiresModelSwitchRebuild,
    });
    mocks.getSessionProvider.mockReturnValue(null);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'auto',
      providerId: null,
      agentDeviceId: null,
      remoteHostId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const readSessionRuntimeProfile = vi.fn()
      .mockResolvedValueOnce({
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: 'stale-model',
          providerId: null,
          effort: 'high',
          fastMode: false as const,
        },
      })
      .mockResolvedValue({
        effective: {
          agentKind: 'codex' as const,
          agentDeviceId: null,
          model: 'current-model',
          providerId: null,
          effort: 'high',
          fastMode: false as const,
        },
      });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaModel: 'auto',
      readSessionRuntimeProfile,
    });
    const fire = runner.fire(heartbeatSchedule({ agentKind: 'codex' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(readSessionRuntimeProfile).toHaveBeenCalledTimes(3);
    expect(requiresModelSwitchRebuild.mock.calls.every(([model]) => model === 'current-model')).toBe(true);
  });

  it.each(['plan', 'permission', 'switching', 'session-replaced', 'session-missing'])(
    'defers an accepted queue rollback after a late %s change',
    async (change) => {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner, notifier, maker } = createRunnerHarness(harness.session, queue.deps);
      const fire = runner.fire(heartbeatSchedule(), {
        ...createFireContext(),
        deferToCaller: true,
      });
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      await queue.accept();
      if (change === 'session-replaced')
        vi.mocked(maker.getSession).mockReturnValue(
          createSessionHarness(async () => ({ accepted: true })).session,
        );
      if (change === 'session-missing') vi.mocked(maker.getSession).mockReturnValue(undefined);
      if (change === 'switching') Object.assign(harness.session, { stablePlanModeState: null });
      if (change === 'plan') {
        Object.assign(harness.session, { stablePlanModeState: { enabled: true, generation: 1 } });
        mocks.getSessionFsSnapshot.mockResolvedValue({
          permissionMode: 'ask',
          planModeEnabled: true,
        });
      }
      if (change === 'permission') {
        Object.assign(harness.session, {
          stablePermissionModeState: { mode: 'auto', generation: 1 },
        });
        mocks.getSessionFsSnapshot.mockResolvedValue({
          permissionMode: 'auto',
          planModeEnabled: false,
        });
      }
      await enqueueLast(queue).onAcceptedRollback?.();
      expect(await fire).toMatchObject({ deferred: true });
      expect(harness.listenerCount()).toBe(0);
      expect(notifier.notify).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('skips a Stop before vendor dispatch and only discards a fresh unused task (fresh=%s)', async (fresh) => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const archiveIfUntouched = vi.fn(async () => {});
    const archivePerRoundIfUntouched = vi.fn(async () => {});
    const deleteUnusedIfUntouched = vi.fn(async () => {});
    if (!fresh) {
      mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status: 'archived' })
        .mockResolvedValueOnce({ status: 'archived', archivedAt: 500 });
    }
    const wrapped = withQuietRunArchive(runner, {
      isRunSilenced: () => false,
      archiveIfUntouched,
      archivePerRoundIfUntouched,
      deleteUnusedIfUntouched,
      warn: vi.fn(),
    });
    const ctx = createFireContext();
    const fire = wrapped.fire(
      heartbeatSchedule({
        targetSessionId: fresh ? undefined : SESSION_ID,
        workingDir: '/work',
        ...(fresh ? { model: 'claude-opus-5-5' } : {}),
      }),
      ctx,
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await enqueueLast(queue).onAcceptedRollback?.('cancelled-before-dispatch');
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID, skipped: true });
    if (fresh) {
      expect(deleteUnusedIfUntouched).toHaveBeenCalledExactlyOnceWith(SESSION_ID, ctx.firedAt, ctx.runId);
      expect(archiveIfUntouched).not.toHaveBeenCalled();
      expect(archivePerRoundIfUntouched).not.toHaveBeenCalled();
    } else {
      expect(deleteUnusedIfUntouched).not.toHaveBeenCalled();
      expect(archiveIfUntouched).toHaveBeenCalledExactlyOnceWith(SESSION_ID, ctx.firedAt, 500, ctx.runId);
      expect(archivePerRoundIfUntouched).not.toHaveBeenCalled();
    }
    expect(harness.listenerCount()).toBe(0);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('fails the run (no hang) when dispatch is rolled back after accept', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    enqueueLast(queue).onAcceptedRollback?.();

    await expect(firePromise).rejects.toThrow(/rolled back after accept/i);
    expect(harness.listenerCount()).toBe(0);
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
  });

  it('re-applies the schedule model when the live session model drifted while queued', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-6' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    (harness.session as unknown as { model: string }).model = 'claude-sonnet-5';
    await queue.accept();
    expect(harness.setModel).toHaveBeenCalledWith('claude-opus-4-6');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('clamps the queued heartbeat effort to model capability before setEffort / backfill (issue #456)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      availableModels: [
        {
          id: 'claude-opus-4-6',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-6', effort: 'max' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setEffort).toHaveBeenCalledWith('xhigh');
    expect(harness.setEffort).not.toHaveBeenCalledWith('max');
    expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
      expect.anything(),
      SESSION_ID,
      expect.objectContaining({ effort: 'xhigh' }),
      expect.anything(),
    );

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('keeps a supported queued heartbeat effort unchanged (no downgrade, #352)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      availableModels: [
        {
          id: 'claude-opus-4-6',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-6', effort: 'high' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setEffort).toHaveBeenCalledWith('high');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('clamps queued effort to the running model when setModel fails (PR #479 review)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    harness.setModel.mockRejectedValue(new Error('switchModel rejected'));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      availableModels: [
        {
          id: 'claude-opus-4-6',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
        },
        {
          id: 'capped-xhigh-model',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'capped-xhigh-model', effort: 'max' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('capped-xhigh-model');
    expect(harness.setEffort).toHaveBeenCalledWith('max');
    expect(harness.setEffort).not.toHaveBeenCalledWith('xhigh');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('停用轴终检:setModel 失败回退 live.model 且它已被停用 → 派发前失败收口(PR #744 R22)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    harness.setModel.mockRejectedValue(new Error('switchModel rejected'));
    const queue = createQueueHarness({ busy: true });
    const checkModelRoute = vi.fn(
      async (_agent: string, model: string, _providerId: string | null) =>
        model === 'claude-opus-4-6'
          ? ({ kind: 'reject', reason: 'model-disabled' } as const)
          : ({ kind: 'pass' } as const),
    );
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      availableModels: [
        { id: 'claude-opus-4-6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
        { id: 'claude-opus-4-8', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      ],
      checkModelRoute,
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-8' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('claude-opus-4-8');
    await expect(firePromise).rejects.toThrow(/disabled in settings/);
    expect(checkModelRoute).toHaveBeenCalledWith('claude-code', 'claude-opus-4-6', null);
    expect(harness.setEffort).not.toHaveBeenCalled();
  });

  it('exclusive grok 无 SuperGrok 且未钉自定义源时,失败原因说清缺来源而不是「设置里停用」(#3884)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    harness.setModel.mockRejectedValue(new Error('switchModel rejected'));
    const queue = createQueueHarness({ busy: true });
    const checkModelRoute = vi.fn(
      async (_agent: string, model: string, _providerId: string | null) =>
        model === 'claude-opus-4-6'
          ? ({ kind: 'reject', reason: 'exclusive-source-unavailable' } as const)
          : ({ kind: 'pass' } as const),
    );
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      availableModels: [
        { id: 'claude-opus-4-6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
        { id: 'claude-opus-4-8', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      ],
      checkModelRoute,
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-8' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    await expect(firePromise).rejects.toThrow(
      /requires SuperGrok \(xAI\) or an explicitly selected custom source/,
    );
    await expect(firePromise).rejects.not.toThrow(/disabled in settings/);
    await expect(firePromise).rejects.toThrow(/\(exclusive-source-unavailable\)/);
  });

  it('clamps follow-session queued effort to the drifted live model, not the stale baseline (PR #479 review)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      availableModels: [
        {
          id: 'claude-opus-4-6',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
        },
        {
          id: 'capped-xhigh-model',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
    });

    const firePromise = runner.fire(heartbeatSchedule({ effort: 'max' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    (harness.session as unknown as { model: string }).model = 'capped-xhigh-model';
    await queue.accept();

    expect(harness.setModel).not.toHaveBeenCalled();
    expect(harness.setEffort).toHaveBeenCalledWith('xhigh');
    expect(harness.setEffort).not.toHaveBeenCalledWith('max');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('does not clamp/apply a followed effort from the stale enqueue-time baseline (PR #479 review)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaEffort: 'max',
      availableModels: [
        {
          id: 'claude-opus-4-6',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
        },
        {
          id: 'capped-xhigh-model',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'capped-xhigh-model' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('capped-xhigh-model');
    expect(harness.setEffort).not.toHaveBeenCalled();

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('reapplies explicit queued effort even when the clamp equals the stale baseline (PR #479 review)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaEffort: 'xhigh',
      availableModels: [
        {
          id: 'claude-opus-4-6',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
        },
        {
          id: 'capped-xhigh-model',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'capped-xhigh-model', effort: 'max' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('capped-xhigh-model');
    expect(harness.setEffort).toHaveBeenCalledWith('xhigh');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('routes an idle bound session through the same coordinator path', async () => {
    const harness = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    expect(harness.send).not.toHaveBeenCalled();
    await queue.accept();
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });
});

describe('MakerScheduleRunner queued dispatch: slot accounting and wait cap', () => {
  it('入队即让出执行槽,派发被接受时向引擎要回槽位', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();
    let started = 0;
    const ends: boolean[] = [];
    (ctx as { onQueueWaitStart?: () => void }).onQueueWaitStart = () => {
      started += 1;
    };
    (ctx as { endQueueWait?: (r: boolean) => boolean }).endQueueWait = (r) => {
      ends.push(r);
      return true;
    };

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    expect(started).toBe(1);
    expect(ends).toEqual([]);

    await queue.accept();
    await vi.waitFor(() => expect(ends).toEqual([true]));
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('派发时要不到执行槽 → 在 vendor dispatch 前中断并顺延,不超发', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();
    const ends: boolean[] = [];
    (ctx as { onQueueWaitStart?: () => void }).onQueueWaitStart = () => {};
    (ctx as { endQueueWait?: (r: boolean) => boolean }).endQueueWait = (r) => {
      ends.push(r);
      return r ? false : true;
    };

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    await expect(firePromise).resolves.toMatchObject({ deferred: true });
    expect(ends).toEqual([true, false]);
    expect(harness.session.abort).not.toHaveBeenCalled();
  });

  it.each([
    { label: '新建独立每轮会话', schedule: () => heartbeatSchedule({ targetSessionId: undefined, persistentSession: false, workingDir: '/work', model: 'claude-opus-4-6' }) },
    { label: '空闲绑定心跳会话', schedule: () => heartbeatSchedule() },
  ] as const)('$label 走 coordinator 立即派发时不释放执行槽，并发打满也不会误顺延', async ({ schedule }) => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();
    const onQueueWaitStart = vi.fn();
    const endQueueWait = vi.fn(() => false);
    (ctx as { onQueueWaitStart?: () => void }).onQueueWaitStart = onQueueWaitStart;
    (ctx as { endQueueWait?: (r: boolean) => boolean }).endQueueWait = endQueueWait;

    const firePromise = runner.fire(schedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    expect(onQueueWaitStart).not.toHaveBeenCalled();

    await queue.accept();
    harness.emit({ type: 'text', data: { text: 'ok', isFinal: true }, source: 'claude-code' });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });

    await expect(firePromise).resolves.toMatchObject({ resultText: 'ok' });
    expect(onQueueWaitStart).not.toHaveBeenCalled();
    expect(endQueueWait).not.toHaveBeenCalled();
  });

  it('排队超时后迟到的 onAccepted 被补杀,不产生未跟踪的执行', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await expect(firePromise).resolves.toMatchObject({ deferred: true });

      await queue.accept();
      expect(harness.session.abort).not.toHaveBeenCalled();
      expect(harness.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('等派发超过上限 → 撤项并顺延(recurring 任务下次到点重新排队)', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner } = createRunnerHarness(harness.session, queue.deps);
      const ctx = createFireContext();
      let started = 0;
      const ends: boolean[] = [];
      (ctx as { onQueueWaitStart?: () => void }).onQueueWaitStart = () => {
        started += 1;
      };
      (ctx as { endQueueWait?: (r: boolean) => boolean }).endQueueWait = (r) => {
        ends.push(r);
        return true;
      };

      const firePromise = runner.fire(heartbeatSchedule(), ctx);
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );

      await expect(firePromise).resolves.toMatchObject({ deferred: true });
      expect(queue.removeCalls).toEqual([{ sessionId: SESSION_ID, clientId: 'client-1' }]);
      expect(started).toBe(1);
      expect(ends).toEqual([false]);
      expect(harness.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pause/delete during onAccepted cancels the pending send without aborting the session', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    const fireRejected = expect(firePromise).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

    let snapshotCalls = 0;
    mocks.getSessionFsSnapshot.mockImplementation(async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) ctx.abortController.abort();
      return { permissionMode: 'ask', planModeEnabled: false };
    });

    await queue.acceptRaw();

    await fireRejected;
    expect(snapshotCalls).toBeGreaterThan(0);
    expect(harness.cancelPendingSend).toHaveBeenCalled();
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('pause/delete after vendor dispatch still aborts the running turn', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    harness.cancelPendingSend.mockReturnValue(false);
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    const fireRejected = expect(firePromise).rejects.toThrow(/abort/i);
    await queue.accept();
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));

    ctx.abortController.abort();
    await fireRejected;
    expect(harness.cancelPendingSend).toHaveBeenCalled();
    expect(harness.session.abort).toHaveBeenCalledOnce();
  });

  it('排队期间系统挂起:睡着的时间不计入等待额度', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      vi.setSystemTime(Date.now() + 8 * 3_600_000);
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      expect(queue.removeCalls).toEqual([]);

      await queue.accept();
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });
      await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(queue.removeCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      signal: '未安装休眠观测',
      platform: undefined,
      suspend: false,
      level: 'info',
      message: '[runner] absorbed unobserved gap into queued dispatch wait',
      cause: 'unobserved',
    },
    {
      signal: 'Windows 间隔内没有收到休眠事件',
      platform: 'win32',
      suspend: false,
      level: 'warn',
      message: '[runner] absorbed event-loop stall gap into queued dispatch wait',
      cause: 'event-loop-stall',
    },
    {
      signal: 'Windows 间隔内收到休眠与唤醒',
      platform: 'win32',
      suspend: true,
      level: 'info',
      message: '[runner] absorbed system-suspend gap into queued dispatch wait',
      cause: 'system-suspend',
    },
    {
      signal: 'macOS 间隔内收到休眠与唤醒',
      platform: 'darwin',
      suspend: true,
      level: 'info',
      message: '[runner] absorbed system-suspend gap into queued dispatch wait',
      cause: 'system-suspend',
    },
    {
      signal: 'macOS 间隔内没有休眠事件',
      platform: 'darwin',
      suspend: false,
      level: 'warn',
      message: '[runner] absorbed event-loop stall gap into queued dispatch wait',
      cause: 'event-loop-stall',
    },
  ] as const)('$signal 的排队轮询大间隔只记为 $cause,等待额度照常扣除', async ({ platform, suspend, level, message, cause }) => {
    vi.useFakeTimers();
    const powerEvents = new EventEmitter();
    const disposeSleepAware = platform === undefined ? () => {} : installSleepAware({
      platform,
      now: Date.now,
      getSystemIdleTime: () => Infinity,
      log: vi.fn(),
      subscribe(event, listener) {
        powerEvents.on(event, listener);
        return () => { powerEvents.off(event, listener); };
      },
      startSampling: () => () => {},
    });
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner, logger } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      if (suspend) powerEvents.emit('suspend');
      vi.setSystemTime(Date.now() + 49 * 60_000);
      if (suspend) powerEvents.emit('resume');
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);

      const gapLogs = (['info', 'warn'] as const).flatMap(logLevel =>
        logger[logLevel].mock.calls
          .filter(([text]) => /absorbed .* gap into queued dispatch wait/.test(String(text)))
          .map(([text, meta]) => ({ level: logLevel, message: text, meta })));
      expect(gapLogs).toEqual([{
        level,
        message,
        meta: { stage: 'queued-dispatch-wait', reason: cause },
      }]);
      expect(queue.removeCalls).toEqual([]);

      await queue.accept();
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });
      await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(queue.removeCalls).toEqual([]);
    } finally {
      disposeSleepAware();
      vi.useRealTimers();
    }
  });

  it('挂起吸收不等于豁免:清醒地等满上限仍要撤项', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      const settled = expect(firePromise).resolves.toMatchObject({ deferred: true });
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await settled;
      expect(queue.removeCalls).toEqual([{ sessionId: SESSION_ID, clientId: 'client-1' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('一次性排队超时 → 保留未派发原因和补跑指引,不报 Agent 失败', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule({ recurring: false }), createFireContext());
      const settled = firePromise.then(value => ({ value }), error => ({ error }));
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );

      expect(await settled).toMatchObject({ value: {
        sessionId: SESSION_ID, skipped: true,
        resultText: expect.stringMatching(/\[QUEUE_WAIT_TIMEOUT\].*not dispatched.*30min/),
      } });
      expect(queue.removeCalls).toEqual([{ sessionId: SESSION_ID, clientId: 'client-1' }]);
      expect(harness.send).not.toHaveBeenCalled();
      expect(notifier.notify).not.toHaveBeenCalled();
      await queue.accept();
      expect(harness.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('上限内被派发的排队项不受超时影响', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS - QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await queue.accept();
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_MAX_WAIT_MS);
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });

      await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(queue.removeCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('排队超时后迟到的 accept:有 live 会话时取消这次派发且不 abort 会话', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      const settled = expect(firePromise).resolves.toMatchObject({ deferred: true });
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await settled;

      await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      expect(harness.session.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('排队超时后迟到的 accept:拿不到 live 会话时抛错让 coordinator 回滚', async () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
      const { runner, maker } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      const settled = expect(firePromise).resolves.toMatchObject({ deferred: true });
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await settled;

      (maker.getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
      await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      await expect(queue.acceptRaw()).rejects.toThrow(/SEND_CANCELLED_BEFORE_DISPATCH/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accept 早于入队 resolve 时,不得把已在执行的 run 标成 queued(review 第四轮)', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, acceptBeforeEnqueueResolves: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();
    let startCalls = 0;
    const ends: boolean[] = [];
    (ctx as { onQueueWaitStart?: () => void }).onQueueWaitStart = () => {
      startCalls += 1;
    };
    (ctx as { endQueueWait?: (r: boolean) => boolean }).endQueueWait = (r) => {
      ends.push(r);
      return true;
    };

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });

    expect(startCalls).toBe(0);
  });

  it('turn 事件经 onProgress 上报给引擎的卡死守卫', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();
    const onProgress = vi.fn();
    (ctx as { onProgress?: () => void }).onProgress = onProgress;

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();
    harness.emit({ type: 'text', data: { text: 'thinking' }, source: 'claude-code' });
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalled());
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });
});

describe('queued heartbeat for a Bot Session task (persisted Auto)', () => {
  const persisted = { permissionMode: 'auto', planModeEnabled: false } as const;
  const queuedFromRow = { permissionMode: 'auto', planMode: false } as const;

  function withRuntimePermission(
    harness: FakeSessionHarness,
    startedWith: 'auto' | 'bypassPermissions',
  ) {
    const logger = {
      trace() {},
      debug() {},
      info() {},
      warn() {},
      error() {},
      fatal() {},
      child() {
        return logger;
      },
    };
    let planMode = false;
    const runtime = new RealSession({
      id: SESSION_ID,
      agentKind: 'claude-code',
      workDir: '/tmp/bound',
      permissionMode: startedWith,
      turnStallMs: 0,
      handle: {
        setInteractionResolver() {},
        setPermissionMode: async () => undefined,
        setPlanMode: async (enabled: boolean) => {
          planMode = enabled;
        },
        getPlanMode: () => planMode,
        getExecutionPlanMode: () => planMode,
        close: async () => undefined,
      } as never,
      capabilities: {
        permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
        setPermissionModeMidSession: { supported: true },
        planMode: { supported: true },
      } as never,
      logger,
    });
    Object.defineProperty(harness.session, 'stablePermissionModeState', {
      get: () => runtime.stablePermissionModeState,
    });
    Object.defineProperty(harness.session, 'stablePlanModeState', {
      get: () => runtime.stablePlanModeState,
    });
    return runtime;
  }

  beforeEach(() => {
    mocks.getSessionFsSnapshot.mockResolvedValue(persisted);
  });

  it('persists fresh schedule metadata before broadcasting session-bound', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const saved: Record<string, unknown> = { source: 'desktop' };
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const db = { update: () => ({ set: (patch: Record<string, unknown>) => ({
      where: async () => { entered(); await held; Object.assign(saved, patch); },
    }) }) };
    mocks.backfillSessionMeta.mockImplementation(async (_db, id, patch, logger) => {
      await sharedProduction.backfill!(db as never, id, patch, logger);
    });
    const queue = createQueueHarness({ busy: false });
    const { runner, maker } = createRunnerHarness(harness.session, queue.deps);
    vi.mocked(maker.createSession).mockImplementation(async options => {
      Object.assign(saved, { workspaceKind: options.workspaceKind, projectDir: options.projectDir });
      return harness.session;
    });
    vi.mocked(maker.isSessionAlive).mockReturnValue(false);
    const ctx = createFireContext();
    const broadcasts: Record<string, unknown>[] = [];
    ctx.onSessionBound = async () => { broadcasts.push({ ...saved }); };
    const fire = runner.fire(heartbeatSchedule({ targetSessionId: undefined,
      workingDir: '/tmp/bound', workspaceKind: 'project', model: 'claude-opus-4-6',
      providerId: 'test-provider' }), ctx);
    const settled = fire.then(() => undefined, (error: unknown) => error);
    try {
      await Promise.race([ready, settled.then((error) => { throw error; })]);
      expect(broadcasts).toEqual([]);
      release();
      await vi.waitFor(() => expect(broadcasts).toHaveLength(1));
      expect(broadcasts[0]).toMatchObject({ source: 'scheduler', workspaceKind: 'dialogue', projectDir: null });
    } finally {
      release();
      ctx.abortController.abort();
      await settled;
    }
    expect(String(await settled)).toMatch(/abort/i);
  });

  it('preserves saved Auto when applying a queued scheduled model', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const runtime = withRuntimePermission(harness, 'auto');
    const saved = { permissionMode: 'auto', planModeEnabled: false };
    mocks.getSessionFsSnapshot.mockImplementation(async () => ({ ...saved }));
    const db = {
      update: () => ({ set: (patch: Record<string, unknown>) => ({
        where: async () => { Object.assign(saved, patch); },
      }) }),
    };
    mocks.backfillSessionMeta.mockImplementation(async (_db, id, patch, logger) => {
      await sharedProduction.backfill!(db as never, id, patch, logger);
    });
    const queue = createQueueHarness({ busy: false });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const fire = runner.fire(heartbeatSchedule({ model: 'claude-opus-4-8' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept(queuedFromRow);
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
    expect(saved.permissionMode).toBe('auto');
    expect(latestNotifiedRun(notifier).status).toBe('success');
    await runtime.close();
  });

  async function fireAndAccept(
    runner: MakerScheduleRunner,
    queue: QueueHarness,
    ctx = createFireContext(),
    schedule = heartbeatSchedule(),
  ) {
    const before = queue.enqueueCalls.length;
    const fire = runner.fire(schedule, ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(before + 1));
    await queue.accept(queuedFromRow);
    return fire.then(
      (result) => ({ result, error: undefined as Error | undefined, ctx }),
      (error: Error) => ({ result: undefined, error, ctx }),
    );
  }

  it('surfaces a settled mismatch as one deduplicable failure instead of silently deferring forever', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const runtime = withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier, logger } = createRunnerHarness(harness.session, queue.deps);

    for (let round = 1; round <= 2; round += 1) {
      const { result, ctx } = await fireAndAccept(runner, queue);
      expect(result).toMatchObject({ sessionId: SESSION_ID, deferred: true });
      expect(ctx.onTurnActive).not.toHaveBeenCalled();
    }
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      '[runner] queued heartbeat permission check failed before dispatch',
      expect.objectContaining({
        saved: { permissionMode: 'auto', planMode: false },
        running: { permissionMode: 'bypassPermissions', planMode: false },
        queued: queuedFromRow,
        sessionReplaced: false,
        settledMismatch: true,
      }),
    );

    const third = await fireAndAccept(runner, queue);
    const fourth = await fireAndAccept(runner, queue);
    for (const { error, ctx } of [third, fourth]) {
      expect(error?.message).toContain('[SCHEDULED_TASK_PERMISSION_MISMATCH]');
      expect(error?.message).toContain('saved as auto, Plan off');
      expect(error?.message).toContain('uses bypassPermissions, Plan off');
      expect(ctx.onTurnActive).not.toHaveBeenCalled();
    }
    expect(third.error?.message).toBe(fourth.error?.message);
    expect(third.error?.message).not.toContain('run-q1');
    expect(notifier.notify).toHaveBeenCalledTimes(2);
    expect(latestNotifiedRun(notifier)).toMatchObject({
      status: 'failed',
      errorMsg: fourth.error?.message,
    });
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(harness.listenerCount()).toBe(0);
    expect(runtimeMode(runtime)).toBe('bypassPermissions');
  });

  it('clears the streak once the running session matches the saved setting again', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const runtime = withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier, logger } = createRunnerHarness(harness.session, queue.deps);

    for (let round = 1; round <= 3; round += 1) await fireAndAccept(runner, queue);
    expect(notifier.notify).toHaveBeenCalledTimes(1);

    await runtime.setPermissionMode('auto');
    const ctx = createFireContext();
    const fire = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(4));
    await queue.accept(queuedFromRow);
    expect(ctx.onTurnActive).toHaveBeenCalledWith(SESSION_ID);
    harness.emit({
      type: 'text',
      data: { text: 'recovered', isFinal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    expect(await fire).toMatchObject({ resultText: 'recovered' });
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });
    expect(logger.info).toHaveBeenCalledWith(
      '[runner] queued heartbeat permissions match again',
      expect.objectContaining({ scheduleId: 'schedule-hb', previousConsecutiveMismatches: 3 }),
    );

    await runtime.setPermissionMode('bypassPermissions');
    expect((await fireAndAccept(runner, queue)).result).toMatchObject({ deferred: true });
    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  it('hands the notifier the same passed gate result the run row records', async () => {
    const gate = {
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      spawnError: undefined,
      durationMs: 5,
      stdout: 'CINDY_PRECHECK_OK',
      stderr: 'gate warning on stderr',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    };
    mocks.executePreRunHook.mockResolvedValue(gate);
    const harness = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const schedule = heartbeatSchedule({ preRunHook: { command: 'node gate.mjs' } } as never);
    const recorded: unknown[] = [];

    for (let round = 1; round <= 3; round += 1) {
      const ctx = createFireContext();
      (ctx as { onPreRunHookCompleted?: (r: unknown) => void }).onPreRunHookCompleted = (r) => {
        recorded.push(r);
      };
      await fireAndAccept(runner, queue, ctx, schedule);
    }
    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(latestNotifiedRun(notifier).preRunHookResult).toBe(recorded.at(-1));
    expect(latestNotifiedRun(notifier).preRunHookResult).toMatchObject({
      stderr: 'gate warning on stderr',
    });
  });

  it('restarts the count when a transient invalidation interrupts the streak', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const stable = Object.getOwnPropertyDescriptor(harness.session, 'stablePermissionModeState')!;

    for (let round = 1; round <= 2; round += 1) await fireAndAccept(runner, queue);
    Object.defineProperty(harness.session, 'stablePermissionModeState', { get: () => null });
    expect((await fireAndAccept(runner, queue)).result).toMatchObject({ deferred: true });
    Object.defineProperty(harness.session, 'stablePermissionModeState', stable);

    for (let round = 1; round <= 2; round += 1) {
      expect((await fireAndAccept(runner, queue)).result).toMatchObject({ deferred: true });
    }
    expect(notifier.notify).not.toHaveBeenCalled();
    expect((await fireAndAccept(runner, queue)).error?.message).toContain(
      '[SCHEDULED_TASK_PERMISSION_MISMATCH]',
    );
    expect(notifier.notify).toHaveBeenCalledOnce();
  });

  it('restarts the count on a replacement runtime instance', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(harness, 'bypassPermissions');
    Object.assign(harness.session, { instanceId: 'instance-a' });
    const queue = createQueueHarness({ busy: true });
    const f = createRunnerHarness(harness.session, queue.deps);

    for (let round = 1; round <= 2; round += 1) await fireAndAccept(f.runner, queue);
    const replacement = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(replacement, 'bypassPermissions');
    Object.assign(replacement.session, { instanceId: 'instance-b' });
    f.replaceLiveSession(replacement.session);

    for (let round = 1; round <= 2; round += 1) {
      expect((await fireAndAccept(f.runner, queue)).result).toMatchObject({ deferred: true });
    }
    expect(f.notifier.notify).not.toHaveBeenCalled();
    expect((await fireAndAccept(f.runner, queue)).error).toBeDefined();
  });

  it('restarts the count when the mismatched values change', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const runtime = withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);

    for (let round = 1; round <= 2; round += 1) await fireAndAccept(runner, queue);
    await runtime.setPermissionMode('ask');
    for (let round = 1; round <= 2; round += 1) {
      expect((await fireAndAccept(runner, queue)).result).toMatchObject({ deferred: true });
    }
    expect(notifier.notify).not.toHaveBeenCalled();
    expect((await fireAndAccept(runner, queue)).error?.message).toContain('uses ask, Plan off');
  });

  it('never escalates an in-flight permission switch, however long it lasts', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(harness, 'auto');
    Object.defineProperty(harness.session, 'stablePermissionModeState', { get: () => null });
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);

    for (let round = 1; round <= 5; round += 1) {
      expect((await fireAndAccept(runner, queue)).result).toMatchObject({ deferred: true });
    }
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('keeps caller-owned retries as deferrals', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);

    for (let round = 1; round <= 4; round += 1) {
      const ctx = { ...createFireContext(), deferToCaller: true };
      const { result } = await fireAndAccept(
        runner,
        queue,
        ctx,
        heartbeatSchedule({ source: 'bot', manual: true }),
      );
      expect(result).toMatchObject({ deferred: true });
    }
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('runs the queued heartbeat to completion once the runtime uses the persisted mode', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const runtime = withRuntimePermission(harness, 'auto');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const fire = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept(queuedFromRow);
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(ctx.onTurnActive).toHaveBeenCalledWith(SESSION_ID);
    await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
    harness.emit({
      type: 'text',
      data: { text: 'PR checks green; nothing to do', isFinal: true },
      source: 'claude-code',
    });
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });

    const result = await fire;
    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'PR checks green; nothing to do',
    });
    expect(result.deferred).toBeUndefined();
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'success' });
    expect(harness.listenerCount()).toBe(0);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(runtimeMode(runtime)).toBe('auto');
  });

  it.each([
    'runtime-widened',
    'durable-narrowed',
    'plan-enabled',
    'plan-durable-only',
    'instance-replaced',
  ] as const)('still cancels the queued dispatch after a real %s change', async (change) => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const runtime = withRuntimePermission(harness, 'auto');
    const queue = createQueueHarness({ busy: true });
    const f = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const fire = f.runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    if (change === 'runtime-widened') await runtime.setPermissionMode('bypassPermissions');
    if (change === 'durable-narrowed') {
      await runtime.setPermissionMode('ask');
      mocks.getSessionFsSnapshot.mockResolvedValue({ ...persisted, permissionMode: 'ask' });
    }
    if (change === 'plan-enabled') {
      await runtime.setPlanMode(true);
      mocks.getSessionFsSnapshot.mockResolvedValue({ ...persisted, planModeEnabled: true });
    }
    if (change === 'plan-durable-only') {
      mocks.getSessionFsSnapshot.mockResolvedValue({ ...persisted, planModeEnabled: true });
    }
    if (change === 'instance-replaced') {
      const replacement = createSessionHarness(async () => ({ accepted: true }));
      withRuntimePermission(replacement, 'auto');
      mocks.getSessionFsSnapshot.mockImplementationOnce(async () => {
        f.replaceLiveSession(replacement.session);
        return persisted;
      });
    }
    await queue.accept(queuedFromRow);

    expect(await fire).toMatchObject({ sessionId: SESSION_ID, deferred: true });
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(f.notifier.notify).not.toHaveBeenCalled();
    expect(harness.listenerCount()).toBe(0);
  });

  it('skips preRunHook and defers with already-queued when the schedule already has a queued prompt', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, hasQueued: true });
    const f = createRunnerHarness(harness.session, queue.deps);
    const result = await f.runner.fire(
      heartbeatSchedule({ preRunHook: { command: 'node pr-heartbeat-gate.mjs' } }),
      createFireContext(),
    );
    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      deferred: true,
      deferReason: 'already-queued',
    });
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
    expect(queue.enqueueCalls).toHaveLength(0);
  });

  it.each([
    {
      label: 'bound session in active turn (timed cron)',
      inTurn: true,
      busy: true,
      restored: true,
      recentUser: false,
      scheduleOverrides: {},
      ctxOverrides: {},
      expectedReason: 'session-running',
    },
    {
      label: 'bound session with recent human turn (user-active)',
      inTurn: true,
      busy: true,
      restored: true,
      recentUser: true,
      scheduleOverrides: {},
      ctxOverrides: {},
      expectedReason: 'user-active',
    },
    {
      label: 'pr-status watch hitting busy target queue',
      inTurn: false,
      busy: true,
      restored: true,
      recentUser: false,
      scheduleOverrides: {},
      ctxOverrides: {
        deferToCaller: true,
        trigger: { kind: 'watch' as const, source: 'pr-status', detail: 'https://github.com/o/r/pull/1' },
      },
      expectedReason: 'session-running',
    },
    {
      label: 'explicit model override hitting busy target queue',
      inTurn: false,
      busy: true,
      restored: true,
      recentUser: false,
      scheduleOverrides: { modelAgentKind: 'claude-code' as const, model: 'claude-opus-4-6' },
      ctxOverrides: {},
      expectedReason: 'session-running',
    },
    {
      label: 'pr-status watch while queue snapshot restore is still pending',
      inTurn: false,
      busy: true,
      restored: false,
      recentUser: false,
      scheduleOverrides: {},
      ctxOverrides: {
        deferToCaller: true,
        trigger: { kind: 'watch' as const, source: 'pr-status', detail: 'https://github.com/o/r/pull/1' },
      },
      expectedReason: 'queue-restore-pending',
    },
  ])('skips preRunHook and defers before running gate: $label', async ({
    inTurn,
    busy,
    restored,
    recentUser,
    scheduleOverrides,
    ctxOverrides,
    expectedReason,
  }) => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy });
    queue.deps.ensureQueueRestored = vi.fn(async () => restored);
    if (recentUser) queue.deps.getLastUserActionAt = () => Date.now();
    mocks.isSessionInTurn.mockReturnValue(inTurn);
    const f = createRunnerHarness(harness.session, queue.deps);

    const result = await f.runner.fire(
      heartbeatSchedule({
        preRunHook: { command: 'node pr-heartbeat-gate.mjs https://github.com/o/r/pull/1' },
        ...scheduleOverrides,
      }),
      { ...createFireContext(), ...ctxOverrides },
    );

    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      deferred: true,
      deferReason: expectedReason,
    });
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
    expect(queue.enqueueCalls).toHaveLength(0);
  });

  function runtimeMode(runtime: RealSession) {
    return runtime.stablePermissionModeState?.mode ?? null;
  }
});

describe('queued one-shot explicit cross-harness and cross-device model selection', () => {
  it.each(['unchanged', 'target-replaced', 'target-replaced-during-read', 'target-permission-changed',
    'permission-changed-during-switch', 'mapped', 'cold', 'cold-replaced'] as const)(
    'dispatches the first queued ACP prompt only to the authorized target after a Pi plan turn: %s', async change => {
      let running = false;
      let armed = true;
      let settle!: () => void;
      const terminal = new Promise<void>(resolve => { settle = resolve; });
      let finish!: () => void;
      const closed = new Promise<void>(resolve => { finish = resolve; });
      const pi = new RealSession({
        id: SESSION_ID, agentKind: 'pi', workDir: '.', permissionMode: 'auto', turnStallMs: 0,
        logger: { ...createLogger(), child() { return this; } } as never,
        capabilities: { planMode: { supported: true } } as never,
        handle: {
          model: 'pi-model', setInteractionResolver() {}, getPlanMode: () => armed,
          getExecutionPlanMode: () => true, isTurnRunning: () => running,
          send: async () => { armed = false; running = true; },
          async *events() {
            yield { source: 'pi', type: 'plan_mode_changed', data: { enabled: false } };
            await terminal;
            running = false;
            yield { source: 'pi', type: 'done', data: { status: 'completed' } };
            await closed;
          },
          close: async () => finish(),
        } as never,
      });
      let sent!: () => void;
      const dispatch = new Promise<void>(resolve => { sent = resolve; });
      const acp = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(acp.session, { agentKind: 'acp', model: 'e2e-fast', stablePermissionModeState: { mode: 'auto', generation: 0 } });
      const saved = { permissionMode: 'auto', planModeEnabled: true };
      pi.onEvent(event => {
        if (event.type === 'plan_mode_changed') saved.planModeEnabled = pi.getPlanMode()!;
      });
      await pi.send('plan only', { planMode: true });
      await vi.waitFor(() => expect(saved.planModeEnabled).toBe(false));
      mocks.getSessionFsSnapshot.mockResolvedValue(saved);
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'pi', model: pi.model, ...saved });
      const preparations = new Map<string, SchedulerQueuedPreparation>();
      const watchers = new Map<string, SchedulerQueuedPromptObserver>();
      const accepted = createQueuedAcceptedCallbacks();
      const coordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async (id, text, _opts, sendOpts) => {
          const clientId = sendOpts.persistUserMessage!.clientId;
          await runSchedulerQueuedPreparation(clientId, preparations, () => watchers.delete(clientId));
          if (change === 'cold' || change === 'cold-replaced') {
            harness.replaceLiveSession(acp.session);
            const current = change === 'cold' ? acp.session : { ...acp.session } as Session;
            if (current !== acp.session) harness.replaceLiveSession(current);
            vi.mocked(harness.maker.getSession).mockReturnValue(current);
          }
          if (change === 'target-replaced') harness.replaceLiveSession({ ...acp.session } as Session);
          if (change === 'target-permission-changed') {
            saved.permissionMode = 'bypassPermissions';
            Object.assign(acp.session, { stablePermissionModeState: { mode: saved.permissionMode, generation: 1 } });
          }
          await sendOpts.persistUserMessage!.onPersisted?.();
          const content = typeof text === 'string' ? text : text.content;
          if (typeof content !== 'string') throw new Error('Expected a text-only schedule');
          await harness.maker.getSession(id)!.send(content, { origin: sendOpts.origin });
          const result = { kind: 'session-dispatch', source: 'test', dispatched: true } as const;
          await accepted.settle(id, sendOpts, result);
          return result;
        },
        onAcceptedQueuedMessage: async (id, item) => { await accepted.run(id, item); },
        onDispatchedUserTurn: () => sent(),
        steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => pi.isTurnRunning(),
        hasPendingInteraction: () => false, getAgentKind: () => 'pi',
        getSdkSessionId: async () => 'sdk-1', emitProjection: () => {},
      });
      const bridge = createSchedulerQueueBridge({
        coordinator, isSessionBusy: () => pi.isTurnRunning(), getSessionMeta: async () => ({ id: SESSION_ID }),
        getSessionRowSnapshot: mocks.getSessionRowSnapshot, createId: () => 'pi-to-acp', preparations,
        discardWatchers: watchers, discardAcceptedCallback: accepted.discard,
        enqueue: async req => {
          const permissions = { permissionMode: 'auto' as const, planMode: req.inheritTargetPlanMode && saved.planModeEnabled };
          req.onQueuedPermissions?.(permissions);
          accepted.register(req.clientId, () => req.onAccepted(permissions), req.onAcceptedRollback);
          coordinator.enqueue(req.targetSessionId, {
            clientId: req.clientId, text: req.message, persistedContent: req.persistedContent, origin: req.origin,
            model: pi.model, effort: '', permissionMode: 'auto', workingDir: '.',
            createOpts: { agentKind: 'pi', model: pi.model, workingDir: '.', ...permissions,
              userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
            chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent, createdAt: new Date().toISOString() },
          });
        },
      });
      const apply = vi.fn<NonNullable<MakerScheduleRunnerDeps['applyQueuedModelSelection']>>(async (_id, selection) => {
        if (change === 'cold' || change === 'cold-replaced') vi.mocked(harness.maker.getSession).mockReturnValue(undefined);
        else harness.replaceLiveSession(acp.session);
        if (change === 'permission-changed-during-switch' || change === 'mapped') {
          saved.permissionMode = change === 'mapped' ? 'ask' : 'bypassPermissions';
          Object.assign(acp.session, { stablePermissionModeState: { mode: saved.permissionMode, generation: 1 } });
        }
        if (change === 'target-replaced-during-read') {
          mocks.getSessionFsSnapshot.mockImplementationOnce(async () => {
            harness.replaceLiveSession({ ...acp.session } as Session);
            return saved;
          });
        }
        mocks.getSessionProvider.mockReturnValue(selection.providerId);
        mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', ...selection, ...saved });
        return selection;
      });
      const harness = createRunnerHarness(pi, bridge, {
        acquirePendingAgentSwitch: async () => { throw new ScheduledModelSelectionBusyError('busy'); },
        applyQueuedModelSelection: apply,
        admitPluginEngine: async () => ({ model: 'e2e-fast', effort: '', permissionMode: change === 'mapped' ? 'ask' : 'auto' }),
      });
      const ctx = createFireContext();
      const fire = harness.runner.fire(heartbeatSchedule({ recurring: false, agentKind: 'acp', modelAgentKind: 'acp',
        model: 'e2e-fast', providerId: 'plugin-engine:e2e-ready' }), ctx);
      try {
        await vi.waitFor(() => expect(bridge.hasQueuedPrompt(SESSION_ID, 'schedule-hb')).toBe(true));
        expect(apply).not.toHaveBeenCalled();
        settle();
        await vi.waitFor(() => expect(pi.getObservedCurrentTurnTerminal().kind).toBe('done'));
        expect(pi.stablePlanModeState?.enabled).toBe(true);
        expect(pi.getPlanMode()).toBe(false);
        coordinator.onTurnEvent(SESSION_ID, 'done');
        const result = await Promise.race([fire, dispatch]);
        expect(apply).toHaveBeenCalledTimes(1);
        if (change !== 'unchanged' && change !== 'mapped' && change !== 'cold') {
          expect(result).toMatchObject({ deferred: true, deferReason: 'routine-dispatch-invalidated' });
          expect(acp.send).not.toHaveBeenCalled();
          return;
        }
        expect(result).toBeUndefined();
        acp.emit({ type: 'text', data: { text: 'acp-ok', isFinal: true } });
        acp.emit({ type: 'done', data: {} });
        coordinator.onTurnEvent(SESSION_ID, 'done');
        await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID, resultText: 'acp-ok' });
        await vi.waitFor(() => expect(bridge.hasQueuedPrompt(SESSION_ID, 'schedule-hb')).toBe(false));
        expect(acp.send).toHaveBeenCalledTimes(1);
        expect(acp.send).toHaveBeenCalledWith(expect.stringContaining('heartbeat prompt'), { origin: SCHEDULER_TURN_ORIGIN });
      } finally {
        ctx.abortController.abort();
        coordinator.clearSession(SESSION_ID);
        settle();
        finish();
        await pi.close();
        await fire.catch(() => {});
      }
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'dispatches the first queued %s prompt after a completed Pi plan turn', async targetKind => {
      let running = false;
      let armed = true;
      let settle!: () => void;
      const terminal = new Promise<void>(resolve => { settle = resolve; });
      let finish!: () => void;
      const closed = new Promise<void>(resolve => { finish = resolve; });
      const pi = new RealSession({
        id: SESSION_ID, agentKind: 'pi', workDir: '.', permissionMode: 'auto', turnStallMs: 0,
        logger: { ...createLogger(), child() { return this; } } as never,
        capabilities: { planMode: { supported: true } } as never,
        handle: {
          model: 'pi-model', setInteractionResolver() {}, getPlanMode: () => armed,
          getExecutionPlanMode: () => true, isTurnRunning: () => running,
          send: async () => { armed = false; running = true; },
          async *events() {
            yield { source: 'pi', type: 'plan_mode_changed', data: { enabled: false } };
            await terminal;
            running = false;
            yield { source: 'pi', type: 'done', data: { status: 'completed' } };
            await closed;
          },
          close: async () => finish(),
        } as never,
      });
      let sent!: () => void;
      const dispatch = new Promise<void>(resolve => { sent = resolve; });
      const targetModel = targetKind === 'codex' ? 'gpt-5.4' : 'claude-sonnet-4-5';
      const targetProvider = targetKind === 'codex' ? 'openai' : 'anthropic';
      const target = createSessionHarness(async () => ({ accepted: true }));
      Object.assign(target.session, {
        agentKind: targetKind, model: targetModel,
        stablePermissionModeState: { mode: 'auto', generation: 0 },
        stablePlanModeState: { enabled: false, generation: 0 },
      });
      const saved = { permissionMode: 'auto', planModeEnabled: true };
      pi.onEvent(event => {
        if (event.type === 'plan_mode_changed') saved.planModeEnabled = pi.getPlanMode()!;
      });
      await pi.send('plan only', { planMode: true });
      await vi.waitFor(() => expect(saved.planModeEnabled).toBe(false));
      mocks.getSessionFsSnapshot.mockResolvedValue(saved);
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'pi', model: pi.model, ...saved });
      const preparations = new Map<string, SchedulerQueuedPreparation>();
      const watchers = new Map<string, SchedulerQueuedPromptObserver>();
      const accepted = createQueuedAcceptedCallbacks();
      const coordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async (id, text, _opts, sendOpts) => {
          const clientId = sendOpts.persistUserMessage!.clientId;
          await runSchedulerQueuedPreparation(clientId, preparations, () => watchers.delete(clientId));
          await sendOpts.persistUserMessage!.onPersisted?.();
          const content = typeof text === 'string' ? text : text.content;
          if (typeof content !== 'string') throw new Error('Expected a text-only schedule');
          await harness.maker.getSession(id)!.send(content, { origin: sendOpts.origin });
          const result = { kind: 'session-dispatch', source: 'test', dispatched: true } as const;
          await accepted.settle(id, sendOpts, result);
          return result;
        },
        onAcceptedQueuedMessage: async (id, item) => { await accepted.run(id, item); },
        onDispatchedUserTurn: () => sent(),
        steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => pi.isTurnRunning(),
        hasPendingInteraction: () => false, getAgentKind: () => 'pi',
        getSdkSessionId: async () => 'sdk-1', emitProjection: () => {},
      });
      const bridge = createSchedulerQueueBridge({
        coordinator, isSessionBusy: () => pi.isTurnRunning(), getSessionMeta: async () => ({ id: SESSION_ID }),
        getSessionRowSnapshot: mocks.getSessionRowSnapshot, createId: () => `pi-to-${targetKind}`, preparations,
        discardWatchers: watchers, discardAcceptedCallback: accepted.discard,
        enqueue: async req => {
          const permissions = { permissionMode: 'auto' as const, planMode: req.inheritTargetPlanMode && saved.planModeEnabled };
          req.onQueuedPermissions?.(permissions);
          accepted.register(req.clientId, () => req.onAccepted(permissions), req.onAcceptedRollback);
          coordinator.enqueue(req.targetSessionId, {
            clientId: req.clientId, text: req.message, persistedContent: req.persistedContent, origin: req.origin,
            model: pi.model, effort: '', permissionMode: 'auto', workingDir: '.',
            createOpts: { agentKind: 'pi', model: pi.model, workingDir: '.', ...permissions,
              userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
            chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent, createdAt: new Date().toISOString() },
          });
        },
      });
      const apply = vi.fn<NonNullable<MakerScheduleRunnerDeps['applyQueuedModelSelection']>>(async (_id, selection) => {
        harness.replaceLiveSession(target.session);
        mocks.getSessionProvider.mockReturnValue(selection.providerId);
        mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', ...selection, ...saved });
        return selection;
      });
      const harness = createRunnerHarness(pi, bridge, {
        acquirePendingAgentSwitch: async () => { throw new ScheduledModelSelectionBusyError('busy'); },
        applyQueuedModelSelection: apply,
      });
      const ctx = createFireContext();
      const fire = harness.runner.fire(heartbeatSchedule({ recurring: false, agentKind: targetKind,
        modelAgentKind: targetKind, model: targetModel, providerId: targetProvider }), ctx);
      try {
        await vi.waitFor(() => expect(bridge.hasQueuedPrompt(SESSION_ID, 'schedule-hb')).toBe(true));
        expect(apply).not.toHaveBeenCalled();
        settle();
        await vi.waitFor(() => expect(pi.getObservedCurrentTurnTerminal().kind).toBe('done'));
        expect(pi.stablePlanModeState?.enabled).toBe(true);
        expect(pi.getPlanMode()).toBe(false);
        coordinator.onTurnEvent(SESSION_ID, 'done');
        const result = await Promise.race([fire, dispatch]);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(result).toBeUndefined();
        target.emit({ type: 'text', data: { text: `${targetKind}-ok`, isFinal: true } });
        target.emit({ type: 'done', data: {} });
        coordinator.onTurnEvent(SESSION_ID, 'done');
        await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID, resultText: `${targetKind}-ok` });
        await vi.waitFor(() => expect(bridge.hasQueuedPrompt(SESSION_ID, 'schedule-hb')).toBe(false));
        expect(target.send).toHaveBeenCalledTimes(1);
        expect(target.send).toHaveBeenCalledWith(expect.stringContaining('heartbeat prompt'), { origin: SCHEDULER_TURN_ORIGIN });
      } finally {
        ctx.abortController.abort();
        coordinator.clearSession(SESSION_ID);
        settle();
        finish();
        await pi.close();
        await fire.catch(() => {});
      }
    },
  );

  it.each(['running', 'unconfirmed', 'unknown-execution', 'unknown-selection', 'switching', 'rearmed', 'plan-drift',
    'permission-drift', 'missing-row', 'replaced', 'missing-queue-snapshot'] as const)(
    'does not switch Pi to ACP without stable matching authorization: %s', async change => {
      const { session } = createSessionHarness(async () => ({ accepted: true }));
      const mode = change === 'permission-drift' ? 'bypassPermissions' : 'ask';
      const plan = change === 'plan-drift';
      Object.assign(session, {
        agentKind: 'pi', model: 'pi-model',
        getPlanMode: () => change === 'unknown-selection' ? null : plan || change === 'rearmed',
        isTurnRunning: () => change === 'running',
        hasCompletedPiPlanTurn: change !== 'unconfirmed',
        stablePlanModeState: change === 'unknown-execution' ? null : { enabled: true, generation: 1 },
        stablePermissionModeState: change === 'switching' ? null : { mode, generation: 1 },
      });
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'pi', model: session.model });
      const queue = createQueueHarness({ busy: true });
      const apply = vi.fn();
      const harness = createRunnerHarness(session, queue.deps, {
        acquirePendingAgentSwitch: async () => { throw new ScheduledModelSelectionBusyError('busy'); },
        applyQueuedModelSelection: apply,
      });
      const fire = harness.runner.fire(heartbeatSchedule({ recurring: false, agentKind: 'acp', modelAgentKind: 'acp',
        model: 'e2e-fast', providerId: 'plugin-engine:e2e-ready' }), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
      if (change === 'replaced') harness.replaceLiveSession({ ...session } as Session);
      mocks.getSessionFsSnapshot.mockResolvedValue(change === 'missing-row' ? null : { permissionMode: mode, planModeEnabled: plan });
      if (change === 'missing-queue-snapshot') {
        const request = enqueueLast(queue);
        await request.onPreparing!().catch(request.onPreparationFailed);
      } else {
        await queue.accept();
      }
      await expect(fire).resolves.toMatchObject({ deferred: true, deferReason: 'routine-dispatch-invalidated' });
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it.each(['quiet', 'visible', 'other error', 'already deferred', 'already skipped'] as const)(
    'settles a queued deferred ACP admission failure once: %s', async scenario => {
      vi.useFakeTimers();
      const source = createSessionHarness(async () => ({ accepted: true }));
      const target = createSessionHarness(async () => ({ accepted: true }));
      const providerId = 'plugin-engine:antigravity';
      const agentDeviceId = 'remote-test-device';
      const model = 'gemini-4-neon';
      const permissions = { permissionMode: 'ask' as const, planMode: false };
      const saved = { permissionMode: 'ask', planModeEnabled: false };
      Object.assign(source.session, { agentKind: 'codex', model: 'gpt-5.4',
        stablePermissionModeState: { mode: 'ask', generation: 0 },
        stablePlanModeState: { enabled: false, generation: 0 } });
      Object.assign(target.session, { agentKind: 'acp', model, agentDeviceId,
        stablePermissionModeState: { mode: 'ask', generation: 0 } });
      mocks.getSessionFsSnapshot.mockResolvedValue(saved);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active', agentKind: 'codex', providerId: 'openai', model: source.session.model, userSendAt: null,
      });
      mocks.executePreRunHook.mockResolvedValue({ status: 'passed', decision: 'run', exitCode: 0, recheckPending: true,
        timedOut: false, durationMs: 1, stdout: 'CINDY_PRECHECK_OK', stderr: '',
        stdoutTruncated: false, stderrTruncated: false, aborted: false });
      const preparations = new Map<string, SchedulerQueuedPreparation>();
      const watchers = new Map<string, SchedulerQueuedPromptObserver>();
      const admission = Promise.withResolvers<never>();
      const admitPluginEngine = vi.fn(() => admission.promise);
      const sent = vi.fn();
      const finishPreparation = vi.fn();
      let busy = true;
      const coordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async (_id, _text, _opts, sendOpts) => {
          const clientId = sendOpts.persistUserMessage!.clientId;
          try {
            await runSchedulerQueuedPreparation(clientId, preparations, () => watchers.delete(clientId));
          } finally {
            finishPreparation();
          }
          sent();
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        steerToAgent: async () => {}, abortSession: async () => {},
        isTurnRunning: () => busy, hasPendingInteraction: () => false, getAgentKind: () => 'codex',
        getSdkSessionId: async () => 'sdk-1', emitProjection: () => {},
      });
      const bridge = createSchedulerQueueBridge({
        coordinator, isSessionBusy: () => busy, getSessionMeta: async () => ({ id: SESSION_ID }),
        getSessionRowSnapshot: mocks.getSessionRowSnapshot, createId: () => 'deferred-acp',
        preparations, discardWatchers: watchers,
        enqueue: async req => {
          req.onQueuedPermissions?.(permissions);
          coordinator.enqueue(req.targetSessionId, {
            clientId: req.clientId, text: req.message, persistedContent: req.persistedContent, origin: req.origin,
            model: source.session.model, effort: '', permissionMode: 'ask', workingDir: '.',
            createOpts: { agentKind: 'codex', model: source.session.model, workingDir: '.', ...permissions,
              userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
            chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent, createdAt: new Date().toISOString() },
          });
        },
      });
      const apply = vi.fn<NonNullable<MakerScheduleRunnerDeps['applyQueuedModelSelection']>>(async (_id, selection) => {
        harness.replaceLiveSession(target.session);
        mocks.getSessionProvider.mockReturnValue(providerId);
        mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', ...selection, ...saved, agentDeviceId });
        return { ...selection, agentDeviceId };
      });
      const harness = createRunnerHarness(source.session, bridge, {
        acquirePendingAgentSwitch: async () => { throw new ScheduledModelSelectionBusyError('busy'); },
        applyQueuedModelSelection: apply,
        admitPluginEngine,
        hookEnv: () => ({}),
      });
      const quietSettlement = vi.fn();
      const tryQuietRecheckDispatchFailure = vi.fn(async () => {
        if (scenario === 'visible' || quietSettlement.mock.calls.length > 0) return false;
        quietSettlement();
        return true;
      });
      const ctx = { ...createFireContext(), tryQuietRecheckDispatchFailure, deferToCaller: false };
      const fire = harness.runner.fire(heartbeatSchedule({
        recurring: false, agentKind: 'acp', modelAgentKind: 'acp',
        model, providerId, preRunHook: { command: 'node check.mjs' },
      }), ctx);
      const settled = fire.then(value => ({ value }), error => ({ error }));
      const late = scenario === 'already deferred' || scenario === 'already skipped';
      const error = scenario === 'other error'
        ? new Error('plugin engine disabled')
        : new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 10000ms');
      try {
        await vi.waitFor(() => expect(bridge.hasQueuedPrompt(SESSION_ID, 'schedule-hb')).toBe(true));
        expect(apply).not.toHaveBeenCalled();
        busy = false;
        coordinator.onTurnEvent(SESSION_ID, 'done');
        await vi.advanceTimersByTimeAsync(0);
        expect(apply).toHaveBeenCalledOnce();
        expect(admitPluginEngine).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentDeviceId }));
        let priorSettlement: Awaited<typeof settled> | undefined;
        if (late) {
          ctx.deferToCaller = scenario === 'already deferred';
          await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS);
          priorSettlement = await settled;
          expect(priorSettlement).toMatchObject({ value: scenario === 'already deferred'
            ? { deferred: true, deferReason: 'queue-wait-timeout' }
            : { skipped: true, resultText: expect.stringContaining('[QUEUE_WAIT_TIMEOUT]') } });
          expect(harness.notifier.notify).not.toHaveBeenCalled();
          expect(finishPreparation).not.toHaveBeenCalled();
        }
        admission.reject(error);
        await vi.advanceTimersByTimeAsync(0);
        if (late) {
          expect(await settled).toEqual(priorSettlement);
        } else {
          await expect(fire).rejects.toThrow(`schedule route unavailable: ${error.message}`);
        }
        expect(finishPreparation).toHaveBeenCalledOnce();
        expect(sent).not.toHaveBeenCalled();
        expect(harness.notifier.notify).toHaveBeenCalledTimes(scenario === 'visible' || scenario === 'other error' ? 1 : 0);
        expect(tryQuietRecheckDispatchFailure).toHaveBeenCalledTimes(scenario === 'quiet' || scenario === 'visible' ? 1 : 0);
        expect(quietSettlement).toHaveBeenCalledTimes(scenario === 'quiet' ? 1 : 0);
      } finally {
        ctx.abortController.abort();
        coordinator.clearSession(SESSION_ID);
        await settled;
        vi.useRealTimers();
      }
    },
  );

  it('一次性跨引擎显式选择:目标 ACP 会话忙时排队并在出队准备期切到 Codex 执行', async () => {
    const acpSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(acpSession.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    const codexSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(codexSession.session, { agentKind: 'codex', model: 'gpt-6.3-astra' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    let replaceLive!: (next: Session) => void;
    const applyQueuedModelSelection = vi.fn(async (_sessionId, selection) => {
      replaceLive(codexSession.session);
      mocks.getSessionProvider.mockReturnValue(selection.providerId);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        agentKind: 'codex',
        model: selection.model,
        providerId: selection.providerId,
        userSendAt: null,
      });
      return selection;
    });
    const harness = createRunnerHarness(acpSession.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
      availableModels: [{ id: 'gpt-6.3-astra', efforts: ['high', 'max'], defaultEffort: 'high' }],
    });
    replaceLive = harness.replaceLiveSession;

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai-0b90b56c',
        effort: 'max',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(applyQueuedModelSelection).not.toHaveBeenCalled();

    await queue.accept();
    expect(applyQueuedModelSelection).toHaveBeenCalledTimes(1);
    expect(applyQueuedModelSelection).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({
        agentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai-0b90b56c',
        effort: 'max',
      }),
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(codexSession.setEffort).toHaveBeenCalledWith('max');

    codexSession.emit({ type: 'text', data: { text: 'delivered', isFinal: true }, source: 'codex' });
    codexSession.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'delivered',
    });
    expect(harness.notifier.notify).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('一次性跨引擎显式选择:内置切 ACP 且跨引擎规范化 planMode 时放行,用户中途改权限仍拦截', async () => {
    const codexSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(codexSession.session, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      stablePermissionModeState: { mode: 'ask', generation: 0 },
      stablePlanModeState: { enabled: true, generation: 0 },
    });
    const acpSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(acpSession.session, {
      agentKind: 'acp',
      model: 'gemini-4-neon',
      stablePermissionModeState: { mode: 'ask', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
    });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      userSendAt: null,
    });
    mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'ask', planModeEnabled: true });
    const queue = createQueueHarness({ busy: true });
    let replaceLive!: (next: Session) => void;
    const admitPluginEngine = vi.fn(async () => ({ model: 'gemini-4-neon', effort: '' }));
    const applyQueuedModelSelection = vi.fn(async (_sessionId, selection) => {
      replaceLive(acpSession.session);
      mocks.getSessionProvider.mockReturnValue(selection.providerId);
      mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'ask', planModeEnabled: false });
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: selection.providerId,
        userSendAt: null,
      });
      return { ...selection, model: 'gemini-4-neon', fastMode: false };
    });
    const harness = createRunnerHarness(codexSession.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
      admitPluginEngine,
    });
    replaceLive = harness.replaceLiveSession;

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'acp',
        modelAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'plugin-engine:antigravity',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));

    await queue.accept({ permissionMode: 'ask', planMode: true });
    expect(applyQueuedModelSelection).toHaveBeenCalledTimes(1);
    expect(admitPluginEngine).toHaveBeenCalled();

    acpSession.emit({ type: 'text', data: { text: 'acp-ok', isFinal: true } });
    acpSession.emit({ type: 'done', data: {} });
    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'acp-ok',
    });

    const userDriftCodex = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(userDriftCodex.session, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      stablePermissionModeState: { mode: 'bypassPermissions', generation: 1 },
      stablePlanModeState: { enabled: false, generation: 0 },
    });
    const userDriftAcp = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(userDriftAcp.session, {
      agentKind: 'acp',
      model: 'gemini-4-neon',
      stablePermissionModeState: { mode: 'bypassPermissions', generation: 1 },
      stablePlanModeState: { enabled: false, generation: 0 },
    });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      userSendAt: null,
    });
    mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'bypassPermissions', planModeEnabled: false });
    const driftQueue = createQueueHarness({ busy: true });
    let replaceDriftLive!: (next: Session) => void;
    const driftHarness = createRunnerHarness(userDriftCodex.session, driftQueue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection: vi.fn(async (_sessionId, selection) => {
        replaceDriftLive(userDriftAcp.session);
        mocks.getSessionProvider.mockReturnValue(selection.providerId);
        mocks.getSessionRowSnapshot.mockResolvedValue({
          status: 'active',
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: selection.providerId,
          userSendAt: null,
        });
        return { ...selection, model: 'gemini-4-neon', fastMode: false };
      }),
      admitPluginEngine,
    });
    replaceDriftLive = driftHarness.replaceLiveSession;

    const driftPromise = driftHarness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'acp',
        modelAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'plugin-engine:antigravity',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(driftQueue.enqueueCalls).toHaveLength(1));
    await driftQueue.accept({ permissionMode: 'ask', planMode: false });
    await expect(driftPromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      deferred: true,
      deferReason: 'routine-dispatch-invalidated',
    });
  });

  it('一次性跨设备显式选择:本地会话忙时排队并在出队准备期切到远程设备执行', async () => {
    const localSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(localSession.session, { agentKind: 'codex', model: 'gpt-5.4', agentDeviceId: null });
    const remoteSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(remoteSession.session, { agentKind: 'codex', model: 'gpt-6.3-astra', agentDeviceId: 'dev-remote' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: null,
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    let replaceLive!: (next: Session) => void;
    const applyQueuedModelSelection = vi.fn(async (_sessionId, selection) => {
      replaceLive(remoteSession.session);
      mocks.getSessionProvider.mockReturnValue(selection.providerId);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        agentKind: 'codex',
        model: selection.model,
        providerId: selection.providerId,
        agentDeviceId: 'dev-remote',
        userSendAt: null,
      });
      return { ...selection, agentDeviceId: 'dev-remote' };
    });
    const harness = createRunnerHarness(localSession.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
    });
    replaceLive = harness.replaceLiveSession;

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        modelAgentDeviceId: 'dev-remote',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));

    await queue.accept();
    remoteSession.emit({ type: 'text', data: { text: 'remote-ok', isFinal: true }, source: 'codex' });
    remoteSession.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'remote-ok',
    });
  });

  it('一次性跨引擎排队期间过期或归档:不触发引擎切换', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const applyQueuedModelSelection = vi.fn();
    let allowDispatch = true;
    const harness = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
    });

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
      }),
      { ...createFireContext(), canDispatch: () => allowDispatch },
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    allowDispatch = false;
    await queue.accept();
    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      deferred: true,
      deferReason: 'routine-dispatch-invalidated',
    });
    expect(applyQueuedModelSelection).not.toHaveBeenCalled();
  });

  it('一次性跨引擎显式选择:出队切换失败时通知失败且不重复通知', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const applyQueuedModelSelection = vi.fn(async () => {
      throw new Error('MODEL_SELECTION_UNAVAILABLE: gpt-6.3-astra unavailable');
    });
    const harness = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
    });

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const acceptance = queue.accept();
    await expect(firePromise).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE/);
    await acceptance;
    expect(harness.notifier.notify).toHaveBeenCalledTimes(1);
    expect(latestNotifiedRun(harness.notifier)).toMatchObject({
      status: 'failed',
      errorMsg: expect.stringContaining('MODEL_SELECTION_UNAVAILABLE'),
    });
  });

  it('一次性跨引擎显式选择:SSH 远程目标不支持切 Harness 时不排队直接失败并通知', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'claude-code', model: 'claude-opus-4-6', remoteHostId: 'ssh-1' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'cc',
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
      remoteHostId: 'ssh-1',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const applyQueuedModelSelection = vi.fn();
    const harness = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
    });

    await expect(
      harness.runner.fire(
        heartbeatSchedule({
          recurring: false,
          agentKind: 'codex',
          modelAgentKind: 'codex',
          model: 'gpt-6.3-astra',
          providerId: 'openai',
        }),
        createFireContext(),
      ),
    ).rejects.toThrow(/SSH_HARNESS_SWITCH_UNSUPPORTED|current Harness/);
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(applyQueuedModelSelection).not.toHaveBeenCalled();
    expect(harness.notifier.notify).toHaveBeenCalledTimes(1);
  });

  it('循环跨引擎显式选择:即使配置了 applyQueuedModelSelection,会话忙时仍延后不进队列', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const applyQueuedModelSelection = vi.fn();
    const harness = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
    });

    const result = await harness.runner.fire(
      heartbeatSchedule({
        recurring: true,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
      }),
      createFireContext(),
    );
    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      deferred: true,
      deferReason: 'session-running',
    });
    expect(queue.enqueueCalls).toHaveLength(0);
    expect(applyQueuedModelSelection).not.toHaveBeenCalled();
  });

  it('一次性跨引擎显式选择:二次抢锁撞忙竞态也通过队列出队切换成功派发', async () => {
    const acpSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(acpSession.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    const codexSession = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(codexSession.session, { agentKind: 'codex', model: 'gpt-6.3-astra' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: false });
    let replaceLive!: (next: Session) => void;
    const applyQueuedModelSelection = vi.fn(async (_sessionId, selection) => {
      replaceLive(codexSession.session);
      mocks.getSessionProvider.mockReturnValue(selection.providerId);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        agentKind: 'codex',
        model: selection.model,
        providerId: selection.providerId,
        userSendAt: null,
      });
      return selection;
    });
    const acquirePendingAgentSwitch = vi.fn(async () => {
      throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
    });
    const harness = createRunnerHarness(acpSession.session, queue.deps, {
      acquirePendingAgentSwitch,
      applyQueuedModelSelection,
      availableModels: [{ id: 'gpt-6.3-astra', efforts: ['max'], defaultEffort: 'max' }],
    });
    replaceLive = harness.replaceLiveSession;

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai-0b90b56c',
        effort: 'max',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2);

    await queue.accept();
    codexSession.emit({ type: 'text', data: { text: 'race-recovered', isFinal: true }, source: 'codex' });
    codexSession.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({
      sessionId: SESSION_ID,
      resultText: 'race-recovered',
    });
  });

  it('一次性跨引擎显式选择:排队期间目标会话被归档时不触发引擎切换', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'acp', model: 'gemini-4-neon' });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const queue = createQueueHarness({ busy: true });
    const applyQueuedModelSelection = vi.fn();
    const harness = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch: async () => {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      },
      applyQueuedModelSelection,
    });

    const firePromise = harness.runner.fire(
      heartbeatSchedule({
        recurring: false,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
      }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'archived',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'plugin-engine:antigravity',
      userSendAt: null,
    });
    const acceptance = queue.accept();
    await expect(firePromise).rejects.toThrow(/saved session unavailable/);
    await acceptance;
    expect(applyQueuedModelSelection).not.toHaveBeenCalled();
  });

  type BoundTaskStep = 'follow' | 'switch' | 'finish' | 'message' | 'pick' | 'pick for later' | 'fallback' | 'nothing saved' | 'companion change';
  it.each<[string, BoundTaskStep[], number, 'sent' | 'stopped']>([
    ['nothing else happens', [], 0, 'sent'],
    ['another automation takes the task back to its own model first', ['follow'], 1, 'sent'],
    ['another automation switches the task to a different model first', ['switch'], 1, 'sent'],
    ['another automation is due but the queue already moved this prompt to a fallback model', ['follow', 'fallback'], 0, 'sent'],
    ['a message puts the task back on its own model', ['message'], 1, 'sent'],
    ['the person picks another model', ['pick'], 0, 'stopped'],
    ['the person picks another model after another automation finished', ['follow', 'finish', 'pick'], 0, 'stopped'],
    ['the person picks another model with another automation in line', ['follow', 'pick'], 0, 'stopped'],
    ['another automation switches the task the person moved to another model', ['pick', 'switch'], 0, 'stopped'],
    ['the person picks a model for later while another automation has the task', ['switch', 'pick for later'], 1, 'sent'],
    ['no original model had to be saved', ['nothing saved'], 0, 'sent'],
    ['a companion model change is still pending with another automation in line', ['follow', 'companion change'], 0, 'stopped'],
  ])('a one-off that already switched the task keeps its model until dispatch when %s', async (_event, steps, reapplied, result) => {
    const own = { agentKind: 'claude-code' as const, model: 'claude-opus-4-6', providerId: null };
    const chosen = { agentKind: 'claude-code' as const, model: 'claude-sonnet-chosen', providerId: 'chosen-source' };
    const other = 'claude-haiku-other';
    const picked = { ...own, model: 'picked-model' };
    let saved: string | null = null;
    const { session, emit } = createSessionHarness(async () => ({ accepted: true }));
    const moveTo = (route: { model: string; providerId: string | null }, scheduledModelBaseline: string | null) => {
      saved = scheduledModelBaseline;
      Object.assign(session, { model: route.model });
      mocks.getSessionProvider.mockReturnValue(route.providerId);
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'cc', model: route.model,
        providerId: route.providerId, agentDeviceId: null, scheduledModelBaseline, userSendAt: null });
    };
    moveTo(own, null);
    let scopes = 0;
    const lend = (route: { model: string; providerId: string | null }) => moveTo(route, saved ?? JSON.stringify({
      ...own, model: session.model, scopeId: `scope-${++scopes}`, agentDeviceId: null, effort: null, fastMode: false }));
    let held = 0;
    const apply = vi.fn<NonNullable<MakerScheduleRunnerDeps['applyQueuedModelSelection']>>(async (_id, selection) => {
      lend(selection);
      return selection;
    });
    const queue = createQueueHarness({ busy: false });
    const enqueue = queue.deps.enqueuePrompt;
    queue.deps.enqueuePrompt = async request => {
      expect(held).toBe(0);
      return enqueue(request);
    };
    const { runner } = createRunnerHarness(session, queue.deps, {
      acquirePendingAgentSwitch: async (_id, _signal, selection) => {
        held++;
        const release = () => { held--; };
        if (selection && steps.includes('nothing saved')) moveTo(selection, null);
        else if (selection) lend(selection);
        else if (saved) moveTo(JSON.parse(saved), null);
        return selection ? { release, selection } : release;
      },
      applyQueuedModelSelection: apply,
    });
    const permissions = { permissionMode: 'ask' as const, planMode: false };
    const dispatch = async (index: number, reason?: 'model-switched') => {
      const request = queue.enqueueCalls[index]!;
      request.onQueuedPermissions?.(permissions);
      try { await request.onPreparing?.(reason); }
      catch (error) { request.onPreparationFailed?.(error); return; }
      await Promise.resolve(request.onAccepted(permissions)).catch(error => {
        if (!(error instanceof AcceptedCallbackDispatchCancelled)) throw error;
      });
    };
    const finish = (index: number) => emit({ type: 'done', data: { text: `done ${index}` }, source: 'claude-code',
      turnOrigin: queue.enqueueCalls[index]!.origin });
    const first = runner.fire(heartbeatSchedule({ recurring: false, modelAgentKind: 'claude-code', modelAgentDeviceId: '', ...chosen }), createFireContext());
    void first.catch(() => {});
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    let second: ReturnType<typeof runner.fire> | undefined;
    for (const step of steps) {
      if (step === 'follow' || step === 'switch') {
        second = runner.fire(heartbeatSchedule({ id: 'schedule-other', recurring: false,
          ...(step === 'switch' ? { modelAgentKind: 'claude-code', model: other, providerId: 'other-source' } : {}) }), { ...createFireContext(), runId: 'run-other' });
        await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(2));
        expect(session.model).toBe(step === 'switch' ? other : own.model);
      }
      if (step === 'finish') {
        await dispatch(1);
        finish(1);
        await expect(second).resolves.toMatchObject({ sessionId: SESSION_ID });
        second = undefined;
      }
      if (step === 'message') moveTo(own, null);
      if (step === 'pick') moveTo(picked, null);
      if (step === 'companion change') moveTo(picked, JSON.stringify({
        ...own, pendingBotProfileVersion: 2, scopeId: 'scope-companion', agentDeviceId: null, effort: null, fastMode: false }));
      if (step === 'pick for later') moveTo({ model: session.model, providerId: 'other-source' }, JSON.stringify({ ...JSON.parse(saved!), ...picked }));
      if (step === 'fallback') moveTo(chosen, JSON.stringify({ ...own, scopeId: 'scope-fallback', agentDeviceId: null, effort: null, fastMode: false }));
    }
    const beforeDispatch = session.model;

    await dispatch(0, steps.includes('fallback') ? 'model-switched' : undefined);

    expect(apply).toHaveBeenCalledTimes(reapplied);
    if (result === 'stopped') {
      await expect(first).rejects.toThrow('Scheduled model route changed before queued dispatch');
      expect(session.model).toBe(beforeDispatch);
    } else {
      expect(session.model).toBe(chosen.model);
      finish(0);
      await expect(first).resolves.toMatchObject({ sessionId: SESSION_ID });
    }
    if (second) {
      await dispatch(1);
      if (steps.includes('switch')) expect(session.model).toBe(other);
      finish(1);
      await expect(second).resolves.toMatchObject({ sessionId: SESSION_ID });
    }
    expect(held).toBe(0);
  });

  it.each([
    ['another automation', true, 'applied'],
    ['a message returning to its own model', true, 'applied'],
    ['the person, with another automation in line', true, 'deferred'],
    ['the person, with no other automation', false, 'deferred'],
  ] as const)('a one-off waiting for its model meets an Agent replaced by %s', async (by, overlaps, result) => {
    const own = { agentKind: 'claude-code' as const, model: 'claude-opus-4-6', providerId: null };
    const chosen = { agentKind: 'claude-code' as const, model: 'claude-sonnet-chosen', providerId: 'chosen-source' };
    const { session } = createSessionHarness(async () => ({ accepted: true }));
    const moveTo = (route: { agentKind: string; model: string; providerId: string | null }, scheduledModelBaseline: string | null) =>
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: route.agentKind === 'claude-code' ? 'cc' : route.agentKind,
        model: route.model, providerId: route.providerId, agentDeviceId: null, scheduledModelBaseline, userSendAt: null });
    moveTo(own, null);
    const queue = createQueueHarness({ busy: true });
    const apply = vi.fn<NonNullable<MakerScheduleRunnerDeps['applyQueuedModelSelection']>>(async () => {
      throw new ScheduledModelSelectionBusyError('stop here');
    });
    const { runner, replaceLiveSession } = createRunnerHarness(session, queue.deps, {
      acquirePendingAgentSwitch: async () => { throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn'); },
      applyQueuedModelSelection: apply,
    });
    const schedule = { recurring: false, modelAgentKind: 'claude-code' as const, modelAgentDeviceId: '', ...chosen };
    const first = runner.fire(heartbeatSchedule(schedule), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    const others = new AbortController();
    if (overlaps) {
      void runner.fire(heartbeatSchedule({ ...schedule, id: 'schedule-other' }), { ...createFireContext(), runId: 'run-other', signal: others.signal }).catch(() => {});
      await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(2));
    }
    replaceLiveSession({ ...session } as Session);
    const lent = JSON.stringify({ ...own, scopeId: 'scope', agentDeviceId: null, effort: null, fastMode: false });
    if (by === 'another automation') moveTo({ agentKind: 'codex', model: 'other-model', providerId: 'other-source' }, lent);
    else if (by.startsWith('the person')) moveTo({ agentKind: 'codex', model: 'picked-model', providerId: 'picked-source' }, null);
    const request = queue.enqueueCalls[0]!;
    request.onQueuedPermissions?.({ permissionMode: 'ask', planMode: false });
    await request.onPreparing?.().catch(error => request.onPreparationFailed?.(error));

    expect(apply).toHaveBeenCalledTimes(result === 'applied' ? 1 : 0);
    if (result === 'deferred') await expect(first).resolves.toMatchObject({ deferred: true, deferReason: 'routine-dispatch-invalidated' });
    else await expect(first).rejects.toThrow('SESSION_RUNNING');
    others.abort();
  });
});
