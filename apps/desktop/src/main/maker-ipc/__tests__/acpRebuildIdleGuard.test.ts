import { describe, expect, it, vi } from 'vitest';
import { Maker, openAcpSession, type AcpLineTransport, type BaseAgent, type Session, type SessionMeta, type SessionStorage } from '@cindy/maker-core';
import { closeAcpSessionForRebuild, compactAcpSessionBeforeRebuild, rebuildIdleAcpSession } from '../acpNativeCompaction';

function runtime() {
  const state = { running: false, background: false, generation: 1 };
  return {
    state,
    isTurnRunning: () => state.running,
    getTurnGeneration: () => state.generation,
    hasLiveBackgroundWork: vi.fn(async () => state.background),
  };
}

type Runtime = ReturnType<typeof runtime>;

function harness(initial: Runtime | undefined = runtime()) {
  const order: string[] = [];
  const slot: { live: Runtime | undefined } = { live: initial };
  const ports = {
    getLive: () => slot.live,
    beforeMutation: vi.fn(async () => { order.push('beforeMutation'); }),
    prepare: vi.fn(async (_live: Runtime | undefined): Promise<string | null> => { order.push('prepare'); return 'summary'; }),
    close: vi.fn(async (_live: Runtime): Promise<'closed' | 'deferred' | void> => {
      order.push('close');
      slot.live = undefined;
      return 'closed';
    }),
    beforeDelivery: vi.fn(async () => { order.push('beforeDelivery'); }),
    commit: vi.fn(async (summary: string) => { order.push('commit'); return { summary }; }),
  };
  return { order, slot, ports, live: initial, run: () => rebuildIdleAcpSession(ports) };
}

const running = { code: 'PRECONDITION_FAILED', message: expect.stringContaining('Cannot compact while a turn is running') };
const busy = { code: 'PRECONDITION_FAILED', message: expect.stringContaining('The task is busy') };
const changed = { code: 'PRECONDITION_FAILED', message: expect.stringContaining('The active task changed') };
const notClosed = { code: 'PRECONDITION_FAILED', message: expect.stringContaining('Could not close the original task') };

describe('plugin engine summary rebuild', () => {
  it('rebuilds an idle task by closing the same runtime before committing', async () => {
    const h = harness();
    await expect(h.run()).resolves.toEqual({ summary: 'summary' });
    expect(h.ports.close).toHaveBeenCalledWith(h.live);
    expect(h.order).toEqual(['beforeMutation', 'prepare', 'close', 'beforeDelivery', 'commit']);
  });

  it('rebuilds a task without a runtime and closes nothing', async () => {
    const h = harness();
    h.slot.live = undefined;
    await expect(h.run()).resolves.toEqual({ summary: 'summary' });
    expect(h.order).toEqual(['beforeMutation', 'prepare', 'beforeDelivery', 'commit']);
  });

  it('keeps the runtime open when there is nothing to summarize', async () => {
    const h = harness();
    h.ports.prepare.mockResolvedValueOnce(null);
    await expect(h.run()).resolves.toEqual({ noop: true });
    expect(h.order).toEqual(['beforeMutation']);
  });

  it('reports a running turn before looking at background work', async () => {
    const h = harness();
    Object.assign(h.live!.state, { running: true, background: true });
    await expect(h.run()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED', message: expect.stringContaining('Cannot compact while a turn is running'),
    });
    expect(h.live!.hasLiveBackgroundWork).not.toHaveBeenCalled();
    expect(h.order).toEqual([]);
  });

  it('refuses live background work before any callback, close or write', async () => {
    const h = harness();
    h.live!.state.background = true;
    await expect(h.run()).rejects.toMatchObject(busy);
    expect(h.order).toEqual([]);
    expect(h.slot.live).toBe(h.live);
  });

  it.each([
    { name: 'background work starts', expected: busy, change: (h: ReturnType<typeof harness>) => { h.live!.state.background = true; } },
    { name: 'a turn starts', expected: changed, change: (h: ReturnType<typeof harness>) => { Object.assign(h.live!.state, { running: true, generation: 2 }); } },
    { name: 'a turn starts and ends', expected: changed, change: (h: ReturnType<typeof harness>) => { h.live!.state.generation = 2; } },
    { name: 'the runtime is replaced', expected: changed, change: (h: ReturnType<typeof harness>) => { h.slot.live = runtime(); } },
    { name: 'the runtime goes away', expected: changed, change: (h: ReturnType<typeof harness>) => { h.slot.live = undefined; } },
  ])('closes and writes nothing when $name while the summary is prepared', async ({ change, expected }) => {
    const h = harness();
    h.ports.prepare.mockImplementationOnce(async () => { change(h); return 'summary'; });
    await expect(h.run()).rejects.toMatchObject(expected);
    expect(h.order).toEqual(['beforeMutation']);
  });

  it('does not close a runtime replaced during the final background check', async () => {
    const h = harness();
    const replacement = runtime();
    h.live!.hasLiveBackgroundWork.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      h.slot.live = replacement;
      return false;
    });
    await expect(h.run()).rejects.toMatchObject(changed);
    expect(h.order).toEqual(['beforeMutation', 'prepare']);
    expect(h.slot.live).toBe(replacement);
  });

  it('does not close a runtime replaced between the final check and the close', async () => {
    const h = harness();
    const replacement = runtime();
    h.ports.prepare.mockImplementationOnce(async () => {
      let reads = 0;
      h.live!.getTurnGeneration = () => {
        reads += 1;
        if (reads === 2) queueMicrotask(() => { h.slot.live = replacement; });
        return 1;
      };
      return 'summary';
    });
    await expect(h.run()).rejects.toMatchObject(changed);
    expect(h.ports.close).not.toHaveBeenCalled();
    expect(h.ports.commit).not.toHaveBeenCalled();
    expect(h.slot.live).toBe(replacement);
  });

  it('leaves a runtime created while preparing a task that had none', async () => {
    const h = harness();
    h.slot.live = undefined;
    const created = runtime();
    h.ports.prepare.mockImplementationOnce(async () => { h.slot.live = created; return 'summary'; });
    await expect(h.run()).rejects.toMatchObject(changed);
    expect(h.order).toEqual(['beforeMutation']);
    expect(h.slot.live).toBe(created);
  });

  it.each(['deferred', undefined] as const)('writes nothing when closing reports %s', async (outcome) => {
    const h = harness();
    h.ports.close.mockResolvedValueOnce(outcome);
    await expect(h.run()).rejects.toMatchObject(notClosed);
    expect(h.order).toEqual(['beforeMutation', 'prepare']);
  });

  it('writes nothing when another runtime appears before the commit', async () => {
    const h = harness();
    h.ports.beforeDelivery.mockImplementationOnce(async () => { h.slot.live = runtime(); });
    await expect(h.run()).rejects.toMatchObject(notClosed);
    expect(h.ports.commit).not.toHaveBeenCalled();
  });
});

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };

async function acpTask(closeFailures = 0) {
  const clock = { now: 1_000 };
  const refresh = { calls: 0, finish: (_text: string): void => {} };
  const methods: string[] = [];
  const prompts: Array<() => void> = [];
  const closing = { failures: closeFailures, calls: 0 };
  let closed = false;
  let receive: (line: string) => void = () => {};
  const transport: AcpLineTransport = {
    onLine(listener) { receive = listener; return () => {}; },
    onClose() { return () => {}; },
    async close() {
      closing.calls += 1;
      if (closing.failures > 0) {
        closing.failures -= 1;
        throw new Error('endpoint did not exit');
      }
      closed = true;
    },
    write(line) {
      const { id, method } = JSON.parse(line) as { id?: number; method: string };
      methods.push(method);
      if (id === undefined) return;
      const reply = (result: unknown) => queueMicrotask(() => receive(JSON.stringify({ jsonrpc: '2.0', id, result })));
      if (method === 'session/prompt') prompts.push(() => reply({ stopReason: 'end_turn' }));
      else reply(method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { loadSession: true } } : { sessionId: 'native' });
    },
  };
  const rows = new Map<string, SessionMeta>();
  const storage: SessionStorage = {
    create: async (meta) => { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(meta.id, row); return row; },
    get: async (id) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
    delete: async (id) => { rows.delete(id); },
    compareAndClearSdkSessionId: async () => false,
  };
  const agent = {
    kind: 'acp', capabilities: {}, dispose: async () => {},
    startSession: () => openAcpSession({
      transport, cwd: '/synthetic', clientInfo: { name: 'fixture', version: '1' }, now: () => clock.now,
      briefing: 'Synthetic briefing',
      refreshDurableBriefing: () => {
        refresh.calls += 1;
        if (refresh.calls < 3) return Promise.reject(new Error('refresh failed'));
        return new Promise<string>((resolve) => { refresh.finish = resolve; });
      },
    }),
  } as unknown as BaseAgent;
  const maker = new Maker({ agents: { acp: agent }, storage, logger: silent });
  const session = await maker.createSession({ id: 'task', agentKind: 'acp', workingDir: '/synthetic', model: 'm' });
  await session.send('first');
  await vi.waitFor(() => expect(prompts).toHaveLength(1));
  receive(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'native', update: { sessionUpdate: 'context_compacted' },
  } }));
  prompts[0]!();
  await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal().kind).toBe('done'));
  await vi.waitFor(() => expect(refresh.calls).toBe(1));
  clock.now += 60_000;
  const callbacks = { beforeDelivery: vi.fn(async () => {}), commit: vi.fn(async (summary: string) => ({ summary })) };
  return {
    maker, session, refresh, methods, prompts, callbacks, closing, isClosed: () => closed,
    run: (opts?: { retryFailedClose?: boolean }, failedRefresh?: Session) => rebuildIdleAcpSession({
      failedRefresh,
      getLive: () => maker.getSession('task'),
      prepare: async () => 'summary',
      close: (live) => closeAcpSessionForRebuild(maker, live, opts),
      ...callbacks,
    }),
  };
}

describe('plugin engine summary rebuild with a real runtime', () => {
  it('keeps an accepted message that waits for the briefing after automatic compaction', async () => {
    const task = await acpTask();
    try {
      await task.session.send('second');
      await vi.waitFor(() => expect(task.refresh.calls).toBe(3));
      expect(task.prompts).toHaveLength(1);
      expect(task.session.isTurnRunning()).toBe(true);
      await expect(task.session.hasLiveBackgroundWork()).resolves.toBe(false);

      await expect(task.run()).rejects.toMatchObject(running);
      expect(task.maker.getSession('task')).toBe(task.session);
      expect(task.session.hasStartedClosing()).toBe(false);
      expect(task.isClosed()).toBe(false);
      expect(task.methods).not.toContain('session/cancel');
      expect(task.callbacks.beforeDelivery).not.toHaveBeenCalled();
      expect(task.callbacks.commit).not.toHaveBeenCalled();

      task.refresh.finish('Refreshed briefing');
      await vi.waitFor(() => expect(task.prompts).toHaveLength(2));
    } finally { await task.maker.shutdown(); }
  });

  it('closes and rebuilds the same runtime once its turn has settled', async () => {
    const task = await acpTask();
    try {
      await expect(task.run()).resolves.toEqual({ summary: 'summary' });
      expect(task.isClosed()).toBe(true);
      expect(task.maker.getSession('task')).toBeUndefined();
      expect(task.maker.getSessionCloseReason(task.session)).toBe('runtime-refresh');
      expect(task.callbacks.commit).toHaveBeenCalledExactlyOnceWith('summary');
    } finally { await task.maker.shutdown(); }
  });
});

describe('plugin engine summary rebuild after a failed close', () => {
  async function request(task: Awaited<ReturnType<typeof acpTask>>, retryFailedClose: boolean) {
    const { maker } = task;
    const { native, failedRefresh } = await compactAcpSessionBeforeRebuild('task', undefined, {}, {
      readRow: async () => ({
        status: 'active', remoteHostId: null, agentDeviceId: null, sdkSessionId: 'native', contextTokens: null,
      }),
      maker, retryFailedClose,
      hasPendingHandoff: async () => false,
      restore: async (id) => maker.getSession(id) ?? null,
      release: async () => {},
      log: silent,
    });
    if (native) return native.result;
    return task.run({ retryFailedClose }, failedRefresh);
  }

  it('lets a manual retry reach the failed close even without a pending handoff', async () => {
    const task = await acpTask(1);
    try {
      await expect(request(task, true)).rejects.toThrow('endpoint did not exit');
      expect(task.session.getStatus()).toBe('error');
      await expect(request(task, false)).rejects.toMatchObject({ code: 'SESSION_ERROR' });
      expect(task.closing.calls).toBe(1);
      expect(task.callbacks.commit).not.toHaveBeenCalled();
      await expect(request(task, true)).resolves.toEqual({ summary: 'summary' });
      expect(task.closing.calls).toBe(2);
      expect(task.callbacks.commit).toHaveBeenCalledExactlyOnceWith('summary');
    } finally { await task.maker.shutdown(); }
  });

  it('refuses to close a replacement when the task changes during the retry', async () => {
    const h = harness();
    await expect(rebuildIdleAcpSession({ ...h.ports, failedRefresh: runtime() })).rejects.toMatchObject(changed);
    expect(h.order).toEqual([]);
    expect(h.ports.close).not.toHaveBeenCalled();
  });

  it('does not retry a failed close for an unrelated reason', async () => {
    const task = await acpTask(1);
    try {
      await expect(task.maker.closeSessionIfCurrent(task.session, 'requested')).rejects.toThrow('endpoint did not exit');
      await expect(request(task, true)).rejects.toMatchObject({ code: 'SESSION_ERROR' });
      expect(task.closing.calls).toBe(1);
      expect(task.callbacks.commit).not.toHaveBeenCalled();
    } finally { await task.maker.shutdown(); }
  });

  it('closes the failed runtime again only when the user retries, then rebuilds', async () => {
    const task = await acpTask(1);
    try {
      await expect(task.run({ retryFailedClose: true })).rejects.toThrow('endpoint did not exit');
      expect(task.session.getStatus()).toBe('error');
      expect(task.closing.calls).toBe(1);
      expect(task.callbacks.commit).not.toHaveBeenCalled();

      await expect(task.run()).rejects.toMatchObject(notClosed);
      expect(task.closing.calls).toBe(1);

      await expect(task.run({ retryFailedClose: true })).resolves.toEqual({ summary: 'summary' });
      expect(task.closing.calls).toBe(2);
      expect(task.maker.getSession('task')).toBeUndefined();
      expect(task.callbacks.commit).toHaveBeenCalledOnce();
    } finally { await task.maker.shutdown(); }
  });

  it('tries once per request and writes nothing while the runtime still does not exit', async () => {
    const task = await acpTask(2);
    try {
      await expect(task.run({ retryFailedClose: true })).rejects.toThrow('endpoint did not exit');
      await expect(task.run({ retryFailedClose: true })).rejects.toThrow('endpoint did not exit');
      expect(task.closing.calls).toBe(2);
      expect(task.maker.getSession('task')).toBe(task.session);
      expect(task.callbacks.commit).not.toHaveBeenCalled();
    } finally { await task.maker.shutdown(); }
  });

  it('leaves a runtime whose requested close failed', async () => {
    const task = await acpTask(1);
    try {
      await expect(task.maker.closeSession('task')).rejects.toThrow('endpoint did not exit');
      expect(task.maker.getSessionCloseReason(task.session)).toBe('requested');
      await expect(task.run({ retryFailedClose: true })).rejects.toMatchObject(notClosed);
      expect(task.closing.calls).toBe(1);
      expect(task.callbacks.commit).not.toHaveBeenCalled();
    } finally { await task.maker.shutdown(); }
  });

  it('keeps an accepted message waiting in a healthy runtime when the user retries', async () => {
    const task = await acpTask();
    try {
      await task.session.send('second');
      await vi.waitFor(() => expect(task.refresh.calls).toBe(3));
      await expect(task.run({ retryFailedClose: true })).rejects.toMatchObject(running);
      expect(task.closing.calls).toBe(0);
      expect(task.callbacks.commit).not.toHaveBeenCalled();
      task.refresh.finish('Refreshed briefing');
      await vi.waitFor(() => expect(task.prompts).toHaveLength(2));
    } finally { await task.maker.shutdown(); }
  });

  it.each([
    { started: true, status: 'error', reason: 'runtime-refresh', retry: true, forced: true },
    { started: true, status: 'error', reason: 'runtime-refresh', retry: false, forced: false },
    { started: false, status: 'error', reason: 'runtime-refresh', retry: true, forced: false },
    { started: true, status: 'active', reason: 'runtime-refresh', retry: true, forced: false },
    { started: true, status: 'error', reason: 'requested', retry: true, forced: false },
    { started: true, status: 'error', reason: 'unexpected', retry: true, forced: false },
  ])('forces a close: $forced for started=$started status=$status reason=$reason retry=$retry', async ({ started, status, reason, retry, forced }) => {
    const closeSessionIfCurrent = vi.fn(async (_session: unknown, _reason: string, _opts?: unknown) => 'closed' as const);
    const maker = { closeSessionIfCurrent, getSessionCloseReason: () => reason } as unknown as Maker;
    const live = { hasStartedClosing: () => started, getStatus: () => status } as unknown as Session;
    await expect(closeAcpSessionForRebuild(maker, live, { retryFailedClose: retry })).resolves.toBe('closed');
    expect(closeSessionIfCurrent).toHaveBeenCalledOnce();
    expect(closeSessionIfCurrent.mock.calls[0]?.[2]).toEqual(forced ? undefined : { onlyIfIdle: true });
  });
});
