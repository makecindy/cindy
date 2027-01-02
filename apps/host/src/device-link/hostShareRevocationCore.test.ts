import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareHostPeer } from '@cindy/device-link';
import { DeviceLinkRevocationError } from '@cindy/maker-shared/device-link-revocation';
import { createHostShareRevocation, linkRevocation } from './hostShareRevocationCore.ts';

const TARGET = ['share-peer', 'abc', 'owner-pc'] as const;

function setup() {
  const state = { readable: true, disabled: [] as string[], control: 1, access: new Map<string, number>(), epochs: new Map<string, number>() };
  const revocation = createHostShareRevocation({
    settingsReadable: () => state.readable,
    readDisabledControlDeviceIds: () => state.disabled,
    remoteControlAccessGeneration: () => state.control,
    deviceAccessGeneration: (id: string) => state.access.get(id) ?? 0,
    readCloseEpoch: (peer: string) => state.epochs.get(peer) ?? 0,
  });
  return { state, revocation };
}

test('a Host that owns its settings confirms shared access and keeps it while nothing changes', () => {
  const f = setup();
  const captured = f.revocation.capture(TARGET);
  assert.equal(captured.state, 'current');
  assert.doesNotThrow(() => f.revocation.assertCurrent(captured));
});

test('turning off the share or its computer, or closing the connection, retires access already granted', () => {
  const changes: Array<[string, (f: ReturnType<typeof setup>) => void]> = [
    ['share turned off', f => { f.state.disabled = ['share:abc']; }],
    ['computer turned off', f => { f.state.disabled = ['owner-pc']; }],
    ['control changed', f => { f.state.control++; }],
    ['share access changed', f => { f.state.access.set('share:abc', 1); }],
    ['computer access changed', f => { f.state.access.set('owner-pc', 1); }],
    ['connection closed', f => { f.state.epochs.set(providerShareHostPeer('abc', 'owner-pc'), 1); }],
  ];
  for (const [name, change] of changes) {
    const f = setup();
    const captured = f.revocation.capture(TARGET);
    change(f);
    assert.throws(() => f.revocation.assertCurrent(captured), DeviceLinkRevocationError, name);
  }
});

test('a disabled share is reported as closed', () => {
  const f = setup();
  f.state.disabled = ['share:abc'];
  const closed = f.revocation.capture(TARGET);
  assert.deepEqual([closed.state, closed.state === 'closed' && closed.closedBy], ['closed', ['share', 'abc']]);
  assert.throws(() => f.revocation.assertCurrent(closed), DeviceLinkRevocationError);
});

test('another computer of this account is confirmed on its own, and turning it off retires access already granted', () => {
  const DEVICE = ['device', 'desk'] as const;
  const changes: Array<[string, (f: ReturnType<typeof setup>) => void]> = [
    ['computer turned off', f => { f.state.disabled = ['desk']; }],
    ['control changed', f => { f.state.control++; }],
    ['computer access changed', f => { f.state.access.set('desk', 1); }],
  ];
  for (const [name, change] of changes) {
    const f = setup();
    const captured = f.revocation.capture(DEVICE);
    f.state.disabled = ['share:abc', 'owner-pc'];
    assert.doesNotThrow(() => f.revocation.assertCurrent(captured), 'turning something else off changes nothing here');
    change(f);
    assert.throws(() => f.revocation.assertCurrent(captured), DeviceLinkRevocationError, name);
  }
  const f = setup();
  f.state.disabled = ['desk'];
  assert.deepEqual(f.revocation.capture(DEVICE), { state: 'closed', target: DEVICE, closedBy: DEVICE });
});

test('while the settings cannot be read nothing is confirmed, because they would look as if nothing were turned off', () => {
  for (const target of [TARGET, ['device', 'desk'] as const]) {
    const f = setup();
    const granted = f.revocation.capture(target);
    f.state.readable = false;
    assert.throws(() => f.revocation.assertCurrent(granted), DeviceLinkRevocationError, 'access granted earlier is not confirmed either');
    const captured = f.revocation.capture(target);
    assert.deepEqual(captured, { state: 'unknown', target, reason: 'settings-unavailable' });
    assert.throws(() => f.revocation.assertCurrent(captured), DeviceLinkRevocationError);
  }
});

test('a link answers with its one source, and the desktop record decides while the desktop saves the settings', () => {
  const { revocation } = setup();
  const committed = setup().revocation;
  assert.equal(linkRevocation({ settingsRevocation: null, shareRevocation: revocation }), revocation);
  assert.equal(linkRevocation({ settingsRevocation: committed }), committed);
  assert.equal(linkRevocation({ settingsRevocation: null }), null);
});
