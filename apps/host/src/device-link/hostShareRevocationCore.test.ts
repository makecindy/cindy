import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareHostPeer } from '@cindy/device-link';
import { DeviceLinkRevocationError } from '@cindy/maker-shared/device-link-revocation';
import { createHostShareRevocation } from './hostShareRevocationCore.ts';

const TARGET = ['share-peer', 'abc', 'owner-pc'] as const;

function setup() {
  const state = { disabled: [] as string[], control: 1, access: new Map<string, number>(), epochs: new Map<string, number>() };
  const revocation = createHostShareRevocation({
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

test('a disabled share is reported as closed and other targets stay unconfirmed', () => {
  const f = setup();
  f.state.disabled = ['share:abc'];
  const closed = f.revocation.capture(TARGET);
  assert.deepEqual([closed.state, closed.state === 'closed' && closed.closedBy], ['closed', ['share', 'abc']]);
  assert.throws(() => f.revocation.assertCurrent(closed), DeviceLinkRevocationError);
  assert.equal(f.revocation.capture(['device', 'owner-pc']).state, 'unknown');
});
