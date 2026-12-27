import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createCommandConcurrencyGate,
  type CommandConcurrencyGate,
} from '../command-concurrency-gate';

const silentLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function makeGate(opts?: {
  limit?: () => number;
  queueWaitMaxMs?: number;
  runningTtlMs?: number;
}): { gate: CommandConcurrencyGate; setLimit: (n: number) => void } {
  let limit = 2;
  const gate = createCommandConcurrencyGate({
    readMaxConcurrent: opts?.limit ?? (() => limit),
    log: silentLog,
    queueWaitMaxMs: opts?.queueWaitMaxMs,
    runningTtlMs: opts?.runningTtlMs,
  });
  return { gate, setLimit: (n) => (limit = n) };
}

async function settled(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('command concurrency gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('reserves a slot under load and drains blocked builds in order on recovery without preempting work', async () => {
    let heavy = 2;
    const gate = createCommandConcurrencyGate({ readMaxConcurrent: () => ({ total: 2, heavy }), log: silentLog });
    const build = (id: string, signal?: AbortSignal) => gate.acquire({ toolUseId: id, sessionId: id, heavy: true, signal });
    await build('a');
    await build('b');
    heavy = 1;
    const cancelled = new AbortController();
    const queued = build('c', cancelled.signal);
    const next = build('d');
    const light = gate.acquire({ toolUseId: 'read', sessionId: 'e' });
    expect(gate.snapshot()).toEqual({ running: 2, queued: 3 });
    gate.release('a', 'done');
    await expect(light).resolves.toBe('queued');
    cancelled.abort();
    await expect(queued).resolves.toBe('aborted');
    gate.release('read', 'done');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 1 });
    await expect(gate.acquire({ toolUseId: 'ls', sessionId: 'f' })).resolves.toBe('immediate');
    gate.release('ls', 'done');
    heavy = 2;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(next).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });
    gate.releaseSession('b', 'done');
    gate.releaseSession('d', 'done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('admits immediately while under the limit', async () => {
    const { gate } = makeGate();
    await expect(gate.acquire({ toolUseId: 'a', sessionId: 's1' })).resolves.toBe('immediate');
    await expect(gate.acquire({ toolUseId: 'b', sessionId: 's1' })).resolves.toBe('immediate');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });
  });

  it('admits everything without queueing when limit is 0 (unlimited)', async () => {
    const { gate, setLimit } = makeGate();
    setLimit(0);
    for (let i = 0; i < 10; i += 1) {
      await expect(gate.acquire({ toolUseId: `t${i}`, sessionId: 's1' })).resolves.toBe(
        'immediate',
      );
    }
    expect(gate.snapshot()).toEqual({ running: 10, queued: 0 });
  });

  it('queues over-limit commands and admits them FIFO on release', async () => {
    const { gate } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });

    const admissions: string[] = [];
    const c = gate.acquire({ toolUseId: 'c', sessionId: 's2' }).then((r) => {
      admissions.push(`c:${r}`);
      return r;
    });
    const d = gate.acquire({ toolUseId: 'd', sessionId: 's2' }).then((r) => {
      admissions.push(`d:${r}`);
      return r;
    });
    expect(gate.snapshot()).toEqual({ running: 2, queued: 2 });

    gate.release('a', 'test');
    await settled();
    expect(admissions).toEqual(['c:queued']);
    expect(gate.snapshot()).toEqual({ running: 2, queued: 1 });

    gate.release('b', 'test');
    await settled();
    expect(admissions).toEqual(['c:queued', 'd:queued']);
    await expect(c).resolves.toBe('queued');
    await expect(d).resolves.toBe('queued');
  });

  it('does not let a new command jump a non-empty queue after the limit is raised', async () => {
    const { gate, setLimit } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    const waiting = gate.acquire({ toolUseId: 'c', sessionId: 's1' });
    expect(gate.snapshot().queued).toBe(1);

    setLimit(3);
    const next = gate.acquire({ toolUseId: 'd', sessionId: 's1' });
    await settled();
    await expect(waiting).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 3, queued: 1 });
    gate.release('a', 'test');
    await expect(next).resolves.toBe('queued');
  });

  it('repumps queued waiters within one poll interval after the limit is raised (no acquire/release needed)', async () => {
    const { gate, setLimit } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    const c = gate.acquire({ toolUseId: 'c', sessionId: 's1' });
    const d = gate.acquire({ toolUseId: 'd', sessionId: 's1' });
    expect(gate.snapshot()).toEqual({ running: 2, queued: 2 });

    setLimit(4);
    vi.advanceTimersByTime(1000);
    await expect(c).resolves.toBe('queued');
    await expect(d).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 4, queued: 0 });
  });

  it('repumps everything when the limit is switched to unlimited mid-wait', async () => {
    const { gate, setLimit } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    const waiting = gate.acquire({ toolUseId: 'c', sessionId: 's1' });

    setLimit(0);
    vi.advanceTimersByTime(1000);
    await expect(waiting).resolves.toBe('queued');
    vi.advanceTimersByTime(10_000);
    expect(gate.snapshot()).toEqual({ running: 3, queued: 0 });
  });

  it('fails open with wait-timeout after queueWaitMaxMs', async () => {
    const { gate } = makeGate({ queueWaitMaxMs: 1000 });
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    const waiting = gate.acquire({ toolUseId: 'c', sessionId: 's1' });

    vi.advanceTimersByTime(1001);
    await expect(waiting).resolves.toBe('wait-timeout');
    expect(gate.snapshot()).toEqual({ running: 3, queued: 0 });
    expect(silentLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('timed out'),
      expect.objectContaining({ toolUseId: 'c' }),
    );
  });

  it('resolves aborted when the signal fires while queued, without taking a slot', async () => {
    const { gate } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    const controller = new AbortController();
    const waiting = gate.acquire({
      toolUseId: 'c',
      sessionId: 's1',
      signal: controller.signal,
    });
    controller.abort();
    await expect(waiting).resolves.toBe('aborted');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });
    gate.release('c', 'test');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });
  });

  it('resolves aborted immediately when the signal is already aborted', async () => {
    const { gate } = makeGate();
    const controller = new AbortController();
    controller.abort();
    await expect(
      gate.acquire({ toolUseId: 'a', sessionId: 's1', signal: controller.signal }),
    ).resolves.toBe('aborted');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('release is idempotent and unknown ids are no-ops', async () => {
    const { gate } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    gate.release('a', 'test');
    gate.release('a', 'test');
    gate.release('never-acquired', 'test');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('releasing a queued id (e.g. PermissionDenied while waiting) cancels the wait', async () => {
    const { gate } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    const waiting = gate.acquire({ toolUseId: 'c', sessionId: 's1' });
    gate.release('c', 'permission-denied');
    await expect(waiting).resolves.toBe('aborted');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });
  });

  it('releaseSession clears running slots and cancels queued waiters of that session', async () => {
    const { gate } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's2' });
    const s1Waiter = gate.acquire({ toolUseId: 'c', sessionId: 's1' });
    const s2Waiter = gate.acquire({ toolUseId: 'd', sessionId: 's2' });

    gate.releaseSession('s1', 'session-end');
    await settled();
    await expect(s1Waiter).resolves.toBe('aborted');
    await expect(s2Waiter).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });
  });

  it('reclaims stale running slots after the TTL (lost release events)', async () => {
    const { gate } = makeGate({ runningTtlMs: 60_000 });
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });

    vi.advanceTimersByTime(61_000);
    await expect(gate.acquire({ toolUseId: 'c', sessionId: 's1' })).resolves.toBe('immediate');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
    expect(silentLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('stale slot'),
      expect.objectContaining({ toolUseId: 'a' }),
    );
  });

  it('treats a throwing limit reader as unlimited (fail-open)', async () => {
    const { gate } = makeGate({
      limit: () => {
        throw new Error('boom');
      },
    });
    for (let i = 0; i < 5; i += 1) {
      await expect(gate.acquire({ toolUseId: `t${i}`, sessionId: 's1' })).resolves.toBe(
        'immediate',
      );
    }
    expect(gate.snapshot()).toEqual({ running: 5, queued: 0 });
  });

  it('lowering the limit mid-flight blocks new admissions until running drains below it', async () => {
    const { gate, setLimit } = makeGate();
    setLimit(3);
    await gate.acquire({ toolUseId: 'a', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 's1' });
    await gate.acquire({ toolUseId: 'c', sessionId: 's1' });

    setLimit(1);
    const waiting = gate.acquire({ toolUseId: 'd', sessionId: 's1' });
    expect(gate.snapshot()).toEqual({ running: 3, queued: 1 });
    gate.release('a', 'test');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 1 });
    gate.release('b', 'test');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 1 });
    gate.release('c', 'test');
    await expect(waiting).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
  });

  it('release with expectedSessionId refuses to release slots or waiters owned by another scope', async () => {
    const { gate } = makeGate();
    await gate.acquire({ toolUseId: 'a', sessionId: 'query-1' });
    await gate.acquire({ toolUseId: 'b', sessionId: 'query-2' });
    const waiting = gate.acquire({ toolUseId: 'c', sessionId: 'query-2' });
    expect(gate.snapshot()).toEqual({ running: 2, queued: 1 });

    gate.release('b', 'stale-release', 'query-1');
    gate.release('c', 'stale-release', 'query-1');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 1 });

    gate.release('b', 'tool-result', 'query-2');
    await expect(waiting).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });

    gate.release('c', 'tool-result', 'query-2');
    gate.release('a', 'tool-result', 'query-1');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('releaseSession with mainThreadOnly preserves active subagent slots in the same scope', async () => {
    const { gate } = makeGate({ limit: () => 2 });
    await gate.acquire({ toolUseId: 'main-1', sessionId: 'query-1' });
    await gate.acquire({ toolUseId: 'sub-1', sessionId: 'query-1', subagentId: 'agent-1' });
    const mainQueued = gate.acquire({ toolUseId: 'main-2', sessionId: 'query-1' });
    const subQueued = gate.acquire({ toolUseId: 'sub-2', sessionId: 'query-1', subagentId: 'agent-1' });
    expect(gate.snapshot()).toEqual({ running: 2, queued: 2 });

    gate.releaseSession('query-1', 'turn-end', { mainThreadOnly: true });
    await settled();
    await expect(mainQueued).resolves.toBe('aborted');
    await expect(subQueued).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 2, queued: 0 });

    gate.releaseSession('query-1', 'query-closed');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('isolates identical toolUseIds across distinct scopes during acquire and release', async () => {
    const { gate } = makeGate({ limit: () => 1 });
    await expect(gate.acquire({ toolUseId: 'call_42', sessionId: 'query-1' })).resolves.toBe(
      'immediate',
    );
    const second = gate.acquire({ toolUseId: 'call_42', sessionId: 'query-2' });
    expect(gate.snapshot()).toEqual({ running: 1, queued: 1 });

    gate.release('call_42', 'wrong-scope', 'query-3');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 1 });

    gate.release('call_42', 'tool-result', 'query-1');
    await expect(second).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });

    gate.release('call_42', 'tool-result', 'query-1');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });

    gate.release('call_42', 'tool-result', 'query-2');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('releaseSession with subagentId clears only that subagent without affecting main thread or sibling subagents', async () => {
    const { gate } = makeGate({ limit: () => 3 });
    await gate.acquire({ toolUseId: 'main-1', sessionId: 'query-1' });
    await gate.acquire({ toolUseId: 'sub-a-1', sessionId: 'query-1', subagentId: 'agent-a' });
    await gate.acquire({ toolUseId: 'sub-b-1', sessionId: 'query-1', subagentId: 'agent-b' });
    const subAQueued = gate.acquire({ toolUseId: 'sub-a-2', sessionId: 'query-1', subagentId: 'agent-a' });
    const subBQueued = gate.acquire({ toolUseId: 'sub-b-2', sessionId: 'query-1', subagentId: 'agent-b' });
    expect(gate.snapshot()).toEqual({ running: 3, queued: 2 });

    gate.releaseSession('query-1', 'subagent-ended', { subagentId: 'agent-a' });
    await settled();
    await expect(subAQueued).resolves.toBe('aborted');
    await expect(subBQueued).resolves.toBe('queued');
    expect(gate.snapshot()).toEqual({ running: 3, queued: 0 });

    gate.release('main-1', 'test', 'query-1');
    gate.releaseSession('query-1', 'subagent-ended', { subagentId: 'agent-b' });
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });
});
