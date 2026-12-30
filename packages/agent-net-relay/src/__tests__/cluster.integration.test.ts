import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket from 'ws';
import { SignJWT, createLocalJWKSet, decodeJwt } from 'jose';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { encodeUdpRegister, encodeUdpUp, udpRelayPeerHash, verifyUdpDown, verifyUdpRegisterAck } from '../udpRelay.js';
import { API, MAX_CONTROL_BYTES, sharingIdentityPayload, type DelegationRequest, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { AppError } from '@cindy/device-link-sharing/errors';
import { startAgentNetRelay, MAX_ACTIVE_GRANTS_PER_HOST, type RelayHandle, type RelayOptions } from '../server.js';
import { MAX_DIRECTORY_DELEGATION_REQUESTS, MAX_LINKED_SHARE_PENDING_GUESTS } from '../sharing.js';
import { clusterOwner, type RelayClusterBackend, type RelayClusterMember } from '../cluster.js';
import { ClusterStore } from '../clusterStore.js';
import { createMemoryRelayCluster } from '../memoryCluster.js';
import { checkMemberUrl } from '../index.js';
import { generateIdentity, issueCertificate, publicBytes, createRequestProof, createDelegation, sha256, type Identity } from '../identity.js';
import { AgentNetClient, authorization, type AgentNetUplink } from '../client.js';
import { uploadEncryptedMedia, openEncryptedMedia } from '../media.js';
import { createAgentNetSharingAuth } from '../sharingAuth.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const NETWORK = 'account:owner-account';

async function replicaSet(extra: Partial<RelayOptions> = {}, drainMs = 0) {
  const base = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-cluster-'));
  cleanups.push(async () => {
    if (!path.resolve(base).startsWith(path.join(tmpdir(), 'cindy-agent-net-cluster-'))) throw new Error('UNSAFE_TEST_CLEANUP');
    await rm(base, { recursive: true, force: true });
  });
  const backend = createMemoryRelayCluster();
  const secret = randomBytes(32).toString('base64url');
  const root = generateKeyPairSync('ed25519').privateKey, rootPublicKey = publicBytes(root);
  const identities: Record<string, Identity> = { owner: generateIdentity('owner'), member: generateIdentity('member') };
  const certificates: Record<string, DeviceCertificate> = Object.fromEntries(Object.entries(identities).map(([id, identity]) =>
    [id, issueCertificate(root, { networkId: NETWORK, subject: 'owner-account', identity, role: 'owner' })]));
  const replicas = new Map<string, RelayHandle>();
  const uplinks: AgentNetUplink[] = [];
  const set = {
    backend, identities, certificates, rootPublicKey, uplinks, mediaDir: path.join(base, 'media'),
    async start(replicaId: string) {
      const relay = await startAgentNetRelay({ dataDir: path.join(base, replicaId), mediaDir: set.mediaDir, mode: 'official',
        enroll: async (req) => {
          const c = certificates[String(req.headers['x-test-device'])];
          return { certificate: c, rootPublicKey, networkId: c.networkId, name: 'Account network', deviceName: c.deviceId };
        },
        cluster: { backend, replicaId, secret, drainMs }, ...extra });
      replicas.set(replicaId, relay);
      cleanups.push(async () => { for (const uplink of uplinks) uplink.close(); await relay.close(); });
      return relay;
    },
    async enroll(relay: RelayHandle, deviceId: string) {
      expect((await fetch(relay.url + API + '/enroll', { method: 'POST', headers: { 'x-test-device': deviceId }, body: '{}' })).status).toBe(200);
    },
    client(relay: RelayHandle, deviceId: string) { return new AgentNetClient(relay.url, identities[deviceId], certificates[deviceId], rootPublicKey); },
    roles() {
      const owner = clusterOwner(NETWORK, backend.members())!;
      const other = backend.members().find(member => member.id !== owner.id)!;
      return { home: replicas.get(owner.id)!, entry: replicas.get(other.id)!, homeId: owner.id };
    },
    joinerTakingOver(prefix: string): string {
      for (let i = 0; ; i++) {
        const id = prefix + i, members: RelayClusterMember[] = [...backend.members(), { id, url: 'http://127.0.0.1:1' }];
        if (clusterOwner(NETWORK, members)!.id === id) return id;
      }
    },
  };
  return set;
}
function nextPacket(uplink: AgentNetUplink): Promise<[string, Uint8Array]> {
  return new Promise((resolve) => uplink.onDatagram((source, packet) => resolve([source, packet])));
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function exchange(a: AgentNetUplink, b: AgentNetUplink): Promise<void> {
  const packet = randomBytes(600);
  const received = nextPacket(b); a.send('member', packet);
  expect(await received).toEqual(['owner', packet]);
  const back = nextPacket(a); b.send('owner', packet);
  expect(await back).toEqual(['member', packet]);
}

describe('replicated official relay', () => {
  it.each([false, true])('authenticates fresh membership and grants before delayed notifications, preserves revocation and reports outages as retryable (cross-second=%s)', async (crossSecond) => {
    if (crossSecond) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000 + 999);
      const setIssuedAt = SignJWT.prototype.setIssuedAt;
      vi.spyOn(SignJWT.prototype, 'setIssuedAt').mockImplementationOnce(function (this: SignJWT, input) {
        const result = setIssuedAt.call(this, input);
        vi.setSystemTime(Date.now() + 1);
        return result;
      });
    }
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 }), issuer = 'https://identity.example.test';
    const auth = createAgentNetSharingAuth({ issuer }, createLocalJWKSet({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'cluster', alg: 'RS256' }] }));
    const set = await replicaSet({ sharing: auth });
    const pending: Array<() => void> = [];
    const subscribe = set.backend.onChange;
    vi.spyOn(set.backend, 'onChange').mockImplementation(listener => subscribe(entries => { pending.push(() => listener(entries)); }));
    await set.start('replica-a'); await set.start('replica-b');
    const { home, entry } = set.roles();
    await set.enroll(entry, 'owner');
    const identity = set.identities.owner;
    const issuedAt = Math.floor(Date.now() / 1000);
    const card = await new SignJWT({ typ: 'identity-card', sub: 'owner-account', device: identity.deviceId,
      region: 'global', purpose: 'network-session', nonce: createHash('sha256')
        .update(sharingIdentityPayload(NETWORK, set.rootPublicKey, identity.deviceId, identity.signingKey)).digest('hex') })
      .setProtectedHeader({ alg: 'RS256', kid: 'cluster' }).setIssuer(issuer).setAudience('cindy-agent-net-sharing')
      .setIssuedAt(issuedAt).setExpirationTime(issuedAt + 300).sign(pair.privateKey);
    const sharingPath = API + '/sharing/provider-shares';
    const sharingCall = () => fetch(home.url + sharingPath, { headers: {
      authorization: 'AgentNetIdentity ' + Buffer.from(JSON.stringify({ networkId: NETWORK, deviceId: identity.deviceId,
        signingKey: identity.signingKey, card, proof: createRequestProof(identity, 'GET', sharingPath) })).toString('base64url'),
      'x-agent-net-authorization': set.client(home, 'owner').header('GET', sharingPath),
    } });
    const claims = decodeJwt(card);
    expect((await sharingCall()).status, `identity card lifetime=${claims.exp! - claims.iat!}`).toBe(200);
    expect(claims.exp! - claims.iat!).toBe(300);
    await set.enroll(entry, 'member');
    const owner = set.client(home, 'owner'), member = set.client(entry, 'member');
    const x = await owner.connect(), y = await member.connect(); set.uplinks.push(x, y);
    const commit = vi.spyOn(set.backend, 'commit');
    const beforePackets = commit.mock.calls.length;
    await exchange(x, y);
    expect(commit.mock.calls).toHaveLength(beforePackets);
    const visitor = generateIdentity('lag-visitor');
    const delegation = createDelegation(set.identities.owner, set.certificates.owner,
      { guest: visitor, kind: 'shared-task', resourceId: 'lag-resource' });
    await owner.request('POST', '/grants', { delegation });
    const guest = new AgentNetClient(entry.url, visitor, set.certificates.owner, set.rootPublicKey, delegation);
    await owner.request('DELETE', '/devices/member');
    await home.close();
    const guestUplink = await guest.connect(); set.uplinks.push(guestUplink);
    expect(await guest.directory()).toHaveLength(1);
    await expect(member.connect()).rejects.toThrow('AGENT_NET_UPGRADE_401');
    const target = API + '/directory';
    commit.mockRejectedValueOnce(new Error('BACKEND_OFFLINE'));
    expect((await fetch(entry.url + target, { headers: { authorization: member.header('GET', target) } })).status).toBe(503);
    commit.mockRejectedValueOnce(new Error('BACKEND_OFFLINE'));
    await expect(set.client(entry, 'owner').connect()).rejects.toThrow('AGENT_NET_UPGRADE_503');
    const nonce = vi.spyOn(set.backend, 'claimNonce').mockRejectedValueOnce(new Error('BACKEND_OFFLINE'));
    await expect(set.client(entry, 'owner').connect()).rejects.toThrow('AGENT_NET_UPGRADE_503');
    nonce.mockRejectedValueOnce(new Error('BACKEND_OFFLINE'));
    const sharingResponse = await fetch(entry.url + sharingPath, { headers: {
      authorization: 'AgentNetIdentity ' + Buffer.from(JSON.stringify({ networkId: NETWORK, deviceId: identity.deviceId,
        signingKey: identity.signingKey, card, proof: createRequestProof(identity, 'GET', sharingPath) })).toString('base64url'),
      'x-agent-net-authorization': set.client(entry, 'owner').header('GET', sharingPath),
    } });
    expect(sharingResponse.status).toBe(503);
    nonce.mockRestore();
    for (const deliver of pending.splice(0)) deliver();
    await expect(member.directory()).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  });

  it('forwards a continuously progressing binary upload beyond the response-header timeout', async () => {
    const set = await replicaSet();
    await set.start('replica-a'); await set.start('replica-b');
    const { entry } = set.roles();
    const progressed = deferred(), chunks: Buffer[] = [];
    let progress = progressed;
    const receiving = createServer((req, res) => {
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); progress.resolve(); });
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ received: Buffer.concat(chunks).length })); });
    });
    await new Promise<void>(resolve => receiving.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => { receiving.closeAllConnections(); receiving.close(() => resolve()); }));
    await set.backend.join({ id: set.joinerTakingOver('upload-owner-'), url: 'http://127.0.0.1:' + (receiving.address() as AddressInfo).port });
    await new Promise<void>(resolve => setImmediate(resolve));
    const client = set.client(entry, 'owner'), bytes = randomBytes(16_384), target = API + '/media/slow-upload?offset=0';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const request = httpRequest(entry.url + target, { method: 'PUT', headers: { authorization: client.header('PUT', target, bytes),
        'content-type': 'application/octet-stream', 'content-length': bytes.length, 'x-agent-net-content-sha256': sha256(bytes) } });
      cleanups.push(() => { request.destroy(); });
      const response = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        request.on('error', reject);
        request.on('response', res => { const body: Buffer[] = []; res.on('data', (chunk: Buffer) => body.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(body).toString() })); });
      });
      for (let offset = 0; offset < bytes.length; offset += 1024) {
        const received = progress.promise;
        request.write(bytes.subarray(offset, offset + 1024)); await received;
        progress = deferred();
        await vi.advanceTimersByTimeAsync(750);
      }
      request.end();
      expect(await response).toEqual({ status: 200, body: JSON.stringify({ received: bytes.length }) });
      expect(Buffer.concat(chunks)).toEqual(bytes);
    } finally { vi.useRealTimers(); }
  });

  it.each(['join', 'drain'] as const)('rejects an upgrade whose authentication finishes after ownership changes (%s)', async (change) => {
    const set = await replicaSet();
    const a = await set.start('replica-a'); await set.start('replica-b');
    await set.enroll(a, 'owner'); await set.enroll(a, 'member');
    const { home, entry } = set.roles();
    const authenticating = deferred(), authenticated = deferred(), leaving = deferred(), left = deferred();
    const claim = set.backend.claimNonce;
    const nonce = vi.spyOn(set.backend, 'claimNonce').mockImplementationOnce(async (id, expiresAt) => {
      const accepted = await claim(id, expiresAt);
      authenticating.resolve(); await authenticated.promise; return accepted;
    });
    const leave = set.backend.leave;
    if (change === 'drain') vi.spyOn(set.backend, 'leave').mockImplementationOnce(async (id) => {
      await leave(id); leaving.resolve(); await left.promise;
    });
    const rejected = expect(set.client(home, 'owner').connect()).rejects.toThrow();
    let stopped: Promise<void> | undefined;
    try {
      await authenticating.promise;
      if (change === 'join') {
        await set.start(set.joinerTakingOver('pending-upgrade-'));
        await new Promise<void>(resolve => setImmediate(resolve));
      } else {
        stopped = home.close(); await leaving.promise;
      }
      authenticated.resolve();
      await rejected;
    } finally { authenticated.resolve(); left.resolve(); await stopped; nonce.mockRestore(); }
    const x = await set.client(entry, 'owner').connect(), y = await set.client(entry, 'member').connect();
    set.uplinks.push(x, y); await exchange(x, y);
  });

  it('serializes attachment writes across a handoff and reads fresh offsets even when notifications lag', async () => {
    const set = await replicaSet();
    const a = await set.start('replica-a'); await set.start('replica-b');
    await set.enroll(a, 'owner'); await set.enroll(a, 'member');
    const { home, entry } = set.roles();
    const client = set.client(home, 'owner');
    const upload = await client.request('POST', '/media', { recipient: 'member', size: 4 }) as { id: string };
    const written = deferred(), release = deferred(), contender = deferred();
    const commit = set.backend.commit;
    vi.spyOn(set.backend, 'commit').mockImplementation(async input => {
      if (input.writes.some(write => (write.value as any)?.media?.[upload.id]?.received === 2)) {
        written.resolve(); await release.promise;
      }
      return commit(input);
    });
    const subscribe = set.backend.onChange;
    vi.spyOn(set.backend, 'onChange').mockImplementation(listener => subscribe(entries => {
      if (!entries.some(item => (item.value as any)?.media?.[upload.id]?.received === 2)) listener(entries);
    }));
    const lock = set.backend.withMediaLock;
    let attempts = 0;
    vi.spyOn(set.backend, 'withMediaLock').mockImplementation((network, id, work) => {
      if (id === upload.id && ++attempts === 2) contender.resolve();
      return lock(network, id, work);
    });
    const first = client.request('PUT', '/media/' + upload.id, { offset: 0, data: Buffer.from('AB').toString('base64url') });
    try {
      await written.promise;
      await set.start(set.joinerTakingOver('media-handoff-'));
      await new Promise<void>(resolve => setImmediate(resolve));
      const conflict = expect(set.client(entry, 'owner').request('PUT', '/media/' + upload.id,
        { offset: 0, data: Buffer.from('XY').toString('base64url') })).rejects.toMatchObject({ code: 'MEDIA_OFFSET_MISMATCH' });
      await contender.promise;
      release.resolve();
      await expect(first).resolves.toMatchObject({ received: 2 }); await conflict;
      expect(await readFile(path.join(set.mediaDir, upload.id), 'utf8')).toBe('AB');
      await set.client(entry, 'owner').request('PUT', '/media/' + upload.id, { offset: 2, data: Buffer.from('CD').toString('base64url') });
      const recipient = set.client(entry, 'member'), target = API + '/media/' + upload.id;
      const downloaded = await fetch(entry.url + target, { headers: { authorization: recipient.header('GET', target) } });
      expect(downloaded.status).toBe(200); expect(await downloaded.text()).toBe('ABCD');
    } finally { release.resolve(); await first; }
  });

  it('bounds HTTP and WebSocket handshake waits when the owning replica stops answering', async () => {
    const set = await replicaSet();
    const a = await set.start('replica-a'); await set.start('replica-b');
    await set.enroll(a, 'owner'); await set.enroll(a, 'member');
    const { entry } = set.roles();
    const httpEntered = deferred(), upgradeEntered = deferred(), backendClosed = deferred();
    const sockets = new Set<Duplex>();
    const stalled = createServer(() => httpEntered.resolve());
    stalled.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    stalled.on('upgrade', (_req, socket) => {
      socket.once('close', backendClosed.resolve);
      socket.once('end', () => { backendClosed.resolve(); socket.end(); });
      socket.resume(); upgradeEntered.resolve();
    });
    await new Promise<void>(resolve => stalled.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => stalled.close(() => resolve())); });
    const stalledId = set.joinerTakingOver('stalled-owner-');
    await set.backend.join({ id: stalledId, url: 'http://127.0.0.1:' + (stalled.address() as AddressInfo).port });
    await new Promise<void>(resolve => setImmediate(resolve));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const client = set.client(entry, 'owner'), target = API + '/directory';
      const response = fetch(entry.url + target, { headers: { authorization: client.header('GET', target) } });
      await httpEntered.promise; await vi.advanceTimersByTimeAsync(10_001);
      expect((await response).status).toBe(503);
      const wsPath = API + '/ws';
      const ws = new WebSocket(entry.url.replace(/^http/, 'ws') + wsPath, { headers: { authorization: client.header('GET', wsPath) } });
      ws.on('error', () => undefined);
      cleanups.push(() => ws.terminate());
      const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
      await upgradeEntered.promise; await vi.advanceTimersByTimeAsync(10_001);
      await vi.waitFor(() => expect(ws.readyState).toBe(WebSocket.CLOSED));
      expect(await closed).toBe(1006);
      let backendEnded = false;
      void backendClosed.promise.then(() => { backendEnded = true; });
      await vi.waitFor(() => expect(backendEnded).toBe(true));
      await set.backend.leave(stalledId);
      await new Promise<void>(resolve => setImmediate(resolve));
      const x = await client.connect(), y = await set.client(entry, 'member').connect();
      set.uplinks.push(x, y);
      await vi.advanceTimersByTimeAsync(10_001);
      await exchange(x, y);
    } finally { vi.useRealTimers(); }
  });

  it('serves one account on one replica whichever replica each device reaches, and shares state', async () => {
    const set = await replicaSet();
    const a = await set.start('replica-a'), b = await set.start('replica-b');
    await Promise.all([set.enroll(a, 'owner'), set.enroll(b, 'member')]);
    const { home, entry } = set.roles();
    const owner = set.client(home, 'owner'), member = set.client(entry, 'member');
    const x = await owner.connect(), y = await member.connect(); set.uplinks.push(x, y);
    await exchange(x, y);
    const bothOnline = new Promise<void>((resolve) => {
      const onDirectory = () => {
        if (!x.devices.some((d) => d.certificate.deviceId === 'owner' && d.online)
          || !x.devices.some((d) => d.certificate.deviceId === 'member' && d.online)) return;
        x.off('directory', onDirectory);
        resolve();
      };
      x.on('directory', onDirectory);
    });
    x.presence(true, ['tasks'], { platform: 'darwin' });
    y.presence(true, ['tasks'], { platform: 'ios' });
    await bothOnline;
    expect((await set.client(entry, 'owner').directory()).map(d => [d.certificate.deviceId, d.online]))
      .toEqual([['owner', true], ['member', true]]);
    await member.request('PATCH', '/devices/owner', { name: 'Desk' });
    expect((await owner.directory()).find(d => d.certificate.deviceId === 'owner')).toMatchObject({ name: 'Desk', online: true });
    const signedPath = API + '/directory', header = authorization(set.identities.member, set.certificates.member, 'GET', signedPath);
    expect((await fetch(home.url + signedPath, { headers: { authorization: header } })).status).toBe(200);
    const replay = await fetch(entry.url + signedPath, { headers: { authorization: header } });
    expect(replay.status).toBe(401); expect(await replay.json()).toMatchObject({ error: { code: 'REQUEST_REPLAYED' } });
  });

  it.each([undefined, '0', '2', '1, 1'])('preserves immediate 1012 without exact opt-in (%s)', async value => {
    const set = await replicaSet();
    const entry = await set.start('entry');
    await set.enroll(entry, 'owner');
    const owner = set.client(entry, 'owner');
    const frames: string[] = [];
    owner.transport.createWebSocket = (url, options) => {
      const ws = new WebSocket(url, { ...options, headers: { ...options.headers, ...(value ? { 'x-agent-net-relay-goaway': value } : {}) } });
      ws.on('message', data => frames.push(JSON.parse(data.toString()).type));
      return ws;
    };
    const old = await owner.connect();
    set.uplinks.push(old);
    const closed = once(old, 'close');
    await set.start(set.joinerTakingOver('next'));
    expect(await closed).toEqual([1012, 'network moved', undefined]);
    expect(frames).toEqual(['hello']);
  });

  it('rejects a handoff collision without replacing the live session or recycling its UDP key', async () => {
    const set = await replicaSet({ udpPort: 0 });
    const entry = await set.start('entry');
    await set.enroll(entry, 'owner'); await set.enroll(entry, 'member');
    const owner = set.client(entry, 'owner');
    const live = await owner.connect({ goaway: true }), peer = await set.client(entry, 'member').connect({ goaway: true });
    set.uplinks.push(live, peer);
    const closed = vi.fn();
    live.once('close', closed);
    const candidate = { goaway: true, handoff: new AbortController().signal } as const;
    await expect(owner.connect(candidate)).rejects.toThrow('AGENT_NET_UPGRADE_409');
    await exchange(live, peer);
    expect(closed).not.toHaveBeenCalled();
    const moved = new Promise<number>(resolve => live.goaway.listen(resolve));
    await set.start(set.joinerTakingOver('next'));
    expect(await moved).toBe(3_000);
    await exchange(live, peer);
    const next = await owner.connect(candidate);
    set.uplinks.push(next);
    expect(next.udp).toBeTruthy();
    expect(next.udp?.session).not.toEqual(live.udp?.session);
    expect(closed).not.toHaveBeenCalled();
    live.close();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledExactlyOnceWith(1000, 'client_close', undefined));
    expect(next.closedCode).toBeUndefined();
  });

  it('hands UDP delivery to the new owner and fences old credentials while the WebSockets overlap', async () => {
    const set = await replicaSet({ udpPort: 0 });
    const entry = await set.start('entry');
    await set.enroll(entry, 'owner'); await set.enroll(entry, 'member');
    const owner = set.client(entry, 'owner'), member = set.client(entry, 'member');
    const first = await owner.connect({ goaway: true }), second = await member.connect({ goaway: true });
    set.uplinks.push(first, second);
    const socket = createSocket('udp4');
    cleanups.push(() => { socket.close(); });
    const send = (relay: RelayHandle, packet: Buffer) => socket.send(packet, relay.udpAddress!.port, '127.0.0.1');
    const register = async (relay: RelayHandle, link: AgentNetUplink) => {
      const credentials = link.udp!;
      const challenge = once(socket, 'message');
      send(relay, encodeUdpRegister(credentials, 1n, true));
      const cookie = verifyUdpRegisterAck((await challenge)[0], credentials)!.cookie;
      const proof = once(socket, 'message');
      send(relay, encodeUdpRegister(credentials, 2n, true, cookie));
      expect(verifyUdpRegisterAck((await proof)[0], credentials)?.proven).toBe(true);
    };
    await register(entry, second);
    const moved = new Promise<number>(resolve => second.goaway.listen(resolve));
    const next = await set.start(set.joinerTakingOver('next'));
    await moved;
    const packet = randomBytes(600), hash = udpRelayPeerHash('member');
    const before = once(socket, 'message');
    send(entry, encodeUdpUp(first.udp!, 1n, hash, packet));
    expect(verifyUdpDown((await before)[0], second.udp!.key)?.datagram).toEqual(packet);
    const candidate = { goaway: true, handoff: new AbortController().signal } as const;
    const a = await owner.connect(candidate), b = await member.connect(candidate);
    set.uplinks.push(a, b);
    second.retireUdp();
    const barrier = nextPacket(first);
    second.send('owner', packet);
    await barrier;
    const tail = nextPacket(second);
    first.send('member', packet);
    expect(await tail).toEqual(['owner', packet]);
    await register(next, b);
    const after = once(socket, 'message');
    send(next, encodeUdpUp(first.udp!, 2n, hash, randomBytes(600)));
    send(next, encodeUdpUp(a.udp!, 1n, hash, packet));
    const [data] = await after;
    expect(verifyUdpDown(data, b.udp!.key)?.datagram).toEqual(packet);
    expect(verifyUdpDown(data, second.udp!.key)).toBeNull();
  });

  it.each([0, 50])('skips goaway when drainMs=%i leaves no handshake budget', async drainMs => {
    const set = await replicaSet({}, drainMs);
    const entry = await set.start('entry');
    await set.enroll(entry, 'owner');
    const home = await set.start(set.joinerTakingOver('leaving'));
    const old = await set.client(entry, 'owner').connect({ goaway: true });
    set.uplinks.push(old);
    const moved = vi.fn();
    old.goaway.listen(moved);
    const closed = once(old, 'close');
    await home.close();
    expect(await closed).toEqual([1012, 'replica leaving', undefined]);
    expect(moved).not.toHaveBeenCalled();
  });

  it('bounds a stalled handoff within the drain budget and lets the old pair exchange until 1012', async () => {
    const set = await replicaSet({}, 650);
    const entry = await set.start('entry');
    await set.enroll(entry, 'owner'); await set.enroll(entry, 'member');
    const home = await set.start(set.joinerTakingOver('leaving'));
    const x = await set.client(entry, 'owner').connect({ goaway: true });
    const y = await set.client(entry, 'member').connect({ goaway: true });
    set.uplinks.push(x, y);
    const moved = new Promise<number>(resolve => x.goaway.listen(resolve));
    const closed = once(x, 'close');
    const done = home.close();
    expect(await moved).toBe(600);
    await exchange(x, y);
    expect(await closed).toEqual([1012, 'replica leaving', undefined]);
    await done;
  });

  it('revokes both generations of a guest during a move without granting any extra directory access', async () => {
    const set = await replicaSet();
    const entry = await set.start('entry');
    await set.enroll(entry, 'owner'); await set.enroll(entry, 'member');
    const host = set.client(entry, 'owner'), visitor = generateIdentity('guest');
    const delegation = createDelegation(set.identities.owner, set.certificates.owner,
      { guest: visitor, kind: 'provider-share', resourceId: 'resource' });
    await host.request('POST', '/grants', { delegation });
    const guest = new AgentNetClient(entry.url, visitor, set.certificates.owner, set.rootPublicKey, delegation);
    const old = await guest.connect({ goaway: true }), retainedHost = await host.connect({ goaway: true });
    set.uplinks.push(old, retainedHost);
    expect(retainedHost.delegations.map(d => d.id)).toContain(delegation.id);
    const moved = new Promise<number>(resolve => old.goaway.listen(resolve));
    await set.start(set.joinerTakingOver('next'));
    await moved;
    const fresh = await guest.connect({ goaway: true, handoff: new AbortController().signal });
    set.uplinks.push(fresh);
    expect(fresh.devices.map(view => view.certificate.deviceId)).toEqual(['owner']);
    const closed = [once(old, 'close'), once(fresh, 'close')];
    await host.request('DELETE', '/grants/' + delegation.id);
    expect((await Promise.all(closed)).map(([code]) => code)).toEqual([4410, 4410]);
    await vi.waitFor(() => expect(retainedHost.delegations).toHaveLength(0));
    await expect(guest.connect({ goaway: true })).rejects.toThrow('AGENT_NET_UPGRADE_401');
  });

  it('keeps an account working while replicas join and leave, without losing state, attachments or replay history', async () => {
    const set = await replicaSet();
    const a = await set.start('replica-a'); await set.start('replica-b');
    await set.enroll(a, 'owner'); await set.enroll(a, 'member');
    const { entry } = set.roles();
    const owner = set.client(entry, 'owner'), member = set.client(entry, 'member');
    let x = await owner.connect(), y = await member.connect(); set.uplinks.push(x, y);
    await exchange(x, y);
    const plain = randomBytes(70_000);
    const uploaded = await uploadEncryptedMedia(owner, 'member', set.identities.member.transportKey, plain.length,
      async (offset, size) => plain.subarray(offset, offset + size));
    await member.request('PATCH', '/devices/owner', { name: 'Desk' });

    let closed = [once(x, 'close'), once(y, 'close')];
    const joinerId = set.joinerTakingOver('replica-new-');
    const joiner = await set.start(joinerId);
    expect(await Promise.all(closed)).toEqual(Array(2).fill([1012, 'network moved', undefined]));
    x = await owner.connect(); y = await member.connect(); set.uplinks.push(x, y);
    expect(set.roles().homeId).toBe(joinerId);
    await exchange(x, y);
    const signedPath = API + '/directory', header = authorization(set.identities.owner, set.certificates.owner, 'GET', signedPath);
    expect((await fetch(entry.url + signedPath, { headers: { authorization: header } })).status).toBe(200);

    closed = [once(x, 'close'), once(y, 'close')];
    await joiner.close();
    expect(await Promise.all(closed)).toEqual(Array(2).fill([1012, 'replica leaving', undefined]));
    x = await owner.connect(); y = await member.connect(); set.uplinks.push(x, y);
    await exchange(x, y);
    expect((await member.directory()).find(d => d.certificate.deviceId === 'owner')).toMatchObject({
      name: 'Desk', online: false, remoteControlEnabled: false, capabilities: [],
    });
    const ownerOnline = new Promise<void>((resolve) => {
      const onDirectory = () => {
        if (!y.devices.some((d) => d.certificate.deviceId === 'owner' && d.online)) return;
        y.off('directory', onDirectory);
        resolve();
      };
      y.on('directory', onDirectory);
    });
    x.presence(true, ['remote-control']);
    await ownerOnline;
    expect((await member.directory()).find(d => d.certificate.deviceId === 'owner')).toMatchObject({
      name: 'Desk', online: true, remoteControlEnabled: true, capabilities: ['remote-control'],
    });
    const opened = await openEncryptedMedia(member, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(createHash('sha256').update(Buffer.from(await opened.arrayBuffer())).digest()).toEqual(createHash('sha256').update(plain).digest());
    const replay = await fetch(entry.url + signedPath, { headers: { authorization: header } });
    expect(replay.status).toBe(401); expect(await replay.json()).toMatchObject({ error: { code: 'REQUEST_REPLAYED' } });
  });

  it('applies a sharing revocation made on another replica to the live guest session and reports host presence', async () => {
    let at = Date.now();
    const actors = { 'Bearer unit-owner': { accountId: 'owner-account', deviceId: 'owner' },
      'Bearer unit-guest': { accountId: 'guest-account', deviceId: 'external-visitor' } };
    const set = await replicaSet({ now: () => at++, sharing: {
      async authenticate(req) { const actor = actors[req.headers.authorization as keyof typeof actors];
        if (!actor) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected'); return { ...actor, networkId: NETWORK }; },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify(card) { if (card !== 'unit-verified-card') throw new AppError('PROVIDER_SHARE_IDENTITY_INVALID', 400, 'Invalid fixture card');
          return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    const a = await set.start('replica-a'); await set.start('replica-b');
    await set.enroll(a, 'owner');
    const { home, entry } = set.roles();
    const host = set.client(home, 'owner'), visitor = generateIdentity('external-visitor');
    const call = async (target: string, method: string, input: unknown, owner = false, proof = owner, applicant = false) => {
      const resource = API + '/sharing' + target, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(entry.url + resource, { method, headers: {
        authorization: owner ? 'Bearer unit-owner' : 'Bearer unit-guest', ...(body ? { 'content-type': 'application/json' } : {}),
        ...(proof ? { 'x-agent-net-authorization': host.header(method, resource, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(visitor, method, resource, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const hostUplink = await host.connect(); set.uplinks.push(hostUplink);
    const link = await call('/provider-shares/links', 'POST', { providerId: 'unit-provider', providerLabel: 'Provider', deviceName: 'Host', identityCard: 'unit-verified-card' }, true);
    expect(link.status).toBe(200);
    const asked = await call('/provider-shares/requests', 'POST', { invitation: link.body.invitation, identityCard: 'unit-verified-card' });
    const approved = await call('/provider-shares/requests/' + asked.body.requestId + '/approve', 'POST', {}, true);
    expect(approved.status).toBe(200);
    expect((await call('/provider-shares/received', 'GET', undefined)).body.shares[0])
      .toMatchObject({ hostOnline: false, hostCapable: false });
    const hostOnline = new Promise<void>((resolve) => {
      const onDirectory = () => {
        if (!hostUplink.devices.some((d) => d.certificate.deviceId === 'owner' && d.online)) return;
        hostUplink.off('directory', onDirectory);
        resolve();
      };
      hostUplink.on('directory', onDirectory);
    });
    hostUplink.presence(true, ['provider-share-v1']);
    await hostOnline;
    expect((await call('/provider-shares/received', 'GET', undefined)).body.shares[0])
      .toMatchObject({ hostOnline: true, hostCapable: true });
    const submitted = await call('/transport', 'POST', { kind: 'provider-share', resourceId: link.body.shareId, memberId: approved.body.memberId,
      signingKey: visitor.signingKey, transportKey: visitor.transportKey }, false, false, true);
    expect(submitted.body.status).toBe('pending');
    await vi.waitFor(() => expect(hostUplink.delegationRequests).toHaveLength(1));
    const requested: DelegationRequest = hostUplink.delegationRequests[0];
    const delegation = await host.acceptDelegationRequest(requested, () => undefined);
    const guest = new AgentNetClient(entry.url, visitor, set.certificates.owner, set.rootPublicKey, delegation);
    const guestUplink = await guest.connect(); set.uplinks.push(guestUplink);
    const closed = once(guestUplink, 'close');
    expect((await call('/provider-shares/members/' + approved.body.memberId + '/pause', 'POST', {}, true)).status).toBe(200);
    expect(await closed).toEqual([4410, expect.any(String), undefined]);
    await expect(guest.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
  });

  it('answers a guest account membership lookup on every replica right after approval, even on one that missed the network change', async () => {
    const actors = { 'Bearer unit-owner': { accountId: 'owner-account', deviceId: 'owner' },
      'Bearer accepting-computer': { accountId: 'guest-account', deviceId: 'accepting-computer' } };
    const set = await replicaSet({ sharing: {
      async authenticate(req) { const actor = actors[req.headers.authorization as keyof typeof actors];
        if (!actor) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected'); return { ...actor, networkId: NETWORK }; },
      async authenticateAccount(req) {
        if (req.headers.authorization !== 'AgentNetAccount second-computer') throw new AppError('AUTH_REQUIRED', 401, 'Unit account auth rejected');
        return { accountId: 'guest-account', deviceId: 'second-computer' };
      },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify() { return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    const a = await set.start('replica-a'), b = await set.start('replica-b');
    const laggingId = Array.from({ length: 64 }, (_, i) => 'lagging-' + i)
      .find(id => clusterOwner(NETWORK, [...set.backend.members(), { id, url: 'http://127.0.0.1:1' }])!.id !== id)!;
    const subscribe = set.backend.onChange;
    const hidden = vi.spyOn(set.backend, 'onChange').mockImplementation(listener => subscribe(entries => {
      const visible = entries.filter(item => !item.key.startsWith('network:'));
      if (visible.length) listener(visible);
    }));
    const lagging = await set.start(laggingId);
    hidden.mockRestore();
    await set.enroll(a, 'owner');
    const home = clusterOwner(NETWORK, set.backend.members())!.id === 'replica-a' ? a : b, entry = home === a ? b : a;
    const host = set.client(home, 'owner');
    const call = async (relay: RelayHandle, target: string, method: string, input: unknown, authorization: string, proof = false) => {
      const resource = API + '/sharing' + target, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(relay.url + resource, { method, headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}),
        ...(proof ? { 'x-agent-net-authorization': host.header(method, resource, body) } : {}) }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const link = await call(home, '/provider-shares/links', 'POST', { providerId: 'unit-provider', providerLabel: 'Provider', deviceName: 'Host',
      identityCard: 'unit-verified-card' }, 'Bearer unit-owner', true);
    const asked = await call(entry, '/provider-shares/requests', 'POST', { invitation: link.body.invitation, identityCard: 'unit-verified-card' }, 'Bearer accepting-computer');
    expect((await call(home, '/provider-shares/requests/' + asked.body.requestId + '/approve', 'POST', {}, 'Bearer unit-owner', true)).status).toBe(200);
    for (const relay of [lagging, entry, home])
      expect((await call(relay, '/provider-shares/memberships', 'GET', undefined, 'AgentNetAccount second-computer')).body)
        .toEqual({ memberships: [{ shareId: link.body.shareId, networkId: NETWORK, rootPublicKey: set.rootPublicKey }] });
  });

  it('closes live guest sessions when a linked Device Link share is unlinked or moved to another host on another replica', async () => {
    let clock = Date.now();
    const actors = {
      'Bearer unit-owner': { accountId: 'owner-account', deviceId: 'owner' },
      'Bearer unit-second': { accountId: 'owner-account', deviceId: 'member' },
      'Bearer unit-guest': { accountId: 'guest-account', deviceId: 'external-visitor' },
    };
    const set = await replicaSet({ now: () => ++clock, sharing: {
      async authenticate(req) {
        const actor = actors[req.headers.authorization as keyof typeof actors];
        if (!actor) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected');
        return { ...actor, networkId: NETWORK };
      },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify() { return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    const a = await set.start('replica-a'); await set.start('replica-b');
    await set.enroll(a, 'owner'); await set.enroll(a, 'member');
    const { home, entry } = set.roles();
    const host = set.client(home, 'owner'), second = set.client(home, 'member');
    const visitor = generateIdentity('external-visitor');
    const call = async (target: string, method: string, input: unknown, token: string, signer?: AgentNetClient, applicant = false) => {
      const resource = API + '/sharing' + target, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(entry.url + resource, { method, headers: {
        authorization: token, ...(body ? { 'content-type': 'application/json' } : {}),
        ...(signer ? { 'x-agent-net-authorization': signer.header(method, resource, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(visitor, method, resource, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const hostUplink = await host.connect(); set.uplinks.push(hostUplink);
    expect((await call('/provider-shares/linked', 'POST', { shareId: 'v1-cluster-share' }, 'Bearer unit-owner', host)).status).toBe(200);
    const connectGuest = async () => {
      const submitted = await call('/transport', 'POST', { kind: 'provider-share', resourceId: 'v1-cluster-share', memberId: 'v1-member-1',
        signingKey: visitor.signingKey, transportKey: visitor.transportKey }, 'Bearer unit-guest', undefined, true);
      expect(submitted.body.status).toBe('pending');
      await vi.waitFor(() => expect(hostUplink.delegationRequests.some(r => r.id === submitted.body.id)).toBe(true));
      const requested = hostUplink.delegationRequests.find(r => r.id === submitted.body.id)!;
      const delegation = await host.acceptDelegationRequest(requested, () => undefined);
      const guest = new AgentNetClient(entry.url, visitor, set.certificates.owner, set.rootPublicKey, delegation);
      const uplink = await guest.connect(); set.uplinks.push(uplink);
      return { guest, uplink };
    };
    const first = await connectGuest();
    const closedUnlink = once(first.uplink, 'close');
    expect((await call('/provider-shares/linked/v1-cluster-share/remove', 'POST', {}, 'Bearer unit-owner', host)).body).toEqual({ removed: true });
    expect(await closedUnlink).toEqual([4410, expect.any(String), undefined]);
    await expect(first.guest.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
    expect((await call('/provider-shares/linked', 'POST', { shareId: 'v1-cluster-share' }, 'Bearer unit-owner', host)).status).toBe(200);
    const again = await connectGuest();
    const closedHandoff = once(again.uplink, 'close');
    expect((await call('/provider-shares/linked', 'POST', { shareId: 'v1-cluster-share' }, 'Bearer unit-second', second)).status).toBe(200);
    expect(await closedHandoff).toEqual([4410, expect.any(String), undefined]);
    await expect(again.guest.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
  });
});

describe('replicated official relay: configuration', () => {
  it('refuses to start a replica without an explicit shared attachment directory', async () => {
    const set = await replicaSet({ mediaDir: undefined });
    await expect(set.start('replica-a')).rejects.toThrow('CLUSTER_MEDIA_DIR_REQUIRED');
  });
  it('lets a backend check member URLs through the package entry before publishing them', () => {
    expect(checkMemberUrl('http://10.0.0.7:3348/').host).toBe('10.0.0.7:3348');
    for (const bad of ['not a url', 'ftp://10.0.0.7/', 'http://user:pass@10.0.0.7/', 'http://10.0.0.7/path', 'http://10.0.0.7/?q=1'])
      expect(() => checkMemberUrl(bad), bad).toThrow('INVALID_CLUSTER_URL');
  });
});

describe('replicated official relay: ownerless networks', () => {
  it('closes sessions and refuses the network once the joined replica finds no owner in its member list', async () => {
    const set = await replicaSet();
    const a = await set.start('replica-a');
    await set.enroll(a, 'owner');
    const uplink = await set.client(a, 'owner').connect(); set.uplinks.push(uplink);
    const closed = once(uplink, 'close');
    await set.backend.leave('replica-a');
    expect((await closed)[0]).toBe(1012);
    await expect(set.client(a, 'owner').connect()).rejects.toThrow('AGENT_NET_UPGRADE_503');
    await expect(set.client(a, 'owner').directory()).rejects.toMatchObject({ status: 503, code: 'REPLICA_UNAVAILABLE' });
    await set.backend.join({ id: 'replica-a', url: a.url });
    await vi.waitFor(async () => { const again = await set.client(a, 'owner').connect(); set.uplinks.push(again); });
  });
});

describe('replicated official relay: retryable write outages', () => {
  it('answers 503 CLUSTER_STATE_UNAVAILABLE, not 500, when a write cannot be committed, and recovers', async () => {
    const set = await replicaSet();
    const a = await set.start('replica-a');
    await set.enroll(a, 'owner');
    const commit = set.backend.commit.bind(set.backend);
    const spy = vi.spyOn(set.backend, 'commit').mockImplementation(async input => {
      if (input.writes.length) throw new Error('unit backend down');
      return commit(input);
    });
    await expect(set.client(a, 'owner').request('PATCH', '/devices/owner', { name: 'Desk' }))
      .rejects.toMatchObject({ status: 503, code: 'CLUSTER_STATE_UNAVAILABLE' });
    spy.mockRestore();
    expect(await set.client(a, 'owner').request('PATCH', '/devices/owner', { name: 'Desk' })).toMatchObject({ name: 'Desk' });
  });

  it('allows up to 512 active grants per host before returning 429 GRANT_LIMIT', async () => {
    expect(MAX_ACTIVE_GRANTS_PER_HOST).toBe(512);
    const set = await replicaSet();
    const a = await set.start('replica-a');
    await set.enroll(a, 'owner');
    const client = set.client(a, 'owner');
    const guest = generateIdentity('g');
    const makeDelegation = (i: number) => createDelegation(client.identity, client.certificate, {
      kind: 'provider-share', resourceId: 's', guest,
      scope: { memberId: 'm' + i, memberVersion: 1, guestSubject: 'u' },
    });
    const seedGrants = async (from: number, to: number) => {
      const key = 'network:' + NETWORK;
      const entry = (await set.backend.snapshot()).find(item => item.key === key)!;
      const net = structuredClone(entry.value as { grants: Record<string, { delegation: ReturnType<typeof makeDelegation>; revokedAt: null }> });
      for (let i = from; i < to; i++) {
        const delegation = makeDelegation(i);
        net.grants[delegation.id] = { delegation, revokedAt: null };
      }
      expect((await set.backend.commit({ origin: 'test-seed', expected: { [key]: entry.version }, writes: [{ key, value: net }] })).ok).toBe(true);
      await new Promise(resolve => setImmediate(resolve));
    };
    const postGrant = (i: number) => client.request('POST', '/grants', { delegation: makeDelegation(i) });

    await seedGrants(0, 128);
    await expect(postGrant(128)).resolves.toMatchObject({ guestRelayId: expect.stringMatching(/^guest:/) });

    await seedGrants(129, MAX_ACTIVE_GRANTS_PER_HOST - 1);
    await expect(postGrant(MAX_ACTIVE_GRANTS_PER_HOST - 1)).resolves.toMatchObject({ guestRelayId: expect.stringMatching(/^guest:/) });
    await expect(postGrant(MAX_ACTIVE_GRANTS_PER_HOST)).rejects.toMatchObject({ status: 429, code: 'GRANT_LIMIT' });
    const directory = await client.request<{ delegations: unknown[] }>('GET', '/directory');
    expect(directory.delegations).toHaveLength(MAX_ACTIVE_GRANTS_PER_HOST);
    expect(Buffer.byteLength(JSON.stringify(directory))).toBeLessThan(MAX_CONTROL_BYTES);
  });

  it('admits up to 128 pending linked-share guests with race recheck and delivers all of them within the 128-item directory frame', async () => {
    expect(MAX_LINKED_SHARE_PENDING_GUESTS).toBe(128);
    expect(MAX_DIRECTORY_DELEGATION_REQUESTS).toBe(128);
    const clock = Date.now();
    const actor = (token: string) => token === 'Bearer unit-owner' ? { accountId: 'owner-account', deviceId: 'owner' }
      : token === 'Bearer impostor' ? { accountId: 'impostor-account', deviceId: 'guest-device-0' }
      : /^Bearer guest-\d+$/.test(token) ? { accountId: 'guest-account', deviceId: 'guest-device-' + token.slice(13) } : null;
    const set = await replicaSet({ now: () => clock, sharing: {
      async authenticate(req) {
        const found = actor(String(req.headers.authorization));
        if (!found) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected');
        return { ...found, networkId: NETWORK };
      },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify() { return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    const a = await set.start('replica-a');
    await set.enroll(a, 'owner');
    const host = set.client(a, 'owner');
    const guests = new Map<string, Identity>();
    const call = async (target: string, method: string, input: unknown, token = 'Bearer unit-owner',
      signer?: AgentNetClient, applicant?: Identity) => {
      const resource = API + target, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(a.url + resource, { method, headers: { authorization: token, ...(body ? { 'content-type': 'application/json' } : {}),
        ...(signer ? { 'x-agent-net-authorization': signer.header(method, resource, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(applicant, method, resource, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const ask = (n: number, fresh = false) => {
      const identity = !fresh && guests.get(String(n)) || generateIdentity('guest-device-' + n);
      guests.set(String(n), identity);
      return call('/sharing/transport', 'POST', { kind: 'provider-share', resourceId: 'v1-share', memberId: 'v1-member-' + n,
        signingKey: identity.signingKey, transportKey: identity.transportKey }, 'Bearer guest-' + n, undefined, identity);
    };
    expect((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share' }, 'Bearer unit-owner', host)).status).toBe(200);
    expect((await ask(0)).status).toBe(200);
    const firstDir = await host.request<{ delegationRequests: DelegationRequest[] }>('GET', '/directory');
    const memberVersion = firstDir.delegationRequests[0].scope.memberVersion;
    await host.acceptDelegationRequest(firstDir.delegationRequests[0], () => undefined);
    const impostor = generateIdentity('guest-device-0');
    expect((await call('/sharing/transport', 'POST', { kind: 'provider-share', resourceId: 'v1-share', memberId: 'v1-member-0',
      signingKey: impostor.signingKey, transportKey: impostor.transportKey }, 'Bearer impostor', undefined, impostor)).status).toBe(200);
    expect((await ask(1)).status).toBe(200);
    const reqKey = 'delegationRequests';
    const reqEntry = (await set.backend.snapshot()).find(item => item.key === reqKey)!;
    const requests = structuredClone(reqEntry.value as DelegationRequest[]);
    for (let n = 2; n < MAX_LINKED_SHARE_PENDING_GUESTS - 1; n++) {
      const key = (tag: number) => { const b = Buffer.alloc(32, tag); b.writeUInt32BE(n, 0); return b.toString('base64url'); };
      requests.push({
        id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        kind: 'provider-share', resourceId: 'v1-share', hostDeviceId: 'owner', networkId: NETWORK,
        scope: { memberId: 'v1-member-' + n, guestSubject: 'guest-account', memberVersion },
        guestDeviceId: 'guest-device-' + n, guestSigningKey: key(3), guestTransportKey: key(4),
        requestedAt: clock, expiresAt: clock + 30 * 60_000,
      });
    }
    expect((await set.backend.commit({ origin: 'test-seed', expected: { [reqKey]: reqEntry.version }, writes: [{ key: reqKey, value: requests }] })).ok).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    const raced = await Promise.all([ask(MAX_LINKED_SHARE_PENDING_GUESTS), ask(MAX_LINKED_SHARE_PENDING_GUESTS + 1)]);
    expect(raced.map(r => r.status).sort()).toEqual([200, 429]);
    const winner = raced.find(r => r.status === 200)!;
    expect(raced.find(r => r.status === 429)?.body).toMatchObject({ error: { code: 'TOO_MANY_REQUESTS' } });
    expect((await ask(MAX_LINKED_SHARE_PENDING_GUESTS + 2)).status).toBe(429);
    expect((await ask(0)).status).toBe(200);
    expect((await ask(0, true)).status).toBe(429);
    expect((await ask(1)).status).toBe(200);
    const fullDir = await host.request<{ delegationRequests: DelegationRequest[] }>('GET', '/directory');
    expect(fullDir.delegationRequests).toHaveLength(MAX_DIRECTORY_DELEGATION_REQUESTS);
    expect(fullDir.delegationRequests.some(r => r.id === winner.body.id)).toBe(true);
    expect((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share-2' }, 'Bearer unit-owner', host)).status).toBe(200);
    const share2Guest = generateIdentity('guest-device-200');
    const askShare2 = () => call('/sharing/transport', 'POST', { kind: 'provider-share', resourceId: 'v1-share-2', memberId: 'v1-member-200',
      signingKey: share2Guest.signingKey, transportKey: share2Guest.transportKey }, 'Bearer guest-200', undefined, share2Guest);
    expect((await askShare2()).status).toBe(429);
    const guest1Req = fullDir.delegationRequests.find(r => r.guestDeviceId === 'guest-device-1')!;
    await host.acceptDelegationRequest(guest1Req, () => undefined);
    const share2Admitted = await askShare2();
    expect(share2Admitted.status).toBe(200);
    const afterSignDir = await host.request<{ delegationRequests: DelegationRequest[] }>('GET', '/directory');
    expect(afterSignDir.delegationRequests).toHaveLength(MAX_DIRECTORY_DELEGATION_REQUESTS);
    expect(afterSignDir.delegationRequests.some(r => r.id === share2Admitted.body.id)).toBe(true);
  });
});

describe('replicated official relay: write contention', () => {
  it('commits a single write while another replica keeps writing the same document', async () => {
    vi.useFakeTimers();
    let seed = 1;
    vi.spyOn(Math, 'random').mockImplementation(() => (seed = seed * 16_807 % 2_147_483_647) / 2_147_483_647);
    const base = createMemoryRelayCluster();
    const leg = () => new Promise(resolve => setTimeout(resolve, 1));
    const backend: RelayClusterBackend = { ...base, async commit(input) { await leg(); const result = await base.commit(input); await leg(); return result; } };
    const [busy, single] = await Promise.all([ClusterStore.open(backend, 'busy'), ClusterStore.open(backend, 'single')]);
    let stop = false;
    const writer = (async () => {
      for (let n = 0; !stop; n++) await busy.transaction((state) => { state.primaryNetworkId = 'busy-' + n; });
    })();
    await vi.advanceTimersByTimeAsync(7);
    const outcome = single.transaction((state) => { state.primaryNetworkId = 'single'; })
      .then(() => 'committed', (error: Error) => error.message).finally(() => { stop = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await outcome).toBe('committed');
    await writer;
    busy.close(); single.close();
  });
  it('keeps sharing-document fields another build added when this replica writes the document', async () => {
    const backend = createMemoryRelayCluster();
    const [newer, older] = await Promise.all([ClusterStore.open(backend, 'newer'), ClusterStore.open(backend, 'older')]);
    const linked = { shareId: 'v1-share', networkId: NETWORK, hostDeviceId: 'owner', ownerAccountId: 'owner-account', linkedAt: 1, generation: 1 };
    await newer.sharingStorage().transaction(async (draft) => { draft.linkedShares = [linked]; });
    await older.sharingStorage().transaction(async (draft) => { draft.bindings.push({ kind: 'shared-task', resourceId: 'task', networkId: NETWORK }); });
    await newer.synchronize(['sharing']);
    expect(newer.sharingStorage().read()).toMatchObject({ linkedShares: [linked], bindings: [{ resourceId: 'task' }] });
    expect((await backend.snapshot()).find(entry => entry.key === 'sharing')?.value).toMatchObject({ linkedShares: [linked] });
    newer.close(); older.close();
  });
});

describe('replicated official relay: sweep ownership', () => {
  it('broadcasts offline and writes lastSeenAt only from the owning replica on sweep disconnect, and skips 1012 handoff', async () => {
    const start = Date.now();
    let clock = start;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const set = await replicaSet({ now: () => clock });
      await set.start('replica-a');
      await set.start('replica-b');
      const { home, entry, homeId } = set.roles();
      const nonOwnerId = set.backend.members().find(m => m.id !== homeId)!.id;
      await set.enroll(entry, 'owner');
      await set.enroll(entry, 'member');

      const ownerClient = set.client(home, 'owner');
      const memberClient = set.client(home, 'member');
      const memberLink = await memberClient.connect();
      set.uplinks.push(memberLink);
      const memberAnnounced = once(memberLink, 'directory');
      memberLink.presence(true, ['files']);
      await memberAnnounced;

      clock += 5_000;
      const ownerLink = await ownerClient.connect();
      set.uplinks.push(ownerLink);
      const ownerAnnounced = once(ownerLink, 'directory');
      ownerLink.presence(true, ['files']);
      await ownerAnnounced;
      await vi.waitFor(() => expect(ownerLink.devices.find(d => d.certificate.deviceId === 'member')?.online).toBe(true));

      const commits: Array<{ origin: string; keys: string[] }> = [];
      const origCommit = set.backend.commit.bind(set.backend);
      vi.spyOn(set.backend, 'commit').mockImplementation(async (input) => {
        if (input.writes.length > 0) {
          commits.push({ origin: input.origin, keys: input.writes.map(w => w.key) });
        }
        return origCommit(input);
      });

      const offlineViews: boolean[] = [];
      ownerLink.on('directory', () => {
        const m = ownerLink.devices.find(d => d.certificate.deviceId === 'member');
        if (m) offlineViews.push(m.online);
      });

      const closed = once(memberLink, 'close');
      clock = start + 90_001;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await closed)[0]).toBe(1001);
      await vi.waitFor(() => expect(offlineViews).toEqual([false]));
      await vi.waitFor(async () => {
        const list = await ownerClient.directory();
        expect(list.find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(start + 90_001);
      });
      expect(commits.some(c => c.origin.includes(nonOwnerId))).toBe(false);
      expect(commits.filter(c => c.origin.includes(homeId) && c.keys.includes('network:' + NETWORK))).toHaveLength(1);

      const commitsBeforeMove = commits.length;
      const movedClose = once(ownerLink, 'close');
      const takeoverId = set.joinerTakingOver('replica-takeover-');
      await set.start(takeoverId);
      expect((await movedClose)[0]).toBe(1012);
      clock += 10_000;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(commits.length).toBe(commitsBeforeMove);
      expect(offlineViews).toEqual([false]);
    } finally { vi.useRealTimers(); }
  });

  it('logs the last-seen stage and code when the owning replica cannot commit a sweep disconnect', async () => {
    let clock = Date.now();
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const record = (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const set = await replicaSet({ now: () => clock, logger: { info: record, warn: record, error: record } });
      await set.start('replica-a');
      await set.start('replica-b');
      const { home } = set.roles();
      await set.enroll(home, 'member');
      const link = await set.client(home, 'member').connect();
      set.uplinks.push(link);
      const published = once(link, 'directory');
      link.presence(true, ['files']);
      await published;

      vi.spyOn(set.backend, 'commit').mockImplementationOnce(async () => { throw new Error('/private/relay-secret'); });
      const closed = once(link, 'close');
      clock += 90_001;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await closed)[0]).toBe(1001);

      await vi.waitFor(() => expect(logged.filter(entry => entry.message === 'agent-net state cleanup failed'))
        .toEqual([{ fields: { stage: 'last-seen', code: 'STATE_UNAVAILABLE' }, message: 'agent-net state cleanup failed' }]));
      expect(JSON.stringify(logged)).not.toContain('relay-secret');
    } finally { vi.useRealTimers(); }
  });
});
