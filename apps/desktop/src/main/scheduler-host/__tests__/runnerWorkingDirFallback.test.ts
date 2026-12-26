import { describe, expect, it, vi, beforeEach } from 'vitest';

import type {
  AgentEvent,
  Maker,
  Session,
  SessionMeta,
  SessionSendResult,
} from '@cindy/maker-core';
import type {
  FireContext,
  Logger,
  Notifier,
  Schedule,
  Scheduler,
} from '@cindy/maker-scheduler';

const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  ensureDialogueWorkspaceDir: vi.fn(),
  wireSessionToIpc: vi.fn(),
  resolveWorkingDir: vi.fn(),
  backfillSessionMeta: vi.fn(),
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  touchUserSendInDb: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../localDb/dialogueWorkspace', () => ({
  ensureDialogueWorkspaceDir: mocks.ensureDialogueWorkspaceDir,
}));

vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: mocks.wireSessionToIpc,
  isSessionInTurn: () => false,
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
import { createScheduledSessionBootstrap } from '../../maker-ipc/scheduledSessionBootstrap';

type SessionSendOptions = Parameters<Session['send']>[1];
type SendImpl = (
  message: Parameters<Session['send']>[0],
  opts?: SessionSendOptions,
) => Promise<SessionSendResult>;

interface FakeSessionHarness {
  session: Session;
  emit(event: AgentEvent): void;
}

function createSessionHarness(): FakeSessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const sendImpl: SendImpl = async (_message, opts) => {
    await opts?.onAccepted?.();
    return { accepted: true };
  };
  const session = {
    id: 'scheduler-session',
    agentKind: 'codex',
    send: vi.fn<SendImpl>(sendImpl),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return vi.fn(() => {
        listeners.splice(0, listeners.length);
      });
    },
    abort: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  return {
    session,
    emit(event: AgentEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-1',
    name: 'no-dir task',
    prompt: 'do the thing',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    model: 'gpt-6-astra',
    workspaceKind: 'project',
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

function createRunnerHarness(
  session: Session,
  opts: {
    bootstrapSession?: ConstructorParameters<typeof MakerScheduleRunner>[0]['bootstrapSession'];
    projectForNewTask?: ConstructorParameters<typeof MakerScheduleRunner>[0]['projectForNewTask'];
    resolveDefaultModelRoute?: ConstructorParameters<
      typeof MakerScheduleRunner
    >[0]['resolveDefaultModelRoute'];
  } = {},
) {
  const notifier: Notifier = { notify: vi.fn(async () => undefined) };
  const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const createSession = vi.fn(async () => session);
  const maker = {
    createSession,
    getSession: vi.fn(() => undefined),
    getSessionMeta: vi.fn(async () => null),
    isSessionAlive: vi.fn(() => false),
    closeSession: vi.fn(async () => undefined),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  } as unknown as Maker;
  const runner = new MakerScheduleRunner({
    maker,
    getDb: () => ({}) as never,
    notifier,
    logger,
    resolveDefaultModelRoute: opts.resolveDefaultModelRoute,
    bootstrapSession: opts.bootstrapSession,
    resolveModelSelection: async selection => selection,
    projectForNewTask: opts.projectForNewTask,
  });
  const schedulerUpdate = vi.fn(async (_id: string, update: (current: Schedule) => Promise<Partial<Schedule>>) =>
    update(baseSchedule()),
  );
  runner.attachScheduler({
    updateFromCurrent: schedulerUpdate,
    isRunSilenced: () => false,
    isRunAbandoned: () => false,
  } as unknown as Scheduler);
  return { runner, createSession, schedulerUpdate, maker };
}

async function fireToCompletion(
  runner: MakerScheduleRunner,
  schedule: Schedule,
  h: FakeSessionHarness,
): Promise<void> {
  const firePromise = runner.fire(schedule, createFireContext());
  await vi.waitFor(() => {
    expect(mocks.createMessage).toHaveBeenCalled();
  });
  h.emit({ type: 'done', data: {} });
  await firePromise;
}

describe('MakerScheduleRunner workingDir fallback(未指定目录回退 dialogue 工作区)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.backfillSessionMeta.mockResolvedValue(undefined);
    mocks.ensureDialogueWorkspaceDir.mockReturnValue('/managed/dialogue/dir');
    mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: '/wt/dir' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active' });
  });

  it('project 形态但 workingDir 缺失 → 分配 dialogue 工作区而非报错(MCP 建任务常见形态)', async () => {
    const h = createSessionHarness();
    const { runner, createSession, schedulerUpdate } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir: undefined }), h);

    expect(schedulerUpdate).toHaveBeenCalledWith('schedule-1', expect.any(Function), undefined, { exemptRunId: 'run-1' });
    const update = schedulerUpdate.mock.calls[0][1];
    await expect(update(baseSchedule())).resolves.toEqual({ workspaceKind: 'dialogue' });
    await expect(update(baseSchedule({ workingDir: '/project' }))).resolves.toBeNull();
    await expect(update(baseSchedule({ useWorktree: true }))).resolves.toBeNull();
    await expect(update(baseSchedule({ workspaceKind: 'dialogue' }))).resolves.toBeNull();

    expect(mocks.ensureDialogueWorkspaceDir).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/managed/dialogue/dir', workspaceKind: 'dialogue', projectDir: null }),
    );
  });

  it('workingDir 为空白串同样回退', async () => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir: '   ' }), h);

    expect(mocks.ensureDialogueWorkspaceDir).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/managed/dialogue/dir', workspaceKind: 'dialogue', projectDir: null }),
    );
  });

  it.each(['/projects/cindy', null])('keeps checkout cwd and persists catalog membership %s', async projectDir => {
    const h = createSessionHarness();
    const workspaceKind = projectDir ? 'project' as const : 'dialogue' as const;
    const lookup = vi.fn(async () => ({ projectDir, workspaceKind }));
    const { runner, createSession } = createRunnerHarness(h.session, { projectForNewTask: lookup });
    const workingDir = '/checkouts/pr';
    await fireToCompletion(runner, baseSchedule({ workingDir, inheritedProjectDir: projectDir ?? undefined }), h);

    expect(lookup).toHaveBeenCalledWith(projectDir ?? workingDir);
    expect(mocks.ensureDialogueWorkspaceDir).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir, projectDir, workspaceKind }));
  });

  it.each([
    ['user', 'project', true],
    ['user', 'dialogue', false],
    ['project', 'project', false],
  ] as const)('attests only a new user project before remote launch (%s, %s)', async (source, workspaceKind, expected) => {
    const h = createSessionHarness();
    const workingDir = '/projects/cindy';
    const projectDir = workspaceKind === 'project' ? workingDir : null;
    const checks: boolean[] = [];
    const { runner, maker } = createRunnerHarness(h.session, {
      projectForNewTask: async () => ({ projectDir, workspaceKind }),
      bootstrapSession: createScheduledSessionBootstrap(async opts => {
        expect(opts.agentDeviceId).toBe('other-computer');
        expect(opts.makerMemoryEnabled).toBeUndefined();
        checks.push(await opts.isNewMakerTask?.() === true);
        if (opts.isNewMakerTask) {
          expect(maker.getSessionMeta).toHaveBeenCalledWith(opts.id);
          vi.mocked(maker.getSessionMeta).mockRejectedValueOnce(new Error('read failed'));
          checks.push(await opts.isNewMakerTask());
          vi.mocked(maker.getSessionMeta).mockResolvedValueOnce({ id: opts.id } as SessionMeta);
          checks.push(await opts.isNewMakerTask());
        }
        return { session: h.session };
      }),
    });
    await fireToCompletion(runner, baseSchedule({
      source, workingDir, workspaceKind, agentKind: 'claude-code', agentDeviceId: 'other-computer',
    }), h);

    expect(checks).toEqual(expected ? [true, false, false] : [false]);
    expect(h.session.send).toHaveBeenCalledTimes(1);
  });

  it('creates unattended Pi schedules with a connected model/provider pair and non-blocking permission mode', async () => {
    const h = createSessionHarness();
    const resolveDefaultModelRoute = vi.fn(async () => ({
      model: 'local-pi-model',
      providerId: 'local-byom',
    }));
    const { runner, createSession } = createRunnerHarness(h.session, { resolveDefaultModelRoute });

    await fireToCompletion(
      runner,
      baseSchedule({ agentKind: 'pi', model: undefined, workingDir: '/repo/pi-project' }),
      h,
    );

    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'pi',
      model: 'local-pi-model',
      providerId: 'local-byom',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo/pi-project',
    }));
    expect(resolveDefaultModelRoute).toHaveBeenCalledWith('pi', null);
  });

  it('workspaceKind 已是 dialogue → 不重复落库自愈', async () => {
    const h = createSessionHarness();
    const { runner, schedulerUpdate } = createRunnerHarness(h.session);

    await fireToCompletion(
      runner,
      baseSchedule({ workspaceKind: 'dialogue', workingDir: undefined }),
      h,
    );

    expect(mocks.ensureDialogueWorkspaceDir).toHaveBeenCalledTimes(1);
    expect(schedulerUpdate).not.toHaveBeenCalled();
  });

  it('useWorktree=true 且无 workingDir → 仍走 worktree 解析(不被 dialogue 回退劫持)', async () => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(
      runner,
      baseSchedule({ workingDir: undefined, useWorktree: true }),
      h,
    );

    expect(mocks.ensureDialogueWorkspaceDir).not.toHaveBeenCalled();
    expect(mocks.resolveWorkingDir).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/wt/dir' }),
    );
  });

  it('persists dialogue workspaceKind via updateFromCurrent and advances Cindy group delivery grant', async () => {
    const cindyDelivery = await import('../cindyGroupDelivery.js');
    const advanceHostScheduleUpdate = vi.fn(async () => undefined);
    const finish = vi.fn(async () => undefined);
    const groupId = '20000000-0000-4000-8000-000000000101';
    const beginSpy = vi.spyOn(cindyDelivery, 'beginScheduledCindyGroupDelivery').mockResolvedValue({
      targetRoute: { groupId, sender: 'assistant', threadRootId: null, botId: null, implicit: false },
      finish,
      advanceHostScheduleUpdate,
    });
    try {
      const h = createSessionHarness();
      const { runner } = createRunnerHarness(h.session);
      const initial = baseSchedule({
        workingDir: undefined,
        workspaceKind: 'project',
        groupDelivery: { groupId, sender: 'assistant' },
      });
      let stored = initial;
      const updateFromCurrent = vi.fn(async (_id: string, buildPatch: (current: Schedule) => Promise<Partial<Schedule> | null>) => {
        const patch = await buildPatch(stored);
        if (patch === null) return stored;
        stored = { ...stored, ...patch, updatedAt: stored.updatedAt + 1 };
        return stored;
      });
      runner.attachScheduler({
        get: vi.fn(async () => stored),
        updateFromCurrent,
        isRunSilenced: () => false,
        isRunAbandoned: () => false,
      } as unknown as Scheduler);

      await fireToCompletion(runner, initial, h);

      expect(updateFromCurrent).toHaveBeenCalledTimes(1);
      expect(stored.workspaceKind).toBe('dialogue');
      expect(advanceHostScheduleUpdate).toHaveBeenCalledExactlyOnceWith(initial, stored);
      expect(finish).toHaveBeenCalledTimes(1);
    } finally {
      beginSpy.mockRestore();
    }
  });

  it('skips dialogue workspaceKind write when schedule concurrently gained a workingDir', async () => {
    const cindyDelivery = await import('../cindyGroupDelivery.js');
    const advanceHostScheduleUpdate = vi.fn(async () => undefined);
    const groupId = '20000000-0000-4000-8000-000000000102';
    const beginSpy = vi.spyOn(cindyDelivery, 'beginScheduledCindyGroupDelivery').mockResolvedValue({
      targetRoute: { groupId, sender: 'assistant', threadRootId: null, botId: null, implicit: false },
      finish: vi.fn(async () => undefined),
      advanceHostScheduleUpdate,
    });
    try {
      const h = createSessionHarness();
      const { runner } = createRunnerHarness(h.session);
      const initial = baseSchedule({
        workingDir: undefined,
        workspaceKind: 'project',
        groupDelivery: { groupId, sender: 'assistant' },
      });
      const concurrentlyEdited = { ...initial, workingDir: '/user/added-repo', updatedAt: initial.updatedAt + 10 };
      let stored = concurrentlyEdited;
      const updateFromCurrent = vi.fn(async (_id: string, buildPatch: (current: Schedule) => Promise<Partial<Schedule> | null>) => {
        const patch = await buildPatch(stored);
        if (patch === null) return stored;
        stored = { ...stored, ...patch, updatedAt: stored.updatedAt + 1 };
        return stored;
      });
      runner.attachScheduler({
        get: vi.fn(async () => stored),
        updateFromCurrent,
        isRunSilenced: () => false,
        isRunAbandoned: () => false,
      } as unknown as Scheduler);

      await fireToCompletion(runner, initial, h);

      expect(updateFromCurrent).toHaveBeenCalledTimes(1);
      expect(stored).toBe(concurrentlyEdited);
      expect(advanceHostScheduleUpdate).not.toHaveBeenCalled();
    } finally {
      beginSpy.mockRestore();
    }
  });
});
