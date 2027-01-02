import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import WebSocket from 'ws';
import { SignJWT, createLocalJWKSet } from 'jose';
import type { IncomingMessage } from 'node:http';
import { sharingAccountPayload, sharingIdentityPayload } from '@cindy/agent-net-protocol';
import { AppError } from '@cindy/device-link-sharing/errors';
import { createAgentNetSharingAuth } from '../sharingAuth.js';
import { generateIdentity, createRequestProof, createJoinRequest, verifyJoinRequest, approveJoin, issueCertificate, publicBytes, verifyCertificate, createDelegation, verifyDelegation } from '../identity.js';
import { encryptMedia, decryptMedia, AgentNetClient, AgentNetUplink, createDelegationApprover, createTransportModeProof, verifyTransportModeProof } from '../client.js';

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

it('verifies account-only sharing identities that cannot stand in for a network session, another request or a replay', async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keys = createLocalJWKSet({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'unit-auth', alg: 'RS256' }] });
  const identity = generateIdentity('second-computer'), root = generateIdentity('unit-root').signingKey;
  const issuer = 'https://auth.example.test', networkId = 'private:unit-network';
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const accountNonce = digest(sharingAccountPayload(identity.deviceId, identity.signingKey));
  const networkNonce = digest(sharingIdentityPayload(networkId, root, identity.deviceId, identity.signingKey));
  const card = (nonce: string, overrides: object = {}) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    return new SignJWT({ typ: 'identity-card', sub: 'unit-account', device: identity.deviceId, region: 'global', purpose: 'network-session', nonce, ...overrides })
      .setProtectedHeader({ alg: 'RS256', kid: 'unit-auth' }).setIssuer(issuer).setAudience('cindy-agent-net-sharing').setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + 300).sign(pair.privateKey);
  };
  const auth = createAgentNetSharingAuth({ issuer }, keys);
  const memberships = '/api/agent-net/sharing/provider-shares/memberships', received = '/api/agent-net/sharing/provider-shares/received';
  const empty = Buffer.alloc(0);
  const header = (scheme: string, signed: string, path = memberships) => scheme + ' ' + Buffer.from(JSON.stringify({
    networkId, deviceId: identity.deviceId, signingKey: identity.signingKey, card: signed, proof: createRequestProof(identity, 'GET', path, empty),
  })).toString('base64url');
  const request = (authorization: string, url = memberships) => ({ method: 'GET', url, headers: { authorization } }) as IncomingMessage;
  const seen = new Set<string>();
  const context = { rootPublicKey: () => root, remember(_account: string, _device: string, nonce: string) {
    if (seen.has(nonce)) throw new AppError('REQUEST_REPLAYED', 401, 'Replayed'); seen.add(nonce);
  } };

  expect(await auth.authenticateAccount!(request(header('AgentNetAccount', await card(accountNonce))), empty, context))
    .toEqual({ accountId: 'unit-account', deviceId: identity.deviceId });
  expect(await auth.authenticate(request(header('AgentNetIdentity', await card(networkNonce), received), received), empty, context))
    .toEqual({ accountId: 'unit-account', deviceId: identity.deviceId, networkId });
  await expect(auth.authenticateAccount!(request(header('AgentNetAccount', await card(networkNonce))), empty, context))
    .rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  await expect(auth.authenticate(request(header('AgentNetIdentity', await card(accountNonce), received), received), empty, context))
    .rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  await expect(auth.authenticateAccount!(request(header('AgentNetIdentity', await card(accountNonce))), empty, context))
    .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  await expect(auth.authenticate(request(header('AgentNetAccount', await card(networkNonce), received), received), empty, context))
    .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  await expect(auth.authenticateAccount!(request(header('AgentNetAccount', await card(accountNonce)), received), empty, context))
    .rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  for (const invalid of [await card(accountNonce, { device: 'other-device' }), await card(accountNonce, { purpose: 'share-request' }),
    await card(accountNonce, { typ: 'access' })])
    await expect(auth.authenticateAccount!(request(header('AgentNetAccount', invalid)), empty, context)).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_INVALID' });
  const captured = header('AgentNetAccount', await card(accountNonce));
  await auth.authenticateAccount!(request(captured), empty, context);
  await expect(auth.authenticateAccount!(request(captured), empty, context)).rejects.toMatchObject({ code: 'REQUEST_REPLAYED' });
});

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
  const accountPath = '/api/agent-net/sharing/provider-shares/memberships', accountCard = await card({ purpose: 'network-session', device: device.deviceId,
    nonce: createHash('sha256').update(sharingAccountPayload(device.deviceId, device.signingKey)).digest('hex') }, 'cindy-agent-net-sharing');
  const account = { method: 'GET', url: accountPath, headers: { authorization: 'AgentNetAccount ' + Buffer.from(JSON.stringify({ deviceId: device.deviceId,
    signingKey: device.signingKey, card: accountCard, proof: createRequestProof(device, 'GET', accountPath, Buffer.alloc(0)) })).toString('base64url') } } as IncomingMessage;
  expect(await auth.authenticateAccount!(account, Buffer.alloc(0), context)).toEqual({ accountId: 'x:cn:same-id', deviceId: device.deviceId });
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
  expect(() => createDelegation(owner, certificate, { kind: 'device-share', resourceId: 'host', guest })).toThrow('INVALID_DELEGATION_SCOPE');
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

    const hung = await openUplink(WebSocket.OPEN);
    hung.uplink.close();
    expect(hung.ws.close).toHaveBeenCalledWith(1000, 'client_close');
    expect(hung.ws.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(hung.ws.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.ws.terminate).toHaveBeenCalledTimes(1);

    const connecting = await openUplink(WebSocket.CONNECTING);
    connecting.uplink.close();
    expect(connecting.ws.close).not.toHaveBeenCalled();
    expect(connecting.ws.terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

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

  expect(verifyCertificate(root.signingKey, hostCert, now + 5_000)).toBe(true);
  expect(verifyCertificate(root.signingKey, hostCert, now + 6_000)).toBe(true);
  expect(verifyDelegation(root.signingKey, delegation, now + 5_000)).toBe(true);
  expect(verifyDelegation(root.signingKey, delegation, now + 6_000)).toBe(true);

  expect(verifyCertificate(root.signingKey, hostCert, hostCert.expiresAt)).toBe(false);
  expect(verifyCertificate(root.signingKey, hostCert, hostCert.issuedAt - 30_001)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, hostCert.expiresAt)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, hostCert.issuedAt - 30_001)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, delegation.expiresAt)).toBe(false);
  expect(verifyDelegation(root.signingKey, delegation, delegation.issuedAt - 30_001)).toBe(false);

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

  const bogusSig = randomBytes(64).toString('base64url');
  for (let i = 0; i < 300; i++) {
    expect(verifySignature(randomBytes(32).toString('base64url'), 'forged-payload', bogusSig)).toBe(false);
  }

  expect(verifyDelegation(root.signingKey, delegation, now + 7_000)).toBe(true);
});

it('converges createDelegationApprover across idempotent re-updates, clock-skewed renewals, 403/409/authorization rejections, and memberVersion bumps', async () => {
  vi.useFakeTimers();
  try {
    const baseNow = new Date('2026-12-20T00:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const root = generateIdentity('approver-root');
    const host = generateIdentity('approver-host');
    const guest = generateIdentity('approver-guest');
    const hostCert = issueCertificate(root.signingPrivateKey, {
      networkId: 'account:u1', subject: 'u1', identity: host, role: 'owner', now: baseNow, lifetimeMs: 7_200_000,
    });
    const makeReq = (id: string, overrides: Partial<{ expiresAt: number; memberVersion: number }> = {}) => ({
      id,
      kind: 'shared-task' as const,
      networkId: 'account:u1',
      hostDeviceId: host.deviceId,
      resourceId: 'task-' + id,
      guestDeviceId: guest.deviceId,
      guestSigningKey: guest.signingKey,
      guestTransportKey: guest.transportKey,
      scope: { memberId: 'member-' + id, guestSubject: 'guest-sub', memberVersion: overrides.memberVersion ?? 1 },
      requestedAt: Date.now(),
      expiresAt: overrides.expiresAt ?? Date.now() + 30 * 60_000,
    });

    const postAttempts: string[] = [];
    const getAttempts: string[] = [];
    let mode: 'ok' | '403' | '409-once' = 'ok';
    let conflictCount = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url), method = init?.method ?? 'GET';
      if (method === 'GET' && u.includes('/api/agent-net/grants/')) {
        getAttempts.push(u);
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      if (method === 'POST' && u.endsWith('/api/agent-net/grants')) {
        const body = JSON.parse(String(init?.body)) as { delegation: { id: string } };
        postAttempts.push(body.delegation.id);
        if (mode === '403') return Response.json({ error: { code: 'GRANT_INVALID' } }, { status: 403 });
        if (mode === '409-once' && conflictCount++ === 0) {
          return Response.json({ error: { code: 'GRANT_CHANGED' } }, { status: 409 });
        }
        return Response.json({ delegation: body.delegation, guestRelayId: 'guest:' + body.delegation.id }, { status: 201 });
      }
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    });
    const client = new AgentNetClient('https://relay.example.test', host, hostCert, root.signingKey, undefined, { fetch: fetchMock as typeof fetch });
    let allowAuth = true;
    const errors: Array<{ code: string; id: string; phase: string }> = [];
    const issued: Array<{ id: string; expiresAt: number }> = [];
    const approver = createDelegationApprover(
      client,
      () => undefined,
      async () => allowAuth,
      (code, req, _err, phase) => { errors.push({ code, id: req.id, phase }); },
      (req, del) => { issued.push({ id: req.id, expiresAt: del.expiresAt }); },
    );

    const reqSteady = '00000000-0000-4000-8000-000000000001';
    const req403 = '00000000-0000-4000-8000-000000000002';
    const reqDenied = '00000000-0000-4000-8000-000000000003';
    const req409 = '00000000-0000-4000-8000-000000000004';
    const r1 = makeReq(reqSteady, { expiresAt: baseNow + 20 * 60_000 });
    approver.update([r1]);
    await vi.advanceTimersByTimeAsync(10);
    expect(postAttempts).toEqual([reqSteady]);
    expect(getAttempts).toHaveLength(1);

    approver.update([{ ...r1, requestedAt: Date.now() + 500 }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(postAttempts).toEqual([reqSteady]);

    const renewed = makeReq(reqSteady, { expiresAt: Date.now() + 25 * 60_000 });
    approver.update([renewed]);
    await vi.advanceTimersByTimeAsync(1_950);
    expect(postAttempts).toEqual([reqSteady]);
    await vi.advanceTimersByTimeAsync(100);
    expect(postAttempts).toEqual([reqSteady, reqSteady]);

    const bumped = makeReq(reqSteady, { expiresAt: Date.now() + 25 * 60_000, memberVersion: 2 });
    approver.update([bumped]);
    await vi.advanceTimersByTimeAsync(10);
    expect(postAttempts).toEqual([reqSteady, reqSteady, reqSteady]);

    mode = '403';
    postAttempts.length = 0;
    errors.length = 0;
    const r403 = makeReq(req403);
    approver.update([r403]);
    await vi.advanceTimersByTimeAsync(10);
    expect(postAttempts).toEqual([req403]);
    expect(errors).toEqual([{ code: 'GRANT_INVALID', id: req403, phase: 'issue' }]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(postAttempts).toEqual([req403]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(postAttempts).toEqual([req403, req403]);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(postAttempts).toEqual([req403, req403]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(postAttempts).toEqual([req403, req403, req403]);

    mode = 'ok';
    allowAuth = false;
    postAttempts.length = 0;
    errors.length = 0;
    const rDenied = makeReq(reqDenied);
    approver.update([rDenied]);
    await vi.advanceTimersByTimeAsync(10);
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(errors).toEqual([{ code: 'SHARING_AUTHORIZATION_DENIED', id: reqDenied, phase: 'authorize' }]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(errors).toHaveLength(2);

    allowAuth = true;
    mode = '409-once';
    postAttempts.length = 0;
    errors.length = 0;
    const r409 = makeReq(req409);
    approver.update([r409]);
    await vi.advanceTimersByTimeAsync(10);
    expect(postAttempts).toEqual([req409]);
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(postAttempts).toEqual([req409, req409]);
    expect(errors).toEqual([]);

    mode = 'ok';
    postAttempts.length = 0;
    const reqNear = '00000000-0000-4000-8000-000000000005';
    const rNear = makeReq(reqNear, { expiresAt: Date.now() + 45_000 });
    approver.update([rNear]);
    await vi.advanceTimersByTimeAsync(10);
    expect(postAttempts).toEqual([reqNear]);
    await vi.advanceTimersByTimeAsync(20_000);
    approver.update([rNear]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(postAttempts).toEqual([reqNear]);

    const shortCert = issueCertificate(root.signingPrivateKey, {
      networkId: 'account:u1', subject: 'u1', identity: host, role: 'owner', now: Date.now(), lifetimeMs: 10 * 60_000,
    });
    const shortPosts: string[] = [];
    const shortClient = new AgentNetClient('https://relay.example.test', host, shortCert, root.signingKey, undefined, {
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const u = String(url), method = init?.method ?? 'GET';
        if (method === 'GET' && u.includes('/api/agent-net/grants/')) {
          return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
        }
        if (method === 'POST' && u.endsWith('/api/agent-net/grants')) {
          const body = JSON.parse(String(init?.body)) as { delegation: { id: string } };
          shortPosts.push(body.delegation.id);
          return Response.json({ delegation: body.delegation, guestRelayId: 'guest:' + body.delegation.id }, { status: 201 });
        }
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }) as typeof fetch,
    });
    const shortApprover = createDelegationApprover(shortClient, () => undefined, async () => true);
    const reqCapped = '00000000-0000-4000-8000-000000000006';
    const rCapped = makeReq(reqCapped, { expiresAt: Date.now() + 30 * 60_000 });
    shortApprover.update([rCapped]);
    await vi.advanceTimersByTimeAsync(10);
    expect(shortPosts).toEqual([reqCapped]);
    await vi.advanceTimersByTimeAsync(30_000);
    shortApprover.update([rCapped]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(shortPosts).toEqual([reqCapped]);

    shortApprover.close();
    approver.close();
  } finally {
    vi.useRealTimers();
  }
});

it('dispatches createDelegationApprover failure retries and min-reissue timers when only setTimeout is faked or wall clock rolls back', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const root = generateIdentity('clock-root');
    const host = generateIdentity('clock-host');
    const guest = generateIdentity('clock-guest');
    const now = Date.now();
    const hostCert = issueCertificate(root.signingPrivateKey, {
      networkId: 'account:u1', subject: 'u1', identity: host, role: 'owner', now, lifetimeMs: 7_200_000,
    });
    const makeReq = (id: string, expiresAt = Date.now() + 20 * 60_000) => ({
      id,
      kind: 'shared-task' as const,
      networkId: 'account:u1',
      hostDeviceId: host.deviceId,
      resourceId: 'task-' + id,
      guestDeviceId: guest.deviceId,
      guestSigningKey: guest.signingKey,
      guestTransportKey: guest.transportKey,
      scope: { memberId: 'member-' + id, guestSubject: 'guest-sub', memberVersion: 1 },
      requestedAt: Date.now(),
      expiresAt,
    });
    const posts: string[] = [];
    const client = new AgentNetClient('https://relay.example.test', host, hostCert, root.signingKey, undefined, {
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const u = String(url), method = init?.method ?? 'GET';
        if (method === 'GET' && u.includes('/api/agent-net/grants/')) {
          return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
        }
        if (method === 'POST' && u.endsWith('/api/agent-net/grants')) {
          const body = JSON.parse(String(init?.body)) as { delegation: { id: string } };
          posts.push(body.delegation.id);
          return Response.json({ delegation: body.delegation, guestRelayId: 'guest:' + body.delegation.id }, { status: 201 });
        }
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }) as typeof fetch,
    });

    const authCalls: string[] = [];
    const deferred = () => {
      let resolve!: (value: boolean) => void;
      const promise = new Promise<boolean>((res) => { resolve = res; });
      return { promise, resolve };
    };
    const blockers = new Map<string, ReturnType<typeof deferred>>();
    let allowDeniedId = false;
    const reqDenied = '00000000-0000-4000-8000-000000000011';
    const reqRenew = '00000000-0000-4000-8000-000000000012';
    const reqBlockA = '00000000-0000-4000-8000-000000000013';
    const reqBlockB = '00000000-0000-4000-8000-000000000014';
    const errors: string[] = [];
    const approver = createDelegationApprover(
      client,
      () => undefined,
      async (req) => {
        authCalls.push(req.id);
        const blocker = blockers.get(req.id);
        if (blocker) return blocker.promise;
        if (req.id === reqDenied) return allowDeniedId;
        return true;
      },
      (code) => { errors.push(code); },
    );

    const deniedReq = makeReq(reqDenied);
    approver.update([deniedReq]);
    await vi.advanceTimersByTimeAsync(10);
    expect(authCalls).toEqual([reqDenied]);
    expect(errors).toEqual([]);

    approver.update([deniedReq]);
    await vi.advanceTimersByTimeAsync(500);
    expect(authCalls).toEqual([reqDenied]);

    await vi.advanceTimersByTimeAsync(500);
    expect(authCalls).toEqual([reqDenied, reqDenied]);
    expect(errors).toEqual(['SHARING_AUTHORIZATION_DENIED']);

    approver.update([deniedReq]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(authCalls).toEqual([reqDenied, reqDenied]);

    const gateA = deferred();
    const gateB = deferred();
    blockers.set(reqBlockA, gateA);
    blockers.set(reqBlockB, gateB);
    const blockAReq = makeReq(reqBlockA);
    const blockBReq = makeReq(reqBlockB);
    approver.update([blockAReq, blockBReq, deniedReq]);
    await vi.advanceTimersByTimeAsync(10);
    expect(authCalls).toEqual([reqDenied, reqDenied, reqBlockA, reqBlockB]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(authCalls).toEqual([reqDenied, reqDenied, reqBlockA, reqBlockB]);

    approver.update([blockAReq, blockBReq, deniedReq]);
    allowDeniedId = true;
    gateA.resolve(false);
    gateB.resolve(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(authCalls.filter(id => id === reqDenied)).toHaveLength(3);
    expect(posts).toEqual([reqDenied]);

    const renewFirst = makeReq(reqRenew, Date.now() + 15 * 60_000);
    approver.update([renewFirst]);
    await vi.advanceTimersByTimeAsync(10);
    expect(posts).toEqual([reqDenied, reqRenew]);

    const renewSecond = makeReq(reqRenew, Date.now() + 25 * 60_000);
    approver.update([renewSecond]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts).toEqual([reqDenied, reqRenew]);
    approver.update([renewSecond]);
    await vi.advanceTimersByTimeAsync(900);
    expect(posts).toEqual([reqDenied, reqRenew]);
    await vi.advanceTimersByTimeAsync(150);
    expect(posts).toEqual([reqDenied, reqRenew, reqRenew]);

    const realNow = Date.now();
    const rolledBack = vi.spyOn(Date, 'now').mockReturnValue(realNow - 60_000);
    try {
      const renewThird = makeReq(reqRenew, realNow + 28 * 60_000);
      approver.update([renewThird]);
      await vi.advanceTimersByTimeAsync(2_900);
      expect(posts).toEqual([reqDenied, reqRenew, reqRenew]);
      await vi.advanceTimersByTimeAsync(150);
      expect(posts).toEqual([reqDenied, reqRenew, reqRenew, reqRenew]);

      const reqRollbackFail = '00000000-0000-4000-8000-000000000015';
      const failGate = { allow: false };
      const rollbackApprover = createDelegationApprover(
        client,
        () => undefined,
        async () => failGate.allow,
      );
      rolledBack.mockReturnValue(realNow);
      const rollbackReq = makeReq(reqRollbackFail, realNow + 20 * 60_000);
      rollbackApprover.update([rollbackReq]);
      await vi.advanceTimersByTimeAsync(10);
      rolledBack.mockReturnValue(realNow - 60_000);
      failGate.allow = true;
      rollbackApprover.update([{ ...rollbackReq, requestedAt: realNow - 60_000 }]);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(posts).toEqual([reqDenied, reqRenew, reqRenew, reqRenew, reqRollbackFail]);
      rollbackApprover.close();
    } finally {
      rolledBack.mockRestore();
    }

    approver.close();
  } finally {
    vi.useRealTimers();
  }
});
