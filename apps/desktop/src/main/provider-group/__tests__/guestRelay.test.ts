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
  const relay = createProviderGroupGuestRelay({ readLocalReservePercent: () => 0, 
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
  it.each([
    { agentDeviceId: 'other-device' },
    { providerId: 'other-provider' },
    { kind: 'share' as const },
    { paused: true },
    { key: 'other-member' },
  ])('rejects a selected device when its current group entry changes to %j', (change) => {
    const current = { ...MINI };
    const { relay } = setup([current], { ...CONFIG, members: [current] });
    const selected = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    expect(relay.isSwitchMemberCurrent?.(PLAN.providerId, selected)).toBe(true);
    Object.assign(current, change);
    expect(relay.isSwitchMemberCurrent?.(PLAN.providerId, selected)).toBe(false);
  });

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
    const relay = createProviderGroupGuestRelay({ readLocalReservePercent: () => 0,  scope: () => ({ router, externalLoad, isCurrent: () => true }),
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

  it('skips a shared-in computer whose owner has not agreed to this shared user', async () => {
    const allowed = new Set<string>();
    const reshareAllows = vi.fn((agentDeviceId: string, key: string | undefined) => !!key && allowed.has(`${agentDeviceId}|${key}`));
    const env = setup([FRIEND, MINI], CONFIG, { reshareAllows });
    const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(await env.relay.plan({ ...PLAN, reshareKey: KEY })).toMatchObject({ memberKey: MINI.key });
    expect(env.router.pick.mock.calls[0][0].exclude.has(FRIEND.key)).toBe(true);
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
    env.relay.noteStartFailure('anthropic', mini, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(env.router.markCooling).not.toHaveBeenCalled();
    env.relay.noteStartFailure('anthropic', mini, new Error('401 unauthorized'));
    expect(env.router.markCooling).toHaveBeenCalledWith('anthropic', MINI.key, expect.any(Number), undefined, 'auth');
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
    expect(env.relay.noteRunFailure('anthropic', mini, { message: 'prompt is too long', sdkError: 'invalid_request' })).toBe(false);
    expect(env.router.markCooling).not.toHaveBeenCalled();
    expect(env.relay.noteRunFailure('anthropic', mini, { usageLimit: true, message: 'usage limit' }, 'claude-fable-5')).toBe(true);
    expect(env.router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, 'claude-fable-5', 'usage-limit');
    expect(env.relay.noteRunFailure('anthropic', mini, { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' }, 'gpt-6.2-astra')).toBe(true);
    expect(env.router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_FAILURE_COOLDOWN_MS, 'gpt-6.2-astra', 'overload');
    expect(env.relay.noteStartFailure('anthropic', mini, new Error('Selected model is at capacity.'), 'gpt-6.2-astra')).toBe(true);
    expect(env.router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_FAILURE_COOLDOWN_MS, 'gpt-6.2-astra', 'overload');
    const cooled = env.router.markCooling.mock.calls.length;
    expect(env.relay.noteRunFailure('anthropic', mini, { reason: 'remote_agent_closed' })).toBe(true);
    expect(env.router.markCooling.mock.calls.length).toBe(cooled);
    const calls = env.router.markCooling.mock.calls.length;
    expect(env.relay.noteRunFailure('openai', mini, { usageLimit: true })).toBe(false);
    expect(env.relay.noteRunFailure('anthropic', { ...mini, memberKey: 'device:gone:anthropic' }, { usageLimit: true })).toBe(true);
    expect(env.router.markCooling.mock.calls.length).toBe(calls);
  });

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
    expect(env.relay.isMemberAllowed?.('openai', LOCAL.key)).toBe(true);
    expect(env.relay.isMemberAllowed?.('openai', MINI.key)).toBe(false);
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
    const relay = createProviderGroupGuestRelay({ readLocalReservePercent: () => 0, 
      scope: () => ({ router, externalLoad, isCurrent: () => true }),
      readGroup: () => CONFIG,
      connect: () => ({ invoke: vi.fn(), poller: {} as never }),
      readResetAt: () => resetAt,
      now: () => 1_000,
      log: { warn: vi.fn() },
    });
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    relay.noteRunFailure('anthropic', mini, { usageLimit: true }, 'claude-fable-5');
    expect(router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, resetAt, 'claude-fable-5', 'usage-limit');
    resetAt = 1_000 + 30 * 24 * 60 * 60_000;
    relay.noteRunFailure('anthropic', mini, { usageLimit: true }, 'claude-fable-5');
    expect(router.markCooling).toHaveBeenLastCalledWith('anthropic', MINI.key, 1_000 + PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS, 'claude-fable-5', 'usage-limit');
  });

  it('still cools the computer but offers no switch when the group has automatic switching turned off', () => {
    const env = setup([MINI], { ...CONFIG, autoSwitch: false });
    const mini = { memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true };
    expect(env.relay.noteRunFailure('anthropic', mini, { usageLimit: true, message: 'usage limit' }, 'claude-fable-5')).toBe(false);
    expect(env.router.markCooling).toHaveBeenCalledWith('anthropic', MINI.key, expect.any(Number), 'claude-fable-5', 'usage-limit');
  });

  it('counts the picked computer in the same step it is picked, when asked to', async () => {
    const env = setup([MINI, LOCAL]);
    const relayed = await env.relay.plan({ ...PLAN, reserve: true });
    expect(env.externalLoad.running('anthropic', MINI.key)).toBe(1);
    expect(relayed).toMatchObject({ kind: 'member', memberKey: MINI.key, load: expect.anything() });
    const local = await env.relay.plan({ ...PLAN, exclude: new Set([MINI.key]), reserve: true });
    expect(local).toMatchObject({ kind: 'local', load: expect.anything() });
    expect(env.externalLoad.running('anthropic', LOCAL.key)).toBe(1);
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

  it('forwards cooling metadata for unavailable shared-group plans while keeping full and usageLimit precedence', async () => {
    const cooling = { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 };
    const env = setup([]);
    env.router.pick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [], cooling });
    expect(await env.relay.plan(PLAN)).toEqual({ kind: 'unavailable', cooling });

    env.router.pick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [], usageLimit: { resetAtMs: 5_000_000 }, cooling });
    expect(await env.relay.plan(PLAN)).toEqual({ kind: 'unavailable', usageLimit: { resetAtMs: 5_000_000 } });

    env.router.pick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [], full: true, cooling });
    expect(await env.relay.plan(PLAN)).toEqual({ kind: 'unavailable', full: true });

    env.invoke.mockResolvedValue({
      version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 1024, runCapacityAvailable: false,
    });
    env.relay.noteStartFailure('anthropic', {
      memberKey: MINI.key, agentDeviceId: 'mini', providerId: MINI.providerId, sameAccount: true,
    }, new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] full'));
    env.router.pick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [], cooling });
    expect(await env.relay.plan(PLAN)).toEqual({ kind: 'unavailable', full: true });
  });
});
