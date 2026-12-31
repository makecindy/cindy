import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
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
  type ProviderShareOwned,
} from '@cindy/device-link';
import type {
  AgentEvent,
  AgentSessionHandle,
  UserMessage,
} from '@cindy/maker-core';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import {
  createInboundDispatch,
  type InboundDispatchPorts,
} from '../../../desktop/src/main/device-link/dispatch.js';
import {
  decideProviderShareReshare,
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostOwnedShareSnapshot } from '../agent/provider-share-owned.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createShareLifecycleCore } from '../agent/wave4/providerShareLifecycleCore.js';
import type { DelegationScope } from '../agent/wave4/providerShareDelegationCore.js';
import { HOST_DISPATCH_PORTS_WHILE_HELD } from '../device-link.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostShareDelegation } from './provider-share-delegation.js';
import { createHostProviderShareExecution } from './provider-share-execution.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createHostProviderShareOwnerAccess } from './provider-share-owner-access.js';
import {
  createHostProviderShareOwnerInbound,
  HOST_SHARE_DELEGATION_PORT_CLASSES,
  type OwnerInboundShareSession,
  type ShareOwnerInboundDelegationPort,
} from './provider-share-owner-inbound.js';

const OWNER_DEVICE = 'owner-host-dev';
const NORMAL_DEVICE = 'same-account-ctrl';
const SHARE_ID = 'share-main';
const PLUGIN_SHARE_ID = 'share-plugin';
const DELEGATED_SHARE_ID = 'share-delegated';
const MEMBER_A = 'member-alice';
const MEMBER_B = 'member-bob';
const MEMBER_D = 'member-delegated';
const GUEST_DEV_A = 'guest-dev-a';
const GUEST_DEV_B = 'guest-dev-b';
const GUEST_DEV_D = 'guest-dev-d';
const PEER_A = providerShareGuestPeer(SHARE_ID, MEMBER_A, GUEST_DEV_A);
const PEER_B = providerShareGuestPeer(PLUGIN_SHARE_ID, MEMBER_B, GUEST_DEV_B);
const PEER_PLUGIN_A = providerShareGuestPeer(PLUGIN_SHARE_ID, MEMBER_A, GUEST_DEV_A);
const PEER_D = providerShareGuestPeer(DELEGATED_SHARE_ID, MEMBER_D, GUEST_DEV_D);
const PEER_UNKNOWN = providerShareGuestPeer('share-unknown', 'member-x', 'guest-dev-x');
const PROVIDER_BUILTIN = 'openai-shared';
const PROVIDER_NORMAL = 'openai-normal';
const PROVIDER_PLUGIN = 'plugin-engine-shared';
const PROVIDER_PLUGIN_NORMAL = 'plugin-engine-normal';
const JOINED_AT = '2026-12-20T00:00:00Z';
const DELEGATION_GEN = '11111111-1111-4111-8111-111111111111';

function waitUntil(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const step = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(step, 5);
    };
    setImmediate(step);
  });
}

async function expectShareInvokeRejected(
  invokeCall: () => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>,
  label: string,
): Promise<void> {
  try {
    const res = await invokeCall();
    assert.equal(res.ok, false, `${label}: expected invoke failure, got ${JSON.stringify(res)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.match(message, /control link closed by peer|NOT_CONNECTED|ACCESS_REVOKED|Profile held|PRECONDITION_FAILED/, `${label}: unexpected error ${message}`);
  }
}

async function pollUntilContains(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<{ ok: boolean; result?: unknown }>,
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
  return combined;
}

async function answerPluginPrewarm(
  client: DeviceLinkClient,
  target: string,
  runId: string,
): Promise<void> {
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
      const frame = JSON.parse(line) as { t?: string; requestId?: string; request?: { type?: string; path?: string } };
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

interface ActiveRunStub {
  readonly id: string;
  readonly kind: string;
  readonly guest?: boolean;
  readonly providerId?: string;
  readonly model?: string;
  readonly sends: UserMessage[];
  aborts: number;
  closeCount: number;
  closed: boolean;
  emit(event: AgentEvent): void;
}

function createFakeMaker() {
  const runs: ActiveRunStub[] = [];
  let beforeStart: ((kind: string, options: Record<string, unknown>) => Promise<void> | void) | null = null;
  return {
    runs,
    setBeforeStart(fn: ((kind: string, options: Record<string, unknown>) => Promise<void> | void) | null) {
      beforeStart = fn;
    },
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex'] as const,
      startHostedAgentSession: async (kind: string, options: Record<string, unknown>): Promise<AgentSessionHandle> => {
        await beforeStart?.(kind, options);
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const deviceHosted = options.deviceHosted as { guest?: boolean } | undefined;
        const stub: ActiveRunStub = {
          id: String(options.sessionId),
          kind,
          guest: deviceHosted?.guest,
          providerId: typeof options.providerId === 'string' ? options.providerId : undefined,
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
          model: stub.model ?? 'model-a',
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
                    model: stub.model ?? 'model-a',
                    inputTokens: 12 * stub.sends.length,
                    outputTokens: 8 * stub.sends.length,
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
          getUsageSnapshot: () => ({ tokenUsage: 20, contextTokens: 20, contextWindow: 200_000, costUsd: 0.001 }),
          setInteractionResolver() {},
        };
      },
      forkSdkSession: async () => ({ sessionId: 'forked-1', resumed: false }),
    },
  };
}

async function createRealRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const guestRoute = new Map<string, { memberId: string }>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise<void>(resolve => {
    for (const s of wss.clients) s.terminate();
    wss.close(() => resolve());
  }));
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '') ?? '';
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
  t.after(() => {
    for (const c of clients) c.stop();
  });

  function spawnClient(deviceId: string, sharePeer?: { shareId: string; memberId: string; ownerId: string }) {
    if (sharePeer) {
      guestRoute.set(`${deviceId}:${sharePeer.shareId}`, { memberId: sharePeer.memberId });
    }
    const client = new DeviceLinkClient({
      getWsUrl: () => wsUrl,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'test', busy: false, remoteControlEnabled: true }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    });
    clients.push(client);
    client.start();
    return client;
  }

  return { wsUrl, spawnClient };
}

async function createOwnerHarness(context: TestContext) {
  const t = lifoCleanup(context);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-owner-inbound-')));
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'owner-inbound-test', true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const relay = await createRealRelay(t);
  const fakeMaker = createFakeMaker();
  const state = {
    current: true,
    held: false,
    holdGen: 1,
    remoteControlEnabled: true,
    ownerGen: 1,
    writerGen: 1,
    policyRevision: 1,
    sessionActive: true,
    guestPluginOffered: true,
    normalPluginOffered: true,
    budgetDeniedMember: null as string | null,
    delegationFence: 'none' as 'none' | 'clean' | 'pending_cleanup' | 'unreadable',
    delegationProofActive: true,
    usageTransactCalls: 0,
    usageWritesCommitted: 0,
    usageWritesDropped: 0,
    reshareRequested: [] as unknown[],
    reshareChanged: 0,
  };

  const rows: ProviderShareOwned[] = [
    {
      shareId: SHARE_ID,
      providerId: PROVIDER_BUILTIN,
      providerLabel: 'Shared Builtin',
      hostDeviceId: OWNER_DEVICE,
      createdAt: JOINED_AT,
      requests: [],
      members: [
        { memberId: MEMBER_A, displayName: 'Alice', avatarUrl: null, region: 'global', status: 'active', joinedAt: JOINED_AT },
      ],
    },
    {
      shareId: PLUGIN_SHARE_ID,
      providerId: PROVIDER_PLUGIN,
      providerLabel: 'Shared Plugin',
      hostDeviceId: OWNER_DEVICE,
      createdAt: JOINED_AT,
      requests: [],
      members: [
        { memberId: MEMBER_A, displayName: 'Alice', avatarUrl: null, region: 'global', status: 'active', joinedAt: JOINED_AT },
        { memberId: MEMBER_B, displayName: 'Bob', avatarUrl: null, region: 'global', status: 'active', joinedAt: JOINED_AT },
      ],
    },
  ];

  const scopeKey = () => `owner-${state.ownerGen}`;
  const captureOwner = () => {
    const gen = state.ownerGen;
    return () => {
      if (!state.current || gen !== state.ownerGen) throw new Error('owner scope rotated');
    };
  };
  const captureWritable = () => {
    const ownerGen = state.ownerGen;
    const writerGen = state.writerGen;
    if (state.held || !state.current) throw new Error('[PRECONDITION_FAILED] Share write authority held');
    return () => {
      if (state.held || !state.current || ownerGen !== state.ownerGen || writerGen !== state.writerGen) {
        throw new Error('[PRECONDITION_FAILED] Share write authority expired');
      }
    };
  };

  const usageFile = path.join(dir, 'remote-agent', 'provider-share-usage.json');
  const singleUsageStore = createProviderShareUsageStore(usageFile);
  let usageTxChain = Promise.resolve();
  const pendingUsageWrites = new Set<Promise<void>>();
  const usageTransact = (fn: (store: typeof singleUsageStore, check: () => void) => Promise<void>) => {
    state.usageTransactCalls++;
    const check = captureWritable();
    const task = usageTxChain.then(async () => {
      check();
      await fn(singleUsageStore, check);
      state.usageWritesCommitted++;
    }).catch(() => {
      state.usageWritesDropped++;
    }).finally(() => {
      pendingUsageWrites.delete(task);
    });
    usageTxChain = task;
    pendingUsageWrites.add(task);
    return task;
  };
  t.after(drainUsage);

  const models = createRemoteModelAccessStore({
    filePath: () => path.join(dir, 'remote-model-access.json'),
    scopeKey,
  });
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], undefined, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], MEMBER_A, () => {});
  await models.set(PROVIDER_PLUGIN, ['plugin-ok'], MEMBER_A, () => {});
  await models.set(PROVIDER_PLUGIN, ['plugin-other'], MEMBER_B, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});
  await models.set(PROVIDER_PLUGIN_NORMAL, ['plugin-normal-ok'], undefined, () => {});

  const boundaryListeners = new Set<() => void>();
  const lifecycle = createShareLifecycleCore({
    userDataDir: dir,
    connected: () => state.current,
    scope: () => ({ key: `${scopeKey()}:${state.holdGen}`, ownerScope: scopeKey(), deviceId: OWNER_DEVICE }),
    onBoundary: listener => {
      boundaryListeners.add(listener);
      return () => { boundaryListeners.delete(listener); };
    },
    onMembershipChange: () => () => {},
    openSnapshot: hooks => createHostOwnedShareSnapshot({
      lifecycle: hooks,
      memberReady: hooks.events.memberReady,
      selfDeviceId: () => OWNER_DEVICE,
      remoteControlEnabled: () => state.remoteControlEnabled,
      providerRemote: id => id === PROVIDER_BUILTIN || id === PROVIDER_PLUGIN,
      profileHoldGeneration: () => state.holdGen,
      isProfileHeld: () => state.held,
      ownerScopeKey: () => `${scopeKey()}:${state.holdGen}`,
      shareOwnerKey: scopeKey,
      ownerLifetime: () => state.ownerGen,
      isAuthenticated: hooks.current,
      isBoundaryPending: () => false,
      async listOwned() { return structuredClone(rows); },
    }),
    openUsage: () => singleUsageStore,
    effects: {
      activeControllers: () => remoteAgentHost.activeControllers(),
      abortControllers: match => remoteAgentHost.abortControllers(match),
      purgeControllers: async (match, strict, check) => {
        check();
        await remoteAgentHost.purgeControllers(match, strict);
      },
      pruneReshares: (match, check) => inbound.membership.pruneReshares(match, check),
      forgetDirect: async (_target, check) => {
        check();
        return true;
      },
      withWriter: async work => {
        const check = captureWritable();
        return work(check);
      },
      reconcileLinked: async () => {},
    },
  });
  await lifecycle.start();
  t.after(() => lifecycle.stop());

  const ownerAccessScope = {
    lifecycle,
    scopeKey,
    captureOwner,
    policyRevision: () => state.policyRevision,
    remoteControlEnabled: () => state.remoteControlEnabled,
    models,
  };
  const ownerAccess = createHostProviderShareOwnerAccess(() => (state.sessionActive ? ownerAccessScope : null));

  const resharesScope = {
    read: readProviderShareReshares,
    sync: syncProviderShareReshare,
    prune: pruneProviderShareReshares,
    abortRuns: (match: (controller: string) => boolean, key: string) => remoteAgentHost.abortReshare(match, key),
    requested: (records: readonly unknown[]) => { state.reshareRequested.push(...records); },
    changed: () => { state.reshareChanged++; },
    warn: () => {},
  };

  let runtimeKey = 'runtime-key-1';
  const executionScope = {
    access: ownerAccess,
    lifecycle,
    models,
    policyRevision: () => state.policyRevision,
    usage: {
      memberTokenSnapshot: (...args: Parameters<typeof singleUsageStore.memberTokenSnapshot>) =>
        singleUsageStore.memberTokenSnapshot(...args),
      record: (shareId: string, memberId: string, sample: Parameters<typeof singleUsageStore.record>[2]) => {
        void usageTransact(async (store, check) => {
          check();
          store.record(shareId, memberId, sample);
          await store.flush();
        });
      },
    },
    reshares: resharesScope,
    ownerLifetime: () => state.ownerGen,
    captureOwner,
    captureWritable,
    providerAllowed: (id: string) => id === PROVIDER_BUILTIN || id === PROVIDER_PLUGIN,
    readProviders: async () => [
      makeProviderView(PROVIDER_BUILTIN, ['model-allowed', 'model-denied']),
      makeProviderView(PROVIDER_NORMAL, ['model-normal']),
    ],
    modelAvailable: (_id: string, model: string) => model !== 'model-unavailable',
  };
  const execution = createHostProviderShareExecution(() => (state.sessionActive ? executionScope : null));

  const delegationAbort = new AbortController();
  t.after(() => delegationAbort.abort());
  const delegationScope: DelegationScope = {
    owner: scopeKey(),
    device: OWNER_DEVICE,
    revision: 1,
    allowLegacy: () => false,
    legacyEndpoint: () => '',
    origin: () => null,
    capture: () => ({ current: () => state.current, admit: () => { captureOwner()(); } }),
    writer: () => ({
      private: { grant: async () => null, revoke: async () => false },
      linked: { grant: async () => null, revoke: async () => false },
    }),
    routes: { proof: () => null, check: async () => null },
    private: {
      proof: input => (state.delegationProofActive && input.shareId === DELEGATED_SHARE_ID ? {
        generation: DELEGATION_GEN,
        expiresAt: Date.now() + 300_000,
        ownerDeviceId: 'origin-owner-dev',
        delegation: { id: 'proof-id-1' },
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
  const delegationCore = createHostShareDelegation(() => (state.sessionActive ? delegationScope : null));
  const leaseScope = {
    owner: scopeKey(),
    device: OWNER_DEVICE,
    signal: delegationAbort.signal,
    control: () => ({ enabled: state.remoteControlEnabled, epoch: 1, revoked: () => false }),
    provider: (id: string) => ({ allowed: id === PROVIDER_BUILTIN, epoch: 'p-1' }),
    fence: () => state.delegationFence,
    proof: (input: Parameters<typeof delegationCore.proof>[0], gen?: string, linked?: boolean) =>
      delegationCore.proof(input, gen, linked),
    check: (input: Parameters<typeof delegationCore.check>[0], gen: string, opts: { linkedShareAgentNet?: boolean; signal: AbortSignal }) =>
      delegationCore.check(input, gen, opts),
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
  const leaseCore = createHostShareLease(leaseScope, () => (state.sessionActive ? leaseScope : null));

  const delegationPort: ShareOwnerInboundDelegationPort = {
    signal: delegationAbort.signal,
    guestAccess: peer => leaseCore.guestAccess(peer),
    taskAccess: (peer, sessionId) => leaseCore.taskAccess(peer, sessionId),
    denial: peer => leaseCore.denial(peer),
    fence: () => state.delegationFence,
    leases: () => leaseCore.leases(),
    invalidate: (peer, sessionId, nonce, guard) => leaseCore.invalidate(peer, sessionId, nonce, guard),
    proof: (input, gen, linked) => delegationCore.proof(input, gen, linked),
    locallyProven: peer => leaseCore.locallyProven(peer),
  };

  let sessionObj: OwnerInboundShareSession = {
    ownerScope: scopeKey(),
    ownerDeviceId: OWNER_DEVICE,
    runtimeKey: () => (state.held ? null : runtimeKey),
    policyRevision: () => state.policyRevision,
    captureOwner,
    captureWritable,
    access: ownerAccess,
    guest: execution.guest,
    pruneReshares: execution.membership.pruneReshares,
    models,
    assertPluginEngineBudget: (_providerId, memberId) => {
      if (state.budgetDeniedMember === memberId) throw new Error('[REMOTE_AGENT_BUDGET] member budget reached');
    },
    delegation: delegationPort,
  };

  const builtinHosting = createHostBuiltinRemoteHosting({ readInheritedReserve: () => 0, readBoundSubscriptionBelowReserve: async () => undefined, readBoundPluginEngineBelowReserve: async () => undefined, 
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeProviderView(PROVIDER_NORMAL, ['model-normal'])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER_NORMAL,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(dir, 'pi-agent-home'),
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  const inbound = createHostProviderShareOwnerInbound({
    live: () => (state.sessionActive ? sessionObj : null),
    current: () => state.current,
    assertCurrent: () => {
      if (!state.current) throw new Error('[PRECONDITION_FAILED] Host stopped');
    },
    refuseWhileHeld: () => {
      if (state.held) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    businessWriteHold: () => state.held,
    isControllerAuthorized: controller =>
      state.current && state.remoteControlEnabled && controller === NORMAL_DEVICE,
    pluginEngines: {
      getMaker: () => fakeMaker.maker as never,
      supportsHostToolsOnly: id => id === PROVIDER_PLUGIN_NORMAL,
      isOffered: (id, model) =>
        state.normalPluginOffered && id === PROVIDER_PLUGIN_NORMAL
        && (model === undefined || models.allows(id, model)),
    },
    pluginRemoteUse: {
      isOfferedToGuests: id => state.guestPluginOffered && id === PROVIDER_PLUGIN,
      isModelTurnedOff: () => false,
    },
    builtin: builtinHosting,
    guestHosting: { getMaker: () => fakeMaker.maker as never },
  });

  const hostWarnings: Array<{ message: string; meta?: unknown }> = [];
  const observedStartErrors: Array<{ kind: 'builtin' | 'plugin'; error: unknown }> = [];
  const wrappedHostDeps = {
    ...inbound.remoteAgentHostDeps,
    startHosted: async (...args: Parameters<typeof inbound.remoteAgentHostDeps.startHosted>) => {
      try {
        return await inbound.remoteAgentHostDeps.startHosted(...args);
      } catch (error) {
        observedStartErrors.push({ kind: 'builtin', error });
        throw error;
      }
    },
    pluginEngines: inbound.remoteAgentHostDeps.pluginEngines ? {
      ...inbound.remoteAgentHostDeps.pluginEngines,
      start: async (...args: Parameters<NonNullable<typeof inbound.remoteAgentHostDeps.pluginEngines>['start']>) => {
        try {
          return await inbound.remoteAgentHostDeps.pluginEngines!.start(...args);
        } catch (error) {
          observedStartErrors.push({ kind: 'plugin', error });
          throw error;
        }
      },
    } : undefined,
  };
  const remoteAgentHost = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok',
    ...wrappedHostDeps,
    captureOwner: () => state.ownerGen,
    isOwnerCurrent: captured => state.current && captured === state.ownerGen,
    runsRoot: path.join(dir, 'remote-agent'),
    log: {
      info: () => {},
      warn: (message: string, meta?: unknown) => {
        hostWarnings.push({ message, meta });
      },
    },
  });
  t.after(() => remoteAgentHost.dispose());

  const dispatchPorts = {
    ...inbound.dispatchDelegationPorts,
    app: { getVersion: () => 'test' },
    readDeviceLinkSettings: () => ({
      enabled: true,
      remoteControlEnabled: state.current && state.remoteControlEnabled,
      revokedControllers: [],
      autoConnect: false,
      deviceName: OWNER_DEVICE,
    }),
    noteControllerAccessAllowed: () => {},
    noteControllerAccessDenied: () => {},
    syncRemoteControlAccessGeneration: () => {},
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
      captureDataOwnerBroadcastScope: () => ({ ownerId: scopeKey(), generation: state.ownerGen }),
      isDataOwnerBroadcastScopeCurrent: () => state.current,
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
  dispatch.setProviderShareAccess(inbound.providerShareAccess);
  dispatch.setRemoteAgentHandler(inbound.createRemoteAgentHandler(remoteAgentHost));
  t.after(() => {
    dispatch.setRemoteAgentHandler(null);
    dispatch.setProviderShareAccess(null);
  });

  const ownerClient = relay.spawnClient(OWNER_DEVICE);
  await waitUntil(() => ownerClient.getStatus() === 'online', 'owner client online');
  const unbind = dispatch.wireInboundDispatch(ownerClient);
  t.after(() => {
    unbind();
    dispatch.dropAllControllers(ownerClient, 'shutdown', []);
  });

  async function connectGuest(deviceId: string, shareId: string, memberId: string) {
    const client = relay.spawnClient(deviceId, { shareId, memberId, ownerId: OWNER_DEVICE });
    await waitUntil(() => client.getStatus() === 'online', `guest ${deviceId} online`);
    const target = providerShareHostPeer(shareId, OWNER_DEVICE);
    await client.openLink(target, {
      controllerName: deviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000);
    const invoke = (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(target, payload, 3_000);
    return { client, target, invoke };
  }

  async function connectNormal() {
    const client = relay.spawnClient(NORMAL_DEVICE);
    await waitUntil(() => client.getStatus() === 'online', 'normal client online');
    await client.openLink(OWNER_DEVICE, {
      controllerName: NORMAL_DEVICE,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
    }, 3_000);
    return { client, target: OWNER_DEVICE };
  }

  const openPayload = (opts: {
    sessionId: string;
    agentKind: string;
    providerId: string;
    model: string;
  }) => ({
    op: 'open',
    runId: randomUUID(),
    agentKind: opts.agentKind,
    payload: {
      json: {
        sessionId: opts.sessionId,
        virtualWorkspace: true,
        workspace: { workingDir: dir, platform: process.platform, shell: 'zsh' },
        options: {
          providerId: opts.providerId,
          model: opts.model,
          permissionMode: 'ask',
          workingDir: dir,
        },
      },
    },
  });

  async function drainUsage() {
    while (pendingUsageWrites.size) await Promise.all([...pendingUsageWrites]);
  }

  return {
    t,
    dir,
    state,
    rows,
    models,
    lifecycle,
    inbound,
    remoteAgentHost,
    dispatch,
    fakeMaker,
    hostWarnings,
    observedStartErrors,
    singleUsageStore,
    usageFile,
    leaseCore,
    delegationAbort,
    relay,
    connectGuest,
    connectNormal,
    openPayload,
    drainUsage,
    rotateRuntimeKey: (nextKey: string) => {
      runtimeKey = nextKey;
      sessionObj = { ...sessionObj };
    },
    setHeld: async (held: boolean) => {
      state.held = held;
      state.holdGen++;
      for (const listener of boundaryListeners) listener();
      if (!held) await lifecycle.refresh('hold-release');
    },
    dropPluginBudgetPort: () => {
      sessionObj = {
        ...sessionObj,
        assertPluginEngineBudget: undefined as never,
      };
    },
  };
}

test('owner inbound assembly is loaded only by the owner activation and leaves production device-link rejection intact', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-inbound|providerShareOwnerInboundCore|createHostProviderShareOwnerInbound|createProviderShareOwnerInboundCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(
    readers.sort(),
    [
      'agent/wave4/providerShareExecutorGuestCore.ts',
      'agent/wave4/providerShareOwnerInboundCore.ts',
      'agent/wave4/providerShareOwnerInboundJointCore.ts',
      'assembly/provider-share-owner-activation.ts',
      'assembly/provider-share-owner-inbound.ts',
    ].map(f => path.normalize(f)),
  );
  for (const file of readers) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|registerHost|hostIpcEntries|hostIpcDomains|setProviderShareAccess|installProviderShareUsageStore|setProviderShareReshareEvents/,
    );
  }
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  for (const key of Object.keys(HOST_SHARE_DELEGATION_PORT_CLASSES) as Array<keyof typeof HOST_SHARE_DELEGATION_PORT_CLASSES>) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[key], 'unbound');
    assert.equal(HOST_SHARE_DELEGATION_PORT_CLASSES[key], 'read');
  }
  assert.throws(() => createHostProviderShareOwnerInbound({} as never), /requires all core ports/);
});

test('real two-ends guest starts, continues, stops, closes a builtin conversation and records usage through single transact writer', async t => {
  const h = await createOwnerHarness(t);
  const { invoke } = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);

  const caps = await invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(caps.ok, true, JSON.stringify(caps));

  const req = h.openPayload({
    sessionId: 'guest-sess-1',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  const opened = await invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest run started');
  assert.equal(h.fakeMaker.runs[0]!.guest, true);
  assert.equal(h.fakeMaker.runs[0]!.providerId, PROVIDER_BUILTIN);

  const send1 = await invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn 1' }] } }],
  });
  assert.equal(send1.ok, true, JSON.stringify(send1));

  const send2 = await invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn 2' }] } }],
  });
  assert.equal(send2.ok, true, JSON.stringify(send2));
  await waitUntil(() => h.fakeMaker.runs[0]!.sends.length === 2, 'two turns sent');

  const lines = await pollUntilContains(invoke, req.runId, [/reply:1/, /reply:2/]);
  assert.match(lines, /reply:1/);
  assert.match(lines, /reply:2/);
  await waitUntil(() => h.state.usageTransactCalls >= 1, 'usage recorded through transact');

  const aborted = await invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'abort', payload: { json: [] } }],
  });
  assert.equal(aborted.ok, true);
  await waitUntil(() => h.fakeMaker.runs[0]!.aborts === 1, 'guest abort delivered');

  const closed = await invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
  });
  assert.equal(closed.ok, true);

  await h.drainUsage();
  assert.ok(h.state.usageTransactCalls >= 1, 'usage must flow through single B6 usage.transact');
  assert.equal(h.state.usageWritesCommitted, h.state.usageTransactCalls);
  assert.equal(fs.existsSync(h.usageFile), true);
  const tokenTotal = h.singleUsageStore
    .memberTokenSnapshot(new Set([SHARE_ID]), PROVIDER_BUILTIN, MEMBER_A)
    .models.reduce((sum, row) => sum + row.tokens, 0);
  assert.ok(tokenTotal > 0);
});

test('real two-ends plugin engine enforces per-member model access, guest offer, budget, and revalidateModelAccess revocation', async t => {
  const h = await createOwnerHarness(t);
  const guestA = await h.connectGuest(GUEST_DEV_A, PLUGIN_SHARE_ID, MEMBER_A);
  const guestB = await h.connectGuest(GUEST_DEV_B, PLUGIN_SHARE_ID, MEMBER_B);

  const deniedB = await guestB.client.invoke(guestB.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'plugin-sess-b',
      agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
      providerId: PROVIDER_PLUGIN,
      model: 'plugin-ok',
    })],
  });
  assert.equal(deniedB.ok, false);
  assert.match(JSON.stringify(deniedB), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
  assert.equal(h.fakeMaker.runs.length, 0);

  h.state.budgetDeniedMember = MEMBER_A;
  const budgetDenied = await guestA.client.invoke(guestA.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'plugin-sess-budget',
      agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
      providerId: PROVIDER_PLUGIN,
      model: 'plugin-ok',
    })],
  });
  assert.equal(budgetDenied.ok, false);
  assert.match(JSON.stringify(budgetDenied), /REMOTE_AGENT_BUDGET/);
  h.state.budgetDeniedMember = null;

  const openA = h.openPayload({
    sessionId: 'plugin-sess-a',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  const okA = await guestA.client.invoke(guestA.target, { channel: REMOTE_AGENT_CHANNEL, args: [openA] });
  assert.equal(okA.ok, true, JSON.stringify(okA));
  await answerPluginPrewarm(guestA.client, guestA.target, openA.runId);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'plugin engine guest run started');

  await h.models.set(PROVIDER_PLUGIN, ['plugin-other'], MEMBER_A, () => {});
  await h.remoteAgentHost.revalidateModelAccess();
  await waitUntil(() => h.fakeMaker.runs[0]!.closed, 'plugin engine run closed on model revocation');

  const closedLines = await pollUntilContains(
    payload => guestA.client.invoke(guestA.target, payload, 3_000),
    openA.runId,
    [/"reason":"access-revoked"/],
  );
  assert.match(closedLines, /"reason":"access-revoked"/);
});

test('real two-ends revocation immediately terminates running guest with access-revoked, prunes reshares, and rejects re-open', async t => {
  const h = await createOwnerHarness(t);
  const { client, target } = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);

  const req = h.openPayload({
    sessionId: 'guest-revoke-1',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  const opened = await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [req] });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest run before revocation');

  const reshareKey = 'a'.repeat(32);
  await h.inbound.remoteAgentHostDeps.reshare!.sync(
    PEER_A,
    [{ key: reshareKey, name: 'SubGuest' }],
    { id: 'b'.repeat(24), count: 1, index: 0 },
  );
  const [record] = readProviderShareReshares();
  assert.ok(record);
  await decideProviderShareReshare(record.id, 'approve');
  assert.equal(h.inbound.remoteAgentHostDeps.reshare!.allows(PEER_A, reshareKey), true);

  h.rows[0]!.members = [];
  await h.lifecycle.refresh();
  await h.inbound.membership.pruneReshares(row => row.memberId === MEMBER_A, () => {});
  await h.dispatch.revokeProviderShareControllers(controller => controller === PEER_A, true, true);
  await h.inbound.enforceAccessChange(h.remoteAgentHost);
  await waitUntil(() => h.fakeMaker.runs[0]!.closed, 'running guest aborted on revocation');

  assert.equal(readProviderShareReshares().length, 0);
  assert.equal(h.inbound.isControllerAuthorized(PEER_A), false);

  await expectShareInvokeRejected(
    () => client.invoke(target, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [h.openPayload({
        sessionId: 'guest-revoke-2',
        agentKind: 'claude-code',
        providerId: PROVIDER_BUILTIN,
        model: 'model-allowed',
      })],
    }, 3_000),
    're-open after revocation',
  );
  assert.equal(h.fakeMaker.runs.length, 1);
});

test('real two-ends generation rotation (policyRevision & runtimeKey) invalidates in-flight guest and allows fresh run', async t => {
  const h = await createOwnerHarness(t);
  const { client, target } = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);

  const first = h.openPayload({
    sessionId: 'guest-rot-1',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [first] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'first generation run started');

  const capturedExec = h.inbound.remoteAgentHostDeps.captureGuestExecution!(PEER_A);
  assert.equal(capturedExec.current(), true);

  h.state.policyRevision++;
  h.rotateRuntimeKey('runtime-key-2');
  assert.equal(capturedExec.current(), false);
  assert.throws(
    () => capturedExec.recordGuestUsage(PEER_A, {
      kind: 'codex', providerId: PROVIDER_BUILTIN, memberKey: 'local',
      samples: [{ model: 'model-allowed', inputTokens: 99, outputTokens: 1, turns: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
    }),
    /PERMISSION_DENIED/,
  );

  const rotated = await h.inbound.noteGenerationChange(h.remoteAgentHost);
  assert.equal(rotated, true);
  await waitUntil(() => h.fakeMaker.runs[0]!.closed, 'old generation run closed');

  const oldLines = await pollUntilContains(
    payload => client.invoke(target, payload, 3_000),
    first.runId,
    [/"reason":"access-revoked"/],
  );
  assert.match(oldLines, /"reason":"access-revoked"/);

  const second = h.openPayload({
    sessionId: 'guest-rot-2',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [second] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'new generation run started');
  assert.equal((await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: second.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
});

test('real two-ends profile hold blocks new guest runs with zero disk writes and recovers cleanly after release', async t => {
  const h = await createOwnerHarness(t);
  const firstLink = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);

  await h.setHeld(true);
  await expectShareInvokeRejected(
    () => firstLink.client.invoke(firstLink.target, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [h.openPayload({
        sessionId: 'guest-hold-1',
        agentKind: 'claude-code',
        providerId: PROVIDER_BUILTIN,
        model: 'model-allowed',
      })],
    }, 3_000),
    'wire open during hold',
  );
  await assert.rejects(
    () => h.inbound.createRemoteAgentHandler(h.remoteAgentHost).handle(PEER_A, h.openPayload({
      sessionId: 'guest-hold-direct',
      agentKind: 'claude-code',
      providerId: PROVIDER_BUILTIN,
      model: 'model-allowed',
    }) as never),
    /Profile held|PRECONDITION_FAILED/,
  );
  assert.equal(h.fakeMaker.runs.length, 0);
  assert.equal(h.inbound.remoteAgentHostDeps.pluginEngines!.isOffered(PROVIDER_PLUGIN, PEER_PLUGIN_A, 'plugin-ok'), false);
  assert.equal(await h.inbound.remoteAgentHostDeps.bindGuestProviderRoute!({
    controller: PEER_A, kind: 'codex', providerId: PROVIDER_BUILTIN, sessionId: 's', hostSessionId: 'hs', isCurrent: () => true,
  }), null);
  assert.equal(h.state.usageTransactCalls, 0);

  firstLink.client.stop();
  await h.setHeld(false);
  assert.equal(h.inbound.providerShareAccess.denial?.(PEER_A), null);
  const recovered = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);
  const req = h.openPayload({
    sessionId: 'guest-hold-2',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await recovered.client.invoke(recovered.target, { channel: REMOTE_AGENT_CHANNEL, args: [req] }, 3_000)).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest run after hold release');
  assert.equal((await recovered.client.invoke(recovered.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'after hold' }] } }],
  }, 3_000)).ok, true);
  await waitUntil(() => h.fakeMaker.runs[0]!.sends.length === 1, 'guest turn sent after hold release');
  await waitUntil(() => h.state.usageTransactCalls >= 1, 'usage recorded after hold release');
  assert.equal((await recovered.client.invoke(recovered.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
  await h.drainUsage();
  assert.ok(h.state.usageWritesCommitted >= 1);
});

test('unauthorized share peers (unknown member, disallowed model, remote control off, live null) are all rejected', async t => {
  const h = await createOwnerHarness(t);

  assert.equal(h.inbound.isControllerAuthorized(PEER_UNKNOWN), false);
  const unknownClient = h.relay.spawnClient('guest-dev-x', { shareId: 'share-unknown', memberId: 'member-x', ownerId: OWNER_DEVICE });
  await waitUntil(() => unknownClient.getStatus() === 'online', 'unknown guest online');
  await assert.rejects(
    unknownClient.openLink(providerShareHostPeer('share-unknown', OWNER_DEVICE), {
      controllerName: 'guest-dev-x',
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000),
  );

  const link1 = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);
  const badModel = await link1.client.invoke(link1.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'guest-bad-model',
      agentKind: 'claude-code',
      providerId: PROVIDER_BUILTIN,
      model: 'model-denied',
    })],
  }, 3_000);
  assert.equal(badModel.ok, false);
  assert.match(JSON.stringify(badModel), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);

  h.state.remoteControlEnabled = false;
  assert.equal(h.inbound.isControllerAuthorized(PEER_A), false);
  await expectShareInvokeRejected(
    () => link1.client.invoke(link1.target, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [h.openPayload({
        sessionId: 'guest-rc-off',
        agentKind: 'claude-code',
        providerId: PROVIDER_BUILTIN,
        model: 'model-allowed',
      })],
    }, 3_000),
    'remote control disabled',
  );
  h.state.remoteControlEnabled = true;

  const link2 = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);
  h.state.sessionActive = false;
  assert.equal(h.inbound.isControllerAuthorized(PEER_A), false);
  await expectShareInvokeRejected(
    () => link2.client.invoke(link2.target, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [h.openPayload({
        sessionId: 'guest-no-live',
        agentKind: 'claude-code',
        providerId: PROVIDER_BUILTIN,
        model: 'model-allowed',
      })],
    }, 3_000),
    'live session null',
  );
  assert.equal(h.fakeMaker.runs.length, 0);
});

test('real two-ends R4 four delegation ports work with real lease + delegation cores and stay safe under hold', async t => {
  const h = await createOwnerHarness(t);
  const guard = { current: () => {}, check: () => {}, signal: h.delegationAbort.signal };
  const replaced = await h.leaseCore.delegation.delegate('origin-owner-dev', {
    op: 'delegate',
    action: 'grant',
    shareId: DELEGATED_SHARE_ID,
    memberId: MEMBER_D,
    guestDeviceId: GUEST_DEV_D,
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
    sessionId: 'delegated-sess-1',
    generation: DELEGATION_GEN,
    cleanupEpoch: 1,
  }, guard);
  assert.equal(replaced, false);

  const ports = h.inbound.dispatchDelegationPorts;
  assert.deepEqual(ports.delegatedProviderShareGuestAccess(PEER_D), {
    shareId: DELEGATED_SHARE_ID,
    memberId: MEMBER_D,
    providerId: PROVIDER_BUILTIN,
  });
  assert.equal(ports.locallyProvenProviderShareDelegation(PEER_D), true);
  assert.equal(h.inbound.isControllerAuthorized(PEER_D), true);
  assert.equal(h.inbound.providerShareAccess.catalogGuestAccess!(PEER_D), null);

  const { client, target } = await h.connectGuest(GUEST_DEV_D, DELEGATED_SHARE_ID, MEMBER_D);
  const caps = await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(caps.ok, true, JSON.stringify(caps));

  const catalogBlocked = await client.invoke(target, { channel: 'maker:provider:list', args: [] });
  assert.equal(catalogBlocked.ok, false);
  assert.match(JSON.stringify(catalogBlocked), /ACCESS_REVOKED/);

  const leases = ports.delegatedProviderShareLeases();
  assert.equal(leases.length, 1);
  assert.equal(leases[0]!.peer, PEER_D);
  assert.equal(leases[0]!.sessionId, 'delegated-sess-1');
  assert.equal(leases[0]!.lease.generation, DELEGATION_GEN);
  assert.equal(leases[0]!.lease.model, 'model-allowed');
  assert.ok(leases[0]!.lease.wallUntil > Date.now());
  assert.ok(leases[0]!.lease.monoUntil > 0);
  assert.equal('proofId' in leases[0]!.lease, false);
  assert.equal('token' in leases[0]!.lease, false);

  await h.setHeld(true);
  assert.equal(ports.delegatedProviderShareGuestAccess(PEER_D), null);
  assert.equal(ports.locallyProvenProviderShareDelegation(PEER_D), false);
  const heldLeases = ports.delegatedProviderShareLeases();
  assert.equal(heldLeases.length, 1);
  assert.equal(heldLeases[0]!.peer, PEER_D);
  assert.equal(heldLeases[0]!.lease.nonce, leases[0]!.lease.nonce);
  ports.invalidateProviderShareDelegation(PEER_D, 'delegated-sess-1', heldLeases[0]!.lease.nonce);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  await h.setHeld(false);
  assert.equal(ports.delegatedProviderShareGuestAccess(PEER_D), null);
  assert.equal(ports.locallyProvenProviderShareDelegation(PEER_D), false);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);

  await expectShareInvokeRejected(
    () => client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] }, 3_000),
    'after delegation invalidation',
  );
});

test('real two-ends normal non-share peer keeps full fidelity during share revocation, generation rotation, and live=null', async t => {
  const h = await createOwnerHarness(t);
  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);
  const normal = await h.connectNormal();

  const normalOpen = h.openPayload({
    sessionId: 'normal-sess-1',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  const guestOpen = h.openPayload({
    sessionId: 'guest-coexist-1',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalOpen] }, 3_000)).ok, true);
  assert.equal((await guest.client.invoke(guest.target, { channel: REMOTE_AGENT_CHANNEL, args: [guestOpen] }, 3_000)).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'both normal and guest runs started');

  const normalRun = h.fakeMaker.runs.find(r => r.providerId === PROVIDER_NORMAL)!;
  const guestRun = h.fakeMaker.runs.find(r => r.providerId === PROVIDER_BUILTIN)!;
  assert.equal(normalRun.guest, undefined);
  assert.equal(guestRun.guest, true);

  assert.equal(h.inbound.providerShareAccess.remoteModels!('unrestricted-provider'), null);
  assert.deepEqual(h.inbound.providerShareAccess.remoteModels!(PROVIDER_NORMAL), ['model-normal']);

  h.rows[0]!.members = [];
  await h.lifecycle.refresh();
  h.state.policyRevision++;
  h.rotateRuntimeKey('runtime-key-3');
  h.state.sessionActive = false;
  assert.equal(h.inbound.providerShareAccess.remoteModels!('unrestricted-provider'), null);
  await h.inbound.noteGenerationChange(h.remoteAgentHost, true);
  await h.inbound.enforceAccessChange(h.remoteAgentHost);

  await waitUntil(() => guestRun.closed, 'guest run terminated');
  assert.equal(normalRun.closed, false);

  const normalSend = await normal.client.invoke(normal.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: normalOpen.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'still alive' }] } }],
  }, 3_000);
  assert.equal(normalSend.ok, true, JSON.stringify(normalSend));
  await waitUntil(() => normalRun.sends.length === 1, 'normal run continued after share teardown');

  const normalPlugin = h.openPayload({
    sessionId: 'normal-plugin-1',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN_NORMAL,
    model: 'plugin-normal-ok',
  });
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalPlugin] }, 3_000)).ok, true);
  await answerPluginPrewarm(normal.client, normal.target, normalPlugin.runId);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'normal plugin engine started while share live is null');
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalOpen.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalPlugin.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
});

test('real two-ends missing assertPluginEngineBudget denies guest plugin engine while guest builtin and normal peers continue working', async t => {
  const h = await createOwnerHarness(t);
  h.dropPluginBudgetPort();
  const guestPlugin = await h.connectGuest(GUEST_DEV_A, PLUGIN_SHARE_ID, MEMBER_A);
  const guestBuiltin = await h.connectGuest('guest-dev-builtin', SHARE_ID, MEMBER_A);
  const normal = await h.connectNormal();

  const deniedPlugin = await guestPlugin.client.invoke(guestPlugin.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'guest-plugin-no-budget',
      agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
      providerId: PROVIDER_PLUGIN,
      model: 'plugin-ok',
    })],
  }, 3_000);
  assert.equal(deniedPlugin.ok, false);
  assert.match(JSON.stringify(deniedPlugin), /REMOTE_AGENT_UNSUPPORTED|REMOTE_AGENT_PROVIDER_NOT_ALLOWED|REMOTE_AGENT_BUDGET/);
  assert.equal(h.fakeMaker.runs.length, 0);

  const guestBuiltinReq = h.openPayload({
    sessionId: 'guest-builtin-no-plugin-budget',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guestBuiltin.client.invoke(guestBuiltin.target, { channel: REMOTE_AGENT_CHANNEL, args: [guestBuiltinReq] }, 3_000)).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest builtin started despite missing plugin budget port');
  assert.equal((await guestBuiltin.client.invoke(guestBuiltin.target, {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: guestBuiltinReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'builtin ok' }] } }],
  }, 3_000)).ok, true);
  await waitUntil(() => h.state.usageTransactCalls >= 1, 'guest builtin usage recorded');

  const normalPluginReq = h.openPayload({
    sessionId: 'normal-plugin-no-guest-budget',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN_NORMAL,
    model: 'plugin-normal-ok',
  });
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalPluginReq] }, 3_000)).ok, true);
  await answerPluginPrewarm(normal.client, normal.target, normalPluginReq.runId);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'normal plugin engine started despite missing guest plugin budget port');

  const normalBuiltinReq = h.openPayload({
    sessionId: 'normal-builtin-no-guest-budget',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalBuiltinReq] }, 3_000)).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'normal builtin started despite missing guest plugin budget port');

  assert.equal((await guestBuiltin.client.invoke(guestBuiltin.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: guestBuiltinReq.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalPluginReq.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalBuiltinReq.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
  await h.drainUsage();
  assert.ok(h.state.usageWritesCommitted >= 1);
});

async function waitForRunHostOutcomeDuring(
  host: ReturnType<typeof createRemoteAgentHost>,
  controller: string,
  runId: string,
  trigger: () => void,
  timeoutMs = 5_000,
): Promise<Array<{ t?: string; reason?: string; error?: { code?: string; message?: string } }>> {
  const initial = await host.handle(controller, {
    op: 'poll',
    runs: [{ runId, cursor: 0 }],
    waitMs: 0,
  }) as { runs?: Array<{ cursor: number; data?: string }> };
  const cursor = initial.runs?.[0]?.cursor ?? 0;
  const pollPromise = host.handle(controller, {
    op: 'poll',
    runs: [{ runId, cursor }],
    waitMs: timeoutMs,
  }) as Promise<{ runs?: Array<{ cursor: number; data?: string }> }>;
  await new Promise<void>(resolve => setImmediate(resolve));
  trigger();
  const res = await pollPromise;
  const text = res.runs?.[0]?.data ? Buffer.from(res.runs[0].data, 'base64').toString('utf8') : '';
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { t?: string; reason?: string; error?: { code?: string; message?: string } });
}

test('real two-ends runHost closes handle once and preserves error code when guest is revoked during startup without session rotation', async t => {
  const h = await createOwnerHarness(t);
  const guestBuiltin = await h.connectGuest(GUEST_DEV_A, SHARE_ID, MEMBER_A);
  const guestPlugin = await h.connectGuest('guest-dev-plugin-revoke', PLUGIN_SHARE_ID, MEMBER_A);
  const normal = await h.connectNormal();
  const builtinPeer = providerShareGuestPeer(SHARE_ID, MEMBER_A, GUEST_DEV_A);
  const pluginPeer = providerShareGuestPeer(PLUGIN_SHARE_ID, MEMBER_A, 'guest-dev-plugin-revoke');

  let builtinEntered!: () => void;
  const builtinEnteredPromise = new Promise<void>(resolve => { builtinEntered = resolve; });
  let releaseBuiltin!: () => void;
  const builtinGate = new Promise<void>(resolve => { releaseBuiltin = resolve; });
  h.t.after(() => releaseBuiltin());
  h.fakeMaker.setBeforeStart(async (kind) => {
    if (kind === 'claude-code') {
      builtinEntered();
      await builtinGate;
    }
  });
  const builtinReq = h.openPayload({
    sessionId: 'guest-builtin-revoked-in-flight',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guestBuiltin.client.invoke(guestBuiltin.target, { channel: REMOTE_AGENT_CHANNEL, args: [builtinReq] }, 3_000)).ok, true);
  await builtinEnteredPromise;
  let builtinRefresh!: Promise<void>;
  const builtinFrames = await waitForRunHostOutcomeDuring(h.remoteAgentHost, builtinPeer, builtinReq.runId, () => {
    h.rows[0] = { ...h.rows[0], members: [] };
    builtinRefresh = h.lifecycle.refresh('revoke-member-a-during-builtin-start');
    void waitUntil(() => h.inbound.providerShareAccess.guestAccess(builtinPeer) === null, 'builtin guest revoked').then(
      () => releaseBuiltin(),
      () => releaseBuiltin(),
    );
  });
  await builtinRefresh;
  assert.equal(builtinFrames.some(frame => frame.t === 'started'), false);
  assert.ok(builtinFrames.some(frame => frame.t === 'closed' && frame.reason === 'access-revoked'));
  await waitUntil(() => h.fakeMaker.runs.length === 1 && h.fakeMaker.runs[0].closeCount === 1, 'builtin handle closed once');
  await waitUntil(() => h.observedStartErrors.length === 1, 'builtin start error observed');
  assert.equal(h.observedStartErrors[0].kind, 'builtin');
  assert.match(String(h.observedStartErrors[0].error), /REMOTE_AGENT_EXPIRED|REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
  assert.doesNotMatch(String(h.observedStartErrors[0].error), /REMOTE_AGENT_UNAVAILABLE/);
  assert.equal(h.fakeMaker.runs[0].closeCount, 1);
  assert.equal(h.remoteAgentHost.activeControllers().includes(builtinPeer), false);

  let pluginEntered!: () => void;
  const pluginEnteredPromise = new Promise<void>(resolve => { pluginEntered = resolve; });
  let releasePlugin!: () => void;
  const pluginGate = new Promise<void>(resolve => { releasePlugin = resolve; });
  h.t.after(() => releasePlugin());
  h.fakeMaker.setBeforeStart(async (kind) => {
    if (kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND) {
      pluginEntered();
      await pluginGate;
    }
  });
  const pluginReq = h.openPayload({
    sessionId: 'guest-plugin-revoked-in-flight',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guestPlugin.client.invoke(guestPlugin.target, { channel: REMOTE_AGENT_CHANNEL, args: [pluginReq] }, 3_000)).ok, true);
  await answerPluginPrewarm(guestPlugin.client, guestPlugin.target, pluginReq.runId);
  await pluginEnteredPromise;
  let pluginRefresh!: Promise<void>;
  const pluginFrames = await waitForRunHostOutcomeDuring(h.remoteAgentHost, pluginPeer, pluginReq.runId, () => {
    h.rows[1] = {
      ...h.rows[1],
      members: h.rows[1].members.filter(m => m.memberId !== MEMBER_A),
    };
    pluginRefresh = h.lifecycle.refresh('revoke-member-a-during-plugin-start');
    void waitUntil(() => h.inbound.providerShareAccess.guestAccess(pluginPeer) === null, 'plugin guest revoked').then(
      () => releasePlugin(),
      () => releasePlugin(),
    );
  });
  await pluginRefresh;
  assert.equal(pluginFrames.some(frame => frame.t === 'started'), false);
  assert.ok(pluginFrames.some(frame => frame.t === 'closed' && frame.reason === 'access-revoked'));
  await waitUntil(() => h.fakeMaker.runs.length === 2 && h.fakeMaker.runs[1].closeCount === 1, 'plugin handle closed once');
  await waitUntil(() => h.observedStartErrors.length === 2, 'plugin start error observed');
  assert.equal(h.observedStartErrors[1].kind, 'plugin');
  assert.match(String(h.observedStartErrors[1].error), /REMOTE_AGENT_EXPIRED|REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
  assert.doesNotMatch(String(h.observedStartErrors[1].error), /REMOTE_AGENT_UNAVAILABLE/);
  assert.equal(h.fakeMaker.runs[1].closeCount, 1);
  assert.equal(h.remoteAgentHost.activeControllers().includes(pluginPeer), false);

  h.fakeMaker.setBeforeStart(null);
  const normalReq = h.openPayload({
    sessionId: 'normal-still-works-after-guest-revoke',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalReq] }, 3_000)).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'normal peer unaffected');
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalReq.runId, mode: 'close', reason: 'navigation' }] }, 3_000)).ok, true);
  assert.equal(h.fakeMaker.runs[0].closeCount, 1);
  assert.equal(h.fakeMaker.runs[1].closeCount, 1);
  assert.equal(h.hostWarnings.some(w => /close failed/i.test(w.message)), false);
});
