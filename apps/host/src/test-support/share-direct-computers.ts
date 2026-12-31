import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { parseProviderSharePeer, parseRemoteAgentRequest, providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { resetAllStandbySyncBackoff } from '../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';
import {
  pruneProviderShareReshares, readProviderShareReshares, syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createGroupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { createHostOwnedShareSnapshot } from '../agent/provider-share-owned.js';
import { createShareLifecycleCore } from '../agent/wave4/providerShareLifecycleCore.js';
import type { DelegationScope } from '../agent/wave4/providerShareDelegationCore.js';
import type { ShareLeaseScope } from '../agent/wave4/providerShareLeaseCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import { createHostShareDelegation } from '../assembly/provider-share-delegation.js';
import type { AgentEvent, AgentSessionHandle } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { OwnerInboundShareSession } from '../assembly/provider-share-owner-inbound.js';
import { createHostProviderShareOwnerInbound } from '../assembly/provider-share-owner-inbound.js';
import { createHostShareDirectGuest } from '../assembly/provider-share-direct-guest.js';
import { createHostShareExecutorProof } from '../assembly/provider-share-executor-proof.js';
import { createHostShareExecutorGuest, type HostShareExecutorGuestDeps } from '../assembly/provider-share-executor-guest.js';
import { createHostShareGuestRuntime } from '../assembly/provider-share-guest-runtime.js';
import { createHostShareLease } from '../assembly/provider-share-lease.js';
import { createHostProviderShareOwnerAccess } from '../assembly/provider-share-owner-access.js';
import { createHostShareUsageLedger } from '../assembly/provider-share-usage.js';
import { createHostShareWriter } from '../assembly/provider-share-writer.js';

export const SHARE = 'share-1';
export const MEMBER = 'member-1';
export const OTHER_MEMBER = 'member-2';
export const GROUP = 'group-openai';
export const OWNER = 'owner-pc';
export const GUEST = providerShareGuestPeer(SHARE, MEMBER, 'guest-pc');
export const OTHER_GUEST = providerShareGuestPeer(SHARE, OTHER_MEMBER, 'other-guest-pc');
export const ENDPOINT = 'https://share.test.invalid';
export const JOINED = '2026-12-01T00:00:00.000Z';
export const HOUR = 3_600_000;
const OWNER_SCOPE = 'global:owner-test';

type Body = Record<string, unknown> & { cursor?: string; usage?: Record<string, unknown> };
type Pair = { shareId: string; memberId: string; guestDeviceId: string; executorDeviceId: string };
const pairKey = (row: Pair) => JSON.stringify([row.shareId, row.memberId, row.guestDeviceId, row.executorDeviceId]);
const offline = () => Object.assign(new Error('[DEVICE_OFFLINE] computer is offline'), { code: 'DEVICE_OFFLINE' });

export function createShareServer() {
  const grants = new Map<string, { generation: string; expiresAt: number; ownerDeviceId: string }>();
  const calls: Array<{ device: string; path: string; body: Body }> = [];
  const state = { leaseMs: 20 * 60_000, down: false, assignments: [] as Array<Record<string, unknown>>, joinedAt: 5 as number | null, usage: [] as Array<Record<string, unknown>>, onGrant: null as (() => void) | null };
  const api = (device: string) => async <T>(route: string, init: ApiFetchOptions): Promise<T> => {
    const base = typeof init.baseUrl === 'function' ? init.baseUrl() : init.baseUrl;
    if (base !== ENDPOINT) throw new Error('unexpected endpoint');
    init.signal?.throwIfAborted();
    init.beforeDispatch?.();
    const body = structuredClone(init.body) as Body;
    calls.push({ device, path: route, body });
    if (state.down) throw Object.assign(new Error('[NETWORK_ERROR] offline'), { code: 'NETWORK_ERROR' });
    const reply = (value: unknown) => value as T;
    const pair = pairKey(body as unknown as Pair);
    if (route.endsWith('/delegations')) {
      const grant = { generation: randomUUID(), expiresAt: Date.now() + state.leaseMs, ownerDeviceId: device };
      grants.set(pair, grant);
      state.onGrant?.();
      return reply({ generation: grant.generation, expiresAt: grant.expiresAt });
    }
    if (route.endsWith('/delegations/revoke')) {
      if (grants.get(pair)?.generation === body.generation) grants.delete(pair);
      return reply({});
    }
    if (route.endsWith('/delegations/check')) {
      const grant = grants.get(pair);
      return reply(grant && grant.expiresAt > Date.now() ? { active: true, ...grant } : { active: false });
    }
    if (route.endsWith('/prepare')) {
      return reply({ joinedAt: state.joinedAt, ownerDeviceId: OWNER, groupProviderId: GROUP, allowFast: true, revision: 1,
        assignments: state.assignments.filter(row => row.executorDeviceId === device) });
    }
    if (route.endsWith('/accept') && !state.assignments.some(row => row.executorDeviceId === device && row.sessionId === body.sessionId && row.generation === body.generation)) {
      throw Object.assign(new Error('[PRECONDITION_FAILED] assigned to another computer'), { code: 'PRECONDITION_FAILED' });
    }
    if (route.endsWith('/usage-report')) {
      const { usage } = body;
      if (!usage) throw new Error('missing usage');
      state.usage.push({ ...usage, id: 'a'.repeat(63) + (state.usage.length + 1), kind: 'codex', providerId: GROUP, memberKey: 'device:' + device });
      return reply({});
    }
    if (route.endsWith('/usage-read')) return reply(state.usage.filter(row => String(row.id) > String(body.cursor)));
    return reply({});
  };
  const assign = (executorDeviceId: string, sessionId: string, generation: string = randomUUID()) => ({
    shareId: SHARE, memberId: MEMBER, guestDeviceId: 'guest-pc', sessionId, model: 'gpt', providerId: 'openai', executorDeviceId, generation, expiresAt: Date.now() + 20 * 60_000,
  });
  return { api, assign, state, grants, calls, count: (suffix: string) => calls.filter(row => row.path.endsWith(suffix)).length };
}

export type ShareServer = ReturnType<typeof createShareServer>;

export function shareWorkspace(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-direct-computers-')));
  // real-wait: 授权请求队列的计时器不保活，这里保活到本用例结束并清除
  const alive = setInterval(() => {}, 1000);
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'owner-test', true);
  resetAllStandbySyncBackoff();
  const stops: Array<() => unknown> = [];
  t.after(async () => {
    try {
      for (const stop of stops.reverse()) await stop();
    } finally {
      clearInterval(alive);
      commitVolatileAppSession('signed-out', null, true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, stops };
}

type Space = ReturnType<typeof shareWorkspace>;
type Settings = NonNullable<ReturnType<HostShareExecutorGuestDeps['settings']>>;

function delegatedSession(device: string, executor: ReturnType<typeof createHostShareExecutorGuest>, live: () => boolean, signal: AbortSignal, held: () => boolean) {
  const scope: DelegationScope = {
    owner: OWNER_SCOPE, device, revision: 0, ...executor.factory.delegation(),
    capture: () => ({ current: live, admit() { if (held()) throw new Error('writes are held'); } }),
  };
  const delegation = createHostShareDelegation(() => (live() ? scope : null));
  const { factory } = executor;
  const leaseScope: ShareLeaseScope = {
    owner: scope.owner, device, signal, ...factory.authorization, ...factory.lease(), fence: factory.fence,
    proof: (input, generation, linked) => delegation.proof(input, generation, linked),
    check: (input, generation, options) => delegation.check(input, generation, options),
    availability: {
      prepare: (...args) => standby.prepare(...args),
      accept: (...args) => standby.accept(...args),
      complete: (...args) => standby.complete(...args),
    },
  };
  const lease = createHostShareLease(leaseScope, () => (live() ? leaseScope : null),
    { wall: () => Date.now(), mono: () => performance.now() });
  const standby = factory.standby({ signal, ownerScope: scope.owner, ownerDeviceId: device, lease, isCurrent: live });
  return { delegation, lease, standby };
}

export const groupOf = (...devices: string[]): ProviderGroupConfig => ({
  strategy: 'order', autoSwitch: true,
  members: devices.map(device => ({ kind: 'device', key: 'device:' + device, agentDeviceId: device, providerId: 'openai', limit: 1 })),
}) as unknown as ProviderGroupConfig;

export function ownerRoster(joined: Record<string, string>): ProviderShareOwned[] {
  return [{
    shareId: SHARE, providerId: GROUP, providerLabel: 'Group', hostDeviceId: OWNER, createdAt: JOINED, requests: [],
    members: Object.entries(joined).map(([memberId, joinedAt]) => ({ memberId, displayName: memberId, avatarUrl: null, region: 'global', status: 'active', joinedAt })),
  }] as ProviderShareOwned[];
}

export const usageFileOf = (space: Space) => path.join(space.dir, OWNER, 'remote-agent', 'provider-share-usage.json');

export async function writeDesktopDirectRecord(space: Space, server: ShareServer, executor: string, sessionId: string, peer = GUEST) {
  const guest = parseProviderSharePeer(peer);
  if (guest?.role !== 'guest') throw new Error('not a guest');
  const { shareId, memberId, deviceId: guestDeviceId } = guest;
  const pair = { shareId, memberId, guestDeviceId, executorDeviceId: executor };
  const grant = await server.api(OWNER)<{ generation: string; expiresAt: number }>('/api/device-link/provider-shares/delegations', { baseUrl: ENDPOINT, body: pair });
  const route = {
    ...pair, ...grant, ownerScope: OWNER_SCOPE, ownerDeviceId: OWNER, sessionId, executorProviderId: 'openai', agentKind: 'codex',
    providerId: GROUP, memberKey: 'device:' + executor, model: 'gpt', memberJoinedAt: JOINED,
  };
  const file = usageFileOf(space);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = createProviderShareUsageStore(file);
  await store.reconcileMemberGenerations(OWNER_SCOPE, OWNER, ownerRoster({ [MEMBER]: JOINED, [OTHER_MEMBER]: JOINED }));
  const cleanupEpoch = await store.registerDirectReceiptRoute(route);
  await store.commitDirectReceiptRoute(route);
  await store.flush();
  return { route, cleanupEpoch };
}


export type ShareNetwork = Map<string, { receive(from: string, args: unknown[]): Promise<unknown> }>;

export async function until(read: () => boolean, label: string) {
  const deadline = performance.now() + 5_000;
  while (!read()) {
    if (performance.now() > deadline) throw new Error('timed out: ' + label);
    // real-wait: 对话在后台启动，没有可等待的句柄
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const providerView = (id: string) => ({
  id, name: id, agents: ['codex'], connected: true, auth: { method: 'oauth', native: 'codex' }, routing: { codex: {} },
  models: { codex: ['gpt', 'other-model'].map(model => ({ id: model, name: model, disabled: false, efforts: [], defaultEffort: null })) },
}) as unknown as ProviderView;

function fakeEngine() {
  const turns: Array<{ session: string; text: string }> = [];
  const starts: string[] = [];
  const pace = { finish: Promise.resolve() as Promise<void>, listening: 0 };
  return {
    turns, starts, pace,
    maker: {
      async startHostedAgentSession(kind: string, options: { sessionId?: string; model?: string }): Promise<AgentSessionHandle> {
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        let sent = 0;
        starts.push(String(options.sessionId));
        const emit = (event: unknown) => { queue.push(event as AgentEvent); wake?.(); };
        return {
          id: 'native-' + options.sessionId, agentKind: kind as never, model: options.model ?? 'gpt',
          async send(message: { content?: unknown }) {
            sent++;
            turns.push({ session: String(options.sessionId), text: String(message.content) });
            const total = sent;
            void pace.finish.then(() => emit({ type: 'done', source: kind, data: { requestUsage: { epoch: 'epoch-' + options.sessionId, models: [{
              model: options.model ?? 'gpt', inputTokens: 10 * total, outputTokens: 5 * total, cacheReadTokens: 0, cacheCreateTokens: 0,
            }] } } }));
          },
          async steer() {}, async abort() {}, async close() { done = true; wake?.(); },
          async setVendorOptions() {}, async setExtraDirs() {}, async setWritableDirs() {},
          events: () => ({ [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
            async next() {
              pace.listening++;
              while (!queue.length && !done) await new Promise<void>(resolve => { wake = resolve; });
              return queue.length ? { value: queue.shift()!, done: false } : { value: undefined as never, done: true };
            },
          }) }),
          getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 200_000, costUsd: 0 }),
          setInteractionResolver() {},
        } as unknown as AgentSessionHandle;
      },
    },
  };
}

export async function shareComputer(space: Space, server: ShareServer, network: ShareNetwork, device: string, options: { recover?: boolean; group?: string[] } = {}) {
  const dir = path.join(space.dir, device);
  fs.mkdirSync(dir, { recursive: true });
  const state = {
    withdrawing: '', owner: 'u1', held: false, policy: 0, writer: 1, relay: true, delegated: true, delegationReady: true, encryptedShare: false,
    group: (options.group ? groupOf(...options.group) : null) as ProviderGroupConfig | null | 'unreadable',
    joined: { [MEMBER]: JOINED, [OTHER_MEMBER]: JOINED } as Record<string, string>,
    rosterReadable: true, running: new Map<string, number>(),
    settings: { remoteControlEnabled: true, agentNetEnabled: false, revokedControllers: [] } as Settings | null,
  };
  const link = { online: true, received: [] as string[], block: null as Promise<void> | null };
  const loads: string[] = [];
  const controller = new AbortController();
  const key = () => (state.held || controller.signal.aborted ? null : JSON.stringify([device, state.owner, state.policy]));
  const scopeOf = () => { const value = key(); return value ? { key: value, ownerScope: OWNER_SCOPE, ownerDeviceId: device, deviceId: device } : null; };
  const born = key();
  const live = () => key() === born;
  const captureOwner = () => {
    const pinned = key();
    return () => { if (!pinned || pinned !== key()) throw new Error('retired owner'); };
  };
  const captureWritable = () => {
    const generation = state.writer;
    return () => { if (state.held || state.writer !== generation) throw new Error('writer expired'); };
  };
  const guard = { signal: controller.signal, current() { if (!live()) throw new Error('retired'); }, check() { if (!live()) throw new Error('retired'); } };
  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => dir, ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: 1 }),
    shareScope: key, holdGeneration: () => 0, policyGeneration: () => state.policy, isAuthenticated: () => true,
    isBoundaryPending: () => false, isProfileHeld: () => state.held, deliveryScope: () => `${state.owner}:${state.policy}`,
  });
  const admission = { profile: dir, assertCurrent() {} };
  const writer = createHostShareWriter({ authority, admission: () => admission, userDataDir: dir });
  const ledger = createHostShareUsageLedger({ writer, epoch: key });
  const models = createRemoteModelAccessStore({ filePath: () => path.join(dir, 'models.json'), scopeKey: () => key() ?? 'held' });
  const fastPolicies = createGroupFastPolicyStore({ filePath: () => path.join(dir, 'fast-policy.json'), scopeKey: () => 'owner-test' });
  const readProviders = async () => [providerView('openai'), providerView(GROUP)];
  const runtime: { guests: ReturnType<typeof createHostShareGuestRuntime> | null; session: ReturnType<typeof delegatedSession> | null } = { guests: null, session: null };
  const reads = { started: 0, finished: 0 };
  const connect = (target: string) => ({
    async invoke(args: unknown[], hooks?: { preSend?(): void; beforeDispatch?(): void }) {
      hooks?.preSend?.();
      hooks?.beforeDispatch?.();
      const peer = network.get(target);
      if (!peer) throw offline();
      return peer.receive(device, args);
    },
    poller: null,
  }) as never;

  const executor = createHostShareExecutorGuest({
    device, policyRevision: () => state.policy, settings: () => state.settings, providerAllowed: () => true, serverApi: server.api(device),
    endpoint: () => ENDPOINT, ownerScope: () => OWNER_SCOPE + state.owner, shareOwner: () => 'cloud:owner-test', controlEpoch: () => 1,
    providerEpoch: () => 'v1', running: async () => state.running, roster: () => (state.rosterReadable ? ownerRoster(state.joined) : null),
    linked: () => false, runtimeKey: key, routes: () => ({ allowsLegacy: () => true, route: () => state.encryptedShare || null }),
    journal: () => runtime.guests?.journal() ?? null,
    async importUsage(work) {
      const receipt = await ledger.transact<void>(async (store, tx) => { await work(store, tx.check); await store.flush(); });
      receipt.reply();
    },
    fastPolicies, fastPolicyChanged() {}, encrypted: null, readProviders, models, connect,
    files: () => ({ members: path.join(dir, 'provider-share-standby-members.json'), usage: path.join(dir, 'provider-share-standby-usage.json') }),
    session: () => runtime.session, captureWritable: () => guard.check,
    revokeGuest: peer => host.abortControllers(id => id === peer),
    purgeGuest: (peer, _reapproved, purge) => host.purgeControllers(id => id === peer, true, purge.check),
  });
  const session = runtime.session = delegatedSession(device, executor, live, controller.signal, () => state.held);

  const members = () => (state.group === 'unreadable' ? (() => { throw new Error('group file unreadable'); })() : state.group?.members ?? []);
  const load = (name: string) => ({ setRunning(value: boolean) { loads.push(`${name}:${value}`); }, release() { loads.push(`${name}:released`); } });
  const direct = createHostShareDirectGuest({
    device, captureOwner, policyRevision: () => state.policy, settings: () => state.settings,
    readGroup() { members(); return state.group as ProviderGroupConfig | null; },
    relay: () => ({
      async plan(input) {
        const row = members().find(item => !input.exclude.has(item.key));
        return row ? { kind: 'member', memberKey: row.key, agentDeviceId: row.agentDeviceId!, providerId: row.providerId, sameAccount: true, load: load(row.key) } as never : { kind: 'unavailable' };
      },
      connect, trackRun: (_providerId, memberKey) => load(memberKey) as never,
    }),
    providerAllowed: (provider, shareId) => provider === GROUP && shareId !== state.withdrawing, delegatedExecution: (provider, model, member) => state.delegated && models.allowsDelegatedExecution(provider, model, member),
    delegation: session.delegation, revokeUnsourced: executor.revokeUnsourced, retryUsage: executor.retryUsage,
    sharing: { route: () => state.encryptedShare, linked: () => false },
    roster: { readSequence: () => reads.started, refresh: reason => gate.refresh(reason), lastReadFinished: () => reads.finished, complete: () => lifecycle.complete() },
    fastPolicy: { forGrant: async group => ({ group, revision: 1, allowFast: true }), async bind() {} },
    async invokeDevice() { return null; }, availableAgents: () => ['codex'], issueSwitch: () => randomUUID(),
    guests: () => runtime.guests, delegationSession: () => (state.delegationReady ? session.lease.delegation : null),
    timers: { every: () => () => {} },
  });

  const execution = {
    models, captureOwner, ownerLifetime: () => 1, policyRevision: () => state.policy, readProviders, providerAllowed: () => true, modelAvailable: () => true,
    reshares: {
      read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
      requested() {}, changed() {}, async abortRuns() {}, warn() {},
    },
  };
  const warnings: string[] = [];
  const guests = runtime.guests = createHostShareGuestRuntime({
    scope: scopeOf, usage: ledger, captureWritable, journal: () => direct.sources, async reconcileLinked(_roster, check) { check(); },
    warn: message => { warnings.push(message); }, runHost: () => host,
    access(lifecycleView) {
      const scope = { lifecycle: lifecycleView, models, scopeKey: () => key() ?? 'held', captureOwner, policyRevision: () => state.policy, remoteControlEnabled: () => true };
      return createHostProviderShareOwnerAccess(() => (key() ? scope : null));
    },
    execution: () => execution,
  });
  const lifecycle = createShareLifecycleCore({
    userDataDir: dir, connected: () => state.relay, scope: scopeOf, onBoundary: () => () => {}, onMembershipChange: () => () => {},
    effects: guests.lifecycle.effects, openUsage: guests.lifecycle.openUsage,
    openSnapshot: hooks => createHostOwnedShareSnapshot({
      lifecycle: hooks, memberReady: hooks.events.memberReady, selfDeviceId: () => device, remoteControlEnabled: () => true, providerRemote: () => true,
      profileHoldGeneration: () => 0, isProfileHeld: () => state.held, ownerScopeKey: () => key() ?? 'held', shareOwnerKey: () => key() ?? 'held',
      ownerLifetime: () => 1, isAuthenticated: hooks.current, isBoundaryPending: () => false,
      async listOwned() { return structuredClone(ownerRoster(state.joined)); },
    }),
  });
  const gate = {
    async refresh(reason?: string) {
      const sequence = ++reads.started;
      await lifecycle.refresh(reason);
      if (lifecycle.complete() !== null) reads.finished = Math.max(reads.finished, sequence);
    },
    lastReadFinished: () => reads.finished, loaded: () => lifecycle.loaded(), complete: () => lifecycle.complete(),
    guestAccess: (peer: string) => lifecycle.guestAccess(peer), captureGuest: (peer: string) => lifecycle.captureGuest(peer),
    captureExecutionGuest: (peer: string) => lifecycle.captureExecutionGuest(peer), accessStamp: () => lifecycle.accessStamp(),
  };
  guests.bind({ lifecycle: gate, open: () => state.relay, readSequence: () => reads.started });

  const { lease: leases } = session;
  const shares: OwnerInboundShareSession = {
    ownerScope: OWNER_SCOPE, ownerDeviceId: device, runtimeKey: key, policyRevision: () => state.policy, captureOwner, captureWritable,
    access: guests.admission.access, guest: executor.guest(guests.guest), pruneReshares: guests.lifecycle.effects.pruneReshares, models,
    assertPluginEngineBudget() {},
    delegation: {
      signal: controller.signal, guestAccess: leases.guestAccess, taskAccess: leases.taskAccess, denial: leases.denial, leases: leases.leases,
      fence: executor.factory.fence, locallyProven: leases.locallyProven, invalidate: leases.invalidate, proof: session.delegation.proof,
      prepareAvailability: peer => session.standby.prepare(peer, '', guard),
    },
  };
  const engine = fakeEngine();
  const inbound = createHostProviderShareOwnerInbound({
    live: () => (live() ? shares : null), current: () => !controller.signal.aborted,
    assertCurrent() { if (controller.signal.aborted) throw new Error('stopped'); },
    refuseWhileHeld() { if (state.held) throw new Error('held'); }, businessWriteHold: () => state.held,
    isControllerAuthorized: id => network.has(id),
    pluginEngines: { getMaker: () => null, supportsHostToolsOnly: () => false, isOffered: () => false },
    pluginRemoteUse: { isOfferedToGuests: () => false, isModelTurnedOff: () => false },
    guestHosting: { getMaker: () => engine.maker as never },
  });
  const host = createRemoteAgentHost({
    ...inbound.remoteAgentHostDeps, checkHostedReserve: async () => 'ok' as const, isAgentAvailable: () => true, directGuestExecution: direct.direct,
    captureOwner: () => key() ?? 'held', isOwnerCurrent: owner => owner === key(), runsRoot: path.join(dir, 'remote-agent'),
    purgeHostedTranscripts: async () => {},
  });

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await direct.close();
    executor.close();
    guests.close();
    await lifecycle.stop();
    await guests.settled();
    await host.dispose();
    controller.abort();
  }
  space.stops.push(stop);

  async function receive(from: string, args: unknown[]) {
    if (!link.online || stopped) throw offline();
    const request = parseRemoteAgentRequest(args[0]);
    link.received.push(request.op === 'delegate' ? request.action : request.op);
    if (link.block) await link.block;
    return host.handle(from, args[0]);
  }

  async function converse(peer: string, sessionId: string, model = 'gpt') {
    await inbound.providerShareAccess.ensureKnown(peer).catch(() => {});
    if (!inbound.providerShareAccess.guestAccess(peer)) throw new Error('link refused');
    const runId = randomUUID();
    const started = engine.starts.length;
    await host.handle(peer, { op: 'open', runId, agentKind: 'codex', payload: { json: {
      sessionId, virtualWorkspace: true, workspace: { workingDir: dir, platform: process.platform, shell: 'zsh' },
      options: { providerId: GROUP, model, permissionMode: 'ask', workingDir: dir },
    } } });
    await until(() => engine.starts.length > started, 'conversation start');
    let cursor = 0;
    let received = '';
    async function outcome(callId: string) {
      for (let attempt = 0; attempt < 40; attempt++) {
        const { runs: [run] } = await host.handle(peer, { op: 'poll', runs: [{ runId, cursor }], waitMs: 100 }) as { runs: Array<{ cursor: number; data?: string }> };
        if (run) cursor = run.cursor;
        if (run?.data) received += Buffer.from(run.data, 'base64').toString('utf8');
        const row = received.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
          .find(item => item?.t === 'result' && item.callId === callId);
        if (row?.ok) return;
        if (row) throw new Error(`[${row.error.code}] ${row.error.message}`);
      }
      throw new Error('no outcome for the call');
    }
    return {
      async send(content: string) {
        const callId = randomUUID();
        await host.handle(peer, { op: 'call', runId, callId, method: 'send', payload: { json: [{ type: 'user', content }] } });
        await outcome(callId);
      },
      close: () => host.handle(peer, { op: 'close', runId, mode: 'close', reason: 'navigation' }),
    };
  }

  function connectStandby() {
    return executor.bindStandby({
      owner: 'owner-test', device, signal: controller.signal, check: guard.check, capture: () => guard.check,
      writer: { async transact(_file: string, work: (tx: unknown) => Promise<unknown>) {
        const value = await work({ check: guard.check, signal: controller.signal, committed() {} });
        return { reply: () => value };
      } },
      vault: { routeView: { allowsLegacy: () => true, route: () => null } },
    } as unknown as Parameters<typeof executor.bindStandby>[0]);
  }

  const proof = createHostShareExecutorProof({
    authority, lifecycle: { runtimeKey: key, listSource: () => 'legacy' }, routes: () => ({ allowsLegacy: () => true, route: () => state.encryptedShare || null }),
    executors: executor.executors, deviceId: () => device, complete: () => lifecycle.complete(),
  });
  const computer = {
    device, dir, state, link, authority, loads, warnings, executor, session, direct, guests, ledger, models, inbound, host, engine, gate, stop, receive, converse, connectStandby,
    texts: () => engine.turns.map(row => row.text),
    allowed: (peer: string, sessionId: string) => session.lease.delegation.sessionAllowed(peer, sessionId),
    allocate: (sessionId: string, peer = GUEST, more: Record<string, unknown> = {}) =>
      direct.direct.allocate(peer, { op: 'allocate', sessionId, model: 'gpt', agentKind: 'codex', ...more }),
    prove: () => proof.evidence.executorProof(SHARE),
    saved: () => ledger.reader().listActiveDirectReceiptRoutes(OWNER_SCOPE),
    tokens: () => ledger.reader().memberTokenSnapshot(new Set([SHARE]), GROUP, MEMBER).models.reduce((sum, row) => sum + row.tokens, 0),
  };
  network.set(device, computer);
  await lifecycle.start();
  if (options.recover !== false) await guests.admission.recover();
  return computer;
}

export type ShareComputer = Awaited<ReturnType<typeof shareComputer>>;
