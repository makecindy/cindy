import { afterEach, describe, expect, it, vi } from 'vitest';

import { localizeUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import type { ProviderView } from '@cindy/model-providers';

import {
  DEFAULT_MODEL_GROUP_EFFORT,
  expandMergedSources,
  isBelowReserveUnavailable,
  isCreditsExcludedFallback,
  modelGroupAutoSwitchFor,
  modelGroupAutoSwitchOn,
  modelGroupCandidateEffort,
  modelGroupCandidateKey,
  modelGroupResolveResultForRemote,
  modelGroupResolveResultFromRemote,
  modelGroupRouteEffort,
  modelGroupsConfigForRemote,
  modelGroupUniformEffort,
  normalizeModelGroupsConfig,
  resolveModelGroupCandidateEffort,
  sanitizeModelGroupSelection,
  type ModelGroupRoute,
  type ModelGroupResolveResult,
  type ModelGroupSelection,
  type ModelGroupsConfig,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups.js';
import { buildModelGroupRouteNote, modelGroupWhyText } from '../../../shared/modelGroupRouteNoteText.js';
import { modelGroupCandidateHasQuota, pickModelGroupCandidate, type ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver, MODEL_GROUP_REMOTE_WAIT_MS, modelGroupQuotaKey } from '../resolver.js';
import { createSshModelGroupSupport } from '../sshFilter.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';
import { applyRouteWeightStep } from '../../provider-group/scheduler.js';

const NOW = Date.UTC(2026, 10, 11, 4);
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const week = (usedPercent: number, resetInHours: number): ModelGroupTraceQuota =>
  ({ usedPercent, resetAtMs: NOW + resetInHours * HOUR, windowMs: WEEK });
const fiveHour = (usedPercent: number, resetInHours: number): ModelGroupTraceQuota =>
  ({ usedPercent, resetAtMs: NOW + resetInHours * HOUR, windowMs: 5 * HOUR });

const route = (strategy: ModelGroupRoute['strategy'], off: number[] = []): ModelGroupRoute => ({
  id: 'r1', name: '主力编程', strategy,
  candidates: ['a', 'b', 'api'].map((providerId, index) => ({
    agentKind: 'codex', providerId, model: 'gpt', ...(off.includes(index) ? { off: true } : {}),
  })),
});
const fact = (windows: ModelGroupTraceQuota[] | null, available = true): ModelGroupCandidateFacts =>
  ({ available, modelName: 'GPT', sourceName: 'S', windows });

const FACTS = [fact([week(26, 100)]), fact([week(39, 20)]), fact(null)];

describe('pickModelGroupCandidate', () => {
  it.each(['rotate', 'drain'] as const)('%s keeps an outer placeholder when a merged source only has a limited channel left', (strategy) => {
    const grouped: ModelGroupRoute = { id: 'outer', name: 'Outer', strategy, candidates: [
      { agentKind: 'codex', providerId: 'b', model: 'gpt' },
      ...['first/gpt', 'second/gpt'].map((model) => ({ agentKind: 'codex' as const, providerId: 'a', model,
        via: { key: 'combined', name: 'Combined', strategy: 'order' as const },
      })),
      { agentKind: 'codex', providerId: 'c', model: 'gpt' },
    ] };
    const picked = pickModelGroupCandidate(grouped, [fact(null), fact(null, false), fact([week(100, 3)]), fact(null)], {
      now: NOW, lastPickedKey: modelGroupCandidateKey(grouped.candidates[1]), lastPickedRowKey: 'combined',
    });
    expect(picked.index).toBe(3);
    expect(picked.trace.slice(1, 3).map(({ why }) => why)).toEqual(['unavailable', 'limited']);
    if (strategy === 'drain') expect(picked.trace[3].why).toBe('drainNext');
  });

  it.each([['rotate', false], ['rotate', true], ['drain', false], ['drain', true]] as const)('%s advances past an unavailable multi-channel source (nested: %s)', (strategy, nested) => {
    const grouped: ModelGroupRoute = { id: 'src:cursor', name: 'GPT', strategy: nested ? 'order' : strategy,
      ...(nested ? {} : { parent: { id: 'sources', name: 'Sources' } }),
      candidates: [['b', 'gpt'], ['a', 'first/gpt'], ['a', 'second/gpt'], ['c', 'gpt']].map(([providerId, model]) => ({
        agentKind: 'codex', providerId, model,
        ...(nested ? { via: { key: 'combined', name: 'Combined', strategy } } : {}),
      })),
    };
    const facts = grouped.candidates.map(({ providerId }) => fact(null, providerId !== 'a'));
    const picked = pickModelGroupCandidate(grouped, facts, { now: NOW, lastPickedKey: modelGroupCandidateKey(grouped.candidates[1]) });
    expect(picked.index).toBe(3);
    expect(picked.trace.slice(1, 3).map(({ why }) => why)).toEqual(['unavailable', 'unavailable']);
    if (!nested && strategy === 'drain') expect(picked.trace[3].why).toBe('drainNext');
  });

  it.each([false, true])('retains primary sources in the fallback explanation when all their channels are unavailable (nested: %s)', (nested) => {
    const grouped: ModelGroupRoute = { id: 'src:fallback', name: 'GPT', strategy: nested ? 'order' : 'expiring',
      ...(nested ? {} : { parent: { id: 'sources', name: 'Sources' } }),
      candidates: [['a', 'first/gpt'], ['a', 'second/gpt'], ['b', 'gpt'], ['c', 'gpt']].map(([providerId, model]) => ({
        agentKind: 'codex', providerId, model, tier: providerId === 'a' ? 'primary' : 'secondary',
        ...(nested ? { via: { key: 'combined', name: 'Combined', strategy: 'expiring' as const } } : {}),
      })),
    };
    const picked = pickModelGroupCandidate(grouped, grouped.candidates.map(({ providerId }) => fact(null, providerId !== 'a')), { now: NOW });
    expect(picked.trace[picked.index!]).toMatchObject({ providerId: 'b', why: 'secondaryFallback' });
  });

  it('keeps separate accounts and computers as independent weighted sources despite duplicate channels', () => {
    const locations = [{ accountId: 'one' }, { accountId: 'two' }, { agentDeviceId: 'laptop' }];
    const grouped: ModelGroupRoute = { id: 'src:scopes', name: 'GPT', strategy: 'weighted', parent: { id: 'accounts', name: 'Accounts' },
      candidates: locations.flatMap((location) => ['first/gpt', 'second/gpt'].map((model) => ({
        agentKind: 'codex', providerId: 'same', model, ...location,
      }))),
    };
    let counters = new Map<string, number>();
    const picks: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const picked = pickModelGroupCandidate(grouped, grouped.candidates.map(() => fact(null)), { now: NOW, weightCounters: counters });
      expect(picked.weightStep?.participants).toHaveLength(3);
      counters = applyRouteWeightStep(counters, picked.weightStep!);
      const candidate = grouped.candidates[picked.index!];
      picks.push(candidate.accountId ?? candidate.agentDeviceId!);
    }
    for (const id of ['one', 'two', 'laptop']) expect(picks.filter((picked) => picked === id)).toHaveLength(4);
    const current = grouped.candidates[1];
    expect(pickModelGroupCandidate(grouped, grouped.candidates.map(() => fact(null)), {
      now: NOW, keepKey: modelGroupCandidateKey(current), weightCounters: counters,
    }).index).toBe(1);
  });

  it.each([
    ['expiring', undefined, 1, 'expiring'],
    ['order', undefined, 0, 'order'],
    ['rotate', 'codex\u0000a\u0000gpt', 1, 'rotate'],
    ['rotate', 'codex\u0000api\u0000gpt', 0, 'rotate'],
  ] as const)('%s picks by its own rule', (strategy, lastPickedKey, index, why) => {
    const picked = pickModelGroupCandidate(route(strategy), FACTS, { now: NOW, lastPickedKey });
    expect(picked.index).toBe(index);
    expect(picked.trace[index]).toMatchObject({ state: 'picked', why });
  });

  it('explains every candidate it did not pick', () => {
    const facts = [
      fact([week(100, 30)]),
      fact([week(10, 20), fiveHour(95, 4)]),
      fact([week(50, 20)]),
      fact(null, false),
    ];
    const four: ModelGroupRoute = {
      ...route('expiring'),
      candidates: [...route('expiring').candidates, { agentKind: 'codex', providerId: 'gone', model: 'gpt' }],
    };
    const picked = pickModelGroupCandidate(four, facts, { now: NOW });
    expect(picked.index).toBe(2);
    expect(picked.trace.map((entry) => entry.why)).toEqual(['limited', 'tight', 'expiring', 'unavailable']);
    expect(picked.trace[0].limitedUntilMs).toBe(NOW + 30 * HOUR);
  });

  it('skips a source the user turned off even when it is the most urgent', () => {
    const picked = pickModelGroupCandidate(route('expiring', [1]), FACTS, { now: NOW });
    expect(picked.index).toBe(0);
    expect(picked.trace[1]).toMatchObject({ state: 'skipped', why: 'off' });
  });

  it('falls back to the source that recovers first when every one is exhausted', () => {
    const facts = [fact([week(100, 50)]), fact([week(100, 3)]), fact(null, false)];
    const picked = pickModelGroupCandidate(route('order'), facts, { now: NOW });
    expect(picked.index).toBe(1);
    expect(picked.trace[1]).toMatchObject({ state: 'picked', why: 'soonest', limitedUntilMs: NOW + 3 * HOUR });
  });

  const priced = (price: number | null, extra: Partial<ModelGroupCandidateFacts> = {}): ModelGroupCandidateFacts =>
    ({ ...fact(null), price, ...extra });
  it.each([
    ['a subscription with quota left costs nothing extra', [fact([week(26, 100)]), priced(15), priced(3)], 0, 'cheapestFree'],
    ['an exhausted subscription falls to the lowest listed price', [fact([week(100, 10)]), priced(15), priced(3)], 2, 'cheapest'],
    ['an unknown price ranks after known ones; ties keep list order', [priced(null), priced(15), priced(15)], 1, 'cheapest'],
    ['with no price known it only takes the first, not "cheapest"', [priced(null), priced(null), priced(null)], 0, 'order'],
  ] as const)('cheapest: %s', (_name, facts, index, why) => {
    const picked = pickModelGroupCandidate(route('cheapest'), facts, { now: NOW });
    expect(picked.index).toBe(index);
    expect(picked.trace[index]).toMatchObject({ state: 'picked', why });
  });

  it('keeps only sources that can see images when the message has one, and says when none can', () => {
    const vision = [fact(null), { ...fact(null), acceptsImage: true }, fact(null)];
    const applied = pickModelGroupCandidate(route('order'), vision, { now: NOW, needsImage: true });
    expect(applied).toMatchObject({ index: 1, image: 'applied' });
    expect(applied.trace[0]).toMatchObject({ state: 'skipped', why: 'noVision' });
    const fallback = pickModelGroupCandidate(route('order'), FACTS, { now: NOW, needsImage: true });
    expect(fallback).toMatchObject({ index: 0, image: 'fallback' });
  });

  it('picks nothing when no source is connected', () => {
    const picked = pickModelGroupCandidate(route('expiring'), [fact(null, false), fact(null, false), fact(null, false)], { now: NOW });
    expect(picked.index).toBeNull();
  });
});

describe('createModelGroupResolver', () => {
  const view = (id: string, name: string, supportsImageInput = false) => ({
    id, name, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'GPT-5.6', mode: 'chat', efforts: ['low', 'high'], supportsImageInput }] },
  }) as unknown as ProviderView;
  const config: ModelGroupsConfig = { routes: [route('rotate')] };
  const make = (groups: ModelGroupsConfig = config, now = NOW, billingUnavailable?: (id: string) => boolean) => createModelGroupResolver({
    billingUnavailable,
    config: () => groups,
    views: async () => [view('a', 'ChatGPT Pro'), view('b', 'ChatGPT Plus', true)],
    agents: () => ['codex'],
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map([['a', [week(26, 100)]], ['b', [week(39, 20)]]]),
    scope: () => 'owner',
    now: () => now,
  });

  it.each([
    { fastMode: true },
    { fastMode: 'ultrafast' },
    { taskEffort: true, effort: 'xhigh' },
  ] as const)('matches explicit task settings in custom automatic routes and stateful picks (%j)', async (context) => {
    const group = route('expiring');
    const selection = { type: 'route', id: group.id } as const;
    const capable = view('b', 'B');
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [group] }),
      views: async () => [view('a', 'A'), {
        ...capable, models: { codex: [{
          ...capable.models.codex![0]!, supportsFastMode: true, supportsUltrafastMode: true, efforts: ['low', 'high', 'xhigh'],
        }] },
      }],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      scope: () => 'owner', now: () => NOW,
    });
    expect(await resolver.resolve({ selection })).toMatchObject({ route: { providerId: 'a' } });
    const setting = 'fastMode' in context ? { fastMode: context.fastMode } : { effort: context.effort };
    expect(await resolver.resolve({ selection, context })).toMatchObject({ route: { providerId: 'b', ...setting } });
    const facts = await resolver.candidateFacts(group, context);
    const { pick } = await resolver.pickWithRouteState({
      selection, groupName: group.name, via: [], route: group, facts, needsImage: false, context,
    });
    expect(pick.index).toBe(1);
    group.candidates[1]!.tier = 'secondary';
    const primary = await resolver.resolve({ selection, context });
    expect(primary).toMatchObject({ route: { providerId: 'a' } });
    if (primary.outcome === 'routed') expect(primary.route.fastMode).toBeUndefined();
  });

  it.each([true, false])('rejects a merged saved alias in preview and dispatch (dryRun=%s)', async (dryRun) => {
    const group: ModelGroupRoute = {
      id: 'saved', name: 'Saved route', strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: 'old-b', model: 'gpt' },
        { agentKind: 'codex', providerId: 'openai', accountId: 'b', model: 'gpt', off: true },
        { agentKind: 'codex', providerId: 'openai', accountId: 'a', model: 'gpt' },
      ],
    };
    let merged = true;
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [group] }),
      views: async () => [
        { ...view('old-b', 'B'), ...(merged ? { subscriptionPoolAlias: true as const, subscriptionPoolTarget: 'openai' } : {}) },
        view('openai', 'OpenAI'),
      ],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      localAccount: (_providerId, accountId) => ({ available: true, label: accountId }),
      quotaWindows: async () => new Map(),
      scope: () => 'owner', now: () => NOW,
    });
    const request = { selection: { type: 'route', id: group.id } as const, dryRun };
    expect((await resolver.candidateFacts(group))[0]).toMatchObject({ available: false });
    const withA = await resolver.resolve(request);
    expect(withA).toMatchObject({ outcome: 'routed', route: { providerId: 'openai', accountId: 'a' } });
    expect(withA.trace[0]).toMatchObject({ state: 'skipped', why: 'unavailable' });
    expect(withA.trace[1]).toMatchObject({ state: 'skipped', why: 'off' });
    group.candidates[2].off = true;
    expect(await resolver.resolve(request)).toMatchObject({ outcome: 'unavailable' });
    merged = false;
    expect(await resolver.resolve(request)).toMatchObject({ outcome: 'routed', route: { providerId: 'old-b' } });
  });

  it('routes around a held connection only to selectable members of the configured group', async () => {
    const group = route('order');
    const resolver = make({ routes: [group] }, NOW, id => id === 'a');
    const selection = { type: 'route', id: group.id } as const;
    const request = { selection, context: { scheduled: true } };
    expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'routed', route: { providerId: 'a' } });
    expect(await resolver.resolve(request)).toMatchObject({ outcome: 'routed', route: { providerId: 'b' } });
    group.candidates[1].off = true;
    expect(await resolver.resolve(request)).toMatchObject({ outcome: 'unavailable' });
  });

  it('evaluates local and remote plugin engine (acp) candidates with availability, effort, and disabled-model rules', async () => {
    const DSH = 'acp-plugin:dsh-acp:dsh';
    const AGY = 'acp-plugin:agy-acp:agy';
    const acpGroup: ModelGroupsConfig = {
      routes: [
        {
          id: 'r-acp',
          name: '插件路线',
          strategy: 'order',
          effort: 'high',
          candidates: [
            { agentKind: 'acp', providerId: DSH, model: 'deepseek-v4' },
            { agentKind: 'acp', providerId: AGY, model: 'gemini-3-pro', agentDeviceId: 'studio' },
          ],
        },
      ],
    };
    const resolver = createModelGroupResolver({
      config: () => acpGroup,
      views: async () => [],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      pluginEngines: () => [
        {
          key: 'dsh-acp:dsh',
          providerId: DSH,
          ghostId: 'dsh-acp',
          harnessId: 'dsh',
          name: 'DeepSeek Harness',
          availability: { state: 'available' },
          suspended: true,
          models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['high'] }],
          permissionModes: [{ id: 'ask' }],
          defaultPermissionMode: 'ask',
        } as never,
      ],
      remotePluginEngines: async (deviceId) =>
        deviceId === 'studio'
          ? [
              {
                key: 'agy-acp:agy',
                providerId: AGY,
                ghostId: 'agy-acp',
                harnessId: 'agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                remoteUse: { supported: true, enabled: true },
                models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high'] }],
                reportedModelDetails: [{ modelId: 'gemini-3-pro', imageInput: true }],
                permissionModes: [{ id: 'ask' }],
                defaultPermissionMode: 'ask',
              } as never,
            ]
          : [],
      locations: async () => ({ locations: [{ agentDeviceId: 'studio' }] }),
      scope: () => 'owner',
      now: () => NOW,
    });

    const resolved = await resolver.resolve({ selection: { type: 'route', id: 'r-acp' }, context: { hasImages: true } });
    expect(resolved).toMatchObject({
      outcome: 'routed',
      route: {
        agentKind: 'acp',
        providerId: AGY,
        model: 'gemini-3-pro',
        agentDeviceId: 'studio',
        effort: 'high',
      },
      modelName: 'Gemini 3 Pro',
      sourceName: 'Antigravity',
    });
    expect(resolved.trace[0]).toMatchObject({ state: 'skipped', why: 'unavailable' });
  });

  it.each([
    {
      label: 'known vision model without live details stays on ACP on image turn',
      modelId: 'gemini-4-neon',
      reported: undefined,
      expectedAcceptsImage: true,
      expectedTurnAction: 'keep' as const,
      expectedImageExceptionProvider: 'acp-plugin:agy-acp:agy',
    },
    {
      label: 'known no-vision model without live details switches to vision source on image turn',
      modelId: 'deepseek-v4-pro',
      reported: undefined,
      expectedAcceptsImage: false,
      expectedTurnAction: 'switch' as const,
      expectedImageExceptionProvider: 'vision-gateway',
    },
    {
      label: 'text-only GPT OSS effort variant yields to the vision source on first and later image turns',
      modelId: 'gpt-oss-120b-medium',
      reported: undefined,
      expectedAcceptsImage: false,
      expectedTurnAction: 'switch' as const,
      expectedImageExceptionProvider: 'vision-gateway',
    },
    {
      label: 'unknown model without live details is unknown (not forced off on image turn, yields to vision exception)',
      modelId: 'e2e-fast',
      reported: undefined,
      expectedAcceptsImage: undefined,
      expectedTurnAction: 'keep' as const,
      expectedImageExceptionProvider: 'vision-gateway',
    },
    {
      label: 'live reported imageInput=false overrides known vision model name',
      modelId: 'gemini-4-neon',
      reported: [{ modelId: 'gemini-4-neon', imageInput: false }],
      expectedAcceptsImage: false,
      expectedTurnAction: 'switch' as const,
      expectedImageExceptionProvider: 'vision-gateway',
    },
    {
      label: 'live reported imageInput=true overrides unknown model name',
      modelId: 'e2e-fast',
      reported: [{ modelId: 'e2e-fast', imageInput: true }],
      expectedAcceptsImage: true,
      expectedTurnAction: 'keep' as const,
      expectedImageExceptionProvider: 'acp-plugin:agy-acp:agy',
    },
  ])(
    'resolves ACP acceptsImage from live reported details then model-name inference ($label)',
    async ({ modelId, reported, expectedAcceptsImage, expectedTurnAction, expectedImageExceptionProvider }) => {
      const AGY = 'acp-plugin:agy-acp:agy';
      const expertRoute: ModelGroupRoute = {
        id: 'expert',
        name: '专家',
        strategy: 'order',
        candidates: [
          { agentKind: 'acp', providerId: AGY, model: modelId },
          { agentKind: 'cc', providerId: 'vision-gateway', model: 'gemini-3.5-flash' },
        ],
        exceptions: [{ when: { type: 'image' }, use: 'vision' }],
      };
      const groups: ModelGroupsConfig = { routes: [expertRoute] };
      const resolver = createModelGroupResolver({
        config: () => groups,
        views: async () => [
          {
            id: 'vision-gateway',
            name: 'Vision gateway',
            connected: true,
            agents: ['claude-code'],
            routing: { 'claude-code': { enabled: true } },
            models: { 'claude-code': [{ id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', supportsImageInput: true }] },
          } as unknown as ProviderView,
        ],
        agents: () => ['claude-code'],
        harnessInstalled: async () => true,
        quotaWindows: async () => new Map(),
        pluginEngines: () => [
          {
            key: 'agy-acp:agy',
            providerId: AGY,
            ghostId: 'agy-acp',
            harnessId: 'agy',
            name: 'Antigravity',
            availability: { state: 'available' },
            models: [{ id: modelId, displayName: modelId, efforts: ['high'] }],
            ...(reported ? { reportedModelDetails: reported } : {}),
            permissionModes: [{ id: 'default' }],
            defaultPermissionMode: 'default',
          } as never,
        ],
        scope: () => 'owner',
        now: () => NOW,
      });

      const facts = await resolver.candidateFacts(expertRoute);
      expect(facts[0]?.acceptsImage).toBe(expectedAcceptsImage);

      const textOnly = await resolver.resolve({ selection: { type: 'route', id: 'expert' } });
      expect(textOnly).toMatchObject({ outcome: 'routed', route: { providerId: AGY, model: modelId } });

      const resolvedWithImage = await resolver.resolve({
        selection: { type: 'route', id: 'expert' },
        context: { hasImages: true },
      });
      expect(resolvedWithImage).toMatchObject({
        outcome: 'routed',
        route: { providerId: expectedImageExceptionProvider },
      });

      const pickedKey = modelGroupCandidateKey({ agentKind: 'acp', providerId: AGY, model: modelId });
      const turnDecision = await evaluateModelGroupBeforeSend(
        {
          readBinding: () => ({ selection: { type: 'route', id: 'expert' }, pickedKey, at: NOW }),
          config: () => groups,
          candidateFacts: (r, ctx, opts) => resolver.candidateFacts(r, ctx, opts),
          now: () => NOW,
        },
        'sess-1',
        { source: 'desktop', agentKind: 'acp', providerId: AGY, model: modelId },
        { hasImages: true },
      );
      expect(turnDecision.action).toBe(expectedTurnAction);
      if (expectedTurnAction === 'switch') {
        expect(turnDecision).toMatchObject({ cause: 'image-input', target: { providerId: 'vision-gateway', model: 'gemini-3.5-flash' } });
      }
    },
  );

  it('advances rotation only after adoption, not on cancelled picks or previews (#10240)', async () => {
    const resolver = make();
    const selection = { type: 'route', id: 'r1' } as const;
    const first = await resolver.resolve({ selection });
    const cancelled = await resolver.resolve({ selection });
    expect(cancelled).toMatchObject({ outcome: 'routed', route: { providerId: 'a' } });
    expect(resolver.commit(first.decisionId!)).toBe(true);
    expect(resolver.commit(first.decisionId!)).toBe(false);
    const preview = await resolver.resolve({ selection, dryRun: true });
    expect(preview.decisionId).toBeUndefined();
    const second = await resolver.resolve({ selection });
    expect([first, preview, second].map((r) => r.outcome === 'routed' && r.route.providerId)).toEqual(['a', 'b', 'b']);
    resolver.commit(second.decisionId!);
    const third = await resolver.resolve({ selection });
    expect(third).toMatchObject({ outcome: 'routed', route: { providerId: 'a' }, sourceName: 'ChatGPT Pro', modelName: 'GPT-5.6' });
    expect(third.trace[2]).toMatchObject({ why: 'unavailable' });
  });

  it('judges a source by the next member its own computer group or account pool would use', async () => {
    const selection = { type: 'route', id: 'r1' } as const;
    const base = {
      config: () => ({ routes: [route('expiring')] }),
      views: async () => [view('a', 'ChatGPT Pro'), view('b', 'ChatGPT Plus', true)],
      agents: () => ['codex'] as const,
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([['a', [week(26, 100)]], ['b', [week(39, 20)]]]),
      scope: () => 'owner',
      now: () => NOW,
    };
    expect(await createModelGroupResolver(base).resolve({ selection })).toMatchObject({ route: { providerId: 'b' } });
    const asked: string[] = [];
    const inner = (b: { limited: boolean; fiveHourTight: boolean }) => createModelGroupResolver({ ...base,
      innerQuota: async ({ providerId }) => {
        asked.push(providerId);
        return providerId === 'b' ? { ...b, urgency: 5, headroom: 10 } : null;
      } });
    expect(await inner({ limited: true, fiveHourTight: false }).resolve({ selection })).toMatchObject({ route: { providerId: 'a' } });
    expect(await inner({ limited: false, fiveHourTight: true }).resolve({ selection })).toMatchObject({ route: { providerId: 'a' } });
    expect(asked).toEqual(expect.arrayContaining(['a', 'b']));
  });

  it('records only committed results and rejects expired or other-account receipts', async () => {
    let scope = 'one';
    let now = NOW;
    const history: ModelGroupResolveResult[] = [];
    const resolver = createModelGroupResolver({
      config: () => config, views: async () => [view('a', 'A'), view('b', 'B')],
      agents: () => ['codex'], harnessInstalled: async () => true,
      quotaWindows: async () => new Map(), scope: () => scope, now: () => now,
      recordDecision: (_selection, result) => { history.push(result); },
    });
    const request = { selection: { type: 'route', id: 'r1' } } as const;
    const cancelled = await resolver.resolve(request);
    const adopted = await resolver.resolve(request);
    expect(history).toEqual([]);
    expect(resolver.commit(adopted.decisionId!)).toBe(true);
    expect(resolver.commit(adopted.decisionId!)).toBe(false);
    expect(history).toHaveLength(1);
    scope = 'two';
    expect(resolver.commit(cancelled.decisionId!)).toBe(false);
    const expired = await resolver.resolve(request);
    now += 60 * 60_000 + 1;
    expect(resolver.commit(expired.decisionId!)).toBe(false);
    expect(history).toHaveLength(1);
    const fallback = await resolver.resolve({ selection: { type: 'route', id: 'missing' } });
    expect(resolver.commit(fallback.decisionId!)).toBe(true);
    expect(history[1].outcome).toBe('missing');
  });

  it.each([
    ['Claude Fable', 'claude-fable-5', '我的主力', 'b'],
    ['Fable 5', 'claude-fable-5', 'Fable', 'b'],
    ['Opus', 'claude-fable-5', 'Fable 5', 'a'],
  ] as const)('applies a model-scoped window %s to model %s named %s', async (label, modelId, modelName, picked) => {
    const claude = (id: string) => ({
      id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: modelId, name: modelName, mode: 'chat', efforts: [] }] },
    }) as unknown as ProviderView;
    const groups: ModelGroupsConfig = {
      routes: [{ id: 'r1', name: 'R', strategy: 'order', candidates: [
        { agentKind: 'codex', providerId: 'a', model: modelId }, { agentKind: 'codex', providerId: 'b', model: modelId },
      ] }],
    };
    const resolver = createModelGroupResolver({
      config: () => groups,
      views: async () => [claude('a'), claude('b')],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([['a', [week(10, 100), { ...week(100, 100), scopedTo: label }]], ['b', [week(10, 100)]]]),
      scope: () => 'owner',
      now: () => NOW,
    });
    expect(await resolver.resolve({ selection: { type: 'route', id: 'r1' } })).toMatchObject({ outcome: 'routed', route: { providerId: picked } });
  });

  it('reports a deleted selection as missing so the task keeps the user\'s own model', async () => {
    expect((await make().resolve({ selection: { type: 'route', id: 'gone' } })).outcome).toBe('missing');
  });

  const at = (hour: number) => new Date(2026, 10, 11, hour, 30).getTime();
  const hoursConfig = (exceptions: ModelGroupRoute['exceptions'], back?: ModelGroupRoute['exceptions']): ModelGroupsConfig => ({
    routes: [
      { ...route('order'), exceptions },
      { id: 'r2', name: '省着用', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'b', model: 'gpt' }], ...(back ? { exceptions: back } : {}) },
    ],
  });
  const toR2 = (from: number, to: number) => [{ when: { type: 'hours', from, to }, use: { type: 'route', routeId: 'r2' } }] as ModelGroupRoute['exceptions'];

  it.each([
    ['inside a daytime window', 14, toR2(9, 18), 'b'],
    ['outside it', 20, toR2(9, 18), 'a'],
    ['late evening in a window that wraps past midnight', 23, toR2(22, 6), 'b'],
    ['early morning in the same window', 2, toR2(22, 6), 'b'],
    ['when the window points at a deleted route', 23, [{ when: { type: 'hours', from: 22, to: 6 }, use: { type: 'route', routeId: 'gone' } }], 'a'],
  ] as const)('hours exception %s', async (_name, hour, exceptions, providerId) => {
    const result = await make(hoursConfig([...exceptions!]), at(hour)).resolve({ selection: { type: 'route', id: 'r1' } });
    expect(result).toMatchObject({ outcome: 'routed', groupName: '主力编程', route: { providerId } });
    expect(result.outcome === 'routed' ? result.exceptions : null).toEqual(providerId === 'b' ? [{ type: 'hours', viaRouteName: '省着用' }] : undefined);
  });

  it.each([
    ['the route\'s own effort', 20, 'high', undefined, 'high'],
    ['clamped nearest tier when the route effort exceeds target model max', 20, 'xhigh', undefined, 'high'],
    ['the effort of the route an hours exception switched to', 14, 'high', 'low', 'low'],
    ['default medium clamped to target model when switched-to route omits effort', 14, 'high', undefined, 'low'],
  ] as const)('applies %s', async (_name, hour, ownEffort, otherEffort, expected) => {
    const groups = hoursConfig(toR2(9, 18));
    groups.routes[0] = { ...groups.routes[0], effort: ownEffort };
    if (otherEffort) groups.routes[1] = { ...groups.routes[1], effort: otherEffort };
    const result = await make(groups, at(hour)).resolve({ selection: { type: 'route', id: 'r1' } });
    expect(result.outcome).toBe('routed');
    expect(result.outcome === 'routed' ? result.route.effort : 'unrouted').toBe(expected);
  });

  it.each([
    ['source effort over route effort', 'high', 'low', undefined, 'low'],
    ['clamped source effort when source exceeds target model max', 'low', 'xhigh', undefined, 'high'],
    ['route effort when source omits effort', 'high', undefined, undefined, 'high'],
    ['source effort when unnormalized route omits effort', undefined, 'high', undefined, 'high'],
    ['the task effort over both source effort and route effort', 'low', 'low', { effort: 'high', taskEffort: true }, 'high'],
    ['the task effort overriding higher source effort downwards', 'high', 'high', { effort: 'low', taskEffort: true }, 'low'],
    ['nearest supported tier when the task effort exceeds target model max', 'high', 'low', { effort: 'xhigh', taskEffort: true }, 'high'],
    ['nearest supported tier when the task effort is below target model min', 'high', 'high', { effort: 'minimal', taskEffort: true }, 'low'],
    ['route default instead of unflagged context effort', undefined, undefined, { effort: 'high' }, 'low'],
  ] as const)('prefers %s', async (_name, routeEffort, sourceEffort, context, expected) => {
    const groups = hoursConfig(toR2(9, 18));
    const own = groups.routes[0]!;
    groups.routes[0] = {
      ...own,
      ...(routeEffort ? { effort: routeEffort } : {}),
      candidates: own.candidates.map((candidate, i) => (i === 0 && sourceEffort ? { ...candidate, effort: sourceEffort } : candidate)),
    };
    const result = await make(groups, at(20)).resolve({
      selection: { type: 'route', id: 'r1' },
      ...(context ? { context: { ...context } } : {}),
    });
    expect(result).toMatchObject({ outcome: 'routed', route: { providerId: 'a' } });
    expect(result.outcome === 'routed' ? result.route.effort : 'unrouted').toBe(expected);
  });

  it('clamps route, source, and task effort across vendor equivalents, propagates merged row effort, and keeps merged routes unforced', () => {
    const baseRoute = { effort: 'low' };
    const baseCandidate = { effort: 'low' };
    expect(resolveModelGroupCandidateEffort(baseRoute, baseCandidate, ['low', 'medium', 'high', 'max'], { effort: 'xhigh', taskEffort: true })).toBe('max');
    expect(resolveModelGroupCandidateEffort(baseRoute, baseCandidate, ['low', 'medium', 'high', 'xhigh'], { effort: 'max', taskEffort: true })).toBe('xhigh');
    expect(resolveModelGroupCandidateEffort(baseRoute, baseCandidate, ['low', 'high'], { effort: 'medium', taskEffort: true })).toBe('low');
    expect(resolveModelGroupCandidateEffort(baseRoute, baseCandidate, [], { effort: 'xhigh', taskEffort: true })).toBeUndefined();
    expect(resolveModelGroupCandidateEffort({ effort: 'low' }, { effort: 'xhigh' }, ['low', 'medium', 'high', 'max'])).toBe('max');
    expect(resolveModelGroupCandidateEffort({ effort: 'high' }, { effort: 'low' }, ['low', 'medium', 'high', 'max'])).toBe('low');
    expect(resolveModelGroupCandidateEffort({ effort: 'xhigh' }, {}, ['low', 'medium', 'high', 'max'])).toBe('max');
    expect(resolveModelGroupCandidateEffort({ effort: 'max' }, {}, ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh');
    expect(resolveModelGroupCandidateEffort({ effort: 'xhigh' }, {}, [])).toBeUndefined();
    expect(resolveModelGroupCandidateEffort({ effort: 'bogus' }, {}, ['low', 'medium', 'high', 'max'])).toBe('medium');
    expect(resolveModelGroupCandidateEffort({ effort: 'high' }, { effort: 'bogus' }, ['low', 'medium', 'high', 'max'])).toBe('high');
    expect(resolveModelGroupCandidateEffort({ effort: 'high' }, {}, ['low', 'medium', 'high', 'max'], { effort: 'bogus', taskEffort: true })).toBe('high');
    expect(resolveModelGroupCandidateEffort({ effort: 'ultra' }, {}, ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh');
    expect(resolveModelGroupCandidateEffort({ effort: 'minimal' }, {}, ['low', 'medium', 'high'])).toBe('low');
    const expanded = { parent: { id: 'auto:openai', name: 'OpenAI' } };
    expect(resolveModelGroupCandidateEffort(expanded, {}, ['low', 'medium', 'high'], { effort: 'high' })).toBe('high');
    expect(resolveModelGroupCandidateEffort(expanded, {}, ['low', 'medium', 'high'])).toBeUndefined();

    const mergedCustomRoute: ModelGroupRoute = {
      id: 'custom-merged',
      name: 'Expert',
      strategy: 'order',
      effort: 'medium',
      candidates: [{
        agentKind: 'cc',
        providerId: 'a',
        model: 'opus',
        effort: 'max',
        merged: { id: 'auto:anthropic', model: 'opus' },
      }],
    };
    const mergedCfg: Pick<ModelGroupsConfig, 'routes' | 'sourceRoutes'> = {
      sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', strategy: 'order', sources: [{ providerId: 'a' }, { providerId: 'b' }] }],
      routes: [
        mergedCustomRoute,
        {
          id: 'src:auto:anthropic|opus',
          name: 'Opus',
          strategy: 'order',
          parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
          candidates: [
            { agentKind: 'cc', providerId: 'a', model: 'opus' },
            { agentKind: 'cc', providerId: 'b', model: 'opus' },
          ],
        },
      ],
    };
    const expandedCustom = expandMergedSources(mergedCustomRoute, mergedCfg);
    expect(expandedCustom.candidates.map((item) => item.effort)).toEqual(['max', 'max']);
    expect(modelGroupCandidateEffort(expandedCustom, expandedCustom.candidates[0]!)).toBe('max');
    expect(resolveModelGroupCandidateEffort(expandedCustom, expandedCustom.candidates[0]!, ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh');
    expect(resolveModelGroupCandidateEffort(expandedCustom, expandedCustom.candidates[0]!, ['low', 'medium', 'high', 'max'], { effort: 'low', taskEffort: true })).toBe('low');
  });

  it.each([
    ['route only', 'high', [undefined, undefined], undefined, 'high', 'high'],
    ['mixed per-source override', 'high', ['low', undefined], undefined, 'high', null],
    ['all enabled sources override to same effort', 'high', ['xhigh', 'xhigh'], undefined, 'high', 'xhigh'],
    ['disabled differing source ignored for uniform check', 'high', ['low!', undefined], undefined, 'high', 'high'],
    ['legacy uniform candidates when route omits effort', undefined, ['low', 'low'], undefined, 'low', 'low'],
    ['legacy differing candidates when route omits effort', undefined, ['low', 'high'], undefined, DEFAULT_MODEL_GROUP_EFFORT, null],
    ['skips disabled legacy candidate and falls back to default medium', undefined, ['low!', undefined], undefined, DEFAULT_MODEL_GROUP_EFFORT, DEFAULT_MODEL_GROUP_EFFORT],
    ['expanded merged provider route without effort returns null', undefined, [undefined], { id: 'auto:openai', name: 'OpenAI' }, null, null],
  ] as const)('resolves route & uniform effort when %s', (_name, routeEffort, sources, parent, expectedRoute, expectedUniform) => {
    const candidateRoute = {
      ...(routeEffort ? { effort: routeEffort } : {}),
      ...(parent ? { parent } : {}),
      candidates: sources.map((effort, i) => ({
        agentKind: 'codex' as const, providerId: `p${i}`, model: 'gpt',
        ...(effort ? { effort: effort.replace('!', '') } : {}),
        ...(effort?.endsWith('!') ? { off: true } : {}),
      })),
    };
    expect(modelGroupRouteEffort(candidateRoute)).toBe(expectedRoute);
    expect(modelGroupUniformEffort(candidateRoute)).toBe(expectedUniform);
  });

  it('preserves sanitized per-source effort, migrates uniform legacy route effort, and defaults missing custom route effort', () => {
    const saved = normalizeModelGroupsConfig({
      routes: [
        {
          ...route('order'),
          candidates: [
            { agentKind: 'cc', providerId: 'a', model: 'claude', effort: 'ultra', off: true },
            { agentKind: 'codex', providerId: 'b', model: 'gpt', effort: 'low' },
            { agentKind: 'codex', providerId: 'api', model: 'gpt', effort: 'bogus' },
          ],
        },
        {
          id: 'r-uniform-legacy',
          name: '一致旧配置',
          strategy: 'order',
          candidates: [
            { agentKind: 'cc', providerId: 'a', model: 'claude', effort: 'high' },
            { agentKind: 'codex', providerId: 'b', model: 'gpt', effort: 'high' },
          ],
        },
        { id: 'r-default', name: '默认中档', strategy: 'order', candidates: [] },
        {
          id: 'src:auto:openai|gpt',
          name: 'GPT',
          strategy: 'order',
          parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'a', model: 'gpt' }],
        },
      ],
    });
    expect(saved.routes[0]!.effort).toBe(DEFAULT_MODEL_GROUP_EFFORT);
    expect(saved.routes[0]!.candidates.map((candidate) => candidate.effort)).toEqual(['max', 'low', undefined]);
    expect(saved.routes[1]!.effort).toBe('high');
    expect(saved.routes[1]!.candidates.map((candidate) => candidate.effort)).toEqual(['high', 'high']);
    expect(saved.routes[2]!.effort).toBe(DEFAULT_MODEL_GROUP_EFFORT);
    expect(saved.routes[3]!.effort).toBeUndefined();
  });

  it('reads a config and a selection saved before modes were merged into routes', async () => {
    const saved = normalizeModelGroupsConfig({
      routes: [{ ...route('order'), effort: 'high' }],
      modes: [{ id: 'm1', name: '深入', target: { type: 'route', routeId: 'r1' }, effort: 'high' }],
    });
    expect(saved).toEqual({ routes: [{ ...route('order'), effort: 'high' }] });
    expect(sanitizeModelGroupSelection({ type: 'mode', id: 'm1' })).toBeNull();
    const old = { type: 'mode', id: 'r1' } as unknown as ModelGroupSelection;
    expect((await make(saved).resolve({ selection: old })).outcome).toBe('missing');
  });

  it('drops a reroute that loops back and picks from the original route', async () => {
    const back = [{ when: { type: 'hours', from: 0, to: 23 }, use: { type: 'route', routeId: 'r1' } }] as ModelGroupRoute['exceptions'];
    const result = await make(hoursConfig(toR2(0, 23), back), at(10)).resolve({ selection: { type: 'route', id: 'r1' } });
    expect(result).toMatchObject({ outcome: 'routed', route: { providerId: 'a' } });
    expect(result.outcome === 'routed' && 'exceptions' in result).toBe(false);
  });

  it('requires an available vision source before comparing automatic tiers for images', async () => {
    const auto = route('expiring');
    auto.candidates[1] = { ...auto.candidates[1], tier: 'secondary' };
    const resolver = make({ routes: [auto] });
    const selection = { type: 'route', id: 'r1' } as const;
    expect(await resolver.resolve({ selection })).toMatchObject({ route: { providerId: 'a' } });
    expect(await resolver.resolve({ selection, context: { hasImages: true } }))
      .toMatchObject({ route: { providerId: 'b' }, exceptions: [{ type: 'image' }] });
    const exhausted = pickModelGroupCandidate(auto, [
      fact(null), { ...fact([week(100, 12)]), acceptsImage: true }, fact(null, false),
    ], { now: NOW, needsImage: true });
    expect(exhausted).toMatchObject({ index: 0, image: 'fallback' });
  });

  it('uses the image exception only when the first message has images', async () => {
    const groups = hoursConfig([{ when: { type: 'image' }, use: 'vision' }]);
    const selection = { type: 'route', id: 'r1' } as const;
    expect(await make(groups).resolve({ selection })).toMatchObject({ route: { providerId: 'a' } });
    const withImage = await make(groups).resolve({ selection, context: { hasImages: true } });
    expect(withImage).toMatchObject({ route: { providerId: 'b' }, exceptions: [{ type: 'image' }] });
    expect(withImage.trace[0]).toMatchObject({ state: 'skipped', why: 'noVision' });
  });

  it('saves only well-formed exceptions that point at another existing route', () => {
    const saved = normalizeModelGroupsConfig({
      routes: [{
        ...route('order'),
        exceptions: [
          { when: { type: 'image' }, use: 'vision' },
          { when: { type: 'image' }, use: 'vision' },
          { when: { type: 'hours', from: 22, to: 6 }, use: { type: 'route', routeId: 'r2' } },
          { when: { type: 'hours', from: 8, to: 8 }, use: { type: 'route', routeId: 'r2' } },
          { when: { type: 'hours', from: 22, to: 24 }, use: { type: 'route', routeId: 'r2' } },
          { when: { type: 'hours', from: 1, to: 2 }, use: { type: 'route', routeId: 'r1' } },
          { when: { type: 'hours', from: 1, to: 2 }, use: { type: 'route', routeId: 'gone' } },
          { when: { type: 'speed' } },
        ],
      }, { id: 'r2', name: '省着用', strategy: 'cheapest', candidates: [] }],
    });
    expect(saved.routes[0].exceptions).toEqual([
      { when: { type: 'image' }, use: 'vision' },
      { when: { type: 'hours', from: 22, to: 6 }, use: { type: 'route', routeId: 'r2' } },
    ]);
    expect(saved.routes[1]).toEqual({ id: 'r2', name: '省着用', strategy: 'cheapest', effort: 'medium', candidates: [] });
  });
});

describe('createModelGroupResolver with sources on other computers', () => {
  afterEach(() => { vi.useRealTimers(); });

  const view = (id: string, name: string) => ({
    id, name, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'GPT-5.6', mode: 'chat', efforts: ['low', 'high'] }] },
  }) as unknown as ProviderView;
  const REMOTE = { agentKind: 'codex', providerId: 'a', model: 'gpt', agentDeviceId: 'dev-2' } as const;
  const groups = (strategy: ModelGroupRoute['strategy'], candidates: ModelGroupRoute['candidates'], effort?: string): ModelGroupsConfig =>
    ({ routes: [{ id: 'r1', name: '两台电脑', strategy, candidates, ...(effort ? { effort } : {}) }] });
  const make = (config: ModelGroupsConfig, overrides: Partial<Parameters<typeof createModelGroupResolver>[0]> = {}) => {
    const deps = {
      config: () => config,
      views: async () => [view('a', 'ChatGPT Pro'), view('b', 'API')],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map<string, ModelGroupTraceQuota[]>(),
      scope: () => 'owner',
      now: () => NOW,
      locations: vi.fn(async () => ({ locations: [{ agentDeviceId: 'dev-2' }] })),
      remoteViews: vi.fn(async () => ({ views: [view('a', 'Studio 上的 ChatGPT')], stale: false })),
      ...overrides,
    };
    return { deps, resolver: createModelGroupResolver(deps) };
  };
  const selection = { type: 'route', id: 'r1' } as const;

  it.each(['dev-2', 'share:fixture'])('reads closed remote source %s only for a continuing task', async agentDeviceId => {
    const remote = { ...REMOTE, agentDeviceId, off: true };
    const route = groups('weighted', [remote]).routes[0];
    const remoteViews = vi.fn(async () => ({ views: [{ ...view('a', 'Remote'), remoteInvocationEnabled: true }], stale: false }));
    const { resolver } = make({ routes: [route] }, {
      locations: async () => ({ locations: [{ agentDeviceId }] }), remoteViews,
    });
    expect(await resolver.candidateFacts(route)).toEqual([expect.objectContaining({ available: false })]);
    expect(remoteViews).not.toHaveBeenCalled();
    expect(await resolver.candidateFacts(route, undefined, { continuingSourceKey: modelGroupCandidateKey(remote) }))
      .toEqual([expect.objectContaining({ available: true })]);
    expect(remoteViews).toHaveBeenCalledWith(agentDeviceId);
  });

  it.each([
    { usedPercent: 100, outcome: 'unavailable', state: 'skipped', why: 'limited' },
    { usedPercent: 42, outcome: 'routed', state: 'picked', why: 'only' },
  ])('only routes to a same-account remote subscription with quota ($usedPercent%)', async ({ usedPercent, outcome, state, why }) => {
    const subscription = { ...view('a', 'Remote subscription'), auth: { method: 'oauth' as const, native: 'codex' as const } };
    const { resolver } = make(groups('order', [REMOTE]), {
      remoteViews: async () => ({ views: [subscription], stale: false }),
      quotaWindows: async () => new Map([[modelGroupQuotaKey(REMOTE.agentDeviceId, REMOTE.providerId), [week(usedPercent, 10)]]]),
    });
    const result = await resolver.resolve({ selection });
    expect(result).toMatchObject({ outcome, trace: [expect.objectContaining({ state, why, agentDeviceId: REMOTE.agentDeviceId })] });
  });

  it('keeps the local recovery choice even when a remote subscription would reset first', async () => {
    const local = { agentKind: 'codex', providerId: 'b', model: 'gpt' } as const;
    const subscription = { ...view('a', 'Remote subscription'), auth: { method: 'oauth' as const, native: 'codex' as const } };
    const { resolver } = make(groups('order', [REMOTE, local]), {
      remoteViews: async () => ({ views: [subscription], stale: false }),
      quotaWindows: async () => new Map([[modelGroupQuotaKey(REMOTE.agentDeviceId, REMOTE.providerId), [week(100, 10)]], ['b', [week(100, 30)]]]),
    });
    expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'routed', route: local });
  });

  it.each([true, false])('preserves the remotely granted saved alias (dryRun=%s)', async (dryRun) => {
    const alias = { ...view('a', 'Old connection'), subscriptionPoolAlias: true as const,
      subscriptionPoolTarget: 'pool', remoteInvocationEnabled: true };
    const { resolver } = make(groups('order', [REMOTE]), {
      remoteViews: async () => ({ views: [alias], stale: false }),
    });
    expect(await resolver.resolve({ selection, dryRun })).toMatchObject({
      outcome: 'routed', route: REMOTE,
    });
    const { resolver: executor } = make(groups('order', [{ agentKind: 'codex', providerId: 'a', model: 'gpt' }]), {
      views: async () => [alias, view('pool', 'Pool')],
      remoteInvocable: (id) => id === alias.id,
    });
    expect(await executor.resolve({ selection, dryRun, remoteInvocableOnly: true })).toMatchObject({
      outcome: 'routed', route: { providerId: 'a' },
    });
  });

  it('runs the task where the picked source is, judged by that computer\'s catalog rather than local installs', async () => {
    const { resolver } = make(groups('order', [REMOTE, { agentKind: 'codex', providerId: 'b', model: 'gpt' }], 'high'),
      { harnessInstalled: async (_agent, agentDeviceId) => agentDeviceId === 'dev-2' });
    const result = await resolver.resolve({ selection });
    expect(result).toMatchObject({
      outcome: 'routed',
      route: { agentKind: 'codex', providerId: 'a', model: 'gpt', agentDeviceId: 'dev-2', effort: 'high' },
      sourceName: 'Studio 上的 ChatGPT',
    });
    expect(result.trace[0]).toMatchObject({ state: 'picked', agentDeviceId: 'dev-2' });
    expect(result.trace[1]).toMatchObject({ why: 'unavailable' });
    expect(result.trace[1]).not.toHaveProperty('agentDeviceId');
  });

  it.each([
    ['the computer is not selectable now (offline or share revoked)', { locations: async () => ({ locations: [] }) }],
    ['reading its catalog fails', { remoteViews: async () => { throw new Error('NOT_CONNECTED'); } }],
    ['only a stale copy of its catalog comes back', { remoteViews: async () => ({ views: [view('a', 'Studio 上的 ChatGPT')], stale: true }) }],
    ['its catalog lists the model but that computer has no engine installed', { harnessInstalled: async (_agent: string, agentDeviceId?: string) => !agentDeviceId }],
  ] as const)('moves on when %s', async (_name, overrides) => {
    const { resolver } = make(groups('order', [REMOTE, { agentKind: 'codex', providerId: 'b', model: 'gpt' }]), overrides);
    const result = await resolver.resolve({ selection });
    expect(result).toMatchObject({ outcome: 'routed', route: { providerId: 'b' } });
    expect(result.outcome === 'routed' && 'agentDeviceId' in result.route).toBe(false);
    expect(result.trace[0]).toMatchObject({ state: 'skipped', why: 'unavailable', agentDeviceId: 'dev-2' });
  });

  it('does not wait past the time limit for a computer that never answers, and keeps the user\'s model when nothing else is left', async () => {
    vi.useFakeTimers();
    const { resolver } = make(groups('order', [REMOTE]), { remoteViews: () => new Promise<{ views: ProviderView[]; stale: boolean }>(() => undefined) });
    const pending = resolver.resolve({ selection });
    await vi.advanceTimersByTimeAsync(MODEL_GROUP_REMOTE_WAIT_MS);
    expect(await pending).toMatchObject({ outcome: 'unavailable', trace: [{ why: 'unavailable', agentDeviceId: 'dev-2' }] });
  });

  it('treats the same connection ID on two computers as two sources and never lends local quota to the remote one', async () => {
    const local = { agentKind: 'codex', providerId: 'a', model: 'gpt' } as const;
    const saved = normalizeModelGroupsConfig(groups('expiring', [local, REMOTE]));
    expect(saved.routes[0].candidates).toEqual([local, REMOTE]);
    expect(modelGroupCandidateKey(local)).toBe('codex\u0000a\u0000gpt');
    expect(modelGroupCandidateKey(REMOTE)).not.toBe(modelGroupCandidateKey(local));
    const { resolver } = make(saved, { quotaWindows: async () => new Map([['a', [week(100, 30)]]]) });
    const result = await resolver.resolve({ selection });
    expect(result).toMatchObject({ outcome: 'routed', route: { agentDeviceId: 'dev-2' } });
    expect(result.trace[0]).toMatchObject({ why: 'limited' });
    expect(result.trace[1]).toMatchObject({ state: 'picked', quota: null });
    const own = make(saved, { quotaWindows: async () => new Map([['a', [week(100, 30)]], [modelGroupQuotaKey('dev-2', 'a'), [week(100, 10)]]]) });
    expect((await own.resolver.resolve({ selection })).trace[1]).toMatchObject({ state: 'picked', why: 'soonest', limitedUntilMs: NOW + 10 * HOUR });
  });

  it('picks only at the running task\'s location when one is given', async () => {
    const local = { agentKind: 'codex', providerId: 'b', model: 'gpt' } as const;
    const { deps, resolver } = make(groups('order', [REMOTE, local]));
    const here = await resolver.resolve({ selection, location: { agentDeviceId: null } });
    expect(here).toMatchObject({ outcome: 'routed', route: { providerId: 'b' } });
    expect(here.outcome === 'routed' && 'agentDeviceId' in here.route).toBe(false);
    expect(deps.remoteViews).not.toHaveBeenCalled();
    const there = await resolver.resolve({ selection, location: { agentDeviceId: 'dev-2' } });
    expect(there).toMatchObject({ outcome: 'routed', route: { providerId: 'a', agentDeviceId: 'dev-2' } });
  });

  it('keeps a read-only pick on this computer even when the request names another location', async () => {
    const local = { agentKind: 'codex', providerId: 'b', model: 'gpt' } as const;
    const { resolver } = make(groups('order', [REMOTE, local]));
    expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'routed', route: { agentDeviceId: 'dev-2' } });
    const readOnly = await resolver.resolve({ selection, location: { agentDeviceId: 'dev-2' } }, { readOnlyLocal: true });
    expect(readOnly).toMatchObject({ outcome: 'routed', route: { providerId: 'b' } });
    expect(readOnly.outcome === 'routed' && 'agentDeviceId' in readOnly.route).toBe(false);
    const onlyRemote = make(groups('order', [REMOTE]));
    expect(await onlyRemote.resolver.resolve({ selection }, { readOnlyLocal: true })).not.toMatchObject({ outcome: 'routed' });
  });

  it('skips a hidden local model for a restricted preview without changing ordinary group selection', async () => {
    const saved = { agentKind: 'codex', providerId: 'a', model: 'gpt' } as const;
    const fallback = { ...saved, providerId: 'b' };
    const { deps, resolver } = make(groups('order', [REMOTE, saved, fallback]));
    const request = { selection, dryRun: true };
    expect(await resolver.resolve(request, { readOnlyLocal: true })).toMatchObject({ outcome: 'routed', route: saved });
    const restricted = await resolver.resolve(request, { readOnlyLocal: true, acceptLocalModel: view => view.id === 'b' });
    expect(restricted).toMatchObject({ outcome: 'routed', route: fallback });
    expect(restricted).not.toHaveProperty('decisionId');
    expect(deps.remoteViews).not.toHaveBeenCalled();
    expect(await resolver.resolve(request, { readOnlyLocal: true, acceptLocalModel: () => false })).toMatchObject({ outcome: 'unavailable' });
  });

  it('uses only remote-callable connections when another computer runs the agent here', async () => {
    const local = { agentKind: 'codex', providerId: 'b', model: 'gpt' } as const;
    const { resolver } = make(groups('order', [local, { agentKind: 'codex', providerId: 'a', model: 'gpt' }]),
      { remoteInvocable: (providerId: string) => providerId === 'a' });
    const plain = await resolver.resolve({ selection, location: { agentDeviceId: null } });
    expect(plain).toMatchObject({ outcome: 'routed', route: { providerId: 'b' } });
    const forRemote = await resolver.resolve({ selection, location: { agentDeviceId: null }, remoteInvocableOnly: true });
    expect(forRemote).toMatchObject({ outcome: 'routed', route: { providerId: 'a' } });
    expect(forRemote.trace[0]).toMatchObject({ state: 'skipped', why: 'unavailable' });
  });

  it('keeps a candidate saved without a location on this computer and reads nothing elsewhere', async () => {
    const saved = normalizeModelGroupsConfig({ routes: [{ id: 'r1', name: '旧路线', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'a', model: 'gpt' }] }] });
    const { deps, resolver } = make(saved);
    const result = await resolver.resolve({ selection });
    expect(result).toMatchObject({ outcome: 'routed', route: { providerId: 'a' }, sourceName: 'ChatGPT Pro' });
    expect(result.outcome === 'routed' && 'agentDeviceId' in result.route).toBe(false);
    expect(deps.locations).not.toHaveBeenCalled();
    expect(deps.remoteViews).not.toHaveBeenCalled();
  });
});

describe('strategies added on 2026-11-21', () => {
  const key = (providerId: string) => `codex\u0000${providerId}\u0000gpt`;

  it.each([
    ['keeps the last source while it still has quota, even when an earlier one has more', 'b', FACTS, 1, 'drain'],
    ['moves on to the next one only after the last one runs out', 'b', [FACTS[0], fact([week(100, 20)]), fact(null)], 2, 'drainNext'],
    ['wraps to the start when the last one was at the end of the list', 'api', [FACTS[0], FACTS[1], fact(null, false)], 0, 'drainNext'],
    ['starts with the first usable source when nothing was used before', undefined, FACTS, 0, 'drain'],
  ] as const)('drain %s', (_name, last, facts, index, why) => {
    const picked = pickModelGroupCandidate(route('drain'), facts, { now: NOW, lastPickedKey: last ? key(last) : null });
    expect(picked.index).toBe(index);
    expect(picked.trace[index]).toMatchObject({ state: 'picked', why });
  });

  it('headroom picks the largest share left, by the weekly window when there is one, and says how much is left', () => {
    const facts = [fact([week(26, 100), fiveHour(90, 2)]), fact([week(39, 20)]), fact(null)];
    const picked = pickModelGroupCandidate(route('headroom'), facts, { now: NOW });
    expect(picked.index).toBe(0);
    expect(picked.trace[0]).toMatchObject({ why: 'headroom', quota: { usedPercent: 26, windowMs: WEEK } });
    const short = pickModelGroupCandidate(route('headroom'), [fact([fiveHour(50, 2)]), fact([fiveHour(20, 2)]), fact([fiveHour(20, 1)])], { now: NOW });
    expect(short.index).toBe(1);
    const unknown = pickModelGroupCandidate(route('headroom'), [fact(null), fact(null), fact(null)], { now: NOW });
    expect(unknown.trace[0]).toMatchObject({ state: 'picked', why: 'order' });
  });

  it('weighted interleaves new tasks by weight and only counts picks that were adopted', async () => {
    const groups: ModelGroupsConfig = { routes: [{ id: 'r1', name: 'R', strategy: 'weighted', candidates: [
      { agentKind: 'codex', providerId: 'a', model: 'gpt', weight: 3 },
      { agentKind: 'codex', providerId: 'b', model: 'gpt' },
      { agentKind: 'codex', providerId: 'api', model: 'gpt', weight: 1000 },
    ] }] };
    const view = (id: string) => ({
      id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
    }) as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config: () => groups, views: async () => [view('a'), view('b')], agents: () => ['codex'],
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const selection = { type: 'route', id: 'r1' } as const;
    const picks: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      await resolver.resolve({ selection, dryRun: true });
      await resolver.resolve({ selection });
      const adopted = await resolver.resolve({ selection });
      resolver.commit(adopted.decisionId!);
      if (adopted.outcome === 'routed') picks.push(adopted.route.providerId);
    }
    expect(picks.join('')).toBe('aabaaaba');
    expect(picks.filter((id) => id === 'a')).toHaveLength(6);
    const one = await resolver.resolve({ selection });
    const two = await resolver.resolve({ selection });
    resolver.commit(one.decisionId!);
    resolver.commit(two.decisionId!);
    const three = await resolver.resolve({ selection });
    expect([one, two, three].map((r) => r.outcome === 'routed' && r.route.providerId)).toEqual(['a', 'a', 'b']);
  });

  it('weighted starts over when the weights change, and drops a pick made under the old weights', async () => {
    const withWeights = (a: number, b: number): ModelGroupsConfig => ({ routes: [{ id: 'r1', name: 'R', strategy: 'weighted', candidates: [
      { agentKind: 'codex', providerId: 'a', model: 'gpt', weight: a },
      { agentKind: 'codex', providerId: 'b', model: 'gpt', weight: b },
    ] }] });
    let groups = withWeights(1000, 1);
    const view = (id: string) => ({
      id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
    }) as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config: () => groups, views: async () => [view('a'), view('b')], agents: () => ['codex'],
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const selection = { type: 'route', id: 'r1' } as const;
    const adopt = async () => {
      const result = await resolver.resolve({ selection });
      resolver.commit(result.decisionId!);
      return result.outcome === 'routed' ? result.route.providerId : '';
    };
    for (let i = 0; i < 20; i += 1) await adopt();
    const stale = await resolver.resolve({ selection });
    groups = withWeights(1, 1);
    resolver.commit(stale.decisionId!);
    const picks: string[] = [];
    for (let i = 0; i < 4; i += 1) picks.push(await adopt());
    expect(picks.join('')).toBe('abab');
  });

  it('sends phones and other computers a reason they already know, with the real one alongside', () => {
    const entry = { agentKind: 'codex', providerId: 'a', model: 'gpt', modelName: 'GPT', sourceName: 'A', quota: null } as const;
    const result: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'G', route: { agentKind: 'codex', providerId: 'a', model: 'gpt' },
      modelName: 'GPT', sourceName: 'A', why: 'drainNext', quota: null,
      trace: [{ ...entry, state: 'picked', why: 'drainNext' }, { ...entry, providerId: 'b', state: 'standby', why: 'standby' }],
    };
    const wire = JSON.parse(JSON.stringify(modelGroupResolveResultForRemote(result)));
    expect([wire.why, wire.pickWhy, wire.trace[0].why, wire.trace[0].pickWhy, wire.trace[1].pickWhy])
      .toEqual(['order', 'drainNext', 'order', 'drainNext', undefined]);
    expect(modelGroupResolveResultFromRemote(wire)).toEqual(result);
  });

  const on = (day: number, hour: number) => new Date(2026, 10, day, hour, 30).getTime();
  const friNight = [{ when: { type: 'hours', from: 23, to: 8, days: [5] }, use: { type: 'route', routeId: 'r2' } }];
  const twoRoutes = (exceptions: unknown): ModelGroupsConfig => normalizeModelGroupsConfig({ routes: [
    { ...route('order'), exceptions },
    { id: 'r2', name: '周末', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'b', model: 'gpt' }] },
  ] });

  it.each([
    ['Friday late evening', 13, 23, 'b'],
    ['the small hours of Saturday, which belong to Friday night', 14, 2, 'b'],
    ['the small hours of Friday, which belong to Thursday night', 13, 2, 'a'],
    ['Wednesday late evening', 11, 23, 'a'],
  ] as const)('an hours exception limited to Fridays applies on %s', async (_name, day, hour, providerId) => {
    const view = (id: string) => ({
      id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
    }) as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config: () => twoRoutes(friNight), views: async () => [view('a'), view('b')], agents: () => ['codex'],
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => on(day, hour),
    });
    expect(await resolver.resolve({ selection: { type: 'route', id: 'r1' }, dryRun: true })).toMatchObject({ route: { providerId } });
  });

  it('saves weights and weekdays in their bounds and drops the ones that mean the default', () => {
    const saved = twoRoutes([
      { when: { type: 'hours', from: 23, to: 8, days: [6, 5, 5, 9, 'x'] }, use: { type: 'route', routeId: 'r2' } },
      { when: { type: 'hours', from: 9, to: 18, days: [0, 1, 2, 3, 4, 5, 6] }, use: { type: 'route', routeId: 'r2' } },
      { when: { type: 'hours', from: 9, to: 18, days: [] }, use: { type: 'route', routeId: 'r2' } },
    ]);
    expect(saved.routes[0].exceptions?.map((item) => item.when)).toEqual([
      { type: 'hours', from: 23, to: 8, days: [5, 6] },
      { type: 'hours', from: 9, to: 18 },
      { type: 'hours', from: 9, to: 18 },
    ]);
    const weights = normalizeModelGroupsConfig({ routes: [{ id: 'w', name: 'W', strategy: 'weighted', candidates: [
      { agentKind: 'codex', providerId: 'a', model: 'gpt', weight: 2.6 },
      { agentKind: 'codex', providerId: 'b', model: 'gpt', weight: 5000 },
      { agentKind: 'codex', providerId: 'c', model: 'gpt', weight: 1 },
      { agentKind: 'codex', providerId: 'd', model: 'gpt', weight: 'heavy' },
    ] }] });
    expect(weights.routes[0].candidates.map((item) => item.weight)).toEqual([3, 1000, undefined, undefined]);
  });

  it('sends phones and other computers a strategy they already know, with the real one alongside', () => {
    const config = normalizeModelGroupsConfig({ routes: [route('drain'), { ...route('order'), id: 'r2' }] });
    const wire = modelGroupsConfigForRemote(config);
    expect(wire.routes.map((item) => [item.strategy, (item as { pick?: string }).pick])).toEqual([['order', 'drain'], ['order', undefined]]);
    expect(normalizeModelGroupsConfig(JSON.parse(JSON.stringify(wire))).routes.map((item) => item.strategy)).toEqual(['drain', 'order']);
  });
});

describe('auto switch setting', () => {
  it.each([
    ['never set', {}, true, undefined],
    ['turned off', { autoSwitch: false }, false, false],
    ['a stray true', { autoSwitch: true }, true, undefined],
    ['junk', { autoSwitch: 'no' }, true, undefined],
  ] as const)('reads a mode with %s', (_name, extra, on, stored) => {
    const [saved] = normalizeModelGroupsConfig({ routes: [{ ...route('order'), ...extra }] }).routes;
    expect(modelGroupAutoSwitchOn(saved)).toBe(on);
    expect(saved.autoSwitch).toBe(stored);
  });

  it('follows the mode the task was opened with, and stops once that mode is gone', () => {
    const config = normalizeModelGroupsConfig({ routes: [route('order'), { ...route('order'), id: 'r2', autoSwitch: false }] });
    expect(modelGroupAutoSwitchFor(config, { type: 'route', id: 'r1' })).toBe(true);
    expect(modelGroupAutoSwitchFor(config, { type: 'route', id: 'r2' })).toBe(false);
    expect(modelGroupAutoSwitchFor(config, { type: 'route', id: 'gone' })).toBe(false);
  });
});

it('asks for the quota readings on hand only when the request is for display', async () => {
  const groups = { routes: [{ id: 'r1', name: 'R', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'a', model: 'gpt' }] }] } as ModelGroupsConfig;
  const view = {
    id: 'a', name: 'a', source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
  } as unknown as ProviderView;
  const quotaWindows = vi.fn(async (options?: { cached?: boolean; passive?: boolean }) => {
    void options;
    return new Map<string, ModelGroupTraceQuota[]>();
  });
  const resolver = createModelGroupResolver({
    config: () => groups, views: async () => [view], agents: () => ['codex'],
    harnessInstalled: async () => true, quotaWindows, scope: () => 'owner', now: () => NOW,
  });
  const selection = { type: 'route', id: 'r1' } as const;
  await resolver.resolve({ selection, dryRun: true, cachedQuota: true });
  await resolver.resolve({ selection, dryRun: true, cachedQuota: true, passiveQuota: true });
  await resolver.resolve({ selection, dryRun: true });
  await resolver.resolve({ selection });
  expect(quotaWindows.mock.calls.map(([options]) => [options?.cached === true, options?.passive === true])).toEqual([
    [true, false], [true, true], [false, false], [false, false],
  ]);
});

it('resolves SSH native Codex candidates from the SSH host catalog without local openai login or local codex install', async () => {
  const sshCodexProvider = {
    id: 'openai',
    name: 'Codex',
    source: 'builtin',
    connected: true,
    agents: ['codex'],
    routing: { codex: { upstream: 'https://chatgpt.com/backend-api/codex', authStrategy: 'oauth-passthrough' } },
    models: { codex: [{ id: 'gpt-5.5', name: 'GPT-5.5', mode: 'chat', efforts: ['high'] }] },
  } as unknown as ProviderView;
  const groups = {
    routes: [{
      id: 'r-ssh',
      name: 'SSH Route',
      strategy: 'order',
      effort: 'high',
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5' }],
    }],
  } as ModelGroupsConfig;
  const { sshFilter, sshCodexViews } = createSshModelGroupSupport({
    listSshCodexProviders: async (hostId) => (hostId === 'ssh-1' ? [sshCodexProvider] : []),
    now: () => NOW,
  });
  const resolver = createModelGroupResolver({
    config: () => groups,
    views: async () => [],
    agents: () => [],
    harnessInstalled: async () => false,
    quotaWindows: async () => new Map(),
    scope: () => 'owner',
    now: () => NOW,
    sshFilter,
    sshCodexViews,
  });
  const routed = await resolver.resolve({ selection: { type: 'route', id: 'r-ssh' }, sshHostId: 'ssh-1' });
  expect(routed).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'high' },
  });
  const missing = await resolver.resolve({ selection: { type: 'route', id: 'r-ssh' }, sshHostId: 'ssh-empty' });
  expect(missing).toMatchObject({ outcome: 'unavailable' });
});

it('resolves flattened per-account candidates with individual quotas without invoking innerQuota', async () => {
  const innerQuota = vi.fn(async () => ({ limited: true, urgency: null, fiveHourTight: false, headroom: 0 }));
  const view = (id: string, name: string) => ({
    id, name, source: 'builtin', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2', mode: 'chat', efforts: ['high'] }] },
  }) as unknown as ProviderView;
  const route: ModelGroupRoute = {
    id: 'src:test-flat',
    name: 'GPT-6.2',
    strategy: 'expiring',
    parent: { id: 'auto:openai', name: 'OpenAI' },
    candidates: [
      { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
      { agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
      { agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6.2', tier: 'secondary' },
    ],
  };
  const resolver = createModelGroupResolver({
    config: () => ({ routes: [route] }),
    views: async () => [view('openai', 'OpenAI'), view('byok-1', 'OpenAI-Codex')],
    agents: () => ['codex'],
    harnessInstalled: async () => true,
    localAccount: (_providerId, accountId) => (
      accountId === 'default'
        ? { available: true, label: 'first@example.com' }
        : accountId === 'second'
          ? { available: true, label: 'second@example.com' }
          : null
    ),
    quotaWindows: async () => new Map([
      [modelGroupQuotaKey(undefined, 'openai', 'default'), [{ usedPercent: 100, resetAtMs: NOW + HOUR, windowMs: 5 * HOUR }]],
      [modelGroupQuotaKey(undefined, 'openai', 'second'), [{ usedPercent: 20, resetAtMs: NOW + 2 * HOUR, windowMs: 5 * HOUR }]],
    ]),
    innerQuota,
    scope: () => 'owner',
    now: () => NOW,
  });

  const result = await resolver.resolve({ selection: { type: 'route', id: 'src:test-flat' }, dryRun: true });
  expect(innerQuota).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
    sourceName: 'OpenAI · second@example.com',
  });
  expect(result.trace.map((entry) => [entry.accountId ?? null, entry.sourceName, entry.state, entry.why])).toEqual([
    ['default', 'OpenAI · first@example.com', 'skipped', 'limited'],
    ['second', 'OpenAI · second@example.com', 'picked', 'expiring'],
    [null, 'OpenAI-Codex', 'standby', 'secondaryReserve'],
  ]);
});

it('skips held standalone and account-qualified Keys before preview or dispatch', async () => {
  const providers = ['openai', 'key'].map(id => ({ id, name: id, source: 'builtin', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
  })) as unknown as ProviderView[];
  const group: ModelGroupRoute = { id: 'r-preserved', name: 'Saved', strategy: 'order', candidates: [
    { agentKind: 'codex', providerId: 'key', model: 'gpt' },
    { agentKind: 'codex', providerId: 'openai', accountId: 'held-key', model: 'gpt' }, { agentKind: 'codex', providerId: 'openai', accountId: 'native', model: 'gpt', weight: 5 },
  ] };
  let held = true;
  const localAccount = vi.fn((_providerId: string, accountId: string, _model: string, agent: string) => ({ available: accountId !== 'held-key' || !held || agent !== 'codex', label: accountId }));
  const resolver = createModelGroupResolver({ config: () => ({ routes: [group] }), views: async () => providers, agents: () => ['codex'], harnessInstalled: async () => true,
    quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW, localCandidateAvailable: provider => provider.id !== 'key' || !held, localAccount });
  const selection = { type: 'route', id: group.id } as const;
  for (const dryRun of [true, false]) expect(await resolver.resolve({ selection, dryRun })).toMatchObject({ outcome: 'routed', route: { providerId: 'openai', accountId: 'native' } });
  expect(localAccount).toHaveBeenCalledWith('openai', 'held-key', 'gpt', 'codex');
  group.candidates[2].off = true;
  expect(await resolver.resolve({ selection, dryRun: true })).toMatchObject({ outcome: 'unavailable' });
  held = false;
  expect(await resolver.resolve({ selection, dryRun: true })).toMatchObject({ outcome: 'routed', route: { providerId: 'key' } });
});

describe('a source that refers to a combined provider', () => {
  const view = (id: string) => ({
    id, name: id.toUpperCase(), source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
  }) as unknown as ProviderView;
  const plain = (providerId: string) => ({ agentKind: 'codex' as const, providerId, model: 'gpt' });
  const merged = { ...plain('a'), merged: { id: 'auto:openai', model: 'gpt' } };
  const groups = (
    strategy: ModelGroupRoute['strategy'],
    candidates: ModelGroupRoute['candidates'],
    members: ModelGroupRoute['candidates'] = [plain('a'), plain('b')],
    innerStrategy: ModelGroupRoute['strategy'] = 'expiring',
  ): ModelGroupsConfig => ({
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: 'a' }, { providerId: 'b' }] }],
    routes: [
      { id: 'r1', name: 'Mine', strategy, candidates },
      ...(members.length > 0 ? [{ id: 'src:gpt', name: 'GPT', strategy: innerStrategy, parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt' }, candidates: members }] : []),
    ],
  });
  const make = (config: ModelGroupsConfig) => createModelGroupResolver({
    config: () => config, views: async () => [view('a'), view('b'), view('api')], agents: () => ['codex'], harnessInstalled: async () => true,
    quotaWindows: async () => new Map([['a', [week(26, 100)]], ['b', [week(39, 20)]]]), scope: () => 'owner', now: () => NOW,
  });
  const selection = { type: 'route', id: 'r1' } as const;
  const states = (result: ModelGroupResolveResult) => result.trace.map((entry) => `${entry.providerId}:${entry.state}`);

  it.each(['rotate', 'expiring'] as const)('remembers inner %s across committed picks of a sibling row', async (innerStrategy) => {
    const config = groups('rotate', [merged, plain('api')], [plain('a'), { ...plain('a'), model: 'alias/gpt' }, plain('b')], innerStrategy);
    const providers = ['a', 'b', 'api'].map((id) => ({ ...view(id), models: { codex: [
      { id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }, { id: 'alias/gpt', name: 'GPT', mode: 'chat', efforts: [] },
    ] } })) as unknown as ProviderView[];
    const resolver = createModelGroupResolver({ config: () => config, views: async () => providers, agents: () => ['codex'],
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW });
    const picks: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      await resolver.resolve({ selection, dryRun: true });
      const result = await resolver.resolve({ selection });
      resolver.commit(result.decisionId!);
      if (result.outcome === 'routed') picks.push(result.route.providerId);
    }
    expect(picks).toEqual(['a', 'api', 'b', 'api', 'a', 'api', 'b', 'api']);
  });

  it.each(['order', 'weighted'] as const)('counts each provider once inside a merged row in an outer %s route', async (outerStrategy) => {
    const members = [
      { ...plain('a'), model: 'first/gpt', weight: 3 },
      { ...plain('a'), model: 'second/gpt', weight: 3 },
      { ...plain('b'), model: 'only/gpt', weight: 1 },
    ];
    const config = groups(outerStrategy, [{ ...merged, weight: 2 }, plain('api')], members, 'weighted');
    const views = ['a', 'b', 'api'].map((id) => ({ ...view(id), models: { codex: [
      'gpt', 'first/gpt', 'second/gpt', 'only/gpt',
    ].map((model) => ({ id: model, name: model, mode: 'chat', efforts: [] })) } })) as unknown as ProviderView[];
    const resolver = createModelGroupResolver({ config: () => config, views: async () => views, agents: () => ['codex'],
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW });
    const picks: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      await resolver.resolve({ selection, dryRun: true });
      await resolver.resolve({ selection });
      const result = await resolver.resolve({ selection });
      expect(resolver.commit(result.decisionId!)).toBe(true);
      if (result.outcome === 'routed') picks.push(result.route.providerId);
    }
    const mergedPicks = outerStrategy === 'weighted' ? 80 : 120;
    expect(picks.filter((id) => id === 'a')).toHaveLength(mergedPicks * 3 / 4);
    expect(picks.filter((id) => id === 'b')).toHaveLength(mergedPicks / 4);
    expect(picks.filter((id) => id === 'api')).toHaveLength(120 - mergedPicks);
    const stale = await resolver.resolve({ selection });
    for (const candidate of config.routes[1].candidates) candidate.weight = 1;
    resolver.commit(stale.decisionId!);
    const after: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const result = await resolver.resolve({ selection });
      resolver.commit(result.decisionId!);
      if (result.outcome === 'routed') after.push(result.route.providerId);
    }
    expect(after.filter((id) => id === 'a')).toHaveLength(outerStrategy === 'weighted' ? 4 : 6);
    expect(after.filter((id) => id === 'b')).toHaveLength(outerStrategy === 'weighted' ? 4 : 6);
  });

  it('lets the combined provider choose the member and the route choose the row', async () => {
    const result = await make(groups('order', [merged, plain('api')])).resolve({ selection, dryRun: true });
    expect(result).toMatchObject({ outcome: 'routed', route: { providerId: 'b' }, why: 'order' });
    expect(result.outcome === 'routed' && 'via' in result.route).toBe(false);
    expect(states(result)).toEqual(['a:standby', 'b:picked', 'api:standby']);
    const alone = await make(groups('order', [merged])).resolve({ selection, dryRun: true });
    expect(alone).toMatchObject({ route: { providerId: 'b' }, why: 'expiring' });
  });

  it.each(['rotate', 'weighted'] as const)('%s advances between rows after adoption', async (strategy) => {
    const resolver = make(groups(strategy, [merged, plain('api')]));
    const picks: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const adopted = await resolver.resolve({ selection });
      resolver.commit(adopted.decisionId!);
      if (adopted.outcome === 'routed') picks.push(adopted.route.providerId);
    }
    expect(picks).toEqual(['b', 'api', 'b', 'api']);
  });

  it('advances the automatic rotation when the previous row now has a different representative', () => {
    const outer = route('expiring');
    outer.candidates = outer.candidates.map((candidate, index) => index < 2
      ? { ...candidate, via: { key: 'combined', name: 'Combined', strategy: 'rotate' } }
      : candidate);
    const picked = pickModelGroupCandidate(outer, [fact(null), fact(null), fact(null)], {
      now: NOW, lastPickedKey: modelGroupCandidateKey(plain('a')),
    });
    expect(picked.trace[picked.index!]).toMatchObject({ providerId: 'api', state: 'picked' });
  });

  it('reads listed prices for the combined provider inside an ordered route', async () => {
    const quote = (providerId: string, outputPerMtok: number) => ({
      providerId, modelId: 'gpt', outputPerMtok, inputPerMtok: 1,
      currency: 'USD' as const, source: 'user-override' as const, approximate: false,
    });
    const config = groups('order', [merged], undefined, 'cheapest');
    const resolver = createModelGroupResolver({
      config: () => config, views: async () => [view('a'), view('b')], agents: () => ['codex'],
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
      pricing: async () => ({ gateway: null, reference: { a: { gpt: quote('a', 10) }, b: { gpt: quote('b', 2) } } }),
    });
    expect(await resolver.resolve({ selection, dryRun: true })).toMatchObject({ route: { providerId: 'b' }, why: 'cheapest' });
  });

  it.each([
    ['order', 80, 1],
    ['order', 10, 0],
    ['rotate', 80, 2],
  ] as const)('re-evaluates inner headroom under outer %s with a %i-point lead', (strategy, lead, index) => {
    const combined = [plain('a'), plain('b')].map((candidate) => ({
      ...candidate, via: { key: 'combined', name: 'Combined', strategy: 'headroom' as const },
    }));
    const members = [fact([week(90, 100)]), fact([week(90 - lead, 100)])];
    const [candidates, facts] = strategy === 'order'
      ? [combined, members]
      : [[plain('api'), ...combined], [fact(null), ...members]];
    expect(pickModelGroupCandidate({ ...route(strategy), candidates }, facts, {
      now: NOW, keepKey: modelGroupCandidateKey(plain('a')),
    }).index).toBe(index);
  });

  it.each([false, true])('only counts the first appearance of a local pool (combined first: %s)', async (combinedFirst) => {
    const candidates = combinedFirst ? [merged, plain('a')] : [plain('a'), merged];
    const config = groups('order', candidates, [
      { ...plain('a'), accountId: 'slot-1' }, { ...plain('a'), accountId: 'slot-2' },
    ]);
    const result = await make(config).resolve({ selection, dryRun: true });
    expect(result.trace.map((entry) => entry.accountId ?? null)).toEqual(combinedFirst ? ['slot-1', 'slot-2'] : [null]);
    expect(result).toMatchObject({ route: combinedFirst ? { accountId: 'slot-1' } : { providerId: 'a' } });
  });

  it('counts a source once, follows the row switch, and skips a row whose combined provider is gone', async () => {
    const twice = await make(groups('order', [plain('a'), merged, plain('api')])).resolve({ selection, dryRun: true });
    expect(states(twice)).toEqual(['a:picked', 'b:standby', 'api:standby']);
    const off = await make(groups('order', [{ ...merged, off: true }, plain('api')])).resolve({ selection, dryRun: true });
    expect(states(off)).toEqual(['a:skipped', 'b:skipped', 'api:picked']);
    const gone = await make(groups('order', [merged, plain('api')], [])).resolve({ selection, dryRun: true });
    expect(states(gone)).toEqual(['a:skipped', 'api:picked']);
  });

  it('keeps the reference when the configuration is saved and never stores the expansion', () => {
    const saved = normalizeModelGroupsConfig({ routes: [{ id: 'r1', name: 'Mine', strategy: 'order',
      candidates: [{ ...merged, via: { key: 'k', strategy: 'order', name: 'OpenAI' } }] }] });
    expect(saved.routes[0].candidates).toEqual([merged]);
    expect(modelGroupCandidateKey(merged)).not.toBe(modelGroupCandidateKey(plain('a')));
  });
});

describe('flattened multi-account plugin engine candidates', () => {
  it('resolves per-account availability, labels, and quotas for acp candidates with accountId', async () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agyRoute: ModelGroupRoute = {
      id: 'auto:antigravity:gemini-4-neon',
      name: 'Gemini 4 Neon',
      strategy: 'headroom',
      parent: { id: 'auto:antigravity', name: 'Antigravity' },
      candidates: [
        { agentKind: 'acp', providerId: agyProviderId, accountId: 'a1', model: 'gemini-4-neon' },
        { agentKind: 'acp', providerId: agyProviderId, accountId: 'a2', model: 'gemini-4-neon' },
        { agentKind: 'acp', providerId: agyProviderId, accountId: 'a3', model: 'gemini-4-neon' },
      ],
    };
    const accountFacts: Record<string, { available: boolean; label: string; running: number }> = {
      a1: { available: false, label: 'a1@example.test', running: 0 },
      a2: { available: true, label: 'a2@example.test', running: 0 },
      a3: { available: true, label: 'a3@example.test', running: 0 },
    };
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [agyRoute] }),
      views: async () => [],
      pluginEngines: () => [{
        key: '_root__cindy-antigravity-acp:agy',
        ghostId: '_root__cindy-antigravity-acp',
        harnessId: 'agy',
        providerId: agyProviderId,
        name: 'Antigravity',
        availability: { state: 'available' },
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium', 'high'] }],
        permissionModes: [],
        defaultPermissionMode: 'ask',
        defaultModelAllowed: true,
      }],
      localAccount: (providerId, accountId, _model, agent) => {
        expect(providerId).toBe(agyProviderId);
        expect(agent).toBe('acp');
        return accountFacts[accountId] ?? null;
      },
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map([
        [modelGroupQuotaKey(undefined, agyProviderId, 'a2'), [week(80, 100)]],
        [modelGroupQuotaKey(undefined, agyProviderId, 'a3'), [
          { ...week(20, 100), models: ['gemini-4-neon'] },
          { ...week(100, 100), models: ['claude-opus-5'] },
        ]],
      ]),
      scope: () => 'owner',
      now: () => NOW,
    });
    const resolved = await resolver.resolve({ selection: { type: 'route', id: agyRoute.id }, dryRun: true });
    expect(resolved).toMatchObject({
      outcome: 'routed',
      route: { agentKind: 'acp', providerId: agyProviderId, accountId: 'a3', model: 'gemini-4-neon' },
    });
    expect(resolved.trace.map((entry) => ({ accountId: entry.accountId, sourceName: entry.sourceName, state: entry.state }))).toEqual([
      { accountId: 'a1', sourceName: 'Antigravity · a1@example.test', state: 'skipped' },
      { accountId: 'a2', sourceName: 'Antigravity · a2@example.test', state: 'standby' },
      { accountId: 'a3', sourceName: 'Antigravity · a3@example.test', state: 'picked' },
    ]);
  });

  it('strips stale auto-generated single-account emails from flattened pool sourceName while preserving custom provider names', async () => {
    const stalePool = {
      id: 'openai-sub-12345678',
      name: 'OpenAI · sub1@huang.co',
      source: 'builtin',
      connected: true,
      agents: ['codex'],
      routing: { codex: { enabled: true } },
      subscriptionPool: 'openai',
      subscriptionAccountPool: 'openai',
      models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    } as unknown as ProviderView;
    const customPool = {
      id: 'openai-sub-custom01',
      name: '工作池',
      source: 'builtin',
      customName: true,
      connected: true,
      agents: ['codex'],
      routing: { codex: { enabled: true } },
      subscriptionPool: 'openai',
      subscriptionAccountPool: 'openai',
      models: { codex: [{ id: 'gpt-6.2', name: 'GPT-6.2' }] },
    } as unknown as ProviderView;
    const flatRoute: ModelGroupRoute = {
      id: 'r-stale-names',
      name: 'GPT-6.2',
      strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: stalePool.id, accountId: 'a1', model: 'gpt-6.2' },
        { agentKind: 'codex', providerId: stalePool.id, accountId: 'a2', model: 'gpt-6.2' },
        { agentKind: 'codex', providerId: customPool.id, accountId: 'c1', model: 'gpt-6.2' },
      ],
    };
    const resolver = createModelGroupResolver({
      config: () => ({ version: 1, routes: [flatRoute] }),
      views: async () => [stalePool, customPool],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      localAccount: (_providerId, accountId) => ({
        available: true,
        label: accountId === 'a1' ? 'sub1@huang.co' : accountId === 'a2' ? 'dashhuang@gmail.com' : 'work@example.test',
        running: 0,
      }),
      scope: () => 'owner',
      now: () => NOW,
    });
    const resolved = await resolver.resolve({ selection: { type: 'route', id: flatRoute.id }, dryRun: true });
    expect(resolved.outcome).toBe('routed');
    expect(resolved.trace.map((entry) => entry.sourceName)).toEqual([
      'OpenAI · sub1@huang.co',
      'OpenAI · dashhuang@gmail.com',
      '工作池 · work@example.test',
    ]);
  });
});

describe('subscription accounts that can go on with credits', () => {
  const acct = (accountId: string): ModelGroupRoute['candidates'][number] =>
    ({ agentKind: 'codex', providerId: 'openai', accountId, model: 'gpt', allowCredits: true });
  const api = { agentKind: 'codex', providerId: 'api', model: 'gpt' } as const;
  const creditRoute = (
    strategy: ModelGroupRoute['strategy'],
    candidates: ModelGroupRoute['candidates'] = [acct('spent'), acct('plain'), acct('fresh'), api],
    extra: Partial<ModelGroupRoute> = {},
  ): ModelGroupRoute => ({ id: 'rc', name: 'OpenAI', strategy, candidates, ...extra });
  const spent = (resetInHours: number, available = true): ModelGroupCandidateFacts =>
    ({ ...fact([week(100, resetInHours)], available), credits: true });
  const payg = (available = true): ModelGroupCandidateFacts => ({ ...fact(null, available), payAsYouGo: true });

  it('uses sources with quota and pay-as-you-go keys first, then credits, and only then the one that recovers first', () => {
    const order = creditRoute('order');
    const pick = (facts: ModelGroupCandidateFacts[]) => pickModelGroupCandidate(order, facts, { now: NOW });

    expect(pick([spent(50), fact([week(100, 3)]), fact([week(20, 30)]), payg()]).index).toBe(2);
    expect(pick([spent(50), fact([week(100, 3)]), fact(null, false), payg()]).index).toBe(3);

    const credits = pick([spent(50), fact([week(100, 3)]), fact(null, false), payg(false)]);
    expect(credits.index).toBe(0);
    expect(credits.trace[0]).toMatchObject({ state: 'picked', why: 'creditsFallback', limitedUntilMs: NOW + 50 * HOUR });
    expect(credits.trace[1]).toMatchObject({ state: 'skipped', why: 'limited' });

    const soonest = pick([fact([week(100, 50)]), fact([week(100, 3)]), fact(null, false), payg(false)]);
    expect(soonest.index).toBe(1);
    expect(soonest.trace[1]).toMatchObject({ state: 'picked', why: 'soonest' });
  });

  it('skips an unapproved credits source in the recovery order even if it resets first', () => {
    const candidates = [acct('spent'), acct('plain'), acct('later')];
    const route = creditRoute('order', [{ ...candidates[0], allowCredits: undefined }, ...candidates.slice(1)]);
    const facts = [spent(1), fact([week(100, 2)]), fact([week(100, 3)])];
    const result = pickModelGroupCandidate(route, facts, { now: NOW });
    expect(result.index).toBe(1);
    expect(result.trace[0]).toMatchObject({ state: 'skipped', why: 'limited', limitedUntilMs: NOW + HOUR });
    expect(result.trace[1]).toMatchObject({ state: 'picked', why: 'soonest' });

    const optedIn = pickModelGroupCandidate(creditRoute('order', candidates), facts, { now: NOW });
    expect(optedIn.index).toBe(0);
    expect(optedIn.trace[0]).toMatchObject({ state: 'picked', why: 'creditsFallback' });

    const withoutCredits = pickModelGroupCandidate(route, [fact([week(100, 1)]), ...facts.slice(1)], { now: NOW });
    expect(withoutCredits.index).toBe(0);
    expect(withoutCredits.trace[0]).toMatchObject({ state: 'picked', why: 'soonest' });
  });

  it('skips an unapproved credits member of a combined source in the recovery order', () => {
    const via = { key: 'combined', name: 'Combined', strategy: 'order' as const };
    const route = creditRoute('order', [
      { ...acct('spent'), allowCredits: undefined, via },
      { ...acct('plain'), allowCredits: undefined, via },
      { ...acct('later'), allowCredits: undefined },
    ]);
    const result = pickModelGroupCandidate(route, [spent(1), fact([week(100, 2)]), fact([week(100, 3)])], { now: NOW });
    expect(result.index).toBe(1);
    expect(result.trace[0]).toMatchObject({ state: 'skipped', why: 'limited' });
    expect(result.trace[1]).toMatchObject({ state: 'picked', why: 'soonest' });
  });

  it('returns no pick when every exhausted source has unapproved credits', () => {
    const route = creditRoute('order', [{ ...acct('spent'), allowCredits: undefined }]);
    const result = pickModelGroupCandidate(route, [spent(1)], { now: NOW });
    expect(result.index).toBeNull();
    expect(result.trace).toMatchObject([{ state: 'skipped', why: 'limited', limitedUntilMs: NOW + HOUR }]);
  });

  it('only identifies credits exclusions when they left no pick', () => {
    const candidates = [
      { ...acct('spent'), allowCredits: undefined },
      { ...acct('off'), allowCredits: undefined, off: true },
      { ...acct('unavailable'), allowCredits: undefined },
    ];
    const facts = [spent(1), spent(2), { ...spent(3), available: false }];
    expect(pickModelGroupCandidate(creditRoute('order', candidates), facts, { now: NOW }).creditsExcludedIndices).toEqual([0]);
    expect(pickModelGroupCandidate(creditRoute('order', candidates), [fact([week(100, 1)]), ...facts.slice(1)], { now: NOW }).creditsExcludedIndices).toBeUndefined();
  });

  it.each([undefined, 'spent'] as const)('identifies the local account excluded from recovery (account %s)', async accountId => {
    const local = { agentKind: 'codex', providerId: 'openai', model: 'gpt', accountId } as const;
    const route = creditRoute('order', [local]);
    const view = {
      id: 'openai', name: 'OpenAI', source: 'builtin', connected: true,
      agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
    } as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }), views: async () => [view],
      agents: () => ['codex'], harnessInstalled: async () => true,
      localAccount: () => ({ available: true, label: 'Example', credits: true }),
      localSubscriptionQuota: () => ({ credits: true, soleAccount: true, windows: [week(100, 1)] }),
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const result = await resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });
    expect(result).toMatchObject({
      outcome: 'unavailable', creditsExcludedSources: [{ providerId: 'openai', ...(accountId ? { accountId } : {}), soleAccount: true }],
    });
    expect(isCreditsExcludedFallback(result, { providerId: 'openai' })).toBe(true);
    if (accountId) {
      expect(isCreditsExcludedFallback(result, { providerId: 'openai', accountId })).toBe(true);
      expect(isCreditsExcludedFallback(result, { providerId: 'openai', accountId: 'other' })).toBe(false);
    }
    expect(isCreditsExcludedFallback(result, { providerId: 'different' })).toBe(false);
    expect(modelGroupResolveResultForRemote(result)).not.toHaveProperty('creditsExcludedSources');
  });

  it.each([
    ['order', false, undefined], ['expiring', false, 'spent'], ['order', true, 'spent'], ['expiring', true, undefined],
  ] as const)('preserves the credits guard when an unavailable channel precedes excluded credits (%s, nested: %s, account: %s)', async (strategy, nested, accountId) => {
    const group: ModelGroupRoute = {
      id: 'credits-channels', name: 'Credits', strategy: nested ? 'order' : strategy,
      ...(nested ? {} : { parent: { id: 'sources', name: 'Sources' } }),
      candidates: ['first/gpt', 'second/gpt'].map(model => ({
        agentKind: 'codex', providerId: 'openai', model, accountId,
        ...(nested ? { via: { key: 'combined', name: 'Combined', strategy } } : {}),
      })),
    };
    const view = {
      id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: group.candidates.map(candidate => ({ id: candidate.model, name: 'GPT', mode: 'chat', efforts: [] })) },
    } as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [group] }), views: async () => [view], agents: () => ['codex'], harnessInstalled: async () => true,
      localAccount: () => ({ available: true, label: 'Example', credits: true }),
      localSubscriptionQuota: (_view, _account, _now, _windows, model) => ({
        available: model !== 'first/gpt', credits: true, soleAccount: true, windows: [week(100, 1)],
      }),
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const selection = { type: 'route', id: group.id } as const;
    const result = await resolver.resolve({ selection, dryRun: true });
    expect(result).toMatchObject({ outcome: 'unavailable', creditsExcludedSources: [
      { providerId: 'openai', ...(accountId ? { accountId } : {}), soleAccount: true },
    ] });
    expect(isCreditsExcludedFallback(result, { providerId: 'openai' })).toBe(true);
    expect(isCreditsExcludedFallback(result, { providerId: 'different' })).toBe(false);
    if (accountId) expect(isCreditsExcludedFallback(result, { providerId: 'openai', accountId: 'other' })).toBe(false);
    group.candidates[1].allowCredits = true;
    expect(await resolver.resolve({ selection, dryRun: true })).toMatchObject({
      outcome: 'routed', route: { model: 'second/gpt' }, why: 'creditsFallback',
    });
  });

  it('keeps a pay-as-you-go key set as fallback ahead of credits', () => {
    const route = creditRoute('expiring', [acct('spent'), { ...api, tier: 'fallback' }]);
    const picked = pickModelGroupCandidate(route, [spent(50), payg()], { now: NOW });
    expect(picked.index).toBe(1);
    expect(picked.trace[1]).toMatchObject({ state: 'picked', why: 'paygFallback' });
    expect(picked.trace[0]).toMatchObject({ state: 'skipped', why: 'limited' });
  });

  it('picks among several credit accounts by the route\'s own rule', () => {
    const two = [acct('spent'), acct('spent2'), api];
    const facts = [spent(50), spent(10), payg(false)];
    const rotate = creditRoute('rotate', two);
    const after = (accountId: string) => pickModelGroupCandidate(rotate, facts, {
      now: NOW, lastPickedKey: modelGroupCandidateKey(acct(accountId)),
    });
    expect(after('spent').index).toBe(1);
    expect(after('spent2').index).toBe(0);
    expect(after('spent2').trace[0]).toMatchObject({ why: 'creditsFallback' });

    const auto = pickModelGroupCandidate(creditRoute('expiring', two), facts, { now: NOW });
    expect(auto.index).not.toBeNull();
    expect(auto.trace[auto.index!]).toMatchObject({ state: 'picked', why: 'creditsFallback' });

    const weighted = creditRoute('weighted', [{ ...acct('spent'), weight: 1 }, { ...acct('spent2'), weight: 3 }, api]);
    expect(pickModelGroupCandidate(weighted, facts, { now: NOW }).weightStep).toBeDefined();
  });

  it('picks among credit accounts inside a combined source by that source\'s own rule', () => {
    const combined = (accountId: string): ModelGroupRoute['candidates'][number] =>
      ({ ...acct(accountId), via: { key: 'combined', name: 'Combined', strategy: 'rotate' } });
    const ordered = creditRoute('order', [combined('spent'), combined('spent2'), api]);
    const facts = [spent(50), spent(10), payg(false)];
    const after = (accountId: string) => pickModelGroupCandidate(ordered, facts, {
      now: NOW, lastPickedKey: modelGroupCandidateKey(acct(accountId)),
    });
    expect(after('spent').index).toBe(1);
    expect(after('spent').trace[1]).toMatchObject({ state: 'picked', why: 'creditsFallback' });
    expect(after('spent2').index).toBe(0);
  });

  it('reads credits only from accounts on this computer and says which account it went on with', async () => {
    const view = (id: string, name: string) => ({
      id, name, source: 'builtin', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat', efforts: [] }] },
    }) as unknown as ProviderView;
    const route = creditRoute('order', [
      acct('plain'), acct('spent'), { ...acct('shared'), agentDeviceId: 'dev-2' },
      { agentKind: 'codex', providerId: 'openai', model: 'gpt', allowCredits: true },
      { agentKind: 'codex', providerId: 'openai', model: 'gpt', agentDeviceId: 'dev-2' },
    ]);
    const localAccount = vi.fn((_providerId: string, accountId: string) => ({
      available: true, label: `${accountId}@example.com`, credits: accountId === 'spent',
    }));
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => [view('openai', 'OpenAI')],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      localAccount,
      localSubscriptionQuota: (view, accountId) => ({ credits: view.id === 'openai' && accountId === undefined }),
      locations: async () => ({ locations: [] }),
      quotaWindows: async () => new Map([
        [modelGroupQuotaKey(undefined, 'openai', 'plain'), [{ usedPercent: 100, resetAtMs: NOW + HOUR, windowMs: WEEK }]],
        [modelGroupQuotaKey(undefined, 'openai', 'spent'), [{ usedPercent: 100, resetAtMs: NOW + 90 * HOUR, windowMs: WEEK }]],
      ]),
      scope: () => 'owner',
      now: () => NOW,
    });
    const facts = await resolver.candidateFacts(route);
    expect(facts.map((item) => item.credits ?? false)).toEqual([false, true, false, true, false]);
    expect(localAccount).not.toHaveBeenCalledWith('openai', 'shared', expect.anything(), expect.anything());

    route.candidates[3].off = true;
    const result = await resolver.resolve({ selection: { type: 'route', id: 'rc' }, dryRun: true });
    expect(result).toMatchObject({
      outcome: 'routed', why: 'creditsFallback', sourceName: 'OpenAI · spent@example.com',
      route: { providerId: 'openai', accountId: 'spent' },
    });
  });

  describe('a running task bound to an account that is going on with credits', () => {
    const route = creditRoute('order', [acct('spent'), acct('spent2'), acct('plain'), acct('fresh')]);
    const evaluate = (facts: ModelGroupCandidateFacts[], autoSwitch?: false) => evaluateModelGroupBeforeSend({
      readBinding: () => ({ selection: { type: 'route', id: 'rc' }, pickedKey: modelGroupCandidateKey(acct('spent')), at: NOW }),
      config: () => normalizeModelGroupsConfig({ routes: [{ ...route, ...(autoSwitch === false ? { autoSwitch } : {}) }] }),
      candidateFacts: async () => facts,
      now: () => NOW,
    }, 's1', { source: 'desktop', agentKind: 'codex', providerId: 'openai', model: 'gpt' }, { hasImages: false });

    it('moves to a source with quota when auto switch is on', async () => {
      expect(await evaluate([spent(50), spent(10), fact([week(100, 2)]), fact([week(20, 30)])])).toMatchObject({
        action: 'switch', cause: 'preflight-unavailable', crossAccount: true, target: { providerId: 'openai', accountId: 'fresh' },
      });
    });

    it('stays put when only credit accounts and exhausted ones are left, or when auto switch is off', async () => {
      const noQuotaLeft = [spent(50), spent(10), fact([week(100, 2)]), fact(null, false)];
      expect(await evaluate(noQuotaLeft)).toEqual({ action: 'keep', reason: 'no-alternative' });
      expect(await evaluate([spent(50), spent(10), fact([week(100, 2)]), fact([week(20, 30)])], false))
        .toEqual({ action: 'keep', reason: 'auto-switch-off' });
    });
  });

  it('sends older phones and computers the soonest reason, with the credits one alongside', () => {
    const entry = { agentKind: 'codex', providerId: 'openai', accountId: 'spent', model: 'gpt', modelName: 'GPT', sourceName: 'OpenAI · spent', quota: null } as const;
    const result: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'G', route: { agentKind: 'codex', providerId: 'openai', accountId: 'spent', model: 'gpt' },
      modelName: 'GPT', sourceName: 'OpenAI · spent', why: 'creditsFallback', quota: null,
      trace: [{ ...entry, state: 'picked', why: 'creditsFallback', limitedUntilMs: NOW + HOUR }],
    };
    const wire = JSON.parse(JSON.stringify(modelGroupResolveResultForRemote(result)));
    expect([wire.why, wire.pickWhy, wire.trace[0].why, wire.trace[0].pickWhy]).toEqual(['soonest', 'creditsFallback', 'soonest', 'creditsFallback']);
    expect(modelGroupResolveResultFromRemote(wire)).toEqual(result);
  });

  it('writes in the note which account goes on with credits', () => {
    const t = (key: string, values?: Record<string, unknown>) => (values?.source ? `${key}:${String(values.source)}` : key);
    expect(modelGroupWhyText({ why: 'creditsFallback', quota: null, sourceName: 'OpenAI · spent' }, t, 'en'))
      .toBe('modelGroups.why.creditsFallbackSource:OpenAI · spent');
    expect(modelGroupWhyText({ why: 'creditsFallback', quota: null }, t, 'en')).toBe('modelGroups.why.creditsFallback');
    const note = buildModelGroupRouteNote({
      outcome: 'routed', groupName: 'G', route: { agentKind: 'codex', providerId: 'openai', accountId: 'spent', model: 'gpt' },
      modelName: 'GPT', sourceName: 'OpenAI · spent', why: 'creditsFallback', quota: null, trace: [],
    }, 'GPT', t, 'en', () => '');
    expect(note).toMatchObject({ outcome: 'routed', reason: 'modelGroups.why.creditsFallbackSource:OpenAI · spent' });
  });
});

describe('minimum quota reserve floor', () => {
  const shortWindow = (usedPercent: number, resetInHours: number): ModelGroupTraceQuota =>
    ({ usedPercent, resetAtMs: NOW + resetInHours * HOUR, windowMs: 5 * HOUR });
  const makeFact = (
    windows: ModelGroupTraceQuota[] | null,
    extra: Partial<ModelGroupCandidateFacts> = {},
  ): ModelGroupCandidateFacts => ({
    available: true,
    modelName: extra.modelName ?? 'Model',
    sourceName: extra.sourceName ?? 'Source',
    windows,
    ...extra,
  });

  it('skips candidates whose short, long, or scoped window falls at or below reservePercent while keeping pay-as-you-go unaffected', () => {
    const route: ModelGroupRoute = {
      id: 'r-reserve',
      name: 'Claude Safe',
      strategy: 'order',
      reservePercent: 10,
      candidates: [
        { agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', accountId: 'main' },
        { agentKind: 'cc', providerId: 'claude', model: 'claude-sonnet-4-6', accountId: 'main' },
        { agentKind: 'pi', providerId: 'anthropic-api', model: 'claude-sonnet-4-6' },
      ],
    };

    const opusScopedHit = pickModelGroupCandidate(route, [
      makeFact([week(52, 48), shortWindow(91, 0.2)], { modelName: 'Opus', sourceName: 'Claude Main' }),
      makeFact([week(52, 48), shortWindow(18, 3)], { modelName: 'Sonnet', sourceName: 'Claude Main' }),
      makeFact(null, { payAsYouGo: true, modelName: 'Sonnet API', sourceName: 'API' }),
    ], { now: NOW });

    expect(opusScopedHit.index).toBe(1);
    expect(opusScopedHit.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10, quota: { usedPercent: 91 } });
    expect(opusScopedHit.trace[1]).toMatchObject({ state: 'picked' });

    const sharedBucketHit = pickModelGroupCandidate(route, [
      makeFact([week(90, 48), shortWindow(20, 3)], { modelName: 'Opus', sourceName: 'Claude Main' }),
      makeFact([week(90, 48), shortWindow(18, 3)], { modelName: 'Sonnet', sourceName: 'Claude Main' }),
      makeFact(null, { payAsYouGo: true, modelName: 'Sonnet API', sourceName: 'API' }),
    ], { now: NOW });

    expect(sharedBucketHit.index).toBe(2);
    expect(sharedBucketHit.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });
    expect(sharedBucketHit.trace[1]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });
    expect(sharedBucketHit.trace[2]).toMatchObject({ state: 'picked' });
  });

  it('hard-stops with null index when all candidates hit reserve instead of falling back to soonest or credits', () => {
    const route: ModelGroupRoute = {
      id: 'r-hard-stop',
      name: 'Hard Stop',
      strategy: 'order',
      reservePercent: 10,
      candidates: [
        { agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', accountId: 'a', allowCredits: true },
        { agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', accountId: 'b', allowCredits: true },
      ],
    };

    const picked = pickModelGroupCandidate(route, [
      makeFact([week(91, 2)], { credits: true }),
      makeFact([week(100, 1)], { credits: true }),
    ], { now: NOW });

    expect(picked.index).toBeNull();
    expect(picked.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });
    expect(picked.trace[1]).toMatchObject({ state: 'skipped', why: 'limited', reservePercent: 10 });
    expect(isBelowReserveUnavailable({ outcome: 'unavailable', groupName: 'Hard Stop', trace: [picked.trace[1]!] })).toBe(true);
    expect(isBelowReserveUnavailable({
      outcome: 'unavailable',
      groupName: 'No Reserve',
      trace: [{ ...picked.trace[1]!, reservePercent: undefined }],
    })).toBe(false);

    const unapprovedCreditsRoute: ModelGroupRoute = {
      id: 'r-hard-stop-no-credits-flag',
      name: 'Hard Stop Unapproved Credits',
      strategy: 'order',
      reservePercent: 10,
      candidates: [{ agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', accountId: 'a' }],
    };
    const belowReserveOnly = pickModelGroupCandidate(unapprovedCreditsRoute, [
      makeFact([week(91, 2)], { credits: true }),
    ], { now: NOW });
    expect(belowReserveOnly.index).toBeNull();
    expect(belowReserveOnly.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });
    expect(belowReserveOnly.creditsExcludedIndices).toBeUndefined();
  });

  it('isolates different reserve thresholds across independent routes and uses the stricter floor for merged inner routes', () => {
    const candidate = { agentKind: 'cc' as const, providerId: 'claude', model: 'claude-opus-4-6', accountId: 'main' };
    const factAt18 = [makeFact([week(82, 24)])];

    const routeA: ModelGroupRoute = { id: 'ra', name: 'A', strategy: 'order', reservePercent: 20, candidates: [candidate] };
    const routeB: ModelGroupRoute = { id: 'rb', name: 'B', strategy: 'order', reservePercent: 10, candidates: [candidate] };

    expect(pickModelGroupCandidate(routeA, factAt18, { now: NOW }).index).toBeNull();
    expect(pickModelGroupCandidate(routeB, factAt18, { now: NOW }).index).toBe(0);

    const expanded = expandMergedSources(
      {
        id: 'outer',
        name: 'Outer',
        strategy: 'order',
        reservePercent: 10,
        candidates: [{ agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', merged: { id: 'auto:claude', model: 'opus' } }],
      },
      {
        sourceRoutes: [{ id: 'auto:claude', name: 'Claude', strategy: 'expiring', reservePercent: 20, auto: true, sources: [{ providerId: 'claude', accountId: 'main' }] }],
        routes: [{
          id: 'src:child',
          name: 'Claude Opus',
          strategy: 'expiring',
          reservePercent: 20,
          parent: { id: 'auto:claude', name: 'Claude', model: 'opus' },
          candidates: [candidate],
        }],
      },
    );
    expect(expanded.candidates[0]?.via?.reservePercent).toBe(20);
    const nestedPick = pickModelGroupCandidate(expanded, factAt18, { now: NOW });
    expect(nestedPick.index).toBeNull();
    expect(nestedPick.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 20 });
  });

  it.each([91, 100])('switches within the same account when only the current model scoped window is %i%% used', async (scopedUsed) => {
    const opus = { agentKind: 'cc' as const, providerId: 'claude', model: 'claude-opus-4-6', accountId: 'main' };
    const sonnet = { agentKind: 'cc' as const, providerId: 'claude', model: 'claude-sonnet-4-6', accountId: 'main' };
    const route: ModelGroupRoute = {
      id: 'r-mid',
      name: 'Daily',
      strategy: 'order',
      reservePercent: 10,
      candidates: [opus, sonnet],
    };

    const run = (facts: ModelGroupCandidateFacts[], autoSwitch?: false) => evaluateModelGroupBeforeSend({
      readBinding: () => ({ selection: { type: 'route', id: 'r-mid' }, pickedKey: modelGroupCandidateKey(opus), at: NOW }),
      config: () => normalizeModelGroupsConfig({ routes: [{ ...route, ...(autoSwitch === false ? { autoSwitch } : {}) }] }),
      candidateFacts: async () => facts,
      now: () => NOW,
    }, 's1', {
      source: 'desktop',
      agentKind: 'cc',
      providerId: 'claude',
      model: 'claude-opus-4-6',
      lastTurnEndedAt: NOW - 30_000,
    }, { hasImages: false });

    const switched = await run([
      makeFact([week(52, 48), shortWindow(scopedUsed, 3)], { modelName: 'Opus', sourceName: 'Claude Main' }),
      makeFact([week(52, 48), shortWindow(20, 3)], { modelName: 'Sonnet', sourceName: 'Claude Main' }),
    ]);
    expect(switched).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      target: { providerId: 'claude', model: 'claude-sonnet-4-6', accountId: 'main' },
    });

    const blockedAll = await run([
      makeFact([week(91, 48)], { modelName: 'Opus', sourceName: 'Claude Main' }),
      makeFact([week(91, 48)], { modelName: 'Sonnet', sourceName: 'Claude Main' }),
    ]);
    expect(blockedAll).toEqual({
      action: 'block',
      reason: 'below-reserve',
      groupName: 'Daily',
      reasons: ['belowReserve'],
    });

    const blockedAutoSwitchOff = await run([
      makeFact([week(52, 48), shortWindow(scopedUsed, 3)], { modelName: 'Opus', sourceName: 'Claude Main' }),
      makeFact([week(52, 48), shortWindow(20, 3)], { modelName: 'Sonnet', sourceName: 'Claude Main' }),
    ], false);
    expect(blockedAutoSwitchOff).toEqual({
      action: 'block',
      reason: 'below-reserve',
      groupName: 'Daily',
      reasons: scopedUsed === 100 ? ['belowReserve', 'limited'] : ['belowReserve'],
    });
  });

  it('evaluates the actual account of an already-bound pool source before reusing it', async () => {
    const pool = { agentKind: 'cc' as const, providerId: 'claude', model: 'claude-opus-4-6' };
    const standby = { agentKind: 'cc' as const, providerId: 'backup', model: 'claude-opus-4-6' };
    const selected: ModelGroupRoute = { id: 'bound-pool', name: 'Daily', strategy: 'order', reservePercent: 10, candidates: [pool, standby] };
    const key = modelGroupCandidateKey(pool);
    const result = await evaluateModelGroupBeforeSend({
      readBinding: () => ({ selection: { type: 'route', id: selected.id }, pickedKey: key, at: NOW }),
      readTaskAccount: () => 'existing',
      config: () => ({ routes: [selected] }),
      candidateFacts: async (_route, _context, options) => [
        makeFact([week(options?.boundQuotaSource?.key === key && options.boundQuotaSource.accountId === 'existing' ? 95 : 20, 48)]),
        makeFact([week(20, 48)]),
      ],
      now: () => NOW,
    }, 'bound', { source: 'desktop', ...pool, lastTurnEndedAt: NOW - 1000 }, {});
    expect(result).toMatchObject({ action: 'switch', currentBelowReserve: true, target: { providerId: 'backup' } });
  });

  it('round-trips belowReserve over remote wire format and localizes skipped and unavailable messages', () => {
    const result: ModelGroupResolveResult = {
      outcome: 'unavailable',
      groupName: 'Daily',
      trace: [{
        agentKind: 'cc',
        providerId: 'claude',
        model: 'claude-opus-4-6',
        modelName: 'Opus',
        sourceName: 'Claude',
        state: 'skipped',
        why: 'belowReserve',
        reservePercent: 10,
        quota: week(91, 12),
      }],
    };
    const wire = JSON.parse(JSON.stringify(modelGroupResolveResultForRemote(result)));
    expect([wire.trace[0].why, wire.trace[0].pickWhy]).toEqual(['limited', 'belowReserve']);
    expect(modelGroupResolveResultFromRemote(wire)).toEqual(result);

    const t = (key: string, values?: Record<string, unknown>) =>
      (values?.percent !== undefined ? `${key}:${String(values.percent)}` : values?.name ? `${key}:${String(values.name)}` : key);
    expect(modelGroupWhyText({ why: 'belowReserve', reservePercent: 10, quota: null }, t, 'en'))
      .toBe('modelGroups.why.belowReservePercent:10');
    expect(modelGroupWhyText({ why: 'belowReserve', quota: null }, t, 'en'))
      .toBe('modelGroups.why.belowReserve');
    expect(localizeUnavailableModelGroup('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"Daily","reasons":["belowReserve"]}', t))
      .toBe('modelGroups.picker.switchUnavailable:Daily modelGroups.why.belowReserve');
  });

  it('gives inner pool quota precedence over shadowed local windows for reserve checks', () => {
    const groupRoute: ModelGroupRoute = {
      id: 'inner-precedence',
      name: 'Pool',
      strategy: 'order',
      reservePercent: 10,
      candidates: [
        { agentKind: 'cc', providerId: 'claude-pool', model: 'claude-opus-4-6' },
      ],
    };
    const healthyInner = pickModelGroupCandidate(groupRoute, [
      {
        available: true,
        modelName: 'Opus',
        sourceName: 'Claude Pool',
        windows: [week(95, 12)],
        inner: { limited: false, fiveHourTight: false, urgency: 10, headroom: 80 },
      },
    ], { now: NOW });
    expect(healthyInner.index).toBe(0);

    const lowInner = pickModelGroupCandidate(groupRoute, [
      {
        available: true,
        modelName: 'Opus',
        sourceName: 'Claude Pool',
        windows: [week(20, 12)],
        inner: { limited: false, fiveHourTight: false, urgency: 10, headroom: 5 },
      },
    ], { now: NOW });
    expect(lowInner.index).toBeNull();
    expect(lowInner.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });

    const limitedInnerWithCredits = pickModelGroupCandidate(groupRoute, [
      {
        available: true,
        modelName: 'Opus',
        sourceName: 'Claude Pool',
        credits: true,
        windows: [week(20, 12)],
        inner: { limited: true, limitedUntilMs: NOW + 3_600_000, fiveHourTight: false, urgency: null, headroom: 0 },
      },
    ], { now: NOW });
    expect(limitedInnerWithCredits.index).toBeNull();

    const fiveHourLowInner = pickModelGroupCandidate(groupRoute, [
      {
        available: true,
        modelName: 'Opus',
        sourceName: 'Claude Pool',
        windows: [week(20, 12)],
        inner: { limited: false, fiveHourTight: false, urgency: 10, headroom: 70, minWindowLeft: 5 },
      },
    ], { now: NOW });
    expect(fiveHourLowInner.index).toBeNull();
    expect(fiveHourLowInner.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });
  });

  it('still hard-blocks mid-session when current drops straight to 0% on a reserved route', async () => {
    const opus = { agentKind: 'cc' as const, providerId: 'claude', model: 'claude-opus-4-6' };
    const noAutoRoute: ModelGroupRoute = {
      id: 'zero-drop-no-auto',
      name: 'NoAuto',
      strategy: 'order',
      autoSwitch: false,
      reservePercent: 10,
      candidates: [
        opus,
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
      ],
    };
    const blockedNoAuto = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: noAutoRoute.id }, pickedKey: modelGroupCandidateKey(opus), at: NOW }),
        config: () => ({ routes: [noAutoRoute] }),
        candidateFacts: async () => [
          { available: true, modelName: 'Opus', sourceName: 'Claude', credits: true, windows: [week(100, 12)] },
          { available: true, modelName: 'GPT', sourceName: 'OpenAI', windows: [week(20, 12)] },
        ],
        now: () => NOW + 1_000,
      },
      'sess-zero-no-auto',
      { source: 'desktop', agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', lastTurnEndedAt: NOW },
      {},
    );
    expect(blockedNoAuto).toEqual({
      action: 'block',
      reason: 'below-reserve',
      groupName: 'NoAuto',
      reasons: ['belowReserve', 'limited'],
    });

    const singleRoute: ModelGroupRoute = {
      id: 'zero-drop-only',
      name: 'OnlyOne',
      strategy: 'order',
      reservePercent: 10,
      candidates: [opus],
    };
    const blockedOnly = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: singleRoute.id }, pickedKey: modelGroupCandidateKey(opus), at: NOW }),
        config: () => ({ routes: [singleRoute] }),
        candidateFacts: async () => [
          { available: true, modelName: 'Opus', sourceName: 'Claude', credits: true, windows: [week(100, 12)] },
        ],
        now: () => NOW + 1_000,
      },
      'sess-zero-only',
      { source: 'desktop', agentKind: 'cc', providerId: 'claude', model: 'claude-opus-4-6', lastTurnEndedAt: NOW },
      {},
    );
    expect(blockedOnly).toEqual({
      action: 'block',
      reason: 'below-reserve',
      groupName: 'OnlyOne',
      reasons: ['belowReserve', 'limited'],
    });
  });

  it('ignores below-reserve vision candidates when falling back from a disabled member in an auto route', async () => {
    const disabledCurrent = { agentKind: 'cc' as const, providerId: 'claude-a', model: 'claude-opus-4-6', off: true };
    const visionBelowReserve = { agentKind: 'cc' as const, providerId: 'claude-b', model: 'claude-opus-4-6' };
    const healthyTextOnly = { agentKind: 'cc' as const, providerId: 'claude-c', model: 'claude-opus-4-6' };
    const autoChild: ModelGroupRoute = {
      id: 'src:auto:anthropic|opus',
      name: 'Opus',
      strategy: 'order',
      reservePercent: 10,
      parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
      candidates: [disabledCurrent, visionBelowReserve, healthyTextOnly],
    };
    const decision = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: autoChild.id }, pickedKey: modelGroupCandidateKey(disabledCurrent), at: NOW }),
        config: () => ({ routes: [autoChild] }),
        candidateFacts: async () => [
          { available: true, modelName: 'Opus', sourceName: 'Claude A', acceptsImage: true, windows: [week(20, 12)] },
          { available: true, modelName: 'Opus', sourceName: 'Claude B', acceptsImage: true, credits: true, windows: [week(92, 12)] },
          { available: true, modelName: 'Opus', sourceName: 'Claude C', acceptsImage: false, windows: [week(20, 12)] },
        ],
        now: () => NOW + 1_000,
      },
      'sess-disabled-auto',
      { source: 'desktop', agentKind: 'cc', providerId: 'claude-a', model: 'claude-opus-4-6', lastTurnEndedAt: NOW },
      { hasImages: true },
    );
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'source-disabled',
      target: { providerId: 'claude-c', model: 'claude-opus-4-6' },
    });

    const blockedDisabled = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: autoChild.id }, pickedKey: modelGroupCandidateKey(disabledCurrent), at: NOW }),
        config: () => ({ routes: [autoChild] }),
        candidateFacts: async () => [
          { available: true, modelName: 'Opus', sourceName: 'Claude A', acceptsImage: true, windows: [week(92, 12)] },
          { available: true, modelName: 'Opus', sourceName: 'Claude B', acceptsImage: true, windows: [week(95, 12)] },
          { available: true, modelName: 'Opus', sourceName: 'Claude C', acceptsImage: false, windows: [week(91, 12)] },
        ],
        now: () => NOW + 1_000,
      },
      'sess-disabled-auto-blocked',
      { source: 'desktop', agentKind: 'cc', providerId: 'claude-a', model: 'claude-opus-4-6', lastTurnEndedAt: NOW },
      {},
    );
    expect(blockedDisabled).toEqual({
      action: 'block',
      reason: 'below-reserve',
      groupName: 'Anthropic',
      reasons: ['off', 'belowReserve'],
    });
  });

  it('respects route reservePercent in modelGroupCandidateHasQuota and image fallback filtering', () => {
    const reservedRoute: ModelGroupRoute = {
      id: 'r-reserve-vision',
      name: 'Reserved Vision',
      strategy: 'order',
      reservePercent: 10,
      candidates: [
        { agentKind: 'cc', providerId: 'claude-vision', model: 'claude-opus-4-6' },
        { agentKind: 'cc', providerId: 'claude-text', model: 'claude-sonnet-4-6' },
      ],
    };
    const belowReserveVisionFact = makeFact([week(92, 12)], { acceptsImage: true });
    const healthyNonVisionFact = makeFact([week(20, 12)], { acceptsImage: false });

    expect(modelGroupCandidateHasQuota(reservedRoute.candidates[0]!, belowReserveVisionFact, NOW, reservedRoute)).toBe(false);
    expect(modelGroupCandidateHasQuota(reservedRoute.candidates[1]!, healthyNonVisionFact, NOW, reservedRoute)).toBe(true);

    const picked = pickModelGroupCandidate(reservedRoute, [belowReserveVisionFact, healthyNonVisionFact], {
      now: NOW,
      needsImage: true,
    });
    expect(picked.index).toBe(1);
    expect(picked.image).toBe('fallback');
    expect(picked.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 10 });
  });
});
