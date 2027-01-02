import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MODEL_GROUPS_IPC } from '../../../shared/modelGroups.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { setBroadcastTapListener, tapWindowBroadcast } from '../../device-link/broadcast-tap.js';
import { createModelGroupsChannel } from '../../instance-runtime/modelGroupsChannel.js';
import {
  readKimiCodingAccountUsage,
  resetProviderAccountUsageForTest,
  setAccountUsageFetch,
  setAccountUsageKeyReader,
  setAccountUsageNow,
  setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader,
} from '../../maker-host/provider-account-usage.js';
import { desktopModelGroupHandlers, registerModelGroupsIpc } from '../ipc.js';
import { writeModelGroupsConfig } from '../store.js';

const harness = vi.hoisted(() => ({
  handles: new Map<string, (event: unknown, raw: unknown) => unknown>(),
  directory: '',
  owner: { dataOwnerId: 'account-a', ownerGeneration: 1 },
  boundaryPending: false,
  windows: [] as { isDestroyed(): boolean; webContents: { id: number; isDestroyed(): boolean; send: ReturnType<typeof vi.fn> } }[],
  remoteCatalogUpdatedNotifier: null as (() => void) | null,
  assertTrusted: vi.fn(),
  resolve: vi.fn(),
  readSharedRouteQuota: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => harness.windows },
  ipcMain: { handle: (channel: string, call: (event: unknown, raw: unknown) => unknown) => harness.handles.set(channel, call) },
}));
vi.mock('../../maker-ipc/broadcastTargets.js', () => ({
  selectMakerBroadcastTargets: (windows: typeof harness.windows) => windows.filter((win) => !win.isDestroyed()),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => JSON.stringify(harness.owner),
  getActiveDataOwnerPushStamp: () => harness.owner,
  isAppSessionBoundaryPending: () => harness.boundaryPending,
}));
vi.mock('../../app-settings/models.js', async () => {
  const { invalidateKimiAccountUsage } = await import('../../maker-host/provider-account-usage.js');
  return {
    broadcastModelSettingsChanged: () => {
      invalidateKimiAccountUsage();
      tapWindowBroadcast('maker:provider:changed', {});
    },
  };
});
vi.mock('../../ownerContext.js', () => ({
  ownerScopedPath: (leaf: string) => join(harness.directory, harness.owner.dataOwnerId, leaf),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: harness.assertTrusted,
}));
vi.mock('../desktopResolver.js', () => ({
  readSharedRouteQuota: harness.readSharedRouteQuota,
  desktopModelGroupRuntime: {
    resolver: { resolve: harness.resolve },
    refreshAutoModelGroupRoutes: async () => undefined,
    autoModelPriorities: async () => undefined,
  },
  readDesktopModelGroupTaskAccount: vi.fn(),
  registerDesktopModelGroupRemoteCatalogUpdatedNotifier: (notifier: (() => void) | null) => {
    harness.remoteCatalogUpdatedNotifier = notifier;
  },
  warmDesktopAutoUsageProfile: vi.fn(),
}));
vi.mock('../switchOfferCore.js', () => ({ applyModelGroupSwitchOffer: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientUserId: vi.fn(() => null),
  getDbClient: vi.fn(),
  tryGetDbClient: vi.fn(() => null),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/schema.js', () => ({ messages: {} }));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({
  getSessionRowSnapshot: vi.fn(),
  getSessionRowSnapshotStrict: vi.fn(),
}));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({ bindSessionPluginEngineAccount: vi.fn() }));
vi.mock('../../provider-group/bindings.desktop.js', () => ({ markProviderGroupReleased: vi.fn() }));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: vi.fn() }));
vi.mock('../../subscription-accounts/runtime.js', () => ({ bindSessionSubscriptionAccount: vi.fn() }));
vi.mock('../store.js', async (importOriginal) => {
  const store = await importOriginal<typeof import('../store.js')>();
  return { ...store, writeModelGroupsConfig: vi.fn(store.writeModelGroupsConfig) };
});

const ROUTE = { id: 'route', name: 'Old route', strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt' }] };
const UPDATE = { routes: [{ ...ROUTE, name: 'Renamed route' }] };
const EVENT = { sender: { id: 1 } };
const notify = vi.fn();
const realWrite = vi.mocked(writeModelGroupsConfig).getMockImplementation()!;
const saveLocally = (update: unknown) => harness.handles.get(MODEL_GROUPS_IPC.SET)!(EVENT, update);
const readStoredName = () => JSON.parse(readFileSync(join(harness.directory, 'account-a', 'model-groups.json'), 'utf8')).routes[0].name;

beforeEach(() => {
  harness.directory = mkdtempSync(join(tmpdir(), 'model-groups-ipc-'));
  harness.owner = { dataOwnerId: 'account-a', ownerGeneration: 1 };
  harness.boundaryPending = false;
  harness.windows = [];
  harness.remoteCatalogUpdatedNotifier = null;
  harness.handles.clear();
  harness.assertTrusted.mockReset();
  notify.mockReset();
  vi.mocked(writeModelGroupsConfig).mockReset().mockImplementation(realWrite);
  setBroadcastTapListener(notify);
  registerModelGroupsIpc();
});

afterEach(() => {
  setBroadcastTapListener(null);
  resetProviderAccountUsageForTest();
  rmSync(harness.directory, { recursive: true, force: true });
});

it('publishes one account-scoped notification after local smart routing is on disk', () => {
  const storedNameAtNotification = vi.fn(readStoredName);
  notify.mockImplementation(storedNameAtNotification);
  expect(saveLocally(UPDATE)).toMatchObject(UPDATE);
  expect(harness.assertTrusted).toHaveBeenCalledExactlyOnceWith(EVENT);
  expect(notify).toHaveBeenCalledExactlyOnceWith('maker:provider:changed', {}, harness.owner);
  expect(storedNameAtNotification).toHaveReturnedWith('Renamed route');
});

it('preserves Kimi Retry-After across a local smart routing save and usage reread', async () => {
  let now = 1_000_000;
  const fetchUsage = vi.fn<typeof fetch>().mockImplementation(async () =>
    new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
  setAccountUsageProviderReader(() => ({
    id: 'kimi-custom', name: 'Kimi', source: 'user', agents: ['pi'], auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'oauth-passthrough' } },
    models: {},
  }));
  setAccountUsageOwnerStampReader(() => ({ dataOwnerId: harness.owner.dataOwnerId, generation: harness.owner.ownerGeneration }));
  setAccountUsageKeyReader(() => 'synthetic-key');
  setAccountUsageNow(() => now);
  setAccountUsageFetch(fetchUsage);
  const readUsage = () => readKimiCodingAccountUsage({ providerId: 'kimi-custom' });

  await expect(readUsage()).resolves.toMatchObject({ status: 'unavailable', error: 'rate-limited' });
  now += 20_000;
  expect(saveLocally(UPDATE)).toMatchObject(UPDATE);
  expect(notify).toHaveBeenCalledExactlyOnceWith('maker:provider:changed', {}, harness.owner);
  await expect(readUsage()).resolves.toMatchObject({ status: 'unavailable', error: 'throttled', retryAt: 1_120_000 });
  expect(fetchUsage).toHaveBeenCalledTimes(1);
});

it('does not notify when local smart routing cannot be written', () => {
  vi.mocked(writeModelGroupsConfig).mockImplementationOnce(() => { throw new Error('write failed'); });
  expect(() => saveLocally(UPDATE)).toThrow('write failed');
  expect(notify).not.toHaveBeenCalled();
});

it.each([
  { dataOwnerId: 'account-b', ownerGeneration: 1 },
  { dataOwnerId: 'account-a', ownerGeneration: 2 },
])('does not notify after the local writer loses its owner scope (%j)', (nextOwner) => {
  vi.mocked(writeModelGroupsConfig).mockImplementationOnce((...args) => {
    const saved = realWrite(...args);
    harness.owner = nextOwner;
    return saved;
  });
  expect(saveLocally(UPDATE)).toMatchObject(UPDATE);
  expect(readStoredName()).toBe('Renamed route');
  expect(notify).not.toHaveBeenCalled();
});

it('keeps remote smart routing saves on the existing single notification path', async () => {
  realWrite({ routes: [ROUTE] });
  const channel = createModelGroupsChannel({
    isInstanceOwner: () => true,
    owner: () => harness.owner,
    read: desktopModelGroupHandlers.readForSettings,
    save: desktopModelGroupHandlers.saveForSettings,
    changed: () => tapWindowBroadcast('maker:provider:changed', {}),
  });
  const before = await channel.handle('controller', { op: 'read' });
  expect(before.status).toBe('ready');
  if (before.status !== 'ready') throw new Error('fixture state is not readable');
  const saved = await channel.handle('controller', {
    op: 'save', ownerGeneration: before.ownerGeneration, revision: before.revision, update: UPDATE,
  });
  expect(saved).toMatchObject({ config: UPDATE });
  expect(readStoredName()).toBe('Renamed route');
  expect(writeModelGroupsConfig).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledExactlyOnceWith('maker:provider:changed', {}, harness.owner);
});

it.each(['openai', 'anthropic', 'anthropic-0b90b56c'])('returns only authorized anonymous %s account windows for passive owner route previews', async providerId => {
  const agentDeviceId = 'share:shared-seats';
  const candidate = { ...ROUTE.candidates[0]!, providerId, agentDeviceId, state: 'standby', why: 'standby', quota: null };
  const result = { outcome: 'unavailable', groupName: 'Group', trace: [
    candidate, { ...candidate, model: 'another' }, { ...candidate, agentDeviceId: 'share:off', why: 'off' },
  ] };
  harness.resolve.mockResolvedValue(result);
  const live = { kind: 'week', label: null, remainingPercent: 80, resetsAt: null, windowMinutes: 10080, models: ['gpt'] };
  const account = { state: 'ready', capacityTier: 'max-5x', windows: [live, { ...live, resetsAt: 1 }], updatedAt: 1, routing: { models: ['secret'] } };
  const insights = {
    capabilities: { quota: true }, status: { quota: 'ready' },
    quota: { accounts: [account, { ...account, state: 'offline' }, account] },
  };
  harness.readSharedRouteQuota.mockReset().mockReturnValue(insights);
  const request = { selection: { type: 'route', id: 'route' }, dryRun: true, passiveQuota: true };
  const channel = MODEL_GROUPS_IPC.RESOLVE;
  const call = (raw: unknown) => harness.handles.get(channel)!(EVENT, raw);
  const remote = (raw: unknown) => runDeviceLinkInvokeContext({ controllerDeviceId: 'owner-device', channel }, () => call(raw));
  await expect(call(request)).resolves.toEqual(result);
  await expect(remote({ ...request, dryRun: false })).resolves.toEqual(result);
  await expect(remote({ ...request, passiveQuota: false })).resolves.toEqual(result);
  expect(harness.readSharedRouteQuota).not.toHaveBeenCalled();
  await expect(remote(request)).resolves.toEqual({ ...result, sharedQuotaAccounts: {
    [agentDeviceId]: [{ state: 'ready', capacityTier: 'max-5x', windows: [live] }, { state: 'offline', capacityTier: 'max-5x', windows: [] },
      { state: 'ready', capacityTier: 'max-5x', windows: [live] }],
  } });
  expect(harness.readSharedRouteQuota).toHaveBeenCalledExactlyOnceWith('shared-seats', providerId);
  harness.resolve.mockImplementationOnce(async () => {
    harness.owner = { ...harness.owner, ownerGeneration: 2 };
    return result;
  });
  await expect(remote(request)).resolves.toEqual(result);
  expect(harness.readSharedRouteQuota).toHaveBeenCalledTimes(1);
  harness.readSharedRouteQuota.mockReturnValue({ ...insights, capabilities: { quota: false } });
  await expect(remote(request)).resolves.toEqual(result);
});

vi.mock('../../../renderer/features/model-groups/confirmSessionRoute', () => ({}));
vi.mock('../../../renderer/features/model-groups/remoteModelGroups', () => ({}));
vi.mock('../../../renderer/features/model-groups/modelGroupsTarget', () => ({}));
vi.mock('@/components/new-chat/unifiedModelSelection', () => ({}));
vi.mock('@/components/settings/deviceLabels', () => ({}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({}));
vi.mock('@/hooks/useControllableDevices', () => ({}));
vi.mock('@/hooks/usePickerPluginEngines', () => ({}));
vi.mock('@/lib/deviceName', () => ({}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/lib/pluginEngineSelection', () => ({}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'account-a', generation: 1 }),
  isDataOwnerGenerationCurrent: () => true,
}));

it.each(['stale', 'retry', 'oneWindow'])('keeps edits to distinct local routes (%s)', async mode => {
  saveLocally({ routes: [ROUTE, { ...ROUTE, id: 'second', name: 'Second' }] });
  notify.mockClear();
  let sender = 1;
  const invoke = async (key: string, raw?: unknown) =>
    structuredClone(await harness.handles.get(key)!({ sender: { id: sender } }, structuredClone(raw)));
  vi.stubGlobal('window', { electronAPI: { modelGroups: {
    get: vi.fn(() => invoke(MODEL_GROUPS_IPC.GET)),
    set: (raw: unknown) => invoke(MODEL_GROUPS_IPC.SET, raw),
  } } });
  try {
    // reset-modules: start window A with a fresh routing cache and save queue for this owner.
    vi.resetModules();
    const first = await import('../../../renderer/features/model-groups/modelGroupsClient');
    await first.refreshModelGroups();
    // reset-modules: start window B with an independent cache while window A keeps its own revision.
    vi.resetModules();
    sender = 2;
    const other = await import('../../../renderer/features/model-groups/modelGroupsClient');
    expect(first).not.toBe(other);
    await other.refreshModelGroups();
    sender = 1;
    await first.saveModelGroups(latest => ({ ...latest, routes: latest.routes.map(route =>
      route.id === 'route' ? { ...route, name: 'A saved' } : route) }));
    expect(readStoredName()).toBe('A saved');
    const second = mode === 'oneWindow' ? first : other;
    const edit = () => second.saveModelGroups(latest => ({ ...latest, routes: latest.routes.map(route =>
      route.id === 'second' ? { ...route, name: 'B saved' } : route) }));
    if (mode !== 'oneWindow') {
      sender = 2;
      const path = join(harness.directory, 'account-a', 'model-groups.json');
      const before = readFileSync(path, 'utf8');
      await expect(edit()).rejects.toThrow('[REVISION_CONFLICT]');
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(window.electronAPI.modelGroups.get).toHaveBeenCalledTimes(3);
      if (mode === 'stale') return;
    }
    await edit();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(window.electronAPI.modelGroups.get).toHaveBeenCalledTimes(mode === 'oneWindow' ? 2 : 3);
    const stored = JSON.parse(readFileSync(join(harness.directory, 'account-a', 'model-groups.json'), 'utf8'));
    expect(stored).not.toHaveProperty('localRevision');
    expect(stored.routes[1].name).toBe('B saved');
    expect(stored.routes[0].name).toBe('A saved');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('leaves a damaged local routing file untouched on save', async () => {
  saveLocally(UPDATE);
  notify.mockClear();
  const path = join(harness.directory, 'account-a', 'model-groups.json');
  writeFileSync(path, '{"routes": [');
  const config = await harness.handles.get(MODEL_GROUPS_IPC.GET)!(EVENT, undefined);
  expect(config).toMatchObject({ localRevision: null });
  expect(() => saveLocally(config)).toThrow('[PRECONDITION_FAILED]');
  expect(readFileSync(path, 'utf8')).toBe('{"routes": [');
  expect(notify).not.toHaveBeenCalled();
});

it('broadcasts an owner-scoped provider-changed notification to remote peers and local windows when background remote catalogs update', () => {
  const send = vi.fn();
  harness.windows = [{ isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false, send } }];
  expect(harness.remoteCatalogUpdatedNotifier).toBeTypeOf('function');

  harness.remoteCatalogUpdatedNotifier?.();
  expect(notify).toHaveBeenCalledExactlyOnceWith('maker:provider:changed', {}, harness.owner);
  expect(send).toHaveBeenCalledExactlyOnceWith('maker:provider:changed', {}, harness.owner);

  notify.mockClear();
  send.mockClear();
  harness.boundaryPending = true;
  harness.remoteCatalogUpdatedNotifier?.();
  expect(notify).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
