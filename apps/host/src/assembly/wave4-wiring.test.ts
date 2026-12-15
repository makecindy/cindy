import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWave4Wiring } from './wave4-wiring.js';

test('createWave4Wiring opens signed-out credentials on demand and guards companion device lookup', async t => {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-wave4-wiring-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const opened: Array<{ userDataDir: string; keyringApplication?: string }> = [];
  let deviceId: string | null = null;
  let current = true;
  let link: { listCompanionDevices(): Promise<Array<{ deviceId: string }>> } | null = null;
  const fakeStore = { read: () => null, write() {}, remove() {} } as never;
  const services = {
    profileDir: root,
    layout: { configDir: root, drizzleDir: path.join(root, 'drizzle') },
    runtime: { owner: 'fixture' },
    admission: null,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: 'fixture', ownerGeneration: 1 }),
      isOwnerBoundaryPending: () => false,
      assertWritable() {},
      profileHoldGeneration: () => 0,
    },
    inputQueue: { sessionControls: () => ({}) },
    eventHub: { publish() {} },
    agentGraph: null,
    listProviders: async () => ({ providers: [] }),
    account: { authenticated: true, realm: 'global' },
    currentSessionToken: 'token',
    accountUser: { id: 'fixture', passportId: 'passport' },
    hostLog: { warn() {} },
    telegram: null,
    currentDeviceId: null,
    plugins: null,
  } as never;
  const wiring = createWave4Wiring(() => services, {
    currentDeviceId: () => deviceId,
    keyringApplication: () => 'custom-keyring',
    openCredentialStore: async input => {
      opened.push(input);
      return fakeStore;
    },
    withRefreshFlight: (_original, renew) => renew(),
    publishAccessToken() {},
    profile: { dispatchProjection: () => 0, publish: () => true },
  });
  const signedOutAccount = await wiring.signedOut();
  assert.deepEqual(opened, [{ userDataDir: root, keyringApplication: 'custom-keyring' }]);
  assert.equal(signedOutAccount.store, fakeStore);
  assert.ok(signedOutAccount.deviceId().length > 0);
  deviceId = 'explicit-device';
  assert.equal(signedOutAccount.deviceId(), 'explicit-device');
  const sources = wiring.startupSources({
    current: () => current,
    credentials: fakeStore,
    modelAccess: {} as never,
    config: {} as never,
    modelGroups: {} as never,
    fallback: async () => undefined as never,
    observeControl() {},
    invalidateBot() {},
    auxiliary: {} as never,
    members: {} as never,
    drizzleDir: path.join(root, 'resources', 'drizzle'),
    plugins: () => null,
    deviceLink: () => link as never,
  });
  assert.equal(sources.batch.account?.store, fakeStore);
  assert.equal(sources.second.android.getAppPath(), path.join(root, 'resources'));
  assert.throws(() => sources.second.setup.listCompanionDevices(), /Device link unavailable/);
  link = { listCompanionDevices: async () => [{ deviceId: 'peer-1' }] };
  assert.deepEqual(await sources.second.setup.listCompanionDevices(), [{ deviceId: 'peer-1' }]);
  current = false;
  assert.throws(() => sources.second.setup.listCompanionDevices(), /Device link unavailable/);
});
