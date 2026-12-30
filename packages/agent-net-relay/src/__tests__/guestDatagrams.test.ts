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
