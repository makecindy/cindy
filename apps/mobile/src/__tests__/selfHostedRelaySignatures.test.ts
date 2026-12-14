import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519';
import { hexToBytes } from '@noble/hashes/utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acceptRelayDeviceCert,
  createRelayJoinIdentity,
  createRelayPairSecret,
  createRelaySigningKey,
  DeviceLinkClient,
  issueRelayDeviceCert,
  PROTOCOL_VERSION,
  RELAY_AUTH_CHANNEL,
  RelayFrameAuthenticator,
  verifyRelayPairProof,
  type Envelope,
  type RelayJoinLink,
  type WsLike,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';

vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));

import { mobileRelayAuthCrypto } from '@/device-link/relayAuthCrypto';
import { currentSelfHostedRelayFrameAuth } from '@/device-link/selfHostedRelayFrameAuth';
import { __testing as relayRouting, setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ certs: [] }), { status: 200 })));
});
afterEach(() => {
  relayRouting.reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('accepts the RFC 8032 signature and rejects altered messages and noncanonical scalars', () => {
  const publicKey = hexToBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const r = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155';
  const s = '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
  const message = new Uint8Array();
  const signature = hexToBytes(r + s);
  const verify = mobileRelayAuthCrypto.ed25519VerifyFrame;
  expect(verify(publicKey, message, signature)).toBe(true);
  expect(verify(publicKey, Uint8Array.of(1), signature)).toBe(false);

  const noncanonical = hexToBytes(r + '4c8c7872aa064e049dbb3013fbf29380d25bf5f0595bbe24655141438e7a101b');
  expect(verify(publicKey, message, noncanonical)).toBe(false);
});

it('rejects small-order signer keys and noncanonical point encodings', () => {
  const message = new Uint8Array();
  const identity = new Uint8Array(32);
  identity[0] = 1;
  const base = '58' + '66'.repeat(31);
  const signature = hexToBytes(base + '01' + '00'.repeat(31));
  const verify = mobileRelayAuthCrypto.ed25519VerifyFrame;
  expect(verify(identity, message, signature)).toBe(false);

  const publicKey = hexToBytes('2a6e8f7bb0f9ac7f25816b8c1759ad8d9d29aa24f40f572fd89090ba270228b3');
  const s = '98e5d559a7dcb5c889db8bcf371b3de8b025184b2d896cfdeca952e83234cc06';
  expect(verify(publicKey, message, hexToBytes('01' + '00'.repeat(31) + s))).toBe(true);
  expect(verify(publicKey, message, hexToBytes('ee' + 'ff'.repeat(30) + '7f' + s))).toBe(false);
});

it('phone (@noble) and computer (node:crypto) accept each other’s pairing proof, certificate and frame signatures', async () => {
  const relayId = 'relay-7f3c';
  const phoneId = 'phone-1';
  const computerId = 'computer-1';
  const owner = createRelaySigningKey(nodeRelayAuthCrypto);
  const link: RelayJoinLink = {
    baseUrl: 'https://relay.home.example',
    code: 'C'.repeat(32),
    ownerPublicKey: owner.publicKey,
    pairSecret: createRelayPairSecret(nodeRelayAuthCrypto),
  };

  const identity = createRelayJoinIdentity(mobileRelayAuthCrypto, link, relayId, phoneId);
  expect(verifyRelayPairProof(nodeRelayAuthCrypto, link.pairSecret, {
    relayId, deviceId: phoneId, publicKey: identity.publicKey, proof: identity.proof,
  })).toBe(true);
  const certFields = { relayId, deviceId: phoneId, publicKey: identity.publicKey, role: 'member' as const, issuedAt: 1 };
  const cert = issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, certFields);
  const accept = { relayId, deviceId: phoneId, publicKey: identity.publicKey };
  expect(acceptRelayDeviceCert(mobileRelayAuthCrypto, link, { ...accept, cert })).toEqual(cert);
  const forged = issueRelayDeviceCert(nodeRelayAuthCrypto, createRelaySigningKey(nodeRelayAuthCrypto).seed, certFields);
  expect(() => acceptRelayDeviceCert(mobileRelayAuthCrypto, link, { ...accept, cert: forged }))
    .toThrow(expect.objectContaining({ code: 'OWNER_MISMATCH' }));

  expect(currentSelfHostedRelayFrameAuth()).toBeNull();

  setActiveSelfHostedRelay({
    relayId,
    name: 'Home',
    baseUrl: link.baseUrl,
    credential: 'relay-credential',
    signing: { deviceId: phoneId, ownerPublicKey: owner.publicKey, seed: identity.seed },
  });
  const computerKey = createRelaySigningKey(nodeRelayAuthCrypto);
  const computerCert = issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
    relayId, deviceId: computerId, publicKey: computerKey.publicKey, role: 'member', issuedAt: 1,
  });
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ certs: [computerCert] }), { status: 200 }));
  const phone = currentSelfHostedRelayFrameAuth()!;
  const computer = new RelayFrameAuthenticator({
    crypto: nodeRelayAuthCrypto,
    relayId,
    deviceId: computerId,
    seed: computerKey.seed,
    ownerPublicKey: owner.publicKey,
  });
  expect(computer.setCertificates([cert])).toEqual({ accepted: 1, rejected: 0 });
  const challenge: Envelope = { v: PROTOCOL_VERSION, kind: 'push', id: 'auth-1', src: phoneId, dst: computerId,
    payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'request' } } };
  expect(computer.verify({ ...challenge, auth: phone.sign(challenge) })).toBe('ok');
  const response: Envelope = { ...challenge, src: computerId, dst: phoneId,
    payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } };
  await vi.waitFor(() => expect(phone.verify({ ...response, auth: computer.sign(response) })).toBe(true));

  const invoke = (args: unknown[]): Envelope => ({
    v: PROTOCOL_VERSION, kind: 'invoke', id: 'req-1', dst: computerId, payload: { channel: 'maker:send', args },
  });
  const delivered = (frame: Envelope) => ({ ...frame, src: phoneId, auth: phone.sign(frame) });
  expect(computer.verify(delivered(invoke(['继续 👋'])))).toBe('ok');
  const tampered = delivered(invoke(['继续 👋']));
  expect(computer.verify({ ...tampered, payload: { channel: 'maker:send', args: ['tampered'] } })).toBe('bad-signature');
});

class RelaySocket implements WsLike {
  private handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  send(): void {}
  close(): void {}
  on(event: string, callback: (...args: never[]) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), callback as (...args: unknown[]) => void]);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const callback of this.handlers.get(event) ?? []) callback(...args);
  }
  push(frame: unknown): void { this.emit('message', { toString: () => JSON.stringify(frame) }); }
}

function incomingFixture() {
  const owner = createRelaySigningKey(nodeRelayAuthCrypto);
  const peer = createRelaySigningKey(nodeRelayAuthCrypto);
  const phone = createRelaySigningKey(mobileRelayAuthCrypto);
  const route = {
    relayId: 'relay-consent', name: 'Home', baseUrl: 'https://relay.home.example', credential: 'relay-credential',
    signing: { deviceId: 'phone-1', ownerPublicKey: owner.publicKey, seed: phone.seed },
  };
  const cert = (publicKey: string, signerSeed = owner.seed) => issueRelayDeviceCert(nodeRelayAuthCrypto, signerSeed, {
    relayId: route.relayId, deviceId: 'computer-1', publicKey, role: 'member', issuedAt: 1,
  });
  const sender = (seed = peer.seed) => {
    const auth = new RelayFrameAuthenticator({
      crypto: nodeRelayAuthCrypto, relayId: route.relayId, deviceId: 'computer-1', seed, ownerPublicKey: owner.publicKey,
    });
    auth.setCertificates([issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
      relayId: route.relayId, deviceId: 'phone-1', publicKey: phone.publicKey, role: 'member', issuedAt: 1,
    })]);
    const challenge: Envelope = { v: PROTOCOL_VERSION, kind: 'push', id: 'auth-1', src: 'phone-1', dst: 'computer-1',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'request' } } };
    auth.verify({ ...challenge, auth: currentSelfHostedRelayFrameAuth()!.sign(challenge) });
    return auth;
  };
  const signed = (auth: RelayFrameAuthenticator, payload: unknown): Envelope => {
    const frame = { v: PROTOCOL_VERSION, kind: 'push' as const, src: 'computer-1', dst: 'phone-1', payload };
    return { ...frame, auth: auth.sign(frame) } as Envelope;
  };
  return { route, peer, cert, sender, signed };
}

it('dispatches only owner-certified, untampered permission frames and rejects replays', async () => {
  const f = incomingFixture();
  const attacker = createRelaySigningKey(nodeRelayAuthCrypto);
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({
    certs: [f.cert(f.peer.publicKey), f.cert(attacker.publicKey, attacker.seed)],
  }), { status: 200 }));
  setActiveSelfHostedRelay(f.route);
  const auth = currentSelfHostedRelayFrameAuth()!;
  const peer = f.sender();
  await vi.waitFor(() => expect(auth.verify(f.signed(peer, { probe: true }) as unknown as Record<string, unknown>)).toBe(true));
  const ws = new RelaySocket();
  const client = new DeviceLinkClient({
    getWsUrl: () => 'wss://relay.home.example/api/device-link/ws',
    getToken: async () => 'relay-credential',
    authorizationScheme: 'CindyRelay',
    getHello: () => ({ deviceName: 'Phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => ws,
    frameAuth: currentSelfHostedRelayFrameAuth,
  });
  const received: unknown[] = [];
  client.onFrame(frame => { if (frame.kind === 'push') received.push(frame.payload); });
  try {
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    ws.emit('open');
    ws.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'phone-1', userId: 'u1', capabilities: [] } });
    const real = { channel: 'maker:interaction-request', payload: { request: { id: 'request-1', kind: 'permission', command: 'dangerous command' } } };
    const genuine = f.signed(peer, real);
    ws.push({ ...genuine, auth: undefined });
    ws.push(f.signed(f.sender(attacker.seed), real));
    ws.push({ ...genuine, payload: { ...real, payload: { request: { ...real.payload.request, command: 'harmless command' } } } });
    ws.push(genuine);
    ws.push(genuine);
    expect(received).toEqual([real]);
    expect(fetch).toHaveBeenCalledWith('https://relay.home.example/api/device-link/relay/certs', expect.objectContaining({
      headers: { Authorization: 'CindyRelay relay-credential' },
    }));
  } finally {
    client.stop();
  }
});

it('reuses signer precomputations after refreshing unchanged certificates', async () => {
  const f = incomingFixture();
  const certs = [f.cert(f.peer.publicKey)];
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ certs })));
  setActiveSelfHostedRelay(f.route);

  const precompute = vi.spyOn(ed25519.Point.prototype, 'precompute');
  try {
    const auth = currentSelfHostedRelayFrameAuth()!;
    const peer = f.sender();
    await vi.advanceTimersByTimeAsync(0);
    expect(auth.verify(f.signed(peer, {}) as unknown as Record<string, unknown>)).toBe(true);
    expect(precompute).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(currentSelfHostedRelayFrameAuth()).toBe(auth);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(auth.verify(f.signed(peer, {}) as unknown as Record<string, unknown>)).toBe(true);
    expect(precompute).toHaveBeenCalledTimes(1);
  } finally {
    precompute.mockRestore();
  }
});

it('refreshes rotated signer certificates with throttling and fails closed on fetch errors', async () => {
  const f = incomingFixture();
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ certs: [f.cert(f.peer.publicKey)] }), { status: 200 }));
  setActiveSelfHostedRelay(f.route);
  const auth = currentSelfHostedRelayFrameAuth()!;
  await vi.waitFor(() => expect(auth.verify(f.signed(f.sender(), {}) as unknown as Record<string, unknown>)).toBe(true));
  const replacement = createRelaySigningKey(nodeRelayAuthCrypto);
  const sender = f.sender(replacement.seed);
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(auth.verify(f.signed(sender, {}) as unknown as Record<string, unknown>)).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 3; i++) expect(auth.verify(f.signed(sender, {}) as unknown as Record<string, unknown>)).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ certs: [f.cert(replacement.publicKey)] }), { status: 200 }));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(auth.verify(f.signed(sender, {}) as unknown as Record<string, unknown>)).toBe(false);
  await vi.waitFor(() => expect(auth.verify(f.signed(sender, {}) as unknown as Record<string, unknown>)).toBe(true));
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('discards late certificate replies after credentials or the selected relay change', async () => {
  const f = incomingFixture();
  let reply!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  setActiveSelfHostedRelay(f.route);
  const old = currentSelfHostedRelayFrameAuth()!;
  setActiveSelfHostedRelay({ ...f.route, credential: 'new-relay-credential' });
  const current = currentSelfHostedRelayFrameAuth()!;
  expect(current).not.toBe(old);
  reply(new Response(JSON.stringify({ certs: [f.cert(f.peer.publicKey)] }), { status: 200 }));
  await vi.advanceTimersByTimeAsync(0);
  const frame = f.signed(f.sender(), {}) as unknown as Record<string, unknown>;
  expect(old.verify(frame)).toBe(false);
  expect(current.verify(frame)).toBe(false);
  setActiveSelfHostedRelay(null);
  expect(currentSelfHostedRelayFrameAuth()).toBeNull();
});
