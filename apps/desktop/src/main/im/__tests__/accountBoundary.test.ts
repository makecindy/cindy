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
