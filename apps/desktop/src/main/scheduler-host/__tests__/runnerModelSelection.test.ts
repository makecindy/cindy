/**
 * MakerScheduleRunner 模型选择回归测试。
 *
 * 背景（2026-06 实际线上踩坑）：
 *   1. 任务编辑器空 model 时 UI 显示 availableModels[0]（Opus 4.8），但 runner 的
 *      defaultModelFor 兜底硬编码成了上一代（Opus 4.7）—— 用户"看着选了 4.8 实际跑 4.7"。
 *   2. heartbeat（持续会话）模式 runner 只读绑定 session 的 meta.model，schedule.model
 *      被静默忽略 —— 用户在任务里改模型永远不生效。
 *
 * 防回归点：
 *   - 非 heartbeat：schedule.model 透传；空时兜底 claude-sonnet-4-6 / gpt-5.5
 *     （成本保守,故意不跟对话的 Opus 默认;必须与 renderer useScheduleForm.ts
 *     schedulerFallbackModel 同步）。
 *   - heartbeat：schedule.model 显式设置时优先于 meta.model，并通过 session.setModel
 *     同步给运行时（覆盖 maker.createSession 复用 active session 忽略 opts.model 的路径）
 *     + backfillSessionMeta 落库；schedule.model 留空才沿用 meta.model，且不触发 setModel。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';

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

import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import type { FireContext, Logger, Notifier, Schedule } from '@cindy/maker-scheduler';
import {
  setCodexAppliedCustomProviderRoutes,
  type CodexCustomProviderRoute,
} from '../../maker-host/codex-custom-provider-route.js';

const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  rewindPersistedUserMessageAfterClear: vi.fn(),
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
  isSessionInTurn: vi.fn(),
}));

vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: mocks.getSessionProvider,
  setSessionProvider: mocks.setSessionProvider,
  hydrateSessionProvider: mocks.hydrateSessionProvider,
}));

vi.mock('../../maker-host/session-effort-store.js', () => ({
  setSessionFastMode: mocks.setSessionFastMode,
  setSessionEffort: mocks.setSessionEffort,
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
  rewindPersistedUserMessageAfterClear: mocks.rewindPersistedUserMessageAfterClear,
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

vi.mock('../runners/_shared', () => ({
  backfillSessionMeta: mocks.backfillSessionMeta,
}));

import { MakerScheduleRunner } from '../runner.desktop';
import * as billingHolds from '../billingHolds.js';
import { resolveTeammateScheduleModel } from '../teammateScheduleModel';
import { __testing as projectAutomation } from '../project-automation-loader';
import { scheduleCreateToRow, schedulePatchToRow, scheduleToCamel } from '../../localDb/mapper';
import {
  applyScheduledModelSelection,
  assertScheduledHarnessSupported,
  createScheduledModelScope,
  createScheduledModelSelectionResolver,
  resolveScheduledModelSelection,
} from '../../maker-ipc/scheduledModelSelection';
import type { ProviderView } from '@cindy/model-providers';
import { Scheduler, type ScheduleStorage } from '@cindy/maker-scheduler';

type SessionSendOptions = Parameters<Session['send']>[1];
type SendImpl = (
  message: Parameters<Session['send']>[0],
  opts?: SessionSendOptions,
) => Promise<SessionSendResult>;

interface FakeSessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn<SendImpl>>;
  setModel: ReturnType<typeof vi.fn>;
  setEffort: ReturnType<typeof vi.fn>;
  emit(event: AgentEvent): void;
}

function createSessionHarness(): FakeSessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const send = vi.fn<SendImpl>(async (_message, opts) => {
    await opts?.onAccepted?.();
    await opts?.resolveAutoReviewUserIntent?.();
    opts?.onDispatching?.();
    return { accepted: true };
  });
  // setModel 声明 string 入参(签名与真实 Session.setModel 一致),下面 mockImplementation 才能
  // 按 (m) 更新 session.model;测试可再用 mockRejectedValue / mockImplementation 覆盖。
  const setModel = vi.fn(
    async (_m: string, _opts?: { providerId?: string | null }): Promise<void> => {},
  );
  const setEffort = vi.fn(async () => undefined);
  const session = {
    id: 'scheduler-session',
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-6',
    stablePermissionModeState: { mode: 'ask' },
    stablePlanModeState: { enabled: false },
    remoteHostId: null,
    send,
    setModel,
    setEffort,
    getStatus: () => 'active',
    hasStartedClosing: () => false,
    manageAsyncUserQuestions: () => ({ questions: [] }),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        listeners.splice(0, listeners.length);
      };
    },
    abort: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  // 忠实镜像真实 Session:`get model()` 随 setModel 成功更新 handle.model。runner 现按 live
  // session.model(而非 getSessionMeta 快照)确定复用会话实际在跑的模型,harness 必须同样更新。
  // 需要模拟"setModel 抛错"的用例用 mockRejectedValue 覆盖本实现(reject → 不更新 = Claude 语义);
  // 模拟 Codex"await 前先改 model 再抛"的用例用 mockImplementation 显式先改 model 再 throw。
  setModel.mockImplementation(async (m: string, _opts?: { providerId?: string | null }) => {
    (session as { model: string }).model = m;
  });

  return {
    session,
    send,
    setModel,
    setEffort,
    emit(event: AgentEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function createLogger(): Logger {
  return { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
}

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-1',
    name: 'model selection test',
    prompt: 'do the thing',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'project',
    workingDir: '/work',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createFireContext(): FireContext {
  return {
    runId: 'run-1',
    firedAt: 1_700_000_000_100,
    signal: new AbortController().signal,
    onSessionBound: vi.fn(async () => undefined),
  };
}

interface RunnerHarness {
  runner: MakerScheduleRunner;
  createSession: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
}

const schedulerImageGenerationRoutes: readonly CodexCustomProviderRoute[] = [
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

function createRunnerHarness(
  h: FakeSessionHarness,
  meta: {
    model?: string;
    effort?: string;
    fastMode?: boolean;
    agentKind?: Session['agentKind'];
    workDir?: string;
    sdkSessionId?: string;
  } | null = null,
  opts: {
    resolveBillingFallback?: ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveBillingFallback'];
    resolveInheritedModel?: ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveInheritedModel'];
    bootstrapSession?: ConstructorParameters<typeof MakerScheduleRunner>[0]['bootstrapSession'];
    sessionAlive?: boolean;
    getSession?: () => Session | undefined;
    closeSessionIfCurrent?: Maker['closeSessionIfCurrent'];
    acquirePendingAgentSwitch?: ConstructorParameters<typeof MakerScheduleRunner>[0]['acquirePendingAgentSwitch'];
    prepareModelPreferences?: ConstructorParameters<typeof MakerScheduleRunner>[0]['prepareModelPreferences'];
    onModelDispatched?: ConstructorParameters<typeof MakerScheduleRunner>[0]['onModelDispatched'];
    beforeDispatchUserTurn?: ConstructorParameters<typeof MakerScheduleRunner>[0]['beforeDispatchUserTurn'];
    readAutoReviewHistory?: ConstructorParameters<typeof MakerScheduleRunner>[0]['readAutoReviewHistory'];
    applyPiModelSelectionUnderLock?: ConstructorParameters<typeof MakerScheduleRunner>[0]['applyPiModelSelectionUnderLock'];
    resolveModelSelection?: ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveModelSelection'];
    activeSessions?: Session[];
    availableModels?: Array<{
      id: string;
      efforts?: readonly string[];
      defaultEffort?: string | null;
    }>;
    checkModelRoute?: ConstructorParameters<typeof MakerScheduleRunner>[0]['checkModelRoute'];
    isAgentOnOtherDevice?: ConstructorParameters<typeof MakerScheduleRunner>[0]['isAgentOnOtherDevice'];
    resolveRouteCopyCapabilities?: ConstructorParameters<
      typeof MakerScheduleRunner
    >[0]['resolveRouteCopyCapabilities'];
    resolveDefaultModelRoute?: ConstructorParameters<
      typeof MakerScheduleRunner
    >[0]['resolveDefaultModelRoute'];
    getSessionMeta?: () => Promise<typeof meta>;
    admitPluginEngine?: ConstructorParameters<typeof MakerScheduleRunner>[0]['admitPluginEngine'];
    modelGroupStart?: ConstructorParameters<typeof MakerScheduleRunner>[0]['modelGroupStart'];
    recoverBoundModelGroup?: ConstructorParameters<typeof MakerScheduleRunner>[0]['recoverBoundModelGroup'];
    schedulerQueue?: ConstructorParameters<typeof MakerScheduleRunner>[0]['schedulerQueue'];
  } = {},
): RunnerHarness {
  const createSession = vi.fn(async () => h.session);
  const closeSession = vi.fn(async () => undefined);
  const maker = {
    createSession,
    getSessionMeta: vi.fn(opts.getSessionMeta ?? (async () => meta)),
    getSession: vi.fn(opts.getSession ?? (() => h.session)),
    closeSessionIfCurrent: opts.closeSessionIfCurrent,
    listActiveSessions: vi.fn(() => opts.activeSessions ?? [h.session]),
    closeSession,
    // issue #456:runner fire 时按所选模型 efforts reconcile effort;测试经 availableModels 注入能力。
    getCapabilities: vi.fn((_agent: string) => ({ availableModels: opts.availableModels ?? [] })),
    // 默认 false = fresh spawn（opts.model/effort 已生效）；true 模拟进程内
    // 复用 active session 的路径（createSession 忽略 opts, setModel/setEffort 是唯一通道）。
    isSessionAlive: vi.fn(() => opts.sessionAlive ?? false),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  } as unknown as Maker;
  const notifier: Notifier = { notify: vi.fn(async () => undefined) };
  const runner = new MakerScheduleRunner({
    maker,
    bootstrapSession: opts.bootstrapSession,
    resolveBillingFallback: opts.resolveBillingFallback,
    resolveInheritedModel: opts.resolveInheritedModel,
    getDb: () => ({}) as never,
    notifier,
    logger: createLogger(),
    checkModelRoute: opts.checkModelRoute,
    ...(opts.isAgentOnOtherDevice ? { isAgentOnOtherDevice: opts.isAgentOnOtherDevice } : {}),
    acquirePendingAgentSwitch: opts.acquirePendingAgentSwitch,
    prepareModelPreferences: opts.prepareModelPreferences,
    onModelDispatched: opts.onModelDispatched,
    beforeDispatchUserTurn: opts.beforeDispatchUserTurn,
    readAutoReviewHistory: opts.readAutoReviewHistory,
    applyPiModelSelectionUnderLock: opts.applyPiModelSelectionUnderLock ?? (async (_id, targetModel, providerId) => {
      await h.session.setModel(targetModel, { providerId });
      return { status: 'applied' as const };
    }),
    resolveModelSelection: opts.resolveModelSelection,
    resolveRouteCopyCapabilities: opts.resolveRouteCopyCapabilities,
    resolveDefaultModelRoute: opts.resolveDefaultModelRoute,
    ...(opts.admitPluginEngine ? { admitPluginEngine: opts.admitPluginEngine } : {}),
    ...(opts.modelGroupStart ? { modelGroupStart: opts.modelGroupStart } : {}),
    ...(opts.recoverBoundModelGroup ? { recoverBoundModelGroup: opts.recoverBoundModelGroup } : {}),
    ...(opts.schedulerQueue ? { schedulerQueue: opts.schedulerQueue } : {}),
  });
  return { runner, createSession, closeSession };
}

/** 跑完整个 fire：等 send 被调用后 emit done，返回 createSession 收到的 opts。 */
async function fireToCompletion(
  harness: RunnerHarness,
  h: FakeSessionHarness,
  schedule: Schedule,
): Promise<{ model: string; effort?: string }> {
  const firePromise = harness.runner.fire(schedule, createFireContext());
  await vi.waitFor(() => expect(h.send).toHaveBeenCalled());
  h.emit({ type: 'done', data: {} });
  await firePromise;
  return harness.createSession.mock.calls[0][0] as { model: string; effort?: string };
}

describe('MakerScheduleRunner model selection', () => {
  beforeEach(() => {
    setCodexAppliedCustomProviderRoutes([]);
    vi.clearAllMocks();
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.rewindPersistedUserMessageAfterClear.mockResolvedValue(undefined);
    mocks.backfillSessionMeta.mockResolvedValue(undefined);
    mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: '/work' });
    mocks.getSessionProvider.mockReturnValue(null);
    mocks.setSessionFastMode.mockReset();
    mocks.isSessionInTurn.mockReturnValue(false);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active' });
    mocks.getSessionFsSnapshot.mockResolvedValue({ permissionMode: 'ask', planModeEnabled: false });
  });

  // #11134 / unit: project update + persisted row -> actual runner.fire. Existing
  // fresh/heartbeat tests start with correct bindings and miss a retained Codex
  // target after switching a persistent project automation to fresh Claude runs.
  // Plugin engines (docs/plans/acp-plugin-bridge.md, 2026-11-19), unit through runner.fire. A fresh
  // run on a plugin engine must start that engine with its own model and level, never be checked
  // against or rerouted through the built-in catalog, and fail plainly when the plugin is turned off.
  // model-groups.md §6.3 (2026-11-22: a mode belongs to the task), unit through runner.fire: a run that creates a
  // new task picks its source from the mode and hands the token to the ordinary task startup, which settles the
  // pick on the first dispatched turn; a run sent to an existing task does not pick (that task follows its own
  // mode). Gap: scheduled runs only knew the saved model. Minimal input: a fresh Codex schedule saved on one model
  // whose mode picks another, and the same schedule bound to a live task. Failure: the new task starts on the saved
  // model or without the token, or a bound run re-picks.
  describe('model group schedules', () => {
    const picked = (token = 'tok-1') => ({
      prepare: vi.fn(async () => ({
        route: { agentKind: 'codex' as const, model: 'gpt-picked', providerId: 'openai-work', agentDeviceId: null },
        token,
      })),
      canRoute: vi.fn(async () => true),
      exists: vi.fn(async () => true),
    });

    it('starts the new task on the model the mode picked and hands the token to task startup', async () => {
      const h = createSessionHarness();
      const modelGroupStart = picked();
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-saved', workDir: '/work' }, {
        modelGroupStart, resolveModelSelection: async (choice) => choice,
      });
      const opts = await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-saved', modelGroup: 'daily',
      })) as { model: string; modelGroupStart?: string };
      expect(modelGroupStart.prepare).toHaveBeenCalledWith('daily', { scheduled: true, keptModelName: 'gpt-saved', localOnly: false });
      expect(opts.model).toBe('gpt-picked');
      expect(opts.modelGroupStart).toBe('tok-1');
    });

    it('keeps the saved model when the mode has nothing to pick, and still hands the token over for the note', async () => {
      const h = createSessionHarness();
      const modelGroupStart = { prepare: vi.fn(async () => ({ token: 'tok-kept' })), canRoute: vi.fn(async () => false), exists: vi.fn(async () => true) };
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-saved', workDir: '/work' }, {
        modelGroupStart, resolveModelSelection: async (choice) => choice,
      });
      const opts = await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-saved', modelGroup: 'daily',
      })) as { model: string; modelGroupStart?: string };
      expect(opts.model).toBe('gpt-saved');
      expect(opts.modelGroupStart).toBe('tok-kept');
    });

    // PR #11881 review r4661455493: a run sent to a task that still exists re-applied the saved fallback model
    // as an explicit choice, switching the task off the source its mode picked (and failing if the fallback is
    // gone). Minimal input: a mode schedule bound to a live task whose saved model differs from the task's.
    // Failure: the run resolves or switches to the saved model; with the mode deleted it must still use it.
    async function fireBound(exists: boolean) {
      const h = createSessionHarness();
      const modelGroupStart = { ...picked(), exists: vi.fn(async () => exists) };
      const selections: unknown[] = [];
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-current', workDir: '/work' }, {
        modelGroupStart,
        sessionAlive: true,
        resolveModelSelection: async (choice) => choice,
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          selections.push(selection);
          const release = () => {};
          return selection ? { release, selection } : release;
        },
      });
      await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-fallback', modelGroup: 'daily', targetSessionId: h.session.id,
      }));
      return { modelGroupStart, selections };
    }

    it('keeps the task on its own source when the run goes to a task that still exists', async () => {
      const { modelGroupStart, selections } = await fireBound(true);
      expect(modelGroupStart.prepare).not.toHaveBeenCalled();
      expect(selections).not.toContainEqual(expect.objectContaining({ model: 'gpt-fallback' }));
    });

    // #12353 / unit: an existing mode task uses its persisted Pi connection. Its next
    // fire must apply the configured replacement under the task lock before its single send.
    it('dispatches a bound schedule once on the configured replacement for its held Pi connection', async () => {
      const hold = vi.spyOn(billingHolds, 'scheduledBillingHold').mockImplementation(id =>
        id === 'xai' ? { version: 'held', notified: false } : null);
      try {
        const h = createSessionHarness();
        const backup = { agentKind: 'pi', model: 'backup-model', providerId: 'backup', effort: null, fastMode: false } as const;
        Object.assign(h.session, { agentKind: 'pi', model: 'grok' });
        mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentKind: 'pi', model: 'grok', providerId: 'xai' });
        let provider = 'xai';
        mocks.getSessionProvider.mockImplementation(() => provider);
        const fallback = vi.fn(async () => backup);
        const harness = createRunnerHarness(h, { agentKind: 'pi', model: 'grok', workDir: '/work' }, {
          sessionAlive: true, modelGroupStart: picked(), resolveBillingFallback: fallback,
          resolveModelSelection: async choice => choice,
          acquirePendingAgentSwitch: async (_id, _signal, selection) => {
            expect(selection).toMatchObject(backup);
            provider = selection!.providerId!;
            await h.session.setModel(selection!.model, { providerId: provider });
            return { release: () => {}, selection: selection! };
          },
        });
        await fireToCompletion(harness, h, baseSchedule({
          agentKind: 'pi', modelGroup: 'daily', targetSessionId: h.session.id,
        }));
        expect(fallback).toHaveBeenCalledWith(h.session.id, 'grok', 'xai');
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(provider).toBe('backup');
      } finally {
        hold.mockRestore();
      }
    });

    it('runs the saved model on an existing task once the mode is deleted', async () => {
      const { modelGroupStart, selections } = await fireBound(false);
      expect(modelGroupStart.prepare).not.toHaveBeenCalled();
      expect(selections).toContainEqual(expect.objectContaining({ model: 'gpt-fallback' }));
    });

    // 回归依据：合并供应商路由带 effort/fastMode 上下文新建任务时，runner 须把上下文交给 prepare 并保留返回 fastMode；
    // validateModelSelection 在 modelGroup 兜底恰好为 ACP 时须先看 canRoute，且仅改 modelGroup 也须重校验。tier: unit。
    it('forwards effort and fastMode context to modelGroupStart.prepare and keeps resolved fastMode', async () => {
      const h = createSessionHarness();
      const modelGroupStart = {
        prepare: vi.fn(async () => ({
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-6.2-sol',
            providerId: 'openai-b',
            effort: 'xhigh',
            fastMode: 'ultrafast' as const,
            agentDeviceId: null,
          },
          token: 'tok-fast',
        })),
        canRoute: vi.fn(async () => true),
        exists: vi.fn(async () => true),
      };
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-saved', workDir: '/work' }, {
        modelGroupStart, resolveModelSelection: async (choice) => choice,
      });
      const opts = await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        fastMode: 'ultrafast',
        modelGroup: 'src:auto:openai:gpt-6.2-sol',
      })) as { model: string; effort?: string; fastMode?: boolean | 'ultrafast'; modelGroupStart?: string };
      expect(modelGroupStart.prepare).toHaveBeenCalledWith('src:auto:openai:gpt-6.2-sol', {
        scheduled: true,
        keptModelName: 'gpt-6.2-sol',
        localOnly: false,
        context: { effort: 'xhigh', fastMode: 'ultrafast' },
      });
      expect(opts.model).toBe('gpt-6.2-sol');
      expect(opts.effort).toBe('xhigh');
      expect(opts.fastMode).toBe('ultrafast');
      expect(opts.modelGroupStart).toBe('tok-fast');
    });

    it('admits a modelGroup schedule via canRoute even when its fallback is an unavailable ACP engine, and re-validates on modelGroup-only edits', async () => {
      const h = createSessionHarness();
      const canRoute = vi.fn(async () => true);
      const admitPluginEngine = vi.fn(() => { throw new Error('ACP fallback unavailable'); });
      const harness = createRunnerHarness(h, null, {
        modelGroupStart: { ...picked(), canRoute },
        admitPluginEngine,
      });
      const acpGrouped = baseSchedule({
        agentKind: 'acp',
        modelAgentKind: 'acp',
        providerId: 'acp-plugin:_ns__local__demo:demo',
        model: 'demo-model',
        modelGroup: 'src:auto:antigravity:demo-model',
      });
      await expect(harness.runner.validateModelSelection(acpGrouped)).resolves.toBeUndefined();
      expect(canRoute).toHaveBeenCalledWith('src:auto:antigravity:demo-model', { localOnly: false });
      expect(admitPluginEngine).not.toHaveBeenCalled();

      // When only modelGroup changes on update, validation must re-run and reject if both canRoute and fallback fail.
      canRoute.mockResolvedValueOnce(false);
      await expect(
        harness.runner.validateModelSelection(
          { ...acpGrouped, modelGroup: 'src:auto:antigravity:other-model' },
          acpGrouped,
        ),
      ).rejects.toThrow('ACP fallback unavailable');
      expect(canRoute).toHaveBeenLastCalledWith('src:auto:antigravity:other-model', { localOnly: false });
      expect(admitPluginEngine).toHaveBeenCalledTimes(1);
    });
  });

  describe('plugin engine schedules', () => {
    const ENGINE = 'acp-plugin:_ns__local__dsh-acp:dsh';
    const pluginSchedule = () => baseSchedule({ agentKind: 'acp', modelAgentKind: 'acp', providerId: ENGINE,
      model: 'deepseek-v4', effort: 'max', fastMode: true });

    it('starts the plugin engine without consulting the built-in catalog', async () => {
      const h = createSessionHarness();
      const checkModelRoute = vi.fn(async () => ({ kind: 'pass' as const }));
      const resolveModelSelection = vi.fn();
      const resolveDefaultModelRoute = vi.fn(async () => null);
      const admitPluginEngine = vi.fn((route: { model: string; effort?: string | null }) => ({
        model: route.model, effort: route.effort === 'max' ? 'max' : '' }));
      const harness = createRunnerHarness(h, null, { checkModelRoute, resolveModelSelection, resolveDefaultModelRoute, admitPluginEngine });
      const opts = await fireToCompletion(harness, h, pluginSchedule());
      expect(opts).toMatchObject({ agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', effort: 'max',
        permissionMode: 'bypassPermissions' });
      expect((opts as { fastMode?: unknown }).fastMode).toBeUndefined();
      expect(checkModelRoute).not.toHaveBeenCalled();
      expect(resolveModelSelection).not.toHaveBeenCalled();
      expect(resolveDefaultModelRoute).not.toHaveBeenCalled();
      // Admitted at fire entry and again right before the prompt is dispatched.
      expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    });

    // 2026-11-25 用户要求插件引擎与内置引擎一样能用 worktree：本次运行先检出，再在检出目录里启动插件引擎。
    // 最小失败输入：useWorktree=true 的插件引擎自动任务被准入拒绝，或在基础仓库 /repo 里启动。
    it('runs a worktree plugin engine schedule inside the checked-out worktree', async () => {
      const h = createSessionHarness();
      mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: '/repo/.cindy-worktrees/daily' });
      const admitPluginEngine = vi.fn((route: { model: string }) => ({ model: route.model, effort: '' }));
      const harness = createRunnerHarness(h, null, { admitPluginEngine });
      const opts = await fireToCompletion(harness, h, { ...pluginSchedule(), workspaceKind: 'project',
        workingDir: '/repo', useWorktree: true });
      expect(mocks.resolveWorkingDir).toHaveBeenCalled();
      expect(opts).toMatchObject({ agentKind: 'acp', providerId: ENGINE, workingDir: '/repo/.cindy-worktrees/daily' });
    });

    it('fails the run when the plugin was turned off instead of falling back to a built-in model', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, null, {
        admitPluginEngine: () => { throw new Error('提供这个引擎的插件已停用或卸载。请重新选择模型。'); },
      });
      await expect(harness.runner.fire(pluginSchedule(), createFireContext())).rejects.toThrow(
        'schedule route unavailable: 提供这个引擎的插件已停用或卸载');
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('refuses to save a plugin engine schedule when the engine is not offered', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, null, {
        admitPluginEngine: () => { throw new Error('DeepSeek Harness 当前不可用。'); },
      });
      await expect(harness.runner.validateModelSelection(pluginSchedule())).rejects.toThrow('当前不可用');
      await expect(harness.runner.validateModelSelection({ ...pluginSchedule(), targetSessionId: 'bound-task' }))
        .rejects.toThrow('当前不可用');
    });

    // 2026-11-26 (方案 B): bound ordinary desktop tasks can temporarily switch between plugin
    // engines and built-in harnesses via scheduledModelScope + applyScheduledModelSelection and
    // restore the original engine before the next user message. Minimal failing inputs: an ACP
    // task rejecting a built-in PR follow-up model, or a restore failing to switch back to ACP.
    it('temporarily switches a bound plugin-engine task to a built-in model and restores ACP afterwards', async () => {
      const h = createSessionHarness();
      type RouteState = Parameters<typeof applyScheduledModelSelection>[0] & { agentDeviceId: string | null };
      let current: RouteState = {
        agentKind: 'acp',
        providerId: ENGINE,
        model: 'deepseek-v4',
        effort: 'high',
        fastMode: false,
        agentDeviceId: null,
      };
      const meta: {
        agentKind: Session['agentKind'];
        model: string;
        effort?: string;
        workDir: string;
      } = {
        agentKind: 'acp',
        model: 'deepseek-v4',
        effort: 'high',
        workDir: '/work',
      };
      let baseline: string | null = null;
      const switchHarness = vi.fn(async (route: Parameters<typeof applyScheduledModelSelection>[0]) => {
        current = {
          agentKind: route.agentKind,
          providerId: route.providerId,
          model: route.model,
          effort: route.effort,
          fastMode: route.fastMode,
          agentDeviceId: route.agentDeviceId ?? null,
        };
        meta.agentKind = route.agentKind;
        meta.model = route.model;
        meta.effort = route.effort ?? undefined;
        Object.assign(h.session, { agentKind: route.agentKind, model: route.model });
        return { engineReady: true };
      });
      const applyModel = vi.fn(async (route: Parameters<typeof applyScheduledModelSelection>[0]) => {
        current = { ...current, model: route.model, providerId: route.providerId, effort: route.effort, fastMode: route.fastMode };
        meta.model = route.model;
        meta.effort = route.effort ?? undefined;
        await h.session.setModel(route.model);
      });
      const resolveSelection = createScheduledModelSelectionResolver({
        readRemoteProviders: async () => [],
        readSshCodexProviders: async () => [],
        resolveLocalSelection: async (route) => route,
        resolvePluginEngineSelection: async (route) => ({ ...route, agentKind: 'acp', agentDeviceId: null, fastMode: false }),
      });
      const applyProfile = (route: Parameters<typeof applyScheduledModelSelection>[0]) =>
        applyScheduledModelSelection(route, {
          getTarget: async () => ({ ...current, status: 'active', source: 'desktop' }),
          isBusy: () => false,
          resolveSelection,
          switchHarness,
          applyModel,
        });
      const scope = createScheduledModelScope({
        createId: () => 'acp-owner-scope',
        read: async () => ({ baseline, profile: current }),
        write: async (_id, saved, _rev, _expected, restored) => {
          baseline = saved ? JSON.stringify(saved) : null;
          if (!saved && restored) {
            current = {
              agentKind: restored.agentKind,
              providerId: restored.providerId,
              model: restored.model,
              effort: restored.effort,
              fastMode: restored.fastMode,
              agentDeviceId: restored.agentDeviceId ?? null,
            };
          }
        },
        isBusy: () => false,
        apply: async (_id, profile) => applyProfile(profile),
      });
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        source: 'desktop',
        agentKind: current.agentKind,
        providerId: current.providerId,
        userSendAt: null,
        agentDeviceId: null,
        remoteHostId: null,
      }));
      const harness = createRunnerHarness(h, meta, {
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          if (!selection) return () => {};
          await scope.begin(h.session.id);
          const resolved = await applyProfile(selection);
          return { release: () => {}, selection: resolved };
        },
      });
      const schedule = baseSchedule({
        targetSessionId: h.session.id,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'medium',
        fastMode: false,
      });
      const opts = await fireToCompletion(harness, h, schedule);
      expect(opts).toMatchObject({ agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai' });
      expect(switchHarness).toHaveBeenCalledTimes(1);
      expect(applyModel).toHaveBeenCalledTimes(1);
      expect(JSON.parse(baseline!)).toMatchObject({
        agentKind: 'acp',
        providerId: ENGINE,
        model: 'deepseek-v4',
        effort: 'high',
        fastMode: false,
      });
      // Next ordinary user send restores the task back to its ACP plugin engine without calling built-in applyModel.
      await scope.restore(h.session.id);
      expect(baseline).toBeNull();
      expect(current).toMatchObject({ agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', effort: 'high', fastMode: false });
      expect(switchHarness).toHaveBeenCalledTimes(2);
      expect(applyModel).toHaveBeenCalledTimes(1);
    });

    // 2026-11-26: fresh schedules on a remote plugin engine admit against that computer's catalog
    // and forward agentDeviceId to createSession (both entry and pre-dispatch re-admission).
    it('starts a fresh remote plugin-engine schedule and passes agentDeviceId to admission and createSession', async () => {
      const h = createSessionHarness();
      const admitPluginEngine = vi.fn(async (route: { model: string; effort?: string | null; agentDeviceId?: string | null }) => ({
        model: route.model,
        effort: route.effort ?? '',
      }));
      const harness = createRunnerHarness(h, null, { admitPluginEngine });
      const remoteSchedule = {
        ...pluginSchedule(),
        agentDeviceId: 'studio',
        modelAgentDeviceId: 'studio',
      };
      await harness.runner.validateModelSelection(remoteSchedule);
      expect(admitPluginEngine).toHaveBeenCalledWith(expect.objectContaining({
        providerId: ENGINE,
        model: 'deepseek-v4',
        agentDeviceId: 'studio',
      }));
      admitPluginEngine.mockClear();
      const opts = await fireToCompletion(harness, h, remoteSchedule);
      expect(opts).toMatchObject({
        agentKind: 'acp',
        agentDeviceId: 'studio',
        providerId: ENGINE,
        model: 'deepseek-v4',
        effort: 'max',
      });
      expect(admitPluginEngine).toHaveBeenCalledTimes(2);
      expect(admitPluginEngine).toHaveBeenNthCalledWith(1, expect.objectContaining({ agentDeviceId: 'studio' }));
      expect(admitPluginEngine).toHaveBeenNthCalledWith(2, expect.objectContaining({ agentDeviceId: 'studio' }));
    });

    it('switches same-plugin-engine models in place and rejects unsupported plugin-engine bound targets', async () => {
      const switchHarness = vi.fn(async () => ({ engineReady: true }));
      const applyModel = vi.fn(async () => undefined);
      const resolveSelection = createScheduledModelSelectionResolver({
        readRemoteProviders: async () => [],
        readSshCodexProviders: async () => [],
        resolveLocalSelection: async (route) => route,
        resolvePluginEngineSelection: async (route) => ({ ...route, agentKind: 'acp', fastMode: false }),
      });
      await applyScheduledModelSelection({
        agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v5', effort: 'low', fastMode: false, agentDeviceId: null,
      }, {
        getTarget: async () => ({ agentKind: 'acp', providerId: ENGINE, status: 'active', source: 'desktop', agentDeviceId: null }),
        isBusy: () => false,
        resolveSelection,
        switchHarness,
        applyModel,
      });
      expect(switchHarness).not.toHaveBeenCalled();
      expect(applyModel).toHaveBeenCalledOnce();

      // Same-account remote plugin engines are allowed for bound switches (both from and to remote).
      expect(() => assertScheduledHarnessSupported(
        { agentKind: 'acp', status: 'active', source: 'desktop', agentDeviceId: 'other-mac' }, 'codex', null,
      )).not.toThrow();
      expect(() => assertScheduledHarnessSupported(
        { agentKind: 'codex', status: 'active', source: 'desktop' }, 'acp', 'other-mac',
      )).not.toThrow();

      const allowedCases: Array<[Parameters<typeof assertScheduledHarnessSupported>[0], Parameters<typeof assertScheduledHarnessSupported>[1], string | null]> = [
        [{ agentKind: 'acp', status: 'active', source: 'bot' }, 'codex', null],
        [{ agentKind: 'codex', status: 'active', source: 'bot' }, 'acp', null],
        [{ agentKind: 'acp', status: 'active', source: 'desktop', orcaRole: 'worker' }, 'codex', null],
        [{ agentKind: 'codex', status: 'active', source: 'desktop', orcaRole: 'lead' }, 'acp', null],
        [{ agentKind: 'codex', status: 'active', source: 'im' }, 'acp', null],
      ];
      for (const [target, nextKind, nextDevice] of allowedCases) {
        expect(() => assertScheduledHarnessSupported(target, nextKind, nextDevice)).not.toThrow();
      }

      const refusedCases: Array<[Parameters<typeof assertScheduledHarnessSupported>[0], Parameters<typeof assertScheduledHarnessSupported>[1], string | null]> = [
        [{ agentKind: 'codex', status: 'active', source: 'desktop', remoteHostId: 'ssh-1' }, 'acp', null],
        [{ agentKind: 'acp', status: 'active', source: 'desktop', agentDeviceId: sharedTaskGuestPeer('task-1', 'member-1', 'peer-1') }, 'codex', null],
        [{ agentKind: 'codex', status: 'active', source: 'desktop' }, 'acp', providerShareGuestPeer('share-1', 'member-1', 'peer-2')],
      ];
      for (const [target, nextKind, nextDevice] of refusedCases) {
        expect(() => assertScheduledHarnessSupported(target, nextKind, nextDevice)).toThrow();
      }
    });

    // 测试价值
    // - 生产入口与可观察结果：MakerScheduleRunner.fire（绑定离线 ACP 会话 + 配有 modelGroup）；
    //   admitBoundPluginEngine 报 target device offline 后调用 recoverBoundModelGroup 切至内置引擎并顺利派发；
    //   若恢复失败（返回 false），继续 fail-closed 抛出原错误且不发消息。
    // - Bug／规则依据：2026-12-06 绑定离线 Cindy's Mac mini（ACP）的 4h 督导自动化虽配了专家 modelGroup 却直接失败。
    // - 现有覆盖缺口：此前单测仅覆盖新建 ACP 或已有在线 ACP 的绑定调度，未覆盖离线 ACP 经 schedule.modelGroup 切源恢复与失败兜底。
    // - 最小失败输入：targetSessionId 指向 offline-mini 的 acp 会话 + schedule.modelGroup='route-expert' + admitPluginEngine 抛 target device offline。
    // - tier：unit。
    it('recovers a bound offline ACP task via schedule.modelGroup onto a built-in engine, and fails closed when recovery declines', async () => {
      const h = createSessionHarness();
      const meta: { agentKind: 'acp' | 'claude-code'; model: string; effort?: string; workDir: string } = {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        workDir: '/work',
      };
      let currentRow = {
        status: 'active' as const,
        source: 'desktop' as const,
        agentKind: 'acp' as const,
        providerId: ENGINE,
        userSendAt: null,
        agentDeviceId: 'offline-mini' as string | null,
        remoteHostId: null,
      };
      mocks.getSessionRowSnapshot.mockImplementation(async () => currentRow);
      const admitPluginEngine = vi.fn(async (route: { agentDeviceId?: string | null }) => {
        if (route.agentDeviceId === 'offline-mini') {
          throw new Error('target device offline');
        }
        return { model: 'gemini-4-neon', effort: 'xhigh' };
      });
      const schedulerQueue = {
        getLastUserActionAt: () => 0,
        isSessionBusy: () => false,
        hasQueuedPrompt: () => false,
        enqueuePrompt: vi.fn(async (req: {
          origin: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId: string };
          onAccepted: (p?: { permissionMode?: string; planMode?: boolean }) => Promise<void> | void;
        }) => {
          void Promise.resolve(req.onAccepted({ permissionMode: 'ask', planMode: false })).then(() => {
            h.emit({ type: 'done', data: {}, turnOrigin: req.origin });
          });
          return { clientId: 'queued-1', queuedBehindBusy: false };
        }),
        removeQueuedPrompt: vi.fn(),
        releasePrompt: vi.fn(),
        isPromptTracked: () => true,
      };

      // Case 1: recovery fails (e.g. detached or no online candidate) → fail-closed with original offline error.
      const failHarness = createRunnerHarness(h, meta, {
        admitPluginEngine,
        schedulerQueue: schedulerQueue as never,
        modelGroupStart: {
          exists: vi.fn(async () => true),
          canRoute: vi.fn(async () => true),
          prepare: vi.fn(async () => null),
        },
        recoverBoundModelGroup: vi.fn(async () => false),
      });
      const boundSchedule = baseSchedule({
        targetSessionId: h.session.id,
        modelGroup: 'route-expert',
      });
      await expect(failHarness.runner.fire(boundSchedule, createFireContext())).rejects.toThrow('schedule route unavailable: target device offline');
      expect(schedulerQueue.enqueuePrompt).not.toHaveBeenCalled();

      // Case 2: recovery switches the bound session off offline ACP onto local Claude Code → dispatches cleanly.
      const recoverBoundModelGroup = vi.fn(async () => {
        meta.agentKind = 'claude-code';
        meta.model = 'claude-opus-5-5';
        meta.effort = 'xhigh';
        currentRow = {
          ...currentRow,
          agentKind: 'claude-code' as unknown as 'acp',
          providerId: 'anthropic',
          agentDeviceId: null,
        };
        Object.assign(h.session, { agentKind: 'claude-code', model: 'claude-opus-5-5' });
        return true;
      });
      const okHarness = createRunnerHarness(h, meta, {
        admitPluginEngine,
        schedulerQueue: schedulerQueue as never,
        modelGroupStart: {
          exists: vi.fn(async () => true),
          canRoute: vi.fn(async () => true),
          prepare: vi.fn(async () => null),
        },
        recoverBoundModelGroup,
      });
      const okResult = await okHarness.runner.fire(boundSchedule, createFireContext());
      expect(recoverBoundModelGroup).toHaveBeenCalledWith(h.session.id, 'route-expert', expect.any(AbortSignal));
      expect(okResult).toMatchObject({ sessionId: h.session.id });
      expect(okResult.skipped).toBeFalsy();
      expect(okHarness.createSession).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      }));
    });

    // 测试价值
    // - 生产入口与可观察结果：MakerScheduleRunner.fire 经排队派发（applyQueuedHeartbeatRouting）；
    //   跟随会话的绑定 ACP 任务入队后在派发前被模型组切至内置引擎时，不再误抛 PluginEngineUnsupportedError，
    //   并按 live 的内置模型（而非陈旧 ACP baseline.model）通过 checkModelRoute 校验后派发。
    // - Bug／规则依据：runner.ts:4504 对 baseline.agentKind==='acp' 且 live.agentKind!=='acp' 的跟随任务无条件拒发。
    // - 现有覆盖缺口：此前仅测试排队前后均为 ACP 的场景，未覆盖跟随绑定任务在排队期间由 ACP 切到内置引擎。
    // - 最小失败输入：targetSessionId 入队时为 acp/gemini-4-neon，onAccepted 时 live 已切换为 claude-code/claude-opus-5-5。
    // - tier：unit。
    it('dispatches a queued follow-session bound task that switched from ACP to a built-in engine before acceptance', async () => {
      const h = createSessionHarness();
      const meta = { agentKind: 'acp' as const, model: 'gemini-4-neon', effort: 'xhigh', workDir: '/work' };
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        source: 'desktop',
        agentKind: 'acp',
        providerId: ENGINE,
        userSendAt: null,
        agentDeviceId: null,
        remoteHostId: null,
      });
      const checkModelRoute = vi.fn(async () => ({ kind: 'pass' as const }));
      const admitPluginEngine = vi.fn(async () => ({ model: 'gemini-4-neon', effort: 'xhigh' }));
      let capturedOnAccepted: ((queuedPermissions?: { permissionMode?: string; planMode?: boolean }) => Promise<void> | void) | undefined;
      const schedulerQueue = {
        getLastUserActionAt: () => 0,
        isSessionBusy: () => false,
        hasQueuedPrompt: () => false,
        enqueuePrompt: vi.fn(async (req: { onAccepted: (queuedPermissions?: { permissionMode?: string; planMode?: boolean }) => Promise<void> | void }) => {
          capturedOnAccepted = req.onAccepted;
          return { clientId: 'queued-client-1', queuedBehindBusy: false };
        }),
        removeQueuedPrompt: vi.fn(),
        releasePrompt: vi.fn(),
        isPromptTracked: () => true,
      };
      const harness = createRunnerHarness(h, meta, {
        admitPluginEngine,
        checkModelRoute,
        schedulerQueue: schedulerQueue as never,
      });
      const schedule = baseSchedule({ targetSessionId: h.session.id, model: undefined });
      const firePromise = harness.runner.fire(schedule, createFireContext());

      // Wait until enqueuePrompt is invoked, then simulate model-group switching live session to Claude Code.
      await vi.waitFor(() => expect(schedulerQueue.enqueuePrompt).toHaveBeenCalledOnce());
      Object.assign(h.session, {
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        stablePermissionModeState: { mode: 'ask' },
        stablePlanModeState: { enabled: false },
      });
      await capturedOnAccepted?.({ permissionMode: 'ask', planMode: false });
      const turnOrigin = {
        kind: 'scheduler' as const,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: 'run-1',
      };
      h.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] }, turnOrigin } as never);
      h.emit({ type: 'done', data: {}, turnOrigin });

      const fired = await firePromise;
      expect(fired).toMatchObject({ sessionId: h.session.id });
      expect(fired.skipped).toBeFalsy();
      // Built-in route guard must validate the live built-in model, not the stale ACP model or provider.
      expect(checkModelRoute).toHaveBeenCalledWith('claude-code', 'claude-opus-5-5', null);
    });
  });


  // #12397, unit through runner.fire. A previous run's manual ACP route must
  // never become the route or session id of a new per-round automation task.
  it('starts the next independent run on the rule model after a previous task switched to ACP', async () => {
    const h = createSessionHarness();
    const previous = createSessionHarness().session;
    Object.defineProperties(previous, {
      id: { value: 'previous-run-task' },
      agentKind: { value: 'acp' },
      model: { value: 'gemini-scheduled-followup' },
    });
    const harness = createRunnerHarness(h, null, {
      activeSessions: [previous],
      resolveModelSelection: async (choice) => choice,
    });
    const opts = await fireToCompletion(harness, h, baseSchedule({
      agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-automation', providerId: 'openai-work',
    }));
    expect(opts).toMatchObject({ agentKind: 'codex', model: 'gpt-automation', providerId: 'openai-work' });
    expect(harness.createSession.mock.calls[0][0].id).not.toBe(previous.id);
  });
  it('starts a fresh Claude task after a persisted project binding is cleared', async () => {
    const h = createSessionHarness();
    const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-5.5', workDir: '/work' });
    const previous = baseSchedule({ source: 'project', projectConfigId: 'daily',
      agentKind: 'codex', model: 'gpt-5.5', persistentSession: true, targetSessionId: 'old-codex-task' });
    const patch = projectAutomation.scheduleConfigToUpdateInput({ id: 'daily', name: 'Daily',
      prompt: 'Check', cronExpr: '0 9 * * *', agentKind: 'claude-code',
      model: 'claude-opus-5-5', providerId: 'anthropic', persistentSession: false }, '/work');
    let row = scheduleCreateToRow(previous) as Parameters<typeof scheduleToCamel>[0];
    const scheduler = new Scheduler({ runner: harness.runner, storage: {
      get: async () => scheduleToCamel(row),
      update: async (_id: string, update: Partial<Schedule>) => {
        row = { ...row, ...schedulePatchToRow(update) };
        return scheduleToCamel(row);
      },
    } as unknown as ScheduleStorage });
    const saved = await scheduler.update(previous.id, patch);
    await fireToCompletion(harness, h, saved);
    expect(harness.createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic',
      title: '[Schedule] Daily',
    }));
    expect(harness.createSession.mock.calls[0][0].id).not.toBe('old-codex-task');
    expect(harness.closeSession).toHaveBeenCalled();
  });

  // #11134 review / unit: the first persistent fire holds an old snapshot while
  // createSession yields to an edit. Existing tests edit before fire and cannot
  // catch the late binding overwriting fresh mode or a newer explicit target.
  it.each([
    { persistentSession: false, targetSessionId: undefined, expectedTarget: undefined },
    { persistentSession: true, targetSessionId: 'newer-task', expectedTarget: 'newer-task' },
    { persistentSession: true, targetSessionId: undefined, expectedTarget: 'scheduler-session' },
  ])('preserves the latest binding choice during first creation: %j', async (edit) => {
    const h = createSessionHarness();
    const harness = createRunnerHarness(h);
    const previous = baseSchedule({ source: 'project', projectConfigId: 'daily',
      persistentSession: true, model: 'claude-opus-5-5', providerId: 'anthropic' });
    let row = scheduleCreateToRow(previous) as Parameters<typeof scheduleToCamel>[0];
    const scheduler = new Scheduler({ runner: harness.runner, storage: {
      get: async () => scheduleToCamel(row),
      update: async (_id: string, update: Partial<Schedule>) => {
        row = { ...row, ...schedulePatchToRow(update) };
        return scheduleToCamel(row);
      },
    } as unknown as ScheduleStorage });
    harness.runner.attachScheduler(scheduler);
    harness.createSession.mockImplementationOnce(async () => {
      await scheduler.update(previous.id, {
        persistentSession: edit.persistentSession, targetSessionId: edit.targetSessionId,
      });
      return h.session;
    });
    await fireToCompletion(harness, h, previous);
    const saved = (await scheduler.get(previous.id))!;
    expect(saved.persistentSession).toBe(edit.persistentSession);
    expect(saved.targetSessionId).toBe(edit.expectedTarget);
    if (!edit.persistentSession) {
      h.send.mockClear();
      harness.createSession.mockClear();
      await fireToCompletion(harness, h, saved);
      expect(harness.createSession.mock.calls[0][0].id).not.toBe(h.session.id);
      expect(harness.closeSession).toHaveBeenCalled();
    }
  });

  // Unit regression: a bound task runs on another computer, but an explicit
  // automation model belongs to the host. Saving must use the inherited catalog
  // and reject before starting/switching the task; explicit local must succeed.
  it('validates the bound execution location before saving an explicit model', async () => {
    const h = createSessionHarness();
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentDeviceId: 'other-computer' });
    const resolveModelSelection = vi.fn(async (choice: Parameters<typeof resolveScheduledModelSelection>[0]) => {
      if (choice.agentDeviceId) throw new Error('[MODEL_SELECTION_UNAVAILABLE] not offered');
      return choice;
    });
    const harness = createRunnerHarness(h, null, { resolveModelSelection });
    const schedule = baseSchedule({ targetSessionId: 'bound', modelAgentKind: 'codex',
      model: 'local-model', providerId: 'local-account' });
    await expect(harness.runner.validateModelSelection(schedule)).rejects.toThrow('modelAgentDeviceId');
    expect(resolveModelSelection).toHaveBeenLastCalledWith(expect.objectContaining({
      agentDeviceId: 'other-computer', model: 'local-model', providerId: 'local-account',
    }));
    await expect(harness.runner.validateModelSelection({ ...schedule, modelAgentDeviceId: '' })).resolves.toBeUndefined();
    expect(resolveModelSelection).toHaveBeenLastCalledWith(expect.objectContaining({ agentDeviceId: null }));
    expect(harness.createSession).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  // PR #11881 review r4653462645: saving (create, promote to project, import) required the saved fallback model
  // even when the mode itself picks a usable source. Minimal input: a mode schedule whose saved model no longer
  // resolves. Failure: save rejected although runs would use the mode; or a mode with nothing usable admitted.
  it('admits a mode that picks a usable source even when the saved fallback model is gone', async () => {
    const resolveModelSelection = vi.fn(async () => { throw new Error('[MODEL_SELECTION_UNAVAILABLE] removed'); });
    const modelGroupStart = { prepare: vi.fn(), canRoute: vi.fn(async () => true), exists: vi.fn(async () => true) };
    const harness = createRunnerHarness(createSessionHarness(), null, { resolveModelSelection, modelGroupStart });
    const schedule = baseSchedule({ agentKind: 'codex', modelAgentKind: 'codex', model: 'gone', providerId: 'removed', modelGroup: 'daily' });
    await expect(harness.runner.validateModelSelection(schedule)).resolves.toBeUndefined();
    expect(resolveModelSelection).not.toHaveBeenCalled();
    modelGroupStart.canRoute.mockResolvedValueOnce(false);
    await expect(harness.runner.validateModelSelection(schedule)).rejects.toThrow('modelAgentDeviceId');
  });

  it('does not require a live catalog for unrelated edits or legacy followed models', async () => {
    const resolveModelSelection = vi.fn(async () => { throw new Error('offline'); });
    const harness = createRunnerHarness(createSessionHarness(), null, { resolveModelSelection });
    const saved = baseSchedule({ targetSessionId: 'bound', modelAgentKind: 'codex', model: 'saved' });
    await harness.runner.validateModelSelection({ ...saved, name: 'renamed' }, saved);
    await harness.runner.validateModelSelection({ ...saved, modelAgentKind: undefined });
    await harness.runner.validateModelSelection({ ...saved, executionMode: 'script' });
    expect(resolveModelSelection).not.toHaveBeenCalled();
    expect(mocks.getSessionRowSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    { target: { status: 'archived', agentDeviceId: 'bound-computer' }, location: undefined, expected: 'bound-computer' },
    { target: { status: 'deleted', agentDeviceId: 'old-computer' }, location: undefined, expected: 'fresh-computer' },
    { target: { status: 'archived', source: 'bot', agentDeviceId: 'old-computer' }, location: undefined, expected: 'fresh-computer' },
    { target: null, location: undefined, expected: 'fresh-computer' },
    { target: { status: 'active', agentDeviceId: 'bound-computer' }, location: 'chosen-computer', expected: 'chosen-computer' },
  ])('preserves dispatch location semantics during save: %j', async ({ target, location, expected }) => {
    mocks.getSessionRowSnapshot.mockResolvedValue(target);
    const resolveModelSelection = vi.fn(async (choice: Parameters<typeof resolveScheduledModelSelection>[0]) => choice);
    const harness = createRunnerHarness(createSessionHarness(), null, { resolveModelSelection });
    const saved = baseSchedule({ targetSessionId: 'bound', persistentSession: true,
      agentDeviceId: 'fresh-computer', modelAgentKind: 'codex', model: 'saved-model' });
    await harness.runner.validateModelSelection({ ...saved, modelAgentDeviceId: location });
    expect(resolveModelSelection).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: expected }));
  });

  it('does not validate SSH models against the controller catalog', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', remoteHostId: 'ssh-host' });
    const resolveModelSelection = vi.fn();
    const harness = createRunnerHarness(createSessionHarness(), null, { resolveModelSelection });
    await harness.runner.validateModelSelection(baseSchedule({ targetSessionId: 'bound',
      modelAgentKind: 'codex', model: 'ssh-only-model' }));
    expect(resolveModelSelection).not.toHaveBeenCalled();
  });

  it('lets the ordinary startup funnel allocate a remote group and persists the selected member provider', async () => {
    const h = createSessionHarness();
    const bootstrapSession = vi.fn(async (options: Parameters<Maker['createSession']>[0], signal?: AbortSignal) => {
      expect(signal?.aborted).toBe(false);
      expect(options).toMatchObject({ agentDeviceId: 'group-owner', providerId: 'group-source', workingDir: '/work' });
      // The owner selects a different provider/computer while tools stay here.
      options.agentDeviceId = 'selected-member';
      options.providerId = 'member-source';
      Object.assign(h.session, { agentDeviceId: 'selected-member' });
      return h.session;
    });
    const harness = createRunnerHarness(h, null, { bootstrapSession, resolveModelSelection: async choice => choice });
    const schedule = baseSchedule({ modelAgentKind: 'claude-code', modelAgentDeviceId: 'group-owner',
      model: h.session.model, providerId: 'group-source' });
    const saved = structuredClone(schedule);
    const fire = harness.runner.fire(schedule, createFireContext());
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    h.emit({ type: 'done', data: {} });
    await fire;
    expect(bootstrapSession).toHaveBeenCalledTimes(1);
    expect(harness.createSession).not.toHaveBeenCalled();
    expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(expect.anything(), h.session.id,
      expect.objectContaining({ providerId: 'member-source' }), expect.anything());
    expect(schedule).toEqual(saved);
  });

  it('does not bypass a group allocation denial by starting the configured computer directly', async () => {
    const h = createSessionHarness();
    const denied = new Error('[PROVIDER_GROUP_UNAVAILABLE] no eligible computer');
    const bootstrapSession = vi.fn(async () => { throw denied; });
    const harness = createRunnerHarness(h, null, { bootstrapSession, resolveModelSelection: async choice => choice });
    const schedule = baseSchedule({ modelAgentKind: 'claude-code', modelAgentDeviceId: 'group-owner',
      model: h.session.model, providerId: 'group-source' });
    await expect(harness.runner.fire(schedule, createFireContext())).rejects.toBe(denied);
    expect(bootstrapSession).toHaveBeenCalledTimes(1);
    expect(harness.createSession).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  // Integration: a new automation must pass the remote route to createSession,
  // retain its workspace and avoid consulting a conflicting local provider copy.
  it.each(['claude-code', 'codex', 'pi'] as const)('creates a remote %s automation on the chosen source', async (agentKind) => {
    const h = createSessionHarness();
    Object.assign(h.session, { agentKind, model: 'remote-model', setFastMode: vi.fn() });
    const checkModelRoute = vi.fn(async () => ({ kind: 'reject' as const, reason: 'explicit-source-disabled' as const }));
    const resolveModelSelection = vi.fn(async (choice: Parameters<typeof resolveScheduledModelSelection>[0]) => ({ ...choice, effort: 'high' as const }));
    const harness = createRunnerHarness(h, null, { resolveModelSelection, checkModelRoute });
    const schedule = baseSchedule({ agentKind, modelAgentKind: agentKind, modelAgentDeviceId: 'shared:owner',
      model: 'remote-model', providerId: 'remote-source', effort: 'high' });
    const saved = structuredClone(schedule);
    const opts = await fireToCompletion(harness, h, schedule);
    expect(opts).toMatchObject({ agentDeviceId: 'shared:owner', agentKind, model: 'remote-model',
      providerId: 'remote-source', workingDir: '/work', effort: 'high' });
    expect(resolveModelSelection).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'shared:owner' }),
      { agentDeviceId: 'shared:owner' });
    expect(checkModelRoute).not.toHaveBeenCalled();
    expect(schedule).toEqual(saved);
  });

  // Integration: follow the production runner from model override through completion/failure.
  // The previous route tests asserted the automation model only, never the next user's choice.
  // 2026-10-23 regression: completion restored the runtime and rebuilt a finished
  // task's context. Unit tier: real runner success/failure must leave the native
  // model untouched; the persisted owner preference is applied by the next send.
  it.each([
    ['legacy', 'success'], ['explicit', 'success'],
    ['legacy', 'failure'], ['explicit', 'failure'],
  ] as const)('keeps the native context after %s dispatch %s', async (route, outcome) => {
    const h = createSessionHarness();
    const original = h.session.model;
    const release = vi.fn();
    let baseline: string | null = null;
    const restore = vi.fn(async (_id, profile) => {
      await h.session.setModel(profile.model);
    });
    const scope = createScheduledModelScope({
      createId: () => 'owner-scope',
      read: async () => ({ baseline, profile: {
        agentKind: 'claude-code', model: h.session.model, providerId: null,
        effort: 'high', fastMode: false,
      } }),
      write: async (_id, saved) => { baseline = saved ? JSON.stringify(saved) : null; },
      isBusy: () => false,
      apply: restore,
    });
    const preserve = vi.fn(async () => { await scope.begin(h.session.id); });
    const onModelDispatched = vi.fn(() => {
      expect(h.session.model).toBe('claude-opus-4-8');
    });
    const harness = createRunnerHarness(h, {
      agentKind: 'claude-code', model: original, effort: 'high', workDir: '/work',
    }, {
      sessionAlive: true,
      prepareModelPreferences: preserve,
      onModelDispatched,
      acquirePendingAgentSwitch: async (_id, _signal, selection, scheduledModelOverride) => {
        if (!selection) {
          // Legacy model overrides must bypass owner restoration too.
          expect(scheduledModelOverride).toBe(true);
          return release;
        }
        await scope.begin(h.session.id);
        await h.session.setModel(selection.model);
        return { release, selection };
      },
    });
    const schedule = baseSchedule({
      targetSessionId: h.session.id, model: 'claude-opus-4-8',
      ...(route === 'explicit' ? { modelAgentKind: 'claude-code' as const } : {}),
    });
    if (outcome === 'failure') {
      h.send.mockRejectedValueOnce(new Error('dispatch failed'));
      await expect(harness.runner.fire(schedule, createFireContext())).rejects.toThrow('Session send failed before dispatch');
      expect(onModelDispatched).not.toHaveBeenCalled();
    } else {
      await fireToCompletion(harness, h, schedule);
      expect(onModelDispatched).toHaveBeenCalledWith(h.session.id, expect.any(String));
    }
    expect(restore).not.toHaveBeenCalled();
    expect(h.session.model).toBe('claude-opus-4-8');
    expect(preserve).toHaveBeenCalledTimes(route === 'legacy' ? 1 : 0);
    expect(JSON.parse(baseline!).model).toBe(original);
    // Only the next ordinary send restores the user's route, including after
    // an automation failed before dispatch. Completion itself cannot do it.
    await scope.restore(h.session.id);
    expect(h.session.model).toBe(original);
    expect(baseline).toBeNull();
  });

  describe('resolved automation selection survives the full fire', () => {
    // PR #6830 / unit: existing remote cases only checked the initial catalog.
    // Suspend the selected source during accepted-turn preparation; fire must
    // fail before vendor dispatch, including for a reused remote task. A rejected
    // accepted prompt must be rewound by its exact ID, while fire still fails.
    it.each(['accepted', 'intent'])('rejects a remote source suspended during direct dispatch preparation (%s)', async (stage) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentDeviceId: 'studio' });
      mocks.getSessionProvider.mockReturnValue('remote-sub');
      const providers = [{ id: 'remote-sub', name: 'Remote', connected: true,
        agents: ['claude-code'], routing: { 'claude-code': {} }, suspended: false,
        models: { 'claude-code': [{ id: h.session.model, name: 'Sonnet' }] },
      }] as unknown as ProviderView[];
      const onModelDispatched = vi.fn();
      h.send.mockImplementation(async (_message, options) => {
        await options?.onAccepted?.();
        await options?.resolveAutoReviewUserIntent?.();
        options?.onDispatching?.();
        h.emit({ type: 'done', data: {} });
        return { accepted: true };
      });
      const harness = createRunnerHarness(h, { model: h.session.model, workDir: '/work' }, {
        sessionAlive: true, onModelDispatched,
        resolveModelSelection: async (choice, location) => {
          expect(location).toEqual({ agentDeviceId: 'studio' });
          return resolveScheduledModelSelection(choice, providers);
        },
        beforeDispatchUserTurn: async () => { if (stage === 'accepted') providers[0].suspended = true; },
        readAutoReviewHistory: async () => {
          if (stage === 'intent') providers[0].suspended = true;
          return [];
        },
      });
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentDeviceId: 'studio' });
      await expect(harness.runner.fire(baseSchedule({ targetSessionId: h.session.id }), createFireContext()))
        .rejects.toThrow('Session send failed before dispatch');
      expect(providers[0].suspended).toBe(true);
      expect(onModelDispatched).not.toHaveBeenCalled();
      expect(mocks.createMessage).toHaveBeenCalledOnce();
      const acceptedClientId = mocks.createMessage.mock.calls[0][1].clientId;
      expect(acceptedClientId).toEqual(expect.any(String));
      expect(mocks.rewindPersistedUserMessageAfterClear)
        .toHaveBeenCalledExactlyOnceWith(h.session.id, acceptedClientId, { discard: true });
    });

    // Merge regression, unit: a legacy remote default must not mask an explicit
    // local override. Cover fresh creation and persistent replacement via fire.
    it.each([false, true])('honors local selection over a saved remote default (replacement=%s)', async (replacement) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.5' });
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'deleted', agentDeviceId: 'relocated' });
      const resolveModelSelection = vi.fn(async (choice) => choice);
      const harness = createRunnerHarness(h, null, { resolveModelSelection,
        acquirePendingAgentSwitch: async (_id, _signal, selection) => ({ release: vi.fn(), selection: selection! }),
      });
      harness.runner.attachScheduler({ update: vi.fn(), isRunSilenced: () => false } as unknown as Scheduler);
      await fireToCompletion(harness, h, baseSchedule({ agentKind: 'codex', modelAgentKind: 'codex',
        agentDeviceId: 'studio', modelAgentDeviceId: '', model: 'gpt-5.5', providerId: 'local-provider',
        ...(replacement ? { targetSessionId: h.session.id, persistentSession: true } : {}),
      }));
      expect(harness.createSession.mock.calls[0][0].agentDeviceId).toBeUndefined();
      expect(resolveModelSelection).toHaveBeenCalledWith(expect.objectContaining({
        agentDeviceId: null, providerId: 'local-provider',
      }));
    });

    // PR #6832: fire must resolve a replacement at the saved location from the saved
    // preferences, not the relocated target's clamped copy. Existing replacement cases
    // used identical catalogs. Minimal input: deleted persistent target on another
    // device, with different effort/Fast support. Tier: unit (in-memory host).
    // Windows standalone: 14.30s (collection 10.08s, 72 tests 3.85s). Reuses the
    // existing file-level imports/fixture; no module resets or new real I/O.
    it.each([
      { agentDeviceId: undefined, target: { status: 'deleted' } },
      { agentDeviceId: 'studio', target: { status: 'deleted' } },
      { agentDeviceId: undefined, target: { status: 'archived', source: 'bot' } },
      { agentDeviceId: undefined, target: { status: 'archived', orcaRole: 'worker' as const } },
      { agentDeviceId: undefined, target: { status: 'archived', orcaRemoteLead: '{"leadSessionId":"lead"}' } },
      { agentDeviceId: undefined, target: { status: 'archived', source: 'review' } },
    ])('preserves persistent replacement routing for an unavailable managed/deleted target: %j', async ({ agentDeviceId, target }) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.5' });
      mocks.getSessionRowSnapshot.mockResolvedValue({ ...target, agentDeviceId: 'relocated' });
      const resolveModelSelection = vi.fn(async (choice) => ({ ...choice, effort: 'high' as const }));
      const harness = createRunnerHarness(h, null, {
        acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection: {
          agentKind: 'codex', model: 'gpt-5.5', providerId: 'relocated-provider',
          effort: 'low', fastMode: false,
        } }),
        resolveModelSelection,
      });
      harness.runner.attachScheduler({ update: vi.fn(), isRunSilenced: () => false } as unknown as Scheduler);
      const schedule = baseSchedule({ targetSessionId: h.session.id, persistentSession: true,
        agentDeviceId, agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-5.5',
        providerId: 'saved-provider', effort: 'ultra', fastMode: true });
      const opts = await fireToCompletion(harness, h, schedule);
      expect(resolveModelSelection.mock.calls[0]).toEqual([
        expect.objectContaining({ providerId: 'saved-provider', effort: 'ultra', fastMode: true }),
        ...(agentDeviceId ? [{ agentDeviceId }] : []),
      ]);
      expect(opts).toMatchObject({ providerId: 'saved-provider', effort: 'high' });
      expect(harness.createSession.mock.calls[0][0].agentDeviceId).toBe(agentDeviceId);
    });

    // PR #6832: the old rebinding fixture returned a successful catalog snapshot.
    // Exercise the real selection entry with an unavailable old catalog; fire must
    // still create at the saved location with its route (unit, in-memory host).
    it.each([undefined, 'studio'])('rebinds at %s when the deleted target catalog is unavailable', async (agentDeviceId) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'codex', model: 'gpt-5.5' });
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'deleted', agentDeviceId: 'relocated' });
      const oldCatalog = vi.fn(async () => { throw new Error('old target offline or share revoked'); });
      const resolveModelSelection = vi.fn(async (choice) => ({ ...choice, effort: 'high' as const }));
      const harness = createRunnerHarness(h, null, {
        acquirePendingAgentSwitch: async (_id, _signal, selection) => ({
          release: vi.fn(),
          selection: await applyScheduledModelSelection(selection!, {
            getTarget: async () => ({ agentKind: 'codex', status: 'deleted' }),
            isBusy: () => false,
            resolveSelection: oldCatalog,
            switchHarness: async () => ({ engineReady: true }),
            applyModel: async () => {},
          }),
        }),
        resolveModelSelection,
      });
      harness.runner.attachScheduler({ update: vi.fn(), isRunSilenced: () => false } as unknown as Scheduler);
      const opts = await fireToCompletion(harness, h, baseSchedule({
        targetSessionId: h.session.id, persistentSession: true, agentDeviceId,
        agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-5.5', providerId: 'saved-provider',
      }));
      expect(opts).toMatchObject({ providerId: 'saved-provider', effort: 'high' });
      expect(harness.createSession.mock.calls[0][0].agentDeviceId).toBe(agentDeviceId);
      expect(oldCatalog).not.toHaveBeenCalled();
      expect(resolveModelSelection.mock.calls[0]).toEqual([
        expect.objectContaining({ providerId: 'saved-provider' }),
        ...(agentDeviceId ? [{ agentDeviceId }] : []),
      ]);
    });

    // PR #6832: existing remote coverage only created new tasks. Cold resume and
    // model-triggered rebuild must dispatch at the bound row's current location,
    // even when the automation still saves its original location. Tier: unit.
    it.each(['cold', 'rebuild'] as const)('keeps the bound task location during %s resume', async (mode) => {
      const h = createSessionHarness();
      if (mode === 'rebuild') Object.assign(h.session, { requiresModelSwitchRebuild: async () => true });
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', agentDeviceId: 'relocated' });
      const harness = createRunnerHarness(h, { model: h.session.model, workDir: '/work', sdkSessionId: 'native-history' }, {
        sessionAlive: mode === 'rebuild',
        resolveModelSelection: async (choice) => choice,
      });
      const opts = await fireToCompletion(harness, h, baseSchedule({
        targetSessionId: h.session.id, persistentSession: true, agentDeviceId: 'original',
      }));
      expect(opts).toMatchObject({ agentDeviceId: 'relocated', resumeSessionId: 'native-history' });
      expect(harness.closeSession).toHaveBeenCalledTimes(mode === 'rebuild' ? 1 : 0);
    });

    it.each(['active', 'deleted', 'missing'] as const)('uses the explicit Pi route for a %s Codex target', async (status) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'pi', model: 'shared-model' });
      const release = vi.fn();
      const providers = [{
        id: 'selected', name: 'Selected', source: 'user', connected: true, agents: ['pi'],
        auth: { method: 'none' }, routing: { pi: {} },
        models: { pi: [{ id: 'shared-model', name: 'Shared', efforts: ['medium', 'high'], defaultEffort: 'high', supportsFastMode: false }] },
      }] as unknown as ProviderView[];
      mocks.getSessionRowSnapshot.mockResolvedValue(status === 'missing' ? null : { status });
      const harness = createRunnerHarness(h, { agentKind: 'pi', model: 'shared-model', effort: 'high', fastMode: false, workDir: '/work' }, {
        sessionAlive: status === 'active',
        resolveModelSelection: async (choice) => resolveScheduledModelSelection(choice, providers),
        // The merged copy deliberately conflicts with the selected provider copy.
        availableModels: [{ id: 'shared-model', efforts: ['low'], defaultEffort: 'low' }],
        acquirePendingAgentSwitch: async (_id, _signal, selection) => ({
          release,
          selection: await applyScheduledModelSelection(selection!, {
            getTarget: async () => status === 'missing' ? null : { agentKind: 'codex', status },
            isBusy: () => false,
            resolveSelection: async (choice) => resolveScheduledModelSelection(choice, providers),
            switchHarness: async () => ({ engineReady: true }),
            applyModel: async () => {},
          }),
        }),
      });
      const schedule = baseSchedule({ agentKind: 'codex', modelAgentKind: 'pi', model: 'shared-model',
        targetSessionId: h.session.id, persistentSession: true, effort: 'ultra', fastMode: true });
      let row = scheduleCreateToRow(schedule) as Parameters<typeof scheduleToCamel>[0];
      const updateRow = vi.fn(async (_id: string, patch: Partial<Schedule>) => {
        row = { ...row, ...schedulePatchToRow(patch) };
        return scheduleToCamel(row);
      });
      const scheduler = new Scheduler({ runner: harness.runner, storage: {
        get: async () => scheduleToCamel(row),
        update: updateRow,
      } as unknown as ScheduleStorage });
      harness.runner.attachScheduler(scheduler);
      const saved = structuredClone(schedule);
      const opts = await fireToCompletion(harness, h, schedule);
      expect(opts).toMatchObject({ agentKind: 'pi', model: 'shared-model', providerId: 'selected', effort: 'high', fastMode: false });
      expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(h.session.id, false);
      expect(mocks.setSessionEffort).toHaveBeenLastCalledWith(h.session.id, 'high');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(expect.anything(), h.session.id,
        expect.objectContaining({ effort: 'high', fastMode: false, providerId: 'selected' }), expect.anything());
      expect(mocks.setSessionProvider).toHaveBeenCalledWith(h.session.id, 'selected');
      expect(h.setEffort.mock.calls.flat()).not.toContain('low');
      expect(schedule).toEqual(saved);
      expect(release).toHaveBeenCalledTimes(1);
      const bindingWrites = updateRow.mock.calls
        .filter(([, patch]) => Object.hasOwn(patch, 'targetSessionId'))
        .map(([id, patch]) => [id, patch.targetSessionId]);
      expect(bindingWrites).toEqual(status === 'active' ? [] : [
        [schedule.id, undefined], [schedule.id, h.session.id],
      ]);
      expect((await scheduler.get(schedule.id))?.targetSessionId).toBe(h.session.id);
      if (status !== 'active') {
        expect(harness.createSession.mock.calls[0][0].id).not.toBe(schedule.targetSessionId);
      }
    });

    it.each([null, 'ultra', 'none'] as const)('resolves fresh explicit routes before creation, including %s effort', async (effort) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'pi', model: 'shared-model' });
      const selectedEfforts = effort === 'none' ? [] : ['medium', 'high'];
      const providers = [{
        id: 'selected', name: 'Selected', connected: true, agents: ['pi'], routing: { pi: {} },
        models: { pi: [{ id: 'shared-model', name: 'Shared', efforts: selectedEfforts,
          defaultEffort: effort === 'none' ? null : 'high', supportsFastMode: false }] },
      }, {
        id: 'other', name: 'Other', connected: true, agents: ['pi'], routing: { pi: {} },
        models: { pi: [{ id: 'shared-model', name: 'Shared', efforts: ['ultra'], defaultEffort: 'ultra', supportsFastMode: true }] },
      }] as unknown as ProviderView[];
      const resolveModelSelection = vi.fn(async (choice) => resolveScheduledModelSelection(choice, providers));
      const harness = createRunnerHarness(h, null, {
        availableModels: [{ id: 'shared-model', efforts: ['ultra'], defaultEffort: 'ultra' }],
        resolveModelSelection,
      });
      const schedule = baseSchedule({ agentKind: 'pi', modelAgentKind: 'pi', model: 'shared-model',
        providerId: 'selected', effort: effort === null ? undefined : 'ultra', fastMode: true });
      const saved = structuredClone(schedule);
      const opts = await fireToCompletion(harness, h, schedule);
      const expectedEffort = effort === 'none' ? undefined : 'high';
      expect(opts).toMatchObject({ agentKind: 'pi', model: 'shared-model', providerId: 'selected',
        effort: expectedEffort, fastMode: false });
      expect(resolveModelSelection).toHaveBeenCalledTimes(1);
      expect(resolveModelSelection.mock.invocationCallOrder[0]).toBeLessThan(harness.createSession.mock.invocationCallOrder[0]);
      expect(mocks.setSessionFastMode).toHaveBeenLastCalledWith(h.session.id, false);
      expect(mocks.setSessionEffort).toHaveBeenLastCalledWith(h.session.id, expectedEffort ?? null);
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(expect.anything(), h.session.id,
        expect.objectContaining({ effort: expectedEffort, fastMode: false, providerId: 'selected' }), expect.anything());
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(schedule).toEqual(saved);
    });

    it('keeps resolved null effort instead of restoring saved or historical tiers', async () => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'pi', model: 'fixed-model' });
      const harness = createRunnerHarness(h, { agentKind: 'pi', model: 'fixed-model', effort: 'ultra', workDir: '/work' }, {
        sessionAlive: true,
        availableModels: [{ id: 'fixed-model', efforts: ['low'], defaultEffort: 'low' }],
        acquirePendingAgentSwitch: async () => ({ release: vi.fn(), selection: {
          agentKind: 'pi', model: 'fixed-model', providerId: 'selected', effort: null, fastMode: false,
        } }),
      });
      const opts = await fireToCompletion(harness, h, baseSchedule({ agentKind: 'pi', modelAgentKind: 'pi',
        model: 'fixed-model', targetSessionId: h.session.id, effort: 'high', fastMode: true }));
      expect(opts.effort).toBeUndefined();
      expect(h.setEffort).not.toHaveBeenCalled();
      expect(mocks.setSessionEffort).toHaveBeenLastCalledWith(h.session.id, null);
      expect(mocks.backfillSessionMeta.mock.calls.at(-1)?.[2].effort).toBeUndefined();
    });

    // 自动化选了另一台电脑上的供应商:新建任务必须带上运行位置,并按那台的目录解析;本机停用轴
    // 与默认路由不参与(修复前本机裁决把那台的来源判成不可用,且任务建在本机)。
    it.each(['resolved', 'unavailable'] as const)('creates a fresh remote-agent task on its computer (%s)', async (outcome) => {
      const h = createSessionHarness();
      const remoteProviders = [{
        id: 'remote-sub', name: 'Remote', connected: true, agents: ['claude-code'], routing: { 'claude-code': {} },
        models: { 'claude-code': [{ id: 'claude-opus-5-5', name: 'Opus', efforts: ['high'], defaultEffort: 'high' }] },
      }] as unknown as ProviderView[];
      const resolveModelSelection = vi.fn(async (choice: Parameters<typeof resolveScheduledModelSelection>[0],
        location?: { agentDeviceId: string }) => {
        if (outcome === 'unavailable') throw new Error('[REMOTE_AGENT_UNAVAILABLE] Selected remote provider or model is unavailable.');
        expect(location).toEqual({ agentDeviceId: 'studio' });
        return resolveScheduledModelSelection(choice, remoteProviders);
      });
      const checkModelRoute = vi.fn(async () => ({ kind: 'reject' as const, reason: 'explicit-source-unavailable' as const }));
      const resolveDefaultModelRoute = vi.fn(async () => null);
      // 建好的任务行带运行位置,派发前复核按那台电脑处理(生产 isAgentOnOtherDevice 读 sessions 行)。
      const harness = createRunnerHarness(h, null, { resolveModelSelection, checkModelRoute, resolveDefaultModelRoute,
        isAgentOnOtherDevice: async () => true });
      const schedule = baseSchedule({ modelAgentKind: 'claude-code', model: 'claude-opus-5-5',
        providerId: 'remote-sub', agentDeviceId: 'studio' });
      if (outcome === 'unavailable') {
        await expect(harness.runner.fire(schedule, createFireContext())).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
        expect(harness.createSession).not.toHaveBeenCalled();
      } else {
        const opts = await fireToCompletion(harness, h, schedule);
        expect(opts).toMatchObject({ agentDeviceId: 'studio', providerId: 'remote-sub', model: 'claude-opus-5-5', effort: 'high' });
      }
      expect(checkModelRoute).not.toHaveBeenCalled();
      expect(resolveDefaultModelRoute).not.toHaveBeenCalled();
    });
  });

  describe('effort reconcile —— fire 时按所选模型能力 clamp(issue #456)', () => {
    it('超额档(gpt-5.5 只到 xhigh + effort=max)→ createSession 收到 clamp 后的 xhigh', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, null, {
        availableModels: [
          { id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        ],
      });
      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'codex', model: 'gpt-5.5', effort: 'max' }),
      );
      expect(opts.effort).toBe('xhigh');
    });

    it('R27:隐式改道后按落地拷贝 reconcile —— effort clamp 到拷贝档、Fast 不支持即清', async () => {
      // merged capability 支持 max,但改道后的 anthropic 拷贝只到 high 且不支持 Fast:
      // createSession 必须收到 (effort=high, fastMode=false, providerId=anthropic)。
      // provider store mock 做成有状态:fire 入口改道后 4.4.2 会 setSessionProvider,
      // 派发前重裁决读到它 ⇒ pass,不再二次改道。
      let storedProvider: string | null = null;
      mocks.setSessionProvider.mockImplementation((_id: string, pid: string | null) => {
        storedProvider = pid;
      });
      mocks.getSessionProvider.mockImplementation(() => storedProvider);
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, null, {
        availableModels: [
          {
            id: 'gpt-5.5',
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'high',
          },
        ],
        checkModelRoute: vi.fn(async (_a, _m, providerId) =>
          providerId
            ? { kind: 'pass' as const }
            : { kind: 'reroute' as const, providerId: 'anthropic' },
        ),
        resolveRouteCopyCapabilities: vi.fn(async () => ({
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          supportsFastMode: false,
        })),
      });
      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'codex', model: 'gpt-5.5', effort: 'max', fastMode: true }),
      );
      expect(opts).toMatchObject({ effort: 'high', fastMode: false, providerId: 'anthropic' });
    });

    it('模型支持该档(gpt-5.6-sol + effort=ultra)→ 原样透传,不降级(保 #352)', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, null, {
        availableModels: [
          {
            id: 'gpt-5.6-sol',
            efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            defaultEffort: 'high',
          },
        ],
      });
      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'codex', model: 'gpt-5.6-sol', effort: 'ultra' }),
      );
      expect(opts.effort).toBe('ultra');
    });
  });

  describe('Pi 派发前路由重裁决', () => {
    it('Pi 完成准备后来源再变化时拒绝本次发送，保留当前会话', async () => {
      const checkModelRoute = vi
        .fn()
        .mockResolvedValueOnce({ kind: 'pass' as const })
        .mockResolvedValueOnce({ kind: 'pass' as const })
        .mockResolvedValueOnce({ kind: 'reroute' as const, providerId: 'byom-b' });
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      (h.session as { model: string }).model = 'chatgpt/gpt-5.6-sol';
      const harness = createRunnerHarness(h, null, { checkModelRoute });

      await expect(
        harness.runner.fire(
          baseSchedule({ agentKind: 'pi', model: 'chatgpt/gpt-5.6-sol' }),
          createFireContext(),
        ),
      ).rejects.toThrow(/Session send failed before dispatch/);
      expect(checkModelRoute).toHaveBeenCalledTimes(3);
      expect(h.setModel).not.toHaveBeenCalled();
      expect(mocks.setSessionProvider).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });
  });

  it('leaves route decisions for a task whose agent runs on another computer to that computer', async () => {
    const h = createSessionHarness();
    (h.session as { agentKind: string }).agentKind = 'pi';
    (h.session as { model: string }).model = 'spark/qwen';
    const transaction = vi.fn(async () => ({ status: 'applied' as const }));
    const checkModelRoute = vi.fn()
      .mockResolvedValueOnce({ kind: 'pass' as const })
      .mockResolvedValue({ kind: 'reject' as const, reason: 'model-unavailable' });
    const isAgentOnOtherDevice = vi.fn(async (sessionId: string) => sessionId === 'scheduler-session');
    const harness = createRunnerHarness(h, null, {
      checkModelRoute, isAgentOnOtherDevice, applyPiModelSelectionUnderLock: transaction,
    });
    await fireToCompletion(harness, h, baseSchedule({ agentKind: 'pi', model: h.session.model }));
    // 新建任务时的那一次照常裁决(定时任务新建的任务在本机运行)；绑定到这个任务之后不再用本机目录裁决。
    expect(checkModelRoute).toHaveBeenCalledTimes(1);
    expect(isAgentOnOtherDevice).toHaveBeenCalledWith('scheduler-session');
    expect(transaction).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('keeps deciding routes here when the lookup fails', async () => {
    const h = createSessionHarness();
    (h.session as { agentKind: string }).agentKind = 'pi';
    (h.session as { model: string }).model = 'chatgpt/gpt-5.6-sol';
    const checkModelRoute = vi.fn(async () => ({ kind: 'pass' as const }));
    const harness = createRunnerHarness(h, null, {
      checkModelRoute,
      isAgentOnOtherDevice: vi.fn(async () => {
        throw new Error('db closed');
      }),
    });
    await fireToCompletion(harness, h, baseSchedule({ agentKind: 'pi', model: h.session.model }));
    expect(checkModelRoute.mock.calls.length).toBeGreaterThan(1);
  });

  it('prepares a late Pi reroute before binding the result listener or sending', async () => {
    const h = createSessionHarness();
    (h.session as { agentKind: string }).agentKind = 'pi';
    (h.session as { model: string }).model = 'chatgpt/gpt-5.6-sol';
    const listener = vi.spyOn(h.session, 'onEvent');
    const transaction = vi.fn(async () => ({ status: 'applied' as const }));
    const checkModelRoute = vi.fn()
      .mockResolvedValueOnce({ kind: 'pass' as const })
      .mockResolvedValueOnce({ kind: 'reroute' as const, providerId: 'byom-b' })
      .mockResolvedValue({ kind: 'pass' as const });
    const harness = createRunnerHarness(h, null, {
      checkModelRoute, applyPiModelSelectionUnderLock: transaction,
    });
    await fireToCompletion(harness, h, baseSchedule({ agentKind: 'pi', model: h.session.model }));
    expect(transaction).toHaveBeenCalledWith('scheduler-session', h.session.model, 'byom-b',
      { model: h.session.model, providerId: null },
      { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true });
    expect(transaction.mock.invocationCallOrder[0]).toBeLessThan(listener.mock.invocationCallOrder[0]);
    expect(transaction.mock.invocationCallOrder[0]).toBeLessThan(h.send.mock.invocationCallOrder[0]);
    expect(harness.closeSession).not.toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
  });

  describe('non-heartbeat (每次新建 session)', () => {
    it('schedule.model 留空时 Claude 按新建任务默认实时解析 model + 来源,不写死型号', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      }));
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      const opts = await fireToCompletion(harness, h, baseSchedule({ model: undefined }));

      expect(resolveDefaultModelRoute).toHaveBeenCalledWith('claude-code', null);
      expect(opts.model).toBe('claude-opus-5-5');
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'anthropic' }),
      );
      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'anthropic');
    });

    it('schedule.model 留空时 Codex 按新建任务默认实时解析,并把来源写入会话', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'gpt-6-astra',
        providerId: 'openai',
      }));
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: undefined, agentKind: 'codex' }),
      );

      expect(resolveDefaultModelRoute).toHaveBeenCalledWith('codex', null);
      expect(opts.model).toBe('gpt-6-astra');
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'openai' }),
      );
      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'openai');
    });

    it('schedule.model 留空且没有可用来源时在创建会话前明确失败,不落到写死的型号', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, null, {
        resolveDefaultModelRoute: vi.fn(async () => null),
      });

      await expect(
        harness.runner.fire(baseSchedule({ model: undefined }), createFireContext()),
      ).rejects.toThrow('claude-code has no connected model source');
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('Pi 空模型按同一已连接来源解析 model + providerId，不能落到 Cindy 的 Sonnet 路由', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'byom/llama-4',
        providerId: 'local-byom',
      }));
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'pi', model: undefined, providerId: 'local-byom' }),
      );

      expect(resolveDefaultModelRoute).toHaveBeenCalledWith('pi', 'local-byom');
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: 'pi',
          model: 'byom/llama-4',
          providerId: 'local-byom',
        }),
      );
    });

    it('Pi 空模型的动态来源只用于创建，不固化成 Claude 式 session 来源', async () => {
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'byom/llama-4',
        providerId: 'local-byom',
      }));
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'pi', model: undefined, providerId: undefined }),
      );

      expect(resolveDefaultModelRoute).toHaveBeenCalledWith('pi', null);
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: 'pi',
          model: 'byom/llama-4',
          providerId: 'local-byom',
        }),
      );
      expect(mocks.setSessionProvider).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ providerId: undefined }),
        expect.anything(),
      );
    });

    it('Pi 空模型且没有已连接来源时在创建会话前明确失败', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => null);
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      await expect(
        harness.runner.fire(
          baseSchedule({ agentKind: 'pi', model: undefined, providerId: undefined }),
          createFireContext(),
        ),
      ).rejects.toThrow('pi has no connected model source');
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('schedule.model 显式设置时原样透传', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h);

      const opts = await fireToCompletion(harness, h, baseSchedule({ model: 'claude-sonnet-4-6' }));

      expect(opts.model).toBe('claude-sonnet-4-6');
      expect(h.setModel).not.toHaveBeenCalled();
    });
  });

  describe('heartbeat (持续会话绑定)', () => {
    const HEARTBEAT_META = {
      model: 'claude-opus-4-7',
      effort: 'high',
      workDir: '/work',
      sdkSessionId: 'sdk-1',
    };

    it('continues a primary persistent task locally and skips it after transfer to another execution host', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META);
      const task = baseSchedule({ persistentSession: true, targetSessionId: 'scheduler-session', primaryHostKey: 'public/cindy-contacts' });
      await fireToCompletion(harness, h, task);
      const calls = h.send.mock.calls.length;
      expect(calls).toBe(1);
      for (const location of [{ agentDeviceId: 'other' }, { remoteHostId: 'ssh' }]) {
        mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', ...location });
        expect(await harness.runner.fire(task, createFireContext())).toMatchObject({ skipped: true, sessionId: 'scheduler-session' });
      }
      expect(h.send).toHaveBeenCalledTimes(calls);
    });

    // Unit, #15631: a normal bound fire owns the remote model call through its single send.
    // A local-only scheduler fixture could not detect a dropped ownership guard.
    it('passes the current fire guard to the remote model switch before sending once', async () => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentDeviceId: 'executor' });
      const harness = createRunnerHarness(h, HEARTBEAT_META, { sessionAlive: true, resolveModelSelection: async route => route });
      const ctx = createFireContext();
      const canDispatch = vi.fn(() => true);
      const task = baseSchedule({ model: 'claude-opus-4-8', targetSessionId: h.session.id });
      const fire = harness.runner.fire(task, { ...ctx, canDispatch });
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
      const options = h.setModel.mock.calls[0]?.[1] as { assertScheduledModelCurrent(): void };
      expect(options.assertScheduledModelCurrent).not.toThrow();
      canDispatch.mockReturnValueOnce(false);
      expect(options.assertScheduledModelCurrent).toThrow('no longer current');
      h.emit({ type: 'done', data: {} });
      await fire;
      expect(h.setModel).toHaveBeenCalledOnce();
      expect(h.send).toHaveBeenCalledOnce();
    });

    it('schedule.model 显式设置时优先于绑定 session 的 meta.model，并同步给运行时 + 落库', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META);

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: 'claude-opus-4-8', targetSessionId: 'scheduler-session' }),
      );

      expect(opts.model).toBe('claude-opus-4-8');
      // createSession 可能复用进程内 active session（忽略 opts.model），必须显式 setModel
      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8');
      // sessions.model 落库，让 chat UI picker 与下次 fire 的 meta.model 一致
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-4-8' }),
        expect.anything(),
      );
    });

    it('schedule.model 留空时沿用 meta.model，不触发 setModel / model 落库', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META);

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: undefined, targetSessionId: 'scheduler-session' }),
      );

      expect(opts.model).toBe('claude-opus-4-7');
      expect(h.setModel).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: undefined }),
        expect.anything(),
      );
    });

    it('schedule.model 与 meta.model 相同时不做多余的 setModel 同步', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META);

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: 'claude-opus-4-7', targetSessionId: 'scheduler-session' }),
      );

      expect(opts.model).toBe('claude-opus-4-7');
      expect(h.setModel).not.toHaveBeenCalled();
    });

    // 2026-11-16 regression, unit: a bound drift check saved as Claude Code + a Claude
    // subscription model without modelAgentKind fired after its task had moved to Codex.
    // The model-only override kept Codex and was refused with 403. Minimal input: legacy
    // schedule (agentKind=claude-code, model set) and a task whose current Harness is
    // Codex. Same-Harness tasks keep the follow-task override path.
    it.each([
      { current: 'codex' as const, switches: true },
      { current: 'claude-code' as const, switches: false },
    ])('legacy model-only override on a $current task (switches=$switches)', async ({ current, switches }) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: current, model: current === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5' });
      const switchHarness = vi.fn(async () => ({ engineReady: true }));
      const acquirePendingAgentSwitch = vi.fn(async (
        _id: string, _signal?: AbortSignal, selection?: Parameters<typeof applyScheduledModelSelection>[0],
      ) => selection ? {
        release: vi.fn(),
        selection: await applyScheduledModelSelection(selection, {
          getTarget: async () => ({ agentKind: current, status: 'active' }),
          isBusy: () => false,
          resolveSelection: async (choice) => choice,
          switchHarness,
          applyModel: async () => {},
        }),
      } : vi.fn());
      const harness = createRunnerHarness(h, {
        agentKind: current, model: h.session.model, workDir: '/work', sdkSessionId: 'sdk-1',
      }, { acquirePendingAgentSwitch });
      const opts = await fireToCompletion(harness, h, baseSchedule({
        targetSessionId: h.session.id, agentKind: 'claude-code',
        model: 'claude-sonnet-5-5', providerId: 'anthropic',
      })) as { agentKind?: string; model: string };
      expect(opts).toMatchObject({ agentKind: 'claude-code', model: 'claude-sonnet-5-5' });
      if (switches) {
        expect(acquirePendingAgentSwitch.mock.calls[0][2]).toMatchObject({
          agentKind: 'claude-code', model: 'claude-sonnet-5-5', providerId: 'anthropic',
        });
        expect(switchHarness).toHaveBeenCalledOnce();
      } else {
        expect(acquirePendingAgentSwitch.mock.calls[0][2]).toBeUndefined();
        expect(switchHarness).not.toHaveBeenCalled();
      }
    });

    it('复用 Codex 的 context Host 身份变化时先关闭旧 handle，再 cold resume', async () => {
      mocks.getSessionProvider.mockReturnValue('mygpt');
      const h = createSessionHarness();
      Object.assign(h.session as unknown as Record<string, unknown>, {
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
      });
      const requiresModelSwitchRebuild = vi.fn(async () => true);
      Object.assign(h.session as unknown as Record<string, unknown>, {
        requiresModelSwitchRebuild,
      });
      const harness = createRunnerHarness(
        h,
        { model: 'gpt-5.6-sol', effort: 'high', workDir: '/work', sdkSessionId: 'sdk-codex-1' },
        { sessionAlive: true },
      );

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'codex',
          model: 'gpt-5.6-sol',
          providerId: 'mygpt',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('gpt-5.6-sol', {
        providerId: 'mygpt',
      });
      expect(harness.closeSession).toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
      expect(harness.closeSession.mock.invocationCallOrder[0]).toBeLessThan(
        harness.createSession.mock.invocationCallOrder[0],
      );
      expect(opts.model).toBe('gpt-5.6-sol');
      expect(h.setModel).not.toHaveBeenCalled();
    });

    // #12714, unit: only a verified cold resume may receive the one-shot prompt.
    it.each(['resume', 'cancel', 'cancel during resume', 'owner changed during resume', 'missing checkpoint', 'replacement', 'wrong model', 'source mismatch', 'busy once', 'busy recurring'] as const)(
      'late Codex rebuild before dispatch: %s',
      async (scenario) => {
        mocks.getSessionProvider.mockReturnValue('mygpt');
        const h = createSessionHarness();
        Object.assign(h.session as unknown as Record<string, unknown>, {
          agentKind: 'codex',
          model: 'gpt-5.4',
          requiresModelSwitchRebuild: vi.fn(async () => false),
          sdkSessionId: 'sdk-codex-1',
        });
        const rebuildError = Object.assign(
          new Error('Codex model switch requires rebuilding the current session handle'),
          { code: 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD' },
        );
        const controller = new AbortController();
        h.setModel.mockImplementation(async () => {
          if (scenario === 'cancel') controller.abort();
          if (scenario === 'replacement') active = resumed.session;
          if (scenario.startsWith('busy')) Object.assign(h.session, { isTurnRunning: () => true });
          throw rebuildError;
        });
        const resumed = createSessionHarness();
        Object.assign(resumed.session, {
          agentKind: 'codex',
          sdkSessionId: 'sdk-codex-1',
          model: scenario === 'wrong model' ? 'gpt-5.4' : 'gpt-5.6-sol',
        });
        let active: Session | undefined = h.session;
        const harness = createRunnerHarness(
          h,
          {
            model: 'gpt-5.4',
            effort: 'high',
            workDir: '/work',
            sdkSessionId: scenario === 'missing checkpoint' ? undefined : 'sdk-codex-1',
          },
          {
            sessionAlive: true,
            getSession: () => active,
            closeSessionIfCurrent: async (candidate) => {
              if (active === candidate) active = undefined;
            },
            acquirePendingAgentSwitch: async () => () => {},
          },
        );

        harness.closeSession.mockImplementation(async () => {
          active = undefined;
        });
        harness.createSession
          .mockResolvedValueOnce(h.session)
          .mockImplementationOnce(async () => {
            active = resumed.session;
            if (scenario === 'cancel during resume') controller.abort();
            return active;
          });
        const run = harness.runner.fire(
          baseSchedule({
            agentKind: 'codex',
            recurring: scenario === 'busy recurring',
            model: 'gpt-5.6-sol',
            providerId: scenario === 'source mismatch' ? undefined : 'mygpt',
            targetSessionId: 'scheduler-session',
          }),
          {
            ...createFireContext(),
            signal: controller.signal,
            assertFireContext: () => {
              if (scenario === 'owner changed during resume' && active === resumed.session)
                throw new Error('owner changed');
            },
          },
        );
        if (scenario === 'resume') {
          await vi.waitFor(() => expect(resumed.send).toHaveBeenCalledOnce());
          resumed.emit({ type: 'done', data: {} });
          expect(await run).toMatchObject({ sessionId: h.session.id });
          expect(harness.createSession.mock.calls[1][0]).toMatchObject({
            id: h.session.id,
            resumeSessionId: 'sdk-codex-1',
            model: 'gpt-5.6-sol',
            providerId: 'mygpt',
          });
        } else {
          if (scenario === 'busy recurring') {
            await expect(run).resolves.toMatchObject({ sessionId: h.session.id, deferred: true });
          } else {
            const reason = scenario.startsWith('cancel') ? /abort/i : scenario === 'owner changed during resume' ? /owner changed/ : scenario === 'busy once' ? /SESSION_RUNNING/ : /prompt was not sent.*Run now/i;
            await expect(run).rejects.toThrow(reason);
          }
          expect(resumed.send).not.toHaveBeenCalled();
          expect(mocks.backfillSessionMeta).not.toHaveBeenCalled();
          if (scenario === 'wrong model' || scenario.endsWith('during resume')) {
            expect(active).toBeUndefined();
          } else {
            expect(harness.closeSession).not.toHaveBeenCalled();
          }
        }
        expect(h.setModel).toHaveBeenCalledWith('gpt-5.6-sol');
        expect(h.send).not.toHaveBeenCalled();
      },
    );
    it('一次性 Codex 任务在最后检查要求重建时不投递，重新运行后仅投递一次', async () => {
      mocks.getSessionProvider.mockReturnValue('mygpt');
      const h = createSessionHarness();
      Object.assign(h.session as unknown as Record<string, unknown>, {
        agentKind: 'codex',
        model: 'gpt-5.4',
        requiresModelSwitchRebuild: vi.fn(async () => true).mockResolvedValueOnce(false),
      });
      const rebuildError = Object.assign(
        new Error('Codex model switch requires rebuilding the current session handle'),
        { code: 'CODEX_MODEL_SWITCH_REQUIRES_REBUILD' },
      );
      h.setModel.mockRejectedValueOnce(rebuildError);
      const harness = createRunnerHarness(
        h,
        { model: 'gpt-5.4', effort: 'high', workDir: '/work', sdkSessionId: 'sdk-codex-1' },
        { sessionAlive: true },
      );

      const schedule = baseSchedule({
        agentKind: 'codex',
        recurring: false,
        model: 'gpt-5.6-sol',
        providerId: 'mygpt',
        targetSessionId: h.session.id,
      });
      await expect(harness.runner.fire(schedule, createFireContext())).rejects.toThrow(
        /prompt was not sent.*Run Now/i,
      );

      expect(h.setModel).toHaveBeenCalledWith('gpt-5.6-sol');
      expect(h.send).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).not.toHaveBeenCalled();
      expect(harness.closeSession).not.toHaveBeenCalled();

      const rebuilt = createSessionHarness();
      Object.assign(rebuilt.session, { agentKind: 'codex', model: schedule.model });
      harness.createSession.mockResolvedValueOnce(rebuilt.session);
      await fireToCompletion(harness, rebuilt, { ...schedule, status: 'expired' });
      expect(harness.closeSession).toHaveBeenCalledWith(h.session.id, 'runtime-refresh');
      expect(harness.createSession).toHaveBeenLastCalledWith(expect.objectContaining({
        id: h.session.id, model: schedule.model, resumeSessionId: 'sdk-codex-1',
      }));
      expect(h.send).not.toHaveBeenCalled();
      expect(rebuilt.send).toHaveBeenCalledTimes(1);
    });

    it('setModel 失败不阻断 fire（非致命，fresh spawn 路径 opts.model 已生效）', async () => {
      const h = createSessionHarness();
      h.setModel.mockRejectedValue(new Error('switchModel not supported'));
      const harness = createRunnerHarness(h, HEARTBEAT_META);

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: 'claude-opus-4-8', targetSessionId: 'scheduler-session' }),
      );

      expect(opts.model).toBe('claude-opus-4-8');
      expect(h.send).toHaveBeenCalled();
      // fresh spawn 路径 opts.model 已在 createSession 生效, setModel 只是幂等兜底,
      // 失败也照常落库 —— meta 与实际运行一致。
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-4-8' }),
        expect.anything(),
      );
    });

    it('复用 active session 时 setModel 失败 → 跳过 model 落库, 下次 fire 可重试', async () => {
      // 反例锁定: 复用路径 createSession 忽略 opts.model, setModel 是唯一生效通道。
      // 失败仍落库的话 meta.model 变成新值 → 下次 fire 判定"无变化"不再 setModel,
      // 运行时永远停在旧 model 且 UI 显示新值（review thread: only persist after success）。
      const h = createSessionHarness();
      h.setModel.mockRejectedValue(new Error('transient RPC failure'));
      const harness = createRunnerHarness(h, HEARTBEAT_META, { sessionAlive: true });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: 'claude-opus-4-8', targetSessionId: 'scheduler-session' }),
      );

      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: undefined }),
        expect.anything(),
      );
    });

    it('复用 active session 时 setEffort 失败 → 跳过 effort 落库, 下次 fire 可重试', async () => {
      const h = createSessionHarness();
      h.setEffort.mockRejectedValue(new Error('transient RPC failure'));
      const harness = createRunnerHarness(h, HEARTBEAT_META, { sessionAlive: true });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-7', // 与 meta 相同, 不触发 model 同步
          effort: 'xhigh',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ effort: undefined }),
        expect.anything(),
      );
    });

    it('复用 active session 时 setModel / setEffort 成功 → 照常落库', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META, { sessionAlive: true });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-8',
          effort: 'xhigh',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-4-8', effort: 'xhigh' }),
        expect.anything(),
      );
    });

    it('复用会话 + 超额 effort → setEffort / 落库用 clamp 后的档,不把超额档透给运行时(issue #456)', async () => {
      // heartbeat 直发路径的 reconcile 覆盖:meta.effort=high、schedule.effort=max,而
      // 绑定模型仅到 xhigh → setEffort 必须收 clamp 后的 xhigh(不是裸 max),落库同理。
      const h = createSessionHarness();
      // 复用会话实际在跑的模型 = live session.model(此用例无 setModel 切换,= meta.model)。
      (h.session as { model: string }).model = 'claude-opus-4-7';
      const harness = createRunnerHarness(h, HEARTBEAT_META, {
        sessionAlive: true,
        availableModels: [
          {
            id: 'claude-opus-4-7',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
          },
        ],
      });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-7', // 与 meta.model 相同,不触发 setModel,隔离 effort 断言
          effort: 'max',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
      // 复用路径 setEffort 成功 → 落 clamp 后的实际运行值(session 行反映真跑的档)。
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ effort: 'xhigh' }),
        expect.anything(),
      );
    });

    it('复用会话 + 模型支持的 effort → 原样下发,不降级(保 #352,heartbeat 路径)', async () => {
      const h = createSessionHarness();
      // 复用会话实际在跑的模型 = live session.model(此用例无 setModel 切换,= meta.model)。
      (h.session as { model: string }).model = 'claude-opus-4-7';
      const harness = createRunnerHarness(h, HEARTBEAT_META, {
        sessionAlive: true,
        availableModels: [
          {
            id: 'claude-opus-4-7',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
          },
        ],
      });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-7',
          effort: 'xhigh', // 模型支持 → 不动
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
    });

    it('复用会话 + setModel 失败 → effort 按仍在运行的旧模型 clamp,不套新模型的档(PR #479 review)', async () => {
      // 旧模型(meta.model)支持 max、新模型(schedule.model)仅到 xhigh;复用会话且 setModel 被拒
      // → 运行时仍停在旧模型 → setEffort 必须用「为旧模型 clamp 的 max」,而非「为新模型 clamp 的 xhigh」。
      // (efforts 由 availableModels 桩注入,与真实模型能力无关,只驱动本用例的 clamp 场景。)
      const h = createSessionHarness();
      h.setModel.mockRejectedValue(new Error('switchModel rejected'));
      // Claude setModel 抛错 → handle.model 不变,运行时仍停在旧模型 claude-opus-4-7。
      (h.session as { model: string }).model = 'claude-opus-4-7';
      const harness = createRunnerHarness(
        h,
        { model: 'claude-opus-4-7', effort: 'high', workDir: '/work', sdkSessionId: 'sdk-1' },
        {
          sessionAlive: true,
          availableModels: [
            {
              id: 'claude-opus-4-7',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              defaultEffort: 'high',
            },
            {
              id: 'claude-opus-4-8',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
          ],
        },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-8',
          effort: 'max',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8'); // 尝试切换(被拒)
      // 运行时仍是旧模型 claude-opus-4-7(支持 max)→ effort 按它 clamp = max,不误降为新模型的 xhigh。
      expect(h.setEffort).toHaveBeenCalledWith('max');
      expect(h.setEffort).not.toHaveBeenCalledWith('xhigh');
      // model 落库跳过(setModel 失败,留待下次重试);effort 落按实际运行模型 clamp 后的 max。
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: undefined, effort: 'max' }),
        expect.anything(),
      );
    });

    it('换 model 但 effort 留空(follow)→ 沿用的会话 effort 也按新模型 clamp(PR #479 review)', async () => {
      // 会话当前在 max(旧模型支持),schedule 只换到 capped 新模型、不显式配 effort(follow)。
      // 若不把「沿用的 max」按新模型 clamp,会话会带 max 跑到只到 xhigh 的新模型上被上游拒 ——
      // 正是 #456 要消除的回归。这里 setModel 成功 → 运行时是新模型 → setEffort 必须收 clamp 后的 xhigh。
      const h = createSessionHarness();
      const harness = createRunnerHarness(
        h,
        { model: 'claude-opus-4-7', effort: 'max', workDir: '/work', sdkSessionId: 'sdk-1' },
        {
          sessionAlive: true,
          availableModels: [
            {
              id: 'claude-opus-4-7',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              defaultEffort: 'high',
            },
            {
              id: 'claude-opus-4-8',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
          ],
        },
      );

      await fireToCompletion(
        harness,
        h,
        // effort 显式留空 = follow;model 换到只到 xhigh 的新模型。
        baseSchedule({
          model: 'claude-opus-4-8',
          effort: undefined,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8'); // 切换成功
      // 沿用的会话档 max 被新模型 clamp 到 xhigh(而非放任 max 跑到 capped 模型)。
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-4-8', effort: 'xhigh' }),
        expect.anything(),
      );
    });

    it('复用会话 + follow-model + 会话已被切到 capped 模型 → effort 按 live session.model clamp,不按旧 meta 快照(PR #479 review)', async () => {
      // schedule 不显式配 model(沿用会话模型)。meta 快照还是支持 max 的旧模型,但会话此前已被
      // 用户切到只到 xhigh 的 live 模型(session.model)。沿用的 effort=max 必须按 live 会话模型 clamp
      // 到 xhigh,不能按旧 meta 快照放任 max 跑到已 capped 的实际运行模型上。
      const h = createSessionHarness();
      // 会话 live 模型 = 已切到的 capped 模型(harness 默认即 claude-sonnet-4-6,这里显式点明用途)。
      (h.session as unknown as { model: string }).model = 'claude-sonnet-4-6';
      const harness = createRunnerHarness(
        h,
        { model: 'claude-opus-4-7', effort: 'max', workDir: '/work', sdkSessionId: 'sdk-1' }, // meta 旧快照(支持 max)
        {
          sessionAlive: true,
          availableModels: [
            {
              id: 'claude-opus-4-7',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              defaultEffort: 'high',
            },
            {
              id: 'claude-sonnet-4-6',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
          ],
        },
      );

      await fireToCompletion(
        harness,
        h,
        // model + effort 都 follow(留空)。
        baseSchedule({ model: undefined, effort: undefined, targetSessionId: 'scheduler-session' }),
      );

      expect(h.setModel).not.toHaveBeenCalled(); // follow-model → 不切
      // 按 live session.model(claude-sonnet-4-6,仅到 xhigh)clamp 沿用的 max → xhigh。
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
    });

    it('复用会话 + setModel 抛错但 handle 已改 model(模拟 Codex partial-apply)→ effort 按 live session.model clamp(PR #479 review)', async () => {
      // Codex 的 setModel 在 await push 前就先改了 handle.model,"失败"时会话其实已在新模型上。runner
      // 现按 live session.model(而非 modelSwitchApplied 启发式)定实际运行模型 —— 故 effort 按新 capped
      // 模型 clamp,不因 setModel"失败"就误按旧模型放行 max。
      const h = createSessionHarness();
      (h.session as { model: string }).model = 'claude-opus-4-7'; // 初始旧模型(支持 max)
      // setModel 先改 handle.model 再抛(partial-apply)。
      h.setModel.mockImplementation(async (m: string) => {
        (h.session as { model: string }).model = m;
        throw new Error('switch push rejected after model already applied');
      });
      const harness = createRunnerHarness(
        h,
        { model: 'claude-opus-4-7', effort: 'high', workDir: '/work', sdkSessionId: 'sdk-1' },
        {
          sessionAlive: true,
          availableModels: [
            {
              id: 'claude-opus-4-7',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              defaultEffort: 'high',
            },
            {
              id: 'claude-opus-4-8',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
          ],
        },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-8',
          effort: 'max',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8');
      // handle 已切到 claude-opus-4-8(仅到 xhigh)→ effort 按它 clamp = xhigh,不按旧模型放行 max。
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
    });

    it('冷 resume 已应用 follow-effort 时，幂等 setEffort 失败仍保留实际档位', async () => {
      // #7256 实跑修复：冷恢复现在把跟随档位直接传入 createSession，避免默认为高档。
      // unit：max 在目标模型下 clamp 为 xhigh，初始化已应用；后续幂等 setEffort 失败不能丢掉这个事实。
      // 原用例只覆盖“createSession effort=undefined”的旧路径；复用会话真正切档失败仍由相邻用例保护。
      const h = createSessionHarness();
      h.setEffort.mockRejectedValue(new Error('setEffort rejected'));
      const harness = createRunnerHarness(
        h,
        { model: 'claude-opus-4-7', effort: 'max', workDir: '/work', sdkSessionId: 'sdk-1' }, // 会话当前档 max
        {
          sessionAlive: false, // 冷 resume(非复用)
          availableModels: [
            {
              id: 'claude-opus-4-7',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              defaultEffort: 'high',
            },
            {
              id: 'claude-opus-4-8',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
          ],
        },
      );

      await fireToCompletion(
        harness,
        h,
        // follow-effort(留空)+ 换到只到 xhigh 的模型。
        baseSchedule({
          model: 'claude-opus-4-8',
          effort: undefined,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.createSession).toHaveBeenCalledWith(expect.objectContaining({
        model: 'claude-opus-4-8', effort: 'xhigh',
      }));
      // 初始化已经应用 xhigh；后续幂等同步失败不把持久化档位变回未知。
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ effort: 'xhigh' }),
        expect.anything(),
      );
    });

    it('legacy session meta 无 model 时按新建任务默认解析并 setModel + 落库', async () => {
      // 历史持续会话可能从未存过 model（meta.model undefined）。此时 rawModel=undefined →
      // 按新建任务口径实时解析默认模型,heartbeatModelChanged=true → setModel + backfill 落库。
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      }));
      const harness = createRunnerHarness(
        h,
        { workDir: '/work', sdkSessionId: 'sdk-1' },
        { resolveDefaultModelRoute },
      );

      const opts = await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: undefined, targetSessionId: 'scheduler-session' }),
      );

      expect(opts.model).toBe('claude-opus-5-5');
      expect(h.setModel).toHaveBeenCalledWith('claude-opus-5-5');
      // 解析出的来源与模型成对写入会话,重启后的下一次运行不会退回隐式来源。
      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'anthropic');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-5-5', providerId: 'anthropic' }),
        expect.anything(),
      );
    });

    it('schedule.effort 与 meta.effort 不一致时 setEffort 同步运行时（active session 复用路径）', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META);

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-7',
          effort: 'xhigh',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
    });

    it('schedule.effort 留空或与 meta.effort 相同时不触发 setEffort', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, HEARTBEAT_META);

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: 'claude-opus-4-7', targetSessionId: 'scheduler-session' }),
      );
      expect(h.setEffort).not.toHaveBeenCalled();

      const h2 = createSessionHarness();
      const harness2 = createRunnerHarness(h2, HEARTBEAT_META);
      await fireToCompletion(
        harness2,
        h2,
        baseSchedule({
          model: 'claude-opus-4-7',
          effort: 'high', // 与 meta.effort 相同
          targetSessionId: 'scheduler-session',
        }),
      );
      expect(h2.setEffort).not.toHaveBeenCalled();
    });
  });

  // ── per-session 来源(供应商)注入 ──────────────────────────────────────────
  // 不变量(镜像 model,但更简单——provider 走独立内存 store,与 session 是否复用无关):
  //   - 留空 + 非 heartbeat Claude → 按当前连接来源物化真实路由，避免凭证 fallback。
  //   - 留空 + heartbeat → hydrate 绑定会话的 provider_id(只在内存无条目时写,不覆盖)。
  //   - 显式设置 → setSessionProvider 覆盖 + backfill 落 sessions.provider_id。
  describe('provider (来源) 注入', () => {
    it('cold Pi heartbeat verifies the target window before resuming native history', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'byom-a' });
      mocks.getSessionProvider.mockReturnValue('byom-a');
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      const transaction = vi.fn(async () => ({ status: 'applied' as const }));
      const previous = {
        agentKind: 'pi' as const, model: 'old-model', effort: 'high', workDir: '/work',
        sdkSessionId: 'old-native-history',
      };
      const harness = createRunnerHarness(h, previous, {
        sessionAlive: false,
        applyPiModelSelectionUnderLock: transaction,
        getSessionMeta: vi.fn()
          .mockResolvedValueOnce(previous)
          .mockResolvedValue({ ...previous, sdkSessionId: 'prepared-native-history' }),
      });

      await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'pi', model: 'new-model', providerId: 'byom-b',
        targetSessionId: 'scheduler-session',
      }));
      expect(transaction).toHaveBeenCalledWith('scheduler-session', 'new-model', 'byom-b',
        { model: 'old-model', providerId: 'byom-a' },
        { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true });
      expect(transaction.mock.invocationCallOrder[0]).toBeLessThan(
        harness.createSession.mock.invocationCallOrder[0]);
      expect(harness.createSession).toHaveBeenCalledWith(expect.objectContaining({
        model: 'new-model', providerId: 'byom-b', resumeSessionId: 'prepared-native-history',
      }));
      expect(h.setModel).not.toHaveBeenCalled();
    });
    it('非 heartbeat Claude + 留空 providerId → 物化当前 Claude 订阅来源并落库', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
      }));
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      await fireToCompletion(harness, h, baseSchedule({ model: 'claude-sonnet-4-6' }));

      expect(resolveDefaultModelRoute).toHaveBeenCalledWith(
        'claude-code',
        null,
        'claude-sonnet-4-6',
      );
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'anthropic' }),
      );
      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'anthropic');
      expect(mocks.hydrateSessionProvider).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ providerId: 'anthropic' }),
        expect.anything(),
      );
    });

    it('非 heartbeat Claude + 留空 providerId 且没有可用来源 → 创建前明确失败', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => null);
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      await expect(
        harness.runner.fire(baseSchedule({ model: 'claude-sonnet-4-6' }), createFireContext()),
      ).rejects.toThrow('Claude Code has no connected source for model "claude-sonnet-4-6"');
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('非 heartbeat Claude + 目录未知模型 → 保留 legacy null-provider fallback', async () => {
      const h = createSessionHarness();
      const resolveDefaultModelRoute = vi.fn(async () => ({
        model: 'claude-from-future',
        providerId: null,
        catalogKnown: false,
      }));
      const harness = createRunnerHarness(h, null, { resolveDefaultModelRoute });

      await fireToCompletion(harness, h, baseSchedule({ model: 'claude-from-future' }));

      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'claude-from-future', providerId: null }),
      );
      expect(mocks.setSessionProvider).not.toHaveBeenCalled();
    });

    it('非 heartbeat + 显式 providerId → setSessionProvider 覆盖 + 落库', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h);

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: 'claude-sonnet-4-6', providerId: 'anthropic' }),
      );

      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'anthropic');
      expect(mocks.hydrateSessionProvider).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ providerId: 'anthropic' }),
        expect.anything(),
      );
    });

    it('heartbeat + 留空 → hydrate 绑定会话的 provider_id(沿用会话来源,不覆盖、不落库)', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'openai' });
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, {
        model: 'claude-opus-4-7',
        workDir: '/work',
        sdkSessionId: 'sdk-1',
      });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ model: undefined, targetSessionId: 'scheduler-session' }),
      );

      expect(mocks.hydrateSessionProvider).toHaveBeenCalledWith('scheduler-session', 'openai');
      expect(mocks.setSessionProvider).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ providerId: undefined }),
        expect.anything(),
      );
    });

    it('heartbeat + 显式 providerId → setSessionProvider 覆盖绑定会话来源 + 落库', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'openai' });
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, {
        model: 'claude-opus-4-7',
        workDir: '/work',
        sdkSessionId: 'sdk-1',
      });

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-7',
          providerId: 'anthropic',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'anthropic');
      expect(mocks.hydrateSessionProvider).not.toHaveBeenCalled();
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ providerId: 'anthropic' }),
        expect.anything(),
      );
    });

    it('heartbeat 复用 Pi 跨 proxy 身份时在同一会话上热切来源', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'byom-a' });
      mocks.getSessionProvider.mockReturnValue('byom-a');
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      (h.session as { model: string }).model = 'gpt-5.6-sol';
      const harness = createRunnerHarness(
        h,
        {
          model: 'gpt-5.6-sol',
          workDir: '/work',
          sdkSessionId: 'sdk-pi-1',
        },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'pi',
          model: 'gpt-5.6-sol',
          providerId: 'byom-b',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).not.toHaveBeenCalled();
      expect(h.setModel).toHaveBeenCalledWith('gpt-5.6-sol', { providerId: 'byom-b' });
      expect(harness.createSession).toHaveBeenCalledTimes(1);
    });

    it('heartbeat 复用 Pi 同身份时即使模型不变也把 provider-model 原子同步到原生进程', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'byom-a' });
      mocks.getSessionProvider.mockReturnValue('byom-a');
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      (h.session as { model: string }).model = 'gpt-5.6-sol';
      const harness = createRunnerHarness(
        h,
        {
          model: 'gpt-5.6-sol',
          workDir: '/work',
          sdkSessionId: 'sdk-pi-1',
        },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'pi',
          model: 'gpt-5.6-sol',
          providerId: 'byom-a',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).not.toHaveBeenCalled();
      expect(h.setModel).toHaveBeenCalledWith('gpt-5.6-sol', { providerId: 'byom-a' });
      expect(h.setModel.mock.invocationCallOrder[0]).toBeLessThan(
        h.send.mock.invocationCallOrder[0],
      );
    });

    it.each([
      { override: { model: 'gpt-5.6-sol', providerId: 'byom-a' }, consented: true },
      { override: { providerId: 'byom-a' }, consented: true },
      { override: { effort: 'high' as const }, consented: false },
      { override: {}, consented: false },
    ])('passes saved-model consent to the Pi window transaction only for an explicit route: %j', async ({ override, consented }) => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'byom-a' });
      mocks.getSessionProvider.mockReturnValue('byom-a');
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'pi', model: 'gpt-5.6-sol' });
      const applyPiModelSelectionUnderLock = vi.fn(async () => ({ status: 'applied' as const }));
      const harness = createRunnerHarness(
        h,
        { model: 'gpt-5.6-sol', workDir: '/work', sdkSessionId: 'sdk-pi-1' },
        { sessionAlive: true, applyPiModelSelectionUnderLock },
      );

      await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'pi',
        ...override,
        targetSessionId: 'scheduler-session',
      }));

      expect(applyPiModelSelectionUnderLock).toHaveBeenCalledWith(
        'scheduler-session', 'gpt-5.6-sol', 'byom-a',
        expect.anything(),
        expect.objectContaining({ applyingUnattendedSelection: consented }),
      );
    });

    it('heartbeat 复用 Pi 同身份的原生路由同步失败时在 send 前 fail-closed', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'byom-a' });
      mocks.getSessionProvider.mockReturnValue('byom-a');
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      (h.session as { model: string }).model = 'gpt-5.6-sol';
      h.setModel.mockRejectedValue(new Error('set_model rejected'));
      const harness = createRunnerHarness(
        h,
        {
          model: 'gpt-5.6-sol',
          workDir: '/work',
          sdkSessionId: 'sdk-pi-1',
        },
        { sessionAlive: true },
      );

      await expect(
        harness.runner.fire(
          baseSchedule({
            agentKind: 'pi',
            model: 'gpt-5.6-sol',
            providerId: 'byom-a',
            targetSessionId: 'scheduler-session',
          }),
          createFireContext(),
        ),
      ).rejects.toThrow('schedule Pi route sync failed before dispatch');
      expect(h.send).not.toHaveBeenCalled();
      expect(mocks.setSessionProvider).not.toHaveBeenCalled();
    });

    it('heartbeat 复用本地 Codex 且跨 credential family → 先关闭再按新来源重建', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'xd' });
      const h = createSessionHarness();
      Object.defineProperty(h.session, 'agentKind', { value: 'codex' });
      Object.defineProperty(h.session, 'model', { value: 'codex/gpt-5.5' });
      const harness = createRunnerHarness(
        h,
        {
          model: 'codex/gpt-5.5',
          workDir: '/work',
          sdkSessionId: 'sdk-1',
        },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
      expect(harness.closeSession.mock.invocationCallOrder[0]).toBeLessThan(
        harness.createSession.mock.invocationCallOrder[0],
      );
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'openai', model: 'gpt-5.4' }),
      );
      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'openai');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'gpt-5.4', providerId: 'openai' }),
        expect.anything(),
      );
    });

    it('heartbeat 在同一 dynamic Provider 的两个 Responses 模型间热切且不重建', async () => {
      const routeA = schedulerImageGenerationRoutes[0]!;
      setCodexAppliedCustomProviderRoutes(schedulerImageGenerationRoutes);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        providerId: routeA.providerId,
      });
      mocks.getSessionProvider.mockReturnValue(routeA.providerId);
      const h = createSessionHarness();
      Object.defineProperties(h.session, {
        agentKind: { value: 'codex' },
        model: { value: 'shared-model', writable: true },
        codexProxyActive: { value: true },
        codexThreadModelProviderId: { value: routeA.modelProviderId },
      });
      const harness = createRunnerHarness(
        h,
        { model: 'shared-model', workDir: '/work', sdkSessionId: 'sdk-image-a' },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'codex',
          model: 'a-alt-model',
          providerId: routeA.providerId,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).not.toHaveBeenCalled();
      expect(h.setModel).toHaveBeenCalledWith('a-alt-model');
    });

    it('heartbeat 从 dynamic Provider A 切到 B 时只关闭目标 thread 并按 B 重建', async () => {
      const [routeA, routeB] = schedulerImageGenerationRoutes;
      setCodexAppliedCustomProviderRoutes(schedulerImageGenerationRoutes);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        providerId: routeA!.providerId,
      });
      mocks.getSessionProvider.mockReturnValue(routeA!.providerId);
      const h = createSessionHarness();
      Object.defineProperties(h.session, {
        agentKind: { value: 'codex' },
        model: { value: 'shared-model', writable: true },
        codexProxyActive: { value: true },
        codexThreadModelProviderId: { value: routeA!.modelProviderId },
      });
      const unrelatedBusyCodex = {
        id: 'unrelated-busy-codex',
        agentKind: 'codex',
        remoteHostId: null,
        isTurnRunning: () => true,
      } as unknown as Session;
      const harness = createRunnerHarness(
        h,
        { model: 'shared-model', workDir: '/work', sdkSessionId: 'sdk-image-a' },
        { sessionAlive: true, activeSessions: [h.session, unrelatedBusyCodex] },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'codex',
          model: 'shared-model',
          providerId: routeB!.providerId,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).toHaveBeenCalledTimes(1);
      expect(harness.closeSession).toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: routeB!.providerId, model: 'shared-model' }),
      );
    });

    it('heartbeat 从 dynamic identity 切到同 Provider 非 Responses 模型时重建', async () => {
      const routeA = schedulerImageGenerationRoutes[0]!;
      setCodexAppliedCustomProviderRoutes(schedulerImageGenerationRoutes);
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        providerId: routeA.providerId,
      });
      mocks.getSessionProvider.mockReturnValue(routeA.providerId);
      const h = createSessionHarness();
      Object.defineProperties(h.session, {
        agentKind: { value: 'codex' },
        model: { value: 'shared-model', writable: true },
        codexProxyActive: { value: true },
        codexThreadModelProviderId: { value: routeA.modelProviderId },
      });
      const harness = createRunnerHarness(
        h,
        { model: 'shared-model', workDir: '/work', sdkSessionId: 'sdk-image-a' },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'codex',
          model: 'chat-model',
          providerId: routeA.providerId,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: routeA.providerId, model: 'chat-model' }),
      );
    });

    it('heartbeat 修复 Codex thread/store 错配时只关闭目标会话，不受其它忙会话阻塞', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        providerId: 'deepseek',
      });
      mocks.getSessionProvider.mockReturnValue('deepseek');
      const h = createSessionHarness();
      Object.defineProperties(h.session, {
        agentKind: { value: 'codex' },
        model: { value: 'deepseek/deepseek-v4-pro', writable: true },
        codexProxyActive: { value: true },
        codexThreadModelProviderId: { value: 'cindy_openai' },
      });
      const unrelatedBusyCodex = {
        id: 'unrelated-busy-codex',
        agentKind: 'codex',
        remoteHostId: null,
        isTurnRunning: () => true,
      } as unknown as Session;
      const harness = createRunnerHarness(
        h,
        {
          model: 'deepseek/deepseek-v4-pro',
          workDir: '/work',
          sdkSessionId: 'sdk-1',
        },
        { sessionAlive: true, activeSessions: [h.session, unrelatedBusyCodex] },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'codex',
          model: 'deepseek/deepseek-v4-pro',
          providerId: 'deepseek',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).toHaveBeenCalledTimes(1);
      expect(harness.closeSession).toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
      expect(harness.closeSession).not.toHaveBeenCalledWith('unrelated-busy-codex');
      expect(harness.closeSession.mock.invocationCallOrder[0]).toBeLessThan(
        harness.createSession.mock.invocationCallOrder[0],
      );
    });

    it('heartbeat 复用本地 Codex 且其它本地 Codex 正忙 → 顺延且不关闭任何会话', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'xd' });
      const h = createSessionHarness();
      Object.defineProperty(h.session, 'agentKind', { value: 'codex' });
      Object.defineProperty(h.session, 'model', { value: 'codex/gpt-5.5' });
      const busyCodexSession = {
        id: 'busy-codex-session',
        agentKind: 'codex',
        remoteHostId: null,
        isTurnRunning: () => true,
      } as unknown as Session;
      const harness = createRunnerHarness(
        h,
        {
          model: 'codex/gpt-5.5',
          workDir: '/work',
          sdkSessionId: 'sdk-1',
        },
        { sessionAlive: true, activeSessions: [h.session, busyCodexSession] },
      );

      const result = await harness.runner.fire(
        baseSchedule({
          agentKind: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
          targetSessionId: 'scheduler-session',
        }),
        createFireContext(),
      );

      expect(result).toEqual({
        sessionId: 'scheduler-session',
        deferred: true,
        deferRetryMs: 90_000,
        deferReason: 'session-running',
      });
      expect(harness.closeSession).not.toHaveBeenCalled();
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('heartbeat 复用本地 Claude 且从 XD 切到 Anthropic → 先关闭再按新来源重建', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'xd' });
      const h = createSessionHarness();
      Object.defineProperty(h.session, 'model', { value: 'claude-sonnet-4-6' });
      const harness = createRunnerHarness(
        h,
        {
          model: 'claude-sonnet-4-6',
          workDir: '/work',
          sdkSessionId: 'sdk-1',
        },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          model: 'claude-opus-4-8',
          providerId: 'anthropic',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.closeSession).toHaveBeenCalledWith('scheduler-session', 'runtime-refresh');
      expect(harness.closeSession.mock.invocationCallOrder[0]).toBeLessThan(
        harness.createSession.mock.invocationCallOrder[0],
      );
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'anthropic', model: 'claude-opus-4-8' }),
      );
      expect(mocks.setSessionProvider).toHaveBeenCalledWith('scheduler-session', 'anthropic');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-4-8', providerId: 'anthropic' }),
        expect.anything(),
      );
    });

    it('heartbeat 复用本地 Claude 且目标会话正忙 → 顺延且不关闭会话', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'xd' });
      const h = createSessionHarness();
      Object.defineProperty(h.session, 'model', { value: 'claude-sonnet-4-6' });
      Object.defineProperty(h.session, 'isTurnRunning', { value: () => true });
      const harness = createRunnerHarness(
        h,
        {
          model: 'claude-sonnet-4-6',
          workDir: '/work',
          sdkSessionId: 'sdk-1',
        },
        { sessionAlive: true },
      );

      const result = await harness.runner.fire(
        baseSchedule({
          model: 'claude-opus-4-8',
          providerId: 'anthropic',
          targetSessionId: 'scheduler-session',
        }),
        createFireContext(),
      );

      expect(result).toEqual({
        sessionId: 'scheduler-session',
        deferred: true,
        deferRetryMs: 90_000,
        deferReason: 'session-running',
      });
      expect(harness.closeSession).not.toHaveBeenCalled();
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });
  });

  describe('Pi Fast bridge 状态同步', () => {
    it('fresh Pi preserves the default-route null instead of enabling BYOM fallback', async () => {
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      const harness = createRunnerHarness(h);

      await fireToCompletion(harness, h, baseSchedule({ agentKind: 'pi', model: 'gpt-5.6-sol' }));

      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: null }),
      );
    });

    it('fresh Pi 首轮在 send 前写入 Fast=true', async () => {
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      const harness = createRunnerHarness(h);

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'pi', model: 'gpt-5.6-sol', fastMode: true }),
      );

      expect(mocks.setSessionFastMode).toHaveBeenCalledWith('scheduler-session', true);
      expect(mocks.setSessionFastMode.mock.invocationCallOrder[0]).toBeLessThan(
        h.send.mock.invocationCallOrder[0],
      );
    });

    it('复用 Pi 在 send 前写入 Fast=false，清掉旧 bridge 状态', async () => {
      const h = createSessionHarness();
      (h.session as { agentKind: string }).agentKind = 'pi';
      (h.session as { model: string }).model = 'gpt-5.6-sol';
      const harness = createRunnerHarness(
        h,
        {
          model: 'gpt-5.6-sol',
          fastMode: false,
          workDir: '/work',
          sdkSessionId: 'sdk-pi-1',
        },
        { sessionAlive: true },
      );

      await fireToCompletion(
        harness,
        h,
        baseSchedule({
          agentKind: 'pi',
          model: undefined,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(mocks.setSessionFastMode).toHaveBeenCalledWith('scheduler-session', false);
      expect(mocks.setSessionFastMode.mock.invocationCallOrder[0]).toBeLessThan(
        h.send.mock.invocationCallOrder[0],
      );
    });

    it('Claude/Codex 不写 Pi bridge Fast store', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h);

      await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'codex', model: 'gpt-5.5', fastMode: true }),
      );

      expect(mocks.setSessionFastMode).not.toHaveBeenCalled();
    });
  });

// User decision 2026-11-16 / unit: previous model tests only covered saved snapshots.
// Minimum failure: opt-in review with an old persistent task after the buddy changes model.
describe('Bot project schedule model inheritance', () => {
  const review = (overrides: Partial<Schedule> = {}) => baseSchedule({ source: 'project',
    projectConfigId: 'teammate-memory-review', model: undefined, ...overrides });
  it.each(['teammate-memory-review', 'future-default-task'])('reads A then B for %s, and respects explicit C', async (projectConfigId) => {
    let model = 'model-a';
    const primaryModel = vi.fn(async () => ({ harness: 'codex' as const, model, providerId: 'openai', effort: '', fastMode: false }));
    const resolve = (schedule: Schedule) => resolveTeammateScheduleModel(schedule, {
      isOwnProject: async () => true, follows: async () => true, primaryModel,
    });
    const h = createSessionHarness();
    const harness = createRunnerHarness(h, null, { resolveInheritedModel: resolve, resolveModelSelection: async choice => choice });
    for (const next of ['model-a', 'model-b']) {
      model = next;
      h.send.mockClear();
      await fireToCompletion(harness, h, review({ projectConfigId }));
      expect(harness.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ model: next, providerId: 'openai', agentKind: 'codex' }));
    }
    h.send.mockClear();
    await fireToCompletion(harness, h, review({ projectConfigId, model: 'model-c', agentKind: 'codex', providerId: 'openai' }));
    expect(harness.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'model-c' }));
    expect(primaryModel).toHaveBeenCalledTimes(2);
  });

  it('resolves the full current route before acquiring a persistent task switch', async () => {
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'openai' });
    const h = createSessionHarness();
    const acquire = vi.fn(async (_id, _signal, selection) => ({ selection, release: vi.fn() }));
    const harness = createRunnerHarness(h, { model: 'old-model', workDir: '/work', agentKind: 'codex' }, {
      acquirePendingAgentSwitch: acquire,
      resolveModelSelection: async choice => choice,
      resolveInheritedModel: schedule => resolveTeammateScheduleModel(schedule, {
        isOwnProject: async () => true, follows: async () => true,
        primaryModel: async () => ({ harness: 'codex', model: 'new-model', providerId: 'openai', effort: 'high', fastMode: false, agentDeviceId: 'remote' }),
      }),
    });
    await fireToCompletion(harness, h, review({ persistentSession: true, targetSessionId: 'scheduler-session' }));
    expect(acquire).toHaveBeenCalledWith('scheduler-session', expect.any(AbortSignal), expect.objectContaining({
      agentKind: 'codex', model: 'new-model', providerId: 'openai', agentDeviceId: 'remote', effort: 'high',
    }), undefined, expect.any(Function));
  });

  // An ordinary project may use the same ID. Missing project files must keep its old defaults.
  it('does not read buddy model metadata for an ordinary project with the same config ID', async () => {
    const follows = vi.fn(async () => { throw new Error('project config was removed'); });
    const primaryModel = vi.fn(async () => { throw new Error('not a buddy'); });
    await expect(resolveTeammateScheduleModel(review(), {
      isOwnProject: async () => false, follows, primaryModel,
    })).resolves.toBeNull();
    expect(follows).not.toHaveBeenCalled();
    expect(primaryModel).not.toHaveBeenCalled();
  });

  it('keeps an unmarked Bot project task on its existing model defaults', async () => {
    const primaryModel = vi.fn(async () => { throw new Error('must not read the Bot model'); });
    await expect(resolveTeammateScheduleModel(review({ projectConfigId: 'custom-task' }), {
      isOwnProject: async () => true, follows: async () => false, primaryModel,
    })).resolves.toBeNull();
    expect(primaryModel).not.toHaveBeenCalled();
  });

  it('fails before creating or sending when the primary route is missing or disabled', async () => {
    const h = createSessionHarness();
    const missing = createRunnerHarness(h, null, { resolveInheritedModel: async () => { throw new Error('buddy has no primary model'); } });
    await expect(missing.runner.fire(review(), createFireContext())).rejects.toThrow('no primary model');
    expect(missing.createSession).not.toHaveBeenCalled();
    const disabled = createRunnerHarness(h, null, {
      resolveInheritedModel: async () => ({ agentKind: 'codex', model: 'disabled', providerId: 'openai' }),
      checkModelRoute: () => ({ kind: 'reject', reason: 'model-disabled' }) as never,
    });
    await expect(disabled.runner.fire(review(), createFireContext())).rejects.toThrow('schedule route unavailable');
    expect(h.send).not.toHaveBeenCalled();
  });
});

});
