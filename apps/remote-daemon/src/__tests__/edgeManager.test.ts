/**
 * 测试价值
 * - 生产入口与可观察结果：验证独立守护进程的 `RemoteDaemonEdgeManager` 与生产 CLI `start` 入口：
 *   (1) 严格执行方案 B-精简：拒绝任何含 `refreshToken`/`accountRefreshToken` 的配置（`DAEMON_REFRESH_TOKEN_FORBIDDEN`）；
 *       `delegated-relay` 仅存内存、永不落盘，支持在途无断连刷新短效 token，过期后拒绝重连；
 *   (2) 支持可撤销设备凭据（`self-hosted-relay` 帧签名认证 + `agent-net` 真实 Ed25519/X25519 设备证书验签与过期拦截），
 *       且在收到 `edge-revoke`（退出登录）或 relay `4410`（设备已移除）时立即停连、清存储并终止远桌会话；
 *   (3) 生产入口 `dist/daemon.mjs start` 启动即自动挂载 `RemoteDaemonEdgeManager`，收到桥接配置后主动连上 relay，
 *       且在上游退出升级期间持续本地响应远程桌面。
 * - Bug／规则依据：PR #15119 review thread `PRRT_kwDOTgdRUs6_A6-F` & docs/dev-rules/credentials-and-local-storage.md。
 * - 现有覆盖缺口：此前缺少 `RemoteDaemonEdgeManager` 与生产 CLI 入口拉起网络边缘的端到端回归测试。
 * - 最小失败输入：传入含 `refreshToken` 的配置若未抛出，或 `4410`/`edge-revoke` 未停远桌与清凭据即违反安全边界。
 * - tier：unit（本地 loopback 0 端口 WS relay + 内存凭据存储 + 真实生产 bundle 子进程，无固定 sleep，运行 < 3s）。
 */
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
import { publicBytes } from '@cindy/agent-net-relay';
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
import { RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import {
  RemoteDaemonEdgeManager,
  type RevocableEdgeCredentialStore,
} from '../edge/edgeManager.js';
import type { RemoteDaemonEdgeConfig } from '../protocol.js';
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

    // A different device name replaces the whole edge; its epoch must continue
    // instead of restarting at 1, otherwise the still-attached bridge keeps the
    // larger old epoch and daemon push guards never match the new links.
    const helloSecond = relay.nextFrame((e) => e.kind === 'hello');
    await edgeManager.applyConfig(config('Daemon-Mac-2'));
    await helloSecond;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    bridge.disconnect();
    const second = await bridge.connect();
    expect(second.connectionEpoch).toBeGreaterThan(first.connectionEpoch);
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

    // 1. Refresh token must NEVER be accepted anywhere in edge config.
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

    // 2. Apply delegated-relay: connects to relay, NEVER writes to credentialStore.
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

    // Start an active remote desktop session over relay.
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

    // 3. Refresh short-lived access token in-place: MUST NOT tear down active connection or session!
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

    // 4. Settings sync revoking active controller immediately stops remote desktop and closes inbound link.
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

    // 5. Explicit logout revocation stops edge immediately and clears credentialStore.
    await edgeManager.revoke('logout');
    expect(daemon.getStatus().deviceLinkConnected).toBe(false);
    expect(edgeManager.authMode).toBeNull();
    expect(credStore.clears).toBeGreaterThanOrEqual(1);

    // 6. Relay close 4410 (device-removed) auto-revokes edge, stops remote desktop, and clears store!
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

    // 1. Self-hosted relay config persists into OS credentialStore and connects with CindyRelay scheme.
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

    // Restart edgeManager from store without Desktop online.
    edgeManager.dispose();
    edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore: credStore.store });
    daemon.attachEdgeManager(edgeManager);
    const restoredHello = relay.nextFrame((e) => e.kind === 'hello');
    const startedFromStore = await edgeManager.startFromEnvOrStore();
    expect(startedFromStore).toBe(true);
    await restoredHello;
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    // 2. Tampered or expired Agent-Net DeviceCertificate must fail closed.
    const tampered = createSignedAgentNetConfig({ relayUrl: relay.httpBase, tamperSignature: true });
    await expect(edgeManager.applyConfig(tampered)).rejects.toThrow('AGENT_NET_IDENTITY_INVALID');
    expect(daemon.getStatus().deviceLinkConnected).toBe(false);
    expect(edgeManager.authMode).toBeNull();
    expect(credStore.stored).toBeNull();

    const expired = createSignedAgentNetConfig({ relayUrl: relay.httpBase, expiresInMs: -5_000 });
    await expect(edgeManager.applyConfig(expired)).rejects.toThrow('AGENT_NET_CERTIFICATE_EXPIRED');

    // 3. Valid Agent-Net DeviceCertificate passes cryptographic verification and persists without fallback token.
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

    // Revoking clears stored Agent-Net device certificate.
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

    // Attach bridge client, push delegated-relay config over bridge, verify CLI daemon connects to relay!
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

    // Start remote desktop over relay, disconnect bridge (simulating Desktop upgrade), verify heartbeat succeeds!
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
    const cliBridge = bridge;
    await vi.waitFor(async () => expect((await cliBridge.fetchStatus()).upstream.upgrading).toBe(true));
    bridge.disconnect();
    bridge = null;
    await vi.waitFor(async () => expect((await cliBridge.fetchStatus()).upstream.attached).toBe(false));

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
});
