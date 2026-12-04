/**
 * 组所在电脑替受邀者选组内电脑(provider-groups.md §4、§9)：只选能按受邀者隔离的电脑；不支持的
 * 同账号电脑一阵子不再给它受邀者的任务，但不冷却它(本机自己的任务照常分过去)。
 */
import { describe, expect, it, vi } from 'vitest';

import type { ProviderGroupConfig, ProviderGroupMember } from '../../../shared/providerGroup';
import { createProviderGroupExternalLoad } from '../externalLoad';
import { createProviderGroupGuestRelay, PROVIDER_GROUP_GUEST_INCAPABLE_MS, type ProviderGroupGuestRelayDeps } from '../guestRelay';
import { PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS } from '../remoteHandler';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_FAILURE_COOLDOWN_MS, type ProviderGroupPickInput, type ProviderGroupRouter } from '../router';
import { createProviderGroupRouter } from '../router';
import { createProviderGroupDirectory } from '../directory';
import type { ProviderView } from '@cindy/model-providers';

function member(key: string, kind: ProviderGroupMember['kind'], agentDeviceId: string | null, providerId: string): ProviderGroupMember {
  return { key, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false };
}

const LOCAL = member('local', 'local', null, 'anthropic');
const MINI = member('device:mini:anthropic-2', 'device', 'mini', 'anthropic-2');
const FRIEND = member('share:s1:anthropic', 'share', 'share:s1', 'anthropic');
const CONFIG: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [LOCAL, MINI, FRIEND] };

function setup(
  picks: ProviderGroupMember[],
  config: ProviderGroupConfig = CONFIG,
  extra: Partial<Pick<ProviderGroupGuestRelayDeps, 'reshareAllows' | 'noteReshareDenied' | 'reshareNeedsUpdate'>> = {},
) {
  let now = 1_000;
  let current = true;
  const router = {
    pick: vi.fn(async ({ exclude, onPicked }: ProviderGroupPickInput) => {
      const next = picks.find((m) => !exclude?.has(m.key));
      if (next) onPicked?.(next.key);
      return next ? { kind: 'member' as const, member: next, label: next.key, resolved: [] } : { kind: 'unavailable' as const, resolved: [] };
    }),
    view: vi.fn(),
    running: vi.fn(() => 0),
    markCooling: vi.fn(),
    coolingUntil: vi.fn(() => null),
    markTried: vi.fn(() => new Set<string>()),
    triedThisTurn: vi.fn(() => new Set<string>()),
    resetTurn: vi.fn(),
  } as unknown as ProviderGroupRouter & { pick: ReturnType<typeof vi.fn>; markCooling: ReturnType<typeof vi.fn> };
  const externalLoad = createProviderGroupExternalLoad({ now: () => now });
  const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}));
  const relay = createProviderGroupGuestRelay({
    scope: () => ({ router, externalLoad, isCurrent: () => current }),
    readGroup: (id) => (id === 'anthropic' ? config : null),
    connect: () => ({ invoke, poller: {} as never }),
    now: () => now,
    log: { warn: vi.fn() },
    ...extra,
  });
  return {
    relay,
    router,
    externalLoad,
    invoke,
    advance: (ms: number) => { now += ms; },
    switchAccount: () => { current = false; },
  };
}

const PLAN = { kind: 'claude-code' as const, model: 'opus', providerId: 'anthropic', exclude: new Set<string>() };

describe('provider group guest relay planner', () => {
  // Unit: production guest planner after a real executor capacity rejection.
  // Existing tests cover account cooldown, not idle instances filling DEVICE_LIMIT
  // while runningTurns is zero. Probe capacity on demand and recover immediately.
  it('avoids a confirmed full executor across guests and restores it on live capacity', async () => {
    const env = setup([MINI, FRIEND]);
    let available = false;
    env.invoke.mockImplementation(async () => ({ version: 1, agents: [], maxRuns: 16,
      uploadChunkBytes: 1024, maxPayloadBytes: 1024, runCapacityAvailable: available }));
    env.relay.noteStartFailure('anthropic', { memberKey: MINI.key, agentDeviceId: 'mini',
      providerId: MINI.providerId, sameAccount: true }, new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] full'));
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: FRIEND.key });
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: FRIEND.key });
    available = true;
    const recovered = await Promise.all([env.relay.plan(PLAN), env.relay.plan(PLAN)]);
    expect(recovered).toEqual([expect.objectContaining({ memberKey: MINI.key }), expect.objectContaining({ memberKey: MINI.key })]);
    expect(env.router.markCooling).not.toHaveBeenCalled();
  });
  it('rechecks a known full executor after the legacy evidence deadline', async () => {
    const env = setup([MINI, FRIEND]);
    env.invoke.mockResolvedValue({ version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024,
      maxPayloadBytes: 1024, runCapacityAvailable: false });
    env.relay.noteStartFailure('anthropic', { memberKey: MINI.key, agentDeviceId: 'mini',
      providerId: MINI.providerId, sameAccount: true }, new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] full'));
    env.advance(120_001);
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: FRIEND.key });
    expect(env.invoke).toHaveBeenCalledOnce();
  });
  it('does not probe a paused member while assigning a new task', async () => {
    const env = setup([FRIEND], { ...CONFIG, members: [{ ...MINI, paused: true }, FRIEND] });
    env.relay.noteStartFailure('anthropic', { memberKey: MINI.key, agentDeviceId: 'mini',
      providerId: MINI.providerId, sameAccount: true }, new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] full'));
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: FRIEND.key });
    expect(env.invoke).not.toHaveBeenCalled();
  });
  it('bounds legacy holds, isolates direct admission and discards capacity evidence on account change', async () => {
    const env = setup([MINI, FRIEND]);
    env.invoke.mockResolvedValue({ version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 1024 });
    const failed = () => env.relay.noteStartFailure('anthropic', { memberKey: MINI.key, agentDeviceId: 'mini',
      providerId: MINI.providerId, sameAccount: true }, new Error('[REMOTE_AGENT_BUSY] [TOTAL_LIMIT] full'));
    failed();
    expect(await env.relay.plan({ ...PLAN, direct: true })).toMatchObject({ memberKey: MINI.key });
    expect(env.invoke).not.toHaveBeenCalled();
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: FRIEND.key });
    env.advance(120_001);
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: MINI.key });
    failed();
    env.switchAccount();
    expect(await env.relay.plan(PLAN)).toEqual({ kind: 'unavailable' });
  });
  it('shares slow capacity reads without delaying allocation beyond its foreground budget', async () => {
    vi.useFakeTimers();
    try {
      const env = setup([MINI, FRIEND]);
      let finish!: (value: unknown) => void;
      env.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      env.relay.noteStartFailure('anthropic', { memberKey: MINI.key, agentDeviceId: 'mini',
        providerId: MINI.providerId, sameAccount: true }, new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] full'));
      const pending = Promise.all(Array.from({ length: 10 }, () => env.relay.plan(PLAN)));
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await pending).every(plan => plan?.kind === 'member' && plan.memberKey === FRIEND.key)).toBe(true);
      expect(env.invoke).toHaveBeenCalledOnce();
      finish({ version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 1024, runCapacityAvailable: true });
      await Promise.resolve();
      // A subsequent plan may perform a fresh read after the shared one ends.
      env.invoke.mockResolvedValue({ version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024,
        maxPayloadBytes: 1024, runCapacityAvailable: true });
      expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: MINI.key });
    } finally { vi.useRealTimers(); }
  });
  it('routes image generation through the same reshare consent check as a task', async () => {
    const reshareAllows = vi.fn(() => false);
    const { relay, router } = setup([FRIEND, MINI], CONFIG, { reshareAllows });
    const plan = await relay.plan({ ...PLAN, capability: 'image.generate', reshareKey: 'approved-guest' });
    expect(router.pick).toHaveBeenCalledWith(expect.objectContaining({
      capability: 'image.generate',
      exclude: new Set([FRIEND.key]),
    }));
    expect(reshareAllows).toHaveBeenCalledWith(FRIEND.agentDeviceId, 'approved-guest');
    expect(plan).toMatchObject({ kind: 'member', memberKey: MINI.key });
  });

  // PR #10910 / unit: real guest plan(reserve) → router → relay load. The local
  // reserveFor regression missed guests, whose pending handles live externally.
  it('balances concurrent guest reservations and retires pending load on state or release', async () => {
    const second = member('device:second:anthropic-3', 'device', 'second', 'anthropic-3');
    const config = { ...CONFIG, strategy: 'expiring' as const, members: [MINI, second] };
    const externalLoad = createProviderGroupExternalLoad({ now: () => 1_000 });
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [], localDeviceName: () => 'O',
      listDevices: async () => config.members.map(m => ({ deviceId: m.agentDeviceId!, name: m.key, platform: 'darwin',
        online: true, remoteControlEnabled: true, controlEnabled: true, isSelf: false, busy: false, appVersion: null, lastSeenAt: null })),
      readDeviceProviders: async id => [{ id: id === 'mini' ? MINI.providerId : second.providerId, connected: true,
        agents: ['claude-code'], models: { 'claude-code': [{ id: 'opus' }] }, routing: { 'claude-code': {} },
        runningTurns: id === 'mini' ? 4 : 3 } as unknown as ProviderView],
      listReceivedShares: () => [], isMobilePlatform: () => false, now: () => 1_000,
    });
    const router = createProviderGroupRouter({ directory, readGroup: () => config, listBindings: () => ({}),
      isTurnRunning: () => false, now: () => 1_000,
      externalRunning: (p, m) => externalLoad.running(p, m), externalPending: (p, m) => externalLoad.pending(p, m),
      readPoolScheduling: async m => ({ version: 1, accounts: m.key === MINI.key ? 2 : 1,
        running: m.key === MINI.key ? 0 : 3, totalRunning: m.key === MINI.key ? 4 : 3,
        full: false, urgency: null, fiveHourTight: false }),
    });
    const relay = createProviderGroupGuestRelay({ scope: () => ({ router, externalLoad, isCurrent: () => true }),
      readGroup: () => config, connect: () => ({ invoke: async () => ({}), poller: {} as never }), now: () => 1_000, log: { warn() {} } });
    const plans = await Promise.all(Array.from({ length: 5 }, () => relay.plan({ ...PLAN, reserve: true })));
    try {
      expect(plans.map(plan => plan?.kind === 'member' ? plan.memberKey : null)).toEqual([MINI.key, MINI.key, MINI.key, second.key, MINI.key]);
      expect(externalLoad.pending('anthropic', MINI.key)).toBe(4);
      if (plans[0]?.kind === 'member') plans[0].load?.setRunning(true);
      expect(externalLoad.pending('anthropic', MINI.key)).toBe(3);
      if (plans[1]?.kind === 'member') plans[1].load?.release();
      expect(externalLoad.pending('anthropic', MINI.key)).toBe(2);
    } finally { for (const plan of plans) if (plan && 'load' in plan) plan.load?.release(); }
    expect(externalLoad.pending('anthropic', MINI.key)).toBe(0);
    expect(externalLoad.running('anthropic', MINI.key)).toBe(0);
  });
  it('maps the picked computer: this computer runs locally, others are relayed', async () => {
    expect(await setup([LOCAL]).relay.plan(PLAN)).toEqual({ kind: 'local' });
    expect(await setup([MINI]).relay.plan(PLAN)).toEqual({
      kind: 'member', memberKey: MINI.key, agentDeviceId: 'mini', providerId: 'anthropic-2', sameAccount: true,
    });
    expect(await setup([FRIEND]).relay.plan(PLAN)).toEqual({
      kind: 'member', memberKey: FRIEND.key, agentDeviceId: 'share:s1', providerId: 'anthropic', sameAccount: false,
    });
    expect(await setup([]).relay.plan(PLAN)).toEqual({ kind: 'unavailable' });
    expect(await setup([MINI]).relay.plan({ ...PLAN, providerId: 'openai' })).toBeNull();
  });

  it('skips a same-account computer that cannot isolate shared users for a while, without cooling it', async () => {
    const env = setup([MINI, FRIEND]);
    env.relay.noteStartFailure('anthropic', { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true },
      new Error('[REMOTE_AGENT_PEER_TOO_OLD] old'));
    expect(env.router.markCooling).not.toHaveBeenCalled();
    expect((await env.relay.plan(PLAN))).toMatchObject({ memberKey: FRIEND.key });
    env.advance(PROVIDER_GROUP_GUEST_INCAPABLE_MS + 1);
    expect((await env.relay.plan(PLAN))).toMatchObject({ memberKey: MINI.key });
  });

  // 转分享(provider-sharing.md §4.3)：分享来的电脑只给它的主人同意过的人；同账号电脑与本机不受影响。
  it('skips a shared-in computer whose owner has not agreed to this shared user', async () => {
    const allowed = new Set<string>();
    const reshareAllows = vi.fn((agentDeviceId: string, key: string | undefined) => !!key && allowed.has(`${agentDeviceId}|${key}`));
    const env = setup([FRIEND, MINI], CONFIG, { reshareAllows });
    const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(await env.relay.plan({ ...PLAN, reshareKey: KEY })).toMatchObject({ memberKey: MINI.key });
    expect(env.router.pick.mock.calls[0][0].exclude.has(FRIEND.key)).toBe(true);
    // 不知道是谁(没有键)时一律不选分享来的电脑。
    expect(await env.relay.plan(PLAN)).toMatchObject({ memberKey: MINI.key });
    allowed.add(`share:s1|${KEY}`);
    expect(await env.relay.plan({ ...PLAN, reshareKey: KEY })).toMatchObject({ memberKey: FRIEND.key, sameAccount: false });
    expect(await env.relay.plan({ ...PLAN, reshareKey: 'b1b2c3d4e5f60718293a4b5c6d7e8f90' })).toMatchObject({ memberKey: MINI.key });
  });

  it('passes a refusal from the shared-in computer on so consent is checked again', () => {
    const noteReshareDenied = vi.fn();
    const env = setup([FRIEND], CONFIG, { noteReshareDenied });
    env.relay.noteReshareDenied?.('share:s1', 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
    expect(noteReshareDenied).toHaveBeenCalledWith('share:s1', 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
  });

  it('cools a computer only for problems with its account, not when it cannot be reached', async () => {
    const env = setup([MINI]);
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    env.relay.noteStartFailure('anthropic', mini, new Error('prompt is too long'));
    // 连不上不记进组的状态(状态以组所在电脑读到的为准)：下次选电脑时现读那台。
    env.relay.noteStartFailure('anthropic', mini, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(env.router.markCooling).not.toHaveBeenCalled();
    env.relay.noteStartFailure('anthropic', mini, new Error('401 unauthorized'));
    expect(env.router.markCooling).toHaveBeenCalledWith('anthropic', MINI.key, expect.any(Number), undefined);
    expect(env.router.markCooling.mock.calls[0][2]).toBeLessThan(1_000 + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS);
  });

  it.each(['INVALID_PARAMS', 'SESSION_RUNNING', 'PRECONDITION_FAILED', 'NOT_FOUND', 'UNSUPPORTED_CAPABILITY', 'WORKDIR_MISSING'])(
    '启动阶段的任务级 %s 错误原样返回，不换电脑也不冷却', (code) => {
      const env = setup([MINI, FRIEND]);
      const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
      expect(env.relay.noteStartFailure('anthropic', mini, new Error(`[${code}] task cannot start`))).toBe(false);
      expect(env.router.markCooling).not.toHaveBeenCalled();
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：createProviderGroupGuestRelay.noteStartFailure 返回是否允许切换并隔离已移出成员的冷却/满载/能力缓存。
  // - Bug／规则依据：已移出组的历史中转成员拒绝续接(如 REMOTE_AGENT_PROVIDER_NOT_ALLOWED)时，旧逻辑直接返回 false 导致受邀者会话永久卡死循环；与直连历史恢复(provider-sharing-direct-execution.md)对齐。
  // - 现有覆盖缺口：原用例假定已移出成员启动失败一律停止，未覆盖组仍在且开启 autoSwitch 时允许换机但不污染组状态。
  // - 最小失败输入：组存在、成员键不在 config.members、传入可切换/不可切换启动错误与 autoSwitch 开关组合。
  // - tier：unit；纯内存构造 guestRelay，毫秒级完成。
  it('成员能力差异与已移出成员启动失败允许按组切换但不污染组状态，组已删除或关闭自动切换时停止', async () => {
    const env = setup([MINI, FRIEND]);
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    const gone = { ...mini, memberKey: 'device:gone:anthropic', agentDeviceId: 'gone' };
    const removedSameDevice = { ...mini, memberKey: 'device:mini:removed-provider', providerId: 'removed-provider' };
    expect(env.relay.noteStartFailure('anthropic', mini, new Error('[REMOTE_AGENT_PEER_TOO_OLD] old'))).toBe(true);
    expect(env.relay.noteStartFailure('anthropic', { ...mini, sameAccount: false }, new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE] model'))).toBe(true);
    expect(env.relay.noteStartFailure('openai', mini, new Error('agent failed'))).toBe(false);
    expect(env.relay.noteStartFailure('anthropic', gone, new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] provider disabled'))).toBe(true);
    expect(env.relay.noteStartFailure('anthropic', gone, new Error('401 unauthorized'))).toBe(true);
    expect(env.relay.noteStartFailure('anthropic', gone, new Error('[INVALID_PARAMS] bad resume'))).toBe(false);
    expect(env.router.markCooling).not.toHaveBeenCalled();

    // 已移出成员即使命中 peer-too-old 或 run-limit，也不污染同设备仍在组内成员的 incapable/full 缓存。
    const freshEnv = setup([MINI, FRIEND]);
    expect(freshEnv.relay.noteStartFailure('anthropic', removedSameDevice, new Error('[REMOTE_AGENT_PEER_TOO_OLD] old'))).toBe(true);
    expect(freshEnv.relay.noteStartFailure('anthropic', removedSameDevice, new Error('[REMOTE_AGENT_RUN_LIMIT_REACHED] full'))).toBe(true);
    expect(await freshEnv.relay.plan(PLAN)).toMatchObject({ memberKey: MINI.key });

    const manual = setup([MINI, FRIEND], { ...CONFIG, autoSwitch: false });
    expect(manual.relay.noteStartFailure('anthropic', gone, new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] provider disabled'))).toBe(false);
    expect(manual.relay.noteStartFailure('anthropic', gone, new Error('401 unauthorized'))).toBe(false);
    expect(manual.router.markCooling).not.toHaveBeenCalled();
  });

  it('关闭自动换电脑后，本机、远端启动和兼容失败都不切换，账号问题仍冷却', () => {
    const env = setup([LOCAL, MINI, FRIEND], { ...CONFIG, autoSwitch: false });
    for (const picked of [LOCAL, MINI, FRIEND]) {
      const target = { memberKey: picked.key, agentDeviceId: picked.agentDeviceId ?? 'owner', providerId: picked.providerId, sameAccount: picked.kind === 'device' };
      expect(env.relay.noteStartFailure('anthropic', target, new Error('agent failed'))).toBe(false);
      expect(env.relay.noteStartFailure('anthropic', target, new Error('401 unauthorized'))).toBe(false);
    }
    expect(env.router.markCooling).toHaveBeenCalledTimes(3);
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    expect(env.relay.noteStartFailure('anthropic', mini, new Error('[REMOTE_AGENT_PEER_TOO_OLD] old'))).toBe(false);
    expect(env.router.markCooling).toHaveBeenCalledTimes(3);
  });

  it('reads the latest state when choosing again after a computer did not work', async () => {
    const env = setup([MINI, FRIEND]);
    await env.relay.plan(PLAN);
    expect(env.router.pick.mock.calls[0][0].localTask).toBeUndefined();
    expect(env.router.pick.mock.calls[0][0].fresh).toBeUndefined();
    await env.relay.plan({ ...PLAN, exclude: new Set([MINI.key]) });
    expect(env.router.pick.mock.calls[1][0]).toMatchObject({ fresh: true });
  });

  it('cools a computer whose relayed task failed mid-run for a reason of its own', () => {
    const env = setup([MINI]);
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    // 换到哪台都一样的失败：不冷却，也不换。
    expect(env.relay.noteRunFailure('anthropic', mini, { message: 'prompt is too long', sdkError: 'invalid_request' })).toBe(false);
    expect(env.router.markCooling).not.toHaveBeenCalled();
    expect(env.relay.noteRunFailure('anthropic', mini, { usageLimit: true, message: 'usage limit' }, 'claude-fable-5')).toBe(true);
    expect(env.router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, 'claude-fable-5');
    // 过载按模型短冷却，不封锁同机其他模型；启动阶段同样按模型短冷却。
    expect(env.relay.noteRunFailure('anthropic', mini, { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' }, 'gpt-6.2-astra')).toBe(true);
    expect(env.router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_FAILURE_COOLDOWN_MS, 'gpt-6.2-astra');
    expect(env.relay.noteStartFailure('anthropic', mini, new Error('Selected model is at capacity.'), 'gpt-6.2-astra')).toBe(true);
    expect(env.router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_FAILURE_COOLDOWN_MS, 'gpt-6.2-astra');
    // 连不上：照常换一台，但不记进组的状态。
    const cooled = env.router.markCooling.mock.calls.length;
    expect(env.relay.noteRunFailure('anthropic', mini, { reason: 'remote_agent_closed' })).toBe(true);
    expect(env.router.markCooling.mock.calls.length).toBe(cooled);
    // 没有组的供应商不换；成员被移出或暂停但组仍在且开启自动切换时允许切往其他成员，但不污染冷却表(2026-12-04)。
    const calls = env.router.markCooling.mock.calls.length;
    expect(env.relay.noteRunFailure('openai', mini, { usageLimit: true })).toBe(false);
    expect(env.relay.noteRunFailure('anthropic', { ...mini, memberKey: 'device:gone:anthropic' }, { usageLimit: true })).toBe(true);
    expect(env.router.markCooling.mock.calls.length).toBe(calls);
  });

  // Unit, 2026-12-04 incident (provider-groups.md §4/§9): pausing or removing any member
  // (including pausing local for external guests) must immediately deny further guest turns.
  it('enforces member pause and removal in isMemberAllowed and allows switching paused members without cooling', () => {
    const config: ProviderGroupConfig = {
      strategy: 'order',
      autoSwitch: true,
      members: [{ ...LOCAL, paused: true }, { ...MINI, paused: true }, FRIEND],
    };
    const env = setup([FRIEND], config);
    expect(env.relay.isMemberAllowed?.('anthropic', LOCAL.key)).toBe(false);
    expect(env.relay.isMemberAllowed?.('anthropic', MINI.key)).toBe(false);
    expect(env.relay.isMemberAllowed?.('anthropic', 'device:removed:anthropic')).toBe(false);
    expect(env.relay.isMemberAllowed?.('anthropic', FRIEND.key)).toBe(true);
    // Deleted group: plain local host share stays allowed, formerly relayed members are denied.
    expect(env.relay.isMemberAllowed?.('openai', LOCAL.key)).toBe(true);
    expect(env.relay.isMemberAllowed?.('openai', MINI.key)).toBe(false);
    // Paused member still permits switching to an active sibling when autoSwitch is on, without cooling.
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    expect(env.relay.noteRunFailure('anthropic', mini, { message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] paused' })).toBe(true);
    expect(env.router.markCooling).not.toHaveBeenCalled();
  });

  it('does not switch or cool a member when Claude reaches its output limit', () => {
    const env = setup([MINI, FRIEND]);
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    expect(env.relay.noteRunFailure('anthropic', mini, {
      sdkError: 'max_output_tokens', message: 'SDK request failed',
    })).toBe(false);
    expect(env.router.markCooling).not.toHaveBeenCalled();
  });

  it('cools until the reported reset time, trusting it at most 8 days', () => {
    const router = { markCooling: vi.fn() } as unknown as ProviderGroupRouter & { markCooling: ReturnType<typeof vi.fn> };
    let resetAt = 1_000 + 3 * 60 * 60_000;
    const externalLoad = createProviderGroupExternalLoad({ now: () => 1_000 });
    const relay = createProviderGroupGuestRelay({
      scope: () => ({ router, externalLoad, isCurrent: () => true }),
      readGroup: () => CONFIG,
      connect: () => ({ invoke: vi.fn(), poller: {} as never }),
      readResetAt: () => resetAt,
      now: () => 1_000,
      log: { warn: vi.fn() },
    });
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    relay.noteRunFailure('anthropic', mini, { usageLimit: true }, 'claude-fable-5');
    expect(router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, resetAt, 'claude-fable-5');
    resetAt = 1_000 + 30 * 24 * 60 * 60_000;
    relay.noteRunFailure('anthropic', mini, { usageLimit: true }, 'claude-fable-5');
    expect(router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS, 'claude-fable-5');
  });

  it('still cools the computer but offers no switch when the group has automatic switching turned off', () => {
    const env = setup([MINI], { ...CONFIG, autoSwitch: false });
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    expect(env.relay.noteRunFailure('anthropic', mini, { usageLimit: true, message: 'usage limit' }, 'claude-fable-5')).toBe(false);
    expect(env.router.markCooling).toHaveBeenCalledWith('anthropic', MINI.key, expect.any(Number), 'claude-fable-5');
  });

  it('counts the picked computer in the same step it is picked, when asked to', async () => {
    const env = setup([MINI, LOCAL]);
    const relayed = await env.relay.plan({ ...PLAN, reserve: true });
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(1);
    expect(relayed).toMatchObject({ kind: 'member', memberKey: MINI.key, load: expect.anything() });
    const local = await env.relay.plan({ ...PLAN, exclude: new Set([MINI.key]), reserve: true });
    expect(local).toMatchObject({ kind: 'local', load: expect.anything() });
    expect(env.externalLoad.running('anthropic', LOCAL.key)).toBe(1);
    // 只是问问有没有能接的电脑时不预占。
    await env.relay.plan(PLAN);
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(1);
  });

  it('drops a pick made for the previous account', async () => {
    const env = setup([MINI]);
    env.router.pick.mockImplementationOnce(async (input: ProviderGroupPickInput) => {
      env.switchAccount();
      input.onPicked?.(MINI.key);
      return { kind: 'member' as const, member: MINI, label: MINI.key, resolved: [] };
    });
    expect(await env.relay.plan({ ...PLAN, reserve: true })).toEqual({ kind: 'unavailable' });
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(0);
  });

  it('counts relayed tasks while they run and asks computers to forget a shared user', async () => {
    const env = setup([MINI]);
    const load = env.relay.trackRun('anthropic', MINI.key);
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(1);
    expect(env.externalLoad.idleRelays('anthropic', MINI.key)).toBe(0);
    load.setRunning(false);
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(0);
    expect(env.externalLoad.idleRelays('anthropic', MINI.key)).toBe(1);
    load.setRunning(true);
    expect(env.externalLoad.idleRelays('anthropic', MINI.key)).toBe(0);
    load.release();
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(0);
    expect(env.externalLoad.idleRelays('anthropic', MINI.key)).toBe(0);
    await env.relay.forget('mini', 'a'.repeat(32));
    expect(env.invoke).toHaveBeenCalledWith([{ op: 'forget', relay: 'a'.repeat(32) }]);
  });
});
