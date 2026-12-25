import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { manualTimers } from '../test-support/providerGroupManualTimers.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ExecutionStorage, ProviderExecutionCore } from '../agent/wave4/providerGroup/executionCore.js';
import type { HostNativeHistoryRelocation } from '../agent/wave4/nativeHistoryRelocateCore.js';
import {
  CONFIRMED_FAST_POLICY_BINDINGS, createHostProviderGroupExecution, HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES, type HostProviderGroupExecutionSources,
} from './provider-group-execution.ts';

let root = '';
before(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-group-execution-')));
  configureUserDataDir(root);
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function storage(released = new Set<string>()) {
  const bindings = new Map<string, { providerId: string; memberKey: string; groupDeviceId?: string | null }>([
    ['s-group', { providerId: 'grp', memberKey: 'dev' }],
    ['s-pinned', { providerId: 'grp', memberKey: 'dev', groupDeviceId: 'dev-1' }],
  ]);
  const groups = new Map([['grp', { members: [
    { kind: 'device', key: 'dev', agentDeviceId: 'dev-1', providerId: 'p-dev' },
    { kind: 'local', key: 'here', providerId: 'p-local' },
  ] }]]);
  return {
    groups: { readProviderGroup: (id: string) => groups.get(id) ?? null, listProviderGroups: () => Object.fromEntries(groups) },
    bindings: {
      readProviderGroupBinding: (id: string) => bindings.get(id) ?? null,
      isProviderGroupReleased: (id: string) => released.has(id),
    },
  } as unknown as ExecutionStorage;
}

type Core = Pick<ProviderExecutionCore, 'execute'>;

function relocator(calls: string[]): HostNativeHistoryRelocation {
  return { relocate: async input => { calls.push(input.sessionId); return 'native-2'; }, close: async () => {} };
}

function sources(current: () => Core | null, calls: string[] = []): HostProviderGroupExecutionSources {
  return { link: () => null, held: () => false, holdGeneration: () => 1, current, relocator: relocator(calls) };
}

const core: Core = { execute: async () => ({ ok: true }) as never };
const deviceRow = { providerId: 'p-dev', agentDeviceId: 'dev-1', remoteHostId: null, status: 'idle' };
const relocation = (sessionId: string, providerId = 'p-dev') => ({
  sessionId, kind: 'codex' as never, nativeId: 'native-1', workingDir: '/w', providerId, fromDevice: null, toDevice: 'dev-1', assertCurrent() {},
});

test('without an owner execution the hub claims nothing and never relocates native history', async () => {
  const calls: string[] = [];
  const hub = createHostProviderGroupExecution(storage());
  hub.attach(sources(() => null, calls));
  assert.equal(hub.send.claim('s-group', { providerId: 'p-dev' }), null);
  assert.equal(hub.groupDeviceMember('s-group', deviceRow), false);
  assert.equal(hub.admitsDevice('s-group', 'dev-1'), false);
  assert.equal(hub.nativeHistoryRelocation(), undefined);
  assert.equal(await hub.relocateNativeHistory(relocation('s-group')), null);
  assert.deepEqual(calls, []);
  await hub.drained();
});

test('dormant prerequisites give the owner runtime no execution sources', () => {
  const hub = createHostProviderGroupExecution(storage());
  assert.equal(hub.executionSources(HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES, () => false), undefined);
  for (const missing of ['acquireAccount', 'deviceAuthorization'] as const) {
    const ready = { acquireAccount: () => (async () => null) as never, deviceAuthorization: () => () => {}, [missing]: () => null };
    assert.equal(hub.executionSources(ready, () => false), undefined, missing);
  }
  const isRunning = () => false;
  const acquire = (async () => null) as never;
  const authorize = () => {};
  const built = hub.executionSources({ acquireAccount: () => acquire, deviceAuthorization: () => authorize }, isRunning);
  assert.ok(built);
  assert.equal(typeof built.acquireAccount, 'function');
  assert.notEqual(built.acquireAccount, acquire);
  assert.equal(built.assertDeviceAuthorized, authorize);
  assert.equal(built.isMakerTurnRunning, isRunning);
  assert.equal(typeof built.reserveTarget, 'function');
  assert.equal('relocate' in built, false);
});

test('a live owner execution claims group sessions and admits only the bound device member', () => {
  const released = new Set<string>();
  const hub = createHostProviderGroupExecution(storage(released));
  hub.attach(sources(() => core));
  assert.ok(hub.send.claim('s-group', { providerId: 'p-dev' }));
  assert.equal(hub.send.claim('s-group', { providerId: 'p-dev', remoteHostId: 'ssh-1' }), null);
  assert.equal(hub.groupDeviceMember('s-group', deviceRow), true);
  assert.equal(hub.groupDeviceMember('s-group', { ...deviceRow, agentDeviceId: 'dev-2' }), false);
  assert.equal(hub.groupDeviceMember('s-group', { ...deviceRow, providerId: 'p-other' }), false);
  assert.equal(hub.groupDeviceMember('s-group', { ...deviceRow, status: 'archived' }), false);
  assert.equal(hub.groupDeviceMember('s-group', { ...deviceRow, remoteHostId: 'ssh-1' }), false);
  assert.equal(hub.groupDeviceMember('s-group', { ...deviceRow, agentDeviceId: null }), false);
  assert.equal(hub.groupDeviceMember('s-pinned', deviceRow), false);
  released.add('s-group');
  assert.equal(hub.groupDeviceMember('s-group', deviceRow), false);
});

test('native history relocates only for claimed group sessions while the owner execution is current', async () => {
  const calls: string[] = [];
  let current: Core | null = null;
  const hub = createHostProviderGroupExecution(storage());
  hub.attach(sources(() => current, calls));
  assert.equal(hub.nativeHistoryRelocation(), undefined);
  current = core;
  assert.equal(hub.nativeHistoryRelocation(), hub.relocateNativeHistory);
  assert.equal(await hub.relocateNativeHistory(relocation('s-group')), 'native-2');
  assert.equal(await hub.relocateNativeHistory(relocation('s-plain', '')), null);
  current = null;
  assert.equal(hub.nativeHistoryRelocation(), undefined);
  assert.equal(hub.send.claim('s-group', { providerId: 'p-dev' }), null);
  assert.equal(await hub.relocateNativeHistory(relocation('s-group')), null);
  assert.deepEqual(calls, ['s-group']);
});

test('drained waits for executions the hub handed out, and a stale detach keeps the newer owner', async () => {
  let finish!: () => void;
  const slow: Core = { execute: () => new Promise(resolve => { finish = () => resolve({ ok: true } as never); }) };
  const hub = createHostProviderGroupExecution(storage());
  const detachOld = hub.attach(sources(() => null));
  hub.attach(sources(() => slow));
  detachOld();
  const claim = hub.send.claim('s-group', { providerId: 'p-dev' });
  assert.ok(claim);
  const pending = claim.executor.execute({} as never, (async () => ({ kind: 'not-started', error: new Error('x') })) as never);
  let drained = false;
  const draining = hub.drained().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  finish();
  await pending;
  await draining;
  assert.equal(drained, true);
});

test('an account allocation stuck when the owner changes returns at the next recheck, so the hand-over is not held up, and a late lease is released', async () => {
  const clock = manualTimers();
  const hub = createHostProviderGroupExecution(storage(), clock.timers);
  const gate = Promise.withResolvers<unknown>();
  const released: string[] = [];
  const built = hub.executionSources({ acquireAccount: () => (async () => gate.promise) as never, deviceAuthorization: () => () => {} }, () => false)!;
  let owner = true;
  const check = () => { if (!owner) throw new Error('[PRECONDITION_FAILED] owner changed'); };
  let finished = false;
  const execution: Core = { execute: async () => {
    try { await built.acquireAccount('pool', 'm', ['task:s'], false, {} as never, check); } finally { finished = true; }
    return { ok: true } as never;
  } };
  hub.attach(sources(() => execution));
  const claim = hub.send.claim('s-group', { providerId: 'p-dev' })!;
  const pending = claim.executor.execute({} as never, (async () => ({ kind: 'not-started', error: new Error('x') })) as never);
  owner = false;
  clock.fire(1_000);
  await assert.rejects(pending, /owner changed/);
  await hub.drained();
  assert.equal(finished, true);
  gate.resolve({ accountId: 'late', release: () => released.push('late') });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ['late']);
});

test('withdrawing the owner execution ends a stuck account allocation wait at once', async () => {
  const clock = manualTimers();
  const hub = createHostProviderGroupExecution(storage(), clock.timers);
  const gate = Promise.withResolvers<unknown>();
  const built = hub.executionSources({ acquireAccount: () => (async () => gate.promise) as never, deviceAuthorization: () => () => {} }, () => false)!;
  const detach = hub.attach(sources(() => core));
  const waiting = built.acquireAccount('pool', 'm', ['task:s'], false, {} as never, () => {});
  detach();
  await assert.rejects(waiting, /withdrawn/);
  assert.equal(clock.pending(), 0);
});

function bindingHub(bind: HostProviderGroupExecutionSources['fastPolicy']) {
  const routes: Array<{ agentDeviceId?: string | null }> = [];
  const routed: Core = { execute: async (_turn, dispatch) => {
    const out = [];
    for (const route of routes) out.push(await dispatch(route as never, () => {}));
    return out as never;
  } };
  const hub = createHostProviderGroupExecution(storage());
  hub.attach({ ...sources(() => routed), fastPolicy: bind });
  return { hub, routes };
}
function turn(sessionId: string, phase: 'first' | 'continue' | 'retry', agentDeviceId: string | null = 'dev-1') {
  return { sessionId, phase, row: { providerId: 'grp', agentDeviceId }, signal: new AbortController().signal,
    assertSessionCurrent() {}, assertCallerCurrent() {} } as never;
}

test('a task sent to another computer binds the fast policy first: first turns, retries and device changes bind, confirmed same-device continues and pinned groups do not', async () => {
  const bound: string[] = [], sent: string[] = [];
  const bind = async (input: { sessionId: string; group: string; deviceId?: string | null }) => {
    bound.push(`${input.sessionId}:${input.group}:${input.deviceId ?? ''}`);
    return true;
  };
  const { hub, routes } = bindingHub(() => bind);
  const claim = hub.send.claim('s-group', { providerId: 'p-dev' })!;
  const run = (async (route: { agentDeviceId?: string | null }) => { sent.push(route.agentDeviceId ?? 'here'); return { kind: 'started' }; }) as never;
  routes.push({ agentDeviceId: 'dev-1' }, { agentDeviceId: null });
  await claim.executor.execute(turn('s-group', 'first'), run);
  await claim.executor.execute(turn('s-group', 'retry'), run);
  await claim.executor.execute(turn('s-group', 'continue'), run);
  await claim.executor.execute(turn('s-group', 'continue', 'dev-2'), run);
  await claim.executor.execute(turn('s-pinned', 'first'), run);
  assert.deepEqual(bound, ['s-group:grp:dev-1', 's-group:grp:dev-1', 's-group:grp:dev-1']);
  assert.deepEqual(sent, ['dev-1', 'here', 'dev-1', 'here', 'dev-1', 'here', 'dev-1', 'here', 'dev-1', 'here']);
});

test('a failed or missing fast policy binding leaves the turn not started and sends nothing to the other computer', async () => {
  for (const bind of [() => async () => { throw new Error('[PRECONDITION_FAILED] link lost'); }, () => null] as const) {
    const sent: string[] = [];
    const { hub, routes } = bindingHub(bind as never);
    routes.push({ agentDeviceId: 'dev-1' });
    const claim = hub.send.claim('s-group', { providerId: 'p-dev' })!;
    const [settled] = await claim.executor.execute(turn('s-group', 'first'),
      (async () => { sent.push('dev-1'); return { kind: 'started' }; }) as never) as unknown as Array<{ kind: string; error?: Error }>;
    assert.equal(settled.kind, 'not-started');
    assert.match(String(settled.error), /PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/);
    assert.deepEqual(sent, []);
  }
});

test('confirmed bindings are capped: the oldest session past the limit rebinds on its next continue, and a new bundle forgets them all', async () => {
  const bound: string[] = [];
  let bind = async (input: { sessionId: string }) => { bound.push(input.sessionId); return true; };
  const { hub, routes } = bindingHub(() => bind);
  routes.push({ agentDeviceId: 'dev-1' });
  const run = (async () => ({ kind: 'started' })) as never;
  const ids = Array.from({ length: CONFIRMED_FAST_POLICY_BINDINGS + 1 }, (_, index) => 's' + index);
  for (const id of ids) await hub.send.claim(id, { providerId: 'grp' })!.executor.execute(turn(id, 'first'), run);
  bound.length = 0;
  await hub.send.claim('s1', { providerId: 'grp' })!.executor.execute(turn('s1', 'continue'), run);
  await hub.send.claim('s0', { providerId: 'grp' })!.executor.execute(turn('s0', 'continue'), run);
  assert.deepEqual(bound, ['s0']);
  bind = async input => { bound.push('new:' + input.sessionId); return true; };
  await hub.send.claim('s1', { providerId: 'grp' })!.executor.execute(turn('s1', 'continue'), run);
  assert.deepEqual(bound, ['s0', 'new:s1']);
});

test('a session switch prerequisite gives the runtime a bounded relocate, and without one the runtime gets none', async () => {
  const hub = createHostProviderGroupExecution(storage());
  const ready = { acquireAccount: () => (async () => null) as never, deviceAuthorization: () => () => {} };
  assert.equal('relocate' in hub.executionSources({ ...ready, sessionSwitch: () => null }, () => false)!, false);
  assert.equal('relocate' in hub.executionSources({ ...HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES, ...ready }, () => false)!, false);
  const moves: string[] = [];
  const built = hub.executionSources({ ...ready, sessionSwitch: () => async (sessionId, route) => { moves.push(`${sessionId} ${route.agentDeviceId}`); } },
    () => false)!;
  assert.equal(typeof built.relocate, 'function');
  await built.relocate!('s-group', { agentKind: 'claude-code', model: 'm', providerId: 'p-dev', agentDeviceId: 'dev-1' }, () => {});
  assert.deepEqual(moves, ['s-group dev-1']);
});

test('a relocation given up on keeps its task from sending until the switch returns, withdrawing the owner aborts it, and drain waits for it', async () => {
  const clock = manualTimers();
  const hub = createHostProviderGroupExecution(storage(), clock.timers);
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const built = hub.executionSources({ acquireAccount: () => (async () => null) as never, deviceAuthorization: () => () => {},
    sessionSwitch: () => async (_sessionId, _route, control) => { signals.push(control.signal); await gate.promise; } }, () => false)!;
  let executed = 0;
  const detach = hub.attach(sources(() => ({ execute: async () => { executed++; return { ok: true } as never; } })));
  const route = { agentKind: 'claude-code' as const, model: 'm', providerId: 'p-dev', agentDeviceId: 'dev-1' };
  const moving = built.relocate!('s-group', route, () => {});
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(120_000);
  await assert.rejects(moving, /did not answer in time/);
  const claim = hub.send.claim('s-group', { providerId: 'p-dev' })!;
  await assert.rejects(claim.executor.execute({ sessionId: 's-group' } as never, (async () => ({ kind: 'not-started', error: new Error('x') })) as never),
    /PROVIDER_ROUTE_UNAVAILABLE.*still settling/);
  assert.equal(executed, 0, 'the settling task is refused before the execution core sees it');
  await claim.executor.execute({ sessionId: 's-other' } as never, (async () => ({ kind: 'not-started', error: new Error('x') })) as never);
  assert.equal(executed, 1, 'other tasks still send');
  const second = Promise.withResolvers<void>();
  const again = hub.executionSources({ acquireAccount: () => (async () => null) as never, deviceAuthorization: () => () => {},
    sessionSwitch: () => async (_sessionId, _route, control) => { signals.push(control.signal); await second.promise; } }, () => false)!;
  const live = again.relocate!('s-pinned', route, () => {});
  await new Promise(resolve => setImmediate(resolve));
  detach();
  await assert.rejects(live, /withdrawn/);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true], 'withdrawing the owner aborts the switch it was waiting for');
  let drained = false;
  const draining = hub.drained().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, 'drain waits for switches that have not returned');
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  second.resolve();
  await draining;
  assert.equal(clock.pending(), 0);
});

test('a relocation that never returns fails the hub drain only after running executions end, and the next drain is not held up while its task stays refused', async () => {
  const clock = manualTimers();
  const hub = createHostProviderGroupExecution(storage(), clock.timers);
  const gate = Promise.withResolvers<void>();
  const built = hub.executionSources({ acquireAccount: () => (async () => null) as never, deviceAuthorization: () => () => {},
    sessionSwitch: () => async () => { await gate.promise; } }, () => false)!;
  const turnGate = Promise.withResolvers<void>();
  const executed: string[] = [];
  const detach = hub.attach(sources(() => ({ execute: async turn => {
    executed.push(turn.sessionId);
    if (turn.sessionId === 's-other') await turnGate.promise;
    return { ok: true } as never;
  } })));
  const moving = built.relocate!('s-group', { agentKind: 'claude-code', model: 'm', providerId: 'p-dev', agentDeviceId: 'dev-1' }, () => {});
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(120_000);
  await assert.rejects(moving, /did not answer in time/);
  const claim = hub.send.claim('s-group', { providerId: 'p-dev' })!;
  const run = (async () => ({ kind: 'not-started', error: new Error('x') })) as never;
  const turn = claim.executor.execute({ sessionId: 's-other' } as never, run);
  await new Promise(resolve => setImmediate(resolve));
  detach();
  let outcome: unknown = 'pending';
  const draining = hub.drained().then(() => { outcome = 'drained'; }, error => { outcome = error; });
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(30_000);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, 'pending', 'a running execution is still waited for after the relocation bound');
  turnGate.resolve();
  await turn;
  await draining;
  assert.match(String(outcome), /PRECONDITION_FAILED.*did not return after it was given up/, 'the stuck relocation is surfaced, not reported as drained');
  await hub.drained();
  assert.equal(clock.pending(), 0);
  const again = hub.attach(sources(() => ({ execute: async turn => { executed.push(turn.sessionId); return { ok: true } as never; } })));
  const reclaim = () => hub.send.claim('s-group', { providerId: 'p-dev' })!.executor;
  await assert.rejects(reclaim().execute({ sessionId: 's-group' } as never, run), /PROVIDER_ROUTE_UNAVAILABLE.*still settling/);
  assert.deepEqual(executed, ['s-other'], 'the task whose switch is still out never reaches the execution core');
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await reclaim().execute({ sessionId: 's-group' } as never, run);
  assert.deepEqual(executed, ['s-other', 's-group'], 'once the switch returns the task sends again');
  again();
  await hub.drained();
});

test('a relocation the execution core gave up on in the middle of a turn keeps that same turn from reserving, writing its route or sending', async () => {
  const clock = manualTimers();
  const hub = createHostProviderGroupExecution(storage(), clock.timers);
  const gate = Promise.withResolvers<void>();
  const built = hub.executionSources({ acquireAccount: () => (async () => null) as never, deviceAuthorization: () => () => {},
    sessionSwitch: () => async () => { await gate.promise; } }, () => false)!;
  const sent: string[] = [];
  const outcome: { early?: unknown; reserve?: unknown; dispatch?: unknown } = {};
  const detach = hub.attach(sources(() => ({
    async execute(turn, run) {
      const early = await built.reserveTarget(turn, { providerId: 'p-local', agentDeviceId: null }, () => {}, turn.row) ?? assert.fail('no target');
      early.assertCurrent();
      const moving = built.relocate!(turn.sessionId, { agentKind: 'claude-code', model: 'm', providerId: 'p-local', agentDeviceId: null }, () => {});
      await new Promise(resolve => setImmediate(resolve));
      clock.fire(120_000);
      await moving.catch(() => {});
      try { early.assertCurrent(); outcome.early = 'current'; } catch (error) { outcome.early = error; }
      early.release();
      outcome.reserve = await built.reserveTarget(turn, { providerId: 'p-local', agentDeviceId: null }, () => {}, turn.row).then(() => 'reserved', error => error);
      outcome.dispatch = await run({ providerId: 'p-local', agentDeviceId: null }, () => { sent.push('before-send'); });
      return { ok: true } as never;
    },
  })));
  const turn = { sessionId: 's-group', phase: 'continue', row: { providerId: 'grp', agentDeviceId: null }, signal: new AbortController().signal,
    assertSessionCurrent() {}, assertCallerCurrent() {} } as never;
  await hub.send.claim('s-group', { providerId: 'p-dev' })!.executor.execute(turn,
    (async (_route: unknown, beforeSend: () => void) => { beforeSend(); sent.push('sent'); return { kind: 'completed', result: 'ok' }; }) as never);
  const busy = /PROVIDER_ROUTE_UNAVAILABLE.*still settling/;
  assert.match(String(outcome.early), busy, 'a target reserved before the give-up stops counting as current');
  assert.match(String(outcome.reserve), busy, 'the same turn cannot reserve a target');
  assert.equal((outcome.dispatch as { kind: string }).kind, 'not-started');
  assert.match(String((outcome.dispatch as { error: unknown }).error), busy);
  assert.deepEqual(sent, [], 'nothing is sent while the switch is settling');
  gate.resolve();
  await hub.drained();
  detach();
  assert.equal(clock.pending(), 0);
});
