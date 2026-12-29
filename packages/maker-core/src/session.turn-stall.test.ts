import { describe, expect, it, vi } from 'vitest';

import {
  MANUAL_ABORT_RECOVERY_GRACE_MS,
  STALL_ABORT_RECOVERY_GRACE_MS,
  Session,
} from './session.js';
import type { AgentEvent, InteractionDecision, InteractionRequest, SendOrigin } from './types/events.js';
import type { AgentSessionHandle, BackgroundTaskSnapshot } from './agents/base-agent.js';

type LoggedError = { msg: string; meta?: Record<string, unknown> };

function createLogger(sink?: LoggedError[], diagnostics?: LoggedError[]) {
  const logger = {
    trace() {}, debug() {}, fatal() {},
    info(msg: string, meta?: Record<string, unknown>) { diagnostics?.push({ msg, meta }); },
    warn(msg: string, meta?: Record<string, unknown>) { diagnostics?.push({ msg, meta }); },
    error(msg: string, meta?: Record<string, unknown>) {
      sink?.push({ msg, meta });
    },
    child() { return logger; },
  };
  return logger;
}

const STALL_MS = 60_000;

interface StubOptions {
  backgroundTasks?: BackgroundTaskSnapshot[];
  abortIneffective?: boolean;
  abortHangs?: boolean;
}

function createStubHandle(opts?: StubOptions) {
  let turnRunning = false;
  const pending: AgentEvent[] = [];
  let notify: (() => void) | null = null;
  const abort = vi.fn(async () => {
    if (opts?.abortHangs) return new Promise<never>(() => {});
    if (opts?.abortIneffective) return;
    turnRunning = false;
  });
  let interactionResolver:
    | ((req: unknown) => Promise<unknown>)
    | null = null;

  async function* events(): AsyncGenerator<AgentEvent> {
    for (;;) {
      if (pending.length === 0) {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
      const next = pending.shift();
      if (next) yield next;
    }
  }

  const handle = {
    id: 'thread-1',
    agentKind: 'claude-code',
    model: 'claude-opus-5',
    events,
    send: vi.fn(async () => {
      turnRunning = true;
    }),
    abort,
    close: vi.fn(async () => {}),
    isTurnRunning: () => turnRunning,
    listBackgroundTasks: () => opts?.backgroundTasks ?? [],
    setInteractionResolver(resolver: (req: unknown) => Promise<unknown>) {
      interactionResolver = resolver;
    },
  } as unknown as AgentSessionHandle;

  return {
    handle,
    abort,
    pushEvent(event: AgentEvent) {
      pending.push(event);
      notify?.();
      notify = null;
    },
    endTurn() {
      turnRunning = false;
    },
    callInteraction(request: InteractionRequest = {
      kind: 'permission', requestId: 'req-1', toolUseId: 'tool-1', toolName: 'test', input: {},
    }): Promise<unknown> {
      if (!interactionResolver) throw new Error('no interaction resolver installed');
      return interactionResolver(request);
    },
  };
}

function createSession(
  stub: ReturnType<typeof createStubHandle>,
  opts?: {
    agentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
    turnStallMs?: number;
    errorSink?: LoggedError[];
    diagnostics?: LoggedError[];
  },
) {
  return new Session({
    id: 'session-1',
    agentKind: opts?.agentKind ?? 'claude-code',
    workDir: '/repo',
    handle: stub.handle,
    capabilities: {} as never,
    logger: createLogger(opts?.errorSink, opts?.diagnostics) as never,
    turnStallMs: opts?.turnStallMs ?? STALL_MS,
  });
}

describe('Session turn stall watchdog', () => {
  it.each(['finish', 'deadline'] as const)('bounds a running project import until %s', async outcome => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub, { agentKind: 'codex', turnStallMs: 45 * 60_000 });
      await session.send('import');
      const finish = session.beginProjectImportWait();
      await vi.advanceTimersByTimeAsync(46 * 60_000);
      expect(stub.abort).not.toHaveBeenCalled();
      if (outcome === 'finish') finish();
      await vi.advanceTimersByTimeAsync((outcome === 'finish' ? 45 : 16) * 60_000);
      expect(stub.abort).toHaveBeenCalledTimes(1);
      await session.close();
    } finally { vi.useRealTimers(); }
  });

  it('logs bounded activity refreshes, suspension, resumption and disarming', async () => {
    vi.useFakeTimers();
    try {
      const backgroundTasks: BackgroundTaskSnapshot[] = [];
      const stub = createStubHandle({ backgroundTasks });
      const diagnostics: LoggedError[] = [];
      const session = createSession(stub, { turnStallMs: 120_000, diagnostics });
      await session.send('work');
      const tick = async () => {
        stub.pushEvent({ type: 'text', data: { text: 'progress' }, source: 'claude-code' });
        await vi.advanceTimersByTimeAsync(0);
      };
      for (let i = 0; i < 10; i++) await tick();
      expect(diagnostics.filter(x => x.msg.endsWith('armed'))).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await tick();
      expect(diagnostics.find(x => x.msg.endsWith('refreshed'))?.meta).toMatchObject({
        lastActivityAt: Date.now(), deadlineWithoutSuspendAt: Date.now() + 120_000,
      });
      backgroundTasks.push({ taskId: 'background' } as BackgroundTaskSnapshot);
      await tick();
      await tick();
      expect(diagnostics.filter(x => x.msg.endsWith('suspended'))).toEqual([
        { msg: 'turn stall watchdog suspended', meta: { reason: 'background-task' } },
      ]);
      backgroundTasks.length = 0;
      await tick();
      expect(diagnostics.filter(x => x.msg === 'turn stall watchdog armed')).toHaveLength(2);
      await session.close();
      expect(diagnostics.filter(x => x.msg.endsWith('disarmed'))).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it('closes an idle missing-terminal turn when stall abort never returns', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({ abortHangs: true });
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((event) => seen.push(event));
      await session.send('perform a side effect');
      stub.endTurn();
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(seen).toContainEqual(expect.objectContaining({ type: 'error',
        data: expect.objectContaining({ reason: 'turn_no_event_timeout', isTerminal: true }) }));
      expect(stub.abort).toHaveBeenCalledTimes(1);
      expect(session.getStatus()).toBe('aborting');
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(0);
      expect(session.getStatus()).toBe('aborting');
      await vi.advanceTimersByTimeAsync(STALL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
      expect(stub.handle.send).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('times out an accepted turn even if the provider went idle without delivering its terminal', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((event) => seen.push(event));
      await session.send('perform a side effect');
      stub.endTurn();
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(seen).toContainEqual(expect.objectContaining({ type: 'error',
        data: expect.objectContaining({ reason: 'turn_no_event_timeout', isTerminal: true }) }));
      expect(stub.handle.send).toHaveBeenCalledOnce();
      await session.close();
    } finally { vi.useRealTimers(); }
  });

  it('settles Stop with a missing terminal as cancelled even when abort flips the provider idle', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((event) => seen.push(event));
      await session.send('work');
      await session.abort();
      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
      expect(seen).toEqual([expect.objectContaining({ type: 'done', data: { status: 'cancelled' } })]);
      expect(stub.handle.send).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('turn 零事件超阈值 → 推终态 error 并中断 turn', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);

      const terminal = seen.find((ev) => ev.type === 'error');
      expect(terminal).toBeDefined();
      const data = terminal!.data as { isTerminal?: boolean; reason?: string };
      expect(data.isTerminal).toBe(true);
      expect(data.reason).toBe('turn_no_event_timeout');
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('text 事件重置计时:持续有产品进展的长 turn 不被中断', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
        stub.pushEvent({ type: 'text', data: { text: `chunk ${i}` }, source: 'claude-code' } as AgentEvent);
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { type: 'status', data: { status: 'Working…', isRunning: true, inputTokens: 1 } },
    { type: 'text', data: { text: ' \t\n' } },
    { type: 'text', data: { text: '\u200B\u2060' } },
    { type: 'thinking', data: { text: ' \t\n' } },
    { type: 'thinking', data: { text: '\u200B\u2060' } },
  ] as AgentEvent[])('无进展帧不重置计时: $type $data', async (event) => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
        stub.pushEvent({ ...event, source: 'codex' });
        await vi.advanceTimersByTimeAsync(0);
      }

      const terminal = seen.find((ev) => ev.type === 'error');
      expect(terminal).toBeDefined();
      expect((terminal!.data as { reason?: string }).reason).toBe('turn_no_event_timeout');
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('非终态 error 不重置计时', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
      stub.pushEvent({
        type: 'error',
        data: { message: 'retrying', willRetry: true, isTerminal: false },
        source: 'codex',
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_001);

      const stall = seen.find(
        (ev) => ev.type === 'error' && (ev.data as { reason?: string }).reason === 'turn_no_event_timeout',
      );
      expect(stall).toBeDefined();
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turn_diff 不重置计时', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
      stub.pushEvent({
        type: 'turn_diff',
        data: { turnId: 't1', diff: '', cwd: '/repo' },
        source: 'codex',
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_001);

      const stall = seen.find(
        (ev) => ev.type === 'error' && (ev.data as { reason?: string }).reason === 'turn_no_event_timeout',
      );
      expect(stall).toBeDefined();
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('旧 generation 的迟到 text 不重置当前 turn 的计时', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('first');
      stub.endTurn();
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await session.send('second');
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
      stub.pushEvent({
        type: 'text',
        data: { text: 'leftover from gen 1' },
        sessionTurnGeneration: 1,
        source: 'claude-code',
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_001);

      const stall = seen.find(
        (ev) => ev.type === 'error' && (ev.data as { reason?: string }).reason === 'turn_no_event_timeout',
      );
      expect(stall).toBeDefined();
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('thinking / tool_use 仍重置计时', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
      stub.pushEvent({ type: 'thinking', data: { text: 'hmm' }, source: 'codex' } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);
      stub.pushEvent({
        type: 'tool_use',
        data: { name: 'Bash', id: 'tool-1' },
        source: 'codex',
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STALL_MS - 1_000);

      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('等用户回应交互期间不计时(离开电脑不该被判卡死)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const diagnostics: LoggedError[] = [];
      const session = createSession(stub, { diagnostics });
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));
      session.setInteractionListener(() => new Promise(() => {}) as never);

      await session.send('go');
      void stub.callInteraction();
      await vi.advanceTimersByTimeAsync(STALL_MS * 5);

      expect(diagnostics).toContainEqual({
        msg: 'turn stall watchdog suspended',
        meta: { reason: 'pending-interaction' },
      });
      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['sync', 'async'] as const)('only suspends stall protection for a blocking question: %s', async (delivery) => {
    vi.useFakeTimers();
    const stub = createStubHandle();
    const session = createSession(stub);
    try {
      let answer!: (decision: InteractionDecision) => void;
      session.setInteractionListener(() => new Promise((resolve) => { answer = resolve; }));
      await session.send('work');
      const pending = stub.callInteraction({ kind: 'ask_user_question', requestId: 'question',
        questions: [{ question: 'Optional scope?' }], ...(delivery === 'async' ? { delivery } : {}) });
      expect(session.getTurnControlSnapshot().pendingInteractionCount).toBe(delivery === 'async' ? 0 : 1);
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(delivery === 'async' ? 1 : 0);
      answer({ kind: 'ask_user_question', answers: {} });
      await pending;
      expect(session.getTurnControlSnapshot().pendingInteractionCount).toBe(0);
      if (delivery === 'sync') {
        await vi.advanceTimersByTimeAsync(STALL_MS + 1);
        expect(stub.abort).toHaveBeenCalledOnce();
      }
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it('settling an async question does not release a concurrent blocking interaction', async () => {
    vi.useFakeTimers();
    const stub = createStubHandle();
    const session = createSession(stub);
    try {
      const answers: Array<(decision: InteractionDecision) => void> = [];
      session.setInteractionListener(() => new Promise((resolve) => { answers.push(resolve); }));
      await session.send('work');
      const optional = stub.callInteraction({ kind: 'ask_user_question', requestId: 'optional', toolUseId: 'optional-item',
        delivery: 'async', questions: [{ question: 'Optional scope?' }] });
      const blocking = stub.callInteraction();
      answers[0]({ kind: 'ask_user_question', answers: {} });
      await optional;
      expect(session.getTurnControlSnapshot().pendingInteractionCount).toBe(1);
      await vi.advanceTimersByTimeAsync(STALL_MS * 2);
      expect(stub.abort).not.toHaveBeenCalled();
      answers[1]({ kind: 'permission', behavior: 'allow' });
      await blocking;
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledOnce();
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it('交互回应之后重新起表(排除项不能变成永久豁免)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));
      let answer!: (decision: unknown) => void;
      session.setInteractionListener(
        () => new Promise((resolve) => { answer = resolve as (d: unknown) => void; }) as never,
      );

      await session.send('go');
      const interaction = stub.callInteraction();
      await vi.advanceTimersByTimeAsync(STALL_MS * 3);
      expect(stub.abort).not.toHaveBeenCalled();

      answer({ kind: 'permission', behavior: 'allow' });
      await interaction;
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);

      expect(seen.some((ev) => ev.type === 'error')).toBe(true);
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Host 下载审批等待时挂起看门狗，结束后恢复', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      await session.send('generate');
      let answer!: (decision: InteractionDecision) => void;
      const pending = session.runHostInteraction({
        kind: 'permission', requestId: 'download-1', toolName: 'cindy.media.download', input: {},
      }, () => new Promise((resolve) => { answer = resolve; }));
      await vi.advanceTimersByTimeAsync(STALL_MS * 3);
      expect(stub.abort).not.toHaveBeenCalled();
      answer({ kind: 'permission', behavior: 'allow' });
      await pending;
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('有后台任务在跑时不计时(后台 Bash / subagent 期间安静是正常的)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({
        backgroundTasks: [{ taskId: 'task-1' } as unknown as BackgroundTaskSnapshot],
      });
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS * 5);

      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('turn 正常收 done 之后收表,空闲会话不再被判卡死', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      stub.endTurn();
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STALL_MS * 5);

      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stamps dequeued terminals with the queued generation and Session instance', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('first');
      expect(session.getTurnGeneration()).toBe(1);
      stub.endTurn();
      await session.send('second');
      expect(session.getTurnGeneration()).toBe(2);
      stub.endTurn();
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);

      const done = seen.find((ev) => ev.type === 'done');
      expect(done?.sessionTurnGeneration).toBe(2);
      expect(done?.sessionInstanceId).toBe(session.instanceId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('合成的超时 error 带 turnOrigin,并在 fan-out 后清空(review 第二轮)', async () => {
    vi.useFakeTimers();
    try {
      const origin: SendOrigin = {
        kind: 'scheduler',
        scheduleId: 'sch-1',
        scheduleName: 'PR #944 心跳',
      };
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go', { origin });
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);

      const terminal = seen.find((ev) => ev.type === 'error');
      expect(terminal).toBeDefined();
      expect(terminal!.turnOrigin).toEqual(origin);

      stub.pushEvent({ type: 'status', data: { isRunning: false }, source: 'claude-code' } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.at(-1)!.turnOrigin).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('abort 不生效时关闭会话以真正恢复(review 第三轮)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({ abortIneffective: true });
      const session = createSession(stub);
      session.onEvent(() => {});

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(0);
      expect(session.getStatus()).not.toBe('closed');

      await vi.advanceTimersByTimeAsync(STALL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('abort() 自己也悬挂时仍会复核并关闭会话', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({ abortHangs: true });
      const session = createSession(stub);
      session.onEvent(() => {});

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(0);
      expect(session.getStatus()).not.toBe('closed');

      await vi.advanceTimersByTimeAsync(STALL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('宽限期内新起的 turn 不被误关(复核绑定到超时那一个 turn)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      session.onEvent(() => {});

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);

      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(0);
      await session.send('next');
      await vi.advanceTimersByTimeAsync(STALL_ABORT_RECOVERY_GRACE_MS + 1);

      expect(session.getStatus()).not.toBe('closed');
      expect(session.isTurnRunning()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超时 turn 的迟到 done 不冒领宽限期内新 turn 的 attempt token', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((event) => seen.push({ ...event }));

      await session.send('first', { turnAttemptToken: 1 });
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);

      await expect(session.send('second', { turnAttemptToken: 2 })).rejects.toMatchObject({
        code: 'SESSION_RUNNING',
      });
      stub.pushEvent({ type: 'done', data: { reason: 'first-tail' }, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(0);

      await session.send('second', { turnAttemptToken: 2 });

      stub.endTurn();
      stub.pushEvent({
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'claude-code',
      });
      await vi.advanceTimersByTimeAsync(0);

      const terminalEvents = seen.filter((event) => event.type === 'error' || event.type === 'done');
      expect(terminalEvents.map((event) => event.type)).toEqual(['error', 'done', 'error']);
      expect(terminalEvents.map((event) => event.turnAttemptToken)).toEqual([1, undefined, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('abort 已 idle 但没有 terminal tail 时关闭旧 Session 供 Maker 重建', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      session.onEvent(() => {});

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);
      expect(session.getStatus()).not.toBe('closed');

      await vi.advanceTimersByTimeAsync(300);
      expect(session.getStatus()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('abort 生效时不关闭会话(会话仍可用,不该被误关)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      session.onEvent(() => {});

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      stub.pushEvent({ type: 'done', data: {}, source: 'claude-code' });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STALL_ABORT_RECOVERY_GRACE_MS + 1);

      expect(stub.abort).toHaveBeenCalledTimes(1);
      expect(session.getStatus()).not.toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('系统挂起期间不计额度,醒来不立刻开火', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      vi.setSystemTime(Date.now() + 8 * 3_600_000);
      await vi.advanceTimersByTimeAsync(STALL_MS);

      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);
      expect(
        seen.some(
          (ev) =>
            ev.type === 'error' &&
            (ev.data as { reason?: string } | null)?.reason === 'turn_no_event_timeout',
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('清醒状态下的长时间静默照常开火(分片不该变成永久豁免)', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub);
      session.onEvent(() => {});

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('手动 abort 不生效时也会复核并关闭会话', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({ abortIneffective: true });
      const session = createSession(stub, { turnStallMs: 0 });
      session.onEvent(() => {});

      await session.send('go');
      await session.abort();
      expect(session.isTurnRunning()).toBe(true);
      await vi.advanceTimersByTimeAsync(STALL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).not.toBe('closed');

      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('宽限期内系统挂起 → 不吃掉给 interrupt 的清醒时间,醒来不立刻关会话', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({ abortIneffective: true });
      const session = createSession(stub, { turnStallMs: 0 });
      session.onEvent(() => {});

      await session.send('go');
      await session.abort();
      vi.setSystemTime(Date.now() + 8 * 3_600_000);
      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).not.toBe('closed');

      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('复核日志写的是真正生效的宽限与触发来源', async () => {
    vi.useFakeTimers();
    try {
      const errors: LoggedError[] = [];
      const stub = createStubHandle({ abortIneffective: true });
      const session = createSession(stub, { turnStallMs: 0, errorSink: errors });
      session.onEvent(() => {});

      await session.send('go');
      await session.abort();
      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);

      const recovery = errors.find((e) => e.msg.includes('turn still running after abort'));
      expect(recovery?.meta).toMatchObject({
        trigger: 'manual-abort',
        graceMs: MANUAL_ABORT_RECOVERY_GRACE_MS,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('手动 abort 生效后新起的 turn 不被误关', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = createSession(stub, { turnStallMs: 0 });
      session.onEvent(() => {});

      await session.send('go');
      await session.abort();
      await session.send('next');
      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);

      expect(session.getStatus()).not.toBe('closed');
      expect(session.isTurnRunning()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('手动 abort() 自己悬挂时仍会复核', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle({ abortHangs: true });
      const session = createSession(stub, { turnStallMs: 0 });
      session.onEvent(() => {});

      await session.send('go');
      void session.abort();
      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);
      expect(session.getStatus()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports pending unfinished tool calls in stall timeout diagnostics without leaking ACP titles or filenames', async () => {
    vi.useFakeTimers();
    try {
      const acpDiagnostics: LoggedError[] = [];
      const acpStub = createStubHandle();
      const acpSession = createSession(acpStub, { agentKind: 'acp', diagnostics: acpDiagnostics });
      const acpSeen: AgentEvent[] = [];
      acpSession.onEvent((ev) => acpSeen.push(ev));

      await acpSession.send('diagnose');
      acpStub.pushEvent({
        type: 'tool_use',
        data: { toolUseId: 'plan:1', toolName: 'update_plan', runtimeActivity: 'snapshot', input: {} },
      } as AgentEvent);
      acpStub.pushEvent({
        type: 'tool_use',
        data: { toolUseId: 'call_done', toolName: 'Read', acpKind: 'read', input: {} },
      } as AgentEvent);
      acpStub.pushEvent({
        type: 'tool_result_full',
        data: { toolUseId: 'call_done', fullText: 'ok', isError: false },
      } as AgentEvent);
      acpStub.pushEvent({
        type: 'tool_use',
        data: {
          toolUseId: 'call_hung_fifo',
          toolName: 'grep -rn secret /Users/alice/private/app/apps/',
          acpKind: 'execute',
          input: {},
        },
      } as AgentEvent);
      acpStub.pushEvent({
        type: 'tool_use',
        data: { toolUseId: 'call_read_csv', toolName: 'payroll.csv', acpKind: 'read', input: {} },
      } as AgentEvent);
      acpStub.pushEvent({
        type: 'tool_use',
        data: { toolUseId: 'call_env_no_kind', toolName: '.env', input: {} },
      } as AgentEvent);
      acpStub.pushEvent({
        type: 'tool_use',
        data: { toolUseId: 'call_bad_kind', toolName: 'notes.txt', acpKind: 'custom-secret', input: {} },
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);

      const acpTerminal = acpSeen.find((ev) => ev.type === 'error');
      expect(acpTerminal).toBeDefined();
      const acpData = acpTerminal!.data as {
        reason?: string;
        message?: string;
        activeToolCount?: number;
        activeToolIds?: string[];
      };
      expect(acpData.reason).toBe('turn_no_event_timeout');
      expect(acpData.activeToolCount).toBe(4);
      expect(acpData.activeToolIds).toEqual([
        'call_hung_fifo',
        'call_read_csv',
        'call_env_no_kind',
        'call_bad_kind',
      ]);
      expect(acpData.message).toContain(
        '4 unfinished tool calls still pending: execute/call_hung_fifo, read/call_read_csv, call_env_no_kind, call_bad_kind',
      );
      for (const forbidden of ['secret', '/Users/alice', 'payroll.csv', '.env', 'notes.txt', 'custom-secret']) {
        expect(acpData.message).not.toContain(forbidden);
      }

      const acpWarn = acpDiagnostics.find((d) => d.msg.includes('turn stall watchdog tripped'));
      expect(acpWarn?.meta).toMatchObject({
        activeToolCount: 4,
        activeTools: ['execute/call_hung_fifo', 'read/call_read_csv', 'call_env_no_kind', 'call_bad_kind'],
      });

      const builtInDiagnostics: LoggedError[] = [];
      const builtInStub = createStubHandle();
      const builtInSession = createSession(builtInStub, { diagnostics: builtInDiagnostics });
      const builtInSeen: AgentEvent[] = [];
      builtInSession.onEvent((ev) => builtInSeen.push(ev));

      await builtInSession.send('run command');
      builtInStub.pushEvent({
        type: 'tool_use',
        data: { toolUseId: 'call_bash', toolName: 'Bash', input: {} },
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STALL_MS + 1);

      const builtInTerminal = builtInSeen.find((ev) => ev.type === 'error');
      expect(builtInTerminal?.data).toMatchObject({
        reason: 'turn_no_event_timeout',
        activeToolCount: 1,
        activeToolIds: ['call_bash'],
      });
      expect((builtInTerminal?.data as { message?: string }).message).toContain(
        '1 unfinished tool call still pending: Bash/call_bash',
      );
      const builtInWarn = builtInDiagnostics.find((d) => d.msg.includes('turn stall watchdog tripped'));
      expect(builtInWarn?.meta).toMatchObject({
        activeToolCount: 1,
        activeTools: ['Bash/call_bash'],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('turnStallMs=0 关闭看门狗', async () => {
    vi.useFakeTimers();
    try {
      const stub = createStubHandle();
      const session = new Session({
        id: 'session-off',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle: stub.handle,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: 0,
      });
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('go');
      await vi.advanceTimersByTimeAsync(STALL_MS * 10);

      expect(seen.some((ev) => ev.type === 'error')).toBe(false);
      expect(stub.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces watchdog timer updates across high-frequency streaming deltas while keeping exact deadline', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const stub = createStubHandle();
      const session = new Session({
        id: 'session-stream-coalesce',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle: stub.handle,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: STALL_MS,
      });
      const seen: AgentEvent[] = [];
      session.onEvent((ev) => seen.push(ev));

      await session.send('stream tokens');
      setTimeoutSpy.mockClear();

      for (let i = 0; i < 200; i += 1) {
        await vi.advanceTimersByTimeAsync(10);
        stub.pushEvent({ type: 'text', data: { text: 'a', isFinal: false } } as AgentEvent);
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(setTimeoutSpy).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(STALL_MS - 10);
      expect(seen.some((ev) => ev.type === 'error')).toBe(false);

      await vi.advanceTimersByTimeAsync(20);
      expect(seen.some((ev) => ev.type === 'error')).toBe(true);
      expect(stub.abort).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('forwards clean streaming events without cloning while still redacting sensitive errors', async () => {
    const stub = createStubHandle();
    const session = new Session({
      id: 'session-cow-redact',
      agentKind: 'claude-code',
      workDir: '/repo',
      handle: stub.handle,
      capabilities: {} as never,
      logger: createLogger() as never,
      turnStallMs: 0,
    });
    const received: AgentEvent[] = [];
    session.onEvent((ev) => received.push(ev));

    await session.send('hello');
    const cleanText = { type: 'text', data: { text: 'hello world', isFinal: false } } as AgentEvent;
    stub.pushEvent(cleanText);
    stub.pushEvent({
      type: 'error',
      data: { message: 'Authorization: Bearer secret-token', isTerminal: true },
    } as AgentEvent);

    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[0]?.data).toBe(cleanText.data);
    expect((received[1]?.data as { message?: string }).message).toContain('[REDACTED]');
    expect((received[1]?.data as { message?: string }).message).not.toContain('secret-token');
  });

  it('仅在实际有效档位为 persistent 时拉长看门狗到 24 小时，降级档位维持 45 分钟', async () => {
    vi.useFakeTimers();
    const priorEnv = process.env.XDT_SESSION_TURN_STALL_MS;
    delete process.env.XDT_SESSION_TURN_STALL_MS;
    try {
      const clampedStub = createStubHandle();
      clampedStub.handle.getEffort = () => 'persistent';
      clampedStub.handle.getEffectiveEffort = () => 'ultra';
      const clampedSession = new Session({
        id: 'session-clamped-persistent',
        agentKind: 'codex',
        workDir: '/repo',
        handle: clampedStub.handle,
        capabilities: {} as never,
        logger: createLogger() as never,
      });

      await clampedSession.send('run clamped');
      await vi.advanceTimersByTimeAsync(45 * 60_000 + 1);
      expect(clampedStub.abort).toHaveBeenCalledTimes(1);
      await clampedSession.close();

      const activeStub = createStubHandle();
      activeStub.handle.getEffort = () => 'persistent';
      activeStub.handle.getEffectiveEffort = () => 'persistent';
      const activeSession = new Session({
        id: 'session-active-persistent',
        agentKind: 'codex',
        workDir: '/repo',
        handle: activeStub.handle,
        capabilities: {} as never,
        logger: createLogger() as never,
      });

      await activeSession.send('run persistent');
      await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
      expect(activeStub.abort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
      expect(activeStub.abort).toHaveBeenCalledTimes(1);
      await activeSession.close();
    } finally {
      if (priorEnv === undefined) delete process.env.XDT_SESSION_TURN_STALL_MS;
      else process.env.XDT_SESSION_TURN_STALL_MS = priorEnv;
      vi.useRealTimers();
    }
  });
});
