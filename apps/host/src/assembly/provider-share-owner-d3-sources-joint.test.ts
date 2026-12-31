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
  providerShareHostPeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey,
  getDataOwnerLifetime,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import type { ProviderShareAvailabilityTimers } from '../agent/wave4/providerShareAvailabilitySyncCore.js';
import type { ExecutorEpoch, ExecutorProofInputs } from '../agent/wave4/providerShareExecutorProofCore.js';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.js';
import {
  shareActivationFixture,
  SWITCHED_ON,
} from '../test-support/provider-share-activation-fixture.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER, SHARE, shareEndpoint } from '../test-support/provider-share-world.js';
import type { HostShareService, HostShareServiceSlots } from './provider-share-activation.js';
import { createHostProviderShareDeviceLinkInboundBridge } from './provider-share-device-link-inbound.js';
import { createHostShareExecutorProof } from './provider-share-executor-proof.js';
import type { HostShareGuestJournalSources, HostShareGuestRuntimeSources } from './provider-share-guest-runtime.js';
import {
  createHostShareAdmission,
  createHostShareAvailability,
  createHostShareVaultSources,
  type HostShareAvailabilityDeps,
} from './provider-share-host-sources.js';
import type { HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerActivation } from './provider-share-owner-activation.js';
import { createHostProviderShareOwnerDeviceLinkAdapter } from './provider-share-owner-device-link.js';
import { createHostProviderShareStartup } from './provider-share-startup.js';

const MODEL_ALLOWED = 'opus';
const MODEL_DENIED = 'sonnet';

const shareAdmission = (f: Pick<Awaited<ReturnType<typeof shareActivationFixture>>, 'profile' | 'state' | 'sources'>) => createHostShareAdmission({
  profile: f.profile,
  sessionControl: f.sources.directory.services.sessionControlAdmission,
  held: () => f.state.held,
  holdGeneration: () => f.state.hold,
});

function makeStubRunHost(): RemoteAgentHost {
  return {
    purgeControllers: async () => {},
    abortControllers: async () => {},
  } as unknown as RemoteAgentHost;
}

async function turn() {
  for (let i = 0; i < 16; i++) {
    await new Promise<void>(resolve => { setImmediate(resolve); });
  }
}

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
  closed: boolean;
  closeCalls: number;
}

function createFakeMaker() {
  const runs: FakeRun[] = [];
  let nextCloseGate: (() => Promise<void>) | null = null;
  const maker = {
    listAvailableAgents: () => ['claude-code', 'codex'] as const,
    startHostedAgentSession: async (kind: string, options: Record<string, unknown>) => {
      const queue: AgentEvent[] = [];
      let done = false;
      let wake: (() => void) | null = null;
      const run: FakeRun = { id: `run-${runs.length + 1}`, closed: false, closeCalls: 0 };
      runs.push(run);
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
            userId: 'd3-joint-test-user',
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
    for (const ws of wss.clients) {
      try { ws.terminate(); } catch { }
    }
    for (const ws of sockets.values()) {
      try { ws.terminate(); } catch { }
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

function makeAvailabilityHarness(
  fx: Awaited<ReturnType<typeof shareActivationFixture>>,
) {
  const registry = ownerScopedUserDataPath('provider-share-availability.json');
  const calls: Array<{ share: string; action: string; body: unknown }> = [];
  const jobs = new Set<() => void>();
  let revision = 0;
  const domain = fx.ownerSources().domain;
  const serverApi = (async (route: string, init: unknown) => {
    const options = init as { body?: unknown; beforeDispatch?(): void };
    options.beforeDispatch?.();
    const match = /^\/api\/device-link\/provider-shares\/availability\/([^/]+)\/([^/]+)$/.exec(route);
    if (!match) return domain.serverApi(route, options as never);
    const [, share, action] = match;
    calls.push({ share: share!, action: action!, body: options.body });
    if (action === 'publish') revision++;
    return { revision, executors: [] };
  }) as HostShareAvailabilityDeps['domain']['serverApi'];
  const spare = { kind: 'device', agentDeviceId: 'spare-desk', providerId: PROVIDER, limit: 2 } as const;
  const timers: ProviderShareAvailabilityTimers = {
    setInterval(work) { jobs.add(work); return work; },
    clearInterval(work) { jobs.delete(work as () => void); },
    setTimeout(work) { jobs.add(work); return work; },
    clearTimeout(work) { jobs.delete(work as () => void); },
  };
  const availability = createHostShareAvailability({
    domain: { ...domain, serverApi },
    timers,
    policy: createAvailabilityPolicy(async () => {}),
    captureWrite: shareAdmission(fx).captureWrite,
    readGroup: () => ({ strategy: 'balanced', autoSwitch: true, members: [spare] }) as never,
    settings: () => ({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [] }),
    resolveMembers: async () => [{
      member: spare,
      label: 'Spare',
      state: 'ok',
      view: {
        id: PROVIDER,
        source: 'builtin',
        connected: true,
        models: { 'claude-code': [{ id: MODEL_ALLOWED, name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
      },
    }] as never,
    allowsDelegatedExecution: () => true,
  });
  return {
    availability,
    serverApi,
    calls,
    jobs,
    registered: () => (fs.existsSync(registry) ? (JSON.parse(fs.readFileSync(registry, 'utf8')) as { shares: Record<string, string> }).shares : {}),
  };
}

function makeOwnerActivationSources(
  fx: Awaited<ReturnType<typeof shareActivationFixture>>,
  models: ReturnType<typeof createRemoteModelAccessStore>,
  state: { policyRevision: number; warnings: string[] },
  getDeviceLink: () => ReturnType<typeof createHostDeviceLink> | null,
) {
  return {
    ownerScope: () => fx.lifecycle.lists.shareOwnerKey(),
    ownerDeviceId: () => fx.lifecycle.owned.selfDeviceId(),
    models,
    policyRevision: () => state.policyRevision,
    modelAvailable: (_providerId: string, model: string) => model === MODEL_ALLOWED || model === MODEL_DENIED,
    buildAccessInput({ active, lifecycle, ownerScope }: {
      readonly active: { readonly command: { readonly owner: { capture(): () => void } } };
      readonly lifecycle: Parameters<HostShareGuestRuntimeSources['access']>[0];
      readonly ownerScope: string;
    }): HostShareOwnerAccessScope {
      return {
        lifecycle,
        scopeKey: () => ownerScope,
        policyRevision: () => state.policyRevision,
        captureOwner: active.command.owner.capture,
        remoteControlEnabled: () => true,
        models,
      };
    },
    buildExecutionInput({ active }: {
      readonly active: { readonly command: { readonly owner: { capture(): () => void } } };
    }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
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
          abortRuns: (match, key) => getDeviceLink()?.abortProviderShareReshare(match, key) ?? Promise.resolve(),
          requested: () => {},
          changed: () => {},
          warn: () => {},
        },
      };
    },
    buildJournalInput({ active }: {
      readonly active: { readonly command: { readonly owner: { capture(): () => void } } };
    }): HostShareGuestJournalSources {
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
    warn: (message: string) => { state.warnings.push(message); },
  };
}

test('item 1: ownerActivation.compose calls availability.begin(service) exactly once on start and once on handover, never twice', async t => {
  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const avail = makeAvailabilityHarness(fx);
  const models = createRemoteModelAccessStore({
    filePath: () => path.join(fx.profile, `${activeOwnerScopeKey()}-remote-models.json`),
    scopeKey: () => activeOwnerScopeKey(),
  });
  const state = { policyRevision: 1, warnings: [] as string[] };
  const fakeMaker = createFakeMaker();
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: id => id === PROVIDER, isModelTurnedOff: () => false },
    guestHosting: { getMaker: () => fakeMaker.maker as never },
  });
  t.after(() => bridge.close());

  const beginCalls: Array<{ service: HostShareService; runningAfter: boolean; startedReturn: boolean }> = [];
  const proofSlot: NonNullable<HostShareServiceSlots['proof']> = () => ({
    evidence: { executorProof: () => 'legacy' },
    prepare: () => null,
  }) as never;

  const ownerActivation = createHostProviderShareOwnerActivation({
    inbound: bridge.inboundDeps,
    sources: makeOwnerActivationSources(fx, models, state, () => null),
    slots: { availability: avail.availability.slot, proof: proofSlot },
    onServiceStarted(service: HostShareService) {
      const startedReturn = avail.availability.begin(service);
      const live = service.current();
      beginCalls.push({
        service,
        runningAfter: live?.command.availability?.running() === true,
        startedReturn,
      });
    },
  });
  ownerActivation.attachRunHost(makeStubRunHost());
  t.after(async () => {
    ownerActivation.attachRunHost(null);
    await ownerActivation.close().catch(() => undefined);
  });

  let relayOnlineOverride: boolean | null = null;
  const baseDomain = fx.ownerSources().domain;
  const prepared = await fx.open({
    domain: {
      ...baseDomain,
      serverApi: avail.serverApi,
      relay: {
        online: () => (relayOnlineOverride !== null ? relayOnlineOverride : baseDomain.relay.online()),
        onChanged: listener => baseDomain.relay.onChanged(listener),
      },
    },
    compose: ownerActivation.compose,
  });
  assert.equal(beginCalls.length, 0, 'compose alone must not call begin(service) before start');

  const started = await prepared.start();
  assert.equal(started.reconciled, true);
  assert.equal(beginCalls.length, 1, 'start must call begin(service) exactly once');
  assert.equal(beginCalls[0]!.startedReturn, true);
  assert.equal(beginCalls[0]!.runningAfter, true);
  assert.equal(avail.jobs.size, 1);

  const firstActive = prepared.shares.current()!;
  await firstActive.refresh();
  await until(() => avail.calls.some(call => call.action === 'publish'), 'availability published after start');
  await firstActive.command.availability!.idle();
  assert.deepEqual(avail.registered(), { [SHARE]: PROVIDER });

  const handedOver = await ownerActivation.handover({ confirmRetired: () => true });
  assert.equal(handedOver, true);
  assert.equal(beginCalls.length, 2, 'handover must call begin(service) exactly once more for the replacement session');
  assert.equal(beginCalls[1]!.startedReturn, true);
  assert.equal(beginCalls[1]!.runningAfter, true);
  assert.equal(firstActive.command.availability!.running(), false, 'retired availability sync must stop on handover');

  const secondActive = prepared.shares.current()!;
  assert.notEqual(secondActive, firstActive);
  assert.equal(secondActive.command.availability!.running(), true, 'post-handover availability sync must be running');
  assert.equal(avail.jobs.size, 1, 'handover must leave a single availability timer, never duplicate timers');

  relayOnlineOverride = false;
  const offlineHandover = await ownerActivation.handover({ confirmRetired: () => true });
  assert.equal(offlineHandover, false, 'handover while relay is offline returns reconciled=false');
  assert.equal(beginCalls.length, 3, 'confirmed handover with reconciled=false must still call begin(service) once for the replacement session');
  assert.equal(beginCalls[2]!.startedReturn, true);
  assert.equal(beginCalls[2]!.runningAfter, true);
  assert.equal(secondActive.command.availability!.running(), false);

  const thirdActive = prepared.shares.current()!;
  assert.notEqual(thirdActive, secondActive);
  assert.equal(thirdActive.command.availability!.running(), true);
  assert.equal(avail.jobs.size, 1);

  relayOnlineOverride = null;
  await thirdActive.refresh();
  await thirdActive.command.availability!.idle();
  assert.equal(beginCalls.length, 3, 'refreshing after offline handover must not invoke begin(service) a second time');
  assert.deepEqual(avail.registered(), { [SHARE]: PROVIDER });

  const rejectedHandover = await ownerActivation.handover({ confirmRetired: () => false });
  assert.equal(rejectedHandover, false);
  assert.equal(beginCalls.length, 3, 'aborted handover must not invoke begin(service)');
});

test('item 2: unwired proof publishes nothing without error; wired owner-session proof + invalidateExecutor publishes and immediately invalidates old proof on revocation or rotation', async t => {
  const fxUnwired = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const availUnwired = makeAvailabilityHarness(fxUnwired);
  const modelsUnwired = createRemoteModelAccessStore({
    filePath: () => path.join(fxUnwired.profile, `${activeOwnerScopeKey()}-remote-models.json`),
    scopeKey: () => activeOwnerScopeKey(),
  });
  const stateUnwired = { policyRevision: 1, warnings: [] as string[] };
  const bridgeUnwired = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: id => id === PROVIDER, isModelTurnedOff: () => false },
  });
  t.after(() => bridgeUnwired.close());

  const ownerUnwired = createHostProviderShareOwnerActivation({
    inbound: bridgeUnwired.inboundDeps,
    sources: makeOwnerActivationSources(fxUnwired, modelsUnwired, stateUnwired, () => null),
    slots: { availability: availUnwired.availability.slot },
    onServiceStarted(service: HostShareService) {
      availUnwired.availability.begin(service);
    },
  });
  ownerUnwired.attachRunHost(makeStubRunHost());
  t.after(async () => {
    ownerUnwired.attachRunHost(null);
    await ownerUnwired.close().catch(() => undefined);
  });

  const openedUnwired = await fxUnwired.start({
    domain: { ...fxUnwired.ownerSources().domain, serverApi: availUnwired.serverApi },
    compose: ownerUnwired.compose,
  });
  assert.equal(openedUnwired.reconciled, true);
  await openedUnwired.shares.current()!.refresh();
  await openedUnwired.shares.current()!.command.availability!.idle();
  await turn();
  assert.deepEqual(availUnwired.calls, [], 'unwired proof must publish zero standby availability calls');
  assert.deepEqual(availUnwired.registered(), {});
  assert.deepEqual(stateUnwired.warnings, [], 'unwired proof must fail closed quietly without errors');

  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const avail = makeAvailabilityHarness(fx);
  const models = createRemoteModelAccessStore({
    filePath: () => path.join(fx.profile, `${activeOwnerScopeKey()}-remote-models.json`),
    scopeKey: () => activeOwnerScopeKey(),
  });
  const state = { policyRevision: 1, warnings: [] as string[] };
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: id => id === PROVIDER, isModelTurnedOff: () => false },
  });
  t.after(() => bridge.close());

  let executorRevision = 1;
  let revokedShares = new Set<string>();
  let currentEpochCache: { key: string; epoch: ExecutorEpoch } | null = null;
  const invalidatedLog: Array<[string, string | undefined, string | undefined]> = [];

  const invalidateExecutor = (shareId: string, memberId?: string, device?: string) => {
    invalidatedLog.push([shareId, memberId, device]);
    revokedShares.add(shareId);
    executorRevision++;
    currentEpochCache = null;
  };

  const vault = createHostShareVaultSources({
    realm: 'global',
    app: 'cindy',
    displayName: () => 'Desk',
    onlyEncrypted: () => false,
    captureWrite: shareAdmission(fx).captureWrite,
    link: () => fx.link.current,
    credentials: {
      encrypt: value => Buffer.from(value).toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
    },
    serverApi: avail.serverApi,
    endpoints: () => ({
      deviceLinkApiBaseUrl: `${shareEndpoint('global')}/`,
      authApiBaseUrl: 'https://account.invalid',
      agentNetApiBaseUrl: 'https://net.invalid/',
    }),
    invalidateExecutor,
    fetch: async () => Response.json({ shares: [] }),
    createWebSocket: () => { throw new Error('unused'); },
  });

  const proofRef: { current: ReturnType<typeof createHostShareExecutorProof> | null } = { current: null };
  const proofSlot: NonNullable<HostShareServiceSlots['proof']> = input => {
    const executors: ExecutorProofInputs = {
      epoch(shareId: string) {
        if (revokedShares.has(shareId)) return null;
        const scope = input.lifecycle.runtimeKey();
        const deviceId = input.deviceId();
        if (!scope || !deviceId) return null;
        const cacheKey = JSON.stringify([scope, shareId, deviceId, executorRevision]);
        if (currentEpochCache?.key === cacheKey) return currentEpochCache.epoch;
        const frozen = Object.freeze({ scope, shareId, deviceId, revision: executorRevision });
        currentEpochCache = { key: cacheKey, epoch: frozen };
        return frozen;
      },
      private: epoch => ({ epoch, complete: true, rows: [] }),
      linked: epoch => ({ epoch, complete: true, rows: [] }),
      delegations: epoch => ({ epoch, complete: true, rows: [] }),
      transitions: epoch => ({ epoch, complete: true, rows: [] }),
      wallTime: () => Date.now(),
      monotonicTime: () => Date.now(),
    };
    const created = createHostShareExecutorProof({ ...input, executors });
    proofRef.current = created;
    return created;
  };

  const ownerWired = createHostProviderShareOwnerActivation({
    inbound: bridge.inboundDeps,
    sources: makeOwnerActivationSources(fx, models, state, () => null),
    slots: {
      availability: avail.availability.slot,
      proof: proofSlot,
    },
    onServiceStarted(service: HostShareService) {
      avail.availability.begin(service);
    },
  });
  ownerWired.attachRunHost(makeStubRunHost());
  t.after(async () => {
    ownerWired.attachRunHost(null);
    await ownerWired.close().catch(() => undefined);
  });

  const opened = await fx.start({
    domain: { ...fx.ownerSources().domain, serverApi: avail.serverApi },
    vault,
    compose: ownerWired.compose,
  });
  assert.equal(opened.reconciled, true);
  assert.ok(proofRef.current);
  const capturedProof = proofRef.current;
  assert.equal(capturedProof.evidence.executorProof(SHARE), 'legacy', 'wired owner proof reports legacy when all four executor inventories are complete and empty');
  const ticketBefore = capturedProof.prepare({ kind: 'publish', shareId: SHARE });
  assert.ok(ticketBefore, 'proof dispatch prepare must succeed before revocation');
  assert.deepEqual(await ticketBefore.send(async req => req.shareId), { status: 'delivered', value: SHARE });

  await opened.shares.current()!.refresh();
  await until(() => avail.calls.some(call => call.action === 'publish'), 'wired proof enables standby availability publish');
  await opened.shares.current()!.command.availability!.idle();
  assert.deepEqual(avail.registered(), { [SHARE]: PROVIDER });

  const ticketToRevoke = capturedProof.prepare({ kind: 'publish', shareId: SHARE });
  assert.ok(ticketToRevoke);
  vault.linked.executors.invalidate(SHARE, MEMBER, 'spare-desk');
  assert.deepEqual(invalidatedLog, [[SHARE, MEMBER, 'spare-desk']]);
  assert.equal(capturedProof.evidence.executorProof(SHARE), 'unknown', 'revocation via invalidateExecutor immediately drops executorProof to unknown');
  assert.deepEqual(
    await ticketToRevoke.send(async () => assert.fail('revoked ticket must never dispatch')),
    { status: 'denied' },
    'old prepared proof ticket immediately fails closed after invalidateExecutor',
  );
  assert.equal(capturedProof.prepare({ kind: 'publish', shareId: SHARE }), null, 'revoked share cannot prepare new proof');

  revokedShares = new Set();
  executorRevision++;
  currentEpochCache = null;
  assert.equal(capturedProof.evidence.executorProof(SHARE), 'legacy');
  const ticketBeforeHandover = capturedProof.prepare({ kind: 'publish', shareId: SHARE });
  assert.ok(ticketBeforeHandover);

  assert.equal(await ownerWired.handover({ confirmRetired: () => true }), true);
  assert.equal(capturedProof.evidence.executorProof(SHARE), 'unknown', 'generation rotation via handover immediately drops previous proof evidence to unknown');
  assert.deepEqual(
    await ticketBeforeHandover.send(async () => assert.fail('pre-handover ticket must never dispatch after generation rotation')),
    { status: 'denied' },
    'generation rotation via handover immediately invalidates previous proof ticket',
  );
  assert.ok(proofRef.current && proofRef.current !== capturedProof, 'handover wires fresh proof instance for replacement session');
  assert.equal(proofRef.current.evidence.executorProof(SHARE), 'legacy', 'replacement session proof recovers legacy after handover');
});

test('item 3: hold-release reopen via D3 createHostProviderShareStartup rebuilds device-link cleanly, late old detach never unbinds new runHost, keeps single B6 writer, and rejects pre-hold permit after release with zero disk writes', async t => {
  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const relay = await startTwoPeerRelay(t);
  const fakeMaker = createFakeMaker();
  const avail = makeAvailabilityHarness(fx);
  const models = createRemoteModelAccessStore({
    filePath: () => path.join(fx.profile, `${activeOwnerScopeKey()}-remote-models.json`),
    scopeKey: () => activeOwnerScopeKey(),
  });
  const state = { policyRevision: 1, warnings: [] as string[] };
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
    pluginRemoteUse: { isOfferedToGuests: id => id === PROVIDER, isModelTurnedOff: () => false },
    guestHosting: { getMaker: () => fakeMaker.maker as never },
  });
  t.after(() => bridge.close());

  let currentLink: ReturnType<typeof createHostDeviceLink> | null = null;
  const serviceRef: { current: HostShareService | null } = { current: null };
  const ownerActivation = createHostProviderShareOwnerActivation({
    inbound: bridge.inboundDeps,
    sources: makeOwnerActivationSources(fx, models, state, () => currentLink),
    slots: { availability: avail.availability.slot },
    onServiceStarted(service: HostShareService) {
      serviceRef.current = service;
      avail.availability.begin(service);
    },
  });
  t.after(async () => { await ownerActivation.close().catch(() => undefined); });

  const adapter = createHostProviderShareOwnerDeviceLinkAdapter({
    owner: ownerActivation,
    createSeam: bridge.createSeam,
  });
  t.after(() => adapter.close());

  const writableListeners = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  let lastSharedDirectory: NonNullable<HostDeviceLinkPorts['providerDirectory']> | null = null;
  const builtLinks: Array<{ shared: boolean; link: ReturnType<typeof createHostDeviceLink>; stops: number }> = [];

  function spawnDeviceLink(providerDirectory: NonNullable<HostDeviceLinkPorts['providerDirectory']> | null) {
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
      businessWriteHold: () => (fx.state.held ? { reason: 'profile-hold' } as never : null),
      ...(providerDirectory ? { providerDirectory } : {}),
      remoteAgentPluginEngines: {
        getMaker: () => fakeMaker.maker as never,
        isOffered: (id: string) => id === PROVIDER,
        supportsHostToolsOnly: () => true,
        checkHostedReserve: builtinHosting.checkHostedReserve,
      },
      remoteAgentBuiltinHosting: builtinHosting,
      ...(providerDirectory ? { providerShareGuestInbound: adapter.seam } : {}),
    } as unknown as HostDeviceLinkPorts;
    const link = createHostDeviceLink(ports);
    currentLink = link;
    fx.link.current = link;
    const unsubRelay = link.relay.onChanged(() => {
      if (currentLink !== link) return;
      for (const listener of [...relayListeners]) listener();
    });
    t.after(async () => {
      unsubRelay();
      await link.stop().catch(() => undefined);
    });
    return link;
  }

  const startup = createHostProviderShareStartup({
    activation: fx.activation,
    owner() {
      const { stopLink: _ignored, ...base } = fx.ownerSources({
        domain: {
          ...fx.ownerSources().domain,
          serverApi: avail.serverApi,
          relay: {
            online: () => currentLink?.relay.online() ?? false,
            onChanged(listener) {
              relayListeners.add(listener);
              return () => { relayListeners.delete(listener); };
            },
          },
        },
        compose: ownerActivation.compose,
      });
      return base;
    },
    realm: () => fx.state.realm,
    device: () => DEVICE,
    build(directory) {
      if (directory) lastSharedDirectory = directory;
      const link = spawnDeviceLink(directory);
      const entry = { shared: directory !== null, link, stops: 0 };
      builtLinks.push(entry);
      return {
        async stop() {
          entry.stops++;
          if (currentLink === link) currentLink = null;
          if (fx.link.current === link) fx.link.current = null;
          await link.stop();
        },
      };
    },
    onWritable(listener) {
      writableListeners.add(listener);
      return () => { writableListeners.delete(listener); };
    },
  });
  t.after(async () => { await startup.close().catch(() => undefined); });

  async function runGuestTurn(guestDeviceId: string, sessionId: string) {
    const client = relay.spawnClient(guestDeviceId, { shareId: SHARE, memberId: MEMBER });
    await until(() => client.getStatus() === 'online', `guest ${guestDeviceId} online`);
    const target = providerShareHostPeer(SHARE, DEVICE);
    await client.openLink(target, {
      controllerName: guestDeviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000);
    const invoke = (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(target, payload, 3_000);
    const req = {
      op: 'open' as const,
      runId: randomUUID(),
      agentKind: 'claude-code',
      payload: {
        json: {
          sessionId,
          virtualWorkspace: true,
          workspace: { workingDir: fx.profile, platform: process.platform, shell: 'zsh' },
          options: { providerId: PROVIDER, model: MODEL_ALLOWED },
        },
      },
    };
    const openRes = await invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
    assert.equal(openRes.ok, true, JSON.stringify(openRes));
    await pollUntil(invoke, req.runId, [/"t":"started"/]);
    const sendRes = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hi' }] } }],
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    await pollUntil(invoke, req.runId, [/reply:run-/, /"type":"done"/]);
    const closeRes = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
    });
    assert.equal(closeRes.ok, true, JSON.stringify(closeRes));
    return { client, invoke, runId: req.runId };
  }

  fx.hold();
  await startup.begin();
  assert.equal(builtLinks.length, 1);
  assert.equal(builtLinks[0]!.shared, false);
  await until(() => builtLinks[0]!.link.state().status === 'online', 'plain dl1 online while held');
  assert.equal(fx.activation.entry(), null);
  assert.deepEqual(adapter.state(), { closed: false, generation: 0, bound: false, attached: false });

  fx.release();
  for (const listener of [...writableListeners]) listener();
  await startup.settled();
  await until(() => builtLinks.length === 2 && builtLinks[1]!.link.state().status === 'online', 'reopened dl2 online');
  await until(() => ownerActivation.active() !== null && ownerActivation.active()!.session.live()?.runtimeKey() !== null, 'ownerActivation ready after reopen');

  assert.equal(builtLinks[0]!.stops, 1, 'D3 reopen must stop plain dl1 before building dl2');
  assert.equal(builtLinks[1]!.shared, true);
  assert.deepEqual(adapter.state(), { closed: false, generation: 1, bound: true, attached: true });
  assert.ok(serviceRef.current);
  const capturedService = serviceRef.current;
  const writerBefore = capturedService.writer;
  const usageFile = writerBefore.usageFile;

  await runGuestTurn('d3-reopen-guest-1', 'd3-reopen-s1');
  await until(() => fakeMaker.runs[0]?.closed === true, 'reopen guest 1 closed');
  await ownerActivation.active()!.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 1, tokens: 15 });

  let enteredSlowStop = false;
  const slowGate: { release: (() => void) | null } = { release: null };
  t.after(() => { slowGate.release?.(); });
  fakeMaker.setNextCloseGate(() => new Promise<void>(resolve => {
    enteredSlowStop = true;
    slowGate.release = resolve;
  }));

  const overlapClient = relay.spawnClient('d3-overlap-guest', { shareId: SHARE, memberId: MEMBER });
  await until(() => overlapClient.getStatus() === 'online', 'overlap guest online');
  const overlapTarget = providerShareHostPeer(SHARE, DEVICE);
  await overlapClient.openLink(overlapTarget, {
    controllerName: 'd3-overlap-guest',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
    capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
  }, 3_000);
  const overlapReq = {
    op: 'open' as const,
    runId: randomUUID(),
    agentKind: 'claude-code',
    payload: {
      json: {
        sessionId: 'd3-overlap-s',
        virtualWorkspace: true,
        workspace: { workingDir: fx.profile, platform: process.platform, shell: 'zsh' },
        options: { providerId: PROVIDER, model: MODEL_ALLOWED },
      },
    },
  };
  const overlapOpen = await overlapClient.invoke(overlapTarget, { channel: REMOTE_AGENT_CHANNEL, args: [overlapReq] }, 3_000);
  assert.equal(overlapOpen.ok, true, JSON.stringify(overlapOpen));
  await until(() => fakeMaker.runs.length === 2, 'overlap run started on dl2');

  const stoppingDl2 = builtLinks[1]!.link.stop();
  await until(() => enteredSlowStop, 'dl2 stop paused inside remoteAgentHost.dispose');

  assert.ok(lastSharedDirectory);
  const dl3 = spawnDeviceLink(lastSharedDirectory);
  await until(() => dl3.state().status === 'online', 'dl3 online while dl2 still stopping');
  assert.deepEqual(adapter.state(), { closed: false, generation: 2, bound: true, attached: true });

  slowGate.release?.();
  await stoppingDl2;
  assert.deepEqual(adapter.state(), { closed: false, generation: 2, bound: true, attached: true }, 'late dl2 stop must never unbind dl3 runHost');
  assert.equal(bridge.state().bound, true);
  assert.equal(bridge.state().runHostAttached, true);
  assert.equal(ownerActivation.active()!.service, capturedService, 'single B6 writer preserved across hold reopen and overlapping rebuild');
  assert.equal(capturedService.writer, writerBefore);

  await runGuestTurn('d3-reopen-guest-2', 'd3-reopen-s2');
  await until(() => fakeMaker.runs[2]?.closed === true, 'reopen guest 2 closed');
  await ownerActivation.active()!.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 2, tokens: 30 });

  const sessionBeforeHold = ownerActivation.active()!.session.live()!;
  assert.ok(sessionBeforeHold.runtimeKey());
  const preHoldPermit = sessionBeforeHold.captureWritable();
  assert.doesNotThrow(() => preHoldPermit());
  const usageBytesBeforeHold = fs.readFileSync(usageFile, 'utf8');

  fx.hold();
  assert.equal(sessionBeforeHold.runtimeKey(), null);
  assert.throws(() => preHoldPermit(), /Share service unavailable|Provider sharing is no longer available|Provider share scope changed|Shared provider joint session expired/);
  assert.throws(() => sessionBeforeHold.captureWritable(), /Share service unavailable|Provider sharing is no longer available|Provider share scope changed|Shared provider joint session expired/);

  fx.release();
  await until(() => ownerActivation.active()!.session.live()?.runtimeKey() !== null, 'session recovers after hold release');
  assert.throws(
    () => preHoldPermit(),
    /Provider share scope changed|Shared provider joint session expired/,
    'permit captured before hold must still be rejected after hold release even though lease is valid again',
  );
  await assert.rejects(
    () => capturedService.usage.transact(async store => {
      preHoldPermit();
      store.record(SHARE, MEMBER, {
        kind: 'claude-code',
        providerId: PROVIDER,
        memberKey: `member:${MEMBER}`,
        samples: [{
          model: MODEL_ALLOWED,
          turns: 1,
          inputTokens: 99,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          sdkCostUsd: 0,
        }],
      });
      await store.flush();
    }),
    /Provider share scope changed|Shared provider joint session expired/,
  );
  assert.equal(fs.readFileSync(usageFile, 'utf8'), usageBytesBeforeHold, 'rejected pre-hold permit must cause zero disk writes');

  const postHoldPermit = ownerActivation.active()!.session.live()!.captureWritable();
  assert.doesNotThrow(() => postHoldPermit(), 'fresh request after hold release acquires valid permit');
  await runGuestTurn('d3-reopen-guest-3', 'd3-reopen-s3');
  await until(() => fakeMaker.runs[3]?.closed === true, 'post-hold guest 3 closed');
  await ownerActivation.active()!.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 3, tokens: 45 });
});

test('item 4: after #26027 stricter null-tag captureWritable fix, owner inbound re-acquires permits after normal relay reconnect and rejects pre-hold permit after hold release with zero disk writes', async t => {
  const fx = await shareActivationFixture(t, { evidence: SWITCHED_ON });
  const relay = await startTwoPeerRelay(t);
  const fakeMaker = createFakeMaker();
  const models = createRemoteModelAccessStore({
    filePath: () => path.join(fx.profile, `${activeOwnerScopeKey()}-remote-models.json`),
    scopeKey: () => activeOwnerScopeKey(),
  });
  const state = { policyRevision: 1, warnings: [] as string[] };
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
    pluginRemoteUse: { isOfferedToGuests: id => id === PROVIDER, isModelTurnedOff: () => false },
    guestHosting: { getMaker: () => fakeMaker.maker as never },
  });
  t.after(() => bridge.close());

  let currentLink: ReturnType<typeof createHostDeviceLink> | null = null;
  let relayOnlineOverride: boolean | null = null;
  const relayListeners = new Set<() => void>();
  const fireRelay = () => { for (const fn of [...relayListeners]) fn(); };

  const ownerActivation = createHostProviderShareOwnerActivation({
    inbound: bridge.inboundDeps,
    sources: makeOwnerActivationSources(fx, models, state, () => currentLink),
  });
  t.after(async () => { await ownerActivation.close().catch(() => undefined); });

  const adapter = createHostProviderShareOwnerDeviceLinkAdapter({
    owner: ownerActivation,
    createSeam: bridge.createSeam,
  });
  t.after(() => adapter.close());

  const baseOwner = fx.ownerSources({ compose: ownerActivation.compose });
  const prepared = await fx.open({
    ...baseOwner,
    domain: {
      ...baseOwner.domain,
      relay: {
        online: () => (relayOnlineOverride !== null ? relayOnlineOverride : (currentLink?.relay.online() ?? false)),
        onChanged: listener => {
          relayListeners.add(listener);
          const off = currentLink?.relay.onChanged(listener) ?? (() => {});
          return () => {
            relayListeners.delete(listener);
            off();
          };
        },
      },
    },
    stopLink: async () => {
      await currentLink?.stop();
      await fx.stopLink();
    },
  });

  await fx.stopLink();
  fs.writeFileSync(
    path.join(fx.profile, DEVICE_LINK_SETTINGS_FILE),
    JSON.stringify({ remoteControlEnabled: true }),
  );
  currentLink = createHostDeviceLink({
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
    businessWriteHold: () => (fx.state.held ? { reason: 'profile-hold' } as never : null),
    remoteAgentPluginEngines: {
      getMaker: () => fakeMaker.maker as never,
      isOffered: (id: string) => id === PROVIDER,
      supportsHostToolsOnly: () => true,
      checkHostedReserve: builtinHosting.checkHostedReserve,
    },
    remoteAgentBuiltinHosting: builtinHosting,
    providerShareGuestInbound: adapter.seam,
  } as unknown as HostDeviceLinkPorts);
  fx.link.current = currentLink;
  t.after(async () => { await currentLink?.stop().catch(() => undefined); });
  await until(() => currentLink!.state().status === 'online', 'item 4 device link online');

  const started = await prepared.start();
  assert.equal(started.reconciled, true);
  const usageFile = prepared.service.writer.usageFile;

  async function runGuestTurn(guestDeviceId: string, sessionId: string) {
    const client = relay.spawnClient(guestDeviceId, { shareId: SHARE, memberId: MEMBER });
    await until(() => client.getStatus() === 'online', `guest ${guestDeviceId} online`);
    const target = providerShareHostPeer(SHARE, DEVICE);
    await client.openLink(target, {
      controllerName: guestDeviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000);
    const invoke = (payload: Parameters<DeviceLinkClient['invoke']>[1]) => client.invoke(target, payload, 3_000);
    const req = {
      op: 'open' as const,
      runId: randomUUID(),
      agentKind: 'claude-code',
      payload: {
        json: {
          sessionId,
          virtualWorkspace: true,
          workspace: { workingDir: fx.profile, platform: process.platform, shell: 'zsh' },
          options: { providerId: PROVIDER, model: MODEL_ALLOWED },
        },
      },
    };
    const openRes = await invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
    assert.equal(openRes.ok, true, JSON.stringify(openRes));
    await pollUntil(invoke, req.runId, [/"t":"started"/]);
    assert.equal((await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'ping' }] } }],
    })).ok, true);
    await pollUntil(invoke, req.runId, [/reply:run-/, /"type":"done"/]);
    assert.equal((await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
    })).ok, true);
  }

  const session = ownerActivation.active()!.session.live()!;
  const keyBeforeDrop = session.runtimeKey();
  assert.ok(keyBeforeDrop);
  const permitBeforeDrop = session.captureWritable();
  assert.doesNotThrow(() => permitBeforeDrop());

  await runGuestTurn('d3-item4-guest-1', 'd3-item4-s1');
  await until(() => fakeMaker.runs[0]?.closed === true, 'item4 guest 1 closed');
  await ownerActivation.active()!.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 1, tokens: 15 });

  relayOnlineOverride = false;
  fireRelay();
  await until(() => ownerActivation.active()!.service.guests!.admission.view.accessStamp() === null, 'relay drop closes accessStamp to null');
  assert.equal(session.runtimeKey(), null);
  assert.throws(() => permitBeforeDrop(), /Shared provider joint session expired/, 'pre-drop permit fails while relay is down');
  assert.throws(() => session.captureWritable(), /Shared provider joint session expired/, 'closed null-tag gate rejects new captureWritable');

  relayOnlineOverride = true;
  fireRelay();
  await until(
    () => ownerActivation.active()!.service.guests!.admission.state().phase === 'ready'
      && session.runtimeKey() !== null,
    'admission recovers after normal relay reconnect',
  );
  const keyAfterReconnect = session.runtimeKey();
  assert.ok(keyAfterReconnect && keyAfterReconnect !== keyBeforeDrop, 'reconnect advances runtimeKey');
  assert.throws(() => permitBeforeDrop(), /Shared provider joint session expired/, 'pre-drop permit stays rejected after reconnect');

  const permitAfterReconnect = session.captureWritable();
  assert.doesNotThrow(() => permitAfterReconnect(), 'owner inbound re-acquires fresh write permit after normal reconnect');

  await runGuestTurn('d3-item4-guest-2', 'd3-item4-s2');
  await until(() => fakeMaker.runs[1]?.closed === true, 'item4 guest 2 closed');
  await ownerActivation.active()!.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 2, tokens: 30 });

  const preHoldPermit = session.captureWritable();
  assert.doesNotThrow(() => preHoldPermit());
  const usageBytesBeforeHold = fs.readFileSync(usageFile, 'utf8');

  fx.hold();
  assert.equal(session.runtimeKey(), null);
  assert.throws(() => session.captureWritable(), /Share service unavailable|Provider sharing is no longer available|Provider share scope changed|Shared provider joint session expired/);

  fx.release();
  await until(() => session.runtimeKey() !== null, 'item4 session recovers after hold release');
  assert.throws(
    () => preHoldPermit(),
    /Provider share scope changed|Shared provider joint session expired/,
    'pre-hold permit must be rejected after hold release even though lease is valid again',
  );
  await assert.rejects(
    () => prepared.service.usage.transact(async store => {
      preHoldPermit();
      store.record(SHARE, MEMBER, {
        kind: 'claude-code',
        providerId: PROVIDER,
        memberKey: `member:${MEMBER}`,
        samples: [{
          model: MODEL_ALLOWED,
          turns: 1,
          inputTokens: 77,
          outputTokens: 3,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          sdkCostUsd: 0,
        }],
      });
      await store.flush();
    }),
    /Provider share scope changed|Shared provider joint session expired/,
  );
  assert.equal(fs.readFileSync(usageFile, 'utf8'), usageBytesBeforeHold, 'rejected pre-hold permit writes zero bytes');

  const postHoldPermit = session.captureWritable();
  assert.doesNotThrow(() => postHoldPermit(), 'post-hold request acquires valid write permit');
  await runGuestTurn('d3-item4-guest-3', 'd3-item4-s3');
  await until(() => fakeMaker.runs[2]?.closed === true, 'item4 guest 3 closed');
  await ownerActivation.active()!.service.guests!.settled();
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 3, tokens: 45 });
});
