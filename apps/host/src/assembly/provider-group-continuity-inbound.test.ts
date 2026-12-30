import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createProviderGroupExternalLoad } from '../../../desktop/src/main/provider-group/externalLoad.js';
import type { ProviderGroupOwnerScope } from '../../../desktop/src/main/provider-group/runtimeCore.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { createProviderGroupInbound } from '../agent/wave4/providerGroup/inboundCore.js';
import { createHostProviderGroupInbound, type HostProviderGroupInboundDeps } from './provider-group-inbound.js';
import { createHostProviderGroupContinuityInbound, HOST_PROVIDER_GROUP_CONTINUITY_INBOUND_NOTES, type HostProviderGroupContinuityInboundDeps } from './provider-group-continuity-inbound.js';

const hostSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTROLLER = 'controller-1';
const EXECUTOR = 'executor-1';
const DEVICE = { key: 'exec', kind: 'device' as const, agentDeviceId: EXECUTOR, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [DEVICE] };
const OWNER: HostIpcOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const PICK = { action: 'pick', providerId: 'team', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] };
const CAPS = { version: 1, agents: [{ kind: 'claude-code', available: true }], maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 2048, groupContinuity: true };

type Body = { action?: string; op?: string; id?: string; grant?: { id: string; remainingMs: number } };

function world(options: { deps?: Partial<HostProviderGroupContinuityInboundDeps> } = {}) {
  const state = {
    owner: OWNER, ownerKey: 'key-a', held: false, generation: 0, writable: true, alive: true, allowed: true, accessGen: 0,
    epochs: new Map<string, number>(), deviceGens: new Map<string, number>(), providerEpoch: 0, ids: 0,
  };
  const wire: Array<{ peer: string; channel: string; body: Body }> = [];
  const refused: string[] = [];
  const holds = new Map<string, PromiseWithResolvers<unknown>>();
  let holdNext: string | undefined;
  const answer = (body: Body) => body.op === 'caps' ? { ok: true, result: CAPS }
    : body.action === 'continuity-prepare' ? { ok: true, result: { id: body.grant!.id, remainingMs: body.grant!.remainingMs } }
      : { ok: true, result: { ok: true } };
  const link = {
    getSelfDeviceId: () => 'host-1',
    getRemoteLinkCloseEpoch: (id: string) => state.epochs.get(id) ?? 0,
    async invokeUncached(peer: string, channel: string, args: unknown[], preSend: () => void) {
      const body = JSON.parse(JSON.stringify(args[0])) as Body;
      const kind = body.op ?? body.action!;
      try { preSend?.(); } catch (error) { refused.push(kind); throw error; }
      wire.push({ peer, channel, body });
      if (holdNext === kind) {
        holdNext = undefined;
        const box = Promise.withResolvers<unknown>();
        holds.set(kind, box);
        return box.promise;
      }
      return answer(body);
    },
  };
  const adapter = createHostProviderGroupContinuityInbound({
    link: () => link,
    access: {
      generation: () => state.accessGen,
      deviceGeneration: id => state.deviceGens.get(id) ?? 0,
      isControllerAllowed: () => state.allowed,
    },
    providerAccessEpoch: () => state.providerEpoch,
    ownerKey: () => state.ownerKey,
    holdGeneration: () => state.generation,
    isProfileHeld: () => state.held,
    readGroup: group => group === 'team' ? GROUP : null,
    isRemoteAllowed: () => true,
    fastPolicyRequired: () => false,
    executor: { inspect: async () => ({ running: 0, fastPolicyRequired: false }), bindFast: async () => {} },
    newId: () => `grant-${++state.ids}`,
    wall: () => 1_000_000,
    mono: () => 5_000,
    wait: () => ({ done: new Promise<void>(() => {}), cancel() {} }),
    ...options.deps,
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
    captureController: () => () => state.alive,
    readOwner: () => state.owner,
    ownerKey: () => state.ownerKey,
    isBoundaryPending: () => false,
    isProfileHeld: () => state.held,
    holdGeneration: () => state.generation,
    assertWritable() { if (!state.writable) throw Object.assign(new Error('[PRECONDITION_FAILED] writer'), { code: 'PRECONDITION_FAILED' }); },
    isRemoteAllowed: () => true,
    readGroup: group => group === 'team' ? GROUP : null,
    scope: () => scope,
    now: () => 0,
    acceptReportedUsage: async () => true,
    sessionGroup: async () => ({}) as never,
    management: { read: async () => null, write: async () => null },
    bindFastPolicy: async () => {},
    ...(adapter.prepareContinuity ? { prepareContinuity: adapter.prepareContinuity } : {}),
    ...(adapter.continuity ? { continuity: adapter.continuity } : {}),
  });
  const send = (raw: unknown, controller = CONTROLLER) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: controller, channel: PROVIDER_GROUP_REMOTE_CHANNEL } as never, () => inbound.handler.handle(controller, raw));
  const sentOf = (kind: string) => wire.filter(row => (row.body.op ?? row.body.action) === kind);
  return {
    state, wire, refused, adapter, send, sentOf,
    hold(kind: string) { holdNext = kind; },
    release(kind: string) {
      const box = holds.get(kind)!;
      holds.delete(kind);
      box.resolve(answer(wire.findLast(row => (row.body.op ?? row.body.action) === kind)!.body));
    },
  };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('normal path through the inbound core: the pick carries a grant the executor acknowledged, sent through the uncached port', async () => {
  const w = world();
  const reply = await w.send(PICK) as { kind: string; continuity?: { id: string; remainingMs: number } };
  assert.equal(reply.kind, 'member');
  assert.equal(reply.continuity?.id, 'grant-1');
  assert.deepEqual(w.wire.map(row => row.body.op ?? row.body.action), ['caps', 'continuity-prepare']);
  assert.ok(w.wire.every(row => row.peer === EXECUTOR));
  assert.equal(w.wire[1]!.channel, PROVIDER_GROUP_REMOTE_CHANNEL);
});

const RACES: Array<[string, (state: ReturnType<typeof world>['state']) => void, 'reject' | 'plain']> = [
  ['a hold starts', state => { state.held = true; }, 'reject'],
  ['the hold generation moves', state => { state.generation += 1; }, 'plain'],
  ['the writer is lost', state => { state.writable = false; }, 'plain'],
  ['remote control for the controller is revoked', state => { state.allowed = false; }, 'plain'],
  ['the controller link closes and reopens', state => { state.epochs.set(CONTROLLER, 1); }, 'plain'],
  ['the account switches', state => { state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 }; state.ownerKey = 'key-b'; }, 'reject'],
  ['the share permission epoch moves', state => { state.providerEpoch += 1; }, 'plain'],
];

for (const [label, mutate, outcome] of RACES) {
  test(`race: when ${label} while the executor answers caps, no grant is written and the pick carries none`, async () => {
    const w = world();
    w.hold('caps');
    const pending = w.send(PICK);
    await tick(); await tick();
    assert.equal(w.sentOf('caps').length, 1);
    mutate(w.state);
    w.release('caps');
    if (outcome === 'reject') await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    else assert.equal((await pending as { continuity?: unknown }).continuity, undefined);
    assert.deepEqual(w.sentOf('continuity-prepare'), []);
  });
}

test('a hold or owner retirement revokes every delivered grant at once, without waiting for the next pick', async () => {
  const w = world();
  assert.equal((await w.send(PICK) as { continuity?: { id: string } }).continuity?.id, 'grant-1');
  w.adapter.invalidateAll();
  assert.deepEqual(w.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
  assert.equal((await w.send(PICK) as { continuity?: { id: string } }).continuity?.id, 'grant-2');
  const grant = { id: 'g7', group: 'team', controller: 'third-1', providerId: 'anthropic', agentKind: 'claude-code', model: 'm', fastPolicyRequired: false, remainingMs: 60_000 };
  await w.send({ action: 'continuity-prepare', grant });
  const inspect = { action: 'continuity-inspect', id: 'g7', ownerDeviceId: CONTROLLER, sessionId: 's1' };
  assert.deepEqual(await w.send(inspect, 'third-1'), { id: 'g7', remainingMs: 60_000, running: 0 });
  w.adapter.invalidateAll();
  await assert.rejects(w.send(inspect, 'third-1'), /ACCESS_REVOKED/);
});

test('late reply: a grant acknowledged after a hold started is revoked and never reaches the controller', async () => {
  const w = world();
  w.hold('continuity-prepare');
  const pending = w.send(PICK);
  await tick(); await tick(); await tick();
  assert.equal(w.sentOf('continuity-prepare').length, 1);
  w.state.held = true;
  w.release('continuity-prepare');
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(w.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
});

test('executor side through the inbound core: prepare is refused under hold, revoke still lands, missing ports keep refusing', async () => {
  const w = world();
  const grant = { id: 'g9', group: 'team', controller: 'third-1', providerId: 'anthropic', agentKind: 'claude-code', model: 'm', fastPolicyRequired: false, remainingMs: 60_000 };
  assert.deepEqual(await w.send({ action: 'continuity-prepare', grant }), { id: 'g9', remainingMs: 60_000 });
  w.state.held = true;
  await assert.rejects(w.send({ action: 'continuity-prepare', grant: { ...grant, id: 'g10' } }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await w.send({ action: 'continuity-revoke', id: 'g9' }), { ok: true });

  for (const missing of [{ access: undefined }, { providerAccessEpoch: undefined }, { fastPolicyRequired: undefined }] as const) {
    const bare = world({ deps: missing as Partial<HostProviderGroupContinuityInboundDeps> });
    assert.equal(bare.adapter.prepareContinuity, undefined);
    const reply = await bare.send(PICK) as { kind: string; continuity?: unknown };
    assert.equal(reply.continuity, undefined);
    assert.deepEqual(bare.wire, []);
  }
  for (const missing of [{ access: undefined }, { providerAccessEpoch: undefined }, { executor: undefined }] as const) {
    const bare = world({ deps: missing as Partial<HostProviderGroupContinuityInboundDeps> });
    assert.equal(bare.adapter.continuity, undefined);
    await assert.rejects(bare.send({ action: 'continuity-prepare', grant }), { code: 'UNSUPPORTED_CAPABILITY' });
  }
  const offline = world({ deps: { link: () => null } });
  assert.equal((await offline.send(PICK) as { continuity?: unknown }).continuity, undefined);
});

test('stays dormant: nothing in production loads the adapter, the cores have no timers or IPC, and the inbound assembly on main passes no continuity', async () => {
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); }
      else if (/\.(ts|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) sources.push(full);
    }
  };
  walk(hostSrc);
  const rel = (file: string) => path.relative(hostSrc, file).split(path.sep).join('/');
  const users = (pattern: RegExp) => sources.filter(file => pattern.test(fs.readFileSync(file, 'utf8'))).map(rel).sort();
  assert.deepEqual(users(/provider-group-continuity-ports\.js/), [
    'assembly/provider-group-owner.ts',
    'assembly/provider-group/provider-group-host.ts',
  ]);
  assert.deepEqual(users(/provider-group-continuity-inbound\.js/), ['assembly/provider-group-continuity-ports.ts']);
  assert.deepEqual(users(/continuityPortsCore\.js/), ['assembly/provider-group-continuity-ports.ts']);
  assert.deepEqual(users(/continuityExecutorGateCore\.js/), ['assembly/provider-group-continuity-inbound.ts']);
  assert.deepEqual(users(/continuityGrantCore\.js/), [
    'agent/wave4/providerGroup/continuityExecutorGateCore.ts', 'agent/wave4/providerGroup/inboundCore.ts', 'assembly/provider-group-continuity-inbound.ts',
    'assembly/provider-group-continuity-ports.ts',
  ]);
  for (const file of ['agent/wave4/providerGroup/inboundCore.ts', 'agent/wave4/providerGroup/continuityExecutorGateCore.ts']) {
    assert.match(fs.readFileSync(path.join(hostSrc, file), 'utf8'), /import type \{[^}]*\} from '\.\/continuityGrantCore\.js'/, file);
  }
  for (const file of ['agent/wave4/providerGroup/continuityGrantCore.ts', 'agent/wave4/providerGroup/continuityExecutorGateCore.ts', 'assembly/provider-group-continuity-inbound.ts',
    'agent/wave4/providerGroup/continuityPortsCore.ts', 'assembly/provider-group-continuity-ports.ts']) {
    const text = fs.readFileSync(path.join(hostSrc, file), 'utf8');
    assert.doesNotMatch(text, /setTimeout\(|setInterval\(|ipcMain|from 'electron'|HOST_IPC_ENTRIES|setProviderGroupRemoteHandler\(/, file);
  }
  assert.deepEqual(users(/provider-group-inbound\.js/), []);
  const inbound = createHostProviderGroupInbound({ readLocalReservePercent: () => 0, 
    lifetime: new AbortController().signal, localDeviceId: () => 'host-1', sameAccount: () => true, captureController: () => () => true,
    readOwner: () => OWNER, ownerKey: () => 'key-a', isBoundaryPending: () => false, isProfileHeld: () => false, holdGeneration: () => 0,
    assertWritable() {}, isRemoteAllowed: () => true, readGroup: group => group === 'team' ? GROUP : null, now: () => 0,
    scope: () => ({
      router: { async pick() { return { kind: 'member', member: DEVICE, label: 'Executor' }; } }, externalLoad: { recordPick() {} }, isCurrent: () => true,
    }) as unknown as ProviderGroupOwnerScope,
    acceptReportedUsage: async () => true, sessionGroup: async () => ({}) as never, bindFastPolicy: async () => {},
    writes: { captureLinked: () => async () => ({}) as never }, accounts: { executeLinked: async () => ({ ok: true }) as never },
    reads: {} as HostProviderGroupInboundDeps['reads'],
  });
  const send = (raw: unknown) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: CONTROLLER, channel: PROVIDER_GROUP_REMOTE_CHANNEL } as never, () => inbound.handler.handle(CONTROLLER, raw));
  const reply = await send(PICK) as { kind: string; continuity?: unknown };
  assert.equal(reply.kind, 'member');
  assert.equal(reply.continuity, undefined);
  for (const action of ['continuity-prepare', 'continuity-admit', 'continuity-revoke', 'continuity-inspect']) {
    await assert.rejects(send({ action, id: 'g1' }), { code: 'UNSUPPORTED_CAPABILITY' }, action);
  }
  await inbound.close();
  assert.ok(HOST_PROVIDER_GROUP_CONTINUITY_INBOUND_NOTES.dormant.includes('休眠'));
});
