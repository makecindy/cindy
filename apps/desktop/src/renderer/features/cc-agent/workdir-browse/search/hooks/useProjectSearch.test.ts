// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectSearch } from './useProjectSearch';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([true, false])('correlates renderer start and terminal replies with hostClientMode=%s', async hostClientMode => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  type Listener = Parameters<typeof window.electronAPI.search.onEvent>[0];
  let deliver!: Listener;
  const start = vi.fn(async (args: { clientSearchId?: string }) => {
    if (hostClientMode) {
      expect(args.clientSearchId).toBeTruthy();
      deliver({ type: 'end', searchId: args.clientSearchId!, totalFiles: 0, totalMatches: 0, truncated: false });
    }
    return { ok: true, searchId: args.clientSearchId ?? 'embedded' };
  });
  vi.stubGlobal('electronAPI', { hostClientMode, search: {
    start, cancel, onEvent: (listener: Listener) => { deliver = listener; return () => {}; },
  } });
  const params = { sessionId: 'session', workdir: '/project', query: 'text', caseSensitive: true, maxMatches: 1000 };
  const view = renderHook(() => useProjectSearch(params));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(start).toHaveBeenCalledTimes(1);
  if (hostClientMode) {
    expect(view.result.current.status).toBe('done');
    view.unmount();
    expect(cancel).not.toHaveBeenCalled();
  } else {
    expect(start.mock.calls[0][0]).not.toHaveProperty('clientSearchId');
    expect(start.mock.calls[0][0]).not.toHaveProperty('sessionId');
    expect(view.result.current.status).toBe('searching');
    view.unmount();
    expect(cancel).toHaveBeenCalledWith({ searchId: 'embedded', remoteHostId: null });
  }
});
