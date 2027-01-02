import { expect, it } from 'vitest';
import { emptySharingState, type SharingStorage } from '@cindy/device-link-sharing/repositories';
import { authorizedDeviceShare, deviceShareService } from '../deviceShares.js';

function fixture() {
  const state = emptySharingState();
  const storage: SharingStorage = { read: () => structuredClone(state), transaction: work => work(state) };
  let now = 0;
  const client = (accountId: string, deviceId: string, networkId = 'net') =>
    deviceShareService(storage, { accountId, deviceId, networkId }, () => now);
  return { client, state, owner: client('host', 'desktop'), guest: client('alice', 'laptop'), expire: () => { now = 86_400_000; } };
}

it('discloses an invitation only at creation and only lets a guest consume an unexpired token on the correct network', async () => {
  const { client, state, owner, guest, expire } = fixture();
  const { invitation, shareId } = await owner.create('Build machine');
  expect(JSON.stringify(state)).not.toContain(invitation);
  expect(owner.list(false).shares).toEqual([{ deviceName: 'Build machine', hostDeviceId: 'desktop', shareId, expiresAt: 86_400_000 }]);
  expect(client('host', 'another').list(false).shares).toEqual([]);
  await expect(client('alice', 'laptop', 'another').join(invitation)).rejects.toThrow();
  await expect(client('host', 'another').revoke(shareId)).rejects.toThrow();
  expire();
  await expect(guest.join(invitation)).rejects.toThrow();
  expect(owner.list(false).shares).toEqual([]);
  await owner.create('New invite');
  expect(state.bindings.some(b => b.resourceId === shareId)).toBe(false);
});

it('checks the exact member and device grant, preserving other accounts on revoke', async () => {
  const { client, state, owner, guest } = fixture();
  const other = client('bob', 'laptop');
  const joined = await guest.join((await owner.create('Build')).invitation);
  const second = await other.join((await owner.create('Build')).invitation);
  expect(guest.list(true).shares).toEqual([joined]);
  expect(other.list(true).shares).toEqual([second]);
  if (!('memberId' in joined) || !joined.memberId) throw new Error('Expected an active member');
  const scope = { memberId: joined.memberId, memberVersion: 1, guestSubject: 'alice' };
  const grant = { networkId: 'net', hostDeviceId: 'desktop', guestDeviceId: 'laptop', resourceId: joined.shareId, scope };
  expect(authorizedDeviceShare(state, grant)).toBe(true);
  for (const change of [{ networkId: 'other' }, { hostDeviceId: 'other' }, { guestDeviceId: 'phone' },
    { scope: { ...scope, memberVersion: 2 } }, { scope: { ...scope, guestSubject: 'bob' } }, { resourceId: second.shareId }]) {
    expect(authorizedDeviceShare(state, { ...grant, ...change })).toBe(false);
  }
  await expect(other.connect(joined.shareId, joined.memberId)).rejects.toThrow();
  await client('alice', 'phone').connect(joined.shareId, joined.memberId);
  expect(authorizedDeviceShare(state, { ...grant, guestDeviceId: 'phone' })).toBe(true);
  await owner.revoke(joined.shareId);
  expect(authorizedDeviceShare(state, grant)).toBe(false);
  expect(authorizedDeviceShare(state, { ...grant, guestDeviceId: 'phone' })).toBe(false);
  expect(other.list(true).shares).toEqual([second]);
});
