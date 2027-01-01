import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { SignJWT, createLocalJWKSet } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_CONTROL_BYTES, PROVIDER_SHARE_MEMBERSHIPS_FEATURE, resetAgentNetClockOffsets, sharingAccountPayload } from '@cindy/agent-net-protocol';
import { generateIdentity, signature } from '@cindy/agent-net-relay';
import { createAgentNetSharingAuth } from '@cindy/agent-net-relay/sharing-auth';
import { createProviderShareMembershipReader, PROVIDER_SHARE_MEMBERSHIPS_PATH } from '../sharingMemberships.js';
import { AgentNetSharingError } from '../sharingClient.js';

afterEach(() => {
  vi.useRealTimers();
  resetAgentNetClockOffsets();
});

const base = 'https://agent-net.example.test';
const issuer = 'https://auth.example.test';
const membership = { shareId: 'share-1', networkId: 'account:host', rootPublicKey: 'Q'.repeat(43) };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

async function officialServer(features: string[] = [PROVIDER_SHARE_MEMBERSHIPS_FEATURE]) {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keys = createLocalJWKSet({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'unit-auth', alg: 'RS256' }] });
  const auth = createAgentNetSharingAuth({ issuer }, keys);
  const identity = generateIdentity('second-computer');
  const seen = new Set<string>();
  const accounts: string[] = [];
  const issueCard = vi.fn(async (nonce: string) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const card = await new SignJWT({ typ: 'identity-card', sub: 'unit-account', device: identity.deviceId, region: 'global', purpose: 'network-session', nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'unit-auth' }).setIssuer(issuer).setAudience('cindy-agent-net-sharing').setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + 300).sign(pair.privateKey);
    return { card, expiresAt: new Date((issuedAt + 300) * 1000).toISOString() };
  });
  let respond = (): Response => json(200, { memberships: [membership] });
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    expect(target.origin).toBe(base);
    expect(init?.redirect).toBe('error');
    if (target.pathname === '/api/agent-net/info') return json(200, { features });
    expect(target.pathname).toBe(PROVIDER_SHARE_MEMBERSHIPS_PATH);
    expect(init?.method).toBe('GET');
    const authorization = new Headers(init?.headers).get('authorization')!;
    const actor = await auth.authenticateAccount!({ method: 'GET', url: target.pathname, headers: { authorization } } as IncomingMessage, Buffer.alloc(0), {
      remember(_account, _device, nonce) { if (seen.has(nonce)) throw new Error('REQUEST_REPLAYED'); seen.add(nonce); } });
    accounts.push(actor.accountId);
    return respond();
  });
  const reader = createProviderShareMembershipReader({
    signer: { identity, sign: async value => signature(identity.signingPrivateKey, value), random: async () => randomBytes(18).toString('base64url') },
    hash: bytes => createHash('sha256').update(bytes).digest(), getIdentityCard: issueCard, assertCurrent() {}, fetch: fetcher as typeof fetch,
  });
  const calls = (pathname: string) => fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname === pathname).length;
  return { reader, identity, issueCard, accounts, calls, setResponse(next: () => Response) { respond = next; } };
}

it('lists the account memberships with an account-only identity the official server accepts, reusing the card and support check', async () => {
  const server = await officialServer();
  await expect(server.reader.read(base + '/')).resolves.toEqual([membership]);
  await expect(server.reader.read(base)).resolves.toEqual([membership]);
  expect(server.accounts).toEqual(['unit-account', 'unit-account']);
  expect(server.issueCard).toHaveBeenCalledTimes(1);
  expect(server.issueCard).toHaveBeenCalledWith(createHash('sha256')
    .update(sharingAccountPayload(server.identity.deviceId, server.identity.signingKey)).digest('hex'));
  expect(server.calls('/api/agent-net/info')).toBe(1);
});

it('skips servers that do not advertise account memberships without asking for an identity card', async () => {
  const server = await officialServer([]);
  await expect(server.reader.read(base)).resolves.toBeNull();
  await expect(server.reader.read(base)).resolves.toBeNull();
  expect(server.issueCard).not.toHaveBeenCalled();
  expect(server.calls(PROVIDER_SHARE_MEMBERSHIPS_PATH)).toBe(0);
  expect(server.calls('/api/agent-net/info')).toBe(1);
});

it('reports rate limits with their retry time, renews the card after a rejection and refuses malformed memberships', async () => {
  const server = await officialServer();
  server.setResponse(() => json(429, { error: { code: 'RATE_LIMITED' } }, { 'retry-after': '30' }));
  const limited = await server.reader.read(base).catch((error: unknown) => error);
  expect(limited).toBeInstanceOf(AgentNetSharingError);
  expect(limited).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
  expect((limited as AgentNetSharingError).retryAt).toBeGreaterThan(Date.now() + 20_000);
  server.setResponse(() => json(401, { error: { code: 'ACCOUNT_AUTH_INVALID' } }));
  await expect(server.reader.read(base)).rejects.toMatchObject({ status: 401, code: 'ACCOUNT_AUTH_INVALID' });
  server.setResponse(() => new Response('<html>busy</html>', { status: 503 }));
  await expect(server.reader.read(base)).rejects.toMatchObject({ status: 503, code: 'AGENT_NET_SHARING_FAILED' });
  server.setResponse(() => json(200, { memberships: [membership, membership] }));
  await expect(server.reader.read(base)).rejects.toThrow('INVALID_PROVIDER_SHARE_MEMBERSHIPS');
  expect(server.issueCard).toHaveBeenCalledTimes(2);
  server.setResponse(() => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('closed')); } }), { status: 403 }));
  await expect(server.reader.read(base)).rejects.toMatchObject({ status: 403, code: 'AGENT_NET_SHARING_FAILED' });
});

it('stops waiting for a slow identity card when the caller gives up, then reuses the card once it arrives', async () => {
  const server = await officialServer();
  const issued = server.issueCard.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  server.issueCard.mockImplementationOnce(async nonce => { await gate; return issued(nonce); });
  const controller = new AbortController();
  const slow = server.reader.read(base, controller.signal);
  await vi.waitFor(() => expect(server.issueCard).toHaveBeenCalledTimes(1));
  controller.abort();
  await expect(slow).rejects.toThrow('AGENT_NET_SHARING_ABORTED');
  expect(server.calls(PROVIDER_SHARE_MEMBERSHIPS_PATH)).toBe(0);
  release();
  await vi.waitFor(async () => expect(await server.reader.read(base)).toEqual([membership]));
  expect(server.issueCard).toHaveBeenCalledTimes(1);
});

it('stops reading an oversized chunked answer as soon as it passes the control limit', async () => {
  const server = await officialServer();
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  let sent = 0, cancelled = false;
  server.setResponse(() => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { sent += chunk.length; controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  }), { status: 200 }));
  await expect(server.reader.read(base)).rejects.toThrow('SHARING_RESPONSE_TOO_LARGE');
  expect(cancelled).toBe(true);
  expect(sent).toBeLessThanOrEqual(MAX_CONTROL_BYTES + 4 * chunk.length);
});

it('refuses insecure or credential-bearing servers before contacting them', async () => {
  const server = await officialServer();
  for (const unsafe of ['http://agent-net.example.test', 'https://user:pass@agent-net.example.test', 'https://agent-net.example.test/?x=1'])
    await expect(server.reader.read(unsafe)).rejects.toThrow('SECURE_AGENT_NET_URL_REQUIRED');
  expect(server.calls('/api/agent-net/info')).toBe(0);
});

it('calibrates clock offset from /api/agent-net/info and retries once on 401 without discarding the identity card', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T08:00:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const identity = generateIdentity('membership-skew');
  const issueCard = vi.fn(async () => {
    const iat = Math.floor(serverNow / 1000);
    const card = ['e30', Buffer.from(JSON.stringify({ iat, exp: iat + 300 })).toString('base64url'), 'sig'].join('.');
    return { card, expiresAt: new Date((iat + 300) * 1000).toISOString() };
  });

  const warmStatuses: number[] = [];
  const warmReader = createProviderShareMembershipReader({
    signer: { identity, sign: async value => signature(identity.signingPrivateKey, value), random: async () => randomBytes(18).toString('base64url') },
    hash: bytes => createHash('sha256').update(bytes).digest(),
    getIdentityCard: issueCard,
    assertCurrent() {},
    fetch: vi.fn(async (url, init) => {
      const target = new URL(String(url));
      const headers = { date: new Date(serverNow).toUTCString() };
      if (target.pathname === '/api/agent-net/info') return json(200, { features: [PROVIDER_SHARE_MEMBERSHIPS_FEATURE] }, headers);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const decoded = JSON.parse(Buffer.from(auth.slice('AgentNetAccount '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
      const valid = Math.abs(decoded.proof.at - serverNow) <= 90_000;
      warmStatuses.push(valid ? 200 : 401);
      return valid ? json(200, { memberships: [membership] }, headers) : json(401, { error: { code: 'ACCOUNT_AUTH_INVALID' } }, headers);
    }) as typeof fetch,
  });
  await expect(warmReader.read('https://membership-warm.example.test')).resolves.toEqual([membership]);
  expect(warmStatuses).toEqual([200]);

  const coldStatuses: number[] = [];
  const coldCard = vi.fn(issueCard);
  const coldReader = createProviderShareMembershipReader({
    signer: { identity, sign: async value => signature(identity.signingPrivateKey, value), random: async () => randomBytes(18).toString('base64url') },
    hash: bytes => createHash('sha256').update(bytes).digest(),
    getIdentityCard: coldCard,
    assertCurrent() {},
    fetch: vi.fn(async (url, init) => {
      const target = new URL(String(url));
      if (target.pathname === '/api/agent-net/info') return json(200, { features: [PROVIDER_SHARE_MEMBERSHIPS_FEATURE] });
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const decoded = JSON.parse(Buffer.from(auth.slice('AgentNetAccount '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
      const headers = { date: new Date(serverNow).toUTCString() };
      const valid = Math.abs(decoded.proof.at - serverNow) <= 90_000;
      coldStatuses.push(valid ? 200 : 401);
      return valid ? json(200, { memberships: [membership] }, headers) : json(401, { error: { code: 'ACCOUNT_AUTH_INVALID' } }, headers);
    }) as typeof fetch,
  });
  await expect(coldReader.read('https://membership-cold.example.test')).resolves.toEqual([membership]);
  expect(coldStatuses).toEqual([401, 200]);
  expect(coldCard).toHaveBeenCalledTimes(1);
});
