// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { useSessionBackgroundTaskCount } from '../session/useSessionBackgroundTaskCount';

const session = { deviceId: 'device', sessionId: 'session', accountGeneration: 1, connectionEpoch: 3, enabled: true };
const two = { tasks: [{ id: 'a' }, { id: 'b' }], pendingContinuations: 4 };
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('session background task count', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('counts tasks after foreground work ends and removes an empty status after 15 seconds', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockResolvedValue({ tasks: [] });
    const view = renderHook((enabled: boolean) => useSessionBackgroundTaskCount({ ...session, enabled, invoke }), { initialProps: false });
    expect(invoke).not.toHaveBeenCalled();
    view.rerender(true);
    await advance(0);
    expect(view.result.current).toBe(2);
    expect(invoke).toHaveBeenCalledWith('device', 'maker:session-background-tasks:list', ['session'], expect.objectContaining({ background: true }));
    view.rerender(true);
    await advance(14999);
    expect(invoke).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.result.current).toBe(0);
    view.rerender(false);
    await advance(30000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each(['ACCESS_REVOKED', 'CHANNEL_NOT_ALLOWED'] as const)('stops polling on %s', async code => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockRejectedValue(new DeviceLinkError(code, code));
    const view = renderHook(() => useSessionBackgroundTaskCount({ ...session, invoke }));
    await advance(0);
    expect(view.result.current).toBe(2);
    await advance(60000);
    expect(view.result.current).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('does not overlap reads or publish a late result after unmount', async () => {
    let finish!: (snapshot: typeof two) => void;
    const invoke = vi.fn().mockReturnValue(new Promise<typeof two>(resolve => { finish = resolve; }));
    const view = renderHook(() => useSessionBackgroundTaskCount({ ...session, invoke }));
    await advance(45000);
    expect(invoke).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(invoke.mock.calls[0][3].preSend).toThrow();
    finish(two);
    await advance(30000);
    expect(view.result.current).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('ignores a previous session response even while the new one is mounted', async () => {
    let finish!: (snapshot: typeof two) => void;
    const invoke = vi.fn().mockReturnValueOnce(new Promise<typeof two>(resolve => { finish = resolve; }))
      .mockResolvedValue({ tasks: [{ id: 'new' }] });
    const view = renderHook((sessionId: string) => useSessionBackgroundTaskCount({ ...session, sessionId, invoke }), { initialProps: 'old' });
    view.rerender('new');
    await advance(0);
    expect(view.result.current).toBe(1);
    finish(two);
    await advance(15000);
    expect(view.result.current).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
});
