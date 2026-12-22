import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  acquireImAccountBoundary,
  activateImAccountBoundary,
  isImAccountGenerationCurrent,
  captureImAccountGeneration,
  deactivateImAccountBoundary,
  runInImAccountGeneration,
  waitForImAccountGenerationIdle,
} from '../accountBoundary';
import { bindImRuntimePorts, readImRuntimePorts, type ImRuntimePorts } from '../shared/runtimePorts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('IM account boundary', () => {
  afterEach(() => {
    deactivateImAccountBoundary();
    activateImAccountBoundary();
  });

  it('retires deferred ports on account switch without waiting for stale holders', () => {
    const first = acquireImAccountBoundary('A');
    const onUnbind = vi.fn();
    const unbind = bindImRuntimePorts({} as ImRuntimePorts, { key: 'A', onUnbind });
    unbind();
    expect(onUnbind).not.toHaveBeenCalled();
    const next = acquireImAccountBoundary('B');
    expect(onUnbind).toHaveBeenCalledTimes(1);
    expect(readImRuntimePorts).toThrow('IM runtime is not ready');
    first.release();
    next.release();
    expect(onUnbind).toHaveBeenCalledTimes(1);
  });

  it('never clears replacement ports or their indexes when a deferred cleanup runs', () => {
    const first = acquireImAccountBoundary('A');
    const stale = vi.fn();
    const unbind = bindImRuntimePorts({} as ImRuntimePorts, { key: 'A', onUnbind: stale });
    unbind();
    const replacement = {} as ImRuntimePorts;
    const reset = vi.fn();
    const close = bindImRuntimePorts(replacement, { key: 'B', onUnbind: reset });
    const next = acquireImAccountBoundary('B');
    first.release();
    unbind();
    expect(readImRuntimePorts()).toBe(replacement);
    expect(stale).not.toHaveBeenCalled();
    close();
    expect(reset).not.toHaveBeenCalled();
    next.release();
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('retains queued work until the final distinct holder releases', async () => {
    deactivateImAccountBoundary();
    const a = acquireImAccountBoundary('A');
    const b = acquireImAccountBoundary('A');
    expect(a.generation).toBe(b.generation);
    const work = runInImAccountGeneration(a.generation, async () => 'delivered');
    a.release();
    a.release();
    await expect(work).resolves.toBe('delivered');
    expect(captureImAccountGeneration()).toBe(b.generation);
    const late = runInImAccountGeneration(b.generation, async () => 'late');
    b.release();
    expect(captureImAccountGeneration()).toBeNull();
    await expect(late).rejects.toMatchObject({ code: 'IM_ACCOUNT_SCOPE_CLOSED' });
  });

  it.each(['switch', 'deactivate'])('fences all pending work and stale releases on %s', async change => {
    const first = acquireImAccountBoundary('A');
    const second = acquireImAccountBoundary('A');
    const work = runInImAccountGeneration(first.generation, async () => 'stale');
    if (change === 'deactivate') {
      deactivateImAccountBoundary();
      expect(captureImAccountGeneration()).toBeNull();
    }
    const live = acquireImAccountBoundary(change === 'switch' ? 'B' : 'A');
    expect(isImAccountGenerationCurrent(first.generation)).toBe(false);
    await expect(work).rejects.toMatchObject({ code: 'IM_ACCOUNT_SCOPE_CLOSED' });
    first.release();
    expect(captureImAccountGeneration()).toBe(live.generation);
    live.release();
    expect(captureImAccountGeneration()).toBeNull();
    activateImAccountBoundary();
    const resumed = captureImAccountGeneration();
    second.release();
    expect(captureImAccountGeneration()).toBe(resumed);
  });

  it('rejects queued work whose generation closed before execution', async () => {
    const token = captureImAccountGeneration();
    expect(token).not.toBeNull();
    const operation = vi.fn(async () => undefined);

    const work = runInImAccountGeneration(token!, operation);
    deactivateImAccountBoundary();

    await expect(work).rejects.toMatchObject({ code: 'IM_ACCOUNT_SCOPE_CLOSED' });
    expect(operation).not.toHaveBeenCalled();
  });

  it('drains a handler admitted by the closing account before teardown continues', async () => {
    const gate = deferred();
    const token = captureImAccountGeneration();
    expect(token).not.toBeNull();
    let started = false;
    const work = runInImAccountGeneration(token!, async () => {
      started = true;
      await gate.promise;
    });
    await vi.waitFor(() => expect(started).toBe(true));

    deactivateImAccountBoundary();
    let drained = false;
    const draining = waitForImAccountGenerationIdle(token!).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    gate.resolve();
    await work;
    await draining;
    expect(drained).toBe(true);
  });
});
