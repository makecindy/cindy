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
  isProviderSharePeer,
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
import { createInboundDispatch, type InboundDispatchPorts } from '../../../desktop/src/main/device-link/dispatch.js';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { HOST_SHARE_DELEGATION_PORT_CLASSES } from '../agent/wave4/providerShareOwnerInboundCore.js';
import { HOST_DISPATCH_PORTS_WHILE_HELD } from '../device-link.js';
import {
  shareActivationFixture,
  SWITCHED_ON,
} from '../test-support/provider-share-activation-fixture.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER, SHARE } from '../test-support/provider-share-world.js';
import type { HostProviderShareActivationOwner } from './provider-share-activation.js';
import type { HostShareGuestJournalSources, HostShareGuestRuntimeSources } from './provider-share-guest-runtime.js';
import type { HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerActivation } from './provider-share-owner-activation.js';

const NORMAL_DEVICE = 'activation-normal-device';
const GUEST_DEVICE = 'activation-guest-device';
const MODEL_ALLOWED = 'opus';
const GUEST_PEER = providerShareGuestPeer(SHARE, MEMBER, GUEST_DEVICE);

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
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' }, codex: { baseUrl: 'https://example.invalid' } },
    models: {
      'claude-code': models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
      codex: models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
    },
  } as unknown as ProviderView;
}

interface InboundRelayMessage {
  v: number;
  kind: string;
  id?: string;
  src?: string;
  dst?: string;
  payload?: unknown;
  providerShare?: {
    shareId: string;
    target?: { role: 'host' } | { role: 'guest'; memberId: string };
  };
}

async function startInboundOwnerRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const guestRoute = new Map<string, { memberId: string }>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const clients: DeviceLinkClient[] = [];

  wss.on('connection', (ws, req) => {
    const id = String(req.headers.authorization ?? '').replace(/^Bearer synthetic-/, '');
    sockets.set(id, ws);
    ws.on('close', () => {
      if (sockets.get(id) === ws) sockets.delete(id);
    });
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw)) as InboundRelayMessage;
      if (frame.kind === 'hello') {
        ws.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'activation-test-user',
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

      const scope = frame.providerShare;
      const target = sockets.get(frame.dst);
      if (target?.readyState !== WebSocket.OPEN) return;
      if (scope) {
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
      target.send(JSON.stringify({ ...frame, src: id }));
    });
  });

  await once(wss, 'listening');
  const address = wss.address();
  assert.ok(address && typeof address === 'object');
  const wsUrl = `ws://127.0.0.1:${address.port}`;

  t.after(async () => {
    for (const c of clients) c.stop();
    for (const s of wss.clients) s.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });

  function spawnClient(deviceId: string, share?: { shareId: string; memberId: string }): DeviceLinkClient {
    if (share) guestRoute.set(`${deviceId}:${share.shareId}`, { memberId: share.memberId });
    const client = new DeviceLinkClient({
      getWsUrl: () => wsUrl,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({
        deviceName: deviceId,
        platform: process.platform,
        appVersion: 'test',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: (u, headers) => new WebSocket(u, { headers }) as never,
    });
    clients.push(client);
    client.start();
    return client;
  }

  return { spawnClient };
}

interface ActiveRunStub {
  readonly id: string;
  readonly kind: string;
  readonly guest?: boolean;
  readonly model?: string;
  readonly sends: UserMessage[];
  aborts: number;
  closeCount: number;
  closed: boolean;
  emit(event: AgentEvent): void;
}

function createFakeMaker() {
  const runs: ActiveRunStub[] = [];
  return {
    runs,
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex'] as const,
      startHostedAgentSession: async (kind: string, options: Record<string, unknown>): Promise<AgentSessionHandle> => {
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const deviceHosted = options.deviceHosted as { guest?: boolean } | undefined;
        const stub: ActiveRunStub = {
          id: String(options.sessionId),
          kind,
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
        };
        runs.push(stub);
        return {
          id: `native-${stub.id}`,
          agentKind: kind as AgentSessionHandle['agentKind'],
          model: stub.model ?? MODEL_ALLOWED,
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
                    model: stub.model ?? MODEL_ALLOWED,
                    inputTokens: 15 * stub.sends.length,
                    outputTokens: 10 * stub.sends.length,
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
          getUsageSnapshot: () => ({ tokenUsage: 25, contextTokens: 25, contextWindow: 200_000, costUsd: 0.001 }),
          setInteractionResolver() {},
        };
      },
      forkSdkSession: async () => ({ sessionId: 'forked-1', resumed: false }),
    },
  };
}

async function pollUntil(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload>,
  runId: string,
  patterns: RegExp[],
): Promise<string> {
  let cursor = 0;
  let combined = '';
  for (let attempt = 0; attempt < 30; attempt++) {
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
  throw new Error(`pollUntil timed out for ${runId}; combined=${combined}`);
}

async function createOwnerActivationHarness(t: TestContext) {
  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const inboundRelay = await startInboundOwnerRelay(t);
  const fakeMaker = createFakeMaker();

  const state = {
    policyRevision: 1,
    remoteControlEnabled: true,
    warnings: [] as string[],
  };

  const models = createRemoteModelAccessStore({
    filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
    scopeKey: activeOwnerScopeKey,
    withMutation: async (_id, work) => work(),
  });
  await models.set(PROVIDER, [MODEL_ALLOWED], undefined, () => {});

  const builtinHosting = createHostBuiltinRemoteHosting({
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeProviderView(PROVIDER, [MODEL_ALLOWED])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(fx.profile, 'pi-agent-home'),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  let remoteAgentHost!: ReturnType<typeof createRemoteAgentHost>;

  const ownerActivation = createHostProviderShareOwnerActivation({
    inbound: {
      current: () => !fx.lifecycle.lists.isBoundaryPending(),
      assertCurrent: () => {
        if (fx.lifecycle.lists.isBoundaryPending()) throw new Error('Host owner boundary pending');
      },
      refuseWhileHeld: () => {
        if (fx.state.held) throwIpcError('PRECONDITION_FAILED', 'Profile held');
      },
      businessWriteHold: () => fx.state.held,
      isControllerAuthorized: controller => controller === NORMAL_DEVICE,
      remoteModels: providerId => models.read(providerId).models ?? null,
      pluginEngines: {
        getMaker: () => fakeMaker.maker as never,
        supportsHostToolsOnly: () => false,
        isOffered: () => false,
      },
      pluginRemoteUse: {
        isOfferedToGuests: () => false,
        isModelTurnedOff: () => false,
      },
      builtin: builtinHosting,
      guestHosting: {
        getMaker: () => fakeMaker.maker as never,
      },
    },
    sources: {
      ownerScope: () => fx.lifecycle.lists.ownerScopeKey(),
      ownerDeviceId: () => DEVICE,
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model === MODEL_ALLOWED,
      buildAccessInput({ active, lifecycle, ownerScope }): HostShareOwnerAccessScope {
        return {
          lifecycle,
          scopeKey: () => ownerScope,
          policyRevision: () => state.policyRevision,
          captureOwner: active.command.owner.capture,
          remoteControlEnabled: () => state.remoteControlEnabled,
          models,
        };
      },
      buildExecutionInput({ active }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
        return {
          models,
          policyRevision: () => state.policyRevision,
          ownerLifetime: getDataOwnerLifetime,
          captureOwner: active.command.owner.capture,
          providerAllowed: (id: string) => id === PROVIDER,
          readProviders: async () => [makeProviderView(PROVIDER, [MODEL_ALLOWED])],
          modelAvailable: (_id: string, model: string) => model === MODEL_ALLOWED,
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match: (controller: string) => boolean, key: string) => remoteAgentHost.abortReshare(match, key),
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
      warn: msg => { state.warnings.push(msg); },
    },
  });

  t.after(async () => {
    await ownerActivation.close().catch(() => undefined);
  });

  const runsRoot = path.join(fx.profile, 'remote-agent');
  remoteAgentHost = createRemoteAgentHost({
    ...ownerActivation.deviceLink.remoteAgentHostDeps,
    checkHostedReserve: builtinHosting.checkHostedReserve,
    isControllerAuthorized: ownerActivation.deviceLink.isControllerAuthorized,
    controllerTrust: controller => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    captureOwner: () => ({ owner: fx.lifecycle.lists.shareOwnerKey() }),
    isOwnerCurrent: (scope: unknown) => (scope as { owner?: string } | null)?.owner === fx.lifecycle.lists.shareOwnerKey(),
    runsRoot,
    log: {
      info: () => {},
      warn: (m: string, meta?: unknown) => { state.warnings.push(`host:${m}:${JSON.stringify(meta)}`); },
      debug: () => {},
    },
  });
  ownerActivation.attachRunHost(remoteAgentHost);
  t.after(() => {
    ownerActivation.attachRunHost(null);
    remoteAgentHost.dispose();
  });

  const dispatchPorts = {
    ...ownerActivation.deviceLink.dispatchDelegationPorts,
    app: { getVersion: () => 'test' },
    readDeviceLinkSettings: () => ({
      enabled: true,
      remoteControlEnabled: state.remoteControlEnabled,
      revokedControllers: [],
      autoConnect: false,
      deviceName: DEVICE,
    }),
    isControllerAccessAllowed: (controller: string) => ownerActivation.deviceLink.isControllerAuthorized(controller),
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
      captureDataOwnerBroadcastScope: () => ({ ownerId: fx.lifecycle.lists.shareOwnerKey(), generation: 1 }),
      isDataOwnerBroadcastScopeCurrent: (scope: unknown) =>
        (scope as { ownerId?: string } | null)?.ownerId === fx.lifecycle.lists.shareOwnerKey(),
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
  const remoteAgentHandler = ownerActivation.deviceLink.createRemoteAgentHandler(remoteAgentHost);
  dispatch.setProviderShareAccess(ownerActivation.deviceLink.providerShareAccess);
  dispatch.setRemoteAgentHandler(remoteAgentHandler);
  t.after(() => {
    dispatch.setRemoteAgentHandler(null);
    dispatch.setProviderShareAccess(null);
  });

  const ownerClient = inboundRelay.spawnClient(DEVICE);
  await until(() => ownerClient.getStatus() === 'online', 'inbound owner client online');
  const unbind = dispatch.wireInboundDispatch(ownerClient);
  t.after(() => {
    unbind();
    dispatch.dropAllControllers(ownerClient, 'shutdown', []);
  });

  async function connectGuest(deviceId = GUEST_DEVICE, shareId = SHARE, memberId = MEMBER) {
    const client = inboundRelay.spawnClient(deviceId, { shareId, memberId });
    await until(() => client.getStatus() === 'online', `guest ${deviceId} online`);
    const target = providerShareHostPeer(shareId, DEVICE);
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

  async function connectNormal() {
    const client = inboundRelay.spawnClient(NORMAL_DEVICE);
    await until(() => client.getStatus() === 'online', 'normal client online');
    await client.openLink(DEVICE, {
      controllerName: NORMAL_DEVICE,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [],
    }, 3_000);
    return {
      client,
      target: DEVICE,
      invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(DEVICE, payload, 3_000),
    };
  }

  function openPayload(sessionId: string, opts: { virtualWorkspace?: boolean } = {}) {
    return {
      op: 'open' as const,
      runId: randomUUID(),
      agentKind: 'claude-code',
      payload: {
        json: {
          sessionId,
          ...(opts.virtualWorkspace === false ? {} : { virtualWorkspace: true }),
          workspace: { workingDir: fx.profile, platform: process.platform, shell: 'zsh' },
          options: {
            providerId: PROVIDER,
            model: MODEL_ALLOWED,
          },
        },
      },
    };
  }

  async function runOneTurn(
    peer: { invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload> },
    sessionId: string,
    opts: { virtualWorkspace?: boolean; close?: boolean } = {},
  ) {
    const req = openPayload(sessionId, opts);
    const beforeCount = fakeMaker.runs.length;
    const openRes = await peer.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
    assert.equal(openRes.ok, true, `open failed: ${JSON.stringify(openRes)}`);
    await until(() => fakeMaker.runs.length > beforeCount, `run started for ${sessionId}`);
    const run = fakeMaker.runs[fakeMaker.runs.length - 1]!;
    const sent = await peer.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hello' }] } }],
    });
    assert.equal(sent.ok, true, `send failed: ${JSON.stringify(sent)}`);
    const output = await pollUntil(peer.invoke, req.runId, [/reply:1/, /"type":"done"/]);
    if (opts.close !== false) {
      const closeRes = await peer.invoke({
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
      });
      assert.equal(closeRes.ok, true, `close failed: ${JSON.stringify(closeRes)}`);
      await until(() => run.closed, `run closed for ${sessionId}`);
    }
    return { req, run, output };
  }

  return {
    fx,
    state,
    models,
    fakeMaker,
    ownerActivation,
    remoteAgentHost,
    remoteAgentHandler,
    runsRoot,
    dispatch,
    connectGuest,
    connectNormal,
    openPayload,
    runOneTurn,
  };
}

test('owner activation is loaded only by the cutover, type-checks directly against D3 owner.compose, and shares single session and B6 usage writer', async t => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-activation|providerShareOwnerActivationCore|createHostProviderShareOwnerActivation|createProviderShareOwnerActivationCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(
    readers.sort(),
    [
      'agent/wave4/providerShareOwnerActivationCore.ts',
      'assembly/provider-share-cutover.ts',
      'assembly/provider-share-owner-activation.ts',
    ].map(f => path.normalize(f)),
  );
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), true);
  for (const key of Object.keys(HOST_SHARE_DELEGATION_PORT_CLASSES) as Array<keyof typeof HOST_SHARE_DELEGATION_PORT_CLASSES>) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[key], 'unbound');
    assert.equal(HOST_SHARE_DELEGATION_PORT_CLASSES[key], 'read');
  }
  for (const rel of ['agent/wave4/providerShareOwnerActivationCore.ts', 'assembly/provider-share-owner-activation.ts']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(/\b(setInterval|setTimeout|setProviderShareAccess|HOST_IPC_ENTRIES)\b/.test(src), false, `${rel} must remain side-effect free`);
  }
  assert.throws(() => createHostProviderShareOwnerActivation({} as never), /requires all inbound and owner sources/);

  const h = await createOwnerActivationHarness(t);
  const compose: NonNullable<HostProviderShareActivationOwner['compose']> = h.ownerActivation.compose;

  assert.equal(h.ownerActivation.active(), null);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);
  assert.equal(h.ownerActivation.deviceLink.providerShareAccess.guestAccess(GUEST_PEER), null);
  assert.equal(h.ownerActivation.deviceLink.providerShareAccess.denial?.(GUEST_PEER), 'host-not-running');
  await assert.rejects(
    () => h.remoteAgentHandler.purgeControllers!(() => true, true),
    (err: { code?: string }) => err?.code === 'PRECONDITION_FAILED',
  );

  const normal = await h.connectNormal();
  await h.runOneTurn(normal, 'norm-before-open', { virtualWorkspace: false });

  const started = await h.fx.start({ compose });
  assert.equal(started.reconciled, true);
  assert.equal(h.ownerActivation.active()?.service, started.service);
  assert.equal(started.shares.current(), started.service.current());
  assert.ok(started.service.guests);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), true);

  const guest = await h.connectGuest();
  await h.runOneTurn(guest, 'guest-single-writer-1');
  await started.service.guests.settled();

  const usageFile = started.service.writer.usageFile;
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 1, tokens: 25 });

  const win = await h.fx.openWindow();
  const ownedRes = await win.send('provider-share:command', [{ action: 'owned', range: '7d', includeUsage: true }]);
  assert.equal(ownedRes.status, 200);
  const ownedPayload = ownedRes.result as {
    shares?: Array<{ shareId: string; members?: Array<{ memberId: string; models?: Array<{ model: string; turns: number }> }> }>;
  };
  const ownedShare = ownedPayload?.shares?.find(s => s.shareId === SHARE);
  assert.ok(ownedShare, 'unified activation window entry must read the same composed share');
  const ownedMember = ownedShare.members?.find(m => m.memberId === MEMBER);
  const totalOwnedTurns = (ownedMember?.models ?? []).reduce((sum, item) => sum + item.turns, 0);
  assert.equal(totalOwnedTurns, 1, 'window entry must observe guest usage written through single B6 ledger');

  await h.fx.activation.retire();
  assert.equal(h.ownerActivation.active(), null);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);
});

test('startup failure in open or start rolls back cleanly, keeps device-link ports fail-closed, and allows clean retry', async t => {
  const h = await createOwnerActivationHarness(t);

  let stopLinkCalls = 0;
  const trackStopLink = async () => {
    stopLinkCalls++;
    await h.fx.stopLink();
  };

  const failDirOwner = Object.defineProperty(
    h.fx.ownerSources({ compose: h.ownerActivation.compose, stopLink: trackStopLink }),
    'directoryLink',
    { get: () => { throw new Error('directoryLink boom'); } },
  );
  await assert.rejects(() => h.fx.openOwner(failDirOwner), /directoryLink boom/);
  assert.equal(h.ownerActivation.active(), null);
  assert.equal(stopLinkCalls, 0);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);
  await assert.rejects(
    () => h.remoteAgentHandler.purgeControllers!(() => true, true),
    (err: { code?: string }) => err?.code === 'PRECONDITION_FAILED',
  );

  const failEntryOwner = Object.defineProperty(
    h.fx.ownerSources({ compose: h.ownerActivation.compose, stopLink: trackStopLink }),
    'entry',
    { get: () => { throw new Error('entry boom'); } },
  );
  const failEntryPrepared = await h.fx.openOwner(failEntryOwner);
  await assert.rejects(() => failEntryPrepared.start(), /entry boom/);
  assert.equal(h.ownerActivation.active(), null);
  assert.equal(stopLinkCalls, 0);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);

  let failStart = true;
  const failPrepared = await h.fx.open({
    compose: wire => {
      const inner = h.ownerActivation.compose(wire);
      return {
        current: () => inner.current(),
        async start() {
          if (failStart) {
            failStart = false;
            throw new Error('compose start boom');
          }
          return inner.start();
        },
        close: () => inner.close(),
      };
    },
    stopLink: trackStopLink,
  });
  await assert.rejects(() => failPrepared.start(), /compose start boom/);
  assert.equal(h.ownerActivation.active(), null);
  assert.equal(stopLinkCalls, 0);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);

  const retry = await h.fx.start({ compose: h.ownerActivation.compose });
  assert.equal(retry.reconciled, true);
  assert.equal(h.ownerActivation.active()?.service, retry.service);

  const guest = await h.connectGuest();
  await h.runOneTurn(guest, 'guest-after-retry-1');
  await retry.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(retry.service.writer.usageFile, SHARE, MEMBER), { turns: 1, tokens: 25 });
});

test('owner switch terminates running guest, rejects stale permissions with zero disk write, and activates next owner on reused device-link ports', async t => {
  const h = await createOwnerActivationHarness(t);
  const ownerA = h.fx.owner;
  const ownerB = `${ownerA}-next`;

  const startedA = await h.fx.start({ compose: h.ownerActivation.compose });
  assert.equal(startedA.reconciled, true);
  const usageFileA = startedA.service.writer.usageFile;

  const guest = await h.connectGuest();
  await h.runOneTurn(guest, 'owner-a-turn-1');
  await startedA.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFileA, SHARE, MEMBER), { turns: 1, tokens: 25 });

  const staleUsage = startedA.service.usage;
  const staleGuests = startedA.service.guests!;
  const staleExecution = staleGuests.guest.captureGuestExecution(GUEST_PEER);

  const inflight = await h.runOneTurn(guest, 'owner-a-inflight', { close: false });
  assert.equal(inflight.run.closed, false);
  await startedA.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFileA, SHARE, MEMBER), { turns: 2, tokens: 50 });
  const usageBytesABeforeSwitch = fs.readFileSync(usageFileA, 'utf8');

  await h.fx.enter(ownerB);
  await h.models.set(PROVIDER, [MODEL_ALLOWED], undefined, () => {});
  await until(() => h.ownerActivation.active() === null, 'ownerA activation retired on switch');
  await until(() => inflight.run.closed, 'running ownerA guest terminated on owner switch');

  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);
  assert.equal(h.ownerActivation.deviceLink.providerShareAccess.guestAccess(GUEST_PEER), null);
  assert.equal(h.ownerActivation.deviceLink.providerShareAccess.denial?.(GUEST_PEER), 'host-not-running');
  assert.equal(staleExecution.current(), false);
  await assert.rejects(
    () => staleUsage.transact(async store => {
      store.record(SHARE, MEMBER, {
        kind: 'claude-code',
        providerId: PROVIDER,
        memberKey: MEMBER,
        samples: [{ model: MODEL_ALLOWED, turns: 1, inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
      });
    }),
  );
  assert.equal(fs.readFileSync(usageFileA, 'utf8'), usageBytesABeforeSwitch, 'ownerA usage file must not change after switch');

  const normal = await h.connectNormal();
  await h.runOneTurn(normal, 'normal-during-switch', { virtualWorkspace: false });

  const memberB = 'member-owner-b';
  h.fx.state.members = [{
    displayName: 'Guest B',
    avatarUrl: null,
    region: 'global',
    memberId: memberB,
    status: 'active',
    joinedAt: '2026-12-26T00:00:00.000Z',
  }];
  const guestPeerB = providerShareGuestPeer(SHARE, memberB, 'activation-guest-device-b');

  const startedB = await h.fx.start({ compose: h.ownerActivation.compose });
  assert.equal(startedB.reconciled, true);
  assert.notEqual(startedB.service, startedA.service);
  assert.equal(h.ownerActivation.active()?.service, startedB.service);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false, 'ownerA member must stay unauthorized under ownerB');
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(guestPeerB), true);

  const guestB = await h.connectGuest('activation-guest-device-b', SHARE, memberB);
  await h.runOneTurn(guestB, 'owner-b-turn-1');
  await startedB.service.guests!.settled();

  const usageFileB = startedB.service.writer.usageFile;
  assert.deepEqual(readRecordedTurns(usageFileB, SHARE, memberB), { turns: 1, tokens: 25 });
  assert.deepEqual(readRecordedTurns(usageFileA, SHARE, MEMBER), { turns: 2, tokens: 50 }, 'ownerB turn must not mutate ownerA member usage');
});

test('profile hold refuses open, terminates guest while sparing normal peer, blocks mid-flight strict purge writes, and recovers on release', async t => {
  const h = await createOwnerActivationHarness(t);

  h.fx.hold();
  await assert.rejects(
    () => h.fx.open({ compose: h.ownerActivation.compose }),
    (err: { code?: string; message?: string }) => err?.code === 'PRECONDITION_FAILED' && /desktop-not-retired|holds this profile/i.test(err.message ?? ''),
  );
  assert.equal(h.ownerActivation.active(), null);
  h.fx.release();

  const started = await h.fx.start({ compose: h.ownerActivation.compose });
  assert.equal(started.reconciled, true);

  const guest = await h.connectGuest();
  const normal = await h.connectNormal();
  const guestSession = await h.runOneTurn(guest, 'hold-guest-persisted', { close: false });
  const normalSession = await h.runOneTurn(normal, 'hold-normal-alive', { virtualWorkspace: false, close: false });
  await started.service.guests!.settled();

  const guestSessionsFile = path.join(h.runsRoot, 'guest-sessions.json');
  await until(() => fs.existsSync(guestSessionsFile), 'guest-sessions.json persisted');
  const sessionsBeforeHold = fs.readFileSync(guestSessionsFile, 'utf8');
  const hasGuestRecord = (raw: string) =>
    Object.values(JSON.parse(raw) as Record<string, { controller?: string }>).some(entry => entry.controller === GUEST_PEER);
  assert.equal(hasGuestRecord(sessionsBeforeHold), true, 'guest-sessions.json must record guest session before hold');

  h.fx.hold();
  await h.ownerActivation.syncAccess();
  await until(() => guestSession.run.closed, 'active guest closed under hold');
  assert.equal(normalSession.run.closed, false, 'normal non-share peer must stay alive during profile hold');

  const normalPollDuringHold = await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'poll', runs: [{ runId: normalSession.req.runId, cursor: 0 }], waitMs: 50 }],
  });
  assert.equal(normalPollDuringHold.ok, true, 'normal peer read poll must stay allowed under hold');

  const refusedDuringHold = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [h.openPayload('hold-guest-denied')] })
    .then(res => res.ok)
    .catch(() => false);
  assert.equal(refusedDuringHold, false, 'guest open must be refused or link closed during profile hold');

  await assert.rejects(
    () => h.remoteAgentHandler.purgeControllers!(c => c === GUEST_PEER, true),
    (err: { code?: string }) => err?.code === 'PRECONDITION_FAILED',
  );
  assert.equal(fs.readFileSync(guestSessionsFile, 'utf8'), sessionsBeforeHold, 'strict purge under hold must not write guest-sessions.json');

  h.fx.state.members = [{
    displayName: 'Guest Rejoined',
    avatarUrl: null,
    region: 'global',
    memberId: MEMBER,
    status: 'active',
    joinedAt: '2026-12-26T00:00:00.000Z',
  }];

  h.fx.release();
  await until(
    () => started.service.current()?.reconciled() === true && started.service.guests?.admission.state().phase === 'ready',
    'activation recovered after hold release',
  );
  assert.equal(h.ownerActivation.active()?.service, started.service, 'same service instance must recover after hold');

  const normalFollowUp = await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: normalSession.req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'still alive' }] } }],
  });
  assert.equal(normalFollowUp.ok, true, 'normal session must resume sending immediately after hold release');
  await pollUntil(normal.invoke, normalSession.req.runId, [/reply:2/]);

  const sessionsAfterRecovery = fs.readFileSync(guestSessionsFile, 'utf8');
  assert.equal(hasGuestRecord(sessionsAfterRecovery), false, 'strict rejoin cleanup must purge prior member session after hold release');

  const guestAfterHold = await h.connectGuest('activation-guest-device-after-hold');
  await h.runOneTurn(guestAfterHold, 'hold-guest-recovered');
  await started.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(started.service.writer.usageFile, SHARE, MEMBER), { turns: 2, tokens: 50 });

  await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalSession.req.runId, mode: 'close', reason: 'navigation' }] });
});

test('handover preserves single-writer B6 usage across generations and repeated concurrent close drains cleanly once', async t => {
  const h = await createOwnerActivationHarness(t);
  const started = await h.fx.start({ compose: h.ownerActivation.compose });
  assert.equal(started.reconciled, true);

  const guest = await h.connectGuest();
  const usageFile = started.service.writer.usageFile;

  await h.runOneTurn(guest, 'handover-turn-1');
  await started.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 1, tokens: 25 });
  const bytesAfterTurn1 = fs.readFileSync(usageFile, 'utf8');

  const gen1Before = started.service.writer.state().generation;
  const gen1Writable = h.ownerActivation.active()!.session.live()!.captureWritable();

  const confirmGate = Promise.withResolvers<void>();
  const confirmReached = Promise.withResolvers<void>();
  const handoverTask = h.ownerActivation.handover({
    async confirmRetired(round) {
      round.assertCurrent();
      confirmReached.resolve();
      await confirmGate.promise;
      round.assertCurrent();
      return true;
    },
  });

  try {
    await confirmReached.promise;
    assert.throws(() => gen1Writable(), /unavailable|changed|revoked|closed/i);
    await assert.rejects(
      () => started.service.usage.transact(async store => {
        gen1Writable();
        store.record(SHARE, MEMBER, {
          kind: 'claude-code',
          providerId: PROVIDER,
          memberKey: MEMBER,
          samples: [{ model: MODEL_ALLOWED, turns: 1, inputTokens: 77, outputTokens: 23, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
        });
      }),
      /Provider share scope changed/,
    );
    assert.equal(fs.readFileSync(usageFile, 'utf8'), bytesAfterTurn1, 'paused gen-1 writer must not write during handover');

    const admittedDuringHandover = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [h.openPayload('handover-denied')] })
      .then(res => res.ok)
      .catch(() => false);
    assert.equal(admittedDuringHandover, false, 'guest open must be refused or link closed during handover');
  } finally {
    confirmGate.resolve();
  }
  assert.equal(await handoverTask, true);
  assert.ok(started.service.writer.state().generation > gen1Before, 'handover must advance single writer generation');
  assert.equal(fs.readFileSync(usageFile, 'utf8'), bytesAfterTurn1, 'rejected gen-1 write must leave usage ledger unchanged');
  await until(
    () => started.service.current()?.reconciled() === true && started.service.guests?.admission.state().phase === 'ready',
    'recovered after handover',
  );

  const guestAfterHandover = await h.connectGuest('activation-guest-device-after-handover');
  await h.runOneTurn(guestAfterHandover, 'handover-turn-2');
  await started.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 2, tokens: 50 });

  const openBeforeClose = await h.runOneTurn(guestAfterHandover, 'close-inflight', { close: false });
  assert.equal(openBeforeClose.run.closed, false);
  await started.service.guests!.settled();

  await Promise.all([
    h.fx.activation.retire(),
    h.ownerActivation.close(),
    h.fx.activation.close(),
    h.ownerActivation.close(),
  ]);

  await until(() => openBeforeClose.run.closed, 'guest closed during concurrent close');
  assert.equal(h.ownerActivation.active(), null);
  assert.equal(h.ownerActivation.deviceLink.isControllerAuthorized(GUEST_PEER), false);
  await assert.rejects(
    () => h.remoteAgentHandler.purgeControllers!(() => true, true),
    (err: { code?: string }) => err?.code === 'PRECONDITION_FAILED',
  );
  assert.throws(() => h.ownerActivation.compose(() => started.service), /closed/);
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 3, tokens: 75 });
});
