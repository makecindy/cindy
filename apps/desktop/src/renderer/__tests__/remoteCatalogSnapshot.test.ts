import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  ROUTED_CATALOG_NEGATIVE_TTL_MS,
  captureRoutedCatalogReadTicket,
  clearControlledLocationsAuthority,
  clearRoutedCatalogNegativeCacheForTaskDevice,
  isRoutedCatalogNegativelyCached,
  noteControlledLocationsDiscovered,
  noteRoutedCatalogRefusal,
  setControlledLocationsAuthority,
} from '@/lib/routedCatalogAvailability';
import { ensureProviderShareReceivedStarted, resetProviderShareStoreForTests } from '@/features/provider-share/providerShareStore';
import * as providers from '@/hooks/useDeviceProviders';
import { MODEL_CATALOG_TARGET_ACCESS_REVOKED } from '@/lib/invokeModelCatalog';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareCommand } from '../../shared/providerShare';
import * as capabilities from '@/hooks/useAgentCapabilities';
import { invalidateControlledCatalogRoutes, invalidateRemoteCatalogSnapshots, refreshDiscoveredCatalogRoutes, refreshRemoteCatalogSnapshot, retryProviderShareCatalog } from '@/lib/remoteCatalogSnapshot';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, CONTROLLED_MODEL_CATALOG_RETRY_SHARE, modelCatalogKey } from '../../shared/controlledModelCatalog';

beforeEach(() => {
  invalidateRemoteCatalogSnapshots();
  vi.clearAllMocks();
});
afterEach(() => {
  resetProviderShareStoreForTests();
  revokedDevicesStore.clearAll();
  dataOwnerTesting.reset();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}


describe('explicit shared catalog retries', () => {
  it.each([false, true])('does not read ahead of membership or reopen a retired share (%s)', async (retired) => {
    const deviceId = 'share:retry';
    const confirmation = deferred();
    const command = vi.fn(() => confirmation.promise);
    const invoke = vi.fn(async (_device: string, channel: string) => (
      channel === 'maker:provider:list' ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] }
    ));
    vi.stubGlobal('window', { electronAPI: { providerShare: { command }, deviceLink: { invoke } } });
    const first = retryProviderShareCatalog(deviceId);
    const second = retryProviderShareCatalog(deviceId);
    expect(command).toHaveBeenCalledExactlyOnceWith({ action: 'retry-model-catalog', agentDeviceId: deviceId });
    expect(invoke).not.toHaveBeenCalled();
    if (retired) await refreshRemoteCatalogSnapshot(deviceId, undefined, { retireOnly: true });
    confirmation.resolve();
    await Promise.all([first, second]);
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:provider:list')).toHaveLength(retired ? 0 : 1);
  });
});

it.each([
  ['INVALID_PARAMS', 'Invalid model catalog read', true],
  ['REMOTE_AGENT_SHARE_PAUSED', 'the owner has paused this share', false],
] as const)('keeps routed retry compatibility for %s', async (code, message, compatible) => {
  const taskDeviceId = 'task-host';
  const shareDeviceId = 'share:retry';
  const invoke = vi.fn(async (_host: string, _channel: string, [request]: Array<{ op: string; channel?: string }>) => {
    if (request.op === CONTROLLED_MODEL_CATALOG_RETRY_SHARE) throw new Error(`[${code}] ${message}`);
    return request.channel === 'maker:provider:list' ? { providers: [] }
      : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
  });
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
  const retry = retryProviderShareCatalog(modelCatalogKey(shareDeviceId, taskDeviceId)!);
  if (compatible) await retry;
  else await expect(retry).rejects.toThrow(code);
  expect(invoke).toHaveBeenNthCalledWith(1, taskDeviceId, CONTROLLED_MODEL_CATALOG_CHANNEL, [{
    op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE, agentDeviceId: shareDeviceId,
  }]);
  const reads = invoke.mock.calls.filter(([, , [request]]) => request.channel === 'maker:provider:list');
  expect(reads).toHaveLength(compatible ? 1 : 0);
  expect(invoke.mock.calls.every(([host]) => host === taskDeviceId)).toBe(true);
});

describe('shared catalog recovery notification', () => {
  it('does not reopen a routed model read from the task host recovery push', async () => {
    const host = 'recovery-host';
    const target = modelCatalogKey('share:routed', host)!;
    const invoke = vi.fn(async (_host: string, _channel: string, [request]: Array<{ op: string; channel?: string }>) => {
      if (request.op === CONTROLLED_MODEL_CATALOG_RETRY_SHARE) return { ok: true, receivedChangeSequence: 7 };
      return request.channel === 'maker:provider:list' ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const off = providers.subscribeDeviceProviders(target, () => {});
    const countReads = () => invoke.mock.calls.filter(([, , [request]]) => request.channel === 'maker:provider:list').length;
    try {
      await retryProviderShareCatalog(target);
      expect(countReads()).toBe(1);
      refreshDiscoveredCatalogRoutes(host, invalidateControlledCatalogRoutes(host, true, 7));
      await Promise.resolve();
      expect(countReads()).toBe(1);
      expect(providers.getCachedDeviceProviders(target)).not.toBeNull();

      refreshDiscoveredCatalogRoutes(host, invalidateControlledCatalogRoutes(host, true, 8));
      await vi.waitFor(() => expect(countReads()).toBe(2));
    } finally {
      off();
    }
  });

  it('reads once across the retry response and a delayed membership snapshot', async () => {
    const deviceId = 'share:recovering';
    const share: ProviderShareReceived = {
      shareId: 'recovering', memberId: 'member', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'host', deviceName: 'Host', status: 'active', hostOnline: true, hostCapable: true,
      owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    };
    const ownerStamp = { dataOwnerId: 'recipient', ownerGeneration: 1 };
    setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
    const snapshot = (sequence: number, received: ProviderShareReceived[]) => ({
      ownerStamp, confirmedRegions: ['global'], received, receivedChangeSequence: sequence,
      regionBudget: { global: { id: String(sequence), order: sequence, remainingMs: 60_000, generatedAt: Date.now() } },
    });
    const heldSnapshot = deferred();
    let publication = snapshot(1, []);
    let receivedChanged: (received: ProviderShareReceived[]) => void = () => {};
    let snapshotReads = 0;
    const command = vi.fn(async (request: ProviderShareCommand) => {
      if (request.action === 'retry-model-catalog') {
        publication = snapshot(2, [share]);
        receivedChanged(publication.received);
        return { ok: true, receivedChangeSequence: 2 };
      }
      if (request.action !== 'received-snapshot') throw new Error('Unexpected provider share command');
      if (!request.favoriteRecovery) snapshotReads++;
      const current = publication;
      if (!request.favoriteRecovery && current.receivedChangeSequence === 2) await heldSnapshot.promise;
      return current;
    });
    const invoke = vi.fn(async (_device: string, channel: string) => (
      channel === 'maker:provider:list' ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] }
    ));
    const countProviderReads = () => invoke.mock.calls.filter(([, channel]) => channel === 'maker:provider:list').length;
    vi.stubGlobal('window', { electronAPI: {
      providerShare: {
        command,
        onReceivedChanged: (handler: typeof receivedChanged) => { receivedChanged = handler; },
      },
      deviceLink: { invoke },
    } });
    const off = providers.subscribeDeviceProviders(deviceId, () => {});
    try {
      ensureProviderShareReceivedStarted();
      await vi.waitFor(() => expect(command.mock.calls.some(([request]) =>
        request.action === 'received-snapshot' && request.favoriteRecovery)).toBe(true));
      await retryProviderShareCatalog(deviceId);
      expect(countProviderReads()).toBe(1);

      heldSnapshot.resolve();
      await vi.waitFor(() => expect(command.mock.calls.filter(([request]) =>
        request.action === 'received-snapshot' && request.favoriteRecovery)).toHaveLength(2));
      expect(snapshotReads).toBe(2);
      expect(countProviderReads()).toBe(1);

      publication = snapshot(3, [share]);
      receivedChanged(publication.received);
      await vi.waitFor(() => expect(countProviderReads()).toBe(2));

      publication = snapshot(4, []);
      receivedChanged(publication.received);
      await vi.waitFor(() => expect(providers.getCachedDeviceProviders(deviceId)).toBeNull());
      expect(countProviderReads()).toBe(2);
    } finally {
      heldSnapshot.resolve();
      off();
    }
  });
});

describe('remote catalog refresh scheduling', () => {
  it.each(['task-host', 'share:burst'])(
    'coalesces source and task-host notifications after a refresh from %s',
    async (firstDevice) => {
      const source = 'share:burst';
      const host = 'task-host';
      const target = modelCatalogKey(source, host)!;
      const firstRead = deferred();
      let revision = 'old';
      const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        const value = revision;
        const isRouted = channel === CONTROLLED_MODEL_CATALOG_CHANNEL;
        if (isRouted && value === 'old') await firstRead.promise;
        const requestedChannel = isRouted ? (args[0] as { channel: string }).channel : channel;
        return requestedChannel === 'maker:provider:list' ? { providers: [] }
          : { availableModels: [{ id: value, displayName: value, contextWindow: 200000,
              efforts: [], defaultEffort: null }],
              hasFastMode: false, effortLevels: [], permissionModes: [] };
      });
      vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
      const off = capabilities.subscribeDeviceCapabilities(target, 'codex', () => undefined);
      const routedReads = () => invoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL);
      const pending = [refreshRemoteCatalogSnapshot(firstDevice)];
      try {
        await vi.waitFor(() => expect(routedReads()).toHaveLength(4));
        revision = 'latest';
        const secondDevice = firstDevice === host ? source : host;
        for (const device of [secondDevice, firstDevice, secondDevice]) {
          pending.push(refreshRemoteCatalogSnapshot(device));
          await Promise.resolve();
        }
        expect(routedReads()).toHaveLength(4);
        firstRead.resolve();
        await Promise.all(pending);
        expect(routedReads()).toHaveLength(8);
        expect(routedReads().every(([device]) => device === host)).toBe(true);
        expect(capabilities.getCachedCapabilities('codex', target)?.availableModels[0]?.id).toBe('latest');
      } finally {
        firstRead.resolve();
        await Promise.all(pending);
        off();
      }
    },
  );

  it.each([
    ['source retirement', 4],
    ['host disconnect', 4],
    ['direct-only denial', 8],
  ])('only reopens a detached route when allowed after %s', async (reason, expectedReads) => {
    const source = 'share:detached';
    const host = 'task-host';
    const route = modelCatalogKey(source, host)!;
    const firstRead = deferred();
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      let requestedChannel = channel;
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        await firstRead.promise;
        requestedChannel = (args[0] as { channel: string }).channel;
      }
      return requestedChannel === 'maker:provider:list' ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const off = providers.subscribeDeviceProviders(route, () => undefined);
    const routedReads = () => invoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL);
    const pending = [refreshRemoteCatalogSnapshot(source)];
    try {
      await vi.waitFor(() => expect(routedReads()).toHaveLength(4));
      pending.push(refreshRemoteCatalogSnapshot(source));
      off();
      expect(providers.getInterestedDeviceProviderTargets(source)).not.toContain(route);
      expect(capabilities.getInterestedDeviceCapabilityTargets(host)).not.toContain(route);
      if (reason === 'source retirement') {
        await refreshRemoteCatalogSnapshot(source, undefined, { retireOnly: true });
      } else {
        const directOnly = reason === 'direct-only denial';
        providers.evictDeviceProviders(host, { directOnly });
        capabilities.evictDeviceCapabilities(host, { directOnly });
      }
      firstRead.resolve();
      await Promise.all(pending);
      expect(routedReads()).toHaveLength(expectedReads);
      expect(providers.getCachedDeviceProviders(route) !== null).toBe(expectedReads === 8);
      expect(capabilities.getCachedCapabilities('codex', route) !== null).toBe(expectedReads === 8);
    } finally {
      off();
      firstRead.resolve();
      await Promise.all(pending);
    }
  });

  it('keeps a newly mounted capability-only route retired while its source refresh is queued', async () => {
    const source = deferred();
    let holdSource = true;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (holdSource && channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) await source.promise;
      const targetChannel = channel === CONTROLLED_MODEL_CATALOG_CHANNEL
        ? (args[0] as { channel: string }).channel : channel;
      return targetChannel === 'maker:provider:list' ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const first = refreshRemoteCatalogSnapshot('share:capability-only');
    await Promise.resolve();
    const target = modelCatalogKey('share:capability-only', 'task-host')!;
    const off = capabilities.subscribeDeviceCapabilities(target, 'codex', () => undefined);
    try {
      await capabilities.prefetchDeviceCapabilities(target);
      expect(providers.getCachedDeviceProviders(target)).toBeNull();
      const queued = refreshRemoteCatalogSnapshot('share:capability-only');
      providers.evictDeviceProviders('task-host');
      capabilities.evictDeviceCapabilities('task-host');
      const reads = invoke.mock.calls.length;
      holdSource = false;
      source.resolve();
      await Promise.all([first, queued]);
      expect(invoke.mock.calls.length).toBe(reads + 4);
      expect(capabilities.getCachedCapabilities('codex', target)).toBeNull();
      expect(providers.getCachedDeviceProviders(target)).toBeNull();
    } finally { off(); }
  });

  it('does not reopen an independently retired routed target from a queued source refresh', async () => {
    const source = deferred();
    let holdSource = false;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (holdSource && channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) await source.promise;
      const targetChannel = channel === CONTROLLED_MODEL_CATALOG_CHANNEL
        ? (args[0] as { channel: string }).channel : channel;
      return targetChannel === 'maker:provider:list' ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const target = modelCatalogKey('share:a', 'task-host')!;
    const off = providers.subscribeDeviceProviders(target, () => undefined);
    try {
      await refreshRemoteCatalogSnapshot(target);
      holdSource = true;
      const first = refreshRemoteCatalogSnapshot('share:a');
      await Promise.resolve();
      expect(invoke.mock.calls.filter(([, channel]) => channel !== CONTROLLED_MODEL_CATALOG_CHANNEL)).toHaveLength(4);
      const queued = refreshRemoteCatalogSnapshot('share:a');
      providers.evictDeviceProviders('task-host');
      capabilities.evictDeviceCapabilities('task-host');
      const routedReads = () => invoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL).length;
      const reads = routedReads();
      holdSource = false;
      source.resolve();
      await Promise.all([first, queued]);
      expect(routedReads()).toBe(reads);
      expect(providers.getCachedDeviceProviders(target)).toBeNull();
      expect(capabilities.getCachedCapabilities('codex', target)).toBeNull();
    } finally { off(); }
  });

  it('clears all remote catalogs at an account boundary and rejects late old-owner results', async () => {
    const oldRequest = deferred();
    let owner = 'member-a';
    const invoke = vi.fn(async (device: string, channel: string) => {
      const model = owner;
      if (device === 'share:pending' && model === 'member-a') await oldRequest.promise;
      return channel === 'maker:provider:list'
        ? { providers: [{
            id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
            models: { codex: [{ id: model, name: model, contextWindow: 200000, efforts: [] }] },
          }] }
        : { availableModels: [{ id: model, displayName: model, contextWindow: 200000,
            efforts: [], defaultEffort: null }], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    await refreshRemoteCatalogSnapshot('share:common');
    expect(providers.getCachedDeviceProviders('share:common')?.providers[0].models.codex?.[0]?.id).toBe('member-a');
    const pending = refreshRemoteCatalogSnapshot('share:pending');
    const queued = refreshRemoteCatalogSnapshot('share:pending');

    invalidateRemoteCatalogSnapshots();
    owner = 'member-b';
    expect(providers.getCachedDeviceProviders('share:common')).toBeNull();
    expect(capabilities.getCachedCapabilities('codex', 'share:common')).toBeNull();
    const events = vi.fn();
    const unsubscribe = providers.subscribeDeviceProviders('share:pending', events);
    oldRequest.resolve();
    await Promise.all([pending, queued]);
    expect(events).not.toHaveBeenCalled();
    expect(providers.getCachedDeviceProviders('share:pending')).toBeNull();
    expect(capabilities.getCachedCapabilities('codex', 'share:pending')).toBeNull();

    await Promise.all(['share:common', 'share:pending'].map((device) => refreshRemoteCatalogSnapshot(device)));
    for (const device of ['share:common', 'share:pending']) {
      expect(providers.getCachedDeviceProviders(device)?.providers[0].models.codex?.[0]?.id).toBe('member-b');
      expect(capabilities.getCachedCapabilities('codex', device)?.availableModels[0].id).toBe('member-b');
    }
    unsubscribe();
  });

  it('retires only the expired target providers and capabilities without opening either', async () => {
    const invoke = vi.fn(async (_device: string, channel: string) => channel === 'maker:provider:list'
      ? { providers: [] }
      : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    await refreshRemoteCatalogSnapshot('share:expired');
    await refreshRemoteCatalogSnapshot('share:neighbor');
    expect(providers.getCachedDeviceProviders('share:expired')).not.toBeNull();
    expect(capabilities.getCachedCapabilities('codex', 'share:expired')).not.toBeNull();
    const reads = invoke.mock.calls.length;
    await refreshRemoteCatalogSnapshot('share:expired',
      { providerContinuity: { stale: true, remainingMs: 0 } }, { retireOnly: true });
    expect(providers.getCachedDeviceProviders('share:expired')).toBeNull();
    expect(capabilities.getCachedCapabilities('codex', 'share:expired')).toBeNull();
    expect(providers.getCachedDeviceProviders('share:neighbor')).not.toBeNull();
    expect(capabilities.getCachedCapabilities('codex', 'share:neighbor')).not.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(reads);
  });

  it('lets another peer and a new link refresh while a retired link is still waiting', async () => {
    const old = deferred();
    let hold = true;
    const invoke = vi.fn(async (device: string, channel: string) => {
      if (device === 'old' && hold) await old.promise;
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : {
            availableModels: [],
            hasFastMode: false,
            effortLevels: [],
            permissionModes: [],
          };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const refresh = refreshRemoteCatalogSnapshot;
    const first = refresh('old');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
    const obsolete = refresh('old');
    await refresh('healthy');
    expect(invoke).toHaveBeenCalledTimes(8);
    providers.evictDeviceProviders('old');
    hold = false;
    await refresh('old');
    expect(invoke).toHaveBeenCalledTimes(12);
    old.resolve();
    await Promise.all([first, obsolete]);
    expect(invoke).toHaveBeenCalledTimes(12);
  });

  it.each(['success', 'scope-change', 'disconnect'])(
    'coalesces a burst and rejects stale results (%s)',
    async (outcome) => {
      const disconnect = outcome === 'disconnect';
      const first = deferred();
      let revision = 'old';
      const invoke = vi.fn(async (_device: string, channel: string) => {
        const value = revision;
        if (value === 'old') {
          await first.promise;
          if (outcome === 'scope-change') throw new Error('Metadata scope changed');
        }
        return channel === 'maker:provider:list'
          ? { providers: [] }
          : {
              availableModels: [
                {
                  id: value,
                  displayName: value,
                  contextWindow: 200000,
                  efforts: [],
                  defaultEffort: null,
                },
              ],
              hasFastMode: false,
              effortLevels: [],
              permissionModes: [],
            };
      });
      vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
      const events = vi.fn();
      const offCapabilities = capabilities.subscribeDeviceCapabilities('test', 'codex', events);
      const providerEvents = vi.fn();
      const offProviders = providers.subscribeDeviceProviders('test', providerEvents);
      const initial = refreshRemoteCatalogSnapshot('test');
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
      revision = 'new';
      const burst = Array.from({ length: 20 }, () => refreshRemoteCatalogSnapshot('test'));
      expect(invoke).toHaveBeenCalledTimes(4);
      if (disconnect) {
        providers.evictDeviceProviders('test');
        capabilities.evictDeviceCapabilities('test');
      }
      first.resolve();
      await Promise.all([initial, ...burst]);
      expect(invoke).toHaveBeenCalledTimes(disconnect ? 4 : 8);
      expect(events.mock.calls.some(([event]) => event.status === 'error')).toBe(false);
      expect(providerEvents.mock.calls.some(([event]) => event.status === 'error')).toBe(false);
      const ready = events.mock.calls
        .map(([event]) => event)
        .filter((event) => event.status === 'ready');
      expect(ready).toHaveLength(disconnect ? 0 : 1);
      if (!disconnect) expect(ready[0].capabilities.availableModels[0].id).toBe('new');
      await refreshRemoteCatalogSnapshot('test');
      expect(invoke).toHaveBeenCalledTimes(disconnect ? 8 : 12);
      expect(providers.getCachedDeviceProviders('test')?.providers).toEqual([]);
      offCapabilities();
      offProviders();
    },
  );
});

describe('unavailable routed share negative caching and recovery', () => {
  const shareFixture = (shareId = 'missing'): ProviderShareReceived => ({
    shareId,
    memberId: 'member-1',
    providerId: 'openai',
    providerLabel: 'OpenAI',
    hostDeviceId: 'owner-host',
    deviceName: 'Owner Host',
    status: 'active',
    hostOnline: true,
    hostCapable: true,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  });

  it('suppresses repeated unchanged received-share refreshes for a deterministically refused routed target and recovers on push, retry, unsubscribe, owner switch, and TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const host = 'task-host';
    const shareId = 'missing';
    const shareDeviceId = `share:${shareId}`;
    const route = modelCatalogKey(shareDeviceId, host)!;
    const ownerStamp = { dataOwnerId: 'recipient', ownerGeneration: 1 };
    setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
    let receivedChanged: (received: ProviderShareReceived[]) => void = () => {};
    let sequence = 1;
    let routeAvailable = false;
    const share = shareFixture(shareId);
    const command = vi.fn(async (request: ProviderShareCommand) => {
      if (request.action === 'received-snapshot') {
        return {
          ownerStamp,
          confirmedRegions: ['global'],
          received: [share],
          receivedChangeSequence: sequence,
          regionBudget: { global: { id: `snap-${sequence}`, order: sequence, remainingMs: 30 * 60_000, generatedAt: Date.now() } },
        };
      }
      return { ok: true };
    });
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { op?: string; channel?: string };
        if (request?.op === CONTROLLED_MODEL_CATALOG_RETRY_SHARE) {
          routeAvailable = true;
          return { ok: true, receivedChangeSequence: ++sequence };
        }
        if (!routeAvailable) {
          throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
        }
        return request.channel === 'maker:provider:list'
          ? { providers: [{ id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], models: { codex: [] } }] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', {
      electronAPI: {
        providerShare: {
          command,
          onReceivedChanged: (handler: typeof receivedChanged) => { receivedChanged = handler; },
        },
        deviceLink: { invoke },
      },
    });
    const routedReads = () => invoke.mock.calls.filter(([, channel, args]) =>
      channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read').length;
    const providerEvents = vi.fn();
    let off = providers.subscribeDeviceProviders(route, providerEvents);
    try {
      ensureProviderShareReceivedStarted();
      await vi.advanceTimersByTimeAsync(0);
      await providers.prefetchDeviceProviders(route);
      expect(routedReads()).toBe(1);
      providerEvents.mockClear();

      for (let tick = 0; tick < 3; tick++) {
        await vi.advanceTimersByTimeAsync(60_000);
        receivedChanged([share]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(routedReads()).toBe(1);
      expect(providerEvents.mock.calls.some(([event]) => event.status === 'loading')).toBe(false);

      await vi.advanceTimersByTimeAsync(3 * 60_000);
      receivedChanged([share]);
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(5);

      await vi.advanceTimersByTimeAsync(60_000);
      receivedChanged([share]);
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(5);

      routeAvailable = true;
      refreshDiscoveredCatalogRoutes(host, invalidateControlledCatalogRoutes(host, true));
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(6);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('openai');

      routeAvailable = false;
      providers.evictDeviceProviders(route);
      await providers.prefetchDeviceProviders(route);
      const afterSecondRefusal = routedReads();
      receivedChanged([share]);
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(afterSecondRefusal);

      await retryProviderShareCatalog(route);
      expect(routedReads()).toBe(afterSecondRefusal + 4);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('openai');

      routeAvailable = false;
      providers.evictDeviceProviders(route);
      await providers.prefetchDeviceProviders(route);
      const beforeUnsub = routedReads();
      off();
      off = providers.subscribeDeviceProviders(route, providerEvents);
      routeAvailable = true;
      receivedChanged([share]);
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(beforeUnsub + 4);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('does not let a late refusal overwrite a newer success on the same routed target', async () => {
    const host = 'task-host';
    const route = modelCatalogKey('share:race', host)!;
    const staleFailure = deferred();
    let callIndex = 0;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { op?: string; channel?: string };
        if (request?.channel === 'maker:provider:list') {
          callIndex += 1;
          if (callIndex === 1) {
            await staleFailure.promise;
            throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
          }
          return { providers: [{ id: 'fresh', name: 'Fresh', connected: true, agents: ['codex'], models: { codex: [] } }] };
        }
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const off = providers.subscribeDeviceProviders(route, () => {});
    const routedProviderReads = () => invoke.mock.calls.filter(([, channel, args]) =>
      channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { channel?: string })?.channel === 'maker:provider:list').length;
    try {
      const first = providers.prefetchDeviceProviders(route);
      await Promise.resolve();
      expect(routedProviderReads()).toBe(1);

      invalidateControlledCatalogRoutes(host, true);
      await providers.prefetchDeviceProviders(route);
      expect(routedProviderReads()).toBe(2);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('fresh');

      staleFailure.resolve();
      await first;

      await refreshRemoteCatalogSnapshot('share:race');
      expect(routedProviderReads()).toBe(3);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('fresh');
    } finally {
      staleFailure.resolve();
      off();
    }
  });

  it.each([
    '[PRECONDITION_FAILED] Model source is currently unavailable',
    '[MODEL_VISIBILITY_NOT_READY] Model source directory is temporarily unavailable',
    "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:get-capabilities' not allowed remotely",
    '[DEVICE_LINK_TIMEOUT] timed out',
  ])('does not negative-cache non-route-absence refusal: %s', async (errorMessage) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const host = 'task-host';
    const route = modelCatalogKey('share:transient', host)!;
    let shouldFail = true;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { channel?: string };
        if (shouldFail) throw new Error(errorMessage);
        return request?.channel === 'maker:provider:list'
          ? { providers: [{ id: 'recovered', name: 'Recovered', connected: true, agents: ['codex'], models: { codex: [] } }] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const off = providers.subscribeDeviceProviders(route, () => {});
    try {
      const initial = providers.prefetchDeviceProviders(route);
      await vi.runAllTimersAsync();
      await initial;
      shouldFail = false;
      await refreshRemoteCatalogSnapshot('share:transient');
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('recovered');
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('isolates suppression across account switches, honors outer channel refusals, preserves Lamport floors across map eviction, and keeps direct shares fresh alongside suppressed routes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const host = 'task-host';
    const shareDeviceId = 'share:dual';
    const route = modelCatalogKey(shareDeviceId, host)!;
    const ownerA = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    setDataOwnerGeneration(ownerA.dataOwnerId, ownerA.ownerGeneration);
    let directVersion = 'v1';
    let routeMode: 'outer-channel-denied' | 'ok' = 'outer-channel-denied';
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { channel?: string };
        if (routeMode === 'outer-channel-denied') {
          throw new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:model-catalog:read' not allowed remotely");
        }
        return request?.channel === 'maker:provider:list'
          ? { providers: [{ id: 'route-ok', name: 'Route OK', connected: true, agents: ['codex'], models: { codex: [] } }] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return channel === 'maker:provider:list'
        ? { providers: [{ id: directVersion, name: directVersion, connected: true, agents: ['codex'], models: { codex: [] } }] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const offDirect = providers.subscribeDeviceProviders(shareDeviceId, () => {});
    const offRouted = providers.subscribeDeviceProviders(route, () => {});
    const routedReads = () => invoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL).length;
    try {
      await providers.prefetchDeviceProviders(shareDeviceId);
      await providers.prefetchDeviceProviders(route);
      expect(routedReads()).toBe(1);

      directVersion = 'v2';
      await refreshRemoteCatalogSnapshot(shareDeviceId);
      expect(providers.getCachedDeviceProviders(shareDeviceId)?.providers[0]?.id).toBe('v2');
      expect(routedReads()).toBe(1);

      setDataOwnerGeneration('owner-b', 2);
      invalidateRemoteCatalogSnapshots();
      routeMode = 'ok';
      await refreshRemoteCatalogSnapshot(shareDeviceId);
      expect(routedReads()).toBe(5);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('route-ok');

      const {
        captureRoutedCatalogReadTicket,
        clearRoutedCatalogNegativeCache,
        isRoutedCatalogNegativelyCached,
        noteRoutedCatalogRefusal,
      } = await import('@/lib/routedCatalogAvailability');
      const staleKey = modelCatalogKey('share:evicted-0', host)!;
      const staleTicket = captureRoutedCatalogReadTicket(staleKey);
      clearRoutedCatalogNegativeCache(staleKey);
      for (let i = 1; i <= 540; i += 1) {
        clearRoutedCatalogNegativeCache(modelCatalogKey(`share:evicted-${i}`, host)!);
      }
      noteRoutedCatalogRefusal(staleTicket, new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer'));
      expect(isRoutedCatalogNegativelyCached(staleKey)).toBe(false);
    } finally {
      offDirect();
      offRouted();
      vi.useRealTimers();
    }
  });

  it('settles a queued primary routed refresh idle without extra RPCs if suppression activates mid-flight', async () => {
    const host = 'task-host';
    const route = modelCatalogKey('share:queued-primary', host)!;
    const holdFirst = deferred();
    let call = 0;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { channel?: string };
        call += 1;
        if (call <= 4) {
          await holdFirst.promise;
          throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
        }
        return request?.channel === 'maker:provider:list'
          ? { providers: [] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return { providers: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const events = vi.fn();
    const off = providers.subscribeDeviceProviders(route, events);
    try {
      const first = refreshRemoteCatalogSnapshot(route);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
      const queued = refreshRemoteCatalogSnapshot(route);
      holdFirst.resolve();
      await Promise.all([first, queued]);
      expect(invoke).toHaveBeenCalledTimes(4);
      const lastEvent = events.mock.calls.at(-1)?.[0];
      expect(lastEvent?.status).toBe('error');
    } finally {
      holdFirst.resolve();
      off();
    }
  });

  it('still clears the negative cache and force-refreshes when a suppression settlement evicts the route during an explicit retry', async () => {
    const host = 'task-host';
    const route = modelCatalogKey('share:retry-settle', host)!;
    const retryHeld = deferred();
    let routeAvailable = false;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) return { providers: [] };
      const request = args[0] as { op?: string; channel?: string };
      if (request?.op === CONTROLLED_MODEL_CATALOG_RETRY_SHARE) {
        await retryHeld.promise;
        routeAvailable = true;
        return { ok: true };
      }
      if (!routeAvailable) throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
      return request.channel === 'maker:provider:list'
        ? { providers: [{ id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], models: { codex: [] } }] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const events = vi.fn();
    const off = providers.subscribeDeviceProviders(route, events);
    const reads = () => invoke.mock.calls.filter(([, channel, args]) =>
      channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read').length;
    try {
      await providers.prefetchDeviceProviders(route).catch(() => undefined);
      const readsBeforeRetry = reads();
      expect(readsBeforeRetry).toBeGreaterThan(0);
      const retry = retryProviderShareCatalog(route);
      refreshDiscoveredCatalogRoutes(host);
      retryHeld.resolve();
      await retry;
      expect(reads()).toBeGreaterThan(readsBeforeRetry);
      expect(events.mock.calls.at(-1)?.[0]?.status).not.toBe('error');
    } finally {
      retryHeld.resolve();
      off();
    }
  });

  it('fences an older routed refusal arriving after source-device invalidation and before replacement success', async () => {
    const host = 'task-host';
    const source = 'peer-source';
    const route = modelCatalogKey(source, host)!;
    const holdOldRefusal = deferred();
    let routeCalls = 0;
    const invoke = vi.fn(async (device: string, channel: string, args: unknown[]) => {
      if (device === host && channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { channel?: string };
        routeCalls += 1;
        if (routeCalls <= 4) {
          await holdOldRefusal.promise;
          throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
        }
        return request?.channel === 'maker:provider:list'
          ? { providers: [{ id: 'anthropic', name: 'Anthropic', models: {}, agents: ['claude-code'], connected: true }] }
          : { availableModels: [{ id: 'claude-sonnet', displayName: 'Claude Sonnet' }], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const off = providers.subscribeDeviceProviders(route, vi.fn());
    try {
      const initial = refreshRemoteCatalogSnapshot(route);
      await vi.waitFor(() => expect(routeCalls).toBe(4));
      const sourceRefresh = refreshRemoteCatalogSnapshot(source);
      holdOldRefusal.resolve();
      await Promise.all([initial, sourceRefresh]);
      expect(routeCalls).toBe(8);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('anthropic');
    } finally {
      holdOldRefusal.resolve();
      off();
    }
  });

  it('preserves healthy-host routed catalog A@C when direct peer A is revoked while settling A and B@A without invoking deviceLink', async () => {
    const peerA = 'peer-a';
    const peerB = 'peer-b';
    const healthyHost = 'healthy-host';
    const routeThroughHealthy = modelCatalogKey(peerA, healthyHost)!;
    const routeThroughRevoked = modelCatalogKey(peerB, peerA)!;
    const holdRouteRefresh = deferred();
    let holdFirstHealthyRefresh = false;
    let healthyReads = 0;

    const invoke = vi.fn(async (device: string, channel: string, args: unknown[]) => {
      if (device === healthyHost && channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        healthyReads += 1;
        if (holdFirstHealthyRefresh && healthyReads <= 8) await holdRouteRefresh.promise;
        const req = args[0] as { channel?: string };
        return req?.channel === 'maker:provider:list'
          ? { providers: [{ id: 'via-healthy', name: 'Via Healthy', models: {}, agents: ['codex'], connected: true }] }
          : { availableModels: [{ id: 'model-c', displayName: 'Model C', contextWindow: 128000, efforts: [], defaultEffort: null }], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const req = args[0] as { channel?: string };
        return req?.channel === 'maker:provider:list'
          ? { providers: [{ id: 'via-a', name: 'Via A', models: {}, agents: ['codex'], connected: true }] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return channel === 'maker:provider:list'
        ? { providers: [{ id: 'direct-a', name: 'Direct A', models: {}, agents: ['codex'], connected: true }] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });

    const routedRevokedEvents = vi.fn();
    const offHealthy = providers.subscribeDeviceProviders(routeThroughHealthy, vi.fn());
    const offRevoked = providers.subscribeDeviceProviders(routeThroughRevoked, routedRevokedEvents);
    try {
      await refreshRemoteCatalogSnapshot(routeThroughHealthy);
      await refreshRemoteCatalogSnapshot(routeThroughRevoked);
      expect(providers.getCachedDeviceProviders(routeThroughHealthy)?.providers[0]?.id).toBe('via-healthy');
      expect(providers.getCachedDeviceProviders(routeThroughRevoked)?.providers[0]?.id).toBe('via-a');

      holdFirstHealthyRefresh = true;
      const inFlightHealthy = refreshRemoteCatalogSnapshot(routeThroughHealthy);
      await vi.waitFor(() => expect(healthyReads).toBe(8));
      const queuedHealthy = refreshRemoteCatalogSnapshot(routeThroughHealthy);

      invoke.mockClear();
      routedRevokedEvents.mockClear();
      revokedDevicesStore.markRevoked(peerA);
      await refreshRemoteCatalogSnapshot(peerA);

      expect(invoke.mock.calls.filter(([device]) => device === peerA)).toHaveLength(0);
      expect(providers.getCachedDeviceProviders(routeThroughRevoked)).toBeNull();
      expect(routedRevokedEvents.mock.calls.at(-1)?.[0]).toMatchObject({
        status: 'error',
        error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
      });

      holdFirstHealthyRefresh = false;
      holdRouteRefresh.resolve();
      await Promise.all([inFlightHealthy, queuedHealthy]);
      expect(providers.getCachedDeviceProviders(routeThroughHealthy)?.providers[0]?.id).toBe('via-healthy');
      expect(capabilities.getCachedCapabilities('codex', routeThroughHealthy)?.availableModels[0]?.id).toBe('model-c');
    } finally {
      holdRouteRefresh.resolve();
      offHealthy();
      offRevoked();
    }
  });

  it('preserves negative refusals on unchanged location observations, clears genuinely added sources, and handles initial mount races safely', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      setDataOwnerGeneration('owner-loc', 1);
      const owner = getDataOwnerGeneration();
      const host = 'task-host';
      const routeA = modelCatalogKey('share:a', host)!;
      const routeB = modelCatalogKey('share:b', host)!;
      const routeAbsent = modelCatalogKey('share:absent-first', host)!;
      const routeLateAbsence = modelCatalogKey('share:late-absence', host)!;
      const routeLateAccess = modelCatalogKey('share:late-access', host)!;
      const routeExpired = modelCatalogKey('share:expired-first', host)!;
      const accessDenied = new Error('[PROVIDER_ACCESS_DENIED] access denied');
      const sourceUnavailable = new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');

      noteRoutedCatalogRefusal(captureRoutedCatalogReadTicket(routeExpired), sourceUnavailable);
      vi.advanceTimersByTime(ROUTED_CATALOG_NEGATIVE_TTL_MS + 1);
      noteRoutedCatalogRefusal(captureRoutedCatalogReadTicket(routeA), accessDenied);
      noteRoutedCatalogRefusal(captureRoutedCatalogReadTicket(routeAbsent), sourceUnavailable);
      const inFlightAfterExpiry = captureRoutedCatalogReadTicket(routeExpired);
      const inFlightLateAbsence = captureRoutedCatalogReadTicket(routeLateAbsence);
      const inFlightLateAccess = captureRoutedCatalogReadTicket(routeLateAccess);

      setControlledLocationsAuthority(
        owner,
        host,
        new Set(['share:a', 'share:absent-first', 'share:late-absence', 'share:late-access', 'share:expired-first']),
      );
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(routeAbsent)).toBe(false);
      noteRoutedCatalogRefusal(inFlightLateAbsence, sourceUnavailable);
      expect(isRoutedCatalogNegativelyCached(routeLateAbsence)).toBe(false);
      noteRoutedCatalogRefusal(inFlightLateAccess, accessDenied);
      expect(isRoutedCatalogNegativelyCached(routeLateAccess)).toBe(true);
      noteRoutedCatalogRefusal(inFlightAfterExpiry, accessDenied);
      expect(isRoutedCatalogNegativelyCached(routeExpired)).toBe(true);

      const inFlightDuringUnchanged = captureRoutedCatalogReadTicket(routeB);
      setControlledLocationsAuthority(owner, host, new Set(['share:a', 'share:b', 'share:absent-first', 'share:expired-first']));
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(true);
      noteRoutedCatalogRefusal(inFlightDuringUnchanged, accessDenied);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(false);

      const secondReadB = captureRoutedCatalogReadTicket(routeB);
      setControlledLocationsAuthority(owner, host, new Set(['share:a', 'share:b', 'share:absent-first', 'share:expired-first']));
      noteRoutedCatalogRefusal(secondReadB, accessDenied);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(true);

      noteControlledLocationsDiscovered(owner, host, new Set(['share:a', 'share:b', 'share:absent-first', 'share:expired-first']));
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(true);

      noteControlledLocationsDiscovered(owner, host, new Set(['share:a', 'share:b', 'share:absent-first', 'share:expired-first']));
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(true);

      clearControlledLocationsAuthority(owner, host);
      setControlledLocationsAuthority(owner, host, new Set(['share:a', 'share:b', 'share:absent-first', 'share:expired-first']));
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(true);

      setControlledLocationsAuthority(owner, host, new Set(['share:a']));
      const staleBeforeReappear = captureRoutedCatalogReadTicket(routeB);
      noteControlledLocationsDiscovered(owner, host, new Set(['share:a', 'share:b']));
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(false);
      noteRoutedCatalogRefusal(staleBeforeReappear, accessDenied);
      expect(isRoutedCatalogNegativelyCached(routeB)).toBe(false);

      clearRoutedCatalogNegativeCacheForTaskDevice(host);
      expect(isRoutedCatalogNegativelyCached(routeA)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fences an in-flight absence refusal after first locations discovery without suppressing an in-flight access refusal', async () => {
    const host = 'task-host';
    const absenceSource = 'share:late-absence-live';
    const accessSource = 'share:late-access-live';
    const routeAbsence = modelCatalogKey(absenceSource, host)!;
    const routeAccess = modelCatalogKey(accessSource, host)!;
    const holdAbsence = deferred();
    const holdAccess = deferred();
    let absenceCall = 0;
    let accessCall = 0;
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        const request = args[0] as { agentDeviceId?: string; channel?: string };
        if (request?.agentDeviceId === absenceSource) {
          absenceCall += 1;
          if (absenceCall === 1) {
            await holdAbsence.promise;
            throw new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');
          }
          return request.channel === 'maker:provider:list'
            ? { providers: [{ id: 'recovered-absence', name: 'Recovered', connected: true, agents: ['codex'], models: { codex: [] } }] }
            : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
        }
        if (request?.agentDeviceId === accessSource) {
          accessCall += 1;
          if (accessCall === 1) {
            await holdAccess.promise;
            throw new Error('[PROVIDER_ACCESS_DENIED] access denied');
          }
          throw new Error('[PROVIDER_ACCESS_DENIED] access denied');
        }
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const offAbsence = providers.subscribeDeviceProviders(routeAbsence, () => {});
    const offAccess = providers.subscribeDeviceProviders(routeAccess, () => {});
    try {
      const owner = getDataOwnerGeneration();
      const pendingAbsence = providers.prefetchDeviceProviders(routeAbsence);
      const pendingAccess = providers.prefetchDeviceProviders(routeAccess);
      await vi.waitFor(() => {
        expect(absenceCall).toBe(1);
        expect(accessCall).toBe(1);
      });

      setControlledLocationsAuthority(owner, host, new Set([absenceSource, accessSource]));

      holdAbsence.resolve();
      holdAccess.resolve();
      await Promise.all([pendingAbsence, pendingAccess]);

      expect(isRoutedCatalogNegativelyCached(routeAbsence)).toBe(false);
      expect(isRoutedCatalogNegativelyCached(routeAccess)).toBe(true);

      await refreshRemoteCatalogSnapshot(absenceSource);
      expect(providers.getCachedDeviceProviders(routeAbsence)?.providers[0]?.id).toBe('recovered-absence');

      const accessCallsBeforePoll = accessCall;
      await refreshRemoteCatalogSnapshot(accessSource);
      expect(accessCall).toBe(accessCallsBeforePoll);
    } finally {
      holdAbsence.resolve();
      holdAccess.resolve();
      offAbsence();
      offAccess();
    }
  });

  it.each(['complete', 'degraded'] as const)(
    'clears landed and fences in-flight absence refusals on unchanged %s locations while preserving access refusals',
    async (mode) => {
      const host = 'task-host';
      const accessSource = `share:unchanged-access-${mode}`;
      const absenceSource = `share:unchanged-absence-${mode}`;
      const routeAccess = modelCatalogKey(accessSource, host)!;
      const routeAbsence = modelCatalogKey(absenceSource, host)!;
      const owner = getDataOwnerGeneration();
      const applyLocations = (sources: readonly string[]) => {
        if (mode === 'complete') setControlledLocationsAuthority(owner, host, new Set(sources));
        else noteControlledLocationsDiscovered(owner, host, new Set(sources));
      };
      const accessDenied = new Error('[PROVIDER_ACCESS_DENIED] access denied');
      const sourceUnavailable = new Error('[PRECONDITION_FAILED] Model source is unavailable on the task computer');

      setControlledLocationsAuthority(owner, host, new Set([accessSource, absenceSource]));
      noteRoutedCatalogRefusal(captureRoutedCatalogReadTicket(routeAccess), accessDenied);
      noteRoutedCatalogRefusal(captureRoutedCatalogReadTicket(routeAbsence), sourceUnavailable);
      expect(isRoutedCatalogNegativelyCached(routeAccess)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(routeAbsence)).toBe(true);

      applyLocations([accessSource, absenceSource]);
      expect(isRoutedCatalogNegativelyCached(routeAbsence)).toBe(false);
      expect(isRoutedCatalogNegativelyCached(routeAccess)).toBe(true);

      clearRoutedCatalogNegativeCacheForTaskDevice(host);
      setControlledLocationsAuthority(owner, host, new Set([accessSource, absenceSource]));

      const holdAbsence = deferred();
      const holdAccess = deferred();
      let absenceCalls = 0;
      let accessCalls = 0;
      const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
          const request = args[0] as { agentDeviceId?: string; channel?: string };
          if (request?.agentDeviceId === absenceSource) {
            absenceCalls += 1;
            if (absenceCalls === 1) {
              await holdAbsence.promise;
              throw sourceUnavailable;
            }
            return request.channel === 'maker:provider:list'
              ? { providers: [{ id: `recovered-${mode}`, name: 'Recovered', connected: true, agents: ['codex'], models: { codex: [] } }] }
              : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
          }
          if (request?.agentDeviceId === accessSource) {
            accessCalls += 1;
            if (accessCalls === 1) {
              await holdAccess.promise;
              throw accessDenied;
            }
            throw accessDenied;
          }
        }
        return channel === 'maker:provider:list'
          ? { providers: [] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      });
      vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
      const offAbsence = providers.subscribeDeviceProviders(routeAbsence, () => {});
      const offAccess = providers.subscribeDeviceProviders(routeAccess, () => {});
      try {
        const pendingAbsence = providers.prefetchDeviceProviders(routeAbsence);
        const pendingAccess = providers.prefetchDeviceProviders(routeAccess);
        await vi.waitFor(() => {
          expect(absenceCalls).toBe(1);
          expect(accessCalls).toBe(1);
        });

        applyLocations([accessSource, absenceSource]);

        holdAbsence.resolve();
        holdAccess.resolve();
        await Promise.all([pendingAbsence, pendingAccess]);

        expect(isRoutedCatalogNegativelyCached(routeAbsence)).toBe(false);
        expect(isRoutedCatalogNegativelyCached(routeAccess)).toBe(true);

        await refreshRemoteCatalogSnapshot(absenceSource);
        expect(providers.getCachedDeviceProviders(routeAbsence)?.providers[0]?.id).toBe(`recovered-${mode}`);

        const accessBeforePoll = accessCalls;
        await refreshRemoteCatalogSnapshot(accessSource);
        expect(accessCalls).toBe(accessBeforePoll);
      } finally {
        holdAbsence.resolve();
        holdAccess.resolve();
        offAbsence();
        offAccess();
      }
    },
  );

  it.each(['complete', 'degraded'] as const)(
    'keeps access refusals when a degraded snapshot omits a source that a later %s snapshot lists again',
    (laterMode) => {
      const host = 'task-host';
      const keptSource = `share:degraded-omit-kept-${laterMode}`;
      const omittedSource = `share:degraded-omit-gap-${laterMode}`;
      const routeOmitted = modelCatalogKey(omittedSource, host)!;
      const owner = getDataOwnerGeneration();
      const accessDenied = new Error('[PROVIDER_ACCESS_DENIED] access denied');

      setControlledLocationsAuthority(owner, host, new Set([keptSource, omittedSource]));
      noteRoutedCatalogRefusal(captureRoutedCatalogReadTicket(routeOmitted), accessDenied);
      expect(isRoutedCatalogNegativelyCached(routeOmitted)).toBe(true);

      noteControlledLocationsDiscovered(owner, host, new Set([keptSource]));
      expect(isRoutedCatalogNegativelyCached(routeOmitted)).toBe(true);

      if (laterMode === 'complete') {
        setControlledLocationsAuthority(owner, host, new Set([keptSource, omittedSource]));
      } else {
        noteControlledLocationsDiscovered(owner, host, new Set([keptSource, omittedSource]));
      }
      expect(isRoutedCatalogNegativelyCached(routeOmitted)).toBe(true);
    },
  );

  it('negative-caches Model source refused access on the task computer as access on attempt 1, survives unchanged location refreshes, and suppresses 60s polls', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const host = 'task-host';
    const shareId = 'refused-on-host';
    const shareDeviceId = `share:${shareId}`;
    const route = modelCatalogKey(shareDeviceId, host)!;
    const ownerStamp = { dataOwnerId: 'recipient', ownerGeneration: 1 };
    setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
    const owner = getDataOwnerGeneration();
    let receivedChanged: (received: ProviderShareReceived[]) => void = () => {};
    const share = shareFixture(shareId);
    const command = vi.fn(async (request: ProviderShareCommand) => {
      if (request.action === 'received-snapshot') {
        return {
          ownerStamp,
          confirmedRegions: ['global'],
          received: [share],
          receivedChangeSequence: 1,
          regionBudget: { global: { id: 'snap-1', order: 1, remainingMs: 30 * 60_000, generatedAt: Date.now() } },
        };
      }
      return { ok: true };
    });
    const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        throw new Error('[PRECONDITION_FAILED] Model source refused access on the task computer');
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', {
      electronAPI: {
        providerShare: {
          command,
          onReceivedChanged: (handler: typeof receivedChanged) => { receivedChanged = handler; },
        },
        deviceLink: { invoke },
      },
    });
    const routedReads = () => invoke.mock.calls.filter(([, channel, args]) =>
      channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read').length;
    const off = providers.subscribeDeviceProviders(route, () => {});
    try {
      setControlledLocationsAuthority(owner, host, new Set([shareDeviceId]));
      ensureProviderShareReceivedStarted();
      await vi.advanceTimersByTimeAsync(0);
      await providers.prefetchDeviceProviders(route);
      expect(routedReads()).toBe(1);
      expect(isRoutedCatalogNegativelyCached(route)).toBe(true);

      setControlledLocationsAuthority(owner, host, new Set([shareDeviceId]));
      noteControlledLocationsDiscovered(owner, host, new Set([shareDeviceId]));
      expect(isRoutedCatalogNegativelyCached(route)).toBe(true);

      for (let tick = 0; tick < 4; tick++) {
        await vi.advanceTimersByTimeAsync(60_000);
        receivedChanged([share]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(routedReads()).toBe(1);

      setControlledLocationsAuthority(owner, host, new Set());
      setControlledLocationsAuthority(owner, host, new Set([shareDeviceId]));
      expect(isRoutedCatalogNegativelyCached(route)).toBe(false);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('backs off repeated Model source is currently unavailable failures across unchanged refreshes and 60s polls (5m -> 10m), preserves access refusals, and resets on genuine recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const host = 'task-host';
    const shareId = 'currently-unavailable';
    const shareDeviceId = `share:${shareId}`;
    const route = modelCatalogKey(shareDeviceId, host)!;
    const accessRoute = modelCatalogKey('share:strict-access', host)!;
    const ownerStamp = { dataOwnerId: 'recipient', ownerGeneration: 1 };
    setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
    const owner = getDataOwnerGeneration();
    let receivedChanged: (received: ProviderShareReceived[]) => void = () => {};
    let shouldFail = true;
    const share = shareFixture(shareId);
    const command = vi.fn(async (request: ProviderShareCommand) => {
      if (request.action === 'received-snapshot') {
        return {
          ownerStamp,
          confirmedRegions: ['global'],
          received: [share],
          receivedChangeSequence: 1,
          regionBudget: { global: { id: 'snap-1', order: 1, remainingMs: 30 * 60_000, generatedAt: Date.now() } },
        };
      }
      return { ok: true };
    });
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) {
        if (shouldFail) throw new Error('[PRECONDITION_FAILED] Model source is currently unavailable');
        const request = args[0] as { channel?: string };
        return request?.channel === 'maker:provider:list'
          ? { providers: [{ id: 'recovered', name: 'Recovered', connected: true, agents: ['codex'], models: { codex: [] } }] }
          : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
      }
      return channel === 'maker:provider:list'
        ? { providers: [] }
        : { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    });
    vi.stubGlobal('window', {
      electronAPI: {
        providerShare: {
          command,
          onReceivedChanged: (handler: typeof receivedChanged) => { receivedChanged = handler; },
        },
        deviceLink: { invoke },
      },
    });
    const routedReads = () => invoke.mock.calls.filter(([, channel, args]) =>
      channel === CONTROLLED_MODEL_CATALOG_CHANNEL && (args[0] as { op?: string })?.op === 'read').length;
    const off = providers.subscribeDeviceProviders(route, () => {});
    try {
      setControlledLocationsAuthority(owner, host, new Set([shareDeviceId, 'share:strict-access']));
      noteRoutedCatalogRefusal(
        captureRoutedCatalogReadTicket(accessRoute),
        new Error('[PRECONDITION_FAILED] Model source refused access on the task computer'),
      );
      expect(isRoutedCatalogNegativelyCached(accessRoute)).toBe(true);

      ensureProviderShareReceivedStarted();
      await vi.advanceTimersByTimeAsync(0);
      await providers.prefetchDeviceProviders(route);
      expect(routedReads()).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      noteRoutedCatalogRefusal(
        captureRoutedCatalogReadTicket(accessRoute),
        new Error('[PRECONDITION_FAILED] Model source is currently unavailable'),
      );
      noteRoutedCatalogRefusal(
        captureRoutedCatalogReadTicket(accessRoute),
        new Error('[PRECONDITION_FAILED] Model source is currently unavailable'),
      );
      expect(isRoutedCatalogNegativelyCached(accessRoute)).toBe(true);

      receivedChanged([share]);
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(5);
      expect(isRoutedCatalogNegativelyCached(route)).toBe(true);

      setControlledLocationsAuthority(owner, host, new Set([shareDeviceId, 'share:strict-access']));
      noteControlledLocationsDiscovered(owner, host, new Set([shareDeviceId, 'share:strict-access']));
      expect(isRoutedCatalogNegativelyCached(route)).toBe(true);
      expect(isRoutedCatalogNegativelyCached(accessRoute)).toBe(true);

      for (let tick = 0; tick < 4; tick++) {
        await vi.advanceTimersByTimeAsync(60_000);
        receivedChanged([share]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(routedReads()).toBe(5);
      expect(isRoutedCatalogNegativelyCached(accessRoute)).toBe(false);
      noteRoutedCatalogRefusal(
        captureRoutedCatalogReadTicket(accessRoute),
        new Error('[PRECONDITION_FAILED] Model source is currently unavailable'),
      );
      expect(isRoutedCatalogNegativelyCached(accessRoute)).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      receivedChanged([share]);
      await vi.advanceTimersByTimeAsync(0);
      expect(routedReads()).toBe(9);

      for (let tick = 0; tick < 9; tick++) {
        await vi.advanceTimersByTimeAsync(60_000);
        receivedChanged([share]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(routedReads()).toBe(9);

      noteRoutedCatalogRefusal(
        captureRoutedCatalogReadTicket(accessRoute),
        new Error('[PRECONDITION_FAILED] Model source refused access on the task computer'),
      );
      setControlledLocationsAuthority(owner, host, new Set(['share:strict-access']));
      setControlledLocationsAuthority(owner, host, new Set([shareDeviceId, 'share:strict-access']));
      expect(isRoutedCatalogNegativelyCached(route)).toBe(false);
      expect(isRoutedCatalogNegativelyCached(accessRoute)).toBe(true);

      shouldFail = false;
      refreshDiscoveredCatalogRoutes(host, invalidateControlledCatalogRoutes(host, true));
      await vi.advanceTimersByTimeAsync(0);
      expect(providers.getCachedDeviceProviders(route)?.providers[0]?.id).toBe('recovered');
    } finally {
      off();
      vi.useRealTimers();
    }
  });
});
