import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { AgentNetClient, openEncryptedMedia, uploadEncryptedMedia } from '@cindy/agent-net-relay/client';
import { createPrivateNetwork, generateIdentity, signature, startAgentNetRelay } from '@cindy/agent-net-relay';
import { AgentNetSharingClient } from '../sharingClient.js';

let fixture: Awaited<ReturnType<typeof privateShares>> | undefined;
beforeAll(async () => { fixture = await privateShares(); });
afterEach(() => { if (fixture) expect(fixture.noCard).not.toHaveBeenCalled(); });
afterAll(async () => { await fixture?.close(); });

it('creates, joins and revokes a private task using only the selected relay', async () => {
  const { host, guest, member, bootstrap, identity, relay, make, directory } = fixture!;
  const base = '/api/device-link/shared-tasks';
  const { sharedTaskId } = await host.request<{ sharedTaskId: string }>(base, { method: 'POST', body: { sessionId: 'session', title: 'Private task' } });
  const resource = base + '/' + sharedTaskId;
  const { invitation } = await host.request<{ invitation: string }>(resource + '/invites', { method: 'POST', body: {} });
  const { memberId } = await guest.request<{ memberId: string }>(base + '/join', { method: 'POST', body: { invitation, displayName: 'Guest' } });
  await expect(guest.request(resource, { method: 'GET' })).resolves.toBeTruthy();
  const transportId = 'guest:' + guest.options.signer.identity.signingKey;
  const transportIdentity = generateIdentity(transportId);
  const applicant = { identity: transportIdentity, sign: async (value: string) => signature(transportIdentity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') };
  const pending = await guest.request<{ id: string }>('/api/agent-net/sharing/transport', { method: 'POST', applicant,
    body: { kind: 'shared-task', resourceId: sharedTaskId, memberId, signingKey: transportIdentity.signingKey, transportKey: transportIdentity.transportKey } });
  const listing = await member.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
  const request = listing.delegationRequests.find(r => r.id === pending.id)!;
  const grant = await member.acceptDelegationRequest(request, () => undefined);
  const visiting = new AgentNetClient(relay.url, transportIdentity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, grant);
  const uplink = await visiting.connect();
  uplink.close();
  const plain = randomBytes(8192);
  const uploaded = await uploadEncryptedMedia(visiting, identity.deviceId, identity.transportKey, plain.length,
    async (offset, length) => plain.subarray(offset, offset + length));
  const opened = await openEncryptedMedia(member, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
  expect(Buffer.from(await opened.arrayBuffer())).toEqual(plain);
  const ciphertext = await readFile(path.join(directory, 'media', uploaded.id));
  expect(ciphertext.includes(plain)).toBe(false);
  await expect(make(false).request(resource, { method: 'GET' })).rejects.toThrow();
  await host.request(resource + '/members/' + memberId + '/remove', { method: 'POST', body: {} });
  await expect(guest.request(resource, { method: 'GET' })).rejects.toThrow();
  await expect(visiting.directory()).rejects.toThrow();
});

it('joins a private provider share directly and lets only its host revoke links using the selected relay', async () => {
  const { host, guest } = fixture!;
  const providers = '/api/device-link/provider-shares';
  const revokedLink = await host.request<{ invitation: string; shareId: string; linkId: string }>(providers + '/links', { method: 'POST',
    body: { providerId: 'local-provider', providerLabel: 'Provider', deviceName: 'Host', identityCard: 'private-device' } });
  await expect(guest.request(providers + '/links/' + revokedLink.linkId + '/revoke', { method: 'POST', body: {} })).rejects.toThrow();
  const revoked = await host.request<{ linkId: string; status: string }>(providers + '/links/' + revokedLink.linkId + '/revoke', { method: 'POST', body: {} });
  expect(revoked).toEqual({ linkId: revokedLink.linkId, status: 'withdrawn' });
  await expect(guest.request(providers + '/requests', { method: 'POST',
    body: { invitation: revokedLink.invitation, identityCard: 'private-device' } })).rejects.toThrow();

  const link = await host.request<{ invitation: string; shareId: string }>(providers + '/links', { method: 'POST',
    body: { providerId: 'local-provider', providerLabel: 'Provider', deviceName: 'Host', identityCard: 'private-device' } });
  const joined = await guest.request<{ requestId: string; status: string; shareId: string; memberId: string }>(providers + '/requests', { method: 'POST',
    body: { invitation: link.invitation, identityCard: 'private-device' } });
  expect(joined.status).toBe('approved');
  expect(joined.shareId).toBe(link.shareId);
  expect(joined.memberId).toBeTruthy();
  await expect(guest.request(providers + '/requests/' + joined.requestId + '/approve', { method: 'POST', body: {} })).rejects.toThrow();
  const approved = await host.request<{ shareId: string; memberId: string }>(providers + '/requests/' + joined.requestId + '/approve', { method: 'POST', body: {} });
  expect(approved).toEqual({ shareId: link.shareId, memberId: joined.memberId });
});

async function privateShares() {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-net-private-share-'));
  const { bootstrap, identity } = createPrivateNetwork('private sharing');
  let relay: Awaited<ReturnType<typeof startAgentNetRelay>> | undefined;
  const clients: AgentNetSharingClient[] = [];
  try {
    relay = await startAgentNetRelay({ dataDir: directory, bootstrap });
    const activeRelay = relay;
    const member = new AgentNetClient(relay.url, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
    const noCard = vi.fn(async (): Promise<never> => { throw new Error('Account service offline'); });
    const make = (owner: boolean) => {
      const signerIdentity = generateIdentity(owner ? identity.deviceId : 'external');
      const client = new AgentNetSharingClient({ base: activeRelay.url, networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
        privateSharing: true, signer: { identity: signerIdentity, sign: async value => signature(signerIdentity.signingPrivateKey, value),
          random: async () => randomBytes(18).toString('base64url') }, hash: bytes => createHash('sha256').update(bytes).digest(),
        assertCurrent() {}, getIdentityCard: noCard, memberAuthorization: owner ? (m, p, b) => member.header(m, p, b) : undefined,
        fetch: (url, options) => {
          expect(new URL(String(url)).origin).toBe(activeRelay.url);
          const authorization = new Headers(options?.headers).get('authorization')!;
          const proof = JSON.parse(Buffer.from(authorization.slice('AgentNetPrivate '.length), 'base64url').toString());
          expect(Object.keys(proof).sort()).toEqual(['networkId', 'proof', 'signingKey']);
          return fetch(url, options);
        } });
      clients.push(client);
      return client;
    };

    return { directory, bootstrap, identity, relay, member, noCard, make, host: make(true), guest: make(false),
      async close() {
        for (const client of clients) client.close();
        try { await activeRelay.close(); }
        finally { await rm(directory, { recursive: true, force: true }); }
      } };
  } catch (error) {
    try { await relay?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
    throw error;
  }
}
