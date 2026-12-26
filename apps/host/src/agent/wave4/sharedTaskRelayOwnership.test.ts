import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { ownsPrivateSharingRelay } from './sharedTaskSelectionCore.js';

const relayId = '11111111-2222-4333-8444-555555555555';
const codec = { decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString() };
const route = { networkId: 'private:' + relayId, rootPublicKey: 'root-a' };

function profileWith(secrets: unknown) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-ownership-')));
  const file = ownerScopedPath(profile, 'alice', 'device-link-relay', 'secrets', `${relayId}.enc`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (secrets !== undefined) fs.writeFileSync(file, Buffer.from(JSON.stringify(secrets)).toString('base64'));
  return profile;
}

test('a private relay is ours only when its stored identity matches the root, network and account', t => {
  const owned = { credential: 'c', seed: 's', agentNet: { rootPublicKey: 'root-a',
    certificate: { networkId: 'private:' + relayId, subject: 'alice' } } };
  const profile = profileWith(owned);
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  assert.equal(ownsPrivateSharingRelay(profile, 'alice', route, () => codec), true);
  assert.equal(ownsPrivateSharingRelay(profile, 'alice', { ...route, rootPublicKey: 'root-b' }, () => codec), false);
  assert.equal(ownsPrivateSharingRelay(profile, 'bob', route, () => codec), false);
  assert.equal(ownsPrivateSharingRelay(profile, 'alice', { ...route, networkId: 'account:alice' }, () => codec), false);
  assert.equal(ownsPrivateSharingRelay(profile, 'alice', { ...route, networkId: 'private:../secrets' }, () => codec), false);
  assert.equal(ownsPrivateSharingRelay(profile, 'alice', route, () => null), false);
  assert.equal(ownsPrivateSharingRelay(profile, 'alice', route, () => ({ decrypt: () => { throw new Error('locked'); } })), false);
});

test('a relay whose identity belongs to another account or is missing is not ours', t => {
  const foreign = profileWith({ credential: 'c', seed: 's', agentNet: { rootPublicKey: 'root-a',
    certificate: { networkId: 'private:' + relayId, subject: 'bob' } } });
  const missing = profileWith(undefined);
  t.after(() => { fs.rmSync(foreign, { recursive: true, force: true }); fs.rmSync(missing, { recursive: true, force: true }); });
  assert.equal(ownsPrivateSharingRelay(foreign, 'alice', route, () => codec), false);
  assert.equal(ownsPrivateSharingRelay(missing, 'alice', route, () => codec), false);
});
