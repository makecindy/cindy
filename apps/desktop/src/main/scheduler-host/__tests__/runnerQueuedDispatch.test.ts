import { ScheduleQueueInterruptedError } from '@cindy/maker-scheduler';
/**
 * 心跳撞忙排队派发(fireHeartbeatViaQueue)单测。
 *
 * 背景(2026-07-14 实踩,会话 0686cfa0):心跳 fire 撞上绑定会话正忙时,旧路径
 * 要么盲发(遇 maker-core isTurnRunning 误报空闲会把 prompt 注入运行中的 turn),
 * 要么只静默顺延。新路径把 prompt 作为排队消息入 coordinator 队列(UI 可见、
 * 可删除),drain 派发(onAccepted)后沿用既有 run 结果捕获/通知链路。
 *
 * 覆盖:
 *  - 撞忙 → enqueuePrompt(text 带 firedAt 上下文和静默协议后缀 /
 *    persistedContent 是原始 prompt / origin=scheduler),不直发 session.send、
 *    不自行 createMessage
 *  - accepted → 等 turn done → success run 带 resultText
 *  - 同 schedule 已有排队项 → 顺延(deferred),不重复入队
 *  - 排队项被丢弃(用户删除)→ run 以含 aborted 的错误收尾
 *  - pause/delete abort → removeQueuedPrompt 撤项
 *  - 会话空闲也走 coordinator，和普通聊天共享恢复生命周期
 */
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
import { INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS } from '../../maker-ipc/interruptedTurnAutoResume.js';

import { Session as RealSession } from '@cindy/maker-core';
import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import { SCHEDULER_RUN_ID_VENDOR_OPTION } from '@cindy/maker-scheduler';
import type { FireContext, Logger, Notifier, Schedule, ScheduleRun, Scheduler } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import { withQuietRunArchive } from '../quietRunArchive.js';
import {
  resolveScheduledModelSelection,
  ScheduledModelSelectionBusyError,
} from '../../maker-ipc/scheduledModelSelection';
import { createScheduledSessionBootstrap } from '../../maker-ipc/scheduledSessionBootstrap';
import {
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
  setSessionProvider: vi.fn(),
  hydrateSessionProvider: vi.fn(),
  setSessionFastMode: vi.fn(),
  setSessionEffort: vi.fn(),
  executePreRunHook: vi.fn(),
  movedTask: vi.fn(),
  isSessionInTurn: vi.fn(() => false),
}));

const sharedProduction = vi.hoisted(() => ({
  backfill: undefined as typeof import('../runners/_shared').backfillSessionMeta | undefined,
}));

// 只有声明了 preRunHook 的用例会走到这里；其它用例不调用。
vi.mock('../pre-run-hook', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pre-run-hook')>()),
  executePreRunHook: mocks.executePreRunHook,
}));

vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: mocks.getSessionProvider,
  hasSessionProvider: () => mocks.getSessionProvider() !== null,
  setSessionProvider: mocks.setSessionProvider,
  hydrateSessionProvider: mocks.hydrateSessionProvider,
}));

vi.mock('../../maker-host/session-effort-store.js', () => ({
  setSessionFastMode: mocks.setSessionFastMode,
  setSessionEffort: mocks.setSessionEffort,
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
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
import { withScheduleLock } from '../scheduleLock';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.desktop.js';
import { GitSnapshotCoordinator } from '../../git-snapshot/gitSnapshotCoordinator.js';
import { SnapshotOperationDeadlineError } from '../../utils/operationBudget.js';
import { createSchedulerQueueBridge, prepareQueuedPromptSnapshot, type SchedulerQueuedPromptObserver } from '../../maker-ipc/schedulerQueueBridge.js';
import { createInputEnqueueHarness, createUsageLimitedTurnErrorHarness } from '../../maker-ipc/__tests__/inputEnqueueHarness.js';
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
      // 生产 Session 会给当前 schedule turn 的每个事件补 turnOrigin；fake 默认
      // 复刻该边界，个别归属测试可在 event 上显式覆盖为 user / 其它 run。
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
  /** 模拟 drain 派发:触发最近一次入队项的 onAccepted。取消异常按生产 coordinator 的
   * 回滚分支吞掉(见 acceptedCallbackRunner),让用例继续观察 run 结局。 */
  accept(permissions?: { permissionMode?: string; planMode?: boolean }): Promise<void>;
  /** 同上但不吞 AcceptedCallbackDispatchCancelled,供取消语义的回归用例断言。 */
  acceptRaw(permissions?: { permissionMode?: string; planMode?: boolean }): Promise<void>;
  /** 模拟排队项被丢弃(用户删除 / abort 撤项)。 */
  discard(): void;
  /** 模拟普通自动续跑最终仍失败。 */
  failAutoResume(error?: string): void;
  startQuotaWait(): void;
  resumeQuotaWait(): boolean;
}

function createQueueHarness(opts: {
  busy: boolean;
  hasQueued?: boolean;
  /** enqueuePrompt 返回 duplicate(权威去重命中,如恢复快照后发现同任务项)。 */
  enqueueDuplicate?: boolean;
  /** enqueuePrompt 返回 retry(崩溃恢复快照未成功读回,去重做不了)。 */
  enqueueRetry?: boolean;
  /** remove 时是否触发 onDiscarded(默认 true;false 模拟项已转 recovery 的 no-op)。 */
  removeTriggersDiscard?: boolean;
  /** isPromptTracked 的返回(默认 true)。 */
  tracked?: () => boolean;
  /**
   * true = coordinator 在 enqueuePrompt **resolve 之前**就 drain 并调用 onAccepted。
   * 复刻「目标会话在入队前的 await 期间恰好空闲」这条既有注释明确允许的顺序。
   */
  acceptBeforeEnqueueResolves?: boolean;
  /** runner 收到 terminal error 时，普通自动续跑是否已接管。 */
  autoResumePending?: () => boolean;
  /** shared reconnect replacement is in flight for this scheduler item. */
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
        // 与真实 coordinator.remove 对齐:pending 项被移除触发 onDiscarded;
        // 项已转 activeTurn/recovery 时 remove 是 no-op(removeTriggersDiscard=false)。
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
    /** 绑定会话 meta 里的 effort(= 排队路径的 baseline.effort);默认 undefined。 */
    metaEffort?: string;
    /** 绑定会话 meta 里的 Fast 状态(= Pi bridge 派发前应同步的值)。 */
    metaFastMode?: boolean;
    /** 绑定会话 meta 里的 model；默认沿用 Claude fixture。 */
    metaModel?: string;
    /** 停用轴裁决桩(缺省 = 不裁决,与生产未接线时一致)。 */
    checkModelRoute?: MakerScheduleRunnerDeps['checkModelRoute'];
    acquirePendingAgentSwitch?: MakerScheduleRunnerDeps['acquirePendingAgentSwitch'];
    prepareModelPreferences?: MakerScheduleRunnerDeps['prepareModelPreferences'];
    resolveModelSelection?: MakerScheduleRunnerDeps['resolveModelSelection'];
    bootstrapSession?: MakerScheduleRunnerDeps['bootstrapSession'];
    applyPiModelSelectionUnderLock?: MakerScheduleRunnerDeps['applyPiModelSelectionUnderLock'];
    admitPluginEngine?: MakerScheduleRunnerDeps['admitPluginEngine'];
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
    on: vi.fn((listener: MakerEventListener) => {
      makerListeners.add(listener);
      return () => makerListeners.delete(listener);
    }),
    // issue #456:排队派发路径也按所选模型 efforts reconcile effort;测试经 availableModels 注入能力。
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
    checkModelRoute: opts.checkModelRoute,
    acquirePendingAgentSwitch: opts.acquirePendingAgentSwitch,
    prepareModelPreferences: opts.prepareModelPreferences,
    applyPiModelSelectionUnderLock: opts.applyPiModelSelectionUnderLock ?? (async (_id, model, providerId) => {
      await liveSession.setModel(model, { providerId });
      mocks.getSessionProvider.mockReturnValue(providerId);
      return { status: 'applied' as const };
    }),
    resolveModelSelection: opts.resolveModelSelection,
    admitPluginEngine: opts.admitPluginEngine,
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
  mocks.setSessionProvider.mockReset();
  mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'ask', planModeEnabled: false });
  mocks.movedTask.mockReset();
});

describe('MakerScheduleRunner queued dispatch (busy bound session)', () => {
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

  // Unit: a terminal agent event alone used to mark the automation successful even when delivery failed.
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

  it.each([
    { result: '  NO_REPLY  ', group: true, stop: true },
    { result: 'The literal NO_REPLY is documented', group: true, stop: false },
    { result: 'NO_REPLY', group: false, stop: false },
  ])('settles a Feishu-bound run with Cindy delivery=$group: $result', async ({ result, group, stop }) => {
    const feishu = await import('../feishuDelivery.js');
    const cindy = await import('../cindyGroupDelivery.js');
    const match = vi.spyOn(feishu, 'scheduledFeishuTarget').mockReturnValue('official');
    const finishFeishu = vi.fn(async () => undefined);
    const finishCindy = vi.fn(async () => undefined);
    const beginFeishu = vi.spyOn(feishu, 'beginScheduledFeishuDelivery').mockResolvedValue({ finish: finishFeishu, release: vi.fn() });
    const groupId = '20000000-0000-4000-8000-000000000100';
    const beginCindy = vi.spyOn(cindy, 'beginScheduledCindyGroupDelivery').mockResolvedValue({
      targetRoute: { groupId, sender: 'assistant', threadRootId: null, botId: null, implicit: false },
      finish: finishCindy, advancePersistentBinding: vi.fn(),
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
      expect(finishFeishu).toHaveBeenCalledExactlyOnceWith(stop ? '' : result, stop);
      if (group) expect(finishCindy).toHaveBeenCalledExactlyOnceWith(stop ? '' : result, stop);
      else expect(beginCindy).not.toHaveBeenCalled();
      if (stop) expect(notifier.notify).not.toHaveBeenCalled();
    } finally { beginCindy.mockRestore(); beginFeishu.mockRestore(); match.mockRestore(); }
  });

  // #10802 / unit: before accept there is no Session event listener. The
  // scheduler must settle from the queued failure callback, not its later poll.
  // Only the real typed snapshot deadline is handed to #10834's backoff recovery;
  // its resend and exhaustion are covered by the persisted-recovery tests below.
  // #10161 / unit: with recovery disabled, the same stalled journal receipt
  // must reach the run's failure details as an unsent message.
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
      getLastUserPrompt: vi.fn(), createShadowSavepoint: vi.fn(), createShadowMarker: vi.fn(),
      oneShot: vi.fn(), logger: { ...createLogger(), debug: vi.fn() },
    });
    const vendorSend = vi.fn();
    const persisted = vi.fn();
    // Mirrors the production hook: only the local preparation reason is eligible.
    const takeOver = vi.fn(() => ({ sessionTotal: 1, attempt: 1, maxAttempts: 3 }));
    const coordinator = new AgentInputCoordinator({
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
    // Observe the thrown result consumed by the engine to persist this same run.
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
        // The same run waits for the backoff resend; nothing reached the vendor.
        expect(takeOver).toHaveBeenCalledOnce();
        expect(coordinator.isAutoResumePending(SESSION_ID)).toBe(true);
        expect(vendorSend).not.toHaveBeenCalled();
        expect(persisted).toHaveBeenCalledOnce();
        return;
      }
      expect(coordinator.isAutoResumePending(SESSION_ID)).toBe(false);
      expect(takeOver).not.toHaveBeenCalled();
      if (outcome === 'unknown-send') h.emit({ type: 'error', data: { message: 'Snapshot operation deadline exceeded' }, source: 'claude-code' });
      // Existing liveness fallback also settles a session cleared by the user.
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

  // #10802 / #10658 merge regression, unit: runner.fire must keep either error
  // source, prefer the explicit recovery cause, and redact the final run history.
  // Existing tests covered each source separately, without fallback redaction.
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

  // #10803 / unit: unlike the synthetic queue below, this crosses persistence,
  // the failing hook, the real recovery timer, callback transfer and runner gates.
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
        // Production budgets throw the typed error; plain text never authorizes recovery.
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

  // Review P1 / unit: the real IPC Continue input starts with planMode=false.
  // Connect that handler and coordinator to the real runner so the accepted
  // permission gate, rather than a mocked enqueue, decides vendor dispatch.
  // #10802 merge regression: manual Continue bypasses enqueuePrompt, but a
  // persisted snapshot failure must still settle its original run immediately.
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

  // Review P1: a resumed old run must serialize with the same schedule's
  // ordinary runner; cancellation while queued must never create a turn.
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

  // App-exit regression / unit: a passed precheck may become idle after partial
  // effects. Recovery must continue the saved conversation and keep its run id.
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

  // PR #7104 / unit: retrying an old message must still yield to the human,
  // even though its persisted send-time sorting key no longer advances.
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

  // #7044 / unit: the backing schedule is manual, but its caller (deferToCaller) owns its
  // retries. Unlike existing queue-busy cases, a recent user turn must yield
  // after a passed precheck without queuing a prompt or starting the model.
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

  // 2026-10-23 regression, unit tier: a follow-owner run queued behind an
  // override must refresh its route at dispatch, not keep the enqueue-time
  // automation model. Earlier queue cases had no deferred owner preference.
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

  // #9642 / PR #11375 P1, unit: effort/Fast-only overrides still inherit the
  // owner's route after preparation lands a pending choice, not its queue snapshot.
  it.each([
    { effort: 'high' as const },
    { fastMode: false },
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
        expect(hasOverride).toBe(true);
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
    expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(SESSION_ID, override.fastMode ?? true);
    if (override.effort) expect(h.setEffort).toHaveBeenLastCalledWith(override.effort);
    expect(opts.prepareModelPreferences).toHaveBeenCalledOnce();
  });

  // #9642 / unit: queued preparation precedes the send transaction's route apply.
  // Direct-send Busy coverage did not exercise this dispatchGate consumer.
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

  // Standard regression for PR #11549: exercise fire and the real dispatch callbacks.
  // The direct-send fixture bypassed both queue admission points for a fresh ACP task.
  // #15587: an admitted explicit model may be missing from a fresh session.
  // Assert the run's failure reason and lack of dispatch through runner.fire (unit).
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

  // User report 2026-11-25: the GitHub plugin's PR follow-up (bindToCurrentSession, no model)
  // failed every round on an Antigravity task with PLUGIN_ENGINE_UNSUPPORTED. Through runner.fire
  // and the real dispatch callbacks, the run must become a queued message in that task on its own
  // engine and model, idle or busy. Minimal input: target row agent_kind='acp', schedule saved with
  // agentKind='claude-code' as the plugin skill writes it. Unit tier.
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
    const outcome = runner.fire(heartbeatSchedule(), ctx).then(result => ({ result }), error => ({ error }));
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    expect(queue.enqueueCalls[0]).toMatchObject({ sessionId: SESSION_ID, persistedContent: 'PR #971 heartbeat prompt' });
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await outcome).toMatchObject({ result: { sessionId: SESSION_ID } });
    expect(ctx.onTurnActive).toHaveBeenCalledOnce();
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(h.session.setModel).not.toHaveBeenCalled();
    expect(prepareModelPreferences).toHaveBeenCalledWith(SESSION_ID, false);
    // Admitted on the task's own route before queueing and again at dispatch.
    expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    expect(admitPluginEngine).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'acp-plugin:test:engine', model: 'plugin-model',
    }));
  });

  // Review on #12734: each run is a new paid turn, so an engine or model the user turned off while
  // the run was queued must stop it before dispatch, without changing the task's model, and the
  // failure must reach the user's configured notifications.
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
    // Review on #12734: the engine's ordinary failure path does not notify, so the runner must.
    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: expect.stringContaining('model turned off') });
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(h.session.setModel).not.toHaveBeenCalled();
  });

  // Same entry: a legacy model-only choice (without modelAgentKind) cannot guess a harness on a
  // plugin-engine task and still fails visibly before anything is queued.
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

  // 2026-11-26 (方案 B + Greptile P1): a bound automation with explicit modelAgentKind='acp'
  // closes the previous live session during performSessionAgentSwitch and leaves the target plugin
  // to lazy-start at send time. onPreparing must verify the persisted route while live is absent,
  // then onAccepted verifies the newly started live plugin session before vendor dispatch. Unit tier.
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
          // Simulate performSessionAgentSwitch closing the old session and deferring plugin startup to send.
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
      // onPreparing runs BEFORE sendTransaction lazy-creates the plugin session (liveSession is still undefined).
      await req.onPreparing?.();
      // Simulate sendTransaction lazy-creating the plugin session from DB before onAccepted.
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

  // Discriminating test: if the persisted route changes while the plugin session is closed before
  // onPreparing, preparation must still fail closed before lazy-create. Unit tier.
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

  // Symmetric path: a follow-task queued run on a session temporarily running on 'acp' must still
  // invoke prepareModelPreferences(sessionId, false) in onPreparing so the saved baseline restores.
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

  // 2026-11-26: follow-task queued runs on a remote plugin-engine task admit against that computer's
  // catalog before enqueue and again onAccepted, and fail closed if the task moved to another computer.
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

    // Device drift while queued must fail closed before vendor dispatch.
    const queue2 = createQueueHarness({ busy: true });
    const { runner: runner2 } = createRunnerHarness(h.session, queue2.deps, { admitPluginEngine });
    const drifted = runner2.fire(heartbeatSchedule({ model: undefined, modelAgentKind: undefined }), createFireContext())
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(queue2.enqueueCalls).toHaveLength(1));
    Object.assign(h.session, { agentDeviceId: 'other-mac' });
    await queue2.accept();
    expect(String(await drifted)).toContain('Scheduled model route changed');
  });

  // 2026-11-26: a bound automation switching an ordinary task onto a remote plugin engine passes
  // modelAgentDeviceId through selection, onPreparing, onAccepted, and admission.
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

  // 2026-11-26 (#13003 / PR #13254): a PR follow-up bound to a scheduler-created
  // plugin-engine task (source='scheduler', agent_kind='acp') must run both when
  // following the task's own model and when overriding to an explicit built-in or
  // plugin model, while persistentSession=true targeting an ACP task stays refused.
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

    // 1. Follow-task run on source='scheduler' ACP task succeeds.
    const followTask = runner.fire(
      heartbeatSchedule({ model: undefined, modelAgentKind: undefined }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'done', data: {} });
    expect(await followTask).toMatchObject({ sessionId: SESSION_ID });

    // 2. Persistent schedule targeting an ACP task runs on the same plugin engine via queue.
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

    // 3. Explicit built-in override on source='scheduler' ACP task switches and dispatches.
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
    // A fresh handle was already created on this route. The store and queue
    // baseline must agree before acceptance checks for credential changes.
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

  // Unit regression (2026-11-16): fire -> host bootstrap -> both queue callbacks.
  // Existing group tests only exercised direct sends; a fresh local group picking
  // a remote member failed before dispatch. Assert the run outcome and stored
  // source, including different member provider IDs, without changing preferences.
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
        // The trusted startup funnel returns the final route, after allocation
        // and any startup failover, through its caller-owned options.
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

  // Exercise the real fire and both queue boundaries after releasing a bound model lease.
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

  // Reproduce a local Codex thread relink between enqueue and lazy startup.
  // The queue prepares before the send transaction recreates the missing handle.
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

  // Review regression (integration): the previous matrix only kept the same live
  // location. An identical provider/model on another device must never receive
  // this run. Exercise both preparation and accepted-before-vendor boundaries.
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
    // Let an incorrectly accepted send finish so the assertion reports success
    // vs failure instead of merely timing out on the pre-fix implementation.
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

      // 入队参数:发送正文带 firedAt 上下文与静默协议后缀,落库/展示用原始
      // prompt，不隐藏普通任务的自动指令，origin=scheduler。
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
      // 不直发、不自行落库(coordinator drain 负责)。
      expect(harness.send).not.toHaveBeenCalled();
      expect(mocks.createMessage).not.toHaveBeenCalled();
      // 排队等待仍属于当前 Desktop turn，不能被未来的 scheduler turn
      // 提前标成 headless，否则当前 turn 的插件设置卡会被错误抑制。
      expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
      expect(isUnattendedTurn(SESSION_ID)).toBe(false);

      // drain 派发 → runner 挂 turn 监听 → done 收尾。
      await queue.accept();
      expect(harness.setVendorOptions).toHaveBeenCalledWith({
        [SCHEDULER_RUN_ID_VENDOR_OPTION]: 'run-q1',
      });
      await vi.waitFor(() => expect(harness.listenerCount()).toBe(1));
      expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(true);
      // 无人值守标记与 headless 同时生效：本轮的任何提问都按系统收口处理。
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
      // listener 已摘干净,不泄漏。
      expect(harness.listenerCount()).toBe(0);
      expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
      expect(isUnattendedTurn(SESSION_ID)).toBe(false);
      expect(harness.setVendorOptions).toHaveBeenLastCalledWith({
        [SCHEDULER_RUN_ID_VENDOR_OPTION]: undefined,
      });
      expect(harness.vendorOptions[SCHEDULER_RUN_ID_VENDOR_OPTION]).toBeUndefined();
      // 收尾通知照常(未静默场景)。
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
    // 这轮在 plan 模式下被自动拒绝了一次计划审批。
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

    // First async question unsilences the run; a second question in the same turn is a no-op.
    noteUnattendedAsyncQuestionOpened(SESSION_ID);
    noteUnattendedAsyncQuestionOpened(SESSION_ID);
    expect(notifyRun).toHaveBeenCalledTimes(1);
    expect(notifyRun).toHaveBeenCalledWith('run-q1', { reason: 'async-question' });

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

    // turn 结束(done)后会话立刻可接用户下一条消息,而 run 还在等通知落地。
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await vi.waitFor(() => expect(isUnattendedTurn(SESSION_ID)).toBe(false));
    // ghost-setup 标记仍按 fire 生命周期存在,两者互不影响。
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
    // Session 在上一 turn 终态后会清 origin；此时 standalone 用户/compact 事件
    // 不能被仍在等待的 schedule waiter 误收。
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
    // 同一失败 turn 的配对 done 不能把 schedule run 提前收成成功。
    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await Promise.resolve();
    expect(harness.listenerCount()).toBe(1);
    // autoResume 尚未结束时，权威 run context 必须继续留在 session 上。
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

  // Unit regression: runner.fire + the registered terminal handler. The old
  // reconnect test never exercised a usage-limit from a still-live direct run.
  // Minimal input: one accepted Schedule turn, terminal quota error, usable group.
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
      inputCoordinator: { scheduledQuotaOrigin: () => undefined, getProviderGroupSwitchHoldId: () => null },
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
      // The registered callback must consume the real shared guard: progress
      // resets consecutive failures, but cannot reset the human episode cap.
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

  // Unit, PR #12569: an old group/reset lookup must not fail a later run on
  // the same session. Single-run quota tests could not expose this ownership race.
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
      inputCoordinator: { scheduledQuotaOrigin: () => undefined, getProviderGroupSwitchHoldId: () => null },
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
    pending.delete(SESSION_ID); // Original run cancelled/taken over while its lookup was in flight.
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
    expect(current?.usageLimitToken).toBe(tokenB + 1); // The owning entry still accepts its rearmed token.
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

  // Quota waits may last days: use the engine's existing queue-wait contract,
  // which releases capacity and excludes the run from the no-progress watchdog.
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
      // The same run remains queued until capacity is actually available.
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

      // 真实 auto-resume 的最短退避远大于配对 done 窗口；替代 Session 由 Maker
      // 用同一业务 id lazy rebuild，runner 只跟随既有生命周期。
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

      // 配对 done 晚于优化窗口到达时，仍应以 run claim 为准，不得提前 finish。
      await vi.advanceTimersByTimeAsync(251);
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });
      expect(harness.listenerCount()).toBe(1);

      // 生产路径在恢复 turn 的 pre-vendor 边界清除旧 claim。
      autoResumePending = false;
      // terminal error 后 Session 已清 origin；旧 attempt 的配对 done 即使迟到到
      // pre-vendor 窗口，也不能被当成新续跑的完成事件。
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

  // #10658: exercise fire -> accepted queue -> production waiter and its failure
  // notification. Existing recovery tests checked only the generic prefix.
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
    // Detached instances and other turns must not replace this run's detail.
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

    // 退避中没有活动 vendor turn；abort 必须直接撤销接管并结束 waiter。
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

    // Production clears the previous claim at the resumed turn's pre-vendor
    // boundary. A synchronous deterministic error does not create a new claim.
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
    vi.mocked(maker.getSession).mockReturnValueOnce(undefined);
    await queue.accept();
    expect(transaction).toHaveBeenCalledWith(SESSION_ID, 'new-model', 'byom-b',
      { model: 'old-model', providerId: 'byom-a' },
      { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true });
    h.emit({ type: 'done', data: {}, source: 'pi' });
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  // A host deferral can also arrive during the final route check, after preparation.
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
      // Let the negative case settle, too, so its runner cannot leak across tests.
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

    // provider-thread-relink closes the old instance before the replacement
    // is visible to the scheduler. The replacement is ready by acceptance.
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
      'set_model rejected',
    );
    // Preparation failed before a send reservation existed; do not abort another turn.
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

  // #12544 / unit: 一次性自动触发绑定忙碌的本机会话并显式指定模型时,旧实现十几毫秒
  // 就记 SESSION_RUNNING 失败、把 schedule 标成 expired —— 提示词从未派发,用户也补跑
  // 不了。修复:本轮保留,走现有排队窗口(30 分钟);会话空闲后由排队派发在取得发送锁
  // 时应用本轮的来源/模型/强度,恰好投递一次。
  //
  // - 生产入口与可观察结果:MakerScheduleRunner.fire(一次性 heartbeat)—— 运行历史里
  //   这一轮不是 failed,而是会话空闲后照常送达(会话里出现这条提示词)。
  // - Bug 依据:#12544(一次性自动化 + 显式模型 + 目标会话在跑 turn)。
  // - 现有覆盖缺口:runnerDefer.test.ts 覆盖「能顺延」与「send 阶段抛 SESSION_RUNNING」;
  //   「入队前的撞忙预检 + 不能顺延」这条分支没有用例(上面那条只钉了 recurring 的顺延)。
  // - 最小失败输入:recurring:false + modelAgentKind/model 齐全 + 会话正忙。
  // - tier:unit(内存 host + 假 session + 假队列);等待用假时钟推进,不真实睡。
  it('一次性触发撞上忙碌会话:保留本轮进排队窗口,空闲后按本轮模型恰好投递一次', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    const queue = createQueueHarness({ busy: true });
    const acquirePendingAgentSwitch = vi.fn(async () => {
      // 会话正忙 → 任务切换流程按设计不抢占当前回合(绑定自动化遇忙顺延的规则)。
      throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
    });
    const { runner } = createRunnerHarness(h.session, queue.deps, {
      acquirePendingAgentSwitch,
      availableModels: [{ id: 'gpt-6.2-astra', efforts: ['high'], defaultEffort: null }],
    });

    const firePromise = runner.fire(
      heartbeatSchedule({
        recurring: false, // 一次性:引擎不会重试这一轮 → 不能顺延
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'high',
      }),
      createFireContext(),
    );

    // 保留本轮:提示词进会话队列,恰好一次(旧实现这里是十几毫秒就记 failed)。
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    expect(acquirePendingAgentSwitch).toHaveBeenCalled();
    // 等待期间不改用户回合的配置,也不发送。
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();

    // 会话空闲后由排队派发在取得发送锁时应用本轮的来源/模型/强度。
    await queue.accept();
    expect(h.setModel).toHaveBeenCalledWith('gpt-6.2-astra');
    expect(h.setEffort).toHaveBeenCalledWith('high');
    expect(mocks.setSessionProvider).toHaveBeenCalledWith(SESSION_ID, 'openai');

    h.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
    // 仅投递一次。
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

      // 窗口耗尽:历史里说明是等待超时、提示词未派发(可用「立即运行」补跑)。
      await expect(firePromise).resolves.toMatchObject({
        sessionId: SESSION_ID,
        skipped: true,
        resultText: expect.stringContaining('[QUEUE_WAIT_TIMEOUT]'),
      });
      // 超时后即使会话恢复空闲也不迟发。
      await queue.accept();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.setModel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('跨引擎的显式选择排队路径应用不了:维持原语义(可见失败,不排队)', async () => {
    // 排队派发只热同步来源/模型/强度,跨引擎切换只有任务切换流程做得了 ——
    // 那种情况不排队,避免用错引擎把提示词发出去。
    const h = createSessionHarness(async () => ({ accepted: true })); // 会话是 claude-code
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

  // #12544 review / unit: 本轮显式配了速度但没配 Fast 时,「标准速度」也是一个
  // 显式选择(与构造 selection.fastMode 同口径):留空不是「不变」。漏下发就会按
  // 会话原来的 Fast 跑 —— 成本与行为都跟配置对不上。
  //
  // - 生产入口与可观察结果:MakerScheduleRunner.fire(一次性 heartbeat)—— 排队派发
  //   在取得发送锁时把本轮的速度下发到会话(会话的 Fast 开关被真的关掉)。
  // - 依据:本轮显式选了模型/来源(Fast 的归一化与直发路径同口径:false = 标准速度)。
  // - 现有覆盖缺口:租约路径的 Fast 下发有覆盖(keep the resolved selection 矩阵),
  //   「租约没拿到、排队窗口热同步」这条没有 —— 修复前它把 false 折成 undefined。
  // - 最小失败输入:一次性 + modelAgentKind/model + 会话正忙 + schedule 不带 fastMode。
  // - tier:unit(内存 host + 假 session + 假队列);不真实睡。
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
    // 标准速度(false)也要显式下发。
    expect(setFastMode).toHaveBeenCalledWith(false);
    h.emit({ type: 'done', data: {}, source: 'codex' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  // #12544 review / unit: Fast 应用失败时不能照旧速度发出去,更不能把没生效的值
  // 回填进落库的任务信息(运行态与落库对不上)。
  //
  // - 生产入口与可观察结果:MakerScheduleRunner.fire(一次性 heartbeat)—— 这一轮
  //   明确失败(run 拒绝),没有落到会话上的 Fast 值也不进落库。
  // - 依据:本轮显式配了速度,应用不上就是「没按配置跑」;落库回填必须与运行态一致。
  // - 现有覆盖缺口:租约路径的 Fast 失败有覆盖(blocks queued dispatch … fast-failed),
  //   排队热同步这条没有 —— 修复前它只记日志就继续,还把没生效的值回填了。
  // - 最小失败输入:一次性 + 显式模型 + 会话正忙 + setFastMode 抛错。
  // - tier:unit(内存 host + 假 session + 假队列)。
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
    // 没生效的值不许回填:落库的任务信息不能与运行态对不上。
    expect(
      mocks.backfillSessionMeta.mock.calls.some(
        call => (call[2] as { fastMode?: unknown } | undefined)?.fastMode !== undefined,
      ),
    ).toBe(false);
  });

  // #12544 review / unit: 排队窗口最长 30 分钟,期间用户可能把会话迁到另一台电脑 ——
  // 那样排队派发会把提示词发到本轮没选的位置上。派发前必须重新核对引擎与位置。
  //
  // - 生产入口与可观察结果:MakerScheduleRunner.fire(一次性 heartbeat)—— 排队派发
  //   在准备边界核对出位置变了,这一轮明确失败,提示词没有发到另一台电脑。
  // - 依据:本轮显式选了本机的引擎/位置,租约路径用 resolvedSelection 围栏守着,
  //   排队热同步这条没有围栏 —— 修复前会用新的 live 照发。
  // - 现有覆盖缺口:租约路径的「位置变了」有覆盖(rejects a changed Agent location),
  //   排队热同步这条没有。
  // - 最小失败输入:一次性 + 显式模型 + 会话正忙 + 等待期间 live.agentDeviceId 变化。
  // - tier:unit(内存 host + 假 session + 假队列)。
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
    // 等待期间用户把会话迁到了另一台电脑。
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

  // #12544 review / unit: 本轮显式选的模型应用不上时不能照旧模型发出去 ——
  // 用户选的是本轮的模型,静默换成会话当前模型就是「没按配置跑」。
  //
  // - 生产入口与可观察结果:MakerScheduleRunner.fire(一次性 heartbeat)—— 这一轮
  //   明确失败,没有按会话当前模型把提示词发出去。
  // - 依据:本轮显式选了模型;租约路径有 resolvedSelection 围栏(应用不上就失败),
  //   排队热同步这条修复前只记日志就按 live.model 继续发。
  // - 现有覆盖缺口:租约路径的「应用不上」有覆盖(blocks queued dispatch …),
  //   排队热同步这条没有。
  // - 最小失败输入:一次性 + 显式模型 + 会话正忙 + setModel 抛错。
  // - tier:unit(内存 host + 假 session + 假队列)。
  it('一次性排队派发:本轮的模型应用失败就不发出去(不按会话当前模型跑)', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.4' });
    h.setModel.mockRejectedValue(new Error('model unavailable'));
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
    await expect(firePromise).rejects.toThrow(/model selection could not be applied/i);
  });

  // #12544 review / unit: 租约因会话繁忙被拒后,会话可能在等待期间空闲下来 ——
  // 这时本轮的显式选择还没落到会话上,不能带着它掉进直发路径(那会丢掉本轮解析出的
  // 路由,拿 schedule 的原始值去跑)。修复:重新取一次租约,拿到就按本轮路由直发。
  //
  // - 生产入口与可观察结果:MakerScheduleRunner.fire(一次性 heartbeat)—— 直发用的是
  //   租约解析出的本轮路由(含 Fast),不是 schedule 的原始值。
  // - 依据:租约被拒时本轮选择尚未落到会话上;租约路径的围栏依赖 resolvedSelection,
  //   修复前这一轮带着未应用的选择直发(丢掉本轮解析出的路由)。
  // - 现有覆盖缺口:「租约被拒 → 会话空闲 → 重新取租约」这条分支没有用例。
  // - 最小失败输入:一次性 + 显式模型 + 首次取租约抛忙错 + 之后会话空闲。
  // - tier:unit(内存 host + 假 session + 假队列)。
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
        busy = false; // 会话在等待租约期间空闲下来
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      }
      // 真实租约会把这轮路由落到会话上(这里复刻这一半)。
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
    // 租约被拒后会话空闲 → 重取租约(而不是带着未应用的选择直发)。
    await vi.waitFor(() => expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2));
    // 直发路径用的是租约解析出的本轮路由(含 Fast),不是 schedule 的原始值。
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

  // Unit: run a real busy heartbeat through the queue bridge, coordinator and
  // accepted callback before the vendor boundary. Former mixed-pool sessions
  // compared their logical OpenAI provider against the API thread's identity.
  // The same fix must not authorize a revoked reservation or a changed route.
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
    // 快路径 hasQueuedPrompt 没看到(重启后内存队列空),恢复快照后 enqueuePrompt
    // 权威去重命中 → 与快路径同语义顺延,不留双份排队项(review P1)。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, enqueueDuplicate: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const result = await runner.fire(heartbeatSchedule(), createFireContext());
    expect(result).toMatchObject({ deferred: true });
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('unblocks the dispatch wait on abort even when remove cannot trigger onDiscarded', async () => {
    // 排队项已转入 activeTurn/recovery 时 removeQueuedPrompt 是 no-op(无 onDiscarded
    // 回调),abort 必须直接解锁派发等待,否则 pause/delete 后 run 永久挂 running。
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
    // 存活探测:coordinator 的静默放弃路径(新输入顶掉 recovery / 清会话)不发
    // onDiscarded,靠轮询发现项消失后收口,防 run 永久挂起(review P1)。这是用户自己的
    // 输入或停止接管了队列，与 onDiscarded 一样按中断（错误文案含 aborted）记，不记成失败。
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
    // 恢复快照读回失败期间不能做持久化去重 → 不入队,顺延本次 fire(review P1)。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, enqueueRetry: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    const result = await runner.fire(heartbeatSchedule(), createFireContext());
    expect(result).toMatchObject({ deferred: true });
    expect(queue.enqueueCalls.length).toBe(0);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('cancels the late accepted dispatch after schedule pause/delete without aborting the session', async () => {
    // pause/delete 撞上"项已转 activeTurn、尚未 accept"的窗口时,removeQueuedPrompt 是
    // no-op,coordinator 仍可能调用 onAccepted —— 此时抛取消信号,本轮在 vendor dispatch
    // 前收口,不需要也不应该用 Session.abort() 关闭用户会话(review P2 / #6931)。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
    const { runner, maker } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    ctx.abortController.abort();
    await expect(firePromise).rejects.toThrow(/abort/i);

    // coordinator 稍后仍调用了 onAccepted(晚到)→ 取消这次派发,但不 abort 会话。
    await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    expect((maker as unknown as { getSession: () => Session }).getSession).toBeDefined();
    expect(
      (harness.session as unknown as { abort: ReturnType<typeof vi.fn> }).abort,
    ).not.toHaveBeenCalled();
    // 不再挂 turn 监听(run 已收口)。
    expect(harness.listenerCount()).toBe(0);
    expect(isHeadlessGhostSetupTurn(SESSION_ID)).toBe(false);
  });

  it('applies schedule model override to the live session at dispatch-accept time', async () => {
    // 任务编辑器选的模型在排队派发时刻热同步(accept 回调运行于 vendor dispatch
    // 之前,setModel 对本 turn 生效),不再被排队轮静默忽略(review P2)。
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
    const deleteUnusedIfUntouched = vi.fn(async () => {});
    const wrapped = withQuietRunArchive(runner, {
      targetStatus: async () => 'archived',
      isRunSilenced: () => false,
      archiveIfUntouched,
      deleteUnusedIfUntouched,
      warn: vi.fn(),
    });
    const ctx = createFireContext();
    const fire = wrapped.fire(
      heartbeatSchedule({
        targetSessionId: fresh ? undefined : SESSION_ID,
        workingDir: '/work',
        // 新建会话的任务没接默认模型解析;显式给模型,本用例只关心 Stop 收口。
        ...(fresh ? { model: 'claude-opus-5-5' } : {}),
      }),
      ctx,
    );
    await vi.waitFor(() => expect(queue.enqueueCalls).toHaveLength(1));
    await queue.accept();
    await enqueueLast(queue).onAcceptedRollback?.('cancelled-before-dispatch');
    await expect(fire).resolves.toMatchObject({ sessionId: SESSION_ID, skipped: true });
    if (fresh) {
      expect(deleteUnusedIfUntouched).toHaveBeenCalledExactlyOnceWith(SESSION_ID, ctx.firedAt);
      expect(archiveIfUntouched).not.toHaveBeenCalled();
    } else {
      expect(deleteUnusedIfUntouched).not.toHaveBeenCalled();
      expect(archiveIfUntouched).toHaveBeenCalledExactlyOnceWith(SESSION_ID, ctx.firedAt, null);
    }
    expect(harness.listenerCount()).toBe(0);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('fails the run (no hang) when dispatch is rolled back after accept', async () => {
    // accepted 之后未派发，但没有明确取消原因：保留技术失败处理。
    // register 的 sendToAgent 包装层保证调用 onAcceptedRollback —— runner 经
    // postAcceptFailed 通道收口为失败,不会挂在 turnFinished 上(review P1 佐证)。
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
    // 排队等待期间用户在聊天里切了模型:路由比较必须以派发时刻的 live.model 为
    // 基准,schedule 显式选择仍要覆盖回来(review P2)。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps);

    // schedule.model 与 fire 时刻的 meta.model 相同(claude-opus-4-6)……
    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'claude-opus-4-6' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    // ……但排队期间用户把会话切到了别的模型。
    (harness.session as unknown as { model: string }).model = 'claude-sonnet-5';
    await queue.accept();
    expect(harness.setModel).toHaveBeenCalledWith('claude-opus-4-6');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('clamps the queued heartbeat effort to model capability before setEffort / backfill (issue #456)', async () => {
    // 忙会话最常走的排队分支:schedule.effort=max 但绑定模型仅到 xhigh → 派发时刻
    // 必须 clamp 到 xhigh 再 setEffort,不把模型不支持的档透给上游(直发路径的 reconcile
    // 在此分支之前 return、覆盖不到,#456 回归点)。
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

    // model 与 baseline(meta.model=claude-opus-4-6)相同 → 不触发 setModel,隔离 effort 断言。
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

    // high 受支持 → 原样下发,不被 clamp 改动。
    expect(harness.setEffort).toHaveBeenCalledWith('high');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('clamps queued effort to the running model when setModel fails (PR #479 review)', async () => {
    // 排队派发时 setModel 被拒 → turn 仍停在 live.model(claude-opus-4-6,桩里支持 max);
    // effort 必须按 live.model clamp = max,而不是按没切成功的 targetModel(仅到 xhigh)。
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

    expect(harness.setModel).toHaveBeenCalledWith('capped-xhigh-model'); // 尝试切(被拒)
    // live.model 仍是 claude-opus-4-6(支持 max)→ effort 按它 clamp = max,不套用 targetModel 的 xhigh。
    expect(harness.setEffort).toHaveBeenCalledWith('max');
    expect(harness.setEffort).not.toHaveBeenCalledWith('xhigh');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('停用轴终检:setModel 失败回退 live.model 且它已被停用 → 派发前失败收口(PR #744 R22)', async () => {
    // 上方裁决对象是 targetModel(启用),但 setModel 被拒后 turn 实际跑在 live.model
    // (claude-opus-4-6,期间被停用)。缺终检时该 turn 照发 = 继续经停用路由扣费。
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

    expect(harness.setModel).toHaveBeenCalledWith('claude-opus-4-8'); // 尝试切(被拒)
    // 终检按实际运行路由 (live.model, 落地来源) 裁决 → reject → run 失败收口,turn 被中断。
    await expect(firePromise).rejects.toThrow(/disabled in settings/);
    expect(checkModelRoute).toHaveBeenCalledWith('claude-code', 'claude-opus-4-6', null);
    expect(harness.setEffort).not.toHaveBeenCalled(); // 终检在 effort 下发之前拦截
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
    // follow-session:schedule 无显式 model(沿用会话模型)但覆盖 effort=max。排队等待期间用户
    // 把会话切到只到 xhigh 的模型 → 本轮不 setModel、turn 跑在 live.model。effort 必须按 live.model
    // clamp(=xhigh),而不是按 enqueue 时的陈旧 baseline 模型(仍支持 max)—— 否则 max 透给已 capped
    // 的实际运行模型被上游拒。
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

    // 无显式 model(follow-session),仅覆盖 effort=max。
    const firePromise = runner.fire(heartbeatSchedule({ effort: 'max' }), createFireContext());
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    // 排队期间用户把会话切到 capped 模型。
    (harness.session as unknown as { model: string }).model = 'capped-xhigh-model';
    await queue.accept();

    expect(harness.setModel).not.toHaveBeenCalled(); // 无显式 model → 不切
    // runtimeModel 取 live.model(capped-xhigh-model)→ max clamp 到 xhigh,不套用陈旧 baseline 的 max。
    expect(harness.setEffort).toHaveBeenCalledWith('xhigh');
    expect(harness.setEffort).not.toHaveBeenCalledWith('max');

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('does not clamp/apply a followed effort from the stale enqueue-time baseline (PR #479 review)', async () => {
    // follow-effort(schedule.effort 留空)+ 显式换 model 到 capped:排队路径不能拿 enqueue 时刻的
    // baseline.effort(可能已被用户在等待期改过)去 clamp 后 setEffort —— 会覆盖用户的新选择。
    // 无 live effort getter 拿不到当前真实值 → 遵循「follow 且当前值不可知 → 不动 effort」→ 不 setEffort。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaEffort: 'max', // enqueue 时刻 baseline.effort = max(陈旧)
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

    // 换 model(显式)到 capped,但 effort 留空(follow)。
    const firePromise = runner.fire(
      heartbeatSchedule({ model: 'capped-xhigh-model' }),
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('capped-xhigh-model'); // 显式 model 照常切
    // effort 留空(follow)→ 不拿陈旧 baseline(max)clamp 出 xhigh 硬塞给会话,setEffort 完全不调。
    expect(harness.setEffort).not.toHaveBeenCalled();

    harness.emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
  });

  it('reapplies explicit queued effort even when the clamp equals the stale baseline (PR #479 review)', async () => {
    // 显式 effort=max 在 capped 模型上 clamp 成 xhigh,恰好 == 上一次 fire 已 backfill 的 baseline.effort。
    // 不能因「== baseline」就 skip:baseline 是 enqueue 时刻快照,用户可能在排队期把 live effort 调低;
    // 显式档必须每次派发都重申(setEffort 幂等),否则这一 turn 会跑用户的低档而非 schedule 的显式档。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true });
    const { runner } = createRunnerHarness(harness.session, queue.deps, {
      metaEffort: 'xhigh', // baseline.effort = 上次 fire backfill 的 clamp 值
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
      heartbeatSchedule({ model: 'capped-xhigh-model', effort: 'max' }), // 显式 model + 显式 effort
      createFireContext(),
    );
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    expect(harness.setModel).toHaveBeenCalledWith('capped-xhigh-model');
    // 显式 effort clamp 成 xhigh,即便 == baseline 也重申一遍,不被陈旧比较 skip。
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

// ── 排队等待:不占执行槽 + 有上限 ────────────────────────────────────────────
// 2026-07-29 事故:目标会话长时间不空闲(用户在长对话里 / 那个任务自己卡死),队列
// 永不 drain,`await dispatchGate` 永不 settle —— 4 个心跳 run 各挂 3.5 小时,占满
// 全部执行槽,其余定时任务全部停摆。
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
      return true; // 有空槽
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
      return r ? false : true; // 要槽被拒；站下时正常复位
    };

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
    await queue.accept();

    // 与撞忙顺延同语义:不留可见失败,下次到点重新排队
    await expect(firePromise).resolves.toMatchObject({ deferred: true });
    // 被拒后必须补一次 reclaimSlot=false 复位记账，否则引擎侧永远算它「不占槽」
    expect(ends).toEqual([true, false]);
    // turn 在 vendor dispatch 之前就被掐掉
    expect(harness.session.abort).not.toHaveBeenCalled();
  });

  // 2026-12-04 线上回归：每轮新建的独立会话与空闲绑定会话刚走入 coordinator 异步 drain 时
  // 若误调 onQueueWaitStart 让出槽位，并发打满瞬间会被其它任务抢走槽位并在几十毫秒后因
  // slot unavailable 被取消顺延，留下 0 消息孤儿会话进收件箱「待处理」。
  it.each([
    { label: '新建独立每轮会话', schedule: () => heartbeatSchedule({ targetSessionId: undefined, persistentSession: false, workingDir: '/work', model: 'claude-opus-4-6' }) },
    { label: '空闲绑定心跳会话', schedule: () => heartbeatSchedule() },
  ] as const)('$label 走 coordinator 立即派发时不释放执行槽，并发打满也不会误顺延', async ({ schedule }) => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();
    const onQueueWaitStart = vi.fn();
    const endQueueWait = vi.fn(() => false); // 模拟并发槽已满，若错放槽位将无法抢回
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
    // 撤项对已转 activeTurn 的项是 no-op，coordinator 仍可能之后调 onAccepted。
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      // removeTriggersDiscard=false 模拟「项已转 activeTurn，remove 是 no-op」
      const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await expect(firePromise).resolves.toMatchObject({ deferred: true });

      // 超时之后 coordinator 才 drain 到它
      await queue.accept();
      expect(harness.session.abort).not.toHaveBeenCalled();
      // 迟到派发不得真的发出 prompt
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
      // 走到上限:轮询在下一拍发现超时 → 撤项 + 顺延
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );

      await expect(firePromise).resolves.toMatchObject({ deferred: true });
      expect(queue.removeCalls).toEqual([{ sessionId: SESSION_ID, clientId: 'client-1' }]);
      // 离开等待必须配对上报(reclaimSlot=false),否则引擎侧的槽位记账会漏
      expect(started).toBe(1);
      expect(ends).toEqual([false]);
      expect(harness.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pause/delete during onAccepted cancels the pending send without aborting the session', async () => {
    // onAccepted 第一行就把 dispatched 置 true；pause/delete 若在之后的
    // bind/routing/权限快照 await 中到达，onAbort 必须只取消 send reservation，
    // 不能走整会话 abort。这里让第一次权限快照读取（onAccepted 内部）触发 abort，
    // 精确复刻该窗口，而不是在进入 fireHeartbeatViaQueue 之前就 abort。
    const harness = createSessionHarness(async () => ({ accepted: true }));
    const queue = createQueueHarness({ busy: true, removeTriggersDiscard: false });
    const { runner } = createRunnerHarness(harness.session, queue.deps);
    const ctx = createFireContext();

    const firePromise = runner.fire(heartbeatSchedule(), ctx);
    // 这条拒绝会在 queue.acceptRaw() 内同步触发。先登记消费方，避免测试自己把
    // 预期错误留到下一拍才观察，造成 PromiseRejectionHandledWarning。
    const fireRejected = expect(firePromise).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

    let snapshotCalls = 0;
    mocks.getSessionFsSnapshot.mockImplementation(async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) ctx.abortController.abort();
      return { permissionMode: 'ask', planModeEnabled: false };
    });

    await queue.acceptRaw();

    // 修复前这里永不 settle(fire 挂死);修复后以"用户中断"收口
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
    // 排队上限用壁钟量"等了多久",而机器睡觉时定时器不跑、壁钟照走:睡够 30 分钟醒来
    // 第一拍就会撤掉一条完全健康的排队 prompt(review #944 第十六轮 P1)。
    vi.useFakeTimers();
    try {
      const harness = createSessionHarness(async () => ({ accepted: true }));
      const queue = createQueueHarness({ busy: true });
      const { runner } = createRunnerHarness(harness.session, queue.deps);

      const firePromise = runner.fire(heartbeatSchedule(), createFireContext());
      await vi.waitFor(() => expect(queue.enqueueCalls.length).toBe(1));

      // 先正常等一拍,建立轮询基准
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      // 合盖睡 8 小时:壁钟跳,定时器没有按比例推进
      vi.setSystemTime(Date.now() + 8 * 3_600_000);
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_TRACK_POLL_MS);
      // 睡着的时间不算数 → 不得撤项
      expect(queue.removeCalls).toEqual([]);

      // 醒来后正常派发,照常跑完
      await queue.accept();
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });
      await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(queue.removeCalls).toEqual([]);
    } finally {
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

      // 一路清醒:每拍的真实间隔都等于轮询间隔,额度正常累加
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS + QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await settled;
      expect(queue.removeCalls).toEqual([{ sessionId: SESSION_ID, clientId: 'client-1' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  // #8351: unit, real runner.fire; existing coverage only required an arbitrary failure.
  // A never-accepted once prompt must retain timeout/cause/recovery, not an Agent failure.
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
      // Withdrawal must also prevent a late coordinator acceptance from dispatching.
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
      // 快到上限时派发被接受
      await vi.advanceTimersByTimeAsync(
        QUEUED_DISPATCH_MAX_WAIT_MS - QUEUED_DISPATCH_TRACK_POLL_MS,
      );
      await queue.accept();
      // 再跨过上限:已 dispatched,轮询早退,不得撤项
      await vi.advanceTimersByTimeAsync(QUEUED_DISPATCH_MAX_WAIT_MS);
      harness.emit({ type: 'done', data: {}, source: 'claude-code' });

      await expect(firePromise).resolves.toMatchObject({ sessionId: SESSION_ID });
      expect(queue.removeCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('排队超时后迟到的 accept:有 live 会话时取消这次派发且不 abort 会话', async () => {
    // 取消通道是 AcceptedCallbackDispatchCancelled:它运行在 Session.send 的 onAccepted
    // 链里,被 runAcceptedCallback 原样上抛,send 在 vendor dispatch 前收场,coordinator
    // 干净回滚。Session.abort() 会走用户 Stop 的整会话中断链,不能用来撤销单次派发
    // (#6931)。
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

      // 迟到的 accept 通过取消信号回滚,但不得关闭用户会话
      await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      expect(harness.session.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('排队超时后迟到的 accept:拿不到 live 会话时抛错让 coordinator 回滚', async () => {
    // 没有 live 就没有"取消 send reservation"这个手段,正常返回等于放行 —— coordinator
    // 紧接着把 turn 交给 vendor,产生一次没人跟踪、还可能与顺延重试重叠的执行
    // (review #944 第八轮 P1)。此时只能抛错。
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

      // 会话此刻已不在内存里(ephemeral 关闭 / 进程重建)
      (maker.getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
      // 必须是 AcceptedCallbackDispatchCancelled:普通 Error 会被 runAcceptedCallback
      // 当成副作用失败吞掉,turn 照样发出去(review #944 第十一轮 P1)。
      await expect(queue.acceptRaw()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      await expect(queue.acceptRaw()).rejects.toThrow(/SEND_CANCELLED_BEFORE_DISPATCH/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accept 早于入队 resolve 时,不得把已在执行的 run 标成 queued(review 第四轮)', async () => {
    // 目标会话在 metadata / 崩溃恢复 await 期间恰好空闲 → coordinator 可以在
    // enqueuePrompt resolve 之前就 drain 并 onAccepted。此时 run 已经在执行,若还
    // 无条件切进 'queued',它会永久不计入 maxConcurrentRuns、也被排除在卡死守卫外。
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

    // 关键断言:从未进入纯等待 —— run 全程占着槽（它确实一直在执行）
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

/**
 * 2026-10-13 真机：伙伴后台任务会话按发起时的 Auto 落库，但首次派发经 lazy-resume 以
 * bypass 启动。绑定它的 PR 心跳在排队受理时读到「落库 Auto ≠ 运行态 Full access」，
 * 每轮按 routine-dispatch-invalidated 顺延并撤销派发，9 个心跳共顺延四千余次。
 * 运行态权限用真实 maker-core Session 的稳定快照，库内值与排队项沿用生产形态。
 */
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

  // Replaces the renderer's signature-text scan: a real fresh runner must not
  // broadcast until production backfill has persisted the sidebar metadata.
  // Unit: hold one in-memory DB write, observe the public session-bound callback.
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

  // Local QA 2026-10-21: an explicit model on an ordinary bound schedule caused
  // routing backfill to overwrite Auto with Full Access, then cancel dispatch.
  // Existing queue tests stubbed the backfill and missed its persisted result.
  // Unit tier: real runner.fire + production backfill, minimal in-memory DB sink.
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

  /** 触发一次排队心跳并按落库值受理；返回 fire 的结局（resolve 值或 reject 原因）。 */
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

    // 前两次可能只是落库与运行态之间的先后差：照旧静默顺延。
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

    // 第三次起：可见失败，走既有失败通知；文案逐次一致，通知侧才能去重。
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
    // 每次都在 vendor dispatch 前取消，从未真正执行。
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

    // 真实恢复：运行态被改回落库的 Auto（等同按保存档位重建后的会话）。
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

    // 再次失配从头计数：重新出现的第一次仍是静默顺延。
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
    // 引擎写进 run 行的就是 onPreRunHookCompleted 收到的对象；通知带的必须是同一份。
    expect(latestNotifiedRun(notifier).preRunHookResult).toBe(recorded.at(-1));
    expect(latestNotifiedRun(notifier).preRunHookResult).toMatchObject({
      stderr: 'gate warning on stderr',
    });
  });

  // 「连续」只算同一运行实例上、同一组落库 / 运行态取值的稳定失配；中间夹着别的结论就重新计数。
  it('restarts the count when a transient invalidation interrupts the streak', async () => {
    const harness = createSessionHarness(async () => ({ accepted: true }));
    withRuntimePermission(harness, 'bypassPermissions');
    const queue = createQueueHarness({ busy: true });
    const { runner, notifier } = createRunnerHarness(harness.session, queue.deps);
    const stable = Object.getOwnPropertyDescriptor(harness.session, 'stablePermissionModeState')!;

    for (let round = 1; round <= 2; round += 1) await fireAndAccept(runner, queue);
    // 一次切换在途：读不到稳定快照，不是同一个失配结论。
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
    // 切换在途：会话给不出稳定快照，属于会自行收敛的临时状态。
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

  // 修复只让「本来一致」的任务能派发；排队期间真实发生的变化仍必须在 vendor dispatch 前拦下。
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
      // 受理途中（读取权限快照时）Maker 换了运行实例：本次受理拿到的旧实例不能再派发。
      const replacement = createSessionHarness(async () => ({ accepted: true }));
      withRuntimePermission(replacement, 'auto');
      mocks.getSessionFsSnapshot.mockImplementationOnce(async () => {
        f.replaceLiveSession(replacement.session);
        return persisted;
      });
    }
    // 排队项仍是入队时从库里读出的 auto / false。
    await queue.accept(queuedFromRow);

    expect(await fire).toMatchObject({ sessionId: SESSION_ID, deferred: true });
    expect(harness.session.abort).not.toHaveBeenCalled();
    expect(ctx.onTurnActive).not.toHaveBeenCalled();
    expect(f.notifier.notify).not.toHaveBeenCalled();
    expect(harness.listenerCount()).toBe(0);
  });

  // 测试价值
  // - 生产入口与可观察结果：MakerScheduleRunner.fire 在绑定会话已存在同 schedule 的排队消息时，直接顺延并带上 deferReason='already-queued'，不再重复启动 preRunHook 子进程。
  // - Bug／规则依据：修复绑定任务排队期间每 90 秒重复跑 preRunHook（如 PR gate 轮询 GitHub API）随后立即 already-queued 顺延的无效空转。
  // - 现有覆盖缺口：既有 already-queued 用例未声明 preRunHook，无法拦截 preRunHook 先于排队去重执行的顺序回归。
  // - 最小失败输入与 tier：unit，hasQueued=true + preRunHook 的普通绑定定时任务调用 runner.fire，断言 deferred=true、deferReason='already-queued' 且 executePreRunHook 0 次调用。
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

  // 测试价值
  // - 生产入口与可观察结果：MakerScheduleRunner.fire 在绑定目标会话正在运行 turn、或 pr-status watch / 显式模型选择撞忙时，
  //   在执行 preRunHook 之前直接返回 deferred(session-running / user-active / queue-restore-pending)，executePreRunHook 0 次调用。
  // - Bug／规则依据：修复 prFollowWatch 忙态顺延每 60s 重复执行 pr-heartbeat-gate.mjs 全量快照打爆 GitHub GraphQL 配额；
  //   docs/dev-rules/server-channel-review.md。
  // - 现有覆盖缺口：既有测试仅覆盖 already-queued 在 preRunHook 之前短路，未覆盖目标会话 running turn 与 pr-status/显式模型撞忙路径。
  // - 最小失败输入与 tier：unit，isSessionInTurn=true / pr-status trigger + busy queue / explicit model + busy queue，断言 deferred=true 且 preRunHook 0 次调用。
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
