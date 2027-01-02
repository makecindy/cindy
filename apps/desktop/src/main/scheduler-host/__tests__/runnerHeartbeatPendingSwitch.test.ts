import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import type { FireContext, Logger, Notifier, Schedule } from '@cindy/maker-scheduler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors.js';

const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  providers: new Map<string, string | null>(),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cindy-scheduler-test' } }));
vi.mock('electron-store', () => ({
  default: class {
    get(): unknown { return undefined; }
    set(): void {}
    delete(): void {}
  },
}));
vi.mock('original-fs', async () => {
  const actual = await import('node:fs');
  return { ...actual, default: actual };
});
vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: (id: string) => mocks.providers.get(id) ?? null,
  hasSessionProvider: (id: string) => mocks.providers.has(id),
  setSessionProvider: (id: string, providerId: string | null) => { mocks.providers.set(id, providerId); },
  hydrateSessionProvider: vi.fn(),
}));
vi.mock('../../maker-host/session-effort-store.js', () => ({
  setSessionFastMode: vi.fn(),
  setSessionEffort: vi.fn(),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: vi.fn(async () => (mocks.row ? { ...mocks.row } : null)),
  getSessionRowSnapshotStrict: vi.fn(async () => (mocks.row ? { ...mocks.row } : null)),
  restoreArchivedSessionForSend: vi.fn(),
  getSessionFsSnapshot: vi.fn(async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false })),
  touchUserSendInDb: vi.fn(async () => undefined),
}));
vi.mock('../../localDb/dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: vi.fn(),
  isSessionInTurn: () => false,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));
vi.mock('../workdir-resolver', () => ({ resolveWorkingDir: vi.fn(async () => ({ ok: true, path: '/work' })) }));
vi.mock('../../task-migration/moveFence', () => ({
  readTaskMoveStateSafely: vi.fn(),
  taskMoveInputMessage: () => '',
}));
vi.mock('../runners/_shared', () => ({ backfillSessionMeta: vi.fn(async () => undefined) }));
vi.mock('../../model-groups/sessionBindings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../model-groups/sessionBindings.js')>();
  return {
    ...actual,
    bindModelGroupSession: vi.fn(() => true),
    readModelGroupBindingForDispatch: vi.fn(async () => null),
    readModelGroupSessionBinding: vi.fn(() => null),
    isModelGroupSessionDetachedForDispatch: vi.fn(async () => false),
  };
});

import { ScheduledModelSelectionBusyError } from '../../maker-ipc/modelSelectionBusyError.js';
import { runModelGroupBeforeSend } from '../../model-groups/applyTurnRouting.js';
import { MakerScheduleRunner, type MakerScheduleRunnerDeps } from '../runner.desktop.js';

function createSessionHarness(sendImpl: (msg: unknown, opts?: Parameters<Session['send']>[1]) => Promise<SessionSendResult>) {
  const listeners = new Set<(event: AgentEvent) => void>();
  const send = vi.fn(sendImpl);
  const session = {
    id: 'hb-session',
    agentKind: 'pi',
    model: 'deepseek-v4.1-flash-eco-1214',
    workDir: '/work',
    getStatus: () => 'active',
    hasStartedClosing: () => false,
    isTurnRunning: () => false,
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    send,
    abort: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setEffort: vi.fn(async () => {}),
    setFastMode: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    setVendorOptions: vi.fn(async () => {}),
    manageAsyncUserQuestions: () => ({ questions: [] }),
    getUsageSnapshot: () => ({ contextTokens: 100, contextWindow: 128_000 }),
  } as unknown as Session;
  return {
    session,
    send,
    emit: (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function createFireContext(overrides: Partial<FireContext> = {}): FireContext {
  return {
    runId: 'run-1',
    firedAt: Date.now(),
    signal: new AbortController().signal,
    ...overrides,
  };
}

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-hb',
    name: 'Pending Task Check',
    prompt: 'check pending tasks',
    workingDir: '/work',
    cronExpr: '0 */2 * * *',
    timezone: 'UTC',
    recurring: true,
    status: 'active',
    targetSessionId: 'hb-session',
    silent: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as Schedule;
}

function createRunnerHarness(
  session: Session,
  depsOverrides: Partial<MakerScheduleRunnerDeps> = {},
) {
  let liveSession: Session | undefined;
  const maker = {
    getSession: vi.fn((id: string) => (liveSession?.id === id ? liveSession : undefined)),
    isSessionAlive: vi.fn((id: string) => liveSession?.id === id),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    getSessionMeta: vi.fn(async () => ({
      id: session.id,
      agentKind: 'pi',
      workDir: '/work',
      model: 'deepseek-v4.1-flash-eco-1214',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    })),
    createSession: vi.fn(async (opts: { model?: string }) => {
      (session as unknown as { model: string }).model = opts.model ?? session.model;
      liveSession = session;
      return session;
    }),
    closeSession: vi.fn(async () => { liveSession = undefined; }),
    listActiveSessions: vi.fn(() => (liveSession ? [liveSession] : [])),
    on: vi.fn(() => () => {}),
  } as unknown as Maker;
  const notifier: Notifier = {
    notify: vi.fn(async () => {}),
  };
  const logger: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const runner = new MakerScheduleRunner({
    maker,
    notifier,
    logger,
    getDb: () => ({}) as never,
    ...depsOverrides,
  });
  return { runner, maker, notifier, logger };
}

describe('MakerScheduleRunner heartbeat pending credential switch timing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providers.clear();
    mocks.row = {
      status: 'active',
      agentKind: 'pi',
      providerId: 'open-design',
      model: 'deepseek-v4.1-flash-eco-1214',
      effort: 'high',
      fastMode: false,
      userSendAt: null,
    };
  });

  it('defers recurring heartbeat during pending cross-provider switch without failing, then executes once after switch settles', async () => {
    let switchSettled = false;
    const selection = { type: 'route' as const, id: 'route-hb-cross' };
    let storedChoice: { raw: string; revision: string; choice: { kind: 'route'; selection: typeof selection; options: Record<string, never> } } | null = {
      raw: JSON.stringify({ schema: 1, revision: 'rev-hb', kind: 'route', selection, options: {} }),
      revision: 'rev-hb',
      choice: { kind: 'route', selection, options: {} },
    };
    const h = createSessionHarness(async (_msg, options) => {
      await options?.onAccepted?.();
      h.emit({ type: 'done', sessionId: h.session.id, data: {} } as AgentEvent);
      return { accepted: true };
    });
    const acquirePendingAgentSwitch = vi.fn(async (sessionId: string, signal?: AbortSignal) => {
      await runModelGroupBeforeSend({
        readSession: async () => ({
          source: 'desktop',
          agentKind: 'pi',
          providerId: String(mocks.row?.providerId ?? 'open-design'),
          model: String(mocks.row?.model ?? 'deepseek-v4.1-flash-eco-1214'),
          effort: 'high',
          fastMode: false,
          agentDeviceId: null,
        }),
        readDeferredChoice: async () => storedChoice,
        resolveDeferredSelection: async () => ({
          outcome: 'routed',
          groupName: 'Smart Route',
          modelName: 'deepseek-v4.1-flash',
          sourceName: 'opencode-go',
          why: 'order',
          quota: null,
          decisionId: 'dec-hb-1',
          route: {
            agentKind: 'pi',
            providerId: 'opencode-go',
            model: 'deepseek-v4.1-flash',
            effort: 'high',
          },
          trace: [],
        }),
        applySameEngineRoute: async () => {
          if (!switchSettled) return { deferred: true, superseded: false };
          mocks.row = { ...mocks.row, providerId: 'opencode-go', model: 'deepseek-v4.1-flash' };
          storedChoice = null;
          return {
            deferred: false,
            superseded: false,
            persistedRoute: true,
            effectiveModelId: 'deepseek-v4.1-flash',
            effectiveProviderId: 'opencode-go',
          };
        },
        performCrossSwitch: async () => ({ switched: false }),
        evaluateTurnRouting: async () => ({ action: 'keep', reason: 'current-optimal' }),
        hasPendingCredentialSwitch: () => false,
        commitRoutePick: () => {},
      }, sessionId, { scheduled: true, signal });
      return vi.fn();
    });
    const { runner, maker, notifier } = createRunnerHarness(h.session, { acquirePendingAgentSwitch });
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => ({
      id: h.session.id,
      agentKind: 'pi',
      workDir: '/work',
      model: String(mocks.row?.model ?? 'deepseek-v4.1-flash-eco-1214'),
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    } as never));

    const schedule = baseSchedule();
    const duringPending = await runner.fire(schedule, createFireContext({ runId: 'run-during-pending' }));
    expect(duringPending).toMatchObject({
      sessionId: h.session.id,
      deferred: true,
      deferReason: 'session-running',
    });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();

    switchSettled = true;
    const afterSettled = await runner.fire(schedule, createFireContext({ runId: 'run-after-settled' }));
    expect(afterSettled.deferred).toBeUndefined();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      id: h.session.id,
      model: 'deepseek-v4.1-flash',
      providerId: 'opencode-go',
    }));
  });

  it('re-acquires once for a non-deferrable heartbeat after pending switch clears, fails boundedly with SESSION_RUNNING if still busy, and preserves fail-closed unavailable errors', async () => {
    const h = createSessionHarness(async (_msg, options) => {
      await options?.onAccepted?.();
      h.emit({ type: 'done', sessionId: h.session.id, data: {} } as AgentEvent);
      return { accepted: true };
    });
    const acquireOnceBusy = vi.fn()
      .mockRejectedValueOnce(new ScheduledModelSelectionBusyError('Scheduled model selection deferred'))
      .mockImplementationOnce(async () => {
        mocks.row = { ...mocks.row, providerId: 'opencode-go', model: 'deepseek-v4.1-flash' };
        return vi.fn();
      });
    const { runner, maker } = createRunnerHarness(h.session, { acquirePendingAgentSwitch: acquireOnceBusy });
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => ({
      id: h.session.id,
      agentKind: 'pi',
      workDir: '/work',
      model: String(mocks.row?.model ?? 'deepseek-v4.1-flash-eco-1214'),
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    } as never));

    const manualSchedule = baseSchedule({ recurring: false, manual: true });
    await expect(runner.fire(manualSchedule, createFireContext({ runId: 'run-manual-settled' })))
      .resolves.toMatchObject({ sessionId: h.session.id });
    expect(acquireOnceBusy).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      model: 'deepseek-v4.1-flash',
      providerId: 'opencode-go',
    }));

    const alwaysBusy = vi.fn(async () => {
      throw new ScheduledModelSelectionBusyError('Scheduled model selection deferred');
    });
    const busyHarness = createRunnerHarness(h.session, { acquirePendingAgentSwitch: alwaysBusy });
    await expect(
      busyHarness.runner.fire(manualSchedule, createFireContext({ runId: 'run-manual-busy' })),
    ).rejects.toThrow(/SESSION_RUNNING/);
    expect(alwaysBusy).toHaveBeenCalledTimes(2);
    expect(busyHarness.notifier.notify).toHaveBeenCalledTimes(1);

    const unavailable = vi.fn(async () => {
      throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected route could not be applied');
    });
    const unavailableHarness = createRunnerHarness(h.session, { acquirePendingAgentSwitch: unavailable });
    await expect(
      unavailableHarness.runner.fire(baseSchedule(), createFireContext({ runId: 'run-unavailable' })),
    ).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
    expect(unavailableHarness.notifier.notify).toHaveBeenCalledTimes(1);

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedHarness = createRunnerHarness(h.session, { acquirePendingAgentSwitch: alwaysBusy });
    await expect(
      abortedHarness.runner.fire(baseSchedule(), createFireContext({ runId: 'run-aborted', signal: abortedController.signal })),
    ).rejects.toThrow(/aborted/i);
  });

  it('reuses the lease acquired during plugin-engine recovery instead of re-acquiring a non-reentrant session lock', async () => {
    mocks.row = {
      status: 'active',
      agentKind: 'acp',
      providerId: 'acp-plugin:demo',
      model: 'acp-model',
      effort: 'high',
      fastMode: false,
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      userSendAt: null,
    };
    const h = createSessionHarness(async (_msg, options) => {
      await options?.onAccepted?.();
      h.emit({ type: 'done', sessionId: h.session.id, data: {} } as AgentEvent);
      return { accepted: true };
    });
    Object.assign(h.session, {
      stablePermissionModeState: { mode: 'bypassPermissions', settled: true },
      stablePlanModeState: { enabled: false, settled: true },
    });
    let lockHeld = false;
    const release = vi.fn(() => {
      lockHeld = false;
    });
    let attempts = 0;
    const acquirePendingAgentSwitch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection deferred');
      }
      if (lockHeld) {
        throw new Error('non-reentrant session lock re-acquired while held');
      }
      lockHeld = true;
      return release;
    });
    const admitPluginEngine = vi.fn(async () => {
      throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'Plugin engine unavailable');
    });
    const recoverBoundModelGroup = vi.fn(async () => {
      mocks.providers.set(h.session.id, 'opencode-go');
      mocks.row = {
        ...mocks.row,
        agentKind: 'pi',
        providerId: 'opencode-go',
        model: 'deepseek-v4.1-flash',
      };
      return true;
    });
    const enqueuePrompt = vi.fn(async (request: {
      origin?: unknown;
      onPreparing?: () => Promise<void> | void;
      onAccepted?: (queuedPermissions?: { permissionMode: string; planMode: boolean }) => Promise<void> | void;
    }) => {
      setTimeout(async () => {
        await request.onPreparing?.();
        await request.onAccepted?.({ permissionMode: 'bypassPermissions', planMode: false });
        h.emit({
          type: 'done',
          sessionId: h.session.id,
          data: {},
          turnOrigin: request.origin,
        } as AgentEvent);
      }, 0);
      return { clientId: 'client-acp-recover' };
    });
    const schedulerQueue = {
      isSessionBusy: vi.fn(() => false),
      hasQueuedPrompt: vi.fn(() => false),
      enqueuePrompt,
      removeQueuedPrompt: vi.fn(),
      isPromptTracked: vi.fn(() => true),
    } as never;
    const { runner, maker, notifier } = createRunnerHarness(h.session, {
      acquirePendingAgentSwitch,
      admitPluginEngine,
      applyPiModelSelectionUnderLock: vi.fn(async () => ({ status: 'applied' as const })),
      recoverBoundModelGroup,
      schedulerQueue,
    });
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => ({
      id: h.session.id,
      agentKind: String(mocks.row?.agentKind ?? 'acp'),
      workDir: '/work',
      model: String(mocks.row?.model ?? 'acp-model'),
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    } as never));

    const manualSchedule = baseSchedule({ recurring: false, manual: true, modelGroup: 'group-recover' });
    await expect(
      runner.fire(manualSchedule, createFireContext({ runId: 'run-acp-recover-busy' })),
    ).resolves.toMatchObject({ sessionId: h.session.id });

    expect(recoverBoundModelGroup).toHaveBeenCalledExactlyOnceWith(
      h.session.id,
      'group-recover',
      expect.any(AbortSignal),
    );
    expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
    expect(lockHeld).toBe(false);
    expect(enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'success' }),
    );
    expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      id: h.session.id,
      model: 'deepseek-v4.1-flash',
      providerId: 'opencode-go',
    }));
  });
});
