import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MODEL_GROUPS_IPC } from '../../../shared/modelGroups.js';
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
  assertTrusted: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, call: (event: unknown, raw: unknown) => unknown) => harness.handles.set(channel, call) },
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => JSON.stringify(harness.owner),
  getActiveDataOwnerPushStamp: () => harness.owner,
  isAppSessionBoundaryPending: () => false,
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
  desktopModelGroupRuntime: {
    refreshAutoModelGroupRoutes: async () => undefined,
    autoModelPriorities: async () => undefined,
  },
  readDesktopModelGroupTaskAccount: vi.fn(),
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
