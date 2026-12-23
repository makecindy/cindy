import { expect, it, vi } from 'vitest';
import { parseSharedTaskInvitation } from '@cindy/device-link';
import { encodeAgentNetSharingInvitation, decodeAgentNetSharingInvitation, buildAgentNetSharingInvitation,
  parseAgentNetSharingInvitation, type AgentNetSharingInvitation } from '../sharingInvitation.js';
import { toBase64Url, utf8 } from '../portableBytes.js';
import { syncAgentNetSharingOrigins } from '../sharingOrigins.js';
import { createPrivateNetwork, createDelegation, generateIdentity, issueCertificate, signature, verifyCertificate, verifySignature, verifyDelegation } from '@cindy/agent-net-relay';
import { sharingOriginsPayload, sharingOriginsPolicyValid } from '@cindy/agent-net-protocol';
import { AgentNetSharingClient } from '../sharingClient.js';
import { AgentNetSharingTransport, isAgentNetDelegationExpired, isAgentNetGuestAuthRejection } from '../sharingTransport.js';

const receipt: AgentNetSharingInvitation = { v: 2, kind: 'shared-task', invitation: 'A'.repeat(43), networkId: 'private:unit-network',
  rootPublicKey: toBase64Url(new Uint8Array(32).fill(17)), resourceId: 'unit-resource', hostDeviceId: 'unit-host', region: 'global' };
const unitCard = (iat: number, exp: number) => ['e30', toBase64Url(utf8(JSON.stringify({ iat, exp }))), 'unit-signature'].join('.');
const issuedCard = (skewMs = 0, lifetimeSec = 300) => {
  const iat = Math.floor((Date.now() + skewMs) / 1000);
  return { card: unitCard(iat, iat + lifetimeSec), expiresAt: new Date((iat + lifetimeSec) * 1000).toISOString() };
};
it('syncs only device-signed public origins from the pinned own-account network', async () => {
  const { identity, root, bootstrap } = createPrivateNetwork('Own network'), other = generateIdentity('other-device');
  const cert = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: other, role: 'member' });
  const origin = { server: 'https://friend.example.test', networkId: 'private:friend', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
  const plain = { v: 2 as const, networkId: bootstrap.networkId, certificate: cert, issuedAt: Date.now(), origins: [origin] };
  const doc = { ...plain, signature: signature(other.signingPrivateKey, sharingOriginsPayload(plain)) };
  const request = vi.fn(async (method: string, _resource: string, body?: any): Promise<any> => {
    if (method === 'POST') {
      expect(verifySignature(identity.signingKey, sharingOriginsPayload(body), body.signature)).toBe(true);
      expect(body.origins).toEqual([origin]); return { ok: true };
    }
    return { origins: [doc, { ...doc, origins: [{ ...origin, rootPublicKey: identity.signingKey }] }] };
  });
  const found = await syncAgentNetSharingOrigins({ client: { certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey, request },
    signer: { identity, sign: async text => signature(identity.signingPrivateKey, text), random: async () => '' },
    origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
  expect(found).toEqual([origin]); expect(request).toHaveBeenCalledTimes(2);
});
it('deduplicates published sharing origins deterministically while preserving first-seen order', async () => {
  const { identity, bootstrap } = createPrivateNetwork('Origin dedupe');
  const first = { server: 'https://alpha.example.test', networkId: 'private:alpha', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
  const second = { server: 'https://beta.example.test', networkId: 'private:beta', rootPublicKey: bootstrap.rootPublicKey, region: 'cn' as const };
  const reorderedFirst = { region: 'global' as const, rootPublicKey: bootstrap.rootPublicKey, networkId: 'private:alpha', server: 'https://alpha.example.test' };
  const invalid = { server: 'http://insecure.example.test', networkId: 'private:bad', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
  let posted: unknown;
  const request = vi.fn(async (method: string, _resource: string, body?: any): Promise<any> => {
    if (method === 'POST') { posted = body; return { ok: true }; }
    return { origins: [] };
  });
  await syncAgentNetSharingOrigins({
    client: { certificate: bootstrap.ownerCertificate, rootPublicKey: bootstrap.rootPublicKey, request },
    signer: { identity, sign: async text => signature(identity.signingPrivateKey, text), random: async () => '' },
    origins: [first, invalid, second, ...Array.from({ length: 130 }, (_, i) => (i % 2 === 0 ? reorderedFirst : { ...second }))],
    assertCurrent() {}, verifyCertificate, verifySignature,
  });
  expect(sharingOriginsPolicyValid(posted)).toBe(true);
  expect((posted as { origins: unknown[] }).origins).toEqual([first, second]);
});
it('waits for a fresh host signature instead of accepting the expiring lease again', async () => {
  vi.useFakeTimers();
  const { identity: host, bootstrap } = createPrivateNetwork('Lease fixture'), guest = generateIdentity('guest');
  const scope = { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 };
  const old = createDelegation(host, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: 'task', guest, scope, lifetimeMs: 50_000 });
  const fresh = createDelegation(host, bootstrap.ownerCertificate, { id: old.id, kind: old.kind, resourceId: old.resourceId, guest, scope });
  const signer = { identity: guest, sign: async (text: string) => signature(guest.signingPrivateKey, text), random: async () => toBase64Url(new Uint8Array(18).fill(5)) };
  let calls = 0;
  const client = new AgentNetSharingClient({ base: 'https://relay.example.test', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
    signer, assertCurrent() {}, hash: bytes => bytes, getIdentityCard: async () => issuedCard(),
    fetch: async () => Response.json({ id: old.id, status: 'ready', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate, delegation: ++calls === 1 ? old : fresh }) });
  const lease = new AgentNetSharingTransport({ client, applicant: signer, assertCurrent() {}, verifyCertificate, verifyDelegation,
    scope: { kind: old.kind, resourceId: old.resourceId, networkId: old.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: host.deviceId, memberId: scope.memberId, guestSubject: scope.guestSubject } });
  try { const pending = lease.acquire(); await vi.advanceTimersByTimeAsync(251); expect(await pending).toEqual(fresh); expect(calls).toBe(2); }
  finally { lease.close(); client.close(); vi.useRealTimers(); }
});
it.each([
  { limitedStep: 'post', retryAfter: '90', stop: true, serverWaitMs: 90_000 },
  { limitedStep: 'status', retryAfter: new Date(90_000).toUTCString(), serverWaitMs: 90_000 },
  { limitedStep: 'post', retryAfter: '601', serverWaitMs: 601_000, localWaitMs: 600_000 },
  { limitedStep: 'post', retryAfter: '90', serverWaitMs: 90_000, localWaitMs: 90_000, rollbackMs: 3_600_000 },
  { limitedStep: 'post', retryAfter: 'invalid' },
  { limitedStep: 'post', retryAfter: undefined },
])('handles a 429 from $limitedStep with Retry-After $retryAfter (rollback: $rollbackMs)', async ({
  limitedStep, retryAfter, stop, serverWaitMs, localWaitMs, rollbackMs,
}) => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const { identity: host, bootstrap } = createPrivateNetwork('Rate limited lease');
  const guest = generateIdentity('guest');
  const membership = { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 };
  const scope = { kind: 'shared-task', resourceId: 'task', networkId: bootstrap.networkId,
    rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: host.deviceId, ...membership } as const;
  const delegation = createDelegation(host, bootstrap.ownerCertificate, { ...scope, guest, scope: membership });
  const signer = { identity: guest, sign: async (value: string) => signature(guest.signingPrivateKey, value),
    random: async () => toBase64Url(new Uint8Array(18).fill(5)) };
  const old = createDelegation(host, bootstrap.ownerCertificate, { ...scope, guest, scope: membership, lifetimeMs: 61_000 });
  const reply = { id: delegation.id, networkId: scope.networkId, rootPublicKey: scope.rootPublicKey,
    certificate: bootstrap.ownerCertificate };
  const renew = limitedStep === 'status';
  const now = Date.now();
  const initialPollDelay = renew ? 250 : 0;
  const deadline = now + (renew ? 1000 : 0) + initialPollDelay + (serverWaitMs ?? 90_000);
  const headers = new Headers();
  if (retryAfter !== undefined) headers.set('Retry-After', retryAfter);
  if (renew) headers.set('Date', new Date(0).toUTCString());
  let current = true;
  const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (String(init?.body).includes('"resourceId":"independent"')) {
      return Response.json({ error: { code: 'PERMISSION_DENIED' } }, { status: 403 });
    }
    if (renew && Date.now() === now) {
      return Response.json({ ...reply, id: old.id, status: 'ready', delegation: old });
    }
    if (Date.now() >= deadline) {
      return Response.json({ ...reply, status: 'ready', delegation });
    }
    if (limitedStep === 'status' && !String(url).endsWith('/status')) {
      return Response.json({ ...reply, status: 'pending' });
    }
    return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers });
  });
  const client = new AgentNetSharingClient({ base: 'https://relay.example.test', networkId: scope.networkId,
    rootPublicKey: scope.rootPublicKey, signer, assertCurrent() {}, hash: bytes => bytes, fetch,
    getIdentityCard: async () => issuedCard() });
  const options = { client, applicant: signer, scope, verifyCertificate, verifyDelegation,
    assertCurrent() { if (!current) throw new Error('AGENT_NET_OWNER_CHANGED'); } };
  const lease = new AgentNetSharingTransport(options);
  const initialCalls = renew ? 3 : 1;
  try {
    if (renew) {
      await expect(lease.acquire()).resolves.toEqual(old);
      await vi.advanceTimersByTimeAsync(1000);
    }
    const first = expect(lease.acquire()).rejects.toMatchObject({
      status: 429, retryAt: serverWaitMs === undefined ? undefined : deadline,
    });
    await vi.advanceTimersByTimeAsync(initialPollDelay);
    await first;
    if (serverWaitMs === undefined) {
      await expect(lease.acquire()).rejects.toMatchObject({ status: 429, retryAt: undefined });
      expect(fetch).toHaveBeenCalledTimes(initialCalls + 1);
      return;
    }
    if (rollbackMs !== undefined) vi.setSystemTime(Date.now() - rollbackMs);
    await vi.advanceTimersByTimeAsync((localWaitMs ?? serverWaitMs) - 1);
    const blocked = lease.acquire().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(initialCalls);
    await expect(blocked).resolves.toMatchObject({ status: 429, retryAt: deadline });
    const independent = new AgentNetSharingTransport({ ...options, scope: { ...scope, resourceId: 'independent' } });
    await expect(independent.acquire()).rejects.toMatchObject({ status: 403, code: 'PERMISSION_DENIED' });
    independent.close();
    current = false;
    expect(() => lease.acquire()).toThrow('AGENT_NET_OWNER_CHANGED');
    current = true;
    if (stop) {
      lease.close();
      await vi.advanceTimersByTimeAsync(1);
      expect(() => lease.acquire()).toThrow('AGENT_NET_SHARING_CLOSED');
      expect(fetch).toHaveBeenCalledTimes(initialCalls + 1);
      return;
    }
    await vi.advanceTimersByTimeAsync(1);
    if (localWaitMs !== undefined) {
      const retryAt = Date.now() + serverWaitMs;
      await expect(lease.acquire()).rejects.toMatchObject({ status: 429, retryAt });
      expect(fetch).toHaveBeenCalledTimes(initialCalls + 2);
      await expect(lease.acquire()).rejects.toMatchObject({ status: 429, retryAt });
      expect(fetch).toHaveBeenCalledTimes(initialCalls + 2);
      return;
    }
    await expect(lease.acquire()).resolves.toEqual(delegation);
    await expect(lease.acquire()).resolves.toEqual(delegation);
    expect(fetch).toHaveBeenCalledTimes(initialCalls + 2);
    lease.close();
    expect(() => lease.acquire()).toThrow('AGENT_NET_SHARING_CLOSED');
  } finally {
    lease.close(); client.close(); vi.useRealTimers();
  }
});

it('uses the card lifetime, not this clock, to accept, reuse and refresh identity cards', async () => {
  vi.useFakeTimers();
  const { identity, bootstrap } = createPrivateNetwork('Card fixture');
  const signer = { identity, sign: async (text: string) => signature(identity.signingPrivateKey, text), random: async () => toBase64Url(new Uint8Array(18).fill(5)) };
  const make = (card: () => { card: string; expiresAt: string }) => {
    const sent: string[] = [], cards = vi.fn(async () => card());
    const api = new AgentNetSharingClient({ base: 'https://relay.example.test', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
      signer, assertCurrent() {}, hash: bytes => bytes, getIdentityCard: cards,
      fetch: async (_url, init) => {
        const header = new Headers(init?.headers).get('authorization')!;
        sent.push(JSON.parse(Buffer.from(header.slice('AgentNetIdentity '.length), 'base64url').toString()).card);
        return Response.json({ ok: true });
      } });
    return { api, sent, cards, list: () => api.request('/api/device-link/shared-tasks', { method: 'GET' }) };
  };
  const skewed = make(() => issuedCard(15_000));
  try {
    await skewed.list(); await skewed.list();
    expect(skewed.cards).toHaveBeenCalledTimes(1); expect(skewed.sent).toHaveLength(2);
    expect(skewed.sent[1]).toBe(skewed.sent[0]);
    vi.advanceTimersByTime(269_000); await skewed.list(); expect(skewed.cards).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000); await skewed.list(); expect(skewed.cards).toHaveBeenCalledTimes(2);
    for (const card of [() => issuedCard(0, 301), () => ({ card: 'opaque-token', expiresAt: new Date(Date.now() + 300_000).toISOString() })]) {
      const rejected = make(card);
      await expect(rejected.list()).rejects.toThrow('INVALID_AGENT_NET_IDENTITY_CARD'); expect(rejected.sent).toEqual([]);
      rejected.api.close();
    }
  } finally { skewed.api.close(); vi.useRealTimers(); }
});
it.each(['shared-task', 'provider-share'] as const)('round-trips a %s web invitation and existing Cindy native handoff with the same pinned scope', kind => {
  const value = { ...receipt, kind }, server = 'https://relay.example.test';
  const link = buildAgentNetSharingInvitation(value, server, 'cindycn');
  expect(parseAgentNetSharingInvitation('Join here: ' + link, kind)).toEqual({ server, receipt: value });
  const native = 'cindycn://' + kind + '/join?invitation=' + encodeURIComponent(encodeAgentNetSharingInvitation(value))
    + '&server=' + encodeURIComponent(server);
  expect(parseAgentNetSharingInvitation(native, kind)).toEqual({ server, receipt: value });
  const url = new URL(link);
  expect(url.search).toBe(''); expect(url.pathname).not.toContain(receipt.invitation);
  expect(decodeAgentNetSharingInvitation(url.hash.slice(1).split('?')[0])).toEqual(value);
  expect(parseSharedTaskInvitation(server + '/shared-task/join#' + receipt.invitation, 'https://another.example.test'))
    .toEqual({ ok: false, reason: 'different-server' });
});
it('rejects altered receipt shape, mismatched kind and insecure or ambiguous handoffs', () => {
  const link = buildAgentNetSharingInvitation(receipt, 'https://relay.example.test');
  const raw = (value: object) => 'an2.' + toBase64Url(utf8(JSON.stringify(value)));
  for (const value of [{ ...receipt, v: 4 }, { ...receipt, v: 3, networkId: 'account:user' }, { ...receipt, kind: 'full-device' }, { ...receipt, rootPublicKey: 'bad' },
    { ...receipt, unexpected: 'field' }]) expect(decodeAgentNetSharingInvitation(raw(value))).toBeNull();
  for (const value of [link + ' ' + link, link.replace('https://', 'http://'), link.replace('relay.', 'user:pass@relay.'),
    link.replace('/shared-task/', '/provider-share/'), link + '&unexpected=1']) expect(parseAgentNetSharingInvitation(value)).toBeNull();
  expect(parseAgentNetSharingInvitation(link, 'provider-share')).toBeNull();
  expect(() => buildAgentNetSharingInvitation(receipt, 'http://192.168.10.2')).toThrow('SECURE_SHARING_INVITATION_REQUIRED');
});
it('invalidates cached delegations only when matching the rejected grant and classifies guest auth vs expiry errors', async () => {
  const { identity: host, bootstrap } = createPrivateNetwork('Invalidate fixture'), guest = generateIdentity('guest');
  const scope = { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 };
  const first = createDelegation(host, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: 'task', guest, scope });
  const second = createDelegation(host, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: 'task', guest, scope });
  const signer = { identity: guest, sign: async (text: string) => signature(guest.signingPrivateKey, text), random: async () => toBase64Url(new Uint8Array(18).fill(5)) };
  let calls = 0;
  const client = new AgentNetSharingClient({ base: 'https://relay.example.test', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
    signer, assertCurrent() {}, hash: bytes => bytes, getIdentityCard: async () => issuedCard(),
    fetch: async () => {
      const delegation = ++calls === 1 ? first : second;
      return Response.json({ id: delegation.id, status: 'ready', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, delegation });
    } });
  const lease = new AgentNetSharingTransport({ client, applicant: signer, assertCurrent() {}, verifyCertificate, verifyDelegation,
    scope: { kind: first.kind, resourceId: first.resourceId, networkId: first.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: host.deviceId, memberId: scope.memberId, guestSubject: scope.guestSubject } });
  try {
    expect(await lease.acquire()).toEqual(first);
    expect(await lease.acquire()).toEqual(first);
    expect(calls).toBe(1);

    expect(lease.invalidate({ id: 'other-id' })).toBe(false);
    expect(lease.invalidate({ id: first.id, signature: 'wrong-sig' })).toBe(false);
    expect(lease.invalidate({ id: first.id, expiresAt: first.expiresAt + 1 })).toBe(false);
    expect(await lease.acquire()).toEqual(first);
    expect(calls).toBe(1);

    expect(lease.invalidate({ id: first.id, expiresAt: first.expiresAt })).toBe(true);
    expect(lease.invalidate({ id: first.id, expiresAt: first.expiresAt })).toBe(false);
    expect(await lease.acquire()).toEqual(second);
    expect(calls).toBe(2);

    expect(lease.invalidate()).toBe(true);
    expect(await lease.acquire()).toEqual(second);
    expect(calls).toBe(3);

    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_UPGRADE_401'))).toBe(true);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_UPGRADE_403'))).toBe(true);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_CLOSED_4401'))).toBe(true);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_CLOSED_4403'))).toBe(true);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_CLOSED_4410'))).toBe(true);
    expect(isAgentNetGuestAuthRejection(Object.assign(new Error('x'), { code: 'GRANT_INVALID' }))).toBe(true);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_DELEGATION_EXPIRED'))).toBe(false);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_CLOSED_4408'))).toBe(false);
    expect(isAgentNetGuestAuthRejection(new Error('AGENT_NET_UPGRADE_503'))).toBe(false);

    expect(isAgentNetDelegationExpired(new Error('AGENT_NET_DELEGATION_EXPIRED'))).toBe(true);
    expect(isAgentNetDelegationExpired(new Error('AGENT_NET_CLOSED_4408'))).toBe(true);
    expect(isAgentNetDelegationExpired(new Error('AGENT_NET_UPGRADE_401'))).toBe(false);
  } finally { lease.close(); client.close(); }
});
