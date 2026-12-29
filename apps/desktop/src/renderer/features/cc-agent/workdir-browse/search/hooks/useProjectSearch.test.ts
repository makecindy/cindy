// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../../../../../shared/windowSlashCommands';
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

const sidebar = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, value: unknown) => vi.stubGlobal(key, value) },
  ipcRenderer: { ...sidebar, removeListener: vi.fn(), sendSync: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}));

it('detached sidebar forwards the session and accepts a match before the start reply', async () => {
  process.argv.push(HOST_CLIENT_MODE_ARGUMENT);
  try {
    await import('../../../../../../preload/sidebarWindowPreload');
  } finally {
    process.argv.pop();
  }
  vi.useFakeTimers();
  const params = { sessionId: 'detached-session', workdir: '/project', query: 'hit', caseSensitive: false, maxMatches: 20 };
  sidebar.invoke.mockImplementation(async (channel, args) => {
    expect(channel).toBe('maker:search:start');
    expect(args.sessionId).toBe(params.sessionId);
    expect(args.clientSearchId).toBeTruthy();
    const deliver = sidebar.on.mock.calls.find(([name]) => name === 'maker:search:event')![1];
    deliver({}, { type: 'match', searchId: args.clientSearchId, relPath: 'file.txt', lineText: 'hit', lineNumber: 1, submatches: [] });
    deliver({}, { type: 'end', searchId: args.clientSearchId, totalFiles: 1, totalMatches: 1, truncated: false });
    return { ok: true, searchId: args.clientSearchId };
  });
  const view = renderHook(() => useProjectSearch(params));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(view.result.current.status).toBe('done');
  expect(view.result.current.results.map(file => file.relPath)).toEqual(['file.txt']);
  expect(view.result.current.totalMatches).toBe(1);
});

it('keeps only the matching embedded startup error and allows the next search to finish', async () => {
  vi.useFakeTimers();
  type Listener = Parameters<typeof window.electronAPI.search.onEvent>[0];
  let deliver!: Listener;
  const cancel = vi.fn();
  const start = vi.fn()
    .mockImplementationOnce(async () => {
      deliver({ type: 'error', searchId: 'first', message: 'Cannot enter project' });
      deliver({ type: 'error', searchId: 'unrelated', message: 'Other failure' });
      return { ok: true, searchId: 'first' };
    })
    .mockImplementationOnce(async () => {
      deliver({ type: 'error', searchId: 'first', message: 'Stale failure' });
      return { ok: true, searchId: 'second' };
    });
  vi.stubGlobal('electronAPI', { hostClientMode: false, search: {
    start, cancel, onEvent: (fn: Listener) => { deliver = fn; return () => {}; },
  } });
  const view = renderHook((query: string) => useProjectSearch({
    workdir: '/project', query, caseSensitive: false, maxMatches: 10,
  }), { initialProps: 'first query' });
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(view.result.current.status).toBe('error');
  expect(view.result.current.errorMessage).toBe('Cannot enter project');
  act(() => deliver({ type: 'end', searchId: 'first', totalFiles: 0, totalMatches: 0, truncated: false }));
  expect(view.result.current.status).toBe('error');

  view.rerender('second query');
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(cancel).not.toHaveBeenCalled();
  expect(view.result.current.status).toBe('searching');
  expect(view.result.current.errorMessage).toBeNull();
  act(() => deliver({ type: 'end', searchId: 'second', totalFiles: 0, totalMatches: 0, truncated: false }));
  expect(view.result.current.status).toBe('done');
});

it('an error terminal ends the search and preserves the reason after a late start reply', async () => {
  vi.useFakeTimers();
  type Listener = Parameters<typeof window.electronAPI.search.onEvent>[0];
  let deliver!: Listener;
  let id!: string;
  const message = 'Project search stopped because the profile is in use';
  vi.stubGlobal('electronAPI', { hostClientMode: true, search: {
    start: async (args: { clientSearchId: string }) => {
      id = args.clientSearchId;
      deliver({ type: 'error', searchId: id, message });
      return { ok: true, searchId: id };
    },
    onEvent: (fn: Listener) => { deliver = fn; return () => {}; },
  } });
  const view = renderHook(() => useProjectSearch({ sessionId: 'session', workdir: '/project', query: 'x', caseSensitive: false, maxMatches: 10 }));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(view.result.current.status).toBe('error');
  expect(view.result.current.errorMessage).toBe(message);
  act(() => deliver({ type: 'end', searchId: id, totalMatches: 0, totalFiles: 0, truncated: false }));
  expect(view.result.current.status).toBe('error');
});
