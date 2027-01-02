import { afterEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ ipcMain: { on: vi.fn() } }));
vi.mock('../../deepLink.js', () => ({ getDeepLinkMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 1, send } }) }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', getActiveDataOwnerPushStamp: () => ({}), isAppSessionBoundaryPending: () => false }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ guardTrustedAppRendererIpcOnEvent: () => true }));

import { performAppAction } from '../preferences';

afterEach(() => { vi.useRealTimers(); send.mockReset(); });

describe('performing an app action in the window', () => {
  it('sends nothing when the task was already stopped', async () => {
    const stopped = new AbortController();
    stopped.abort();
    await expect(performAppAction('skills.delete', {}, 30_000, stopped.signal)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('stops waiting and reports an unknown outcome when the task is stopped after dispatch', async () => {
    vi.useFakeTimers();
    const task = new AbortController();
    const waiting = performAppAction('skills.delete', {}, 600_000, task.signal);
    expect(send).toHaveBeenCalledOnce();
    const [, dispatched] = send.mock.calls[0] as [string, { requestId: string }];
    task.abort();
    await expect(waiting).resolves.toEqual({ ok: false, code: 'OUTCOME_UNKNOWN' });
    expect(vi.getTimerCount()).toBe(0);
    expect(send).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ operation: 'cancel', cancelRequestId: dispatched.requestId }));
  });

  it('still stops waiting when the window can no longer be told about the cancellation', async () => {
    vi.useFakeTimers();
    const task = new AbortController();
    const waiting = performAppAction('skills.delete', {}, 600_000, task.signal);
    send.mockImplementation(() => { throw new Error('Object has been destroyed'); });
    task.abort();
    await expect(waiting).resolves.toEqual({ ok: false, code: 'OUTCOME_UNKNOWN' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
