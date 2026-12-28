// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useCodexRuntimeRoute } from '../useCodexRuntimeRoute';

describe('useCodexRuntimeRoute', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('falls back to the default route without throwing when maker preload bridges are absent', () => {
    vi.stubGlobal('electronAPI', { maker: {} });
    const { result, unmount } = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    expect(result.current).toEqual({ authInjection: 'env-key' });
    unmount();
  });

  it('keeps the default route when codexRuntimeRouteGet returns null or throws synchronously', async () => {
    vi.stubGlobal('electronAPI', {
      maker: {
        codexRuntimeRouteGet: vi.fn(() => {
          throw new Error('bridge unavailable');
        }),
      },
    });
    const thrown = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    expect(thrown.result.current).toEqual({ authInjection: 'env-key' });
    thrown.unmount();

    vi.stubGlobal('electronAPI', {
      maker: {
        codexRuntimeRouteGet: vi.fn(async () => null),
        onCodexRuntimeRouteChanged: vi.fn(() => () => {}),
        auth: { onStateChanged: vi.fn(() => () => {}) },
      },
    });
    const nullPayload = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(nullPayload.result.current).toEqual({ authInjection: 'env-key' });
    nullPayload.unmount();
  });

  it('loads the route, reacts to route and codex auth changes, and unsubscribes on unmount', async () => {
    let routeListener: ((payload: { authInjection: 'oauth-bearer' | 'env-key' | 'provider-oauth' }) => void) | undefined;
    let authListener: ((payload: { agentKind: 'claude-code' | 'codex' | 'pi' }) => void) | undefined;
    const offRoute = vi.fn();
    const offAuth = vi.fn();
    const codexRuntimeRouteGet = vi.fn()
      .mockResolvedValueOnce({ authInjection: 'oauth-bearer' })
      .mockResolvedValueOnce({ authInjection: 'provider-oauth' });

    vi.stubGlobal('electronAPI', {
      maker: {
        codexRuntimeRouteGet,
        onCodexRuntimeRouteChanged: vi.fn((cb) => {
          routeListener = cb;
          return offRoute;
        }),
        auth: {
          onStateChanged: vi.fn((cb) => {
            authListener = cb;
            return offAuth;
          }),
        },
      },
    });

    const { result, unmount } = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    await waitFor(() => expect(result.current).toEqual({ authInjection: 'oauth-bearer' }));

    await act(async () => {
      routeListener?.({ authInjection: 'env-key' });
    });
    expect(result.current).toEqual({ authInjection: 'env-key' });

    await act(async () => {
      authListener?.({ agentKind: 'claude-code' });
    });
    expect(codexRuntimeRouteGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      authListener?.({ agentKind: 'codex' });
    });
    await waitFor(() => expect(result.current).toEqual({ authInjection: 'provider-oauth' }));
    expect(codexRuntimeRouteGet).toHaveBeenCalledTimes(2);

    unmount();
    expect(offRoute).toHaveBeenCalledTimes(1);
    expect(offAuth).toHaveBeenCalledTimes(1);
  });
});
