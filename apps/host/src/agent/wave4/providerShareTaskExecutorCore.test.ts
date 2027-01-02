import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { providerShareHostPeer } from '@cindy/device-link';
import type { ShareLinkTarget } from './providerShareExecutorLinkContract.js';
import { isRemoteStartupRestartRecoverableError } from '../../../../desktop/src/shared/sharedTaskRecovery.js';
import {
  PROVIDER_SHARE_TASK_EXECUTOR_LIMITS, createProviderShareTaskExecutorCore, type ShareTaskAllocateRequest,
  type ShareTaskExecutorPorts, type ShareTaskTarget,
} from './providerShareTaskExecutorCore.js';

const SHARE = 'share-a';
const HOST = 'desk';
const OWNER = providerShareHostPeer(SHARE, HOST);
const GEN = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const exec = (device: string) => providerShareHostPeer(SHARE, device);
const TARGET: ShareTaskTarget = Object.freeze({
  memberKey: 'share:member-1', providerId: 'provider-1', agentDeviceId: `share:${SHARE}`, shareId: SHARE,
});
const TASK = Object.freeze({ agentKind: 'claude-code' as const, model: 'model-a' });
const refused = /SHARED_TASK_RECOVERY_|REMOTE_AGENT_|AbortError|stale share|aborted/;

function capsOf(directGuestExecution: boolean, ...kinds: string[]) {
  return {
    version: 1, maxRuns: 4, uploadChunkBytes: 1024, maxPayloadBytes: 1 << 20, directGuestExecution,
    agents: kinds.map(kind => ({ kind, available: true })),
  };
}

type Reply = unknown | ((request: ShareTaskAllocateRequest, signal: AbortSignal) => Promise<unknown>);

async function settle(turns = 8) {
  for (let i = 0; i < turns; i++) await nextTurn();
}

function harness(t: TestContext, extra: Partial<ShareTaskExecutorPorts> = {}) {
  const state = {
    epoch: 0, shared: true, same: true, restarting: false, wanted: true,
    stamps: new Map<string, string | null>([[OWNER, 'owner-1']]),
    replies: [] as Reply[],
    allocations: [] as ShareTaskAllocateRequest[],
    releases: [] as { peer: string; generation: string; sessionId: string; epoch: number }[],
    opened: [] as string[], ownerConnects: 0, probed: [] as string[],
    targets: [] as ShareLinkTarget[],
    caps: capsOf(true, 'claude-code') as unknown,
    openHook: undefined as undefined | ((peer: string) => Promise<void> | void),
    capsHook: undefined as undefined | ((target: ShareLinkTarget) => Promise<void> | void),
    connectStamp: undefined as undefined | ((target: ShareLinkTarget) => string | null | undefined),
    releaseHook: undefined as undefined | (() => Promise<void>),
    releaseFails: false,
    now: 1_000_000, mono: 5_000,
    timers: new Set<{ at: number; fire: () => void }>(),
    invalidated: new Set<() => void>(),
  };
  const ports: ShareTaskExecutorPorts = {
    capture(shareId) {
      if (!state.shared || shareId !== SHARE) throw new Error('not shared');
      const epoch = state.epoch;
      return {
        shareId, memberId: 'member-1', hostDeviceId: HOST, accessEpoch: epoch,
        assertCurrent() { if (state.epoch !== epoch || !state.shared) throw new Error('stale share'); },
      };
    },
    connectionStamp: peer => state.stamps.get(peer) ?? null,
    sameRegion: shareId => shareId === SHARE && state.same,
    async connect(target) {
      state.targets.push(target);
      if (target.role === 'owner') {
        state.ownerConnects++;
        await nextTurn();
      } else {
        state.opened.push(target.wirePeer);
        target.grant.assertCurrent();
        await state.openHook?.(target.wirePeer);
        if (!state.stamps.has(target.wirePeer)) state.stamps.set(target.wirePeer, `${target.wirePeer}-1`);
      }
      const forced = state.connectStamp?.(target);
      return (forced !== undefined ? forced : state.stamps.get(target.wirePeer) ?? 'none') as string;
    },
    async allocate(target, request, signal) {
      assert.equal(target.role, 'owner');
      assert.equal(target.wirePeer, OWNER);
      target.access.assertCurrent();
      state.allocations.push(structuredClone(request));
      const reply = state.replies.shift();
      if (typeof reply === 'function') return (reply as (r: ShareTaskAllocateRequest, s: AbortSignal) => Promise<unknown>)(request, signal);
      await nextTurn();
      return reply;
    },
    async release(target, request) {
      state.releases.push({
        peer: target.wirePeer, generation: request.generation, sessionId: request.sessionId, epoch: target.access.accessEpoch,
      });
      await state.releaseHook?.();
      if (state.releaseFails) throw new Error('owner offline');
    },
    async caps(target) {
      state.probed.push(target.wirePeer);
      state.targets.push(target);
      if (target.role === 'executor') target.grant.assertCurrent();
      await state.capsHook?.(target);
      if (target.role === 'executor') target.grant.assertCurrent();
      return state.caps;
    },
    restarting: () => state.restarting,
    wanted: () => state.wanted,
    onInvalidated(listener) {
      state.invalidated.add(listener);
      return () => { state.invalidated.delete(listener); };
    },
    setTimer(delayMs, fire) {
      const timer = { at: state.mono + Math.max(0, delayMs), fire };
      state.timers.add(timer);
      return () => { state.timers.delete(timer); };
    },
    now: () => state.now,
    monotonic: () => state.mono,
    ...extra,
  };
  const executor = createProviderShareTaskExecutorCore(ports);
  t.after(() => executor.dispose());
  const advance = async (ms: number) => {
    const until = state.mono + ms;
    for (;;) {
      const due = [...state.timers].filter(timer => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      state.timers.delete(due);
      state.now += due.at - state.mono;
      state.mono = due.at;
      due.fire();
      await settle();
    }
    state.now += until - state.mono;
    state.mono = until;
  };
  const invalidate = async () => {
    for (const listener of [...state.invalidated]) listener();
    await settle();
  };
  return { state, ports, executor, advance, invalidate };
}

function granted(device: string, generation: string, extra: Record<string, unknown> = {}) {
  return { deviceId: device, generation, leaseDurationMs: 30 * 60_000, ...extra };
}

const noop = () => {};

test('同区交接按申请、核对、连接、查能力的顺序写入授权，读取口给出执行电脑与代次', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1)));
  assert.equal(executor.reachable(TARGET), true);
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  assert.deepEqual(state.allocations, [{ op: 'allocate', sessionId: 's1', agentKind: 'claude-code', model: 'model-a' }]);
  assert.deepEqual(state.opened, [exec('exec-1')]);
  assert.deepEqual(state.probed, [exec('exec-1')]);
  const grant = executor.authorization('s1', TARGET.memberKey);
  assert.ok(grant);
  assert.equal(grant.executorPeer, exec('exec-1'));
  assert.equal(grant.generation, GEN(1));
  assert.equal(grant.expiresAt, state.now + 30 * 60_000);
  grant.assertCurrent();
  assert.deepEqual(state.releases, []);
});

test('跨区未接时不可达，交接直接拒绝且不申请名额', async t => {
  const { state, executor } = harness(t);
  state.same = false;
  assert.equal(executor.reachable(TARGET), false);
  await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK), refused);
  assert.deepEqual(state.allocations, []);
});

test('跨区端口未接通时不可达，接通后可达并通过跨区端口连接属主和执行电脑，戳也取跨区链路的', async t => {
  const crossOpened: string[] = [];
  const crossStamps = new Map<string, string>();
  let wired = false;
  let same = false;
  const crossLink = {
    connectionStamp: (peer: string) => crossStamps.get(peer) ?? null,
    async connect(target: ShareLinkTarget) {
      crossOpened.push(target.wirePeer);
      crossStamps.set(target.wirePeer, `${target.wirePeer}~1`);
      return `${target.wirePeer}~1`;
    },
  };
  const { state, executor } = harness(t, {
    sameRegion: () => same,
    crossRegion: () => wired ? crossLink : null,
  });
  state.replies.push(granted('exec-2', GEN(2)));
  assert.equal(executor.reachable(TARGET), false);
  wired = true;
  assert.equal(executor.reachable(TARGET), true);
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  assert.deepEqual(crossOpened, [OWNER, exec('exec-2')]);
  assert.equal(state.ownerConnects, 0);
  assert.deepEqual(state.opened, []);
  const grant = executor.authorization('s1', TARGET.memberKey)!;
  grant.assertCurrent();
  state.stamps.set(OWNER, 'same-owner-2');
  grant.assertCurrent();
  crossStamps.set(OWNER, `${OWNER}~2`);
  assert.throws(() => grant.assertCurrent(), refused);
  crossStamps.set(OWNER, `${OWNER}~1`);
  grant.assertCurrent();
  crossStamps.set(exec('exec-2'), `${exec('exec-2')}~2`);
  assert.throws(() => grant.assertCurrent(), refused);
  crossStamps.set(exec('exec-2'), `${exec('exec-2')}~1`);
  same = true;
  await executor.release('s1', TARGET);
  assert.deepEqual(state.releases, []);
});

test('跨区端口本身抛错时 reachable 返回 false，不向上抛', async t => {
  const { executor } = harness(t, {
    sameRegion: () => { throw new Error('region lookup failed'); },
  });
  assert.equal(executor.reachable(TARGET), false);
});

test('分享已撤或目标与分享不符时不可达', async t => {
  const { state, executor } = harness(t);
  assert.equal(executor.reachable({ ...TARGET, agentDeviceId: 'share:other' }), false);
  state.shared = false;
  assert.equal(executor.reachable(TARGET), false);
});

test('申请之后每一步失败都撤回同一代次的名额，不写授权', async t => {
  const cases: [string, (s: ReturnType<typeof harness>['state']) => void, Reply][] = [
    ['连接失败', s => { s.openHook = () => { throw new Error('link down'); }; }, granted('exec-1', GEN(1))],
    ['能力不足', s => { s.caps = capsOf(false, 'claude-code'); }, granted('exec-1', GEN(1))],
    ['没有同类引擎', s => { s.caps = capsOf(true, 'codex'); }, granted('exec-1', GEN(1))],
    ['租约无效', () => {}, granted('exec-1', GEN(1), { leaseDurationMs: 31 * 60_000 })],
    ['执行电脑缺失', () => {}, { generation: GEN(1), leaseDurationMs: 60_000 }],
    ['返回关联分享执行', () => {}, granted('exec-1', GEN(1), { linkedShareExecutor: true })],
    ['连接后分享授权变化', s => { s.openHook = () => { s.epoch++; }; }, granted('exec-1', GEN(1))],
    ['查能力时属主连接代次变化', s => { s.capsHook = () => { s.stamps.set(OWNER, 'owner-2'); }; }, granted('exec-1', GEN(1))],
    ['查能力时执行电脑连接代次变化', s => { s.capsHook = p => { s.stamps.set(p.wirePeer, 'exec-2'); }; }, granted('exec-1', GEN(1))],
    ['建链回的戳与链路当前戳不符', s => { s.connectStamp = p => p.role === 'executor' ? 'stale' : undefined; }, granted('exec-1', GEN(1))],
  ];
  for (const [name, arrange, reply] of cases) {
    await t.test(name, async st => {
      const { state, executor } = harness(st);
      arrange(state);
      state.replies.push(reply);
      await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK), refused);
      assert.deepEqual(state.releases.map(r => [r.peer, r.generation, r.sessionId]), [[OWNER, GEN(1), 's1']]);
      assert.equal(state.releases[0]?.epoch, state.epoch);
      assert.equal(executor.authorization('s1', TARGET.memberKey), null);
    });
  }
});

test('属主要求重试预备或答复不可用时按失败处理，没有代次就不发撤回', async t => {
  for (const reply of [{ standbyRetry: true }, { canPrepareStandby: true }, undefined, 'exec-1', { deviceId: 'exec-1', generation: 'nope' }]) {
    await t.test(JSON.stringify(reply) ?? 'undefined', async st => {
      const { state, executor } = harness(st);
      state.replies.push(reply);
      await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK), refused);
      assert.deepEqual(state.releases, []);
      assert.equal(executor.authorization('s1', TARGET.memberKey), null);
    });
  }
});

test('D4 的 check 在异步步骤后失效时撤回名额', async t => {
  const { state, executor } = harness(t);
  let alive = true;
  state.openHook = () => { alive = false; };
  state.replies.push(granted('exec-1', GEN(1)));
  await assert.rejects(executor.handoff('s1', TARGET, () => { if (!alive) throw new Error('aborted by group'); },
    new AbortController().signal, TASK), /aborted by group/);
  assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
});

test('取消后迟到的申请回包撤回自己的代次，不写授权', async t => {
  const { state, executor } = harness(t);
  let resolve!: (value: unknown) => void;
  state.replies.push(() => new Promise(r => { resolve = r; }));
  const abort = new AbortController();
  const pending = executor.handoff('s1', TARGET, noop, abort.signal, TASK);
  await nextTurn();
  abort.abort();
  resolve(granted('exec-1', GEN(1)));
  await assert.rejects(pending, refused);
  await nextTurn();
  assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
  assert.deepEqual(state.opened, []);
});

test('迟到的旧回包不撤新名额，也不覆盖新授权', async t => {
  const { state, executor } = harness(t);
  let resolveOld!: (value: unknown) => void;
  state.replies.push(() => new Promise(r => { resolveOld = r; }));
  const old = executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await nextTurn();
  state.replies.push(granted('exec-2', GEN(2)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  resolveOld(granted('exec-1', GEN(1)));
  await assert.rejects(old, refused);
  assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
  const grant = executor.authorization('s1', TARGET.memberKey);
  assert.equal(grant?.generation, GEN(2));
  assert.equal(grant?.executorPeer, exec('exec-2'));
});

test('release 撤回当前代次、可重复调用，撤回失败也不抛', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  const grant = executor.authorization('s1', TARGET.memberKey)!;
  state.releaseFails = true;
  await executor.release('s1', TARGET);
  await executor.release('s1', TARGET);
  assert.deepEqual(state.releases.map(r => [r.peer, r.generation]), [[OWNER, GEN(1)]]);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
  assert.throws(() => grant.assertCurrent(), refused);
});

test('交接进行中 release 会让迟到的回包撤回自己的代次', async t => {
  const { state, executor } = harness(t);
  let resolve!: (value: unknown) => void;
  state.replies.push(() => new Promise(r => { resolve = r; }));
  const pending = executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await nextTurn();
  await executor.release('s1', TARGET);
  resolve(granted('exec-1', GEN(1)));
  await assert.rejects(pending, refused);
  assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
});

test('同会话同成员同引擎同模型再次交接时指定原执行电脑', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  assert.equal(state.allocations[1]?.preferredExecutorDeviceId, 'exec-1');
  assert.equal(executor.authorization('s1', TARGET.memberKey)?.generation, GEN(2));
  assert.deepEqual(state.releases, []);
});

test('再次交接时属主换了执行电脑按 history 失败并撤回新名额', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1)), granted('exec-9', GEN(2)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK), /SHARED_TASK_RECOVERY_history/);
  assert.deepEqual(state.releases.map(r => r.generation), [GEN(2)]);
  assert.deepEqual(state.opened, [exec('exec-1')]);
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
});

test('本地会话切换模型或引擎后旧授权不复用', async t => {
  for (const next of [{ agentKind: 'claude-code' as const, model: 'model-b' }, { agentKind: 'codex' as const, model: 'model-a' }]) {
    await t.test(`${next.agentKind}/${next.model}`, async st => {
      const { state, executor } = harness(st);
      state.caps = capsOf(true, 'claude-code', 'codex');
      state.replies.push(granted('exec-1', GEN(1)), granted('exec-3', GEN(3)));
      await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
      const old = executor.authorization('s1', TARGET.memberKey)!;
      await executor.handoff('s1', TARGET, noop, new AbortController().signal, next);
      assert.equal(state.allocations[1]?.preferredExecutorDeviceId, undefined);
      assert.equal(state.allocations[1]?.model, next.model);
      assert.equal(state.allocations[1]?.agentKind, next.agentKind);
      assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
      assert.throws(() => old.assertCurrent(), refused);
      assert.equal(executor.authorization('s1', TARGET.memberKey)?.generation, GEN(3));
    });
  }
});

test('读取口在过期、分享授权变化或连接代次变化时返回空', async t => {
  const cases: [string, (s: ReturnType<typeof harness>['state']) => void][] = [
    ['过期', s => { s.mono += 30 * 60_000; }],
    ['墙钟过期', s => { s.now += 30 * 60_000; }],
    ['accessEpoch 变化', s => { s.epoch++; }],
    ['属主连接代次变化', s => { s.stamps.set(OWNER, 'owner-2'); }],
    ['执行电脑断开', s => { s.stamps.set(exec('exec-1'), null); }],
  ];
  for (const [name, change] of cases) {
    await t.test(name, async st => {
      const { state, executor } = harness(st);
      state.replies.push(granted('exec-1', GEN(1)));
      await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
      const grant = executor.authorization('s1', TARGET.memberKey)!;
      change(state);
      assert.equal(executor.authorization('s1', TARGET.memberKey), null);
      assert.throws(() => grant.assertCurrent(), refused);
    });
  }
});

test('过期的旧授权不再指定原执行电脑', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1), { leaseDurationMs: 60_000 }), granted('exec-4', GEN(4)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  state.mono += 60_000;
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  assert.equal(state.allocations[1]?.preferredExecutorDeviceId, undefined);
  assert.equal(executor.authorization('s1', TARGET.memberKey)?.generation, GEN(4));
});

test('属主正在重启时先确认属主可用再申请', async t => {
  const { state, executor } = harness(t);
  state.restarting = true;
  state.replies.push(granted('exec-1', GEN(1)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  assert.deepEqual(state.probed, [OWNER, exec('exec-1')]);
  assert.equal(state.targets.find(target => target.wirePeer === OWNER && target.role === 'owner')?.role, 'owner');
});

test('dispose 撤回全部授权且之后拒绝交接', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await executor.dispose();
  assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
  assert.equal(executor.reachable(TARGET), false);
  await assert.rejects(executor.handoff('s2', TARGET, noop, new AbortController().signal, TASK), refused);
});

const LEASE = 30 * 60_000;
const RENEW_AT = 20 * 60_000;

async function grantedLease(t: TestContext, extra: Partial<ShareTaskExecutorPorts> = {}) {
  const h = harness(t, extra);
  h.state.replies.push(granted('exec-1', GEN(1)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  return { ...h, first: h.executor.authorization('s1', TARGET.memberKey)! };
}

test('先建属主链路并钉戳再申请；查能力时执行电脑凭据为 pending，写入后 pending 立即失效', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1)));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  assert.deepEqual(state.targets.map(target => [target.role, target.wirePeer]),
    [['owner', OWNER], ['executor', exec('exec-1')], ['executor', exec('exec-1')]]);
  const pending = state.targets[2] as Extract<ShareLinkTarget, { role: 'executor' }>;
  assert.equal(pending.grant.phase, 'pending');
  assert.equal(pending.grant.hostDeviceId, HOST);
  assert.equal(pending.grant.executorDeviceId, 'exec-1');
  assert.throws(() => pending.grant.assertCurrent(), refused);
  const grant = executor.authorization('s1', TARGET.memberKey)!;
  assert.equal(grant.phase, 'granted');
  assert.equal(grant.hostDeviceId, HOST);
  grant.assertCurrent();
});

test('属主建链后链路戳为空或已换时不申请名额', async t => {
  for (const stamp of [null, 'owner-0']) {
    await t.test(String(stamp), async st => {
      const { state, executor } = harness(st);
      state.connectStamp = target => target.role === 'owner' ? stamp : undefined;
      state.replies.push(granted('exec-1', GEN(1)));
      await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK), refused);
      assert.deepEqual(state.allocations, []);
    });
  }
});

test('建链返回后执行电脑链路再换，pending 与 granted 凭据都由 assertCurrent 拒绝', async t => {
  await t.test('pending 阶段换链', async st => {
    const { state, executor } = harness(st);
    state.capsHook = target => { state.stamps.set(target.wirePeer, 'exec-swapped'); };
    state.replies.push(granted('exec-1', GEN(1)));
    await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK), refused);
    assert.deepEqual(state.releases.map(r => r.generation), [GEN(1)]);
  });
  await t.test('granted 之后换链', async st => {
    const { state, executor, first } = await grantedLease(st);
    state.stamps.set(exec('exec-1'), 'exec-swapped');
    assert.throws(() => first.assertCurrent(), refused);
    assert.equal(executor.authorization('s1', TARGET.memberKey), null);
  });
});

test('续租：到点申请、换代、旧凭据继续有效，按新租约到期', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  const first = h.executor.authorization('s1', TARGET.memberKey)!;
  await h.advance(RENEW_AT);
  await settle();
  assert.equal(h.state.allocations.length, 2);
  assert.equal(h.state.allocations[1]?.preferredExecutorDeviceId, 'exec-1');
  const renewed = h.executor.authorization('s1', TARGET.memberKey)!;
  assert.equal(renewed.generation, GEN(2));
  assert.equal(renewed.executorPeer, first.executorPeer);
  first.assertCurrent();
  h.state.mono += LEASE - RENEW_AT + 1;
  h.state.now += LEASE - RENEW_AT + 1;
  first.assertCurrent();
  renewed.assertCurrent();
  h.state.mono += RENEW_AT;
  h.state.now += RENEW_AT;
  assert.throws(() => first.assertCurrent(), refused);
  assert.throws(() => renewed.assertCurrent(), refused);
  assert.deepEqual(h.state.releases, []);
});

test('续租时链路真的重建：旧凭据失效，新凭据钉新戳', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  const first = h.executor.authorization('s1', TARGET.memberKey)!;
  h.state.openHook = peer => { h.state.stamps.set(peer, 'exec-rebuilt'); };
  await h.advance(RENEW_AT);
  await settle();
  assert.throws(() => first.assertCurrent(), refused);
  const renewed = h.executor.authorization('s1', TARGET.memberKey)!;
  assert.equal(renewed.generation, GEN(2));
  renewed.assertCurrent();
});

test('到期判断在 assertCurrent 里，不依赖计时器触发', async t => {
  const { state, first } = await grantedLease(t);
  state.mono += LEASE;
  assert.throws(() => first.assertCurrent(), refused);
});

test('续租失败按退避重试，到期仍失败按 expired 结束并通知上层', async t => {
  const h = harness(t);
  const ends: string[] = [];
  h.executor.onEnded((sessionId, memberKey, reason) => { ends.push(`${sessionId}|${memberKey}|${reason}`); });
  h.state.replies.push(granted('exec-1', GEN(1)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  for (let i = 0; i < 40; i++) h.state.replies.push(async () => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] owner busy'); });
  await h.advance(RENEW_AT);
  await settle();
  const atRenew = h.state.allocations.length;
  assert.equal(atRenew, 2);
  await h.advance(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewRetryMinMs);
  assert.equal(h.state.allocations.length, 3);
  await h.advance(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewRetryMinMs * 2);
  assert.equal(h.state.allocations.length, 4);
  await h.advance(LEASE);
  const retried = h.state.allocations.length;
  assert.ok(retried > 4 && retried < 40, String(retried));
  assert.deepEqual(ends, [`s1|${TARGET.memberKey}|shared-grant-expired`]);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
  assert.equal(h.state.timers.size, 0);
  await h.advance(LEASE);
  assert.equal(h.state.allocations.length, retried);
});

test('续租时属主换了执行电脑：按 history 结束，撤回新名额，不换机', async t => {
  const h = harness(t);
  const ends: string[] = [];
  h.executor.onEnded((_s, _m, reason) => { ends.push(reason); });
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-9', GEN(2)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await h.advance(RENEW_AT);
  await settle();
  assert.deepEqual(ends, ['shared-executor-changed']);
  assert.deepEqual(h.state.releases.map(r => r.generation), [GEN(2)]);
  assert.deepEqual(h.state.opened, [exec('exec-1')]);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
  assert.equal(h.state.timers.size, 0);
});

function heldRenewal(h: ReturnType<typeof harness>) {
  let resolve!: (value: unknown) => void;
  let aborted = false;
  h.state.replies.push((_request: ShareTaskAllocateRequest, signal: AbortSignal) => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return new Promise(r => { resolve = r; });
  });
  return { reply: (value: unknown) => resolve(value), aborted: () => aborted };
}

test('续租途中停止、撤权、换号或 dispose：取消计时器，迟到的续租回包按当前授权撤回新名额', async t => {
  const cases: [string, (h: ReturnType<typeof harness>) => Promise<void>, boolean][] = [
    ['停止', h => h.executor.release('s1', TARGET), true],
    ['撤权', async h => { h.state.shared = false; await h.invalidate(); }, false],
    ['换号或 hold', async h => { h.state.epoch++; h.state.shared = false; await h.invalidate(); }, false],
    ['分享授权代次变化', async h => { h.state.epoch++; await h.invalidate(); }, true],
    ['dispose', h => h.executor.dispose(), true],
  ];
  for (const [name, interrupt, sendsRelease] of cases) {
    await t.test(name, async st => {
      const h = harness(st);
      h.state.replies.push(granted('exec-1', GEN(1)));
      await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
      const held = heldRenewal(h);
      await h.advance(RENEW_AT);
      await settle();
      assert.equal(h.state.allocations.length, 2);
      await interrupt(h);
      assert.equal(held.aborted(), true);
      const before = h.state.releases.length;
      held.reply(granted('exec-1', GEN(2)));
      await settle();
      const late = h.state.releases.slice(before).map(r => r.generation);
      assert.deepEqual(late, sendsRelease ? [GEN(2)] : []);
      assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
      assert.equal(h.state.timers.size, 0);
      await h.advance(LEASE * 2);
      assert.equal(h.state.allocations.length, 2);
    });
  }
});

test('不在跑的会话到点不续租，按租约到期结束', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  h.state.wanted = false;
  await h.advance(LEASE);
  assert.equal(h.state.allocations.length, 1);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
});

test('撤回用发送时的当前 access；分享已不在时不发，靠属主租约收回', async t => {
  await t.test('accessEpoch 变了仍按新 access 撤回', async st => {
    const { state, executor } = await grantedLease(st);
    state.epoch++;
    await executor.release('s1', TARGET);
    assert.deepEqual(state.releases.map(r => [r.generation, r.epoch]), [[GEN(1), 1]]);
  });
  await t.test('分享已撤时不发', async st => {
    const { state, executor } = await grantedLease(st);
    state.shared = false;
    await executor.release('s1', TARGET);
    assert.deepEqual(state.releases, []);
  });
});

test('撤回有超时，属主不回也不会卡住停止', async t => {
  const { state, executor, advance } = await grantedLease(t);
  state.releaseHook = () => new Promise(() => {});
  let done = false;
  const releasing = executor.release('s1', TARGET).then(() => { done = true; });
  await settle();
  assert.equal(done, false);
  await advance(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.releaseTimeoutMs);
  await releasing;
  assert.equal(done, true);
});

test('复用原执行电脑的申请结果未知时，本地旧授权不再可读', async t => {
  const { state, executor, first } = await grantedLease(t);
  state.replies.push(async () => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] link lost'); });
  await assert.rejects(executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK));
  assert.equal(state.allocations[1]?.preferredExecutorDeviceId, 'exec-1');
  assert.equal(executor.authorization('s1', TARGET.memberKey), null);
  assert.throws(() => first.assertCurrent(), refused);
});

test('授权表满时先清过期项，再清不在跑的；全在跑时拒绝新交接、撤回新名额，不撤回在跑的任务', async t => {
  const limit = PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.grants;
  const running = new Set<string>();
  const h = harness(t, { wanted: sessionId => running.has(sessionId) });
  const fill = async (from: number, to: number, lease = LEASE) => {
    for (let i = from; i < to; i++) {
      h.state.replies.push(granted('exec-1', `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, { leaseDurationMs: lease }));
      await h.executor.handoff(`s${i}`, TARGET, noop, new AbortController().signal, TASK);
      running.add(`s${i}`);
    }
  };
  await fill(0, 1, 60_000);
  await fill(1, limit);
  h.state.mono += 60_000;
  h.state.now += 60_000;
  h.state.releases.length = 0;
  await fill(limit, limit + 1);
  assert.equal(h.executor.authorization('s0', TARGET.memberKey), null);
  assert.ok(h.executor.authorization(`s${limit}`, TARGET.memberKey));
  assert.ok(h.executor.authorization('s1', TARGET.memberKey));
  h.state.releases.length = 0;
  h.state.replies.push(granted('exec-1', GEN(9)));
  await assert.rejects(h.executor.handoff('extra', TARGET, noop, new AbortController().signal, TASK), /capacity/);
  assert.deepEqual(h.state.releases.map(r => r.generation), [GEN(9)]);
  for (let i = 1; i <= limit; i++) assert.ok(h.executor.authorization(`s${i}`, TARGET.memberKey), `s${i}`);
  running.delete('s1');
  h.state.replies.push(granted('exec-1', GEN(8)));
  await h.executor.handoff('extra', TARGET, noop, new AbortController().signal, TASK);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
  assert.ok(h.executor.authorization('s2', TARGET.memberKey));
});

test('到点时不在跑、之后在到期前又跑起来的会话，按检查间隔补续租', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  h.state.wanted = false;
  await h.advance(RENEW_AT);
  assert.equal(h.state.allocations.length, 1);
  h.state.wanted = true;
  await h.advance(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewIdleCheckMs);
  await settle();
  assert.equal(h.state.allocations.length, 2);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey)?.generation, GEN(2));
});

test('续租拿到新代次后执行电脑建链临时失败：不撤回（撤回最新代次会连带收回在跑的那一轮），保留租约按退避重试，停止时撤回最新代次', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)), granted('exec-1', GEN(3)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  const first = h.executor.authorization('s1', TARGET.memberKey)!;
  let fail = true;
  h.state.openHook = () => {
    if (fail) {
      fail = false;
      throw new Error('[DEVICE_LINK_TIMEOUT] executor link timed out');
    }
  };
  await h.advance(RENEW_AT);
  await settle();
  assert.equal(h.state.allocations.length, 2);
  assert.equal(h.state.releases.length, 0);
  first.assertCurrent();
  assert.equal(h.executor.authorization('s1', TARGET.memberKey)?.generation, GEN(1));
  await h.executor.release('s1', TARGET);
  assert.deepEqual(h.state.releases.map(r => r.generation), [GEN(2)]);
});

test('续租失败后重试成功，换成最新代次，停止时撤回它', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)), granted('exec-1', GEN(3)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  let fail = true;
  h.state.openHook = () => {
    if (fail) {
      fail = false;
      throw new Error('[DEVICE_LINK_TIMEOUT] executor link timed out');
    }
  };
  await h.advance(RENEW_AT);
  await h.advance(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewRetryMinMs);
  await settle();
  assert.equal(h.executor.authorization('s1', TARGET.memberKey)?.generation, GEN(3));
  assert.equal(h.state.releases.length, 0);
  await h.executor.release('s1', TARGET);
  assert.deepEqual(h.state.releases.map(r => r.generation), [GEN(3)]);
});

test('续租回包带 standby 时照常续上（对照桌面续租）', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2), { standby: true }));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await h.advance(RENEW_AT);
  await settle();
  assert.equal(h.executor.authorization('s1', TARGET.memberKey)?.generation, GEN(2));
  assert.deepEqual(h.state.releases, []);
});

test('首次申请回包带 standby 时照常交接，不当作预备执行电脑拒绝', async t => {
  const { state, executor } = harness(t);
  state.replies.push(granted('exec-1', GEN(1), { standby: true, canPrepareStandby: true }));
  await executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  const grant = executor.authorization('s1', TARGET.memberKey);
  assert.equal(grant?.executorDeviceId, 'exec-1');
  assert.equal(grant?.generation, GEN(1));
  grant!.assertCurrent();
  assert.deepEqual(state.opened, [exec('exec-1')]);
});

test('续租回包结构不可用（关联分享执行）时结束租约并撤回新代次', async t => {
  const h = harness(t);
  const ends: string[] = [];
  h.executor.onEnded((_s, _m, reason) => { ends.push(reason); });
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2), { linkedShareExecutor: true }));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await h.advance(RENEW_AT);
  await settle();
  assert.deepEqual(h.state.releases.map(r => r.generation), [GEN(2)]);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
  assert.equal(ends.length, 1);
});

test('续租进行中再次交接会等续租结束，再带原执行电脑申请，续租的新代次不被撤回', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  const held = heldRenewal(h);
  await h.advance(RENEW_AT);
  await settle();
  h.state.replies.push(granted('exec-1', GEN(3)));
  const next = h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await settle();
  assert.equal(h.state.allocations.length, 2);
  held.reply(granted('exec-1', GEN(2)));
  await next;
  assert.equal(h.state.allocations.length, 3);
  assert.equal(h.state.allocations[2]?.preferredExecutorDeviceId, 'exec-1');
  assert.deepEqual(h.state.releases, []);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey)?.generation, GEN(3));
});

test('交接进行中到点的续租顺延，不与交接并发', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  let resolve!: (value: unknown) => void;
  h.state.replies.push(() => new Promise(r => { resolve = r; }));
  const next = h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  await settle();
  await h.advance(RENEW_AT);
  assert.equal(h.state.allocations.length, 2);
  resolve(granted('exec-1', GEN(2)));
  await next;
  assert.equal(h.state.allocations.length, 2);
  assert.deepEqual(h.state.releases, []);
});

test('等待中的续租一直没有回包时，停止让再次交接立即按停止结束、到期让它立即继续，都不会挂住', async t => {
  for (const end of ['release', 'expire'] as const) {
    await t.test(end, async st => {
      const h = harness(st);
      h.state.replies.push(granted('exec-1', GEN(1)));
      await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
      heldRenewal(h);
      await h.advance(RENEW_AT);
      await settle();
      h.state.replies.push(granted('exec-1', GEN(3)));
      let settled = false;
      const next = h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK)
        .finally(() => { settled = true; });
      await settle();
      assert.equal(settled, false);
      if (end === 'release') await h.executor.release('s1', TARGET);
      else {
        h.state.mono += LEASE;
        h.state.now += LEASE;
        await h.invalidate();
      }
      if (end === 'release') {
        await assert.rejects(next, refused);
        assert.equal(h.state.allocations.length, 2);
        return;
      }
      await next;
      assert.equal(h.state.allocations.length, 3);
      assert.equal(h.state.allocations[2]?.preferredExecutorDeviceId, undefined);
      assert.equal(h.executor.authorization('s1', TARGET.memberKey)?.generation, GEN(3));
    });
  }
});

test('续租临时失败后租约到期，撤回属主的最新代次', async t => {
  const h = harness(t);
  h.state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
  await h.executor.handoff('s1', TARGET, noop, new AbortController().signal, TASK);
  h.state.openHook = () => { throw new Error('[DEVICE_LINK_TIMEOUT] executor link timed out'); };
  for (let i = 0; i < 40; i++) h.state.replies.push(async () => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] owner busy'); });
  await h.advance(RENEW_AT);
  await settle();
  assert.equal(h.state.releases.length, 0);
  await h.advance(LEASE);
  assert.deepEqual(h.state.releases.map(r => r.generation), [GEN(2)]);
});

test('别的会话交接时，换链续租保留有效访问，但不保留已失权或过期的租约', async t => {
  for (const status of ['valid', 'revoked', 'expired'] as const) {
    await t.test(status, async st => {
      const h = await grantedLease(st);
      const ends: string[] = [];
      h.executor.onEnded((id, _member, reason) => { if (id === 's1') ends.push(reason); });
      let unblock!: () => void;
      const gate = new Promise<void>(resolve => { unblock = resolve; });
      let paused = false;
      h.state.replies.push(granted('exec-1', GEN(2)), granted('exec-2', GEN(3)));
      h.state.openHook = async peer => {
        if (peer !== exec('exec-1')) return;
        h.state.stamps.set(peer, 'exec-rebuilt');
        paused = true;
        await gate;
      };
      try {
        await h.advance(RENEW_AT);
        assert.ok(paused);
        assert.throws(() => h.first.assertCurrent(), refused);
        await h.invalidate();
        assert.deepEqual(ends, []);
        if (status === 'revoked') h.state.epoch++;
        if (status === 'expired') h.state.mono += LEASE - RENEW_AT + 1;
        await h.executor.handoff('s2', TARGET, noop, new AbortController().signal, TASK);
        h.executor.authorization('s2', TARGET.memberKey)!.assertCurrent();
        assert.equal(ends.length, status === 'valid' ? 0 : 1);
      } finally {
        unblock();
        await settle();
      }
      const renewed = h.executor.authorization('s1', TARGET.memberKey);
      assert.throws(() => h.first.assertCurrent(), refused);
      if (status === 'valid') {
        assert.deepEqual(h.state.releases, []);
        assert.deepEqual(ends, []);
        assert.equal(renewed?.generation, GEN(2));
        renewed!.assertCurrent();
      } else {
        assert.equal(renewed, null);
        assert.equal(ends.length, 1);
      }
    });
  }
});

const NATIVE = 'native-1';
const HISTORY = Object.freeze({ ...TASK, nativeSessionId: NATIVE });
const run = (executor: ReturnType<typeof createProviderShareTaskExecutorCore>, task: object = HISTORY, check = noop, signal = new AbortController().signal) =>
  executor.handoff('s1', TARGET, check, signal, task as typeof HISTORY);

function historian(t: TestContext, answer: () => unknown = () => ({ deviceId: 'exec-1' })) {
  const located: { peer: string; request: unknown; before: number }[] = [];
  const h = harness(t, {
    async locate(target, request, signal, beforeWrite) {
      assert.equal(target.role, 'owner');
      beforeWrite();
      signal.throwIfAborted();
      located.push({ peer: target.wirePeer, request, before: h.state.allocations.length });
      await nextTurn();
      return answer();
    },
  });
  return { ...h, located };
}

test('有原生会话又没有租约时先问属主历史在哪台，再指定那台申请；没有历史或没声明的会话照旧直接申请', async t => {
  const { state, executor, located } = historian(t);
  state.replies.push(granted('exec-1', GEN(1)));
  await run(executor);
  assert.deepEqual(located, [{ peer: OWNER, request: { op: 'direct-locate', sessionId: 's1' }, before: 0 }]);
  assert.deepEqual(state.allocations, [{ op: 'allocate', sessionId: 's1', agentKind: 'claude-code', model: 'model-a', preferredExecutorDeviceId: 'exec-1' }]);
  assert.equal(executor.authorization('s1', TARGET.memberKey)?.historyChecked, true);
  for (const [task, declared] of [[{ ...TASK, nativeSessionId: null }, true], [TASK, false]] as const) {
    const fresh = historian(t);
    fresh.state.replies.push(granted('exec-7', GEN(1)));
    await run(fresh.executor, task);
    assert.deepEqual([fresh.located, fresh.state.allocations[0]?.preferredExecutorDeviceId], [[], undefined]);
    const grant = fresh.executor.authorization('s1', TARGET.memberKey)!;
    assert.deepEqual([grant.executorDeviceId, grant.historyChecked === true], ['exec-7', declared]);
  }
});

test('查到历史在一台、属主却给了另一台时按 history 拒绝并撤回新名额', async t => {
  const { state, executor } = historian(t);
  state.replies.push(granted('exec-9', GEN(1)));
  await assert.rejects(run(executor), /RECOVERY_history\] \[SHARED_TASK_STAGE_allocation/);
  assert.deepEqual([state.opened, state.releases.map(r => r.generation), executor.authorization('s1', TARGET.memberKey)], [[], [GEN(1)], null]);
});

test('属主不认这个请求、答复不可用或本机没有查询口时都拒绝，不申请名额', async t => {
  const coded = (code: string, message: string) => () => { throw Object.assign(new Error(message), { code }); };
  const cases: [string, () => unknown, RegExp][] = [
    ['属主没有提供位置', coded('IPC_ERROR', '[REMOTE_AGENT_INVALID] location is only for shared users'), /RECOVERY_unsupported/],
    ['属主版本太旧', coded('REMOTE_AGENT_PEER_TOO_OLD', '[REMOTE_AGENT_PEER_TOO_OLD] too old'), /RECOVERY_unsupported/],
    ['对端版本太旧', coded('PEER_TOO_OLD', 'too old'), /RECOVERY_unsupported/],
    ['通道不放行', coded('CHANNEL_NOT_ALLOWED', 'not offered'), /RECOVERY_unsupported/],
    ['空答复', () => undefined, /RECOVERY_unknown/],
    ['电脑不是文字', () => ({ deviceId: 7 }), /RECOVERY_unknown/],
    ['电脑为空', () => ({ deviceId: '' }), /RECOVERY_unknown/],
  ];
  for (const [name, answer, expected] of cases) {
    const { state, executor, located } = historian(t, answer);
    await assert.rejects(run(executor), expected, name);
    assert.deepEqual([located.length, state.allocations, state.releases, executor.authorization('s1', TARGET.memberKey)], [1, [], [], null], name);
  }
  const bare = harness(t);
  await assert.rejects(run(bare.executor), /RECOVERY_unsupported/);
  assert.deepEqual(bare.state.allocations, []);
});

test('查位置时断线、离线、超时按可重试报出，不说成历史丢失，也不申请名额；分享暂停或移除原样报出', async t => {
  const cases: [string, string, string][] = [
    ['NOT_CONNECTED', 'not connected', 'relay'], ['DEVICE_LINK_NOT_CONNECTED', 'not connected', 'relay'], ['LINK_NOT_OPEN', 'x', 'relay'],
    ['LINK_CLOSED', 'x', 'relay'], ['PEER_RESET', 'x', 'relay'], ['DEVICE_OFFLINE', 'x', 'offline'], ['DEVICE_LINK_DEVICE_OFFLINE', 'x', 'offline'],
    ['TIMEOUT', 'x', 'timeout'], ['INVOKE_TIMEOUT', 'x', 'timeout'], ['DEVICE_UNRESPONSIVE', 'x', 'timeout'],
    ['IPC_ERROR', '[REMOTE_AGENT_OFFLINE] the computer is offline', 'offline'],
    ['IPC_ERROR', '[REMOTE_AGENT_UNAVAILABLE] [NOT_CONNECTED] no link', 'relay'],
    ['IPC_ERROR', '[REMOTE_AGENT_TIMEOUT] no answer', 'timeout'],
  ];
  for (const [code, message, reason] of cases) {
    const { state, executor } = historian(t, () => { throw Object.assign(new Error(message), { code }); });
    const failure = await run(executor).then(() => null, (error: Error) => error);
    assert.match(failure!.message, new RegExp(`RECOVERY_${reason}\\] \\[SHARED_TASK_STAGE_owner`), `${code} ${message}`);
    assert.equal(isRemoteStartupRestartRecoverableError(failure!.message), true, code);
    assert.deepEqual([state.allocations, state.releases], [[], []], code);
  }
  const lost = historian(t, () => {
    lost.state.stamps.set(OWNER, 'owner-2');
    throw Object.assign(new Error('[PERMISSION_DENIED] Shared provider peer link lost'), { code: 'PERMISSION_DENIED' });
  });
  await assert.rejects(run(lost.executor), /RECOVERY_relay\] \[SHARED_TASK_STAGE_owner/);
  const revoked = historian(t, () => { throw Object.assign(new Error('[ACCESS_REVOKED] revoked'), { code: 'ACCESS_REVOKED' }); });
  await assert.rejects(run(revoked.executor), /RECOVERY_denied/);
  const paused = historian(t, () => { throw new Error('[REMOTE_AGENT_SHARE_PAUSED] paused by the owner'); });
  await assert.rejects(run(paused.executor), /^Error: \[REMOTE_AGENT_SHARE_PAUSED\]/);
  assert.deepEqual([lost, revoked, paused].map(h => h.state.allocations), [[], [], []]);
});

test('查位置途中会话、分享、连接变了或被停下时，不带着旧结果去申请', async t => {
  type Historian = ReturnType<typeof historian>;
  const changes: Record<string, (h: Historian, stop: AbortController, session: { ok: boolean }) => void> = {
    会话变了: (_h, _stop, session) => { session.ok = false; },
    分享授权变了: h => { h.state.epoch++; },
    分享不在了: h => { h.state.shared = false; },
    属主链路重建: h => { h.state.stamps.set(OWNER, 'owner-2'); },
    切了区: h => { h.state.same = false; },
    本轮停止: (_h, stop) => { stop.abort(new Error('aborted turn')); },
    名额被放弃: h => { void h.executor.release('s1', TARGET); },
    执行器关闭: h => { void h.executor.dispose(); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const session = { ok: true }, stop = new AbortController();
    const h: Historian = historian(t, () => { change(h, stop, session); return { deviceId: 'exec-1' }; });
    await assert.rejects(run(h.executor, HISTORY, () => { if (!session.ok) throw new Error('stale share session'); }, stop.signal), Error, name);
    assert.deepEqual([h.located.length, h.state.allocations, h.executor.authorization('s1', TARGET.memberKey)], [1, [], null], name);
  }
});

test('申请真正写出前再核一次会话：等待写出期间变了就不写', async t => {
  let ok = true;
  const written: string[] = [];
  const h = harness(t, {
    locate: async () => ({ deviceId: 'exec-1' }),
    async allocate(_target, request, _signal, beforeWrite) {
      ok = false;
      await nextTurn();
      beforeWrite!();
      written.push(request.sessionId);
      return granted('exec-1', GEN(1));
    },
  });
  await assert.rejects(run(h.executor, HISTORY, () => { if (!ok) throw new Error('stale share session'); }), /stale share session/);
  assert.deepEqual([written, h.executor.authorization('s1', TARGET.memberKey)], [[], null]);
});

test('沿用租约重新申请时，写出前会话变了就不写，原来的租约不动，等调用方撤回', async t => {
  let ok = true, waiting = false;
  const written: string[] = [];
  const h = harness(t, {
    async allocate(_target, request, _signal, beforeWrite) {
      if (waiting) { ok = false; await nextTurn(); }
      beforeWrite!();
      written.push(request.sessionId);
      return granted('exec-1', GEN(written.length));
    },
  });
  const task = { ...TASK, nativeSessionId: null };
  await run(h.executor, task);
  waiting = true;
  await assert.rejects(run(h.executor, task, () => { if (!ok) throw new Error('stale share session'); }), /stale share session/);
  assert.deepEqual([written.length, h.executor.authorization('s1', TARGET.memberKey)?.generation, h.state.releases.length], [1, GEN(1), 0]);
  await h.executor.release('s1', TARGET);
  assert.deepEqual([h.executor.authorization('s1', TARGET.memberKey), h.state.releases.length], [null, 1]);
});

test('租约能不能证明历史：交接时核实过的，之后清空、换了原生会话都在这台上，照样沿用；没声明过的重新问属主', async t => {
  const cases: [string, object, object, number, (string | undefined)[], number][] = [
    ['在这份租约下新开的会话', { ...TASK, nativeSessionId: null }, HISTORY, 0, [undefined, 'exec-1'], 0],
    ['同一个原生会话', HISTORY, HISTORY, 1, ['exec-1', 'exec-1'], 0],
    ['清空后没有历史', HISTORY, { ...TASK, nativeSessionId: null }, 1, ['exec-1', 'exec-1'], 0],
    ['在这份租约下换了原生会话', HISTORY, { ...TASK, nativeSessionId: 'native-2' }, 1, ['exec-1', 'exec-1'], 0],
    ['交接时没有声明', TASK, HISTORY, 1, [undefined, 'exec-1'], 1],
    ['换了模型', HISTORY, { ...HISTORY, model: 'model-b' }, 2, ['exec-1', 'exec-1'], 1],
  ];
  for (const [name, first, second, locates, preferred, releases] of cases) {
    const { state, executor, located } = historian(t);
    state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
    await run(executor, first);
    await run(executor, second);
    assert.deepEqual([located.length, state.allocations.map(a => a.preferredExecutorDeviceId), state.releases.length], [locates, preferred, releases], name);
    assert.equal(executor.authorization('s1', TARGET.memberKey)?.historyChecked, true, name);
  }
});

test('续租后授权仍带着交接时核实过历史的标记', async t => {
  const { state, executor, advance, located } = historian(t);
  state.replies.push(granted('exec-1', GEN(1)), granted('exec-1', GEN(2)));
  await run(executor);
  await advance(20 * 60_000);
  const grant = executor.authorization('s1', TARGET.memberKey);
  assert.deepEqual([grant?.generation, grant?.historyChecked, located.length], [GEN(2), true, 1]);
});

const onOwner = (harnessed: ReturnType<typeof harness>) => {
  const grant = harnessed.executor.authorization('s1', TARGET.memberKey)!;
  return [grant.runsOnOwner, grant.executorDeviceId, grant.executorPeer, grant.hostDeviceId, grant.phase, grant.expiresAt];
};
const OWNER_RUN = [true, HOST, OWNER, HOST, 'granted', Infinity];
const FRESH = Object.freeze({ ...TASK, nativeSessionId: null });

test('属主不另派电脑时在属主那台跑：不占名额、不续租、不到期、不撤回', async t => {
  const h = harness(t);
  h.state.replies.push(null);
  await run(h.executor, FRESH);
  const grant = h.executor.authorization('s1', TARGET.memberKey)!;
  assert.deepEqual(onOwner(h), OWNER_RUN);
  assert.equal(grant.historyChecked, true);
  assert.deepEqual(h.state.allocations, [{ op: 'allocate', sessionId: 's1', agentKind: 'claude-code', model: 'model-a' }]);
  assert.deepEqual([h.state.opened, h.state.probed, h.state.timers.size], [[], [], 0]);
  await h.advance(24 * 60 * 60_000);
  grant.assertCurrent();
  assert.deepEqual([h.state.allocations.length, h.executor.authorization('s1', TARGET.memberKey)], [1, grant]);
  await h.executor.release('s1', TARGET);
  assert.deepEqual([h.state.releases, h.executor.authorization('s1', TARGET.memberKey)], [[], null]);
  assert.throws(() => grant.assertCurrent(), refused);
});

test('属主没有把历史派到别处时，原会话直接在属主那台接着跑，不再申请', async t => {
  const h = historian(t, () => null);
  await run(h.executor);
  assert.deepEqual([h.located.length, h.state.allocations, h.state.opened], [1, [], []]);
  assert.deepEqual([onOwner(h), h.executor.authorization('s1', TARGET.memberKey)!.historyChecked], [OWNER_RUN, true]);
});

test('指定了历史所在的电脑，属主却不派时按失败处理，不改到属主那台', async t => {
  const h = historian(t);
  h.state.replies.push(null);
  await assert.rejects(run(h.executor), refused);
  assert.deepEqual([h.state.allocations[0]?.preferredExecutorDeviceId, h.executor.authorization('s1', TARGET.memberKey)], ['exec-1', null]);
});

test('在属主那台跑的任务，链路没变就一直沿用，链路重建后重新核对', async t => {
  const h = historian(t, () => null);
  h.state.replies.push(null);
  await run(h.executor, FRESH);
  const first = h.executor.authorization('s1', TARGET.memberKey)!;
  for (const task of [HISTORY, FRESH]) await run(h.executor, task);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), first);
  assert.deepEqual([h.state.allocations.length, h.located.length, h.state.ownerConnects], [1, 0, 1]);

  h.state.stamps.set(OWNER, 'owner-2');
  assert.throws(() => first.assertCurrent(), refused);
  assert.equal(h.executor.authorization('s1', TARGET.memberKey), null);
  await run(h.executor);
  assert.deepEqual(onOwner(h), OWNER_RUN);
  assert.deepEqual([h.state.allocations.length, h.located.length, h.state.releases], [1, 1, []]);
});

test('在属主那台跑的任务，分享撤回、断线、换模型或关闭时结束，都不向属主撤回名额', async t => {
  const changes: [string, (h: ReturnType<typeof harness>) => Promise<unknown>][] = [
    ['分享撤回', h => { h.state.epoch++; return h.invalidate(); }],
    ['断线', h => { h.state.stamps.set(OWNER, null); return h.invalidate(); }],
    ['切了区', h => { h.state.same = false; return h.invalidate(); }],
    ['换模型', h => { h.state.replies.push(granted('exec-1', GEN(1))); return run(h.executor, { ...FRESH, model: 'model-b' }); }],
    ['关闭', h => h.executor.dispose()],
  ];
  for (const [name, change] of changes) {
    const h = harness(t);
    const ends: string[] = [];
    h.executor.onEnded(id => { ends.push(id); });
    h.state.replies.push(null);
    await run(h.executor, FRESH);
    const grant = h.executor.authorization('s1', TARGET.memberKey)!;
    await change(h);
    assert.throws(() => grant.assertCurrent(), refused, name);
    assert.deepEqual([ends, h.state.releases], [['s1'], []], name);
  }
});

test('答复在属主那台跑的途中会话、分享、链路变了或被停下时，不写授权', async t => {
  const changes: Record<string, (h: ReturnType<typeof harness>, stop: AbortController, session: { ok: boolean }) => void> = {
    会话变了: (_h, _stop, session) => { session.ok = false; },
    分享撤回: h => { h.state.epoch++; },
    链路重建: h => { h.state.stamps.set(OWNER, 'owner-2'); },
    本轮停止: (_h, stop) => { stop.abort(new Error('aborted turn')); },
    名额被放弃: h => { void h.executor.release('s1', TARGET); },
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const [task, answers] of [[FRESH, false], [HISTORY, true]] as const) {
      const session = { ok: true }, stop = new AbortController();
      const answer = () => { change(h, stop, session); return null; };
      const h: ReturnType<typeof harness> = answers ? historian(t, answer) : harness(t);
      if (!answers) h.state.replies.push(async () => answer());
      await assert.rejects(run(h.executor, task, () => { if (!session.ok) throw new Error('stale share session'); }, stop.signal), Error, name);
      assert.deepEqual([h.executor.authorization('s1', TARGET.memberKey), h.state.releases], [null, []], name);
    }
  }
});
