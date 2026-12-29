import { acquireHostAdmission } from '../../../../packages/maker-core/src/handover-gate.js';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { HostPluginTaskExecutionPorts } from '../plugins/pluginTaskCreationCore.js';
import { createWave4Wiring } from './wave4-wiring.js';

function wiringServices(root: string) {
  const layout = { configDir: root, drizzleDir: path.join(root, 'resources', 'drizzle'), version: '1.0.0', packaged: false } as never;
  return {
    profileDir: root,
    layout,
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
    hostSsh: null,
    captureWorktreeProtection: () => null,
    captureMaintenance: () => null,
  } as never;
}

test('createWave4Wiring opens signed-out credentials on demand and wires batches one through three', async t => {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-wave4-wiring-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: root, ownerId: 'fixture' });
  const layout = { configDir: root, drizzleDir: path.join(root, 'resources', 'drizzle'), version: '1.0.0', packaged: false } as never;
  const opened: Array<{ userDataDir: string; keyringApplication?: string }> = [];
  let deviceId: string | null = null;
  let current = true;
  let link: { listCompanionDevices(): Promise<Array<{ deviceId: string }>> } | null = null;
  const fakeStore = { read: () => null, write() {}, remove() {} } as never;
  const services = wiringServices(root);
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
    layout,
    credentials: fakeStore,
    modelAccess: {} as never,
    config: {} as never,
    modelGroups: {} as never,
    fallback: async () => undefined as never,
    observeControl() {},
    invalidateBot() {},
    auxiliary: {} as never,
    members: {} as never,
    plugins: () => null,
    deviceLink: () => link as never,
    market: {} as never,
    refresh: async () => false,
    invalidate: async () => undefined,
    groupEntry: () => null,
    idleMaintenance: () => null,
    background: () => false,
    getScheduler: () => null,
    sessionCreated() {},
    codexAuthInjection: () => null,
  });
  assert.equal(sources.batch.account?.store, fakeStore);
  assert.equal(sources.second.android.getAppPath(), path.join(root, 'resources'));
  assert.equal(sources.third.groupEntry(), null);
  assert.throws(() => sources.second.setup.listCompanionDevices(), /Device link unavailable/);
  link = { listCompanionDevices: async () => [{ deviceId: 'peer-1' }] };
  assert.deepEqual(await sources.second.setup.listCompanionDevices(), [{ deviceId: 'peer-1' }]);
  assert.equal(sources.second.setupLink?.(), null);
  Object.assign(link, { invokeRemoteWorker: assert.fail, captureRemoteAgentAccess: assert.fail });
  assert.equal(sources.second.setupLink?.(), link);
  current = false;
  assert.equal(sources.second.setupLink?.(), null);
  assert.throws(() => sources.second.setup.listCompanionDevices(), /Device link unavailable/);
});

test('createWave4Wiring hands the deletion port with its own store to both signed-out and startup accounts', async t => {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-wave4-wiring-deletion-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: root, ownerId: 'fixture' });
  const layout = { configDir: root, drizzleDir: path.join(root, 'resources', 'drizzle'), version: '1.0.0', packaged: false } as never;
  const signedOutStore = { read: () => null, write() {}, remove() {} } as never;
  const startupStore = { read: () => null, write() {}, remove() {} } as never;
  const deletion = {
    suspend: (() => { throw new Error('unused'); }) as never,
    busy: () => false,
    handoff: async () => {},
  };
  const deps = {
    currentDeviceId: () => 'device',
    openCredentialStore: async () => signedOutStore,
    withRefreshFlight: ((_original: unknown, renew: () => Promise<unknown>) => renew()) as never,
    publishAccessToken() {},
    profile: { dispatchProjection: () => 0, publish: () => true },
  };
  const startupInput = {
    current: () => true,
    credentials: startupStore,
    modelAccess: {} as never,
    config: {} as never,
    modelGroups: {} as never,
    fallback: async () => undefined as never,
    observeControl() {},
    invalidateBot() {},
    auxiliary: {} as never,
    members: {} as never,
    layout,
    plugins: () => null,
    deviceLink: () => null,
    market: {} as never,
    refresh: async () => false,
    invalidate: async () => undefined,
    groupEntry: () => null,
    idleMaintenance: () => null,
    background: () => false,
    getScheduler: () => null,
    sessionCreated() {},
    codexAuthInjection: () => null,
  };
  const wiring = createWave4Wiring(() => wiringServices(root), { ...deps, deletion });
  const signedOutAccount = await wiring.signedOut();
  assert.equal(signedOutAccount.store, signedOutStore);
  assert.equal(signedOutAccount.deletion?.store, signedOutStore);
  assert.equal(signedOutAccount.deletion?.suspend, deletion.suspend);
  assert.equal(signedOutAccount.deletion?.busy, deletion.busy);
  assert.equal(signedOutAccount.deletion?.handoff, deletion.handoff);
  const startupAccount = wiring.startupSources(startupInput).batch.account;
  assert.equal(startupAccount?.store, startupStore);
  assert.equal(startupAccount?.deletion?.store, startupStore);
  assert.equal(startupAccount?.deletion?.suspend, deletion.suspend);
  assert.equal(startupAccount?.deletion?.busy, deletion.busy);
  assert.equal(startupAccount?.deletion?.handoff, deletion.handoff);
  const plain = createWave4Wiring(() => wiringServices(root), deps);
  assert.equal((await plain.signedOut()).deletion, undefined);
  assert.equal(plain.startupSources(startupInput).batch.account?.deletion, undefined);
  const owner = wiringServices(root);
  const bindings: HostPluginTaskExecutionPorts[] = [];
  const runtime = { profileDir: root, bindTaskExecutionPorts: (ports: HostPluginTaskExecutionPorts) => { bindings.push(ports); } };
  const created: string[] = [];
  let current = true;
  const bound = createWave4Wiring(() => owner, deps);
  const startup = () => bound.startupSources({
    ...startupInput,
    current: () => current,
    plugins: () => runtime as never,
    sessionCreated: id => { created.push(id); },
  });
  startup();
  assert.deepEqual([...bindings], []);
  Object.assign(owner, {
    inputQueue: {
      sessionControls: () => ({}), isTurnRunning: () => false,
      isTurnRecovering: () => false, hasPendingQueuedWork: () => false,
    },
  });
  const legacy = bound.startupSources({ ...startupInput, plugins: () => ({}) as never });
  assert.equal(legacy.batch.account?.store, startupStore);
  assert.equal(bindings.length, 0);
  startup();
  assert.equal(bindings.length, 0);
  const occupancy = await acquireHostAdmission(root, {
    async verifyRetirement() {}, async fenceDatabases() {},
  }, true);
  try {
    Object.assign(owner, { admission: occupancy.admission, getWorktreeLifecycle: () => ({}) });
    startup();
    assert.equal(bindings.length, 1);
    assert.equal(typeof bindings[0]!.worktrees?.prepare, 'function');
    const admission = bindings[0]!.capture();
    admission('new-task');
    bindings[0]!.sessionCreated('new-task');
    assert.deepEqual(created, ['new-task']);
    current = false;
    assert.throws(() => admission('new-task'), /owner changed/);
  } finally { occupancy.release(); }
});
