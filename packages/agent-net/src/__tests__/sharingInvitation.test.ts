import { afterEach, expect, it, vi } from 'vitest';
import { parseSharedTaskInvitation } from '@cindy/device-link';
import { encodeAgentNetSharingInvitation, decodeAgentNetSharingInvitation, buildAgentNetSharingInvitation,
  parseAgentNetSharingInvitation, type AgentNetSharingInvitation } from '../sharingInvitation.js';
import { toBase64Url, utf8 } from '../portableBytes.js';
import { syncAgentNetSharingOrigins } from '../sharingOrigins.js';
import { createPrivateNetwork, createDelegation, generateIdentity, issueCertificate, signature, verifyCertificate, verifySignature, verifyDelegation, verifyRequestProof } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { resetAgentNetClockOffsets, sharingOriginsPayload, sharingOriginsPolicyValid, type SharingOrigins } from '@cindy/agent-net-protocol';
import { AgentNetSharingClient } from '../sharingClient.js';
import { AgentNetSharingTransport, isAgentNetDelegationExpired, isAgentNetGuestAuthRejection } from '../sharingTransport.js';

afterEach(() => {
  vi.useRealTimers();
  resetAgentNetClockOffsets();
});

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
it.each([
  { path: '/api/device-link/provider-shares', status: 200 },
  { path: '/api/device-link/provider-shares', status: 401 },
  { path: '/api/device-link/provider-shares/received', status: 403 },
  { path: '/api/device-link/shared-tasks/task', status: 404 },
])('preserves the authority outcome for unreadable $status responses on $path', async ({ path, status }) => {
  const { identity, bootstrap } = createPrivateNetwork('Sharing list');
  const signer = { identity, sign: async (text: string) => signature(identity.signingPrivateKey, text),
    random: async () => toBase64Url(new Uint8Array(18).fill(9)) };
  for (const body of ['{', new ReadableStream({ start(controller) { controller.error(new Error('stream closed')); } })]) {
    const client = new AgentNetSharingClient({ base: 'https://relay.example.test', networkId: bootstrap.networkId,
      rootPublicKey: bootstrap.rootPublicKey, signer, assertCurrent() {}, hash: bytes => bytes, getIdentityCard: async () => issuedCard(),
      fetch: async () => new Response(body, { status }) });
    try {
      const read = client.request(path, { method: 'GET' });
      if (status === 401 || status === 403) await expect(read).rejects.toMatchObject({ status, code: 'AGENT_NET_SHARING_FAILED' });
      else if (status === 404 && typeof body !== 'string') await expect(read).rejects.toThrow('stream closed');
      else await expect(read).rejects.toThrow('INVALID_SHARING_RESPONSE');
    } finally { client.close(); }
  }
});

it.each([
  { status: 502, headers: {}, retryAfter: false },
  { status: 503, headers: { 'retry-after': '30' }, retryAfter: true },
  { status: 403, headers: { 'retry-after': '30' }, retryAfter: false },
])('keeps the response status of an unreadable $status answer', async ({ status, headers, retryAfter }) => {
  const { identity, bootstrap } = createPrivateNetwork('Unreadable answer');
  const signer = { identity, sign: async (text: string) => signature(identity.signingPrivateKey, text),
    random: async () => toBase64Url(new Uint8Array(18).fill(9)) };
  const broken = () => new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')); } });
  for (const body of ['<html></html>', broken()]) {
    const client = new AgentNetSharingClient({ base: 'https://relay.example.test', networkId: bootstrap.networkId,
      rootPublicKey: bootstrap.rootPublicKey, signer, assertCurrent() {}, hash: bytes => bytes, getIdentityCard: async () => issuedCard(),
      fetch: async () => new Response(body, { status, headers: headers as Record<string, string> }) });
    try {
      const error = await client.request('/api/agent-net/sharing/transport', { method: 'POST', body: {} }).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ message: typeof body === 'string' ? 'INVALID_SHARING_RESPONSE' : 'terminated', responseStatus: status });
      expect(error).not.toHaveProperty('status');
      expect(error).not.toHaveProperty('retryAt');
      expect((error as { responseRetryAt?: number }).responseRetryAt !== undefined).toBe(retryAfter);
    } finally { client.close(); }
  }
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

it('invalidates cached delegations selectively by grant identity and classifies guest auth and expiry rejections', async () => {
  const { identity: host, bootstrap } = createPrivateNetwork('Invalidate fixture'), guest = generateIdentity('guest');
  const scope = { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 };
  const first = createDelegation(host, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: 'task', guest, scope, lifetimeMs: 300_000 });
  const second = createDelegation(host, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: 'task', guest, scope, lifetimeMs: 360_000 });
  const third = createDelegation(host, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: 'task', guest, scope, lifetimeMs: 420_000 });
  const signer = { identity: guest, sign: async (text: string) => signature(guest.signingPrivateKey, text), random: async () => toBase64Url(new Uint8Array(18).fill(7)) };
  const issued = [first, second, third];
  let fetchCalls = 0;
  const client = new AgentNetSharingClient({
    base: 'https://relay.example.test', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
    signer, assertCurrent() {}, hash: bytes => bytes, getIdentityCard: async () => issuedCard(),
    fetch: async () => {
      const next = issued[Math.min(fetchCalls++, issued.length - 1)]!;
      return Response.json({ id: next.id, status: 'ready', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, delegation: next });
    },
  });
  const lease = new AgentNetSharingTransport({
    client, applicant: signer, assertCurrent() {}, verifyCertificate, verifyDelegation,
    scope: { kind: 'shared-task', resourceId: 'task', networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey,
      hostDeviceId: host.deviceId, memberId: scope.memberId, guestSubject: scope.guestSubject },
  });
  try {
    await expect(lease.acquire()).resolves.toEqual(first);
    expect(fetchCalls).toBe(1);
    lease.invalidate({ id: 'unrelated-grant', expiresAt: first.expiresAt });
    lease.invalidate({ id: first.id, expiresAt: first.expiresAt + 1 });
    await expect(lease.acquire()).resolves.toEqual(first);
    expect(fetchCalls).toBe(1);

    lease.invalidate({ id: first.id, expiresAt: first.expiresAt });
    await expect(lease.acquire()).resolves.toEqual(second);
    expect(fetchCalls).toBe(2);

    lease.invalidate();
    await expect(lease.acquire()).resolves.toEqual(third);
    expect(fetchCalls).toBe(3);

    for (const code of ['AGENT_NET_UPGRADE_401', 'AGENT_NET_UPGRADE_403', 'AGENT_NET_CLOSED_4401', 'AGENT_NET_CLOSED_4403', 'AGENT_NET_CLOSED_4410', 'GRANT_INVALID']) {
      expect(isAgentNetGuestAuthRejection(new Error(code))).toBe(true);
    }
    for (const code of ['AGENT_NET_UPGRADE_503', 'AGENT_NET_CLOSED_4408', 'AGENT_NET_DELEGATION_EXPIRED', 'NETWORK_DOWN']) {
      expect(isAgentNetGuestAuthRejection(new Error(code))).toBe(false);
    }
    expect(isAgentNetDelegationExpired(new Error('AGENT_NET_DELEGATION_EXPIRED'))).toBe(true);
    expect(isAgentNetDelegationExpired(new Error('AGENT_NET_CLOSED_4408'))).toBe(true);
    expect(isAgentNetDelegationExpired(new Error('AGENT_NET_UPGRADE_401'))).toBe(false);
  } finally {
    lease.close();
    client.close();
  }
});

it.each([60_000, 135_000] as const)('syncs sharing origins on cold start with at most one retry when local clock is %ims fast', async skewMs => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T03:00:00.000Z').getTime();
  vi.setSystemTime(serverNow);
  try {
    const { identity, bootstrap } = createPrivateNetwork('Origins skew');
    vi.setSystemTime(serverNow + skewMs);
    const origin = { server: 'https://friend.example.test', networkId: 'private:friend', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
    const relayUrl = `https://origins-skew-${skewMs}.example.test`;
    const stored: SharingOrigins[] = [];
    const postStatuses: number[] = [];
    const fetchStub: typeof globalThis.fetch = vi.fn(async (url, init) => {
      const target = new URL(String(url));
      const method = init?.method ?? 'GET';
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: unknown };
      const headers = { date: new Date(serverNow).toUTCString() };
      if (!verifyRequestProof(identity.signingKey, decoded.proof, method, target.pathname, bodyText, serverNow)) {
        if (method === 'POST') postStatuses.push(401);
        return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers });
      }
      if (method === 'POST') {
        const doc = JSON.parse(bodyText) as SharingOrigins;
        if (!sharingOriginsPolicyValid(doc, serverNow) || Math.abs(serverNow - doc.issuedAt) > 30_000
          || !verifyCertificate(bootstrap.rootPublicKey, doc.certificate, doc.issuedAt)
          || !verifySignature(doc.certificate.signingKey, sharingOriginsPayload(doc), doc.signature)) {
          postStatuses.push(400);
          return Response.json({ error: { code: 'INVALID_SHARING_ORIGINS' } }, { status: 400, headers });
        }
        stored.splice(0, stored.length, doc);
        postStatuses.push(200);
        return Response.json({ ok: true }, { headers });
      }
      return Response.json({ origins: stored }, { headers });
    });
    const client = new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub });
    const found = await syncAgentNetSharingOrigins({
      client,
      signer: { identity, sign: async text => signature(identity.signingPrivateKey, text), random: async () => '' },
      origins: [origin],
      assertCurrent() {},
      verifyCertificate,
      verifySignature,
    });
    expect(found).toEqual([origin]);
    expect(postStatuses).toEqual([skewMs > 90_000 ? 401 : 400, 200]);
  } finally {
    vi.useRealTimers();
  }
});

it('syncs AgentNetSharingClient proof clock offset on cold start when clock is 135s fast and reuses it across clients', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T04:00:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const { identity, bootstrap } = createPrivateNetwork('Sharing client skew');
  const signer = {
    identity,
    sign: async (text: string) => signature(identity.signingPrivateKey, text),
    random: async () => toBase64Url(new Uint8Array(18).fill(9)),
  };
  const relayUrl = 'https://sharing-client-skew.example.test';
  const statuses: number[] = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const decoded = JSON.parse(Buffer.from(auth.slice('AgentNetIdentity '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
    const headers = { date: new Date(serverNow).toUTCString() };
    if (Math.abs(decoded.proof.at - serverNow) > 90_000) {
      statuses.push(401);
      return Response.json({ error: { code: 'ACCOUNT_AUTH_INVALID' } }, { status: 401, headers });
    }
    statuses.push(200);
    return Response.json({ sharedTasks: [] }, { headers });
  });
  const makeClient = () => new AgentNetSharingClient({
    base: relayUrl,
    networkId: bootstrap.networkId,
    rootPublicKey: bootstrap.rootPublicKey,
    signer,
    assertCurrent() {},
    hash: bytes => bytes,
    getIdentityCard: async () => issuedCard(),
    fetch: fetchStub,
  });
  const first = makeClient();
  const second = makeClient();
  try {
    await expect(first.request('/api/device-link/shared-tasks', { method: 'GET' })).resolves.toEqual({ sharedTasks: [] });
    await expect(second.request('/api/device-link/shared-tasks', { method: 'GET' })).resolves.toEqual({ sharedTasks: [] });
    expect(statuses).toEqual([401, 200, 200]);
  } finally {
    first.close();
    second.close();
    vi.useRealTimers();
  }
});

it('clamps sharing origins issuedAt to [certificate.issuedAt, Date.now()] even if relay sends a future or ancient Date header', async () => {
  vi.useFakeTimers();
  const certTime = new Date('2026-12-23T04:00:00.000Z').getTime();
  vi.setSystemTime(certTime);
  const { identity, bootstrap } = createPrivateNetwork('Origins bounds');
  const localNow = certTime + 300_000;
  vi.setSystemTime(localNow);
  const origin = { server: 'https://friend.example.test', networkId: 'private:friend', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
  const postedIssuedAt: number[] = [];
  const makeFetch = (): typeof globalThis.fetch => vi.fn(async (_url, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'POST') {
      const doc = JSON.parse(String(init?.body ?? '{}')) as SharingOrigins;
      postedIssuedAt.push(doc.issuedAt);
      return Response.json({ ok: true });
    }
    return Response.json({ origins: [] });
  });
  const futureClient = new AgentNetClient('https://future-relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: makeFetch() });
  futureClient.syncClockOffsetFromDate(new Date(localNow + 365 * 24 * 60 * 60_000).toUTCString());
  await syncAgentNetSharingOrigins({
    client: futureClient,
    signer: { identity, sign: async text => signature(identity.signingPrivateKey, text), random: async () => '' },
    origins: [origin],
    assertCurrent() {},
    verifyCertificate,
    verifySignature,
  });
  expect(postedIssuedAt[0]).toBe(localNow);

  const pastClient = new AgentNetClient('https://past-relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: makeFetch() });
  pastClient.syncClockOffsetFromDate(new Date(certTime - 10 * 24 * 60 * 60_000).toUTCString());
  await syncAgentNetSharingOrigins({
    client: pastClient,
    signer: { identity, sign: async text => signature(identity.signingPrivateKey, text), random: async () => '' },
    origins: [origin],
    assertCurrent() {},
    verifyCertificate,
    verifySignature,
  });
  expect(postedIssuedAt[1]).toBe(certTime);
});

it('keeps sharing origins issuedAt monotonic across HTTP Date truncation and retries once on 409 STALE_SHARING_ORIGINS', async () => {
  vi.useFakeTimers();
  try {
    const certTime = new Date('2026-12-23T04:00:00.000Z').getTime();
    vi.setSystemTime(certTime);
    const { identity, bootstrap } = createPrivateNetwork('Origins monotonic');
    const origin = { server: 'https://friend.example.test', networkId: 'private:friend', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
    const signer = { identity, sign: async (text: string) => signature(identity.signingPrivateKey, text), random: async () => '' };

    const t0 = certTime + 300_100;
    const serverSkewMs = -60_000;
    vi.setSystemTime(t0);
    let storedIssuedAt = 0;
    const postedIssuedAt: number[] = [];
    const fetchImpl: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      const method = init?.method ?? 'GET';
      const serverNow = Date.now() + serverSkewMs;
      const dateHeader = new Date(Math.floor(serverNow / 1_000) * 1_000).toUTCString();
      if (method === 'POST') {
        const doc = JSON.parse(String(init?.body ?? '{}')) as SharingOrigins;
        postedIssuedAt.push(doc.issuedAt);
        if (storedIssuedAt > doc.issuedAt) {
          return Response.json({ error: { code: 'STALE_SHARING_ORIGINS', message: 'stale' } }, { status: 409, headers: { Date: dateHeader } });
        }
        storedIssuedAt = doc.issuedAt;
        return Response.json({ ok: true }, { headers: { Date: dateHeader } });
      }
      return Response.json({ origins: [] }, { headers: { Date: dateHeader } });
    });

    const client = new AgentNetClient('https://mono-relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchImpl });
    client.syncClockOffsetFromDate(new Date(Math.floor((t0 + serverSkewMs) / 1_000) * 1_000).toUTCString());

    vi.setSystemTime(t0 + 800);
    await syncAgentNetSharingOrigins({ client, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });

    vi.setSystemTime(t0 + 900);
    await syncAgentNetSharingOrigins({ client, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    expect(postedIssuedAt).toHaveLength(2);
    expect(postedIssuedAt[1]).toBeGreaterThanOrEqual(postedIssuedAt[0]!);

    const freshClient = new AgentNetClient('https://mono-relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchImpl });
    freshClient.syncClockOffsetFromDate(new Date(Math.floor((Date.now() + serverSkewMs) / 1_000) * 1_000).toUTCString());
    await syncAgentNetSharingOrigins({ client: freshClient, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    expect(postedIssuedAt).toHaveLength(3);
    expect(postedIssuedAt[2]).toBeGreaterThanOrEqual(storedIssuedAt);
    expect(postedIssuedAt[2]).toBeLessThanOrEqual(Date.now());

    storedIssuedAt += 500;
    const retryingClient = new AgentNetClient('https://mono-relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchImpl });
    retryingClient.syncClockOffsetFromDate(new Date(Math.floor((Date.now() + serverSkewMs) / 1_000) * 1_000).toUTCString());
    await syncAgentNetSharingOrigins({ client: retryingClient, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    expect(postedIssuedAt).toHaveLength(5);
    expect(postedIssuedAt[4]).toBeGreaterThanOrEqual(storedIssuedAt);

    const followUpClient = new AgentNetClient(' https://MONO-RELAY.example.test:443/ ', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchImpl });
    followUpClient.syncClockOffsetFromDate(new Date(Math.floor((Date.now() + serverSkewMs) / 1_000) * 1_000).toUTCString());
    await syncAgentNetSharingOrigins({ client: followUpClient, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    expect(postedIssuedAt).toHaveLength(6);
    expect(postedIssuedAt[5]).toBeGreaterThanOrEqual(storedIssuedAt);
  } finally {
    vi.useRealTimers();
  }
});

it('caps 409 STALE_SHARING_ORIGINS retry issuedAt at min(Date.now(), initial + 1000) after clock recalibration and preserves 409 when known floor exceeds the cap', async () => {
  vi.useFakeTimers();
  try {
    const start = new Date('2026-12-23T04:20:00.000Z').getTime();
    vi.setSystemTime(start);
    const { identity, bootstrap } = createPrivateNetwork('Stale cap fixture');
    const signer = {
      identity,
      sign: async (text: string) => signature(identity.signingPrivateKey, text),
      random: async () => toBase64Url(new Uint8Array(18).fill(9)),
    };
    const origin = {
      server: 'https://cap-relay.example.test',
      networkId: bootstrap.networkId,
      rootPublicKey: bootstrap.rootPublicKey,
      region: 'global' as const,
    };
    vi.setSystemTime(start + 2_000);

    const postedIssuedAt: number[] = [];
    let attempt = 0;
    const recalibratedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname.endsWith('/sharing-origins') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { issuedAt: number };
        postedIssuedAt.push(body.issuedAt);
        attempt += 1;
        if (attempt === 1) {
          vi.setSystemTime(start + 5_000);
          return Response.json(
            { error: { code: 'STALE_SHARING_ORIGINS' } },
            { status: 409, headers: { date: new Date(start + 4_000).toUTCString() } },
          );
        }
        return Response.json({ ok: true }, { headers: { date: new Date(start + 4_000).toUTCString() } });
      }
      return Response.json({ origins: [] });
    };

    const client = new AgentNetClient('https://cap-relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: recalibratedFetch });
    client.syncClockOffsetFromDate(new Date(start + 1_000).toUTCString());
    await syncAgentNetSharingOrigins({ client, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    expect(postedIssuedAt).toHaveLength(2);
    expect(postedIssuedAt[1]).toBeLessThanOrEqual(Math.min(Date.now(), postedIssuedAt[0]! + 1_000));
    expect(postedIssuedAt[1]).toBe(postedIssuedAt[0]! + 1_000);

    const concurrentPosts: number[] = [];
    let resolveBlocked!: (response: Response) => void;
    const blocked = new Promise<Response>(resolve => { resolveBlocked = resolve; });
    const racingFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname.endsWith('/sharing-origins') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { issuedAt: number };
        concurrentPosts.push(body.issuedAt);
        if (concurrentPosts.length === 1) return blocked;
        return Response.json({ ok: true });
      }
      return Response.json({ origins: [] });
    };
    const staleClient = new AgentNetClient('https://cap-floor.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: racingFetch });
    const newerClient = new AgentNetClient('https://cap-floor.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: racingFetch });
    vi.setSystemTime(start + 10_000);
    const firstSync = syncAgentNetSharingOrigins({ client: staleClient, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    await vi.waitFor(() => expect(concurrentPosts).toHaveLength(1));

    vi.setSystemTime(start + 15_000);
    await syncAgentNetSharingOrigins({ client: newerClient, signer, origins: [origin], assertCurrent() {}, verifyCertificate, verifySignature });
    expect(concurrentPosts).toHaveLength(2);

    resolveBlocked(Response.json(
      { error: { code: 'STALE_SHARING_ORIGINS' } },
      { status: 409, headers: { date: new Date(start + 15_000).toUTCString() } },
    ));
    await expect(firstSync).rejects.toMatchObject({ status: 409, code: 'STALE_SHARING_ORIGINS' });
    expect(concurrentPosts).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('starts AgentNetSharingClient 15s timeout only at first fetch dispatch and shares remaining monotonic budget on retry', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T04:30:00.000Z').getTime();
  vi.setSystemTime(serverNow);
  const { identity, bootstrap } = createPrivateNetwork('Sharing timeout');
  const signer = {
    identity,
    sign: async (text: string) => signature(identity.signingPrivateKey, text),
    random: async () => toBase64Url(new Uint8Array(18).fill(11)),
  };
  const abortableDelay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  const slowCardClient = new AgentNetSharingClient({
    base: 'https://sharing-slow-card.example.test',
    networkId: bootstrap.networkId,
    rootPublicKey: bootstrap.rootPublicKey,
    signer,
    assertCurrent() {},
    hash: bytes => bytes,
    getIdentityCard: async () => {
      await abortableDelay(11_000);
      return issuedCard();
    },
    fetch: vi.fn(async (_url, init) => {
      await abortableDelay(5_000, init?.signal ?? undefined);
      return Response.json({ sharedTasks: ['ok'] });
    }),
  });
  const slowCardPromise = slowCardClient.request('/api/device-link/shared-tasks', { method: 'GET' });
  await vi.advanceTimersByTimeAsync(11_000);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(slowCardPromise).resolves.toEqual({ sharedTasks: ['ok'] });
  slowCardClient.close();

  vi.setSystemTime(serverNow + 135_000);
  let attempt = 0;
  let retryAbortedAt = 0;
  let firstDispatchAt = 0;
  const retryClient = new AgentNetSharingClient({
    base: 'https://sharing-retry-budget.example.test',
    networkId: bootstrap.networkId,
    rootPublicKey: bootstrap.rootPublicKey,
    signer,
    assertCurrent() {},
    hash: bytes => bytes,
    getIdentityCard: async () => issuedCard(),
    fetch: vi.fn(async (_url, init) => {
      attempt++;
      if (attempt === 1) {
        firstDispatchAt = performance.now();
        await abortableDelay(10_000, init?.signal ?? undefined);
        vi.setSystemTime(Date.now() + 120_000);
        return Response.json(
          { error: { code: 'ACCOUNT_AUTH_INVALID' } },
          { status: 401, headers: { date: new Date(serverNow).toUTCString() } },
        );
      }
      try {
        await abortableDelay(10_000, init?.signal ?? undefined);
      } catch (error) {
        retryAbortedAt = performance.now();
        throw error;
      }
      return Response.json({ sharedTasks: [] });
    }),
  });
  const retryPromise = retryClient.request('/api/device-link/shared-tasks', { method: 'GET' });
  const caught = retryPromise.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await caught).toBeInstanceOf(Error);
  expect(attempt).toBe(2);
  expect(retryAbortedAt - firstDispatchAt).toBe(15_000);
  retryClient.close();
});
