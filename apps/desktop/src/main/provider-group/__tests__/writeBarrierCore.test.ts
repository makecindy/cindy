import { describe, expect, it, vi } from 'vitest';

type Barrier = typeof import('../writeBarrierCore.js');
let barrier: Barrier;

async function fresh() {
  // reset-modules: the barrier keeps one freeze and participant registry per process, so every case restarts it
  vi.resetModules();
  barrier = await import('../writeBarrierCore.js');
}

const blocked = /PRECONDITION_FAILED/;

function gate() {
  const opened = Promise.withResolvers<void>();
  return { open: () => opened.resolve(), wait: opened.promise };
}

describe('Desktop provider write barrier', () => {
  it('passes work through unchanged while nobody is draining', async () => {
    await fresh();
    await expect(barrier.runDesktopProviderWork(async () => 42)).resolves.toBe(42);
    expect(barrier.desktopProvidersPaused()).toBe(false);
    expect(() => barrier.assertDesktopProviderOpen()).not.toThrow();
    const guarded = barrier.guardProviderTask(async (a: number, b: number) => a + b);
    await expect(guarded(2, 3)).resolves.toBe(5);
  });

  it('refuses new outside work once frozen and reopens on resume', async () => {
    await fresh();
    const freeze = barrier.freezeDesktopProviders();
    expect(barrier.desktopProvidersPaused()).toBe(true);
    expect(() => barrier.assertDesktopProviderOpen()).toThrow(blocked);
    expect(() => barrier.holdDesktopProviderWork()).toThrow(blocked);
    await expect(barrier.runDesktopProviderWork(async () => 1)).rejects.toThrow(blocked);
    expect(() => barrier.freezeDesktopProviders()).toThrow(blocked);
    freeze.resume();
    expect(barrier.desktopProvidersPaused()).toBe(false);
    await expect(barrier.runDesktopProviderWork(async () => 2)).resolves.toBe(2);
  });

  it('lets work already in flight finish its own nested writes and waits for it to drain', async () => {
    await fresh();
    const step = gate();
    const order: string[] = [];
    const running = barrier.runDesktopProviderWork(async () => {
      await step.wait;
      return barrier.runDesktopProviderWork(async () => { order.push('nested'); return 'done'; });
    });
    const freeze = barrier.freezeDesktopProviders();
    const drained = freeze.drain(new AbortController().signal, () => order.push('verify'));
    await Promise.resolve();
    expect(order).toEqual([]);
    step.open();
    await expect(running).resolves.toBe('done');
    await drained;
    expect(order).toEqual(['nested', 'verify']);
    expect(() => freeze.assertDrained()).not.toThrow();
    freeze.resume();
  });

  it('refuses to freeze from inside provider work', async () => {
    await fresh();
    await barrier.runDesktopProviderWork(async () => {
      expect(() => barrier.freezeDesktopProviders()).toThrow(blocked);
    });
  });

  it('pauses participants after the first drain and restarts them in reverse order on resume', async () => {
    await fresh();
    const events: string[] = [];
    barrier.requireProviderIdle('first', () => events.push('check first'), () => {
      events.push('pause first');
      return () => events.push('restart first');
    });
    barrier.requireProviderIdle('second', () => events.push('check second'), () => {
      events.push('pause second');
      return () => events.push('restart second');
    });
    expect(() => barrier.requireProviderIdle('first', () => {})).toThrow(blocked);
    const freeze = barrier.freezeDesktopProviders();
    expect(() => barrier.requireProviderIdle('third', () => {})).toThrow(blocked);
    await freeze.drain(new AbortController().signal, () => events.push('verify'));
    expect(events).toEqual(['verify', 'pause first', 'pause second', 'check first', 'check second']);
    events.length = 0;
    freeze.assertDrained();
    expect(events).toEqual(['check first', 'check second']);
    events.length = 0;
    freeze.resume();
    expect(events).toEqual(['restart second', 'restart first']);
  });

  it('waits for work a participant pause leaves behind before reporting drained', async () => {
    await fresh();
    const step = gate();
    let tail: Promise<unknown> | undefined;
    barrier.requireProviderIdle('late', () => {}, () => {
      barrier.trackProviderRetirement(tail = step.wait);
      return undefined;
    });
    const freeze = barrier.freezeDesktopProviders();
    let drained = false;
    const draining = freeze.drain(new AbortController().signal, () => {}).then(() => { drained = true; });
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    expect(tail).toBeDefined();
    expect(drained).toBe(false);
    step.open();
    await draining;
    expect(drained).toBe(true);
    freeze.resume();
  });

  it('keeps the barrier closed when a tracked retirement fails', async () => {
    await fresh();
    const failing = Promise.withResolvers<void>();
    barrier.trackProviderRetirement(failing.promise);
    barrier.trackProviderRetirement(null);
    const freeze = barrier.freezeDesktopProviders();
    const draining = freeze.drain(new AbortController().signal, () => {});
    failing.reject(new Error('retire failed'));
    await expect(draining).rejects.toThrow(blocked);
    expect(() => freeze.assertDrained()).toThrow(blocked);
    expect(barrier.desktopProvidersPaused()).toBe(true);
    freeze.resume();
    expect(barrier.desktopProvidersPaused()).toBe(false);
  });

  it('fails the drain when a participant is still busy and does not resume a half-stopped freeze', async () => {
    await fresh();
    let busy = true;
    barrier.requireProviderIdle('busy', () => { if (busy) throw new Error('[PRECONDITION_FAILED] busy'); }, () => () => {});
    const freeze = barrier.freezeDesktopProviders();
    await expect(freeze.drain(new AbortController().signal, () => {})).rejects.toThrow(blocked);
    busy = false;
    expect(() => freeze.assertDrained()).not.toThrow();
    freeze.resume();
  });

  it('stops waiting when the drain is aborted and can still be resumed', async () => {
    await fresh();
    const step = gate();
    const running = barrier.runDesktopProviderWork(() => step.wait);
    const freeze = barrier.freezeDesktopProviders();
    const abort = new AbortController();
    const draining = freeze.drain(abort.signal, () => {});
    abort.abort(new Error('window closed'));
    await expect(draining).rejects.toThrow('window closed');
    freeze.resume();
    step.open();
    await running;
    await expect(barrier.runDesktopProviderWork(async () => 'open')).resolves.toBe('open');
  });

  it('rejects a drain whose verification fails without pausing participants', async () => {
    await fresh();
    const pause = vi.fn(() => undefined);
    barrier.requireProviderIdle('quiet', () => {}, pause);
    const freeze = barrier.freezeDesktopProviders();
    await expect(freeze.drain(new AbortController().signal, () => { throw new Error('[PRECONDITION_FAILED] stale'); }))
      .rejects.toThrow(blocked);
    expect(pause).not.toHaveBeenCalled();
    freeze.resume();
  });

  it('restarts participants already paused when a later pause throws, and resume reopens the barrier', async () => {
    await fresh();
    const events: string[] = [];
    barrier.requireProviderIdle('first', () => {}, () => {
      events.push('pause first');
      return () => events.push('restart first');
    });
    barrier.requireProviderIdle('second', () => {}, () => {
      events.push('pause second');
      return () => events.push('restart second');
    });
    barrier.requireProviderIdle('broken', () => {}, () => { throw new Error('pause failed'); });
    const freeze = barrier.freezeDesktopProviders();
    await expect(freeze.drain(new AbortController().signal, () => {})).rejects.toThrow('pause failed');
    expect(events).toEqual(['pause first', 'pause second', 'restart second', 'restart first']);
    expect(() => freeze.assertDrained()).toThrow(blocked);
    events.length = 0;
    freeze.resume();
    expect(events).toEqual([]);
    expect(barrier.desktopProvidersPaused()).toBe(false);
    await expect(barrier.runDesktopProviderWork(async () => 'open')).resolves.toBe('open');
  });

  it('never completes a hand-over after a retirement fails mid-drain but still resumes Desktop writes', async () => {
    await fresh();
    const failing = Promise.withResolvers<void>();
    const events: string[] = [];
    barrier.requireProviderIdle('late', () => {}, () => {
      barrier.trackProviderRetirement(failing.promise);
      events.push('pause late');
      return () => events.push('restart late');
    });
    const freeze = barrier.freezeDesktopProviders();
    const draining = freeze.drain(new AbortController().signal, () => {});
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    failing.reject(new Error('retire failed'));
    await expect(draining).rejects.toThrow(blocked);
    expect(() => freeze.assertDrained()).toThrow(blocked);
    freeze.resume();
    expect(events).toEqual(['pause late', 'restart late']);
    expect(barrier.desktopProvidersPaused()).toBe(false);
    await expect(barrier.runDesktopProviderWork(async () => 'open')).resolves.toBe('open');
  });

  it('does not let a stale freeze handle resume a newer freeze', async () => {
    await fresh();
    const first = barrier.freezeDesktopProviders();
    first.resume();
    const second = barrier.freezeDesktopProviders();
    expect(() => first.resume()).toThrow(blocked);
    expect(() => first.assertDrained()).toThrow(blocked);
    second.resume();
  });
});
