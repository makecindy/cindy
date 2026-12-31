import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  createHostRemoteDesktop, type HostRemoteDesktopAccount, type HostRemoteDesktopLink, type HostRemoteDesktopPorts,
  type HostRemoteDesktopService,
} from './remoteDesktopCore.ts';

const PHONE = 'phone';
const display = { id: '1', name: 'Main', width: 1920, height: 1080, primary: true };
const online = { version: 1, enabled: true, canControl: true, platform: process.platform, displays: [display] };
const flush = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); };

function setup(t: TestContext, options: { serviceRunning?: boolean; enabled?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settings = {
    remoteControlEnabled: true, remoteDesktopEnabled: options.enabled ?? true, revokedControllers: [] as string[],
    agentNetEnabled: true, agentNetOnlyEncrypted: false,
  };
  const access = { capture: true, control: true };
  const calls = { connect: 0, reconcile: 0, stopped: [] as string[], requests: [] as unknown[], turnRevoked: 0, notices: 0, permissions: 0 };
  let account: HostRemoteDesktopAccount | null | undefined = {
    ownerId: 'owner', deviceId: 'computer', realm: 'global', agentNetBase: 'https://net.invalid',
  };
  let service: HostRemoteDesktopService | null = null;
  let standby!: Parameters<HostRemoteDesktopPorts['startStandby']>[0];
  let notify = () => {};
  let refused = false;
  let writing: Promise<unknown> = Promise.resolve();
  let granting: Promise<unknown> = Promise.resolve();
  let edge: HostRemoteDesktopLink['edgeConfig'] = async () => null;
  let closing!: AbortSignal;
  let turnOff = async () => { settings.remoteDesktopEnabled = false; };
  const ports: HostRemoteDesktopPorts = {
    profile: '/profile', installDir: '/app', serviceName: 'cindy',
    account: () => account,
    savedSettings: () => settings,
    service: () => service,
    serviceOwnsConnection: async () => options.serviceRunning ?? true,
    startStandby(value) {
      standby = value;
      value.onChange(() => { calls.reconcile++; notify(); });
      return Object.assign(() => {}, { settled: async () => { await writing; } });
    },
    turn: (_client, signal) => {
      closing = signal;
      return { provision: async config => config, revoke: async () => { calls.turnRevoked++; }, settled: async () => { await granting; } };
    },
    loadIce: async () => ({ kind: 'stun' }),
    activityChanged: () => { calls.notices++; },
    permissionsNeeded: () => { calls.permissions++; },
  };
  const link: HostRemoteDesktopLink = {
    settings: () => settings,
    identityRefused: () => refused,
    edgeConfig: () => edge(),
    agentNetClient: () => null,
    turnOff: () => turnOff(),
    connect: () => { calls.connect++; },
  };
  const attached: HostRemoteDesktopService = {
    isDesktopStandby: true, isConnected: true, currentRemoteDesktop: null,
    desktopPermissions: async () => access,
    requestDesktop: async (_peer, request) => { calls.requests.push(request); return { ...online, handoffWindow: true }; },
    stopRemoteDesktopLease: async lease => { calls.stopped.push(lease); return true; },
  };
  const desktop = createHostRemoteDesktop(ports);
  t.after(() => desktop.close());
  return {
    desktop, link, settings, access, calls, attached,
    standby: () => standby,
    attach(value: Partial<HostRemoteDesktopService> = {}) { service = Object.assign(Object.create(attached), value); standby.onActivity(); },
    detach() { service = null; standby.onActivity(); },
    set account(value: HostRemoteDesktopAccount | null | undefined) { account = value; },
    set refused(value: boolean) { refused = value; },
    set writing(value: Promise<unknown>) { writing = value; },
    set granting(value: Promise<unknown>) { granting = value; },
    set edge(value: HostRemoteDesktopLink['edgeConfig']) { edge = value; },
    get closing() { return closing; },
    set turnOff(value: () => Promise<void>) { turnOff = value; },
    onChange(value: () => void) { notify = value; },
  };
}

test('Host waits for the running service to join before it goes online', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  assert.equal(f.desktop.mayConnect(), false);
  assert.equal(f.calls.connect, 0);
  f.attach();
  assert.equal(f.desktop.mayConnect(), true);
  assert.equal(f.calls.connect, 1);
  f.detach();
  f.attach();
  assert.equal(f.calls.connect, 1);
});

test('Host does not wait for ever, and does not wait at all when no service can hold the connection', async t => {
  const stuck = setup(t);
  stuck.desktop.bind(stuck.link);
  await flush();
  t.mock.timers.tick(5_499);
  assert.equal(stuck.desktop.claimsConnection(), false);
  t.mock.timers.tick(1);
  assert.equal(stuck.desktop.claimsConnection(), true, 'the service gets two and a half seconds to leave');
  t.mock.timers.tick(2_499);
  assert.equal(stuck.desktop.mayConnect(), false);
  t.mock.timers.tick(1);
  assert.equal(stuck.calls.connect, 1);
  t.mock.timers.reset();
  const absent = setup(t, { serviceRunning: false });
  absent.desktop.bind(absent.link);
  await flush();
  assert.equal(absent.calls.connect, 1);
  t.mock.timers.reset();
  const off = setup(t, { enabled: false });
  off.desktop.bind(off.link);
  await flush();
  assert.equal(off.calls.connect, 1);
});

test('a dropped service is asked to join again after two seconds', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach();
  const before = f.calls.reconcile;
  f.detach();
  t.mock.timers.tick(1_999);
  assert.equal(f.calls.reconcile, before);
  t.mock.timers.tick(1);
  assert.equal(f.calls.reconcile, before + 1);
});

test('the authorization scope matches the text the desktop writes and follows the account', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  const { scope } = f.standby();
  const expected = JSON.stringify(['owner', 'computer', 'global',
    JSON.stringify([null, 'https://net.invalid', null, true, false])]);
  assert.equal(scope(), expected);
  f.account = undefined;
  assert.equal(scope(), undefined);
  f.account = null;
  assert.equal(scope(), null);
  f.account = { ownerId: 'owner', deviceId: 'computer', realm: 'global', agentNetBase: 'https://net.invalid' };
  f.refused = true;
  assert.equal(scope(), null);
});

test('signing out withdraws the permission before the sign-out finishes, until somebody signs in again', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach();
  f.account = undefined;
  assert.equal(f.standby().scope(), undefined);
  let seen: unknown = 'not asked';
  f.onChange(() => { seen = f.standby().scope(); });
  const revoked = f.desktop.revoke();
  assert.equal(seen, null);
  await revoked;
  assert.equal(f.calls.turnRevoked, 1);
  assert.equal(f.standby().scope(), null);
  f.account = { ownerId: 'other', deviceId: 'computer', realm: 'global', agentNetBase: 'https://net.invalid' };
  assert.match(String(f.standby().scope()), /^\["other"/);
  f.account = undefined;
  assert.equal(f.standby().scope(), undefined);
});

test('a sign-out does not wait more than five seconds for the service', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  const hang = Promise.withResolvers<void>();
  const stuck = createHostRemoteDesktop({
    profile: '/profile', installDir: '/app', serviceName: 'cindy', account: () => null, savedSettings: () => f.settings,
    service: () => null, serviceOwnsConnection: async () => false,
    startStandby: () => Object.assign(() => {}, { settled: () => hang.promise }),
    turn: () => ({ provision: async config => config, revoke: async () => {}, settled: async () => {} }),
    loadIce: async () => ({ kind: 'stun' }), activityChanged() {}, permissionsNeeded() {},
  });
  let done = false;
  const revoked = stuck.revoke().then(() => { done = true; });
  await flush();
  assert.equal(done, false);
  t.mock.timers.tick(5_000);
  await revoked;
  hang.resolve();
  await stuck.close();
});

test('other devices see and control this computer through the service', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach();
  const capabilities = await f.desktop.request(PHONE, { op: 'capabilities' }) as Record<string, unknown>;
  assert.equal(capabilities.enabled, true);
  assert.deepEqual(capabilities.displays, [display]);
  assert.equal('handoffWindow' in capabilities, false);
  assert.equal('liveScreens' in capabilities, false);
  assert.deepEqual(f.calls.requests, [{ op: 'capabilities' }]);
});

test('missing Mac permissions are reported instead of an empty screen', { skip: process.platform !== 'darwin' }, async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach();
  f.access.capture = false;
  const capabilities = await f.desktop.request(PHONE, { op: 'capabilities' }) as { permissions?: unknown };
  assert.deepEqual(capabilities.permissions, { screenRecording: 'missing', accessibility: 'granted' });
  assert.deepEqual(await f.desktop.request(PHONE, { op: 'permissions', action: 'guide' }),
    { screenRecording: 'missing', accessibility: 'granted' });
  assert.equal(f.calls.permissions, 1);
});

test('turning the switch off, or removing a device, refuses it at once', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach();
  f.settings.revokedControllers = [PHONE];
  await assert.rejects(f.desktop.request(PHONE, { op: 'capabilities' }), /DESKTOP_UNAVAILABLE/);
  await f.desktop.request('tablet', { op: 'capabilities' });
  f.settings.remoteDesktopEnabled = false;
  assert.deepEqual(await f.desktop.request('tablet', { op: 'capabilities' }),
    { version: 1, enabled: false, canControl: false, platform: process.platform, displays: [] });
  await assert.rejects(f.desktop.request('tablet', { op: 'start', displayId: '1' }), /DESKTOP_UNAVAILABLE/);
  f.settings.remoteControlEnabled = false;
  await assert.rejects(f.desktop.request('tablet', { op: 'capabilities' }), /DESKTOP_UNAVAILABLE/);
  assert.equal(f.calls.requests.length, 1);
});

test('losing access ends the session that is running', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach({ currentRemoteDesktop: { lease: 'a', leases: ['a', 'b'], peer: PHONE, displayId: '1', controlling: true, connectedAt: 1 } });
  await f.desktop.stop('tablet', undefined, 'authorization-lost');
  await f.desktop.stop(PHONE, undefined, 'peer-closed');
  await f.desktop.stop(undefined, undefined, 'shutdown');
  assert.deepEqual(f.calls.stopped, []);
  const before = f.calls.reconcile;
  await f.desktop.stop(PHONE, undefined, 'authorization-lost');
  assert.deepEqual(f.calls.stopped, ['a', 'b']);
  assert.equal(f.calls.reconcile, before, 'a removed device is refused again every two seconds without another refresh');
  assert.deepEqual(f.desktop.state().active?.leases, ['a', 'b']);
  await f.desktop.close();
  await f.desktop.stop(undefined, undefined, 'disabled');
  assert.deepEqual(f.calls.stopped, ['a', 'b'], 'closing Host leaves the running session to the service');
});

test('a service that is still starting gets five seconds, then the caller is told to try again', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  const late = f.desktop.request(PHONE, { op: 'capabilities' });
  await flush();
  f.attach();
  assert.equal((await late as { enabled: boolean }).enabled, true);
  f.detach();
  const never = assert.rejects(f.desktop.request(PHONE, { op: 'capabilities' }), /DEVICE_LINK_BUSY/);
  await flush();
  t.mock.timers.tick(5_000);
  await never;
});

test('features that need the desktop window answer with their own reason', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.attach();
  const screen = { plugin: 'plugin', id: 'screen' };
  const status = f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'status' });
  if (process.platform === 'darwin') await assert.rejects(status, /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  else assert.deepEqual(await status, { version: 1, state: 'unavailable' });
  await assert.rejects(f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'prepare' }), /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  await assert.rejects(f.desktop.request(PHONE, { op: 'start', displayId: 'screen', screen }), /DESKTOP_SCREEN_UNAVAILABLE/);
  await assert.rejects(f.desktop.request(PHONE, { op: 'start', displayId: 'window', handoff: 'request-1' }), /DESKTOP_HANDOFF_UNAVAILABLE/);
});

test('a stop chosen in the service menu is saved, or handed to the window that owns the settings', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.turnOff = async () => { throw new Error('DESKTOP_OWNS_SETTINGS'); };
  await assert.rejects(f.standby().disableDesktop!(), /DESKTOP_OWNS_SETTINGS/);
  assert.equal(f.desktop.state().stopRequested, true);
  f.turnOff = async () => { f.settings.remoteDesktopEnabled = false; };
  await f.standby().disableDesktop!();
  assert.equal(f.desktop.state().stopRequested, false);
  assert.equal(f.settings.remoteDesktopEnabled, false);
});

test('closing Host waits until a stop request and a relay permission are written', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  const settingsWritten = Promise.withResolvers<void>();
  const permissionWritten = Promise.withResolvers<void>();
  f.writing = settingsWritten.promise;
  f.granting = permissionWritten.promise;
  let closed = false;
  const closing = f.desktop.close().then(() => { closed = true; });
  await flush();
  assert.equal(closed, false);
  settingsWritten.resolve();
  await flush();
  assert.equal(closed, false);
  permissionWritten.resolve();
  await closing;
  assert.equal(closed, true);
});

test('a write that does not finish within fifteen seconds makes closing fail', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  const stuck = Promise.withResolvers<void>();
  f.writing = stuck.promise;
  let failure: unknown;
  const closing = f.desktop.close().catch(error => { failure = error; });
  await flush();
  t.mock.timers.tick(14_999);
  await flush();
  assert.equal(failure, undefined);
  t.mock.timers.tick(1);
  await closing;
  assert.match(String(failure), /REMOTE_DESKTOP_CLOSE_TIMED_OUT/);
  stuck.resolve();
});

test('closing Host does not wait for a server that does not answer', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.edge = () => new Promise(() => {});
  f.writing = f.standby().config();
  assert.equal(f.closing.aborted, false);
  await f.desktop.close();
  assert.equal(f.closing.aborted, true);
  assert.equal(await f.standby().config(), null);
});
