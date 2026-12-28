import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import {
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  providerShareGuestPeer,
  providerShareHostPeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import type { TestContext } from 'node:test';
import { createInboundDispatch, type InboundDispatchPorts } from '../../../desktop/src/main/device-link/dispatch.js';
import type { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import { linkedSharesFile } from '../assembly/provider-share-linked-host.js';
import type { wireHostShares } from '../assembly/provider-share-command.js';

export const OWNER_DOMAIN_PARITY_ENDPOINT = 'https://link.global.fixture.invalid';

export function readRecordedTurns(usageFile: string, shareId: string, memberId: string): { turns: number; tokens: number } {
  if (!fs.existsSync(usageFile)) return { turns: 0, tokens: 0 };
  const parsed = JSON.parse(fs.readFileSync(usageFile, 'utf8')) as {
    rows?: Array<{ shareId?: string; memberId?: string; turns?: number; inputTokens?: number; outputTokens?: number }>;
  };
  let turns = 0;
  let tokens = 0;
  for (const row of parsed.rows ?? []) {
    if (row.shareId === shareId && row.memberId === memberId) {
      turns += row.turns ?? 0;
      tokens += (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
    }
  }
  return { turns, tokens };
}

export async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

export async function pollUntil(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload>,
  runId: string,
  patterns: RegExp[],
  opts?: { maxAttempts?: number; throwOnTimeout?: boolean },
): Promise<string> {
  const maxAttempts = opts?.maxAttempts ?? 40;
  let cursor = 0;
  let combined = '';
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const polled = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 250 }],
    }) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
    assert.equal(polled.ok, true, JSON.stringify(polled));
    const entry = polled.result?.runs?.[0];
    if (entry) {
      cursor = entry.cursor;
      if (entry.data) combined += Buffer.from(entry.data, 'base64').toString('utf8');
    }
    if (patterns.every(re => re.test(combined))) return combined;
  }
  if (opts?.throwOnTimeout ?? true) {
    throw new Error(`Timed out polling ${runId}; got: ${combined}`);
  }
  return combined;
}

export async function answerPluginPrewarm(client: DeviceLinkClient, target: string, runId: string): Promise<void> {
  let cursor = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const polled = await client.invoke(target, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 250 }],
    }, 3_000) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
    assert.equal(polled.ok, true, JSON.stringify(polled));
    const entry = polled.result?.runs?.[0];
    if (!entry) continue;
    cursor = entry.cursor;
    const text = entry.data ? Buffer.from(entry.data, 'base64').toString('utf8') : '';
    for (const line of text.split('\n').filter(Boolean)) {
      const frame = JSON.parse(line) as { t?: string; requestId?: string; request?: { type?: string } };
      if (frame.t === 'request' && frame.requestId && frame.request?.type === 'http') {
        const replied = await client.invoke(target, {
          channel: REMOTE_AGENT_CHANNEL,
          args: [{
            op: 'reply',
            runId,
            requestId: frame.requestId,
            payload: { json: { type: 'http', status: 404, headers: [] } },
          }],
        }, 3_000);
        assert.equal(replied.ok, true, JSON.stringify(replied));
        return;
      }
    }
  }
  throw new Error('Timed out waiting for plugin engine mcp-prewarm request');
}

export async function answerPluginMcpHandshake(
  client: DeviceLinkClient,
  target: string,
  runId: string,
  expectedRequests = 3,
): Promise<void> {
  let cursor = 0;
  let answered = 0;
  for (let attempt = 0; attempt < 40 && answered < expectedRequests; attempt++) {
    const polled = await client.invoke(target, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 250 }],
    }, 3_000) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
    assert.equal(polled.ok, true, JSON.stringify(polled));
    const entry = polled.result?.runs?.[0];
    if (!entry) continue;
    cursor = entry.cursor;
    const text = entry.data ? Buffer.from(entry.data, 'base64').toString('utf8') : '';
    for (const line of text.split('\n').filter(Boolean)) {
      const frame = JSON.parse(line) as { t?: string; requestId?: string; request?: { type?: string; path?: string; body?: string } };
      if (frame.t === 'request' && frame.requestId && frame.request?.type === 'http') {
        const isPrewarm = answered === 0;
        let id: number | string = 1;
        let method = '';
        if (frame.request.body) {
          try {
            const parsed = JSON.parse(Buffer.from(frame.request.body, 'base64').toString('utf8')) as { id?: number | string; method?: string };
            if (parsed.id !== undefined) id = parsed.id;
            if (parsed.method) method = parsed.method;
          } catch {}
        }
        const replyBody = method === 'tools/list'
          ? { jsonrpc: '2.0', id, result: { tools: [] } }
          : { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'cindy_exec', version: '1.0.0' } } };
        const replied = await client.invoke(target, {
          channel: REMOTE_AGENT_CHANNEL,
          args: [{
            op: 'reply',
            runId,
            requestId: frame.requestId,
            payload: {
              json: isPrewarm
                ? { type: 'http', status: 404, headers: [] }
                : {
                  type: 'http',
                  status: 200,
                  headers: [['content-type', 'application/json']],
                  body: Buffer.from(JSON.stringify(replyBody)).toString('base64'),
                },
            },
          }],
        }, 3_000);
        assert.equal(replied.ok, true, JSON.stringify(replied));
        answered++;
      }
    }
  }
  assert.equal(answered, expectedRequests, `expected ${expectedRequests} plugin HTTP/MCP requests, got ${answered}`);
}

export function makeOwnerDomainProviderView(id: string, models: string[]): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    connected: true,
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' }, codex: { baseUrl: 'https://example.invalid' } },
    models: {
      'claude-code': models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
      codex: models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
    },
  } as unknown as ProviderView;
}

export interface FakeMakerRun {
  readonly id: string;
  readonly kind: string;
  readonly providerId: string;
  readonly guest?: boolean;
  readonly model?: string;
  readonly sends: UserMessage[];
  aborts: number;
  closeCount: number;
  closed: boolean;
  emit(event: AgentEvent): void;
  setRequestSessionId(next: string): void;
}

export function createOwnerDomainFakeMaker(opts?: { inputPerTurn?: number; outputPerTurn?: number }) {
  const inputPerTurn = opts?.inputPerTurn ?? 15;
  const outputPerTurn = opts?.outputPerTurn ?? 10;
  const runs: FakeMakerRun[] = [];
  let completePluginMcpHandshake = false;
  return {
    runs,
    setCompletePluginMcpHandshake(enabled: boolean) {
      completePluginMcpHandshake = enabled;
    },
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex'] as const,
      startHostedAgentSession: async (kind: string, options: Record<string, unknown>): Promise<AgentSessionHandle> => {
        const queue: AgentEvent[] = [];
        type CapListener = Parameters<NonNullable<AgentSessionHandle['onCapabilitiesChange']>>[0];
        const capListeners = new Set<CapListener>();
        let wake: (() => void) | null = null;
        let done = false;
        let requestSessionId: string | undefined;
        const deviceHosted = options.deviceHosted as { guest?: boolean; tunnelUrl?: string; tunnelToken?: string } | undefined;
        if (completePluginMcpHandshake && kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && deviceHosted?.tunnelUrl && deviceHosted?.tunnelToken) {
          const endpoint = `${deviceHosted.tunnelUrl.replace(/\/+$/, '')}/mcp/cindy_exec`;
          const headers = {
            authorization: `Bearer ${deviceHosted.tunnelToken}`,
            'content-type': 'application/json',
          };
          await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
          });
          await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          });
        }
        const stub: FakeMakerRun = {
          id: String(options.sessionId ?? randomUUID()),
          kind,
          providerId: typeof options.providerId === 'string' ? options.providerId : '',
          guest: deviceHosted?.guest,
          model: typeof options.model === 'string' ? options.model : undefined,
          sends: [],
          aborts: 0,
          closeCount: 0,
          closed: false,
          emit(event: AgentEvent) {
            if (done) return;
            queue.push(event);
            wake?.();
            wake = null;
          },
          setRequestSessionId(next: string) {
            requestSessionId = next;
            for (const listener of [...capListeners]) listener({} as Parameters<CapListener>[0]);
          },
        };
        runs.push(stub);
        return {
          id: `native-${stub.id}`,
          get requestSessionId() {
            return requestSessionId;
          },
          agentKind: kind as AgentSessionHandle['agentKind'],
          model: stub.model ?? 'model-allowed',
          onCapabilitiesChange(listener: CapListener) {
            capListeners.add(listener);
            return () => { capListeners.delete(listener); };
          },
          async send(message) {
            stub.sends.push(message);
            stub.emit({ type: 'text', text: `reply:${stub.sends.length}` } as unknown as AgentEvent);
            stub.emit({
              type: 'done',
              source: kind,
              data: {
                requestUsage: {
                  epoch: `ep-${stub.id}`,
                  models: [{
                    model: stub.model ?? 'model-allowed',
                    inputTokens: inputPerTurn * stub.sends.length,
                    outputTokens: outputPerTurn * stub.sends.length,
                    cacheReadTokens: 0,
                    cacheCreateTokens: 0,
                  }],
                },
              },
            } as unknown as AgentEvent);
          },
          async steer() {},
          async abort() {
            stub.aborts++;
          },
          async close() {
            stub.closeCount++;
            stub.closed = true;
            done = true;
            wake?.();
            wake = null;
          },
          async setVendorOptions() {},
          async setExtraDirs() {},
          async setWritableDirs() {},
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                while (!queue.length && !done) {
                  await new Promise<void>(resolve => { wake = resolve; });
                }
                if (!queue.length) return { value: undefined as never, done: true };
                return { value: queue.shift()!, done: false };
              },
            }),
          }),
          getUsageSnapshot: () => ({
            tokenUsage: inputPerTurn + outputPerTurn,
            contextTokens: inputPerTurn + outputPerTurn,
            contextWindow: 200_000,
            costUsd: 0.001,
          }),
          setInteractionResolver() {},
        };
      },
      forkSdkSession: async () => ({ sessionId: 'forked-1', resumed: false }),
    },
  };
}

export async function runCleanupSteps(
  steps: ReadonlyArray<() => unknown | Promise<unknown>>,
): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `Test cleanup failed with ${errors.length} errors`);
}

export async function createOwnerDomainRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const guestRoute = new Map<string, { memberId: string }>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve, reject) => {
    for (const s of wss.clients) s.terminate();
    wss.close(error => (error ? reject(error) : resolve()));
  }));
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace(/^Bearer synthetic-/, '') ?? '';
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as { kind?: string; dst?: string; [k: string]: unknown };
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        }));
        return;
      }
      if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        return;
      }
      if (!frame.dst) return;
      const scope = frame.providerShare as {
        shareId: string;
        target?: { role: 'host' } | { role: 'guest'; memberId: string };
      } | undefined;
      if (scope) {
        const target = sockets.get(frame.dst);
        if (target?.readyState !== WebSocket.OPEN) return;
        if (scope.target?.role === 'host') {
          const asGuest = guestRoute.get(`${id}:${scope.shareId}`);
          if (!asGuest) return;
          target.send(JSON.stringify({
            ...frame,
            src: id,
            providerShare: {
              shareId: scope.shareId,
              target: { role: 'host' },
              source: { role: 'guest', memberId: asGuest.memberId },
            },
          }));
          return;
        }
        target.send(JSON.stringify({
          ...frame,
          src: id,
          providerShare: {
            shareId: scope.shareId,
            target: scope.target,
            source: { role: 'host' },
          },
        }));
        return;
      }
      const target = sockets.get(frame.dst);
      if (target?.readyState === WebSocket.OPEN) {
        target.send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const address = wss.address();
  assert.ok(address && typeof address === 'object');
  const wsUrl = `ws://127.0.0.1:${address.port}`;

  const clients: DeviceLinkClient[] = [];

  function spawnClient(deviceId: string, sharePeer?: { shareId: string; memberId: string }) {
    if (sharePeer) guestRoute.set(`${deviceId}:${sharePeer.shareId}`, { memberId: sharePeer.memberId });
    const client = new DeviceLinkClient({
      getWsUrl: () => wsUrl,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'test', busy: false, remoteControlEnabled: true }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    });
    clients.push(client);
    t.after(() => client.stop());
    client.start();
    return client;
  }

  return { spawnClient };
}

export function createOwnerDomainVaultConfig(opts: {
  owner: string;
  ownerDevice: string;
  endpoint?: string;
}): Parameters<typeof wireHostShares>[1]['vault'] {
  const endpoint = opts.endpoint ?? OWNER_DOMAIN_PARITY_ENDPOINT;
  const vaultCodec = {
    encrypt: (plain: string) => `v:${Buffer.from(plain).toString('base64')}`,
    decrypt: (cipher: string) => Buffer.from(cipher.slice(2), 'base64').toString('utf8'),
  };
  const linkedApi = {
    base: 'https://relay.example',
    certificate: { networkId: `account:${opts.owner}`, deviceId: opts.ownerDevice, signature: 'sig' },
    identity: { deviceId: opts.ownerDevice },
    rootPublicKey: generateIdentity('network').signingKey,
    async request(method: string, route: string) {
      if (method === 'GET' && route === '/grants') return { grants: [] };
      throw new Error('unexpected grant request');
    },
  } as unknown as AgentNetClient;

  return {
    linkedSharesFile,
    codec: () => vaultCodec,
    routes: {
      network: {
        service: () => null,
        encryptedActive: () => false,
        allowLegacy: () => true,
        member: () => null,
        realm: 'global',
        serverRoot: endpoint,
        app: 'cindy',
        displayName: () => null,
        fetch: async () => { throw new Error('unexpected vault fetch'); },
        createWebSocket: () => { throw new Error('unexpected vault ws'); },
        identityCard: async () => { throw new Error('unexpected vault card'); },
      },
      legacy: () => { throw new Error('unexpected legacy call'); },
      extras: { failed(error) { throw error; }, identityCard: async () => 'fake' },
    },
    linked: {
      createLinked: inputs => createProviderShareLinkedHost(inputs),
      member: () => linkedApi,
      official: () => endpoint,
      realm: () => 'global',
      supportsLinked: () => true,
      now: () => Date.now(),
      schedule: () => () => {},
      retryFailed() {},
      executors: { invalidate() {} },
      business: () => ({ async request() { return {}; }, close() {} }),
    },
  };
}

export function createOwnerDomainDispatch(opts: {
  dispatchDelegationPorts: Record<string, unknown>;
  isControllerAuthorized: (controller: string) => boolean;
  providerShareAccess: Parameters<ReturnType<typeof createInboundDispatch>['setProviderShareAccess']>[0];
  remoteAgentHandler: Parameters<ReturnType<typeof createInboundDispatch>['setRemoteAgentHandler']>[0];
  ownerDevice: string;
  shareOwnerKey: () => string;
  isCurrent: () => boolean;
  isRemoteControlEnabled: () => boolean;
}) {
  const dispatchPorts = {
    ...opts.dispatchDelegationPorts,
    app: { getVersion: () => 'test' },
    readDeviceLinkSettings: () => ({
      enabled: true,
      remoteControlEnabled: opts.isCurrent() && opts.isRemoteControlEnabled(),
      revokedControllers: [],
      autoConnect: false,
      deviceName: opts.ownerDevice,
    }),
    isControllerAccessAllowed: (controller: string) => opts.isControllerAuthorized(controller),
    noteControllerAccessAllowed: () => {},
    noteControllerAccessDenied: () => {},
    syncRemoteControlAccessGeneration: () => {},
    hasLocalChannel: () => false,
    dispatchLocalInvoke: async () => ({ ok: true, result: { providers: [] } }),
    assertRemoteBotInvocationAllowed: () => {},
    projectRemoteSessionResult: (_c: string, _ch: string, result: unknown) => result,
    projectRemoteBotPush: (_c: string, _ch: string, payload: unknown) => payload,
    hasRemoteBotSessionLookup: () => true,
    setRemoteBotSessionLookup: () => {},
    captureSharedTaskPeer: () => null,
    captureSharedTaskPush: () => () => true,
    assertSharedTaskInvoke: () => {},
    sharedTaskMetadataTopic: () => null,
    sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'no shared task' } }),
    MAX_SHARED_TASK_TOPICS: 16,
    refreshSharedTaskPeer: async () => {},
    releaseSharedTaskWatchesOnWorkdirChange: () => {},
    admitSharedTaskFsWatchTopics: async () => ({ topics: [], verified: new Set<string>(), isFresh: () => true }),
    readTelegramRemoteStatus: () => ({ online: false }),
    setBroadcastTapListener: () => {},
    broadcastTap: {
      captureDataOwnerBroadcastScope: () => ({ ownerId: opts.shareOwnerKey(), generation: 1 }),
      isDataOwnerBroadcastScopeCurrent: () => opts.isCurrent(),
    },
    RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
    sanitizeBotAuthorizationMetaForRemote: (meta: Record<string, unknown>) => meta,
    projectInteractionDismissedForRemote: <T>(payload: T) => payload,
    projectInteractionRequestForRemote: <T>(request: T) => request,
    remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'rejected' }),
    executeTaskTags: async () => ({ ok: true }),
    TASK_TAG_CHANNEL: 'task-tags:command',
  } as unknown as InboundDispatchPorts;
  const dispatch = createInboundDispatch(dispatchPorts);
  dispatch.setProviderShareAccess(opts.providerShareAccess);
  dispatch.setRemoteAgentHandler(opts.remoteAgentHandler);
  return dispatch;
}

export function attachHoldLifecycleSync(opts: {
  subscribe: (listener: () => void) => () => void;
  isHeld: () => boolean;
  settled?: () => Promise<unknown> | undefined;
  syncOnHold: () => Promise<unknown>;
  syncOnUnhold: () => Promise<unknown>;
}): () => void {
  let wasHeld = opts.isHeld();
  return opts.subscribe(() => {
    const nowHeld = opts.isHeld();
    if (!wasHeld && nowHeld) {
      wasHeld = true;
      void opts.syncOnHold().catch(() => undefined);
      return;
    }
    if (wasHeld && !nowHeld) {
      wasHeld = false;
      void Promise.resolve()
        .then(() => opts.settled?.())
        .catch(() => false)
        .then(() => {
          if (!opts.isHeld()) return opts.syncOnUnhold();
          return undefined;
        })
        .catch(() => undefined);
      return;
    }
    wasHeld = nowHeld;
  });
}

export function buildRemoteOpenPayload(
  workingDir: string,
  opts: { sessionId: string; agentKind: string; providerId: string; model: string; hostToolsOnly?: boolean },
) {
  return {
    op: 'open' as const,
    runId: randomUUID(),
    agentKind: opts.agentKind,
    payload: {
      json: {
        sessionId: opts.sessionId,
        ...(opts.hostToolsOnly ? { hostToolsOnly: true } : { virtualWorkspace: true }),
        workspace: { workingDir, platform: process.platform, shell: 'zsh' },
        options: {
          providerId: opts.providerId,
          model: opts.model,
        },
      },
    },
  };
}

export async function connectOwnerDomainGuest(
  relay: Awaited<ReturnType<typeof createOwnerDomainRelay>>,
  opts: { deviceId: string; shareId: string; memberId: string; ownerDevice: string },
) {
  const client = relay.spawnClient(opts.deviceId, { shareId: opts.shareId, memberId: opts.memberId });
  await waitUntil(() => client.getStatus() === 'online', `guest ${opts.deviceId} online`);
  const target = providerShareHostPeer(opts.shareId, opts.ownerDevice);
  await client.openLink(target, {
    controllerName: opts.deviceId,
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
    capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
  }, 3_000);
  return {
    client,
    target,
    peer: providerShareGuestPeer(opts.shareId, opts.memberId, opts.deviceId),
    invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(target, payload, 3_000),
  };
}

export async function connectOwnerDomainNormal(
  relay: Awaited<ReturnType<typeof createOwnerDomainRelay>>,
  opts: { normalDevice: string; ownerDevice: string },
) {
  const client = relay.spawnClient(opts.normalDevice);
  await waitUntil(() => client.getStatus() === 'online', 'normal client online');
  await client.openLink(opts.ownerDevice, {
    controllerName: opts.normalDevice,
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
    capabilities: [],
  }, 3_000);
  return {
    client,
    target: opts.ownerDevice,
    invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(opts.ownerDevice, payload, 3_000),
  };
}

export function createHostRunProxy(
  host: ReturnType<typeof createRemoteAgentHost>,
  onRevalidate: () => Promise<void>,
): ReturnType<typeof createRemoteAgentHost> {
  return {
    revalidateModelAccess: onRevalidate,
    abortControllers: (match: (controller: string) => boolean) => host.abortControllers(match),
    abortReshare: (match: (controller: string) => boolean, key: string) => host.abortReshare(match, key),
    purgeControllers: (match: (controller: string) => boolean, requireComplete?: boolean, guard?: () => void) =>
      host.purgeControllers(match, requireComplete, guard),
    activeControllers: () => host.activeControllers(),
    turnRunningControllers: () => host.turnRunningControllers(),
  } as unknown as ReturnType<typeof createRemoteAgentHost>;
}
