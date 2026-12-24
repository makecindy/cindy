import { describe, expect, it } from 'vitest';
import {
  buildMobileMixedBalances,
  mixedBalanceKeyOfProvider,
  mixedBalanceKeyOfSourceRoute,
  mixedBalanceKeyOfUserRoute,
  parseRouteQuotaReadings,
  currentRouteQuotaReadings,
  routeQuotaProbes,
  routeQuotaReadingKey,
  sessionMixedBalanceScope,
  type BalancePool,
  type MixedBalanceInput,
} from '@/session/mobileMixedBalance';
import { collectSharedQuotaAccounts } from '@/session/mobileSharedQuota';
import type { HostModelGroupsPayload } from '@/session/sourceRouteProviders';

const NOW = Date.UTC(2026, 11, 1, 12);
const HOUR = 3_600_000;
const seconds = (ms: number) => Math.round(ms / 1000);
const claude = (fiveHourUsed: number, weekUsed: number, weekResetInHours = 96) => ({
  claude: {
    fiveHour: { utilization: fiveHourUsed, resetsAt: seconds(NOW + 2 * HOUR) },
    sevenDay: { utilization: weekUsed, resetsAt: seconds(NOW + weekResetInHours * HOUR) },
  },
});
const SHARE = 'share:abc';

function build(
  payload: HostModelGroupsPayload | null,
  pools: Record<string, BalancePool>,
  readings: Record<string, number> = {},
  localProviderIds: string[] = [],
  extra: Pick<MixedBalanceInput, 'sharedQuotaAccounts' | 'model'> = {},
) {
  const input: MixedBalanceInput = {
    payload,
    ...extra,
    localProviderIds,
    poolOf: (deviceId, providerId) => pools[`${deviceId ?? ''}/${providerId}`],
    routeLeftOf: (deviceId, providerId, accountId, modelId) => readings[routeQuotaReadingKey(deviceId, providerId, accountId, modelId)] ?? null,
    isShare: (deviceId) => deviceId.startsWith('share:'),
    memberName: (deviceId, providerId) => (deviceId ? `${providerId}@${deviceId}` : providerId),
    candidateName: (candidate) => `${candidate.model} · ${candidate.providerId}`,
    accountName: (index) => `账号 ${index}`,
    nowMs: NOW,
  };
  return buildMobileMixedBalances(input);
}

const payloadOf = (extra: Partial<HostModelGroupsPayload>): HostModelGroupsPayload =>
  ({ groups: [], sourceRoutes: [], expandedRoutes: [], ...extra });

describe('手机上的混合余额', () => {
  it.each([undefined, { id: 'gpt-6' }])('按匿名账号合并 OpenAI 共享额度，跳过关闭和过期的来源（%j）', (model) => {
    const shared = { providerId: 'openai', agentDeviceId: SHARE };
    const account = (remainingPercent: number, resetsAt = NOW + HOUR) => ({
      state: 'ready', windows: [{ kind: 'week', remainingPercent, resetsAt }],
    });
    const sharedQuotaAccounts = collectSharedQuotaAccounts({ sharedQuotaAccounts: {
      [SHARE]: [...Array.from({ length: 5 }, () => account(98)), account(0, NOW), { ...account(0), state: 'offline' }],
      'share:off': [account(0)],
    } });
    const balances = build(payloadOf({ sourceRoutes: [{ id: 'all', name: 'OpenAI', sources: [
      { providerId: 'openai' }, shared, shared, { ...shared, agentDeviceId: 'share:off', off: true },
    ] }] }), {
      '/openai': { accounts: [5, 20, 30, 40].map((left, index) => ({ id: String(index), left })) },
    }, { [routeQuotaReadingKey(SHARE, 'openai')]: 0 }, [], { model, sharedQuotaAccounts });
    expect(balances.get(mixedBalanceKeyOfSourceRoute('all'))).toMatchObject({
      left: 65, pool: { measuredMemberCount: 9 }, expiring: [],
    });
  });

  it.each([
    { tier: 'max-5x', left: 85 }, { tier: 'team', left: 72 }, { tier: undefined, left: 91 }, { tier: 'Not A Tier', left: 91 },
  ])('按共享方给的套餐档位给 Claude 共享席位加权，单个模型限额不拖低通用余量（$tier）', ({ tier, left }) => {
    const seat = { state: 'ready', ...(tier ? { capacityTier: tier } : {}), windows: [
      { kind: 'week', remainingPercent: 98, resetsAt: NOW + 24 * HOUR },
      { kind: 'scoped', label: 'Fable', remainingPercent: 0, resetsAt: NOW + 24 * HOUR },
    ] };
    const sharedQuotaAccounts = collectSharedQuotaAccounts({ sharedQuotaAccounts: { [SHARE]: Array.from({ length: 10 }, () => seat) } });
    const payload = payloadOf({ sourceRoutes: [{ id: 'all', name: 'Anthropic', sources: [
      { providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: SHARE },
    ] }] });
    const pools = { '/anthropic': { accounts: [{ id: 'own', plan: 'max_20x', left: 20 }] } };
    expect(build(payload, pools, {}, [], { sharedQuotaAccounts }).get(mixedBalanceKeyOfSourceRoute('all')))
      .toMatchObject({ left, pool: { measuredMemberCount: 11 } });
    const fable = build(payload, pools, {}, [], { sharedQuotaAccounts, model: { id: 'claude-fable-5-2', displayName: 'Fable 5.2' } });
    expect(fable.get(mixedBalanceKeyOfSourceRoute('all'))!.left).toBeLessThan(10);
  });

  it('同一分享在多模型路由里只算一次通用额度，独立窗口按模型匹配', () => {
    const sharedQuotaAccounts = collectSharedQuotaAccounts({ sharedQuotaAccounts: {
      [SHARE]: [{ state: 'ready', windows: [
        { kind: 'week', remainingPercent: 80, resetsAt: null, models: ['a', 'b'] },
        { kind: 'week', remainingPercent: 10, resetsAt: null, models: ['c'] },
        { kind: 'week', remainingPercent: 0, resetsAt: null, models: ['other'] },
      ] }],
    } });
    const candidates = ['a', 'b', 'c'].map((model) => ({
      agentKind: 'codex' as const, providerId: 'openai', agentDeviceId: SHARE, model,
    }));
    const balances = build(payloadOf({ userRoutes: [{ id: 'daily', name: 'Daily', candidates }] }), {}, {}, [], { sharedQuotaAccounts });
    expect(balances.get(mixedBalanceKeyOfUserRoute('daily'))).toMatchObject({ left: 45, pool: { measuredMemberCount: 2 } });
  });

  it('按 Codex 档位给独立连接的 Pro 和通用连接的 Plus 加权', () => {
    const codexUsage = (usedPercent: number) => ({ codex: { buckets: {
      codex: { primary: { usedPercent, windowMinutes: 10_080, resetsAt: seconds(NOW + 96 * HOUR) } },
    } } });
    const standalone = 'openai-sub-a1b2c3d4';
    const balances = build(payloadOf({ sourceRoutes: [{ id: 'all', name: 'All', sources: [
      { providerId: standalone }, { providerId: 'openai' },
    ] }] }), {
      ['/'.concat(standalone)]: { accounts: [{ id: 'pro', plan: 'Pro', usage: codexUsage(100) }] },
      '/openai': { accounts: [{ id: 'plus', plan: 'Plus', usage: codexUsage(0) }] },
    });
    expect(balances.get(mixedBalanceKeyOfSourceRoute('all'))?.left).toBe(5);
  });

  it.each([false, true])('独立的 Spark 桶单独算，同用通用桶的两行只算一次（反序：%s）', (reverse) => {
    const models = ['gpt-5.3-codex-spark', 'gpt-6-astra', 'gpt-6-nova'];
    const candidates = (reverse ? [...models].reverse() : models).map((model) => ({
      agentKind: 'codex' as const, providerId: 'openai', model,
    }));
    const balances = build(payloadOf({ userRoutes: [{ id: 'daily', name: 'Daily', candidates }] }), {
      '/openai': { accounts: [{ id: 'default', accountKey: 'same-account', usage: { codex: { buckets: {
        codex: { primary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: seconds(NOW + 96 * HOUR) } },
        spark: { limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 100, windowMinutes: 10_080, resetsAt: seconds(NOW + 48 * HOUR) } },
      } } } }] },
    });
    expect(balances.get(mixedBalanceKeyOfUserRoute('daily'))?.left).toBe(45);
  });

  it('合并的供应商：账号取最紧的窗口，成员各自平均后再平均；路由里关掉的账号和暂停的账号不算', () => {
    const balances = build(payloadOf({
      sourceRoutes: [{
        id: 'auto:anthropic', name: 'Anthropic',
        sources: [
          { providerId: 'anthropic', accountId: 'a' },
          { providerId: 'anthropic', accountId: 'b', off: true },
          { providerId: 'anthropic', accountId: 'c' },
          { providerId: 'team' },
          { providerId: 'old', off: true },
        ],
      }],
    }), {
      '/anthropic': { accounts: [
        { id: 'a', identity: 'a@x.dev', usage: claude(80, 10) },
        { id: 'b', identity: 'b@x.dev', usage: claude(0, 0) },
        { id: 'c', identity: 'c@x.dev', paused: true, usage: claude(0, 0) },
      ] },
      '/team': { accounts: [{ id: 'default', usage: claude(10, 40) }] },
      '/old': { accounts: [{ id: 'default', usage: claude(0, 0) }] },
    });
    const balance = balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    expect(balance?.left).toBe(75);
    expect(balance?.members.map((member) => [member.name, member.left, member.off])).toEqual([
      ['anthropic', 90, false],
      ['team', 60, false],
      ['old', 100, true],
    ]);
  });

  it('读不到账号的成员用选路时读到的那一份；别人分享来的不读账号池，也不算「尽情用」', () => {
    const soon = claude(0, 40, 5);
    const balances = build(payloadOf({
      sourceRoutes: [{
        id: 'auto:anthropic', name: 'Anthropic',
        sources: [{ providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: SHARE }, { providerId: 'anthropic', agentDeviceId: 'mac-2' }],
      }],
    }), {
      '/anthropic': { accounts: [{ id: 'default', identity: 'me@x.dev', usage: soon }] },
      [`${SHARE}/anthropic`]: { accounts: [{ id: 'default', usage: soon }] },
    }, { [routeQuotaReadingKey(SHARE, 'anthropic')]: 30 });
    const balance = balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    expect(balance?.left).toBe(45);
    expect(balance?.members.find((member) => member.name === 'anthropic@mac-2')?.left).toBeNull();
    expect(balance?.expiring).toEqual([expect.objectContaining({ name: 'me@x.dev', remaining: 60, level: 'crit' })]);
  });

  it('多账号供应商按它自己的账号算，并进了合并路由的也算；只有一个账号的不出现', () => {
    const balances = build(payloadOf({
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }, { providerId: 'openai-2' }] }],
    }), {
      '/anthropic': { accounts: [{ id: 'a', usage: claude(0, 30) }, { id: 'b', usage: claude(0, 70) }] },
      '/solo': { accounts: [{ id: 'default', usage: claude(0, 10) }] },
      '/openai': { accounts: [{ id: 'a', usage: claude(0, 10) }, { id: 'b', usage: claude(0, 10) }] },
    }, {}, ['anthropic', 'solo', 'openai']);
    expect(balances.get(mixedBalanceKeyOfProvider('anthropic'))).toMatchObject({
      left: 50,
      members: [{ name: '账号 1', left: 70, off: false }, { name: '账号 2', left: 30, off: false }],
    });
    expect(balances.has(mixedBalanceKeyOfProvider('solo'))).toBe(false);
    expect(balances.get(mixedBalanceKeyOfProvider('openai'))).toMatchObject({ left: 90 });
  });

  it('自己排的路由：一个来源一格；引用合并的供应商的那一行写那个合并的供应商的数', () => {
    const balances = build(payloadOf({
      sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', sources: [{ providerId: 'anthropic' }, { providerId: 'team' }] }],
      userRoutes: [{
        id: 'daily', name: '日常主力',
        candidates: [
          { agentKind: 'cc', providerId: 'anthropic', model: 'opus', mergedRouteId: 'auto:anthropic' },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt' },
          { agentKind: 'pi', providerId: 'xai', model: 'grok', off: true },
        ],
      }],
    }), {
      '/anthropic': { accounts: [{ id: 'default', usage: claude(0, 20) }] },
      '/team': { accounts: [{ id: 'default', usage: claude(0, 60) }] },
      '/openai': { accounts: [{ id: 'default', left: 20 }] },
      '/xai': { accounts: [{ id: 'default', left: 100 }] },
    });
    expect(balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'))?.left).toBe(60);
    expect(balances.get(mixedBalanceKeyOfUserRoute('daily'))).toMatchObject({
      left: 47,
      members: [{ name: 'opus · anthropic · Anthropic', left: 60 }, { name: 'gpt · openai', left: 20 }, { name: 'grok · xai', off: true }],
    });
  });
});

describe('只为读不到账号的成员向被控电脑问选路时的读数', () => {
  const payload = payloadOf({
    sourceRoutes: [
      { id: 'auto:anthropic', name: 'Anthropic', sources: [{ providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: SHARE }] },
      { id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }, { providerId: 'openai-2' }] },
    ],
    expandedRoutes: [
      { id: 'x:opus', name: 'Opus', parent: { id: 'auto:anthropic', name: 'Anthropic' }, candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }] },
      { id: 'x:sonnet', name: 'Sonnet', parent: { id: 'auto:anthropic', name: 'Anthropic' }, candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'sonnet' }, { agentKind: 'cc', providerId: 'anthropic', model: 'sonnet', agentDeviceId: SHARE },
      ] },
      { id: 'x:haiku', name: 'Haiku', parent: { id: 'auto:anthropic', name: 'Anthropic' }, candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'haiku', agentDeviceId: SHARE },
      ] },
      { id: 'x:gpt', name: 'GPT', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt' }] },
    ],
  });

  it('账号都读得到的路由一次都不问；读不到的只挑覆盖到它的一条展开路由', () => {
    expect(routeQuotaProbes(payload, (deviceId) => deviceId === null)).toEqual(['x:sonnet']);
    expect(routeQuotaProbes(payload, () => true)).toEqual([]);
  });

  it('读数按不可信数据解析：同一个成员取最紧的一份，已过重置时刻的不算', () => {
    const readings = parseRouteQuotaReadings({
      trace: [
        { providerId: 'anthropic', agentDeviceId: SHARE, quota: { usedPercent: 40, resetAtMs: NOW + HOUR } },
        { providerId: 'anthropic', agentDeviceId: SHARE, quota: { usedPercent: 75, resetAtMs: null } },
        { providerId: 'openai', accountId: 'a', quota: { usedPercent: 10, resetAtMs: NOW - 1 } },
        { providerId: 'openai', accountId: 'b', quota: { usedPercent: 55.4, resetAtMs: NOW + HOUR } },
        { providerId: 'api', quota: null },
        'junk',
      ],
    }, NOW);
    expect(Object.fromEntries(currentRouteQuotaReadings(readings, NOW).readings)).toEqual({
      [`${SHARE}\u0000anthropic\u0000`]: 25,
      '\u0000openai\u0000b': 45,
      '\u0000openai\u0000': 45,
    });
    expect(parseRouteQuotaReadings({ outcome: 'missing' }, NOW).size).toBe(0);
  });

  it('读不到账号池时平均各启用账号的试算余额，同一账号仍取最紧读数', () => {
    const providerId = 'anthropic';
    const id = 'auto:anthropic';
    const payload = payloadOf({
      sourceRoutes: [{ id, name: 'Anthropic', sources: [
        { providerId, accountId: 'a' }, { providerId, accountId: 'b' },
        { providerId, accountId: 'off', off: true }, { providerId, accountId: 'unknown' },
      ] }],
    });
    const readings = parseRouteQuotaReadings({ trace: [
      { providerId, accountId: 'a', quota: { usedPercent: 50 } },
      { providerId, accountId: 'a', quota: { usedPercent: 80 } },
      { providerId, accountId: 'b', quota: { usedPercent: 20 } },
      { providerId, accountId: 'off', quota: { usedPercent: 100 } },
    ] }, NOW);
    const balance = build(payload, {}, Object.fromEntries(currentRouteQuotaReadings(readings, NOW).readings)).get(mixedBalanceKeyOfSourceRoute(id));
    expect(balance).toMatchObject({ left: 50, members: [{ left: 50 }] });
  });

  it('合并供应商总览只读取同名插件来源在本路由里的模型余额', () => {
    const providerId = 'acp-plugin:antigravity:agy';
    const parent = { id: 'auto:anthropic', name: 'Anthropic' };
    const payload = payloadOf({
      sourceRoutes: [
        { ...parent, sources: [{ providerId: 'anthropic' }, { providerId, sameModelsOnly: true }] },
        { id: 'auto:antigravity', name: 'Antigravity', sources: [{ providerId }] },
      ],
      expandedRoutes: [
        { id: 'x:opus', name: 'Opus', parent, candidates: [
          { agentKind: 'cc', providerId: 'anthropic', model: 'opus' },
          { agentKind: 'acp', providerId, model: 'ag-opus' },
        ] },
        { id: 'x:sonnet', name: 'Sonnet', parent, candidates: [
          { agentKind: 'cc', providerId: 'anthropic', model: 'sonnet' },
          { agentKind: 'acp', providerId, model: 'ag-sonnet' },
        ] },
        { id: 'x:opus-alias', name: 'Opus alias', parent, candidates: [
          { agentKind: 'acp', providerId, model: 'ag-opus' },
        ] },
        { id: 'x:off', name: 'Off', parent, candidates: [
          { agentKind: 'acp', providerId, model: 'disabled', off: true },
        ] },
        { id: 'x:gemini', name: 'Gemini', parent: { id: 'auto:antigravity', name: 'Antigravity' }, candidates: [
          { agentKind: 'acp', providerId, model: 'gemini' },
        ] },
      ],
    });
    const pools = { '/anthropic': { accounts: [{ left: 80 }] } };
    expect(routeQuotaProbes(payload, (_device, source) => source === 'anthropic')).toEqual(['x:opus', 'x:sonnet', 'x:gemini']);
    const readings = parseRouteQuotaReadings({ trace: [{ providerId, model: 'gemini', quota: { usedPercent: 100 } }] }, NOW);
    const overview = mixedBalanceKeyOfSourceRoute(parent.id);
    expect(build(payload, pools, Object.fromEntries(currentRouteQuotaReadings(readings, NOW).readings)).get(overview)).toMatchObject({
      left: 80, members: [{ left: 80 }, { left: null }],
    });
    parseRouteQuotaReadings({ trace: [
      { providerId, model: 'ag-opus', quota: { usedPercent: 20 } },
      { providerId, model: 'ag-sonnet', quota: { usedPercent: 80 } },
    ] }, NOW, readings);
    const balances = build(payload, pools, Object.fromEntries(currentRouteQuotaReadings(readings, NOW).readings));
    expect(balances.get(overview)).toMatchObject({ left: 50, members: [{ left: 80 }, { left: 20 }] });
    expect(balances.get(mixedBalanceKeyOfSourceRoute('auto:antigravity'))?.left).toBe(0);
  });

  it.each([false, true])('同一账号多模型时只提醒最早重置的一份（反序：%s）', (reverse) => {
    const providerId = 'acp-plugin:antigravity:agy';
    const parent = { id: 'auto:anthropic', name: 'Anthropic' };
    const models = reverse ? ['sonnet', 'opus'] : ['opus', 'sonnet'];
    const candidates = models.map((model) => ({ agentKind: 'acp' as const, providerId, model }));
    const payload = payloadOf({
      sourceRoutes: [{ ...parent, sources: [{ providerId, sameModelsOnly: true }] }],
      expandedRoutes: candidates.map((candidate) => ({ id: candidate.model, name: candidate.model, parent, candidates: [candidate] })),
      userRoutes: [{ id: 'daily', name: 'Daily', candidates }],
    });
    const balances = build(payload, { [
      '/' + providerId
    ]: { accounts: [{ id: 'a', usage: { plugin: { windows: [
      { label: 'Opus', models: ['opus'], remainingPercent: 65, windowMinutes: 10_080, resetsAt: NOW + HOUR },
      { label: 'Sonnet', models: ['sonnet'], remainingPercent: 30, windowMinutes: 10_080, resetsAt: NOW + 20 * HOUR },
    ] } } }] } });
    for (const key of [mixedBalanceKeyOfSourceRoute(parent.id), mixedBalanceKeyOfUserRoute('daily')]) {
      expect(balances.get(key)?.expiring).toEqual([expect.objectContaining({ resetsAt: seconds(NOW + HOUR), remaining: 65 })]);
    }
  });

  it('分别读取路由引用的模型，同一分享的两个模型保留各自的余额', () => {
    const payload = payloadOf({
      sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', sources: [{ providerId: 'anthropic', agentDeviceId: SHARE }] }],
      expandedRoutes: ['opus', 'sonnet'].map((model) => ({
        id: 'expanded:' + model, name: model, parent: { id: 'auto:anthropic', name: 'Anthropic', model },
        candidates: [{ agentKind: 'cc', providerId: 'anthropic', agentDeviceId: SHARE, model }],
      })),
      userRoutes: [{ id: 'daily', name: '日常', candidates: [
        { agentKind: 'cc', providerId: 'anthropic', agentDeviceId: SHARE, model: 'sonnet', mergedRouteId: 'auto:anthropic', mergedModel: 'sonnet' },
        { agentKind: 'cc', providerId: 'anthropic', agentDeviceId: SHARE, model: 'opus' },
      ] }],
    });
    expect(routeQuotaProbes(payload, () => false)).toEqual(['expanded:sonnet', 'daily']);
    const readings = parseRouteQuotaReadings({ trace: [
      { providerId: 'anthropic', agentDeviceId: SHARE, model: 'opus', quota: { usedPercent: 20 } },
      { providerId: 'anthropic', agentDeviceId: SHARE, model: 'sonnet', quota: { usedPercent: 80 } },
    ] }, NOW);
    const balances = build(payload, {}, Object.fromEntries(currentRouteQuotaReadings(readings, NOW).readings));
    expect(balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'))?.left).toBe(20);
    expect(balances.get(mixedBalanceKeyOfUserRoute('daily'))).toMatchObject({
      left: 50, members: [{ left: 20 }, { left: 80 }],
    });
  });
});

describe('任务菜单看哪一份混合余额', () => {
  const payload = payloadOf({
    sourceRoutes: [
      { id: 'auto:anthropic', name: 'Anthropic', sources: [{ providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: 'mac-2' }] },
      { id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }, { providerId: 'openai-2' }] },
    ],
    expandedRoutes: [
      { id: 'x:opus', name: 'Opus', parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' }, candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mac-2' },
      ] },
      { id: 'x:gpt', name: 'GPT', parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt' }, candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt' }] },
    ],
    userRoutes: [{ id: 'daily', name: '日常主力', candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'opus', mergedRouteId: 'auto:anthropic', mergedModel: 'opus' },
      { agentKind: 'pi', providerId: 'xai', model: 'grok' },
    ] }],
  });

  it('绑着合并供应商下某个模型的任务只带支持该模型的成员，并按该模型筛配额窗口', () => {
    const scope = sessionMixedBalanceScope({ modelGroupBinding: { selection: { id: 'x:opus' }, parentId: 'auto:anthropic' }, providerId: 'anthropic' }, payload);
    expect(scope).toMatchObject({
      key: mixedBalanceKeyOfSourceRoute('auto:anthropic'),
      targets: [{ deviceId: null, providerId: 'anthropic' }, { deviceId: 'mac-2', providerId: 'anthropic' }],
      model: { id: 'opus', displayName: 'Opus' },
      title: 'Opus · Anthropic',
    });
    expect(scope?.payload?.sourceRoutes.map((route) => route.id)).toEqual(['auto:anthropic']);
    expect(scope?.payload?.expandedRoutes.map((route) => route.id)).toEqual(['x:opus']);
  });

  it('绑着合并供应商下的 Fable 5.2 时排除不支持它的 Antigravity，且按 Fable 独立窗口算；仅剩单账号时退回单账号显示', () => {
    const fablePayload = payloadOf({
      sourceRoutes: [{
        id: 'auto:anthropic', name: 'Anthropic',
        sources: [
          { providerId: 'anthropic', accountId: 'acc-a' },
          { providerId: 'anthropic', accountId: 'acc-b' },
          { providerId: 'acp-plugin:antigravity:agy', sameModelsOnly: true },
        ],
      }],
      expandedRoutes: [
        {
          id: 'x:fable', name: 'Fable 5.2', parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-fable-5-2' },
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2' },
            { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-b', model: 'claude-fable-5-2' },
          ],
        },
        {
          id: 'x:opus', name: 'Opus 4.7', parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-7' },
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-opus-4-7' },
            { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-b', model: 'claude-opus-4-7' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'claude-opus-4-7-thinking' },
          ],
        },
      ],
      userRoutes: [{
        id: 'custom-fable', name: '主写代码',
        candidates: [
          { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2', mergedRouteId: 'auto:anthropic', mergedModel: 'claude-fable-5-2' },
        ],
      }],
    });

    const pools: Record<string, BalancePool> = {
      '/anthropic': {
        accounts: [
          {
            id: 'acc-a', identity: 'a@x.dev',
            usage: {
              claude: {
                fiveHour: { utilization: 10, resetsAt: seconds(NOW + 2 * HOUR) },
                sevenDay: { utilization: 20, resetsAt: seconds(NOW + 96 * HOUR) },
                scoped: [{ modelDisplayName: 'Fable', utilization: 100, resetsAt: seconds(NOW + 48 * HOUR) }],
              },
            },
          },
          {
            id: 'acc-b', identity: 'b@x.dev',
            usage: {
              claude: {
                fiveHour: { utilization: 15, resetsAt: seconds(NOW + 2 * HOUR) },
                sevenDay: { utilization: 30, resetsAt: seconds(NOW + 96 * HOUR) },
                scoped: [{ modelDisplayName: 'Fable', utilization: 80, resetsAt: seconds(NOW + 48 * HOUR) }],
              },
            },
          },
        ],
      },
    };

    const fableScope = sessionMixedBalanceScope(
      { modelGroupBinding: { selection: { id: 'x:fable' }, parentId: 'auto:anthropic' }, providerId: 'anthropic', model: 'claude-fable-5-2' },
      fablePayload,
    );
    expect(fableScope).toMatchObject({
      key: mixedBalanceKeyOfProvider('anthropic'),
      localProviderIds: ['anthropic'],
      targets: [{ deviceId: null, providerId: 'anthropic' }],
      model: { id: 'claude-fable-5-2', displayName: 'Fable 5.2' },
      title: 'Fable 5.2 · Anthropic',
    });
    const fableBalance = buildMobileMixedBalances({
      payload: fableScope!.payload,
      localProviderIds: fableScope!.localProviderIds,
      localPickedAccounts: fableScope!.localPickedAccounts,
      model: fableScope!.model,
      poolOf: (deviceId, providerId) => pools[`${deviceId ?? ''}/${providerId}`],
      routeLeftOf: (_deviceId, providerId) => (providerId === 'acp-plugin:antigravity:agy' ? 42 : null),
      isShare: (deviceId) => deviceId.startsWith('share:'),
      memberName: (_deviceId, providerId) => providerId,
      candidateName: (candidate) => `${candidate.model} · ${candidate.providerId}`,
      accountName: (index) => `账号 ${index}`,
      nowMs: NOW,
    }).get(fableScope!.key);
    expect(fableBalance?.left).toBe(10);
    expect(fableBalance?.members.map((m) => [m.name, m.left])).toEqual([['a@x.dev', 0], ['b@x.dev', 20]]);

    const opusScope = sessionMixedBalanceScope(
      { modelGroupBinding: { selection: { id: 'x:opus' }, parentId: 'auto:anthropic' }, providerId: 'anthropic', model: 'claude-opus-4-7' },
      fablePayload,
    );
    const opusBalance = buildMobileMixedBalances({
      payload: opusScope!.payload,
      localProviderIds: opusScope!.localProviderIds,
      model: opusScope!.model,
      poolOf: (deviceId, providerId) => pools[`${deviceId ?? ''}/${providerId}`],
      routeLeftOf: (_deviceId, providerId) => (providerId === 'acp-plugin:antigravity:agy' ? 42 : null),
      isShare: (deviceId) => deviceId.startsWith('share:'),
      memberName: (_deviceId, providerId) => providerId,
      candidateName: (candidate) => `${candidate.model} · ${candidate.providerId}`,
      accountName: (index) => `账号 ${index}`,
      nowMs: NOW,
    }).get(opusScope!.key);
    expect(opusBalance?.left).toBe(64);

    const customBalances = buildMobileMixedBalances({
      payload: fablePayload,
      localProviderIds: [],
      poolOf: (deviceId, providerId) => pools[`${deviceId ?? ''}/${providerId}`],
      routeLeftOf: (_deviceId, providerId) => (providerId === 'acp-plugin:antigravity:agy' ? 42 : null),
      isShare: (deviceId) => deviceId.startsWith('share:'),
      memberName: (_deviceId, providerId) => providerId,
      candidateName: (candidate) => `${candidate.model} · ${candidate.providerId}`,
      accountName: (index) => `账号 ${index}`,
      nowMs: NOW,
    });
    expect(customBalances.get(mixedBalanceKeyOfUserRoute('custom-fable'))?.left).toBe(10);

    const singleAccountPayload = payloadOf({
      sourceRoutes: [{
        id: 'auto:anthropic', name: 'Anthropic',
        sources: [
          { providerId: 'anthropic', accountId: 'acc-a' },
          { providerId: 'acp-plugin:antigravity:agy', sameModelsOnly: true },
        ],
      }],
      expandedRoutes: [{
        id: 'x:fable', name: 'Fable 5.2', parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-fable-5-2' },
        candidates: [{ agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2' }],
      }],
    });
    expect(sessionMixedBalanceScope(
      { modelGroupBinding: { selection: { id: 'x:fable' }, parentId: 'auto:anthropic' }, providerId: 'anthropic', model: 'claude-fable-5-2' },
      singleAccountPayload,
    )).toBeNull();
  });

  it('绑着自己排的路由的任务带上它引用的合并供应商；路由配置还没读到时不写', () => {
    const scope = sessionMixedBalanceScope({ modelGroupBinding: { selection: { id: 'daily' } } }, payload);
    expect(scope?.key).toBe(mixedBalanceKeyOfUserRoute('daily'));
    expect(scope?.payload?.sourceRoutes.map((route) => route.id)).toEqual(['auto:anthropic']);
    expect(scope?.targets).toEqual([
      { deviceId: null, providerId: 'anthropic' }, { deviceId: 'mac-2', providerId: 'anthropic' }, { deviceId: null, providerId: 'xai' },
    ]);
    expect(sessionMixedBalanceScope({ modelGroupBinding: { selection: { id: 'daily' } } }, null)).toBeNull();
    expect(sessionMixedBalanceScope({ modelGroupBinding: { selection: { id: 'gone' } } }, payload)).toBeNull();
  });

  it('没绑路由的任务只看它自己的供应商并带上当前模型；Agent 在另一台电脑上或是插件引擎的不写', () => {
    expect(sessionMixedBalanceScope({ providerId: 'anthropic' }, payload)).toEqual({
      key: mixedBalanceKeyOfProvider('anthropic'), payload: null, localProviderIds: ['anthropic'], targets: [{ deviceId: null, providerId: 'anthropic' }],
    });
    expect(sessionMixedBalanceScope({ providerId: 'anthropic', model: 'claude-fable-5-2' }, payload)).toEqual({
      key: mixedBalanceKeyOfProvider('anthropic'),
      payload: null,
      localProviderIds: ['anthropic'],
      targets: [{ deviceId: null, providerId: 'anthropic' }],
      model: { id: 'claude-fable-5-2' },
    });
    expect(sessionMixedBalanceScope({ providerId: 'anthropic', agentDeviceId: 'mac-2' }, payload)).toBeNull();
    expect(sessionMixedBalanceScope({ providerId: 'acp-plugin:x', agentKind: 'acp' }, payload)).toBeNull();
  });

  it('按实测容量加权计算混合余额，并输出双层周期余量与错峰恢复波次', () => {
    const bigCapacity = [{
      poolKey: 'weekly',
      windowMinutes: 10_080,
      status: 'ready' as const,
      fullUsd: 1200,
      fullTokens: 2_400_000_000,
      remainingUsd: 960,
      remainingTokens: 1_920_000_000,
      remainingPercent: 80,
      currentWindowUsd: 100,
      currentWindowTokens: 200_000_000,
      cacheReadRatio: 0.9,
      sampleCount: 3,
      observedDeltaPercent: 18,
      requiredDeltaPercent: 10,
      updatedAtMs: NOW,
    }];
    const smallCapacity = [{
      ...bigCapacity[0]!,
      fullUsd: 300,
      fullTokens: 600_000_000,
      remainingUsd: 30,
      remainingTokens: 60_000_000,
      remainingPercent: 10,
    }];
    const balances = build(
      payloadOf({
        sourceRoutes: [{
          id: 'auto:anthropic',
          name: 'Anthropic',
          sources: [{ providerId: 'anthropic' }],
        }],
      }),
      {
        '/anthropic': {
          accounts: [
            {
              id: 'big',
              identity: 'big@x.dev',
              plan: 'Max 20x',
              capacity: bigCapacity,
              usage: claude(80, 20, 72),
            },
            {
              id: 'small',
              identity: 'small@x.dev',
              plan: 'Pro',
              capacity: smallCapacity,
              usage: claude(0, 90, 24),
            },
          ],
        },
      },
    );
    const mixed = balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    expect(mixed).toBeDefined();
    expect(mixed!.left).toBe(66);
    expect(mixed!.pool?.shortThrottled).toBe(false);
    expect(mixed!.pool?.cycleRemainingPercent).toBe(66);
    expect(mixed!.pool?.lockedByShortPercent).toBe(0);
    expect(mixed!.pool?.hasWeightedCapacity).toBe(true);
    expect(mixed!.pool?.recovery.cadence.staggeredWavesPerCycle).toBe(2);

    const allBlocked = build(
      payloadOf({
        sourceRoutes: [{
          id: 'auto:anthropic',
          name: 'Anthropic',
          sources: [{ providerId: 'anthropic' }],
        }],
      }),
      {
        '/anthropic': {
          accounts: [
            { id: 'big', identity: 'big@x.dev', plan: 'Max 20x', capacity: bigCapacity, usage: claude(100, 20, 72) },
            { id: 'small', identity: 'small@x.dev', plan: 'Pro', capacity: smallCapacity, usage: claude(100, 90, 24) },
          ],
        },
      },
    ).get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    expect(allBlocked!.left).toBe(0);
    expect(allBlocked!.pool?.shortThrottled).toBe(true);
    expect(allBlocked!.pool?.cycleRemainingPercent).toBe(66);
    expect(allBlocked!.pool?.lockedByShortPercent).toBe(66);
    expect(allBlocked!.pool?.recovery.nextWave).toMatchObject({
      kind: 'unlock',
      deltaPercent: 66,
      projectedPercent: 66,
    });
  });

  it('Google Gemini 智能供应商只统计 Gemini 配额并优先探测 Gemini 模型，不被 Claude/GPT 耗尽拖成 0%', () => {
    const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const parent = { id: 'auto:antigravity', name: 'Google Gemini' };
    const geminiReset = NOW + 5 * 24 * HOUR;
    const claudeReset = NOW + 2 * 24 * HOUR;
    const payload = payloadOf({
      sourceRoutes: [
        {
          ...parent,
          sources: [{ providerId }, { providerId, agentDeviceId: 'mini' }],
        },
      ],
      expandedRoutes: [
        {
          id: 'x:claude',
          name: 'Claude Opus 4.6',
          parent,
          candidates: [
            { agentKind: 'acp', providerId, model: 'claude-opus-4-6-thinking' },
            { agentKind: 'acp', providerId, agentDeviceId: 'mini', model: 'claude-opus-4-6-thinking' },
          ],
        },
        {
          id: 'x:gemini',
          name: 'Gemini 4 Neon',
          parent,
          candidates: [
            { agentKind: 'acp', providerId, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId, agentDeviceId: 'mini', model: 'gemini-4-neon' },
          ],
        },
      ],
    });
    expect(routeQuotaProbes(payload, () => false)).toEqual(['x:gemini']);
    const scopedPayload = { ...payload, expandedRoutes: payload.expandedRoutes.filter((child) => child.id === 'x:claude') };
    expect(routeQuotaProbes(scopedPayload, () => false, 'x:claude')).toEqual(['x:claude']);
    expect(routeQuotaProbes({
      ...payload,
      userRoutes: [{ id: 'daily', name: 'Daily', candidates: [{
        agentKind: 'acp', providerId, model: 'claude-opus-4-6-thinking', mergedRouteId: parent.id,
      }] }],
    }, () => false)).toEqual(['x:claude', 'x:gemini']);
    const agyAccount = (id: string, geminiLeft: number, claudeLeft: number) => ({
      id,
      identity: `${id}@huang.co`,
      accountKey: `plugin:agy:${id}`,
      usage: {
        plugin: {
          windows: [
            { label: 'Gemini models · 5h', remainingPercent: 100, resetsAt: NOW + 4 * HOUR, windowMinutes: 300, models: ['gemini-4-neon'] },
            { label: 'Gemini models · weekly', remainingPercent: geminiLeft, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
            { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: NOW + 3 * HOUR, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
            { label: 'Claude and GPT models · weekly', remainingPercent: claudeLeft, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
          ],
        },
      },
    });
    const balances = build(
      payload,
      {
        [`/${providerId}`]: { accounts: [agyAccount('sub1', 80, 0), agyAccount('sub2', 60, 0)] },
        [`mini/${providerId}`]: { accounts: [agyAccount('cherry', 100, 0)] },
      },
      {},
      [providerId],
    );
    const merged = balances.get(mixedBalanceKeyOfSourceRoute('auto:antigravity'));
    expect(merged).toMatchObject({
      left: 80,
      members: [
        { left: 70 },
        { left: 100 },
      ],
    });
    expect((merged?.pool?.recovery.waves ?? []).map((wave) => wave.atMs)).not.toContain(claudeReset);
    expect(balances.get(mixedBalanceKeyOfProvider(providerId))?.left).toBe(70);
    const claudeOnly = (id: string) => {
      const account = agyAccount(id, 80, 0);
      return { ...account, usage: { plugin: { windows: account.usage.plugin.windows.filter((window) => window.models.includes('claude-opus-4-6-thinking')) } } };
    };
    const missing = build(payload, {
      ['/' + providerId]: { accounts: [claudeOnly('sub1'), claudeOnly('sub2')] },
    }, { [routeQuotaReadingKey(null, providerId)]: 0 }, [providerId]);
    expect(missing.has(mixedBalanceKeyOfProvider(providerId))).toBe(false);
    expect(missing.has(mixedBalanceKeyOfSourceRoute(parent.id))).toBe(false);
  });
});
