// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useBotFollowScopes, useBotFollowScopesReady, type BotFollowScope } from '../botFollowScopes';

const h = vi.hoisted(() => ({ loaded: true, profiles: vi.fn(async () => []), changed: undefined as (() => void) | undefined }));
vi.mock('../botStore', () => ({ hasLoadedBotProfiles: () => h.loaded, ensureBotProfilesLoaded: h.profiles }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

let owner = 0;
let previous: typeof window.electronAPI;
function api(followScopes?: () => Promise<readonly BotFollowScope[]>) {
  Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: {
    localDb: { bots: { workbench: { followScopes } } },
    maker: { onBotWorkbenchChanged: (changed: () => void) => { h.changed = changed; return () => {}; } },
  } });
}
const useSnapshot = () => ({ scopes: useBotFollowScopes(), ready: useBotFollowScopesReady() });

beforeEach(() => {
  previous = window.electronAPI;
  h.loaded = true;
  h.profiles.mockReset().mockResolvedValue([]);
  setDataOwnerGeneration(`scope-test-${++owner}`);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: previous });
});

describe('follow scope snapshot readiness', () => {
  it('waits for scopes and profile normalization, including an empty successful snapshot', async () => {
    const scopes = deferred<readonly BotFollowScope[]>();
    const profiles = deferred<never[]>();
    h.loaded = false;
    h.profiles.mockReturnValue(profiles.promise);
    api(() => scopes.promise);
    const view = renderHook(useSnapshot);
    expect(view.result.current).toEqual({ ready: false, scopes: [] });
    await act(async () => scopes.resolve([{ botId: 'cindy', delegatedSessionIds: ['task'] }]));
    expect(h.profiles).toHaveBeenCalledOnce();
    expect(view.result.current.ready).toBe(false);
    await act(async () => { h.loaded = true; profiles.resolve([]); });
    expect(view.result.current).toEqual({ ready: true, scopes: [{ botId: 'cindy', delegatedSessionIds: ['task'] }] });
    api(async () => []);
    await act(async () => h.changed?.());
    expect(view.result.current).toEqual({ ready: true, scopes: [] });
  });

  it('treats an unsupported API as settled without a request', async () => {
    api();
    const view = renderHook(useSnapshot);
    await act(async () => {});
    expect(view.result.current).toEqual({ ready: true, scopes: [] });
  });

  it('keeps failed hydration pending until the existing retry succeeds', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockRejectedValueOnce(new Error('fixture failure')).mockResolvedValueOnce([]);
    api(request);
    const view = renderHook(useSnapshot);
    await act(async () => {});
    expect(view.result.current.ready).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(view.result.current.ready).toBe(true);
  });

  it('does not publish a late old-owner result into the new owner snapshot', async () => {
    const old = deferred<readonly BotFollowScope[]>();
    const current = deferred<readonly BotFollowScope[]>();
    const request = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    api(request);
    const view = renderHook(useSnapshot);
    act(() => setDataOwnerGeneration(`scope-test-${++owner}`));
    view.rerender();
    await act(async () => {});
    await act(async () => old.resolve([{ botId: 'old' }]));
    expect(view.result.current).toEqual({ ready: false, scopes: [] });
    await act(async () => current.resolve([{ botId: 'new' }]));
    expect(view.result.current).toEqual({ ready: true, scopes: [{ botId: 'new' }] });
  });
});
