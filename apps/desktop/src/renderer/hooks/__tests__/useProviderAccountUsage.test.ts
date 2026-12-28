// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import type { ProviderAccountUsageResult } from '../../../shared/providerAccountUsage';
import { useProviderAccountUsage } from '../useProviderAccountUsage';
import { setDataOwnerGeneration } from '../../contexts/dataOwnerGeneration';
import { installHiddenAnimationGate } from '../../lib/hiddenAnimationGate';

const provider = {
  id: 'deepseek',
  auth: { method: 'apiKey' },
  routing: {
    'claude-code': { upstream: 'https://api.deepseek.com/anthropic' },
    pi: { upstream: 'https://api.deepseek.com' },
  },
} as ProviderView;
const ready: ProviderAccountUsageResult = {
  status: 'ready',
  stale: false,
  agent: 'claude-code',
  snapshot: {
    kind: 'deepseek-balance',
    isAvailable: true,
    fetchedAt: 1,
    balances: [
      { currency: 'CNY', totalBalance: '123', grantedBalance: '0', toppedUpBalance: '123' },
    ],
  },
};
const fetchUsage = vi.fn<() => Promise<ProviderAccountUsageResult>>();

beforeEach(() => {
  vi.useFakeTimers();
  fetchUsage.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { fetchProviderAccountUsage: fetchUsage } },
  });
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

it.each(['document', 'main'] as const)('pauses MiniMax reads while hidden by %s and silently resumes', async (signal) => {
  const mini = { ...provider, id: 'mini', routing: { pi: { upstream: 'https://api.minimax.io/v1' } } } as ProviderView;
  let hiddenChanged: ((hidden: boolean) => void) | undefined;
  const offHidden = vi.fn();
  Object.assign(window.electronAPI, { onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
    hiddenChanged = listener;
    return offHidden;
  } });
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fetchUsage.mockResolvedValue(ready);
  const hook = renderHook(() => useProviderAccountUsage(mini, 'pi'));
  await act(async () => {});
  expect(fetchUsage).toHaveBeenCalledTimes(1);
  const setHidden = (hidden: boolean) => act(() => {
    if (signal === 'main') hiddenChanged?.(hidden);
    else {
      visibility.mockReturnValue(hidden ? 'hidden' : 'visible');
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });
  setHidden(true);
  await act(async () => { vi.advanceTimersByTime(120_000); });
  expect(fetchUsage).toHaveBeenCalledTimes(1);
  expect(hook.result.current.result).toEqual(ready);
  setHidden(false);
  await act(async () => {});
  expect(fetchUsage).toHaveBeenCalledTimes(2);
  expect(fetchUsage).toHaveBeenLastCalledWith({ providerId: 'mini', agent: 'pi', forceRefresh: false });
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(fetchUsage).toHaveBeenCalledTimes(3);
  hook.unmount();
  await act(async () => { vi.advanceTimersByTime(120_000); });
  expect(fetchUsage).toHaveBeenCalledTimes(3);
  expect(offHidden).toHaveBeenCalledOnce();
  visibility.mockRestore();
});

it.each([
  { name: 'engine', nextProvider: provider, nextAgent: 'pi' as AgentKind },
  {
    name: 'connection',
    nextProvider: { ...provider, id: 'deepseek-b' },
    nextAgent: 'claude-code' as AgentKind,
  },
  {
    name: 'route',
    nextProvider: {
      ...provider,
      routing: {
        ...provider.routing,
        'claude-code': {
          ...provider.routing['claude-code']!,
          upstream: 'https://api.deepseek.com/v1',
        },
      },
    },
    nextAgent: 'claude-code' as AgentKind,
  },
])('hides the old account while the new $name is loading', async ({ nextProvider, nextAgent }) => {
  let resolveNext!: (result: ProviderAccountUsageResult) => void;
  fetchUsage.mockResolvedValueOnce(ready).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveNext = resolve;
      }),
  );
  const hook = renderHook(({ source, agent }) => useProviderAccountUsage(source, agent), {
    initialProps: { source: provider, agent: 'claude-code' as AgentKind },
  });
  await act(async () => {});
  expect(hook.result.current.result).toEqual(ready);
  hook.rerender({ source: nextProvider, agent: nextAgent });
  expect(hook.result.current.result).toBeNull();
  await act(async () => resolveNext({ status: 'unavailable', error: 'auth' }));
  expect(hook.result.current.result).toEqual({ status: 'unavailable', error: 'auth' });
});

it.each([
  { outcome: 'new balance', response: { ...ready, snapshot: { ...ready.snapshot, fetchedAt: 99 } } },
  { outcome: 'rejected credentials', response: { status: 'unavailable', error: 'auth' } as const },
])('keeps the manual DeepSeek result ($outcome) when the polling interval elapses', async ({ response }) => {
  let finishRefresh!: (result: ProviderAccountUsageResult) => void;
  fetchUsage.mockResolvedValueOnce(ready)
    .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }))
    .mockResolvedValue(ready);
  const hook = renderHook(() => useProviderAccountUsage(provider));
  await act(async () => {});
  await act(async () => vi.advanceTimersByTimeAsync(59_000));
  act(() => hook.result.current.refresh());
  expect(fetchUsage).toHaveBeenLastCalledWith({ providerId: 'deepseek', forceRefresh: true });
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(fetchUsage).toHaveBeenCalledTimes(2);
  expect(hook.result.current.busy).toBe(true);
  expect(hook.result.current.result).toEqual(ready);
  await act(async () => finishRefresh(response));
  expect(hook.result.current.result).toEqual(response);
  expect(hook.result.current.busy).toBe(false);

  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchUsage).toHaveBeenCalledTimes(3);
  expect(fetchUsage).toHaveBeenLastCalledWith({ providerId: 'deepseek', forceRefresh: false });
});

it.each([undefined, 'claude-code'] as const)('drops the old DeepSeek balance on a provider change (engine: %s)', async (agent) => {
  let providerChanged = () => {};
  let finishOld!: (result: ProviderAccountUsageResult) => void;
  let finishNew!: (result: ProviderAccountUsageResult) => void;
  const onProvidersChanged = vi.fn((callback: () => void) => {
    providerChanged = callback;
    return () => { providerChanged = () => {}; };
  });
  Object.assign(window.electronAPI.maker, { onProvidersChanged });
  fetchUsage.mockResolvedValueOnce(ready)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));

  const connection = { ...provider, connected: true };
  const hook = renderHook(() => useProviderAccountUsage(connection, agent));
  await act(async () => {});
  expect(hook.result.current.result).toEqual(ready);
  act(() => hook.result.current.refresh());
  expect(fetchUsage).toHaveBeenCalledTimes(2);

  act(() => providerChanged());
  expect(hook.result.current.result).toBeNull();
  expect(fetchUsage).toHaveBeenCalledTimes(3);
  expect(fetchUsage).toHaveBeenLastCalledWith({ providerId: connection.id, forceRefresh: false, ...(agent ? { agent } : {}) });
  await act(async () => finishOld(ready));
  expect(hook.result.current.result).toBeNull();
  expect(hook.result.current.busy).toBe(true);
  const newResult = { status: 'unavailable', error: 'auth' } as const;
  await act(async () => finishNew(newResult));
  expect(hook.result.current.result).toEqual(newResult);
  expect(hook.result.current.busy).toBe(false);
});

const zhipuReady: ProviderAccountUsageResult = {
  status: 'ready',
  agent: 'claude-code',
  stale: false,
  snapshot: {
    kind: 'zhipu-coding-plan-quota', noPlan: false, level: null,
    fiveHour: { usedPercent: 21, resetsAt: null }, weekly: null, fetchedAt: 1,
  },
};

it.each([
  { agent: 'claude-code' as const, quota: zhipuReady },
  { agent: undefined, quota: zhipuReady },
  { agent: undefined, quota: { status: 'unavailable', error: 'server', usageKind: 'zhipu-coding-plan-quota' } as const },
])('keeps unrelated quota on a mixed DeepSeek connection (agent: $agent, status: $quota.status)', async ({ agent, quota }) => {
  let providerChanged = () => {};
  Object.assign(window.electronAPI.maker, {
    onProvidersChanged: (callback: () => void) => {
      providerChanged = callback;
      return () => { providerChanged = () => {}; };
    },
  });
  const mixed = { ...provider, connected: true, routing: {
    ...provider.routing,
    'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic' },
  } } as ProviderView;
  fetchUsage.mockResolvedValueOnce(quota);
  const hook = renderHook(() => useProviderAccountUsage(mixed, agent));
  await act(async () => {});
  expect(hook.result.current.result).toEqual(quota);
  act(() => providerChanged());
  expect(hook.result.current.result).toEqual(quota);
  expect(fetchUsage).toHaveBeenCalledTimes(1);
});

it('does not reload a proxied DeepSeek connection on local provider changes', async () => {
  const proxy = { ...provider, routing: { pi: { upstream: 'https://proxy.example.test/v1' } } } as ProviderView;
  const onProvidersChanged = vi.fn();
  Object.assign(window.electronAPI.maker, { onProvidersChanged });
  const hook = renderHook(() => useProviderAccountUsage(proxy, 'pi'));
  await act(async () => {});
  expect(hook.result.current.supported).toBe(false);
  expect(onProvidersChanged).not.toHaveBeenCalled();
  expect(fetchUsage).not.toHaveBeenCalled();
});

it('supports the official Zhipu Anthropic upstream with a trailing slash and fetches usage', async () => {
  const zhipuProvider = {
    ...provider,
    id: 'custom-zhipu',
    routing: { 'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic/' } },
  } as ProviderView;
  fetchUsage.mockResolvedValueOnce(ready);
  const hook = renderHook(() => useProviderAccountUsage(zhipuProvider, 'claude-code'));
  await act(async () => {});
  expect(hook.result.current.supported).toBe(true);
  expect(fetchUsage).toHaveBeenCalledWith({
    providerId: 'custom-zhipu',
    forceRefresh: false,
    agent: 'claude-code',
  });
});

it('discards a pending result after the query becomes unsupported', async () => {
  let resolvePending!: (result: ProviderAccountUsageResult) => void;
  fetchUsage.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePending = resolve;
      }),
  );
  const hook = renderHook(({ source }) => useProviderAccountUsage(source, 'pi'), {
    initialProps: { source: provider as ProviderView | undefined },
  });
  hook.rerender({ source: undefined });
  await act(async () => resolvePending(ready));
  expect(hook.result.current.supported).toBe(false);
  expect(hook.result.current.result).toBeNull();
  expect(hook.result.current.busy).toBe(false);
});

const kimiProvider = {
  ...provider, id: 'kimi-test', connected: true,
  auth: { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } },
  routing: { pi: { upstream: 'https://api.kimi.com/coding/v1' } },
} as ProviderView;
const kimiReady: ProviderAccountUsageResult = {
  status: 'ready', stale: false, snapshot: { kind: 'kimi-coding-quota', fetchedAt: 10, windows: [{ id: 'limit_5h', usedPercent: 20, resetsAt: null }] },
};
const opencodeGoProvider = {
  ...provider, id: 'opencode-go', source: 'user', connected: true,
  auth: { method: 'apiKey' },
  routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1' } },
} as ProviderView;
const opencodeGoReady: ProviderAccountUsageResult = {
  status: 'ready', stale: false, snapshot: { kind: 'opencode-go-quota', fetchedAt: 10,
    windows: [{ id: 'weekly', usedPercent: 35, limited: false, resetsAt: null }] },
};
it('drops the local CloudOS quota when switching to a remote or shared device', async () => {
  const cloud = { ...provider, id: 'cloudos-local', source: 'user', connected: true,
    routing: { pi: { upstream: 'https://gemini-api.cloudos.com/v1', authStrategy: 'api-key-header' } },
  } as ProviderView;
  const invoke = vi.fn();
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  fetchUsage.mockResolvedValue({ status: 'ready', stale: false,
    snapshot: { kind: 'cloudos-quota', fetchedAt: Date.now(), usedPercent: 41, resetsAt: Date.now() + 3600000 } });
  const hook = renderHook(({ device }: { device: string | null }) => useProviderAccountUsage(cloud, 'pi', device),
    { initialProps: { device: null as string | null } });
  await act(async () => {});
  expect(hook.result.current.result).toMatchObject({ status: 'ready', snapshot: { usedPercent: 41 } });
  for (const device of ['mac-b', 'share:guest']) {
    hook.rerender({ device });
    expect(hook.result.current).toMatchObject({ supported: false, result: null });
    await act(async () => { vi.advanceTimersByTime(120_000); });
  }
  expect(fetchUsage).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it('reads only the selected remote Kimi account and rejects malformed remote quota', async () => {
  const invoke = vi.fn().mockResolvedValueOnce(kimiReady).mockResolvedValueOnce({ status: 'ready', stale: false, snapshot: { kind: 'kimi-coding-quota', fetchedAt: 10, windows: [{ id: 'limit_5h', usedPercent: 'bad' }] } });
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  const remoteProvider = { ...kimiProvider, routing: { pi: {} }, kimiCodingUsageAgents: ['pi'] } as unknown as ProviderView;
  const hook = renderHook(({ device }) => useProviderAccountUsage(remoteProvider, 'pi', device), { initialProps: { device: 'mac-a' } });
  await act(async () => {});
  expect(hook.result.current.result).toEqual(kimiReady);
  expect(invoke).toHaveBeenCalledWith('mac-a', 'maker:usage:kimi-coding', [{ providerId: 'kimi-test', agent: 'pi', forceRefresh: false }]);
  expect(fetchUsage).not.toHaveBeenCalled();
  hook.rerender({ device: 'mac-b' });
  expect(hook.result.current.result).toBeNull();
  await act(async () => {});
  expect(hook.result.current.result).toEqual({ status: 'unavailable', error: 'invalid-response' });
  hook.rerender({ device: 'share:guest' });
  expect(hook.result.current.supported).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('keeps a shared-task host quota unavailable without asking the host or this computer', async () => {
  const invoke = vi.fn().mockResolvedValue(kimiReady);
  const onRemotePush = vi.fn(() => () => {});
  const onProvidersChanged = vi.fn(() => () => {});
  Object.assign(window.electronAPI, { deviceLink: { invoke, onRemotePush } });
  Object.assign(window.electronAPI.maker, { onProvidersChanged });
  const remoteProvider = { ...kimiProvider, routing: { pi: {} }, kimiCodingUsageAgents: ['pi'] } as unknown as ProviderView;
  const hook = renderHook(({ device }) => useProviderAccountUsage(remoteProvider, 'pi', device), {
    initialProps: { device: sharedTaskHostPeer('shared-task', 'host-device') },
  });
  await act(async () => {});
  expect(hook.result.current.result).toEqual({ status: 'unavailable', error: 'unknown' });
  await act(async () => { hook.result.current.refresh(); });
  await act(async () => { vi.advanceTimersByTime(180_000); });
  expect(hook.result.current.result).toEqual({ status: 'unavailable', error: 'unknown' });
  expect(hook.result.current.busy).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
  expect(fetchUsage).not.toHaveBeenCalled();
  expect(onRemotePush).not.toHaveBeenCalled();
  expect(onProvidersChanged).not.toHaveBeenCalled();
  hook.rerender({ device: 'mac-a' });
  await act(async () => {});
  expect(invoke).toHaveBeenCalledWith('mac-a', 'maker:usage:kimi-coding', [{ providerId: 'kimi-test', agent: 'pi', forceRefresh: false }]);
  expect(onRemotePush).toHaveBeenCalled();
});

it('reads OpenCode Go quota from the selected computer on its own allowlisted channel', async () => {
  const invoke = vi.fn().mockResolvedValueOnce(opencodeGoReady);
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  const remoteProvider = { ...opencodeGoProvider, routing: {}, opencodeGoUsageAgents: ['codex'] } as unknown as ProviderView;
  const hook = renderHook(() => useProviderAccountUsage(remoteProvider, 'codex', 'mac-a'));
  await act(async () => {});
  expect(hook.result.current.result).toEqual(opencodeGoReady);
  expect(invoke).toHaveBeenCalledWith('mac-a', 'maker:usage:opencode-go', [{ providerId: 'opencode-go', agent: 'codex', forceRefresh: false }]);
  expect(fetchUsage).not.toHaveBeenCalled();
});

it.each(['provider-group:changed', 'maker:provider:changed'])(
  'reloads remote quota once for a burst of %s notifications from the current host',
  async channel => {
    setDataOwnerGeneration('usage-owner', 5);
    const currentStamp = { dataOwnerId: 'usage-owner', ownerGeneration: 5 };
    type Listener = (push: { deviceId: string; channel: string }, stamp: unknown) => void;
    const subscribers = new Set<Listener>();
    const send = (deviceId: string, stamp: unknown) => {
      for (const receive of [...subscribers]) receive({ deviceId, channel }, stamp);
    };
    let finish!: (value: ProviderAccountUsageResult) => void;
    const fresh = { status: 'unavailable', error: 'auth' } as const;
    const invoke = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(fresh);
    Object.assign(window.electronAPI, { deviceLink: { invoke, onRemotePush: (fn: Listener) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    } } });
    const remoteProvider = { ...opencodeGoProvider, routing: {}, opencodeGoUsageAgents: ['codex'] } as unknown as ProviderView;
    const hook = renderHook(() => useProviderAccountUsage(remoteProvider, 'codex', 'usage-host', { live: true }));
    await act(async () => {});
    await act(async () => {
      send('other-host', currentStamp);
      send('usage-host', { ...currentStamp, ownerGeneration: 4 });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => {
      send('usage-host', currentStamp);
      send('usage-host', currentStamp);
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hook.result.current.result).toEqual(fresh);
    await act(async () => finish(opencodeGoReady));
    expect(hook.result.current.result).toEqual(fresh);
    setDataOwnerGeneration('next-owner', 6);
    await act(async () => send('usage-host', currentStamp));
    expect(invoke).toHaveBeenCalledTimes(2);
  },
);

it('keeps an explicit OpenCode refresh newer than an automatic pending read', async () => {
  let finish!: (value: ProviderAccountUsageResult) => void;
  const fresh = { ...opencodeGoReady, snapshot: { ...opencodeGoReady.snapshot, fetchedAt: 99 } } as ProviderAccountUsageResult;
  fetchUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(fresh);
  const hook = renderHook(() => useProviderAccountUsage(opencodeGoProvider, 'codex', null, { live: true }));
  await act(async () => {});
  act(() => hook.result.current.refresh());
  await act(async () => {});
  expect(fetchUsage).toHaveBeenCalledTimes(2);
  expect(hook.result.current.result).toEqual(fresh);
  await act(async () => finish(opencodeGoReady));
  expect(hook.result.current.result).toEqual(fresh);
});

it('clears Kimi quota when the host broadcasts a credential change on the same connection', async () => {
  let changed!: () => void;
  Object.assign(window.electronAPI.maker, { onProvidersChanged: (callback: () => void) => { changed = callback; return () => {}; } });
  fetchUsage.mockResolvedValueOnce(kimiReady).mockImplementationOnce(() => new Promise(() => {}));
  const hook = renderHook(() => useProviderAccountUsage(kimiProvider, 'pi'));
  await act(async () => {});
  expect(hook.result.current.result).toEqual(kimiReady);
  act(() => changed());
  expect(hook.result.current.result).toBeNull();
  expect(fetchUsage).toHaveBeenCalledTimes(2);
});

it('settles live Kimi quota after StrictMode replays the observation', async () => {
  let finish!: (result: ProviderAccountUsageResult) => void;
  fetchUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(kimiReady);
  const hook = renderHook(() => useProviderAccountUsage(kimiProvider, 'pi', null, { live: true }), {
    reactStrictMode: true,
  });
  await act(async () => {});
  expect(fetchUsage).toHaveBeenCalledTimes(1);
  await act(async () => finish(kimiReady));
  expect(fetchUsage).toHaveBeenCalledTimes(2);
  expect(hook.result.current.result).toEqual(kimiReady);
});

it.each([
  { mode: 'default', live: false, intervalMs: 60_000, shortHideMs: 10_000 },
  { mode: 'live', live: true, intervalMs: 15_000, shortHideMs: 5_000 },
])('pauses $mode background polling while hidden and catches up on visibility resume', async ({ live, intervalMs, shortHideMs }) => {
  const setVisibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  let emitHidden: ((hidden: boolean) => void) | undefined;
  Object.assign(window.electronAPI, {
    onWindowHiddenChange: (cb: (hidden: boolean) => void) => {
      emitHidden = cb;
      return () => { emitHidden = undefined; };
    },
  });
  fetchUsage.mockResolvedValue(ready);
  const disposeGate = installHiddenAnimationGate();
  try {
    const hook = renderHook(() => useProviderAccountUsage(provider, 'claude-code', null, { live }));
    await act(async () => {});
    expect(fetchUsage).toHaveBeenCalledTimes(1);

    await act(async () => { setVisibility('hidden'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(shortHideMs); });
    expect(fetchUsage).toHaveBeenCalledTimes(1);

    await act(async () => { setVisibility('visible'); });
    expect(fetchUsage).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(intervalMs - shortHideMs); });
    expect(fetchUsage).toHaveBeenCalledTimes(2);

    await act(async () => { emitHidden?.(true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(intervalMs * 2); });
    expect(fetchUsage).toHaveBeenCalledTimes(2);

    await act(async () => { emitHidden?.(false); });
    expect(fetchUsage).toHaveBeenCalledTimes(3);

    hook.unmount();
  } finally {
    disposeGate();
    setVisibility('visible');
  }
});
