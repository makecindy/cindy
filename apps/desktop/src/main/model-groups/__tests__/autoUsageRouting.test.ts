/**
 * 测试价值
 * - 生产入口与可观察结果：createAutoUsageProfileStore / buildAutoUsageProfile / pickModelGroupCandidate /
 *   createModelGroupResolver / modelGroupWhyText / modelGroupsConfigForRemote / modelGroupResolveResultForRemote。
 * - 规则依据：智能路由「自动（expiring）」融合本机近 14 天用量画像、余量分析、实时并发与按量付费兜底；
 *   严格本机内存封闭不跨设备下发；「试一下」与任务说明准确归因，避免备用项「才重置」语义矛盾。
 * - 现有覆盖缺口：pick.test.ts 只覆盖纯配额 urgency 排序，未覆盖无配额共享/远端源不被淘汰、本机用量偏好、
 *   按量付费兜底、实时并发分流、SWR/0ms 同步读画像、切账号隔离以及 standbyQuotaNeutral 修复。
 * - 最小失败输入：个人号剩 34% 还有 3.7 天重置 + 共享号读不到配额（平时高频使用）+ 按量 API Key；
 *   旧逻辑会淘汰共享号死用个人号，且备用项会错误提示早于胜出项的日期「才重置」。
 * - tier：unit，纯函数与注入依赖。
 */
import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  expandMergedSources,
  modelGroupCandidateKey,
  modelGroupResolveResultForRemote,
  modelGroupResolveResultFromRemote,
  modelGroupsConfigForRemote,
  normalizeModelGroupsConfig,
  type ModelGroupRoute,
  type ModelGroupTraceQuota,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { modelGroupWhyText } from '../../../shared/modelGroupRouteNoteText.js';
import { defaultModelGroupSourceTier, isPayAsYouGoProvider } from '../../../shared/providerQuotaSource.js';
import {
  buildAutoUsageProfile,
  createAutoUsageProfileStore,
  effectiveRemainingTimeFactor,
  type AutoUsageSample,
} from '../autoUsageProfile.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver } from '../resolver.js';
import { createModelGroupRuntime } from '../runtimeCore.js';

const NOW = Date.UTC(2026, 10, 28, 3, 40); // Sat Nov 28 2026 11:40 CST
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const week = (usedPercent: number, resetInHours: number): ModelGroupTraceQuota => ({
  usedPercent,
  resetAtMs: NOW + resetInHours * HOUR,
  windowMs: WEEK,
});

const autoRoute = (candidates: ModelGroupRoute['candidates']): ModelGroupRoute => ({
  id: 'src:auto:openai:gpt-6.2-astra',
  name: 'GPT-6.2-Astra',
  strategy: 'expiring',
  candidates,
});

const fact = (
  windows: ModelGroupTraceQuota[] | null,
  extra: Partial<ModelGroupCandidateFacts> = {},
): ModelGroupCandidateFacts => ({
  available: true,
  modelName: 'GPT-6.2-Astra',
  sourceName: 'OpenAI',
  windows,
  ...extra,
});

describe('autoUsageProfile', () => {
  it('aggregates 14-day recency-decayed usage with canonical model ids and strips raw counts from priorities', () => {
    const samples: AutoUsageSample[] = [
      { providerId: 'openai', model: 'byok-codex/gpt-6.2-astra', atMs: NOW - DAY, tokens: 120_000 },
      { providerId: 'openai', model: 'gpt-6.2-astra', atMs: NOW - 2 * DAY, tokens: 80_000 },
      { providerId: 'openai', model: 'gpt-5-mini', atMs: NOW - 10 * DAY, tokens: 5_000 },
      // 超过 14 天的样本忽略
      { providerId: 'openai', model: 'ancient-model', atMs: NOW - 20 * DAY, tokens: 999_999 },
    ];
    const profile = buildAutoUsageProfile(samples, NOW);
    expect(profile.modelPriorities['gpt-6.2-astra']).toBe(1);
    expect(profile.modelPriorities['gpt-5-mini']).toBeGreaterThan(0);
    expect(profile.modelPriorities['gpt-5-mini']).toBeLessThan(profile.modelPriorities['gpt-6.2-astra']);
    expect(profile.modelPriorities['ancient-model']).toBeUndefined();
    expect(profile.activeDays).toBe(3);
  });

  // Unit: the local configuration read starts before background warmup;
  // it must receive the ranking when the first history read completes.
  it('returns local model priorities from the first cold profile read', async () => {
    let loadSamples!: (samples: AutoUsageSample[]) => void;
    const usage = createAutoUsageProfileStore({
      scope: () => 'owner', now: () => NOW,
      readSamples: () => new Promise((resolve) => { loadSamples = resolve; }),
    });
    const runtime = createModelGroupRuntime({
      scope: () => 'owner',
      localViews: async () => [],
      localAgents: () => [],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      usageProfile: (options) => options?.dryRun ? usage.readForPreview() : usage.peek(),
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
    });
    const first = runtime.autoModelPriorities();
    await Promise.resolve();
    loadSamples([{ providerId: 'openai', model: 'gpt-6', atMs: NOW - HOUR, tokens: 50_000 }]);
    await expect(first).resolves.toEqual({ 'gpt-6': 1 });
  });

  it('shortens effective remaining time when user is active on weekdays but not weekends', () => {
    // 连续 8 个工作日活跃，周末 0 活跃
    const samples: AutoUsageSample[] = [2, 3, 4, 5, 6, 9, 10, 11].map((daysAgo) => ({
      providerId: 'openai',
      model: 'gpt-6.2-astra',
      atMs: Date.UTC(2026, 10, 28, 6) - daysAgo * DAY,
      tokens: 50_000,
    }));
    const profile = buildAutoUsageProfile(samples, NOW);
    // 周六上午到周一凌晨(40h 几乎全是周末)：有效剩余时间系数应 < 1
    const factor = effectiveRemainingTimeFactor(profile, NOW, NOW + 40 * HOUR);
    expect(factor).toBeLessThan(0.9);
  });

  it('keeps peek() strictly 0ms synchronous and clears cached profile on owner scope switch', async () => {
    let scope = 'owner-a';
    let resolveRead!: (rows: AutoUsageSample[]) => void;
    const readSamples = vi.fn(() => new Promise<AutoUsageSample[]>((resolve) => { resolveRead = resolve; }));
    const store = createAutoUsageProfileStore({ scope: () => scope, readSamples, now: () => NOW });

    // 冷启动 peek() 立即同步返回 null，并在微任务里后台触发加载（不阻塞当前帧）
    expect(store.peek()).toBeNull();
    await Promise.resolve();
    expect(readSamples).toHaveBeenCalledTimes(1);

    resolveRead([{ providerId: 'openai', model: 'gpt-6.2-astra', atMs: NOW - HOUR, tokens: 50_000 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.peek()?.modelPriorities['gpt-6.2-astra']).toBe(1);
    store.recordPick({ providerId: 'openai', model: 'gpt-6.2-sol' });
    expect(store.peek()?.modelPriorities['gpt-6.2-sol']).toBeGreaterThan(0);

    // 切账号后立刻隔离清空，绝不串用上一个账号的用量画像
    scope = 'owner-b';
    expect(store.peek()).toBeNull();
  });
});

describe('pickModelGroupCandidate · smart Auto (expiring)', () => {
  const candidates: ModelGroupRoute['candidates'] = [
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra' },
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', agentDeviceId: 'share:team1' },
    { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra' },
  ];

  it('routes to unknown-quota shared source when personal subscription is tight and keeps PAYG in reserve', () => {
    // 个人号只剩 25% 但还有 5 天才重置(u=0.35)；共享号看不到额度；API Key 按量付费
    const picked = pickModelGroupCandidate(
      autoRoute(candidates),
      [fact([week(75, 5 * 24)]), fact(null), fact(null, { payAsYouGo: true })],
      { now: NOW },
    );
    expect(picked.index).toBe(1);
    expect(picked.trace[1]).toMatchObject({ state: 'picked', why: 'autoBalance' });
    expect(picked.trace[2]).toMatchObject({ state: 'standby', why: 'paygReserve' });
  });

  it('picks habitual source with why=usageHabit even when an untouched personal account has 95% left with 5 days to go', () => {
    const profile = buildAutoUsageProfile([
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - HOUR, tokens: 80_000 },
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - DAY, tokens: 90_000 },
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - 2 * DAY, tokens: 70_000 },
    ], NOW);
    // 个人号刚重置不久(95% 剩 5 天，u=1.33 < 2.0)；平时一直用共享号
    const picked = pickModelGroupCandidate(
      autoRoute(candidates),
      [fact([week(5, 5 * 24)]), fact(null), fact(null, { payAsYouGo: true })],
      { now: NOW, usageProfile: profile },
    );
    expect(picked.index).toBe(1);
    expect(picked.trace[1]).toMatchObject({ state: 'picked', why: 'usageHabit' });
  });

  it('still rescues genuinely expiring personal quota (>= 2x pace) before it goes to waste', () => {
    const profile = buildAutoUsageProfile([
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - HOUR, tokens: 120_000 },
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - DAY, tokens: 120_000 },
    ], NOW);
    // 个人号还剩 60% 但 20 小时后就重置(u=5.04 >= 2.0) -> 优先消耗快作废的额度
    const picked = pickModelGroupCandidate(
      autoRoute(candidates),
      [fact([week(40, 20)]), fact(null), fact(null, { payAsYouGo: true })],
      { now: NOW, usageProfile: profile },
    );
    expect(picked.index).toBe(0);
    expect(picked.trace[0]).toMatchObject({ state: 'picked', why: 'expiring' });
  });

  it('spreads concurrent tasks to an idle source (why=lessBusy) when the top source is already running', () => {
    const picked = pickModelGroupCandidate(
      autoRoute(candidates.slice(0, 2)),
      [fact([week(15, 6 * 24)], { running: 2 }), fact(null, { running: 0 })],
      { now: NOW },
    );
    expect(picked.index).toBe(1);
    expect(picked.trace[1]).toMatchObject({ state: 'picked', why: 'lessBusy' });
  });

  it('falls back to pay-as-you-go API key with why=paygFallback only when all subscriptions/shares are unavailable or limited', () => {
    const picked = pickModelGroupCandidate(
      autoRoute(candidates),
      [fact([week(100, 12)]), fact(null, { available: false }), fact(null, { payAsYouGo: true })],
      { now: NOW },
    );
    expect(picked.index).toBe(2);
    expect(picked.trace[2]).toMatchObject({ state: 'picked', why: 'paygFallback' });
  });

  // 最小回归：三条同分来源，旧行为只在前两条之间轮转。
  it.each([{ windows: null }, { windows: [week(40, 20)] }])('soft-rotates through every matching source with quota $windows', ({ windows }) => {
    const three = [...candidates.slice(0, 2), { ...candidates[0], providerId: 'another-subscription' }];
    const route = autoRoute(three);
    const facts = three.map(() => fact(windows));
    let lastPickedKey: string | undefined;
    const order = [0, 1, 2, 0].map(() => {
      const picked = pickModelGroupCandidate(route, facts, { now: NOW, lastPickedKey });
      lastPickedKey = modelGroupCandidateKey(three[picked.index!]);
      return picked.index;
    });
    expect(order).toEqual([0, 1, 2, 0]);
  });
});

describe('modelGroupWhyText & remote privacy/protocol compatibility', () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join('|')}` : key;

  it('never says standbyQuota ("resets later") when standby resets earlier than picked or picked won via usageHabit', () => {
    const earlier = week(66, 88); // 34% left, Dec 2
    const later = week(90, 118); // 10% left, Dec 3
    // 1. 胜出项重置更晚 -> 备用项不能说 standbyQuota("才重置")，应走 standbyQuotaNeutral
    expect(modelGroupWhyText({ why: 'standby', quota: earlier }, t, 'en', { why: 'expiring', quota: later }))
      .toContain('modelGroups.why.standbyQuotaNeutral');
    // 2. 胜出项按 usageHabit 胜出 -> 备用项走 standbyQuotaNeutral
    expect(modelGroupWhyText({ why: 'standby', quota: later }, t, 'en', { why: 'usageHabit', quota: null }))
      .toContain('modelGroups.why.standbyQuotaNeutral');
    // 3. 只有胜出项按 expiring 胜出且备用项确实更晚重置时，才说 standbyQuota("才重置")
    expect(modelGroupWhyText({ why: 'standby', quota: later }, t, 'en', { why: 'expiring', quota: earlier }))
      .toContain('modelGroups.why.standbyQuota');
    // 4. 新原因文案
    expect(modelGroupWhyText({ why: 'usageHabit', quota: earlier }, t, 'en')).toBe('modelGroups.why.usageHabitQuota:34');
    expect(modelGroupWhyText({ why: 'usageHabit', quota: null }, t, 'en')).toBe('modelGroups.why.usageHabit');
    expect(modelGroupWhyText({ why: 'paygReserve', quota: null }, t, 'en')).toBe('modelGroups.why.paygReserve');
  });

  it('strips autoModelPriorities from persisted config and remote device-link payloads, and round-trips new why codes safely', () => {
    const localConfig: ModelGroupsConfig = {
      routes: [],
      autoModelPriorities: { 'gpt-6.2-astra': 1 },
    };
    expect(normalizeModelGroupsConfig(localConfig).autoModelPriorities).toBeUndefined();
    expect((modelGroupsConfigForRemote(localConfig, { includeSourceRoutes: true }) as unknown as Record<string, unknown>).autoModelPriorities).toBeUndefined();

    const remoteOut = modelGroupResolveResultForRemote({
      outcome: 'routed',
      groupName: 'OpenAI',
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra' },
      modelName: 'GPT-6.2-Astra',
      sourceName: 'OpenAI',
      why: 'usageHabit',
      quota: null,
      trace: [{
        agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra',
        modelName: 'GPT-6.2-Astra', sourceName: 'OpenAI', state: 'picked', why: 'usageHabit', quota: null,
      }],
    });
    expect(remoteOut.outcome === 'routed' && remoteOut.why).toBe('expiring');
    const restored = modelGroupResolveResultFromRemote(remoteOut);
    expect(restored.outcome === 'routed' && restored.why).toBe('usageHabit');
  });

  it('resolver classifies api access as payAsYouGo and uses the local usage profile to choose a subscription', async () => {
    const view = (id: string, kind: 'subscription' | 'api') => ({
      id,
      name: id,
      source: 'user',
      connected: true,
      access: kind === 'subscription' ? { kind: 'subscription', product: 'Plus' } : { kind: 'api' },
      agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6', mode: 'chat' }] },
    }) as unknown as ProviderView;
    const profile = buildAutoUsageProfile([
      { providerId: 'sub-b', model: 'gpt-6', atMs: NOW - HOUR, tokens: 90_000 },
      { providerId: 'sub-b', model: 'gpt-6', atMs: NOW - DAY, tokens: 90_000 },
      { providerId: 'sub-b', model: 'gpt-6', atMs: NOW - 2 * DAY, tokens: 90_000 },
    ], NOW);
    const onCommitPick = vi.fn();
    const resolver = createModelGroupResolver({
      config: () => ({
        routes: [{
          id: 'r-auto',
          name: 'GPT-6',
          strategy: 'expiring',
          candidates: [
            { agentKind: 'codex', providerId: 'sub-a', model: 'gpt-6' },
            { agentKind: 'codex', providerId: 'sub-b', model: 'gpt-6' },
            { agentKind: 'codex', providerId: 'api-key', model: 'gpt-6' },
          ],
        }],
      }),
      views: async () => [view('sub-a', 'subscription'), view('sub-b', 'subscription'), view('api-key', 'api')],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([['sub-a', [week(20, 5 * 24)]], ['sub-b', [week(25, 5 * 24)]]]),
      usageProfile: () => profile,
      onCommitPick,
      scope: () => 'owner',
      now: () => NOW,
    });
    const res = await resolver.resolve({ selection: { type: 'route', id: 'r-auto' } });
    expect(res).toMatchObject({ outcome: 'routed', route: { providerId: 'sub-b' }, why: 'usageHabit' });
    expect(res.trace[2]).toMatchObject({ state: 'standby', why: 'paygReserve' });
    expect(resolver.commit(res.decisionId!)).toBe(true);
    expect(onCommitPick).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'sub-b', model: 'gpt-6' }));
  });

  // 回归(2026-12-03 用户反馈与裁决)：企业 BYOK(source=organization, access.kind=managed)读不到余额，
  // 此前因漏判进入主力池并以 0.85 底分反超剩 73% 的健康 OpenAI 订阅；现在默认分为「主力(订阅) → 备用(BYOK/分享) → 兜底(个人 API Key)」，
  // 同时允许用户在路由配置里逐个来源覆盖 tier(例如把公司 BYOK 提为主力、把个人订阅降为备用或兜底)。
  it('ranks organization BYOK in secondary tier by default and honors per-source user tier overrides', async () => {
    const subView = {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      connected: true,
      access: { kind: 'subscription', product: 'ChatGPT' },
      agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', mode: 'chat' }] },
    } as unknown as ProviderView;
    const byokView = {
      id: 'byok-openai-codex',
      name: 'OpenAI-Codex',
      source: 'organization',
      connected: true,
      auth: { method: 'managed' },
      access: { kind: 'managed' },
      agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'byok-openai-codex/gpt-6.2-astra', name: 'GPT-6.2 Astra', mode: 'chat' }] },
    } as unknown as ProviderView;
    const apiView = {
      id: 'openai-api',
      name: 'OpenAI API',
      source: 'user',
      connected: true,
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', mode: 'chat' }] },
    } as unknown as ProviderView;

    // 即使 BYOK 近期有高频用量记录，且订阅刚过周期初(剩 73%、还剩 6.15 天 → u=0.831 < 0.85)，
    // 默认档位下健康订阅(主力)仍严格优先于企业 BYOK(备用)与个人 API Key(兜底)。
    const byokHeavyProfile = buildAutoUsageProfile([
      { providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - HOUR, tokens: 120_000 },
      { providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - DAY, tokens: 120_000 },
      { providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - 2 * DAY, tokens: 120_000 },
    ], NOW);

    let route: ModelGroupRoute = {
      id: 'r-tiers',
      name: 'GPT-6.2-Astra',
      strategy: 'expiring',
      candidates: [
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra' },
        { agentKind: 'codex', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra' },
        { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra' },
      ],
    };
    let subWindows: ModelGroupTraceQuota[] = [week(27, Math.round(6.15 * 24))];
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => [subView, byokView, apiView],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([['openai', subWindows]]),
      usageProfile: () => byokHeavyProfile,
      scope: () => 'owner',
      now: () => NOW,
    });

    // 1) 默认三档：主力订阅胜出，BYOK 标 secondaryReserve，API Key 标 paygReserve
    const defaultPick = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(defaultPick).toMatchObject({ outcome: 'routed', route: { providerId: 'openai' } });
    expect(defaultPick.trace.map((entry) => [entry.providerId, entry.state, entry.why])).toEqual([
      ['openai', 'picked', 'expiring'],
      ['byok-openai-codex', 'standby', 'secondaryReserve'],
      ['openai-api', 'standby', 'paygReserve'],
    ]);

    // 2) 主力订阅 5h 快满时：优先用备用档的 BYOK，不直接烧兜底档的个人 API Key
    subWindows = [week(27, Math.round(6.15 * 24)), { usedPercent: 92, resetAtMs: NOW + 4 * HOUR, windowMs: 5 * HOUR }];
    const tightFallback = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(tightFallback).toMatchObject({ outcome: 'routed', route: { providerId: 'byok-openai-codex' }, why: 'secondaryFallback' });
    expect(tightFallback.trace.map((entry) => [entry.providerId, entry.state, entry.why])).toEqual([
      ['openai', 'skipped', 'tight'],
      ['byok-openai-codex', 'picked', 'secondaryFallback'],
      ['openai-api', 'standby', 'paygReserve'],
    ]);

    // 3) 用户把公司 BYOK 调为「主力」、个人订阅调为「兜底」：反转生效，且订阅标 tierReserve(非 paygReserve)
    subWindows = [week(27, Math.round(6.15 * 24))];
    route = {
      ...route,
      candidates: [
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', tier: 'fallback' },
        { agentKind: 'codex', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', tier: 'primary' },
        { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra' },
      ],
    };
    const inverted = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(inverted).toMatchObject({ outcome: 'routed', route: { providerId: 'byok-openai-codex' } });
    expect(inverted.trace[0]).toMatchObject({ providerId: 'openai', state: 'standby', why: 'tierReserve' });
    expect(inverted.trace[2]).toMatchObject({ providerId: 'openai-api', state: 'standby', why: 'paygReserve' });

    // 4) 前序(主力/备用)均不可用、仅剩兜底档可用时：用户放进兜底档的个人订阅胜出，why 为 tierFallback(非 paygFallback)，
    //    且远程兼容映射可安全往返；当主力断开(available:false)但启用时，备用胜出也标 secondaryFallback。
    const unavailableByok = { ...byokView, connected: false } as unknown as ProviderView;
    const unavailableSub = { ...subView, connected: false } as unknown as ProviderView;
    let resolverViews: ProviderView[] = [subView, unavailableByok, apiView];
    const fallbackResolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => resolverViews,
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([['openai', subWindows]]),
      usageProfile: () => byokHeavyProfile,
      scope: () => 'owner',
      now: () => NOW,
    });
    // route 当前为 [openai(fallback), byok(primary, 断开), openai-api(fallback)]：usable=2，但 enabled 含 primary → tierFallback！
    const tierFallbackPick = await fallbackResolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(tierFallbackPick).toMatchObject({ outcome: 'routed', route: { providerId: 'openai' }, why: 'tierFallback' });
    const remoteTierFallback = modelGroupResolveResultForRemote(tierFallbackPick);
    expect(remoteTierFallback.outcome === 'routed' && remoteTierFallback.why).toBe('order');
    expect(modelGroupResolveResultFromRemote(remoteTierFallback)).toMatchObject({ outcome: 'routed', why: 'tierFallback' });

    // 主力订阅断开(available:false)、备用 BYOK 与兜底 API Key 均可用 → BYOK 标 secondaryFallback（而非 order）
    resolverViews = [unavailableSub, byokView, apiView];
    route = {
      ...route,
      candidates: [
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra' },
        { agentKind: 'codex', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra' },
        { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra' },
      ],
    };
    const disconnectedPrimaryPick = await fallbackResolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(disconnectedPrimaryPick).toMatchObject({ outcome: 'routed', route: { providerId: 'byok-openai-codex' }, why: 'secondaryFallback' });

    const remoteSecondary = modelGroupResolveResultForRemote(tightFallback);
    expect(remoteSecondary.outcome === 'routed' && remoteSecondary.why).toBe('order');
    expect(modelGroupResolveResultFromRemote(remoteSecondary)).toMatchObject({ outcome: 'routed', why: 'secondaryFallback' });
  });

  // 回归(独立审查 P1 #1 / P2 #4)：本地 Zhipu/Z.AI 编码套餐、Kimi/OpenCode Go、本地 Ollama(auth=none)均属默认主力，
  // 即使被用户手动移到兜底档也标 tierReserve(而非 paygReserve)；只有真正的个人按量 API Key / 账号池按量 Key / Cindy AI 默认兜底。
  it.each([
    ['Kimi Coding', 'https://api.kimi.com/coding/v1', 'kimi'],
    ['Command Code', 'https://api.commandcode.ai/provider/v1', 'command-code'],
    ['OpenCode Go', 'https://opencode.ai/zen/go/v1', 'opencode-go'],
    ['GLM Coding Plan', 'https://open.bigmodel.cn/api/coding/paas/v4', 'zhipu'],
    ['Step Plan', 'https://api.stepfun.com/step_plan/v1', 'stepfun-plan'],
    ['Bailian', 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', null],
    ['MiMo', 'https://token-plan-cn.xiaomimimo.com/anthropic', null],
    ['Volcengine', 'https://ark.cn-beijing.volces.com/api/plan', null],
    ['Tencent', 'https://api.lkeap.cloud.tencent.com/coding/anthropic', null],
  ] as const)('uses the candidate engine rather than the provider-wide %s tier when routing', async (name, upstream, plan) => {
    const model = { id: 'test-model', name: 'Test Model', mode: 'chat' };
    const mixed = {
      id: 'mixed', name, source: 'user', connected: true,
      auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['claude-code', 'pi'],
      models: { 'claude-code': [model], pi: [model] },
      routing: { 'claude-code': { upstream }, pi: { upstream: 'https://payg.example/v1' } },
    } as unknown as ProviderView;
    const byok = { ...mixed, id: 'byok-backup', source: 'organization', access: { kind: 'managed' } } as ProviderView;
    const candidate = { agentKind: 'pi', providerId: mixed.id, model: model.id } as const;
    let route = autoRoute([candidate, { ...candidate, providerId: byok.id }]);
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => [mixed, byok],
      agents: () => ['claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => plan
        ? new Map([['mixed', [{ plan, agent: 'claude-code', usedPercent: 52, windowMs: 7 * 86400000, resetAtMs: null }]]])
        : new Map(),
      scope: () => 'owner',
      now: () => NOW,
    });
    const resolve = () => resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });

    expect(defaultModelGroupSourceTier({ providerId: mixed.id, provider: mixed })).toBe('primary');
    expect(isPayAsYouGoProvider(mixed, 'claude-code')).toBe(false);
    expect(isPayAsYouGoProvider(mixed, 'pi')).toBe(true);
    const metered = await resolve();
    expect(metered).toMatchObject({ outcome: 'routed', route: { providerId: byok.id } });
    expect(metered.trace.find(entry => entry.providerId === mixed.id)?.quota).toBeNull();
    route = { ...route, candidates: [...route.candidates, { ...candidate, agentKind: 'cc' }] };
    const subscription = await resolve();
    expect(subscription).toMatchObject({ outcome: 'routed', route: { providerId: mixed.id, agentKind: 'cc' } });
    expect(subscription.trace.find(entry => entry.agentKind === 'cc')?.quota).toEqual(
      plan ? expect.objectContaining({ usedPercent: 52 }) : null,
    );
  });

  it('keeps an exhausted Command Code engine from disabling another engine on the same connection', async () => {
    const upstream = 'https://api.commandcode.ai/provider/v1';
    const model = { id: 'test-model', name: 'Test Model' };
    const provider = {
      id: 'command', name: 'Command Code', connected: true, auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['claude-code', 'pi'], models: { 'claude-code': [model], pi: [model] },
      routing: { 'claude-code': { upstream }, pi: { upstream } },
    } as unknown as ProviderView;
    const route = autoRoute([
      { agentKind: 'cc', providerId: provider.id, model: model.id },
      { agentKind: 'pi', providerId: provider.id, model: model.id },
    ]);
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }), views: async () => [provider], agents: () => ['claude-code', 'pi'],
      harnessInstalled: async () => true, scope: () => 'owner', now: () => NOW,
      quotaWindows: async () => new Map([[provider.id, [
        { plan: 'command-code', agent: 'claude-code', ...week(100, 24) },
        { plan: 'command-code', agent: 'pi', ...week(20, 24) },
      ]]]),
    });
    const result = await resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });
    expect(result).toMatchObject({ outcome: 'routed', route: { agentKind: 'pi' } });
    expect(result.trace).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentKind: 'cc', quota: expect.objectContaining({ usedPercent: 100 }) }),
      expect.objectContaining({ agentKind: 'pi', quota: expect.objectContaining({ usedPercent: 20 }) }),
    ]));
  });

  it('distinguishes the metered GLM preset from a Coding Plan on the same Messages URL', () => {
    const glm = (catalogPresetId: string) => ({
      auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { 'claude-code': { upstream: 'https://api.z.ai/api/anthropic', catalogPresetId } },
    }) as unknown as ProviderView;
    expect(isPayAsYouGoProvider(glm('zhipu-glm-global'), 'claude-code')).toBe(true);
    expect(isPayAsYouGoProvider(glm('zai-coding-plan-global'), 'claude-code')).toBe(false);
  });

  it('uses the redacted GLM hints without assuming a legacy mixed provider offers a plan on every engine', () => {
    const legacy = {
      id: 'glm', auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { 'claude-code': { wireProtocol: 'anthropic-messages' }, pi: { wireProtocol: 'openai-chat' } },
      zhipuCodingPlanUsage: true,
    } as unknown as ProviderView & { zhipuCodingPlanUsage: boolean };
    const current = { ...legacy, zhipuCodingPlanUsageAgents: ['claude-code'] };
    const single = { ...legacy, routing: { 'claude-code': legacy.routing['claude-code'] } };
    const tier = (provider: typeof legacy, agentKind?: 'cc' | 'pi') =>
      defaultModelGroupSourceTier({ providerId: provider.id, provider, agentKind });

    expect(tier(legacy)).toBe('primary');
    expect(tier(legacy, 'pi')).toBe('fallback');
    expect(tier(single, 'cc')).toBe('primary');
    expect(tier(current, 'cc')).toBe('primary');
    expect(tier(current, 'pi')).toBe('fallback');
  });

  it('classifies default tiers across coding plans, local no-auth models, shares, BYOK, plugin engines, and PAYG sources', async () => {
    const zhipuLocal = {
      id: 'zhipu-coding',
      name: 'Zhipu Coding',
      source: 'user',
      connected: true,
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      agents: ['claude-code'],
      routing: { 'claude-code': { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4' } },
      models: { 'claude-code': [{ id: 'glm-5', name: 'GLM-5', mode: 'chat' }] },
    } as unknown as ProviderView;
    const ollamaLocal = {
      id: 'ollama',
      name: 'Ollama',
      source: 'user',
      connected: true,
      auth: { method: 'none' },
      access: { kind: 'api' },
      agents: ['pi'],
      routing: { pi: { upstream: 'http://127.0.0.1:11434/v1' } },
      models: { pi: [{ id: 'qwen3', name: 'Qwen 3', mode: 'chat' }] },
    } as unknown as ProviderView;
    const xdView = {
      id: 'xd',
      name: 'Cindy AI',
      source: 'builtin',
      connected: true,
      access: { kind: 'api' },
    } as unknown as ProviderView;

    expect(defaultModelGroupSourceTier({ providerId: 'zhipu-coding', provider: zhipuLocal })).toBe('primary');
    expect(defaultModelGroupSourceTier({ providerId: 'ollama', provider: ollamaLocal })).toBe('primary');
    expect(defaultModelGroupSourceTier({ providerId: 'xd', provider: xdView })).toBe('fallback');
    expect(defaultModelGroupSourceTier({ providerId: 'openai', agentDeviceId: 'share:s1' })).toBe('secondary');
    expect(defaultModelGroupSourceTier({ agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy' })).toBe('primary');
    expect(defaultModelGroupSourceTier({ providerId: 'openai', accountPayAsYouGo: true })).toBe('fallback');

    // 本地 Ollama 移入兜底档后，应标 tierReserve（而非 paygReserve）
    const route: ModelGroupRoute = {
      id: 'r-local-fallback',
      name: 'Local Fallback',
      strategy: 'expiring',
      candidates: [
        { agentKind: 'cc', providerId: 'zhipu-coding', model: 'glm-5' },
        { agentKind: 'pi', providerId: 'ollama', model: 'qwen3', tier: 'fallback' },
      ],
    };
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => [zhipuLocal, ollamaLocal],
      agents: () => ['claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      scope: () => 'owner',
      now: () => NOW,
    });
    const res = await resolver.resolve({ selection: { type: 'route', id: 'r-local-fallback' }, dryRun: true });
    expect(res).toMatchObject({ outcome: 'routed', route: { providerId: 'zhipu-coding' } });
    expect(res.trace[1]).toMatchObject({ providerId: 'ollama', state: 'standby', why: 'tierReserve' });
  });

  // 嵌套合并路由：外层自定义路由引用 auto:anthropic 与 auto:openai；当 auto:openai 内只剩备用档 BYOK、
  // 而 auto:anthropic 仍有主力订阅时，外层优先选主力订阅，除非用户显式给外层行设定了 tier。
  it('propagates effective inner tier and outer row tier across merged provider references', () => {
    const config: Pick<ModelGroupsConfig, 'routes' | 'sourceRoutes'> = {
      sourceRoutes: [
        { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', sources: [{ providerId: 'anthropic' }] },
        { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] },
      ],
      routes: [
        {
          id: 'src:anthropic-opus', name: 'Opus', strategy: 'expiring',
          parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
          candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }],
        },
        {
          id: 'src:openai-astra', name: 'Astra', strategy: 'expiring',
          parent: { id: 'auto:openai', name: 'OpenAI', model: 'astra' },
          candidates: [
            { agentKind: 'codex', providerId: 'openai', model: 'astra' },
            { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/astra' },
          ],
        },
      ],
    };
    const outer: ModelGroupRoute = {
      id: 'work-main', name: '工作主力', strategy: 'expiring',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', merged: { id: 'auto:anthropic', model: 'opus' } },
        { agentKind: 'codex', providerId: 'openai', model: 'astra', merged: { id: 'auto:openai', model: 'astra' } },
      ],
    };
    const expanded = expandMergedSources(outer, config);
    // openai 订阅耗尽，auto:openai 只剩备用档 byok-1；anthropic 订阅仍健康(u=0.75 < 0.78)，外层应选主力 anthropic。
    const picked = pickModelGroupCandidate(
      expanded,
      [
        fact([week(35, Math.round(6.1 * 24))], { defaultTier: 'primary' }),
        fact([week(100, 12)], { defaultTier: 'primary' }),
        fact(null, { defaultTier: 'secondary' }),
      ],
      { now: NOW },
    );
    expect(picked.index).toBe(0);
    expect(picked.trace[2]).toMatchObject({ state: 'standby', why: 'secondaryReserve' });

    // 外层将 auto:openai 整行设为兜底且行内两项均健康时，被外层挡住的行内备选成员也继承 tierReserve（不会在预览里排到代表前面）。
    const outerDowngraded = expandMergedSources({
      ...outer,
      candidates: [
        outer.candidates[0],
        { ...outer.candidates[1], tier: 'fallback' },
      ],
    }, config);
    const pickedDowngraded = pickModelGroupCandidate(
      outerDowngraded,
      [
        fact([week(35, Math.round(6.1 * 24))], { defaultTier: 'primary' }),
        fact([week(25, Math.round(5.5 * 24))], { defaultTier: 'primary' }),
        fact(null, { defaultTier: 'secondary' }),
      ],
      { now: NOW },
    );
    expect(pickedDowngraded.index).toBe(0);
    expect(pickedDowngraded.trace[1]).toMatchObject({ state: 'standby', why: 'tierReserve' });
    expect(pickedDowngraded.trace[2]).toMatchObject({ state: 'standby', why: 'tierReserve' });

    // 用户把自定义路由里 auto:anthropic 整行设为备用，则 auto:openai 的 byok-1 若也显式提为外层主力时胜出。
    const outerOverridden = expandMergedSources({
      ...outer,
      candidates: [
        { ...outer.candidates[0], tier: 'secondary' },
        { ...outer.candidates[1], tier: 'primary' },
      ],
    }, config);
    const pickedOverridden = pickModelGroupCandidate(
      outerOverridden,
      [
        fact([week(35, Math.round(6.1 * 24))], { defaultTier: 'primary' }),
        fact([week(100, 12)], { defaultTier: 'primary' }),
        fact(null, { defaultTier: 'secondary' }),
      ],
      { now: NOW },
    );
    expect(pickedOverridden.index).toBe(2);
    expect(pickedOverridden.trace[0]).toMatchObject({ state: 'standby', why: 'secondaryReserve' });
  });
});
