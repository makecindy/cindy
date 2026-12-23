import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createHostProviderShareLinkedHost, linkedSharesFile, type HostProviderShareLinkedHostDeps } from './provider-share-linked-host.ts';

const root = generateIdentity('network'), self = generateIdentity('host-device'), guest = generateIdentity('guest');
const official = 'https://agent-net.example';
const codec = { encrypt: (plain: string) => Buffer.from(plain).toString('base64'), decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString() };

function setup(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'linked-host-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const state = { owner: 'owner-1' as string | null, scope: 'owner-1:1' as string | null };
  const requests: string[] = [];
  const member = {
    base: official, rootPublicKey: root.signingKey, delegation: undefined, identity: { deviceId: self.deviceId },
    certificate: { networkId: 'account:owner-1', deviceId: self.deviceId, signature: 'sig' }, header: () => 'member-auth',
  } as unknown as AgentNetClient;
  const deps: HostProviderShareLinkedHostDeps = {
    profile, owner: () => state.owner, scope: () => state.scope, codec: () => codec,
    network: {
      device: () => self.deviceId, realm: () => 'global', official: () => official, member: () => member,
      supportsLinked: () => true,
      fetch: (async (input: string | URL) => { requests.push(String(input)); return Response.json({}); }) as typeof fetch,
      identityCard: async () => { throw new Error('identity card is not part of this fixture'); },
    },
    authority: { capture: () => ({ check() {} }) },
    executors: { invalidate() {} },
  };
  return { profile, state, deps, requests };
}

test('the vault lives next to the desktop file for the same owner and is read back by a fresh assembly', async t => {
  const f = setup(t);
  const host = createHostProviderShareLinkedHost({ ...f.deps, network: { ...f.deps.network, supportsLinked: undefined } });
  assert.deepEqual(await host.link(providerShareGuestPeer('share-1', 'member-a', 'device-a'),
    { version: 1, signingKey: guest.signingKey, transportKey: guest.transportKey }), { unavailable: 'relay-unsupported' });
  const file = linkedSharesFile(f.profile, 'owner-1');
  assert.ok(file.startsWith(path.join(f.profile, 'owners') + path.sep));
  assert.ok(file.endsWith(path.join('device-link-relay', 'agent-net', 'linked-shares-v1.enc')));
  assert.equal(fs.existsSync(file), false);
  const route = { server: official, networkId: 'account:owner-1', rootPublicKey: root.signingKey, hostDeviceId: self.deviceId, region: 'global' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, codec.encrypt(JSON.stringify({ version: 1, seed: 'A'.repeat(43), joined: [], hosted: [
    { shareId: 'share-1', route, guests: [{ memberId: 'member-a', deviceId: 'device-a', signingKey: guest.signingKey, transportKey: guest.transportKey, at: 1 }] },
  ] })));
  const fresh = createHostProviderShareLinkedHost(f.deps);
  assert.equal(fresh.admission({ kind: 'provider-share', resourceId: 'share-1', networkId: 'account:owner-1', hostDeviceId: self.deviceId,
    scope: { memberId: 'member-a' }, guestDeviceId: 'device-a', guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey } as DelegationRequest), true);
  assert.deepEqual(f.requests, []);
});

test('a vault is opened only for the owner of the current scope, and a scope change in between refuses it', t => {
  const f = setup(t);
  const host = createHostProviderShareLinkedHost({ ...f.deps, scope: () => { const value = f.state.scope; f.state.scope = 'owner-1:2'; return value; } });
  assert.equal(host.hosted('share-1'), false);
  f.state.scope = 'owner-1:1';
  f.state.owner = null;
  const other = createHostProviderShareLinkedHost(f.deps);
  assert.equal(other.hosted('share-1'), false);
  assert.equal(fs.existsSync(path.join(f.profile, 'owners')), false);
});
