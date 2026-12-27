// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function fixture() {
  const invoke = vi.fn().mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { deviceLink: { invoke } },
  });
  const mod = await import('@/hooks/useDeviceProviders');
  let latest: ReturnType<typeof mod.useDeviceProviders>;
  function Probe({ device = 'a' }: { device?: string }) {
    latest = mod.useDeviceProviders(device);
    return null;
  }
  const view = render(<Probe />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  return { invoke, mod, Probe, view, latest: () => latest! };
}

function foreground() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('mounted remote catalog recovery', () => {
  it('recovers on foreground entry and deduplicates readers without periodic retries', async () => {
    const f = await fixture();
    const other = render(<f.Probe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const before = f.invoke.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(f.invoke.mock.calls.length).toBe(before);
    f.invoke.mockResolvedValue({ providers: [] });
    await act(async () => {
      foreground();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.invoke.mock.calls.length).toBe(before + 1);
    expect(f.latest().error).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(f.invoke.mock.calls.length).toBe(before + 1);
    other.unmount();
  });

  it('retries a busy queue with growing gaps and stops after recovery', async () => {
    const f = await fixture();
    f.invoke.mockRejectedValue(new Error('[DEVICE_LINK_BUSY] busy'));
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => {
      foreground();
      await vi.advanceTimersByTimeAsync(0);
    });
    let count = f.invoke.mock.calls.length;
    for (const delay of [2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000]) {
      await advance(delay - 1);
      expect(f.invoke.mock.calls.length).toBe(count);
      await advance(1);
      expect(f.invoke.mock.calls.length).toBe(count + 1);
      count += 1;
    }
    f.invoke.mockResolvedValue({ providers: [] });
    await advance(60_000);
    expect(f.latest().error).toBeNull();
    expect(f.invoke.mock.calls.length).toBe(count + 1);
    await advance(300_000);
    expect(f.invoke.mock.calls.length).toBe(count + 1);
  });

  it('keeps authorization retries available after many busy retries', async () => {
    const { trackCatalogRecovery, cancelCatalogRecovery } = await import('@/lib/catalogRecovery');
    const key = {};
    const read = vi.fn().mockResolvedValue(undefined);
    for (let i = 0; i < 8; i++) {
      trackCatalogRecovery(key, { status: 'error', error: '[DEVICE_LINK_BUSY] busy' }, 'a', () => true, read);
    }
    trackCatalogRecovery(key, {
      status: 'error',
      error: '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_authorization] [SHARED_TASK_STAGE_owner]',
    }, 'a', () => true, read);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(read).toHaveBeenCalledTimes(1);
    cancelCatalogRecovery(key);
  });

  it('does not retry a busy queue while the window is hidden', async () => {
    const f = await fixture();
    f.invoke.mockRejectedValue(new Error('[DEVICE_LINK_BUSY] busy'));
    await act(async () => {
      foreground();
      await vi.advanceTimersByTimeAsync(0);
    });
    const count = f.invoke.mock.calls.length;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(f.invoke.mock.calls.length).toBe(count);
  });

  it.each([
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old host',
    '[ACCESS_REVOKED] denied',
    'Invalid provider list response',
  ])('stops retrying permanent failures: %s', async (error) => {
    const f = await fixture();
    f.invoke.mockRejectedValue(new Error(error));
    await act(async () => {
      foreground();
      await vi.advanceTimersByTimeAsync(0);
    });
    const count = f.invoke.mock.calls.length;
    await act(async () => {
      foreground();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(f.invoke.mock.calls.length).toBe(count);
  });

  it('pauses hidden windows and immediately recovers on visibility', async () => {
    const f = await fixture();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    f.invoke.mockResolvedValue({ providers: [] });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.latest().error).toBeNull();
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it.each(['unmount', 'device', 'owner'] as const)(
    'cancels recovery on %s change',
    async (change) => {
      const f = await fixture();
      if (change === 'unmount') f.view.unmount();
      if (change === 'device') f.view.rerender(<f.Probe device="b" />);
      if (change === 'owner') {
        const { setDataOwnerGeneration } = await import('@/contexts/dataOwnerGeneration');
        setDataOwnerGeneration('new-owner');
      }
      await act(async () => {
        foreground();
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(f.invoke.mock.calls.filter(([device]) => device === 'a')).toHaveLength(1);
    },
  );

  it('restarts recovery after invalidation followed by the same error', async () => {
    const f = await fixture();
    await act(async () => {
      f.mod.evictDeviceProviders('a');
      await f.mod.prefetchDeviceProviders('a');
    });
    const count = f.invoke.mock.calls.length;
    f.invoke.mockResolvedValue({ providers: [] });
    await act(async () => {
      foreground();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.invoke.mock.calls.length).toBe(count + 1);
    expect(f.latest().error).toBeNull();
  });
});
