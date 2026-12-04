/**
 * 生产入口：验签、配对与媒体加解密；结果是篡改/错钥拒绝，合法随机邀请码不被误拒。
 * 依据：V2 独立身份及端到端加密要求。旧 V1 / Rust 测试不覆盖控制面。
 * 最小输入：以 -/_ 开头的 32 字符邀请码（首次集成测试暴露）；被改动的一字节媒体。
 * tier：unit，无 socket、磁盘或计时等待。
 * 实测耗时：2026-11-07 unit workspace 约 0.9 秒。
 */
import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import WebSocket from 'ws';
import { SignJWT, createLocalJWKSet } from 'jose';
import type { IncomingMessage } from 'node:http';
import { sharingIdentityPayload } from '@cindy/agent-net-protocol';
import { createAgentNetSharingAuth } from '../sharingAuth.js';
import { generateIdentity, createRequestProof, createJoinRequest, verifyJoinRequest, approveJoin, issueCertificate, publicBytes, verifyCertificate, createDelegation, verifyDelegation } from '../identity.js';
import { encryptMedia, decryptMedia, AgentNetClient, AgentNetUplink, createTransportModeProof, verifyTransportModeProof } from '../client.js';

// Unit: unlike an account access token, a private-relay identity card can be
// used only with the named network/device signing key and a fresh request proof.
it('verifies scoped sharing identities without accepting access tokens, another root or changed request bytes', async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keys = createLocalJWKSet({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'unit-auth', alg: 'RS256' }] });
  const identity = generateIdentity('unit-device'), root = generateIdentity('unit-root').signingKey;
  const issuer = 'https://auth.example.test', networkId = 'private:unit-network';
  const nonce = createHash('sha256').update(sharingIdentityPayload(networkId, root, identity.deviceId, identity.signingKey)).digest('hex');
  const base = { typ: 'identity-card', sub: 'unit-account', device: identity.deviceId, region: 'global', purpose: 'network-session', nonce };
  const card = (audience = 'cindy-agent-net-sharing', overrides: object = {}, lifetime = 300) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    return new SignJWT({ ...base, ...overrides })
      .setProtectedHeader({ alg: 'RS256', kid: 'unit-auth' }).setIssuer(issuer).setAudience(audience).setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + lifetime).sign(pair.privateKey);
  };
  const auth = createAgentNetSharingAuth({ issuer }, keys);
  const path = '/api/agent-net/sharing/shared-tasks', bytes = Buffer.from('{}');
  const request = (card: string) => ({ method: 'POST', url: path, headers: { authorization: 'AgentNetIdentity ' + Buffer.from(JSON.stringify({
    networkId, deviceId: identity.deviceId, signingKey: identity.signingKey, card, proof: createRequestProof(identity, 'POST', path, bytes),
  })).toString('base64url') } }) as IncomingMessage;
  const context = { rootPublicKey: () => root, remember() {} };
  expect(await auth.authenticate(request(await card()), bytes, context)).toEqual({ accountId: 'unit-account', deviceId: identity.deviceId, networkId });
  await expect(auth.authenticate(request(await card()), Buffer.from('{"changed":true}'), context)).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  await expect(auth.authenticate(request(await card()), bytes, { ...context, rootPublicKey: () => identity.signingKey })).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  for (const invalid of [await card('cindy', { typ: 'access' }), await card('cindy-provider-share'),
    await card(undefined, { device: 'other-device' }), await card(undefined, {}, 301)])
    await expect(auth.authenticate(request(invalid), bytes, context)).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  await expect(auth.authenticate({ headers: { authorization: 'Bearer unit-token' } } as IncomingMessage, bytes, context))
    .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
});

// Unit: explicit card-only peer trust must preserve V1's realm-qualified guest
// IDs. Same raw membership IDs from two issuers must not become one member.
it('qualifies an allowed peer identity and display card while rejecting unknown issuers and a false region', async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 }), jwks = { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'peer-unit', alg: 'RS256' }] };
  const issuer = 'https://global.example.test', peer = 'https://cn.example.test';
  const auth = createAgentNetSharingAuth({ issuer, region: 'global', peers: [{ issuer: peer, region: 'cn' }],
    fetch: vi.fn(async () => Response.json(jwks)) as typeof fetch }, createLocalJWKSet(jwks));
  const device = generateIdentity('unit-phone'), networkId = 'private:cross-region', root = generateIdentity('unit-root').signingKey;
  const nonce = createHash('sha256').update(sharingIdentityPayload(networkId, root, device.deviceId, device.signingKey)).digest('hex');
  const card = (claims: object, audience: string, signer = peer) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    return new SignJWT({ typ: 'identity-card', sub: 'same-id', region: 'cn', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'peer-unit' }).setIssuer(signer).setAudience(audience).setIssuedAt(issuedAt).setExpirationTime(issuedAt + 300).sign(pair.privateKey);
  };
  const bytes = Buffer.from('{}'), path = '/api/agent-net/sharing/shared-tasks';
  const request = (card: string) => ({ method: 'POST', url: path, headers: { authorization: 'AgentNetIdentity ' + Buffer.from(JSON.stringify({ networkId,
    deviceId: device.deviceId, signingKey: device.signingKey, card, proof: createRequestProof(device, 'POST', path, bytes) })).toString('base64url') } }) as IncomingMessage;
  const claims = { purpose: 'network-session', nonce, device: device.deviceId }, context = { rootPublicKey: () => root, remember() {} };
  expect(await auth.authenticate(request(await card(claims, 'cindy-agent-net-sharing')), bytes, context)).toMatchObject({ accountId: 'x:cn:same-id' });
  for (const invalid of [await card({ ...claims, region: 'global' }, 'cindy-agent-net-sharing'), await card(claims, 'cindy-agent-net-sharing', 'https://unknown.example.test')])
    await expect(auth.authenticate(request(invalid), bytes, context)).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  const display = await card({ purpose: 'share-request', nonce: 'a'.repeat(64), name: 'Guest', avatar: null }, 'cindy-provider-share');
  await expect(auth.providers!.identityCards!.verify(display, { purpose: 'share-request', nonce: 'a'.repeat(64), subject: 'x:cn:same-id' })).resolves.toMatchObject({ region: 'cn' });
  await expect(auth.providers!.identityCards!.verify(display, { purpose: 'share-request', nonce: 'a'.repeat(64), subject: 'same-id' })).rejects.toMatchObject({ code: 'PROVIDER_SHARE_IDENTITY_INVALID' });
});

it('binds a signed transport choice to the certified device, recipient, request and freshness', () => {
  const identity = generateIdentity('owner'), stranger = generateIdentity('stranger');
  const root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, { networkId: 'net', subject: 'person', identity, role: 'owner' });
  const proof = createTransportModeProof(identity, 'receiver', 'request-1', false);
  expect(verifyTransportModeProof(certificate, 'receiver', 'request-1', proof)).toBe(true);
  for (const changed of [{ ...proof, enabled: true }, { ...proof, to: 'other' }, { ...proof, requestId: 'request-2' },
    { ...proof, unexpected: true }]) {
    expect(verifyTransportModeProof(certificate, 'receiver', 'request-1', changed)).toBe(false);
  }
  expect(verifyTransportModeProof({ ...certificate, signingKey: stranger.signingKey }, 'receiver', 'request-1', proof)).toBe(false);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(proof.at + 90_001);
  try { expect(verifyTransportModeProof(certificate, 'receiver', 'request-1', proof)).toBe(false); }
  finally { clock.mockRestore(); }
});
it('keeps private membership until explicit revocation while official certificates retain short validity', () => {
  const root = generateKeyPairSync('ed25519').privateKey, identity = generateIdentity();
  const certificate = issueCertificate(root, { networkId: 'private:unit-network', subject: 'person', identity, role: 'owner' });
  expect(certificate.expiresAt).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => issueCertificate(root, { networkId: 'account:unit-network', subject: 'person', identity, role: 'owner', lifetimeMs: 365 * 24 * 60 * 60 * 1000 })).toThrow('INVALID_CERTIFICATE_LIFETIME');
});

it.each(['-', '_', 'a'])('accepts a base64url join code beginning with %s while still verifying possession', (prefix) => {
  const identity = generateIdentity();
  const request = createJoinRequest(identity, 'net', prefix + 'a'.repeat(31), 'New device', 'owner-pairing-secret');
  expect(verifyJoinRequest(request)).toBe(true);
  expect(verifyJoinRequest({ ...request, transportKey: generateIdentity().transportKey })).toBe(false);
  const root = generateKeyPairSync('ed25519').privateKey;
  expect(() => approveJoin(root, request, 'wrong-secret', 'person')).toThrow('PAIRING_PROOF_INVALID');
});
it('binds certificate roles, transport keys, delegation expiry and the guest identity', () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  const owner = generateIdentity('owner'), guest = generateIdentity('guest');
  const certificate = issueCertificate(root, { networkId: 'net', subject: 'person', identity: owner, role: 'owner' });
  expect(verifyCertificate(publicBytes(root), certificate)).toBe(true);
  for (const modification of [{ role: 'member' }, { transportKey: guest.transportKey }, { privateKey: 'unexpected-field' }]) {
    expect(verifyCertificate(publicBytes(root), { ...certificate, ...modification })).toBe(false);
  }
  const delegation = createDelegation(owner, certificate, { kind: 'provider-share', resourceId: 'provider', guest, lifetimeMs: 60_000 });
  expect(verifyDelegation(publicBytes(root), delegation)).toBe(true);
  expect(verifyDelegation(publicBytes(root), delegation, delegation.expiresAt)).toBe(false);
  expect(() => new AgentNetClient('http://127.0.0.1:1', generateIdentity('guest'), certificate, publicBytes(root), delegation)).toThrow('IDENTITY_DELEGATION_MISMATCH');
});
it('encrypts media for the recipient only and detects tampering', () => {
  const recipient = generateIdentity(), stranger = generateIdentity();
  const plain = Buffer.from('private payload'), encrypted = encryptMedia(recipient.transportKey, plain);
  expect(decryptMedia(recipient.transportPrivateKey, encrypted)).toEqual(plain);
  expect(Buffer.from(encrypted).includes(plain)).toBe(false);
  expect(() => decryptMedia(stranger.transportPrivateKey, encrypted)).toThrow();
  encrypted[encrypted.length - 1] ^= 1;
  expect(() => decryptMedia(recipient.transportPrivateKey, encrypted)).toThrow();
});

// Unit: sh-prod 15h logs showed ~10k closeCode=1006 from client-initiated closes (74% at 29m00s guest renewals)
// because AgentNetUplink.close() called ws.terminate() directly instead of sending an RFC 6455 1000 Close frame.
// Entry: AgentNetUplink.open() + uplink.close(); fake WebSocket + fake timers, no network I/O.
it('sends a 1000 Close frame on OPEN uplink close, falls back to terminate on timeout, and terminates non-OPEN sockets directly', async () => {
  vi.useFakeTimers();
  try {
    const openUplink = async (initialState: number = WebSocket.OPEN) => {
      const ws = Object.assign(new EventEmitter(), {
        readyState: initialState,
        bufferedAmount: 0,
        close: vi.fn((code?: number, reason?: string) => {
          void code; void reason;
          ws.readyState = WebSocket.CLOSING;
        }),
        terminate: vi.fn(() => {
          ws.readyState = WebSocket.CLOSED;
          ws.emit('close', 1006);
        }),
        send: vi.fn(),
      });
      const pending = AgentNetUplink.open('wss://relay.example.test/api/agent-net/ws', 'AgentNet token', () => {}, () => ws as unknown as WebSocket);
      await Promise.resolve();
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'hello', protocolVersion: 2, deviceId: 'dev-1', devices: [], delegations: [] })), false);
      const uplink = await pending;
      return { uplink, ws };
    };

    // Case 1: OPEN -> sends close(1000, 'client_close'); repeated close() stays idempotent; normal close clears fallback.
    const clean = await openUplink(WebSocket.OPEN);
    clean.uplink.close();
    clean.uplink.close();
    expect(clean.ws.close).toHaveBeenCalledTimes(1);
    expect(clean.ws.close).toHaveBeenCalledWith(1000, 'client_close');
    expect(clean.ws.terminate).not.toHaveBeenCalled();
    clean.ws.readyState = WebSocket.CLOSED;
    clean.ws.emit('close', 1000, Buffer.from('client_close'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(clean.ws.terminate).not.toHaveBeenCalled();

    // Case 2: OPEN peer hangs without replying to Close frame -> fallback terminate() fires after timeout.
    const hung = await openUplink(WebSocket.OPEN);
    hung.uplink.close();
    expect(hung.ws.close).toHaveBeenCalledWith(1000, 'client_close');
    expect(hung.ws.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(hung.ws.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.ws.terminate).toHaveBeenCalledTimes(1);

    // Case 3: non-OPEN -> terminates immediately without calling close().
    const connecting = await openUplink(WebSocket.CONNECTING);
    connecting.uplink.close();
    expect(connecting.ws.close).not.toHaveBeenCalled();
    expect(connecting.ws.terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

// Unit: AgentNetClient.request() must preserve server-issued Retry-After deadlines on 429/503
// (for both JSON and plain-text responses) so callers such as /sharing-origins sync do not retry early.
// Entry: AgentNetClient.request(); minimal failing input: 429 response with Retry-After header; tier: unit.
it('preserves Retry-After deadlines on AgentNetClientError for JSON and plain-text 429 responses', async () => {
  vi.useFakeTimers();
  try {
    const baseNow = new Date('2026-12-03T01:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const root = generateIdentity('root');
    const device = generateIdentity('dev-1');
    const certificate = issueCertificate(root.signingPrivateKey, { networkId: 'account:u1', subject: 'u1', identity: device, role: 'owner' });
    const responses = [
      () => Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'Retry-After': '180' } }),
      () => new Response('Too many requests', {
        status: 429,
        headers: {
          'Retry-After': 'Thu, 03 Dec 2026 01:02:00 GMT',
          Date: 'Thu, 03 Dec 2026 01:00:00 GMT',
        },
      }),
    ];
    const client = new AgentNetClient('https://relay.example.test', device, certificate, root.signingKey, undefined, {
      fetch: vi.fn(async () => responses.shift()!()),
    });

    await expect(client.request('POST', '/sharing-origins', {})).rejects.toMatchObject({
      status: 429,
      code: 'TOO_MANY_REQUESTS',
      retryAt: baseNow + 180_000,
    });
    await expect(client.request('POST', '/sharing-origins', {})).rejects.toMatchObject({
      status: 429,
      code: 'AGENT_NET_REQUEST_FAILED',
      retryAt: baseNow + 120_000,
    });
  } finally {
    vi.useRealTimers();
  }
});

// Unit: bounded content-addressed verification caches in verifyCertificate/verifyDelegation must still
// reject expired, pre-issued (clock-rollback), wrong-root, or tampered copies immediately after a warm hit.
// Entry: verifyCertificate / verifyDelegation; minimal failing input: warm-cached delegation with mutated field or expired `now`; tier: unit.
it('immediately rejects expired, clock-rolled-back, wrong-root, or tampered delegations even after warm verification cache hits', async () => {
  const { delegationPayload } = await import('@cindy/agent-net-protocol');
  const { randomBytes } = await import('node:crypto');
  const { signature, verifySignature } = await import('../identity.js');
  const now = 1_770_000_000_000;
  const root = generateIdentity('root-cache');
  const otherRoot = generateIdentity('root-other');
  const host = generateIdentity('host-cache');
  const exec = generateIdentity('exec-cache');
  const guest = generateIdentity('guest-cache');
  // issuerCertificate expires BEFORE delegation.expiresAt so we verify issuer expiry is enforced independently.
  const hostCert = issueCertificate(root.signingPrivateKey, {
    networkId: 'account:u1', subject: 'u1', identity: host, role: 'owner', now: now + 5_000, lifetimeMs: 200_000,
  });
  const execCert = issueCertificate(root.signingPrivateKey, {
    networkId: 'account:u1', subject: 'u1', identity: exec, role: 'member', now, lifetimeMs: 600_000,
  });
  const base = createDelegation(host, hostCert, {
    kind: 'provider-share', resourceId: 'share-1', guest,
    scope: { memberId: 'member-1', guestSubject: 'guest-sub', memberVersion: 1 }, now, lifetimeMs: 300_000,
  });
  const unsignedWithExec = { ...base, executors: [{ generation: 'gen-1', certificate: execCert, expiresAt: now + 180_000 }] };
  const delegation = { ...unsignedWithExec, signature: signature(host.signingPrivateKey, delegationPayload(unsignedWithExec)) };

  // Warm the caches.
  expect(verifyCertificate(root.signingKey, hostCert, now + 5_000)).toBe(true);
  expect(verifyCertificate(root.signingKey, hostCert, now + 6_000)).toBe(true);
  expect(verifyDelegation(root.signingKey, delegation, now + 5_000)).toBe(true);
  expect(verifyDelegation(root.signingKey, delegation, now + 6_000)).toBe(true);

  // Expiry & clock-rollback must fail immediately despite warm cache (including issuerCertificate expiring earlier).
  expect(verifyCertificate(root.signingKey, hostCert, hostCert.expiresAt)).toBe(false);
  expect(verifyCertificate(root.signingKey, hostCert, hostCert.issuedAt - 30_001)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, hostCert.expiresAt)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, hostCert.issuedAt - 30_001)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, delegation.expiresAt)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, delegation.issuedAt - 30_001)).toBe(false);

  // Wrong root or any tampered field (including nested executor/issuer cert & executor expiresAt) must fail immediately.
  expect(verifyDelegation(otherRoot.signingKey, delegation, now + 5_000)).toBe(false);
  expect(verifyDelegation(root.signingKey, { ...delegation, resourceId: 'share-2' }, now + 5_000)).toBe(false);
  expect(verifyDelegation(root.signingKey, {
    ...delegation,
    scope: { ...delegation.scope!, memberId: 'member-evil' },
  }, now + 5_000)).toBe(false);
  expect(verifyDelegation(root.signingKey, {
    ...delegation,
    executors: [{ ...delegation.executors[0], generation: 'gen-2' }],
  }, now + 5_000)).toBe(false);
  expect(verifyDelegation(root.signingKey, {
    ...delegation,
    executors: [{ ...delegation.executors[0], expiresAt: now + 180_001 }],
  }, now + 5_000)).toBe(false);
  expect(verifyDelegation(root.signingKey, {
    ...delegation,
    executors: [{ ...delegation.executors[0], certificate: { ...execCert, signingKey: otherRoot.signingKey } }],
  }, now + 5_000)).toBe(false);
  expect(verifyDelegation(root.signingKey, {
    ...delegation,
    issuerCertificate: { ...hostCert, deviceId: 'host-other' },
  }, now + 5_000)).toBe(false);

  // Forged signatures with random valid-format public keys must never succeed or poison valid verification.
  const bogusSig = randomBytes(64).toString('base64url');
  for (let i = 0; i < 300; i++) {
    expect(verifySignature(randomBytes(32).toString('base64url'), 'forged-payload', bogusSig)).toBe(false);
  }

  // Original valid delegation remains valid (negative probes did not poison cache).
  expect(verifyDelegation(root.signingKey, delegation, now + 7_000)).toBe(true);
});
