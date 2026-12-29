import { describe, expect, it, vi } from 'vitest';

import {
  AGENT_PREWARM_MAX_WARM,
  AGENT_PREWARM_MAX_WARM_CAP,
  createAgentPrewarmer,
  isAgentPrewarmEligible,
  resolveAgentPrewarmMaxWarm,
  type AgentPrewarmDeps,
  type AgentPrewarmSessionRow,
} from '../agentPrewarm.js';

const GIB = 1024 * 1024 * 1024;

function harness(opts: { maxWarm?: number; totalMemBytes?: number } = { maxWarm: 2 }) {
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const closeIfUnused = vi.fn<AgentPrewarmDeps['closeIfUnused']>(async () => {});
  const info = vi.fn();
  const warn = vi.fn();
  const liveRuntimes = new Set<string>();
  const closedRuntimes = new Set<string>();
  const start = vi.fn<AgentPrewarmDeps['start']>(async (sessionId) => {
    liveRuntimes.add(sessionId);
    return true;
  });
  const prewarmer = createAgentPrewarmer(
    {
      start,
      isLive: (sessionId) => liveRuntimes.has(sessionId) && !closedRuntimes.has(sessionId),
      closeIfUnused,
      setTimer: (fn) => {
        const id = ++nextTimer;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => timers.delete(id as number),
      log: { info, warn },
    },
    { ...opts, idleMs: 1_000 },
  );
  const fireAll = () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const fn of pending) fn();
  };
  return { prewarmer, start, closeIfUnused, fireAll, timers, liveRuntimes, closedRuntimes, info, warn };
}

describe('resolveAgentPrewarmMaxWarm', () => {
  it.each([
    { label: '8 GiB laptop', bytes: 8 * GIB, expected: 2 },
    { label: '16 GiB Windows with iGPU reservation', bytes: 15.2 * GIB, expected: 2 },
    { label: '16 GiB Mac', bytes: 16 * GIB, expected: 2 },
    { label: '18 GiB Mac', bytes: 18 * GIB, expected: 2 },
    { label: '24 GiB Windows with iGPU reservation', bytes: 23.2 * GIB, expected: 3 },
    { label: '24 GiB Mac', bytes: 24 * GIB, expected: 3 },
    { label: '32 GiB Windows with iGPU reservation', bytes: 31.4 * GIB, expected: 3 },
    { label: '32 GiB Mac', bytes: 32 * GIB, expected: 3 },
    { label: '36 GiB Mac', bytes: 36 * GIB, expected: 3 },
    { label: '48 GiB Windows with iGPU reservation', bytes: 47 * GIB, expected: 4 },
    { label: '48 GiB Mac', bytes: 48 * GIB, expected: 4 },
    { label: '64 GiB workstation', bytes: 64 * GIB, expected: 4 },
    { label: '128 GiB workstation capped at 4', bytes: 128 * GIB, expected: AGENT_PREWARM_MAX_WARM_CAP },
  ])('maps $label to maxWarm=$expected', ({ bytes, expected }) => {
    expect(resolveAgentPrewarmMaxWarm(bytes)).toBe(expected);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'falls back to baseline cap for invalid memory %s',
    (bytes) => {
      expect(resolveAgentPrewarmMaxWarm(bytes)).toBe(AGENT_PREWARM_MAX_WARM);
    },
  );
});

describe('Agent prewarm lifecycle', () => {
  it('keeps at most the newest unused runtimes and closes the oldest on 16 GiB tier', async () => {
    const { prewarmer, closeIfUnused, info } = harness({ totalMemBytes: 16 * GIB });
    expect(prewarmer.maxWarm()).toBe(2);
    for (const id of ['a', 'b', 'c']) await prewarmer.request(id, {});
    expect(prewarmer.warmSessionIds()).toEqual(['b', 'c']);
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['a']);
    expect(info).toHaveBeenCalledWith('agent prewarm started', { sessionId: 'a', warm: 1, maxWarm: 2 });
  });

  it('scales warm pool to 3 on 24-36 GiB hosts without evicting the 3rd task', async () => {
    const { prewarmer, closeIfUnused } = harness({ totalMemBytes: 32 * GIB });
    expect(prewarmer.maxWarm()).toBe(3);
    for (const id of ['a', 'b', 'c']) await prewarmer.request(id, {});
    expect(prewarmer.warmSessionIds()).toEqual(['a', 'b', 'c']);
    expect(closeIfUnused).not.toHaveBeenCalled();

    await prewarmer.request('d', {});
    expect(prewarmer.warmSessionIds()).toEqual(['b', 'c', 'd']);
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['a']);
  });

  it('scales warm pool to 4 on >=48 GiB hosts and caps at 4', async () => {
    const { prewarmer, closeIfUnused } = harness({ totalMemBytes: 64 * GIB });
    expect(prewarmer.maxWarm()).toBe(4);
    for (const id of ['a', 'b', 'c', 'd']) await prewarmer.request(id, {});
    expect(prewarmer.warmSessionIds()).toEqual(['a', 'b', 'c', 'd']);
    expect(closeIfUnused).not.toHaveBeenCalled();

    await prewarmer.request('e', {});
    expect(prewarmer.warmSessionIds()).toEqual(['b', 'c', 'd', 'e']);
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['a']);
  });

  it('promotes a revisited warm session to MRU so the truly oldest session is evicted', async () => {
    const { prewarmer, closeIfUnused, start } = harness({ totalMemBytes: 32 * GIB });
    for (const id of ['a', 'b', 'c']) await prewarmer.request(id, {});
    await expect(prewarmer.request('a', {})).resolves.toBe('warm');
    expect(start).toHaveBeenCalledTimes(3);
    expect(prewarmer.warmSessionIds()).toEqual(['b', 'c', 'a']);

    await prewarmer.request('d', {});
    expect(prewarmer.warmSessionIds()).toEqual(['c', 'a', 'd']);
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['b']);
  });

  it('frees a warm pool slot when a prewarmed session is taken over by send', async () => {
    const { prewarmer, closeIfUnused } = harness({ totalMemBytes: 32 * GIB });
    for (const id of ['a', 'b', 'c']) await prewarmer.request(id, {});
    prewarmer.markUsed('a');
    await prewarmer.request('d', {});
    expect(prewarmer.warmSessionIds()).toEqual(['b', 'c', 'd']);
    expect(closeIfUnused).not.toHaveBeenCalled();
  });

  it('does not evict the warm pool for a live session outside the pool', async () => {
    const { prewarmer, closeIfUnused } = harness({ totalMemBytes: 32 * GIB });
    for (const id of ['a', 'b', 'c']) await prewarmer.request(id, {});
    prewarmer.markUsed('a');
    await prewarmer.request('d', {});

    await expect(prewarmer.request('a', {})).resolves.toBe('warm');
    expect(prewarmer.warmSessionIds()).toEqual(['b', 'c', 'd']);
    expect(closeIfUnused).not.toHaveBeenCalled();
  });

  it('closes an unused runtime after the idle window but never one a send has used', async () => {
    const { prewarmer, closeIfUnused, fireAll, start } = harness();
    await prewarmer.request('idle', {});
    await prewarmer.request('used', {});
    await expect(prewarmer.request('idle', {})).resolves.toBe('warm');
    prewarmer.markUsed('used');
    fireAll();
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(2);
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['idle']);
    expect(prewarmer.warmSessionIds()).toEqual([]);
  });

  it('starts again when the warm runtime was closed by a settings change, without closing anything', async () => {
    const { prewarmer, start, closeIfUnused, closedRuntimes } = harness();
    await prewarmer.request('a', {});
    closedRuntimes.add('a');
    const next = prewarmer.request('a', { model: 'new' });
    closedRuntimes.delete('a');
    await expect(next).resolves.toBe('started');
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]).toEqual(['a', { model: 'new' }]);
    expect(closeIfUnused).not.toHaveBeenCalled();
    expect(prewarmer.warmSessionIds()).toEqual(['a']);
  });

  it('does not track a task whose runtime was not started by prewarm', async () => {
    const { prewarmer, start, timers } = harness();
    start.mockResolvedValueOnce(false);
    start.mockRejectedValueOnce(new Error('credential switch busy'));
    await expect(prewarmer.request('live', {})).resolves.toBe('skipped');
    await expect(prewarmer.request('broken', {})).resolves.toBe('skipped');
    expect(prewarmer.warmSessionIds()).toEqual([]);
    expect(timers.size).toBe(0);
  });

  it('deduplicates concurrent prewarm requests for the same session', async () => {
    const { prewarmer, start } = harness({ totalMemBytes: 32 * GIB });
    let finish!: (started: boolean) => void;
    start.mockImplementationOnce(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const first = prewarmer.request('same', {});
    const second = prewarmer.request('same', {});
    expect(second).toBe(first);
    expect(start).toHaveBeenCalledTimes(1);
    finish(true);
    await expect(first).resolves.toBe('started');
    expect(prewarmer.warmSessionIds()).toEqual(['same']);
  });

  it('does not hand a runtime to idle reclaim when a send took it over while it was starting', async () => {
    const { prewarmer, closeIfUnused, fireAll, start, timers } = harness();
    let finishStart!: (started: boolean) => void;
    start.mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishStart = resolve)));
    const pending = prewarmer.request('racing', {});
    prewarmer.markUsed('racing');
    finishStart(true);
    await pending;
    expect(prewarmer.warmSessionIds()).toEqual([]);
    expect(timers.size).toBe(0);
    fireAll();
    await Promise.resolve();
    expect(closeIfUnused).not.toHaveBeenCalled();
    await prewarmer.request('racing', {});
    expect(prewarmer.warmSessionIds()).toEqual(['racing']);
  });

  it('counts runtimes that are still starting against the dynamic cap', async () => {
    const { prewarmer, start } = harness({ totalMemBytes: 32 * GIB });
    const finish: Array<(started: boolean) => void> = [];
    start.mockImplementation(() => new Promise<boolean>((resolve) => finish.push(resolve)));
    const outcomes = ['a', 'b', 'c', 'd', 'e'].map((id) => prewarmer.request(id, {}));
    expect(start).toHaveBeenCalledTimes(3);
    await expect(outcomes[3]).resolves.toBe('skipped');
    await expect(outcomes[4]).resolves.toBe('skipped');
    finish.forEach((resolve) => resolve(true));
    await Promise.all(outcomes);
    expect(prewarmer.warmSessionIds()).toEqual(['a', 'b', 'c']);
  });

  it('clears all tracked warm timers on reset', async () => {
    const { prewarmer, timers } = harness({ totalMemBytes: 32 * GIB });
    for (const id of ['a', 'b', 'c']) await prewarmer.request(id, {});
    expect(timers.size).toBe(3);
    prewarmer.reset();
    expect(prewarmer.warmSessionIds()).toEqual([]);
    expect(timers.size).toBe(0);
  });

  describe('eligibility', () => {
    const row = (patch: Partial<AgentPrewarmSessionRow> = {}): AgentPrewarmSessionRow => ({
      status: 'active',
      source: 'desktop',
      workingDir: '/repo',
      remoteHostId: null,
      agentDeviceId: null,
      orcaRole: null,
      ...patch,
    });

    it.each([
      { source: 'desktop' },
      { source: 'user' },
      { source: 'plugin' },
      { source: 'side-chat' },
      { source: null },
      { orcaRole: 'lead' },
    ])('prewarms eligible local session %o', (patch) => {
      expect(isAgentPrewarmEligible(row(patch))).toBe(true);
    });

    it.each([
      { status: 'archived' },
      { status: 'deleted' },
      { source: 'scheduler' },
      { source: 'bot' },
      { source: 'review' },
      { source: 'plugin-page' },
      { workingDir: null },
      { remoteHostId: 'ssh-1' },
      { agentDeviceId: 'other-computer' },
      { orcaRole: 'worker' },
    ])('skips %o', (patch) => {
      expect(isAgentPrewarmEligible(row(patch))).toBe(false);
    });

    it('skips a missing task', () => {
      expect(isAgentPrewarmEligible(undefined)).toBe(false);
    });
  });

  it('lets a send that arrives while the close is queued keep the runtime', async () => {
    const { prewarmer, closeIfUnused, fireAll } = harness();
    let stillUnused!: () => boolean;
    closeIfUnused.mockImplementationOnce(async (_id, check) => {
      stillUnused = check;
    });
    await prewarmer.request('racing', {});
    fireAll();
    await Promise.resolve();
    expect(stillUnused()).toBe(true);
    prewarmer.markUsed('racing');
    expect(stillUnused()).toBe(false);
  });

  it('prunes externally closed warm entries before evicting a live prewarmed runtime', async () => {
    const { prewarmer, closeIfUnused, closedRuntimes, timers } = harness({ maxWarm: 2 });
    await prewarmer.request('a', {});
    await prewarmer.request('b', {});
    closedRuntimes.add('b');

    await expect(prewarmer.request('c', {})).resolves.toBe('started');
    expect(closeIfUnused).not.toHaveBeenCalled();
    expect(prewarmer.warmSessionIds()).toEqual(['a', 'c']);
    expect(timers.size).toBe(2);
  });

  it('forgets a closed session immediately and cancels its idle timer', async () => {
    const { prewarmer, closeIfUnused, fireAll, timers } = harness({ maxWarm: 2 });
    await prewarmer.request('a', {});
    await prewarmer.request('b', {});
    expect(timers.size).toBe(2);

    prewarmer.forget('a');
    expect(prewarmer.warmSessionIds()).toEqual(['b']);
    expect(timers.size).toBe(1);

    fireAll();
    await Promise.resolve();
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['b']);
  });

  it('invalidates in-flight starts on reset without blocking new capacity or leaking timers', async () => {
    const { prewarmer, start, closeIfUnused, liveRuntimes, timers } = harness({ maxWarm: 2 });
    const pendingStarts = new Map<string, (started: boolean) => void>();
    start
      .mockImplementationOnce((id) => new Promise<boolean>((resolve) => {
        pendingStarts.set(id, (started) => {
          if (started) liveRuntimes.add(id);
          resolve(started);
        });
      }))
      .mockImplementationOnce((id) => new Promise<boolean>((resolve) => {
        pendingStarts.set(id, (started) => {
          if (started) liveRuntimes.add(id);
          resolve(started);
        });
      }));

    const staleA = prewarmer.request('a', { epoch: 1 });
    const staleB = prewarmer.request('b', { epoch: 1 });
    prewarmer.reset();

    await expect(prewarmer.request('c', { epoch: 2 })).resolves.toBe('started');
    await expect(prewarmer.request('a', { epoch: 2 })).resolves.toBe('started');
    expect(start).toHaveBeenCalledTimes(4);
    expect(prewarmer.warmSessionIds()).toEqual(['c', 'a']);
    expect(timers.size).toBe(2);

    const releaseChecks: Array<{ id: string; stillUnused: boolean }> = [];
    closeIfUnused.mockImplementation(async (id, check) => {
      releaseChecks.push({ id, stillUnused: check() });
    });

    pendingStarts.get('a')!(true);
    pendingStarts.get('b')!(true);
    await expect(staleA).resolves.toBe('skipped');
    await expect(staleB).resolves.toBe('skipped');
    await Promise.resolve();

    expect(prewarmer.warmSessionIds()).toEqual(['c', 'a']);
    expect(timers.size).toBe(2);
    expect(releaseChecks).toEqual([{ id: 'b', stillUnused: true }]);
  });

  it('does not close a session whose stale pre-reset start settles after markUsed in the new epoch', async () => {
    const { prewarmer, start, closeIfUnused, liveRuntimes, timers } = harness({ maxWarm: 2 });
    let finishStale!: (started: boolean) => void;
    start.mockImplementationOnce((id) => new Promise<boolean>((resolve) => {
      finishStale = (started) => {
        if (started) liveRuntimes.add(id);
        resolve(started);
      };
    }));

    const stale = prewarmer.request('reused', {});
    prewarmer.reset();
    prewarmer.markUsed('reused');

    finishStale(true);
    await stale;
    await Promise.resolve();

    expect(closeIfUnused).not.toHaveBeenCalled();
    expect(prewarmer.warmSessionIds()).toEqual([]);
    expect(timers.size).toBe(0);
  });

  it('invalidates in-flight releases on reset and isolates overlapping release tokens', async () => {
    const { prewarmer, closeIfUnused, closedRuntimes, fireAll } = harness({ maxWarm: 2 });
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    let firstStillUnused!: () => boolean;
    let secondStillUnused!: () => boolean;
    closeIfUnused
      .mockImplementationOnce(async (_id, check) => {
        firstStillUnused = check;
        await new Promise<void>((resolve) => {
          finishFirst = resolve;
        });
      })
      .mockImplementationOnce(async (_id, check) => {
        secondStillUnused = check;
        await new Promise<void>((resolve) => {
          finishSecond = resolve;
        });
      });

    await prewarmer.request('a', {});
    fireAll();
    expect(firstStillUnused()).toBe(true);

    closedRuntimes.add('a');
    await prewarmer.request('a', {});
    closedRuntimes.delete('a');
    fireAll();
    expect(firstStillUnused()).toBe(false);
    expect(secondStillUnused()).toBe(true);

    finishFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(secondStillUnused()).toBe(true);

    prewarmer.reset();
    expect(secondStillUnused()).toBe(false);
    finishSecond();
    await Promise.resolve();
  });

  it('reclaims a stale pre-reset start when a serialized replacement skips because the runtime is already live', async () => {
    const { prewarmer, start, closeIfUnused, liveRuntimes, timers } = harness({ maxWarm: 2 });
    let lockChain = Promise.resolve();
    const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = lockChain.then(fn, fn);
      lockChain = next.then(() => {}, () => {});
      return next;
    };
    let finishStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      finishStale = resolve;
    });
    start.mockImplementation((id) => withLock(async () => {
      if (liveRuntimes.has(id)) return false;
      if (start.mock.calls.length === 1) await staleGate;
      liveRuntimes.add(id);
      return true;
    }));
    closeIfUnused.mockImplementation((id, stillUnused) => withLock(async () => {
      if (!stillUnused()) return;
      liveRuntimes.delete(id);
    }));

    const stale = prewarmer.request('locked', { epoch: 1 });
    prewarmer.reset();
    const replacement = prewarmer.request('locked', { epoch: 2 });

    finishStale();
    await expect(stale).resolves.toBe('skipped');
    await expect(replacement).resolves.toBe('skipped');
    await lockChain;

    expect(closeIfUnused).toHaveBeenCalledTimes(1);
    expect(closeIfUnused.mock.calls[0]?.[0]).toBe('locked');
    expect(liveRuntimes.has('locked')).toBe(false);
    expect(prewarmer.warmSessionIds()).toEqual([]);
    expect(timers.size).toBe(0);
  });

  it('reclaims a stale start if the replacement request throws, unless marked used first', async () => {
    const { prewarmer, start, closeIfUnused, liveRuntimes } = harness({ maxWarm: 2 });
    let finishStale!: (started: boolean) => void;
    let rejectReplacement!: (error: Error) => void;
    start
      .mockImplementationOnce((id) => new Promise<boolean>((resolve) => {
        finishStale = (started) => {
          if (started) liveRuntimes.add(id);
          resolve(started);
        };
      }))
      .mockImplementationOnce(() => new Promise<boolean>((_resolve, reject) => {
        rejectReplacement = reject;
      }));

    const stale = prewarmer.request('a', {});
    prewarmer.reset();
    const replacement = prewarmer.request('a', {});

    finishStale(true);
    await expect(stale).resolves.toBe('skipped');
    expect(closeIfUnused).not.toHaveBeenCalled();

    rejectReplacement(new Error('replacement failed'));
    await expect(replacement).resolves.toBe('skipped');
    await Promise.resolve();
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['a']);

    const { prewarmer: p2, start: start2, closeIfUnused: close2, liveRuntimes: live2 } = harness({ maxWarm: 2 });
    let finishStale2!: (started: boolean) => void;
    let finishReplacement2!: (started: boolean) => void;
    start2
      .mockImplementationOnce((id) => new Promise<boolean>((resolve) => {
        finishStale2 = (started) => {
          if (started) live2.add(id);
          resolve(started);
        };
      }))
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => {
        finishReplacement2 = resolve;
      }));

    const stale2 = p2.request('b', {});
    p2.reset();
    const replacement2 = p2.request('b', {});
    finishStale2(true);
    await expect(stale2).resolves.toBe('skipped');
    p2.markUsed('b');
    finishReplacement2(false);
    await expect(replacement2).resolves.toBe('skipped');
    await Promise.resolve();
    expect(close2).not.toHaveBeenCalled();
  });

  it('forwards deferred stale reclamation across chained resets until a replacement skips or arms', async () => {
    const { prewarmer, start, closeIfUnused, liveRuntimes, closedRuntimes } = harness({ maxWarm: 2 });
    const resolvers: Array<(started: boolean) => void> = [];
    start.mockImplementation((id) => new Promise<boolean>((resolve) => {
      resolvers.push((started) => {
        if (started) liveRuntimes.add(id);
        resolve(started);
      });
    }));

    const first = prewarmer.request('chained', { epoch: 1 });
    prewarmer.reset();
    const second = prewarmer.request('chained', { epoch: 2 });
    resolvers[0]!(true);
    await expect(first).resolves.toBe('skipped');

    prewarmer.reset();
    closedRuntimes.add('chained');
    const third = prewarmer.request('chained', { epoch: 3 });
    closedRuntimes.delete('chained');
    resolvers[1]!(false);
    await expect(second).resolves.toBe('skipped');
    expect(closeIfUnused).not.toHaveBeenCalled();

    resolvers[2]!(false);
    await expect(third).resolves.toBe('skipped');
    await Promise.resolve();
    expect(closeIfUnused.mock.calls.map(([id]) => id)).toEqual(['chained']);
  });
});
