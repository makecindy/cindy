import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  certificatePayload,
  type DeviceCertificate,
} from '@cindy/agent-net-protocol';
import { publicBytes, verifyRequestProof } from '@cindy/agent-net-relay';
import {
  createRelaySigningKey,
  issueRelayDeviceCert,
  PROTOCOL_VERSION,
  RELAY_AUTH_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  RelayFrameAuthenticator,
  type Envelope,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { DaemonApiChannel, type DaemonApiResponse } from '../bridgeAuth.js';
import { openDaemonApi, RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import {
  RemoteDaemonEdgeManager,
  type RevocableEdgeCredentialStore,
} from '../edge/edgeManager.js';
import type { DaemonStatusSnapshot, RemoteDaemonEdgeConfig } from '../protocol.js';
import type { PlatformDesktopAdapter } from '../remoteDesktopService.js';

interface TestRelay {
  url: string;
  httpBase: string;
  connections: number;
  authHeaders: string[];
  nextFrame: (predicate: (env: Envelope) => boolean) => Promise<Envelope>;
  send: (env: Envelope) => void;
  closeActive: (code: number, reason: string) => void;
  close: () => Promise<void>;
}

async function createTestRelay(): Promise<TestRelay> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === 'string') throw new Error('relay bind failed');

  let activeSocket: WsSocket | null = null;
  let connections = 0;
  const authHeaders: string[] = [];
  const receivedFrames: Envelope[] = [];
  const waiters: Array<{
    predicate: (env: Envelope) => boolean;
    resolve: (env: Envelope) => void;
  }> = [];

  wss.on('connection', (sock, req) => {
    connections += 1;
    activeSocket = sock;
    authHeaders.push(String(req.headers.authorization ?? ''));
    sock.on('message', (raw) => {
      const env = JSON.parse(raw.toString('utf8')) as Envelope;
      if (env.kind === 'hello') {
        sock.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: 'daemon-edge-1',
              userId: 'user-dash',
              serverTime: Date.now(),
            },
          } satisfies Envelope),
        );
      }
      const idx = waiters.findIndex((w) => w.predicate(env));
      if (idx >= 0) {
        const [matched] = waiters.splice(idx, 1);
        matched.resolve(env);
      } else {
        receivedFrames.push(env);
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    httpBase: `http://127.0.0.1:${addr.port}`,
    get connections() {
      return connections;
    },
    authHeaders,
    nextFrame: (predicate) => {
      const idx = receivedFrames.findIndex(predicate);
      if (idx >= 0) {
        const [found] = receivedFrames.splice(idx, 1);
        return Promise.resolve(found);
      }
      return new Promise<Envelope>((resolve) => waiters.push({ predicate, resolve }));
    },
    send: (env) => {
      if (!activeSocket) throw new Error('no active socket');
      activeSocket.send(JSON.stringify(env));
    },
    closeActive: (code, reason) => {
      activeSocket?.close(code, reason);
    },
    close: async () => {
      activeSocket?.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function createMemoryCredentialStore() {
  let stored: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' | 'self-hosted-relay' }> | null =
    null;
  let writes = 0;
  let clears = 0;
  const store: RevocableEdgeCredentialStore = {
    read: async () => stored,
    write: async (cfg) => {
      writes += 1;
      stored = structuredClone(cfg);
    },
    clear: async () => {
      clears += 1;
      stored = null;
    },
  };
  return {
    store,
    get stored() {
      return stored;
    },
    get writes() {
      return writes;
    },
    get clears() {
      return clears;
    },
  };
}

function createSignedAgentNetConfig(options: {
  relayUrl: string;
  rootKey?: crypto.KeyObject;
  identity?: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>;
  now?: number;
  expiresInMs?: number;
  tamperSignature?: boolean;
}): Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }> {
  const now = options.now ?? Date.now();
  const rootKey = options.rootKey ?? crypto.generateKeyPairSync('ed25519').privateKey;
  const signingKey = options.identity ? crypto.createPrivateKey(options.identity.signingPrivateKey) : crypto.generateKeyPairSync('ed25519').privateKey;
  const transportKey = options.identity ? crypto.createPrivateKey(options.identity.transportPrivateKey) : crypto.generateKeyPairSync('x25519').privateKey;
  const unsigned: Omit<DeviceCertificate, 'signature'> = {
    v: 2,
    networkId: 'account:user-dash',
    subject: 'user-dash',
    deviceId: 'dev-daemon-cert-1',
    signingKey: publicBytes(signingKey),
    transportKey: publicBytes(transportKey),
    role: 'owner',
    issuedAt: now - 60_000,
    expiresAt: now + (options.expiresInMs ?? 7 * 24 * 60 * 60 * 1000),
    serial: options.identity ? 'cert-serial-2' : 'cert-serial-1',
  };
  const signature = options.tamperSignature
    ? Buffer.alloc(64, 7).toString('base64url')
    : crypto
        .sign(null, Buffer.from(certificatePayload(unsigned)), rootKey)
        .toString('base64url');

  return {
    mode: 'agent-net',
    deviceName: 'Dash-Mac-Studio',
    relayUrl: options.relayUrl,
    certificate: { ...unsigned, signature },
    rootPublicKey: publicBytes(rootKey),
    signingPrivateKey: signingKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    transportPrivateKey: transportKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  };
}

describe('RemoteDaemonEdgeManager (Scheme B-精简) & production CLI edge startup', () => {
  let tmpRoot = '';
  let relay: TestRelay | null = null;
  let daemon: RemoteDaemonServer | null = null;
  let edgeManager: RemoteDaemonEdgeManager | null = null;
  let bridge: RemoteDaemonBridgeClient | null = null;
  let spawnedCli: ChildProcess | null = null;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-edge-mgr-'));
  });

  afterEach(async () => {
    bridge?.disconnect();
    bridge = null;
    edgeManager?.dispose();
    edgeManager = null;
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    if (spawnedCli && spawnedCli.exitCode === null && spawnedCli.signalCode === null) {
      spawnedCli.kill('SIGTERM');
      await new Promise((resolve) => spawnedCli!.once('close', resolve));
    }
    spawnedCli = null;
    if (relay) {
      await relay.close();
      relay = null;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('leaves foreground routing to desktop and reconnects a new viewer after losing both desktop and the network', async () => {
    relay = await createTestRelay();
    const rootDir = path.join(tmpRoot, 'standby');
    daemon = new RemoteDaemonServer({ rootDir, adapter: {
      platform: 'darwin',
      listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    }, initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: ['blocked'] } });
    edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    bridge = new RemoteDaemonBridgeClient({
      rootDir, desktopStandby: true, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null,
    });
    await bridge.connect();
    await bridge.configureEdge({ mode: 'delegated-relay', deviceName: 'host', wsUrl: relay.url,
      accessToken: 'temporary', expiresAt: Date.now() + 60000 });
    const first = await bridge.requestDesktop('phone', { op: 'start', displayId: '1', control: true }) as { lease: string };
    expect(first.lease).toBeTruthy();
    expect(relay.connections).toBe(0);
    bridge.disconnect();
    await vi.waitFor(() => expect(daemon?.getStatus().deviceLinkConnected).toBe(true));
    expect(daemon.remoteDesktop.getActiveSummary()?.lease).toBe(first.lease);
    daemon.remoteDesktop.stop('phone');
    relay.closeActive(1011, 'test outage');
    await vi.waitFor(() => expect(relay?.connections).toBeGreaterThan(1), { timeout: 10000 });
    await vi.waitFor(() => expect(daemon?.getStatus().deviceLinkConnected).toBe(true));
    const start = async (src: string) => {
      const id = crypto.randomUUID();
      const reply = relay!.nextFrame(e => e.kind === 'invoke-result' && e.id === id);
      relay!.send({ v: PROTOCOL_VERSION, kind: 'invoke', src, id, dst: 'daemon-edge-1',
        payload: { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start', displayId: '1', control: true }] } });
      return (await reply).payload;
    };
    expect(await start('blocked')).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(await start('phone')).toMatchObject({ ok: true });
    expect(daemon.remoteDesktop.getActiveSummary()?.lease).not.toBe(first.lease);
    await bridge.connect();
    expect(edgeManager.edge).toBeNull();
    expect(bridge.currentRemoteDesktop?.peer).toBe('phone');
    await bridge.revokeEdgeAndWait('logout');
    bridge.disconnect();
    await vi.waitFor(() => expect(daemon?.getStatus().upstream.attached).toBe(false));
    expect(edgeManager.edge).toBeNull();
    expect(daemon.remoteDesktop.getActiveSummary()).toBeNull();
  }, 15000);

  it('keeps the connection epoch increasing across edge rebuilds so attached push guards stay valid (#15119)', async () => {
    relay = await createTestRelay();
    const daemonRoot = path.join(tmpRoot, 'daemon-epoch');
    daemon = new RemoteDaemonServer({ rootDir: daemonRoot, version: '0.1.0', adapter: {
      platform: 'darwin',
      listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    }, initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] } });
    edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    bridge = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null,
    });

    const config = (deviceName: string): RemoteDaemonEdgeConfig => ({
      mode: 'delegated-relay', deviceName, wsUrl: relay!.url,
      accessToken: 'short-jwt', expiresAt: Date.now() + 60_000,
    });

    const helloFirst = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig(config('Daemon-Mac-1'));
    await helloFirst;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    const first = await bridge.connect();
    expect(first.connectionEpoch).toBe(1);

    const helloSecond = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig(config('Daemon-Mac-2'));
    await helloSecond;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    bridge.disconnect();
    const second = await bridge.connect();
    expect(second.connectionEpoch).toBeGreaterThan(first.connectionEpoch);
  });

  it('retries an unchanged standby identity when the key store unlocks after login', async () => {
    const store = createMemoryCredentialStore();
    const write = vi.spyOn(store.store, 'write').mockRejectedValueOnce(new Error('locked'));
    const config = createSignedAgentNetConfig({ relayUrl: 'https://agent.invalid' });
    daemon = new RemoteDaemonServer({
      rootDir: tmpRoot,
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: store.store });
    daemon.attachEdgeManager(edgeManager);
    edgeManager.setStandby(true);
    await edgeManager.applyConfig(config);
    expect(store.stored).toBeNull();
    await edgeManager.applyConfig(config);
    expect(store.stored).toMatchObject({ certificate: config.certificate });
    await edgeManager.applyConfig(config);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('uses a new signed desktop grant proof for a live lease and invalidates it when a controller is revoked', async () => {
    const store = createMemoryCredentialStore();
    const config = createSignedAgentNetConfig({ relayUrl: 'https://agent.invalid' });
    const grantId = crypto.randomBytes(32).toString('base64url');
    const desktopTurn = { baseUrl: 'https://relay.invalid', grantId, expiresAt: Date.now() + 600000 };
    daemon = new RemoteDaemonServer({
      rootDir: tmpRoot, adapter: {
        platform: 'darwin', listDisplays: async () => [{ id: '1', name: 'Main', width: 800, height: 600 }],
        canControl: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      iceServers: [{ urls: ['turn:relay.invalid:3478'], username: 'test', credential: 'test-only' }],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }));
    edgeManager = new RemoteDaemonEdgeManager({ daemon, fetchImpl, credentialStore: store.store });
    daemon.attachEdgeManager(edgeManager);
    edgeManager.setStandby(true);
    await edgeManager.applyConfig({ ...config, desktopTurn });
    await edgeManager.applyConfig(config);
    expect(store.stored).toMatchObject({ desktopTurn });
    expect(await edgeManager.loadDesktopVideoIce('phone')).toEqual({ kind: 'stun' });
    await daemon.routeInboundInvoke('phone', REMOTE_DESKTOP_CHANNEL, [{ op: 'start', displayId: '1', control: true }]);
    expect(await edgeManager.loadDesktopVideoIce('wrong')).toEqual({ kind: 'stun' });
    expect(fetchImpl).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) expect(await edgeManager.loadDesktopVideoIce('phone')).toMatchObject({ kind: 'flat' });
    daemon.updateSettings({ revokedControllers: ['phone'] });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(store.stored).not.toHaveProperty('desktopTurn');
    expect(await edgeManager.loadDesktopVideoIce('phone')).toEqual({ kind: 'stun' });
    const nonces = new Set<string>();
    for (const [index, [url, init]] of fetchImpl.mock.calls.entries()) {
      const revoke = index === 2;
      const body = revoke ? { grantId } : { grantId, peerDeviceId: 'phone' };
      expect(url).toBe('https://relay.invalid/api/device-link/desktop-turn/' + (revoke ? 'revoke' : 'ice-servers'));
      expect(init).toMatchObject({ method: 'POST', body: JSON.stringify(body), redirect: 'error', cache: 'no-store' });
      const header = new Headers(init?.headers).get('authorization')!;
      expect(header).toMatch(/^AgentNet /);
      const { proof } = JSON.parse(Buffer.from(header.slice(9), 'base64url').toString());
      expect(verifyRequestProof(config.certificate.signingKey, proof, 'POST', '/api/agent-net/desktop-turn',
        JSON.stringify({ action: revoke ? 'revoke' : 'ice', ...body }), Date.now())).toBe(true);
      nonces.add(proof.nonce);
    }
    expect(nonces.size).toBe(3);
  });

  it('requests fresh peer-scoped TURN credentials without an app and drops late results on revocation', async () => {
    relay = await createTestRelay();
    daemon = new RemoteDaemonServer({
      rootDir: tmpRoot, version: '0.1.0',
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: ['denied'] },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      iceServers: [{ urls: ['turn:relay.example.test:3478'], username: 'temporary', credential: 'test-only' }],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }));
    edgeManager = new RemoteDaemonEdgeManager({ daemon, fetchImpl });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    await edgeManager.applyConfig({
      mode: 'delegated-relay', deviceName: 'host', wsUrl: relay.httpBase.replace('http:', 'ws:') + '/prefix/api/device-link/ws',
      accessToken: 'short-lived', expiresAt: Date.now() + 60000,
    });
    expect(await edgeManager.loadDesktopVideoIce('denied')).toEqual({ kind: 'stun' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await edgeManager.loadDesktopVideoIce('phone+/')).toMatchObject({ kind: 'flat' });
    expect(fetchImpl).toHaveBeenCalledWith(relay.httpBase + '/prefix/api/device-link/ice-servers?peerDeviceId=phone%2B%2F',
      expect.objectContaining({ headers: { authorization: 'Bearer short-lived' }, redirect: 'error' }));
    const pending = edgeManager.loadDesktopVideoIce('phone');
    await edgeManager.revoke('logout');
    expect(await pending).toEqual({ kind: 'stun' });
    expect(await edgeManager.loadDesktopVideoIce('phone')).toEqual({ kind: 'stun' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects refreshToken, keeps delegated-relay memory-only with zero-drop token refresh, and revokes on logout or 4410', async () => {
    relay = await createTestRelay();
    const credStore = createMemoryCredentialStore();
    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    };

    const daemonRoot = path.join(tmpRoot, 'daemon');
    daemon = new RemoteDaemonServer({ rootDir: daemonRoot, version: '0.1.0', adapter,
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: credStore.store });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    await expect(
      edgeManager.applyConfig({
        mode: 'delegated-relay',
        deviceName: 'Mac',
        wsUrl: relay.url,
        accessToken: 'short-lived-jwt',
        refreshToken: 'FORBIDDEN_REFRESH_TOKEN',
      } as unknown as RemoteDaemonEdgeConfig),
    ).rejects.toThrow('DAEMON_REFRESH_TOKEN_FORBIDDEN');

    await expect(
      edgeManager.applyConfig({
        mode: 'delegated-relay',
        deviceName: 'Mac',
        wsUrl: relay.url,
        accessToken: 'expired-jwt',
        expiresAt: Date.now() - 10_000,
      }),
    ).rejects.toThrow('DELEGATED_TOKEN_EXPIRED');

    const hello1 = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Studio',
      wsUrl: relay.url,
      accessToken: 'short-jwt-v1',
      expiresAt: Date.now() + 60_000,
    });
    await hello1;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    expect(credStore.writes).toBe(0);
    expect(credStore.stored).toBeNull();
    expect(relay.connections).toBe(1);
    expect(relay.authHeaders[0]).toBe('Bearer short-jwt-v1');

    const rdStartPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'rd-1');
    relay.send({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'rd-1',
      src: 'viewer-iphone',
      dst: 'daemon-edge-1',
      payload: { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start', displayId: '1', control: true }] },
    });
    const rdStart = (await rdStartPromise).payload as { ok: boolean; result: { lease: string } };
    expect(rdStart.ok).toBe(true);
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Studio',
      wsUrl: relay.url,
      accessToken: 'short-jwt-v2',
      expiresAt: Date.now() + 120_000,
    });
    expect(relay.connections).toBe(1);
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);
    expect(credStore.writes).toBe(0);

    const linkCloseRevoked = relay.nextFrame(
      (e) => e.kind === 'link-close' && e.dst === 'viewer-iphone',
    );
    relay.send({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-v',
      src: 'viewer-iphone',
      dst: 'daemon-edge-1',
      payload: {
        controllerName: 'iPhone',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: [],
      },
    });
    await relay.nextFrame((e) => e.kind === 'link-accept' && e.dst === 'viewer-iphone');
    await daemon.updateSettings({ revokedControllers: ['viewer-iphone'] });
    const closed = await linkCloseRevoked;
    expect((closed.payload as { reason?: string }).reason).toBe('revoked');
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(false);

    await edgeManager.revoke('logout');
    expect(daemon.getStatus().deviceLinkConnected).toBe(false);
    expect(edgeManager.authMode).toBeNull();
    expect(credStore.clears).toBeGreaterThanOrEqual(1);

    await daemon.updateSettings({ revokedControllers: [] });
    const hello2 = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Studio',
      wsUrl: relay.url,
      accessToken: 'short-jwt-v3',
      expiresAt: Date.now() + 60_000,
    });
    await hello2;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    const rd2 = await daemon.routeInboundInvoke('viewer-iphone', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1', control: true },
    ]);
    expect((rd2 as { lease: string }).lease).toBeTruthy();
    const clearsBefore4410 = credStore.clears;

    relay.closeActive(4410, 'device-removed');
    await vi.waitFor(() => expect(edgeManager!.authMode).toBeNull());
    expect(edgeManager.issue).toBe('device-removed');
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(false);
    expect(credStore.clears).toBeGreaterThan(clearsBefore4410);
  });

  it('authenticates self-hosted WebSocket frames when Agent-Net falls back', async () => {
    relay = await createTestRelay();
    const credStore = createMemoryCredentialStore();
    const owner = createRelaySigningKey(nodeRelayAuthCrypto);
    const device = createRelaySigningKey(nodeRelayAuthCrypto);
    const viewer = createRelaySigningKey(nodeRelayAuthCrypto);
    const relayId = 'test-relay';
    const deviceId = 'daemon-edge-1';
    const viewerId = 'test-viewer';
    const cert = issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
      relayId, deviceId, publicKey: device.publicKey, role: 'member', issuedAt: Date.now(),
    });
    const peer = new RelayFrameAuthenticator({
      crypto: nodeRelayAuthCrypto, relayId, deviceId: viewerId, seed: viewer.seed, ownerPublicKey: owner.publicKey,
    });
    peer.setCertificates([cert]);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ certs: [cert] }));
    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'daemon-signed-fallback'),
      version: '0.1.0',
      adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({
      daemon, credentialStore: credStore.store, fetchImpl, openAgentNetSocket: async () => null,
    });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const hello = relay.nextFrame((frame) => frame.kind === 'hello');
    await edgeManager.applyConfig({
      ...createSignedAgentNetConfig({ relayUrl: relay.httpBase }),
      fallbackWsUrl: relay.url,
      fallbackAuthorizationScheme: 'CindyRelay',
      fallbackAccessToken: 'test-relay-credential',
      fallbackRelayIdentity: { relayId, deviceId, signingSeed: device.seed, ownerPublicKey: owner.publicKey },
    });
    await hello;
    await vi.waitFor(() => expect(daemon?.getStatus().deviceLinkConnected).toBe(true));
    const outbound = relay.nextFrame((frame) => frame.dst === viewerId);
    edgeManager.sendPush(viewerId, REMOTE_DESKTOP_CHANNEL, { event: 'test' });
    const frame = await outbound;

    expect(relay.authHeaders).toEqual(['CindyRelay test-relay-credential']);
    expect(fetchImpl).toHaveBeenCalledWith(expect.stringContaining('/relay/certs'), expect.objectContaining({
      headers: { Authorization: 'CindyRelay test-relay-credential' },
    }));
    expect(frame.payload).toMatchObject({ channel: RELAY_AUTH_CHANNEL });
    expect(peer.verify({ ...frame, src: deviceId })).toBe('ok');
    expect(credStore.stored).not.toHaveProperty('fallbackRelayIdentity');
    expect(credStore.stored).not.toHaveProperty('fallbackAccessToken');
  });

  it('persists only revocable self-hosted / agent-net credentials, rejects tampered/expired certs, and restores from store', async () => {
    relay = await createTestRelay();
    const credStore = createMemoryCredentialStore();
    const adapter: PlatformDesktopAdapter = {
      platform: 'linux',
      listDisplays: async () => [{ id: 'x11:screen0', name: 'screen0', width: 1280, height: 720 }],
      canControl: async () => true,
    };
    const daemonRoot = path.join(tmpRoot, 'daemon-revocable');
    daemon = new RemoteDaemonServer({ rootDir: daemonRoot, version: '0.1.0', adapter,
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: credStore.store });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const selfHostedHello = relay.nextFrame((e) => e.kind === 'hello');
    const seed = crypto.randomBytes(32).toString('base64');
    const selfHostedConfig = {
      mode: 'self-hosted-relay',
      deviceName: 'Ubuntu-Box',
      relayId: 'relay-1',
      baseUrl: relay.httpBase,
      wsUrl: relay.url,
      deviceId: 'daemon-edge-1',
      ownerPublicKey: '',
      credential: 'self-hosted-device-cred-1',
      signingSeed: seed,
    } satisfies RemoteDaemonEdgeConfig;
    await edgeManager.applyConfig(selfHostedConfig);
    await selfHostedHello;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    expect(relay.authHeaders.at(-1)).toBe('CindyRelay self-hosted-device-cred-1');
    expect(credStore.stored?.mode).toBe('self-hosted-relay');

    const link = relay.nextFrame((frame) => frame.kind === 'link-accept' && frame.dst === 'viewer-iphone');
    relay.send({
      v: PROTOCOL_VERSION, kind: 'link-open', id: 'legacy-open',
      src: 'viewer-iphone', dst: 'daemon-edge-1',
      payload: { controllerName: 'iPhone', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0', capabilities: [] },
    });
    await link;
    const connectionsBeforeSync = relay.connections;
    const writesBeforeSync = credStore.writes;
    await edgeManager.applyConfig({ ...selfHostedConfig, wsUrl: selfHostedConfig.wsUrl + '/' });
    expect(daemon.getStatus().deviceLinkConnected).toBe(true);
    expect(relay.connections).toBe(connectionsBeforeSync);
    expect(credStore.writes).toBe(writesBeforeSync);

    const oldLinkClosed = relay.nextFrame((frame) => frame.kind === 'link-close' && frame.dst === 'viewer-iphone');
    const rotatedHello = relay.nextFrame((frame) => frame.kind === 'hello');
    await edgeManager.applyConfig({ ...selfHostedConfig, credential: 'rotated-device-credential' });
    expect((await oldLinkClosed).payload).toMatchObject({ reason: 'shutdown' });
    await rotatedHello;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    expect(relay.connections).toBe(connectionsBeforeSync + 1);
    expect(relay.authHeaders.at(-1)).toBe('CindyRelay rotated-device-credential');
    expect(credStore.stored).toMatchObject({ credential: 'rotated-device-credential' });

    edgeManager.dispose();
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: credStore.store });
    daemon.attachEdgeManager(edgeManager);
    const restoredHello = relay.nextFrame((e) => e.kind === 'hello');
    const startedFromStore = await edgeManager.startFromEnvOrStore();
    expect(startedFromStore).toBe(true);
    await restoredHello;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    const tampered = createSignedAgentNetConfig({ relayUrl: relay.httpBase, tamperSignature: true });
    await expect(edgeManager.applyConfig(tampered)).rejects.toThrow('AGENT_NET_IDENTITY_INVALID');
    expect(daemon.getStatus().deviceLinkConnected).toBe(false);
    expect(edgeManager.authMode).toBeNull();
    expect(credStore.stored).toBeNull();

    const expired = createSignedAgentNetConfig({ relayUrl: relay.httpBase, expiresInMs: -5_000 });
    await expect(edgeManager.applyConfig(expired)).rejects.toThrow('AGENT_NET_CERTIFICATE_EXPIRED');

    const validCert = createSignedAgentNetConfig({ relayUrl: relay.httpBase });
    await edgeManager.applyConfig({
      ...validCert,
      fallbackWsUrl: relay.url,
      fallbackAccessToken: 'memory-only-fallback-token',
    });
    expect(edgeManager.authMode).toBe('agent-net');
    expect(credStore.stored?.mode).toBe('agent-net');
    expect(
      (credStore.stored as Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>)
        .fallbackAccessToken,
    ).toBeUndefined();
    const legacyEdge = edgeManager.edge;
    await edgeManager.applyConfig(validCert);
    expect(edgeManager.edge).not.toBe(legacyEdge);
    expect(credStore.stored).not.toHaveProperty('fallbackWsUrl');

    await edgeManager.revoke('logout');
    expect(credStore.stored).toBeNull();
  });

  it.each(['connected', 'opening'] as const)('keeps the Agent-Net edge during certificate renewal (%s)', async (phase) => {
    const now = Date.now();
    const rootKey = crypto.generateKeyPairSync('ed25519').privateKey;
    const relayUrl = 'https://fixture.example.test';
    const initial = createSignedAgentNetConfig({ relayUrl, rootKey, now: now - 5_000 });
    const renewed = createSignedAgentNetConfig({ relayUrl, rootKey, now, identity: initial });
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), replaceClient: vi.fn(async () => {}) });
    let finishOpen = () => {};
    const opening = new Promise<void>((resolve) => { finishOpen = resolve; });
    const openAgentNetSocket = vi.fn(async () => { await opening; return socket as never; });
    daemon = new RemoteDaemonServer({ rootDir: path.join(tmpRoot, 'daemon-renewal'), version: '0.1.0',
      adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({ daemon, openAgentNetSocket });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    await edgeManager.applyConfig(initial);
    const edge = edgeManager.edge;
    await vi.waitFor(() => expect(openAgentNetSocket).toHaveBeenCalledTimes(1));
    if (phase === 'connected') {
      finishOpen();
      await vi.waitFor(() => expect(edge?.getActiveAgentNetSocket()).toBe(socket));
    }
    await edgeManager.applyConfig(renewed);
    finishOpen();
    await vi.waitFor(() => expect(edge?.getActiveAgentNetSocket()).toBe(socket));
    await edgeManager.applyConfig(initial);
    expect(edgeManager.edge).toBe(edge);
    expect(socket.replaceClient).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ certificate: renewed.certificate }));
    expect(socket.close).not.toHaveBeenCalled();
    expect(openAgentNetSocket).toHaveBeenCalledTimes(1);
  });

  it('persists renewed Agent-Net certificate before updating activeConfig and replacing the live client', async () => {
    const now = Date.now();
    const rootKey = crypto.generateKeyPairSync('ed25519').privateKey;
    const relayUrl = 'https://fixture.example.test';
    const initial = createSignedAgentNetConfig({ relayUrl, rootKey, now: now - 5_000 });
    const renewed = createSignedAgentNetConfig({ relayUrl, rootKey, now, identity: initial });
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), replaceClient: vi.fn(async () => {}) });
    const credStore = createMemoryCredentialStore();
    const baseWrite = credStore.store.write;
    let failNextWrite = false;
    credStore.store.write = async (cfg) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('disk full');
      }
      await baseWrite(cfg);
    };
    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'daemon-renewal-persist-order'),
      version: '0.1.0',
      adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({
      daemon,
      credentialStore: credStore.store,
      openAgentNetSocket: async () => socket as never,
    });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    await edgeManager.applyConfig(initial);
    await vi.waitFor(() => expect(edgeManager?.edge?.getActiveAgentNetSocket()).toBe(socket));

    failNextWrite = true;
    await expect(edgeManager.applyConfig(renewed)).rejects.toThrow('EDGE_CONFIG_PERSISTENCE_FAILED');
    expect(socket.replaceClient).not.toHaveBeenCalled();

    await edgeManager.applyConfig(renewed);
    expect(socket.replaceClient).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ certificate: renewed.certificate }));
    expect(credStore.stored).toMatchObject({ mode: 'agent-net', certificate: renewed.certificate });

    const renewedWhileStandby = createSignedAgentNetConfig({ relayUrl, rootKey, now: now + 5_000, identity: initial });
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    credStore.store.write = async (cfg) => {
      await persistGate;
      await baseWrite(cfg);
    };
    const standbyRenewal = edgeManager.applyConfig(renewedWhileStandby);
    await Promise.resolve();
    edgeManager.setStandby(true);
    releasePersist();
    await standbyRenewal;
    credStore.store.write = baseWrite;
    edgeManager.setStandby(false);
    await vi.waitFor(() => expect(edgeManager?.edge?.getActiveAgentNetSocket()).toBe(socket));
    expect((edgeManager as unknown as { activeConfig: { certificate?: { signature?: string } } }).activeConfig.certificate?.signature)
      .toBe(renewedWhileStandby.certificate.signature);
    const callsAfterStandbyResume = socket.replaceClient.mock.calls.length;
    await edgeManager.applyConfig(renewedWhileStandby);
    expect(socket.replaceClient).toHaveBeenCalledTimes(callsAfterStandbyResume);

    const renewedWithTurn = {
      ...createSignedAgentNetConfig({ relayUrl, rootKey, now: now + 10_000, identity: initial }),
      desktopTurn: { baseUrl: 'https://turn.example.test', grantId: 'A'.repeat(43), expiresAt: now + 60_000 },
    };
    let releaseTurnPersist!: () => void;
    let blockedTurnWrite = false;
    const turnPersistGate = new Promise<void>((resolve) => { releaseTurnPersist = resolve; });
    credStore.store.write = async (cfg) => {
      if (!blockedTurnWrite) {
        blockedTurnWrite = true;
        await turnPersistGate;
      }
      await baseWrite(cfg);
    };
    socket.replaceClient.mockRejectedValueOnce(new Error('relay reconnect failed'));
    const turnRenewal = edgeManager.applyConfig(renewedWithTurn as never);
    await Promise.resolve();
    edgeManager.handleSettingsChanged({ remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] });
    releaseTurnPersist();
    await turnRenewal;
    credStore.store.write = baseWrite;
    expect((edgeManager as unknown as { activeConfig: { certificate?: { signature?: string }; desktopTurn?: unknown } }).activeConfig)
      .toMatchObject({ certificate: renewedWithTurn.certificate, desktopTurn: undefined });
    expect((credStore.stored as { desktopTurn?: unknown })?.desktopTurn).toBeUndefined();

    const callsBeforeRetry = socket.replaceClient.mock.calls.length;
    await edgeManager.applyConfig({ ...renewedWithTurn, desktopTurn: undefined } as never);
    expect(socket.replaceClient).toHaveBeenCalledTimes(callsBeforeRetry + 1);
    await edgeManager.applyConfig({ ...renewedWithTurn, desktopTurn: undefined } as never);
    expect(socket.replaceClient).toHaveBeenCalledTimes(callsBeforeRetry + 1);

    const renewedWithConcurrentStale = createSignedAgentNetConfig({ relayUrl, rootKey, now: now + 15_000, identity: initial });
    let releaseConcurrentPersist!: () => void;
    const concurrentPersistGate = new Promise<void>((resolve) => { releaseConcurrentPersist = resolve; });
    credStore.store.write = async (cfg) => {
      await concurrentPersistGate;
      await baseWrite(cfg);
    };
    const callsBeforeConcurrent = socket.replaceClient.mock.calls.length;
    const concurrentRenewal = edgeManager.applyConfig(renewedWithConcurrentStale);
    await Promise.resolve();
    const concurrentStale = edgeManager.applyConfig({ ...renewedWithTurn, desktopTurn: undefined } as never);
    releaseConcurrentPersist();
    await Promise.all([concurrentRenewal, concurrentStale]);
    credStore.store.write = baseWrite;
    expect((edgeManager as unknown as { activeConfig: { certificate?: { signature?: string } } }).activeConfig.certificate?.signature)
      .toBe(renewedWithConcurrentStale.certificate.signature);
    expect(socket.replaceClient).toHaveBeenCalledTimes(callsBeforeConcurrent + 1);
    expect(socket.replaceClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ certificate: renewedWithConcurrentStale.certificate }),
    );

    edgeManager.handleSettingsChanged({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] });
    const renewedWithFailedTurnStrip = {
      ...createSignedAgentNetConfig({ relayUrl, rootKey, now: now + 20_000, identity: initial }),
      desktopTurn: { baseUrl: 'https://turn.example.test', grantId: 'B'.repeat(43), expiresAt: now + 60_000 },
    };
    let releaseFailedStripPersist!: () => void;
    let failedStripWriteCount = 0;
    const failedStripGate = new Promise<void>((resolve) => { releaseFailedStripPersist = resolve; });
    credStore.store.write = async (cfg) => {
      failedStripWriteCount += 1;
      if (failedStripWriteCount === 1) {
        await failedStripGate;
        await baseWrite(cfg);
        return;
      }
      if (failedStripWriteCount === 2) {
        throw new Error('corrective strip write failed');
      }
      await baseWrite(cfg);
    };
    const callsBeforeFailedStrip = socket.replaceClient.mock.calls.length;
    const failedStripRenewal = edgeManager.applyConfig(renewedWithFailedTurnStrip as never);
    await Promise.resolve();
    edgeManager.handleSettingsChanged({ remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] });
    releaseFailedStripPersist();
    await expect(failedStripRenewal).rejects.toThrow('EDGE_CONFIG_PERSISTENCE_FAILED');
    expect(socket.replaceClient).toHaveBeenCalledTimes(callsBeforeFailedStrip + 1);
    expect(socket.replaceClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ certificate: renewedWithFailedTurnStrip.certificate }),
    );
    expect((edgeManager as unknown as { activeConfig: { certificate?: { signature?: string }; desktopTurn?: unknown } }).activeConfig)
      .toMatchObject({ certificate: renewedWithFailedTurnStrip.certificate, desktopTurn: undefined });
    await edgeManager.applyConfig({ ...renewedWithFailedTurnStrip, desktopTurn: undefined } as never);
    credStore.store.write = baseWrite;
    expect((credStore.stored as { desktopTurn?: unknown })?.desktopTurn).toBeUndefined();

    edgeManager.handleSettingsChanged({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] });
    const pendingSyncCert = createSignedAgentNetConfig({ relayUrl, rootKey, now: now + 25_000, identity: initial });
    socket.replaceClient.mockRejectedValueOnce(new Error('socket busy'));
    await edgeManager.applyConfig(pendingSyncCert as never);
    let releaseReplace!: () => void;
    const replaceGate = new Promise<void>((resolve) => { releaseReplace = resolve; });
    socket.replaceClient.mockImplementationOnce(() => replaceGate);
    const updatedTurn = { baseUrl: 'https://turn.example.test', grantId: 'C'.repeat(43), expiresAt: now + 90_000 };
    const turnUpdate = edgeManager.applyConfig({ ...pendingSyncCert, desktopTurn: updatedTurn } as never);
    await Promise.resolve();
    const followUp = edgeManager.applyConfig({ ...pendingSyncCert, desktopTurn: updatedTurn } as never);
    releaseReplace();
    await Promise.all([turnUpdate, followUp]);
    expect((credStore.stored as { desktopTurn?: { grantId?: string } })?.desktopTurn?.grantId).toBe(updatedTurn.grantId);

    const retryFailCert = {
      ...createSignedAgentNetConfig({ relayUrl, rootKey, now: now + 30_000, identity: initial }),
      desktopTurn: { baseUrl: 'https://turn.example.test', grantId: 'D'.repeat(43), expiresAt: now + 95_000 },
    };
    let releaseRetryFailGate!: () => void;
    let retryFailWrites = 0;
    const retryFailGate = new Promise<void>((resolve) => { releaseRetryFailGate = resolve; });
    credStore.store.write = async (cfg) => {
      retryFailWrites += 1;
      if (retryFailWrites === 1) {
        await retryFailGate;
        await baseWrite(cfg);
        return;
      }
      throw new Error('disk still failing');
    };
    socket.replaceClient.mockRejectedValueOnce(new Error('socket busy during renewal'));
    const retryFailRenewal = edgeManager.applyConfig(retryFailCert as never);
    await Promise.resolve();
    edgeManager.handleSettingsChanged({ remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] });
    releaseRetryFailGate();
    await expect(retryFailRenewal).rejects.toThrow('EDGE_CONFIG_PERSISTENCE_FAILED');
    const callsBeforeFailedRetryPersist = socket.replaceClient.mock.calls.length;
    await expect(edgeManager.applyConfig({ ...retryFailCert, desktopTurn: undefined } as never))
      .rejects.toThrow('EDGE_CONFIG_PERSISTENCE_FAILED');
    expect(socket.replaceClient).toHaveBeenCalledTimes(callsBeforeFailedRetryPersist + 1);
    credStore.store.write = baseWrite;
    await edgeManager.applyConfig({ ...retryFailCert, desktopTurn: undefined } as never);
    expect((credStore.stored as { desktopTurn?: unknown })?.desktopTurn).toBeUndefined();
  });

  it('requires complete authorization after daemon startup and keeps authorized remote desktop alive after bridge disconnects', async () => {
    relay = await createTestRelay();
    const bundlePath = path.join(tmpRoot, 'daemon.mjs');
    const buildScript = fileURLToPath(new URL('../../scripts/build.mjs', import.meta.url));
    await promisify(execFile)(process.execPath, [buildScript, bundlePath]);
    const daemonRoot = path.join(tmpRoot, 'cli-daemon-root');

    spawnedCli = spawn(
      process.execPath,
      [bundlePath, 'start', '--root', daemonRoot, '--synthetic', '--version', '0.9.9'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CINDY_REMOTE_DAEMON_EDGE_WS_URL: relay.url,
          CINDY_REMOTE_DAEMON_EDGE_TOKEN: 'env-short-jwt',
          CINDY_REMOTE_DAEMON_EDGE_MODE: 'delegated-relay',
        },
      },
    );

    let stderr = '';
    spawnedCli.stderr!.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096); });
    const startedLine = await new Promise<string>((resolve, reject) => {
      const rl = readline.createInterface({ input: spawnedCli!.stdout! });
      rl.once('line', (line) => {
        rl.close();
        resolve(line);
      });
      spawnedCli!.once('error', reject);
      spawnedCli!.once('close', (code) => {
        reject(new Error(`CLI daemon exited early with code ${code}: ${stderr}`));
      });
    });
    const startedEvent = JSON.parse(startedLine) as { event: string };
    expect(startedEvent.event).toBe('started');

    const edgeStates: string[] = [];
    bridge = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      onInvoke: async (_src, channel) => ({ bridged: true, channel }),
      onEdgeStateChanged: (state) => {
        edgeStates.push(`${state.mode}:${state.connected}`);
      },
    });
    await bridge.connect();

    expect((await bridge.fetchStatus()).edgeAuthMode).toBeNull();
    expect(relay.connections).toBe(0);
    const config = {
      mode: 'delegated-relay' as const,
      deviceName: 'CLI-Daemon',
      wsUrl: relay.url,
      accessToken: 'cli-short-jwt',
      expiresAt: Date.now() + 60_000,
    };
    bridge.syncSettings({ remoteControlEnabled: true, remoteDesktopEnabled: true });
    bridge.syncEdgeConfig(config);
    await vi.waitFor(() => expect(bridge!.currentEdgeState?.issue).toBe('DAEMON_AUTHORIZATION_REQUIRED'));
    expect(relay.connections).toBe(0);

    const helloPromise = relay.nextFrame((e) => e.kind === 'hello');
    bridge.syncSettings({
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      revokedControllers: ['viewer-revoked'],
    });
    bridge.syncEdgeConfig(config);
    await helloPromise;
    await vi.waitFor(() => expect(bridge!.currentEdgeState?.connected).toBe(true));
    expect(edgeStates).toContain('delegated-relay:true');

    const denied = relay.nextFrame((env) => env.kind === 'invoke-result' && env.id === 'cli-rd-revoked');
    relay.send({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'cli-rd-revoked',
      src: 'viewer-revoked',
      dst: 'daemon-edge-1',
      payload: {
        channel: REMOTE_DESKTOP_CHANNEL,
        args: [{ op: 'start', displayId: 'synthetic-1', control: true }],
      },
    });
    expect((await denied).payload).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });

    const startResPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'cli-rd-1');
    relay.send({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'cli-rd-1',
      src: 'viewer-cli',
      dst: 'daemon-edge-1',
      payload: {
        channel: REMOTE_DESKTOP_CHANNEL,
        args: [{ op: 'start', displayId: 'synthetic-1', control: true }],
      },
    });
    const startPayload = (await startResPromise).payload as { ok: boolean; result: { lease: string } };
    expect(startPayload.ok).toBe(true);

    bridge.prepareForAppUpgrade('2.1.0');
    const observer = await openDaemonApi(daemonRoot);
    try {
      const upstream = async () => ((await observer.request('/api/status')).body as DaemonStatusSnapshot).upstream;
      await vi.waitFor(async () => expect((await upstream()).upgrading).toBe(true));
      bridge.disconnect();
      bridge = null;
      await vi.waitFor(async () => expect((await upstream()).attached).toBe(false));
    } finally {
      observer.close();
    }

    const hbPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'cli-rd-hb');
    relay.send({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'cli-rd-hb',
      src: 'viewer-cli',
      dst: 'daemon-edge-1',
      payload: {
        channel: REMOTE_DESKTOP_CHANNEL,
        args: [{ op: 'heartbeat', lease: startPayload.result.lease }],
      },
    });
    const hbPayload = (await hbPromise).payload as { ok: boolean; result: { controlling: boolean } };
    expect(hbPayload.ok).toBe(true);
    expect(hbPayload.result.controlling).toBe(true);
  });

  it('serializes concurrent applyConfig, revoke, dispose, and startup store reads without reviving stale edges', async () => {
    relay = await createTestRelay();
    const daemonRoot = path.join(tmpRoot, 'daemon-serial');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });

    let stored: Awaited<ReturnType<RevocableEdgeCredentialStore['read']>> = null;
    const gates: { read: (() => void) | null; firstWrite: (() => void) | null } = {
      read: null,
      firstWrite: null,
    };
    let writeCount = 0;
    const store: RevocableEdgeCredentialStore = {
      async read() {
        if (!gates.read) await new Promise<void>((resolve) => { gates.read = resolve; });
        return stored;
      },
      async write(cfg) {
        writeCount += 1;
        if (writeCount === 1) {
          await new Promise<void>((resolve) => { gates.firstWrite = resolve; });
        }
        stored = cfg;
      },
      async clear() {
        stored = null;
      },
    };
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: store });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const mkSelfHosted = (
      credential: string,
    ): Extract<RemoteDaemonEdgeConfig, { mode: 'self-hosted-relay' }> => ({
      mode: 'self-hosted-relay',
      deviceName: 'Serial-Host',
      relayId: 'relay-serial',
      baseUrl: relay!.httpBase,
      wsUrl: relay!.url,
      deviceId: 'daemon-serial-1',
      ownerPublicKey: '',
      credential,
    });
    stored = mkSelfHosted('stale-store-cred');

    const startupPromise = edgeManager.startFromEnvOrStore();
    const firstApply = edgeManager.applyConfig(mkSelfHosted('cred-1'));
    const secondApply = edgeManager.applyConfig(mkSelfHosted('cred-2'));
    gates.read?.();
    gates.firstWrite?.();
    await Promise.all([startupPromise, firstApply, secondApply]);

    expect(stored).toMatchObject({ credential: 'cred-2' });
    expect(edgeManager.authMode).toBe('self-hosted-relay');

    writeCount = 0;
    const racingApply = edgeManager.applyConfig(mkSelfHosted('cred-3'));
    const revokePromise = edgeManager.revoke('logout');
    gates.firstWrite?.();
    await Promise.all([racingApply, revokePromise]);
    expect(edgeManager.edge).toBeNull();
    expect(edgeManager.authMode).toBeNull();
    expect(stored).toBeNull();

    writeCount = 0;
    const disposeRace = edgeManager.applyConfig(mkSelfHosted('cred-4'));
    edgeManager.dispose();
    gates.firstWrite?.();
    await disposeRace;
    expect(edgeManager.edge).toBeNull();
    expect(edgeManager.authMode).toBeNull();
  });

  it('preserves 4401/4410 handling after delegated-relay hot-update and keeps self-hosted frameAuth and cert refresh alive after idempotent reapply', async () => {
    relay = await createTestRelay();
    const credStore = createMemoryCredentialStore();
    const owner = createRelaySigningKey(nodeRelayAuthCrypto);
    const device = createRelaySigningKey(nodeRelayAuthCrypto);
    const viewer = createRelaySigningKey(nodeRelayAuthCrypto);
    const relayId = 'relay-hot-update';
    const deviceId = 'daemon-edge-1';
    const viewerId = 'viewer-hot';
    const cert = issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
      relayId,
      deviceId,
      publicKey: device.publicKey,
      role: 'member',
      issuedAt: Date.now(),
    });
    const peer = new RelayFrameAuthenticator({
      crypto: nodeRelayAuthCrypto,
      relayId,
      deviceId: viewerId,
      seed: viewer.seed,
      ownerPublicKey: owner.publicKey,
    });
    peer.setCertificates([cert]);

    let fakeNow = Date.now();
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ certs: [cert] }));
    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'daemon-hot-update'),
      version: '0.1.0',
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    edgeManager = new RemoteDaemonEdgeManager({
      daemon,
      credentialStore: credStore.store,
      fetchImpl,
      now: () => fakeNow,
    });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const hello1 = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Hot',
      wsUrl: relay.url,
      accessToken: 'delegated-v1',
      expiresAt: fakeNow + 60_000,
    });
    await hello1;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Hot',
      wsUrl: relay.url,
      accessToken: 'delegated-v2',
      expiresAt: fakeNow + 120_000,
    });
    expect(relay.connections).toBe(1);

    relay.closeActive(4401, 'unauthorized');
    await vi.waitFor(() => expect(edgeManager!.issue).toBe('auth-failed'));
    expect(daemon.getStatus().edgeIssue).toBe('auth-failed');

    const hello2 = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Hot',
      wsUrl: relay.url,
      accessToken: 'delegated-v3',
      expiresAt: fakeNow + 180_000,
    });
    await hello2;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    expect(edgeManager.issue).toBeNull();
    expect(relay.authHeaders.at(-1)).toBe('Bearer delegated-v3');

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Mac-Hot',
      wsUrl: relay.url,
      accessToken: 'delegated-v4',
      expiresAt: fakeNow + 240_000,
    });
    expect(relay.connections).toBe(2);

    relay.closeActive(4410, 'device-removed');
    await vi.waitFor(() => expect(edgeManager!.authMode).toBeNull());
    expect(edgeManager.edge).toBeNull();
    expect(edgeManager.issue).toBe('device-removed');

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const selfHostedConfig = {
        mode: 'self-hosted-relay',
        deviceName: 'Mac-Hot',
        relayId,
        baseUrl: relay.httpBase,
        wsUrl: relay.url,
        deviceId,
        ownerPublicKey: owner.publicKey,
        credential: 'self-hosted-hot-cred',
        signingSeed: device.seed,
      } satisfies RemoteDaemonEdgeConfig;
      const selfHostedHello = relay.nextFrame((e) => e.kind === 'hello');
      await edgeManager.applyConfig(selfHostedConfig);
      await selfHostedHello;
      await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

      const connectionsBeforeReapply = relay.connections;
      await edgeManager.applyConfig({ ...selfHostedConfig, wsUrl: `${selfHostedConfig.wsUrl}/` });
      expect(relay.connections).toBe(connectionsBeforeReapply);

      const outbound = relay.nextFrame((frame) => frame.dst === viewerId);
      edgeManager.sendPush(viewerId, REMOTE_DESKTOP_CHANNEL, { event: 'after-reapply' });
      const signedFrame = await outbound;
      expect(signedFrame.payload).toMatchObject({ channel: RELAY_AUTH_CHANNEL });
      expect(peer.verify({ ...signedFrame, src: deviceId })).toBe('ok');

      fakeNow += 10 * 60 * 1000 + 1;
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

      relay.closeActive(4410, 'device-removed');
      await vi.waitFor(() => expect(edgeManager!.authMode).toBeNull());
      expect(edgeManager.issue).toBe('device-removed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a queued invalid agent-net config clobber a subsequent valid applyConfig', async () => {
    relay = await createTestRelay();
    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'daemon-queued-invalid'),
      version: '0.1.0',
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });

    let stored: Awaited<ReturnType<RevocableEdgeCredentialStore['read']>> = null;
    let releaseFirstWrite: (() => void) | null = null;
    let gateNextWrite = false;
    const store: RevocableEdgeCredentialStore = {
      async read() {
        return stored;
      },
      async write(cfg) {
        if (gateNextWrite) {
          gateNextWrite = false;
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        stored = structuredClone(cfg);
      },
      async clear() {
        stored = null;
      },
    };
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: store });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const mkSelfHosted = (
      credential: string,
    ): Extract<RemoteDaemonEdgeConfig, { mode: 'self-hosted-relay' }> => ({
      mode: 'self-hosted-relay',
      deviceName: 'Queued-Host',
      relayId: 'relay-queued',
      baseUrl: relay!.httpBase,
      wsUrl: relay!.url,
      deviceId: 'daemon-queued-1',
      ownerPublicKey: '',
      credential,
    });

    const initialHello = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig(mkSelfHosted('cred-seed'));
    await initialHello;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    gateNextWrite = true;
    releaseFirstWrite = null;
    const blockingApply = edgeManager.applyConfig(mkSelfHosted('cred-middle'));
    await vi.waitFor(() => expect(releaseFirstWrite).not.toBeNull());

    const invalidAgentNet = createSignedAgentNetConfig({
      relayUrl: relay.httpBase,
      tamperSignature: true,
    });
    const invalidApply = edgeManager.applyConfig(invalidAgentNet);
    const newestHello = relay.nextFrame((e) => e.kind === 'hello');
    const newestApply = edgeManager.applyConfig(mkSelfHosted('cred-newest'));

    releaseFirstWrite!();
    await expect(invalidApply).rejects.toThrow('AGENT_NET_IDENTITY_INVALID');
    await Promise.all([blockingApply, newestApply]);
    await newestHello;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    expect(stored).toMatchObject({ credential: 'cred-newest' });
    expect(edgeManager.authMode).toBe('self-hosted-relay');
    expect(edgeManager.edge).not.toBeNull();
    expect(relay.authHeaders.at(-1)).toBe('CindyRelay cred-newest');
  });

  it('stops active edge and remote desktop immediately on revoke while agent-net renewal holds config lock', async () => {
    const now = Date.now();
    const rootKey = crypto.generateKeyPairSync('ed25519').privateKey;
    const relayUrl = 'https://fixture.example.test';
    const initial = createSignedAgentNetConfig({ relayUrl, rootKey, now: now - 5_000 });
    const renewed = createSignedAgentNetConfig({ relayUrl, rootKey, now, identity: initial });
    let releaseReplace: (() => void) | null = null;
    const socket = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      replaceClient: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseReplace = resolve;
          }),
      ),
    });
    const credStore = createMemoryCredentialStore();
    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'daemon-revoke-during-renewal'),
      version: '0.1.0',
      adapter: { platform: 'linux', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    const stopDesktopSpy = vi.spyOn(daemon.remoteDesktop, 'stop');
    edgeManager = new RemoteDaemonEdgeManager({
      daemon,
      credentialStore: credStore.store,
      openAgentNetSocket: async () => socket as never,
    });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    await edgeManager.applyConfig(initial);
    const liveEdge = edgeManager.edge;
    await vi.waitFor(() => expect(liveEdge?.getActiveAgentNetSocket()).toBe(socket));

    const renewalPromise = edgeManager.applyConfig(renewed);
    await vi.waitFor(() => expect(releaseReplace).not.toBeNull());

    const revokePromise = edgeManager.revoke('logout');
    expect(edgeManager.edge).toBeNull();
    expect(edgeManager.authMode).toBeNull();
    expect(stopDesktopSpy).toHaveBeenCalledWith(undefined, undefined, 'host-stop');
    expect(socket.close).toHaveBeenCalled();

    releaseReplace!();
    await Promise.all([renewalPromise, revokePromise]);
    expect(credStore.stored).toBeNull();
    expect(edgeManager.edge).toBeNull();
    expect(edgeManager.authMode).toBeNull();
  });

  async function bootRevocation(store?: RevocableEdgeCredentialStore) {
    const rootDir = path.join(tmpRoot, 'revoke');
    daemon = new RemoteDaemonServer({ rootDir, version: '1.0.0',
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] } });
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: store });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    const connect = async () => {
      bridge = new RemoteDaemonBridgeClient({ rootDir, kind: 'host', appVersion: '1.0.0', onInvoke: async () => null });
      await bridge.connect();
      return bridge;
    };
    return { connect, manager: edgeManager, journal: path.join(daemon.store.paths.stateDir, 'edge-revocation.json') };
  }

  async function diskFixture() {
    relay = await createTestRelay();
    const file = path.join(tmpRoot, 'synthetic-store');
    const store: RevocableEdgeCredentialStore = {
      async read() { return JSON.parse(await fs.readFile(file, 'utf8')); },
      async write(value) { await fs.writeFile(file, JSON.stringify(value)); },
      clear: vi.fn(async () => { await fs.writeFile(file, 'null'); }),
    };
    const config = (owner: string) => ({
      mode: 'self-hosted-relay' as const, deviceName: 'test', relayId: 'fixture', baseUrl: relay!.httpBase,
      wsUrl: relay!.url, credential: crypto.randomUUID(), deviceId: owner, ownerPublicKey: '',
    });
    const { connect, manager, journal } = await bootRevocation(store);
    const client = await connect();
    const first = config('first');
    const opened = relay.nextFrame(e => e.kind === 'hello');
    await client.configureEdge(first);
    await opened;
    return { client, store, journal, manager, connect, first, config };
  }

  it.each([false, true])('durable revoke reconciles a failed clear before startup, replacement=%s', async replacement => {
    const { client, store, journal, manager, first, config } = await diskFixture();
    vi.mocked(store.clear).mockRejectedValueOnce(new Error('disk unavailable'));
    expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toEqual({
      status: 'pending_reconcile', reason: 'cleanup_failed',
    });
    expect(manager.edge).toBeNull();
    const raw = await fs.readFile(journal, 'utf8');
    expect(raw).not.toContain(first.credential);
    expect(JSON.parse(raw)).toMatchObject({ pending: true, targets: [expect.stringMatching(/^[a-f0-9]{64}$/)] });
    client.disconnect();
    await daemon!.close();
    const next = config('second');
    if (replacement) await store.write(next);
    const reboot = await bootRevocation(store);
    const count = relay!.connections;
    expect(await reboot.manager.startFromEnvOrStore()).toBe(replacement);
    expect(store.clear).toHaveBeenCalledTimes(replacement ? 1 : 2);
    expect(await store.read()).toEqual(replacement ? next : null);
    if (!replacement) {
      expect(reboot.manager.edge).toBeNull();
      expect(relay!.connections).toBe(count);
    }
    await expect(fs.stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('durable revoke includes a config written before its store acknowledgement failed', async () => {
    const { client, store, config } = await diskFixture();
    const write = store.write;
    store.write = async value => {
      await write(value);
      throw new Error('save response lost');
    };
    await expect(client.configureEdge(config('pending'))).rejects.toThrow('EDGE_CONFIG_PERSISTENCE_FAILED');
    expect(await store.read()).toMatchObject({ deviceId: 'pending' });
    expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toEqual({ status: 'confirmed' });
    expect(await store.read()).toBeNull();
    client.disconnect();
    await daemon!.close();
    const reboot = await bootRevocation(store);
    expect(await reboot.manager.startFromEnvOrStore()).toBe(false);
  });

  it('durable revoke commits once across lost response and rejects a late revision or superseded window', async () => {
    const { client, store, config, connect, manager } = await diskFixture();
    const observer = await openDaemonApi(path.join(tmpRoot, 'revoke'));
    let replay!: () => Promise<DaemonApiResponse>;
    const lost = vi.spyOn(DaemonApiChannel.prototype, 'request').mockImplementationOnce(async (route, options) => {
      replay = () => observer.request(route, options);
      await replay();
      throw new Error('response lost');
    });
    try {
      expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toEqual({ status: 'failed', reason: 'unconfirmed' });
    } finally { lost.mockRestore(); }
    expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toEqual({ status: 'confirmed' });
    expect(store.clear).toHaveBeenCalledTimes(1);
    await client.configureEdge(config('next'));
    expect((await replay()).status).toBe(409);
    const current = manager.edge;
    const next = await connect();
    expect((await replay()).status).toBe(409);
    expect(manager.edge).toBe(current);
    expect(await store.read()).toMatchObject({ deviceId: 'next' });
    client.disconnect();
    expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toMatchObject({ status: 'failed' });
    expect(await next.revokeEdgeAndWait('logout', { receipt: true })).toEqual({ status: 'confirmed' });
    expect(store.clear).toHaveBeenCalledTimes(2);
    observer.close();
  });

  it('durable revoke never confirms a disconnected upstream or a store that fails silently', async () => {
    const { client, store, journal, connect, config } = await diskFixture();
    vi.mocked(store.clear).mockResolvedValueOnce(undefined);
    expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toMatchObject({ status: 'pending_reconcile' });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const clear = store.clear;
    const clearDisk = vi.mocked(clear).getMockImplementation()!;
    vi.mocked(clear).mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      await clearDisk();
    });
    const request = client.revokeEdgeAndWait('logout', { receipt: true });
    await started.promise;
    expect(JSON.parse(await fs.readFile(journal, 'utf8')).pending).toBe(true);
    const next = await connect();
    const opening = next.configureEdge(config('replacement'));
    release.resolve();
    expect(await request).toMatchObject({ status: 'failed', reason: 'stale_connection' });
    await opening;
    expect(await store.read()).toMatchObject({ deviceId: 'replacement' });
  });

  it('durable revoke suppresses unchanged environment bootstrap across a daemon restart without a store', async () => {
    relay = await createTestRelay();
    vi.stubEnv('CINDY_REMOTE_DAEMON_EDGE_WS_URL', relay.url);
    vi.stubEnv('CINDY_REMOTE_DAEMON_EDGE_TOKEN', crypto.randomUUID());
    try {
      const { connect, manager } = await bootRevocation();
      const opened = relay.nextFrame(e => e.kind === 'hello');
      expect(await manager.startFromEnvOrStore()).toBe(true);
      await opened;
      const client = await connect();
      expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toEqual({ status: 'confirmed' });
      client.disconnect();
      await daemon!.close();
      vi.stubEnv('CINDY_REMOTE_DAEMON_DEVICE_NAME', 'renamed');
      const reboot = await bootRevocation();
      expect(await reboot.manager.startFromEnvOrStore()).toBe(false);
      expect(reboot.manager.edge).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });

  it('durable revoke bounds the wait on missing replies and does not send an unscoped fallback', async () => {
    const { client } = await diskFixture();
    const request = vi.spyOn(DaemonApiChannel.prototype, 'request').mockRejectedValueOnce(new Error('REMOTE_DAEMON_REQUEST_TIMEOUT'));
    const legacy = vi.spyOn(client, 'revokeEdge');
    try {
      expect(await client.revokeEdgeAndWait('logout')).toMatchObject({ status: 'failed', reason: 'unconfirmed' });
      expect(request).toHaveBeenCalledWith('/api/edge/revoke', expect.objectContaining({ timeoutMs: 2000 }));
      expect(legacy).not.toHaveBeenCalled();
    } finally { request.mockRestore(); legacy.mockRestore(); }
  });

  it('durable revoke fails closed on marker failure and never treats a non-success response as confirmation', async () => {
    const { client, store, journal, manager } = await diskFixture();
    const failed = vi.spyOn(DaemonApiChannel.prototype, 'request').mockResolvedValueOnce({ status: 503, body: null });
    try {
      expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toMatchObject({ status: 'failed' });
    } finally { failed.mockRestore(); }
    await fs.mkdir(journal);
    expect(await client.revokeEdgeAndWait('logout', { receipt: true })).toEqual({ status: 'failed', reason: 'marker_failed' });
    expect(manager.edge).toBeNull();
    expect(store.clear).not.toHaveBeenCalled();
    expect(await manager.startFromEnvOrStore()).toBe(false);
  });
});
