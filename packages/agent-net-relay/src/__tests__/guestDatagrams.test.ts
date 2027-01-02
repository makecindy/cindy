import { expect, it } from 'vitest';
import { createPrivateNetwork } from '../bootstrap.js';
import { createDelegation, generateIdentity, issueCertificate } from '../identity.js';
import { GuestDatagrams } from '../guestDatagrams.js';

function fixture() {
  const host = generateIdentity('host'), guest = generateIdentity('guest');
  const { root, bootstrap } = createPrivateNetwork('Guest scope', host);
  const base = createDelegation(host, bootstrap.ownerCertificate, { kind: 'provider-share', resourceId: 'share', guest,
    scope: { memberId: 'member', guestSubject: 'guest-subject', memberVersion: 1 } });
  const certificate = issueCertificate(root, { identity: generateIdentity('executor'), networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject, role: 'member' });
  const grant = { ...base, executors: [{ certificate, generation: 'lease', expiresAt: base.issuedAt + 10_000 }] };
  const devices = [{ certificate, name: 'Executor', online: true, remoteControlEnabled: true, capabilities: [] }];
  return { history: new GuestDatagrams(), grant, devices, start: base.issuedAt };
}

it('never grants late-packet tolerance to an executor absent from the authorized roster', () => {
  const { history, grant, start } = fixture();
  history.update(grant, [], start);
  expect(history.removed('executor', start)).toBe(false);
});

it('anchors the late window to the signed expiry even if there is no directory announcement', () => {
  const { history, grant, devices, start } = fixture();
  history.update(grant, devices, start);
  expect(history.removed('executor', start + 13_001)).toBe(false);
});

it('handles a denial before the directory update and clears it on renewed authorization', () => {
  const { history, grant, devices, start } = fixture();
  history.update(grant, devices, start);
  expect(history.removed('executor', start + 100)).toBe(true);
  expect(history.recentlyExpired('executor', start + 200)).toBe(true);
  history.update(grant, devices, start + 300);
  expect(history.recentlyExpired('executor', start + 400)).toBe(false);
});

it('does not extend the deadline on repeated removals or bursts', () => {
  const { history, grant, devices, start } = fixture();
  history.update(grant, devices, start);
  history.update(grant, [], start + 100);
  expect(history.recentlyExpired('executor', start + 500)).toBe(true);
  history.update(grant, [], start + 2_000);
  for (let i = 0; i < 128; i++) expect(history.recentlyExpired('executor', start + 2_100 + i)).toBe(true);
  expect(history.recentlyExpired('executor', start + 3_100)).toBe(false);
  expect(history.removed('executor', start + 3_100)).toBe(false);
});

it('keeps every recently removed roster member across consecutive full grant rotations', () => {
  const { history, grant, devices, start } = fixture();
  const rotate = (group: string, at: number) => {
    const ids = ['healthy', ...Array.from({ length: 31 }, (_, i) => group + i)];
    const executors = ids.map(deviceId => ({
      ...grant.executors[0], certificate: { ...grant.executors[0].certificate, deviceId },
    }));
    history.update({ ...grant, executors }, executors.map(({ certificate }) => ({ ...devices[0], certificate })), at);
  };
  rotate('a', start);
  rotate('b', start + 100);
  rotate('c', start + 200);
  for (let i = 0; i < 31; i++) {
    expect(history.recentlyExpired('a' + i, start + 201)).toBe(true);
    expect(history.recentlyExpired('b' + i, start + 201)).toBe(true);
  }
  expect(history.recentlyExpired('healthy', start + 201)).toBe(false);
  expect(history.removed('unknown', start + 201)).toBe(false);
  expect(history.removed('a0', start + 3_100)).toBe(false);
  expect(history.recentlyExpired('b0', start + 3_100)).toBe(true);
});
