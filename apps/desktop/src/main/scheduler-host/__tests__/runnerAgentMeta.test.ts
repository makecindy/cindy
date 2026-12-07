import { describe, expect, it, vi, beforeEach } from 'vitest';

import type {
  AgentEvent,
  Maker,
  Session,
  SessionSendResult,
} from '@cindy/maker-core';
import type {
  FireContext,
  Logger,
  Notifier,
  Schedule,
} from '@cindy/maker-scheduler';

const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  touchUserSendInDb: vi.fn(),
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
  getSessionFsSnapshot: mocks.getSessionRowSnapshot,
  touchUserSendInDb: mocks.touchUserSendInDb,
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

type SessionSendOptions = Parameters<Session['send']>[1];
type SendImpl = (
  message: Parameters<Session['send']>[0],
  opts?: SessionSendOptions,
) => Promise<SessionSendResult>;

interface FakeSessionHarness {
  session: Session;
  emit(event: AgentEvent): void;
}

function createSessionHarness(sendImpl: SendImpl): FakeSessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const session = {
    id: 'scheduler-session',
    agentKind: 'codex',
    stablePermissionModeState: { mode: 'ask', generation: 0 },
    stablePlanModeState: { enabled: false, generation: 0 },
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

function createLogger(): Logger {
  return {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };
}

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-1',
    name: 'pr follow-up',
    prompt: 'check the PR status',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    // 留空模型要靠默认解析(本 harness 未接),这里显式给模型。
    model: 'gpt-6-astra',
    workspaceKind: 'project',
    workingDir: '/repo/project',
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
  opts: { sessionMeta?: Record<string, unknown> | null } = {},
) {
  const logger = createLogger();
  const notifier: Notifier = { notify: vi.fn(async () => undefined) };
  const maker = {
    createSession: vi.fn(async () => session),
    getSession: vi.fn(() => undefined),
    getSessionMeta: vi.fn(async () => opts.sessionMeta ?? null),
    isSessionAlive: vi.fn(() => false),
    closeSession: vi.fn(async () => undefined),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  } as unknown as Maker;
  const runner = new MakerScheduleRunner({
    maker,
    getDb: () => ({}) as never,
    notifier,
    logger,
    readAutoReviewHistory: async () => [{ clientId: 'owner', role: 'user', content: { text: 'Submit PR. Do not merge.' },
      agentMeta: { delivery: 'turn', autoReviewUserText: 'Submit PR. Do not merge.' } }],
  });
  return { runner, logger, notifier, maker };
}

/** send 接受 + onAccepted 落库 + 终态事件,跑通完整 fire 主路径 */
function acceptingSend(): SendImpl {
  return async (_message, opts) => {
    await opts?.onAccepted?.();
    return { accepted: true };
  };
}

async function fireToCompletion(
  runner: MakerScheduleRunner,
  schedule: Schedule,
  h: FakeSessionHarness,
): Promise<void> {
  const firePromise = runner.fire(schedule, createFireContext());
  // 等 send/onAccepted 跑完、terminal listener 挂上,再 emit done 收尾
  await vi.waitFor(() => {
    expect(mocks.createMessage).toHaveBeenCalled();
  });
  h.emit({ type: 'done', data: {} });
  await firePromise;
}

describe('MakerScheduleRunner agentMeta automation origin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.touchUserSendInDb.mockResolvedValue(undefined);
    mocks.backfillSessionMeta.mockResolvedValue(undefined);
    mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: '/repo/project' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', permissionMode: 'ask', planModeEnabled: false });
  });

  it.each(['auto', 'ask', 'bypassPermissions'] as const)('cold heartbeat preserves owner permission %s without overwriting it', async (permissionMode) => {
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', permissionMode, planModeEnabled: true });
    const h = createSessionHarness(acceptingSend());
    const { runner, maker } = createRunnerHarness(h.session, {
      sessionMeta: { sdkSessionId: 'sdk-1', workDir: '/repo/project' },
    });
    await fireToCompletion(runner, baseSchedule({ targetSessionId: 'scheduler-session' }), h);
    expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode, planMode: true }));
    expect(h.session.send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ planMode: true }));
    expect(mocks.backfillSessionMeta).toHaveBeenCalledWith(expect.anything(), 'scheduler-session', expect.objectContaining({ permissionMode: null }), expect.anything());
  });

  it('heartbeat fire 注入的 user 消息带 scheduler origin 标记', async () => {
    const h = createSessionHarness(acceptingSend());
    const { runner } = createRunnerHarness(h.session, {
      sessionMeta: { sdkSessionId: 'sdk-1', workDir: '/repo/project' },
    });
    const schedule = baseSchedule({ targetSessionId: 'scheduler-session' });

    await fireToCompletion(runner, schedule, h);

    expect(await vi.mocked(h.session.send).mock.calls[0]?.[1]?.resolveAutoReviewUserIntent?.()).toBe('Submit PR. Do not merge.');
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    const [sessionId, body] = mocks.createMessage.mock.calls[0];
    expect(sessionId).toBe('scheduler-session');
    expect(body.role).toBe('user');
    expect(body.content).toBe('check the PR status');
    expect(body.agentMeta).toEqual({
      autoReviewUserText: { kind: 'scheduled-continuation' },
      origin: {
        kind: 'scheduler',
        scheduleId: 'schedule-1',
        scheduleName: 'pr follow-up',
        runId: 'run-1',
      },
    });
  });

  it('非 heartbeat 新建 session 路径同样带 scheduler origin 标记', async () => {
    const h = createSessionHarness(acceptingSend());
    const { runner } = createRunnerHarness(h.session);
    const schedule = baseSchedule();

    await fireToCompletion(runner, schedule, h);

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    const [, body] = mocks.createMessage.mock.calls[0];
    expect(body.role).toBe('user');
    expect(body.content).toBe('check the PR status');
    expect(body.agentMeta?.origin).toEqual({
      kind: 'scheduler',
      scheduleId: 'schedule-1',
      scheduleName: 'pr follow-up',
      runId: 'run-1',
    });
  });

  it('heartbeat fire 绑定既有会话非静默结束时把 userSendAt 推进到本轮时间(侧栏排序据此冒头)', async () => {
    const h = createSessionHarness(acceptingSend());
    const { runner } = createRunnerHarness(h.session, {
      sessionMeta: { sdkSessionId: 'sdk-1', workDir: '/repo/project' },
    });
    const schedule = baseSchedule({ targetSessionId: 'scheduler-session' });

    await fireToCompletion(runner, schedule, h);

    // 绑定既有会话在非静默收尾时推进 userSendAt（>= firedAt）—— 既让它冒头，又不误伤轮内静默。
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
    const [sid, atMs] = mocks.touchUserSendInDb.mock.calls[0];
    expect(sid).toBe('scheduler-session');
    expect(atMs).toBeGreaterThanOrEqual(1_700_000_000_100);
  });

  it('非 heartbeat 新建 session 路径非静默结束同样推进 userSendAt', async () => {
    const h = createSessionHarness(acceptingSend());
    const { runner } = createRunnerHarness(h.session);
    const schedule = baseSchedule();

    await fireToCompletion(runner, schedule, h);

    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
    const [, atMs] = mocks.touchUserSendInDb.mock.calls[0];
    expect(atMs).toBeGreaterThanOrEqual(1_700_000_000_100);
  });
});
