import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey, beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createRemoteControlAccess } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createProviderGroupExternalLoad } from '../../../desktop/src/main/provider-group/externalLoad.js';
import type { ProviderGroupOwnerScope } from '../../../desktop/src/main/provider-group/runtimeCore.js';
import { hostSessionIdFor } from '../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import {
  continuityAccess, continuityProviderEpoch, continuityRemoteAllowed, createProviderGroupContinuityInspect,
} from '../agent/wave4/providerGroup/continuityPortsCore.js';
import { createProviderGroupInbound } from '../agent/wave4/providerGroup/inboundCore.js';
import {
  createHostProviderGroupContinuity, createHostProviderGroupContinuityHoldHooks, HOST_PROVIDER_GROUP_CONTINUITY_PORTS_NOTES,
  type HostProviderGroupContinuitySources,
} from './provider-group-continuity-ports.js';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'group-continuity-ports-'));
configureUserDataDir(profile);
test.after(() => { fs.rmSync(profile, { recursive: true, force: true }); });

const CONTROLLER = 'controller-1';
const EXECUTOR = 'executor-1';
const ORIGIN = 'owner-computer';
const DEVICE = { key: 'exec', kind: 'device' as const, agentDeviceId: EXECUTOR, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const LOCAL_B = { key: 'local-b', kind: 'local' as const, agentDeviceId: null, providerId: 'codex-sub', limit: 4, weight: 1, paused: false };
const REMOTE_ONLY = { key: 'exec-2', kind: 'device' as const, agentDeviceId: 'executor-2', providerId: 'remote-only', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [DEVICE, LOCAL, LOCAL_B, REMOTE_ONLY] };
const PICK = { action: 'pick', providerId: 'team', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] };
const CAPS = { version: 1, agents: [{ kind: 'claude-code', available: true }], maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 2048, groupContinuity: true };
const MODEL = { id: 'claude-sonnet-4-5', name: 'Sonnet', mode: 'chat' };
const PROVIDER = { id: 'anthropic', name: 'Anthropic', connected: true, suspended: false, source: 'builtin', models: { 'claude-code': [MODEL] } } as unknown as ProviderView;
const GRANT = { id: 'g-1', group: 'team', controller: CONTROLLER, providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-4-5', fastPolicyRequired: true, remainingMs: 60_000 };

type Body = { action?: string; op?: string; id?: string; grant?: { id: string; remainingMs: number } };
type Sent = { link: string; peer: string; channel: string; body: Body; uncached: unknown; preSend: string; ownerKey: string; held: boolean };

function controlLink(name: string, state: { epochs: Map<string, number> }, record: (row: Omit<Sent, 'ownerKey' | 'held'>) => void,
  options: { access?: boolean; queue?: Array<() => void> } = {}) {
  const settings = { remoteControlEnabled: true, remoteControlRevocationVersion: 0, revokedControllers: [] as string[], controllerRevocationVersions: {} as Record<string, number> };
  const access = createRemoteControlAccess({ readDeviceLinkSettings: () => settings as never });
  access.syncRemoteControlAccessGeneration();
  const closed = new Set<(deviceId: string) => void>();
  const answer = (body: Body) => body.op === 'caps' ? { ok: true, result: CAPS }
    : body.action === 'continuity-prepare' ? { ok: true, result: { id: body.grant!.id, remainingMs: body.grant!.remainingMs } }
      : { ok: true, result: { ok: true } };
  const link = {
    getSelfDeviceId: () => 'host-1',
    getRemoteLinkCloseEpoch: (id: string) => state.epochs.get(id) ?? 0,
    onRemoteLinkClosed(listener: (deviceId: string) => void) { closed.add(listener); return () => { closed.delete(listener); }; },
    ...(options.access === false ? {} : { remoteControlAccess: Object.freeze({
      generation: access.remoteControlAccessGeneration, deviceGeneration: access.deviceAccessGeneration,
      isControllerAllowed: access.isControllerAccessAllowed, onChanged: access.onRemoteControlAccessChanged,
    }) }),
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], preSend?: () => void, uncached?: boolean) {
      const body = JSON.parse(JSON.stringify(args[0])) as Body;
      const write = () => {
        preSend?.();
        record({ link: name, peer, channel, body, uncached, preSend: typeof preSend });
        return answer(body);
      };
      if (!options.queue) return write();
      return await new Promise((resolve, reject) => { options.queue!.push(() => { try { resolve(write()); } catch (error) { reject(error); } }); });
    },
  };
  return { link, settings, access, closeLink: (deviceId: string) => { for (const listener of [...closed]) listener(deviceId); } };
}

function providerAccess() {
  const listeners = new Set<(providerId: string) => void>();
  const epochs = new Map<string, number>();
  const store = {
    allowed: true,
    remoteProviderAccessEpoch: (id: string) => `epoch-${epochs.get(id) ?? 0}`,
    isRemoteProviderInvocationAllowed: () => store.allowed,
    onRemoteProviderAccessChanged(listener: (providerId: string) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    change(id: string) { epochs.set(id, (epochs.get(id) ?? 0) + 1); for (const listener of [...listeners]) listener(id); },
    listeners,
  };
  return store;
}

interface WorldOptions {
  access?: boolean;
  queue?: Array<() => void>;
  providerStore?: boolean;
  real?: { held(): boolean; generation(): number };
  realOwner?: boolean;
  sources?: Partial<HostProviderGroupContinuitySources>;
}

function world(options: WorldOptions = {}) {
  const state = {
    ownerKey: 'key-a', held: false, generation: 0, writable: true, epochs: new Map<string, number>(), running: new Map([['anthropic', 2]]) as Map<string, number> | null,
    providers: [PROVIDER] as ProviderView[], group: GROUP as ProviderGroupConfig | null,
  };
  const ownerKey = options.realOwner ? activeOwnerScopeKey : () => state.ownerKey;
  const held = options.real ? options.real.held : () => state.held;
  const generation = options.real ? options.real.generation : () => state.generation;
  const sent: Sent[] = [];
  const record = (row: Omit<Sent, 'ownerKey' | 'held'>) => { sent.push({ ...row, ownerKey: ownerKey(), held: held() }); };
  const links = { a: controlLink('a', state, record, options), b: controlLink('b', state, record) };
  let current: typeof links.a | null = links.a;
  const stores = { a: providerAccess(), b: providerAccess() };
  let store: ReturnType<typeof providerAccess> | null = options.providerStore === false ? null : stores.a;
  const groupListeners = new Set<(providerId: string) => void>();
  const writes: string[] = [];
  const fast = { received: [] as unknown[], receive: [] as unknown[], suppress: [] as unknown[], fail: false };
  const hooks = createHostProviderGroupContinuityHoldHooks();
  const ownerListeners = new Set<() => void>();
  const continuity = createHostProviderGroupContinuity({
    deviceLink: () => current?.link ?? null,
    remoteProviderAccess: () => store,
    isProfileHeld: held,
    holdGeneration: generation,
    storage: {
      groups: {
        readProviderGroup: id => id === 'team' ? state.group : null,
        onProviderGroupChanged(listener) { groupListeners.add(listener); return () => { groupListeners.delete(listener); }; },
      },
      async withWriter(task) { writes.push('enter'); try { return await task(); } finally { writes.push('leave'); } },
    },
    listProviders: async () => state.providers,
    readRunningTurns: () => state.running,
    holdHooks: hooks,
    ...(options.realOwner ? {} : {
      ownerKey,
      onOwnerChanging(listener) { ownerListeners.add(listener); return () => { ownerListeners.delete(listener); }; },
      captureScope: () => { const owner = state.ownerKey; return () => { if (state.ownerKey !== owner) throw new Error('[PRECONDITION_FAILED] owner'); }; },
    }),
    catalog: () => ({ providers: [{ id: 'team', auth: { method: 'api-key' } }, { id: 'anthropic', auth: { method: 'oauth', native: 'claude' } }] as never }),
    fastPolicy: {
      received: (origin, group) => { fast.received.push([origin, group]); return { revision: 3, allowFast: true }; },
      async receive(...args) { fast.receive.push(args); if (fast.fail) throw new Error('write failed'); return { revision: 3, allowFast: true }; },
      suppress: (...args) => { fast.suppress.push(args); },
    },
    newId: (() => { let n = 0; return () => `grant-${++n}`; })(),
    wall: () => 1_000_000,
    mono: () => 5_000,
    wait: () => ({ done: new Promise<void>(() => {}), cancel() {} }),
    ...options.sources,
  });
  const externalLoad = createProviderGroupExternalLoad({ now: () => 0 });
  const scope = {
    router: { async pick(input: { onPicked?: (key: string) => void }) { input.onPicked?.('exec'); return { kind: 'member', member: DEVICE, label: 'Executor' }; } },
    externalLoad, isCurrent: () => true,
  } as unknown as ProviderGroupOwnerScope;
  const inbound = createProviderGroupInbound({ readLocalReservePercent: () => 0, 
    lifetime: new AbortController().signal,
    localDeviceId: () => 'host-1',
    sameAccount: () => true,
    captureController: () => () => true,
    readOwner: options.realOwner ? getActiveDataOwnerPushStamp : () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
    ownerKey,
    isBoundaryPending: options.realOwner ? isAppSessionBoundaryPending : () => false,
    isProfileHeld: held,
    holdGeneration: generation,
    assertWritable() { if (!state.writable) throw Object.assign(new Error('[PRECONDITION_FAILED] writer'), { code: 'PRECONDITION_FAILED' }); },
    isRemoteAllowed: () => true,
    readGroup: group => group === 'team' ? state.group : null,
    scope: () => scope,
    now: () => 0,
    acceptReportedUsage: async () => true,
    sessionGroup: async () => ({}) as never,
    management: { read: async () => null, write: async () => null },
    bindFastPolicy: async () => {},
    runningTurns: continuity.runningTurns,
    ...(continuity.prepareContinuity ? { prepareContinuity: continuity.prepareContinuity } : {}),
    ...(continuity.continuity ? { continuity: continuity.continuity } : {}),
  });
  const send = (raw: unknown, controller = CONTROLLER) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: controller, channel: PROVIDER_GROUP_REMOTE_CHANNEL } as never, () => inbound.handler.handle(controller, raw));
  const kinds = () => sent.map(row => row.body.op ?? row.body.action);
  return {
    state, sent, kinds, continuity, send, links, stores, writes, fast, hooks,
    useLink(next: 'a' | 'b' | null) { current = next ? links[next] : null; },
    useStore(next: 'a' | 'b' | null) { store = next ? stores[next] : null; },
    changeGroup(id: string) { for (const listener of [...groupListeners]) listener(id); },
    changeOwner() { for (const listener of [...ownerListeners]) listener(); },
    groupListeners, ownerListeners,
  };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('the factory wires every continuity send through invokeRemoteWorker with the request gate and the result cache off', async () => {
  const w = world();
  const off = w.continuity.attach();
  const reply = await w.send(PICK) as { kind: string; continuity?: { id: string } };
  assert.equal(reply.continuity?.id, 'grant-1');
  assert.deepEqual(w.kinds(), ['caps', 'continuity-prepare']);
  assert.ok(w.sent.every(row => row.uncached === true && row.preSend === 'function' && row.link === 'a'));
  w.changeGroup('team');
  assert.deepEqual(w.kinds().at(-1), 'continuity-revoke');
  assert.equal(w.sent.at(-1)!.uncached, true);
  off();
});

test('without the link access reads, or with the controller revoked on that access instance, no grant is written', async () => {
  const bare = world({ access: false });
  const out = await bare.send(PICK) as { kind: string; continuity?: unknown };
  assert.equal(out.kind, 'member');
  assert.equal(out.continuity, undefined);
  assert.deepEqual(bare.kinds().filter(kind => kind === 'continuity-prepare'), []);
  const revoked = world();
  revoked.links.a.settings.revokedControllers.push(CONTROLLER);
  assert.equal((await revoked.send(PICK) as { continuity?: unknown }).continuity, undefined);
  assert.deepEqual(revoked.kinds().filter(kind => kind === 'continuity-prepare'), []);
});

test('access changes on the same instance invalidate: one device retires its grants, a global change retires all', async () => {
  const w = world();
  w.continuity.attach();
  await w.send(PICK);
  w.links.a.access.bumpDeviceAccessGeneration('someone-else');
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 0);
  w.links.a.access.bumpDeviceAccessGeneration(EXECUTOR);
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 1);
  await w.send(PICK);
  w.links.a.settings.remoteControlEnabled = false;
  w.links.a.access.syncRemoteControlAccessGeneration();
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 2);
  await w.send(PICK);
  w.links.a.closeLink(CONTROLLER);
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 3);
});

test('the remote provider permission store gives the epoch and its change notice; no store means no grant', async () => {
  const none = world({ providerStore: false });
  assert.equal((await none.send(PICK) as { continuity?: unknown }).continuity, undefined);
  assert.deepEqual(none.kinds().filter(kind => kind === 'continuity-prepare'), []);
  const w = world();
  w.continuity.attach();
  await w.send(PICK);
  w.stores.a.change('other');
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 0);
  w.stores.a.change('team');
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 1);
  w.stores.a.allowed = false;
  assert.equal((await w.send(PICK) as { continuity?: unknown }).continuity, undefined);
});

test('a rebuilt link or permission store moves the subscriptions and retires grants made before the swap', async () => {
  const w = world();
  w.continuity.attach();
  await w.send(PICK);
  w.useStore('b');
  w.useLink('b');
  await w.send(PICK);
  await flush();
  assert.equal(w.stores.a.listeners.size, 0);
  assert.equal(w.stores.b.listeners.size, 1);
  const revokes = w.kinds().filter(kind => kind === 'continuity-revoke').length;
  assert.ok(revokes >= 1);
  w.links.a.access.bumpDeviceAccessGeneration(EXECUTOR);
  w.stores.a.change('team');
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, revokes);
  assert.ok(w.sent.filter(row => row.body.action === 'continuity-prepare').at(-1)!.link === 'b');
});

test('release takes every subscription down and close stops further grants', async () => {
  const w = world();
  const off = w.continuity.attach();
  assert.equal(w.continuity.attach(), off);
  await w.send(PICK);
  off();
  assert.equal(w.groupListeners.size, 0);
  assert.equal(w.ownerListeners.size, 0);
  assert.equal(w.stores.a.listeners.size, 0);
  w.changeGroup('team');
  w.stores.a.change('team');
  w.links.a.access.bumpDeviceAccessGeneration(EXECUTOR);
  w.hooks.beforeProfileHold();
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 0);
  w.continuity.close();
  assert.equal(w.kinds().filter(kind => kind === 'continuity-revoke').length, 1);
  assert.equal((await w.send(PICK) as { continuity?: unknown }).continuity, undefined);
});

test('queued send: the gate still runs in the request context, so the pick carries the grant', async () => {
  const queue: Array<() => void> = [];
  const w = world({ queue });
  const reply = w.send(PICK) as Promise<{ continuity?: { id: string } }>;
  for (let i = 0; i < 20 && w.kinds().length < 2; i++) {
    await flush();
    for (const write of queue.splice(0)) write();
  }
  assert.equal((await reply).continuity?.id, 'grant-1');
  assert.deepEqual(w.kinds(), ['caps', 'continuity-prepare']);
});

test('queued send: losing permission while the write waits in the queue still refuses it', async () => {
  for (const lose of [
    (w: ReturnType<typeof world>) => { w.links.a.settings.revokedControllers.push(CONTROLLER); },
    (w: ReturnType<typeof world>) => { w.state.writable = false; },
    (w: ReturnType<typeof world>) => { w.state.generation += 1; },
  ]) {
    const queue: Array<() => void> = [];
    const w = world({ queue });
    const reply = w.send(PICK) as Promise<{ continuity?: unknown }>;
    for (let i = 0; i < 20 && !queue.some(Boolean); i++) await flush();
    for (const write of queue.splice(0)) write();
    for (let i = 0; i < 20 && queue.length === 0; i++) await flush();
    lose(w);
    for (const write of queue.splice(0)) write();
    const out = await reply.catch(() => ({ continuity: undefined }));
    assert.equal(out.continuity, undefined);
    assert.deepEqual(w.kinds(), ['caps']);
  }
});

test('hold order: beforeProfileHold runs before holdForDesktop marks the hold, revoking grants while held is still false', async () => {
  const hooks = createHostProviderGroupContinuityHoldHooks();
  const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} } });
  const w = world({ real: { held: () => queue.isHeldForDesktop(), generation: () => queue.profileHoldGeneration() }, sources: { holdHooks: hooks } });
  w.continuity.attach();
  try {
    await w.send(PICK);
    await w.send({ ...PICK, model: 'claude-opus-4-1' });
    assert.equal(queue.profileHoldGeneration(), 0);
    hooks.beforeProfileHold();
    queue.holdForDesktop('desktop opened');
    const revokes = w.sent.filter(row => row.body.action === 'continuity-revoke');
    assert.equal(revokes.length, 2);
    assert.ok(revokes.every(row => row.held === false));
    assert.equal(queue.isHeldForDesktop(), true);
    assert.equal(queue.profileHoldGeneration(), 1);
    hooks.beforeProfileHold();
    queue.holdForDesktop('again');
    assert.equal(w.sent.filter(row => row.body.action === 'continuity-revoke').length, 2);
    await assert.rejects(w.send(PICK), { code: 'PRECONDITION_FAILED' });
  } finally {
    w.continuity.close();
    await queue.dispose();
  }
});

test('owner order: the real app session boundary and commit run the revoke while the old owner key is still current', async () => {
  commitVolatileAppSession('cloud', 'owner-a', true);
  const w = world({ realOwner: true });
  w.continuity.attach();
  try {
    await w.send(PICK);
    const before = activeOwnerScopeKey();
    const release = beginAppSessionBoundary();
    w.state.writable = false;
    const revokes = w.sent.filter(row => row.body.action === 'continuity-revoke');
    assert.equal(revokes.length, 1);
    assert.equal(revokes[0]!.ownerKey, before);
    commitVolatileAppSession('cloud', 'owner-b');
    release();
    assert.notEqual(activeOwnerScopeKey(), before);
    w.state.writable = true;
    await w.send(PICK);
    const prepared = activeOwnerScopeKey();
    commitVolatileAppSession('cloud', 'owner-c');
    const last = w.sent.filter(row => row.body.action === 'continuity-revoke');
    assert.equal(last.length, 2);
    assert.equal(last[1]!.ownerKey, prepared);
  } finally {
    w.continuity.close();
    commitVolatileAppSession('signed-out', null, true);
  }
});

test('executor admission inspects the live provider list and binds the fast policy through the shared group writer', async () => {
  const w = world();
  assert.deepEqual(await w.send({ action: 'continuity-prepare', grant: GRANT }, ORIGIN), { id: 'g-1', remainingMs: 60_000 });
  const admit = { action: 'continuity-admit', id: 'g-1', ownerDeviceId: ORIGIN, sessionId: 's9' };
  const reply = await w.send(admit) as { running: number };
  assert.equal(reply.running, 2);
  assert.deepEqual(w.writes, ['enter', 'leave']);
  assert.equal(w.fast.receive.length, 1);
  const [origin, command, self, , , cached] = w.fast.receive[0] as [string, { group: string; revision: number; allowFast: boolean; binding: unknown }, string, unknown, unknown, boolean];
  assert.equal(origin, ORIGIN);
  assert.deepEqual(command, { group: 'team', revision: 3, allowFast: true, binding: { sessionId: 's9', controllerDeviceId: CONTROLLER } });
  assert.equal(self, 'host-1');
  assert.equal(cached, true);
  w.fast.fail = true;
  await w.send({ ...admit, sessionId: 's10' });
  assert.deepEqual(w.fast.suppress, [[hostSessionIdFor(CONTROLLER, 's10'), ORIGIN, 'team']]);
});

test('executor inspection refuses when load cannot be read, the provider is gone or remote use is off', async () => {
  const cases: Array<(w: ReturnType<typeof world>) => void> = [
    w => { w.state.running = null; },
    w => { w.state.providers = []; },
    w => { w.state.providers = [{ ...PROVIDER, connected: false } as ProviderView]; },
    w => { w.state.providers = [{ ...PROVIDER, suspended: true } as ProviderView]; },
    w => { w.stores.a.allowed = false; },
  ];
  for (const breakIt of cases) {
    const w = world();
    await w.send({ action: 'continuity-prepare', grant: GRANT }, ORIGIN);
    breakIt(w);
    await assert.rejects(w.send({ action: 'continuity-inspect', id: 'g-1', ownerDeviceId: ORIGIN, sessionId: 's1' }, ORIGIN));
  }
});

test('running turns come back per provider or per group and read as null, never 0, when the source fails', async () => {
  const w = world();
  assert.deepEqual(await w.continuity.runningTurns(), new Map([['anthropic', 2]]));
  assert.equal(await w.continuity.runningTurnsFor('anthropic'), 2);
  assert.equal(await w.continuity.runningTurnsFor('idle-provider'), 0);
  w.state.running = new Map([['anthropic', 2], ['codex-sub', 3], ['remote-only', 7]]);
  assert.equal(await w.continuity.runningTurnsFor('team'), 5);
  w.state.running = null;
  assert.equal(await w.continuity.runningTurns(), null);
  assert.equal(await w.continuity.runningTurnsFor('team'), null);
  assert.equal(await w.continuity.runningTurnsFor('anthropic'), null);
  const thrown = world({ sources: { readRunningTurns: () => { throw new Error('boom'); } } });
  assert.equal(await thrown.continuity.runningTurns(), null);
  const rejected = world({ sources: { readRunningTurns: async () => { throw new Error('boom'); } } });
  assert.equal(await rejected.continuity.runningTurnsFor('anthropic'), null);
  const wrong = world({ sources: { readRunningTurns: (() => ({ anthropic: 1 })) as never } });
  assert.equal(await wrong.continuity.runningTurns(), null);
  const missing = world({ sources: { readRunningTurns: () => undefined } });
  assert.equal(await missing.continuity.runningTurns(), null);
});

test('the notes say where hold and owner changes are caught before they take effect', () => {
  assert.match(HOST_PROVIDER_GROUP_CONTINUITY_PORTS_NOTES.hold, /beforeProfileHold/);
  assert.match(HOST_PROVIDER_GROUP_CONTINUITY_PORTS_NOTES.owner, /onAppSessionInvalidated/);
});

test('a rebuilt permission store alone retires grants captured on the old one, even when its epochs read the same', async () => {
  const w = world();
  w.continuity.attach();
  await w.send(PICK);
  assert.equal(w.stores.a.remoteProviderAccessEpoch('team'), w.stores.b.remoteProviderAccessEpoch('team'));
  w.useStore('b');
  const reply = await w.send(PICK) as { continuity?: { id: string } };
  await flush();
  assert.equal(reply.continuity?.id, 'grant-2');
  assert.deepEqual(w.kinds().filter(kind => kind?.startsWith('continuity')), ['continuity-prepare', 'continuity-revoke', 'continuity-prepare']);
});

test('the fast policy need comes from the shared subscription rule on the active catalog', async () => {
  const { supportsSubscriptionFastPolicy } = await import('@cindy/model-providers');
  const rows = [{ id: 'anthropic', auth: { method: 'oauth', native: 'claude' } }, { id: 'anthropic', auth: { method: 'api-key' } }];
  for (const row of rows) {
    const w = world({ sources: { catalog: () => ({ providers: [row] as never }) } });
    await w.send({ action: 'continuity-prepare', grant: { ...GRANT, fastPolicyRequired: false } }, ORIGIN);
    await w.send({ action: 'continuity-admit', id: 'g-1', ownerDeviceId: ORIGIN, sessionId: 's1' });
    assert.equal(w.fast.receive.length, supportsSubscriptionFastPolicy(row as never) ? 1 : 0);
  }
});

test('executor inspection checks the owner again after each wait', async () => {
  for (const at of ['list', 'running'] as const) {
    let owner = 'key-a';
    let loads = 0;
    const inspect = createProviderGroupContinuityInspect({
      captureScope: () => { const start = owner; return () => { if (owner !== start) throw new Error('[PRECONDITION_FAILED] owner changed'); }; },
      listProviders: async () => { if (at === 'list') owner = 'key-b'; return [PROVIDER]; },
      isRemoteAllowed: () => true,
      runningTurns: async () => { loads++; if (at === 'running') owner = 'key-b'; return new Map([['anthropic', 1]]); },
      fastPolicyRequired: () => false,
    });
    await assert.rejects(inspect(GRANT as never), /owner changed/);
    assert.equal(loads, at === 'list' ? 0 : 1);
  }
});

test('a link rebuilt with no further pick still retires grants made on the old link at the next read', async () => {
  const w = world();
  w.continuity.attach();
  await w.send(PICK);
  w.useLink('b');
  await w.send({ action: 'continuity-prepare', grant: GRANT }, ORIGIN);
  await flush();
  const revokes = w.sent.filter(row => row.body.action === 'continuity-revoke');
  assert.equal(revokes.length, 1);
  assert.equal(revokes[0]!.link, 'b');
});

test('each port refuses on its own when its source is missing', () => {
  const access = continuityAccess(() => null);
  assert.equal(access.isControllerAllowed(CONTROLLER), false);
  assert.ok(Number.isNaN(access.generation()));
  assert.ok(Number.isNaN(access.deviceGeneration(CONTROLLER)));
  assert.equal(continuityRemoteAllowed(() => null)('team'), false);
  const epoch = continuityProviderEpoch(() => null)('team');
  assert.ok(typeof epoch === 'number' && Number.isNaN(epoch));
});
