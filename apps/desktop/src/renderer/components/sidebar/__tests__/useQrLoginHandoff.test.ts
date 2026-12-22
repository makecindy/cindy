// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QR_HANDOFF_POLL_INTERVAL_MS, useQrLoginHandoff, type QrLoginHandoffApi } from '../useQrLoginHandoff';

function fakeApi(states: Array<Awaited<ReturnType<QrLoginHandoffApi['authQrHandoffState']>>>) {
  let created = 0;
  return {
    authQrHandoffCreate: vi.fn(async () => ({
      success: true as const,
      handoffId: `handoff-${++created}-xxxxxxxx`,
      payload: `https://cindy.example/download/?cindy_login=${created}`,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    })),
    authQrHandoffState: vi.fn(async () => states.shift() ?? { success: true as const, status: 'pending' as const }),
    authQrHandoffDecide: vi.fn(async () => ({ success: true as const })),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useQrLoginHandoff', () => {
  it('creates a code while open, stops polling once a phone claims it, and refreshes after a decision', async () => {
    const api = fakeApi([
      { success: true, status: 'pending' },
      { success: true, status: 'claimed', requester: { clientType: 'mobile', deviceName: 'iPhone 15' } },
    ]);
    const { result } = renderHook(() => useQrLoginHandoff(true, api));
    await act(async () => {});
    expect(result.current.phase).toBe('ready');
    expect(result.current.payload).toContain('cindy_login=1');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_HANDOFF_POLL_INTERVAL_MS * 2);
    });
    expect(result.current.phase).toBe('claimed');
    expect(result.current.requester?.deviceName).toBe('iPhone 15');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_HANDOFF_POLL_INTERVAL_MS * 5);
    });
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(2);

    await act(async () => {
      result.current.decide(true);
    });
    expect(api.authQrHandoffDecide).toHaveBeenCalledWith('handoff-1-xxxxxxxx', true);
    expect(result.current.lastDecision).toBe('approved');
    expect(result.current.payload).toContain('cindy_login=2');
  });

  it('stops polling at expiry and when the dialog closes', async () => {
    const api = fakeApi([]);
    const { result, rerender } = renderHook(({ open }) => useQrLoginHandoff(open, api), {
      initialProps: { open: true },
    });
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(121_000);
    });
    expect(result.current.phase).toBe('expired');
    const callsAtExpiry = api.authQrHandoffState.mock.calls.length;
    expect(callsAtExpiry).toBeLessThanOrEqual(60);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(callsAtExpiry);

    act(() => result.current.refresh());
    await act(async () => {});
    rerender({ open: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current.phase).toBe('idle');
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(callsAtExpiry);
  });

  it('expires a claimed code at its deadline instead of leaving Allow / Deny up', async () => {
    const api = fakeApi([
      { success: true, status: 'claimed', requester: { clientType: 'mobile', deviceName: 'iPhone 15' } },
    ]);
    const { result } = renderHook(() => useQrLoginHandoff(true, api));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_HANDOFF_POLL_INTERVAL_MS);
    });
    expect(result.current.phase).toBe('claimed');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(result.current.phase).toBe('expired');
    expect(result.current.requester).toBeNull();
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(1);
  });

  it('waits until the server retry time when rate limited and stops if that is past expiry', async () => {
    const api = fakeApi([]);
    api.authQrHandoffState.mockImplementationOnce(async () => ({
      success: false as const, code: 'RATE_LIMITED', retryAt: Date.now() + 30_000,
    }));
    const { result } = renderHook(() => useQrLoginHandoff(true, api));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_HANDOFF_POLL_INTERVAL_MS);
    });
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(2);

    api.authQrHandoffState.mockImplementationOnce(async () => ({
      success: false as const, code: 'RATE_LIMITED', retryAt: Date.now() + 600_000,
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_HANDOFF_POLL_INTERVAL_MS);
    });
    expect(result.current.phase).toBe('expired');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(api.authQrHandoffState).toHaveBeenCalledTimes(3);
  });

  it('does not create another code when the dialog unmounts before a decision returns', async () => {
    const api = fakeApi([
      { success: true, status: 'claimed', requester: { clientType: 'mobile', deviceName: 'iPhone 15' } },
    ]);
    let finishDecision: (value: { success: true }) => void = () => {};
    api.authQrHandoffDecide.mockImplementationOnce(
      () => new Promise<{ success: true }>((resolve) => { finishDecision = resolve; }),
    );
    const { result, unmount } = renderHook(() => useQrLoginHandoff(true, api));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_HANDOFF_POLL_INTERVAL_MS);
    });
    expect(result.current.phase).toBe('claimed');
    act(() => result.current.decide(true));
    unmount();
    await act(async () => {
      finishDecision({ success: true });
    });
    expect(api.authQrHandoffCreate).toHaveBeenCalledTimes(1);
  });

  it('falls back to the plain download code when the server cannot create a login code', async () => {
    const api = {
      ...fakeApi([]),
      authQrHandoffCreate: vi.fn(async () => ({ success: false as const, code: 'NOT_FOUND' })),
    };
    const { result } = renderHook(() => useQrLoginHandoff(true, api));
    await act(async () => {});
    expect(result.current.phase).toBe('unavailable');
    expect(result.current.payload).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.authQrHandoffState).not.toHaveBeenCalled();
  });
});
