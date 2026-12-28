import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc.js';
import { SETUP_SNAPSHOT_CHANNEL } from '@cindy/device-link';

const world = vi.hoisted(() => ({
  owner: 'owner-a:1',
  authenticated: false,
  direct: [] as string[],
  onStatus: undefined as undefined | ((payload: { status: string; directDataDeviceIds: string[] }) => void),
}));
vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/cindy-daemon-edge-test/app', getPath: () => '/tmp/cindy-daemon-edge-test', getVersion: () => '0.0.0-test' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() }),
}));
vi.mock('../../authManager', async (original) => ({
  ...(await original<typeof import('../../authManager')>()),
  getAuthState: () => ({ isAuthenticated: world.authenticated }),
}));
vi.mock('../../clientEndpointsService.js', async (original) => ({
  ...(await original<typeof import('../../clientEndpointsService.js')>()),
  getClientEndpoint: () => 'https://fixture.invalid',
}));
vi.mock('../../appSessionState.js', async (original) => ({
  ...(await original<typeof import('../../appSessionState.js')>()),
  activeOwnerScopeKey: () => world.owner,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../controllerPresenceDirectory.js', async (original) => ({
  ...(await original<typeof import('../controllerPresenceDirectory.js')>()),
  projectDirectDataDeviceIds: () => world.direct,
}));
vi.mock('../windowBroadcast.js', () => ({
  broadcast: (channel: string, payload: { status: string; directDataDeviceIds: string[] }) => {
    if (channel === DEVICE_LINK_PUSH.STATUS_CHANGED) world.onStatus?.(payload);
  },
}));

import { DeviceLinkReadinessError } from '../backgroundLink.js';
import { remoteBackgroundInvoke, setDeviceLinkDelegatedToDaemon, updateRemoteDaemonEdgeState } from '../index.js';
import { invalidateProviderMetadataContinuity, invokeProviderMetadataContinuity } from '../providerMetadataContinuity.js';

const catalogs = new Map<string, string>();
const fetched: string[] = [];
async function readCatalog(deviceId: string): Promise<string> {
  const reply = await invokeProviderMetadataContinuity(deviceId, 'maker:provider:list', [], async () => {
    fetched.push(deviceId);
    return { ok: true, result: { providers: [{ id: catalogs.get(deviceId) }],
      providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } };
  });
  if (!reply.ok) throw new Error(reply.error.message);
  return (reply.result as { providers: Array<{ id: string }> }).providers[0].id;
}
const edge = (connected: boolean) => updateRemoteDaemonEdgeState({
  connected, transport: connected ? 'relay-ws' : 'disconnected', selfDeviceId: 'self', mode: 'delegated-relay', issue: null,
});
const elapse = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  world.owner = 'owner-a:1';
  world.direct = [];
  world.onStatus = undefined;
  invalidateProviderMetadataContinuity();
  fetched.length = 0;
  catalogs.clear();
  catalogs.set('desk', 'old').set('laptop', 'steady');
  world.authenticated = false;
  setDeviceLinkDelegatedToDaemon(true);
  world.authenticated = true;
  edge(true);
});
afterEach(() => {
  world.authenticated = false;
  setDeviceLinkDelegatedToDaemon(false);
  vi.useRealTimers();
});

it('shows a catalog changed during a daemon outage to reads made from the online broadcast and after it', async () => {
  expect(await readCatalog('desk')).toBe('old');
  await elapse(2_000);
  edge(false);
  catalogs.set('desk', 'new');
  await elapse(8_000);
  let duringBroadcast: Promise<string> | undefined;
  world.onStatus = ({ status }) => { if (status === 'online') duringBroadcast = readCatalog('desk'); };
  edge(true);
  expect(await duringBroadcast).toBe('new');
  await elapse(6_000);
  expect(await readCatalog('desk')).toBe('new');
  expect(fetched).toEqual(['desk', 'desk']);
});

it('rereads after the daemon upstream detaches and a replacement comes online', async () => {
  await readCatalog('desk');
  updateRemoteDaemonEdgeState(null);
  catalogs.set('desk', 'new');
  edge(true);
  expect(await readCatalog('desk')).toBe('new');
});

it('keeps the shared window across repeated online and offline reports', async () => {
  await readCatalog('desk');
  edge(true);
  edge(true);
  await readCatalog('desk');
  edge(false);
  edge(false);
  await readCatalog('desk');
  expect(fetched).toEqual(['desk']);
  edge(true);
  await readCatalog('desk');
  edge(true);
  await readCatalog('desk');
  expect(fetched).toEqual(['desk', 'desk']);
});

it('keeps a device reported as directly connected while refreshing the others', async () => {
  await readCatalog('desk');
  await readCatalog('laptop');
  world.direct = ['laptop'];
  edge(false);
  edge(true);
  await readCatalog('desk');
  await readCatalog('laptop');
  expect(fetched).toEqual(['desk', 'laptop', 'desk']);
});

it('never serves the previous account after switching during the outage', async () => {
  await readCatalog('desk');
  edge(false);
  world.owner = 'owner-b:1';
  catalogs.set('desk', 'account-b');
  edge(true);
  expect(await readCatalog('desk')).toBe('account-b');
  world.owner = 'owner-a:1';
  catalogs.set('desk', 'account-a-new');
  expect(await readCatalog('desk')).toBe('account-a-new');
});

it('ignores daemon reports once delegation has ended', async () => {
  await readCatalog('desk');
  setDeviceLinkDelegatedToDaemon(false);
  edge(false);
  edge(true);
  await readCatalog('desk');
  expect(fetched).toEqual(['desk']);
  updateRemoteDaemonEdgeState(null);
});

it('reports a local readiness failure when migration reads before the embedded client initializes', async () => {
  world.authenticated = false;
  setDeviceLinkDelegatedToDaemon(false);
  await expect(remoteBackgroundInvoke('desk', SETUP_SNAPSHOT_CHANNEL, [{ action: 'caps' }]))
    .rejects.toBeInstanceOf(DeviceLinkReadinessError);
});
