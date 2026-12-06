/**
 * 测试价值
 * - 生产入口与可观察结果：buildMobileMixedBalances / routeQuotaProbes / parseRouteQuotaReadings——手机选择器的来源页、分组标题
 *   和任务菜单写的「剩余 N%」、成员列表与「尽情用」提示都直接取这份结果。
 * - Bug／规则依据：docs/product-rules/model-groups.md §3.5「别处的余额也写混合的」(2026-11-30 用户裁决，2026-12-01 要求手机同样支持)：
 *   账号取没过期的窗口里最紧的那个，成员取平均；关掉的来源、暂停的账号不算；读不到账号的成员用选路时读到的那一份；
 *   只为「快重置、还用不完」(尽情用)提示，别人分享来的不算。
 * - 现有覆盖缺口：此前手机只取合并供应商里领头成员的周余量，没有这套计算；Desktop 的同名规则在 renderer 里，测不到手机的取数。
 * - 最小失败输入：见各用例——两个成员一高一低、一个账号在路由里被关掉、一个分享来的成员、一个引用合并供应商的来源。
 * - tier：unit(纯计算，无 I/O)。
 */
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
import type { HostModelGroupsPayload } from '@/session/sourceRouteProviders';

const NOW = Date.UTC(2026, 11, 1, 12);
const HOUR = 3_600_000;
const seconds = (ms: number) => Math.round(ms / 1000);
/** Claude 账号：5 小时与周限各用了多少；周限多久后重置。 */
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
) {
  const input: MixedBalanceInput = {
    payload,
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
    expect(balances.get(mixedBalanceKeyOfSourceRoute('all'))?.left).toBe(9);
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
        // 5 小时剩 20%、周限剩 90%：这个账号写 20%。
        { id: 'a', identity: 'a@x.dev', usage: claude(80, 10) },
        { id: 'b', identity: 'b@x.dev', usage: claude(0, 0) },
        { id: 'c', identity: 'c@x.dev', paused: true, usage: claude(0, 0) },
      ] },
      '/team': { accounts: [{ id: 'default', usage: claude(10, 40) }] },
      '/old': { accounts: [{ id: 'default', usage: claude(0, 0) }] },
    });
    const balance = balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    // 2026-12-06 规则：平时 5h > 0% 时直接显示周期余量（a 周限 90% + team 周限 60% = 75%），
    // 单账号成员格 anthropic 同样显示周限 90%（只有 5h=0% 限流才降到 0%），old 关掉不算。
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
      // 分享来的即使给了账号池也不看：账号不是用户自己的。
      [`${SHARE}/anthropic`]: { accounts: [{ id: 'default', usage: soon }] },
    }, { [routeQuotaReadingKey(SHARE, 'anthropic')]: 30 });
    const balance = balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    // 本机 60%、分享 30%，连不上的那台电脑没有数、不算进平均。
    expect(balance?.left).toBe(45);
    expect(balance?.members.find((member) => member.name === 'anthropic@mac-2')?.left).toBeNull();
    expect(balance?.expiring).toEqual([expect.objectContaining({ name: 'me@x.dev', remaining: 60, level: 'crit' })]);
  });

  // 2026-11-30 起并进合并路由的成员也照常单独列出：它那一项写的数与路由里它那一格同一个算法，所以同样算。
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
    // 2026-12-05 统一按底层去重账号加权汇总：anthropic 80%、team 40%、OpenAI 20% → (80+40+20)/3 = 47%，关掉的 xAI 不算。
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

    // 1) 两个 Anthropic 账号支持 Fable 5.2：排除 Antigravity(42%)，只展开两个 Anthropic 账号按 Fable 算(0% 与 20% → 10%)。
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

    // 2) Opus 4.7：2026-12-05 统一按底层去重账号加权汇总：2 个 Anthropic 账号 (80%, 70%) + Antigravity (42%) → (80+70+42)/3 = 64%。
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

    // 3) 自定义路由引用合并供应商的 Fable 5.2：同样只算支持 Fable 的两个 Anthropic 账号(10%)，不混入 Antigravity。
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

    // 4) 仅 1 个账号支持 Fable 5.2 时返回 null，退回单账号显示。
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
              // 5h 剩 20%（2h 后解锁），周限剩 80%（72h 后重置）
              usage: claude(80, 20, 72),
            },
            {
              id: 'small',
              identity: 'small@x.dev',
              plan: 'Pro',
              capacity: smallCapacity,
              // 5h 剩 100%，周限剩 10%（24h 后重置）
              usage: claude(0, 90, 24),
            },
          ],
        },
      },
    );
    const mixed = balances.get(mixedBalanceKeyOfSourceRoute('auto:anthropic'));
    expect(mixed).toBeDefined();
    // 权重 1200:300 = 80%:20%。small 仍可运行，所以整池不进入 5h 限流态，显示加权周余量 = 0.8*80 + 0.2*10 = 66%。
    expect(mixed!.left).toBe(66);
    expect(mixed!.pool?.shortThrottled).toBe(false);
    expect(mixed!.pool?.cycleRemainingPercent).toBe(66);
    expect(mixed!.pool?.lockedByShortPercent).toBe(0);
    expect(mixed!.pool?.hasWeightedCapacity).toBe(true);
    expect(mixed!.pool?.recovery.cadence.staggeredWavesPerCycle).toBe(2);

    // 当两个账号全部撞 5h 限流（均为 0%）时，整池切入 5h 限流双层态：立即可用 0%，周期余量 66%，下一波为 5h 解锁。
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
});
