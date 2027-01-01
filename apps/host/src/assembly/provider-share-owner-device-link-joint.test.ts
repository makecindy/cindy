import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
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
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey,
  getDataOwnerLifetime,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink, HOST_DISPATCH_PORTS_WHILE_HELD, type HostDeviceLinkPorts } from '../device-link.js';
import {
  shareActivationFixture,
  SWITCHED_ON,
} from '../test-support/provider-share-activation-fixture.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER, SHARE } from '../test-support/provider-share-world.js';
import {
  createHostProviderShareDeviceLinkInboundBridge,
  DELEGATION_DISPATCH_PORT_NAMES,
} from './provider-share-device-link-inbound.js';
import type { HostShareGuestJournalSources, HostShareGuestRuntimeSources } from './provider-share-guest-runtime.js';
import type { HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerActivation } from './provider-share-owner-activation.js';
import { createHostProviderShareOwnerDeviceLinkAdapter } from './provider-share-owner-device-link.js';

const NORMAL_DEVICE = 'joint-r5-normal-dev';
const GUEST_DEVICE = 'joint-r5-guest-dev';
const PAUSED_MEMBER = 'member-paused-r5';
const MODEL_ALLOWED = 'opus';
const MODEL_DENIED = 'sonnet';

function readRecordedTurns(usageFile: string, shareId: string, memberId: string): { turns: number; tokens: number } {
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

function makeProviderView(id: string, models: string[]): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    connected: true,
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': { baseUrl: 'https://example.invalid' },
      codex: { baseUrl: 'https://example.invalid' },
    },
    models: {
      'claude-code': models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
      codex: models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
    },
  } as unknown as ProviderView;
}

interface FakeRun {
  readonly id: string;
  readonly options: Record<string, unknown>;
  closed: boolean;
  closeCalls: number;
}

function createFakeMaker() {
  const runs: FakeRun[] = [];
  let completePluginMcp = false;
  let nextCloseGate: (() => Promise<void>) | null = null;
  const maker = {
    listAvailableAgents: () => ['claude-code', 'codex'] as const,
    startHostedAgentSession: async (kind: string, options: Record<string, unknown>) => {
      const queue: AgentEvent[] = [];
      let done = false;
      const run: FakeRun = { id: `run-${runs.length + 1}`, options, closed: false, closeCalls: 0 };
      const deviceHosted = options.deviceHosted as { tunnelUrl?: string; tunnelToken?: string } | undefined;
      if (completePluginMcp && kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && deviceHosted?.tunnelUrl && deviceHosted?.tunnelToken) {
        const endpoint = `${deviceHosted.tunnelUrl.replace(/\/+$/, '')}/mcp/cindy_exec`;
        const headers = {
          authorization: `Bearer ${deviceHosted.tunnelToken}`,
          'content-type': 'application/json',
          connection: 'close',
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
      runs.push(run);
      let wake: (() => void) | null = null;
      const emit = (event: AgentEvent) => {
        if (done) return;
        queue.push(event);
        wake?.();
        wake = null;
      };
      const emitTurn = (text: string) => {
        const model = String(options.model ?? MODEL_ALLOWED);
        emit({ type: 'text', text } as unknown as AgentEvent);
        emit({
          type: 'done',
          source: kind,
          data: {
            requestUsage: {
              epoch: `ep-${run.id}`,
              models: [{
                model,
                inputTokens: 10,
                outputTokens: 5,
                cacheReadTokens: 0,
                cacheCreateTokens: 0,
              }],
            },
          },
        } as unknown as AgentEvent);
      };
      const handle: AgentSessionHandle = {
        id: `native-${run.id}`,
        agentKind: kind as AgentSessionHandle['agentKind'],
        model: String(options.model ?? MODEL_ALLOWED),
        async send(_msg: UserMessage | UserMessage[]) {
          emitTurn(`reply:${run.id}`);
        },
        async steer() {},
        async abort() {},
        async close() {
          run.closeCalls++;
          const gate = nextCloseGate;
          if (gate) {
            nextCloseGate = null;
            await gate();
          }
          done = true;
          run.closed = true;
          wake?.();
          wake = null;
        },
        async setVendorOptions() {},
        async setExtraDirs() {},
        setInteractionResolver() {},
        async setEffort() {},
        async setModel() {},
        async setPermissionMode() {},
        async setPlanMode() {},
        async setFastMode() {},
        async compactSession() {},
        async answerQuestion() {},
        async respondPermission() {},
        async respondElicitation() {},
        async respondControlRequest() {},
        getSessionId: () => `sdk-${run.id}`,
        events(): AsyncIterable<AgentEvent> {
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (!queue.length && !done) {
                    await new Promise<void>(resolve => { wake = resolve; });
                  }
                  if (queue.length) return { value: queue.shift()!, done: false };
                  return { value: undefined as never, done: true };
                },
              };
            },
          };
        },
      } as unknown as AgentSessionHandle;
      return handle;
    },
  };
  return {
    maker,
    runs,
    setCompletePluginMcp: (value: boolean) => { completePluginMcp = value; },
    setNextCloseGate: (gate: (() => Promise<void>) | null) => { nextCloseGate = gate; },
  };
}

async function startTwoPeerRelay(t: TestContext) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const sockets = new Map<string, WebSocket>();
  const guestRoute = new Map<string, { memberId: string }>();
  const clients: DeviceLinkClient[] = [];

  wss.on('connection', (ws: WebSocket, req) => {
    const auth = String(req.headers.authorization ?? '');
    const match = /^Bearer\s+synthetic-(.+)$/.exec(auth);
    const id = match?.[1] ?? `anon-${randomUUID().slice(0, 6)}`;
    sockets.set(id, ws);
    ws.on('close', () => {
      if (sockets.get(id) === ws) sockets.delete(id);
    });
    ws.on('message', (raw: Buffer) => {
      const frame = JSON.parse(String(raw)) as {
        v: number;
        kind: string;
        dst?: string;
        src?: string;
        providerShare?: { shareId: string; target?: { role: string }; source?: { role: string; memberId?: string } };
      };
      if (frame.kind === 'hello') {
        ws.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'joint-r5-test-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        }));
        return;
      }
      if (frame.kind === 'ping') {
        ws.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        return;
      }
      if (!frame.dst) return;
      const target = sockets.get(frame.dst);
      if (target?.readyState !== WebSocket.OPEN) return;
      if (frame.providerShare) {
        if (frame.providerShare.target?.role === 'host') {
          const asGuest = guestRoute.get(`${id}:${frame.providerShare.shareId}`);
          if (!asGuest) return;
          target.send(JSON.stringify({
            ...frame,
            src: id,
            providerShare: {
              shareId: frame.providerShare.shareId,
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
            shareId: frame.providerShare.shareId,
            target: frame.providerShare.target,
            source: { role: 'host' },
          },
        }));
        return;
      }
      target.send(JSON.stringify({ ...frame, src: id }));
    });
  });

  await once(wss, 'listening');
  const address = wss.address();
  assert.ok(address && typeof address === 'object');
  const wsUrl = `ws://127.0.0.1:${address.port}`;

  t.after(async () => {
    for (const client of clients) client.stop();
    for (const ws of sockets.values()) {
      try { ws.close(); } catch { }
    }
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });

  function spawnClient(deviceId: string, shareMeta?: { shareId: string; memberId: string }): DeviceLinkClient {
    if (shareMeta) guestRoute.set(`${deviceId}:${shareMeta.shareId}`, { memberId: shareMeta.memberId });
    const client = new DeviceLinkClient({
      getWsUrl: () => wsUrl,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({
        deviceName: deviceId,
        platform: 'darwin',
        appVersion: 'test',
        busy: false,
        remoteControlEnabled: false,
      }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    });
    clients.push(client);
    client.start();
    return client;
  }

  return { wsUrl, spawnClient };
}

async function pollUntil(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload>,
  runId: string,
  patterns: RegExp[],
): Promise<string> {
  let cursor = 0;
  let combined = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    const polled = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 200 }],
    }) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
    assert.equal(polled.ok, true, JSON.stringify(polled));
    const entry = polled.result?.runs?.[0];
    if (entry) {
      cursor = entry.cursor;
      if (entry.data) combined += Buffer.from(entry.data, 'base64').toString('utf8');
    }
    if (patterns.every(re => re.test(combined))) return combined;
  }
  throw new Error(`pollUntil timed out for ${runId}; combined=${combined}`);
}

async function answerPluginMcpHandshake(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload>,
  runId: string,
  expectedRequests = 3,
): Promise<void> {
  let cursor = 0;
  let answered = 0;
  for (let attempt = 0; attempt < 40 && answered < expectedRequests; attempt++) {
    const polled = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 200 }],
    }) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
    assert.equal(polled.ok, true, JSON.stringify(polled));
    const entry = polled.result?.runs?.[0];
    if (!entry) continue;
    cursor = entry.cursor;
    if (!entry.data) continue;
    const text = Buffer.from(entry.data, 'base64').toString('utf8');
    for (const line of text.split('\n').filter(Boolean)) {
      let frame: { t?: string; requestId?: string; request?: { type?: string; path?: string; body?: string } } | null = null;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame?.t === 'request' && frame.requestId && frame.request?.type === 'http') {
        const isPrewarm = answered === 0;
        let id: number | string = 1;
        let method = '';
        if (frame.request.body) {
          try {
            const parsed = JSON.parse(Buffer.from(frame.request.body, 'base64').toString('utf8')) as { id?: number | string; method?: string };
            if (parsed.id !== undefined) id = parsed.id;
            if (parsed.method) method = parsed.method;
          } catch { }
        }
        const replyBody = method === 'tools/list'
          ? { jsonrpc: '2.0', id, result: { tools: [] } }
          : { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'cindy_exec', version: '1.0.0' } } };
        const replied = await invoke({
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
        });
        assert.equal(replied.ok, true, JSON.stringify(replied));
        answered++;
      }
    }
  }
  assert.equal(answered, expectedRequests, `expected ${expectedRequests} plugin MCP requests, got ${answered}`);
}

async function createThreeWayHarness(
  t: TestContext,
  options: { readonly injectGuestInbound?: boolean } = {},
) {
  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  fx.state.members.push({
    memberId: PAUSED_MEMBER,
    displayName: 'Paused Guest',
    avatarUrl: null,
    region: 'global',
    status: 'paused',
    joinedAt: '2026-12-01T00:00:00.000Z',
  });
  const relay = await startTwoPeerRelay(t);
  const fakeMaker = createFakeMaker();
  const accessListeners = new Set<() => void>();
  const state = {
    policyRevision: 1,
    guestPluginOffered: true,
    normalPluginOffered: true,
    warnings: [] as string[],
  };

  const models = createRemoteModelAccessStore({
    filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
    scopeKey: () => activeOwnerScopeKey(),
  });
  const unsubModels = models.subscribe(() => {
    state.policyRevision++;
    fx.notify();
  });
  t.after(unsubModels);

  const builtinHosting = createHostBuiltinRemoteHosting({
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeProviderView(PROVIDER, [MODEL_ALLOWED, MODEL_DENIED])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER,
    modelAccess: () => models,
    piAgentHome: () => path.join(fx.profile, 'pi-agent-home'),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: {
      isOfferedToGuests: id => id === PROVIDER && state.guestPluginOffered,
      isModelTurnedOff: () => false,
    },
    guestHosting: {
      getMaker: () => fakeMaker.maker as never,
    },
  });
  t.after(() => bridge.close());

  let currentDeviceLink: ReturnType<typeof createHostDeviceLink> | null = null;
  const ownerActivation = createHostProviderShareOwnerActivation({
    inbound: bridge.inboundDeps,
    sources: {
      ownerScope: () => fx.lifecycle.lists.shareOwnerKey(),
      ownerDeviceId: () => fx.lifecycle.owned.selfDeviceId(),
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model === MODEL_ALLOWED || model === MODEL_DENIED,
      buildAccessInput({ active, lifecycle, ownerScope }): HostShareOwnerAccessScope {
        return {
          lifecycle,
          scopeKey: () => ownerScope,
          policyRevision: () => state.policyRevision,
          captureOwner: active.command.owner.capture,
          remoteControlEnabled: () => true,
          models,
        };
      },
      buildExecutionInput({ active }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
        return {
          models,
          policyRevision: () => state.policyRevision,
          ownerLifetime: getDataOwnerLifetime,
          captureOwner: active.command.owner.capture,
          providerAllowed: id => id === PROVIDER,
          readProviders: async () => [makeProviderView(PROVIDER, [MODEL_ALLOWED, MODEL_DENIED])],
          modelAvailable: (_id, model) => model === MODEL_ALLOWED || model === MODEL_DENIED,
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match, key) => currentDeviceLink?.abortProviderShareReshare(match, key) ?? Promise.resolve(),
            requested: () => {},
            changed: () => {},
            warn: () => {},
          },
        };
      },
      buildJournalInput({ active }): HostShareGuestJournalSources {
        return {
          captureOwner: active.command.owner.capture,
          policyRevision: () => state.policyRevision,
          executorAllowed: () => false,
          targetAllowed: () => false,
          standbyLimit: () => null,
          transport: {
            forget: async () => true,
            renew: async () => { throw new Error('unexpected direct renew'); },
            grant: async () => {},
            disarm: async () => {},
            revoke: async () => {},
            revokePair: async () => {},
          },
        };
      },
      warn: message => { state.warnings.push(message); },
    },
  });
  t.after(async () => {
    await ownerActivation.close().catch(() => undefined);
  });

  const adapter = createHostProviderShareOwnerDeviceLinkAdapter({
    owner: ownerActivation,
    createSeam: bridge.createSeam,
  });
  t.after(() => adapter.close());

  const seamTyped: NonNullable<HostDeviceLinkPorts['providerShareGuestInbound']> = adapter.seam;

  async function spawnDeviceLink(overrideInject?: boolean) {
    fs.writeFileSync(
      path.join(fx.profile, DEVICE_LINK_SETTINGS_FILE),
      JSON.stringify({ remoteControlEnabled: true }),
    );
    const shouldInject = overrideInject ?? (options.injectGuestInbound !== false);
    const ports = {
      profileDir: fx.profile,
      worktree: createHostWorktreeLifecycle(fx.profile),
      version: 'test',
      sessionInTurn: () => false,
      getWsUrl: () => relay.wsUrl,
      getToken: async () => `synthetic-${DEVICE}`,
      canRegister: () => true,
      invoke: async () => ({ status: 404, body: {} }),
      subscribe: () => () => {},
      createRuntimeSession: async () => { throw new Error('unused'); },
      closeRuntimeSession: async () => {},
      profileHold: () => (fx.state.held ? { generation: fx.state.hold, reason: 'desktop-hold' } : null),
      profileHoldGeneration: () => fx.state.hold,
      remoteAgentPluginEngines: {
        getMaker: () => fakeMaker.maker as never,
        isOffered: (id: string) => id === PROVIDER && state.normalPluginOffered,
        supportsHostToolsOnly: () => true,
        checkHostedReserve: builtinHosting.checkHostedReserve,
        onAccessChanged: (listener: () => void) => {
          accessListeners.add(listener);
          return () => { accessListeners.delete(listener); };
        },
      },
      remoteAgentBuiltinHosting: builtinHosting,
      ...(shouldInject ? { providerShareGuestInbound: seamTyped } : {}),
    } as unknown as HostDeviceLinkPorts;
    const link = createHostDeviceLink(ports);
    currentDeviceLink = link;
    t.after(async () => {
      await link.stop().catch(() => undefined);
    });
    await until(() => link.state().status === 'online', 'createHostDeviceLink online');
    return link;
  }

  async function openAndStart(opts: { readonly injectGuestInbound?: boolean } = {}) {
    let deviceLink!: ReturnType<typeof createHostDeviceLink>;
    const prepared = await fx.open({
      compose: ownerActivation.compose,
      stopLink: async () => {
        await deviceLink?.stop();
        await fx.stopLink();
      },
    });
    deviceLink = await spawnDeviceLink(opts.injectGuestInbound);
    const started = await prepared.start();
    assert.equal(started.reconciled, true);
    return { deviceLink, prepared, started };
  }

  async function connectNormal(deviceId = NORMAL_DEVICE) {
    const client = relay.spawnClient(deviceId);
    await until(() => client.getStatus() === 'online', `normal ${deviceId} online`);
    await client.openLink(DEVICE, {
      controllerName: deviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [],
    }, 3_000);
    return {
      client,
      invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(DEVICE, payload, 3_000),
    };
  }

  async function connectGuest(deviceId = GUEST_DEVICE, memberId = MEMBER) {
    const client = relay.spawnClient(deviceId, { shareId: SHARE, memberId });
    await until(() => client.getStatus() === 'online', `guest ${deviceId} online`);
    const target = providerShareHostPeer(SHARE, DEVICE);
    await client.openLink(target, {
      controllerName: deviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000);
    return {
      client,
      target,
      invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(target, payload, 3_000),
    };
  }

  function openPayload(opts2: { sessionId: string; agentKind: string; providerId: string; model: string }) {
    return {
      op: 'open' as const,
      runId: randomUUID(),
      agentKind: opts2.agentKind,
      payload: {
        json: {
          sessionId: opts2.sessionId,
          virtualWorkspace: true,
          workspace: { workingDir: fx.profile, platform: process.platform, shell: 'zsh' },
          options: { providerId: opts2.providerId, model: opts2.model },
        },
      },
    };
  }

  return {
    fx,
    relay,
    fakeMaker,
    state,
    models,
    bridge,
    ownerActivation,
    adapter,
    accessListeners,
    spawnDeviceLink,
    openAndStart,
    connectNormal,
    connectGuest,
    openPayload,
  };
}

test('the adapter is loaded only by the cutover, validates owner.deviceLink + attachRunHost, and createHostDeviceLink without injection rejects share guests while sparing normal peers', async t => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-device-link|createHostProviderShareOwnerDeviceLinkAdapter/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['assembly/provider-share-cutover.ts', 'assembly/provider-share-owner-device-link.ts'].map(file => path.normalize(file)));
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), true);
  for (const name of DELEGATION_DISPATCH_PORT_NAMES) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[name], 'unbound');
  }
  assert.throws(() => createHostProviderShareOwnerDeviceLinkAdapter({} as never), /requires owner/);
  assert.throws(() => createHostProviderShareOwnerDeviceLinkAdapter({
    owner: { deviceLink: {} } as never,
    createSeam: (() => () => null) as never,
  }), /requires owner/);
  assert.throws(() => createHostProviderShareOwnerDeviceLinkAdapter({
    owner: { deviceLink: {}, attachRunHost: () => {}, syncAccess: 'bad' } as never,
    createSeam: (() => () => null) as never,
  }), /requires owner/);

  const h = await createThreeWayHarness(t, { injectGuestInbound: false });
  await h.spawnDeviceLink(false);
  assert.deepEqual(h.adapter.state(), { closed: false, generation: 0, bound: false, attached: false });

  await assert.rejects(() => h.connectGuest('uninjected-guest', MEMBER));

  const normal = await h.connectNormal('uninjected-normal');
  const req = h.openPayload({ sessionId: 'normal-uninjected', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  const openRes = await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
  assert.equal(openRes.ok, true, JSON.stringify(openRes));
  await pollUntil(normal.invoke, req.runId, [/"t":"started"/]);
  assert.equal((await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hi' }] } }],
  })).ok, true);
  await pollUntil(normal.invoke, req.runId, [/reply:run-1/, /"type":"done"/]);
  assert.equal((await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
  })).ok, true);
});

test('three-way activation + owner-activation + createHostDeviceLink enforces authorization, paused-member denial, single B6 writer, and revocation without hurting normal peers', async t => {
  const h = await createThreeWayHarness(t);
  const { prepared } = await h.openAndStart();
  assert.deepEqual(h.adapter.state(), { closed: false, generation: 1, bound: true, attached: true });
  assert.equal(h.bridge.state().bound, true);
  assert.equal(h.bridge.state().runHostAttached, true);

  const activeDomain = h.ownerActivation.active()!;
  assert.ok(activeDomain);
  assert.equal(activeDomain.service, prepared.service, 'ownerActivation shares exact unified activation service and single B6 writer');
  const usageFile = prepared.service.writer.usageFile;

  const normal = await h.connectNormal('auth-normal');
  const normalReq = h.openPayload({ sessionId: 'auth-normal-s1', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await until(() => h.fakeMaker.runs.length === 1, 'normal run started');
  const normalRun = h.fakeMaker.runs[0]!;

  await assert.rejects(() => h.connectGuest('paused-guest-dev', PAUSED_MEMBER));
  await assert.rejects(() => h.connectGuest('unknown-guest-dev', 'member-does-not-exist'));
  assert.equal(h.fakeMaker.runs.length, 1, 'paused and unknown members must not start any run');

  const guest = await h.connectGuest('auth-guest-builtin', MEMBER);
  const builtinReq = h.openPayload({ sessionId: 'auth-guest-b1', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  const builtinOpen = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [builtinReq] });
  assert.equal(builtinOpen.ok, true, JSON.stringify(builtinOpen));
  await pollUntil(guest.invoke, builtinReq.runId, [/"t":"started"/]);
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: builtinReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn1' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, builtinReq.runId, [/reply:run-2/, /"type":"done"/]);
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: builtinReq.runId, mode: 'close', reason: 'navigation' }],
  })).ok, true);
  await until(() => h.fakeMaker.runs[1]?.closed === true, 'guest builtin closed');
  await activeDomain.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 1, tokens: 15 });

  h.fakeMaker.setCompletePluginMcp(true);
  const pluginReq = h.openPayload({
    sessionId: 'auth-guest-p1',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER,
    model: MODEL_ALLOWED,
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [pluginReq] })).ok, true);
  await answerPluginMcpHandshake(guest.invoke, pluginReq.runId, 3);
  await until(() => h.fakeMaker.runs.length === 3, 'guest plugin run started');
  const pluginRun = h.fakeMaker.runs[2]!;
  assert.equal(pluginRun.closed, false);

  h.state.guestPluginOffered = false;
  for (const fn of [...h.accessListeners]) fn();
  await until(() => pluginRun.closed, 'access change listener terminates revoked guest plugin run');
  assert.equal(normalRun.closed, false, 'normal same-account peer stays alive during guest revocation');
});

test('device-link disconnect and rebuild rebinds cleanly on the same active owner domain and single B6 writer', async t => {
  const h = await createThreeWayHarness(t);
  const { deviceLink: dl1, prepared } = await h.openAndStart();
  const domainBefore = h.ownerActivation.active()!;
  assert.equal(domainBefore.service, prepared.service);
  const usageFile = prepared.service.writer.usageFile;

  const guest1 = await h.connectGuest('rebuild-guest-1', MEMBER);
  const req1 = h.openPayload({ sessionId: 'rebuild-s1', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  const open1 = await guest1.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req1] });
  assert.equal(open1.ok, true, JSON.stringify(open1));
  await pollUntil(guest1.invoke, req1.runId, [/"t":"started"/]);
  assert.equal((await guest1.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req1.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'gen1' }] } }],
  })).ok, true);
  await pollUntil(guest1.invoke, req1.runId, [/reply:run-1/, /"type":"done"/]);
  assert.equal((await guest1.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: req1.runId, mode: 'close', reason: 'navigation' }],
  })).ok, true);
  await until(() => h.fakeMaker.runs[0]?.closed === true, 'gen1 guest closed');
  await domainBefore.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 1, tokens: 15 });

  await dl1.stop();
  assert.deepEqual(h.adapter.state(), { closed: false, generation: 1, bound: false, attached: false });
  assert.equal(h.bridge.state().bound, false);
  assert.equal(h.bridge.state().runHostAttached, false);

  const dl2 = await h.spawnDeviceLink(true);
  assert.deepEqual(h.adapter.state(), { closed: false, generation: 2, bound: true, attached: true });
  assert.equal(h.ownerActivation.active(), domainBefore, 'same active owner domain preserved across device-link rebuild');
  assert.equal(h.ownerActivation.active()!.service, prepared.service, 'single B6 writer preserved without creating a second writer');

  const guest2 = await h.connectGuest('rebuild-guest-2', MEMBER);
  const req2 = h.openPayload({ sessionId: 'rebuild-s2', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  const open2 = await guest2.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req2] });
  assert.equal(open2.ok, true, JSON.stringify(open2));
  await pollUntil(guest2.invoke, req2.runId, [/"t":"started"/]);
  assert.equal((await guest2.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req2.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'gen2' }] } }],
  })).ok, true);
  await pollUntil(guest2.invoke, req2.runId, [/reply:run-2/, /"type":"done"/]);
  assert.equal((await guest2.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: req2.runId, mode: 'close', reason: 'navigation' }],
  })).ok, true);
  await until(() => h.fakeMaker.runs[1]?.closed === true, 'gen2 guest closed');
  await domainBefore.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 2, tokens: 30 });

  await dl2.stop();
  assert.deepEqual(h.adapter.state(), { closed: false, generation: 2, bound: false, attached: false });
});

test('overlapping old device-link stop completing after new generation rebuild never unbinds new runHost or interrupts new generation', async t => {
  const h = await createThreeWayHarness(t);
  const { deviceLink: dl1, prepared } = await h.openAndStart();
  const domainBefore = h.ownerActivation.active()!;
  assert.equal(domainBefore.service, prepared.service);

  let enteredGen1Close = false;
  const gen1CloseGate: { release: (() => void) | null } = { release: null };
  t.after(() => { gen1CloseGate.release?.(); });
  h.fakeMaker.setNextCloseGate(() => new Promise<void>(resolve => {
    enteredGen1Close = true;
    gen1CloseGate.release = resolve;
  }));

  const guest1 = await h.connectGuest('overlap-guest-1', MEMBER);
  const req1 = h.openPayload({ sessionId: 'overlap-s1', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  const open1 = await guest1.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req1] });
  assert.equal(open1.ok, true, JSON.stringify(open1));
  await until(() => h.fakeMaker.runs.length === 1, 'gen1 guest running');

  const stoppingDl1 = dl1.stop();
  await until(() => enteredGen1Close, 'dl1 stop entered slow remoteAgentHost.dispose gate');

  const dl2 = await h.spawnDeviceLink(true);
  assert.deepEqual(h.adapter.state(), { closed: false, generation: 2, bound: true, attached: true });
  assert.equal(h.ownerActivation.active()!.service, prepared.service, 'overlapping rebuild keeps single B6 writer');

  const normal2 = await h.connectNormal('overlap-normal-2');
  const normalReq2 = h.openPayload({ sessionId: 'overlap-normal-s2', agentKind: 'claude-code', providerId: PROVIDER, model: MODEL_ALLOWED });
  assert.equal((await normal2.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq2] })).ok, true);
  await until(() => h.fakeMaker.runs.length === 2, 'gen2 normal run started');
  const normalRun2 = h.fakeMaker.runs[1]!;

  h.fakeMaker.setCompletePluginMcp(true);
  const guest2 = await h.connectGuest('overlap-guest-2', MEMBER);
  const pluginReq2 = h.openPayload({
    sessionId: 'overlap-plugin-s2',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER,
    model: MODEL_ALLOWED,
  });
  assert.equal((await guest2.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [pluginReq2] })).ok, true);
  await answerPluginMcpHandshake(guest2.invoke, pluginReq2.runId, 3);
  await until(() => h.fakeMaker.runs.length === 3, 'gen2 guest plugin run started');
  const pluginRun2 = h.fakeMaker.runs[2]!;

  gen1CloseGate.release?.();
  await stoppingDl1;

  assert.deepEqual(h.adapter.state(), { closed: false, generation: 2, bound: true, attached: true }, 'late gen1 stop must not unbind gen2');
  assert.equal(h.bridge.state().bound, true);
  assert.equal(h.bridge.state().runHostAttached, true);
  assert.equal(pluginRun2.closed, false, 'late gen1 stop must not abort gen2 guest');
  assert.equal(normalRun2.closed, false);

  h.state.guestPluginOffered = false;
  const syncResult = await h.ownerActivation.syncAccess();
  assert.equal(syncResult.ok, true);
  await until(() => pluginRun2.closed, 'ownerActivation remains attached to gen2 host and terminates revoked gen2 guest');
  assert.equal(normalRun2.closed, false, 'normal same-account peer on gen2 stays alive');

  await dl2.stop();
  h.adapter.close();
  assert.deepEqual(h.adapter.state(), { closed: true, generation: 2, bound: false, attached: false });
  assert.equal(h.adapter.seam({} as never), null, 'closed adapter fails closed');
});

test('adapter unit invariants: stale generation detach/dispose/access-change are ignored and failing detach remains retryable on close', () => {
  const attachedLog: Array<RemoteAgentHost | null> = [];
  let failNextNullDetach = false;
  let syncCalls = 0;
  const owner = {
    deviceLink: { marker: 'owner-dl' },
    attachRunHost(host: RemoteAgentHost | null) {
      if (host === null && failNextNullDetach) {
        failNextNullDetach = false;
        throw new Error('transient detach failure');
      }
      attachedLog.push(host);
    },
    async syncAccess() {
      syncCalls++;
    },
  };

  let rawDisposeCalls = 0;
  let rawAccessCalls = 0;
  const adapter = createHostProviderShareOwnerDeviceLinkAdapter({
    owner,
    createSeam: guardedOwner => _hostPorts => ({
      providerShareAccess: {} as never,
      dispatchDelegationPorts: {} as never,
      delegationPortHoldClasses: {} as never,
      remoteAgentHostDeps: {} as never,
      createRemoteAgentHandler: () => ({} as never),
      attachRunHost: h => guardedOwner.attachRunHost(h),
      onAccessChanged: () => {
        rawAccessCalls++;
        void guardedOwner.syncAccess?.();
      },
      dispose: () => {
        rawDisposeCalls++;
        guardedOwner.attachRunHost(null);
      },
    }),
  });

  const host1 = { id: 'host-1' } as unknown as RemoteAgentHost;
  const host2 = { id: 'host-2' } as unknown as RemoteAgentHost;
  const host3 = { id: 'host-3' } as unknown as RemoteAgentHost;

  const b1 = adapter.seam({} as never)!;
  b1.attachRunHost(host1);
  assert.deepEqual(attachedLog, [host1]);

  const b2 = adapter.seam({} as never)!;
  assert.deepEqual(attachedLog, [host1, null]);
  b2.attachRunHost(host2);
  assert.deepEqual(attachedLog, [host1, null, host2]);

  b1.attachRunHost(null);
  b1.dispose?.();
  b1.onAccessChanged?.();
  assert.throws(() => b1.attachRunHost(host3), /Stale device link share guest inbound generation/);
  assert.throws(() => b1.createRemoteAgentHandler(host3), /Stale device link share guest inbound generation/);
  assert.deepEqual(attachedLog, [host1, null, host2], 'stale gen1 calls must never unbind or clobber gen2');
  assert.equal(rawAccessCalls, 0);
  assert.equal(syncCalls, 0);

  b2.onAccessChanged?.();
  assert.equal(rawAccessCalls, 1);
  assert.equal(syncCalls, 1);

  failNextNullDetach = true;
  assert.throws(() => b2.attachRunHost(null), /transient detach failure/);
  assert.deepEqual(adapter.state(), { closed: false, generation: 2, bound: false, attached: true }, 'failed detach marks unbound and stays tracked for retry');

  adapter.close();
  assert.deepEqual(attachedLog, [host1, null, host2, null]);
  assert.deepEqual(adapter.state(), { closed: true, generation: 2, bound: false, attached: false });
  assert.equal(rawDisposeCalls, 2);
  assert.equal(adapter.seam({} as never), null);

  let bridgeFailNull = false;
  const bridgeAttached: Array<RemoteAgentHost | null> = [];
  const realBridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: () => true, isModelTurnedOff: () => false },
  });
  const stubDeviceLink = {
    providerShareAccess: {
      guestAccess: () => null,
      ensureKnown: async () => {},
      hasShares: () => false,
    },
    isControllerAuthorized: () => false,
    dispatchDelegationPorts: {
      delegatedProviderShareGuestAccess: () => null,
      locallyProvenProviderShareDelegation: () => false,
      delegatedProviderShareLeases: () => [],
      invalidateProviderShareDelegation: () => {},
    },
    delegationPortHoldClasses: {
      delegatedProviderShareGuestAccess: 'read' as const,
      locallyProvenProviderShareDelegation: 'read' as const,
      delegatedProviderShareLeases: 'read' as const,
      invalidateProviderShareDelegation: 'read' as const,
    },
    remoteAgentHostDeps: {
      isAgentAvailable: () => false,
      startHosted: async () => { throw new Error('unused'); },
      pluginEngines: {
        canUse: () => false,
        supportsHostToolsOnly: () => false,
        isOffered: () => false,
        assertBudget: () => {},
        start: async () => { throw new Error('unused'); },
      },
      isControllerAuthorized: () => false,
      controllerTrust: () => 'owner' as const,
      withPollAuthorizationSnapshot: <T>(read: () => T) => read(),
      providerAccess: { resolve: async () => null, isAllowed: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => { throw new Error('unused'); },
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
    createRemoteAgentHandler: () => ({} as never),
  };
  const syncedAdapter = createHostProviderShareOwnerDeviceLinkAdapter({
    owner: {
      deviceLink: stubDeviceLink,
      attachRunHost(host: RemoteAgentHost | null) {
        if (host === null && bridgeFailNull) {
          bridgeFailNull = false;
          throw new Error('bridge transient detach');
        }
        bridgeAttached.push(host);
      },
    },
    createSeam: realBridge.createSeam,
  });
  const stubHostPorts = {
    current: () => true,
    assertCurrent: () => {},
    refuseWhileHeld: () => {},
    businessWriteHold: () => false,
    isNormalControllerAuthorized: () => true,
    pluginEngines: {
      getMaker: () => null,
      isOffered: () => false,
      supportsHostToolsOnly: () => false,
      checkHostedReserve: async () => 'ok' as const,
    },
  };
  const realBinding = syncedAdapter.seam(stubHostPorts)!;
  realBinding.attachRunHost(host1);
  assert.equal(realBridge.state().bound, true);
  assert.equal(realBridge.state().runHostAttached, true);
  bridgeFailNull = true;
  assert.throws(() => realBinding.attachRunHost(null), /bridge transient detach/);
  assert.equal(syncedAdapter.state().bound, false);
  assert.equal(syncedAdapter.state().attached, true);
  assert.equal(realBridge.state().bound, false);
  assert.equal(realBridge.state().runHostAttached, true);
  syncedAdapter.close();
  assert.deepEqual(bridgeAttached, [host1, null]);
  assert.deepEqual(syncedAdapter.state(), { closed: true, generation: 1, bound: false, attached: false });
  assert.equal(realBridge.state().bound, false);
  assert.equal(realBridge.state().runHostAttached, false);
  realBridge.close();
});
