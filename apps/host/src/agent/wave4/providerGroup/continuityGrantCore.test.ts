import assert from 'node:assert/strict';
import test from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import { GROUP_CONTINUITY_MS } from '../../../../../desktop/src/shared/providerGroupContinuity.js';
import {
  createProviderGroupContinuityGrants, type ProviderGroupContinuityGate, type ProviderGroupContinuityPickRequest, type ProviderGroupContinuityReply,
} from './continuityGrantCore.js';

const CONTROLLER = 'controller-1';
const TARGET = 'executor-1';
const MEMBER = { key: 'exec', kind: 'device', agentDeviceId: TARGET, providerId: 'anthropic', limit: 2, weight: 1, paused: false } as ProviderGroupMember;
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [MEMBER] };
const REQUEST = { action: 'pick', providerId: 'team', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] } as unknown as ProviderGroupContinuityPickRequest;
const CAPS = { version: 1, agents: [{ kind: 'claude-code', available: true }], maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 2048, groupContinuity: true };

type Body = { action?: string; op?: string; id?: string; grant?: { id: string; remainingMs: number } };
type Step = (body: Body) => void;

function deferred<T>() {
  const box = Promise.withResolvers<T>();
  return box;
}

function harness() {
  const state = {
    owner: 'owner-a', hold: 0, held: false, route: true, device: true, self: 'host-1' as string | null, group: GROUP as ProviderGroupConfig | null,
    allowed: true, gate: true, wall: 1_000_000, mono: 5_000, ids: 0,
  };
  const wire: Array<{ target: string; channel: string; body: Body }> = [];
  const refusedBeforeWrite: Array<{ channel: string; action: string | undefined }> = [];
  const holds = new Map<string, ReturnType<typeof deferred<ProviderGroupContinuityReply>>>();
  const waits: Array<{ fire(): void; cancelled: boolean }> = [];
  let onWire: Step | undefined;
  let holdNext: string | undefined;
  const delays = new Map<string, PromiseWithResolvers<void>>();
  let delayNext: string | undefined;
  let inspectReply: ((body: Body) => ProviderGroupContinuityReply) | undefined;
  let capsReply: ProviderGroupContinuityReply = { ok: true, result: CAPS };
  const answer = (body: Body): ProviderGroupContinuityReply => {
    if (body.op === 'caps') return capsReply;
    if (body.action === 'continuity-prepare') return { ok: true, result: { id: body.grant!.id, remainingMs: body.grant!.remainingMs } };
    if (body.action === 'continuity-inspect') return inspectReply?.(body) ?? { ok: true, result: { id: body.id, remainingMs: 60_000 } };
    return { ok: true, result: { ok: true } };
  };
  const grants = createProviderGroupContinuityGrants({
    selfDeviceId: () => state.self,
    ownerKey: () => state.owner,
    holdGeneration: () => state.hold,
    isProfileHeld: () => state.held,
    readGroup: group => group === 'team' ? state.group : null,
    isRemoteAllowed: () => state.allowed,
    isScopedPeer: id => id.startsWith('scoped:'),
    captureRoute: () => () => state.route,
    captureDevice: () => () => state.device,
    fastPolicyRequired: () => false,
    async invoke(target, channel, args, preSend) {
      const body = args[0] as Body;
      const kind = channel === REMOTE_AGENT_CHANNEL ? 'caps' : body.action;
      if (delayNext === kind) {
        delayNext = undefined;
        const gap = Promise.withResolvers<void>();
        delays.set(kind!, gap);
        await gap.promise;
      }
      try {
        preSend();
      } catch (error) {
        refusedBeforeWrite.push({ channel, action: kind });
        throw error;
      }
      const written = JSON.parse(JSON.stringify(body)) as Body;
      wire.push({ target, channel, body: written });
      onWire?.(written);
      if (holdNext === kind) {
        holdNext = undefined;
        const box = deferred<ProviderGroupContinuityReply>();
        holds.set(kind!, box);
        return box.promise;
      }
      return answer(written);
    },
    wall: () => state.wall,
    mono: () => state.mono,
    newId: () => `grant-${++state.ids}`,
    wait() {
      const box = deferred<void>();
      const entry = { fire: () => box.resolve(), cancelled: false };
      waits.push(entry);
      return { done: box.promise, cancel: () => { entry.cancelled = true; } };
    },
  });
  const gate: ProviderGroupContinuityGate = {
    signal: new AbortController().signal,
    assertCurrent() {},
    assertBeforeSend() { if (!state.gate) throw Object.assign(new Error('[PRECONDITION_FAILED] stale'), { code: 'PRECONDITION_FAILED' }); },
  };
  const sentOf = (action: string) => wire.filter(row => (row.body.action ?? row.body.op) === action);
  return {
    state, wire, refusedBeforeWrite, holds, waits, grants, gate, sentOf,
    prepare: (member: ProviderGroupMember = MEMBER, controller = CONTROLLER, useGate = gate) => grants.prepare(controller, REQUEST, member, useGate),
    on(step: Step | undefined) { onWire = step; },
    hold(kind: string) { holdNext = kind; },
    delayBeforeWrite(kind: string) { delayNext = kind; },
    proceed(kind: string) { const gap = delays.get(kind)!; delays.delete(kind); gap.resolve(); },
    waitingToWrite: (kind: string) => delays.has(kind),
    inspect(fn: typeof inspectReply) { inspectReply = fn; },
    caps(next: ProviderGroupContinuityReply) { capsReply = next; },
    release(kind: string, body?: ProviderGroupContinuityReply) {
      const box = holds.get(kind)!;
      holds.delete(kind);
      const prepared = wire.findLast(row => row.body.action === kind || row.body.op === kind)!.body;
      box.resolve(body ?? answer(prepared));
    },
  };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('normal path: caps, one grant on the wire, an offer for the pick, and the cached grant is reused after the executor confirms it', async () => {
  const h = harness();
  const offer = await h.prepare();
  assert.ok(offer);
  assert.equal(offer.id, 'grant-1');
  assert.deepEqual(offer.config, GROUP);
  assert.ok(offer.remainingMs > 0 && offer.remainingMs <= GROUP_CONTINUITY_MS);
  assert.deepEqual(h.wire.map(row => row.body.op ?? row.body.action), ['caps', 'continuity-prepare']);
  assert.equal(h.wire[1]!.channel, PROVIDER_GROUP_REMOTE_CHANNEL);
  assert.equal(h.wire[1]!.target, TARGET);
  const again = await h.prepare();
  assert.equal(again?.id, 'grant-1');
  assert.deepEqual(h.wire.map(row => row.body.op ?? row.body.action), ['caps', 'continuity-prepare', 'continuity-inspect']);
  assert.equal(h.grants.size(), 1);
  assert.ok(h.waits.every(wait => wait.cancelled));
});

test('missing dependencies and members that cannot carry a grant get no offer and nothing is written', async () => {
  const h = harness();
  h.state.self = null;
  assert.equal(await h.prepare(), undefined);
  h.state.self = 'host-1';
  assert.equal(await h.prepare({ ...MEMBER, kind: 'local', agentDeviceId: null } as ProviderGroupMember), undefined);
  assert.equal(await h.prepare({ ...MEMBER, agentDeviceId: 'scoped:x' } as ProviderGroupMember), undefined);
  assert.equal(await h.prepare(MEMBER, 'scoped:y'), undefined);
  h.state.group = null;
  assert.equal(await h.prepare(), undefined);
  h.state.group = GROUP; h.state.allowed = false;
  assert.equal(await h.prepare(), undefined);
  h.state.allowed = true; h.state.held = true;
  assert.equal(await h.prepare(), undefined);
  h.state.held = false; h.state.gate = false;
  assert.equal(await h.prepare(), undefined);
  assert.deepEqual(h.wire, []);
});

const RACES: Array<[string, (state: ReturnType<typeof harness>['state']) => void]> = [
  ['the profile is held for desktop', state => { state.held = true; }],
  ['the hold generation moves', state => { state.hold += 1; }],
  ['the inbound request loses its writer or link (assertBeforeCommit)', state => { state.gate = false; }],
  ['the owner switches', state => { state.owner = 'owner-b'; }],
  ['remote access is revoked', state => { state.route = false; }],
  ['the group changes', state => { state.group = { ...GROUP, autoSwitch: false }; }],
  ['sharing is turned off', state => { state.allowed = false; }],
];

for (const [label, mutate] of RACES) {
  test(`pre-send: when ${label} while caps is in flight, the grant is never written`, async () => {
    const h = harness();
    h.hold('caps');
    const pending = h.prepare();
    await tick();
    mutate(h.state);
    h.release('caps');
    assert.equal(await pending, undefined);
    assert.deepEqual(h.sentOf('continuity-prepare'), []);
    assert.equal(h.grants.size(), 0);
  });

  test(`late reply: when ${label} after the grant was written, the reply is dropped, revoked and not cached`, async () => {
    const h = harness();
    h.hold('continuity-prepare');
    const pending = h.prepare();
    await tick(); await tick();
    assert.equal(h.sentOf('continuity-prepare').length, 1);
    mutate(h.state);
    h.release('continuity-prepare');
    assert.equal(await pending, undefined);
    assert.equal(h.grants.size(), 0);
    const revokes = h.sentOf('continuity-revoke');
    if (h.state.owner === 'owner-a') assert.deepEqual(revokes.map(row => row.body.id), ['grant-1']);
    else assert.deepEqual(revokes, []);
  });
}

test('the grant send itself re-checks the gate at the last moment, not only once before caps', async () => {
  const h = harness();
  let seen = 0;
  h.on(body => { if (body.op === 'caps') seen++; });
  h.hold('caps');
  const pending = h.prepare();
  await tick();
  h.release('caps');
  h.state.gate = false;
  assert.equal(await pending, undefined);
  assert.equal(seen, 1);
  assert.deepEqual(h.sentOf('continuity-prepare'), []);
});

test('a flight abandoned by the wait budget does not cache its late grant and revokes it', async () => {
  const h = harness();
  h.hold('continuity-prepare');
  const pending = h.prepare();
  await tick(); await tick();
  h.waits.at(-1)!.fire();
  assert.equal(await pending, undefined);
  h.release('continuity-prepare');
  await tick(); await tick();
  assert.equal(h.grants.size(), 0);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
});

test('a joiner never rides on a stale creator: the shared flight is gated by the request that sends', async () => {
  const h = harness();
  let creatorLive = true;
  const creator: ProviderGroupContinuityGate = { ...h.gate, assertBeforeSend() { if (!creatorLive) throw new Error('[PRECONDITION_FAILED] stale'); } };
  h.hold('caps');
  const first = h.prepare(MEMBER, CONTROLLER, creator);
  await tick();
  const second = h.prepare();
  await tick();
  creatorLive = false;
  h.release('caps');
  assert.equal(await first, undefined);
  assert.equal(await second, undefined);
  assert.deepEqual(h.sentOf('continuity-prepare'), []);
});

test('cached grants are dropped and revoked when the hold generation or owner moved, never served again', async () => {
  const h = harness();
  assert.equal((await h.prepare())?.id, 'grant-1');
  h.state.hold += 1;
  const next = await h.prepare();
  assert.equal(next?.id, 'grant-2');
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
  h.state.owner = 'owner-b';
  const other = await h.prepare();
  assert.equal(other?.id, 'grant-3');
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
});

test('cached grant verification is gated before it is written and a stale gate returns nothing without retiring the grant', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  let calls = 0;
  const flips: ProviderGroupContinuityGate = { ...h.gate, assertBeforeSend() { if (++calls > 1) throw new Error('[PRECONDITION_FAILED] stale'); } };
  assert.equal(await h.prepare(MEMBER, CONTROLLER, flips), undefined);
  assert.equal(calls, 2);
  assert.deepEqual(h.sentOf('continuity-inspect'), []);
  assert.deepEqual(h.refusedBeforeWrite, [{ channel: PROVIDER_GROUP_REMOTE_CHANNEL, action: 'continuity-inspect' }]);
  assert.equal(h.grants.size(), 1);
  assert.equal((await h.prepare())?.id, 'grant-1');
});

test('cached grant: a stale gate while verification is in flight drops the answer', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  h.hold('continuity-inspect');
  const pending = h.prepare();
  await tick();
  h.state.gate = false;
  h.release('continuity-inspect');
  assert.equal(await pending, undefined);
  assert.deepEqual(h.sentOf('continuity-prepare').length, 1);
});

test('cached grant the executor no longer knows is replaced, one it refuses is retired and revoked', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  h.inspect(body => ({ ok: true, result: { id: body.id, remainingMs: 0 } }));
  assert.equal((await h.prepare())?.id, 'grant-2');
  h.inspect(() => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: '[ACCESS_REVOKED] gone' } }));
  assert.equal(await h.prepare(), undefined);
  assert.equal(h.grants.size(), 0);
  assert.ok(h.sentOf('continuity-revoke').some(row => row.body.id === 'grant-2'));
});

test('an executor without group continuity is remembered and not asked again while it stays connected', async () => {
  const h = harness();
  h.caps({ ok: true, result: { ...CAPS, groupContinuity: false } });
  assert.equal(await h.prepare(), undefined);
  assert.equal(await h.prepare(), undefined);
  assert.equal(h.sentOf('caps').length, 1);
  h.state.device = false;
  assert.equal(await h.prepare(), undefined);
  assert.equal(h.sentOf('caps').length, 2);
});

test('group and device invalidation retire cached grants and in-flight attempts; close revokes everything', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  h.grants.invalidateGroup('team');
  assert.equal(h.grants.size(), 0);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
  h.hold('continuity-prepare');
  const pending = h.prepare();
  await tick(); await tick();
  h.grants.invalidateGroup('team');
  h.release('continuity-prepare');
  assert.equal(await pending, undefined);
  assert.equal(h.grants.size(), 0);
  assert.ok(h.sentOf('continuity-revoke').some(row => row.body.id === 'grant-2'));
  assert.ok(await h.prepare());
  h.grants.invalidateDevice(TARGET);
  assert.equal(h.grants.size(), 0);
  assert.ok(await h.prepare());
  h.grants.close();
  assert.equal(h.grants.size(), 0);
  assert.ok(h.sentOf('continuity-revoke').some(row => row.body.id === 'grant-4'));
  const before = h.wire.length;
  assert.equal(await h.prepare(), undefined);
  assert.equal(h.wire.length, before);
});

test('invalidateAll revokes every delivered grant and abandons attempts in flight', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  h.hold('continuity-prepare');
  const other = h.grants.prepare('controller-2', REQUEST, MEMBER, h.gate);
  await tick(); await tick();
  h.grants.invalidateAll();
  assert.equal(h.grants.size(), 0);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
  h.release('continuity-prepare');
  assert.equal(await other, undefined);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1', 'grant-2']);
  assert.equal(h.grants.size(), 0);
});

test('a refused grant reply revokes what may have reached the executor and gives no offer', async () => {
  const h = harness();
  h.hold('continuity-prepare');
  const pending = h.prepare();
  await tick(); await tick();
  h.release('continuity-prepare', { ok: false, error: { code: 'UNAVAILABLE', message: '[UNAVAILABLE] busy' } });
  assert.equal(await pending, undefined);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
});

for (const [label, mutate] of RACES) {
  test(`at the write: when ${label} while the transport is still opening the link for the grant, preSend refuses and nothing is written`, async () => {
    const h = harness();
    h.delayBeforeWrite('continuity-prepare');
    const pending = h.prepare();
    for (let i = 0; i < 5 && !h.waitingToWrite('continuity-prepare'); i++) await tick();
    assert.equal(h.waitingToWrite('continuity-prepare'), true);
    mutate(h.state);
    h.proceed('continuity-prepare');
    assert.equal(await pending, undefined);
    assert.deepEqual(h.sentOf('continuity-prepare'), []);
    assert.deepEqual(h.refusedBeforeWrite.map(row => row.action), ['continuity-prepare']);
    assert.deepEqual(h.sentOf('continuity-revoke'), []);
    assert.equal(h.grants.size(), 0);
  });
}

test('at the write: a flight superseded while the transport opens the link does not write its grant', async () => {
  const h = harness();
  h.delayBeforeWrite('continuity-prepare');
  const pending = h.prepare();
  for (let i = 0; i < 5 && !h.waitingToWrite('continuity-prepare'); i++) await tick();
  h.waits.at(-1)!.fire();
  assert.equal(await pending, undefined);
  h.proceed('continuity-prepare');
  await tick(); await tick();
  assert.deepEqual(h.sentOf('continuity-prepare'), []);
  assert.deepEqual(h.refusedBeforeWrite.map(row => row.action), ['continuity-prepare']);
});

test('a joiner whose own request went stale gets nothing even though the shared flight succeeded for the creator', async () => {
  const h = harness();
  let joinerLive = true;
  const joiner: ProviderGroupContinuityGate = { ...h.gate, assertBeforeSend() { if (!joinerLive) throw new Error('[PRECONDITION_FAILED] stale'); } };
  h.hold('caps');
  const first = h.prepare();
  await tick();
  const second = h.prepare(MEMBER, CONTROLLER, joiner);
  await tick();
  joinerLive = false;
  h.release('caps');
  assert.equal((await first)?.id, 'grant-1');
  assert.equal(await second, undefined);
  assert.equal(h.sentOf('continuity-prepare').length, 1);
});

test('retireStale revokes only grants whose capture failed, drops expired ones quietly and leaves attempts in flight alone', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  h.grants.retireStale();
  assert.equal(h.grants.size(), 1);
  assert.deepEqual(h.sentOf('continuity-revoke'), []);
  h.state.route = false;
  h.grants.retireStale();
  assert.equal(h.grants.size(), 0);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
  h.state.route = true;
  h.hold('continuity-prepare');
  const next = h.grants.prepare('controller-2', REQUEST, MEMBER, h.gate);
  await tick(); await tick();
  h.grants.retireStale();
  h.release('continuity-prepare');
  assert.ok(await next);
  assert.equal(h.grants.size(), 1);
  h.state.wall += GROUP_CONTINUITY_MS;
  h.state.mono += GROUP_CONTINUITY_MS;
  h.grants.retireStale();
  assert.equal(h.grants.size(), 0);
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
});

test('a revoke issued before the owner key changes is still written when the link only opens afterwards', async () => {
  const h = harness();
  assert.ok(await h.prepare());
  h.delayBeforeWrite('continuity-revoke');
  h.grants.invalidateAll();
  h.state.owner = 'owner-b';
  await tick();
  assert.ok(h.waitingToWrite('continuity-revoke'));
  h.proceed('continuity-revoke');
  await tick(); await tick();
  assert.deepEqual(h.sentOf('continuity-revoke').map(row => row.body.id), ['grant-1']);
  assert.deepEqual(h.refusedBeforeWrite, []);
});
