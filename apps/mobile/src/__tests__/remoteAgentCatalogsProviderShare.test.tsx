// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actualSourceIdForModel } from '@cindy/model-providers/registry';
import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
} from '@cindy/device-link';

import { i18n } from '@/i18n';
import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearAllDeviceProviders } from '@/device-link/deviceProvidersCache';
import {
  clearAllProviderShareCatalogs,
  getCachedProviderShareCatalogs,
  subscribeProviderShareCatalogs,
} from '@/device-link/providerShareCatalogCache';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import type { RemoteAgentCatalog } from '@/session/remoteAgentCatalogs';
import {
  clearRemoteAgentCatalogRefreshCooldowns,
  REMOTE_CATALOG_FETCH_CONCURRENCY,
  REMOTE_CATALOG_REFRESH_TTL_MS,
  useRemoteAgentCatalogsWithStatus,
} from '@/session/useRemoteAgentCatalogs';
import { blockedSessionModelAtSend, taskModelCatalogRoutes } from '@/session/sessionModelAtSend';

const provider = (id: string, name: string) => ({
  id,
  name,
  agents: ['claude-code'],
  connected: true,
  remoteInvocationEnabled: true,
  models: { 'claude-code': [{ id: `${id}-model`, name: `${name} Model`, contextWindow: 200_000, efforts: [] }] },
  routing: { 'claude-code': {} },
});

const link = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  readDeviceList: vi.fn(),
  connectionEpoch: 1,
  rosterVersion: 0,
  recoveringDeviceIds: new Set<string>(),
  providerShareCatalogVersions: {} as Record<string, number>,
  status: 'online' as const,
  presenceVersion: 1,
  getPresenceAvailability: vi.fn((_deviceId: string): boolean | null => null),
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => link }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));

const device = (deviceId: string, name: string) => ({
  deviceId,
  name,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  isSelf: false,
});

const receivedShare = {
  agentDeviceId: 'share:share-1',
  shareId: 'share-1',
  providerId: 'anthropic',
  providerLabel: 'Anthropic',
  deviceName: "Magi's Mac Mini",
  owner: { displayName: 'Magi', avatarUrl: null },
  status: 'active',
  hostOnline: true,
  catalog: { providers: [provider('anthropic', 'Anthropic')] },
};

let root: Root;
let host: HTMLDivElement;
let latest: RemoteAgentCatalog[] = [];
let latestSettled = false;
let settledHistory: boolean[] = [];
let retainedCatalog: ReturnType<typeof useRemoteAgentCatalogsWithStatus>['retainedCatalog'];
let pendingCatalog: ReturnType<typeof useRemoteAgentCatalogsWithStatus>['pendingCatalog'];

function Probe(props: Parameters<typeof useRemoteAgentCatalogsWithStatus>[0]) {
  const result = useRemoteAgentCatalogsWithStatus(props);
  latest = result.catalogs;
  latestSettled = result.settled;
  settledHistory.push(result.settled);
  retainedCatalog = result.retainedCatalog;
  pendingCatalog = result.pendingCatalog;
  return null;
}

async function render(props: Parameters<typeof useRemoteAgentCatalogsWithStatus>[0]) {
  await act(async () => {
    root.render(<Probe {...props} />);
  });
  // 让设备清单、目录与分享读取的 promise 链跑完。
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  clearAllDeviceProviders();
  clearAllProviderShareCatalogs();
  clearRemoteAgentCatalogRefreshCooldowns();
  latest = [];
  retainedCatalog = undefined;
  pendingCatalog = undefined;
  link.presenceVersion = 1;
  link.rosterVersion = 0;
  link.recoveringDeviceIds.clear();
  link.providerShareCatalogVersions = {};
  link.getPresenceAvailability.mockImplementation(() => null);
  link.readDeviceList.mockResolvedValue({ devices: [device('controlled', 'Home Mac'), device('studio', 'Studio Mac')] });
  link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
    if (channel === 'maker:provider:list' && deviceId === 'studio') {
      return { providers: [provider('studio-provider', 'Studio Provider')] };
    }
    if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL && deviceId === 'controlled') {
      return { shares: [receivedShare] };
    }
    throw new Error(`unexpected ${deviceId} ${channel}`);
  });
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.clearAllMocks();
});

describe('remote Agent catalogs with provider shares', () => {
  // #11693: the stored model can belong to a different execution computer. The controlled
  // computer's recovery must never suppress or restart that model's read (unit, real hook).
  it('resumes the retained model on the execution computer while the controlled computer is recovering', async () => {
    const route = { agent: 'claude-code' as const, providerId: 'off', modelId: 'off-model' };
    const props = { enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['studio'], keepOnly: true,
      retainedModel: { deviceId: 'studio', route } };
    link.recoveringDeviceIds.add('studio');
    link.invoke.mockResolvedValueOnce({ providers: [], deferredProviderIds: ['off'] })
      .mockResolvedValueOnce({ providers: [{ ...provider('off', 'Bound source'), suspended: true }] });
    await render(props);
    expect(latest[0].status).toBe('loading');
    expect(link.invoke).toHaveBeenCalledTimes(1);
    link.recoveringDeviceIds.delete('studio');
    link.recoveringDeviceIds.add('controlled');
    await render(props);
    expect(link.invoke).toHaveBeenNthCalledWith(2, 'studio', 'maker:provider:list', [expect.objectContaining({ retainedModel: route })]);
    expect(latest[0]).toMatchObject({ deviceId: 'studio', status: 'ready',
      providers: [{ id: 'off', models: { 'claude-code': [{ id: 'off-model' }] } }] });
  });

  // #11693, unit: the raw catalog can offer the saved model via OpenAI even when the
  // execution computer does not share it. Exercise both the picker and the pre-send check.
  it.each([
    { enabled: false, ids: ['saved'], expected: 'off' },
    { enabled: true, ids: ['other'], expected: 'off' },
    { enabled: true, ids: ['saved'], expected: 'openai' },
  ])('restores an implicit remote source with OpenAI sharing $enabled and models $ids', async ({ enabled, ids, expected }) => {
    const session = { agentKind: 'codex' as const, model: 'saved', providerId: null, agentDeviceId: 'studio' };
    const { running } = taskModelCatalogRoutes(session, 'controlled');
    const source = (id: string) => ({ ...provider(id, id), agents: ['codex'],
      models: { codex: [{ id: 'saved', name: 'Saved', contextWindow: 200_000, efforts: [] }] }, routing: { codex: {} } });
    let finish!: (reply: unknown) => void;
    link.invoke.mockImplementation(async (_device, _channel, args) => {
      if (args[0]?.retainedModel) return new Promise(resolve => { finish = resolve; });
      return { providers: [{ ...source('openai'), remoteInvocationEnabled: enabled, remoteModelIds: ids }], deferredProviderIds: ['off'] };
    });
    await render({ enabled: true, controlledDeviceId: 'controlled', keepOnly: true, keepDeviceIds: ['studio'], retainedModel: running });
    expect(link.invoke).toHaveBeenCalledTimes(expected === 'off' ? 2 : 1);
    if (expected === 'off') {
      expect(link.invoke).toHaveBeenLastCalledWith('studio', 'maker:provider:list', [expect.objectContaining({ retainedModel: running!.route })]);
      expect(blockedSessionModelAtSend(session, 'controlled')?.reason).toBe('checking');
      await act(async () => finish({ providers: [{ ...source('off'), suspended: true }] }));
    }
    expect(latest[0].status).toBe('ready');
    expect(actualSourceIdForModel(latest[0].providers, null, 'saved', 'codex')).toBe(expected);
    expect(blockedSessionModelAtSend(session, 'controlled', retainedCatalog)).toBeUndefined();
  });

  it('reads the pending switch on its execution computer and keeps the hidden result with that route', async () => {
    const session = { agentKind: 'pi' as const, model: 'running', providerId: 'local',
      agentSwitchIntent: { targetAgentKind: 'claude-code' as const, model: 'next', providerId: 'off', agentDeviceId: 'studio' } };
    const { pending } = taskModelCatalogRoutes(session, 'controlled');
    let finish!: (value: unknown) => void;
    link.invoke.mockResolvedValueOnce({ providers: [], deferredProviderIds: ['off'] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render({ controlledDeviceId: 'controlled', enabled: true, keepOnly: true, keepDeviceIds: ['studio'], pendingModel: pending });
    expect(link.invoke).toHaveBeenCalledTimes(2);
    expect(link.invoke).toHaveBeenNthCalledWith(2, 'studio', 'maker:provider:list', [expect.objectContaining({ retainedModel: pending!.route })]);
    expect(blockedSessionModelAtSend(session, 'controlled', pendingCatalog)?.reason).toBe('checking');
    await act(async () => finish({ providers: [], modelVisibilityOverrides: { 'claude-code:off:next': false } }));
    expect(latest[0].status).toBe('ready');
    expect(blockedSessionModelAtSend(session, 'controlled', pendingCatalog)).toEqual({ ...pending!.route, reason: 'hidden' });
    expect(blockedSessionModelAtSend({ ...session, agentSwitchIntent: null }, 'controlled', pendingCatalog)).toBeUndefined();
  });

  it('clears same-account device rows on a roster invalidation but keeps share catalogs', async () => {
    const props = { enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] };
    await render(props);
    expect(latest.map((catalog) => catalog.deviceId)).toContain('studio');
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');

    link.readDeviceList.mockResolvedValue({ devices: [device('controlled', 'Home Mac')] });
    link.rosterVersion = 1;
    await act(async () => { root.render(<Probe {...props} />); });
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });

    expect(latest.map((catalog) => catalog.deviceId)).not.toContain('studio');
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');
  });

  it('lists the controlled computer’s received shares after same-account computers', async () => {
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    expect(link.invoke).toHaveBeenCalledWith(
      'controlled',
      PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
      [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
    );
    expect(latest.map((catalog) => [catalog.deviceId, catalog.name, catalog.providers.map((p) => p.id)])).toEqual([
      ['studio', 'Studio Mac', ['studio-provider']],
      ['share:share-1', '来自 Magi 的分享', ['anthropic']],
    ]);
    // 模型列表分组标题 = 「{供应商} · 来自 {分享者} 的分享」,不写分享者的电脑名(产品规则 §5.1、§6)。
    expect(i18n.t('models.unified.remoteProvider', { provider: 'Anthropic', device: latest[1].name }))
      .toBe('Anthropic · 来自 Magi 的分享');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：useRemoteAgentCatalogs 的 share catalog 缓存；受控 host 的 model-catalog push 后重新读取。
   * - Bug/规则依据：providerShareRuntime.changed → maker:model-catalog:changed 是真实 producer，Mobile 之前漏消费。
   * - 现有覆盖缺口：既有测试只覆盖显式 deny/expiry 与初始读取，不覆盖该 push 的版本失效。
   * - 最小失败输入：controlled version 0→1，远端分享状态变 paused；不刷新会继续显示旧 share 行。
   * - tier：unit（jsdom + mock DeviceLinkContext）。
   */
  it('refreshes only the controlled host share catalog on a model-catalog push', async () => {
    const props = { enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] };
    await render(props);
    const before = link.invoke.mock.calls.filter(([deviceId, channel]) =>
      deviceId === 'controlled' && channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL).length;
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');

    link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list' && deviceId === 'studio') {
        return { providers: [provider('studio-provider', 'Studio Provider')] };
      }
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL && deviceId === 'controlled') {
        return { shares: [{ ...receivedShare, status: 'paused' }] };
      }
      throw new Error(`unexpected ${deviceId} ${channel}`);
    });
    link.providerShareCatalogVersions = { controlled: 1 };
    await render(props);

    expect(link.invoke.mock.calls.filter(([deviceId, channel]) =>
      deviceId === 'controlled' && channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL).length)
      .toBeGreaterThan(before);
    expect(latest.map((catalog) => catalog.deviceId)).not.toContain('share:share-1');
    expect(latest.map((catalog) => catalog.deviceId)).toContain('studio');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：useRemoteAgentCatalogs 收到受控 host 的分享清单变化 push 后，模型选择器里的分享行。
   * - Bug/规则依据：Android 实测(2026-11-23)分享者电脑上线/离线时，push 先清空显示、约 2 秒后重读才回来，
   *   分享一会儿有一会儿无；用户裁决「保留并标注」。
   * - 现有覆盖缺口：上一条只看重读完成后的结果，不看重读期间与重读失败时显示什么。
   * - 最小失败输入：version 0→1 且重读未返回 → 分享行仍在；重读返回离线 → 标「暂时离线」；再次 push 且重读失败 → 不再留旧行。
   * - tier：unit（jsdom + mock DeviceLinkContext）。
   */
  it('keeps the shown share through a change push until the re-read answers, and drops it if that read fails', async () => {
    const props = { enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] };
    await render(props);
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');

    let answer: (value: unknown) => void = () => undefined;
    link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list' && deviceId === 'studio') {
        return { providers: [provider('studio-provider', 'Studio Provider')] };
      }
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL && deviceId === 'controlled') {
        return new Promise((resolve) => { answer = resolve; });
      }
      throw new Error(`unexpected ${deviceId} ${channel}`);
    });
    link.providerShareCatalogVersions = { controlled: 1 };
    await render(props);
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');

    await act(async () => answer({ shares: [{ ...receivedShare, hostOnline: false, catalog: null }] }));
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
    expect(latest.find((catalog) => catalog.deviceId === 'share:share-1')?.name).toBe('来自 Magi 的分享 · 暂时离线');

    link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list' && deviceId === 'studio') {
        return { providers: [provider('studio-provider', 'Studio Provider')] };
      }
      throw new Error('DEVICE_LINK_TIMEOUT');
    });
    link.providerShareCatalogVersions = { controlled: 2 };
    await render(props);
    expect(latest.map((catalog) => catalog.deviceId)).not.toContain('share:share-1');
    expect(latest.map((catalog) => catalog.deviceId)).toContain('studio');
  });

  it('numbers a second share of the same provider from the same owner instead of naming the computer', async () => {
    link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [] };
      return {
        shares: [
          receivedShare,
          { ...receivedShare, agentDeviceId: 'share:share-2', shareId: 'share-2', deviceName: "Magi's Laptop" },
        ],
      };
    });
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    const shares = latest.filter((catalog) => catalog.deviceId.startsWith('share:'));
    expect(shares.map((catalog) => catalog.name)).toEqual(['来自 Magi 的分享', '来自 Magi 的分享 (2)']);
    expect(JSON.stringify(shares)).not.toMatch(/Mac Mini|Laptop/);
  });

  it('treats an older controlled Desktop as having no shares without hiding other computers', async () => {
    link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [provider('studio-provider', 'Studio Provider')] };
      throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] blocked'), { code: 'CHANNEL_NOT_ALLOWED' });
    });
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    expect(latest.map((catalog) => catalog.deviceId)).toEqual(['studio']);
  });

  it('reads shares for the model pill only when the task’s Agent is on a share', async () => {
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['studio'], keepOnly: true });
    expect(link.invoke).not.toHaveBeenCalledWith('controlled', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, expect.anything());
    expect(latest.map((catalog) => catalog.deviceId)).toEqual(['studio']);

    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['share:share-1'], keepOnly: true });
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');
  });

  it('marks a computer offline as soon as its live presence drops while the picker is open', async () => {
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    expect(latest.find((catalog) => catalog.deviceId === 'studio')?.offline).toBeUndefined();
    link.getPresenceAvailability.mockImplementation((deviceId) => (deviceId === 'studio' ? false : null));
    link.presenceVersion = 2;
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    expect(latest.find((catalog) => catalog.deviceId === 'studio')?.offline).toBe(true);
  });

  it('shows the cached shares right away on the next open', async () => {
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    await act(async () => root.unmount());
    root = createRoot(host);
    link.invoke.mockImplementation(() => new Promise(() => undefined));
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    expect(latest.map((catalog) => catalog.deviceId)).toContain('share:share-1');
  });

  it('does not mark a kept missing share unavailable while the controlled list is partial', async () => {
    link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [] };
      return { ready: false, shares: [] };
    });
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['share:missing'] });
    expect(latest.map((catalog) => catalog.deviceId)).not.toContain('share:missing');

    await act(async () => root.unmount());
    root = createRoot(host);
    link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [] };
      return { ready: true, shares: [] };
    });
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['share:missing'] });
    expect(latest.find((catalog) => catalog.deviceId === 'share:missing')?.status).toBe('error');
  });

  it('keeps settled false on the first render after switching controlledDeviceId until devices and shares load', async () => {
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
    expect(latestSettled).toBe(true);

    let resolveDevices!: (value: unknown) => void;
    let resolveShares!: (value: unknown) => void;
    link.readDeviceList.mockImplementationOnce(() => new Promise((r) => { resolveDevices = r; }));
    link.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL && deviceId === 'other-host') {
        return new Promise((r) => { resolveShares = r; });
      }
      return Promise.resolve({ providers: [] });
    });

    settledHistory = [];
    await act(async () => {
      root.render(<Probe enabled controlledDeviceId="other-host" keepDeviceIds={[]} />);
    });
    // Must NEVER flash settled=true on the switch frame before other-host finishes loading.
    expect(settledHistory.every((value) => value === false)).toBe(true);
    expect(latestSettled).toBe(false);

    await act(async () => {
      resolveDevices({ devices: [device('other-host', 'Other Mac')] });
      await Promise.resolve();
    });
    expect(latestSettled).toBe(false);

    await act(async () => {
      resolveShares({ ready: true, shares: [] });
      await Promise.resolve();
    });
    expect(latestSettled).toBe(true);
  });

  it('clears cached shares and broadcasts [] on auth owner or self-hosted relay switch', async () => {
    const events = vi.fn();
    const off = subscribeProviderShareCatalogs('controlled', events);
    try {
      setMobileAuthOwner('account-a', 'global');
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
      expect(getCachedProviderShareCatalogs('controlled')).toHaveLength(1);
      events.mockClear();

      await act(async () => {
        setMobileAuthOwner('account-b', 'global');
      });
      expect(events).toHaveBeenCalledWith([]);
      expect(getCachedProviderShareCatalogs('controlled')).toBeUndefined();

      await act(async () => root.unmount());
      root = createRoot(host);
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
      expect(getCachedProviderShareCatalogs('controlled')).toHaveLength(1);
      events.mockClear();

      await act(async () => {
        setActiveSelfHostedRelay({
          relayId: 'r1',
          name: 'Custom',
          baseUrl: 'https://relay.example.test',
          credential: 'cred',
          signing: null,
        });
      });
      expect(events).toHaveBeenCalledWith([]);
      expect(getCachedProviderShareCatalogs('controlled')).toBeUndefined();
    } finally {
      off();
      await act(async () => {
        setActiveSelfHostedRelay(null);
        authOwnerTesting.reset();
      });
    }
  });

  it('does not re-fire openLink or refresh RPCs when keepOnly narrows from false to true with warm cache', async () => {
    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [], keepOnly: false });
    const openCallsBefore = link.openLink.mock.calls.length;
    const providerCallsBefore = link.invoke.mock.calls.filter(([, ch]) => ch === 'maker:provider:list').length;
    const shareCallsBefore = link.invoke.mock.calls.filter(([, ch]) => ch === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL).length;
    expect(openCallsBefore).toBe(1);
    expect(providerCallsBefore).toBe(1);
    expect(shareCallsBefore).toBe(1);

    // Picker closes after selecting a model on studio/share: keepOnly flips false -> true.
    await render({
      enabled: true,
      controlledDeviceId: 'controlled',
      keepDeviceIds: ['studio', 'share:share-1'],
      keepOnly: true,
    });
    expect(link.openLink).toHaveBeenCalledTimes(openCallsBefore);
    expect(link.invoke.mock.calls.filter(([, ch]) => ch === 'maker:provider:list')).toHaveLength(providerCallsBefore);
    expect(link.invoke.mock.calls.filter(([, ch]) => ch === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL)).toHaveLength(shareCallsBefore);
    expect(latest.map((c) => c.deviceId)).toEqual(['studio', 'share:share-1']);
  });

  it('enforces per-device refresh cooldown TTL and cross-device concurrency cap', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      let inFlight = 0;
      let maxInFlight = 0;
      const gates: (() => void)[] = [];
      const remotes = Array.from({ length: 6 }, (_, i) => device(`remote-${i + 1}`, `Remote ${i + 1}`));
      link.readDeviceList.mockResolvedValue({ devices: [device('controlled', 'Home Mac'), ...remotes] });
      link.invoke.mockImplementation((deviceId: string, channel: string) => {
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return Promise.resolve({ shares: [] });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((resolve) => {
          gates.push(() => {
            inFlight -= 1;
            resolve({ providers: [provider(`${deviceId}-p`, deviceId)] });
          });
        });
      });

      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      expect(maxInFlight).toBe(REMOTE_CATALOG_FETCH_CONCURRENCY);
      // Kept device is prioritized into the first batch.
      expect(link.invoke.mock.calls.some(([id, ch]) => id === 'remote-6' && ch === 'maker:provider:list')).toBe(true);
      while (gates.length > 0) {
        await act(async () => {
          gates.shift()!();
          await Promise.resolve();
        });
      }
      for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
      expect(maxInFlight).toBe(REMOTE_CATALOG_FETCH_CONCURRENCY);
      const callsAfterFirst = link.invoke.mock.calls.filter(([, ch]) => ch === 'maker:provider:list').length;
      expect(callsAfterFirst).toBe(6);

      // Re-enabling within cooldown TTL skips redundant refreshes for already-cached devices.
      await render({ enabled: false, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      expect(link.invoke.mock.calls.filter(([, ch]) => ch === 'maker:provider:list')).toHaveLength(callsAfterFirst);

      // Advancing past cooldown TTL permits background refresh again.
      vi.setSystemTime(1_000_000 + REMOTE_CATALOG_REFRESH_TTL_MS + 1);
      await render({ enabled: false, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      expect(link.invoke.mock.calls.filter(([, ch]) => ch === 'maker:provider:list').length).toBeGreaterThan(callsAfterFirst);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates share catalog eviction and inflight refresh across sibling hook instances', async () => {
    let latestA: RemoteAgentCatalog[] = [];
    let latestB: RemoteAgentCatalog[] = [];
    function Pair(props: Parameters<typeof useRemoteAgentCatalogsWithStatus>[0]) {
      latestA = useRemoteAgentCatalogsWithStatus(props).catalogs;
      latestB = useRemoteAgentCatalogsWithStatus(props).catalogs;
      return null;
    }
    const props = { enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] as string[] };
    await act(async () => { root.render(<Pair {...props} />); });
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });

    const beforeShareCalls = link.invoke.mock.calls.filter(([, ch]) => ch === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL).length;
    let finishRefresh!: (value: unknown) => void;
    link.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list' && deviceId === 'studio') {
        return Promise.resolve({ providers: [provider('studio-provider', 'Studio Provider')] });
      }
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL && deviceId === 'controlled') {
        return new Promise((resolve) => { finishRefresh = resolve; });
      }
      throw new Error(`unexpected ${deviceId} ${channel}`);
    });
    link.providerShareCatalogVersions = { controlled: 1 };
    await act(async () => { root.render(<Pair {...props} />); });
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });

    // Both mounted instances must share a single inflight share refresh RPC.
    const afterShareCalls = link.invoke.mock.calls.filter(([, ch]) => ch === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL).length;
    expect(afterShareCalls - beforeShareCalls).toBe(1);

    await act(async () => {
      finishRefresh({ shares: [{ ...receivedShare, hostOnline: false, catalog: null }] });
      await Promise.resolve();
    });
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
    expect(latestA.find((c) => c.deviceId === 'share:share-1')?.name).toBe('来自 Magi 的分享 · 暂时离线');
    expect(latestB.find((c) => c.deviceId === 'share:share-1')?.name).toBe('来自 Magi 的分享 · 暂时离线');
  });
});
