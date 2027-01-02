// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  resetCodexRuntimeRouteDiagnosticsForTest,
  useCodexRuntimeRoute,
} from '../useCodexRuntimeRoute';

describe('useCodexRuntimeRoute', () => {
  afterEach(() => {
    cleanup();
    resetCodexRuntimeRouteDiagnosticsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('falls back to the default route without throwing when maker preload bridges are absent', () => {
    vi.stubGlobal('electronAPI', { maker: {} });
    const { result, unmount } = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    expect(result.current).toEqual({ authInjection: 'env-key' });
    unmount();
  });

  it('records a throttled controlled diagnostic on sync throw without leaking raw auth details', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logToMain = vi.fn();
    const rawSecret = 'Bearer sk-secret-token-12345';

    vi.stubGlobal('electronAPI', {
      logToMain,
      maker: {
        codexRuntimeRouteGet: vi.fn(() => {
          throw new Error(`auth failed: ${rawSecret}`);
        }),
      },
    });

    const first = renderHook(
      ({ refreshKey }) => useCodexRuntimeRoute({ enabled: true, refreshKey }),
      { initialProps: { refreshKey: 1 } },
    );
    expect(first.result.current).toEqual({ authInjection: 'env-key' });
    expect(logToMain).toHaveBeenCalledTimes(1);
    const [level, scope, message] = logToMain.mock.calls[0]!;
    expect(level).toBe('warn');
    expect(scope).toBe('useCodexRuntimeRoute');
    expect(message).toContain('initial_read');
    expect(message).toContain('CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW');
    expect(message).not.toContain(rawSecret);
    expect(message).not.toContain('auth failed');

    first.rerender({ refreshKey: 2 });
    expect(logToMain).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    first.rerender({ refreshKey: 3 });
    expect(logToMain).toHaveBeenCalledTimes(2);
    first.unmount();
  });

  it('records controlled diagnostics for auth refresh and subscription failures without crashing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logToMain = vi.fn();
    const rawSecret = 'oauth-refresh-token-xyz';
    let authListener: ((payload: { agentKind: 'claude-code' | 'codex' | 'pi' }) => void) | undefined;
    const codexRuntimeRouteGet = vi.fn()
      .mockResolvedValueOnce({ authInjection: 'oauth-bearer' })
      .mockImplementationOnce(() => {
        throw new Error(`refresh denied: ${rawSecret}`);
      })
      .mockRejectedValueOnce(new Error(`ipc rejected: ${rawSecret}`));

    vi.stubGlobal('electronAPI', {
      logToMain,
      maker: {
        codexRuntimeRouteGet,
        onCodexRuntimeRouteChanged: vi.fn(() => {
          throw new Error(`route subscribe denied: ${rawSecret}`);
        }),
        auth: {
          onStateChanged: vi.fn((cb) => {
            authListener = cb;
            return () => {};
          }),
        },
      },
    });

    const first = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    await waitFor(() => expect(first.result.current).toEqual({ authInjection: 'oauth-bearer' }));

    await act(async () => {
      authListener?.({ agentKind: 'codex' });
    });
    await act(async () => {
      authListener?.({ agentKind: 'codex' });
      await Promise.resolve();
    });

    expect(first.result.current).toEqual({ authInjection: 'oauth-bearer' });
    first.unmount();

    vi.stubGlobal('electronAPI', {
      logToMain,
      maker: {
        codexRuntimeRouteGet: vi.fn(async () => ({ authInjection: 'env-key' })),
        auth: {
          onStateChanged: vi.fn(() => {
            throw new Error(`auth subscribe denied: ${rawSecret}`);
          }),
        },
      },
    });

    const second = renderHook(() => useCodexRuntimeRoute({ enabled: true }));
    expect(second.result.current).toEqual({ authInjection: 'env-key' });
    second.unmount();

    const loggedMessages = logToMain.mock.calls.map(([, , text]) => String(text));
    expect(loggedMessages.some((text) => text.includes('route_subscribe') && text.includes('CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW'))).toBe(true);
    expect(loggedMessages.some((text) => text.includes('auth_refresh') && text.includes('CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW'))).toBe(true);
    expect(loggedMessages.some((text) => text.includes('auth_refresh') && text.includes('CODEX_RUNTIME_ROUTE_BRIDGE_REJECTED'))).toBe(true);
    expect(loggedMessages.some((text) => text.includes('auth_subscribe') && text.includes('CODEX_RUNTIME_ROUTE_BRIDGE_SYNC_THROW'))).toBe(true);
    for (const text of loggedMessages) {
      expect(text).not.toContain(rawSecret);
    }
  });

  it('keeps the default route when codexRuntimeRouteGet returns null and logs nothing on null fallback', async () => {
    const logToMain = vi.fn();
    vi.stubGlobal('electronAPI', {
      logToMain,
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
    expect(logToMain).not.toHaveBeenCalled();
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
