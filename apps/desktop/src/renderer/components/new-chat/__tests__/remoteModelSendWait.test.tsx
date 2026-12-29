// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  canWaitForRemoteModels,
  REMOTE_MODEL_SETTLE_MS,
  REMOTE_MODEL_WAIT_LIMIT_MS,
  useRemoteModelSendWait,
} from '../remoteModelSendWait';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const BUSY = '[DEVICE_LINK_BUSY] busy';

function setup() {
  const reload = vi.fn().mockResolvedValue(undefined);
  const onReady = vi.fn();
  const onGiveUp = vi.fn();
  const base = { scope: 'draft:mac', blocked: true, waitable: true, settleKey: 'a', reload, onReady, onGiveUp };
  const view = renderHook((props: typeof base) => useRemoteModelSendWait<'queue' | 'steer'>(props), { initialProps: base });
  return { ...view, base, reload, onReady, onGiveUp };
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('canWaitForRemoteModels', () => {
  it.each([
    ['loading', [], true],
    ['error', [BUSY], true],
    ['error', ['[DEVICE_LINK_TIMEOUT] timed out', null], true],
    ['error', [], false],
    ['error', [BUSY, '[ACCESS_REVOKED] denied'], false],
    ['error', ['[DEVICE_LINK_DEVICE_OFFLINE] offline'], false],
    ['ready', [], false],
    ['idle', [], false],
  ] as const)('%s with %j is %s', (status, errors, expected) => {
    expect(canWaitForRemoteModels(status, errors)).toBe(expected);
  });
});

describe('useRemoteModelSendWait', () => {
  it('reloads with growing gaps and sends once after the models settle', async () => {
    const f = setup();
    expect(f.reload).not.toHaveBeenCalled();
    act(() => f.result.current.start('steer'));
    expect(f.result.current.waiting).toBe(true);
    await advance(0);
    expect(f.reload).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(f.reload).toHaveBeenCalledTimes(2);
    await advance(2_999);
    expect(f.reload).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(f.reload).toHaveBeenCalledTimes(3);

    f.rerender({ ...f.base, blocked: false });
    await advance(REMOTE_MODEL_SETTLE_MS - 1);
    f.rerender({ ...f.base, blocked: false, settleKey: 'b' });
    await advance(REMOTE_MODEL_SETTLE_MS - 1);
    expect(f.onReady).not.toHaveBeenCalled();
    await advance(1);
    expect(f.onReady).toHaveBeenCalledExactlyOnceWith('steer');
    expect(f.result.current.waiting).toBe(false);
    await advance(REMOTE_MODEL_WAIT_LIMIT_MS);
    expect(f.reload).toHaveBeenCalledTimes(3);
    expect(f.onReady).toHaveBeenCalledTimes(1);
    expect(f.onGiveUp).not.toHaveBeenCalled();
  });

  it('keeps waiting when the models become unavailable again before sending', async () => {
    const f = setup();
    act(() => f.result.current.start('queue'));
    f.rerender({ ...f.base, blocked: false });
    await advance(REMOTE_MODEL_SETTLE_MS - 1);
    f.rerender(f.base);
    await advance(REMOTE_MODEL_SETTLE_MS * 2);
    expect(f.onReady).not.toHaveBeenCalled();
    expect(f.result.current.waiting).toBe(true);
  });

  it('stops after the time limit without sending', async () => {
    const f = setup();
    act(() => f.result.current.start('queue'));
    await advance(REMOTE_MODEL_WAIT_LIMIT_MS);
    expect(f.onGiveUp).toHaveBeenCalledExactlyOnceWith('timeout');
    const reloads = f.reload.mock.calls.length;
    f.rerender({ ...f.base, blocked: false });
    await advance(REMOTE_MODEL_WAIT_LIMIT_MS);
    expect(f.onReady).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledTimes(reloads);
  });

  it('gives up immediately when the failure becomes permanent', async () => {
    const f = setup();
    act(() => f.result.current.start('queue'));
    f.rerender({ ...f.base, waitable: false });
    expect(f.onGiveUp).toHaveBeenCalledExactlyOnceWith('failed');
    expect(f.result.current.waiting).toBe(false);
  });

  it('never both sends and reports a timeout when the timers fire together', async () => {
    const f = setup();
    act(() => f.result.current.start('queue'));
    await advance(REMOTE_MODEL_WAIT_LIMIT_MS - REMOTE_MODEL_SETTLE_MS);
    f.rerender({ ...f.base, blocked: false });
    act(() => { vi.advanceTimersByTime(REMOTE_MODEL_SETTLE_MS); });
    expect(f.onReady.mock.calls.length + f.onGiveUp.mock.calls.length).toBe(1);
  });

  it.each(['cancel', 'scope', 'owner', 'unmount'] as const)('never sends after %s', async (change) => {
    const f = setup();
    act(() => f.result.current.start('queue'));
    await advance(0);
    if (change === 'cancel') act(() => f.result.current.cancel());
    if (change === 'scope') f.rerender({ ...f.base, scope: 'draft:other' });
    if (change === 'owner') {
      act(() => { setDataOwnerGeneration(`next-${JSON.stringify(getDataOwnerGeneration())}`); });
      f.rerender({ ...f.base });
    }
    if (change === 'unmount') f.unmount();
    else {
      f.rerender({ ...f.base, blocked: false, scope: change === 'scope' ? 'draft:other' : f.base.scope });
    }
    await advance(REMOTE_MODEL_WAIT_LIMIT_MS);
    expect(f.onReady).not.toHaveBeenCalled();
    expect(f.onGiveUp).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledTimes(1);
  });
});
