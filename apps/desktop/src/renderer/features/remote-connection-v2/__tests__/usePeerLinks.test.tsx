// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePeerLinks } from '../usePeerLinks';

describe('usePeerLinks', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reads once per opening in push mode and ignores a pull older than a push', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<DeviceLinkPeerLinksSnapshot>();
    const getPeerLinks = vi.fn(() => first.promise);
    let publish: ((snapshot: DeviceLinkPeerLinksSnapshot) => void) | undefined;
    const unsubscribe = vi.fn();
    vi.stubGlobal('electronAPI', { deviceLink: {
      getPeerLinks,
      onPeerLinksChanged: (callback: typeof publish) => {
        publish = callback;
        return unsubscribe;
      },
    } });
    const { result, rerender } = renderHook((active) => usePeerLinks(active, 'push'), { initialProps: true });
    const updated = { links: [], relayRttMs: 27 };
    act(() => publish?.(updated));
    await act(async () => {
      first.resolve({ links: [], relayRttMs: 55 });
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(result.current.relayRttMs).toBe(27);
    expect(getPeerLinks).toHaveBeenCalledTimes(1);

    rerender(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    rerender(true);
    await act(async () => { await first.promise; });
    expect(getPeerLinks).toHaveBeenCalledTimes(2);
  });

  it('continues polling for callers that use the default refresh mode', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const getPeerLinks = vi.fn(async () => ({ links: [], relayRttMs: null }));
    vi.stubGlobal('electronAPI', { deviceLink: { getPeerLinks } });
    renderHook(() => usePeerLinks(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(getPeerLinks).toHaveBeenCalledTimes(4);
  });
});
