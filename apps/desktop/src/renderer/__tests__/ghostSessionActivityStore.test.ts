// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __resetGhostSessionActivityForTest,
  useGhostSessionBusy,
} from '@/cindy-brain/ghostSessionActivityStore';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

afterEach(() => {
  cleanup();
  __resetGhostSessionActivityForTest();
  ownerTesting.reset();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('ghostSessionActivityStore', () => {
  it('clears busy state across an account switch and does not stay busy when switching back', () => {
    let publish!: (payload: { sessionId: string; busy: boolean }) => void;
    const unsubscribe = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      ghosts: {
        onSessionActivity: vi.fn((listener: typeof publish) => {
          publish = listener;
          return unsubscribe;
        }),
      },
    };

    setDataOwnerGeneration('account-a', 1);
    const { result } = renderHook(() => useGhostSessionBusy('session-1'));
    expect(result.current).toBe(false);

    act(() => publish({ sessionId: 'session-1', busy: true }));
    expect(result.current).toBe(true);

    act(() => setDataOwnerGeneration('account-b', 2));
    expect(result.current).toBe(false);

    act(() => setDataOwnerGeneration('account-a', 3));
    expect(result.current).toBe(false);

    act(() => publish({ sessionId: 'session-1', busy: true }));
    expect(result.current).toBe(true);
    act(() => publish({ sessionId: 'session-1', busy: false }));
    expect(result.current).toBe(false);
  });

  it('keeps busy state while a boundary returns to the same owner and clears on a different owner', () => {
    let publish!: (payload: { sessionId: string; busy: boolean }) => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      ghosts: {
        onSessionActivity: vi.fn((listener: typeof publish) => {
          publish = listener;
          return vi.fn();
        }),
      },
    };

    setDataOwnerGeneration('account-a', 1);
    const { result } = renderHook(() => useGhostSessionBusy('session-1'));
    act(() => publish({ sessionId: 'session-1', busy: true }));
    expect(result.current).toBe(true);

    act(() => setDataOwnerGeneration(null, 2));
    expect(result.current).toBe(true);

    act(() => setDataOwnerGeneration('account-a', 1));
    expect(result.current).toBe(true);

    act(() => setDataOwnerGeneration(null, 2));
    expect(result.current).toBe(true);

    act(() => setDataOwnerGeneration('account-b', 3));
    expect(result.current).toBe(false);

    act(() => setDataOwnerGeneration('account-a', 4));
    expect(result.current).toBe(false);
  });
});
