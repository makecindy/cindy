import assert from 'node:assert/strict';
import test from 'node:test';
import { createShareBoundary, type ShareBoundaryLink, type ShareBoundaryPorts } from './providerShareBoundaryCore.ts';

function signal<Args extends unknown[] = []>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    listeners,
    on: (listener: (...args: Args) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    emit: (...args: Args) => { for (const listener of [...listeners]) listener(...args); },
  };
}

function relayLink(online = true) {
  const status = signal(), settings = signal<[string]>();
  const state = { online };
  const link: ShareBoundaryLink = {
    relay: { online: () => state.online, onChanged: status.on }, settings: { onDeviceLinkSettingChanged: settings.on },
  };
  return { link, state, status, settings, size: () => status.listeners.size + settings.listeners.size };
}

function setup(patch: Partial<ShareBoundaryPorts> = {}) {
  const session = signal(), hold = signal(), login = signal(), replaced = signal(), committed = signal<[string | undefined]>();
  const state = { facts: 'signed-in', file: { version: 'v1', encryption: 'off' }, link: relayLink() as ReturnType<typeof relayLink> | null, warnings: [] as string[] };
  const ports: ShareBoundaryPorts = {
    edges: [session.on, hold.on],
    login: { onChanged: login.on, facts: () => state.facts },
    link: () => state.link?.link ?? null,
    onLinkReplaced: replaced.on,
    desktopWrites: { onCommitted: committed.on, fileVersion: () => state.file.version, encryption: () => state.file.encryption },
    warn: message => { state.warnings.push(message); },
    ...patch,
  };
  const size = () => [session, hold, login, replaced, committed].reduce((sum, item) => sum + item.listeners.size, 0) + (state.link?.size() ?? 0);
  return { session, hold, login, replaced, committed, state, ports, size };
}

test('every subscriber hears every change, and one that fails or leaves midway does not stop the rest or reach the source', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  const heard: string[] = [];
  const same = () => { heard.push('same'); };
  boundary.onBoundary(() => { heard.push('first'); leave(); throw new Error('listener failed'); });
  const leave = boundary.onBoundary(() => { heard.push('leaves'); });
  const off = boundary.onBoundary(same);
  boundary.onBoundary(same);
  f.session.emit();
  assert.deepEqual(heard.splice(0), ['first', 'same', 'same']);
  assert.deepEqual(f.state.warnings, ['share boundary listener failed']);
  off();
  off();
  f.hold.emit();
  assert.deepEqual(heard, ['first', 'same']);
});

test('a sign-in notice counts only when something about the sign-in moved or cannot be read', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  let changes = 0;
  boundary.onBoundary(() => { changes++; });
  f.login.emit();
  assert.equal(changes, 0);
  f.state.facts = 'signed-out';
  f.login.emit();
  f.login.emit();
  assert.equal(changes, 1);
  f.state.facts = 'signed-in';
  f.session.emit();
  f.login.emit();
  assert.equal(changes, 2);
  f.ports.login.facts = () => { throw new Error('unreadable'); };
  f.login.emit();
  f.login.emit();
  assert.equal(changes, 4);
});

test('the connection follows the device link, and a link nobody announced or that cannot be watched counts as offline', () => {
  const f = setup();
  const first = f.state.link!;
  const boundary = createShareBoundary(f.ports);
  const heard: string[] = [];
  boundary.onBoundary(() => { heard.push('boundary:' + boundary.online()); });
  boundary.onRelayChanged(() => { heard.push('relay:' + boundary.online()); });
  assert.equal(boundary.online(), true);
  first.state.online = false;
  first.status.emit();
  first.state.online = true;
  first.status.emit();
  assert.deepEqual(heard.splice(0), ['boundary:false', 'relay:false', 'boundary:true', 'relay:true']);

  const second = f.state.link = relayLink();
  assert.equal(boundary.online(), false);
  f.replaced.emit();
  assert.deepEqual(heard.splice(0), ['boundary:true', 'relay:true']);
  assert.deepEqual([first.size(), second.size()], [0, 2]);

  const broken = f.state.link = relayLink();
  broken.link.settings.onDeviceLinkSettingChanged = () => { throw new Error('unavailable'); };
  f.replaced.emit();
  assert.deepEqual([heard.splice(0), boundary.online(), second.size(), broken.size()], [['boundary:false', 'relay:false'], false, 0, 0]);
  assert.deepEqual(f.state.warnings, ['share boundary could not follow the device link']);

  f.state.link = null;
  f.replaced.emit();
  assert.deepEqual([heard, boundary.online()], [['boundary:false', 'relay:false'], false]);
});

test('once the desktop is observed, each write to an encryption setting starts a new policy generation and other settings change nothing', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  f.committed.emit('v1');
  const seen: number[] = [];
  boundary.onBoundary(() => { seen.push(boundary.policyGeneration()); });
  for (const key of ['agentNetOnlyEncrypted', 'disabledControlDeviceIds', 'agentNetOnlyEncrypted', 'lastKnownDeviceNames', 'agentNetEnabled']) {
    f.state.link!.settings.emit(key);
  }
  assert.deepEqual(seen, [1, 2, 3]);
});

test('a settings file that changed without notice counts at the next read and is announced once, right after it', async () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  const seen: number[] = [];
  boundary.onBoundary(() => { seen.push(boundary.policyGeneration()); });
  f.state.file = { version: 'v3', encryption: 'off' };
  assert.deepEqual([boundary.policyGeneration(), boundary.policyGeneration()], [1, 1]);
  assert.deepEqual(seen, []);
  await Promise.resolve();
  assert.deepEqual(seen, [1]);
  f.state.file = { version: 'v4', encryption: 'off' };
  assert.equal(boundary.policyGeneration(), 2);
  for (const listener of f.hold.listeners) listener();
  assert.deepEqual(seen, [1, 2]);
  f.state.file = { version: 'v5', encryption: 'off' };
  for (const listener of f.hold.listeners) listener();
  await Promise.resolve();
  assert.deepEqual(seen, [1, 2, 3]);
  f.state.file = { version: 'v6', encryption: 'off' };
  assert.equal(boundary.policyGeneration(), 4);
  boundary.close();
  await Promise.resolve();
  assert.equal(seen.length, 4);
  f.state.file = { version: 'v7', encryption: 'off' };
  assert.equal(boundary.policyGeneration(), 4);
});

test('switching back while the first switch is still being checked counts even when nobody reads in between', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  let told = 0;
  boundary.onBoundary(() => { told++; });
  const read = f.ports.desktopWrites.encryption;
  f.state.file = { version: 'v2', encryption: 'on' };
  f.ports.desktopWrites.encryption = () => {
    f.ports.desktopWrites.encryption = read;
    f.state.file = { version: 'v3', encryption: 'off' };
    return read();
  };
  f.committed.emit('v2');
  f.committed.emit('v3');
  assert.deepEqual([told, boundary.policyGeneration()], [1, 1]);
});

test('while the desktop may be writing unobserved, a write by this process proves nothing about the ones before it', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  let told = 0;
  boundary.onBoundary(() => { told++; });
  const own = (version: string, encryption = 'off') => {
    f.state.file = { version, encryption };
    for (const listener of f.state.link!.settings.listeners) listener('keepAwake');
  };
  own('v2');
  assert.deepEqual([told, boundary.policyGeneration()], [1, 1]);
  f.committed.emit('v2');
  own('v3');
  f.committed.emit(undefined);
  assert.deepEqual([told, boundary.policyGeneration()], [1, 1]);
  own('v4');
  assert.deepEqual([told, boundary.policyGeneration()], [2, 2]);
  f.committed.emit(undefined);
  f.state.file = { version: 'v5', encryption: 'off' };
  f.committed.emit(undefined);
  assert.deepEqual([told, boundary.policyGeneration()], [3, 3]);
  f.state.file = { version: 'v6', encryption: 'off' };
  f.committed.emit('v6');
  own('v7');
  assert.deepEqual([told, boundary.policyGeneration()], [3, 3]);
  own('v8', 'on');
  assert.deepEqual([told, boundary.policyGeneration()], [4, 4]);
});

test('a settings file written by the desktop counts unless exactly that version was read and the encryption settings stayed the same', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  const take = (() => { let last = 0; return () => { const moved = boundary.policyGeneration() - last; last += moved; return moved; }; })();
  let told = 0;
  boundary.onBoundary(() => { told++; });
  const write = (version: string, encryption: string) => { f.state.file = { version, encryption }; };
  write('v2', 'off');
  f.committed.emit('v2');
  assert.equal(take(), 0);
  write('v3', 'on');
  f.committed.emit('v3');
  assert.equal(take(), 1);
  write('v4', 'off');
  write('v5', 'on');
  f.committed.emit('v4');
  f.committed.emit('v5');
  assert.equal(take(), 1);
  write('v6', 'on');
  f.committed.emit(undefined);
  assert.equal(take(), 1);
  f.ports.desktopWrites.encryption = () => { throw new Error('unreadable'); };
  write('v7', 'on');
  f.committed.emit('v7');
  assert.equal(take(), 1);
  assert.equal(told, 4);
});

test('closing releases every source, tells the remaining subscribers once and refuses new ones', () => {
  const f = setup();
  const boundary = createShareBoundary(f.ports);
  assert.equal(f.size(), 7);
  const heard: string[] = [];
  boundary.onBoundary(() => { heard.push('boundary:' + boundary.online()); });
  boundary.onRelayChanged(() => { heard.push('relay:' + boundary.online()); });
  const late = [...f.session.listeners, ...f.login.listeners, ...f.replaced.listeners, ...f.state.link!.status.listeners, ...f.committed.listeners];
  boundary.close();
  boundary.close();
  f.state.facts = 'signed-out';
  for (const listener of late) (listener as (version?: string) => void)();
  assert.deepEqual([heard, f.size()], [['boundary:false', 'relay:false'], 0]);
  assert.throws(() => boundary.onBoundary(() => {}), /closed/);
  assert.throws(() => boundary.onRelayChanged(() => {}), /closed/);
});

test('a source that cannot be subscribed leaves nothing behind, and one that cannot be released does not keep the others', () => {
  const failed = setup();
  assert.throws(() => createShareBoundary({ ...failed.ports, onLinkReplaced: () => { throw new Error('missing source'); } }), /missing source/);
  assert.equal(failed.size(), 0);
  const unwatched = setup();
  unwatched.state.link!.link.settings.onDeviceLinkSettingChanged = () => { throw new Error('missing setting source'); };
  assert.throws(() => createShareBoundary(unwatched.ports), /missing setting source/);
  assert.equal(unwatched.size(), 0);

  const f = setup();
  const boundary = createShareBoundary({ ...f.ports, edges: [() => () => { throw new Error('stuck'); }, ...f.ports.edges] });
  boundary.close();
  assert.deepEqual([f.size(), f.state.warnings], [0, ['share boundary signal release failed']]);
});
