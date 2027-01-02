import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { DeviceLinkError, providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';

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
import type { FireContext, Logger, Notifier, Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import {
  setCodexAppliedCustomProviderRoutes,
  type CodexCustomProviderRoute,
} from '../../maker-host/codex-custom-provider-route.js';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from '../pre-run-hook.js';
import { remotePluginEngineNotice } from '../../remote-agent/controller/pluginEngineNotice.js';

configurePreRunWindowsJobAddon(path.resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  rewindPersistedUserMessageAfterClear: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  restoreArchivedSessionForSend: vi.fn(),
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
  getSessionRowSnapshotStrict: mocks.getSessionRowSnapshot,
  restoreArchivedSessionForSend: mocks.restoreArchivedSessionForSend,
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

vi.mock('../billingHolds.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../billingHolds.js')>(),
  scheduledBillingHold: vi.fn(() => null),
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
import { applyScheduledRuntimeModelSelection } from '../../maker-ipc/scheduledRuntimeModelSelection.js';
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
  logger: Logger;
  createSession: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
  notifier: Notifier;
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
    resolveBoundModelGroup?: ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveBoundModelGroup'];
    commitBoundModelGroupDecision?: ConstructorParameters<typeof MakerScheduleRunner>[0]['commitBoundModelGroupDecision'];
    recoverBoundModelGroup?: ConstructorParameters<typeof MakerScheduleRunner>[0]['recoverBoundModelGroup'];
    remoteSourceName?: ConstructorParameters<typeof MakerScheduleRunner>[0]['remoteSourceName'];
    schedulerQueue?: ConstructorParameters<typeof MakerScheduleRunner>[0]['schedulerQueue'];
    resolvePluginSkillProjection?: ConstructorParameters<typeof MakerScheduleRunner>[0]['resolvePluginSkillProjection'];
    hookEnv?: ConstructorParameters<typeof MakerScheduleRunner>[0]['hookEnv'];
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
    getCapabilities: vi.fn((_agent: string) => ({ availableModels: opts.availableModels ?? [] })),
    isSessionAlive: vi.fn(() => opts.sessionAlive ?? false),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  } as unknown as Maker;
  const notifier: Notifier = { notify: vi.fn(async () => undefined) };
  const logger = createLogger();
  const runner = new MakerScheduleRunner({
    maker,
    bootstrapSession: opts.bootstrapSession,
    resolveBillingFallback: opts.resolveBillingFallback,
    resolveInheritedModel: opts.resolveInheritedModel,
    getDb: () => ({}) as never,
    notifier,
    logger,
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
    ...(opts.resolveBoundModelGroup ? { resolveBoundModelGroup: opts.resolveBoundModelGroup } : {}),
    ...(opts.commitBoundModelGroupDecision ? { commitBoundModelGroupDecision: opts.commitBoundModelGroupDecision } : {}),
    ...(opts.recoverBoundModelGroup ? { recoverBoundModelGroup: opts.recoverBoundModelGroup } : {}),
    ...(opts.remoteSourceName ? { remoteSourceName: opts.remoteSourceName } : {}),
    ...(opts.schedulerQueue ? { schedulerQueue: opts.schedulerQueue } : {}),
    resolvePluginSkillProjection: opts.resolvePluginSkillProjection,
    hookEnv: opts.hookEnv,
  });
  return { runner, logger, createSession, closeSession, notifier };
}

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
      expect(modelGroupStart.prepare).toHaveBeenCalledWith('daily', { scheduled: true, throwOnResolveError: true, keptModelName: 'gpt-saved', localOnly: false });
      expect(opts.model).toBe('gpt-picked');
      expect(opts.modelGroupStart).toBe('tok-1');
    });

    it('discards an unavailable pick without sending the automation on a saved preview', async () => {
      const h = createSessionHarness();
      const modelGroupStart = { ...picked(), discard: vi.fn(), prepare: vi.fn(async () => ({ token: 'empty' })) };
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-saved', workDir: '/work' }, {
        modelGroupStart, resolveModelSelection: async choice => choice,
      });
      await expect(harness.runner.fire(baseSchedule({
        agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-saved', modelGroup: 'daily',
      }), createFireContext())).rejects.toThrow('schedule route unavailable: daily');
      expect(modelGroupStart.discard).toHaveBeenCalledExactlyOnceWith('empty');
      expect(harness.createSession).not.toHaveBeenCalled();
    });

    it('runs a new task on its live default after deleting a custom route, without mutating the definition', async () => {
      const h = createSessionHarness();
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-current', workDir: '/work' }, {
        modelGroupStart: { ...picked(), prepare: async () => null },
        resolveDefaultModelRoute: async () => ({ model: 'gpt-current', providerId: 'openai' }),
        resolveModelSelection: async choice => choice,
      });
      const definition = baseSchedule({
        agentKind: 'codex', modelAgentKind: 'pi', model: 'stale', providerId: 'old', modelAgentDeviceId: 'offline', modelGroup: 'deleted',
      });
      expect(await fireToCompletion(harness, h, definition)).toMatchObject({ agentKind: 'codex', model: 'gpt-current' });
      expect(definition).toMatchObject({ model: 'stale', modelGroup: 'deleted', modelAgentDeviceId: 'offline' });
    });

    it('retries the next smart-route candidate when createSession fails with an unreachable source error', async () => {
      const h = createSessionHarness();
      const retryNext = vi.fn(async () => ({
        route: {
          agentKind: 'codex' as const,
          model: 'gpt-6.2-sol',
          providerId: 'openai',
          agentDeviceId: 'company-studio',
        },
        token: 'tok-retry',
      }));
      const modelGroupStart = {
        prepare: vi.fn(async () => ({
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-6.2-sol',
            providerId: 'openai',
            accountId: 'local-1',
            agentDeviceId: null,
          },
          token: 'tok-retry',
        })),
        retryNext,
        canRoute: vi.fn(async () => true),
        exists: vi.fn(async () => true),
      };
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-6.2-sol', workDir: '/work' }, {
        modelGroupStart,
        resolveModelSelection: async (choice) => choice,
      });
      harness.createSession.mockRejectedValueOnce(new Error('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] account/rateLimits/read timed out'));
      await fireToCompletion(
        harness,
        h,
        baseSchedule({ agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-6.2-sol', modelGroup: 'sol-group' }),
      );
      expect(harness.createSession).toHaveBeenCalledTimes(2);
      expect(retryNext).toHaveBeenCalledWith(
        'tok-retry',
        expect.any(Set),
        expect.objectContaining({ accountUnavailable: true, connectionUnreachable: true }),
      );
      expect(harness.createSession.mock.calls[1]?.[0]).toMatchObject({
        providerId: 'openai',
        agentDeviceId: 'company-studio',
        model: 'gpt-6.2-sol',
        modelGroupStart: 'tok-retry',
      });
    });

    it('logs a warning when smart-route startup retryNext throws a non-abort error', async () => {
      const h = createSessionHarness();
      const modelGroupStart = {
        prepare: vi.fn(async () => ({
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-6.2-sol',
            providerId: 'openai',
            agentDeviceId: null,
          },
          token: 'tok-retry-err',
        })),
        retryNext: vi.fn(async () => {
          throw new Error('catalog resolution exploded');
        }),
        canRoute: vi.fn(async () => true),
        exists: vi.fn(async () => true),
      };
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-6.2-sol', workDir: '/work' }, {
        modelGroupStart,
        resolveModelSelection: async (choice) => choice,
      });
      harness.createSession.mockRejectedValueOnce(new Error('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] timed out'));
      await expect(harness.runner.fire(
        baseSchedule({ agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-6.2-sol', modelGroup: 'sol-group' }),
        createFireContext(),
      )).rejects.toThrow('CODEX_ACCOUNT_SERVICE_UNREACHABLE');
      expect(harness.logger.warn).toHaveBeenCalledWith(
        '[runner] model group startup retry resolution failed',
        expect.objectContaining({
          stage: 'retryNext',
          failedProviderId: 'openai',
          failedModel: 'gpt-6.2-sol',
          error: 'catalog resolution exploded',
        }),
      );
    });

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
        agentKind: 'codex', modelAgentKind: 'codex', model: 'gpt-fallback', modelGroup: 'daily',
        ...(exists ? { fastMode: 'ultrafast' as const, modelAgentDeviceId: 'fallback-device' } : {}), targetSessionId: h.session.id,
      }));
      return { modelGroupStart, selections };
    }

    it('keeps the task on its own source when the run goes to a task that still exists', async () => {
      const { modelGroupStart, selections } = await fireBound(true);
      expect(modelGroupStart.prepare).not.toHaveBeenCalled();
      expect(selections).not.toContainEqual(expect.objectContaining({ model: 'gpt-fallback' }));
    });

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

    it('follows an existing task once the mode is deleted', async () => {
      const { modelGroupStart, selections } = await fireBound(false);
      expect(modelGroupStart.prepare).not.toHaveBeenCalled();
      expect(selections).toEqual([undefined]);
    });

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
        throwOnResolveError: true,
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

      canRoute.mockResolvedValueOnce(false);
      await expect(
        harness.runner.validateModelSelection(
          { ...acpGrouped, modelGroup: 'src:auto:antigravity:other-model' },
          acpGrouped,
        ),
      ).rejects.toThrow('schedule route unavailable: src:auto:antigravity:other-model');
      expect(canRoute).toHaveBeenLastCalledWith('src:auto:antigravity:other-model', { localOnly: false });
      expect(admitPluginEngine).not.toHaveBeenCalled();
    });

    it('validates a bound grouped schedule without resolving its inactive fallback, including when the group is temporarily unavailable', async () => {
      const h = createSessionHarness();
      const exists = vi.fn(async () => true);
      const resolveModelSelection = vi.fn(async () => { throw new Error('Inactive fallback unavailable'); });
      const harness = createRunnerHarness(h, { agentKind: 'acp', model: 'current', workDir: '/work' }, {
        sessionAlive: true, modelGroupStart: { ...picked(), canRoute: async () => false, exists }, resolveModelSelection,
      });
      const schedule = baseSchedule({ targetSessionId: h.session.id, modelGroup: 'daily',
        modelAgentKind: 'codex', model: 'fallback' });
      await expect(harness.runner.validateModelSelection(schedule)).resolves.toBeUndefined();
      expect(resolveModelSelection).not.toHaveBeenCalled();
      exists.mockResolvedValue(false);
      await expect(harness.runner.validateModelSelection(schedule)).resolves.toBeUndefined();
      expect(resolveModelSelection).not.toHaveBeenCalled();
    });

    it.each(['fresh', 'reused', 'follow-target', 'user-fixed'] as const)(
      'preserves the source of a %s bound route at enqueue',
      async source => {
        const h = createSessionHarness();
        const route = { agentKind: 'codex' as const, providerId: 'primary', model: 'A', agentDeviceId: null };
        Object.assign(h.session, route);
        mocks.getSessionProvider.mockReturnValue(route.providerId);
        mocks.getSessionRowSnapshot.mockResolvedValue({ ...route, status: 'active', source: 'user' });
        const enqueuePrompt = vi.fn(async (_request: { explicitModelRoute?: boolean }): Promise<never> => {
          throw new Error('captured queue request');
        });
        const { runner } = createRunnerHarness(h, { agentKind: 'codex', model: 'A', workDir: '/repo' }, {
          sessionAlive: true,
          modelGroupStart: picked(),
          resolveBoundModelGroup: async () => source === 'follow-target'
            ? { kind: 'follow-target' }
            : { kind: 'route', route, ...(source === 'fresh' ? { decisionId: 'picked-A' } : {}) },
          resolveModelSelection: async choice => choice,
          acquirePendingAgentSwitch: async (_id, _signal, selection) =>
            selection ? { release: () => {}, selection } : () => {},
          schedulerQueue: {
            isSessionBusy: () => false, isPromptTracked: () => true, hasQueuedPrompt: () => false,
            removeQueuedPrompt: vi.fn(), enqueuePrompt,
          },
        });
        const schedule = baseSchedule({
          targetSessionId: h.session.id, agentKind: 'codex',
          ...(source === 'user-fixed' ? { modelAgentKind: 'codex', model: 'A', providerId: 'primary' } : { modelGroup: 'S' }),
        });
        await expect(runner.fire(schedule, createFireContext())).rejects.toThrow('captured queue request');
        expect(enqueuePrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          explicitModelRoute: source === 'user-fixed',
        }));
      },
    );

    it('switches a bound task to the live candidate resolved by resolveBoundModelGroup and commits decisionId on dispatch', async () => {
      const h = createSessionHarness();
      const modelGroupStart = picked();
      const resolveBoundModelGroup = vi.fn(async () => ({
        kind: 'route' as const,
        route: {
          agentKind: 'codex' as const,
          model: 'gpt-worker',
          providerId: 'openai-worker',
          accountId: 'acc-worker-2',
          effort: 'medium',
          fastMode: 'ultrafast' as const,
          agentDeviceId: null,
        },
        decisionId: 'dec-bound-1',
      }));
      const commitBoundModelGroupDecision = vi.fn();
      const selections: unknown[] = [];
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        source: 'user',
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-opus-5-5',
        agentDeviceId: null,
      });
      const harness = createRunnerHarness(h, { agentKind: 'claude-code', model: 'claude-opus-5-5', workDir: '/work' }, {
        modelGroupStart,
        resolveBoundModelGroup,
        commitBoundModelGroupDecision,
        sessionAlive: true,
        resolveModelSelection: async (choice) => choice,
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          selections.push(selection);
          return selection ? { release: () => {}, selection } : () => {};
        },
      });

      await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-stale-fallback',
        providerId: 'openai-old',
        effort: 'medium',
        fastMode: 'ultrafast',
        modelGroup: 'worker',
        targetSessionId: h.session.id,
      }));

      expect(modelGroupStart.prepare).not.toHaveBeenCalled();
      expect(resolveBoundModelGroup).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: h.session.id,
        groupId: 'worker',
        localOnly: false,
        effort: 'medium',
        fastMode: 'ultrafast',
      }));
      expect(selections).toContainEqual(expect.objectContaining({
        agentKind: 'codex',
        model: 'gpt-worker',
        providerId: 'openai-worker',
        accountId: 'acc-worker-2',
        modelGroupId: 'worker',
        effort: 'medium',
        fastMode: 'ultrafast',
        agentDeviceId: null,
      }));
      expect(commitBoundModelGroupDecision).toHaveBeenCalledExactlyOnceWith('dec-bound-1');
    });

    describe('offline source on a scheduled session wake-up', () => {
      function setup() {
        const h = createSessionHarness();
        const row = {
          status: 'active', source: 'user', agentKind: 'cc', model: h.session.model,
          providerId: 'provider-a', agentDeviceId: 'computer-a',
        };
        mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...row }));
        const release = vi.fn();
        const recover = vi.fn<NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['recoverBoundModelGroup']>>(
          async (_id, recovery) => {
            if (typeof recovery === 'string') throw new Error('expected the session binding');
            expect(release).not.toHaveBeenCalled();
            recovery.recordCandidates('group', ['device-offline', 'limited']);
            row.agentDeviceId = 'computer-b';
            row.providerId = 'provider-b';
            return true;
          },
        );
        const harness = createRunnerHarness(h, { agentKind: 'claude-code', model: row.model, workDir: '/work' }, {
          getSession: () => undefined, activeSessions: [],
          resolveBoundModelGroup: async () => ({ kind: 'follow-target' }),
          acquirePendingAgentSwitch: async () => release,
          resolveModelSelection: async choice => choice,
          recoverBoundModelGroup: recover,
        });
        return { h, harness, recover, release, schedule: baseSchedule({ targetSessionId: h.session.id }) };
      }

      it.each([undefined, 'group'])('switches once under the send lock with schedule group %s', async modelGroup => {
        const { h, harness, recover, release, schedule } = setup();
        harness.createSession.mockRejectedValueOnce(new Error('target device offline'));
        await fireToCompletion(harness, h, { ...schedule, modelGroup });
        expect(recover).toHaveBeenCalledExactlyOnceWith(h.session.id, expect.objectContaining({
          failedDeviceId: 'computer-a', expectedGroupId: modelGroup, unavailableDeviceIds: new Set(['computer-a']),
        }), expect.any(AbortSignal));
        expect(harness.createSession.mock.calls.map(call => call[0])).toMatchObject([
          { agentDeviceId: 'computer-a', providerId: 'provider-a' },
          { agentDeviceId: 'computer-b', providerId: 'provider-b' },
        ]);
        expect(harness.logger.info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
          runId: 'run-1', route: modelGroup ? 'follow-target' : 'inherited', skipped: ['device-offline', 'limited'],
        }));
        expect(harness.logger.info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
          failedDeviceId: 'computer-a', nextDeviceId: 'computer-b',
        }));
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledTimes(1);
      });

      it('preserves the original offline error when there is no eligible source', async () => {
        const { h, harness, recover, schedule } = setup();
        recover.mockResolvedValue(false);
        const error = Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
        harness.createSession.mockRejectedValueOnce(error);
        await expect(harness.runner.fire(schedule, createFireContext())).rejects.toBe(error);
        expect(recover).toHaveBeenCalledTimes(1);
        expect(h.send).not.toHaveBeenCalled();
      });

      it.each([
        { model: 'claude-sonnet-4-6', message: 'target device offline' },
        { model: undefined, message: '[REMOTE_AGENT_TIMEOUT] target device offline' },
      ])('keeps fixed selections and unconfirmed failures out of recovery ($message)', async ({ model, message }) => {
        const { h, harness, recover, schedule } = setup();
        harness.createSession.mockRejectedValueOnce(new Error(message));
        await expect(harness.runner.fire({ ...schedule, model }, createFireContext())).rejects.toThrow(message);
        expect(recover).not.toHaveBeenCalled();
        expect(h.send).not.toHaveBeenCalled();
      });

      it('never replays a send reporting device offline', async () => {
        const { h, harness, recover, schedule } = setup();
        h.send.mockImplementationOnce(async (_message, options) => {
          await options?.onAccepted?.();
          options?.onDispatching?.();
          throw new Error('target device offline');
        });
        await expect(harness.runner.fire(schedule, createFireContext())).rejects.toThrow('action=send-user-prompt');
        expect(recover).not.toHaveBeenCalled();
        expect(h.send).toHaveBeenCalledTimes(1);
      });
    });

    describe('bound task whose source refuses the run', () => {
      const REFUSED = '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] this provider is not allowed for remote use on this computer';
      const shared = {
        agentKind: 'cc' as const, model: 'claude-sonnet-5-5', providerId: 'anthropic', agentDeviceId: 'share:refusing',
      };
      const mini = {
        agentKind: 'cc' as const, model: 'claude-sonnet-5-5', providerId: 'anthropic', agentDeviceId: 'mac-mini',
      };
      type BoundRequest = Parameters<NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveBoundModelGroup']>>[0];
      const setup = (resolveRetry: (request: BoundRequest) => Awaited<ReturnType<NonNullable<ConstructorParameters<typeof MakerScheduleRunner>[0]['resolveBoundModelGroup']>>>) => {
        const h = createSessionHarness();
        const row = {
          status: 'active', source: 'user', agentKind: 'cc', providerId: 'anthropic',
          model: 'claude-sonnet-5-5', agentDeviceId: 'share:refusing' as string | null,
        };
        mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...row }));
        const requests: BoundRequest[] = [];
        const resolveBoundModelGroup = vi.fn(async (request: BoundRequest) => {
          requests.push(request);
          return request.retry
            ? resolveRetry(request)
            : { kind: 'route' as const, route: shared, decisionId: 'dec-shared' };
        });
        const commitBoundModelGroupDecision = vi.fn();
        const release = vi.fn();
        const acquire = vi.fn(async (
          _id: string, _signal?: AbortSignal, selection?: { agentDeviceId?: string | null },
        ) => {
          if (selection) row.agentDeviceId = selection.agentDeviceId ?? null;
          return selection ? { release, selection } : release;
        });
        const harness = createRunnerHarness(h, { agentKind: 'claude-code', model: 'claude-sonnet-5-5', workDir: '/work' }, {
          modelGroupStart: picked(),
          resolveBoundModelGroup,
          commitBoundModelGroupDecision,
          getSession: () => undefined,
          activeSessions: [],
          resolveModelSelection: async (choice) => choice,
          acquirePendingAgentSwitch: acquire as never,
          remoteSourceName: (id) => id === 'share:refusing' ? 'Shared by Alex' : null,
        });
        const schedule = baseSchedule({ modelGroup: 'worker', targetSessionId: h.session.id });
        return { h, harness, schedule, requests, acquire, release, commitBoundModelGroupDecision };
      };

      it('moves to the next source in the same run when switching to the refused source fails', async () => {
        const t = setup(() => ({ kind: 'route', route: mini, decisionId: 'dec-mini' }));
        t.acquire.mockRejectedValueOnce(new Error(REFUSED));

        const opts = await fireToCompletion(t.harness, t.h, t.schedule);

        expect(t.acquire.mock.calls.map(call => call[2]?.agentDeviceId)).toEqual(['share:refusing', 'mac-mini']);
        expect(t.requests[1]?.retry).toMatchObject({ failed: shared, accountUnavailable: false, connectionUnreachable: false });
        expect(t.harness.createSession).toHaveBeenCalledTimes(1);
        expect(opts).toMatchObject({ agentDeviceId: 'mac-mini', providerId: 'anthropic' });
        expect(t.commitBoundModelGroupDecision).toHaveBeenCalledExactlyOnceWith('dec-mini');
        expect(t.harness.notifier.notify).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: 'failed' }));
      });

      it('excludes the offline device when the schedule selects its own group', async () => {
        const t = setup(() => ({ kind: 'route', route: mini }));
        t.acquire.mockRejectedValueOnce(new Error('target device offline'));
        await fireToCompletion(t.harness, t.h, t.schedule);
        expect(t.requests[1].retry).toMatchObject({ unavailableDeviceId: shared.agentDeviceId });
        expect(t.h.send).toHaveBeenCalledTimes(1);
      });

      it('moves to the next source in the same run when opening the task is refused', async () => {
        const t = setup(() => ({ kind: 'route', route: mini, decisionId: 'dec-mini' }));
        t.harness.createSession.mockRejectedValueOnce(new Error(REFUSED));

        await fireToCompletion(t.harness, t.h, t.schedule);

        expect(t.harness.createSession.mock.calls.map(call => (call[0] as { agentDeviceId?: string }).agentDeviceId))
          .toEqual(['share:refusing', 'mac-mini']);
        expect(t.requests[1]?.retry).toMatchObject({ failed: shared, builtinOnly: true });
        expect(t.h.send).toHaveBeenCalledTimes(1);
        expect(t.release).toHaveBeenCalledTimes(2);
        expect(t.commitBoundModelGroupDecision).toHaveBeenCalledExactlyOnceWith('dec-mini');
      });

      it.each(['switch', 'open'] as const)('fails once and names the refusing source when nothing else is available (%s)', async (stage) => {
        const t = setup(() => ({ kind: 'unavailable', groupName: 'Worker', message: 'none left' }));
        if (stage === 'switch') t.acquire.mockRejectedValue(new Error(REFUSED));
        else t.harness.createSession.mockRejectedValue(new Error(REFUSED));

        await expect(t.harness.runner.fire(t.schedule, createFireContext()))
          .rejects.toThrow(`${REFUSED}\nSource: Shared by Alex`);

        expect(t.requests).toHaveLength(2);
        expect(t.h.send).not.toHaveBeenCalled();
        expect(t.commitBoundModelGroupDecision).not.toHaveBeenCalled();
      });

      it('stops when routing keeps offering a source that already failed in this run', async () => {
        const t = setup(() => ({ kind: 'route', route: shared, decisionId: 'dec-again' }));
        t.acquire.mockRejectedValue(new Error(REFUSED));

        await expect(t.harness.runner.fire(t.schedule, createFireContext())).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');

        expect(t.acquire).toHaveBeenCalledTimes(1);
      });

      it('still reports the last refused source for cooling when the attempt limit stops further tries', async () => {
        const sources = Array.from({ length: 7 }, (_, index) => ({ ...mini, agentDeviceId: `computer-${index}` }));
        let served = 0;
        const t = setup(() => ({ kind: 'route', route: sources[served++]!, decisionId: `dec-${served}` }));
        t.acquire.mockRejectedValue(new Error(REFUSED));

        await expect(t.harness.runner.fire(t.schedule, createFireContext())).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');

        expect(t.acquire).toHaveBeenCalledTimes(6);
        const retries = t.requests.filter(request => request.retry);
        expect(retries).toHaveLength(6);
        expect(retries.at(-1)?.retry?.failed.agentDeviceId).toBe('computer-4');
        expect(retries.at(-1)?.retry?.attemptedKeys.size).toBe(6);
      });

      it('does not try other sources for an error that is not about the source', async () => {
        const t = setup(() => ({ kind: 'route', route: mini, decisionId: 'dec-mini' }));
        t.acquire.mockRejectedValue(new Error('disk is full'));

        await expect(t.harness.runner.fire(t.schedule, createFireContext())).rejects.toThrow('disk is full');

        expect(t.requests).toHaveLength(1);
      });
    });

    it('does not resolve bound modelGroup when preRunHook skips the run', async () => {
      const h = createSessionHarness();
      const resolveBoundModelGroup = vi.fn(async () => ({ kind: 'follow-target' as const }));
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        agentDeviceId: null,
      });
      const hookWorkDir = tmpdir();
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-6.3-astra', workDir: hookWorkDir }, {
        modelGroupStart: picked(),
        resolveBoundModelGroup,
        sessionAlive: true,
      });

      const result = await harness.runner.fire(
        baseSchedule({
          workingDir: hookWorkDir,
          agentKind: 'codex',
          modelAgentKind: 'codex',
          model: 'gpt-worker',
          modelGroup: 'worker',
          targetSessionId: h.session.id,
          preRunHook: { command: 'node -e "process.exit(2)"' },
        }),
        { runId: 'run-skip', firedAt: Date.now(), signal: new AbortController().signal },
      );

      expect(result.skipped).toBe(true);
      expect(resolveBoundModelGroup).not.toHaveBeenCalled();
    });

    it('does not commit bound modelGroup decisionId when dispatch is deferred because the target session is busy', async () => {
      const h = createSessionHarness();
      const resolveBoundModelGroup = vi.fn(async () => ({
        kind: 'route' as const,
        route: {
          agentKind: 'codex' as const,
          model: 'gpt-worker',
          providerId: 'openai-worker',
          agentDeviceId: null,
        },
        decisionId: 'dec-deferred',
      }));
      const commitBoundModelGroupDecision = vi.fn();
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        source: 'user',
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-opus-5-5',
        agentDeviceId: null,
      });
      const harness = createRunnerHarness(h, { agentKind: 'claude-code', model: 'claude-opus-5-5', workDir: '/work' }, {
        modelGroupStart: picked(),
        resolveBoundModelGroup,
        commitBoundModelGroupDecision,
        sessionAlive: true,
        schedulerQueue: {
          isSessionBusy: () => true,
          hasQueuedPrompt: () => false,
          enqueuePrompt: vi.fn(),
          removeQueuedPrompt: vi.fn(),
          isPromptTracked: () => false,
        },
      });

      const result = await harness.runner.fire(
        baseSchedule({
          recurring: true,
          agentKind: 'codex',
          modelAgentKind: 'codex',
          model: 'gpt-fallback',
          modelGroup: 'worker',
          targetSessionId: h.session.id,
        }),
        { runId: 'run-busy', firedAt: Date.now(), signal: new AbortController().signal, timed: true },
      );

      expect(result.deferred).toBe(true);
      expect(commitBoundModelGroupDecision).not.toHaveBeenCalled();
    });

    it('follows the bound task after deletion, but never bypasses a temporarily unavailable route', async () => {
      const runCase = async (
        resolution:
          | { kind: 'follow-target' }
          | { kind: 'missing' }
          | { kind: 'unavailable'; groupName: string; message: string },
        withSavedFallback: boolean,
      ) => {
        const h = createSessionHarness();
        const selections: unknown[] = [];
        mocks.getSessionRowSnapshot.mockResolvedValue({
          status: 'active',
          source: 'user',
          agentKind: 'codex',
          providerId: 'openai',
          model: 'gpt-current',
          agentDeviceId: null,
        });
        const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-current', workDir: '/work' }, {
          modelGroupStart: picked(),
          resolveBoundModelGroup: vi.fn(async () => resolution),
          sessionAlive: true,
          resolveModelSelection: async (choice) => choice,
          acquirePendingAgentSwitch: async (_id, _signal, selection) => {
            selections.push(selection);
            return selection ? { release: () => {}, selection } : () => {};
          },
        });
        const schedule = baseSchedule({
          agentKind: 'codex',
          ...(withSavedFallback
            ? { modelAgentKind: 'codex' as const, model: 'gpt-fallback', providerId: 'openai', fastMode: 'ultrafast' as const }
            : {}),
          modelGroup: 'worker',
          targetSessionId: h.session.id,
        });
        if (resolution.kind === 'unavailable') {
          await harness.runner.fire(schedule, createFireContext());
          return selections;
        }
        await fireToCompletion(harness, h, schedule);
        return selections;
      };

      expect(await runCase({ kind: 'follow-target' }, true)).toEqual([undefined]);
      expect(await runCase({ kind: 'missing' }, true)).toEqual([undefined]);
      expect(await runCase({ kind: 'missing' }, false)).toEqual([undefined]);
      await expect(runCase({ kind: 'unavailable', groupName: 'Worker', message: 'Worker unavailable' }, true))
        .rejects.toThrow('schedule route unavailable: Worker unavailable');
      await expect(runCase({ kind: 'unavailable', groupName: 'Worker', message: 'Worker unavailable' }, false))
        .rejects.toThrow('schedule route unavailable: Worker unavailable');
    });

    it('allows a bound grouped schedule on an SSH target when saved fallback is ACP but live resolution picks the target harness', async () => {
      const h = createSessionHarness();
      const selections: unknown[] = [];
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        remoteHostId: 'ssh-devbox',
        agentDeviceId: null,
      });
      const harness = createRunnerHarness(h, { agentKind: 'codex', model: 'gpt-6.3-astra', workDir: '/work' }, {
        modelGroupStart: picked(),
        resolveBoundModelGroup: vi.fn(async () => ({
          kind: 'route' as const,
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-6.2-sol',
            providerId: 'openai',
            agentDeviceId: null,
          },
          decisionId: 'dec-ssh-1',
        })),
        sessionAlive: true,
        resolveModelSelection: async (choice) => choice,
        acquirePendingAgentSwitch: async (_id, _signal, selection) => {
          selections.push(selection);
          return selection ? { release: () => {}, selection } : () => {};
        },
      });

      await fireToCompletion(harness, h, baseSchedule({
        agentKind: 'acp',
        modelAgentKind: 'acp',
        providerId: 'acp-plugin:demo:engine',
        model: 'gemini-4-neon',
        modelGroup: 'worker',
        targetSessionId: h.session.id,
      }));

      expect(selections).toContainEqual(expect.objectContaining({
        agentKind: 'codex',
        model: 'gpt-6.2-sol',
        providerId: 'openai',
      }));
    });

    it('prepares modelGroup for the replacement session when a persistent bound task disappears mid-flight', async () => {
      const h = createSessionHarness();
      const modelGroupStart = picked();
      const commitBoundModelGroupDecision = vi.fn();
      const activeRow = {
        status: 'active',
        source: 'user',
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-opus-5-5',
        agentDeviceId: null,
      };
      const deletedRow = { ...activeRow, status: 'deleted' };
      let snapshotCalls = 0;
      mocks.getSessionRowSnapshot.mockImplementation(async () => {
        snapshotCalls += 1;
        return snapshotCalls <= 3 ? activeRow : deletedRow;
      });
      const harness = createRunnerHarness(h, { agentKind: 'claude-code', model: 'claude-opus-5-5', workDir: '/work' }, {
        modelGroupStart,
        resolveBoundModelGroup: vi.fn(async () => ({
          kind: 'route' as const,
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-bound',
            providerId: 'openai-bound',
            agentDeviceId: null,
          },
          decisionId: 'dec-stale-bound',
        })),
        commitBoundModelGroupDecision,
        sessionAlive: true,
        resolveModelSelection: async (choice) => choice,
        acquirePendingAgentSwitch: async (_id, _signal, selection) =>
          selection ? { release: () => {}, selection } : () => {},
      });
      harness.runner.attachScheduler({
        update: vi.fn(async () => null),
        pause: vi.fn(async () => null),
        isRunSilenced: () => false,
      } as never);

      const opts = await fireToCompletion(harness, h, baseSchedule({
        persistentSession: true,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-saved',
        modelGroup: 'worker',
        targetSessionId: 'gone-session',
      })) as { model: string; modelGroupStart?: string };

      expect(modelGroupStart.prepare).toHaveBeenCalledWith('worker', expect.objectContaining({
        scheduled: true,
        keptModelName: 'gpt-saved',
      }));
      expect(opts.model).toBe('gpt-picked');
      expect(opts.modelGroupStart).toBe('tok-1');
      expect(commitBoundModelGroupDecision).not.toHaveBeenCalled();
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
      expect(admitPluginEngine).toHaveBeenCalledTimes(2);
    });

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

    describe('remote computer failure details', () => {
      const refusal = remotePluginEngineNotice({ code: 'IPC_ERROR', message: 'CINDY_UPSTREAM_DISCONNECTED' })!;
      const plain = `schedule route unavailable: ${refusal.message}`;
      const failRemote = async (options: {
        bound?: boolean;
        error?: Error;
        name?: () => string | null;
      }) => {
        const h = createSessionHarness();
        if (options.bound) {
          mocks.getSessionRowSnapshot.mockResolvedValue({
            status: 'active', source: 'desktop', agentKind: 'acp',
            providerId: ENGINE, userSendAt: null, agentDeviceId: 'remote-test-device', remoteHostId: null,
          });
        }
        const remoteSourceName = vi.fn(options.name ?? (() => 'Studio'));
        const harness = createRunnerHarness(h, options.bound ? { agentKind: 'acp', model: 'default', workDir: '/work' } : null, {
          admitPluginEngine: async () => { throw options.error ?? refusal; },
          remoteSourceName,
          ...(options.bound ? { schedulerQueue: { hasQueuedPrompt: () => false } as never } : {}),
        });
        const schedule = options.bound
          ? baseSchedule({ targetSessionId: h.session.id })
          : { ...pluginSchedule(), modelAgentDeviceId: 'remote-test-device' };
        const failure = await harness.runner.fire(schedule, createFireContext())
          .then(() => null, (caught: Error) => caught.message);
        expect(h.send).not.toHaveBeenCalled();
        const notified = vi.mocked(harness.notifier.notify).mock.calls.map(([, run]) => run.errorMsg);
        return { failure, notified, remoteSourceName };
      };

      it.each([
        ['a new task', {}],
        ['a bound task', { bound: true }],
      ])('names the computer once for %s', async (_label, options) => {
        const { failure, notified, remoteSourceName } = await failRemote(options);
        expect(failure).toBe(`${plain}\nSource: Studio`);
        expect(notified).toEqual([`${plain}\nSource: Studio`]);
        expect(remoteSourceName).toHaveBeenCalledWith('remote-test-device');
      });

      it.each([
        ['no reliable name', () => null],
        ['a failing name lookup', (): string => { throw new Error('private lookup detail remote-test-device'); }],
      ])('keeps the safe reason with %s', async (_label, name) => {
        const { failure, notified } = await failRemote({ name });
        expect(failure).toBe(plain);
        expect(notified).toEqual([plain]);
      });

      it('leaves an unrecognized failure unchanged', async () => {
        const { failure, notified, remoteSourceName } = await failRemote({
          error: new Error('[REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.'),
        });
        expect(failure).toBe('schedule route unavailable: [REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.');
        expect(notified).toEqual([failure]);
        expect(remoteSourceName).not.toHaveBeenCalled();
      });
    });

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
      await scope.restore(h.session.id);
      expect(baseline).toBeNull();
      expect(current).toMatchObject({ agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', effort: 'high', fastMode: false });
      expect(switchHarness).toHaveBeenCalledTimes(2);
      expect(applyModel).toHaveBeenCalledTimes(1);
    });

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

    it.each([
      ['admission', new DeviceLinkError('BACKPRESSURE', 'remote invoke expired before dispatch'), true],
      ['socket write', new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 10000ms'), true],
      ['offline', new DeviceLinkError('DEVICE_OFFLINE', 'DEVICE_OFFLINE'), false],
      ['written', new DeviceLinkError('INVOKE_TIMEOUT', 'no invoke-result within 30000ms after first socket write'), false],
      ['unrelated busy', new DeviceLinkError('BACKPRESSURE', 'request limit'), false],
      ['same text', new Error('remote invoke expired before dispatch'), false],
      ['any script with marker', new DeviceLinkError('BACKPRESSURE', 'remote invoke expired before dispatch'), true],
      ['installed gate without marker', new DeviceLinkError('BACKPRESSURE', 'remote invoke expired before dispatch'), false],
    ] as const)('only offers a quiet notification before dispatch for %s', async (scenario, error, eligible) => {
      const h = createSessionHarness();
      const fixture = await mkdtemp(path.join(tmpdir(), 'cindy-pr-dispatch-'));
      try {
        const skillsRoot = path.join(fixture, 'owners', 'test-owner', 'ghost-install-state', 'agent-skills', 'skills');
        const scripts = scenario === 'any script with marker' ? fixture
          : path.join(skillsRoot, '_root__cindy-github--pr', 'scripts');
        await mkdir(scripts, { recursive: true });
        const script = path.join(scripts, scenario === 'any script with marker' ? 'check.mjs' : 'pr-heartbeat-gate.mjs');
        await writeFile(script, scenario === 'installed gate without marker'
          ? "console.log('CINDY_PRECHECK_OK');"
          : "import { readFileSync } from 'node:fs'; const input = JSON.parse(readFileSync(0, 'utf8')); console.log('CINDY_RECHECK_PENDING=' + input.runId);");
        mocks.getSessionRowSnapshot.mockResolvedValue({
          status: 'active', source: 'desktop', agentKind: 'acp',
          providerId: ENGINE, userSendAt: null, agentDeviceId: 'remote-test-device', remoteHostId: null,
        });
        const recover = vi.fn(async () => false);
        const quiet = vi.fn(async () => {
          expect(recover).toHaveBeenCalledTimes(1);
          return true;
        });
        const harness = createRunnerHarness(h, { agentKind: 'acp', model: 'default', workDir: fixture }, {
          admitPluginEngine: async () => { throw error; },
          schedulerQueue: {
            getLastUserActionAt: () => 0,
            isSessionBusy: () => false,
            hasQueuedPrompt: () => false,
            enqueuePrompt: vi.fn(),
            isPromptTracked: () => false,
            removeQueuedPrompt: vi.fn(),
          } as never,
          recoverBoundModelGroup: recover,
          resolvePluginSkillProjection: () => ({ skillsRoot, resolveStoragePart: () => '_root__cindy-github' }),
          hookEnv: () => ({ ...process.env, NODE_OPTIONS: undefined, PR_SNAPSHOT_SCRIPT: undefined, CINDY_PR_STATE_DIR: undefined }),
        });
        const fire = harness.runner.fire(baseSchedule({
          targetSessionId: h.session.id, modelGroup: 'route-group', workingDir: fixture,
          preRunHook: { command: `node "${script}"${scenario === 'any script with marker' ? '' : ' https://github.com/o/r/pull/1'}` },
        }), { ...createFireContext(), tryQuietRecheckDispatchFailure: quiet });
        await expect(fire).rejects.toThrow(`schedule route unavailable: ${error.message}`);
        expect(quiet).toHaveBeenCalledTimes(eligible ? 1 : 0);
        expect(harness.notifier.notify).toHaveBeenCalledTimes(eligible ? 0 : 1);
        expect(h.send).not.toHaveBeenCalled();
      } finally {
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('passes the check report to the model without the recheck declaration', async () => {
      const h = createSessionHarness();
      mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: tmpdir() });
      const admitPluginEngine = vi.fn((route: { model: string }) => ({ model: route.model, effort: '' }));
      const harness = createRunnerHarness(h, null, { admitPluginEngine });
      await fireToCompletion(harness, h, {
        ...pluginSchedule(),
        workingDir: tmpdir(),
        preRunHook: { command: `node -e "const input=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log('check report'); console.log('CINDY_RECHECK_PENDING='+input.runId)"` },
      });
      const message = h.send.mock.calls[0]?.[0];
      expect(message).toMatchObject({ type: 'user', content: expect.stringContaining('check report') });
      expect(message).toMatchObject({ content: expect.not.stringContaining('CINDY_RECHECK_PENDING') });
    });

    it.each([
      ['none', 'success'],
      ['after recovery', 'success'],
      ['while reacquiring the lock', 'success'],
      ['after recovery', 'restore failed'],
      ['while reacquiring the lock', 'restore failed'],
      ['after recovery', 'deleted'],
      ['while reacquiring the lock', 'deleted'],
    ])('handles offline bound ACP recovery via schedule.modelGroup (archive: %s, restore: %s)', async (archive, outcome) => {
      const h = createSessionHarness();
      const meta: { agentKind: 'acp' | 'claude-code'; model: string; effort?: string; workDir: string } = {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        workDir: '/work',
      };
      let currentRow = {
        status: 'active' as 'active' | 'archived' | 'deleted',
        archivedAt: null as number | null,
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

      const archiveTarget = () => {
        currentRow = { ...currentRow, status: 'archived', archivedAt: 500 };
      };
      mocks.restoreArchivedSessionForSend.mockReset().mockImplementationOnce(async () => {
        if (outcome === 'restore failed') throw new Error('restore failed');
        currentRow = { ...currentRow, status: outcome === 'deleted' ? 'deleted' : 'active', archivedAt: null };
      });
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
        if (archive === 'after recovery') archiveTarget();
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
        acquirePendingAgentSwitch: async () => {
          if (archive === 'while reacquiring the lock' && meta.agentKind === 'claude-code') archiveTarget();
          return vi.fn();
        },
      });
      const onTargetRestoredFromArchive = vi.fn();
      const fire = okHarness.runner.fire(boundSchedule, { ...createFireContext(), onTargetRestoredFromArchive });
      if (outcome !== 'success') {
        await expect(fire).rejects.toThrow(outcome === 'deleted'
          ? 'Scheduled target became unavailable during preparation'
          : 'restore failed');
        expect(okHarness.notifier.notify).toHaveBeenCalledTimes(1);
        expect(onTargetRestoredFromArchive).not.toHaveBeenCalled();
        expect(okHarness.createSession).not.toHaveBeenCalled();
        expect(schedulerQueue.enqueuePrompt).not.toHaveBeenCalled();
        return;
      }
      const okResult = await fire;
      if (archive === 'none') expect(onTargetRestoredFromArchive).not.toHaveBeenCalled();
      else expect(onTargetRestoredFromArchive).toHaveBeenCalledExactlyOnceWith(h.session.id, 500);
      expect(recoverBoundModelGroup).toHaveBeenCalledWith(h.session.id, 'route-expert', expect.any(AbortSignal));
      expect(okResult).toMatchObject({ sessionId: h.session.id });
      expect(okResult.skipped).toBeFalsy();
      expect(okHarness.createSession).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      }));
    });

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
      expect(checkModelRoute).toHaveBeenCalledWith('claude-code', 'claude-opus-5-5', null);
    });
  });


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

  it('admits a mode that picks a usable source even when the saved fallback model is gone', async () => {
    const resolveModelSelection = vi.fn(async () => { throw new Error('[MODEL_SELECTION_UNAVAILABLE] removed'); });
    const modelGroupStart = { prepare: vi.fn(), canRoute: vi.fn(async () => true), exists: vi.fn(async () => true) };
    const harness = createRunnerHarness(createSessionHarness(), null, { resolveModelSelection, modelGroupStart });
    const schedule = baseSchedule({ agentKind: 'codex', modelAgentKind: 'codex', model: 'gone', providerId: 'removed', modelGroup: 'daily' });
    await expect(harness.runner.validateModelSelection(schedule)).resolves.toBeUndefined();
    expect(resolveModelSelection).not.toHaveBeenCalled();
    modelGroupStart.canRoute.mockResolvedValueOnce(false);
    await expect(harness.runner.validateModelSelection(schedule)).rejects.toThrow('schedule route unavailable: daily');
    expect(resolveModelSelection).not.toHaveBeenCalled();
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

  it('opts a new ordinary scheduled task into desktop personalization at startup', async () => {
    const h = createSessionHarness();
    const bootstrapSession = vi.fn(async (_options: Parameters<Maker['createSession']>[0],
      _signal?: AbortSignal, _assertOwner?: () => void, inheritDesktopPrompt?: boolean) => {
      expect(inheritDesktopPrompt).toBe(true);
      return h.session;
    });
    const harness = createRunnerHarness(h, null, { bootstrapSession, resolveModelSelection: async choice => choice });
    const fire = harness.runner.fire(baseSchedule({ model: h.session.model, providerId: 'provider-a' }), createFireContext());
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    h.emit({ type: 'done', data: {} });
    await fire;
    expect(bootstrapSession).toHaveBeenCalledOnce();
  });

  it('lets the ordinary startup funnel allocate a remote group and persists the selected member provider', async () => {
    const h = createSessionHarness();
    const bootstrapSession = vi.fn(async (options: Parameters<Maker['createSession']>[0], signal?: AbortSignal) => {
      expect(signal?.aborted).toBe(false);
      expect(options).toMatchObject({ agentDeviceId: 'group-owner', providerId: 'group-source', workingDir: '/work' });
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
    await scope.restore(h.session.id);
    expect(h.session.model).toBe(original);
    expect(baseline).toBeNull();
  });

  describe('resolved automation selection survives the full fire', () => {
    const redactedRoute = { model: 'codex-abort-preview', providerId: ['', 'synthetic', 'private-provider'].join('/') };
    const visibleRoute = { model: 'deepseek/deepseek-v4-pro', providerId: 'custom:xai' };
    const contextWindowReason = 'the context window change requires confirmation';
    it.each([
      { result: { superseded: true }, route: visibleRoute, labels: visibleRoute, reason: 'the selection was superseded' },
      { result: { contextWindowConfirmationRequired: 16_000 }, route: redactedRoute, reason: contextWindowReason },
      { result: { contextTokensForConfirmation: 12_000 }, route: redactedRoute, reason: contextWindowReason },
      {
        result: {
          contextWindowConfirmationRequired: 16_000,
          currentContextWindowForConfirmation: 16_000,
          contextTokensForConfirmation: 14_400,
        },
        route: visibleRoute,
        labels: visibleRoute,
        reason: 'this session is already using most of its context window; compact the session, then retry',
      },
      {
        result: {
          contextWindowConfirmationRequired: 8_000,
          currentContextWindowForConfirmation: 16_000,
          contextTokensForConfirmation: 14_400,
        },
        route: visibleRoute,
        labels: visibleRoute,
        reason: contextWindowReason,
      },
    ])('persists a timed runtime selection failure when $reason', async ({ result, route, labels, reason }) => {
      const h = createSessionHarness();
      const rawCause = new Error('synthetic adapter abort with private provider diagnostics');
      const runtimeResult = { deferred: false, superseded: false, ...result, cause: rawCause, error: rawCause.message };
      const applyRuntimeSelection = vi.fn(async () => runtimeResult);
      const observeFailure = vi.fn();
      const harness = createRunnerHarness(h, { model: h.session.model, workDir: '/work' }, {
        sessionAlive: true,
        acquirePendingAgentSwitch: async (sessionId, signal, selection, _beforeApply, assertCurrent) => ({
          release: vi.fn(),
          selection: await applyScheduledModelSelection(selection!, {
            getTarget: async () => ({ agentKind: 'claude-code', status: 'active' }),
            isBusy: () => false,
            resolveSelection: async (choice) => choice,
            switchHarness: async () => ({ engineReady: true }),
            applyModel: async (resolved) => {
              await applyScheduledRuntimeModelSelection(applyRuntimeSelection, sessionId, resolved, signal, assertCurrent)
                .catch(error => { observeFailure(error); throw error; });
            },
          }),
        }),
      });
      const now = createFireContext().firedAt;
      let schedule = baseSchedule({ ...route, modelAgentKind: 'claude-code', targetSessionId: h.session.id, nextFireAt: now });
      const runs = new Map<string, ScheduleRun>();
      const storage = {
        list: async () => [schedule],
        insert: async (inserted: Schedule) => inserted,
        delete: async () => undefined,
        listActive: async () => [schedule],
        get: async () => schedule,
        claimDueFire: async () => { schedule = { ...schedule, nextFireAt: undefined }; return schedule; },
        update: async (_id: string, patch: Partial<Schedule>) => { schedule = { ...schedule, ...patch }; return schedule; },
        insertRun: async (run: ScheduleRun) => { runs.set(run.id, run); return run; },
        updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
          const original = runs.get(id);
          if (!original) return null;
          const updated = { ...original, ...patch };
          runs.set(id, updated);
          return updated;
        },
        deleteRun: async () => null,
        touchRunHeartbeats: async () => undefined,
        hasRunningRuns: async () => false,
        hasUnfinishedRuns: async () => false,
        listRuns: async () => [...runs.values()],
        markRunningAsInterrupted: async () => [],
        hasFreshRunningRuns: async () => false,
      } satisfies ScheduleStorage;
      const scheduler = new Scheduler({ runner: harness.runner, storage, clock: { now: () => now } });
      harness.runner.attachScheduler(scheduler);

      await scheduler.tick();

      const message = `Scheduled model selection could not be applied (model: ${labels?.model ?? '[redacted]'}, source: ${labels?.providerId ?? '[redacted]'}; reason: ${reason})`;
      expect(observeFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }));
      expect(observeFailure.mock.calls[0][0].cause).toBeUndefined();
      const persisted = await scheduler.listRuns(schedule.id);
      expect(persisted).toEqual([expect.objectContaining({ status: 'failed', errorMsg: message, scheduleId: schedule.id })]);
      expect(applyRuntimeSelection).toHaveBeenCalledExactlyOnceWith(h.session.id, route.model, route.providerId,
        expect.objectContaining({ effort: null, fastMode: false }),
        expect.objectContaining({ source: 'user', applyingUserSelectionOnSend: true }));
      expect(harness.logger.warn).toHaveBeenCalledExactlyOnceWith(`[runner] ${message}`, {
        scheduleId: schedule.id, runId: persisted[0].id,
      });
      expect(h.send).not.toHaveBeenCalled();
    });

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
      { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true,
        routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } });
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
      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8');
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

    it.each([
      { current: 'codex' as const, switches: true },
      { current: 'codex' as const, switches: true, location: 'share:openai-only' },
      { current: 'claude-code' as const, switches: false },
    ])('legacy model-only override on a $current task (switches=$switches, location=$location)', async ({ current, switches, location }) => {
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: current, model: current === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5' });
      const switchHarness = vi.fn(async () => ({ engineReady: true }));
      const acquirePendingAgentSwitch = vi.fn(async (
        _id: string, _signal?: AbortSignal, selection?: Parameters<typeof applyScheduledModelSelection>[0],
      ) => selection ? {
        release: vi.fn(),
        selection: await applyScheduledModelSelection(selection, {
          getTarget: async () => ({ agentKind: current, status: 'active', ...(location ? { agentDeviceId: location } : {}) }),
          isBusy: () => false,
          resolveSelection: createScheduledModelSelectionResolver({
            readRemoteProviders: async () => [],
            readSshCodexProviders: async () => [],
            resolveLocalSelection: async (choice) => choice,
          }),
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
        if (location) expect(switchHarness).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: null }));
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
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: 'claude-opus-4-8' }),
        expect.anything(),
      );
    });

    it('复用 active session 时 setModel 失败 → 跳过 model 落库, 下次 fire 可重试', async () => {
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
          model: 'claude-opus-4-7',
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
      const h = createSessionHarness();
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
          effort: 'max',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ effort: 'xhigh' }),
        expect.anything(),
      );
    });

    it('复用会话 + 模型支持的 effort → 原样下发,不降级(保 #352,heartbeat 路径)', async () => {
      const h = createSessionHarness();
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
          effort: 'xhigh',
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
    });

    it('复用会话 + setModel 失败 → effort 按仍在运行的旧模型 clamp,不套新模型的档(PR #479 review)', async () => {
      const h = createSessionHarness();
      h.setModel.mockRejectedValue(new Error('switchModel rejected'));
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

      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8');
      expect(h.setEffort).toHaveBeenCalledWith('max');
      expect(h.setEffort).not.toHaveBeenCalledWith('xhigh');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ model: undefined, effort: 'max' }),
        expect.anything(),
      );
    });

    it('换 model 但 effort 留空(follow)→ 沿用的会话 effort 也按新模型 clamp(PR #479 review)', async () => {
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
        baseSchedule({
          model: 'claude-opus-4-8',
          effort: undefined,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(h.setModel).toHaveBeenCalledWith('claude-opus-4-8');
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
      const h = createSessionHarness();
      (h.session as unknown as { model: string }).model = 'claude-sonnet-4-6';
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
        baseSchedule({ model: undefined, effort: undefined, targetSessionId: 'scheduler-session' }),
      );

      expect(h.setModel).not.toHaveBeenCalled();
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
    });

    it('复用会话 + setModel 抛错但 handle 已改 model(模拟 Codex partial-apply)→ effort 按 live session.model clamp(PR #479 review)', async () => {
      const h = createSessionHarness();
      (h.session as { model: string }).model = 'claude-opus-4-7';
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
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(h.setEffort).not.toHaveBeenCalledWith('max');
    });

    it('冷 resume 已应用 follow-effort 时，幂等 setEffort 失败仍保留实际档位', async () => {
      const h = createSessionHarness();
      h.setEffort.mockRejectedValue(new Error('setEffort rejected'));
      const harness = createRunnerHarness(
        h,
        { model: 'claude-opus-4-7', effort: 'max', workDir: '/work', sdkSessionId: 'sdk-1' },
        {
          sessionAlive: false,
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
          effort: undefined,
          targetSessionId: 'scheduler-session',
        }),
      );

      expect(harness.createSession).toHaveBeenCalledWith(expect.objectContaining({
        model: 'claude-opus-4-8', effort: 'xhigh',
      }));
      expect(h.setEffort).toHaveBeenCalledWith('xhigh');
      expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(
        expect.anything(),
        'scheduler-session',
        expect.objectContaining({ effort: 'xhigh' }),
        expect.anything(),
      );
    });

    it('legacy session meta 无 model 时按新建任务默认解析并 setModel + 落库', async () => {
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
          effort: 'high',
          targetSessionId: 'scheduler-session',
        }),
      );
      expect(h2.setEffort).not.toHaveBeenCalled();
    });
  });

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
        { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true,
          routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } });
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
        { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: consented,
          routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } },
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

      const onRunnerNotified = vi.fn();
      await expect(
        harness.runner.fire(
          baseSchedule({
            agentKind: 'pi',
            model: 'gpt-5.6-sol',
            providerId: 'byom-a',
            targetSessionId: 'scheduler-session',
          }),
          { ...createFireContext(), onRunnerNotified },
        ),
      ).rejects.toThrow('schedule Pi route sync failed before dispatch');
      expect(h.send).not.toHaveBeenCalled();
      expect(mocks.setSessionProvider).not.toHaveBeenCalled();
      expect(onRunnerNotified).toHaveBeenCalledWith('failure');
      expect(harness.notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'schedule-1' }),
        expect.objectContaining({
          status: 'failed',
          sessionId: 'scheduler-session',
          errorMsg: expect.stringContaining('schedule Pi route sync failed before dispatch'),
        }),
      );
    });

    it('cold Pi heartbeat route sync failure notifies before rejecting dispatch', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'xd' });
      mocks.getSessionProvider.mockReturnValue('xd');
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'pi', model: 'deepseek/deepseek-flash' });
      const applyPiModelSelectionUnderLock = vi.fn().mockRejectedValue(
        new Error('Pi model selection needs confirmation for its smaller context window'),
      );
      const harness = createRunnerHarness(
        h,
        {
          agentKind: 'pi',
          model: 'deepseek/deepseek-flash',
          workDir: '/work',
          sdkSessionId: 'sdk-pi-cold',
        },
        { sessionAlive: false, applyPiModelSelectionUnderLock },
      );
      const onRunnerNotified = vi.fn();

      await expect(
        harness.runner.fire(
          baseSchedule({
            agentKind: 'pi',
            targetSessionId: 'scheduler-session',
          }),
          { ...createFireContext(), onRunnerNotified },
        ),
      ).rejects.toThrow('Pi model selection needs confirmation for its smaller context window');
      expect(harness.createSession).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(onRunnerNotified).toHaveBeenCalledWith('failure');
      expect(harness.notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'schedule-1' }),
        expect.objectContaining({
          status: 'failed',
          sessionId: 'scheduler-session',
          errorMsg: 'Pi model selection needs confirmation for its smaller context window',
        }),
      );
    });

    it('post-create Pi live route rejection notifies before rejecting dispatch', async () => {
      mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', providerId: 'xd' });
      mocks.getSessionProvider.mockReturnValue('xd');
      const h = createSessionHarness();
      Object.assign(h.session, { agentKind: 'pi', model: 'deepseek/deepseek-flash' });
      const checkModelRoute = vi.fn()
        .mockResolvedValueOnce({ kind: 'pass' as const })
        .mockResolvedValueOnce({ kind: 'reject' as const, reason: 'model-unavailable' });
      const harness = createRunnerHarness(
        h,
        null,
        { checkModelRoute },
      );
      const onRunnerNotified = vi.fn();

      await expect(
        harness.runner.fire(
          baseSchedule({
            agentKind: 'pi',
            model: 'deepseek/deepseek-flash',
          }),
          { ...createFireContext(), onRunnerNotified },
        ),
      ).rejects.toThrow('schedule route unavailable:');
      expect(h.send).not.toHaveBeenCalled();
      expect(onRunnerNotified).toHaveBeenCalledWith('failure');
      expect(harness.notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'schedule-1' }),
        expect.objectContaining({
          status: 'failed',
          sessionId: 'scheduler-session',
          errorMsg: expect.stringContaining('schedule route unavailable:'),
        }),
      );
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

  it('starts with the live route inherited from the buddy project and forwards its start token', async () => {
    const h = createSessionHarness();
    const prepare = vi.fn(async () => ({
      token: 'live-group', route: { agentKind: 'codex' as const, model: 'live', providerId: 'work', agentDeviceId: null },
    }));
    const harness = createRunnerHarness(h, null, {
      modelGroupStart: { prepare, exists: async () => true, canRoute: async () => true },
      resolveModelSelection: async choice => choice,
      resolveInheritedModel: schedule => resolveTeammateScheduleModel(schedule, {
        isOwnProject: async () => true, follows: async () => true,
        primaryModel: async () => ({ harness: 'codex', model: 'stale', modelGroup: 'team', providerId: 'old', effort: 'high', fastMode: false }),
      }),
    });
    expect(await fireToCompletion(harness, h, review())).toMatchObject({ model: 'live', modelGroupStart: 'live-group' });
    expect(prepare).toHaveBeenCalledExactlyOnceWith('team', expect.objectContaining({ scheduled: true }));
    expect(harness.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'live', providerId: 'work' }));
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
