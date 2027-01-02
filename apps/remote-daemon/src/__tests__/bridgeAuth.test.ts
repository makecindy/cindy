import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { RemoteDaemonEdgeManager } from '../edge/edgeManager.js';
import { authenticateClient, authenticateDaemon } from '../bridgeAuth.js';
import { discoverRemoteDaemon, openDaemonApi, RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { runCli } from '../cli.js';
import { buildRemoteDaemonPaths } from '../paths.js';
import type { RemoteDaemonEdgeConfig } from '../protocol.js';
import { restartPlatformService } from '../service/serviceManager.js';

const adapter = { platform: process.platform, listDisplays: async () => [], canControl: async () => true };
const FAKE_TOKEN = 'fake-token-'.repeat(6);
const INSTANCE = 'recorded-instance';
const EDGE_CONFIG: RemoteDaemonEdgeConfig = {
  mode: 'self-hosted-relay', deviceName: 'fake-device', relayId: 'fixture', baseUrl: 'http://127.0.0.1:9',
  wsUrl: 'ws://127.0.0.1:9', deviceId: 'fake-device', ownerPublicKey: 'fake-public', credential: 'FAKE-CREDENTIAL',
  signingSeed: 'FAKE-SIGNING-KEY',
};
const upgrade = {
  runningVersion: '1.0.0', stagedVersion: null, previousVersion: null, status: 'idle', blockReasons: [],
  stagedAt: null, lastBusyAt: null, disconnectGraceMs: 0, applyAttempts: 0,
};

describe('desktop and remote desktop service confirm each other before syncing', () => {
  let tmpRoot = '';
  const cleanups: Array<() => unknown> = [];

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bridge-auth-'));
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await fs.rm(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function client(rootDir = tmpRoot) {
    const bridge = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', desktopStandby: true, appVersion: '1.0.0', onInvoke: async () => null,
    });
    cleanups.push(() => bridge.disconnect());
    return bridge;
  }

  async function startDaemon(version = '1.0.0') {
    const daemon = new RemoteDaemonServer({ rootDir: tmpRoot, version, adapter });
    const manager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(manager);
    const applyConfig = vi.spyOn(manager, 'applyConfig').mockResolvedValue(undefined);
    cleanups.push(() => daemon.close());
    const endpoint = await daemon.start();
    return { daemon, endpoint, applyConfig };
  }

  async function listenAtRecordedEndpoint(
    reply: (socket: WebSocket, message: Record<string, unknown> | null) => void,
    record: Record<string, unknown> = {},
  ) {
    const received: string[] = [];
    let connections = 0;
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    cleanups.push(() => new Promise<void>(resolve => {
      for (const socket of server.clients) socket.terminate();
      server.close(() => resolve());
    }));
    server.on('connection', (socket, request) => {
      connections++;
      received.push(JSON.stringify(request.rawHeaders));
      socket.on('error', () => {});
      socket.on('message', raw => {
        received.push(String(raw));
        reply(socket, JSON.parse(String(raw)) as Record<string, unknown>);
      });
      reply(socket, null);
    });
    const { port } = server.address() as { port: number };
    const paths = buildRemoteDaemonPaths(tmpRoot);
    await fs.mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(paths.tokenFile, FAKE_TOKEN, { mode: 0o600 });
    await fs.writeFile(paths.endpointFile, JSON.stringify({
      protocolVersion: 1, daemonVersion: '1.0.0', instanceId: INSTANCE, mutualAuth: true,
      url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/upstream`, pid: process.pid, ...record,
    }), { mode: 0o600 });
    return { received, connections: () => connections };
  }

  const welcome = (instanceId = INSTANCE) => JSON.stringify({
    type: 'welcome', desktopSession: 'session', revokeScope: 'scope', protocolVersion: 1, daemonVersion: '1.0.0',
    instanceId, activeRemoteDesktop: null, upgrade,
  });

  it.each([
    ['missing confirmation', (socket: WebSocket) => { socket.send(welcome()); }],
    ['invalid confirmation', (socket: WebSocket, message: Record<string, unknown> | null) => {
      if (!message) return;
      socket.send(JSON.stringify({ type: 'auth-challenge', nonce: message.nonce, proof: message.nonce }));
      socket.send(JSON.stringify({ type: 'auth-ok' }));
      socket.send(welcome());
    }],
  ])('does not sync until the service confirms its identity (%s)', async (_name, reply) => {
    const peer = await listenAtRecordedEndpoint(reply);
    const bridge = client();
    const connecting = bridge.connect();
    bridge.syncEdgeConfig(EDGE_CONFIG);
    await expect(connecting).rejects.toThrow('REMOTE_DAEMON_AUTH_FAILED');
    bridge.syncEdgeConfig(EDGE_CONFIG);
    await bridge.configureEdge(EDGE_CONFIG).catch(() => {});
    expect(peer.connections()).toBe(1);
    const wire = peer.received.join('\n');
    expect(wire).not.toContain(FAKE_TOKEN);
    expect(wire).not.toContain('FAKE-CREDENTIAL');
    expect(wire).not.toContain('FAKE-SIGNING-KEY');
    expect(wire).not.toContain('"hello"');
    expect(bridge.isConnected).toBe(false);
  });

  it('stops when the welcome names a different service instance than the recorded one', async () => {
    const authenticated: Array<Promise<void>> = [];
    const peer = await listenAtRecordedEndpoint((socket, message) => {
      if (!message) authenticated.push(authenticateClient(socket, { token: FAKE_TOKEN, instanceId: INSTANCE }));
      if (message?.type === 'hello') socket.send(welcome('another-instance'));
    });
    const bridge = client();
    await expect(bridge.connect()).rejects.toThrow('REMOTE_DAEMON_INSTANCE_MISMATCH');
    await Promise.all(authenticated);
    bridge.syncEdgeConfig(EDGE_CONFIG);
    expect(peer.received.join('\n')).not.toContain('FAKE-CREDENTIAL');
  });

  it('syncs configuration and answers requests on the confirmed connection', async () => {
    const { daemon, endpoint, applyConfig } = await startDaemon();
    const sent = vi.spyOn(WebSocket.prototype, 'send');
    const fetched = vi.spyOn(globalThis, 'fetch');
    const bridge = client();
    await expect(bridge.connect()).resolves.toMatchObject({ instanceId: endpoint.instanceId });
    bridge.syncEdgeConfig(EDGE_CONFIG);
    await vi.waitFor(() => expect(applyConfig).toHaveBeenCalledWith(EDGE_CONFIG));
    await bridge.configureEdge({ ...EDGE_CONFIG, deviceName: 'renamed' });
    expect(applyConfig).toHaveBeenLastCalledWith({ ...EDGE_CONFIG, deviceName: 'renamed' });
    await expect(bridge.fetchStatus()).resolves.toMatchObject({ instanceId: endpoint.instanceId, upstream: { attached: true } });
    const wire = sent.mock.calls.map(([data]) => String(data)).join('\n');
    expect(wire).toContain('FAKE-CREDENTIAL');
    expect(wire).not.toContain(daemon.token);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('uses a new token after a restart and reconnects to the restarted service', async () => {
    const first = await startDaemon();
    const bridge = client();
    await bridge.connect();
    const recorded = (await discoverRemoteDaemon(tmpRoot))!;
    await first.daemon.close();
    await vi.waitFor(() => expect(bridge.isConnected).toBe(false));

    const paths = buildRemoteDaemonPaths(tmpRoot);
    await fs.writeFile(paths.endpointFile, JSON.stringify(recorded.endpoint));
    await expect(bridge.connect()).rejects.toThrow();

    const second = await startDaemon();
    expect(second.daemon.token).not.toBe(recorded.token);
    await expect(bridge.connect(recorded.endpoint.instanceId)).resolves.toMatchObject({ instanceId: second.endpoint.instanceId });
    bridge.syncEdgeConfig(EDGE_CONFIG);
    await vi.waitFor(() => expect(second.applyConfig).toHaveBeenCalledWith(EDGE_CONFIG));

    const outdated = new WebSocket(second.endpoint.wsUrl);
    await expect(authenticateDaemon(outdated, { token: recorded.token, instanceId: second.endpoint.instanceId }))
      .rejects.toThrow('REMOTE_DAEMON_AUTH_FAILED');
  });

  it.each([
    ['skips the proof', { type: 'hello', protocolVersion: 1, kind: 'desktop', appVersion: '1.0.0', pid: 1 }],
    ['sends a request first', { type: 'api-request', id: 'early', method: 'GET', path: '/api/status' }],
    ['sends too much data', { type: 'auth-start', nonce: 'a'.repeat(64), padding: 'x'.repeat(64 * 1024) }],
  ])('closes a client that %s', async (_name, message) => {
    const { daemon, endpoint } = await startDaemon();
    const socket = new WebSocket(endpoint.wsUrl);
    const replies: string[] = [];
    socket.on('error', () => {});
    socket.on('message', raw => replies.push(String(raw)));
    await once(socket, 'open');
    const closed = once(socket, 'close');
    socket.send(JSON.stringify(message));
    await closed;
    expect(replies.join()).not.toContain(endpoint.instanceId);
    expect(daemon.getStatus().upstream.attached).toBe(false);
  });

  it('closes a client that answers the challenge incorrectly', async () => {
    const { daemon, endpoint } = await startDaemon();
    const socket = new WebSocket(endpoint.wsUrl);
    socket.on('error', () => {});
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'auth-start', nonce: 'a'.repeat(64) }));
    const [raw] = await once(socket, 'message');
    const challenge = JSON.parse(String(raw)) as { type: string; proof: string };
    expect(challenge.type).toBe('auth-challenge');
    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ type: 'auth-proof', proof: challenge.proof }));
    await closed;
    expect(daemon.getStatus().upstream.attached).toBe(false);
  });

  it('shuts down promptly while other local connections are still open', async () => {
    const { daemon, endpoint } = await startDaemon();
    const waiting = new WebSocket(endpoint.wsUrl);
    waiting.on('error', () => {});
    await once(waiting, 'open');
    const observer = await openDaemonApi(tmpRoot);
    const closed = once(waiting, 'close');
    await daemon.close();
    await closed;
    await expect(observer.request('/api/status')).rejects.toThrow();
  });

  it('does not contact a recorded service that cannot confirm its identity', async () => {
    const peer = await listenAtRecordedEndpoint(() => {}, { mutualAuth: undefined });
    await expect(client().connect()).rejects.toThrow('REMOTE_DAEMON_UPGRADE_REQUIRED');
    await expect(openDaemonApi(tmpRoot)).rejects.toThrow('REMOTE_DAEMON_UPGRADE_REQUIRED');
    expect(peer.connections()).toBe(0);
  });

  it('still accepts a desktop release that predates the exchange', async () => {
    const { daemon, endpoint, applyConfig } = await startDaemon();
    const socket = new WebSocket(endpoint.wsUrl, {
      headers: { authorization: `Bearer ${daemon.token}`, 'x-cindy-daemon-instance': endpoint.instanceId },
    });
    cleanups.push(() => socket.terminate());
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'hello', protocolVersion: 1, kind: 'desktop', appVersion: '0.9.0', pid: 1 }));
    const [raw] = await once(socket, 'message');
    expect(JSON.parse(String(raw))).toMatchObject({ type: 'welcome', instanceId: endpoint.instanceId });
    socket.send(JSON.stringify({ type: 'edge-config-sync', config: EDGE_CONFIG, revision: 1 }));
    await vi.waitFor(() => expect(applyConfig).toHaveBeenCalledWith(EDGE_CONFIG));

    const refused = new WebSocket(endpoint.wsUrl, {
      headers: { authorization: 'Bearer ' + 'b'.repeat(64), 'x-cindy-daemon-instance': endpoint.instanceId },
    });
    await expect(once(refused, 'open')).rejects.toThrow('401');
  });

  it('lets the command line read status and stage an upgrade through the confirmed connection', async () => {
    const { daemon } = await startDaemon();
    const stage = vi.spyOn(daemon.upgradeController, 'stageUpgrade').mockResolvedValue(daemon.upgradeController.getSnapshot());
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(await runCli(['status', '--root', tmpRoot])).toBe(0);
      expect(await runCli(['stage-upgrade', '--root', tmpRoot, '--version', '2.0.0', '--source', tmpRoot, '--sha256', 'c'.repeat(64)])).toBe(0);
      expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({ instanceId: daemon.instanceId });
    } finally {
      output.mockRestore();
    }
    expect(stage).toHaveBeenCalledWith(expect.objectContaining({ version: '2.0.0', sha256: 'c'.repeat(64) }));
    expect(daemon.getStatus().upstream.attached).toBe(false);
  });
});

it.each([
  ['darwin', ['launchctl', 'kill', 'SIGTERM', 'gui/501/app.cindy-test.remote-daemon']],
  ['linux', ['systemctl', '--user', 'restart', 'cindy-test-remote-daemon.service']],
  ['win32', ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', expect.stringMatching(
    /Stop-ScheduledTask -TaskName 'cindy-test-remote-daemon'.*Start-ScheduledTask -TaskName 'cindy-test-remote-daemon'/)]],
] as const)('restarts the registered %s service and reports when it is absent', async (platform, expected) => {
  const commands: string[][] = [];
  const options = { daemonRoot: '/fake/root', platform, brandSlug: 'cindy-test', getUid: () => 501 };
  expect(await restartPlatformService({ ...options, runCommand: async (file, args) => {
    commands.push([file, ...args]);
    return { stdout: '', stderr: '' };
  } })).toBe(true);
  expect(commands).toEqual([expected]);
  expect(await restartPlatformService({ ...options, runCommand: async () => { throw new Error('not registered'); } })).toBe(false);
});
