// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { BotModelRoute } from '../../../../shared/botModelChain';
import { BOT_SETTINGS_CAPABILITY_FIELDS } from '../../../../shared/botRemoteSettings';
import { capabilitiesFollowingDefault, capabilitiesWithModelChain, createBuddyModelSaveQueue } from '../botModelChainPatch';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { __resetAvailableAgentsCacheForTest, useAvailableAgents } from '@/hooks/useAvailableAgents';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/localCatalogSnapshot', () => ({ refreshLocalCatalogSnapshot: vi.fn() }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  refreshLocalCapabilities: vi.fn(async () => {}),
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
}));
const selection = vi.hoisted(() => ({ harness: 'pi', providerId: 'xd', model: 'z-ai/glm-5.3-flash', effort: 'medium', fastMode: false }));
const visibility = vi.hoisted(() => ({ enabled: true, version: 0 }));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  migrateModelVisibilityDefaults: vi.fn(),
  isModelEnabled: () => visibility.enabled,
  getModelVisibilityVersion: () => visibility.version,
}));
vi.mock('@/state/newMakerDraft', () => ({
  getDraft: () => ({ lastByVendor: { pi: {}, cc: {}, codex: {} } }),
  getDraftForPreferenceSync: () => ({ vendor: selection.harness, lastByVendor: { [selection.harness]: selection }, fastModeByModel: {} }),
  getPersistedVendorModel: () => '',
}));
vi.mock('@/lib/modelDefinitions', () => ({
  getDefaultModelForVendor: () => ({ id: '', defaultEffort: 'medium' }),
}));

const gateway: BotModelRoute = {
  harness: 'pi', providerId: 'xd', model: 'auto', effort: 'medium', fastMode: false,
};
const openai: BotModelRoute = {
  harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'medium', fastMode: false,
};

function providers(gatewayConnected: boolean, openaiConnected: boolean): ProviderView[] {
  return [gateway, openai].map((route, index) => ({
    id: route.providerId,
    name: route.providerId,
    source: 'builtin',
    auth: { method: index === 0 ? 'managed' : 'oauth' },
    connected: index === 0 ? gatewayConnected : openaiConnected,
    agents: [route.harness],
    routing: { [route.harness]: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
    access: index === 0 ? { kind: 'managed' } : { kind: 'subscription', product: 'openai' },
    models: { [route.harness]: [{
      id: route.model, name: route.model, status: 'active', sortOrder: 0,
      contextWindow: 200_000, efforts: ['medium', 'high'], defaultEffort: 'medium',
      supportsFastMode: false, newSessionDefault: [route.harness], supportsImageInput: true,
    }] },
  })) as unknown as ProviderView[];
}

const listeners = new Set<() => void>();
async function setup(options: { customized?: boolean; empty?: boolean; pending?: boolean } = {}) {
  const initial = options.empty ? [] : [gateway];
  let resolveSettings!: (state: { modelChain: BotModelRoute[]; isCustomized: boolean }) => void;
  const getModelChainSettings = vi.fn(() => options.pending
    ? new Promise<{ modelChain: BotModelRoute[]; isCustomized: boolean }>((resolve) => {
      resolveSettings = resolve;
    })
    : Promise.resolve({ modelChain: initial, isCustomized: options.customized === true }));
  const setModelChainSettings = vi.fn(async ({ modelChain }: { modelChain: BotModelRoute[] }) => ({
    modelChain, isCustomized: true,
  }));
  const resetModelChainSettings = vi.fn(async () => ({ modelChain: [gateway], isCustomized: false }));
  const list = vi.fn(async () => []);
  const create = vi.fn(async (input: Record<string, unknown>) => ({
    ...input, enabled: true, createdAt: 1, sessions: [],
  }));
  const listAvailableAgents = vi.fn(async (): Promise<('pi' | 'codex')[]> => ['pi', 'codex']);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { bots: { getModelChainSettings, setModelChainSettings, resetModelChainSettings, list, create } },
    maker: {
      listAvailableAgents,
      onAgentsChanged: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    },
  } });
  const snapshots = await import('@/lib/providersSnapshotStore');
  const publish = (next: ProviderView[]) => act(() => {
    snapshots.commitProvidersSnapshot(snapshots.beginProvidersRefresh(), {
      dataOwnerId: null, ownerGeneration: getDataOwnerGeneration().generation, providers: next, providerOrder: next.map((item) => item.id),
    });
  });
  publish(providers(!options.empty, false));
  const store = await import('../botStore');
  void store.ensureBotProfilesLoaded();
  await waitFor(() => expect(getModelChainSettings).toHaveBeenCalledOnce());
  if (!options.pending) await waitFor(() => expect(list).toHaveBeenCalledOnce());
  // The global editor is retired. Keep exercising the real roster hook used
  // by teammate creation/settings and the retained default/override store.
  renderHook(() => useAvailableAgents());
  await waitFor(() => expect(listAvailableAgents).toHaveBeenCalledOnce());
  const agents = await import('@/hooks/useAvailableAgents');
  await waitFor(() => expect(agents.getCachedAvailableVendors()).toEqual(new Set(['pi', 'codex'])));
  return {
    store, publish, getModelChainSettings, setModelChainSettings, resetModelChainSettings, resolveSettings,
    changeAgents: async (next: ('pi' | 'codex')[]) => {
      listAvailableAgents.mockResolvedValue(next);
      await act(async () => { for (const listener of listeners) listener(); });
      await waitFor(() => expect(agents.getCachedAvailableVendors()).toEqual(new Set(next)));
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  setDataOwnerGeneration(null);
  __resetAvailableAgentsCacheForTest();
});
afterEach(() => cleanup());

describe('live derived Bot defaults', () => {
  beforeEach(() => { visibility.enabled = true; visibility.version = 0; Object.assign(selection, gateway); });
  // Unit regression: removing the global editor must not drop coverage of
  // defaults, saved overrides, or stale hydration after provider/roster changes.
  // A provider connection change is the minimal input; assert the chain used
  // by teammate creation/restoration through the production store.
  it('ignores new-task selections in derived defaults and new teammate creation', async () => {
    const api = await setup();
    Object.assign(selection, { ...openai, effort: 'high', fastMode: true });
    api.publish(providers(true, false));
    expect(api.store.getEffectiveBotModelChain()).toEqual([gateway]);
    let bot!: Awaited<ReturnType<typeof api.store.addBotProfileAndWait>>;
    await act(async () => { bot = await api.store.addBotProfileAndWait({ name: 'Independent', description: '' }); });
    expect(bot.capabilities.modelChain).toEqual([gateway]);
    expect(bot.capabilities).toMatchObject({ effort: 'medium', fastMode: false, providerId: 'xd' });
    expect(api.setModelChainSettings).not.toHaveBeenCalled();
  });

  it('expires a hydrated default after model toggles change without a catalog change', async () => {
    const api = await setup();
    visibility.enabled = false;
    visibility.version += 1;
    expect(api.store.getEffectiveBotModelChain()).toEqual([]);
    expect(api.setModelChainSettings).not.toHaveBeenCalled();
  });

  it('updates derived defaults after a connection change and preserves a saved override', async () => {
    const api = await setup();
    expect(api.store.getEffectiveBotModelChain()).toEqual([gateway]);
    api.publish(providers(false, true));
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
    expect(api.setModelChainSettings).not.toHaveBeenCalled();
    await act(async () => {
      await api.store.setBotGlobalModelChain(api.store.getEffectiveBotModelChain()
        .map((route) => ({ ...route, effort: 'high' })));
    });
    await waitFor(() => expect(api.setModelChainSettings).toHaveBeenCalledWith({
      modelChain: [{ ...openai, effort: 'high' }],
    }));
    api.publish(providers(true, false));
    expect(api.store.getEffectiveBotModelChain()).toEqual([{ ...openai, effort: 'high' }]);
  });

  it('recovers a hydrated empty chain after connecting and returns to empty after disconnecting', async () => {
    const api = await setup({ empty: true });
    expect(api.store.getEffectiveBotModelChain()).toEqual([]);
    api.publish(providers(false, true));
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
    api.publish(providers(false, false));
    expect(api.store.getEffectiveBotModelChain()).toEqual([]);
  });

  it('recomputes defaults when engines are removed or installed without a provider update', async () => {
    const api = await setup();
    api.publish(providers(true, true));
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
    await api.changeAgents(['codex']);
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
    await api.changeAgents([]);
    expect(api.store.getEffectiveBotModelChain()).toEqual([]);
    await api.changeAgents(['pi', 'codex']);
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
  });

  it('preserves a hydrated explicit global override across provider and engine changes', async () => {
    const api = await setup({ customized: true });
    Object.assign(selection, openai);
    api.publish(providers(false, true));
    await api.changeAgents(['codex']);
    expect(api.store.getEffectiveBotModelChain()).toEqual([gateway]);
    expect(api.setModelChainSettings).not.toHaveBeenCalled();
  });

  it('does not revive an obsolete default when its hydration response arrives after a source change', async () => {
    const api = await setup({ pending: true });
    api.publish(providers(false, true));
    await act(async () => api.resolveSettings({ modelChain: [gateway], isCustomized: false }));
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
  });

  it('keeps restored defaults live when sources change while reset is pending', async () => {
    const api = await setup({ customized: true });
    let finishReset!: (state: { modelChain: BotModelRoute[]; isCustomized: boolean }) => void;
    api.resetModelChainSettings.mockImplementationOnce(() => new Promise((resolve) => { finishReset = resolve; }));
    let reset!: Promise<void>;
    await act(async () => { reset = api.store.resetBotGlobalModelChain(); });
    expect(api.resetModelChainSettings).toHaveBeenCalledOnce();
    api.publish(providers(false, true));
    await act(async () => {
      finishReset({ modelChain: [gateway], isCustomized: false });
      await reset;
    });
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
    expect(api.store.isBotGlobalModelChainCustomized()).toBe(false);
    api.publish(providers(false, false));
    expect(api.store.getEffectiveBotModelChain()).toEqual([]);
    expect(api.setModelChainSettings).not.toHaveBeenCalled();
  });

  it('also expires the derived settings cached by profile creation', async () => {
    const api = await setup();
    await act(async () => { await api.store.addBotProfileAndWait({ name: 'Helper', description: '' }); });
    expect(api.getModelChainSettings).toHaveBeenCalledTimes(2);
    api.publish(providers(false, true));
    expect(api.store.getEffectiveBotModelChain()).toEqual([openai]);
  });

  // 依据：capabilitiesWithModelChain / capabilitiesFollowingDefault 展开 ...primary 把 modelGroup 泄漏到 capabilities 顶层，
  // 远程保存触发 BOT_SETTINGS_CAPABILITY_FIELDS 白名单拒绝。最小失败输入（unit）：带 modelGroup 的默认/独立路由。
  it('keeps modelGroup inside modelChain without leaking a top-level capability key', () => {
    const grouped: BotModelRoute = { ...gateway, modelGroup: 'buddy-group' };
    const current = {
      harness: 'pi' as const,
      model: 'auto',
      providerId: 'xd',
      effort: 'medium',
      fastMode: false,
      modelOverride: null,
      modelChain: [gateway],
      modelChainOverride: null,
      skillMode: 'allowlist' as const,
      skillsExcluded: [],
      toolsetMode: 'inherit' as const,
      toolsets: [],
      mcpMode: 'inherit' as const,
      mcpServers: [],
      memory: true,
      inputHandoff: true,
      permissions: 'auto' as const,
      modelGroup: 'stale-top-level',
    };
    const allowed = new Set<string>(BOT_SETTINGS_CAPABILITY_FIELDS);
    for (const next of [
      capabilitiesWithModelChain(current as never, [grouped])!,
      capabilitiesFollowingDefault(current as never, [grouped]),
    ]) {
      expect('modelGroup' in next).toBe(false);
      expect(next.modelChain[0]?.modelGroup).toBe('buddy-group');
      expect(allowed.has('modelGroup')).toBe(false);
    }
  });

  // 依据：合并供应商路由(onUnifiedSelect + onAttach)同 tick 连发两次、选模型组两步保存并发撞上 profile CAS 导致弹「没有保存」。
  // 覆盖缺口：BuddyModelSettings / RemoteBuddyModelsPage 此前直接并发调 update。最小失败输入（unit）：
  // 同 tick 连入两次 enqueue + 在途保存未结束时再入一次 enqueue。
  it('coalesces same-tick updates and serializes in-flight saves per buddy', async () => {
    const calls: Array<{ id: string; chain: BotModelRoute[] | null }> = [];
    const finishers: Array<() => void> = [];
    const onError = vi.fn();
    const queue = createBuddyModelSaveQueue({
      save: (id, chain) => {
        calls.push({ id, chain });
        return new Promise<void>((resolve) => { finishers.push(resolve); });
      },
      onError,
    });
    const attached: BotModelRoute = { ...gateway, modelGroup: 'src:auto:openai' };
    queue.enqueue('filo', [gateway]);
    queue.enqueue('filo', [attached]);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ id: 'filo', chain: [attached] });

    // Second save arrives while first is in flight: waits until first settles rather than racing CAS.
    queue.enqueue('filo', null);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    finishers.shift()!();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ id: 'filo', chain: null });
    finishers.shift()!();
    expect(onError).not.toHaveBeenCalled();
  });

  it('drops unstarted pending saves and suppresses callbacks after dispose', async () => {
    const calls: Array<{ id: string; chain: BotModelRoute[] | null }> = [];
    let rejectInFlight!: (error: Error) => void;
    const onError = vi.fn();
    const onBusyChange = vi.fn();
    const queue = createBuddyModelSaveQueue({
      save: (id, chain) => {
        calls.push({ id, chain });
        return new Promise<void>((_resolve, reject) => { rejectInFlight = reject; });
      },
      onError,
      onBusyChange,
    });
    queue.enqueue('filo', [gateway]);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(onBusyChange).toHaveBeenCalledWith(true);

    // Queued behind the slow in-flight save, then the page unmounts before it can start.
    queue.enqueue('filo', null);
    queue.dispose();
    queue.enqueue('filo', [openai]);
    rejectInFlight(new Error('slow write failed'));
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenCalledTimes(1);
  });
});
