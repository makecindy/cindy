import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkClient,
  DeviceLinkError,
  PROTOCOL_VERSION,
  REMOTE_INVOKE_ALLOWLIST,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  isUnlinkedPushChannel,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type PushPayload,
} from '@cindy/device-link';
import {
  handleGhostCall,
  handleGhostInfo,
  handleGhostList,
  handleGhostManual,
} from 'cindy-tools';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostConfirmSlot } from '../../cindy-brain/confirmSlot.js';
import { GhostFormSlot } from '../../cindy-brain/formSlot.js';
import { GhostPickSlot } from '../../cindy-brain/pickSlot.js';
import { RemoteGhostCallTracker } from '../../cindy-brain/remoteGhostCallBase.js';
import {
  getDesktopMcpToolApprovalPolicy,
  setGhostToolApprovalResolver,
  setRemoteGhostToolApprovalResolver,
} from '../../maker-host/mcp-tool-approval-policy.js';
import { createGhostGateway, type PluginGatewayPorts } from '../../mcp-integrations/ghost.js';
import { createRemotePluginCallService, type RemotePluginCallService } from '../remotePluginCallService.js';

function parseMcpJson(result: { content: Array<{ type?: string; text?: string }> }): Record<string, unknown> {
  const firstText = result.content.find((item) => typeof item.text === 'string');
  return JSON.parse(firstText?.text ?? '{}') as Record<string, unknown>;
}

function makePlugin(dir: string, overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    dir,
    enabled: true,
    namespace: null,
    namespaceState: 'confirmed',
    approval: {
      state: 'approved',
      revision: 'rev-1',
      fingerprint: 'fp-1',
    },
    manifest: {
      id: 'feishu',
      kind: 'chip',
      name: '飞书',
      version: '1.0.0',
      whenToUse: '查询飞书消息、日历和审批',
      confirm: true,
      form: true,
      pick: true,
      tools: [
        { name: 'read_messages', description: '查询飞书群消息', approval: 'auto' },
        { name: 'unapproved_auto', description: '未批准自动工具', approval: 'auto' },
        { name: 'send_message', description: '发送飞书消息' },
        { name: 'delete_group', description: '删除飞书群', approval: 'each-call' },
      ],
      manual: {
        items: [{ dir: 'docs', name: 'guide', description: '飞书使用手册' }],
      },
    },
    approvedAutoTools: ['read_messages'],
    ...overrides,
  } as InstalledGhost;
}

function createGatewayFixture(opts: {
  ghosts: InstalledGhost[];
  setupState?: 'ready' | 'required';
  callGhostTool?: ReturnType<typeof vi.fn>;
  getRemoteService?: () => RemotePluginCallService | null;
  isSessionBlocked?: () => boolean;
  marketSearch?: ReturnType<typeof vi.fn>;
}) {
  let setupState = opts.setupState ?? 'ready';
  const tracker = new RemoteGhostCallTracker();
  const registerCall = vi.fn();
  const publishPluginAppResult = vi.fn(async () => {});
  const callGhostTool = opts.callGhostTool ?? vi.fn(async () => ({
    ok: true as const,
    result: {
      messages: [{ sender: '张三', text: '下午三点开会' }],
      _meta: { internal: 'strip-me' },
      xdt_card_id: 'b-local-card',
    },
  }));
  const marketSearch = opts.marketSearch ?? vi.fn(async () => ({
    ok: true,
    items: [],
    has_more: false,
    complete: true,
    unavailable_sources: [],
  }));

  const ports = {
    publishPluginAppResult,
    pluginModelResult: (value: unknown) => value,
    createPluginMarketAgentTools: () => ({
      search: marketSearch,
      install: vi.fn(),
    }),
    createTaskInstallConsentPrompt: vi.fn(),
    getBotAuthorizationService: () => null,
    isBotAuthorizationSession: async () => false,
    getSessionFsSnapshot: () => null,
    getGhostCardService: () => ({
      registerCall,
      finalizeCall: vi.fn(() => null),
      isTurnEnd: vi.fn(() => false),
    }),
    getGhostManager: () => ({
      list: () => opts.ghosts,
      findInstalledInstance: (id: string) =>
        opts.ghosts.find((g) => g.manifest.id === id || `_root__${g.manifest.id}` === id) ?? null,
      readApprovedInstallReceipt: () => null,
    }),
    listInstalledGhostsAsync: async () => opts.ghosts,
    getGhostPipeDispatcher: () => ({ callGhostTool }),
    getGhostSetupAssessment: () => ({ state: setupState, revision: 'setup-1', requirements: [] }),
    getRemoteGhostCallTracker: () => tracker,
    getRemotePluginCallService: () => opts.getRemoteService?.() ?? null,
    captureRemotePluginCaller: (ctx?: { sessionId?: string; sessionInstanceId?: string }) => {
      const check = () => Boolean(ctx?.sessionId) && opts.isSessionBlocked?.() !== true;
      const allowed = check();
      return {
        allowed,
        assertCurrent: () => {
          if (!allowed || !check()) throw new Error('[PERMISSION_DENIED] Remote plugin caller blocked');
        },
      };
    },
    captureGhostMutationOwnerForMcp: () => ({ ownerKey: 'owner-1', generation: 1 }),
    acquireGhostMutationLeaseForMcp: async () => ({ release: () => {} }),
    isGhostAvailableForActiveSession: () => true,
    getGhostHandoffStore: () => ({
      currentRoot: () => '',
      hold: () => () => {},
      import: async () => [],
      delete: async () => true,
    }),
    blobStore: {} as PluginGatewayPorts['blobStore'],
    commitMessageMediaRefs: async () => ({}),
    resolveGhostAttachmentUrl: async () => null,
    t: (key: string) => key,
    getGhostSetupCoordinator: () => {
      throw new Error('setupCoordinator must never run on remote host B');
    },
  } as unknown as PluginGatewayPorts;

  return {
    gateway: createGhostGateway(ports),
    tracker,
    registerCall,
    publishPluginAppResult,
    callGhostTool,
    marketSearch,
    setSetupState(next: 'ready' | 'required') {
      setupState = next;
    },
  };
}

interface RelayTestNode {
  deviceId: string;
  deviceName: string;
  client: DeviceLinkClient;
  service: RemotePluginCallService;
  gateway: ReturnType<typeof createGatewayFixture>;
  onlinePeers: Set<string>;
  getMcpDeps(sessionId: string): ReturnType<ReturnType<typeof createGhostGateway>['getCindyGhostsMcpDeps']>;
  getRemoteControlEnabled(): boolean;
  setRemoteControlEnabled(next: boolean): void;
  setSessionBlocked(next: boolean): void;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function createRealRelayCluster(opts: {
  pluginDir: string;
  ghostsA?: InstalledGhost[];
  ghostsB?: InstalledGhost[];
  callGhostToolB?: ReturnType<typeof vi.fn>;
  callTimeoutMs?: number;
}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as { port: number };

  const sockets = new Map<string, WebSocket>();
  const deviceMeta = new Map<string, { deviceName: string; remoteControlEnabled: boolean }>();
  const wireFrames: Array<{ src: string; dst?: string; kind: string; channel?: string; raw: Envelope }> = [];
  let dropNextReceiptPush = false;
  let capturedRevokeFrame: { dst: string; raw: Envelope } | null = null;

  function broadcastPresence(deviceId: string, online: boolean): void {
    const meta = deviceMeta.get(deviceId) ?? { deviceName: deviceId, remoteControlEnabled: true };
    const env: Envelope = {
      v: PROTOCOL_VERSION,
      kind: 'presence-changed',
      payload: {
        deviceId,
        deviceName: meta.deviceName,
        platform: 'darwin',
        appVersion: 'test',
        online,
        remoteControlEnabled: meta.remoteControlEnabled,
        busy: false,
      },
    };
    const serialized = JSON.stringify(env);
    for (const [peerId, peerSocket] of sockets) {
      if (peerId !== deviceId && peerSocket.readyState === WebSocket.OPEN) {
        peerSocket.send(serialized);
      }
    }
  }

  server.on('connection', (socket, request) => {
    const id = (request.url ?? '/').slice(1);
    sockets.set(id, socket);
    socket.on('message', (bytes) => {
      const msg = JSON.parse(bytes.toString()) as Envelope;
      if (msg.kind === 'hello') {
        const hello = (msg.payload ?? {}) as { deviceName?: string; remoteControlEnabled?: boolean };
        deviceMeta.set(id, {
          deviceName: hello.deviceName ?? id,
          remoteControlEnabled: hello.remoteControlEnabled !== false,
        });
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { deviceId: id, userId: 'same-account-user', serverProtocolVersion: PROTOCOL_VERSION },
        }));
        for (const [existingId, existingSocket] of sockets) {
          if (existingId === id || existingSocket.readyState !== WebSocket.OPEN) continue;
          const existingMeta = deviceMeta.get(existingId);
          if (existingMeta) {
            socket.send(JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'presence-changed',
              payload: {
                deviceId: existingId,
                deviceName: existingMeta.deviceName,
                platform: 'darwin',
                appVersion: 'test',
                online: true,
                remoteControlEnabled: existingMeta.remoteControlEnabled,
                busy: false,
              },
            }));
          }
        }
        broadcastPresence(id, true);
        return;
      }
      if (msg.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        return;
      }
      const payloadRec = msg.payload && typeof msg.payload === 'object'
        ? (msg.payload as { channel?: unknown; payload?: { kind?: unknown } })
        : undefined;
      const channel = typeof payloadRec?.channel === 'string' ? payloadRec.channel : undefined;
      const stamped: Envelope = { ...msg, src: id };
      wireFrames.push({ src: id, dst: msg.dst, kind: msg.kind, channel, raw: stamped });

      if (msg.kind === 'push' && channel === REMOTE_PLUGIN_CATALOG_CHANNEL && payloadRec?.payload?.kind === 'revoke' && msg.dst) {
        capturedRevokeFrame = { dst: msg.dst, raw: stamped };
      }
      if (dropNextReceiptPush && msg.kind === 'push' && channel === REMOTE_PLUGIN_RECEIPT_CHANNEL) {
        dropNextReceiptPush = false;
        return;
      }
      if (msg.dst) {
        const dstSocket = sockets.get(msg.dst);
        if (dstSocket && dstSocket.readyState === WebSocket.OPEN) {
          dstSocket.send(JSON.stringify(stamped));
        }
      }
    });
    socket.on('close', () => {
      if (sockets.get(id) === socket) {
        sockets.delete(id);
        broadcastPresence(id, false);
      }
    });
  });

  function createNode(config: {
    deviceId: string;
    deviceName: string;
    ghosts: InstalledGhost[];
    callGhostTool?: ReturnType<typeof vi.fn>;
  }): RelayTestNode {
    let remoteControlEnabled = true;
    let sessionBlocked = false;
    let serviceRef: RemotePluginCallService | null = null;
    const onlinePeers = new Set<string>();
    const peerNames = new Map<string, string>();

    const gateway = createGatewayFixture({
      ghosts: config.ghosts,
      callGhostTool: config.callGhostTool,
      getRemoteService: () => serviceRef,
      isSessionBlocked: () => sessionBlocked,
    });

    const client = new DeviceLinkClient({
      getWsUrl: () => `ws://127.0.0.1:${port}/${config.deviceId}`,
      getToken: async () => 'test-token',
      getHello: () => ({
        deviceName: config.deviceName,
        platform: 'darwin',
        appVersion: 'test',
        remoteControlEnabled,
        busy: false,
      }),
      createWebSocket: (url) => new WebSocket(url) as never,
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 },
    });

    const invokeWithLinkRecovery = async (
      peerId: string,
      channel: string,
      args: unknown[],
      invokeOpts?: { preSend?: () => void; onRequestWritten?: () => void; cancelBeforeWrite?: AbortSignal },
    ): Promise<unknown> => {
      invokeOpts?.preSend?.();
      if (invokeOpts?.cancelBeforeWrite) {
        invokeOpts.cancelBeforeWrite.throwIfAborted();
        if (!client.isLinkReady(peerId) || client.needsLinkRecovery(peerId)) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready link');
        }
      } else if (!client.isLinkReady(peerId) || client.needsLinkRecovery(peerId)) {
        await client.openLink(peerId, {
          controllerName: config.deviceName,
          protocolVersion: PROTOCOL_VERSION,
          appVersion: 'test',
          capabilities: [],
        });
        invokeOpts?.preSend?.();
      }
      const reply: InvokeResultPayload = await client.invoke(peerId, { channel, args }, 4_000, {
        ...(invokeOpts?.preSend ? { preSend: invokeOpts.preSend } : {}),
        ...(invokeOpts?.onRequestWritten ? { onRequestWritten: invokeOpts.onRequestWritten } : {}),
        ...(invokeOpts?.cancelBeforeWrite ? { cancelBeforeWrite: invokeOpts.cancelBeforeWrite } : {}),
      });
      if (!reply.ok) {
        const code = reply.error?.code;
        const message = reply.error?.message ?? 'Remote invoke failed';
        if (code && code !== 'IPC_ERROR') {
          throw new DeviceLinkError(code, message);
        }
        throw new Error(message);
      }
      return reply.result;
    };

    const service = createRemotePluginCallService({
      getSelfDeviceName: () => config.deviceName,
      isPeerEligible: (peerId) => peerId !== config.deviceId && onlinePeers.has(peerId),
      canAcceptInboundFrom: (peerId) => remoteControlEnabled && peerId !== config.deviceId && onlinePeers.has(peerId),
      listOnlinePeerIds: () => [...onlinePeers],
      getPeerDisplayName: (peerId) => peerNames.get(peerId),
      sendPush: (peerId, channel, payload) => {
        client.sendPush(peerId, channel, payload);
      },
      invokePeer: (peerId, channel, args, invokeOpts) => invokeWithLinkRecovery(peerId, channel, args, invokeOpts),
      listLocalReadyPlugins: () => gateway.gateway.listLocalReadyPluginSnapshots(),
      readRemoteGhostManual: (req) => gateway.gateway.readRemoteGhostManual(req),
      executeRemoteGhostCall: (req) => gateway.gateway.executeRemoteGhostCall(req),
      callTimeoutMs: opts.callTimeoutMs ?? 4_000,
    });
    serviceRef = service;

    client.onPresenceChanged((snap) => {
      peerNames.set(snap.deviceId, snap.deviceName);
      if (snap.online) {
        const wasOnline = onlinePeers.has(snap.deviceId);
        onlinePeers.add(snap.deviceId);
        if (!wasOnline) service.onPeerOnline(snap.deviceId);
      } else {
        onlinePeers.delete(snap.deviceId);
        service.onPeerOffline(snap.deviceId);
      }
    });

    client.onFrame((env) => {
      if (!env.src) return;
      if (env.kind === 'link-open' && env.id) {
        if (!remoteControlEnabled) {
          client.closeLink(env.src, 'toggle-off', 'inbound', env.id);
          return;
        }
        client.sendLinkAccept(env.src, env.id, {
          appVersion: 'test',
          allowlistHash: 'test-hash',
          capabilities: [],
        });
        return;
      }
      if (env.kind === 'push') {
        const push = env.payload as PushPayload | undefined;
        if (push?.channel === REMOTE_PLUGIN_CATALOG_CHANNEL) {
          service.handleCatalogPush(env.src, push.payload);
          return;
        }
        if (push?.channel === REMOTE_PLUGIN_RECEIPT_CHANNEL) {
          service.handleReceiptPush(env.src, push.payload);
          return;
        }
        return;
      }
      if (env.kind === 'invoke' && env.id) {
        const inv = env.payload as InvokePayload | undefined;
        if (!inv?.channel || !REMOTE_INVOKE_ALLOWLIST.has(inv.channel)) {
          client.sendInvokeResult(env.src, env.id, {
            ok: false,
            error: { code: 'CHANNEL_NOT_ALLOWED', message: `Channel not allowed: ${inv?.channel}` },
          });
          return;
        }
        if (inv.channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL) {
          void service
            .handleInvoke(env.src, inv.args?.[0])
            .then((result) => {
              client.sendInvokeResult(env.src!, env.id!, { ok: true, result });
            })
            .catch((err) => {
              client.sendInvokeResult(env.src!, env.id!, {
                ok: false,
                error: { code: 'IPC_ERROR', message: err instanceof Error ? err.message : String(err) },
              });
            });
        }
      }
    });

    return {
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      client,
      service,
      gateway,
      onlinePeers,
      getMcpDeps(sessionId: string) {
        return gateway.gateway.getCindyGhostsMcpDeps(
          { sessionId, sessionInstanceId: `inst-${sessionId}`, workingDir: '/tmp/a-project', agentKind: 'codex' },
          {
            getLiveSessionGrantState: () => ({
              sessionId,
              sessionInstanceId: `inst-${sessionId}`,
              permissionMode: 'default',
              remoteHostId: null,
            }),
            pluginMarket: {} as never,
          },
        );
      },
      getRemoteControlEnabled: () => remoteControlEnabled,
      setRemoteControlEnabled(next: boolean) {
        remoteControlEnabled = next;
        const meta = deviceMeta.get(config.deviceId);
        if (meta) meta.remoteControlEnabled = next;
        service.onRemoteControlChanged(next);
      },
      setSessionBlocked(next: boolean) {
        sessionBlocked = next;
      },
    };
  }

  const nodeA = createNode({
    deviceId: 'dev-mac-a',
    deviceName: 'MacBook A',
    ghosts: opts.ghostsA ?? [],
  });
  const nodeB = createNode({
    deviceId: 'dev-mac-b',
    deviceName: 'Mac Mini B',
    ghosts: opts.ghostsB ?? [makePlugin(opts.pluginDir)],
    callGhostTool: opts.callGhostToolB,
  });

  nodeA.client.start();
  nodeB.client.start();

  await waitFor(
    () =>
      nodeA.service.isPeerSupported('dev-mac-b')
      && nodeB.service.isPeerSupported('dev-mac-a')
      && nodeA.service.catalogStore.hasDevice('dev-mac-b'),
    4_000,
    'real WS handshake & unlinked catalog sync',
  );

  return {
    nodeA,
    nodeB,
    wireFrames,
    dropNextReceipt() {
      dropNextReceiptPush = true;
    },
    terminateSocket(deviceId: string) {
      sockets.get(deviceId)?.terminate();
    },
    replayCapturedRevoke() {
      if (!capturedRevokeFrame) throw new Error('No revoke frame captured');
      const dstSocket = sockets.get(capturedRevokeFrame.dst);
      if (!dstSocket || dstSocket.readyState !== WebSocket.OPEN) {
        throw new Error('Destination socket not open');
      }
      dstSocket.send(JSON.stringify(capturedRevokeFrame.raw));
    },
    async close() {
      nodeA.client.stop();
      nodeB.client.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('cross-device plugin call real local WebSocket relay E2E', () => {
  const tempDirs: string[] = [];
  const clusters: Array<Awaited<ReturnType<typeof createRealRelayCluster>>> = [];

  afterEach(async () => {
    setRemoteGhostToolApprovalResolver(null);
    setGhostToolApprovalResolver(null);
    while (clusters.length > 0) {
      await clusters.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempPluginDir(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ws-remote-plugin-'));
    tempDirs.push(root);
    const dir = path.join(root, '_ns', '_root', 'feishu');
    await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
    await fs.writeFile(path.join(dir, 'docs', 'MANUAL.md'), '# 飞书手册\n\n使用 read_messages 真实 WebSocket 中转读取测试。\n', 'utf8');
    return dir;
  }

  it('completes unlinked catalog sync + full ghost_market_search / ghost_list / ghost_info / approval / ghost_manual / ghost_call over real WebSocket', async () => {
    expect(isUnlinkedPushChannel(REMOTE_PLUGIN_CATALOG_CHANNEL)).toBe(true);
    expect(isUnlinkedPushChannel(REMOTE_PLUGIN_RECEIPT_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(REMOTE_PLUGIN_CALL_INVOKE_CHANNEL)).toBe(true);

    const pluginDir = await makeTempPluginDir();
    const cluster = await createRealRelayCluster({ pluginDir });
    clusters.push(cluster);
    const { nodeA, nodeB, wireFrames } = cluster;

    expect(wireFrames.some((f) => f.kind === 'link-open' || f.kind === 'link-accept')).toBe(false);
    expect(wireFrames.some((f) => f.kind === 'push' && f.channel === REMOTE_PLUGIN_CATALOG_CHANNEL)).toBe(true);

    const depsA = nodeA.getMcpDeps('sess-ws-1');
    setGhostToolApprovalResolver(({ ghostId, tool }) =>
      ghostId === 'feishu' && tool === 'delete_group' ? { declared: 'auto' } : null);
    setRemoteGhostToolApprovalResolver((target) => nodeA.service.resolveRemoteToolApproval(target));

    const search = await depsA.searchMarket!('飞书');
    expect(search.remote_plugins).toEqual([
      expect.objectContaining({
        ghost_id: 'feishu',
        device: 'dev-mac-b',
        device_name: 'Mac Mini B',
      }),
    ]);

    const listed = parseMcpJson(await handleGhostList(depsA));
    expect(listed.ok).toBe(true);
    expect(listed.remote_ghosts).toEqual([
      expect.objectContaining({
        ghost_id: 'feishu',
        device: 'dev-mac-b',
        device_name: 'Mac Mini B',
      }),
    ]);

    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-mac-b', ghost_id: 'feishu', namespace: null, tool: 'delete_group' },
    })).toBe('prompt-each-time');

    const info = parseMcpJson(await handleGhostInfo(depsA, { ghost_id: 'feishu', device: 'dev-mac-b', namespace: null }));
    expect(info.ok).toBe(true);
    expect(info.device).toBe('dev-mac-b');
    expect(((info.ghost as { tools: Array<{ name: string }> }).tools).map((tool) => tool.name)).toEqual([
      'read_messages',
      'unapproved_auto',
      'send_message',
      'delete_group',
    ]);

    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-mac-b', ghost_id: 'feishu', namespace: null, tool: 'read_messages' },
      sessionId: 'sess-ws-1',
      toolUseId: 'tu-ws-1',
    })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-mac-b', ghost_id: 'feishu', namespace: null, tool: 'unapproved_auto' },
    })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-mac-b', ghost_id: 'feishu', namespace: null, tool: 'delete_group' },
    })).toBe('prompt-each-time');

    const manual = parseMcpJson(await handleGhostManual(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      query: 'read_messages',
    }));
    expect(manual.ok).toBe(true);
    expect(JSON.stringify(manual)).toContain('真实 WebSocket 中转读取测试');

    const liveCallAbort = new AbortController();
    const called = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
      args: { limit: 3 },
    }, 'tu-ws-1', liveCallAbort.signal));
    expect(called).toEqual({
      ok: true,
      result: {
        messages: [{ sender: '张三', text: '下午三点开会' }],
      },
    });
    expect(nodeB.gateway.registerCall).not.toHaveBeenCalled();
    expect(nodeB.gateway.publishPluginAppResult).not.toHaveBeenCalled();
    expect(wireFrames.some((f) => f.kind === 'link-open')).toBe(true);
    expect(wireFrames.some((f) => f.src === 'dev-mac-b' && f.dst === 'dev-mac-a' && f.kind !== 'link-accept')).toBe(true);
  });

  it('first-call ghost_call with a live AbortSignal opens a fresh link instead of failing with LINK_NOT_OPEN (P0 #1)', async () => {
    const pluginDir = await makeTempPluginDir();
    const cluster = await createRealRelayCluster({ pluginDir });
    clusters.push(cluster);
    const { nodeA, wireFrames } = cluster;

    expect(wireFrames.some((f) => f.kind === 'link-open')).toBe(false);
    const depsA = nodeA.getMcpDeps('sess-first-signal');
    const ac = new AbortController();
    const res = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
      args: { firstCallWithSignal: true },
    }, undefined, ac.signal));
    expect(res).toEqual({
      ok: true,
      result: {
        messages: [{ sender: '张三', text: '下午三点开会' }],
      },
    });
    expect(wireFrames.some((f) => f.kind === 'link-open')).toBe(true);
  });

  it('rejects oversized (>2 MiB) receipt payloads cleanly over real WebSocket without blowing up the socket', async () => {
    const pluginDir = await makeTempPluginDir();
    const cluster = await createRealRelayCluster({
      pluginDir,
      callGhostToolB: vi.fn(async () => ({
        ok: true as const,
        result: { blob: 'x'.repeat(2_200_000) },
      })),
    });
    clusters.push(cluster);
    const depsA = cluster.nodeA.getMcpDeps('sess-ws-large');

    const res = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
    }));
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PAYLOAD_TOO_LARGE');
    expect(cluster.nodeA.client.getStatus()).toBe('online');
    expect(cluster.nodeB.client.getStatus()).toBe('online');
  });

  it('returns REMOTE_RESULT_UNKNOWN immediately when B WebSocket drops mid-call without hanging or retrying', async () => {
    const pluginDir = await makeTempPluginDir();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    const callSpy = vi.fn(async () => {
      startedResolve();
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return { ok: true as const, result: { late: true } };
    });

    const cluster = await createRealRelayCluster({ pluginDir, callGhostToolB: callSpy });
    clusters.push(cluster);
    const depsA = cluster.nodeA.getMcpDeps('sess-ws-drop');

    const pendingCall = handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'send_message',
      args: { text: 'do-not-retry' },
    });

    await started;
    cluster.terminateSocket('dev-mac-b');

    const res = parseMcpJson(await pendingCall);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('REMOTE_RESULT_UNKNOWN');
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it('recovers result via real WS call-status when the receipt push is dropped in transit', async () => {
    const pluginDir = await makeTempPluginDir();
    const callSpy = vi.fn(async () => ({
      ok: true as const,
      result: { recoveredViaStatus: true },
    }));

    const cluster = await createRealRelayCluster({
      pluginDir,
      callGhostToolB: callSpy,
      callTimeoutMs: 120,
    });
    clusters.push(cluster);
    cluster.dropNextReceipt();

    const depsA = cluster.nodeA.getMcpDeps('sess-ws-recover');
    const res = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
    }));

    expect(res).toEqual({ ok: true, result: { recoveredViaStatus: true } });
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it('handles remoteControlEnabled OFF -> ON and ignores stale out-of-order revoke frames over real WebSocket', async () => {
    const pluginDir = await makeTempPluginDir();
    const cluster = await createRealRelayCluster({ pluginDir });
    clusters.push(cluster);
    const { nodeA, nodeB } = cluster;
    const depsA = nodeA.getMcpDeps('sess-ws-toggle');

    nodeB.setRemoteControlEnabled(false);
    await waitFor(() => !nodeA.service.catalogStore.hasDevice('dev-mac-b'), 3_000, 'catalog revoked on A');

    const blocked = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
    }));
    expect(blocked.ok).toBe(false);

    nodeB.setRemoteControlEnabled(true);
    await waitFor(() => nodeA.service.catalogStore.hasDevice('dev-mac-b'), 3_000, 'catalog restored on A');

    cluster.replayCapturedRevoke();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(nodeA.service.catalogStore.hasDevice('dev-mac-b')).toBe(true);

    const restored = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
    }));
    expect(restored.ok).toBe(true);
  });

  it('fast-fails confirm/form/pick slots, returns REMOTE_SETUP_REQUIRED on expired auth, and rejects file params over real WebSocket', async () => {
    const pluginDir = await makeTempPluginDir();
    const plugin = makePlugin(pluginDir);
    let clusterRef: Awaited<ReturnType<typeof createRealRelayCluster>> | null = null;
    const showConfirm = vi.fn(async () => true);
    const showForm = vi.fn(async () => ({ outcome: 'submit' as const, values: {} }));
    const showDirectoryDialog = vi.fn(async () => '/tmp');
    const callSpy = vi.fn(async (req: { ghostId: string; tool?: string }) => {
      const tracker = clusterRef!.nodeB.gateway.tracker;
      if (req.tool === 'send_message') {
        const confirmSlot = new GhostConfirmSlot({
          getGhost: () => plugin,
          isRemoteCallActive: (id) => tracker.hasActiveRemoteCall(id),
          showConfirm,
        });
        const formSlot = new GhostFormSlot({
          getGhost: () => plugin,
          isRemoteCallActive: (id) => tracker.hasActiveRemoteCall(id),
          hasFocusedWindow: () => true,
          showForm,
        });
        const pickSlot = new GhostPickSlot({
          getGhost: () => plugin,
          isRemoteCallActive: (id) => tracker.hasActiveRemoteCall(id),
          getMutationTarget: () => null,
          showDirectoryDialog,
          depositDir: vi.fn(() => ({ ok: false as const, message: 'unused' })),
        });
        const c = await confirmSlot.handleRequest(req.ghostId, { body: '确认发送' });
        const f = await formSlot.handleRequest(req.ghostId, { title: '填表', fields: [] });
        const p = await pickSlot.handleRequest(req.ghostId, { mode: 'file' });
        return {
          ok: false as const,
          errorCode: 'UI_UNAVAILABLE',
          message: `${c.ok ? 'OK' : c.errorCode}|${f.ok ? 'OK' : f.errorCode}|${p.ok ? 'OK' : p.errorCode}`,
        };
      }
      return { ok: true as const, result: { ok: true } };
    });

    const cluster = await createRealRelayCluster({ pluginDir, ghostsB: [plugin], callGhostToolB: callSpy });
    clusterRef = cluster;
    clusters.push(cluster);
    const depsA = cluster.nodeA.getMcpDeps('sess-ws-guards');

    const uiRes = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'send_message',
    }));
    expect(uiRes.ok).toBe(false);
    expect(String(uiRes.error ?? uiRes.message)).toBe('UNAVAILABLE|UNAVAILABLE|UNSUPPORTED');
    expect(showConfirm).not.toHaveBeenCalled();
    expect(showForm).not.toHaveBeenCalled();
    expect(showDirectoryDialog).not.toHaveBeenCalled();

    const fileRes = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
      dir: '/tmp/secret',
      attachments: ['/tmp/a.txt'],
    }));
    expect(fileRes.ok).toBe(false);
    expect(fileRes.errorCode).toBe('REMOTE_LOCAL_RESOURCE_UNSUPPORTED');

    cluster.nodeB.gateway.setSetupState('required');
    const setupRes = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
    }));
    expect(setupRes.ok).toBe(false);
    expect(setupRes.errorCode).toBe('REMOTE_SETUP_REQUIRED');
  });

  it('recovers via on-demand openLink after an explicit link close while unlinked pushes still deliver', async () => {
    const pluginDir = await makeTempPluginDir();
    const cluster = await createRealRelayCluster({ pluginDir });
    clusters.push(cluster);
    const { nodeA, nodeB } = cluster;

    await nodeA.client.openLink('dev-mac-b', {
      controllerName: 'MacBook A',
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [],
    });
    nodeA.client.closeLink('dev-mac-b', 'user');
    await new Promise((resolve) => setTimeout(resolve, 40));

    await nodeB.service.publishLocalCatalogChange();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(nodeA.service.catalogStore.hasDevice('dev-mac-b')).toBe(true);

    const depsA = nodeA.getMcpDeps('sess-ws-reopen');
    const res = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      namespace: null,
      tool: 'read_messages',
    }));
    expect(res).toEqual({
      ok: true,
      result: {
        messages: [{ sender: '张三', text: '下午三点开会' }],
      },
    });
  });

  it('hard-blocks non-owner/shared sessions on A without sending any invoke frame over real WebSocket', async () => {
    const pluginDir = await makeTempPluginDir();
    const cluster = await createRealRelayCluster({ pluginDir });
    clusters.push(cluster);
    const { nodeA, wireFrames } = cluster;

    nodeA.setSessionBlocked(true);
    const frameCountBefore = wireFrames.length;
    const depsA = nodeA.getMcpDeps('sess-shared-guest');

    const listed = parseMcpJson(await handleGhostList(depsA));
    expect(listed.remote_ghosts ?? []).toEqual([]);

    const info = parseMcpJson(await handleGhostInfo(depsA, { ghost_id: 'feishu', device: 'dev-mac-b' }));
    expect(info.ok).toBe(false);

    const called = parseMcpJson(await handleGhostCall(depsA, {
      ghost_id: 'feishu',
      device: 'dev-mac-b',
      tool: 'read_messages',
    }));
    expect(called.ok).toBe(false);
    expect(called.errorCode).toBe('PERMISSION_DENIED');

    const newInvokes = wireFrames.slice(frameCountBefore).filter((f) => f.kind === 'invoke');
    expect(newInvokes).toEqual([]);
  });
});
