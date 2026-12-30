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
  SHARE_CATALOG_RETRY_COOLDOWN_MS,
  useRemoteAgentCatalogsWithStatus,
} from '@/session/useRemoteAgentCatalogs';
import {
  resetDeviceResponsivenessTracking,
  unresponsiveDevicesStore,
} from '@/device-link/unresponsiveDevicesStore';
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
  openLink: vi.fn(async (_deviceId: string) => undefined),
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
  it('keeps a stale supplier stamp with the verified model displayed in the picker', async () => {
    const providerContinuity = { stale: true, remainingMs: 120000 };
    const source = provider('anthropic', 'Anthropic');
    link.invoke.mockResolvedValueOnce({ providerContinuity, providers: [{ ...source, models: { 'claude-code': [
      { id: 'claude-opus-5-6', name: 'Opus', contextWindow: 400000, contextWindowVerified: true, efforts: ['high'] },
    ] } }] });
    await render({ enabled: true, controlledDeviceId: 'controlled', keepOnly: true, keepDeviceIds: ['studio'] });
    expect(latest[0]).toMatchObject({ deviceId: 'studio', status: 'ready', providerContinuity,
      providers: [{ models: { 'claude-code': [{ id: 'claude-opus-5-6', contextWindowVerified: true }] } }] });
  });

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
    expect(i18n.t('models.unified.remoteProvider', { provider: 'Anthropic', device: latest[1].name }))
      .toBe('Anthropic · 来自 Magi 的分享');
  });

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

  it.each(['roster', 'providers'])('stops %s retries after an account switch during backoff', async stage => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('account-a');
      const request = stage === 'roster' ? link.readDeviceList : link.openLink;
      request.mockRejectedValueOnce(new Error('[DEVICE_OFFLINE] offline'));
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['studio'], keepOnly: true });
      expect(request).toHaveBeenCalledTimes(1);
      await act(async () => {
        setMobileAuthOwner('account-b');
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(link.invoke.mock.calls.some(([, channel]) => channel === 'maker:provider:list')).toBe(false);
    } finally {
      authOwnerTesting.reset();
      vi.useRealTimers();
    }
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

      await render({ enabled: false, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['remote-6'], keepOnly: false });
      expect(link.invoke.mock.calls.filter(([, ch]) => ch === 'maker:provider:list')).toHaveLength(callsAfterFirst);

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

  it('reconciles roster updates in place without flashing empty devices and seeds cached roster on reopen', async () => {
    const props = { enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] as string[] };
    await render(props);
    expect(latest.map((catalog) => catalog.deviceId)).toEqual(['studio', 'share:share-1']);

    let resolveRoster!: (value: unknown) => void;
    link.readDeviceList.mockImplementationOnce(() => new Promise((resolve) => { resolveRoster = resolve; }));
    link.connectionEpoch = 2;
    await act(async () => { root.render(<Probe {...props} />); });
    expect(latest.map((catalog) => catalog.deviceId)).toEqual(['studio', 'share:share-1']);

    await act(async () => {
      resolveRoster({ devices: [device('controlled', 'Home Mac'), device('studio', 'Studio Mac')] });
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
    expect(latest.map((catalog) => catalog.deviceId)).toEqual(['studio', 'share:share-1']);

    await act(async () => root.unmount());
    root = createRoot(host);
    link.readDeviceList.mockImplementationOnce(() => new Promise(() => undefined));
    await act(async () => { root.render(<Probe {...props} />); });
    expect(latest.map((catalog) => catalog.deviceId)).toContain('studio');
    expect(latest.find((catalog) => catalog.deviceId === 'studio')?.providers.map((p) => p.id)).toEqual(['studio-provider']);
  });

  it('skips unresponsive peers so healthy peers behind them load immediately and fetches once recovered', async () => {
    resetDeviceResponsivenessTracking();
    const deadPeers = ['dead-1', 'dead-2', 'dead-3', 'dead-4'];
    for (const id of deadPeers) unresponsiveDevicesStore.markUnresponsive(id);
    link.readDeviceList.mockResolvedValue({
      devices: [
        device('controlled', 'Home Mac'),
        ...deadPeers.map((id) => device(id, id)),
        device('healthy', 'Healthy Mac'),
      ],
    });
    link.openLink.mockImplementation(async (deviceId: string) => {
      if (deadPeers.includes(deviceId) && unresponsiveDevicesStore.has(deviceId)) {
        return new Promise<undefined>(() => undefined);
      }
      return undefined;
    });
    link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] };
      return { providers: [provider(`${deviceId}-provider`, deviceId)] };
    });

    try {
      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [], keepOnly: false });
      expect(link.openLink).toHaveBeenCalledWith('healthy');
      for (const id of deadPeers) {
        expect(link.openLink).not.toHaveBeenCalledWith(id);
        expect(latest.find((c) => c.deviceId === id)?.status).toBe('error');
      }
      expect(latest.find((c) => c.deviceId === 'healthy')?.status).toBe('ready');

      await act(async () => {
        unresponsiveDevicesStore.clearUnresponsive('dead-2');
      });
      for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
      expect(link.openLink).toHaveBeenCalledWith('dead-2');
      expect(latest.find((c) => c.deviceId === 'dead-2')?.status).toBe('ready');
    } finally {
      await act(async () => {
        resetDeviceResponsivenessTracking();
      });
    }
  });

  it('prioritizes kept and confirmed-online peers ahead of unknown peers when capping concurrency', async () => {
    const order: string[] = [];
    const gates: Array<() => void> = [];
    link.readDeviceList.mockResolvedValue({
      devices: [
        device('controlled', 'Home Mac'),
        device('unknown-1', 'Unknown 1'),
        device('unknown-2', 'Unknown 2'),
        device('unknown-3', 'Unknown 3'),
        device('unknown-4', 'Unknown 4'),
        device('online-peer', 'Online Peer'),
        device('kept-peer', 'Kept Peer'),
      ],
    });
    link.getPresenceAvailability.mockImplementation((deviceId) => (deviceId === 'online-peer' ? true : null));
    link.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return Promise.resolve({ shares: [] });
      order.push(deviceId);
      return new Promise((resolve) => {
        gates.push(() => resolve({ providers: [provider(`${deviceId}-p`, deviceId)] }));
      });
    });

    await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: ['kept-peer'], keepOnly: false });
    expect(order.slice(0, 2)).toEqual(['kept-peer', 'online-peer']);
    while (gates.length > 0) {
      await act(async () => {
        gates.shift()!();
        await Promise.resolve();
      });
    }
  });

  it('retries an empty online share catalog via retry-share-directory and forced refresh with fallback and cooldown', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000_000);
      let shareReadCount = 0;
      let finishRetryRefresh!: (value: unknown) => void;
      const pluginShare = {
        ...receivedShare,
        agentDeviceId: 'share:plugin-1',
        shareId: 'plugin-1',
        providerId: 'acp-plugin:demo:engine',
        providerLabel: 'Demo Plugin',
        catalog: null,
      };
      const offlineShare = {
        ...receivedShare,
        agentDeviceId: 'share:offline-1',
        shareId: 'offline-1',
        hostOnline: false,
        catalog: null,
      };
      link.invoke.mockImplementation((deviceId: string, channel: string, args?: unknown[]) => {
        if (channel === 'maker:provider:list') {
          return Promise.resolve({ providers: [provider(`${deviceId}-p`, deviceId)] });
        }
        if (channel === 'maker:model-catalog:read') {
          expect(args).toEqual([{ op: 'retry-share-directory', agentDeviceId: 'share:share-1' }]);
          return Promise.reject(Object.assign(new Error('[INVALID_PARAMS] Invalid model catalog read'), { code: 'INVALID_PARAMS' }));
        }
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) {
          shareReadCount += 1;
          if (shareReadCount === 1) {
            return Promise.resolve({
              ready: true,
              shares: [{ ...receivedShare, catalog: null }, pluginShare, offlineShare],
            });
          }
          if (shareReadCount === 2) {
            return new Promise((resolve) => { finishRetryRefresh = resolve; });
          }
          return Promise.resolve({
            ready: true,
            shares: [receivedShare, pluginShare, offlineShare],
          });
        }
        throw new Error(`unexpected ${deviceId} ${channel}`);
      });

      await render({ enabled: true, controlledDeviceId: 'controlled', keepDeviceIds: [] });
      const initial = latest.find((c) => c.deviceId === 'share:share-1');
      expect(initial?.status).toBe('error');
      expect(typeof initial?.onRetry).toBe('function');
      expect(latest.find((c) => c.deviceId === 'share:plugin-1')?.onRetry).toBeUndefined();
      expect(latest.find((c) => c.deviceId === 'share:offline-1')?.onRetry).toBeUndefined();

      await act(async () => {
        initial!.onRetry!();
        initial!.onRetry!();
      });
      for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
      expect(latest.find((c) => c.deviceId === 'share:share-1')?.status).toBe('loading');
      expect(shareReadCount).toBe(2);

      await act(async () => {
        finishRetryRefresh({ ready: true, shares: [{ ...receivedShare, catalog: null }, pluginShare, offlineShare] });
        await Promise.resolve();
      });
      for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
      expect(latest.find((c) => c.deviceId === 'share:share-1')?.status).toBe('error');

      await act(async () => {
        latest.find((c) => c.deviceId === 'share:share-1')!.onRetry!();
      });
      for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
      expect(shareReadCount).toBe(2);

      vi.setSystemTime(2_000_000 + SHARE_CATALOG_RETRY_COOLDOWN_MS + 1);
      await act(async () => {
        latest.find((c) => c.deviceId === 'share:share-1')!.onRetry!();
      });
      for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
      expect(shareReadCount).toBe(3);
      expect(latest.find((c) => c.deviceId === 'share:share-1')?.status).toBe('ready');
      expect(latest.find((c) => c.deviceId === 'share:share-1')?.providers).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
