// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';
import { useProviderUsageSnapshots } from '@/components/new-chat/useProviderWeeklyQuota';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useClaudeSubscriptionUsage } from '@/hooks/useClaudeSubscriptionUsage';
import { useXaiSubscriptionUsage } from '@/hooks/useXaiSubscriptionUsage';
import { useXaiRateLimit } from '@/hooks/useXaiRateLimit';
import { useAccountUsage } from '@/hooks/useAccountUsage';
import { readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { PluginEngineUsageChip } from '@/components/status/PluginEngineUsageChip';
import { resetPluginEnginesStoreForTests, usePluginEngines } from '@/hooks/usePluginEngines';

afterEach(() => { cleanup(); setDataOwnerGeneration(null); vi.unstubAllGlobals(); });

it('shares plugin account usage across task switches without leaking it to a new account', async () => {
  setDataOwnerGeneration('quota-first');
  const snapshot = { updatedAt: 1234, windows: [{ label: 'Shared quota', remainingPercent: 42 }] };
  let finish!: (value: unknown) => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(null);
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
  const mount = () => render(
    <I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey="demo:acp" deviceId="remote-desk" running={false} />
    </I18nextProvider>,
  );
  const first = mount();
  await act(async () => {});
  first.unmount();
  const second = mount();
  await act(async () => finish(snapshot));
  expect(second.getByRole('button').textContent).toContain('Shared quota');
  second.unmount();
  const third = mount();
  await act(async () => {});
  expect(third.getByRole('button').textContent).toContain('Shared quota');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('remote-desk', 'maker:get-plugin-engine-usage', ['demo:acp']);
  third.unmount();
  setDataOwnerGeneration('quota-second');
  const otherAccount = mount();
  await act(async () => {});
  expect(otherAccount.queryByRole('button')).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('reads each remote task account when viewing a host task or borrowing its engine', async () => {
  setDataOwnerGeneration('remote-task-quota');
  const invoke = vi.fn(async (_device: string, _channel: string, [, task]: [string, { sessionId: string; hosted?: boolean }?]) => ({
    updatedAt: 1234, windows: [{ label: 'Quota', remainingPercent: task?.hosted ? 98 : task?.sessionId === 'second' ? 81 : task ? 73 : 66 }],
  }));
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: { quotaCard: { remainingPercent: '{{percent}}% left' } } } } });
  const mount = (sessionId: string, hosted = false) => render(<I18nextProvider i18n={i18n}>
    <PluginEngineUsageChip engineKey="demo:acp" deviceId="desk" sessionId={sessionId} hosted={hosted} running={false} />
  </I18nextProvider>);
  const first = mount('first');
  expect((await first.findByRole('button')).textContent).toContain('73%');
  first.unmount();
  const otherTask = mount('second');
  expect((await otherTask.findByRole('button')).textContent).toContain('81%');
  otherTask.unmount();
  const second = mount('second', true);
  const button = await second.findByRole('button');
  expect(button.textContent).toContain('98%');
  fireEvent.click(button);
  expect((await second.findByRole('dialog')).textContent).toContain('98%');
  expect(invoke.mock.calls.map(call => call[2])).toEqual([
    ['demo:acp', { sessionId: 'first' }], ['demo:acp', { sessionId: 'second' }],
    ['demo:acp', { sessionId: 'second', hosted: true }],
  ]);
});

it('uses the bound local engine account when viewing projects hosted for different computers', async () => {
  setDataOwnerGeneration('local-hosted-quota');
  const getPluginEngineUsage = vi.fn(async (_key: string, task: { hostedForDeviceId?: string }) => ({
    updatedAt: 1, windows: [{ label: 'Quota', remainingPercent: task.hostedForDeviceId === 'a' ? 73 : 42 }],
  }));
  vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage } });
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
  const mount = (device: string) => render(<I18nextProvider i18n={i18n}>
    <PluginEngineUsageChip engineKey="demo:acp" deviceId={null} sessionId="s1" hosted hostedForDeviceId={device} running={false} />
  </I18nextProvider>);
  const first = mount('a');
  expect((await first.findByRole('button')).textContent).toContain('73%');
  first.unmount();
  expect((await mount('c').findByRole('button')).textContent).toContain('42%');
  expect(getPluginEngineUsage.mock.calls).toEqual([
    ['demo:acp', { sessionId: 's1', hosted: true, hostedForDeviceId: 'a' }],
    ['demo:acp', { sessionId: 's1', hosted: true, hostedForDeviceId: 'c' }],
  ]);
});

it('reads and caches each remote task quota on its host', async () => {
  setDataOwnerGeneration('remote-task-quota');
  const invoke = vi.fn(async (_device, _channel, [, task]) => ({
    updatedAt: 1, windows: [{ label: 'Quota', remainingPercent: task?.sessionId === 'a' ? 98 : task?.sessionId === 'b' ? 37 : 66 }],
  }));
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const read = (id?: string) => readPluginEngineUsage(getDataOwnerGeneration(), 'host', 'demo:acp', id ? { sessionId: id } : undefined).result;
  for (const [id, remainingPercent] of [['a', 98], ['b', 37], [undefined, 66], ['a', 98]] as const) {
    expect(await read(id)).toMatchObject({ windows: [{ remainingPercent }] });
  }
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('shows the pending balance after models change in the local catalogue', async () => {
  const engine = { key: 'demo:local', providerId: 'acp-plugin:demo:local', name: 'Demo', reportsUsage: true, models: [] as { id: string }[] };
  let push!: (list: typeof engine[]) => void;
  let finish!: (value: unknown) => void;
  const getPluginEngineUsage = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', { maker: {
    getPluginEngineUsage,
    listPluginEngines: async () => [engine],
    onPluginEnginesChanged: (cb: typeof push) => { push = cb; return () => {}; },
  } });
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: { providerAccountUsage: { deepSeek: { chipBalance: '{{balance}}' } } } } } });
  try {
    const catalogue = renderHook(() => usePluginEngines());
    await waitFor(() => expect(catalogue.result.current[0]?.key).toBe(engine.key));
    const chip = render(<I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey={engine.key} deviceId={null} running={false} />
    </I18nextProvider>);
    await waitFor(() => expect(getPluginEngineUsage).toHaveBeenCalledTimes(1));
    await act(async () => { push([{ ...engine, models: [{ id: 'new-model' }] }]); });
    await act(async () => finish({ updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] }));
    expect(chip.getByRole('button').textContent).toContain('USD');
    expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    resetPluginEnginesStoreForTests();
  }
});

const sources = [
  { name: 'Anthropic', hook: useClaudeSubscriptionUsage,
    read: 'getClaudeSubscription', push: 'onClaudeSubscriptionChanged' },
  { name: 'xAI', hook: useXaiSubscriptionUsage,
    read: 'getXaiSubscription', push: 'onXaiSubscriptionChanged' },
];
const previous = { accountId: 'a', fiveHour: { utilization: 20 }, creditUsagePercent: 20 };
const next = { ...previous, fiveHour: { utilization: 30 }, creditUsagePercent: 30 };

function usePickerUsage(id: string) {
  const provider: ProviderView = {
    id, name: id, source: 'builtin', connected: true, auth: { method: 'oauth' },
    access: { kind: 'subscription', product: 'test' }, agents: [], routing: {}, models: {},
  };
  const details = useProviderUsageSnapshots(provider, { deviceId: null },
    { web: true, zhipuPerRuntime: true, readCommandCode: false });
  const rail = useProviderUsageSnapshots(provider, { deviceId: null }, { allowBailianPersonal: true });
  return [details, rail];
}

it('shares a Codex rate limit read between picker details and rail', async () => {
  setDataOwnerGeneration('codex-picker');
  const pending = Promise.withResolvers<unknown>();
  const reader = vi.fn().mockReturnValue(pending.promise);
  vi.stubGlobal('electronAPI', { maker: { usage: { getCodexRateLimits: reader } } });
  const panel = renderHook(() => usePickerUsage('openai'));
  expect(reader).toHaveBeenCalledTimes(1);
  const secondary = { windowMinutes: 10080, usedPercent: 20 };
  await act(async () => pending.resolve({ account: { planType: 'plus' }, rateLimits: { secondary } }));
  expect(panel.result.current.map(usage => usage.codex?.buckets?.codex?.secondary)).toEqual([secondary, secondary]);
  expect(reader).toHaveBeenCalledTimes(1);
});

for (const source of sources) {
  describe(`${source.name} subscription display cache`, () => {
    function setup(reader = vi.fn().mockResolvedValue(previous)) {
      let push: ((value: unknown) => void) | undefined;
      vi.stubGlobal('electronAPI', { maker: { usage: {
        [source.read]: reader,
        [source.push]: (callback: (value: unknown) => void) => { push = callback; return vi.fn(); },
      } } });
      return { reader, push: (value: unknown) => push?.(value) };
    }
    it.each(['clear', 'unmount'] as const)('cancels a live recovery reread after %s', async stop => {
      let resolve!: (value: unknown) => void;
      const { reader, push } = setup(vi.fn().mockImplementation(() => new Promise(done => { resolve = done; })));
      const other = renderHook(() => source.hook(true));
      const live = renderHook(({ enabled }) => source.hook(enabled, undefined, { live: true }),
        { initialProps: { enabled: true } });
      live.rerender({ enabled: false });
      live.rerender({ enabled: true });
      expect(reader).toHaveBeenCalledTimes(1);
      if (stop === 'clear') act(() => push(null));
      else live.unmount();
      await act(async () => resolve(previous));
      expect(reader).toHaveBeenCalledTimes(1);
      expect(other.result.current).toBe(stop === 'clear' ? null : previous);
    });

    function usePickerSnapshots() {
      const id = source.name.toLowerCase();
      const key = id === 'anthropic' ? 'claude' : 'xai';
      return usePickerUsage(id).map(usage => usage[key]);
    }

    it('shares a pending read between picker details and rail without overwriting a newer push', async () => {
      setDataOwnerGeneration('picker-shared');
      const pending = Promise.withResolvers<unknown>();
      const { reader, push } = setup(vi.fn().mockReturnValue(pending.promise));
      const panel = renderHook(usePickerSnapshots);
      expect(reader).toHaveBeenCalledExactlyOnceWith(source.name.toLowerCase());
      act(() => push(next));
      await act(async () => pending.resolve(previous));
      expect(panel.result.current).toEqual([next, next]);
      expect(reader).toHaveBeenCalledTimes(1);
    });

    it('refreshes once on a quick picker reopen while the initial read is still pending', async () => {
      setDataOwnerGeneration('picker-reopen');
      const pending = Promise.withResolvers<unknown>();
      const { reader } = setup(vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(next));
      const first = renderHook(usePickerSnapshots);
      first.unmount();
      const second = renderHook(usePickerSnapshots);
      expect(reader).toHaveBeenCalledTimes(1);
      await act(async () => pending.resolve(previous));
      expect(reader).toHaveBeenCalledTimes(2);
      expect(second.result.current).toEqual([next, next]);
    });

    it('retains latest-read priority for ordinary simultaneous consumers', async () => {
      const replies: Array<(value: unknown) => void> = [];
      setup(vi.fn().mockImplementation(() => new Promise(resolve => replies.push(resolve))));
      const first = renderHook(() => source.hook(true));
      const second = renderHook(() => source.hook(true));
      expect(replies).toHaveLength(2);
      await act(async () => replies[1](next));
      await act(async () => replies[0](previous));
      expect(first.result.current).toBe(next);
      expect(second.result.current).toBe(next);
    });

    it('reopens and re-enables synchronously with cached data during refresh failures', async () => {
      const { reader } = setup();
      const first = renderHook(({ enabled }) => source.hook(enabled), { initialProps: { enabled: true } });
      await waitFor(() => expect(first.result.current).toBe(previous));
      reader.mockRejectedValue(new Error('offline'));
      first.rerender({ enabled: false });
      expect(first.result.current).toBeNull();
      first.rerender({ enabled: true });
      expect(first.result.current).toBe(previous);
      first.unmount();
      const second = renderHook(() => source.hook(true));
      expect(second.result.current).toBe(previous);
      await act(async () => {});
      expect(second.result.current).toBe(previous);
    });
    it.each([next, null])('new push wins over a delayed read: %j', async value => {
      let resolve!: (value: unknown) => void;
      const { push } = setup(vi.fn().mockImplementation(() => new Promise(done => { resolve = done; })));
      const hook = renderHook(() => source.hook(true));
      act(() => push(value));
      await act(async () => resolve(previous));
      expect(hook.result.current).toBe(value);
    });
    it('receives logout clears while all panels are unmounted', async () => {
      const { reader, push } = setup();
      const first = renderHook(() => source.hook(true));
      await waitFor(() => expect(first.result.current).toBe(previous));
      first.unmount();
      act(() => push(null));
      reader.mockImplementation(() => new Promise(() => {}));
      const second = renderHook(() => source.hook(true));
      expect(second.result.current).toBeNull();
    });
    it('keeps explicit persisted null authoritative', async () => {
      const { reader } = setup();
      const first = renderHook(() => source.hook(true));
      await waitFor(() => expect(first.result.current).toBe(previous));
      first.unmount();
      reader.mockResolvedValue(null);
      const second = renderHook(() => source.hook(true));
      expect(second.result.current).toBe(previous);
      await waitFor(() => expect(second.result.current).toBeNull());
    });
    it('isolates owner changes and rejects old-owner reads', async () => {
      let resolve!: (value: unknown) => void;
      const reader = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done; }))
        .mockImplementation(() => new Promise(() => {}));
      setup(reader);
      const hook = renderHook(() => source.hook(true));
      act(() => setDataOwnerGeneration('other-owner'));
      hook.rerender();
      await act(async () => resolve(previous));
      expect(hook.result.current).toBeNull();
    });
    it('shares refreshed snapshots with other mounted consumers', async () => {
      const { reader } = setup();
      const first = renderHook(() => source.hook(true));
      await waitFor(() => expect(first.result.current).toBe(previous));
      reader.mockResolvedValue(next);
      const second = renderHook(() => source.hook(true));
      await waitFor(() => expect(second.result.current).toBe(next));
      expect(first.result.current).toBe(next);
    });
  });
}

it('xAI instantaneous limits reselect cached pushes without adding a reader', () => {
  let push!: (value: unknown) => void;
  vi.stubGlobal('electronAPI', { maker: { usage: {
    onXaiRateLimitChanged: (callback: typeof push) => { push = callback; return vi.fn(); },
  } } });
  const hook = renderHook(({ enabled }) => useXaiRateLimit(enabled), { initialProps: { enabled: true } });
  const value = { remainingRequests: 12 };
  act(() => push(value));
  hook.rerender({ enabled: false });
  expect(hook.result.current).toBeNull();
  hook.rerender({ enabled: true });
  expect(hook.result.current).toBe(value);
  act(() => setDataOwnerGeneration('next'));
  hook.rerender({ enabled: true });
  expect(hook.result.current).toBeNull();
});

it.each(['close', 'clear', 'owner', 'provider'] as const)('cancels a live Codex account recovery queue on %s', async stop => {
  setDataOwnerGeneration(`account-live-${stop}`);
  const value = (id: string, usedPercent: number) => ({ providerId: id, primary: { usedPercent } });
  const pushes = new Map<string, Set<(payload: unknown) => void>>();
  let finish!: (payload: unknown) => void;
  const reader = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation((_kind, id: string) => Promise.resolve(value(id, 96)));
  vi.stubGlobal('electronAPI', { maker: { usage: {
    getAccount: reader,
    onCodexAccountChanged: (callback: (payload: unknown) => void, id: string) => {
      const listeners = pushes.get(id) ?? new Set();
      listeners.add(callback); pushes.set(id, listeners);
      return () => listeners.delete(callback);
    },
  } } });
  const id = 'openai-live-account';
  const ordinary = renderHook(() => useAccountUsage(undefined, 'codex', 'app-server', undefined, id));
  const live = renderHook(({ enabled, providerId }) => useAccountUsage(undefined, enabled ? 'codex' : undefined,
    'app-server', undefined, providerId, { live: true }), { initialProps: { enabled: true, providerId: id } });
  const second = renderHook(() => useAccountUsage(undefined, 'codex', 'app-server', undefined, id, { live: true }));
  expect(reader).toHaveBeenCalledTimes(1);
  live.rerender({ enabled: false, providerId: id });
  live.rerender({ enabled: true, providerId: id });
  expect(reader).toHaveBeenCalledTimes(1);
  if (stop === 'close') {
    ordinary.unmount();
    live.unmount();
  }
  else if (stop === 'clear') act(() => pushes.get(id)?.forEach(push => push(null)));
  else {
    if (stop === 'owner') setDataOwnerGeneration('next-account-owner');
    live.rerender({ enabled: true, providerId: stop === 'provider' ? 'openai-other' : id });
    await act(async () => {});
    expect(live.result.current?.primary?.usedPercent).toBe(96);
  }
  await act(async () => finish(value(id, 73)));
  expect(reader).toHaveBeenCalledTimes(stop === 'close' || stop === 'clear' ? 1 : 2);
  if (stop === 'close' || stop === 'provider') {
    if (stop === 'provider') expect(ordinary.result.current?.primary?.usedPercent).toBe(73);
    expect(second.result.current?.primary?.usedPercent).toBe(73);
  } else expect(ordinary.result.current).toBeNull();
  if (stop === 'clear') expect(live.result.current).toBeNull();
  if (stop === 'owner' || stop === 'provider') expect(live.result.current?.primary?.usedPercent).toBe(96);
});

it('keeps ordinary Codex warm-start cancellation when no live card shared it', async () => {
  setDataOwnerGeneration('ordinary-account-cancel');
  let finish!: (payload: unknown) => void;
  const reader = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValue(new Error('temporarily unavailable'));
  vi.stubGlobal('electronAPI', { maker: { usage: { getAccount: reader } } });
  const hook = renderHook(({ enabled }) => useAccountUsage(undefined, enabled ? 'codex' : undefined),
    { initialProps: { enabled: true } });
  hook.rerender({ enabled: false });
  hook.rerender({ enabled: true });
  expect(reader).toHaveBeenCalledTimes(2);
  await act(async () => finish({ primary: { usedPercent: 73 } }));
  expect(hook.result.current).toBeNull();
});

it('OpenAI status quota reselects account/source caches and ignores pre-push reads', async () => {
  const pushes = new Map<string, Array<(value: unknown) => void>>();
  let resolve!: (value: unknown) => void;
  const reader = vi.fn().mockImplementation(() => new Promise(done => { resolve = done; }));
  vi.stubGlobal('electronAPI', { maker: { usage: {
    getAccount: reader,
    onCodexAccountChanged: (callback: (value: unknown) => void, id = 'openai') => {
      pushes.set(id, [...(pushes.get(id) ?? []), callback]); return vi.fn();
    },
  } } });
  const hook = renderHook(({ id }) => useAccountUsage(undefined, 'codex', 'openai-web', 'gpt-6', id),
    { initialProps: { id: 'openai' } });
  const quota = { source: 'openai-web', primary: { usedPercent: 20 } };
  act(() => pushes.get('openai')?.forEach(push => push(quota)));
  await act(async () => resolve({ source: 'openai-web', primary: { usedPercent: 5 } }));
  expect(hook.result.current?.primary?.usedPercent).toBe(20);
  hook.rerender({ id: 'openai-b' });
  expect(hook.result.current).toBeNull();
  hook.rerender({ id: 'openai' });
  expect(hook.result.current?.primary?.usedPercent).toBe(20);
});

describe('OpenAI quota during a deferred account switch', () => {
  it.each([
    ['openai', 'empty'], ['openai', 'offline'],
    ['openai-a', 'empty'], ['openai-a', 'offline'],
  ])('keeps %s turn events out of the selected account when reads are %s', async (runningId, readResult) => {
    setDataOwnerGeneration(`${runningId}-${readResult}`);
    const pushes = new Map<string, Set<(value: unknown) => void>>();
    const events = new Set<(value: unknown) => void>();
    const reader = readResult === 'empty'
      ? vi.fn().mockResolvedValue(null)
      : vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('electronAPI', { maker: {
      onEvent: (callback: (value: unknown) => void) => {
        events.add(callback); return () => events.delete(callback);
      },
      usage: {
        getAccount: reader,
        onCodexAccountChanged: (callback: (value: unknown) => void, id = 'openai') => {
          const listeners = pushes.get(id) ?? new Set();
          listeners.add(callback); pushes.set(id, listeners);
          return () => listeners.delete(callback);
        },
      },
    } });
    const push = (id: string, value: unknown) => pushes.get(id)?.forEach(callback => callback(value));
    const quota = (usedPercent: number) => ({ source: 'codex-app-server', primary: { usedPercent } });
    const hook = renderHook(({ id }) => useAccountUsage('same-session', 'codex', 'app-server', 'gpt-6', id),
      { initialProps: { id: 'openai-b' } });
    act(() => push('openai-b', quota(20)));
    hook.rerender({ id: runningId });
    act(() => push(runningId, quota(40)));
    hook.rerender({ id: 'openai-b' });
    await act(async () => {});
    act(() => {
      events.forEach(callback => callback({ sessionId: 'same-session',
        event: { type: 'account_usage', source: 'codex', data: quota(90) } }));
      push(runningId, quota(90));
    });
    expect(hook.result.current?.primary?.usedPercent).toBe(20);
    hook.rerender({ id: runningId });
    expect(hook.result.current?.primary?.usedPercent).toBe(90);
    hook.rerender({ id: 'openai-b' });
    expect(hook.result.current?.primary?.usedPercent).toBe(20);
    act(() => push('openai-b', null));
    expect(hook.result.current).toBeNull();
  });
});

it('isolates Grok instantaneous limits per connection and clears an unmounted account only', () => {
  const pushes = new Map<string, (value: unknown) => void>();
  vi.stubGlobal('electronAPI', { maker: { usage: {
    onXaiRateLimitChanged: (cb: (value: unknown) => void, id: string) => { pushes.set(id, cb); return vi.fn(); },
  } } });
  const hook = renderHook(({ id }) => useXaiRateLimit(true, id), { initialProps: { id: 'xai-a' } });
  const a = { remainingRequests: 12 };
  act(() => pushes.get('xai-a')?.(a));
  hook.rerender({ id: 'xai-b' });
  expect(hook.result.current).toBeNull();
  const b = { remainingRequests: 3 };
  act(() => pushes.get('xai-b')?.(b));
  act(() => pushes.get('xai-a')?.(null));
  expect(hook.result.current).toBe(b);
  hook.rerender({ id: 'xai-a' });
  expect(hook.result.current).toBeNull();
  hook.rerender({ id: 'xai-b' });
  expect(hook.result.current).toBe(b);
});
