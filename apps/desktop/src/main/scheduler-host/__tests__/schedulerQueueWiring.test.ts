import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MakerScheduleRunnerDeps } from '../runner.desktop';
import type { StartSchedulerDeps } from '../index.desktop';
import type { FireContext, Schedule, SchedulerOptions } from '@cindy/maker-scheduler';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { ScriptStateStore } from '../script-state-store.js';
import type { ResidentSupervisorDeps } from '../resident-supervisor.js';

vi.mock('../pre-run-hook-windows.desktop.js', () => ({}));

const mocks = vi.hoisted(() => ({
  pendingInput: vi.fn<(sessionId: string) => boolean>(),
  restore: vi.fn<(sessionId: string) => Promise<boolean>>(),
  quotaWait: vi.fn<(scheduleId: string) => Promise<string | null>>(),
  lastUserActionAt: vi.fn<(sessionId: string) => number | null>(),
  runnerDeps: null as MakerScheduleRunnerDeps | null,
  ownerId: 'account-a',
  profile: 'fixture-profile',
  scriptStateStoreFactory: null as (() => ScriptStateStore) | null,
  schedulerOptions: null as SchedulerOptions | null,
  runnerFire: vi.fn(),
  notifierNotify: vi.fn(),
  accountRun: vi.fn(),
  accountRead: vi.fn(async () => ({ selected: false, isPrimary: false })),
  admitTarget: vi.fn(),
  admitGeneration: null as ResidentSupervisorDeps['admitGeneration'] | null,
  captureGuard: vi.fn<() => () => void>(),
  storageGet: vi.fn(),
  storageUpdate: vi.fn(),
  hasSuccessfulRunSince: vi.fn(),
  isRunSilenced: vi.fn<(runId: string) => boolean>(() => false),
  dbQueryOne: vi.fn(),
  dbOwner: {} as object,
  patchSessionMetaInDb: vi.fn(),
  isWorktreeDirty: vi.fn(async () => false),
}));

vi.mock('../../device-link/pluginAutomationHost.desktop.js', () => ({
  pluginAutomationAccount: () => ({ run: mocks.accountRun, read: mocks.accountRead }),
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));
vi.mock('@cindy/maker-scheduler', () => ({ SCHEDULER_SUSPEND_GAP_MS: 30_000, Scheduler: class {
  constructor(options: SchedulerOptions) { mocks.schedulerOptions = options; }
  async start() {}
  async stop() {}
  isRunSilenced(runId: string) { return mocks.isRunSilenced(runId); }
  hasInflightRunForSession() { return false; }
} }));
vi.mock('../../localDb/dialogueWorkspace', () => ({ dialogueWorkspaceRoots: () => [] }));
vi.mock('../../localDb/schema.js', () => ({ sessions: {} }));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({ queryOne: mocks.dbQueryOne }),
  getCurrentDbClientSnapshot: () => mocks.dbOwner,
  getCurrentDbClientUserId: () => mocks.ownerId,
}));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => mocks.profile }));
vi.mock('../../localDb/ipc/sessions', () => ({
  patchSessionMetaInDb: mocks.patchSessionMetaInDb,
  touchUserSendInDb: vi.fn(),
}));
vi.mock('../../localDb/sessionRouteLock', () => ({
  withSessionRouteLock: async (_id: string, fn: () => unknown) => fn(),
}));
vi.mock('../../localDb/agentInputQueueSnapshots', () => ({
  awaitAgentInputQueueSnapshotPersistence: vi.fn(async () => undefined),
}));
vi.mock('../../worktree/dirty.js', () => ({
  isWorktreeDirty: mocks.isWorktreeDirty,
}));
vi.mock('../../maker-ipc/scheduledModelSelection', () => ({ assertScheduledHarnessSupported: vi.fn() }));
vi.mock('../../maker-host/bot-model-chain-settings-store.js', () => ({ readEffectiveBotModelChain: vi.fn() }));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveDefaultScheduleRoute: vi.fn(), resolveRouteCopyCapabilities: vi.fn(),
  resolveScheduledModelSelectionLive: vi.fn(), verdictForModelRoute: vi.fn(),
}));
vi.mock('../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: () => false }));
vi.mock('../../maker-ipc/scheduledSessionBootstrap.js', () => ({ captureScheduledOwnerGuard: mocks.captureGuard }));
vi.mock('../../maker-ipc/register.js', () => ({
  bootstrapScheduledSession: vi.fn(),
  resolveScheduledBillingFallback: vi.fn(async () => null),
  ensureSchedulerQueueRestored: mocks.restore,
  hasPendingSchedulerTargetInput: mocks.pendingInput,
  findSchedulerUsageLimitWait: mocks.quotaWait,
  getSessionLastUserActionAt: mocks.lastUserActionAt,
  getSchedulerTargetLiveSession: vi.fn(),
  applyPiImModelSelectionUnderLock: vi.fn(),
  applyScheduledModelSelectionUnderLock: vi.fn(),
  acquirePendingAgentSwitchForDirectSend: vi.fn(),
  readSessionPermanentModelGroupSelection: vi.fn(async () => null),
  recoverScheduledBoundModelGroup: vi.fn(async () => false),
  prepareScheduledModelPreferencesUnderLock: vi.fn(), recordDispatchedModel: vi.fn(),
  broadcastSessionCreated: vi.fn(), cancelSchedulerAutoResume: vi.fn(),
  enqueueSchedulerPrompt: vi.fn(), hasQueuedSchedulerPrompt: vi.fn(),
  isSchedulerAutoResumePending: vi.fn(), isSchedulerSharedReconnectPending: vi.fn(), isSchedulerPromptTracked: vi.fn(), releaseQueuedSchedulerPrompt: vi.fn(),
  isSchedulerTargetSessionBusy: vi.fn(), onSchedulerAutoResumeFailed: vi.fn(),
  removeQueuedSchedulerPrompt: vi.fn(),
}));
vi.mock('../storage.desktop', () => ({ DrizzleScheduleStorage: class {
  async deleteOrphanRuns() { return 0; }
  get = mocks.storageGet;
  update = mocks.storageUpdate;
  hasSuccessfulRunSince = mocks.hasSuccessfulRunSince;
} }));
vi.mock('../project-automation-loader', () => ({ ProjectAutomationLoader: class {
  async reconcileAll() {}
} }));
vi.mock('../runner.desktop', () => ({ MakerScheduleRunner: class {
  constructor(deps: MakerScheduleRunnerDeps) { mocks.runnerDeps = deps; }
  fire = mocks.runnerFire;
  attachScheduler() {}
} }));
vi.mock('../../localDb/ipc/messages.js', () => ({ listMessagesForAgentHandoff: vi.fn() }));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({ drainPersistQueue: vi.fn() }));
vi.mock('../script-runner.desktop', () => ({ ScriptScheduleRunner: class {
  attachScheduler() {}
  admitResidentExecutor = mocks.admitTarget;
} }));
vi.mock('../resident-supervisor.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../resident-supervisor.js')>();
  return { ...actual, ResidentSupervisor: class extends actual.ResidentSupervisor {
    constructor(deps: ResidentSupervisorDeps) {
      super(deps);
      mocks.admitGeneration = deps.admitGeneration;
    }
  } };
});
vi.mock('../ownTeammateProject.js', () => ({ ownTeammateProjectState: async () => null, ownTeammateProjectPrimaryModel: vi.fn() }));
vi.mock('../script-capability-broker.desktop', () => ({ SchedulerScriptCapabilityBroker: class {
  constructor(deps: { scriptStateStoreFactory: () => ScriptStateStore }) {
    mocks.scriptStateStoreFactory = deps.scriptStateStoreFactory;
  }
} }));
vi.mock('../notifier.desktop', () => ({ DesktopNotifier: class { notify = mocks.notifierNotify; } }));
vi.mock('../../im/feishu/notificationOrigin', () => ({ sendFeishuSessionNotification: vi.fn() }));
vi.mock('../../wecomGroupNotification', () => ({ wecomGroupNotificationService: {} }));
vi.mock('../../model-groups/sessionStart.desktop.js', () => ({
  modelGroupSessionStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false },
  resolveDesktopBoundScheduleModelGroup: vi.fn(async () => ({ kind: 'missing' as const })),
  commitDesktopBoundScheduleModelGroupDecision: vi.fn(),
  findDesktopModelGroupLocationName: vi.fn(() => null),
}));

import { resetScheduler, startScheduler } from '../index.desktop';

afterEach(async () => {
  await resetScheduler();
  mocks.restore.mockReset();
  mocks.pendingInput.mockReset();
  mocks.quotaWait.mockReset();
  mocks.lastUserActionAt.mockReset();
  mocks.runnerDeps = null;
  mocks.ownerId = 'account-a';
  mocks.profile = 'fixture-profile';
  mocks.scriptStateStoreFactory = null;
  mocks.schedulerOptions = null;
  mocks.runnerFire.mockReset();
  mocks.notifierNotify.mockReset();
  mocks.accountRun.mockReset();
  mocks.captureGuard.mockReset();
  mocks.accountRead.mockReset().mockResolvedValue({ selected: false, isPrimary: false });
  mocks.admitTarget.mockReset();
  mocks.admitGeneration = null;
  mocks.storageGet.mockReset();
  mocks.storageUpdate.mockReset();
  mocks.hasSuccessfulRunSince.mockReset();
  mocks.isRunSilenced.mockReset().mockReturnValue(false);
  mocks.dbQueryOne.mockReset();
  mocks.dbOwner = {};
  mocks.patchSessionMetaInDb.mockReset();
  mocks.isWorktreeDirty.mockReset().mockResolvedValue(false);
});

describe('scheduler queue wiring', () => {
  it('wires supervisor generation admission to the captured owner, primary host and script target', async () => {
    mocks.captureGuard.mockReturnValue(() => {});
    mocks.admitTarget.mockResolvedValue({ sessionId: '', skipped: true, resultText: 'target missing' });
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
    });
    expect(mocks.schedulerOptions?.residentDeliveryOwner).toBe('runner');
    const schedule = { id: 'resident', lifecycle: 'resident', primaryHostKey: 'local/example' } as Schedule;
    const signal = new AbortController().signal;
    mocks.accountRead.mockResolvedValue({ selected: true, isPrimary: false });
    await expect(mocks.admitGeneration!(schedule, signal)).resolves.toMatchObject({ skipped: true });
    expect(mocks.admitTarget).not.toHaveBeenCalled();
    mocks.accountRead.mockResolvedValue({ selected: true, isPrimary: true });
    await expect(mocks.admitGeneration!(schedule, signal)).resolves.toMatchObject({ resultText: 'target missing' });
    expect(mocks.admitTarget).toHaveBeenCalledWith(schedule, { signal });
    mocks.ownerId = 'account-b';
    await expect(mocks.admitGeneration!(schedule, signal)).rejects.toThrow('owner changed');
    expect(mocks.admitTarget).toHaveBeenCalledTimes(1);
  });
  it('uses the Host resident state directory for the captured database owner and isolates accounts', async () => {
    mocks.profile = mkdtempSync(join(tmpdir(), 'script-state-wiring-'));
    const deps = {
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
    };
    try {
      await startScheduler(deps);
      const firstFactory = mocks.scriptStateStoreFactory!;
      const hostState = new ScriptStateStore(ownerScopedPath(mocks.profile, 'account-a', 'automation-state'));
      hostState.set('same-schedule', 'cursor', 42);
      mocks.ownerId = 'account-b';
      expect(firstFactory().read('same-schedule')).toEqual({ cursor: 42 });
      await resetScheduler();
      await startScheduler(deps);
      const secondStore = mocks.scriptStateStoreFactory!();
      expect(secondStore.read('same-schedule')).toEqual({});
      secondStore.set('same-schedule', 'cursor', 99);
      expect(hostState.read('same-schedule')).toEqual({ cursor: 42 });
      expect(new ScriptStateStore(ownerScopedPath(mocks.profile, 'account-b', 'automation-state')).read('same-schedule')).toEqual({ cursor: 99 });
    } finally {
      await resetScheduler();
      rmSync(mocks.profile, { recursive: true, force: true });
    }
  });
  it.each(['any', 'review', 'merged', 'ci'] as const)('only explains the non-any timed GitHub PR script skip (%s)', async (change) => {
    const refreshSchedulePr = vi.fn(async () => null);
    const readPrMergedAt = vi.fn(async () => null);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, refreshSchedulePr, readPrMergedAt,
    });
    const schedule = { id: 'pr', recurring: true, prTrigger: { url: 'https://github.com/example/project/pull/1', change },
      preRunHook: { command: 'check' } };
    const ctx = { runId: 'poll', firedAt: 0, signal: new AbortController().signal };
    const runner = mocks.schedulerOptions!.runner;
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });
    const result = await runner.fire(schedule as never, { ...ctx, timed: true });
    if (change === 'any') {
      expect(result).toEqual({ sessionId: 'task' });
      expect(refreshSchedulePr).not.toHaveBeenCalled();
      expect(mocks.runnerFire).toHaveBeenCalledTimes(1);
    } else {
      expect(result).toMatchObject({ skipped: true, resultText: expect.stringMatching(/^\[PR_HOOK_STATUS_ONLY\] .*any/) });
      expect(mocks.runnerFire).not.toHaveBeenCalled();
      expect(mocks.notifierNotify).not.toHaveBeenCalled();
    }
    const noHook = await runner.fire({ ...schedule, preRunHook: undefined } as never, { ...ctx, timed: true });
    expect(noHook).toEqual({ sessionId: '', skipped: true, preRunCheckSucceeded: true });
    expect(await runner.fire(schedule as never, { ...ctx, trigger: { kind: 'watch', source: 'pr-status', detail: schedule.prTrigger.url } })).toEqual({ sessionId: 'task' });
  });
  it.each(['any', 'review'] as const)('samples GitLab status without attesting hook recovery (%s)', async (change) => {
    const refreshSchedulePr = vi.fn(async () => null);
    const readPrMergedAt = vi.fn(async () => null);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, refreshSchedulePr, readPrMergedAt,
    });
    const schedule = { id: 'mr', recurring: true, prTrigger: { url: 'https://git.example.test/group/project/-/merge_requests/3', change },
      preRunHook: { command: 'check' } };
    const onPreRunHookCompleted = vi.fn(async () => {});
    const ctx = { runId: 'poll', firedAt: 0, signal: new AbortController().signal, onPreRunHookCompleted };
    const runner = mocks.schedulerOptions!.runner;
    expect(await runner.fire(schedule as never, { ...ctx, timed: true }))
      .toEqual({ sessionId: '', skipped: true, preRunCheckSucceeded: true });
    expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      checkSource: 'pr-status', checkSucceeded: true,
    }));
    expect(refreshSchedulePr).toHaveBeenCalledExactlyOnceWith(schedule.prTrigger.url, schedule);
    expect(readPrMergedAt).not.toHaveBeenCalled();
    expect(mocks.runnerFire).not.toHaveBeenCalled();
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });
    await runner.fire(schedule as never, { ...ctx, runId: 'change', trigger: { kind: 'watch', source: 'pr-status', detail: schedule.prTrigger.url } });
    expect(mocks.runnerFire).toHaveBeenCalledTimes(1);
  });

  it('records PR reconciliation failure and healthy skip recovery while scoping status-only skips to the PR lookup', async () => {
    const refreshSchedulePr = vi.fn<() => Promise<number | null>>()
      .mockRejectedValueOnce(new Error('gh auth expired'))
      .mockResolvedValue(null);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, refreshSchedulePr,
    });
    const onPreRunHookCompleted = vi.fn(async () => {});
    const ctx = { runId: 'poll', firedAt: 0, signal: new AbortController().signal, timed: true, onPreRunHookCompleted };
    const runner = mocks.schedulerOptions!.runner;
    const schedule = { id: 'pr', recurring: true, prTrigger: { url: 'https://github.com/example/project/pull/1', change: 'review' } };

    await expect(runner.fire(schedule as never, ctx)).rejects.toThrow('gh auth expired');
    expect(onPreRunHookCompleted).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      decision: 'block',
      stderr: '',
      error: 'gh auth expired',
    }));

    const recovered = await runner.fire(schedule as never, ctx);
    expect(recovered).toEqual({ sessionId: '', skipped: true, preRunCheckSucceeded: true });
    expect(onPreRunHookCompleted).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'skipped',
      decision: 'skip',
      checkSucceeded: true,
    }));

    onPreRunHookCompleted.mockClear();
    const statusOnly = await runner.fire({ ...schedule, preRunHook: { command: 'check' } } as never, ctx);
    expect(statusOnly).toMatchObject({ skipped: true, resultText: expect.stringMatching(/^\[PR_HOOK_STATUS_ONLY\]/) });
    expect(statusOnly).toHaveProperty('preRunCheckSucceeded', true);
    expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      checkSource: 'pr-status', checkSucceeded: true,
    }));
  });
  it('records distinct results for PR and plugin checks on the same schedule', async () => {
    const refreshSchedulePr = vi.fn<() => Promise<number | null>>()
      .mockRejectedValueOnce(new Error('gh auth expired'))
      .mockResolvedValue(null);
    const screenControlPoint = vi.fn(async () => ({
      action: 'skip', ghostId: 'gate', ghostName: 'Gate', reason: 'off hours', failure: false,
    } as const));
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, refreshSchedulePr, screenControlPoint,
    });
    const onPreRunHookCompleted = vi.fn<NonNullable<FireContext['onPreRunHookCompleted']>>();
    const ctx = { runId: 'manual', firedAt: 0, signal: new AbortController().signal, onPreRunHookCompleted };
    const runner = mocks.schedulerOptions!.runner;
    const schedule: Pick<Schedule, 'id' | 'recurring' | 'prTrigger' | 'preRunPlugin'> = {
      id: 'pr', recurring: true,
      prTrigger: { url: 'https://github.com/example/project/pull/1', change: 'review' },
      preRunPlugin: { pluginId: 'gate', onFailure: 'block' },
    };

    await expect(runner.fire(schedule as Schedule, { ...ctx, runId: 'failed-poll', timed: true }))
      .rejects.toThrow('gh auth expired');
    expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'failed', decision: 'block', checkSource: 'pr-status', error: 'gh auth expired',
    }));
    expect(screenControlPoint).not.toHaveBeenCalled();
    onPreRunHookCompleted.mockClear();

    expect(await runner.fire(schedule as Schedule, ctx)).toEqual({
      sessionId: '', skipped: true, resultText: 'Stopped by plugin "Gate": off hours', preRunCheckSucceeded: true,
    });
    expect(refreshSchedulePr).toHaveBeenCalledTimes(1);
    expect(screenControlPoint).toHaveBeenCalledTimes(1);
    expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'skipped', decision: 'skip', checkSource: 'plugin', checkSucceeded: true,
    }));
    onPreRunHookCompleted.mockClear();

    expect(await runner.fire(schedule as Schedule, { ...ctx, runId: 'healthy-poll', timed: true }))
      .toEqual({ sessionId: '', skipped: true, preRunCheckSucceeded: true });
    expect(refreshSchedulePr).toHaveBeenCalledTimes(2);
    expect(screenControlPoint).toHaveBeenCalledTimes(1);
    expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      checkSource: 'pr-status', checkSucceeded: true,
    }));
    expect(mocks.runnerFire).not.toHaveBeenCalled();
  });
  it.each([
    { case: 'a round completed since the merge', minutesAgo: 10, succeeded: true, ends: true },
    { case: 'the grace period passed without one', minutesAgo: 121, succeeded: false, ends: true },
    { case: 'still within the grace period', minutesAgo: 10, succeeded: false, ends: false },
  ])('ends a timed PR follow-up after merge when $case', async ({ minutesAgo, succeeded, ends }) => {
    const url = 'https://github.com/owner/repo/pull/7';
    const readPrMergedAt = vi.fn(async () => Date.now() - minutesAgo * 60_000);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, readPrMergedAt,
    });
    const schedule = { id: 'follow', status: 'active', recurring: true, createdAt: 0,
      prTrigger: { url, change: 'any' }, preRunHook: { command: 'gate' } };
    mocks.hasSuccessfulRunSince.mockResolvedValue(succeeded);
    mocks.storageGet.mockResolvedValue(schedule);
    mocks.storageUpdate.mockImplementation(async (_id, patch) => ({ ...schedule, ...patch }));
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });

    const result = await mocks.schedulerOptions!.runner.fire(schedule as never,
      { runId: 'tick', firedAt: 0, signal: new AbortController().signal, timed: true });

    expect(readPrMergedAt).toHaveBeenCalledExactlyOnceWith(url);
    if (ends) {
      expect(result).toMatchObject({ skipped: true, resultText: expect.stringContaining(url), preRunCheckSucceeded: true });
      expect(mocks.storageUpdate).toHaveBeenCalledExactlyOnceWith('follow', { expireAt: expect.any(Number) }, schedule, 'pr-follow-expiry');
      expect(mocks.runnerFire).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ sessionId: 'task' });
      expect(mocks.storageUpdate).not.toHaveBeenCalled();
    }
  });
  it('keeps the merge-end reason rather than the timed check explanation for a review trigger', async () => {
    const schedule = { id: 'follow', status: 'active', recurring: true, createdAt: 0,
      prTrigger: { url: 'https://github.com/owner/repo/pull/7', change: 'review' }, preRunHook: { command: 'gate' } };
    mocks.storageGet.mockResolvedValue(schedule);
    mocks.storageUpdate.mockImplementation(async (_id, patch) => ({ ...schedule, ...patch }));
    mocks.hasSuccessfulRunSince.mockResolvedValue(true);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
      refreshSchedulePr: async () => Date.now() - 60_000,
    });
    expect(await mocks.schedulerOptions!.runner.fire(schedule as never,
      { runId: 'tick', firedAt: 0, signal: new AbortController().signal, timed: true }))
      .toEqual({ skipped: true, sessionId: '', resultText: 'PR merged; follow-up ended: ' + schedule.prTrigger.url, preRunCheckSucceeded: true });
    expect(mocks.runnerFire).not.toHaveBeenCalled();
  });

  it('wires resolveBoundModelGroup and commitBoundModelGroupDecision into MakerScheduleRunner', async () => {
    const sessionStartMod = await import('../../model-groups/sessionStart.desktop.js');
    const registerMod = await import('../../maker-ipc/register.js');
    vi.mocked(registerMod.readSessionPermanentModelGroupSelection).mockResolvedValueOnce({ type: 'route', id: 'expert' });
    vi.mocked(sessionStartMod.resolveDesktopBoundScheduleModelGroup).mockImplementationOnce(async (request, readPermanentBinding) => {
      const binding = await readPermanentBinding(request.sessionId, {
        source: request.target.source,
        agentKind: request.target.agentKind,
        providerId: request.target.providerId,
        model: request.target.model,
        agentDeviceId: request.target.agentDeviceId ?? null,
      });
      expect(binding).toEqual({ type: 'route', id: 'expert' });
      return {
        kind: 'route',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-worker', agentDeviceId: null },
        decisionId: 'dec-wired',
      };
    });

    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
    });

    const result = await mocks.runnerDeps?.resolveBoundModelGroup?.({
      sessionId: 'sess-wired',
      groupId: 'worker',
      target: { source: 'user', agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5' },
      localOnly: false,
    });
    expect(result).toEqual({
      kind: 'route',
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-worker', agentDeviceId: null },
      decisionId: 'dec-wired',
    });

    mocks.runnerDeps?.commitBoundModelGroupDecision?.('dec-wired');
    expect(sessionStartMod.commitDesktopBoundScheduleModelGroupDecision).toHaveBeenCalledExactlyOnceWith('dec-wired');
  });
  it('keeps a follow-up active when its PR changes during the merge lookup', async () => {
    const schedule = { id: 'follow', status: 'active', recurring: true, createdAt: 0,
      prTrigger: { url: 'https://github.com/owner/repo/pull/7', change: 'any' },
      preRunHook: { command: 'gate' } };
    mocks.storageGet.mockResolvedValue(schedule);
    const readPrMergedAt = vi.fn(async () => {
      mocks.storageGet.mockResolvedValue({
        ...schedule, prTrigger: { ...schedule.prTrigger, url: 'https://github.com/owner/repo/pull/8' },
      });
      return Date.now() - 3 * 60 * 60_000;
    });
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, readPrMergedAt,
    });
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });

    await expect(mocks.schedulerOptions!.runner.fire(schedule as never,
      { runId: 'tick', firedAt: 0, signal: new AbortController().signal, timed: true }))
      .resolves.toEqual({ sessionId: 'task' });
    expect(mocks.storageUpdate).not.toHaveBeenCalled();
  });

  it('ends an already-merged PR follow-up on pr-status watch using cache-only merge lookup without network calls', async () => {
    const url = 'https://github.com/owner/repo/pull/550';
    const readPrMergedAt = vi.fn(async () => Date.now() - 10 * 60_000);
    const readCachedPrMergedAt = vi.fn(async () => Date.now() - 10 * 60_000);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, readPrMergedAt, readCachedPrMergedAt,
    });
    const schedule = { id: 'follow-550', status: 'active', recurring: true, createdAt: 0,
      prTrigger: { url, change: 'any' }, preRunHook: { command: 'gate' } };
    mocks.hasSuccessfulRunSince.mockResolvedValue(true);
    mocks.storageGet.mockResolvedValue(schedule);
    mocks.storageUpdate.mockImplementation(async (_id, patch) => ({ ...schedule, ...patch }));
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });

    const result = await mocks.schedulerOptions!.runner.fire(schedule as never, {
      runId: 'watch-1',
      firedAt: 0,
      signal: new AbortController().signal,
      trigger: { kind: 'watch', source: 'pr-status', detail: url },
    });

    expect(readCachedPrMergedAt).toHaveBeenCalledExactlyOnceWith(url);
    expect(readPrMergedAt).not.toHaveBeenCalled();
    expect(result).toMatchObject({ skipped: true, resultText: expect.stringContaining(url), preRunCheckSucceeded: true });
    expect(mocks.storageUpdate).toHaveBeenCalledExactlyOnceWith(
      'follow-550',
      { expireAt: expect.any(Number) },
      schedule,
      'pr-follow-expiry',
    );
    expect(mocks.runnerFire).not.toHaveBeenCalled();
  });

  it('checks the primary account before any pre-run plugin or model on a follower', async () => {
    const screenControlPoint = vi.fn();
    mocks.accountRun.mockResolvedValue({ granted: false });
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, screenControlPoint,
    });
    const result = await mocks.schedulerOptions!.runner.fire({
      id: 'contacts-tidy', primaryHostKey: 'public/cindy-contacts', preRunPlugin: { pluginId: 'plugin' },
    } as never, { runId: 'test', firedAt: 0, signal: new AbortController().signal });
    expect(result.skipped).toBe(true);
    expect(mocks.accountRun).toHaveBeenCalledTimes(1);
    expect(screenControlPoint).not.toHaveBeenCalled();
    expect(mocks.runnerFire).not.toHaveBeenCalled();
  });
  it.each([true, false])('checks the captured owner after its plugin check (changed=%s)', async (changed) => {
    let owner = 'a';
    mocks.captureGuard.mockImplementation(() => {
      const captured = owner;
      return () => { if (captured !== owner) throw new Error('owner changed'); };
    });
    let release!: (result: { action: 'allow'; ghostName: string }) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<{ action: 'allow'; ghostName: string }>(resolve => { release = resolve; });
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
      screenControlPoint: async () => { entered(); return gate; },
    });
    const assertFireContext = mocks.schedulerOptions!.captureFireContext!();
    const fire = mocks.schedulerOptions!.runner.fire({
      id: 'schedule', name: 'schedule', prompt: 'work', preRunPlugin: { pluginId: 'plugin' },
    } as never, { runId: 'run', firedAt: 0, signal: new AbortController().signal, assertFireContext });
    await started;
    if (changed) owner = 'b';
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });
    release({ action: 'allow', ghostName: 'plugin' });
    if (changed) {
      await expect(fire).rejects.toThrow('owner changed');
      expect(mocks.runnerFire).not.toHaveBeenCalled();
    } else {
      await expect(fire).resolves.toEqual({ sessionId: 'task' });
      expect(mocks.runnerFire).toHaveBeenCalledOnce();
    }
  });

  it.each([true, false])('passes queue restoration and its %s result through the desktop startup', async (restored) => {
    mocks.restore.mockResolvedValue(restored);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'],
      getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
    });

    mocks.pendingInput.mockReturnValue(restored);
    expect(mocks.runnerDeps?.schedulerQueue?.hasPendingInput?.('restored-session')).toBe(restored);
    expect(mocks.pendingInput).toHaveBeenCalledExactlyOnceWith('restored-session');
    const restore = mocks.runnerDeps?.schedulerQueue?.ensureQueueRestored;
    expect(restore).toBe(mocks.restore);
    await expect(restore!('restored-session')).resolves.toBe(restored);
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith('restored-session');
    mocks.quotaWait.mockResolvedValue('old-quota-session');
    await expect(mocks.runnerDeps?.findUsageLimitWait?.('schedule')).resolves.toBe('old-quota-session');
    expect(mocks.quotaWait).toHaveBeenCalledExactlyOnceWith('schedule');
    const actionAt = restored ? 1_000_000 : null;
    mocks.lastUserActionAt.mockReturnValue(actionAt);
    expect(mocks.runnerDeps?.schedulerQueue?.getLastUserActionAt?.('restored-session'))
      .toBe(actionAt);
    expect(mocks.lastUserActionAt).toHaveBeenCalledExactlyOnceWith('restored-session');
  });

  it('wires applyQueuedModelSelection through applyScheduledModelSelectionUnderLock', async () => {
    const registerMod = await import('../../maker-ipc/register.js');
    const selection = {
      agentKind: 'codex' as const,
      model: 'gpt-6.3-astra',
      providerId: 'openai-0b90b56c',
      effort: 'max' as const,
      fastMode: false,
    };
    vi.mocked(registerMod.applyScheduledModelSelectionUnderLock).mockResolvedValueOnce(selection);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'],
      getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
    });

    const controller = new AbortController();
    const assertCurrent = vi.fn();
    await expect(
      mocks.runnerDeps?.applyQueuedModelSelection?.('sess-queued', selection, controller.signal, assertCurrent),
    ).resolves.toEqual(selection);
    expect(registerMod.applyScheduledModelSelectionUnderLock).toHaveBeenCalledExactlyOnceWith(
      'sess-queued',
      selection,
      controller.signal,
      assertCurrent,
    );
  });

  it('keeps per-round quiet scheduled tasks open while an active bound schedule exists, archives once paused or absent, and still re-archives restored bound targets', async () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          updated_at INTEGER,
          last_activity_at INTEGER,
          user_send_at INTEGER,
          created_at INTEGER,
          pinned_at INTEGER,
          snoozed_until INTEGER,
          snoozed_at INTEGER,
          hidden_at INTEGER,
          source TEXT,
          working_dir TEXT,
          worktree_path TEXT,
          remote_host_id TEXT,
          agent_device_id TEXT,
          orca_role TEXT,
          orca_remote_lead TEXT,
          active_turn_started_at INTEGER,
          last_turn_ended_at INTEGER,
          im_channel TEXT
        );
        CREATE TABLE schedules (
          id TEXT PRIMARY KEY,
          target_session_id TEXT,
          status TEXT NOT NULL,
          pr_trigger TEXT
        );
        CREATE TABLE session_goals (session_id TEXT, status TEXT);
        CREATE TABLE shared_task_events (
          shared_task_id TEXT, session_id TEXT, revision INTEGER,
          kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER
        );
        CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
        CREATE TABLE im_bindings (target_session_id TEXT);
        CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
        CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT, completed_at INTEGER);
        CREATE TABLE orca_workers (team_id TEXT, session_id TEXT, created_at INTEGER);
        INSERT INTO sessions (id, status, created_at, source, worktree_path) VALUES
          ('per-round-pr', 'active', 500, 'scheduler', '/repo/.cindy-worktrees/w-pr'),
          ('per-round-plain', 'active', 500, 'scheduler', '/repo/.cindy-worktrees/w-plain'),
          ('bound-restored', 'active', 500, 'desktop', '/repo/.cindy-worktrees/w-bound'),
          ('bound-pr-restored', 'active', 500, 'desktop', '/repo/.cindy-worktrees/w-bound-pr');
        INSERT INTO schedules VALUES
          ('sched-pr-follow', 'per-round-pr', 'active', '{"url":"https://github.com/makecindy/cindy/pull/1","change":"any"}'),
          ('sched-bound', 'bound-restored', 'active', NULL),
          ('sched-bound-pr', 'bound-pr-restored', 'active', '{"url":"https://github.com/makecindy/cindy/pull/28604","change":"any"}');
      `);
      mocks.dbQueryOne.mockImplementation(async (sql: string, params: unknown[]) => db.prepare(sql).get(...params) ?? null);
      mocks.patchSessionMetaInDb.mockImplementation(async (_id: string, _patch: unknown, options?: { beforeWrite?: () => void }) => {
        options?.beforeWrite?.();
      });
      mocks.isRunSilenced.mockReturnValue(true);

      await startScheduler({
        maker: {} as StartSchedulerDeps['maker'],
        getDb: vi.fn(), getMainWindow: () => null,
        feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {},
      });
      const runner = mocks.schedulerOptions!.runner;
      const baseCtx = { runId: 'run-quiet', firedAt: 1000, signal: new AbortController().signal };

      mocks.runnerFire.mockResolvedValueOnce({ sessionId: 'per-round-pr' });
      await runner.fire({ id: 'sched-per-round' } as Schedule, baseCtx);
      expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();

      db.prepare("UPDATE schedules SET status = 'paused' WHERE id = 'sched-pr-follow'").run();
      mocks.runnerFire.mockResolvedValueOnce({ sessionId: 'per-round-pr' });
      await runner.fire({ id: 'sched-per-round' } as Schedule, { ...baseCtx, runId: 'run-quiet-2' });
      expect(mocks.patchSessionMetaInDb).toHaveBeenCalledExactlyOnceWith(
        'per-round-pr',
        { status: 'archived' },
        expect.objectContaining({ routeLockHeld: true, archivedAt: null }),
      );

      mocks.patchSessionMetaInDb.mockClear();
      mocks.runnerFire.mockResolvedValueOnce({ sessionId: 'per-round-plain' });
      await runner.fire({ id: 'sched-per-round-plain' } as Schedule, { ...baseCtx, runId: 'run-quiet-3' });
      expect(mocks.patchSessionMetaInDb).toHaveBeenCalledExactlyOnceWith(
        'per-round-plain',
        { status: 'archived' },
        expect.objectContaining({ routeLockHeld: true, archivedAt: null }),
      );

      mocks.patchSessionMetaInDb.mockClear();
      mocks.runnerFire.mockImplementationOnce(async (_schedule: Schedule, ctx: FireContext) => {
        ctx.onTargetRestoredFromArchive?.('bound-restored', 500);
        return { sessionId: 'bound-restored' };
      });
      await runner.fire({ id: 'sched-bound', targetSessionId: 'bound-restored' } as Schedule, { ...baseCtx, runId: 'run-bound' });
      expect(mocks.patchSessionMetaInDb).toHaveBeenCalledExactlyOnceWith(
        'bound-restored',
        { status: 'archived' },
        expect.objectContaining({ routeLockHeld: true, archivedAt: 500 }),
      );

      mocks.patchSessionMetaInDb.mockClear();
      mocks.runnerFire.mockImplementationOnce(async (_schedule: Schedule, ctx: FireContext) => {
        ctx.onTargetRestoredFromArchive?.('bound-pr-restored', 420);
        return { sessionId: 'bound-pr-restored' };
      });
      await runner.fire({ id: 'sched-bound-pr', targetSessionId: 'bound-pr-restored' } as Schedule, { ...baseCtx, runId: 'run-bound-pr' });
      expect(mocks.patchSessionMetaInDb).toHaveBeenCalledExactlyOnceWith(
        'bound-pr-restored',
        { status: 'archived' },
        expect.objectContaining({ routeLockHeld: true, archivedAt: 420 }),
      );
    } finally {
      db.close();
    }
  });
});
