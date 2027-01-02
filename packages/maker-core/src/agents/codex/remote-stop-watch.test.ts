import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../base-agent.js';
import { CodexAgent } from './index.js';
import { AppServerResponseError } from './app-server/client.js';
import { Method } from './app-server/protocol.js';
import { RemoteStopWatch } from './remote-stop-watch.js';
import { Session } from '../../session.js';

const MESSAGE = 'SSH Codex stop request exceeded 15s';

function pendingRequest() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function recordingLogger() {
  const warn = vi.fn();
  const info = vi.fn();
  const scopes: string[] = [];
  const logger = {
    trace() {}, debug() {}, info, warn, error() {}, fatal() {},
    child(scope: string) { scopes.push(scope); return logger; },
  };
  const records = () => [...warn.mock.calls, ...info.mock.calls]
    .filter(([message]) => message === MESSAGE);
  return { logger, warn, info, scopes, records };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('RemoteStopWatch', () => {
  function createWatch() {
    const log = recordingLogger();
    const state = { generation: 1 };
    const watch = new RemoteStopWatch(true, () => log.logger,
      () => ({ turnGeneration: state.generation, sharedConnection: true }));
    return { ...log, state, watch };
  }

  it('stays silent when the stop is answered in time', async () => {
    const { watch, records } = createWatch();
    const stop = pendingRequest();
    watch.observe(stop.promise, false);
    await vi.advanceTimersByTimeAsync(14_999);
    stop.resolve({});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(records()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['acknowledged', (stop: ReturnType<typeof pendingRequest>) => stop.resolve({})],
    ['rejected', (stop: ReturnType<typeof pendingRequest>) =>
      stop.reject(new AppServerResponseError(Method.TurnInterrupt, { code: -32600, message: 'secret detail' }))],
    ['connection-closed', (stop: ReturnType<typeof pendingRequest>) => stop.reject(new Error('codex app-server closed: secret host'))],
    ['failed', (stop: ReturnType<typeof pendingRequest>) => stop.reject(new Error('secret write failure'))],
    ['failed', (stop: ReturnType<typeof pendingRequest>) => stop.reject({ toString() { throw new Error('unprintable'); } })],
  ] as const)('records the unanswered stop once and then its late %s result', async (outcome, settle) => {
    const { watch, warn, info, state } = createWatch();
    const stop = pendingRequest();
    watch.observe(stop.promise, false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(warn.mock.calls).toEqual([[MESSAGE, {
      waitedMs: 15_000, sharedConnection: true, newTurnStarted: false, manualCompact: false, outcome: 'pending',
    }]]);
    state.generation = 2;
    await vi.advanceTimersByTimeAsync(45_000);
    settle(stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info.mock.calls).toEqual([[MESSAGE, {
      waitedMs: 60_000, sharedConnection: true, newTurnStarted: true, manualCompact: false, outcome,
    }]]);
  });

  it('records every repeated stop on its own', async () => {
    const { watch, warn, info } = createWatch();
    const stops = [pendingRequest(), pendingRequest(), pendingRequest()];
    for (const stop of stops) void watch.observe(stop.promise, false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(warn).toHaveBeenCalledTimes(3);
    stops[1]!.resolve({});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(info.mock.calls.map(call => call[1])).toEqual([expect.objectContaining({ waitedMs: 15_000, outcome: 'acknowledged' })]);
  });

  it('records a late result once when it arrives before the overdue timer runs', async () => {
    const { watch, warn, info } = createWatch();
    const stop = pendingRequest();
    void watch.observe(stop.promise, false);
    await vi.advanceTimersByTimeAsync(14_900);
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + 600);
    stop.resolve({});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warn.mock.calls.map(call => call[1])).toEqual([expect.objectContaining({ waitedMs: 15_500, outcome: 'pending' })]);
    expect(info.mock.calls.map(call => call[1])).toEqual([expect.objectContaining({ waitedMs: 15_500, outcome: 'acknowledged' })]);
    expect(warn.mock.invocationCallOrder[0]!).toBeLessThan(info.mock.invocationCallOrder[0]!);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for the remaining time when the timer fires early', async () => {
    const { watch, warn } = createWatch();
    const now = performance.now.bind(performance);
    let lag = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now() - lag);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    void watch.observe(pendingRequest().promise, false);
    lag = 5;
    await vi.advanceTimersByTimeAsync(15_004);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn.mock.calls.map(call => call[1])).toEqual([expect.objectContaining({ waitedMs: 15_000 })]);
    expect(timers.mock.calls.map(call => call[1])).toEqual([15_000, 5]);
    expect(timers.mock.results.map(result => (result.value as NodeJS.Timeout).hasRef())).toEqual([false, false]);
  });
});

describe('RemoteStopWatch isolation and repeated requests', () => {
  function createWatch() {
    const log = recordingLogger();
    return { ...log, watch: new RemoteStopWatch(true, () => log.logger, () => ({ turnGeneration: 1, sharedConnection: false })) };
  }

  it.each([6_000, 16_000])('records a hanging stop after an earlier one returns at %i ms', async firstReturnsAt => {
    const { watch, warn, info } = createWatch();
    const first = pendingRequest();
    void watch.observe(first.promise, false);
    await vi.advanceTimersByTimeAsync(5_000);
    void watch.observe(pendingRequest().promise, false);
    await vi.advanceTimersByTimeAsync(firstReturnsAt - 5_000);
    first.resolve({});
    await vi.advanceTimersByTimeAsync(120_000);
    const firstReported = firstReturnsAt > 15_000;
    expect(warn.mock.calls.map(call => call[1])).toEqual(
      Array.from({ length: firstReported ? 2 : 1 }, () => expect.objectContaining({ waitedMs: 15_000, outcome: 'pending' })));
    expect(info.mock.calls.map(call => call[1])).toEqual(
      firstReported ? [expect.objectContaining({ waitedMs: 16_000, outcome: 'acknowledged' })] : []);
  });

  it.each(['clearTimeout', 'performance.now'] as const)('keeps the original results when %s throws', async failing => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { watch, records } = createWatch();
      const stops = [pendingRequest(), pendingRequest()];
      const observed = stops.map(stop => watch.observe(stop.promise, false));
      const broken = failing === 'clearTimeout'
        ? vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => { throw new Error('clear failed'); })
        : vi.spyOn(performance, 'now').mockImplementation(() => { throw new Error('clock failed'); });
      const error = new Error('original');
      stops[0]!.reject(error);
      await expect(observed[0]).rejects.toBe(error);
      stops[1]!.resolve('answer');
      await expect(observed[1]).resolves.toBe('answer');
      await vi.advanceTimersByTimeAsync(0);
      broken.mockRestore();
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(records()).toEqual([]);
    } finally { process.off('unhandledRejection', unhandled); }
  });

  it('returns the original request and still cleans up when unref throws', async () => {
    const original = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) =>
      Object.assign(original(callback, ms) as object, { unref() { throw new Error('unref failed'); } })) as unknown as typeof setTimeout);
    const { watch, records } = createWatch();
    const stop = pendingRequest();
    expect(watch.observe(stop.promise, false)).toBe(stop.promise);
    stop.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(records()).toEqual([]);
  });
});

describe('SSH Codex stop diagnostics', () => {
  async function startTask(opts: {
    remote?: boolean;
    logger?: unknown;
    siblings?: number;
    brokenConnectionCount?: boolean;
  } = {}) {
    const log = recordingLogger();
    const interrupts: Array<ReturnType<typeof pendingRequest>> = [];
    const agent = new CodexAgent({
      auth: {
        getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {}, getAuthEnv: async () => ({}),
      },
      runtimeConfig: {}, binaryPath: process.execPath, logger: opts.logger ?? log.logger,
    } as unknown as AgentDeps);
    let handlers: Record<string, ((params: unknown) => void) | undefined> = {};
    const host = {
      ensureStarted: async () => ({ userAgent: 'mock-codex/0.180.0' }),
      ensureStartedWithTimeout: async () => ({ userAgent: 'mock-codex/0.180.0' }),
      getNativeRequestCatalog: () => ({ kind: 'unconfirmed' }),
      hasThreadSubscription: () => false, captureThreadResumeOwnership: () => () => true,
      isCodexProxyActive: () => false, isCodexBrowserUseAvailable: () => false,
      getCodexBrowserUseVersion: () => null, waitForMcpTool: async () => false,
      getRemoteCompactionProviderId: () => null, getCindyRemoteCompactionProviderId: () => null,
      getDefaultModelProviderId: () => undefined, getLocalCompactionProviderId: () => null,
      getCustomProviderModelProviderId: () => null,
      getCustomProviderThreadPolicy: () => ({ dynamicIdentity: false, disableSubagents: false, disableModelOverrides: false }),
      getSessionMcpConfig: () => ({}), getSubagentModelFallback: () => undefined, getSubagentRoute: () => undefined,
      getSmartSubagentRoutes: () => undefined, getObservedSubagentIdentity: () => undefined,
      getOpenAiWebSocketsEnabled: () => true, getConnectionId: () => 'connection',
      reserveDescendantLineage() {}, registerDescendantLineage() {}, discardPendingDescendantLineage() {},
      notifySubscribersOfForcedRetire() {}, retire: async () => {},
      request: vi.fn((method: string): Promise<unknown> => {
        if (method === Method.ThreadStart) return Promise.resolve({ thread: { id: 'thread' }, model: 'gpt-5.5', modelProvider: 'openai', cwd: '/repo' });
        if (method === Method.TurnStart) return Promise.resolve({ turn: { id: 'turn-a' } });
        if (method === Method.TurnInterrupt) {
          const stop = pendingRequest();
          interrupts.push(stop);
          return stop.promise;
        }
        if (method === Method.ConfigRead) return Promise.resolve({ config: {} });
        if (method === Method.SkillsList) return Promise.resolve({ data: [] });
        if (method === Method.McpServerStatusList) return Promise.resolve({ data: [], nextCursor: null });
        return Promise.resolve({});
      }),
      subscribeThread: (_id: string, next: typeof handlers) => { handlers = next; return { release() {} }; },
      unsubscribeThread: async () => {},
      get activeSubscriptions() {
        if (opts.brokenConnectionCount && interrupts.length > 0) throw new Error('count failed');
        return 1 + (opts.siblings ?? 0);
      },
    };
    (agent as unknown as { getHost: unknown }).getHost = async (remoteHostId?: string) => {
      const key = remoteHostId ? `remote:${remoteHostId}` : 'local';
      (agent as unknown as { hosts: Map<string, unknown> }).hosts.set(key, host);
      return host;
    };
    const handle = await agent.startSession({
      sessionId: 'private-session-id', model: 'gpt-5.5', workingDir: '/repo', permissionMode: 'bypassPermissions',
      ...(opts.remote === false ? {} : { remoteHostId: 'private-host' }),
    });
    return { ...log, agent, handle, host, interrupts, handlers: () => handlers };
  }

  it.each([[0, false], [1, true]] as const)('records a stop with %i sibling tasks and keeps the stop waiting', async (siblings, sharedConnection) => {
    const task = await startTask({ siblings });
    await task.handle.send({ type: 'user', content: 'private message' });
    let returned = false;
    const stop = task.handle.abort().then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(returned).toBe(false);
    expect(task.host.request.mock.calls.filter(([method]) => method === Method.TurnInterrupt))
      .toEqual([[Method.TurnInterrupt, { threadId: 'thread', turnId: 'turn-a' }]]);
    expect(task.records()).toEqual([[MESSAGE, {
      waitedMs: 15_000, sharedConnection, newTurnStarted: false, manualCompact: false, outcome: 'pending',
    }]]);
    task.interrupts[0]!.resolve({});
    await stop;
    expect(task.records()[1]).toEqual([MESSAGE, {
      waitedMs: 120_000, sharedConnection, newTurnStarted: false, manualCompact: false, outcome: 'acknowledged',
    }]);
    expect(JSON.stringify(task.records())).not.toMatch(/private|turn-a|thread|repo/);
    expect(task.scopes).toContain('codex/remoteStop');
  });

  async function startSession() {
    const task = await startTask({ siblings: 1 });
    const session = new Session({
      id: 'private-session-id', agentKind: 'codex', workDir: '/repo', handle: task.handle,
      capabilities: {} as never, logger: recordingLogger().logger as never,
    });
    await session.send('private message');
    return { ...task, session };
  }

  it('records the request left waiting after a graceful stop times out', async () => {
    const task = await startSession();
    const stop = task.session.requestGracefulStop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await stop).toMatchObject({ status: 'unconfirmed' });
    expect(task.interrupts).toHaveLength(1);
    expect(task.records()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task.records().map(call => call[1])).toEqual([expect.objectContaining({ waitedMs: 15_000, outcome: 'pending' })]);
    task.interrupts[0]!.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(task.records().map(call => call[1]!.outcome)).toEqual(['pending', 'acknowledged']);
    await task.session.close();
  });

  it('records both overlapping stops after the session fallback closes', async () => {
    const task = await startSession();
    const stops = [task.session.abort().catch(() => undefined)];
    await vi.advanceTimersByTimeAsync(1_000);
    stops.push(task.session.abort().catch(() => undefined));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(task.interrupts).toHaveLength(2);
    expect(task.session.getStatus()).toBe('closed');
    expect(task.records()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task.records().map(call => call[1])).toEqual(
      [0, 1].map(() => expect.objectContaining({ waitedMs: 15_000, outcome: 'pending' })));
    for (const stop of task.interrupts) stop.reject(new Error('codex app-server closed: done'));
    await Promise.all(stops);
    expect(task.records().map(call => call[1]!.outcome)).toEqual(['pending', 'pending', 'connection-closed', 'connection-closed']);
  });

  it.each([[14_900, []], [15_100, ['pending', 'acknowledged']]] as const)(
    'counts the actual wait when the task closes early and the stop returns at %i ms', async (returnsAt, outcomes) => {
      const task = await startTask();
      await task.handle.send({ type: 'user', content: 'private message' });
      const stop = task.handle.abort();
      await vi.advanceTimersByTimeAsync(3_000);
      await task.handle.close();
      await vi.advanceTimersByTimeAsync(returnsAt - 3_000);
      task.interrupts[0]!.resolve({});
      await stop;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(task.records().map(call => call[1]!.outcome)).toEqual(outcomes);
    });

  it('marks a turn that started while the stop was unanswered', async () => {
    const task = await startTask();
    await task.handle.send({ type: 'user', content: 'first' });
    const stop = task.handle.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    task.handlers().turnCompleted?.({ threadId: 'thread', turn: { id: 'turn-a', status: 'interrupted', items: [], error: null } });
    task.handlers().turnStarted?.({ threadId: 'thread', turn: { id: 'turn-b', status: 'inProgress', items: [], error: null } });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(task.records()).toHaveLength(1);
    expect(task.records()[0]![1]).toMatchObject({ newTurnStarted: true });
    task.interrupts[0]!.resolve({});
    await stop;
  });

  it.each(['known turn', 'late turn'] as const)('marks a stop during manual compaction (%s)', async timing => {
    const task = await startTask();
    const compact = task.handle.compactSession!();
    const settled = Promise.resolve(compact).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const started = () => task.handlers().turnStarted?.({ threadId: 'thread', turn: { id: 'turn-c', status: 'inProgress', items: [], error: null } });
    if (timing === 'known turn') started();
    const stop = task.handle.abort();
    if (timing === 'late turn') { await stop; started(); }
    await vi.advanceTimersByTimeAsync(15_000);
    expect(task.records()).toHaveLength(1);
    expect(task.records()[0]![1]).toMatchObject({ manualCompact: true, outcome: 'pending' });
    task.interrupts[0]!.resolve({});
    await stop;
    await task.handle.close();
    await settled;
  });

  it('still retires a compaction whose late interrupt is rejected', async () => {
    const task = await startTask();
    const failure = new Error('late interrupt failed');
    const compact = Promise.resolve(task.handle.compactSession!()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    await task.handle.abort();
    task.handlers().turnStarted?.({ threadId: 'thread', turn: { id: 'turn-c', status: 'inProgress', items: [], error: null } });
    task.interrupts[0]!.reject(failure);
    expect(await compact).toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(task.handle.isTurnRunning?.()).toBe(false);
    expect(task.records()).toEqual([]);
  });

  it('never records local Codex stops', async () => {
    const task = await startTask({ remote: false });
    await task.handle.send({ type: 'user', content: 'local' });
    const stop = task.handle.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    task.interrupts[0]!.resolve({});
    await stop;
    expect(task.records()).toEqual([]);
    expect(task.scopes).not.toContain('codex/remoteStop');
  });

  it.each(['reading facts', 'starting the timer', 'writing the log'] as const)('leaves the stop unchanged when %s throws', async failure => {
    const log = recordingLogger();
    const broken = { ...log.logger, warn() { throw new Error('log failed'); }, info() { throw new Error('log failed'); } };
    const logger = { ...log.logger, child: (scope: string) => scope === 'codex/remoteStop' ? broken : log.logger };
    const task = await startTask({
      brokenConnectionCount: failure === 'reading facts',
      ...(failure === 'writing the log' ? { logger } : {}),
    });
    await task.handle.send({ type: 'user', content: 'first' });
    if (failure === 'starting the timer') {
      const original = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
        if (ms === 15_000) throw new Error('timer failed');
        return original(callback, ms);
      }) as typeof setTimeout);
    }
    let returned = false;
    const stop = task.handle.abort().then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(returned).toBe(false);
    expect(task.interrupts).toHaveLength(1);
    expect(task.records()).toEqual([]);
    task.interrupts[0]!.resolve({});
    await expect(stop).resolves.toBeUndefined();
    await expect(task.handle.close()).resolves.toBeUndefined();
  });

  it('keeps the original compaction stop error when writing the log throws', async () => {
    const log = recordingLogger();
    const broken = { ...log.logger, warn() { throw new Error('log failed'); }, info() { throw new Error('log failed'); } };
    const task = await startTask({ logger: { ...log.logger, child: (scope: string) => scope === 'codex/remoteStop' ? broken : log.logger } });
    const settled = Promise.resolve(task.handle.compactSession!()).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    task.handlers().turnStarted?.({ threadId: 'thread', turn: { id: 'turn-c', status: 'inProgress', items: [], error: null } });
    const failure = new Error('interrupt failed');
    const stop = task.handle.abort().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    task.interrupts[0]!.reject(failure);
    expect(await stop).toBe(failure);
    await task.handle.close();
    await settled;
  });
});
