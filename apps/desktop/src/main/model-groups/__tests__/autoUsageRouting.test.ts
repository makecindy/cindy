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
import { isPayAsYouGoProvider, isPayAsYouGoRoute } from '../../../shared/providerQuotaSource.js';
import {
  buildAutoUsageProfile,
  createAutoUsageProfileStore,
  effectiveRemainingTimeFactor,
  type AutoUsageSample,
} from '../autoUsageProfile.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver } from '../resolver.js';
import { createModelGroupRuntime } from '../runtimeCore.js';

const NOW = Date.UTC(2026, 10, 28, 3, 40);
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
      { providerId: 'openai', model: 'ancient-model', atMs: NOW - 20 * DAY, tokens: 999_999 },
    ];
    const profile = buildAutoUsageProfile(samples, NOW);
    expect(profile.modelPriorities['gpt-6.2-astra']).toBe(1);
    expect(profile.modelPriorities['gpt-5-mini']).toBeGreaterThan(0);
    expect(profile.modelPriorities['gpt-5-mini']).toBeLessThan(profile.modelPriorities['gpt-6.2-astra']);
    expect(profile.modelPriorities['ancient-model']).toBeUndefined();
    expect(profile.activeDays).toBe(3);
  });

  it('returns local model priorities from the first cold profile read', async () => {
    let loadSamples!: (samples: AutoUsageSample[]) => void;
    const usage = createAutoUsageProfileStore({
      scope: () => 'owner', now: () => NOW,
      readSamples: () => new Promise((resolve) => { loadSamples = resolve; }),
    });
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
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
    const saturday = new Date(2026, 10, 28, 3, 40).getTime();
    const samples: AutoUsageSample[] = [18, 19, 20, 23, 24, 25, 26, 27].map((day) => ({
      providerId: 'openai',
      model: 'gpt-6.2-astra',
      atMs: new Date(2026, 10, day, 6).getTime(),
      tokens: 50_000,
    }));
    const profile = buildAutoUsageProfile(samples, saturday);
    expect(profile.weekdayActiveDays).toBe(samples.length);
    expect(profile.weekendActiveDays).toBe(0);
    const factor = effectiveRemainingTimeFactor(profile, saturday, saturday + 40 * HOUR);
    expect(factor).toBeLessThan(0.9);
  });

  it('keeps peek() strictly 0ms synchronous and clears cached profile on owner scope switch', async () => {
    let scope = 'owner-a';
    let resolveRead!: (rows: AutoUsageSample[]) => void;
    const readSamples = vi.fn(() => new Promise<AutoUsageSample[]>((resolve) => { resolveRead = resolve; }));
    const store = createAutoUsageProfileStore({ scope: () => scope, readSamples, now: () => NOW });

    expect(store.peek()).toBeNull();
    await Promise.resolve();
    expect(readSamples).toHaveBeenCalledTimes(1);

    resolveRead([{ providerId: 'openai', model: 'gpt-6.2-astra', atMs: NOW - HOUR, tokens: 50_000 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.peek()?.modelPriorities['gpt-6.2-astra']).toBe(1);
    store.recordPick({ providerId: 'openai', model: 'gpt-6.2-sol' });
    expect(store.peek()?.modelPriorities['gpt-6.2-sol']).toBeUndefined();

    scope = 'owner-b';
    expect(store.peek()).toBeNull();
  });
});

describe('pickModelGroupCandidate · smart Auto (expiring)', () => {
  const candidates: ModelGroupRoute['candidates'] = [
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra' },
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', agentDeviceId: 'share:team1' },
    { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra', tier: 'fallback' },
  ];

  it('routes to unknown-quota shared source when personal subscription is tight and keeps PAYG in reserve', () => {
    const picked = pickModelGroupCandidate(
      autoRoute(candidates),
      [fact([week(75, 5 * 24)]), fact(null), fact(null, { payAsYouGo: true })],
      { now: NOW },
    );
    expect(picked.index).toBe(1);
    expect(picked.trace[1]).toMatchObject({ state: 'picked', why: 'autoBalance' });
    expect(picked.trace[2]).toMatchObject({ state: 'standby', why: 'paygReserve' });
  });

  it('reserves manual preference for close scores and never displaces a healthier source', () => {
    const profile = buildAutoUsageProfile([
      { origin: 'manual', providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - HOUR, tokens: 80_000 },
      { origin: 'manual', providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - DAY, tokens: 90_000 },
      { origin: 'manual', providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - 2 * DAY, tokens: 70_000 },
    ], NOW);
    const picked = pickModelGroupCandidate(
      autoRoute(candidates),
      [fact([week(5, 5 * 24)]), fact(null), fact(null, { payAsYouGo: true })],
      { now: NOW, usageProfile: profile },
    );
    expect(picked.index).toBe(0);
    const tie = pickModelGroupCandidate(autoRoute(candidates), [fact(null), fact(null), fact(null)], {
      now: NOW, usageProfile: profile,
    });
    expect(tie.index).toBe(1);
    expect(tie.trace[1]).toMatchObject({ state: 'picked', why: 'usageHabit' });
  });

  it('rotates tied sources after actual auto commits without learning the first random choice', async () => {
    const store = createAutoUsageProfileStore({ scope: () => 'owner', now: () => NOW, readSamples: async () => [] });
    await store.readForPreview();
    const route = autoRoute(candidates.slice(0, 2));
    let lastPickedKey: string | undefined;
    const picks = Array.from({ length: 10 }, () => {
      const picked = pickModelGroupCandidate(route, [fact([week(50, 84)]), fact([week(50, 84)])], {
        now: NOW, lastPickedKey, usageProfile: store.peek(),
      });
      const choice = route.candidates[picked.index!];
      lastPickedKey = modelGroupCandidateKey(choice);
      store.recordPick(choice);
      return picked.index;
    });
    expect(picks).toEqual([0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
  });

  it('protects short windows and idle sources across the former 2x cliff without crossing tiers', () => {
    const short = { usedPercent: 80, resetAtMs: NOW + 4 * HOUR, windowMs: 5 * HOUR };
    for (const used of [43, 42]) {
      const busy = fact([week(used, 48), short], { running: 5 });
      const idle = fact([week(20, 72)]);
      const result = pickModelGroupCandidate(autoRoute(candidates), [busy, idle, fact(null)], { now: NOW });
      expect(result.index).toBe(1);
      expect(result.trace[0].why).toBe('tight');
      const route = autoRoute([candidates[0], { ...candidates[1], tier: 'secondary' }, candidates[2]]);
      const pick = (first: ModelGroupCandidateFacts, second: ModelGroupCandidateFacts) =>
        pickModelGroupCandidate(route, [first, second, idle], { now: NOW });
      expect(pick(busy, idle).index).toBe(0);
      expect(pick(fact([week(100, 24)]), busy).index).toBe(1);
      expect(pick(fact(null, { available: false }), fact([week(100, 24)])).index).toBe(2);
    }
  });

  it('prefers an exact task effort or speed within a tier and keeps higher tiers first', () => {
    const facts = [fact(null, { effort: 'high' }), fact(null, { effort: 'xhigh', fastMode: true })];
    const route = autoRoute(candidates.slice(0, 2));
    const custom = { taskEffort: true, effort: 'xhigh' } as const;
    expect(pickModelGroupCandidate(route, facts, { now: NOW, context: custom }).index).toBe(1);
    expect(pickModelGroupCandidate(route, facts, { now: NOW, context: { fastMode: true } }).index).toBe(1);
    expect(pickModelGroupCandidate(route, facts, { now: NOW, context: { effort: 'xhigh' } }).index).toBe(0);
    const backup = autoRoute([candidates[0], { ...candidates[1], tier: 'secondary' }]);
    expect(pickModelGroupCandidate(backup, facts, { now: NOW, context: custom }).index).toBe(0);
  });

  it.each([
    { fastMode: true },
    { fastMode: 'ultrafast' },
    { taskEffort: true, effort: 'xhigh' },
    { taskEffort: true, effort: 'xhigh', fastMode: true },
  ] as const)('rotates only among equally good task matches for %j', context => {
    const route = autoRoute([...candidates.slice(0, 2), { ...candidates[0], providerId: 'third' }]);
    const match = fact(null, { effort: 'xhigh', fastMode: 'fastMode' in context ? context.fastMode : undefined });
    const manual = buildAutoUsageProfile([{ ...candidates[1], origin: 'manual', atMs: NOW - HOUR, tokens: 80_000 }], NOW);
    for (const { used, usageProfile } of [{ used: 58, usageProfile: null }, { used: 54, usageProfile: manual }]) {
      const partial = fact([week(used, 84)], { effort: 'fastMode' in context ? 'xhigh' : 'high' });
      const facts = [match, partial, match];
      let lastPickedKey: string | undefined;
      const picks = Array.from({ length: 4 }, () => {
        const picked = pickModelGroupCandidate(route, facts, { now: NOW, context, lastPickedKey, usageProfile });
        lastPickedKey = modelGroupCandidateKey(route.candidates[picked.index!]);
        return picked.index;
      });
      expect(picks).toEqual([0, 2, 0, 2]);
    }
  });

  it('uses task fit and quality when deciding whether to keep an eligible source', () => {
    const route = autoRoute(candidates.slice(0, 2));
    const options = { now: NOW, keepKey: modelGroupCandidateKey(candidates[0]) };
    const facts = [fact(null), fact(null, { fastMode: true })];
    expect(pickModelGroupCandidate(route, facts, options).index).toBe(0);
    expect(pickModelGroupCandidate(route, facts, { ...options, context: { fastMode: true } }).index).toBe(1);
    expect(pickModelGroupCandidate(route, [fact(null, { qualityPenalty: 0.35 }), facts[1]], options).index).toBe(1);
  });

  it.each(['speed', 'effort', 'quality'] as const)('weighs load on replacements when %s rules out a usable source', signal => {
    const via = { key: 'combined', name: 'Combined', strategy: 'expiring' as const };
    const sources = [...candidates.slice(0, 2), { ...candidates[0], providerId: 'third' }];
    const current = fact(null, { qualityPenalty: signal === 'quality' ? 0.35 : 0 });
    const match = { effort: 'xhigh', fastMode: true } as const;
    const busy = fact([week(50, 84)], { ...match, running: 4 });
    const idle = fact(null, match);
    const context = signal === 'speed' ? { fastMode: true as const }
      : signal === 'effort' ? { taskEffort: true as const, effort: 'xhigh' } : undefined;
    const options = { now: NOW, keepKey: modelGroupCandidateKey(sources[0]), context };
    for (const rows of [sources, sources.map(row => ({ ...row, via }))]) {
      const pick = pickModelGroupCandidate(autoRoute(rows), [current, busy, idle], options);
      expect(pick.index).toBe(2);
      expect(pick.trace[2].why).toBe('lessBusy');
    }
  });

  it('does not switch away from an eligible continuing source only because it is busy', () => {
    const route = autoRoute(candidates.slice(0, 2));
    const options = { now: NOW, keepKey: modelGroupCandidateKey(candidates[0]) };
    const facts = [fact(null, { running: 4, qualityPenalty: 0.05 }), fact(null)];
    expect(pickModelGroupCandidate(route, facts, options).index).toBe(0);
    expect(pickModelGroupCandidate(route, facts, { now: NOW }).index).toBe(1);
  });

  it.each([89, 10])('uses load among comparable replacements on a quota revisit at %i%% usage', used => {
    const via = { key: 'combined', name: 'Combined', strategy: 'expiring' as const };
    const sources = [...candidates.slice(0, 2), { ...candidates[0], providerId: 'third' }];
    const options = { now: NOW, keepKey: modelGroupCandidateKey(sources[0]) };
    const current = fact([week(95, 20)]);
    const busy = fact([week(used, 20)], { running: 4 });
    const idle = fact([week(used, 20)]);
    for (const rows of [sources, sources.map(row => ({ ...row, via }))]) {
      const route = autoRoute(rows);
      const picked = pickModelGroupCandidate(route, [current, busy, idle], options);
      expect(picked.index).toBe(2);
      expect(picked.trace[2].why).toBe('lessBusy');
      expect(pickModelGroupCandidate(route, [current, idle, busy], options).index).toBe(1);
      const close = fact([week(used + 0.5, 20)]);
      expect(pickModelGroupCandidate(route, [current, busy, close], options).index).toBe(2);
      const worse = fact([week(used + 2, 20)]);
      expect(pickModelGroupCandidate(route, [current, worse, busy], options).index).toBe(2);
    }
  });

  it('does not transfer continuity to a new representative of the same group', () => {
    const via = { key: 'combined', name: 'Combined', strategy: 'expiring' as const };
    const route = autoRoute([{ ...candidates[0], via }, { ...candidates[1], via }, { ...candidates[0], providerId: 'third' }]);
    const facts = [fact(null, { available: false }), fact(null, { running: 1 }), fact(null)];
    const picked = pickModelGroupCandidate(route, facts, { now: NOW, keepKey: modelGroupCandidateKey(candidates[0]) });
    expect(picked.index).toBe(2);
  });

  it.each([10, 15])('keeps equal expiring sources rotating with partial usage history and %i hours left', hours => {
    const via = { key: 'combined', name: 'Combined', strategy: 'expiring' as const };
    const sources = candidates.slice(0, 2);
    const facts = sources.map(() => fact([week(80, hours)]));
    for (const observed of sources) {
      const usageProfile = buildAutoUsageProfile(Array.from({ length: 14 }, (_, day) => ({
        ...observed, atMs: NOW - (day + 1) * DAY, tokens: day < 3 ? 90000 : 10000, origin: 'background' as const,
      })), NOW);
      for (const rows of [sources, sources.map(row => ({ ...row, via }))]) {
        const picks = rows.map(previous => pickModelGroupCandidate(autoRoute(rows), facts, {
          now: NOW, usageProfile, lastPickedKey: modelGroupCandidateKey(previous),
        }).index);
        expect(picks).toEqual([1, 0]);
      }
    }
  });

  it('routes toward unused quota predicted from slower recent demand for otherwise equal peers', () => {
    const profile = buildAutoUsageProfile(candidates.slice(0, 2).flatMap((candidate, index) =>
      Array.from({ length: 14 }, (_, day) => ({
        ...candidate, atMs: NOW - (day + 1) * DAY, tokens: day >= 3 ? 10000 : index === 0 ? 90000 : 500,
        origin: 'background' as const,
      }))), NOW);
    const facts = [fact([week(60, 48)]), fact([week(60, 48)])];
    const route = autoRoute(candidates.slice(0, 2));
    expect(pickModelGroupCandidate(route, facts, { now: NOW }).index).toBe(0);
    expect(pickModelGroupCandidate(route, facts, { now: NOW, usageProfile: profile }).index).toBe(1);
  });

  it('still rescues genuinely expiring personal quota (>= 2x pace) before it goes to waste', () => {
    const profile = buildAutoUsageProfile([
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - HOUR, tokens: 120_000 },
      { providerId: 'openai', agentDeviceId: 'share:team1', model: 'gpt-6.2-astra', atMs: NOW - DAY, tokens: 120_000 },
    ], NOW);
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
    const earlier = week(66, 88);
    const later = week(90, 118);
    expect(modelGroupWhyText({ why: 'standby', quota: earlier }, t, 'en', { why: 'expiring', quota: later }))
      .toContain('modelGroups.why.standbyQuotaNeutral');
    expect(modelGroupWhyText({ why: 'standby', quota: later }, t, 'en', { why: 'usageHabit', quota: null }))
      .toContain('modelGroups.why.standbyQuotaNeutral');
    expect(modelGroupWhyText({ why: 'standby', quota: later }, t, 'en', { why: 'expiring', quota: earlier }))
      .toContain('modelGroups.why.standbyQuota');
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
      { origin: 'manual', providerId: 'sub-b', model: 'gpt-6', atMs: NOW - HOUR, tokens: 90_000 },
      { origin: 'manual', providerId: 'sub-b', model: 'gpt-6', atMs: NOW - DAY, tokens: 90_000 },
      { origin: 'manual', providerId: 'sub-b', model: 'gpt-6', atMs: NOW - 2 * DAY, tokens: 90_000 },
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
            { agentKind: 'codex', providerId: 'api-key', model: 'gpt-6', tier: 'fallback' },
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

  describe('when every source only has the quota its account keeps back', () => {
    const view = (id: string) => ({
      id, name: id, source: 'user', connected: true, access: { kind: 'subscription', product: 'Plus' },
      agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6', mode: 'chat' }] },
    }) as unknown as ProviderView;
    const make = (routeReserve?: number, free = false) => createModelGroupResolver({
      config: () => ({ routes: [{
        id: 'r-held', name: 'GPT-6', strategy: 'expiring',
        candidates: ['sub-a', 'sub-b'].map(providerId => ({
          agentKind: 'codex' as const, providerId, model: 'gpt-6', ...(routeReserve ? { reservePercent: routeReserve } : {}),
        })),
      }] }),
      views: async () => [view('sub-a'), view('sub-b')],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([['sub-a', [week(85, 5 * 24)]], ['sub-b', [week(free ? 10 : 90, 5 * 24)]]]),
      innerQuota: async ({ providerId }) => routeReserve || (free && providerId === 'sub-b') ? null
        : { limited: false, urgency: null, fiveHourTight: false, headroom: 0, reserveHeld: true },
      scope: () => 'owner',
      now: () => NOW,
    });
    const selection = { type: 'route' as const, id: 'r-held' };

    it('keeps the user task on a held source so that it can ask', async () => {
      const resolver = make();
      expect(await resolver.resolve({ selection, context: { askReserve: true } })).toMatchObject({
        outcome: 'routed', route: { providerId: 'sub-a', model: 'gpt-6' }, why: 'belowReserve',
      });
      expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'unavailable' });
      expect(await resolver.resolve({ selection, context: { askReserve: true }, dryRun: true })).toMatchObject({ outcome: 'unavailable' });
    });

    it('uses a free source first and never opens a limit set on the route', async () => {
      expect(await make(undefined, true).resolve({ selection, context: { askReserve: true } })).toMatchObject({
        outcome: 'routed', route: { providerId: 'sub-b' },
      });
      expect(await make(20).resolve({ selection, context: { askReserve: true } })).toMatchObject({ outcome: 'unavailable' });
    });
  });

  it('defaults subscription, BYOK and PAYG rows to primary and routes by manually assigned tiers', async () => {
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

    const byokHeavyProfile = buildAutoUsageProfile([
      { origin: 'manual', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - HOUR, tokens: 120_000 },
      { origin: 'manual', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - DAY, tokens: 120_000 },
      { origin: 'manual', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - 2 * DAY, tokens: 120_000 },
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

    const resolve = () => resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });
    const allPrimary = await resolve();
    expect(allPrimary).toMatchObject({ outcome: 'routed', route: { providerId: byokView.id }, why: 'usageHabit' });
    expect(allPrimary.trace[2]).toMatchObject({ providerId: apiView.id, state: 'standby', why: 'standby' });

    const [subscription, byok, apiKey] = route.candidates;
    const configured = [subscription, { ...byok, tier: 'secondary' }, { ...apiKey, tier: 'fallback' }] satisfies ModelGroupRoute['candidates'];
    route = { ...route, candidates: configured };
    const configuredPick = await resolve();
    expect(configuredPick).toMatchObject({ outcome: 'routed', route: { providerId: subView.id } });
    expect(configuredPick.trace.map((entry) => [entry.providerId, entry.state, entry.why])).toEqual([
      ['openai', 'picked', 'expiring'],
      ['byok-openai-codex', 'standby', 'secondaryReserve'],
      ['openai-api', 'standby', 'paygReserve'],
    ]);

    subWindows = [week(27, Math.round(6.15 * 24)), { usedPercent: 92, resetAtMs: NOW + 4 * HOUR, windowMs: 5 * HOUR }];
    const tightPrimary = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(tightPrimary).toMatchObject({ outcome: 'routed', route: { providerId: 'openai' }, why: 'expiring' });
    expect(tightPrimary.trace.map((entry) => [entry.providerId, entry.state, entry.why])).toEqual([
      ['openai', 'picked', 'expiring'],
      ['byok-openai-codex', 'standby', 'secondaryReserve'],
      ['openai-api', 'standby', 'paygReserve'],
    ]);

    subWindows = [week(27, Math.round(6.15 * 24))];
    route = { ...route, candidates: [{ ...subscription, tier: 'fallback' }, { ...byok, tier: 'primary' }, configured[2]] };
    const inverted = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(inverted).toMatchObject({ outcome: 'routed', route: { providerId: 'byok-openai-codex' } });
    expect(inverted.trace[0]).toMatchObject({ providerId: 'openai', state: 'standby', why: 'tierReserve' });
    expect(inverted.trace[2]).toMatchObject({ providerId: 'openai-api', state: 'standby', why: 'paygReserve' });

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
    const tierFallbackPick = await fallbackResolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(tierFallbackPick).toMatchObject({ outcome: 'routed', route: { providerId: 'openai' }, why: 'tierFallback' });
    const remoteTierFallback = modelGroupResolveResultForRemote(tierFallbackPick);
    expect(remoteTierFallback.outcome === 'routed' && remoteTierFallback.why).toBe('order');
    expect(modelGroupResolveResultFromRemote(remoteTierFallback)).toMatchObject({ outcome: 'routed', why: 'tierFallback' });

    resolverViews = [unavailableSub, byokView, apiView];
    route = { ...route, candidates: configured };
    const disconnectedPrimaryPick = await fallbackResolver.resolve({ selection: { type: 'route', id: 'r-tiers' }, dryRun: true });
    expect(disconnectedPrimaryPick).toMatchObject({ outcome: 'routed', route: { providerId: 'byok-openai-codex' }, why: 'secondaryFallback' });

    const remoteSecondary = modelGroupResolveResultForRemote(disconnectedPrimaryPick);
    expect(remoteSecondary.outcome === 'routed' && remoteSecondary.why).toBe('order');
    expect(modelGroupResolveResultFromRemote(remoteSecondary)).toMatchObject({ outcome: 'routed', why: 'secondaryFallback' });
  });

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
  ] as const)('keeps %s billing and engine quotas independent of source priority', async (name, upstream, plan) => {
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
    const backup = { ...candidate, providerId: byok.id };
    let route = autoRoute([candidate, backup]);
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

    expect(isPayAsYouGoProvider(mixed, 'claude-code')).toBe(false);
    expect(isPayAsYouGoProvider(mixed, 'pi')).toBe(true);
    const metered = await resolve();
    expect(metered).toMatchObject({ outcome: 'routed', route: { providerId: mixed.id, agentKind: 'pi' } });
    expect(metered.trace.find(entry => entry.providerId === mixed.id)?.quota).toBeNull();

    route = autoRoute([
      { ...candidate, tier: 'fallback' },
      backup,
      { ...candidate, agentKind: 'cc', tier: 'fallback' },
    ]);
    const reserved = await resolve();
    expect(reserved).toMatchObject({ outcome: 'routed', route: { providerId: byok.id } });
    expect(reserved.trace.map((entry) => entry.why)).toEqual(['paygReserve', 'order', 'tierReserve']);

    expect(reserved.trace.find(entry => entry.agentKind === 'cc')?.quota).toEqual(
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
    const payg = (provider: typeof legacy, agent: 'claude-code' | 'pi') =>
      isPayAsYouGoRoute({ providerId: provider.id, provider, agent });

    expect(payg(legacy, 'pi')).toBe(true);
    expect(payg(single, 'claude-code')).toBe(false);
    expect(payg(current, 'claude-code')).toBe(false);
    expect(payg(current, 'pi')).toBe(true);
  });

  it('distinguishes metered keys from coding plans, local models and shares in fallback explanations', async () => {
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

    expect(isPayAsYouGoRoute({ providerId: zhipuLocal.id, provider: zhipuLocal, agent: 'claude-code' })).toBe(false);
    expect(isPayAsYouGoRoute({ providerId: ollamaLocal.id, provider: ollamaLocal, agent: 'pi' })).toBe(false);
    expect(isPayAsYouGoRoute({ providerId: xdView.id, provider: xdView, agent: 'pi' })).toBe(true);
    expect(isPayAsYouGoRoute({ providerId: xdView.id, provider: xdView, agentDeviceId: 'share:s1', agent: 'pi' })).toBe(false);
    expect(isPayAsYouGoRoute({ providerId: 'openai', accountPayAsYouGo: true, agent: 'codex' })).toBe(true);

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

  it('routes merged rows by their own priority even when the winning member is a backup', () => {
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
            { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/astra', tier: 'secondary' },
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
    const picked = pickModelGroupCandidate(
      expanded,
      [
        fact([week(35, Math.round(6.1 * 24))]),
        fact([week(100, 12)]),
        fact(null),
      ],
      { now: NOW },
    );
    expect(picked.index).toBe(2);
    expect(picked.trace[0]).toMatchObject({ state: 'standby', why: 'standby' });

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
        fact([week(35, Math.round(6.1 * 24))]),
        fact([week(25, Math.round(5.5 * 24))]),
        fact(null),
      ],
      { now: NOW },
    );
    expect(pickedDowngraded.index).toBe(0);
    expect(pickedDowngraded.trace[1]).toMatchObject({ state: 'standby', why: 'tierReserve' });
    expect(pickedDowngraded.trace[2]).toMatchObject({ state: 'standby', why: 'tierReserve' });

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
        fact([week(35, Math.round(6.1 * 24))]),
        fact([week(100, 12)]),
        fact(null),
      ],
      { now: NOW },
    );
    expect(pickedOverridden.index).toBe(2);
    expect(pickedOverridden.trace[0]).toMatchObject({ state: 'standby', why: 'secondaryReserve' });
  });
});
