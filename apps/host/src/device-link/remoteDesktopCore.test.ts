import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { HostStopSource } from '../agent/hostStopCore.ts';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.ts';
import { finishHostStop } from '../assembly/host-stop.ts';
import { finishHostShutdown } from '../finish-host-shutdown.ts';
import {
  createHostRemoteDesktop, remoteDesktopCloseLimitMsForStop, type HostRemoteDesktopAccount, type HostRemoteDesktopLink,
  type HostRemoteDesktopPorts, type HostRemoteDesktopService,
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
  const calls = { connect: 0, reconcile: 0, stopped: [] as string[], requests: [] as unknown[], turnRevoked: 0, notices: 0, permissions: 0, commandsStopped: 0 };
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
  let unlockWindow: ReturnType<HostRemoteDesktopPorts['unlockWindow']> = null;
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
    unlockPlatform: 'darwin', unlockWindow: () => unlockWindow,
    stopCommands: () => { calls.commandsStopped++; },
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
  t.after(() => desktop.close(5_000));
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
    set unlockWindow(value: ReturnType<HostRemoteDesktopPorts['unlockWindow']>) { unlockWindow = value; },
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
  assert.equal(stuck.desktop.claimsConnection(), false, 'the connection itself answers from here on');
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
    loadIce: async () => ({ kind: 'stun' }), unlockWindow: () => null, stopCommands() {}, activityChanged() {}, permissionsNeeded() {},
  });
  let done = false;
  const revoked = stuck.revoke().then(() => { done = true; });
  await flush();
  assert.equal(done, false);
  t.mock.timers.tick(5_000);
  await revoked;
  hang.resolve();
  await stuck.close(5_000);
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
  await f.desktop.close(5_000);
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
  await assert.rejects(f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'status' }), /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  await assert.rejects(f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'prepare' }), /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  await assert.rejects(f.desktop.request(PHONE, { op: 'start', displayId: 'screen', screen }), /DESKTOP_SCREEN_UNAVAILABLE/);
  await assert.rejects(f.desktop.request(PHONE, { op: 'start', displayId: 'window', handoff: 'request-1' }), /DESKTOP_HANDOFF_UNAVAILABLE/);
});

for (const [ending, end] of Object.entries({
  'the account signs out': f => f.desktop.revoke(),
  'remote desktop is switched off': f => { f.settings.remoteDesktopEnabled = false; f.desktop.settingsChanged(); },
  'the device is removed': f => { f.settings.revokedControllers = [PHONE]; f.desktop.settingsChanged(); },
  'the device leaves': f => f.desktop.stop(PHONE, undefined, 'peer-closed'),
  'the device drops off the network': f => f.desktop.signalingLost(PHONE),
  'this computer is removed from the account': f => { f.refused = true; f.desktop.settingsChanged(); },
  'somebody stops remote desktop here': f => f.desktop.stopByUser(),
  'Host closes': f => f.desktop.close(5_000),
} satisfies Record<string, (f: ReturnType<typeof setup>) => unknown>)) {
  test(`a password unlock ends as soon as ${ending}`, async t => {
    const f = setup(t);
    const asked: unknown[] = [];
    f.unlockWindow = { async call(payload, signal) {
      asked.push(payload);
      if (payload.action !== 'close') await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
      return true;
    } };
    f.desktop.bind(f.link);
    await flush();
    const unlocking = assert.rejects(f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'prepare' }), /CREDENTIAL_CANCELLED/);
    void end(f);
    await unlocking;
    assert.deepEqual(asked, [
      { action: 'request', peer: PHONE, identity: { realm: 'global', membership: 'owner', authDevice: 'computer' }, message: { op: 'credential', version: 1, kind: 'prepare' } },
      { action: 'close', ...(['the account signs out', 'Host closes', 'somebody stops remote desktop here'].includes(ending) ? {} : { peer: PHONE }) },
    ]);
  });
}

test('a computer that was removed from the account refuses an unlock, and keeps back an answer that was already on its way', async t => {
  const f = setup(t);
  const answer = Promise.withResolvers<unknown>();
  const asked: unknown[] = [];
  f.unlockWindow = { call: async payload => { asked.push(payload.action); return answer.promise; } };
  f.desktop.bind(f.link);
  await flush();
  const unlock = () => f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'prepare' });
  const late = assert.rejects(unlock(), { message: 'CREDENTIAL_CANCELLED' });
  f.refused = true;
  answer.resolve({ version: 1, ready: true, descriptor: 'descriptor' });
  await late;
  await assert.rejects(unlock(), { message: 'DESKTOP_UNAVAILABLE' });
  assert.deepEqual(asked, ['request', 'close']);
});

test('losing the relay leaves the unlock of a device that is still connected directly', async t => {
  const f = setup(t);
  const answer = Promise.withResolvers<unknown>();
  f.unlockWindow = { call: async () => answer.promise };
  f.desktop.bind(f.link);
  await flush();
  const unlocking = f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'prepare' });
  await flush();
  f.desktop.signalingLost();
  answer.resolve({ version: 1, ready: true, descriptor: 'descriptor' });
  assert.deepEqual(await unlocking, { version: 1, ready: true, descriptor: 'descriptor' });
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
  const closing = f.desktop.close(5_000).then(() => { closed = true; });
  await f.desktop.unlockEnded();
  assert.equal(closed, false);
  settingsWritten.resolve();
  await flush();
  assert.equal(closed, false);
  permissionWritten.resolve();
  await closing;
  assert.equal(closed, true);
});

test('closing Host keeps the window connected until a running unlock has ended, but not after the limit', async t => {
  for (const answers of [true, false]) {
    const f = setup(t);
    const answer = Promise.withResolvers<unknown>();
    f.unlockWindow = { call: payload => payload.action === 'close' ? Promise.resolve(true) : answer.promise };
    f.desktop.bind(f.link);
    await flush();
    const unlocking = assert.rejects(f.desktop.request(PHONE, { op: 'credential', version: 1, kind: 'prepare' }), { message: 'CREDENTIAL_CANCELLED' });
    await flush();
    const steps: string[] = [];
    const closed = f.desktop.close(800).then(() => { steps.push('closed'); }, () => { steps.push('unfinished'); });
    const disconnected = f.desktop.unlockEnded().then(() => { steps.push('window disconnected'); });
    await unlocking;
    t.mock.timers.tick(799);
    await flush();
    assert.deepEqual(steps, []);
    if (answers) answer.reject(new Error('CREDENTIAL_CANCELLED'));
    else t.mock.timers.tick(1);
    await Promise.all([closed, disconnected]);
    assert.deepEqual(steps.sort(), [answers ? 'closed' : 'unfinished', 'window disconnected']);
    assert.equal(f.calls.commandsStopped, answers ? 0 : 1);
    answer.resolve(null);
    t.mock.timers.reset();
  }
});

for (const [source, platform, limitMs] of [
  ['control', 'darwin', 5_000], ['control', 'win32', 5_000], ['sigint', 'linux', 5_000], ['internal', 'linux', 5_000],
  ['sigterm', 'darwin', 800], ['sigterm', 'linux', 3_000], ['windows-shutdown', 'win32', 1_000], ['ownership', 'darwin', 1_000],
] satisfies [HostStopSource, NodeJS.Platform, number][]) {
  test(`a remote desktop write that never ends holds back a ${source} stop on ${platform} for ${limitMs} ms, then Host still ends its tasks and closes its files`, async t => {
    const f = setup(t);
    f.desktop.bind(f.link);
    await flush();
    const stuck = Promise.withResolvers<void>();
    f.writing = stuck.promise;
    const owner = { source, intent: source === 'control' ? 'user' as const : null, handoff: source === 'sigterm' };
    const steps: string[] = [];
    const closed = f.desktop.close(remoteDesktopCloseLimitMsForStop(owner, platform));
    const stopped = finishHostStop(owner, {
      shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), {
        stopAccepting: async () => ({ drained: true }), closeAllConnections() {},
      }, {
        async handoff() {},
        prepare: () => closed,
        async dispose() { steps.push('tasks and database'); },
        async stopProxy() { steps.push('logs'); },
        closeResources() { steps.push('resources'); },
        releaseService() { steps.push('service lock'); },
      }),
      async finishClean() { steps.push('clean exit'); },
      async closeAfter() { steps.push('profile lock'); },
      ownershipLost: () => source === 'ownership',
    }, { error() {}, fail() {} });
    await flush();
    t.mock.timers.tick(limitMs - 1);
    await flush();
    assert.deepEqual(steps, []);
    assert.equal(f.calls.commandsStopped, 0);
    t.mock.timers.tick(1);
    const outcome = await stopped;
    assert.deepEqual(steps, ['tasks and database', 'logs', 'resources', 'service lock', 'profile lock']);
    assert.equal(outcome.status, 'failed');
    assert.match(String((outcome.errors[0] as AggregateError).errors), /REMOTE_DESKTOP_CLOSE_TIMED_OUT/);
    assert.equal(f.calls.commandsStopped, 1, 'a command that is still running would keep the process open');
    stuck.resolve();
  });
}

test('Host claims the connection only while it is about to connect', async t => {
  const off = setup(t);
  off.desktop.bind(off.link);
  await flush();
  off.settings.remoteDesktopEnabled = false;
  t.mock.timers.tick(5_500);
  assert.equal(off.desktop.claimsConnection(), false, 'no service needs to leave once remote desktop is off');
  assert.equal(off.calls.connect, 1);
  t.mock.timers.reset();
  for (const end of ['revoke', 'close'] as const) {
    const f = setup(t);
    f.desktop.bind(f.link);
    await flush();
    t.mock.timers.tick(5_500);
    assert.equal(f.desktop.claimsConnection(), true);
    await (end === 'revoke' ? f.desktop.revoke() : f.desktop.close(5_000));
    assert.equal(f.desktop.claimsConnection(), false, end);
    t.mock.timers.reset();
  }
});

test('closing Host ends the wait of a sign-out that is still withdrawing remote desktop', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  const stuck = Promise.withResolvers<void>();
  f.writing = stuck.promise;
  const revoked = f.desktop.revoke();
  await flush();
  const closing = f.desktop.close(800);
  await revoked;
  stuck.resolve();
  await closing;
});

test('closing Host does not wait for a server that does not answer', async t => {
  const f = setup(t);
  f.desktop.bind(f.link);
  await flush();
  f.edge = () => new Promise(() => {});
  f.writing = f.standby().config();
  assert.equal(f.closing.aborted, false);
  await f.desktop.close(5_000);
  assert.equal(f.closing.aborted, true);
  assert.equal(await f.standby().config(), null);
});
