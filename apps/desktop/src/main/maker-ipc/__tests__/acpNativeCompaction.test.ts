import { describe, expect, it, vi } from 'vitest';
import {
  Session,
  type AgentEvent,
  type AgentSessionHandle,
  type Logger,
  type ManualCompactResult,
} from '@cindy/maker-core';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import {
  compactAcpSessionNatively, NativeSessionUnrecoverableError,
  type AcpCompactableSession,
  type AcpCompactionRow,
} from '../acpNativeCompaction';

function notSupported(): Error {
  return Object.assign(new Error("Capability 'manualCompact' not supported"), { name: 'NotSupportedError', capability: 'manualCompact' });
}

function harness(options: {
  row?: Partial<AcpCompactionRow> | null;
  live?: boolean;
  running?: boolean;
  pendingHandoff?: boolean;
  compact?: (instructions?: string) => Promise<ManualCompactResult>;
  restoreFails?: boolean;
  restorePolicy?: 'host';
} = {}) {
  const row: AcpCompactionRow | undefined = options.row === null ? undefined : {
    status: 'active', remoteHostId: null, agentDeviceId: null, sdkSessionId: 'native-1', contextTokens: 200_000, ...options.row,
  };
  const compactSession = vi.fn(async (instructions?: string, beforeDispatch?: () => Promise<void>) => {
    await beforeDispatch?.();
    return options.compact ? options.compact(instructions) : { tokensBefore: 120_000 };
  });
  const session: AcpCompactableSession = { agentKind: 'acp', isTurnRunning: () => options.running === true, compactSession };
  const live = options.live === false ? undefined : session;
  const restore = vi.fn(async () => {
    if (options.restoreFails) throw new Error('resume failed');
    return session;
  });
  const release = vi.fn(async () => {});
  const order: string[] = [];
  const hooks = {
    beforeMutation: vi.fn(async () => { order.push('beforeMutation'); }),
    beforeDelivery: vi.fn(async () => { order.push('beforeDelivery'); }),
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const run = (instructions?: string) => compactAcpSessionNatively('task-1', instructions, hooks, {
    restorePolicy: options.restorePolicy,
    readRow: async () => row,
    getLive: () => live,
    hasPendingHandoff: async () => options.pendingHandoff === true,
    restore,
    release,
    log,
  });
  return { run, compactSession, restore, release, hooks, order, log };
}

describe('plugin engine manual compaction in its own session', () => {
  it('Host keeps a route admission failure on cold restore', async () => {
    const h = harness({ live: false, restorePolicy: 'host' });
    const error = Object.assign(new Error('engine route is unavailable'), { code: 'PRECONDITION_FAILED' });
    h.restore.mockRejectedValueOnce(error);
    await expect(h.run()).rejects.toBe(error);
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.compactSession).not.toHaveBeenCalled();
  });

  it('Host restores only the captured native id or propagates the original failure', async () => {
    const h = harness({ live: false, restorePolicy: 'host' });
    const { AcpResumeUnavailableError } = await import('@cindy/maker-core');
    for (const error of [
      new NativeSessionUnrecoverableError('another-id'),
      new Error('The native session cannot be recovered'),
      Object.assign(new Error('local task missing'), { code: 'NOT_FOUND' }),
      Object.assign(new Error('provider offline'), { code: 'PRECONDITION_FAILED' }),
      new AcpResumeUnavailableError('native-1', 'unsupported'),
      new AcpResumeUnavailableError('native-1', 'failed', new Error('transport lost')),
    ]) {
      h.restore.mockRejectedValueOnce(error);
      await expect(h.run()).rejects.toBe(error);
    }
    h.restore.mockRejectedValueOnce(new NativeSessionUnrecoverableError('native-1'));
    await expect(h.run()).resolves.toBeNull();
    await expect(h.run()).resolves.toMatchObject({ result: { tokensBefore: 120_000 } });
    expect(h.release).toHaveBeenCalledTimes(8);
  });

  it('compacts a live task natively, guarded like the built-in engines, and keeps the session', async () => {
    const h = harness();
    await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 120_000 } });
    expect(h.compactSession).toHaveBeenCalledWith(undefined, h.hooks.beforeDelivery);
    expect(h.order).toEqual(['beforeMutation', 'beforeDelivery']);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('restores a task that is not in memory first, and reports the saved usage when the engine has not yet', async () => {
    const h = harness({ live: false, compact: async () => ({}) });
    await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 200_000 } });
    expect(h.restore).toHaveBeenCalledWith('task-1');
    expect(h.release).toHaveBeenCalledTimes(1);
    const noop = harness({ live: false, compact: async () => ({ noop: true }) });
    await expect(noop.run()).resolves.toEqual({ result: { noop: true } });
  });

  it.each([
    { name: 'the agent has no /compact', options: { compact: async () => { throw notSupported(); } }, restored: true },
    { name: 'the native session cannot be restored', options: { live: false, restoreFails: true }, restored: true },
    { name: 'a handoff waits for the next send', options: { pendingHandoff: true }, restored: false },
    { name: 'there is no native session yet', options: { live: false, row: { sdkSessionId: null } }, restored: false },
    { name: 'the task is gone', options: { row: null }, restored: false },
    { name: 'the task is archived', options: { row: { status: 'archived' } }, restored: false },
    { name: 'a turn is running', options: { running: true }, restored: false },
    { name: 'the share source is invalid', options: { row: { agentDeviceId: 'share:' } }, restored: false },
    { name: 'the task is on SSH', options: { row: { remoteHostId: 'ssh-1' } }, restored: false },
  ])('leaves the handoff rebuild in place when $name', async ({ options, restored }) => {
    const h = harness(options as Parameters<typeof harness>[0]);
    await expect(h.run()).resolves.toBeNull();
    expect(h.restore).toHaveBeenCalledTimes(restored ? 1 : 0);
    expect(h.release).toHaveBeenCalledTimes(restored ? 1 : 0);
  });

  it.each(['share:original', 'device-2'].flatMap(agentDeviceId =>
    [true, false].map(live => ({ agentDeviceId, live })),
  ))('compacts remote ACP natively with source $agentDeviceId and live=$live', async ({ agentDeviceId, live }) => {
    const h = harness({ row: { agentDeviceId }, live });
    await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 120_000 } });
    expect(h.order).toEqual(['beforeMutation', 'beforeDelivery']);
    expect(h.release).toHaveBeenCalledOnce();
    const unsupported = harness({ row: { agentDeviceId }, live, compact: async () => { throw notSupported(); } });
    await expect(unsupported.run()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(unsupported.release).toHaveBeenCalledOnce();
  });

  it('keeps independent Host compaction local', async () => {
    const h = harness({ row: { agentDeviceId: 'device-2' }, restorePolicy: 'host' });
    await expect(h.run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('reports failures instead of falling back to the handoff, which would drop the native context', async () => {
    const focused = harness({
      compact: async () => { throw Object.assign(new Error('takes no focus instructions'), { code: 'UNSUPPORTED_CAPABILITY' }); },
    });
    await expect(focused.run('keep the API notes')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const failed = harness({ live: false, compact: async () => { throw new Error('The agent process ended unexpectedly.'); } });
    await expect(failed.run()).rejects.toThrow('ended unexpectedly');
    expect(failed.release).toHaveBeenCalledTimes(1);
  });
});

describe('cold-restored plugin engine compaction event delivery', () => {
  const logger: Logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; },
  };
  const boundary = (): AgentEvent => ({
    type: 'compact_boundary', turnScope: 'background',
    data: { boundaryId: 'acp-compact:1', trigger: 'manual', preTokens: 120_000, postTokens: 30_000 },
  });
  const doneStatus = (): AgentEvent => ({
    type: 'status', turnScope: 'background',
    data: { status: 'Done', isRunning: false, contextTokens: 30_000, contextWindow: 1_000_000 },
  });

  function coldRestoredSession(
    compact: (push: (event: AgentEvent) => void, reading?: unknown) => Promise<ManualCompactResult>,
    row: Partial<AcpCompactionRow> = {},
  ) {
    const queue = createAsyncQueue<AgentEvent>();
    const order: string[] = [];
    const warn = vi.fn();
    const handle = {
      id: 'native-1', agentKind: 'acp' as const, model: 'test-model',
      events: () => queue,
      compactSession: async (_instructions?: string, _beforeDispatch?: () => Promise<void>, reading?: unknown) =>
        compact((event) => queue.push(event), reading),
      send: vi.fn(async () => {}),
      steer: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      close: vi.fn(async () => { order.push('handle.close'); queue.end(); }),
      isTurnRunning: () => false,
      setInteractionResolver() {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 30_000, contextWindow: 1_000_000, costUsd: 0 }),
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'task-1', agentKind: 'acp', workDir: '/w', handle,
      capabilities: { manualCompact: { supported: true }, sameTurnSteer: { supported: false } } as never,
      logger, turnStallMs: 0,
    });
    session.onEvent(() => {});
    const release = vi.fn(async () => { order.push('release'); await session.close(); });
    const run = () => compactAcpSessionNatively('task-1', undefined, {}, {
      readRow: async () => ({
        status: 'active', remoteHostId: null, agentDeviceId: 'device-2', sdkSessionId: 'native-1', contextTokens: 120_000, ...row,
      }),
      getLive: () => undefined,
      hasPendingHandoff: async () => false,
      restore: async () => session,
      release,
      log: { info: vi.fn(), warn },
    });
    return { session, order, release, run, warn };
  }

  it('delivers the boundary and final status to listeners before releasing the temporary session', async () => {
    const h = coldRestoredSession(async (push) => {
      push({
        type: 'status', turnScope: 'background',
        data: { status: 'Compacting context…', isRunning: true, manualCompact: true, contextTokens: 120_000, contextWindow: 1_000_000 },
      });
      push(boundary());
      push(doneStatus());
      return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
    });
    h.session.onEvent((event) => {
      if (event.type === 'compact_boundary') h.order.push('boundary');
      else if (event.type === 'status' && (event.data as { isRunning?: unknown }).isRunning === false) h.order.push('done-status');
    });
    try {
      await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 120_000, estimatedTokensAfter: 30_000 } });
      expect(h.order).toEqual(['boundary', 'done-status', 'release', 'handle.close']);
    } finally {
      await h.session.close().catch(() => undefined);
    }
  });

  it('keeps the temporary session open until compaction events arriving after the call result are dispatched', async () => {
    let deliver!: () => void;
    let started!: () => void;
    const late = new Promise<void>((resolve) => { deliver = resolve; });
    const compactStarted = new Promise<void>((resolve) => { started = resolve; });
    const h = coldRestoredSession(async (push) => {
      started();
      void late.then(() => { push(boundary()); push(doneStatus()); });
      return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
    });
    h.session.onEvent((event) => {
      if (event.type === 'compact_boundary') h.order.push('boundary');
      else if (event.type === 'status' && (event.data as { isRunning?: unknown }).isRunning === false) h.order.push('done-status');
    });
    try {
      const running = h.run();
      await compactStarted;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(h.release).not.toHaveBeenCalled();
      deliver();
      await expect(running).resolves.toEqual({ result: { tokensBefore: 120_000, estimatedTokensAfter: 30_000 } });
      expect(h.order).toEqual(['boundary', 'done-status', 'release', 'handle.close']);
    } finally {
      deliver();
      await h.session.close().catch(() => undefined);
    }
  });

  it('releases after a bounded wait when the completion events never arrive', async () => {
    let h: ReturnType<typeof coldRestoredSession> | undefined;
    vi.useFakeTimers();
    try {
      h = coldRestoredSession(async () => ({ tokensBefore: 120_000 }));
      const running = h.run();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(running).resolves.toEqual({ result: { tokensBefore: 120_000 } });
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.order).toEqual(['release', 'handle.close']);
    } finally {
      vi.useRealTimers();
      await h?.session.close().catch(() => undefined);
    }
  });

  it('starts the completion wait after a slow compaction returns and accepts events pushed shortly after', async () => {
    let h: ReturnType<typeof coldRestoredSession> | undefined;
    vi.useFakeTimers();
    try {
      h = coldRestoredSession(async (push) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
        setTimeout(() => { push(boundary()); push(doneStatus()); }, 10);
        return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
      });
      h.session.onEvent((event) => {
        if (event.type === 'compact_boundary') h!.order.push('boundary');
        else if (event.type === 'status' && (event.data as { isRunning?: unknown }).isRunning === false) h!.order.push('done-status');
      });
      const running = h.run();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.warn).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_010);
      await expect(running).resolves.toEqual({ result: { tokensBefore: 120_000, estimatedTokensAfter: 30_000 } });
      expect(h.warn).not.toHaveBeenCalled();
      expect(h.order).toEqual(['boundary', 'done-status', 'release', 'handle.close']);
      await vi.advanceTimersByTimeAsync(50);
      expect(h.order).toEqual(['boundary', 'done-status', 'release', 'handle.close']);
    } finally {
      vi.useRealTimers();
      await h?.session.close().catch(() => undefined);
    }
  });

  it.each(['fails', 'returns noop'])('does not warn about missing completion events when a slow compaction $name', async (name) => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    let h: ReturnType<typeof coldRestoredSession> | undefined;
    vi.useFakeTimers();
    try {
      h = coldRestoredSession(async (): Promise<ManualCompactResult> => {
        await slow;
        if (name === 'fails') throw new Error('compaction failed');
        return { noop: true };
      });
      const running = h.run();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(h.release).not.toHaveBeenCalled();
      finish();
      if (name === 'fails') await expect(running).rejects.toThrow('compaction failed');
      else await expect(running).resolves.toEqual({ result: { noop: true } });
      expect(h.warn).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.order).toEqual(['release', 'handle.close']);
    } finally {
      vi.useRealTimers();
      await h?.session.close().catch(() => undefined);
    }
  });

  it('ignores a Done status before the boundary and waits for the Done status after it', async () => {
    let h: ReturnType<typeof coldRestoredSession> | undefined;
    vi.useFakeTimers();
    try {
      h = coldRestoredSession(async (push) => {
        push({ type: 'status', turnScope: 'background', data: { status: 'Done', isRunning: false, contextTokens: 120_000 } });
        push(boundary());
        setTimeout(() => push(doneStatus()), 20);
        return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
      });
      h.session.onEvent((event) => {
        if (event.type === 'compact_boundary') h!.order.push('boundary');
        else if (event.type === 'status' && (event.data as { isRunning?: unknown }).isRunning === false) {
          const tokens = (event.data as { contextTokens?: unknown }).contextTokens;
          h!.order.push(`done-status:${tokens}`);
        }
      });
      const running = h.run();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.order).toEqual(['done-status:120000', 'boundary']);
      expect(h.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      await expect(running).resolves.toEqual({ result: { tokensBefore: 120_000, estimatedTokensAfter: 30_000 } });
      expect(h.order).toEqual(['done-status:120000', 'boundary', 'done-status:30000', 'release', 'handle.close']);
      await vi.advanceTimersByTimeAsync(50);
      expect(h.order).toEqual(['done-status:120000', 'boundary', 'done-status:30000', 'release', 'handle.close']);
    } finally {
      vi.useRealTimers();
      await h?.session.close().catch(() => undefined);
    }
  });

  it('passes the saved current reading and window from the task row to a cold-restored ACP compaction', async () => {
    let reading: unknown;
    const h = coldRestoredSession(async (push, saved) => {
      reading = saved;
      push(boundary());
      push(doneStatus());
      return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
    }, { contextTokens: 120_000, contextWindow: 1_000_000 });
    try {
      await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 120_000, estimatedTokensAfter: 30_000 } });
      expect(reading).toEqual({ contextTokens: 120_000, contextWindow: 1_000_000 });
    } finally {
      await h.session.close().catch(() => undefined);
    }
  });
});
