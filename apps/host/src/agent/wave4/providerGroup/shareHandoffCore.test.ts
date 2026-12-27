import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { providerShareGuestPeer, type ProviderShareReceived } from '@cindy/device-link';
import type { ProviderGroupPickInput, ProviderGroupPickResult } from '../../../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import { LOCAL, MINI, claude, providerGroupFixture } from '../../../test-support/provider-group-fixture.js';
import {
  createProviderGroupShareHandoff, type ProviderGroupShareAdmission, type ProviderGroupShareAdmitContext, type ProviderGroupShareExecutor,
  type ProviderGroupShareGrant, type ProviderGroupShareTask, type ProviderGroupShareTaskRead,
} from './shareHandoffCore.js';

const NOTES = {
  basis: '桌面 service.ts 的本机任务经 localSource.pick 选中共享成员后 switchAgentLocation(share:<id>)，首次、续接与失败换员都会交给共享电脑；Host 的 executionCore、continuityCore 选中共享成员即拒绝。',
  gap: '同一个路由器在 Host 与桌面选中同一共享成员；Host 没有出站共享执行时，混合分组的这一轮整轮失败，纯共享分组也只报执行权不可用。',
  ports: '分享列表、共享目录和 executor 都是模拟端口；同区与跨区由 executor 的 reachable 区分，真实长连与共享任务授权待 D5 与远端会话路由注入。',
  tier: 'unit：真实路由器与 Host/桌面目录，SQLite 夹具，无窗口、无钥匙串、无网络。',
};

const MODEL = 'claude-fable-5-2';
const SESSION = 's-local', UNPROVEN = 's-unproven';
const TASK = Object.freeze({ agentKind: 'claude-code', model: MODEL });
const READ = Object.freeze({ sessionId: SESSION, ...TASK });
const shareMember = (shareId: string) => ({ ...LOCAL, key: `share:${shareId}:anthropic`, kind: 'share', agentDeviceId: `share:${shareId}`, providerId: 'anthropic' });
const SHARE = shareMember('a');
const CROSS = shareMember('b');
const CATALOG = { providers: [{ ...claude('anthropic'), auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true }] };

function received(shareId: string, status: 'active' | 'paused' = 'active'): ProviderShareReceived {
  return { shareId, memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: `owner-${shareId}`, deviceName: 'Owner Desk',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status, hostOnline: true, hostCapable: true };
}

async function sharedFixture(t: TestContext, members: readonly object[]) {
  const state = {
    rows: [received('a'), received('b')], epoch: 1, revoked: new Set<string>(), captures: 0, crossUp: false, owner: 'owner-a',
    calls: [] as string[], written: [] as string[], released: [] as string[], fail: false, beforeWrite: async () => {}, afterWrite: async () => {}, beforeRelease: async () => {},
    task: TASK as ProviderGroupShareTaskRead | null, tasks: [] as ProviderGroupShareTask[],
    routable: true, history: 'exec-1', grants: new Map<string, ProviderGroupShareGrant>(), grantMode: 'granted' as 'granted' | 'none' | 'pending' | 'other-share' | 'other-session' | 'other-member' | 'stale',
  };
  const f = await providerGroupFixture(t, {
    receivedShares: { list: () => state.rows, accessEpoch: () => state.epoch, state: () => 'confirmed' },
    shareDirectory: {
      captureShareGuestAccess: () => ({ assertCurrent() {} }) as never,
      readCatalog: async (_shareId, _args, guard) => { guard.assertCurrent(); return { ok: true, result: CATALOG }; },
    },
  });
  for (const id of ['a', 'b']) {
    f.peers.set(`share:${id}`, channel => channel === 'maker:provider:list'
      ? { ok: true, result: CATALOG } : { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not offered' } });
  }
  const config = { strategy: 'order', members, autoSwitch: true } as unknown as ProviderGroupConfig;
  f.desktopReplace(f.files.groups, { groups: { anthropic: config } });
  const executor: ProviderGroupShareExecutor = {
    reachable: target => target.shareId === 'a' || state.crossUp,
    authorization(sessionId, memberKey) {
      const grant = state.grants.get(sessionId);
      if (!grant || grant.memberKey !== memberKey || state.grantMode === 'none') return null;
      return {
        ...grant,
        ...state.grantMode === 'pending' ? { phase: 'pending' } : {},
        ...state.grantMode === 'other-share' ? { shareId: 'zzz' } : {},
        ...state.grantMode === 'other-session' ? { sessionId: 'other' } : {},
        ...state.grantMode === 'other-member' ? { memberKey: 'other' } : {},
        assertCurrent() { if (state.grantMode === 'stale') throw new Error('[PRECONDITION_FAILED] grant ended'); },
      };
    },
    async handoff(sessionId, target, check, _signal, task) {
      state.calls.push(`${sessionId} ${target.agentDeviceId}`);
      state.tasks.push(task);
      await state.beforeWrite();
      check();
      state.written.push(`${sessionId} ${target.agentDeviceId}`);
      state.grants.set(sessionId, { shareId: target.shareId, sessionId, memberKey: target.memberKey, executorDeviceId: 'exec-1', phase: 'granted',
        expiresAt: Date.now() + 30 * 60_000, assertCurrent() {} });
      await state.afterWrite();
      if (state.fail) throw new Error('[REMOTE_AGENT_UNAVAILABLE] the shared computer did not start');
    },
    async release(sessionId, target) {
      await state.beforeRelease();
      state.grants.delete(sessionId);
      state.released.push(`${sessionId} ${target.agentDeviceId}`);
    },
  };
  let port: ProviderGroupShareExecutor | null = executor;
  const core = createProviderGroupShareHandoff({
    captureAccess(shareId) {
      state.captures++;
      if (state.revoked.has(shareId) || !state.rows.some(row => row.shareId === shareId && row.status === 'active')) {
        throw new Error('[ACCESS_REVOKED] shared computer unavailable');
      }
      const epoch = state.epoch;
      return { assertCurrent() { if (state.epoch !== epoch || state.revoked.has(shareId)) throw new Error('[ACCESS_REVOKED] shared computer changed'); } };
    },
    executor: () => port,
    readTask: () => state.task,
    routable: (_target, sessionId, device) => state.routable && sessionId !== UNPROVEN && (device === null || device === state.history),
  });
  const owner = state.owner;
  const check = () => { if (state.owner !== owner) throw new Error('[PRECONDITION_FAILED] owner changed'); };
  const pick = (extra: Partial<ProviderGroupPickInput> = {}) => f.runtime.router.pick(
    { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, fresh: true, localTask: true, ...extra } as ProviderGroupPickInput);
  return {
    f, state, core, config, check, pick, desktop: f.desktopRuntime(), executor,
    setPort(next: ProviderGroupShareExecutor | null) { port = next; },
  };
}

const ctx = (exclude: ReadonlySet<string>, extra: Partial<ProviderGroupShareAdmitContext> = {}): ProviderGroupShareAdmitContext =>
  ({ sessionId: SESSION, controller: null, exclude, ...TASK, ...extra });
const keyOf = (pick: ProviderGroupPickResult) => pick.kind === 'member' ? pick.member.key : pick.kind;
const member = (pick: ProviderGroupPickResult) => {
  assert.equal(pick.kind, 'member');
  return pick as Extract<ProviderGroupPickResult, { kind: 'member' }>;
};
const shared = (admission: ProviderGroupShareAdmission) => {
  assert.equal(admission.kind, 'share');
  return admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
};

test('desktop and Host routers pick the same shared member for own and remote-controlled tasks, never for rebalance, and skip a paused share', async t => {
  assert.ok(NOTES.basis && NOTES.gap && NOTES.ports && NOTES.tier);
  const { f, desktop, state } = await sharedFixture(t, [SHARE, LOCAL, MINI]);
  const read = async (extra: Partial<ProviderGroupPickInput>) => {
    const input = { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, fresh: true, ...extra } as ProviderGroupPickInput;
    return [keyOf(await desktop.router.pick(input)), keyOf(await f.runtime.router.pick(input))];
  };
  assert.deepEqual(await read({ localTask: true }), [SHARE.key, SHARE.key]);
  assert.deepEqual(await read({ ownComputer: true }), [SHARE.key, SHARE.key]);
  assert.deepEqual(await read({ localTask: true, exclude: new Set([SHARE.key]) }), ['local', 'local']);
  assert.deepEqual(await read({ localTask: true, quotaRebalance: 'local', exclude: new Set(['local', MINI.key]) }), ['unavailable', 'unavailable']);
  state.rows = [received('a', 'paused'), received('b')];
  f.runtime.directory.invalidate(SHARE.agentDeviceId);
  assert.deepEqual(await read({ localTask: true }), ['local', 'local']);
});

test('without a share executor the Host leaves shared members out up front: a mixed group runs here, a share-only group is unavailable, and a picked share is refused unread', async t => {
  const mixed = await sharedFixture(t, [SHARE, LOCAL]);
  mixed.setPort(null);
  const left = mixed.core.unreachable(mixed.config, READ);
  assert.deepEqual([...left], [SHARE.key]);
  assert.equal(keyOf(await mixed.pick({ exclude: left })), 'local');
  const raw = member(await mixed.pick());
  assert.equal(raw.member.key, SHARE.key);
  assert.deepEqual(mixed.core.admit(raw, ctx(new Set())), { kind: 'refused', reason: 'unreachable' });
  assert.equal(mixed.state.captures, 0);
  const lone = await sharedFixture(t, [SHARE]);
  lone.setPort(null);
  assert.equal(keyOf(await lone.pick({ exclude: lone.core.unreachable(lone.config, READ) })), 'unavailable');
  assert.deepEqual([lone.state.calls, lone.state.written], [[], []]);
});

test('with same-region and cross-region executors a picked share becomes one fenced handoff that keeps its share identity', async t => {
  const { core, config, state, pick, check } = await sharedFixture(t, [CROSS, SHARE, LOCAL]);
  const signal = new AbortController().signal;
  const down = core.unreachable(config, READ);
  assert.deepEqual([...down], [CROSS.key]);
  const first = shared(core.admit(member(await pick({ exclude: down })), ctx(down)));
  assert.deepEqual(first.target, { memberKey: SHARE.key, providerId: 'anthropic', agentDeviceId: 'share:a', shareId: 'a' });
  await core.handoff(SESSION, first, check, signal);
  state.crossUp = true;
  const up = core.unreachable(config, READ);
  assert.equal(up.size, 0);
  const cross = shared(core.admit(member(await pick({ exclude: up })), ctx(up, { sessionId: 's-moved' })));
  assert.equal(cross.target.agentDeviceId, 'share:b');
  await core.handoff('s-moved', cross, check, signal);
  assert.deepEqual(state.calls, [`${SESSION} share:a`, 's-moved share:b']);
  assert.deepEqual([state.written, state.released], [state.calls, []]);
});

test('failover moves from this computer to a shared one and back, each once, and a failed shared start is released, not retried', async t => {
  const { core, config, state, pick, check } = await sharedFixture(t, [LOCAL, SHARE]);
  const signal = new AbortController().signal;
  assert.equal(keyOf(await pick()), 'local');
  const away = new Set(['local', ...core.unreachable(config, READ)]);
  const target = shared(core.admit(member(await pick({ exclude: away })), ctx(new Set(['local']))));
  state.fail = true;
  await assert.rejects(core.handoff(SESSION, target, check, signal), /REMOTE_AGENT_UNAVAILABLE/);
  assert.deepEqual([state.calls, state.written, state.released], [[`${SESSION} share:a`], [`${SESSION} share:a`], [`${SESSION} share:a`]]);
  const back = member(await pick({ exclude: new Set([SHARE.key]) }));
  assert.deepEqual([back.member.key, core.admit(back, ctx(new Set([SHARE.key])))], ['local', { kind: 'own' }]);
  state.fail = false;
  const again = shared(core.admit(member(await pick({ exclude: away })), ctx(new Set(['local']))));
  await core.handoff(SESSION, again, check, signal);
  assert.deepEqual([state.calls.length, state.released.length], [2, 1]);
});

test('a task pinned to a shared computer continues there only while the share can be reached', async t => {
  const { core, config, pick, setPort, state, check } = await sharedFixture(t, [LOCAL, SHARE]);
  const pinned = new Set(['local']);
  const kept = shared(core.admit(member(await pick({ exclude: pinned })), ctx(pinned)));
  await core.handoff(SESSION, kept, check, new AbortController().signal);
  setPort(null);
  const blocked = new Set([...pinned, ...core.unreachable(config, READ)]);
  assert.equal(keyOf(await pick({ exclude: blocked })), 'unavailable');
  assert.deepEqual(state.calls, [`${SESSION} share:a`]);
});

test('access, owner, connection or abort changes stop the executor before it writes, a change after the write releases it, and admissions are single-use, per task and never forged', async t => {
  const { core, config, state, pick, check, setPort, executor } = await sharedFixture(t, [SHARE, LOCAL]);
  state.revoked.add('a');
  assert.deepEqual([...core.unreachable(config, READ)], [SHARE.key]);
  assert.deepEqual(core.admit(member(await pick()), ctx(new Set())), { kind: 'refused', reason: 'access' });
  state.revoked.clear();
  const admitted = async (sessionId = SESSION) => shared(core.admit(member(await pick()), ctx(new Set(), { sessionId })));
  const signal = new AbortController().signal;
  const stale = await admitted();
  state.beforeWrite = async () => { state.epoch++; };
  await assert.rejects(core.handoff(SESSION, stale, check, signal), /ACCESS_REVOKED/);
  state.beforeWrite = async () => {};
  await assert.rejects(core.handoff(SESSION, stale, check, signal), /not admitted/);
  const owned = await admitted();
  state.beforeWrite = async () => { state.owner = 'owner-b'; };
  await assert.rejects(core.handoff(SESSION, owned, check, signal), /owner changed/);
  state.owner = 'owner-a';
  state.beforeWrite = async () => {};
  const old = await admitted();
  setPort({ ...executor });
  await assert.rejects(core.handoff(SESSION, old, check, signal), /earlier connection/);
  setPort(executor);
  const aborted = new AbortController();
  const cancelled = await admitted();
  state.beforeWrite = async () => { aborted.abort(new Error('turn stopped')); };
  await assert.rejects(core.handoff(SESSION, cancelled, check, aborted.signal), /turn stopped/);
  state.beforeWrite = async () => {};
  assert.deepEqual(state.written, []);
  const elsewhere = await admitted('s-other');
  const forged = { kind: 'share' as const, target: { ...elsewhere.target, shareId: 'zzz', agentDeviceId: 'share:zzz' }, access: { assertCurrent() {} }, executor, task: elsewhere.task };
  for (const attempt of [() => core.handoff(SESSION, elsewhere, check, signal), () => core.handoff('s-other', { ...elsewhere }, check, signal),
    () => core.handoff('s-9', forged, check, signal)]) await assert.rejects(attempt, /not admitted/);
  const late = await admitted();
  state.afterWrite = async () => { state.epoch++; };
  await assert.rejects(core.handoff(SESSION, late, check, signal), /ACCESS_REVOKED/);
  assert.deepEqual([state.calls.length, state.written, state.released.length], [4, [`${SESSION} share:a`], 4]);
});

test('rebalance, excluded, stale, guest or blank controllers and malformed share picks are refused without reading access or calling the executor', async t => {
  const { core, state, pick } = await sharedFixture(t, [SHARE, LOCAL]);
  const real = member(await pick());
  const staleResolved = { ...real, resolved: real.resolved.map(r => r.member.key === SHARE.key
    ? { ...r, providerContinuity: { stale: true, remainingMs: 0 } } : r) };
  const malformed = { ...real, member: { ...real.member, agentDeviceId: 'mini' } as ProviderGroupMember };
  const guest = providerShareGuestPeer('a', 'member', 'guest-device');
  assert.deepEqual([
    core.admit(real, ctx(new Set(), { quotaRebalance: true })),
    core.admit(real, ctx(new Set([SHARE.key]))),
    core.admit(staleResolved, ctx(new Set())),
    core.admit(real, ctx(new Set(), { controller: guest })),
    core.admit(real, ctx(new Set(), { controller: ' ' })),
    core.admit(malformed, ctx(new Set())),
  ].map(admission => admission.kind === 'refused' ? admission.reason : admission.kind), ['rebalance', 'excluded', 'stale', 'guest', 'guest', 'invalid']);
  assert.deepEqual(core.admit(real, ctx(new Set(), { controller: MINI.agentDeviceId })).kind, 'share');
  assert.equal(state.captures, 1);
  assert.deepEqual(state.calls, []);
});

test('one session hands off to a shared computer once at a time, including while a failed handoff is being released', async t => {
  const { core, state, pick, check } = await sharedFixture(t, [SHARE, LOCAL]);
  const signal = new AbortController().signal;
  const gate = Promise.withResolvers<void>();
  state.beforeWrite = () => gate.promise;
  const first = core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set()))), check, signal);
  const second = core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set()))), check, signal)
    .then(() => 'handed off twice', (error: Error) => error.message);
  gate.resolve();
  await first;
  assert.match(await second, /already in progress/);
  state.beforeWrite = async () => {};
  assert.equal(await core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set()))), check, signal), false);
  state.grants.clear();
  await core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set()))), check, signal);
  assert.deepEqual(state.calls, [`${SESSION} share:a`, `${SESSION} share:a`]);
  state.grants.clear();
  const releasing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  state.fail = true;
  state.beforeRelease = () => { releasing.resolve(); return released.promise; };
  const failing = core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set()))), check, signal)
    .then(() => 'handed off', (error: Error) => error.message);
  await releasing.promise;
  const during = shared(core.admit(member(await pick()), ctx(new Set())));
  await assert.rejects(core.handoff(SESSION, during, check, signal), /already in progress/);
  released.resolve();
  assert.match(await failing, /REMOTE_AGENT_UNAVAILABLE/);
  assert.deepEqual([state.calls.length, state.released], [3, [`${SESSION} share:a`]]);
});

test('the handoff carries the engine and model frozen at admission with the stored cc read as claude-code, a change of either afterwards voids it, and a non-remote engine or a blank model is refused as invalid and left out before picking', async t => {
  const { core, config, state, pick, check } = await sharedFixture(t, [SHARE, LOCAL]);
  const signal = new AbortController().signal;
  const context = ctx(new Set());
  const admitted = shared(core.admit(member(await pick()), context));
  assert.deepEqual(admitted.task, TASK);
  assert.ok(Object.isFrozen(admitted.task));
  (context as { model: string }).model = 'claude-opus-5-6';
  await core.handoff(SESSION, admitted, check, signal);
  state.grants.clear();
  for (const changed of [{ ...TASK, model: 'claude-opus-5-6' }, { ...TASK, agentKind: 'codex' }, null]) {
    const before = shared(core.admit(member(await pick()), ctx(new Set())));
    state.task = changed;
    await assert.rejects(core.handoff(SESSION, before, check, signal), /another engine or model/);
    state.task = TASK;
    const during = shared(core.admit(member(await pick()), ctx(new Set())));
    state.beforeWrite = async () => { state.task = changed; };
    await assert.rejects(core.handoff(SESSION, during, check, signal), /another engine or model/);
    state.beforeWrite = async () => {};
    state.task = TASK;
  }
  assert.deepEqual([state.tasks, state.written.length, state.released.length], [[TASK, TASK, TASK, TASK], 1, 3]);
  state.task = { ...TASK, agentKind: 'cc' };
  const stored = shared(core.admit(member(await pick()), ctx(new Set(), { agentKind: 'cc' })));
  assert.deepEqual([stored.task, [...core.unreachable(config, { sessionId: SESSION, agentKind: 'cc', model: MODEL })]], [TASK, []]);
  await core.handoff(SESSION, stored, check, signal);
  state.task = TASK;
  assert.deepEqual([state.tasks.at(-1), state.written.length], [TASK, 2]);
  const captures = state.captures;
  for (const read of [{ agentKind: 'acp', model: MODEL }, { ...TASK, model: '' }, { ...TASK, model: '  ' }, { ...TASK, model: null }]) {
    assert.deepEqual(core.admit(member(await pick()), ctx(new Set(), read)), { kind: 'refused', reason: 'invalid' });
    const left = core.unreachable(config, { sessionId: SESSION, ...read });
    assert.deepEqual([...left], [SHARE.key]);
    assert.equal(keyOf(await pick({ exclude: left })), 'local');
  }
  assert.deepEqual([state.captures, state.calls.length], [captures, 5]);
});

test('a lease alone is not a successful handoff: without a matching granted execution authorization the shared computer is released and the handoff refused', async t => {
  const { core, state, pick, check } = await sharedFixture(t, [SHARE, LOCAL]);
  const signal = new AbortController().signal;
  const admitted = async () => shared(core.admit(member(await pick()), ctx(new Set())));
  for (const mode of ['none', 'pending', 'other-share', 'other-session', 'other-member', 'stale'] as const) {
    state.grantMode = mode;
    const before = state.released.length;
    await assert.rejects(core.handoff(SESSION, await admitted(), check, signal), /no execution authorization|grant ended/);
    assert.equal(state.released.length, before + 1, mode);
  }
  state.grantMode = 'granted';
  const kept = await admitted();
  await core.handoff(SESSION, kept, check, signal);
  core.authorized(SESSION, kept);
  for (const mode of ['none', 'pending', 'other-share', 'other-session', 'other-member', 'stale'] as const) {
    state.grantMode = mode;
    assert.throws(() => core.authorized(SESSION, kept), /no execution authorization|grant ended/, mode);
  }
  state.grantMode = 'granted';
  state.epoch++;
  assert.throws(() => core.authorized(SESSION, kept), /ACCESS_REVOKED/);
});

test('a shared member whose real session route is not proven is left out before the pick, so a mixed group runs elsewhere and a share-only group is unavailable', async t => {
  const { core, config, state, pick } = await sharedFixture(t, [SHARE, LOCAL]);
  assert.deepEqual([...core.unreachable(config, READ)], []);
  state.routable = false;
  assert.deepEqual([...core.unreachable(config, READ)], [SHARE.key]);
  assert.deepEqual(core.admit(member(await pick()), ctx(new Set())), { kind: 'refused', reason: 'unreachable' });
  assert.equal(keyOf(await pick({ exclude: core.unreachable(config, READ) })), 'local');
  assert.deepEqual([...core.unreachable(config, { ...READ, sessionId: UNPROVEN })], [SHARE.key]);
  assert.deepEqual(state.calls, []);
});

test('a standing lease is continued without asking the owner again until the task, the proof or the lease changes, and leaving gives it back once', async t => {
  const { core, state, pick, check } = await sharedFixture(t, [SHARE, LOCAL]);
  const signal = new AbortController().signal;
  const hand = async () => core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set(), { model: state.task!.model }))), check, signal);
  assert.deepEqual([await hand(), await hand(), state.calls.length], [true, false, 1]);
  state.task = { ...TASK, model: 'claude-sonnet-5-5' };
  assert.deepEqual([await hand(), await hand(), state.calls.length], [true, false, 2]);
  state.grants.clear();
  assert.deepEqual([await hand(), state.calls.length, state.released.length], [true, 3, 0]);
  core.leave(SESSION);
  core.leave(SESSION);
  core.leave('s-never');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([state.released, state.grants.size], [[`${SESSION} share:a`], 0]);
  assert.deepEqual([await hand(), state.calls.length], [true, 4]);
  const standing = state.grants.get(SESSION)!;
  state.grants.delete(SESSION);
  await core.handoff('s-other', shared(core.admit(member(await pick()), ctx(new Set(), { sessionId: 's-other', model: state.task.model }))), check, signal);
  state.grants.set(SESSION, standing);
  core.leave(SESSION);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([state.released.length, [...state.grants.keys()]], [2, ['s-other']]);
});

test('a lease on a computer that is not proven to hold this task history is released and refused, and a proof lost after the handoff voids the authorization', async t => {
  const { core, state, pick, check } = await sharedFixture(t, [SHARE, LOCAL]);
  const signal = new AbortController().signal;
  state.history = 'exec-2';
  await assert.rejects(core.handoff(SESSION, shared(core.admit(member(await pick()), ctx(new Set()))), check, signal), /no proven session route or history/);
  assert.deepEqual([state.calls.length, state.released.length, state.grants.size], [1, 1, 0]);
  state.history = 'exec-1';
  const kept = shared(core.admit(member(await pick()), ctx(new Set())));
  await core.handoff(SESSION, kept, check, signal);
  core.authorized(SESSION, kept);
  state.routable = false;
  assert.throws(() => core.authorized(SESSION, kept), /no proven session route or history/);
});
