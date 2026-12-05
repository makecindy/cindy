import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MakerScheduleRunnerDeps } from '../runner.desktop';
import type { StartSchedulerDeps } from '../index.desktop';
import type { SchedulerOptions } from '@cindy/maker-scheduler';

const mocks = vi.hoisted(() => ({
  pendingInput: vi.fn<(sessionId: string) => boolean>(),
  restore: vi.fn<(sessionId: string) => Promise<boolean>>(),
  quotaWait: vi.fn<(scheduleId: string) => Promise<string | null>>(),
  lastUserActionAt: vi.fn<(sessionId: string) => number | null>(),
  runnerDeps: null as MakerScheduleRunnerDeps | null,
  schedulerOptions: null as SchedulerOptions | null,
  runnerFire: vi.fn(),
  accountRun: vi.fn(),
  captureGuard: vi.fn<() => () => void>(),
  storageGet: vi.fn(),
  storageUpdate: vi.fn(),
  hasSuccessfulRunSince: vi.fn(),
}));

// 保留真正的 startScheduler 装配，只隔离 Electron、持久化和后台服务。
vi.mock('../../device-link/pluginAutomationHost.desktop.js', () => ({
  pluginAutomationAccount: () => ({ run: mocks.accountRun }),
}));
vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('@cindy/maker-scheduler', () => ({ SCHEDULER_SUSPEND_GAP_MS: 30_000, Scheduler: class {
  constructor(options: SchedulerOptions) { mocks.schedulerOptions = options; }
  async start() {}
  async stop() {}
  // A quiet round re-archives its task (quietRunArchive); these runs are never silenced.
  isRunSilenced() { return false; }
} }));
vi.mock('../../localDb/dialogueWorkspace', () => ({ dialogueWorkspaceRoots: () => [] }));
vi.mock('../../localDb/schema.js', () => ({ sessions: {} }));
vi.mock('../../localDb/client/current', () => ({ getDbClient: vi.fn() }));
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
  applyPiImModelSelectionUnderLock: vi.fn(), acquirePendingAgentSwitchForDirectSend: vi.fn(),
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
vi.mock('../script-runner.desktop', () => ({ ScriptScheduleRunner: class { attachScheduler() {} } }));
vi.mock('../script-capability-broker.desktop', () => ({ SchedulerScriptCapabilityBroker: class {} }));
vi.mock('../notifier.desktop', () => ({ DesktopNotifier: class {} }));
vi.mock('../../im/feishu/notificationOrigin', () => ({ sendFeishuSessionNotification: vi.fn() }));
vi.mock('../../wecomGroupNotification', () => ({ wecomGroupNotificationService: {} }));
// 模型组选路的装配静态导入了本机解析器(会读 Electron 路径)，这里只验排队装配。
vi.mock('../../model-groups/sessionStart.desktop.js', () => ({ modelGroupSessionStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false } }));

import { resetScheduler, startScheduler } from '../index.desktop';

afterEach(async () => {
  await resetScheduler();
  mocks.restore.mockReset();
  mocks.pendingInput.mockReset();
  mocks.quotaWait.mockReset();
  mocks.lastUserActionAt.mockReset();
  mocks.runnerDeps = null;
  mocks.schedulerOptions = null;
  mocks.runnerFire.mockReset();
  mocks.accountRun.mockReset();
  mocks.captureGuard.mockReset();
  mocks.storageGet.mockReset();
  mocks.storageUpdate.mockReset();
  mocks.hasSuccessfulRunSince.mockReset();
});

describe('scheduler queue wiring', () => {
  // #12168, unit: a timer with an MR and a pre-run hook must only read status.
  // The resulting watch event can dispatch the runner after the task page has closed.
  it('samples GitLab status on a timer and dispatches the runner only on the follow-up event', async () => {
    const refreshSchedulePr = vi.fn(async () => null);
    const readPrMergedAt = vi.fn(async () => null);
    await startScheduler({
      maker: {} as StartSchedulerDeps['maker'], getDb: vi.fn(), getMainWindow: () => null,
      feishuIm: {} as StartSchedulerDeps['feishuIm'], logger: {}, refreshSchedulePr, readPrMergedAt,
    });
    const schedule = { id: 'mr', recurring: true, prTrigger: { url: 'https://git.example.test/group/project/-/merge_requests/3', change: 'any' },
      preRunHook: { command: 'check' } };
    const ctx = { runId: 'poll', firedAt: 0, signal: new AbortController().signal };
    const runner = mocks.schedulerOptions!.runner;
    expect((await runner.fire(schedule as never, { ...ctx, timed: true })).skipped).toBe(true);
    expect(refreshSchedulePr).toHaveBeenCalledExactlyOnceWith(schedule.prTrigger.url, schedule);
    expect(readPrMergedAt).not.toHaveBeenCalled();
    expect(mocks.runnerFire).not.toHaveBeenCalled();
    mocks.runnerFire.mockResolvedValue({ sessionId: 'task' });
    await runner.fire(schedule as never, { ...ctx, runId: 'change', trigger: { kind: 'watch', source: 'pr-status', detail: schedule.prTrigger.url } });
    expect(mocks.runnerFire).toHaveBeenCalledTimes(1);
  });
  // A merged PR's follow-up kept firing every 5 minutes because nothing ended it once its own
  // post-merge round was skipped or deferred. It gets that round, then the host ends it.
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
      expect(result).toMatchObject({ skipped: true, resultText: expect.stringContaining(url) });
      expect(mocks.storageUpdate).toHaveBeenCalledExactlyOnceWith('follow', { expireAt: expect.any(Number) }, schedule, 'pr-follow-expiry');
      expect(mocks.runnerFire).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ sessionId: 'task' });
      expect(mocks.storageUpdate).not.toHaveBeenCalled();
    }
  });
  // Unit, PR #14017: a PR edit while reading GitHub must invalidate the old merge result.
  // The ordinary post-merge cases use a static schedule and miss this interleaving.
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

  // 测试价值
  // - 生产入口与可观察结果：startScheduler 装配的 runner.fire 在收到 pr-status watch 触发且缓存确认 PR 已合并并已处理时，
  //   零网络调用直接结案（expireAt 落库、返回 skipped、不调用 promptRunner/preRunHook）。
  // - Bug／规则依据：已合并 PR 此前只在 timed 触发走 endMergedPrFollow，pr-status watch 重试期间仍反复触发 gate。
  // - 现有覆盖缺口：既有 endMergedPrFollow 用例仅传 timed:true，未覆盖 pr-status 路径。
  // - 最小失败输入与 tier：unit，trigger.source='pr-status' + readCachedPrMergedAt 返回已合并时间戳 + hasSuccessfulRunSince=true。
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
    expect(result).toMatchObject({ skipped: true, resultText: expect.stringContaining(url) });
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
    // Production startup must retain schedule-wide quota deduplication, including fresh-session fires.
    mocks.quotaWait.mockResolvedValue('old-quota-session');
    await expect(mocks.runnerDeps?.findUsageLimitWait?.('schedule')).resolves.toBe('old-quota-session');
    expect(mocks.quotaWait).toHaveBeenCalledExactlyOnceWith('schedule');
    // #7104 / unit: runner tests inject this bridge directly; startup must also
    // forward the live recovery clock so old messages still receive courtesy.
    const actionAt = restored ? 1_000_000 : null;
    mocks.lastUserActionAt.mockReturnValue(actionAt);
    expect(mocks.runnerDeps?.schedulerQueue?.getLastUserActionAt?.('restored-session'))
      .toBe(actionAt);
    expect(mocks.lastUserActionAt).toHaveBeenCalledExactlyOnceWith('restored-session');
  });
});
