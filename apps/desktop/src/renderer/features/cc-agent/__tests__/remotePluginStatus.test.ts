import { expect, it } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { canShowRemotePluginStatus } from '../remotePluginStatus';

it('checks the confirmed task and buddy chat origin against the live device directory', () => {
  const device = { deviceId: 'b', isSelf: false, online: true, remoteControlEnabled: true, controlEnabled: true };
  const session = { id: 'task', deviceLinkDeviceId: 'b' };
  const allowed = (peer = device, revoked = false) =>
    canShowRemotePluginStatus(peer.deviceId, 'task', { ...session, deviceLinkDeviceId: peer.deviceId }, undefined, revoked, [peer]);
  expect(allowed()).toBe(true);
  expect(allowed({ ...device, online: false })).toBe(false);
  expect(allowed({ ...device, controlEnabled: false })).toBe(false);
  expect(allowed({ ...device, remoteControlEnabled: false })).toBe(false);
  expect(allowed(device, true)).toBe(false);
  expect(allowed({ ...device, deviceId: sharedTaskHostPeer('task', 'b') })).toBe(false);
  expect(canShowRemotePluginStatus('b', 'task', session, 'b', false, [device])).toBe(true);
  expect(canShowRemotePluginStatus('b', 'topic', { id: 'topic' }, 'b', false, [device])).toBe(true);
  expect(canShowRemotePluginStatus('b', 'task', session, 'a', false, [device])).toBe(false);
  expect(canShowRemotePluginStatus('b', 'task', { ...session, remoteHostId: 'ssh' }, 'b', false, [device])).toBe(false);
  expect(canShowRemotePluginStatus('b', 'task', session, 'b', false, null)).toBe(false);
});
