import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { DeviceLinkRevocationError } from '@cindy/maker-shared/device-link-revocation';
import { WebSocketServer } from 'ws';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createHostServer } from '../server.mjs';
import { captureDirIdentity } from './fsDomainKey.ts';

const OWNER = 'synthetic-settings-owner';
const SETTINGS = 'device-link-settings.json';
const REFUSED = { error: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] 请在 Desktop 处理此设置' };
const WRITES: Array<[string, Record<string, string>?]> = [
  ['enable'], ['disable'], ['agent-net-on'], ['agent-net-off'], ['revoke', { deviceId: 'desk' }],
  ['ssh-access-on'], ['ssh-access-off'], ['ssh-access-default'],
];

function fingerprint(dir: string) {
  const hash = createHash('sha256');
  const visit = (root: string) => {
    for (const child of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(root, child.name);
      hash.update(path.relative(dir, absolute));
      if (child.isDirectory()) visit(absolute);
      else hash.update(fs.readFileSync(absolute));
    }
  };
  visit(dir);
  return hash.digest('hex');
}

async function seedWithDesktopWriter(profile: string) {
  const desktop = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false });
  await desktop.writeDeviceLinkSetting('agentNetEnabled', false);
  await desktop.writeDeviceLinkSetting('remoteControlEnabled', false);
  await desktop.updateDeviceLinkSetting('revokedControllers', () => ['old-controller']);
  await desktop.setDeviceControlEnabled('desk', false);
  await desktop.setDeviceControlEnabled('share:s1', false);
}

async function fixture(t: TestContext, settingsAuthority?: 'host' | 'desktop', seed: 'desktop' | 'none' | string = 'desktop', prepareProfile?: (profile: string) => void) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-desktop-owned-settings-'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  if (seed === 'desktop') await seedWithDesktopWriter(profile);
  else if (seed !== 'none') fs.writeFileSync(path.join(profile, SETTINGS), seed);
  const effects: string[] = [];
  const notInTest = () => { assert.fail('A settings test reached an unrelated Host port'); };
  const startupProbe = Promise.withResolvers<void>();
  const effect = <T>(name: string, value: T) => () => { effects.push(name); return value; };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  wss.on('connection', socket => { effects.push('connect'); socket.on('message', () => effects.push('frame')); });
  prepareProfile?.(profile);
  const host = createHostDeviceLink({
    settingsAuthority,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture', sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:' + (wss.address() as AddressInfo).port, getToken: async () => 'synthetic-host',
    canRegister: () => true, profileHold: () => null, deviceDirectory: async () => ['host', 'desk'],
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    atContext: notInTest, abortRuntimeSession: notInTest, send: notInTest, preparePiSkillRuntime: notInTest, publish: notInTest, onProjectTaskStatus: notInTest,
    assertRemoteInputControlBoundary: notInTest, setExtraDirs: notInTest,
    piSubagent: { control: notInTest, stopDetachedTask: notInTest, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, hasPendingInteraction: () => false, isSessionClaimed: async () => false,
    disableShareAvailability: async () => { effects.push('disableShareAvailability'); },
    officialDeviceLinkFetch: async () => { effects.push('officialFetch'); return { deviceId: 'host', rejoined: true }; },
    agentNet: {
      base: () => 'https://agent-net.invalid', subject: () => OWNER, deviceId: () => 'host', deviceName: () => 'Host',
      readSecret: async () => { effects.push('readSecret'); return null; },
      writeSecret: async () => { effects.push('writeSecret'); },
      enroll: async () => { effects.push('enroll'); throw new Error('No Agent-Net enrollment in this test'); },
      fetch: async () => { effects.push('agentNetFetch'); throw new Error('No Agent-Net network in this test'); },
      createWebSocket: async () => { effects.push('agentNetSocket'); throw new Error('No Agent-Net relay in this test'); },
      workerFile: () => null, coreModule: async () => { throw new Error('No Agent-Net core in this test'); }, log: { info() {}, warn() {} },
      deviceLinkDeviceIds: async () => { effects.push('deviceLinkDeviceIds'); return ['host']; },
    },
    sshAccessMachine: {
      platform: 'linux', homeDir: () => path.join(profile, 'home'),
      detectCloudGuest: async () => { startupProbe.resolve(); return effect('detectCloudGuest', false)(); }, probeSshd: async () => effect('probeSshd', true)(),
      readEndpointFacts: async () => effect('readEndpointFacts', { user: 'tester', port: 22, lanAddresses: [], mdnsName: null, hostKeys: [] })(),
      readPublicIpv4: async () => effect('readPublicIpv4', null)(),
      terminator: { endsKeySessions: true,
        terminateFingerprints: async () => effect('terminateFingerprints', { supported: true, terminated: 0, unmapped: 0 })(),
        terminateAll: async () => effect('terminateAll', { supported: true, terminated: 0, unmapped: 0 })() },
      connectTunnel: async () => { effects.push('connectTunnel'); throw new Error('No sshd in this test'); },
    },
  });
  const server = createHostServer({ instanceId: 'fixture', token: 'fake-token',
    remoteControl: async (action: string, body: { deviceId?: string; publicKey?: unknown; label?: unknown; fingerprint?: unknown }) => {
      if (action === 'status') return host.state();
      if (action === 'enable' || action === 'disable') return host.setEnabled(action === 'enable');
      if (action === 'revoke') return host.revoke(body.deviceId ?? '');
      if (action === 'agent-net-on' || action === 'agent-net-off') return host.setAgentNetEnabled(action === 'agent-net-on');
      return host.sshAccess(action, body);
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await startupProbe.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(effects.splice(0), ['detectCloudGuest']);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await host.stop();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(profile + '-replaced', { recursive: true, force: true });
  });
  async function remote(action: string, body: Record<string, string> = {}) {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/control/remote`, {
      method: 'POST', headers: { authorization: 'Bearer fake-token', 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId: 'fixture', action, ...body }),
    });
    return { status: response.status, body: await response.json() };
  }
  const file = path.join(profile, SETTINGS);
  return { host, profile, file, effects, remote, settings: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('Desktop-owned settings refuse every Host setting change before any side effect', { timeout: 10_000 }, async t => {
  const f = await fixture(t, 'desktop');
  const before = fingerprint(f.profile);
  for (const [action, body] of WRITES) {
    assert.deepEqual(await f.remote(action, body), { status: 409, body: REFUSED }, action);
    assert.equal(fingerprint(f.profile), before, action);
    assert.deepEqual(f.effects, [], action);
  }
  assert.equal((await f.remote('status')).status, 200);
  assert.equal(fingerprint(f.profile), before);
  assert.deepEqual(f.settings().disabledControlDeviceIds, ['desk', 'share:s1']);
});

test('Desktop-owned settings check the Host account before refusing', { timeout: 10_000 }, async t => {
  const f = await fixture(t, 'desktop');
  const before = fingerprint(f.profile);
  configureHostOwner({ userDataDir: f.profile, ownerId: 'synthetic-next-owner' });
  for (const write of [() => f.host.setEnabled(true), () => f.host.setAgentNetEnabled(false), () => f.host.revoke('desk'),
    () => f.host.sshAccess('ssh-access-on', {})]) await assert.rejects(write(), /Host account changed/);
  assert.equal(fingerprint(f.profile), before);
  assert.deepEqual(f.effects, []);
});

test('committed Desktop settings require a trusted profile to close an off target', { timeout: 10_000 }, async t => {
  const f = await fixture(t, 'desktop');
  const revocation = f.host.settingsRevocation!;
  const before = fingerprint(f.profile);
  const trusted = captureDirIdentity(f.profile, { followSymlink: true }).kind === 'directory';
  const device = ['device', 'desk'] as const;
  const peer = ['share-peer', 's1', 'mini'] as const;
  assert.deepEqual(revocation.capture(device), trusted
    ? { state: 'closed', target: device, closedBy: device }
    : { state: 'unknown', target: device, reason: 'settings-unavailable' });
  assert.deepEqual(revocation.capture(peer), trusted
    ? { state: 'closed', target: peer, closedBy: ['share', 's1'] }
    : { state: 'unknown', target: peer, reason: 'settings-unavailable' });
  const on = revocation.capture(['device', 'mini']);
  assert.deepEqual(on, { state: 'unknown', target: ['device', 'mini'], reason: trusted ? 'evidence-unavailable' : 'settings-unavailable' });
  assert.throws(() => revocation.assertCurrent(on), (error: unknown) =>
    error instanceof DeviceLinkRevocationError && error.message === 'DEVICE_LINK_REVOCATION_UNKNOWN');
  const afterOwnerChange = { state: 'unknown', target: device, reason: trusted ? 'owner-changed' : 'settings-unavailable' };
  configureHostOwner({ userDataDir: f.profile, ownerId: 'synthetic-next-owner' });
  assert.deepEqual(revocation.capture(device), afterOwnerChange);
  configureHostOwner({ userDataDir: f.profile, ownerId: OWNER });
  assert.deepEqual(revocation.capture(device), afterOwnerChange);
  assert.equal(fingerprint(f.profile), before);
  assert.deepEqual(f.effects, []);
});

test('a replaced profile directory reads as unknown even with the same settings bytes', { timeout: 10_000 }, async t => {
  const f = await fixture(t, 'desktop');
  const revocation = f.host.settingsRevocation!;
  const trusted = captureDirIdentity(f.profile, { followSymlink: true }).kind === 'directory';
  const target = ['device', 'desk'] as const;
  assert.deepEqual(revocation.capture(target), trusted
    ? { state: 'closed', target, closedBy: target }
    : { state: 'unknown', target, reason: 'settings-unavailable' });
  fs.renameSync(f.profile, f.profile + '-replaced');
  fs.mkdirSync(f.profile);
  fs.copyFileSync(path.join(f.profile + '-replaced', SETTINGS), f.file);
  assert.deepEqual(revocation.capture(target), { state: 'unknown', target, reason: trusted ? 'profile-changed' : 'settings-unavailable' });
  assert.deepEqual(f.effects, []);
});

test('an untrusted profile keeps committed settings unknown and refuses writes', { timeout: 10_000 }, async t => {
  const f = await fixture(t, 'desktop', 'desktop', profile => {
    const physicalProfile = fs.realpathSync.native(profile);
    const realStatfs = fs.statfsSync;
    t.mock.method(fs, 'statfsSync', (...args: Parameters<typeof fs.statfsSync>) => {
      const stats = realStatfs(...args);
      return args[0] === physicalProfile ? { ...stats, type: args[1]?.bigint ? 0n : 0 } : stats;
    });
  });
  const before = fingerprint(f.profile);
  assert.deepEqual(f.settings().disabledControlDeviceIds, ['desk', 'share:s1']);
  assert.deepEqual(f.host.settingsRevocation!.capture(['device', 'desk']), { state: 'unknown', target: ['device', 'desk'], reason: 'settings-unavailable' });
  for (const [action, body] of WRITES) {
    assert.deepEqual(await f.remote(action, body), { status: 409, body: REFUSED }, action);
    assert.equal(fingerprint(f.profile), before, action);
    assert.deepEqual(f.effects, [], action);
  }
});

test('Desktop-owned settings never create, repair or remove the settings file', { timeout: 10_000 }, async t => {
  await t.test('a missing file stays missing and reads as unknown', async t => {
    const f = await fixture(t, 'desktop', 'none');
    assert.deepEqual(f.host.settingsRevocation!.capture(['device', 'desk']), { state: 'unknown', target: ['device', 'desk'], reason: 'settings-unavailable' });
    assert.deepEqual(await f.remote('disable'), { status: 409, body: REFUSED });
    f.host.state();
    assert.equal(fs.existsSync(f.file), false);
  });
  await t.test('a corrupt file keeps its bytes and reads as unknown', async t => {
    const corrupt = '{"disabledControlDeviceIds":["desk"],';
    const f = await fixture(t, 'desktop', corrupt);
    assert.deepEqual(f.host.settingsRevocation!.capture(['device', 'desk']), { state: 'unknown', target: ['device', 'desk'], reason: 'settings-unavailable' });
    f.host.state();
    assert.deepEqual(await f.remote('enable'), { status: 409, body: REFUSED });
    assert.equal(fs.readFileSync(f.file, 'utf8'), corrupt);
    assert.deepEqual(f.effects, []);
  });
  await t.test('the default Host still removes a corrupt file as before', async t => {
    const f = await fixture(t, undefined, '{"disabledControlDeviceIds":["desk"],');
    assert.equal(f.host.settingsRevocation, null);
    f.host.state();
    assert.equal(fs.existsSync(f.file), false);
  });
});

test('without the option the Host keeps writing its own settings through /remote', { timeout: 10_000 }, async t => {
  for (const authority of [undefined, 'host'] as const) {
    await t.test(String(authority), async t => {
      const f = await fixture(t, authority);
      const ok = async (action: string, body?: Record<string, string>) => assert.equal((await f.remote(action, body)).status, 200, action);
      await ok('enable');
      assert.equal(f.settings().remoteControlEnabled, true);
      await ok('disable');
      assert.equal(f.settings().remoteControlEnabled, false);
      await ok('revoke', { deviceId: 'desk' });
      assert.deepEqual(f.settings().revokedControllers, ['old-controller', 'desk']);
      await ok('ssh-access-on');
      assert.equal(f.settings().sshAccessEnabled, true);
      await ok('ssh-access-off');
      assert.equal(f.settings().sshAccessEnabled, false);
      await ok('ssh-access-default');
      assert.equal(Object.hasOwn(f.settings(), 'sshAccessEnabled'), false);
      await ok('agent-net-on');
      assert.equal(f.settings().agentNetEnabled, true);
      assert.ok(f.effects.includes('deviceLinkDeviceIds'));
      await ok('agent-net-off');
      assert.equal(f.settings().agentNetEnabled, false);
      assert.deepEqual(f.settings().disabledControlDeviceIds, ['desk', 'share:s1']);
    });
  }
});

test('the linked share binding exposes presence and scoped options without credentials', { timeout: 10_000 }, async t => {
  const f = await fixture(t, 'host');
  const binding = f.host.linkedShareBinding();
  assert.ok(binding);
  assert.equal(f.host.linkedShareBinding(), binding);
  assert.ok(Object.isFrozen(binding));
  const options = binding.scopedOptions();
  assert.equal('getWsUrl' in options, false);
  assert.equal('getToken' in options, false);
  assert.equal(typeof options.getHello, 'function');
  assert.equal(typeof options.createWebSocket, 'function');
  assert.notEqual(binding.scopedOptions(), options);
  const off = binding.onPresenceChanged(() => undefined);
  assert.equal(typeof off, 'function');
  off();
  assert.deepEqual(f.effects.filter(name => name !== 'detectCloudGuest'), []);
});
