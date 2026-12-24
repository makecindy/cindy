// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  offerSessionRebalance,
  SESSION_REBALANCE_REFRESH_MS,
  useSessionRebalancePrefetch,
} from '../sessionRebalancePrompt';
import { prefetchedRebalances } from '../sessionRebalanceCache';

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

function Harness({
  sessionId,
  hostDeviceId,
  idle,
}: {
  sessionId?: string;
  hostDeviceId?: string;
  idle: boolean;
}) {
  useSessionRebalancePrefetch(sessionId, hostDeviceId, idle);
  return null;
}

describe('useSessionRebalancePrefetch hook scheduling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    prefetchedRebalances.clear();
  });

  afterEach(() => {
    cleanup();
    prefetchedRebalances.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('cancels pending first-paint prefetch on rapid session switch and falls back when rAF is paused in background windows', async () => {
    const command = vi.fn(async (request: { action: string; sessionId: string }) => {
      if (request.action === 'rebalance-suggestion') {
        return {
          kind: 'auto',
          memberKey: `member:${request.sessionId}`,
          label: 'Fast Account',
          quota: { usedPercent: 10, resetAtMs: null, windowMs: 3_600_000 },
        };
      }
      return { ok: true };
    });
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 42));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      providerGroup: { command },
    };

    const view = render(<Harness sessionId="rapid-a" idle />);
    expect(command).not.toHaveBeenCalled();

    view.rerender(<Harness sessionId="rapid-b" idle />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith({ action: 'rebalance-suggestion', sessionId: 'rapid-b' });

    const confirm = vi.fn(async () => true);
    const record = await offerSessionRebalance({
      sessionId: 'rapid-b',
      confirm,
      t: ((key: string) => key) as unknown as TFunction,
    });
    expect(typeof record).toBe('function');
  });

  it('skips prefetch while running, prefetches when turning idle, and reuses fresh 5-minute cache on revisit', async () => {
    const command = vi.fn(async () => null);
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      setTimeout(() => cb(16), 16);
      return 1;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      providerGroup: { command },
    };

    const view = render(<Harness sessionId="busy-session" idle={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(command).not.toHaveBeenCalled();

    view.rerender(<Harness sessionId="busy-session" idle />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(command).toHaveBeenCalledTimes(1);

    view.rerender(<Harness sessionId="other-session" idle={false} />);
    view.rerender(<Harness sessionId="busy-session" idle />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(command).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_REBALANCE_REFRESH_MS);
    });
    expect(command).toHaveBeenCalledTimes(2);
  });
});
