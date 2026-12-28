import { afterEach, expect, it, vi } from 'vitest';
import dgram from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { performance as hooks } from 'node:perf_hooks';
import { createLocalJWKSet, SignJWT } from 'jose';
import { createAgentNetSharingAuth } from '@cindy/agent-net-relay/sharing-auth';
import { createPrivateNetwork, startAgentNetRelay, generateIdentity, createJoinRequest, approveJoin, createDelegation, issueCertificate, signature } from '@cindy/agent-net-relay';
import { notificationKeyPayload, delegationPayload, MAX_GRANT_LIFETIME_MS, type DeviceView } from '@cindy/agent-net-protocol';
import { AgentNetClient, createDelegationApprover, submitJoin, uploadEncryptedMedia, openEncryptedMedia } from '@cindy/agent-net-relay/client';
import { DeviceLinkClient, PROTOCOL_VERSION, issueRelayDeviceCert, sharedTaskHostPeer, providerShareHostPeer,
  sharedTaskGuestPeer, providerShareGuestPeer, isSharedTaskAttachment, buildAttachmentOssRef, type Envelope, type InvokePayload } from '@cindy/device-link';
import { authorizeSharedTaskOperation, createProviderShareApi, createSharedTaskApi, probeSharedTaskHost } from '@cindy/device-link';
import { AgentNetSharingClient } from '../sharingClient.js';
import { AgentNetSharingTransport } from '../sharingTransport.js';
import { grantAgentNetSharingExecutor, revokeAgentNetSharingExecutor, checkAgentNetSharingExecutor } from '../sharingExecutors.js';
import { buildAgentNetMediaKey } from '@cindy/agent-net-protocol';
import { verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { initializeRelay, startRelayServer, createDeviceCredential, hashSecret } from '@cindy/device-link-relay';
import { AgentNetSocket } from '../socket.js';
import { SessionLanes } from '../session/lanes.js';
import { AgentNetWorkerSocket, type AgentNetAppSocket } from '../workerSocket.js';
import { startRelayGateway } from '../gateway.js';
import { StunClient } from '../stun.js';
import { createCoreTransport } from '../transport.js';
import { Connection, Endpoint, type RecvStream } from '@cindy/agent-net-core/node';
import { LanDiscovery } from '../lan.js';
import { ChannelEvents, type PeerChannel, type UdpRebindReason } from '../types.js';
import WebSocket, { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

const cleanup: Array<() => Promise<unknown> | void> = [];
const defaultHostAuthorizes = (request: import('@cindy/agent-net-protocol').DelegationRequest) => request.scope.guestSubject === 'guest-account';
let hostAuthorizes: (request: import('@cindy/agent-net-protocol').DelegationRequest) => boolean = defaultHostAuthorizes;
afterEach(async () => { hostAuthorizes = defaultHostAuthorizes; for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function network(udp: boolean, ingress?: 'gateway', isolated = false, scoped = false,
  sharing?: import('@cindy/agent-net-relay').RelayOptions['sharing'],
  identities?: { owner: ReturnType<typeof generateIdentity>; member: ReturnType<typeof generateIdentity> }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-socket-'));
  cleanup.push(async () => {
    if (!path.resolve(directory).startsWith(path.join(tmpdir(), 'cindy-agent-net-socket-'))) throw new Error('UNSAFE_TEST_DIRECTORY');
    await rm(directory, { recursive: true, force: true });
  });
  const owner = identities?.owner ?? generateIdentity('a-host');
  const { root, bootstrap } = createPrivateNetwork('test network', owner);
  if (sharing) bootstrap.ownerCertificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: 'owner-account', identity: owner, role: 'owner' });
  const notifications: Array<{ ciphertext: string }> = [];
  const relay = await startAgentNetRelay({ dataDir: directory, bootstrap, udpPort: 0,
    ...(sharing ? { sharing } : {}),
    ...(isolated ? { notify: async (value: { ciphertext: string }) => { notifications.push(value); } } : {}) });
  cleanup.push(() => relay.close());
  let base = relay.url, legacyClient: DeviceLinkClient | undefined;
  if (ingress) {
    const legacyDir = path.join(directory, 'legacy');
    const credential = createDeviceCredential().credential;
    const relayId = '11111111-1111-4111-8111-111111111111';
    const cert = issueRelayDeviceCert(nodeRelayAuthCrypto, root.export({ format: 'jwk' }).d!, {
      relayId, deviceId: owner.deviceId, publicKey: bootstrap.rootPublicKey, role: 'owner', issuedAt: Date.now(),
    });
    await initializeRelay({ dataDir: legacyDir, name: 'test', relayId, ownerUserId: bootstrap.ownerCertificate.subject,
      ownerDeviceId: owner.deviceId, ownerDeviceName: 'Legacy', ownerCredentialHash: hashSecret(credential), ownerPublicKey: bootstrap.rootPublicKey, ownerCert: cert });
    const legacy = await startRelayServer({ dataDir: legacyDir });
    cleanup.push(() => legacy.close()); base = legacy.localUrl;
    if (ingress === 'gateway') {
      const gateway = await startRelayGateway({ host: '127.0.0.1', port: 0, legacyUrl: legacy.localUrl, agentNetUrl: relay.url });
      cleanup.push(() => gateway.close()); base = 'http://127.0.0.1:' + gateway.port;
    }
    legacyClient = new DeviceLinkClient({ getWsUrl: () => base.replace(/^http/, 'ws') + '/api/device-link/ws',
      getToken: async () => credential, authorizationScheme: 'CindyRelay',
      getHello: () => ({ deviceName: 'Legacy', platform: 'test', appVersion: 'test', remoteControlEnabled: true, busy: false }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }), logger: { debug() {}, info() {}, warn() {}, error() {} } });
    cleanup.push(() => legacyClient!.stop()); legacyClient.start(); await legacyClient.waitUntilOnline(3000);
    const directoryResponse = await fetch(base + '/api/device-link/devices', { headers: { authorization: 'CindyRelay ' + credential } });
    expect(directoryResponse.ok).toBe(true);
    expect((await fetch(base + '/api/agent-net/directory', { headers: { authorization: 'CindyRelay ' + credential } })).status).toBe(401);
  }
  const a = new AgentNetClient(base, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const member = identities?.member ?? generateIdentity('b-controller');
  const code = await a.request<{ joinCode: string }>('POST', '/join-codes');
  const join = createJoinRequest(member, bootstrap.networkId, code.joinCode, 'Controller', 'test-only-pairing-secret');
  await submitJoin(base, join);
  const certificate = approveJoin(root, join, 'test-only-pairing-secret', bootstrap.ownerCertificate.subject);
  await a.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate });
  const b = new AgentNetClient(base, member, certificate, bootstrap.rootPublicKey);
  const httpCalls: string[] = [], directories = new Map<string, DeviceView[]>();
  for (const api of [a, b]) api.transport.fetch = async (input, init) => {
    httpCalls.push((init?.method ?? 'GET') + ' ' + input);
    return fetch(input, init);
  };
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
  const captured: Buffer[] = [];
  const relayCloses: Array<{ deviceId: string; code: number; grant?: Pick<import('@cindy/agent-net-protocol').Delegation, 'id' | 'expiresAt'> }> = [];
  const sockets: AgentNetAppSocket[] = [];
  const udpTraffic = new Map<string, () => { sent: number; received: number }>();
  const make = (api: AgentNetClient, remoteControlEnabled: boolean) => {
    const approvals = sharing && !api.delegation ? createDelegationApprover(api, () => undefined,
      async request => hostAuthorizes(request)) : undefined;
    if (approvals) cleanup.push(() => approvals.close());
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://local-node.invalid',
      getToken: async () => 'local-node-marker',
      getHello: () => ({ deviceName: api.identity.deviceId, platform: 'test', appVersion: 'test', remoteControlEnabled, busy: false }),
      createWebSocket: async () => {
        const traffic = new BigUint64Array(new SharedArrayBuffer(16));
        if (!isolated) udpTraffic.set(api.identity.deviceId, () => ({
          sent: Number(Atomics.load(traffic, 0)), received: Number(Atomics.load(traffic, 1)),
        }));
        const socket = await (isolated ? AgentNetWorkerSocket : AgentNetSocket).open({
          workerFile: new URL('../../dist/node-worker.mjs', import.meta.url),
          client: api, userId: bootstrap.ownerCertificate.subject, module, udp, bindAddress: '127.0.0.1', lanDiscovery: false, scoped,
          stunServers: ['127.0.0.1:' + relay.udpAddress!.port],
          udpTraffic: traffic,
          observeUdpTraffic: read => {
            udpTraffic.set(api.identity.deviceId, read);
            return () => { if (udpTraffic.get(api.identity.deviceId) === read) udpTraffic.delete(api.identity.deviceId); };
          },
          onDirectory: values => { directories.set(api.identity.deviceId, values); },
          onDelegationRequests: values => approvals?.update(values),
          onRelayClosed: (code, _serverReason, _localReason, grant) => { relayCloses.push({ deviceId: api.identity.deviceId, code, grant }); },
          tap: (data) => captured.push(Buffer.from(data)),
        });
        if (isolated) expect(socket.certificateFor('a-host')?.signature).toBe(bootstrap.ownerCertificate.signature);
        sockets.push(socket); return socket;
      },
      timing: { requestTimeoutMs: 4000, pingIntervalMs: 1000, reconnectBaseMs: 20, reconnectMaxMs: 100 },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    cleanup.push(() => client.stop()); client.start(); return client;
  };
  const host = make(a, true), controller = make(b, false);
  await Promise.all([host.waitUntilOnline(3000), controller.waitUntilOnline(3000)]);
  return { relay, host, controller, sockets, captured, relayCloses, legacyClient, a, b, bootstrap, root, module, make, httpCalls, notifications, directories, udpTraffic };
}
const openPayload = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' };
function serve(host: DeviceLinkClient) {
  host.onFrame((env) => {
    if (!env.src || !env.id) return;
    if (env.kind === 'link-open') { host.sendLinkAccept(env.src, env.id, { appVersion: 'test', allowlistHash: 'test' }); return; }
    if (env.kind === 'invoke') {
      const { channel, args } = env.payload as InvokePayload;
      host.sendInvokeResult(env.src, env.id, { ok: true, result: channel === 'test:large' ? 'confidential-result-'.repeat(160000) : args[0] });
    }
  });
}
it('keeps the first link-open on the confirmed route when simultaneous opens merge', async () => {
  const keys = [generateIdentity(), generateIdentity()].sort((a, b) =>
    Buffer.compare(Buffer.from(a.transportKey, 'base64url'), Buffer.from(b.transportKey, 'base64url')));
  const f = await network(false, undefined, false, false, undefined, {
    owner: { ...keys[0], deviceId: 'a-host' }, member: { ...keys[1], deviceId: 'b-controller' },
  });
  f.host.stop(); f.controller.stop();
  let release = false;
  const held: Array<{ bytes: Uint8Array; send(): void }> = [];
  const admissions: Array<() => void> = [];
  const open = AgentNetSocket.openWithBindings;
  const intercepted = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(function (options) {
    return open.call(AgentNetSocket, { ...options, bindings: { ...options.bindings,
      createTransport: request => options.bindings.createTransport({ ...request,
        onIncoming(channel) {
          if (options.client.identity.deviceId === 'b-controller') admissions.push(() => request.onIncoming(channel));
          else request.onIncoming(channel);
        },
        ...(request.relay && options.client.identity.deviceId === 'b-controller' ? { relay: { ...request.relay,
          uplink: { ...request.relay.uplink, send(id, data) {
            if (!release || data[0] === 0x82) {
              const bytes = data.slice(); held.push({ bytes, send: () => request.relay!.uplink.send(id, bytes) });
            } else request.relay!.uplink.send(id, data);
          } },
        } } : {}),
      }),
    } });
  });
  cleanup.push(() => intercepted.mockRestore());
  const options = { userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false, lanDiscovery: false };
  const host = await AgentNetSocket.open({ ...options, client: f.a });
  cleanup.push(() => host.close());
  const controller = await AgentNetSocket.open({ ...options, client: f.b });
  cleanup.push(() => controller.close());
  await vi.waitFor(() => expect(host.knowsPeer('b-controller')).toBe(true));
  const hostDial = host.dial('b-controller');
  void hostDial.catch(() => undefined);
  await vi.waitFor(() => expect(held.some(packet => packet.bytes[0] === 0x82)).toBe(true));
  const controllerDial = controller.dial('a-host');
  void controllerDial.catch(() => undefined);
  for (const admit of admissions.splice(0)) admit();
  const business = (socket: AgentNetSocket, remoteControlEnabled: boolean) => {
    const client = new DeviceLinkClient({ getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'local-node-marker',
      getHello: () => ({ deviceName: socket.deviceId, platform: 'test', appVersion: 'test', remoteControlEnabled, busy: false }),
      createWebSocket: () => { setImmediate(() => socket.emit('open')); return socket; },
      timing: { requestTimeoutMs: 4000 }, logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    cleanup.push(() => client.stop()); client.start(); return client;
  };
  const hostClient = business(host, true), controllerClient = business(controller, false);
  await Promise.all([hostClient.waitUntilOnline(3000), controllerClient.waitUntilOnline(3000)]);
  serve(hostClient);
  const sent = vi.spyOn(controller, 'send');
  cleanup.push(() => sent.mockRestore());
  const opening = controllerClient.openLink('a-host', openPayload);
  void opening.catch(() => undefined);
  await vi.waitFor(() => expect(sent.mock.calls.some(([text]) => JSON.parse(text).kind === 'link-open')).toBe(true));
  await vi.waitFor(() => expect(held.some(packet => packet.bytes[0] === 0x81)).toBe(true));
  release = true;
  for (const packet of held.splice(0)) if (packet.bytes[0] !== 0x82) packet.send();
  await Promise.all([hostDial, controllerDial]);
  await opening;
  expect(await controllerClient.invoke('a-host', { channel: 'test:echo', args: ['confirmed first route'] }))
    .toMatchObject({ ok: true, result: 'confirmed first route' });
});
it.each(['buffered', 'in-flight'] as const)('accepts the first link-open %s on the losing simultaneous-dial channel', async mode => {
  const f = await network(false); f.host.stop(); f.controller.stop();
  const incoming = new Map<string, Array<{ admit(): void; connection: Connection }>>();
  let holdPeerData = false;
  const heldDatagrams: Array<() => void> = [];
  const open = AgentNetSocket.openWithBindings;
  const intercepted = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(function (options) {
    return open.call(AgentNetSocket, { ...options, bindings: { ...options.bindings,
      createTransport: request => options.bindings.createTransport({ ...request,
        ...(request.relay && options.client.identity.deviceId === 'b-controller' ? { relay: { ...request.relay,
          uplink: { ...request.relay.uplink, send(id, data) {
            if (holdPeerData && data.byteLength > 128) {
              const bytes = data.slice();
              heldDatagrams.push(() => request.relay!.uplink.send(id, bytes));
            } else request.relay!.uplink.send(id, data);
          } },
        } } : {}),
        onIncoming(channel) {
          const pending = incoming.get(options.client.identity.deviceId) ?? [];
          pending.push({ admit: () => request.onIncoming(channel), connection: (channel as unknown as { connection: Connection }).connection });
          incoming.set(options.client.identity.deviceId, pending);
        },
      }),
    } });
  });
  cleanup.push(() => intercepted.mockRestore());
  const bytes = vi.spyOn(ChannelEvents.prototype, 'data');
  cleanup.push(() => bytes.mockRestore());
  const options = { userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false, lanDiscovery: false };
  const host = await AgentNetSocket.open({ ...options, client: f.a });
  cleanup.push(() => host.close());
  const controller = await AgentNetSocket.open({ ...options, client: f.b });
  cleanup.push(() => controller.close());
  await vi.waitFor(() => expect(host.knowsPeer('b-controller')).toBe(true));
  await host.dial('b-controller');
  await controller.dial('a-host');
  await vi.waitFor(() => {
    expect(incoming.get('a-host')).toHaveLength(1);
    expect(incoming.get('b-controller')).toHaveLength(1);
    expect(host.pathTo('b-controller')).toBe('relay');
    expect(controller.pathTo('a-host')).toBe('relay');
  });
  const business = (socket: AgentNetSocket, remoteControlEnabled: boolean) => {
    const client = new DeviceLinkClient({ getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'local-node-marker',
      getHello: () => ({ deviceName: socket.deviceId, platform: 'test', appVersion: 'test', remoteControlEnabled, busy: false }),
      createWebSocket: () => { setImmediate(() => socket.emit('open')); return socket; },
      timing: { requestTimeoutMs: 4000 }, logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    cleanup.push(() => client.stop()); client.start(); return client;
  };
  const hostClient = business(host, true), controllerClient = business(controller, false);
  await Promise.all([hostClient.waitUntilOnline(3000), controllerClient.waitUntilOnline(3000)]);
  serve(hostClient);
  const losing = incoming.get('a-host')![0];
  await vi.waitFor(() => expect(losing.connection.drained).toBe(true));
  holdPeerData = mode === 'in-flight';
  const opening = controllerClient.openLink('a-host', openPayload);
  if (mode === 'buffered') {
    await vi.waitFor(() => expect(bytes.mock.calls.some(([chunk]) => Buffer.from(chunk).includes(Buffer.from('link-open')))).toBe(true));
  } else {
    await vi.waitFor(() => expect(heldDatagrams.length).toBeGreaterThan(0));
    expect(bytes.mock.calls.some(([chunk]) => Buffer.from(chunk).includes(Buffer.from('link-open')))).toBe(false);
  }
  losing.admit();
  incoming.get('b-controller')![0].admit();
  if (mode === 'in-flight') {
    // real-wait: model a packet arriving after local FIN/ACK completion, while
    await new Promise(resolve => setTimeout(resolve, 50));
    await vi.waitFor(() => expect(losing.connection.closed || losing.connection.drained).toBe(true));
    expect(bytes.mock.calls.some(([chunk]) => Buffer.from(chunk).includes(Buffer.from('link-open')))).toBe(false);
    holdPeerData = false;
    for (const release of heldDatagrams.splice(0)) release();
  }
  await opening;
  expect(await controllerClient.invoke('a-host', { channel: 'test:echo', args: ['first handshake survived'] }))
    .toMatchObject({ ok: true, result: 'first handshake survived' });
});
it.each(['gateway'] as const)('serves real V1 and encrypted V2 clients on one origin with isolated auth (%s)', async (ingress) => {
  const f = await network(false, ingress); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['same-origin-v2'] })).toMatchObject({ ok: true, result: 'same-origin-v2' });
  expect(f.legacyClient?.getStatus()).toBe('online');
});
it.each([false, true])('runs existing RPC and multi-megabyte results through certified V2 peers (UDP=%s)', async (udp) => {
  const f = await network(udp); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const controller = f.sockets.find((s) => s.deviceId === 'b-controller')!;
  const host = f.sockets.find((s) => s.deviceId === 'a-host')!;
  if (udp) {
    controller.setPeerPathPreference!('a-host', 'relay');
    await vi.waitFor(() => {
      expect(controller.pathTo('a-host')).toBe('relay');
      expect(host.pathTo('b-controller')).toBe('relay');
    }, { timeout: 5_000 });
  } else {
    await vi.waitFor(() => {
      expect(controller.peerSnapshot('a-host')).toMatchObject({ path: 'relay', peerRelayVia: 'websocket' });
      expect(host.peerSnapshot('b-controller')).toMatchObject({ path: 'relay', peerRelayVia: 'websocket' });
    });
  }
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['private-business-value-0123456789'] })).toMatchObject({ ok: true, result: 'private-business-value-0123456789' });
  const socketCount = f.sockets.length;
  const large = await f.controller.invoke('a-host', { channel: 'test:large', args: [] }, 30_000);
  expect(large.ok && String(large.result).length).toBe('confidential-result-'.length * 160000);
  expect(f.sockets).toHaveLength(socketCount);
  expect(f.captured.length).toBeGreaterThan(100);
  if (udp) {
    controller.setPeerPathPreference!('a-host', 'direct');
    await vi.waitFor(() => {
      expect(controller.pathTo('a-host')).toBe('direct');
      expect(host.pathTo('b-controller')).toBe('direct');
    }, { timeout: 5_000 });
    await f.relay.close();
    const read = f.udpTraffic.get('a-host')!;
    const before = read();
    const message = randomBytes(4096).toString('base64');
    expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: [message] })).toMatchObject({ ok: true, result: message });
    expect(await f.controller.invoke('a-host', { channel: 'test:large', args: [] }, 30_000))
      .toMatchObject({ ok: true, result: 'confidential-result-'.repeat(160000) });
    expect(read().sent - before.sent).toBeGreaterThanOrEqual('confidential-result-'.length * 160000);
    expect(read().received - before.received).toBeGreaterThanOrEqual(4096);
    expect(f.sockets).toHaveLength(socketCount);
  }
  expect(f.captured.some((bytes) => bytes.includes(Buffer.from('private-business-value-0123456789')) || bytes.includes(Buffer.from('confidential-result-')))).toBe(false);
}, 75_000);

it('runs encrypted RPC in isolated workers while the host retains its outbound network factory', async () => {
  const f = await network(false, undefined, true); serve(f.host);
  const hostSocket = f.sockets.find((socket) => socket.deviceId === 'a-host');
  if (!(hostSocket instanceof AgentNetWorkerSocket)) throw new Error('Expected the host transport in a worker');
  await vi.waitFor(() => expect(hostSocket.peerRoutes()).toMatchObject([{ deviceId: 'b-controller', path: 'relay' }]), { timeout: 5_000 });
  expect(f.host.getPeerLinkSnapshots()).toEqual([]);
  await f.controller.openLink('a-host', openPayload);
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['worker-business-value'] })).toMatchObject({ ok: true, result: 'worker-business-value' });
  expect(f.sockets.every((socket) => socket instanceof AgentNetWorkerSocket)).toBe(true);
  expect(f.udpTraffic.get('a-host')?.()).toEqual({ sent: 0, received: 0 });
  expect(f.captured.some((packet) => packet.includes(Buffer.from('worker-business-value')))).toBe(false);
  const plain = { v: 2 as const, networkId: f.bootstrap.networkId, deviceId: f.b.identity.deviceId,
    encryptionKey: generateIdentity('unit-independent-notification-key').transportKey };
  await f.b.request('PUT', '/push-token', { token: 'a'.repeat(64), provider: 'apns', appVariant: 'global', apnsEnv: 'sandbox',
    notificationKey: { ...plain, signature: signature(f.b.identity.signingPrivateKey, notificationKeyPayload(plain)) } });
  await vi.waitFor(() => expect(f.directories.get('a-host')?.find(view => view.certificate.deviceId === 'b-controller')?.notificationKey).toBeTruthy());
  expect(f.host.sendNotify({ category: 'session-done', title: 'Private notification', body: 'private-body',
    deepLink: '/sessions/unit', collapseId: 'unit' })).toBe(true);
  await vi.waitFor(() => expect(f.notifications).toHaveLength(1));
  expect(f.httpCalls).toContain('POST ' + f.a.base + '/api/agent-net/notify');
  expect(f.notifications[0].ciphertext).not.toContain('private-body');
  const routesChanged = vi.fn();
  hostSocket.on('peer-routes-changed', routesChanged);
  await f.a.request('DELETE', '/devices/b-controller');
  await vi.waitFor(() => expect(routesChanged).toHaveBeenCalled());
  expect(hostSocket.peerRoutes()).toEqual([]);
  await vi.waitFor(() => expect(f.controller.getStatus()).not.toBe('online'));
});

it('bounds connected stream queues and reports backpressure without disconnecting other traffic', async () => {
  const f = await network(false); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const socket = f.sockets.find(value => value.deviceId === 'b-controller')!;
  const rejected: Envelope[] = [];
  socket.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as Envelope;
    if (frame.kind === 'relay-error' && (frame.payload as { code?: string }).code === 'BACKPRESSURE') rejected.push(frame);
  });
  const frame = JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'a-host', payload: { channel: 'test:slow', args: ['x'.repeat(1024 * 1024)] } });
  for (let index = 0; index < 10; index++) socket.send(frame);
  expect(socket.bufferedAmount).toBeGreaterThan(0);
  expect(socket.bufferedAmount).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(rejected.length).toBeGreaterThan(0);
  expect(f.controller.getStatus()).toBe('online');
  await vi.waitFor(() => expect(socket.bufferedAmount).toBe(0), { timeout: 4000 });
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['after pressure'] }))
    .toMatchObject({ ok: true, result: 'after pressure' });
});
it('binds inbound src and enforces target remote-control preference without trusting the relay', async () => {
  const f = await network(false); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const frame = new Promise<Envelope>((resolve) => f.host.onFrame((env) => { if (env.kind === 'push') resolve(env); }));
  const socket = f.sockets.find((s) => s.deviceId === 'b-controller')!;
  socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', src: 'another-device', dst: 'a-host', payload: { channel: 'test:source', payload: 1 } }));
  expect((await frame).src).toBe('b-controller');
  f.host.sendPresence({ remoteControlEnabled: false });
  await expect(f.controller.invoke('a-host', { channel: 'test:echo', args: ['rejected'] })).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
});

it.each([
  { kind: 'shared-task', ownerOffline: false, matchingId: false, purpose: 'revokes only that guest' },
  { kind: 'shared-task', ownerOffline: false, matchingId: true, purpose: 'reads history with matching device IDs' },
  { kind: 'provider-share', ownerOffline: false, matchingId: false, purpose: 'revokes only that guest' },
  { kind: 'provider-share', ownerOffline: true, matchingId: false, purpose: 'connects to the executor after the owner disconnects' },
] as const)('carries $kind requests with host-signed member scope and $purpose', async ({ kind, ownerOffline, matchingId }) => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://auth.example.test';
  const keys = createLocalJWKSet({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'unit-auth', alg: 'RS256' }] });
  const sharing = createAgentNetSharingAuth({ issuer }, keys);
  sharing.providers.identityCards = { async verify() { return { displayName: 'Unit identity', avatarUrl: null, region: 'global' }; },
    async inspect() { throw new Error('No cross-region fixture'); } };
  const f = await network(false, undefined, true, true, sharing); serve(f.host);
  const guest = generateIdentity(matchingId ? 'a-host' : 'external-guest');
  let guestOwnSocket: AgentNetWorkerSocket | undefined;
  if (kind === 'shared-task') {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-guest-own-'));
    cleanup.push(async () => {
      if (!path.resolve(dataDir).startsWith(path.join(tmpdir(), 'cindy-agent-net-guest-own-'))) throw new Error('UNSAFE_TEST_DIRECTORY');
      await rm(dataDir, { recursive: true, force: true });
    });
    const own = createPrivateNetwork('Guest own network', guest);
    const relay = await startAgentNetRelay({ dataDir, bootstrap: own.bootstrap, udpPort: 0 });
    cleanup.push(() => relay.close());
    guestOwnSocket = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url),
      client: new AgentNetClient(relay.url, guest, own.bootstrap.ownerCertificate, own.bootstrap.rootPublicKey),
      module: f.module, userId: own.bootstrap.ownerCertificate.subject, udp: false, lanDiscovery: false });
    const socket = guestOwnSocket;
    cleanup.push(() => socket.close());
    await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  }
  const signer = (identity: typeof guest) => ({ identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') });
  const guestSigner = signer(guest), headers: string[] = [];
  const business = (identity: typeof guest, subject: string, member?: AgentNetClient) => {
    const api = new AgentNetSharingClient({ base: f.a.base, networkId: f.bootstrap.networkId, rootPublicKey: f.bootstrap.rootPublicKey,
      signer: signer(identity), assertCurrent() {}, hash: bytes => createHash('sha256').update(bytes).digest(),
      memberAuthorization: member ? (method, path, body) => member.header(method, path, body) : undefined,
      async getIdentityCard(nonce) {
        const at = Math.floor(Date.now() / 1000), expiresAt = at + 300;
        return { card: await new SignJWT({ typ: 'identity-card', purpose: 'network-session', nonce, device: identity.deviceId, region: 'global' })
          .setProtectedHeader({ alg: 'RS256', kid: 'unit-auth' }).setIssuer(issuer).setAudience('cindy-agent-net-sharing')
          .setSubject(subject).setIssuedAt(at).setExpirationTime(expiresAt).sign(pair.privateKey), expiresAt: new Date(expiresAt * 1000).toISOString() };
      },
      fetch: async (input, init) => { headers.push(new Headers(init?.headers).get('authorization') ?? ''); return fetch(input, init); },
    });
    cleanup.push(() => api.close()); return api;
  };
  const ownerBusiness = business(f.a.identity, 'owner-account', f.a), guestBusiness = business(guest, 'guest-account');
  await expect(business(f.a.identity, 'different-account', f.a).request('/api/device-link/shared-tasks', {
    method: 'POST', body: { sessionId: 'foreign-account', title: 'Must not enter this network' },
  })).rejects.toMatchObject({ status: 403 });
  const adapter = (client: AgentNetSharingClient) => ({ captureScope: () => ({ isCurrent: () => true }),
    request: (path: string, options: import('../sharingClient.js').SharingRequestOptions) => client.request(path, options) });
  let resourceId: string, memberId: string;
  const hostTasks = createSharedTaskApi(adapter(ownerBusiness)), hostProviders = createProviderShareApi(adapter(ownerBusiness));
  if (kind === 'shared-task') {
    resourceId = (await hostTasks.create('unit-session', 'Unit shared task')).sharedTaskId;
    const invitation = await hostTasks.invite(resourceId);
    memberId = (await createSharedTaskApi(adapter(guestBusiness)).join(invitation.invitation, 'Guest')).memberId;
  } else {
    const invitation = await hostProviders.createLink({ providerId: 'unit-provider', providerLabel: 'Unit provider', deviceName: 'Host', identityCard: 'unit-fixture-profile' });
    resourceId = invitation.shareId;
    const request = await createProviderShareApi(adapter(guestBusiness)).sendRequest(invitation.invitation, 'unit-fixture-profile');
    memberId = (await hostProviders.approve(request.requestId)).memberId;
  }
  const lease = new AgentNetSharingTransport({ client: guestBusiness, applicant: guestSigner, assertCurrent() {},
    verifyCertificate, verifyDelegation, scope: { kind, resourceId, memberId, guestSubject: 'guest-account',
      networkId: f.bootstrap.networkId, rootPublicKey: f.bootstrap.rootPublicKey, hostDeviceId: 'a-host' } });
  cleanup.push(() => lease.close());
  const delegation = await lease.acquire();
  expect(await lease.acquire()).toBe(delegation);
  expect(headers.length).toBeGreaterThan(3); expect(headers.every(value => value.startsWith('AgentNetIdentity '))).toBe(true);
  const api = new AgentNetClient(f.a.base, guest, f.a.certificate, f.a.rootPublicKey, delegation);
  let visitor = f.make(api, false);
  await visitor.waitUntilOnline(3000);
  if (ownerOffline) {
    serve(f.controller);
    const input = { shareId: resourceId, memberId, guestDeviceId: guest.deviceId, executorDeviceId: f.b.identity.deviceId };
    const prepared = await grantAgentNetSharingExecutor({ client: f.a, sharing: ownerBusiness, assertCurrent() {} }, input);
    const executorPeer = providerShareHostPeer(resourceId, input.executorDeviceId);
    const guestPeer = providerShareGuestPeer(resourceId, memberId, guest.deviceId);
    const guestSocket = f.sockets.find(socket => socket.deviceId === guest.deviceId)!;
    const executorSocket = f.sockets.find(socket => socket.deviceId === input.executorDeviceId)!;
    const grant = expect.objectContaining({ generation: prepared.generation });
    await vi.waitFor(() => {
      expect(guestSocket.scopedPeerTarget(executorPeer)?.delegation.executors).toContainEqual(grant);
      expect(executorSocket.scopedPeerTarget(guestPeer)?.delegation.executors).toContainEqual(grant);
    }, { timeout: 5_000 });
    f.host.stop();
    await vi.waitFor(() => expect(f.directories.get(input.executorDeviceId)
      ?.some(view => view.certificate.deviceId === f.a.identity.deviceId && view.online)).toBe(false), { timeout: 5_000 });
    await visitor.openLink(executorPeer, openPayload);
    await expect(visitor.invoke(executorPeer, { channel: 'test:echo', args: ['executor starts while owner is offline'] }))
      .resolves.toMatchObject({ ok: true, result: 'executor starts while owner is offline' });
    return;
  }
  const peer = kind === 'shared-task' ? sharedTaskHostPeer(resourceId, 'a-host') : providerShareHostPeer(resourceId, 'a-host');
  await visitor.openLink(peer, openPayload);
  expect(await visitor.invoke(peer, { channel: 'test:echo', args: ['scoped confidential value'] })).toMatchObject({
    ok: true, result: 'scoped confidential value',
  });
  await f.controller.openLink('a-host', openPayload);
  const neighbor = f.controller.invoke('a-host', { channel: 'test:echo', args: ['neighbor during guest restart'] });
  const hostSocketBeforeRestart = f.sockets.find(socket => socket.deviceId === 'a-host')!;
  visitor.stop();
  visitor = f.make(api, false);
  await visitor.waitUntilOnline(3000);
  await visitor.openLink(peer, openPayload);
  expect(await visitor.invoke(peer, { channel: 'test:echo', args: ['guest recovered without host restart'] }))
    .toMatchObject({ ok: true, result: 'guest recovered without host restart' });
  expect(await neighbor).toMatchObject({ ok: true, result: 'neighbor during guest restart' });
  expect(f.sockets).toHaveLength(4);
  expect(f.sockets.slice(0, 2).find(socket => socket.deviceId === 'a-host')).toBe(hostSocketBeforeRestart);
  expect(f.host.getStatus()).toBe('online');
  const hostSocket = f.sockets.find(socket => socket.deviceId === 'a-host')!;
  const guestPeer = kind === 'shared-task' ? sharedTaskGuestPeer(resourceId, memberId, guest.deviceId)
    : providerShareGuestPeer(resourceId, memberId, guest.deviceId);
  const target = await vi.waitFor(() => { const value = hostSocket.scopedPeerTarget(guestPeer); expect(value).toBeTruthy(); return value!; });
  expect(target.relayId).toBe('guest:' + delegation.id); expect(target.transportKey).toBe(guest.transportKey);
  const visitorSocket = f.sockets.filter(socket => socket.deviceId === guest.deviceId).at(-1)!;
  const memberSocket = f.sockets.find(socket => socket.deviceId === 'b-controller')!;
  const hostKeys: string[] = [], visitorPushes: unknown[] = [];
  hostSocket.useSessions!({ laneFor: () => 'normal', delegatedOnly: true, handlers: (key) => { hostKeys.push(key); return {
    onOpen: (id) => { hostSocket.session!(key)!.accept(id, { appVersion: 'host' }); },
    onRequest: async (request) => {
      const session = hostSocket.session!(key)!;
      if (kind === 'shared-task' && request.channel === 'local-db:sessions:get') {
        const detail = await hostTasks.get(resourceId);
        const decision = authorizeSharedTaskOperation(detail, { accountId: 'guest-account', deviceId: guest.deviceId },
          String(request.args[0]), 'history.read');
        session.respond(request.id, decision.allowed
          ? { ok: true, result: { id: detail.sessionId, title: detail.title } }
          : { ok: false, error: { code: 'FORBIDDEN', message: decision.reason } });
        return;
      }
      session.push('test:event', request.args[0]);
      session.respond(request.id, { ok: true, result: request.args[0] });
    },
  }; } });
  memberSocket.useSessions!({ laneFor: () => 'normal', handlers: () => ({}) });
  visitorSocket.useSessions!({ laneFor: () => 'normal', handlers: () => ({ onPush: (channel, payload) => { visitorPushes.push([channel, payload]); } }) });
  await expect(visitorSocket.connectSession!(peer)).resolves.toBe(true);
  const visiting = await vi.waitFor(() => { const value = visitorSocket.session!(peer); expect(value).toBeTruthy(); return value!; });
  await vi.waitFor(() => expect(hostSocket.session!(guestPeer)).toBeTruthy());
  expect(hostKeys).toEqual([guestPeer]);
  await expect(visiting.open(openPayload, 5000)).resolves.toEqual({ appVersion: 'host' });
  await expect(visiting.request('test:echo', ['session scoped secret'], { timeoutMs: 5000 })).resolves.toEqual({ ok: true, result: 'session scoped secret' });
  await vi.waitFor(() => expect(visitorPushes).toEqual([['test:event', 'session scoped secret']]));
  if (kind === 'shared-task') {
    await expect(probeSharedTaskHost(peer, { isCurrent: () => true,
      get: id => createSharedTaskApi(adapter(guestBusiness)).get(id),
      openLink: () => visiting.open(openPayload, 5000),
      invoke: (channel, args) => visiting.request(channel, args, { timeoutMs: 5000 }),
    })).resolves.toEqual({ ok: true, result: { id: 'unit-session', title: 'Unit shared task' } });
    await expect(visiting.request('local-db:sessions:get', ['other-session'], { timeoutMs: 5000 }))
      .resolves.toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(hostSocket.scopedPeerTarget(sharedTaskGuestPeer(resourceId, 'other-member', guest.deviceId))).toBeNull();
  }
  await expect(hostSocket.session!(guestPeer)!.request('test:echo', ['reverse control'], { timeoutMs: 2000 }))
    .resolves.toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
  expect(hostSocket.session!('b-controller')).toBeNull(); expect(memberSocket.session!('a-host')).toBeNull();
  expect(f.captured.some((packet) => packet.includes(Buffer.from('session scoped secret')))).toBe(false);
  if (kind === 'shared-task') {
    const requestedAt = Date.now();
    await guestBusiness.request('/api/agent-net/sharing/transport', { method: 'POST', applicant: guestSigner, body: {
      kind, resourceId, memberId, signingKey: guest.signingKey, transportKey: guest.transportKey,
    } });
    const renewed = await f.a.acceptDelegationRequest({ id: delegation.id, kind, resourceId, networkId: delegation.networkId,
      hostDeviceId: delegation.hostDeviceId, guestDeviceId: guest.deviceId, guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey,
      scope: delegation.scope!, requestedAt, expiresAt: requestedAt + MAX_GRANT_LIFETIME_MS }, () => undefined);
    await visitorSocket.replaceClient(new AgentNetClient(api.base, guest, renewed.issuerCertificate, api.rootPublicKey, renewed));
    expect(f.relayCloses.filter(event => event.deviceId === guest.deviceId)).toEqual([]);
    await expect(visiting.request('test:echo', ['shared task after renewal'], { timeoutMs: 5000 }))
      .resolves.toEqual({ ok: true, result: 'shared task after renewal' });
    expect(visitor.getStatus()).toBe('online');
    expect(guestOwnSocket!.relayConnected()).toBe(true);
    expect(f.sockets.find(socket => socket.deviceId === 'a-host')).toBe(hostSocket);
  }
  if (kind === 'provider-share') {
    serve(f.controller);
    const input = { shareId: resourceId, memberId, guestDeviceId: guest.deviceId, executorDeviceId: f.b.identity.deviceId };
    const ownerOptions = { client: f.a, sharing: ownerBusiness, assertCurrent() {} };
    const first = await grantAgentNetSharingExecutor(ownerOptions, input);
    const executorOptions = { client: f.b, sharing: business(f.b.identity, 'owner-account', f.b), assertCurrent() {} };
    await expect(checkAgentNetSharingExecutor(executorOptions, input)).resolves.toMatchObject({ active: true, generation: first.generation, ownerDeviceId: f.a.identity.deviceId });
    const executorPeer = providerShareHostPeer(resourceId, f.b.identity.deviceId), guestSocket = f.sockets.filter(s => s.deviceId === guest.deviceId).at(-1)!;
    await vi.waitFor(() => expect(guestSocket.scopedPeerTarget(executorPeer)).toMatchObject({ relayId: f.b.identity.deviceId }));
    await visitor.openLink(executorPeer, openPayload);
    expect(await visitor.invoke(executorPeer, { channel: 'test:echo', args: ['direct executor secret'] })).toMatchObject({ ok: true, result: 'direct executor secret' });
    const requestedAt = Date.now();
    await guestBusiness.request('/api/agent-net/sharing/transport', { method: 'POST', applicant: guestSigner, body: {
      kind, resourceId, memberId, signingKey: guest.signingKey, transportKey: guest.transportKey,
    } });
    const renewed = await f.a.acceptDelegationRequest({ id: delegation.id, kind, resourceId, networkId: delegation.networkId,
      hostDeviceId: delegation.hostDeviceId, guestDeviceId: guest.deviceId, guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey,
      scope: delegation.scope!, requestedAt, expiresAt: requestedAt + MAX_GRANT_LIFETIME_MS }, () => undefined);
    expect(renewed.executors?.[0]).toMatchObject({ generation: first.generation, expiresAt: first.expiresAt });
    await guestSocket.replaceClient(new AgentNetClient(api.base, guest, renewed.issuerCertificate, api.rootPublicKey, renewed));
    expect(visitor.getStatus()).toBe('online');
    expect(await visitor.invoke(executorPeer, { channel: 'test:echo', args: ['executor survives credential renewal'] }))
      .toMatchObject({ ok: true, result: 'executor survives credential renewal' });
    const next = await grantAgentNetSharingExecutor(ownerOptions, input);
    await revokeAgentNetSharingExecutor(ownerOptions, { ...input, generation: first.generation });
    await expect(checkAgentNetSharingExecutor(executorOptions, input)).resolves.toMatchObject({ active: true, generation: next.generation });
    await revokeAgentNetSharingExecutor(ownerOptions, { ...input, generation: next.generation });
    await vi.waitFor(() => expect(guestSocket.scopedPeerTarget(executorPeer)).toBeNull());
    await expect(checkAgentNetSharingExecutor(executorOptions, input)).resolves.toEqual({ active: false });
    await expect(visitor.openLink(executorPeer, openPayload)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await visitor.invoke(peer, { channel: 'test:echo', args: ['owner route survives'] })).toMatchObject({ ok: true, result: 'owner route survives' });
  }
  const plain = randomBytes(1024);
  const binding = 'cindy-agent-net/media-scope/3/' + kind + '/' + resourceId;
  const media = await uploadEncryptedMedia(f.a, target.relayId, target.transportKey, plain.length,
    async (offset, length) => plain.subarray(offset, offset + length), { binding });
  expect(Buffer.from(await (await openEncryptedMedia(api, media.id, media.headerSha256, undefined, 'image/png', { binding })).arrayBuffer())).toEqual(plain);
  await expect(openEncryptedMedia(f.a, media.id, media.headerSha256, undefined, 'image/png', { binding: binding + '-other' })).rejects.toThrow();
  const incoming = await uploadEncryptedMedia(api, f.a.identity.deviceId, f.a.identity.transportKey, plain.length,
    async (offset, length) => plain.subarray(offset, offset + length), { binding });
  if (kind === 'shared-task') {
    const key = buildAgentNetMediaKey({ slot: '11111111-1111-4111-8111-111111111111', networkId: f.bootstrap.networkId,
      grantId: delegation.id, id: media.id, headerSha256: media.headerSha256, contentType: 'image/png',
      sharedTask: { sharedTaskId: resourceId, deviceId: f.a.identity.deviceId } });
    const reference = buildAttachmentOssRef({ ossKey: key, mimeType: 'image/png', size: plain.length, sha256: media.sha256 });
    expect(isSharedTaskAttachment(reference, resourceId)).toBe(true);
    expect(isSharedTaskAttachment(reference, 'other-resource')).toBe(false);
  }
  const wrong = kind === 'shared-task' ? sharedTaskHostPeer('other-resource', 'a-host') : providerShareHostPeer('other-resource', 'a-host');
  await expect(visitor.openLink(wrong, openPayload)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(visitor.openLink('b-controller', openPayload)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  if (kind === 'shared-task') await hostTasks.remove(resourceId, memberId);
  else await hostProviders.setMember(memberId, 'pause');
  await vi.waitFor(() => expect(visitor.getStatus()).not.toBe('online'));
  if (kind === 'shared-task') {
    const events = f.relayCloses.filter(event => event.deviceId === guest.deviceId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code: 4410, grant: { id: delegation.id } });
    expect(events[0].grant!.expiresAt).toBeGreaterThan(delegation.expiresAt);
  }
  await vi.waitFor(() => { expect(hostSocket.session!(guestPeer)).toBeNull(); expect(visitorSocket.session!(peer)).toBeNull(); });
  expect(Buffer.from(await (await openEncryptedMedia(f.a, incoming.id, incoming.headerSha256, undefined, 'image/png', { binding })).arrayBuffer())).toEqual(plain);
  await expect(api.mediaResponse(media.id)).rejects.toMatchObject({ status: 401 });
  await f.controller.openLink('a-host', openPayload);
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['unrelated member stays connected'] }))
    .toMatchObject({ ok: true, result: 'unrelated member stays connected' });
});
it('carries a linked Device Link provider share only for the key its host registered, until the host unlinks it', async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://auth.example.test';
  const keys = createLocalJWKSet({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'unit-auth', alg: 'RS256' }] });
  const sharing = createAgentNetSharingAuth({ issuer }, keys);
  sharing.providers.identityCards = { async verify() { return { displayName: 'Unit identity', avatarUrl: null, region: 'global' }; },
    async inspect() { throw new Error('No cross-region fixture'); } };
  const shareId = 'v1-share-0001', memberId = 'v1-member-0001';
  const guest = generateIdentity('external-guest'), other = generateIdentity('other-guest-device');
  const asked: string[] = [];
  hostAuthorizes = request => {
    asked.push(request.guestDeviceId);
    return request.kind === 'provider-share' && request.resourceId === shareId && request.scope.memberId === memberId
      && request.guestDeviceId === guest.deviceId && request.guestSigningKey === guest.signingKey && request.guestTransportKey === guest.transportKey;
  };
  const f = await network(false, undefined, true, true, sharing); serve(f.host);
  const info = await (await fetch(f.a.base + '/api/agent-net/info')).json() as { features: string[] };
  expect(info.features).toContain('linked-provider-shares-v1');
  const signer = (identity: typeof guest) => ({ identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') });
  const business = (identity: typeof guest, subject: string, member?: AgentNetClient) => {
    const api = new AgentNetSharingClient({ base: f.a.base, networkId: f.bootstrap.networkId, rootPublicKey: f.bootstrap.rootPublicKey,
      signer: signer(identity), assertCurrent() {}, hash: bytes => createHash('sha256').update(bytes).digest(),
      memberAuthorization: member ? (method, resource, body) => member.header(method, resource, body) : undefined,
      async getIdentityCard(nonce) {
        const at = Math.floor(Date.now() / 1000), expiresAt = at + 300;
        return { card: await new SignJWT({ typ: 'identity-card', purpose: 'network-session', nonce, device: identity.deviceId, region: 'global' })
          .setProtectedHeader({ alg: 'RS256', kid: 'unit-auth' }).setIssuer(issuer).setAudience('cindy-agent-net-sharing')
          .setSubject(subject).setIssuedAt(at).setExpirationTime(expiresAt).sign(pair.privateKey), expiresAt: new Date(expiresAt * 1000).toISOString() };
      } });
    cleanup.push(() => api.close()); return api;
  };
  const ownerBusiness = business(f.a.identity, 'owner-account', f.a), guestBusiness = business(guest, 'guest-account');
  const csr = (identity: typeof guest) => ({ kind: 'provider-share', resourceId: shareId, memberId,
    signingKey: identity.signingKey, transportKey: identity.transportKey });
  await expect(guestBusiness.request('/api/agent-net/sharing/transport', { method: 'POST', applicant: signer(guest), body: csr(guest) }))
    .rejects.toMatchObject({ status: 404 });
  await expect(guestBusiness.request('/api/device-link/provider-shares/linked', { method: 'POST', body: { shareId } }))
    .rejects.toMatchObject({ status: 401 });
  await expect(ownerBusiness.request('/api/device-link/provider-shares/linked', { method: 'POST', body: { shareId } }))
    .resolves.toEqual({ shareId, linked: true });
  const lease = new AgentNetSharingTransport({ client: guestBusiness, applicant: signer(guest), assertCurrent() {},
    verifyCertificate, verifyDelegation, scope: { kind: 'provider-share', resourceId: shareId, memberId, guestSubject: 'guest-account',
      networkId: f.bootstrap.networkId, rootPublicKey: f.bootstrap.rootPublicKey, hostDeviceId: 'a-host' } });
  cleanup.push(() => lease.close());
  const delegation = await lease.acquire();
  expect(delegation.scope).toEqual({ memberId, guestSubject: 'guest-account', memberVersion: expect.any(Number) });
  const otherBusiness = business(other, 'guest-account');
  const waiting = await otherBusiness.request<{ id: string; status: string }>('/api/agent-net/sharing/transport',
    { method: 'POST', applicant: signer(other), body: csr(other) });
  expect(waiting.status).toBe('pending');
  await vi.waitFor(() => expect(asked).toContain(other.deviceId));
  await expect(otherBusiness.request('/api/agent-net/sharing/transport/status', { method: 'POST', applicant: signer(other),
    body: { id: waiting.id, signingKey: other.signingKey, transportKey: other.transportKey } })).resolves.toMatchObject({ status: 'pending' });

  const api = new AgentNetClient(f.a.base, guest, f.a.certificate, f.a.rootPublicKey, delegation);
  const visitor = f.make(api, false);
  await visitor.waitUntilOnline(3000);
  const peer = providerShareHostPeer(shareId, 'a-host'), guestPeer = providerShareGuestPeer(shareId, memberId, guest.deviceId);
  const hostSocket = f.sockets.find(socket => socket.deviceId === 'a-host')!;
  const visitorSocket = f.sockets.filter(socket => socket.deviceId === guest.deviceId).at(-1)!;
  hostSocket.useSessions!({ laneFor: () => 'normal', delegatedOnly: true, handlers: (key) => ({
    onOpen: (id) => { hostSocket.session!(key)!.accept(id, { appVersion: 'host' }); },
    onRequest: (request) => { hostSocket.session!(key)!.respond(request.id, { ok: true, result: [key, request.args[0]] }); },
  }) });
  visitorSocket.useSessions!({ laneFor: () => 'normal', handlers: () => ({}) });
  await expect(visitorSocket.connectSession!(peer)).resolves.toBe(true);
  const visiting = await vi.waitFor(() => { const value = visitorSocket.session!(peer); expect(value).toBeTruthy(); return value!; });
  await expect(visiting.open(openPayload, 5000)).resolves.toEqual({ appVersion: 'host' });
  await expect(visiting.request('test:echo', ['linked share secret'], { timeoutMs: 5000 }))
    .resolves.toEqual({ ok: true, result: [guestPeer, 'linked share secret'] });
  expect(f.captured.some((packet) => packet.includes(Buffer.from('linked share secret')))).toBe(false);
  const target = await vi.waitFor(() => { const value = hostSocket.scopedPeerTarget(guestPeer); expect(value).toBeTruthy(); return value!; });
  const plain = randomBytes(1024), binding = 'cindy-agent-net/media-scope/3/provider-share/' + shareId;
  const read = async (offset: number, length: number) => plain.subarray(offset, offset + length);
  const outgoing = await uploadEncryptedMedia(f.a, target.relayId, target.transportKey, plain.length, read, { binding });
  expect(Buffer.from(await (await openEncryptedMedia(api, outgoing.id, outgoing.headerSha256, undefined, 'image/png', { binding })).arrayBuffer())).toEqual(plain);
  const incoming = await uploadEncryptedMedia(api, f.a.identity.deviceId, f.a.identity.transportKey, plain.length, read, { binding });
  expect(Buffer.from(await (await openEncryptedMedia(f.a, incoming.id, incoming.headerSha256, undefined, 'image/png', { binding })).arrayBuffer())).toEqual(plain);

  const executorPeer = providerShareHostPeer(shareId, f.b.identity.deviceId);
  const executorSocket = f.sockets.find(socket => socket.deviceId === f.b.identity.deviceId)!;
  executorSocket.useSessions!({ laneFor: () => 'normal', delegatedOnly: true, handlers: (key) => ({
    onOpen: (id) => { executorSocket.session!(key)!.accept(id, { appVersion: 'executor' }); },
    onRequest: (request) => { executorSocket.session!(key)!.respond(request.id, { ok: true, result: [key, request.args[0]] }); },
  }) });
  const execGeneration = '11111111-1111-4111-8111-111111111111';
  const withExecPlain = { ...delegation, issuedAt: Math.max(Date.now(), delegation.issuedAt),
    executors: [{ certificate: f.b.certificate, generation: execGeneration, expiresAt: Math.min(delegation.expiresAt, f.b.certificate.expiresAt) }] };
  const withExec = { ...withExecPlain, signature: signature(f.a.identity.signingPrivateKey, delegationPayload(withExecPlain)) };
  await f.a.request('POST', '/grants', { delegation: withExec, previousSignature: delegation.signature });
  await vi.waitFor(() => {
    expect(visitorSocket.scopedPeerTarget(executorPeer)?.delegation.executors).toContainEqual(expect.objectContaining({ generation: execGeneration }));
    expect(executorSocket.scopedPeerTarget(guestPeer)?.delegation.executors).toContainEqual(expect.objectContaining({ generation: execGeneration }));
  });
  await expect(visitorSocket.connectSession!(executorPeer)).resolves.toBe(true);
  const execSession = await vi.waitFor(() => { const value = visitorSocket.session!(executorPeer); expect(value).toBeTruthy(); return value!; });
  await expect(execSession.open(openPayload, 5000)).resolves.toEqual({ appVersion: 'executor' });
  await expect(execSession.request('test:echo', ['linked executor secret'], { timeoutMs: 5000 }))
    .resolves.toEqual({ ok: true, result: [guestPeer, 'linked executor secret'] });
  expect(f.captured.some((packet) => packet.includes(Buffer.from('linked executor secret')))).toBe(false);
  const execOutgoing = await uploadEncryptedMedia(f.b, target.relayId, target.transportKey, plain.length, read, { binding });
  expect(Buffer.from(await (await openEncryptedMedia(api, execOutgoing.id, execOutgoing.headerSha256, undefined, 'image/png', { binding })).arrayBuffer())).toEqual(plain);
  const execIncoming = await uploadEncryptedMedia(api, f.b.identity.deviceId, f.b.identity.transportKey, plain.length, read, { binding });
  expect(Buffer.from(await (await openEncryptedMedia(f.b, execIncoming.id, execIncoming.headerSha256, undefined, 'image/png', { binding })).arrayBuffer())).toEqual(plain);

  await expect(ownerBusiness.request(`/api/device-link/provider-shares/linked/${shareId}/remove`, { method: 'POST', body: {} }))
    .resolves.toEqual({ removed: true });
  await vi.waitFor(() => expect(visitor.getStatus()).not.toBe('online'));
  await vi.waitFor(() => {
    expect(hostSocket.session!(guestPeer)).toBeNull();
    expect(executorSocket.session!(guestPeer)).toBeNull();
    expect(visitorSocket.session!(peer)).toBeNull();
    expect(visitorSocket.session!(executorPeer)).toBeNull();
  });
  await expect(api.mediaResponse(outgoing.id)).rejects.toMatchObject({ status: 401 });
  await expect(guestBusiness.request('/api/agent-net/sharing/transport', { method: 'POST', applicant: signer(guest), body: csr(guest) }))
    .rejects.toMatchObject({ status: 404 });
  await f.controller.openLink('a-host', openPayload);
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['same-account device unaffected'] }))
    .toMatchObject({ ok: true, result: 'same-account device unaffected' });
});
it('admits a previously refused handshake after the verified admission version changes', async () => {
  let allowed = false, version = 0, refused!: () => void;
  const firstRefusal = new Promise<void>(resolve => { refused = resolve; });
  const target = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1',
    admit() { if (!allowed) refused(); return allowed; }, admissionVersion: () => version, onIncoming() {} });
  cleanup.push(() => target.close());
  const source = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1',
    admit: key => key === target.id, onIncoming() {} });
  cleanup.push(() => source.close());
  const pending = source.connect({ id: target.id, dial: target.dial });
  await firstRefusal; allowed = true; version++;
  expect((await pending).remoteId).toBe(target.id);
});
it('tells a directly connected peer right away when the transport closes', async () => {
  let accept!: (channel: PeerChannel) => void;
  const accepted = new Promise<PeerChannel>((resolve) => { accept = resolve; });
  const target = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1', admit: () => true, onIncoming: (channel) => accept(channel) });
  cleanup.push(() => target.close());
  const source = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1', admit: (key) => key === target.id, onIncoming() {} });
  await source.connect({ id: target.id, dial: target.dial });
  const channel = await accepted;
  let closed = false;
  channel.onClose(() => { closed = true; });
  await source.close();
  await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2_000 });
});

it('probes only usable UDP candidates on the IPv4 WASM transport', async () => {
  const peer = await Endpoint.create({
    identity: generateIdentity('dual-stack-peer').transportPrivateKey,
    prologue: 'cindy/agent-net/device-link/2',
    bind: { address: '127.0.0.1' },
    accept: { admit: () => true },
  });
  cleanup.push(() => peer.close());
  const peerAddress = peer.address();
  const ipv6Address = { address: '2001:db8::1', port: peerAddress.port };
  peer.on('connection', (connection: Connection) => {
    const control = connection.openStream('interactive');
    control.write(Buffer.from('C' + JSON.stringify({ candidates: [ipv6Address, peerAddress] }) + '\n'));
  });

  const probes = vi.spyOn(Connection.prototype, 'probe');
  cleanup.push(() => probes.mockRestore());
  const transport = await createCoreTransport({ bindAddress: '127.0.0.1', admit: () => true, onIncoming() {} });
  cleanup.push(() => transport.close());
  const id = Buffer.from(peer.publicKey).toString('hex');
  const channel = await transport.connect({ id, dial: { udp: peerAddress } });
  expect(channel.path?.()).toBe('direct');
  await vi.waitFor(() => expect(probes).toHaveBeenCalledWith(peerAddress));
  expect(probes).not.toHaveBeenCalledWith(ipv6Address);
  await expect(transport.connect({ id, dial: { udp: ipv6Address } })).rejects.toThrow('no way to reach the peer');
});
it.each(['undeclared', 'budget'] as const)('closes a connection whose peer opens body streams it may not: %s', async (mode) => {
  let accept!: (channel: PeerChannel) => void;
  const accepted = new Promise<PeerChannel>((resolve) => { accept = resolve; });
  const target = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1', admit: () => true, onIncoming: (channel) => accept(channel) });
  cleanup.push(() => target.close());
  const raw = await Endpoint.create({ identity: generateIdentity('a-raw').transportPrivateKey, prologue: 'cindy/agent-net/device-link/2',
    bind: { address: '127.0.0.1' } });
  cleanup.push(() => raw.close());
  const connection = raw.connect(Buffer.from(target.id, 'hex'), (target.dial as { udp: { address: string; port: number } }).udp);
  const channel = await accepted;
  let closed = false;
  channel.onClose(() => { closed = true; });
  await vi.waitFor(() => expect(connection.established).toBe(true));
  const body = (key: number, bytes = new Uint8Array(0)) => {
    const stream = connection.openStream('normal'), head = Buffer.alloc(5);
    head[0] = 0x33; head.writeUInt32BE(key, 1);
    stream.write(Buffer.concat([head, bytes]));
    stream.finish();
  };
  if (mode === 'undeclared') {
    body(1, new Uint8Array(10));
    await vi.waitFor(() => expect(closed).toBe(true));
    return;
  }
  channel.declareSessions!(['agent-net-session-v2']);
  for (let round = 0; round < 6; round++) {
    for (let index = 0; index < 50; index++) body(1 + round * 50 + index);
    await vi.waitFor(() => expect(connection.drained).toBe(true), { timeout: 10_000 });
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closed).toBe(false);
  body(1000, new Uint8Array(16 * 1024 * 1024 - 301 * 64 + 1));
  await vi.waitFor(() => expect(closed).toBe(true), { timeout: 20_000 });
}, 40_000);

it('leaves the driver thread mostly idle while it paces a transfer, instead of polling the clock', async () => {
  const server = generateIdentity('a-server'), client = generateIdentity('b-client');
  const accepting = await Endpoint.create({ identity: server.transportPrivateKey, prologue: 'unit-pacing', udp: false, accept: { admit: () => true } });
  const dialing = await Endpoint.create({ identity: client.transportPrivateKey, prologue: 'unit-pacing', udp: false });
  cleanup.push(() => accepting.close()); cleanup.push(() => dialing.close());
  const line = (deliver: (datagram: Uint8Array) => void) => {
    let free = 0;
    return (datagram: Uint8Array) => {
      const at = Math.max(free, performance.now()) + datagram.length / 2_000;
      free = at;
      const copy = datagram.slice();
      setTimeout(() => deliver(copy), Math.ceil((at + 20) / 5) * 5 - performance.now());
    };
  };
  let toServer!: (datagram: Uint8Array) => void, toClient!: (datagram: Uint8Array) => void;
  const clientLink = dialing.createLink((datagram) => toServer(datagram));
  const serverLink = accepting.createLink((datagram) => toClient(datagram));
  toServer = line((datagram) => serverLink.deliver(datagram));
  toClient = line((datagram) => clientLink.deliver(datagram));
  const total = 3_000_000;
  let received = 0;
  accepting.on('connection', (connection: Connection) => connection.on('stream', (stream: RecvStream) => stream.on('data', (data: Uint8Array) => { received += data.length; })));
  const connection = dialing.connect(Buffer.from(server.transportKey, 'base64url'), clientLink.address);
  await vi.waitFor(() => expect(connection.established).toBe(true), { timeout: 5_000 });
  const stream = connection.openStream('normal');
  const before = hooks.eventLoopUtilization();
  stream.write(new Uint8Array(total));
  await vi.waitFor(() => expect(received).toBeGreaterThanOrEqual(total), { timeout: 20_000, interval: 50 });
  const busy = hooks.eventLoopUtilization(before).utilization;
  expect(busy).toBeLessThan(0.4);
}, 30_000);
it('lets go of streams the Node driver has handed over, so its table does not grow with every large message', async () => {
  const server = generateIdentity('a-server'), client = generateIdentity('b-client');
  const accepting = await Endpoint.create({ identity: server.transportPrivateKey, prologue: 'unit-streams', bind: { address: '127.0.0.1' },
    accept: { admit: () => true } });
  const dialing = await Endpoint.create({ identity: client.transportPrivateKey, prologue: 'unit-streams', bind: { address: '127.0.0.1' } });
  cleanup.push(() => accepting.close()); cleanup.push(() => dialing.close());
  let received = 0;
  accepting.on('connection', (connection: Connection) => connection.on('stream', (stream: RecvStream) => stream.on('data', (data: Uint8Array) => { received += data.length; })));
  const connection = dialing.connect(Buffer.from(server.transportKey, 'base64url'), accepting.address());
  await vi.waitFor(() => expect(connection.established).toBe(true));
  for (let round = 0; round < 6; round++) {
    for (let index = 0; index < 50; index++) { const stream = connection.openStream('normal'); stream.write(new Uint8Array(1000)); stream.finish(); }
    await vi.waitFor(() => expect(connection.drained).toBe(true), { timeout: 10_000 });
  }
  await vi.waitFor(() => expect(received).toBe(300 * 1000), { timeout: 10_000 });
  const given = connection.openStream('normal');
  given.write(new Uint8Array(4 << 20));
  expect(given.abandon()).not.toBeNull();
  expect(connection.sendStreams.size).toBe(0);
});
it('counts what the core still holds for the session lanes in their backlog', async () => {
  let accept!: (channel: PeerChannel) => void;
  const accepted = new Promise<PeerChannel>((resolve) => { accept = resolve; });
  const target = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1', admit: () => true, onIncoming: (channel) => accept(channel) });
  cleanup.push(() => target.close());
  const source = await createCoreTransport({ udp: true, bindAddress: '127.0.0.1', admit: (key) => key === target.id, onIncoming() {} });
  cleanup.push(() => source.close());
  const channel = await source.connect({ id: target.id, dial: target.dial });
  const peer = await accepted;
  peer.onSessionCapable!(() => peer.sessionWire!()!.onData(() => {}));
  const capable = new Promise<void>((resolve) => { channel.onSessionCapable!(resolve); });
  channel.declareSessions!(); peer.declareSessions!();
  await capable;
  const wire = channel.sessionWire!()!;
  let atHandover = -1;
  channel.onDrain!(() => { if (atHandover < 0) atHandover = wire.bufferedAmount; });
  wire.write('normal', new Uint8Array(200 * 1024));
  await vi.waitFor(() => expect(atHandover).toBeGreaterThanOrEqual(0));
  expect(atHandover).toBeGreaterThanOrEqual(200 * 1024);
  await vi.waitFor(() => expect(wire.bufferedAmount).toBe(0), { timeout: 2_000 });
});
it('tells a directly connected peer right away when its worker socket is terminated', async () => {
  const f = await network(true, undefined, true); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const controller = f.sockets.find((s) => s.deviceId === 'b-controller')!;
  await vi.waitFor(() => expect(controller.pathTo('a-host')).toBe('direct'), { timeout: 5_000 });
  const host = f.sockets.find((s) => s.deviceId === 'a-host')!;
  await f.relay.close();
  const read = f.udpTraffic.get('a-host')!;
  const before = read();
  const message = randomBytes(4096).toString('base64');
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: [message] })).toMatchObject({ ok: true, result: message });
  expect(read().sent - before.sent).toBeGreaterThanOrEqual(4096);
  expect(read().received - before.received).toBeGreaterThanOrEqual(4096);
  host.terminate();
  await vi.waitFor(() => expect(controller.pathTo('a-host')).toBeNull(), { timeout: 2_000 });
});
it('reconnects its relay after ending that relay connection itself over a frame it refused', async () => {
  const f = await network(false, undefined, true);
  f.host.stop();
  const forwarder = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(forwarder, 'listening');
  const toDevice: WebSocket[] = [];
  forwarder.on('connection', (device, request) => {
    toDevice.push(device);
    const relay = new WebSocket(f.relay.url.replace(/^http/, 'ws') + request.url, { headers: { authorization: request.headers.authorization! } });
    relay.on('message', (data, binary) => { if (device.readyState === WebSocket.OPEN) device.send(data, { binary }); });
    device.on('message', (data, binary) => { if (relay.readyState === WebSocket.OPEN) relay.send(data, { binary }); });
    relay.on('close', () => device.terminate()); relay.on('error', () => device.terminate());
    device.on('close', () => relay.terminate()); device.on('error', () => relay.terminate());
  });
  cleanup.push(() => { for (const device of forwarder.clients) device.terminate(); forwarder.close(); });
  const forwarderUrl = 'ws://127.0.0.1:' + (forwarder.address() as AddressInfo).port;
  f.a.transport.createWebSocket = (url, options) => new WebSocket(forwarderUrl + new URL(url).pathname, options);
  const warnings: string[] = [];
  const socket = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url), client: f.a,
    userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false, bindAddress: '127.0.0.1', lanDiscovery: false,
    log: { info() {}, warn: (line: string) => { warnings.push(line); } } });
  cleanup.push(() => socket.close());
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  expect(toDevice).toHaveLength(1);
  toDevice[0].send(JSON.stringify({ type: 'not-a-relay-message' }));
  await vi.waitFor(() => expect(toDevice).toHaveLength(2), { timeout: 5_000 });
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  expect(toDevice[0].readyState).toBe(WebSocket.CLOSED);
  expect(warnings).toEqual(['agent-net relay connection was ended by this device (INVALID_CONTROL); reconnecting']);
});
it('keeps the takeover code of a real relay while the outer session stays online', async () => {
  const f = await network(false, undefined, true); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const uplink = f.sockets.find(s => s.deviceId === 'b-controller')! as AgentNetWorkerSocket;
  await vi.waitFor(() => expect(uplink.relayEstablished()).toBe(true));
  const replaced = once(uplink, 'relay-closed');
  const second = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url), client: f.b,
    userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false, bindAddress: '127.0.0.1', lanDiscovery: false });
  cleanup.push(() => second.close());
  expect((await replaced)[0]).toBe(4409);
  const drop = uplink.lastRelayDrop();
  expect([f.controller.getStatus(), uplink.relayEstablished()]).toEqual(['online', false]);
  expect(drop).toMatchObject({ closeCode: 4409, localReason: null });
});
it('credits a relay handshake to its own connection when an older dial retries at the same time', async () => {
  const f = await network(false, undefined, true);
  f.controller.stop();
  const listen = async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(() => { for (const peer of server.clients) peer.terminate(); server.close(); });
    await once(server, 'listening');
    return { server, url: 'ws://127.0.0.1:' + (server.address() as AddressInfo).port };
  };
  const refusing = createServer(socket => { socket.once('data', () => socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')); });
  refusing.listen(0, '127.0.0.1'); await once(refusing, 'listening');
  cleanup.push(() => { refusing.close(); });
  const refusingUrl = 'ws://127.0.0.1:' + (refusing.address() as AddressInfo).port;
  const forwarder = await listen(), silent = await listen();
  let releaseHello!: () => void, renewed!: WebSocket;
  const helloHeld = new Promise<void>(resolve => { forwarder.server.on('connection', (device, request) => {
    renewed = device;
    const upstream = new WebSocket(f.relay.url.replace(/^http/, 'ws') + request.url, { headers: { authorization: request.headers.authorization! } });
    device.on('close', () => upstream.terminate());
    upstream.once('message', (data, binary) => { releaseHello = () => device.send(data, { binary }); resolve(); });
  }); });
  const dials: WebSocket[] = [];
  f.b.transport.createWebSocket = (url, options) => {
    const target = [url, refusingUrl, forwarder.url + new URL(url).pathname, silent.url][dials.length] ?? silent.url;
    const ws = new WebSocket(target, options); dials.push(ws); return ws;
  };
  let releaseProbe!: () => void;
  const probed = new Promise<void>(resolve => { f.b.transport.fetch = async (input, init) => {
    if (!String(input).endsWith('/info')) return fetch(input, init);
    await new Promise<void>(release => { releaseProbe = release; resolve(); });
    return new Response('{}', { headers: { date: new Date(Date.now() + 3_600_000).toUTCString() } });
  }; });
  const socket = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url), client: f.b,
    userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false, bindAddress: '127.0.0.1', lanDiscovery: false });
  cleanup.push(() => socket.close());
  await vi.waitFor(() => expect(socket.relayEstablished()).toBe(true));
  dials[0].terminate();
  await probed;
  const renewal = socket.replaceClient(f.b);
  await helloHeld;
  releaseProbe();
  await vi.waitFor(() => expect(dials[3]?.readyState).toBe(WebSocket.OPEN), { timeout: 5_000 });
  releaseHello();
  await renewal;
  renewed.close(4409, 'replaced');
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 4409, localReason: null }));
});
it('keeps a device id superseded for sharing a transport key known through the worker when it starts without a cache', async () => {
  const f = await network(false, undefined, true);
  const code = await f.a.request<{ joinCode: string }>('POST', '/join-codes');
  const join = createJoinRequest({ ...f.b.identity, deviceId: 'c-controller-renamed' }, f.bootstrap.networkId, code.joinCode, 'Controller again', 'unit-only-pairing-secret');
  await submitJoin(f.relay.url, join);
  await f.a.request('POST', '/join-requests/' + join.requestId + '/approve',
    { certificate: approveJoin(f.root, join, 'unit-only-pairing-secret', f.bootstrap.ownerCertificate.subject) });
  f.host.stop();
  const directories: DeviceView[][] = [];
  const socket = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url), client: f.a,
    userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false, bindAddress: '127.0.0.1', lanDiscovery: false,
    onDirectory: values => { directories.push(values); } });
  cleanup.push(() => socket.close());
  await vi.waitFor(() => expect(directories.at(-1)?.map(view => view.certificate.deviceId).sort()).toEqual(['a-host', 'c-controller-renamed']));
  await vi.waitFor(() => expect(socket.knowsPeer('b-controller')).toBe(true));
  expect([socket.supports('b-controller'), socket.knowsPeer('c-controller-renamed'), socket.certificateFor('b-controller')]).toEqual([false, true, undefined]);
});
it('reconnects an official worker with the same credential after repeated HTTP upgrade refusals', async () => {
  const f = await network(false);
  f.host.stop();
  const refusingRelay = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: () => false });
  cleanup.push(() => new Promise<void>(resolve => refusingRelay.close(() => resolve())));
  await once(refusingRelay, 'listening');
  const refusalUrl = 'ws://127.0.0.1:' + (refusingRelay.address() as AddressInfo).port;
  const attempts: number[] = [];
  let hostSocket!: AgentNetWorkerSocket;
  let live!: WebSocket;
  f.a.transport.createWebSocket = (url, options) => {
    attempts.push(performance.now());
    const reject = attempts.length === 2 || attempts.length === 3;
    live = new WebSocket(reject ? refusalUrl : url, options);
    return live;
  };
  const host = new DeviceLinkClient({
    getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'local-node-marker',
    getHello: () => ({ deviceName: 'Host', platform: 'test', appVersion: 'test', remoteControlEnabled: true, busy: false }),
    createWebSocket: async () => {
      hostSocket = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url),
        client: f.a, userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false,
        bindAddress: '127.0.0.1', lanDiscovery: false, verifyUpgradeRefusal: true });
      return hostSocket;
    },
    timing: { reconnectBaseMs: 250, reconnectMaxMs: 2000 },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  cleanup.push(() => host.stop());
  serve(host);
  host.start();
  await host.waitUntilOnline(3000);
  await vi.waitFor(() => expect(hostSocket.pathTo('b-controller')).toBe('relay'), { timeout: 3000 });
  await expect(f.controller.openLink('a-host', openPayload), 'host reachable before restart').resolves.toMatchObject({ appVersion: 'test' });
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['before'] })).toMatchObject({ ok: true, result: 'before' });
  live.close(1012, 'service restart');
  await vi.waitFor(() => expect(attempts).toHaveLength(4), { timeout: 6000 });
  await host.waitUntilOnline(3000);
  await vi.waitFor(() => expect(hostSocket.pathTo('b-controller')).toBe('relay'), { timeout: 3000 });
  expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(170);
  expect(attempts[3] - attempts[2]).toBeGreaterThanOrEqual(345);
  await expect(f.controller.openLink('a-host', openPayload), 'host reachable after restart').resolves.toMatchObject({ appVersion: 'test' });
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['recovered'] })).toMatchObject({ ok: true, result: 'recovered' });
});
it('applies a member revocation immediately, rejects its cached restart and keeps another peer usable', async () => {
  const f = await network(false); serve(f.host);
  const identity = generateIdentity('c-controller');
  const code = await f.a.request<{ joinCode: string }>('POST', '/join-codes');
  const join = createJoinRequest(identity, f.bootstrap.networkId, code.joinCode, 'Another controller', 'unit-only-pairing-secret');
  await submitJoin(f.relay.url, join);
  const certificate = approveJoin(f.root, join, 'unit-only-pairing-secret', f.bootstrap.ownerCertificate.subject);
  await f.a.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate });
  const other = f.make(new AgentNetClient(f.relay.url, identity, certificate, f.bootstrap.rootPublicKey), false);
  await other.waitUntilOnline(3000);
  await Promise.all([f.controller.openLink('a-host', openPayload), other.openLink('a-host', openPayload)]);
  const cachedDirectory = await f.b.directory();
  const removed = new Promise<void>((resolve) => f.sockets.find((s) => s.deviceId === 'b-controller')!.once('close', () => resolve()));
  await f.a.request('DELETE', '/devices/b-controller'); await removed;
  expect(await other.invoke('a-host', { channel: 'test:echo', args: ['still-available'] })).toMatchObject({ ok: true, result: 'still-available' });
  expect(f.host.getStatus()).toBe('online');
  await expect(AgentNetSocket.open({ client: f.b, userId: f.bootstrap.ownerCertificate.subject, module: f.module,
    udp: false, cachedDirectory, directoryExpiresAt: Date.now() + 1000 })).rejects.toThrow('AGENT_NET_UPGRADE_401');
  await expect(AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url),
    client: f.b, module: f.module, userId: f.bootstrap.ownerCertificate.subject, udp: false, cachedDirectory,
    verifyUpgradeRefusal: true })).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
});
it('keeps one usable encrypted connection after both endpoints dial at the same time', async () => {
  const f = await network(false); f.host.stop(); f.controller.stop();
  const a = await AgentNetSocket.open({ client: f.a, userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false });
  const b = await AgentNetSocket.open({ client: f.b, userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false });
  cleanup.push(() => a.close()); cleanup.push(() => b.close());
  await vi.waitFor(() => expect(a.knowsPeer('b-controller')).toBe(true));
  await Promise.all([a.dial('b-controller'), b.dial('a-host')]);
  for (const socket of [a, b]) socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
    deviceName: socket.deviceId, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
  } }));
  const delivered = new Promise<Envelope>((resolve) => b.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Envelope; if (frame.kind === 'push') resolve(frame);
  }));
  a.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-controller', payload: { channel: 'test:simultaneous', payload: 'still-private' } }));
  expect(await delivered).toMatchObject({ src: 'a-host', payload: { channel: 'test:simultaneous', payload: 'still-private' } });
});
it('refuses a member outside the host rule from the start, admits its waiting dial once allowed and drops it again at once', async () => {
  const f = await network(false); f.host.stop(); f.controller.stop();
  const subject = f.bootstrap.ownerCertificate.subject;
  const b = await AgentNetSocket.open({ client: f.b, userId: subject, module: f.module, udp: false, peerRule: { allowed: [], refused: [] } });
  const a = await AgentNetSocket.open({ client: f.a, userId: subject, module: f.module, udp: false });
  cleanup.push(() => a.close()); cleanup.push(() => b.close());
  await vi.waitFor(() => { expect(a.knowsPeer('b-controller')).toBe(true); expect(b.knowsPeer('a-host')).toBe(true); });
  for (const socket of [a, b]) socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
    deviceName: socket.deviceId, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
  } }));
  await expect(b.dial('a-host')).rejects.toThrow('UNAUTHORIZED_PEER');
  expect(b.supports('a-host')).toBe(false);
  let connected = false;
  const waiting = a.dial('b-controller').then(() => { connected = true; });
  await vi.waitFor(() => expect(a.supports('b-controller')).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(connected).toBe(false);
  expect(b.pathTo('a-host')).toBeNull();
  b.restrictPeers({ allowed: ['a-host'], refused: [] });
  await waiting;
  const delivered = new Promise<Envelope>((resolve) => b.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Envelope; if (frame.kind === 'push') resolve(frame);
  }));
  a.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-controller', payload: { channel: 'test:admitted', payload: 1 } }));
  expect(await delivered).toMatchObject({ src: 'a-host', payload: { channel: 'test:admitted' } });
  b.restrictPeers({ allowed: ['a-host'], refused: ['a-host'] });
  expect(b.pathTo('a-host')).toBeNull();
  expect(b.supports('a-host')).toBe(false);
  await expect(b.dial('a-host')).rejects.toThrow('UNAUTHORIZED_PEER');
});
it('fails frames waiting for a member the host rule then refuses, and never sends them once it is let back in', async () => {
  const f = await network(false); f.host.stop(); f.controller.stop();
  const subject = f.bootstrap.ownerCertificate.subject;
  const b = await AgentNetSocket.open({ client: f.b, userId: subject, module: f.module, udp: false, peerRule: { allowed: [], refused: [] } });
  const a = await AgentNetSocket.open({ client: f.a, userId: subject, module: f.module, udp: false });
  cleanup.push(() => a.close()); cleanup.push(() => b.close());
  await vi.waitFor(() => { expect(a.knowsPeer('b-controller')).toBe(true); expect(b.knowsPeer('a-host')).toBe(true); });
  for (const socket of [a, b]) socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
    deviceName: socket.deviceId, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
  } }));
  const errors: Envelope[] = [], pushes: string[] = [];
  a.on('message', (raw) => { const frame = JSON.parse(raw.toString()) as Envelope; if (frame.kind === 'relay-error') errors.push(frame); });
  b.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Envelope;
    if (frame.kind === 'push') pushes.push((frame.payload as { channel: string }).channel);
  });
  const push = (channel: string) => a.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-controller', payload: { channel, payload: 1 } }));
  push('test:stale');
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(errors).toEqual([]);
  a.restrictPeers({ allowed: null, refused: ['b-controller'] });
  await vi.waitFor(() => expect(errors).toEqual([expect.objectContaining({ payload: expect.objectContaining({ code: 'DEVICE_OFFLINE', dst: 'b-controller' }) })]));
  a.restrictPeers({ allowed: null, refused: [] });
  b.restrictPeers({ allowed: null, refused: [] });
  await a.dial('b-controller');
  push('test:fresh');
  await vi.waitFor(() => expect(pushes).toEqual(['test:fresh']));
});
it('carries an independent session between two new nodes alongside Device Link frames', async () => {
  const f = await network(false); f.host.stop(); f.controller.stop();
  const laneFor = (channel: string) => (channel === 'test:interactive' ? 'control' as const : channel === 'test:bulk' ? 'background' as const : 'normal' as const);
  const pushes: unknown[] = [], large = 'large-session-result-'.repeat(15_000);
  const file = randomBytes(240_000).toString('base64');
  let backlog = -1, bulkBacklog = -1;
  const a = await AgentNetSocket.open({ client: f.a, userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false });
  const b = await AgentNetSocket.open({ client: f.b, userId: f.bootstrap.ownerCertificate.subject, module: f.module, udp: false });
  cleanup.push(() => a.close()); cleanup.push(() => b.close());
  a.useSessions({ laneFor, handlers: () => ({
    onOpen: (id) => { a.session('b-controller')!.accept(id, { appVersion: 'host' }); },
    onRequest: (request) => {
      const session = a.session('b-controller')!;
      if (request.channel === 'test:large') session.push('test:before', 1);
      session.respond(request.id, { ok: true, result: request.channel === 'test:large' || request.channel === 'test:bulk' ? large : request.channel === 'test:file' ? { data: file }
        : [request.channel, ...request.args] });
      if (request.channel === 'test:large') { backlog = session.bufferedAmount; session.push('test:after', 2); }
      if (request.channel === 'test:bulk') bulkBacklog = session.bufferedAmount;
    },
  }) });
  await vi.waitFor(() => expect(b.knowsPeer('a-host')).toBe(true));
  for (const socket of [a, b]) socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
    deviceName: socket.deviceId, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
  } }));
  await b.dial('a-host');
  const fromB = new Promise<void>((resolve) => a.on('message', (raw) => { if ((JSON.parse(raw.toString()) as Envelope).kind === 'push') resolve(); }));
  b.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'a-host', payload: { channel: 'test:before-sessions', payload: 1 } }));
  await fromB;
  expect(a.session('b-controller')).toBeNull();
  b.useSessions({ laneFor, handlers: () => ({ onPush: (channel, payload) => { pushes.push([channel, payload]); } }) });
  await vi.waitFor(() => { expect(b.session('a-host')).not.toBeNull(); expect(a.session('b-controller')).not.toBeNull(); });
  const session = b.session('a-host')!;
  await expect(session.open({ controllerName: 'test' }, 5_000)).resolves.toEqual({ appVersion: 'host' });
  await expect(session.request('test:interactive', ['x'], { timeoutMs: 5_000 })).resolves.toEqual({ ok: true, result: ['test:interactive', 'x'] });
  a.session('b-controller')!.push('test:topic', { n: 1 });
  await vi.waitFor(() => expect(pushes).toEqual([['test:topic', { n: 1 }]]));
  const bodies = vi.spyOn(SessionLanes.prototype, 'receiveBody');
  cleanup.push(() => bodies.mockRestore());
  await expect(session.request('test:large', [], { timeoutMs: 10_000, onSettled: () => { pushes.push('result'); } }))
    .resolves.toEqual({ ok: true, result: large });
  await vi.waitFor(() => expect(pushes.slice(1)).toEqual([['test:before', 1], 'result', ['test:after', 2]]));
  expect(bodies.mock.calls.some(([, bytes]) => bytes === null)).toBe(true);
  expect(backlog).toBeGreaterThanOrEqual(large.length);
  await expect(session.request('test:bulk', [], { timeoutMs: 10_000 })).resolves.toMatchObject({ ok: true });
  expect(bulkBacklog).toBeGreaterThanOrEqual(large.length);
  const bodyBytes = () => bodies.mock.calls.reduce((total, [, bytes]) => total + (bytes?.length ?? 0), 0), before = bodyBytes();
  await expect(session.request('test:file', [], { timeoutMs: 10_000 })).resolves.toEqual({ ok: true, result: { data: file } });
  expect(bodyBytes() - before).toBeLessThan(250_000);
  const delivered = new Promise<Envelope>((resolve) => b.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Envelope; if (frame.kind === 'push') resolve(frame);
  }));
  a.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-controller', payload: { channel: 'test:device-link', payload: 'old path' } }));
  expect(await delivered).toMatchObject({ src: 'a-host', payload: { channel: 'test:device-link', payload: 'old path' } });
});

it('runs sessions in the worker and hands a result over only after the business handled the earlier push', async () => {
  const f = await network(false, undefined, true); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const host = f.sockets.find((socket) => socket.deviceId === 'a-host')!, controller = f.sockets.find((socket) => socket.deviceId === 'b-controller')!;
  const order: string[] = [];
  let releasePush!: () => void;
  const pushHandled = new Promise<void>((resolve) => { releasePush = resolve; });
  const laneFor = (channel: string) => (channel === 'test:interactive' ? 'control' as const : 'normal' as const);
  host.useSessions!({ laneFor, handlers: () => ({
    onOpen: (id) => { host.session!('b-controller')!.accept(id, { appVersion: 'host' }); },
    onRequest: (request) => {
      const session = host.session!('b-controller')!;
      session.push('test:topic', { before: request.args[0] });
      session.respond(request.id, { ok: true, result: request.args[0] });
      session.push('test:after', { after: request.args[0] });
    },
  }) });
  controller.useSessions!({ laneFor, handlers: () => ({
    onPush: (channel) => { order.push('push:' + channel); return pushHandled; },
  }) });
  await vi.waitFor(() => { expect(controller.session!('a-host')).not.toBeNull(); expect(host.session!('b-controller')).not.toBeNull(); });
  const session = controller.session!('a-host')!;
  await expect(session.open({ controllerName: 'test' }, 5_000)).resolves.toEqual({ appVersion: 'host' });
  const result = session.request('test:interactive', ['x'], { timeoutMs: 5_000 }).then((value) => { order.push('result'); return value; });
  await vi.waitFor(() => expect(order).toEqual(['push:test:topic']));
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['device-link-still-works'] })).toMatchObject({ ok: true, result: 'device-link-still-works' });
  expect(order).toEqual(['push:test:topic']);
  releasePush();
  await expect(result).resolves.toEqual({ ok: true, result: 'x' });
  await vi.waitFor(() => expect(order).toEqual(['push:test:topic', 'result', 'push:test:after']));
});

it('starts encrypted relay RPC before an unanswered public-address query finishes', async () => {
  const pending: Array<(value: null) => void> = [];
  const query = vi.spyOn(StunClient.prototype, 'query').mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  try {
    const f = await network(true); serve(f.host);
    await f.controller.openLink('a-host', openPayload);
    expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['without-stun'] })).toMatchObject({ ok: true, result: 'without-stun' });
    expect(pending.length).toBeGreaterThan(0);
  } finally { query.mockRestore(); for (const resolve of pending) resolve(null); }
});
it('does not renew an expired public-directory cache or use it for an offline business call', async () => {
  const f = await network(false), cachedDirectory = await f.b.directory();
  f.host.stop(); f.controller.stop(); await f.relay.close();
  const saved = vi.fn();
  const socket = await AgentNetSocket.open({ client: f.b, userId: f.bootstrap.ownerCertificate.subject, module: f.module,
    udp: false, cachedDirectory, directoryExpiresAt: Date.now() - 1, onDirectory: saved });
  cleanup.push(() => socket.close());
  expect(socket.knowsPeer('a-host')).toBe(true); expect(socket.supports('a-host')).toBe(false); expect(saved).not.toHaveBeenCalled();
  socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false } }));
  const denied = new Promise<Envelope>((resolve) => socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Envelope; if (frame.kind === 'relay-error') resolve(frame);
  }));
  socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'expired-cache-request', dst: 'a-host', payload: { channel: 'test:echo', args: [] } }));
  expect(await denied).toMatchObject({ payload: { code: 'DEVICE_OFFLINE' } });
});

it('measures both direct and relay RTTs and symmetrically switches a live peer between direct and relay without dropping RPC', async () => {
  const f = await network(true, undefined, true); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const host = f.sockets.find((socket) => socket.deviceId === 'a-host')!;
  const controller = f.sockets.find((socket) => socket.deviceId === 'b-controller')!;
  await vi.waitFor(() => {
    expect(controller.pathTo('a-host')).toBe('direct');
    expect(host.pathTo('b-controller')).toBe('direct');
  }, { timeout: 8_000 });
  controller.setPeerPathPreference!('a-host', 'relay');
  await vi.waitFor(() => {
    expect(controller.pathTo('a-host')).toBe('relay');
    expect(host.pathTo('b-controller')).toBe('relay');
  }, { timeout: 8_000 });
  const relayed = controller.peerSnapshot('a-host');
  expect(relayed).toMatchObject({ path: 'relay', pathPreference: 'relay' });
  expect(typeof relayed?.directRttMs).toBe('number');
  expect(typeof relayed?.relayRttMs).toBe('number');
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['via-relay'] })).toMatchObject({ ok: true, result: 'via-relay' });
  controller.setPeerPathPreference!('a-host', 'direct');
  await vi.waitFor(() => {
    expect(controller.pathTo('a-host')).toBe('direct');
    expect(host.pathTo('b-controller')).toBe('direct');
  }, { timeout: 8_000 });
  expect(await f.controller.invoke('a-host', { channel: 'test:echo', args: ['back-direct'] })).toMatchObject({ ok: true, result: 'back-direct' });
});

it.each(['normal', 'closed-before-admission'] as const)('rediscovers certified peers on the LAN after both nodes restart without any server (%s)', async mode => {
  const f = await network(true), directory = await f.a.directory();
  f.host.stop(); f.controller.stop(); await f.relay.close();
  const incoming = new Map<string, { channel: PeerChannel; admit(): void }>();
  const outgoing = new Map<string, { channel: PeerChannel; admit(): void }>();
  let holdAdmission = true;
  let resumeHostDiscovery: (() => void) | undefined;
  if (mode === 'closed-before-admission') {
    const open = AgentNetSocket.openWithBindings;
    const intercepted = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(function (options) {
      return open.call(AgentNetSocket, { ...options, bindings: { ...options.bindings,
        createDiscovery: request => new LanDiscovery({ ...request,
          identity: options.client.identity.deviceId === 'a-host' ? f.a.identity : f.b.identity,
          interfaceAddress: '127.0.0.1',
          onCandidate(id, address) {
            if (holdAdmission && options.client.identity.deviceId === 'a-host') {
              resumeHostDiscovery = () => request.onCandidate(id, address);
            } else request.onCandidate(id, address);
          },
        }),
        createTransport: async request => {
          const transport = await options.bindings.createTransport({ ...request,
            onIncoming(channel) {
              if (holdAdmission) incoming.set(options.client.identity.deviceId, { channel, admit: () => request.onIncoming(channel) });
              else request.onIncoming(channel);
            },
          });
          return { ...transport, async connect(entry) {
            const channel = await transport.connect(entry);
            if (!holdAdmission) return channel;
            return new Promise<PeerChannel>(resolve => outgoing.set(options.client.identity.deviceId, { channel, admit: () => resolve(channel) }));
          } };
        },
      } });
    });
    cleanup.push(() => intercepted.mockRestore());
  }
  const opened: AgentNetSocket[] = [];
  const makeOffline = (api: AgentNetClient, remoteControlEnabled: boolean) => {
    const client = new DeviceLinkClient({ getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'local',
      getHello: () => ({ deviceName: api.identity.deviceId, platform: 'test', appVersion: '1', remoteControlEnabled, busy: false }),
      createWebSocket: async () => {
        const socket = await AgentNetSocket.open({ client: api, userId: f.bootstrap.ownerCertificate.subject, module: f.module,
          cachedDirectory: directory, directoryExpiresAt: Date.now() + 60_000, udp: true, bindAddress: '127.0.0.1' });
        opened.push(socket); cleanup.push(() => socket.close()); return socket;
      }, timing: { requestTimeoutMs: 4000 }, logger: { debug() {}, info() {}, warn() {}, error() {} } });
    cleanup.push(() => client.stop()); client.start(); return client;
  };
  const host = makeOffline(f.a, true), guest = makeOffline(f.b, false); serve(host);
  const receivedOpens: string[] = [];
  host.onFrame(frame => { if (frame.kind === 'link-open' && frame.id) receivedOpens.push(frame.id); });
  await Promise.all([host.waitUntilOnline(3000), guest.waitUntilOnline(3000)]);
  if (mode === 'closed-before-admission') {
    await vi.waitFor(() => {
      expect(outgoing.has('b-controller')).toBe(true);
      expect(incoming.has('a-host')).toBe(true);
    }, { timeout: 8000 });
    const firstOpening = guest.openLink('a-host', openPayload);
    const rejected = expect(firstOpening).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    outgoing.get('b-controller')!.channel.close({ drain: false });
    incoming.get('a-host')!.channel.close({ drain: false });
    outgoing.get('b-controller')!.admit();
    incoming.get('a-host')!.admit();
    await rejected;
    expect(receivedOpens).toEqual([]);
    holdAdmission = false;
    expect(resumeHostDiscovery).toBeDefined();
    resumeHostDiscovery!();
  }
  await vi.waitFor(() => expect(opened.some((s) => s.pathTo('a-host') === 'direct')).toBe(true), { timeout: 8000 });
  await guest.openLink('a-host', openPayload);
  expect(receivedOpens).toHaveLength(1);
  expect(await guest.invoke('a-host', { channel: 'test:echo', args: ['cold-start-offline'] })).toMatchObject({ ok: true, result: 'cold-start-offline' });
});

it.each(['network-changed', 'send-errors', 'udp-blackhole'] as const)(
  'rebinds a broken UDP socket on %s without dropping the peer connection, restoring direct and relay UDP',
  async (mode) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-rebind-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const owner = generateIdentity('a-rebind');
    const member = generateIdentity('b-rebind');
    const { root, bootstrap } = createPrivateNetwork('udp rebind test', owner);
    const relay = await startAgentNetRelay({ dataDir: directory, bootstrap, udpPort: 0 });
    cleanup.push(() => relay.close());
    const code = await new AgentNetClient(relay.url, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey)
      .request<{ joinCode: string }>('POST', '/join-codes');
    const join = createJoinRequest(member, bootstrap.networkId, code.joinCode, 'Member', 'rebind-secret');
    await submitJoin(relay.url, join);
    const memberCert = approveJoin(root, join, 'rebind-secret', bootstrap.ownerCertificate.subject);
    const clientA = new AgentNetClient(relay.url, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
    await clientA.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate: memberCert });
    const clientB = new AgentNetClient(relay.url, member, memberCert, bootstrap.rootPublicKey);
    const [uplinkA, uplinkB] = await Promise.all([clientA.connect(), clientB.connect()]);
    cleanup.push(() => { uplinkA.close(); uplinkB.close(); });
    const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
    const keyHex = (b64: string) => Buffer.from(b64, 'base64url').toString('hex');
    const keyA = keyHex(owner.transportKey);
    const keyB = keyHex(member.transportKey);
    const udpServer = `127.0.0.1:${relay.udpAddress!.port}`;

    let incomingB: PeerChannel | null = null;
    const tB = await createCoreTransport({
      identity: member.transportPrivateKey,
      module,
      bindAddress: '127.0.0.1',
      stunServers: [udpServer],
      relayUdpServer: udpServer,
      reprobeMs: 250,
      relay: { deviceId: member.deviceId, uplink: uplinkB, udpCredentials: () => uplinkB.udp ?? null },
      admit: (id) => id === keyA,
      relayIdOf: (id) => (id === keyA ? owner.deviceId : undefined),
      admittedPeers: () => [{ id: keyA, relayId: owner.deviceId }],
      onIncoming: (channel) => { incomingB = channel; },
    });
    cleanup.push(() => tB.close());

    const realCreateSocket = dgram.createSocket.bind(dgram);
    const socketsA: dgram.Socket[] = [];
    const spy = vi.spyOn(dgram, 'createSocket').mockImplementation(((...args: Parameters<typeof dgram.createSocket>) => {
      const sock = realCreateSocket(...args);
      socketsA.push(sock);
      return sock;
    }) as typeof dgram.createSocket);
    cleanup.push(() => spy.mockRestore());

    const rebounds: Array<{ port: number; reason: UdpRebindReason }> = [];
    let lan: LanDiscovery | null = null;
    const tA = await createCoreTransport({
      identity: owner.transportPrivateKey,
      module,
      bindAddress: '127.0.0.1',
      stunServers: [udpServer],
      relayUdpServer: udpServer,
      reprobeMs: 250,
      udpRebindCooldownMs: 80,
      udpBlackholeTimeoutMs: 250,
      relay: { deviceId: owner.deviceId, uplink: uplinkA, udpCredentials: () => uplinkA.udp ?? null },
      admit: (id) => id === keyB,
      relayIdOf: (id) => (id === keyB ? member.deviceId : undefined),
      admittedPeers: () => [{ id: keyB, relayId: member.deviceId }],
      onLocalPortChanged: (port, reason) => {
        rebounds.push({ port, reason });
        lan?.updatePort(port);
      },
      onIncoming: () => undefined,
    });
    cleanup.push(() => tA.close());

    const initialPort = (tA.dial as { udp: { port: number } }).udp.port;
    lan = new LanDiscovery({
      identity: owner,
      networkId: bootstrap.networkId,
      port: initialPort,
      interfaceAddress: '127.0.0.1',
      certificateFor: () => undefined,
      onCandidate: () => undefined,
    });
    cleanup.push(() => lan!.close());
    expect(JSON.parse(lan.beacon()).port).toBe(initialPort);

    const chanA = await tA.connect({ id: keyB, dial: { relayId: member.deviceId } });
    let closedA = false;
    chanA.onClose(() => { closedA = true; });
    await vi.waitFor(() => {
      expect(incomingB).not.toBeNull();
      expect(chanA.path?.()).toBe('direct');
      expect(tA.relayRoute?.()?.via).toBe('udp');
    }, { timeout: 6_000 });

    const receivedB: string[] = [];
    incomingB!.onData((bytes) => { receivedB.push(Buffer.from(bytes).toString('utf8')); });

    const brokenSocket = socketsA[0]!;
    const origEmit = brokenSocket.emit.bind(brokenSocket);
    brokenSocket.emit = ((event: string | symbol, ...args: unknown[]) =>
      event === 'message' ? false : origEmit(event, ...args)) as typeof brokenSocket.emit;
    if (mode === 'send-errors') {
      brokenSocket.send = ((...args: unknown[]) => {
        const cb = args.find((arg) => typeof arg === 'function') as ((err: Error) => void) | undefined;
        const err = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
        if (cb) queueMicrotask(() => cb(err));
      }) as typeof brokenSocket.send;
    } else {
      brokenSocket.send = ((...args: unknown[]) => {
        const cb = args.find((arg) => typeof arg === 'function') as ((err: null) => void) | undefined;
        if (cb) queueMicrotask(() => cb(null));
      }) as typeof brokenSocket.send;
    }

    const drive = setInterval(() => {
      if (!closedA) chanA.send(Buffer.from('ping'));
    }, 100);
    cleanup.push(() => clearInterval(drive));
    chanA.send(Buffer.from('during-fault'));

    if (mode === 'network-changed') {
      tA.networkChanged?.();
      tA.networkChanged?.();
    }

    await vi.waitFor(() => {
      expect(rebounds.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 8_000 });
    expect(rebounds[0]!.reason).toBe(mode);
    const newPort = rebounds[0]!.port;
    expect(newPort).not.toBe(initialPort);
    expect((tA.dial as { udp: { port: number } }).udp.port).toBe(newPort);
    expect(JSON.parse(lan.beacon()).port).toBe(newPort);
    if (mode === 'network-changed') {
      expect(rebounds).toHaveLength(1);
    }

    expect(closedA).toBe(false);
    await vi.waitFor(() => {
      expect(chanA.path?.()).toBe('direct');
      expect(tA.relayRoute?.()?.via).toBe('udp');
    }, { timeout: 8_000 });
    clearInterval(drive);
    chanA.send(Buffer.from('after-rebind'));
    await vi.waitFor(() => expect(receivedB.join('')).toContain('after-rebind'), { timeout: 4_000 });
    expect(closedA).toBe(false);
  },
);

it('bounds automatic UDP rebinds in a UDP-blocked firewall network instead of looping forever', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-blocked-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const owner = generateIdentity('a-blocked');
  const { bootstrap } = createPrivateNetwork('udp blocked test', owner);
  const relay = await startAgentNetRelay({ dataDir: directory, bootstrap, udpPort: 0 });
  cleanup.push(() => relay.close());
  const clientA = new AgentNetClient(relay.url, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const uplinkA = await clientA.connect();
  cleanup.push(() => uplinkA.close());
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));

  const realCreateSocket = dgram.createSocket.bind(dgram);
  const spy = vi.spyOn(dgram, 'createSocket').mockImplementation(((...args: Parameters<typeof dgram.createSocket>) => {
    const sock = realCreateSocket(...args);
    const origEmit = sock.emit.bind(sock);
    sock.emit = ((event: string | symbol, ...eArgs: unknown[]) =>
      event === 'message' ? false : origEmit(event, ...eArgs)) as typeof sock.emit;
    sock.send = ((...sArgs: unknown[]) => {
      const cb = sArgs.find((arg) => typeof arg === 'function') as ((err: null) => void) | undefined;
      if (cb) queueMicrotask(() => cb(null));
    }) as typeof sock.send;
    return sock;
  }) as typeof dgram.createSocket);
  cleanup.push(() => spy.mockRestore());

  const rebounds: UdpRebindReason[] = [];
  const tA = await createCoreTransport({
    identity: owner.transportPrivateKey,
    module,
    bindAddress: '127.0.0.1',
    relayUdpServer: `127.0.0.1:${relay.udpAddress!.port}`,
    udpRebindCooldownMs: 40,
    udpBlackholeTimeoutMs: 120,
    relay: { deviceId: owner.deviceId, uplink: uplinkA, udpCredentials: () => uplinkA.udp ?? null },
    admit: () => false,
    onLocalPortChanged: (_port, reason) => { rebounds.push(reason); },
    onIncoming: () => undefined,
  });
  cleanup.push(() => tA.close());

  await vi.waitFor(() => expect(rebounds).toEqual(['udp-blackhole']), { timeout: 4_000 });
  // real-wait: allow several blackhole & backoff intervals to prove automatic rebind stays capped at 1 with zero UDP replies.
  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(rebounds).toEqual(['udp-blackhole']);

  tA.networkChanged?.();
  await vi.waitFor(() => expect(rebounds).toEqual(['udp-blackhole', 'network-changed']), { timeout: 2_000 });
});

it('binds the requested fixed UDP port and gracefully falls back to an ephemeral port on EADDRINUSE or invalid input', async () => {
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
  const probe = dgram.createSocket('udp4');
  await new Promise<void>((resolve) => probe.bind(0, '127.0.0.1', resolve));
  const fixedPort = probe.address().port;
  await new Promise<void>((resolve) => probe.close(resolve));

  const logs: Array<[string, string]> = [];
  const primary = await createCoreTransport({
    module, bindAddress: '127.0.0.1', bindPort: fixedPort,
    admit: () => false, onIncoming: () => undefined,
    onLog: (level, message) => { logs.push([level, message]); },
  });
  cleanup.push(() => primary.close());
  const primaryPort = (primary.dial as { udp?: { port: number } }).udp?.port;
  expect(primaryPort).toBe(fixedPort);
  expect(logs).toContainEqual(['info', `agent-net UDP listening on fixed port ${fixedPort}`]);

  const fallbackLogs: Array<[string, string]> = [];
  const fallback = await createCoreTransport({
    module, bindAddress: '127.0.0.1', bindPort: fixedPort,
    admit: () => false, onIncoming: () => undefined,
    onLog: (level, message) => { fallbackLogs.push([level, message]); },
  });
  cleanup.push(() => fallback.close());
  const fallbackPort = (fallback.dial as { udp?: { port: number } }).udp?.port ?? 0;
  expect(fallbackPort).toBeGreaterThan(0);
  expect(fallbackPort).not.toBe(fixedPort);
  expect(fallbackLogs).toContainEqual(['warn', expect.stringMatching(new RegExp(`fixed UDP port ${fixedPort} unavailable \\((EADDRINUSE|EACCES)\\); fell back to ephemeral port ${fallbackPort}`))]);

  const invalidLogs: Array<[string, string]> = [];
  const invalid = await createCoreTransport({
    module, bindAddress: '127.0.0.1', bindPort: 70_000,
    admit: () => false, onIncoming: () => undefined,
    onLog: (level, message) => { invalidLogs.push([level, message]); },
  });
  cleanup.push(() => invalid.close());
  expect((invalid.dial as { udp?: { port: number } }).udp?.port).toBeGreaterThan(0);
  expect(invalidLogs).toContainEqual(['warn', expect.stringContaining('ignoring invalid bindPort=70000')]);

  const defaultLogs: Array<[string, string]> = [];
  const ephemeral = await createCoreTransport({
    module, bindAddress: '127.0.0.1', bindPort: 0,
    admit: () => false, onIncoming: () => undefined,
    onLog: (level, message) => { defaultLogs.push([level, message]); },
  });
  cleanup.push(() => ephemeral.close());
  expect((ephemeral.dial as { udp?: { port: number } }).udp?.port).toBeGreaterThan(0);
  expect(defaultLogs).toEqual([]);
});

it('publishes multi-egress STUN candidates before private ones without waiting on an unresponsive STUN and supports late setStunServers', async () => {
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
  const startFakeStun = async (ipOctets: [number, number, number, number] | null, mappedPort: number) => {
    const server = dgram.createSocket('udp4');
    if (ipOctets) {
      server.on('message', (msg, rinfo) => {
        if (msg.length < 20 || msg.readUInt32BE(4) !== 0x2112a442) return;
        const reply = Buffer.alloc(32);
        reply.writeUInt16BE(0x0101, 0);
        reply.writeUInt16BE(12, 2);
        reply.writeUInt32BE(0x2112a442, 4);
        msg.subarray(8, 20).copy(reply, 8);
        reply.writeUInt16BE(0x0020, 20);
        reply.writeUInt16BE(8, 22);
        reply[25] = 0x01;
        reply.writeUInt16BE(mappedPort ^ 0x2112, 26);
        const ip = ((ipOctets[0] << 24) | (ipOctets[1] << 16) | (ipOctets[2] << 8) | ipOctets[3]) >>> 0;
        reply.writeUInt32BE((ip ^ 0x2112a442) >>> 0, 28);
        server.send(reply, rinfo.port, rinfo.address);
      });
    }
    await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(resolve)));
    return `127.0.0.1:${server.address().port}`;
  };

  const stunCn = await startFakeStun([120, 253, 194, 70], 41641);
  const stunBlackhole = await startFakeStun(null, 0);
  const stunGlobal = await startFakeStun([161, 29, 200, 234], 41641);

  const peerIdentity = generateIdentity('peer-observer').transportPrivateKey;
  let deliverToNode: ((from: string, data: Uint8Array) => void) | null = null;
  const peer = await Endpoint.create({
    identity: peerIdentity, prologue: 'cindy/agent-net/device-link/2', udp: false, module,
    accept: { admit: () => true },
  });
  cleanup.push(() => peer.close());
  const peerLink = peer.createLink((datagram) => { deliverToNode?.('peer-observer', datagram); }, 1);
  const announced: Array<Array<{ address: string; port: number }>> = [];
  peer.on('connection', (connection: Connection) => {
    connection.on('stream', (stream: RecvStream) => {
      let kind: number | null = null;
      let text = '';
      stream.on('data', (chunk: Uint8Array) => {
        if (kind === null) { kind = chunk[0]; chunk = chunk.subarray(1); }
        if (kind !== 0x43) return;
        text += Buffer.from(chunk).toString('utf8');
        for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
          const parsed = JSON.parse(text.slice(0, end)) as { candidates?: Array<{ address: string; port: number }> };
          if (Array.isArray(parsed.candidates)) announced.push(parsed.candidates);
          text = text.slice(end + 1);
        }
      });
    });
  });

  const peerId = Buffer.from(peer.publicKey).toString('hex');
  const node = await createCoreTransport({
    module, bindAddress: '127.0.0.1', stunServers: [stunCn, stunBlackhole],
    admit: (id) => id === peerId, onIncoming: () => undefined,
    relayIdOf: (id) => (id === peerId ? 'peer-observer' : undefined),
    relay: {
      deviceId: 'node-a',
      uplink: {
        kind: 'agent-net',
        send: (_id, datagram) => { peerLink.deliver(datagram); },
        onDatagram: (cb) => { deliverToNode = cb; },
        close: () => undefined,
      },
    },
  });
  cleanup.push(() => node.close());
  const channel = await node.connect({ id: peerId, dial: { relayId: 'peer-observer' } });
  cleanup.push(() => channel.close({ drain: false }));

  await vi.waitFor(() => {
    const latest = announced.at(-1) ?? [];
    expect(latest[0]).toEqual({ address: '120.253.194.70', port: 41641 });
  }, { timeout: 1_000 });

  node.setStunServers!([stunCn, stunBlackhole, stunGlobal]);
  await vi.waitFor(() => {
    const latest = announced.at(-1) ?? [];
    expect(latest.slice(0, 2)).toEqual([
      { address: '120.253.194.70', port: 41641 },
      { address: '161.29.200.234', port: 41641 },
    ]);
    expect(latest[2]?.address).toBe('127.0.0.1');
  }, { timeout: 1_000 });
});

it('merges port-mapped candidates and exposes sanitized diagnostics in createCoreTransport', async () => {
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
  let pushMapping!: (entry: { address: string; port: number; lifetimeSec: number; protocol: 'nat-pmp' | 'upnp' } | null) => void;
  let closedPortMap = false;
  const logs: Array<{ level: string; message: string }> = [];
  const transport = await createCoreTransport({
    module,
    admit: () => true,
    onIncoming: () => undefined,
    bindAddress: '127.0.0.1',
    onLog: (level, message) => logs.push({ level, message }),
    createPortMap: (onMapped) => {
      pushMapping = onMapped;
      return {
        refresh() {},
        current() { return null; },
        async close() { closedPortMap = true; },
      };
    },
  });
  try {
    pushMapping({ address: '161.29.200.234', port: 54321, lifetimeSec: 3600, protocol: 'upnp' });
    expect(transport.diagnostics?.()).toMatchObject({
      natMapping: 'unknown',
      portMapped: 'upnp',
      publicCandidates: 1,
    });
    expect(logs.some((l) => l.level === 'info' && l.message.includes('portMap=upnp'))).toBe(true);
    expect(logs.every((l) => !/\d+\.\d+\.\d+\.\d+/.test(l.message))).toBe(true);
  } finally {
    await transport.close();
  }
  expect(closedPortMap).toBe(true);
});

it('shortens long notification bodies before dropping sender.avatar when sealing encrypted Agent-Net pushes', async () => {
  const f = await network(false, undefined, true); serve(f.host);
  await f.controller.openLink('a-host', openPayload);
  const recipientKey = generateIdentity('unit-avatar-notification-key');
  const plain = { v: 2 as const, networkId: f.bootstrap.networkId, deviceId: f.b.identity.deviceId,
    encryptionKey: recipientKey.transportKey };
  await f.b.request('PUT', '/push-token', { token: 'a'.repeat(64), provider: 'apns', appVariant: 'global', apnsEnv: 'sandbox',
    notificationKey: { ...plain, signature: signature(f.b.identity.signingPrivateKey, notificationKeyPayload(plain)) } });
  await vi.waitFor(() => expect(f.directories.get('a-host')?.find(view => view.certificate.deviceId === 'b-controller')?.notificationKey).toBeTruthy());

  const openSealed = (ciphertext: string) => {
    const packet = Buffer.from(ciphertext, 'base64url');
    const peer = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: packet.subarray(1, 33).toString('base64url') }, format: 'jwk' });
    const nonce = packet.subarray(33, 45);
    const shared = diffieHellman({ privateKey: recipientKey.transportPrivateKey, publicKey: peer });
    const key = Buffer.from(hkdfSync('sha256', shared, nonce, 'cindy-agent-net/notification/2', 32));
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(packet.subarray(0, 45));
    decipher.setAuthTag(packet.subarray(packet.length - 16));
    const clear = Buffer.concat([decipher.update(packet.subarray(45, packet.length - 16)), decipher.final()]);
    return (JSON.parse(clear.subarray(0, clear.length - 64).toString('utf8')) as unknown[])[8] as {
      body: string;
      sender?: { id: string; avatar?: { kind: string; value: string } };
    };
  };

  expect(f.host.sendNotify({
    category: 'session-done',
    title: 'Cindy',
    body: '完'.repeat(240),
    deepLink: '/sessions/unit?deviceId=a-host&resourceCollectionId=teammates&resourceId=bot-1&resourceKind=bot',
    collapseId: 'c'.repeat(32),
    sender: { id: 's'.repeat(64), avatar: { kind: 'jpeg', value: 'A'.repeat(900) } },
  })).toBe(true);
  await vi.waitFor(() => expect(f.notifications).toHaveLength(1));
  const preserved = openSealed(f.notifications[0]!.ciphertext);
  expect(preserved.sender?.avatar).toEqual({ kind: 'jpeg', value: 'A'.repeat(900) });
  expect(preserved.body.length).toBeGreaterThan(0);
  expect(preserved.body.length).toBeLessThan(240);

  expect(f.host.sendNotify({
    category: 'session-done',
    title: 'Cindy',
    body: '完'.repeat(240),
    deepLink: '/sessions/unit?deviceId=a-host&resourceCollectionId=teammates&resourceId=bot-1&resourceKind=bot',
    collapseId: 'd'.repeat(32),
    sender: { id: 's'.repeat(64), avatar: { kind: 'jpeg', value: 'B'.repeat(1800) } },
  })).toBe(true);
  await vi.waitFor(() => expect(f.notifications).toHaveLength(2));
  const stripped = openSealed(f.notifications[1]!.ciphertext);
  expect(stripped.sender).toEqual({ id: 's'.repeat(64) });
  expect(stripped.body).toBe('完'.repeat(240));
});

it('calibrates production node-worker.mjs on cold-start WS 401, syncs offset to main thread, reuses it on renew, and clears on clock recovery', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-socket-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let serverSkewMs = -135_000;
  const serverNow = () => Date.now() + serverSkewMs;
  const identity = generateIdentity('worker-skew-host');
  const { root, bootstrap } = createPrivateNetwork('Worker skew', identity);
  const certificate = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject,
    identity,
    role: 'owner',
    now: serverNow(),
  });
  const relay = await startAgentNetRelay({ dataDir: dir, bootstrap: { ...bootstrap, ownerCertificate: certificate }, now: serverNow });
  cleanup.push(() => relay.close());
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
  const workerFile = new URL('../../dist/node-worker.mjs', import.meta.url);
  const upgradeStatuses: number[] = [];
  const trackedCreateWebSocket = (url: string, options: WebSocket.ClientOptions) => {
    const ws = new WebSocket(url, options);
    ws.once('unexpected-response', (_req, res) => { upgradeStatuses.push(res.statusCode ?? 0); });
    ws.once('upgrade', (res) => { upgradeStatuses.push(res.statusCode ?? 101); });
    return ws;
  };
  const firstClient = new AgentNetClient(relay.url, identity, certificate, bootstrap.rootPublicKey, undefined, {
    createWebSocket: trackedCreateWebSocket,
  });
  expect(firstClient.clockOffsetMs()).toBe(0);
  const socket = await AgentNetWorkerSocket.open({
    workerFile,
    client: firstClient,
    module,
    userId: certificate.subject,
    udp: false,
  });
  cleanup.push(() => socket.terminate());
  expect(upgradeStatuses).toEqual([401, 101]);
  expect(Math.abs(firstClient.clockOffsetMs() + 135_000)).toBeLessThanOrEqual(5_000);

  const renewedCertificate = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: certificate.subject,
    identity,
    role: 'owner',
    now: serverNow(),
  });
  const secondClient = new AgentNetClient(relay.url, identity, renewedCertificate, bootstrap.rootPublicKey, undefined, {
    createWebSocket: trackedCreateWebSocket,
  });
  await socket.replaceClient(secondClient);
  expect(upgradeStatuses).toEqual([401, 101, 101]);

  serverSkewMs = 0;
  const recoveredCertificate = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: certificate.subject,
    identity,
    role: 'owner',
    now: Date.now(),
  });
  const thirdClient = new AgentNetClient(relay.url, identity, recoveredCertificate, bootstrap.rootPublicKey, undefined, {
    createWebSocket: trackedCreateWebSocket,
  });
  await socket.replaceClient(thirdClient);
  expect(upgradeStatuses).toEqual([401, 101, 101, 401, 101]);
  expect(thirdClient.clockOffsetMs()).toBe(0);
});
