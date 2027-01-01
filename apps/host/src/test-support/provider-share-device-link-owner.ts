import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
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
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, getDataOwnerLifetime, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.js';
import { shareActivationFixture, SWITCHED_ON } from './provider-share-activation-fixture.js';
import { until } from './provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER, SHARE } from './provider-share-world.js';
import { createHostProviderShareDeviceLinkInboundBridge } from '../assembly/provider-share-device-link-inbound.js';
import type { HostShareGuestJournalSources, HostShareGuestRuntimeSources } from '../assembly/provider-share-guest-runtime.js';
import { createHostShareLease } from '../assembly/provider-share-lease.js';
import type { HostShareOwnerAccessScope } from '../assembly/provider-share-owner-access.js';
import { createHostProviderShareOwnerActivation } from '../assembly/provider-share-owner-activation.js';
import { createHostShareDelegation } from '../assembly/provider-share-delegation.js';
import type { DelegationScope } from '../agent/wave4/providerShareDelegationCore.js';

const NORMAL_DEVICE = 'dl-inbound-normal-device';
export const GUEST_DEVICE = 'dl-inbound-guest-device';
export const DELEGATED_SHARE = 'share-delegated-dl';
export const DELEGATED_MEMBER = 'member-delegated-dl';
export const DELEGATED_DEVICE = 'dl-inbound-delegated-device';
export const DELEGATION_GEN = '11111111-1111-4111-8111-111111111111';
export const MODEL_ALLOWED = 'opus';
export const MODEL_DENIED = 'sonnet';
export const GUEST_PEER = providerShareGuestPeer(SHARE, MEMBER, GUEST_DEVICE);
export const DELEGATED_PEER = providerShareGuestPeer(DELEGATED_SHARE, DELEGATED_MEMBER, DELEGATED_DEVICE);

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

export function makeProviderView(id: string, models: string[]): ProviderView {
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

interface RelayFrame {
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

export async function startTwoPeerRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const guestRoute = new Map<string, { memberId: string }>();
  const credentials = new Map<string, { deviceId: string; shareId: string; memberId: string }>();
  const identify = (authorization = '') => credentials.get(authorization.replace(/^ProviderShareGuest /, ''))?.deviceId
    ?? /^Bearer synthetic-(.+)$/.exec(authorization)?.[1];
  const wss = new WebSocketServer({
    port: 0, host: '127.0.0.1',
    verifyClient: ({ req }, accept) => { accept(!!identify(req.headers.authorization), 401); },
  });
  const clients: DeviceLinkClient[] = [];

  wss.on('connection', (ws, req) => {
    const id = identify(req.headers.authorization)!;
    sockets.set(id, ws);
    ws.on('close', () => {
      if (sockets.get(id) === ws) sockets.delete(id);
    });
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw)) as RelayFrame;
      if (frame.kind === 'hello') {
        ws.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'dl-inbound-test-user',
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
  const wsUrl = `ws://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  t.after(async () => {
    for (const client of clients) client.stop();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });

  return {
    wsUrl,
    issue(credential: string, guest: { deviceId: string; shareId: string; memberId: string }) {
      credentials.clear();
      credentials.set(credential, guest);
      guestRoute.set(`${guest.deviceId}:${guest.shareId}`, { memberId: guest.memberId });
    },
    withdraw(deviceId: string, code: number) {
      credentials.clear();
      sockets.get(deviceId)?.close(code, 'withdrawn');
    },
    drop(deviceId: string) { sockets.get(deviceId)?.terminate(); },
    spawnClient(deviceId: string, guest?: { shareId: string; memberId: string }) {
      if (guest) guestRoute.set(`${deviceId}:${guest.shareId}`, { memberId: guest.memberId });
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
    },
  };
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
  pausedTurn: PromiseWithResolvers<void> | null;
  releaseTurn: PromiseWithResolvers<void> | null;
  emit(event: AgentEvent): void;
}

export function createFakeMaker() {
  const runs: ActiveRunStub[] = [], texts: string[] = [];
  let pauseNextSend = false;
  return {
    runs, texts,
    pauseNextSend() { pauseNextSend = true; },
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex'] as const,
      startHostedAgentSession: async (kind: string, options: Record<string, unknown>): Promise<AgentSessionHandle> => {
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const deviceHosted = options.deviceHosted as { guest?: boolean; tunnelUrl?: string; tunnelToken?: string } | undefined;
        if (kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && deviceHosted?.tunnelUrl && deviceHosted?.tunnelToken) {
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
        const stub: ActiveRunStub = {
          id: String(options.sessionId),
          kind,
          guest: deviceHosted?.guest,
          model: typeof options.model === 'string' ? options.model : undefined,
          sends: [],
          aborts: 0,
          closeCount: 0,
          closed: false,
          pausedTurn: null,
          releaseTurn: null,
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
          async send(message: UserMessage) {
            stub.sends.push(message);
            stub.emit({ type: 'text', text: `reply:${stub.sends.length}` } as unknown as AgentEvent);
            if (pauseNextSend) {
              pauseNextSend = false;
              stub.pausedTurn = Promise.withResolvers<void>();
              stub.releaseTurn = Promise.withResolvers<void>();
              stub.pausedTurn.resolve();
              await stub.releaseTurn.promise;
              if (stub.aborts > 0 || stub.closed) return;
            }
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
            stub.releaseTurn?.resolve();
          },
          async close() {
            stub.closeCount++;
            stub.closed = true;
            done = true;
            stub.releaseTurn?.resolve();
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
          getSessionId: () => `sdk-${stub.id}`,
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
      },
      async forkSdkSession() {
        throw new Error('forkSdkSession unused');
      },
    },
  };
}

export async function answerPluginMcpHandshake(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload>,
  runId: string,
  expectedRequests = 3,
): Promise<void> {
  let cursor = 0;
  let answered = 0;
  for (let attempt = 0; attempt < 40 && answered < expectedRequests; attempt++) {
    const polled = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 250 }],
    }) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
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
  assert.equal(answered, expectedRequests, `expected ${expectedRequests} plugin HTTP/MCP requests, got ${answered}`);
}

export async function pollUntil(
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

export async function createRealDeviceLinkHarness(
  t: TestContext,
  options: {
    readonly injectGuestInbound?: boolean;
    readonly enableDelegation?: boolean;
  } = {},
) {
  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const relay = await startTwoPeerRelay(t);
  const fakeMaker = createFakeMaker();
  const accessListeners = new Set<() => void>();
  const state = {
    policyRevision: 1,
    guestPluginOffered: true,
    pluginModelTurnedOff: false,
    normalPluginOffered: true,
    delegationFence: 'none' as 'none' | 'clean' | 'pending_cleanup' | 'unreadable',
    delegationProofActive: true,
    delegationSession: null as null | { lease: ReturnType<typeof createHostShareLease>; signal: AbortSignal },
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
    textAdmission: { holdGeneration: () => 0, assertAccepting() {}, assertWritable() {} },
    getOneShot: () => ({ requestExplicitUtilityText: async prompt => { fakeMaker.texts.push(prompt); return { ok: true, text: 'written here' }; } }),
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
      isModelTurnedOff: () => state.pluginModelTurnedOff,
    },
    guestHosting: {
      getMaker: () => fakeMaker.maker as never,
    },
  });
  t.after(() => bridge.close());

  let currentDeviceLink: ReturnType<typeof createHostDeviceLink> | null = null;
  let opened: Awaited<ReturnType<typeof fx.open>> | null = null;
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
            requested: records => { opened?.events.reshare.requested(records); },
            changed: () => { opened?.events.reshare.changed(); },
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
    ...(options.enableDelegation ? {
      createDelegationSession({ active, signal, ownerScope, ownerDeviceId, isCurrent }) {
        const delegationScope: DelegationScope = {
          owner: ownerScope,
          device: ownerDeviceId,
          revision: 1,
          allowLegacy: () => false,
          legacyEndpoint: () => '',
          origin: () => null,
          capture: () => ({ current: () => isCurrent() && !signal.aborted, admit: () => { active.command.owner.capture()(); } }),
          writer: () => ({
            private: { grant: async () => null, revoke: async () => false },
            linked: { grant: async () => null, revoke: async () => false },
          }),
          routes: { proof: () => null, check: async () => null },
          private: {
            proof: input => (state.delegationProofActive && input.shareId === DELEGATED_SHARE ? {
              generation: DELEGATION_GEN,
              expiresAt: Date.now() + 300_000,
              ownerDeviceId: 'origin-owner-dev',
              delegation: { id: 'proof-id-dl-1' },
            } : null),
            wait: () => null,
          },
          linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
          legacy: {
            grant: async () => { throw new Error('unused'); },
            revoke: async () => {},
            check: async () => ({ active: false }),
          },
          cleanup: async () => {},
        };
        const delegation = createHostShareDelegation(() => (isCurrent() ? delegationScope : null));
        const leaseScope = {
          owner: ownerScope,
          device: ownerDeviceId,
          signal,
          control: () => ({ enabled: true, epoch: 1, revoked: () => false }),
          provider: (id: string) => ({ allowed: id === PROVIDER, epoch: 'p-1' }),
          fence: () => state.delegationFence,
          proof: (input: Parameters<typeof delegation.proof>[0], gen?: string, linked?: boolean) =>
            delegation.proof(input, gen, linked),
          check: (input: Parameters<typeof delegation.check>[0], gen: string, opts: { linkedShareAgentNet?: boolean; signal: AbortSignal }) =>
            delegation.check(input, gen, opts),
          running: async () => new Map<string, number>(),
          origin: () => {},
          receive: async () => {},
          suppress: () => {},
          availability: {
            prepare: async () => {},
            accept: async () => {},
            complete: async () => {},
          },
        };
        const lease = createHostShareLease(leaseScope, () => (isCurrent() ? leaseScope : null));
        state.delegationSession = { lease, signal };
        return {
          signal,
          delegation,
          lease,
          port: {
            signal,
            guestAccess: peer => lease.guestAccess(peer),
            taskAccess: (peer, sessionId) => lease.taskAccess(peer, sessionId),
            denial: peer => lease.denial(peer),
            fence: () => state.delegationFence,
            leases: () => lease.leases(),
            invalidate: (peer, sessionId, nonce, guard) => lease.invalidate(peer, sessionId, nonce, guard),
            proof: (input, gen, linked) => delegation.proof(input, gen, linked),
            locallyProven: peer => lease.locallyProven(peer),
          },
        };
      },
    } : {}),
  });
  t.after(async () => {
    await ownerActivation.close().catch(() => undefined);
  });

  const seam = bridge.createSeam(ownerActivation);

  async function spawnDeviceLink() {
    fs.writeFileSync(
      path.join(fx.profile, DEVICE_LINK_SETTINGS_FILE),
      JSON.stringify({ remoteControlEnabled: true }),
    );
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
      ...(options.injectGuestInbound !== false ? { providerShareGuestInbound: seam } : {}),
    } as unknown as HostDeviceLinkPorts;
    const link = createHostDeviceLink(ports);
    currentDeviceLink = link;
    t.after(async () => {
      await link.stop().catch(() => undefined);
    });
    await until(() => link.state().status === 'online', 'createHostDeviceLink online');
    return link;
  }

  async function activateAndBind(opts: { readonly ownerCompose?: boolean } = {}) {
    let deviceLink!: ReturnType<typeof createHostDeviceLink>;
    let prepared: Awaited<ReturnType<typeof fx.open>> | null = null;
    if (opts.ownerCompose !== false) {
      prepared = await fx.open({
        compose: ownerActivation.compose,
        stopLink: async () => {
          await deviceLink?.stop();
          await fx.stopLink();
        },
      });
    }
    opened = prepared;
    deviceLink = await spawnDeviceLink();
    if (!prepared) {
      return { deviceLink, started: null };
    }
    const result = await prepared.start();
    assert.equal(result.reconciled, true, 'unified share activation start must reconcile');
    return { deviceLink, started: { ...prepared, ...result } };
  }

  async function connectGuest(deviceId = GUEST_DEVICE, shareId = SHARE, memberId = MEMBER) {
    const client = relay.spawnClient(deviceId, { shareId, memberId });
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
    const client = relay.spawnClient(NORMAL_DEVICE);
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

  function openPayload(
    sessionId: string,
    opts: { agentKind?: string; model?: string; providerId?: string; virtualWorkspace?: boolean } = {},
  ) {
    return {
      op: 'open' as const,
      runId: randomUUID(),
      agentKind: opts.agentKind ?? 'claude-code',
      payload: {
        json: {
          sessionId,
          ...(opts.virtualWorkspace === false ? {} : { virtualWorkspace: true }),
          workspace: { workingDir: fx.profile, platform: process.platform, shell: 'zsh' },
          options: {
            providerId: opts.providerId ?? PROVIDER,
            model: opts.model ?? MODEL_ALLOWED,
          },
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
    seam,
    spawnDeviceLink,
    activateAndBind,
    connectGuest,
    connectNormal,
    openPayload,
    firePluginAccessChanged() {
      for (const listener of [...accessListeners]) listener();
    },
  };
}
