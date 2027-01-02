import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  expandMergedSources,
  modelGroupCandidateKey,
  modelGroupResolveResultForRemote,
  modelGroupResolveResultFromRemote,
  normalizeModelGroupsConfig,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { buildModelGroupRouteNote, modelGroupSkippedSourcesText, modelGroupWhyText } from '../../../shared/modelGroupRouteNoteText.js';
import { candidateReservePercent, pickModelGroupCandidate, type ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver } from '../resolver.js';
import { beginRouteObservation, observeRouteEvent } from '../routeQuality.js';
import {
  clearRouteScopeFailures,
  clearRouteSourceFailure,
  recordRouteSourceFailure,
  resetRouteSourceCooldownsForTests,
  routeSourceCooldownUntil,
  routeSourceCooldownDetails,
} from '../sourceCooldown.js';
import { augmentRouteWithSameAccountRemoteFailovers, effectiveModelGroupsConfig } from '../sourceRoutes.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';

const NOW = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

function codexView(
  id: string,
  name: string,
  accountKeys: string[],
  models = ['gpt-6.2-sol'],
): ProviderView {
  return {
    id,
    name,
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'oauth' },
    connected: true,
    logoKind: 'openai',
    routing: { codex: {} },
    subscriptionAccountKeys: accountKeys,
    models: {
      codex: models.map((modelId, sortOrder) => ({
        id: modelId,
        name: modelId.toUpperCase(),
        group: 'gpt',
        sortOrder,
        contextWindow: 200_000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
      })),
    },
  } as unknown as ProviderView;
}

describe('sourceCooldown and same-account remote failover', () => {
  afterEach(() => {
    resetRouteSourceCooldownsForTests();
  });

  it('tracks bounded escalating cooldowns per account, providerWide, device, and model, and clears on success or scope reset', () => {
    const scope = 'owner-1';
    const acct1: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' };
    const acct2: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2-sol' };
    const remote: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' };

    const first = recordRouteSourceFailure(scope, acct1, 'connection', { now: NOW });
    expect(first).toBe(NOW + 120_000);
    expect(routeSourceCooldownUntil(scope, acct1, NOW + 1_000)).toBe(first);
    expect(routeSourceCooldownUntil(scope, acct2, NOW + 1_000)).toBeNull();

    const second = recordRouteSourceFailure(scope, acct1, 'connection', { now: NOW + 1_000 });
    expect(second).toBe(NOW + 1_000 + 240_000);
    expect(routeSourceCooldownUntil(scope, acct1, second + 1)).toBeNull();

    const wide = recordRouteSourceFailure(scope, acct1, 'connection', { now: NOW, providerWide: true });
    expect(routeSourceCooldownUntil(scope, acct1, NOW + 10)).toBe(wide);
    expect(routeSourceCooldownUntil(scope, acct2, NOW + 10)).toBe(wide);
    expect(routeSourceCooldownUntil(scope, remote, NOW + 10)).toBeNull();

    clearRouteSourceFailure(scope, acct1);
    expect(routeSourceCooldownUntil(scope, acct1, NOW + 10)).toBeNull();
    expect(routeSourceCooldownUntil(scope, acct2, NOW + 10)).toBeNull();

    const devUntil = recordRouteSourceFailure(scope, remote, 'device', { now: NOW });
    expect(devUntil).toBe(NOW + 90_000);
    expect(routeSourceCooldownUntil(scope, remote, NOW + 10)).toBe(devUntil);

    clearRouteScopeFailures(scope, { agentDeviceId: 'studio' });
    expect(routeSourceCooldownUntil(scope, remote, NOW + 10)).toBeNull();

    const billing = recordRouteSourceFailure(scope, acct2, 'billing', { now: NOW });
    expect(billing).toBe(NOW + 300_000);
    const sessionToken = {};
    beginRouteObservation(
      sessionToken,
      1,
      scope,
      { providerId: 'openai', accountId: 'a2', agentKind: 'codex', model: 'gpt-6.2-sol' },
      NOW + 1_000,
    );
    observeRouteEvent(
      sessionToken,
      { type: 'done', data: { result: 'ok' }, sessionTurnGeneration: 1 } as never,
      true,
      NOW + 2_000,
    );
    expect(routeSourceCooldownUntil(scope, acct2, NOW + 2_000)).toBeNull();
  });

  it('explains a shared connection cooldown in the skipped source trace until it expires', () => {
    const route: ModelGroupRoute = {
      id: 'shared-cooldown', name: 'Route', strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol' },
        { agentKind: 'codex', providerId: 'openai-b', model: 'gpt-6.2-sol' },
      ],
    };
    const scope = 'shared-session-scope';
    const until = recordRouteSourceFailure(scope, route.candidates[0], 'connection', { now: NOW });
    expect(until).toBe(NOW + 120_000);
    const now = NOW + 78_000;
    const details = routeSourceCooldownDetails(scope, route.candidates[0], now);
    expect(details).toEqual({ untilMs: until, kind: 'connection', scope: 'provider' });
    const facts: ModelGroupCandidateFacts[] = [
      { available: true, modelName: 'Sol', sourceName: 'A', windows: null, coolingUntilMs: details?.untilMs, cooldownKind: details?.kind, cooldownScope: details?.scope },
      { available: true, modelName: 'Sol', sourceName: 'B', windows: null },
    ];
    const result = pickModelGroupCandidate(route, facts, { now });
    expect(result.index).toBe(1);
    expect(result.trace[0]).toMatchObject({ state: 'skipped', why: 'cooldown', coolingUntilMs: until });
    const t = (key: string, values?: Record<string, unknown>) => `${key}:${JSON.stringify(values ?? {})}`;
    vi.useFakeTimers();
    vi.setSystemTime(now);
    expect(modelGroupSkippedSourcesText(result.trace, t, 'en', () => '')).toContain('42');
    expect(modelGroupSkippedSourcesText(result.trace, t, 'en', () => '')).toContain('modelGroups.cooldownKind.connection');
    expect(modelGroupSkippedSourcesText(result.trace, t, 'en', () => '')).toContain('modelGroups.cooldownScope.provider');
    const routed = {
      outcome: 'routed' as const, groupName: 'Route', route: route.candidates[1],
      modelName: 'Sol', sourceName: 'B', why: 'order' as const, quota: null, trace: result.trace,
    };
    expect(buildModelGroupRouteNote(routed, 'Sol', t, 'en', () => '')?.reason).toContain('42');
    const wire = modelGroupResolveResultForRemote(routed);
    expect(wire.trace[0].why).toBe('unavailable');
    expect(modelGroupResolveResultFromRemote(wire).trace[0]).toMatchObject({ why: 'cooldown', coolingUntilMs: until });
    expect(modelGroupWhyText({ why: 'cooldown', quota: null, coolingUntilMs: until }, t, 'en')).toContain('modelGroups.settings.temporarilyUnavailable');
    vi.setSystemTime(now + 30_000);
    expect(modelGroupWhyText(result.trace[0], t, 'en')).toContain('42');
    expect(buildModelGroupRouteNote(routed, 'Sol', t, 'en', () => '')?.reason).toContain('42');
    expect(buildModelGroupRouteNote(routed, 'Sol', t, 'en', () => '')?.reason).not.toContain('12');
    vi.useRealTimers();
    facts[0].coolingUntilMs = routeSourceCooldownUntil(scope, route.candidates[0], until);
    expect(pickModelGroupCandidate(route, facts, { now: until }).index).toBe(0);
    facts[0].available = false;
    expect(pickModelGroupCandidate(route, facts, { now: until }).trace[0].why).toBe('unavailable');
  });

  it('demotes cooling candidates behind healthy ones and falls back to earliest-expiring when all candidates are cooling', () => {
    const route: ModelGroupRoute = {
      id: 'r-cool',
      name: 'Route',
      strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol' },
        { agentKind: 'codex', providerId: 'openai-b', model: 'gpt-6.2-sol' },
      ],
    };
    const oneCooling: ModelGroupCandidateFacts[] = [
      { available: true, modelName: 'Sol', sourceName: 'A', windows: null, coolingUntilMs: NOW + 120_000 },
      { available: true, modelName: 'Sol', sourceName: 'B', windows: null },
    ];
    const pickedHealthy = pickModelGroupCandidate(route, oneCooling, { now: NOW });
    expect(pickedHealthy.index).toBe(1);

    const allCooling: ModelGroupCandidateFacts[] = [
      { available: true, modelName: 'Sol', sourceName: 'A', windows: null, coolingUntilMs: NOW + 180_000 },
      { available: true, modelName: 'Sol', sourceName: 'B', windows: null, coolingUntilMs: NOW + 60_000 },
    ];
    const pickedEarliest = pickModelGroupCandidate(route, allCooling, { now: NOW });
    expect(pickedEarliest.index).toBe(1);
  });

  it('keeps sourceRoutes clean while dynamically failing over to same-account remote when local provider fails, with zero remote RPCs when local is healthy', async () => {
    const localView = codexView('openai', 'OpenAI', ['acct-shared', 'acct-two']);
    const remoteView = codexView('openai', 'OpenAI', ['acct-shared']);
    const catalog = {
      views: [localView],
      localAccounts: new Map([['openai', [
        { id: 'default', label: 'acct-shared', accountKey: 'acct-shared', usable: true },
        { id: 'acct-2', label: 'acct-two', accountKey: 'acct-two', usable: true },
      ]]]),
      agents: ['codex'] as const,
      remote: new Map([['company-studio', [remoteView]]]),
      available: () => true,
    };

    const effective = effectiveModelGroupsConfig({ routes: [] }, catalog);
    const autoOpenAi = effective.sourceRoutes?.find((sr) => sr.id === 'auto:openai');
    expect(autoOpenAi?.sources.some((s) => s.agentDeviceId === 'company-studio')).toBe(false);

    const solRoute = effective.routes.find((r) => r.parent?.id === 'auto:openai' && r.candidates.some((c) => c.model === 'gpt-6.2-sol'))!;
    expect(solRoute).toBeDefined();
    expect(solRoute.candidates.some((c) => c.agentDeviceId === 'company-studio')).toBe(false);

    const expanded = augmentRouteWithSameAccountRemoteFailovers(solRoute, catalog, effective);
    const remoteCandidate = expanded.route.candidates.find((c) => c.agentDeviceId === 'company-studio');
    expect(remoteCandidate).toBeDefined();
    expect(remoteCandidate?.tier).toBe('fallback');
    expect(expanded.failoverCovers.get(modelGroupCandidateKey(remoteCandidate!))).toContain(
      modelGroupCandidateKey(solRoute.candidates[0]!),
    );

    const disabledConfig = {
      ...effective,
      autoSources: {
        'auto:openai': [{ providerId: 'openai', agentDeviceId: 'company-studio', off: true }],
      },
    };
    const disabledExpanded = augmentRouteWithSameAccountRemoteFailovers(solRoute, catalog, disabledConfig);
    expect(disabledExpanded.route.candidates.some((c) => c.agentDeviceId === 'company-studio')).toBe(false);

    const remoteViewsSpy = vi.fn(async () => ({ stale: false, views: [remoteView] }));
    const remoteQuotaSpy = vi.fn(async () => new Map([['company-studio\u0000openai', [{ usedPercent: 20, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }]]]));
    const resolver = createModelGroupResolver({
      config: () => effective,
      views: async () => [localView],
      agents: () => ['codex'],
      localAccount: () => ({ available: true, label: 'acct-shared', accountKey: 'acct-shared' }),
      localSubscriptionQuota: async () => ({
        windows: [{ usedPercent: 10, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }],
        credits: false,
      }),
      harnessInstalled: async () => true,
      locations: async () => ({ status: 'ok', locations: [{ agentDeviceId: 'company-studio' }] }),
      remoteViews: remoteViewsSpy,
      quotaWindows: remoteQuotaSpy,
      augmentFailoverRoute: (route, cfg) => augmentRouteWithSameAccountRemoteFailovers(route, catalog, cfg),
      scope: () => 'owner-failover',
      now: () => NOW,
    });

    const healthyPick = await resolver.resolve({ selection: { type: 'route', id: solRoute.id } });
    expect(healthyPick.outcome).toBe('routed');
    if (healthyPick.outcome === 'routed') {
      expect(healthyPick.route.agentDeviceId).toBeUndefined();
    }
    expect(remoteViewsSpy).not.toHaveBeenCalled();

    recordRouteSourceFailure('owner-failover', { providerId: 'openai' }, 'connection', {
      now: NOW,
      providerWide: true,
    });
    const failoverPick = await resolver.resolve({ selection: { type: 'route', id: solRoute.id } });
    expect(failoverPick.outcome).toBe('routed');
    if (failoverPick.outcome === 'routed') {
      expect(failoverPick.route.agentDeviceId).toBe('company-studio');
      expect(failoverPick.route.providerId).toBe('openai');
      expect(failoverPick.trace.some(entry => entry.why === 'cooldown' && entry.cooldownKind === 'connection' && entry.cooldownScope === 'provider' && entry.coolingUntilMs === NOW + 120_000)).toBe(true);
    }
    expect(remoteViewsSpy).toHaveBeenCalledTimes(1);

    remoteQuotaSpy.mockResolvedValueOnce(
      new Map([['company-studio\u0000openai', [{ usedPercent: 100, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }]]]),
    );
    const localBrokenResolver = createModelGroupResolver({
      config: () => effective,
      views: async () => [{ ...localView, connected: false } as ProviderView],
      agents: () => ['codex'],
      localAccount: () => ({ available: false, label: 'acct-shared' }),
      harnessInstalled: async () => true,
      locations: async () => ({ status: 'ok', locations: [{ agentDeviceId: 'company-studio' }] }),
      remoteViews: remoteViewsSpy,
      quotaWindows: remoteQuotaSpy,
      augmentFailoverRoute: (route, cfg) => augmentRouteWithSameAccountRemoteFailovers(route, catalog, cfg),
      scope: () => 'owner-failover-exhausted',
      now: () => NOW,
    });
    const exhaustedPick = await localBrokenResolver.resolve({ selection: { type: 'route', id: solRoute.id } });
    expect(exhaustedPick.outcome).toBe('unavailable');
  });

  it('allows remote recovery on scheduled runs unless localOnly is set, skips broken local provider accounts on connectionUnreachable, and supports creditsFallback', async () => {
    const localA1: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' };
    const localA2: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2-sol', allowCredits: true };
    const remoteStudio: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' };
    const route: ModelGroupRoute = {
      id: 'sol-route',
      name: 'Sol',
      strategy: 'order',
      candidates: [localA1, localA2, remoteStudio],
    };
    const baseDeps = {
      readBinding: () => ({
        selection: { type: 'route' as const, id: 'sol-route' },
        pickedKey: modelGroupCandidateKey(localA1),
        at: NOW,
      }),
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        remoteHostId: null,
      }),
      readTaskAccount: () => 'a1',
      isShared: () => false,
      hasGoal: async () => false,
      config: () => normalizeModelGroupsConfig({ routes: [route] }),
      candidateFacts: async () => [
        { available: true, modelName: 'Sol', sourceName: 'Local 1', windows: null },
        { available: true, modelName: 'Sol', sourceName: 'Local 2', windows: null },
        { available: true, modelName: 'Sol', sourceName: 'Company Studio', windows: null },
      ],
      now: () => NOW,
    };

    const scheduledRemoteOffer = await computeModelGroupSwitchOffer(baseDeps, 's-sched', {
      current: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: null },
      visited: new Set(),
      scheduled: true,
      accountUnavailable: true,
      connectionUnreachable: true,
      recordUnavailable: () => {},
    });
    expect(scheduledRemoteOffer).toMatchObject({
      providerId: 'openai',
      agentDeviceId: 'studio',
      model: 'gpt-6.2-sol',
    });

    const localOnlyOffer = await computeModelGroupSwitchOffer(baseDeps, 's-sched', {
      current: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: null },
      visited: new Set(),
      scheduled: true,
      localOnly: true,
      accountUnavailable: true,
      connectionUnreachable: true,
      recordUnavailable: () => {},
    });
    expect(localOnlyOffer).toBeNull();

    const creditsOffer = await computeModelGroupSwitchOffer(
      {
        ...baseDeps,
        candidateFacts: async () => [
          { available: true, modelName: 'Sol', sourceName: 'Local 1', windows: [{ usedPercent: 100, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }] },
          { available: true, modelName: 'Sol', sourceName: 'Local 2', windows: [{ usedPercent: 100, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }], credits: true },
          { available: false, modelName: 'Sol', sourceName: 'Studio', windows: null },
        ],
      },
      's-credits',
      {
        current: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: null },
        visited: new Set(),
        accountUnavailable: true,
        recordUnavailable: () => {},
      },
    );
    expect(creditsOffer).toMatchObject({
      providerId: 'openai',
      accountId: 'a2',
      model: 'gpt-6.2-sol',
    });

    const turnSwitch = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({
          selection: { type: 'route', id: 'sol-route' },
          pickedKey: modelGroupCandidateKey(localA1),
          at: NOW,
        }),
        readTaskAccount: () => 'a1',
        config: () => normalizeModelGroupsConfig({ routes: [route] }),
        candidateFacts: async () => [
          { available: true, modelName: 'Sol', sourceName: 'Local 1', windows: null, coolingUntilMs: NOW + 120_000 },
          { available: true, modelName: 'Sol', sourceName: 'Local 2', windows: null, coolingUntilMs: NOW + 120_000 },
          { available: true, modelName: 'Sol', sourceName: 'Company Studio', windows: null },
        ],
        now: () => NOW,
      },
      's-turn-cool',
      { source: 'desktop', agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol' },
      { hasImages: false },
    );
    expect(turnSwitch).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      target: { providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' },
    });
  });

  it('can move to another model on the same account when only the current model is out of quota', async () => {
    const opus: ModelGroupCandidate = { agentKind: 'cc', providerId: 'anthropic', accountId: 'a1', model: 'claude-opus-5-6' };
    const haiku: ModelGroupCandidate = { ...opus, model: 'claude-haiku-5-5' };
    const decision = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: 'mixed' }, pickedKey: modelGroupCandidateKey(opus), at: NOW }),
        readTaskAccount: () => 'a1',
        config: () => normalizeModelGroupsConfig({ routes: [{ id: 'mixed', name: 'Mixed', strategy: 'order', candidates: [opus, haiku] }] }),
        candidateFacts: async () => [
          { available: false, modelName: 'Opus', sourceName: 'Anthropic', windows: null, quotaLimit: { untilMs: NOW + HOUR_MS } },
          { available: true, modelName: 'Haiku', sourceName: 'Anthropic', windows: null },
        ],
        now: () => NOW,
      },
      's-model-quota',
      { source: 'desktop', agentKind: 'cc', providerId: 'anthropic', model: opus.model },
      { hasImages: false },
    );
    expect(decision).toMatchObject({ action: 'switch', cause: 'preflight-unavailable', target: { accountId: 'a1', model: haiku.model } });
  });

  it('scopes clearRouteScopeFailures by providerMatches, accountId, and local/remote location without dropping unrelated entries', () => {
    const scope = 'scoped-clear';
    const piBroke: ModelGroupCandidate = { agentKind: 'pi', providerId: 'pi-broke', model: 'm1' };
    const openAiA1: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' };
    const openAiA2: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2-sol' };
    const openAiAliasA1: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai-sub-1', accountId: 'a1', model: 'gpt-6.2-sol' };
    const remoteDevice: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' };

    recordRouteSourceFailure(scope, piBroke, 'billing', { now: NOW });
    recordRouteSourceFailure(scope, openAiA1, 'connection', { now: NOW });
    recordRouteSourceFailure(scope, openAiA2, 'connection', { now: NOW });
    recordRouteSourceFailure(scope, openAiAliasA1, 'connection', { now: NOW });
    recordRouteSourceFailure(scope, remoteDevice, 'device', { now: NOW });

    clearRouteScopeFailures(scope, {
      agentDeviceId: null,
      providerMatches: (providerId) => providerId === 'openai' || providerId.startsWith('openai-'),
      accountId: 'a1',
    });

    expect(routeSourceCooldownUntil(scope, openAiA1, NOW + 10)).toBeNull();
    expect(routeSourceCooldownUntil(scope, openAiAliasA1, NOW + 10)).toBeNull();
    expect(routeSourceCooldownUntil(scope, openAiA2, NOW + 10)).not.toBeNull();
    expect(routeSourceCooldownUntil(scope, piBroke, NOW + 10)).not.toBeNull();
    expect(routeSourceCooldownUntil(scope, remoteDevice, NOW + 10)).not.toBeNull();

    clearRouteScopeFailures(scope, { providerId: 'openai' });
    expect(routeSourceCooldownUntil(scope, openAiA2, NOW + 10)).toBeNull();
    expect(routeSourceCooldownUntil(scope, piBroke, NOW + 10)).not.toBeNull();
    expect(routeSourceCooldownUntil(scope, remoteDevice, NOW + 10)).not.toBeNull();
  });

  it('probes deferred same-account remote failovers when the covered local account is below reserve or limited', async () => {
    const scope = 'below-reserve-failover';
    const localView = codexView('openai', 'OpenAI Local', ['acct-a']);
    const remoteView = { ...codexView('openai', 'OpenAI Studio', ['acct-a', 'acct-b']), remoteInvocationEnabled: true };
    let remoteReads = 0;
    const config: ModelGroupsConfig = {
      routes: [{
        id: 'manual-reserve',
        name: 'Manual Reserve',
        strategy: 'order',
        reservePercent: 20,
        candidates: [{ agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' }],
      }],
    };
    const resolver = createModelGroupResolver({
      config: () => config,
      views: async () => [localView],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      scope: () => scope,
      now: () => NOW,
      localAccount: () => ({ available: true, label: 'A1', accountKey: 'acct-a' }),
      localSubscriptionQuota: async () => ({
        windows: [{ usedPercent: 90, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }],
        credits: false,
      }),
      locations: async () => ({ status: 'ok', locations: [{ agentDeviceId: 'studio' }] }),
      remoteViews: async () => {
        remoteReads += 1;
        return { views: [remoteView], stale: false };
      },
      quotaWindows: async () => new Map([
        ['studio\u0000openai', [{ usedPercent: 10, resetAtMs: NOW + HOUR_MS, windowMs: WEEK_MS }]],
      ]),
      augmentFailoverRoute: (route) => augmentRouteWithSameAccountRemoteFailovers(route, {
        views: [localView],
        agents: ['codex'],
        available: () => true,
        localAccounts: new Map([['openai', [{ id: 'a1', label: 'A1', accountKey: 'acct-a', usable: true }]]]),
        remote: new Map([['studio', [remoteView]]]),
      }, config),
    });

    const result = await resolver.resolve({ selection: { type: 'route', id: 'manual-reserve' } });
    expect(remoteReads).toBeGreaterThan(0);
    expect(result).toMatchObject({
      outcome: 'routed',
      route: { providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' },
    });
  });

  it('respects disabled remote sources per owning source route when an automatic group is merged into a custom route', async () => {
    const localOpenAi = codexView('openai', 'OpenAI Local', ['acct-shared', 'acct-two']);
    const remoteOpenAi = codexView('openai', 'OpenAI Studio', ['acct-shared']);
    const localAnthropic = {
      ...codexView('anthropic', 'Anthropic Local', ['anth-shared', 'anth-two'], ['claude-opus-5']),
      agents: ['claude-code'],
      logoKind: 'anthropic',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [{
          id: 'claude-opus-5',
          name: 'CLAUDE-OPUS-5',
          group: 'claude',
          sortOrder: 0,
          contextWindow: 200_000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsFastMode: true,
        }],
      },
    } as unknown as ProviderView;
    const remoteAnthropic = {
      ...localAnthropic,
      name: 'Anthropic Studio',
      subscriptionAccountKeys: ['anth-shared'],
    } as unknown as ProviderView;
    const catalog = {
      views: [localOpenAi, localAnthropic],
      agents: ['codex', 'claude-code'] as const,
      remote: new Map([['company-studio', [remoteOpenAi, remoteAnthropic]]]),
      available: () => true,
    };

    const mergedRow: ModelGroupCandidate = {
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      merged: { id: 'auto:openai', model: 'gpt-6.2-sol' },
    };
    const mergedAnthropicRow: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5',
      merged: { id: 'auto:anthropic', model: 'claude-opus-5' },
    };
    const baseStored: ModelGroupsConfig = {
      routes: [
        { id: 'custom-merged', name: 'Custom Merged', strategy: 'order', candidates: [mergedRow] },
        { id: 'custom-multi', name: 'Custom Multi', strategy: 'order', candidates: [mergedRow, mergedAnthropicRow] },
        {
          id: 'custom-mixed-plain',
          name: 'Custom Mixed Plain',
          strategy: 'order',
          candidates: [
            mergedRow,
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', accountId: 'plain-shared' },
          ],
        },
      ],
      autoReservePercent: { 'auto:openai': 25 },
      autoSources: {
        'auto:openai': [{ providerId: 'openai', agentDeviceId: 'company-studio', off: true }],
      },
    };
    const localAccountCatalog = {
      ...catalog,
      localAccounts: new Map([
        ['openai', [
          { id: 'default', label: 'acct-shared', accountKey: 'acct-shared', usable: true },
          { id: 'acct-2', label: 'acct-two', accountKey: 'acct-two', usable: true },
          { id: 'plain-shared', label: 'acct-shared-plain', accountKey: 'acct-shared', usable: true },
        ]],
        ['anthropic', [
          { id: 'default', label: 'anth-shared', accountKey: 'anth-shared', usable: true },
          { id: 'anth-2', label: 'anth-two', accountKey: 'anth-two', usable: true },
        ]],
      ]),
    };
    const effective = effectiveModelGroupsConfig(baseStored, localAccountCatalog);
    const mergedExpanded = expandMergedSources(effective.routes.find((r) => r.id === 'custom-merged')!, effective);
    expect(mergedExpanded.candidates[0]?.via?.key).toBe(modelGroupCandidateKey(mergedRow));
    expect(mergedExpanded.candidates[0]?.via?.sourceRouteId).toBe('auto:openai');

    const disabledMerged = augmentRouteWithSameAccountRemoteFailovers(mergedExpanded, localAccountCatalog, effective);
    expect(disabledMerged.route.candidates.some((c) => c.agentDeviceId === 'company-studio')).toBe(false);
    expect(disabledMerged.failoverCovers.size).toBe(0);

    const multiExpanded = expandMergedSources(effective.routes.find((r) => r.id === 'custom-multi')!, effective);
    const multiAugmented = augmentRouteWithSameAccountRemoteFailovers(multiExpanded, localAccountCatalog, effective);
    expect(multiAugmented.route.candidates.some((c) => c.providerId === 'openai' && c.agentDeviceId === 'company-studio')).toBe(false);
    expect(multiAugmented.route.candidates.some((c) => c.providerId === 'anthropic' && c.agentDeviceId === 'company-studio')).toBe(true);

    const mixedPlainExpanded = expandMergedSources(effective.routes.find((r) => r.id === 'custom-mixed-plain')!, effective);
    const mixedPlainAugmented = augmentRouteWithSameAccountRemoteFailovers(mixedPlainExpanded, localAccountCatalog, effective);
    const mixedFailover = mixedPlainAugmented.route.candidates.find((c) => c.agentDeviceId === 'company-studio');
    expect(mixedFailover).toBeDefined();
    expect(mixedPlainAugmented.failoverCovers.get(modelGroupCandidateKey(mixedFailover!))).toEqual([
      modelGroupCandidateKey({ agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', accountId: 'plain-shared' }),
    ]);

    for (const candidate of mergedExpanded.candidates) {
      recordRouteSourceFailure('owner-merged-disabled', candidate, 'connection', { now: NOW });
    }
    const resolver = createModelGroupResolver({
      config: () => effective,
      views: async () => [localOpenAi],
      agents: () => ['codex'],
      localAccount: (_providerId, accountId) => ({
        available: true,
        label: accountId,
        accountKey: accountId === 'acct-2' ? 'acct-two' : 'acct-shared',
      }),
      harnessInstalled: async () => true,
      locations: async () => ({ status: 'ok', locations: [{ agentDeviceId: 'company-studio' }] }),
      remoteViews: async () => ({ stale: false, views: [remoteOpenAi] }),
      quotaWindows: async () => new Map(),
      augmentFailoverRoute: (route, cfg) => augmentRouteWithSameAccountRemoteFailovers(route, localAccountCatalog, cfg),
      scope: () => 'owner-merged-disabled',
      now: () => NOW,
    });
    const resolved = await resolver.resolve({ selection: { type: 'route', id: 'custom-merged' } });
    expect(resolved).toMatchObject({
      outcome: 'routed',
      route: { providerId: 'openai', model: 'gpt-6.2-sol' },
    });
    if (resolved.outcome === 'routed') {
      expect(resolved.route.agentDeviceId).toBeUndefined();
    }
  });

  it('inherits the strictest reserve percent when plain and merged local candidates share a dynamic remote failover', () => {
    const localOpenAi = codexView('openai', 'OpenAI Local', ['acct-shared']);
    const remoteOpenAi = codexView('openai', 'OpenAI Studio', ['acct-shared']);
    const catalog = {
      views: [localOpenAi],
      localAccounts: new Map([['openai', [
        { id: 'plain-acct', label: 'Plain', accountKey: 'acct-shared', usable: true },
        { id: 'merged-acct', label: 'Merged', accountKey: 'acct-shared', usable: true },
      ]]]),
      agents: ['codex'] as const,
      remote: new Map([['company-studio', [remoteOpenAi]]]),
      available: () => true,
    };
    const route: ModelGroupRoute = {
      id: 'mixed-reserve',
      name: 'Mixed Reserve',
      strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: 'openai', accountId: 'plain-acct', model: 'gpt-6.2-sol' },
        {
          agentKind: 'codex',
          providerId: 'openai',
          accountId: 'merged-acct',
          model: 'gpt-6.2-sol',
          via: {
            key: '\u0000\u0000merged:auto:openai\u0000gpt-6.2-sol',
            sourceRouteId: 'auto:openai',
            strategy: 'expiring',
            name: 'OpenAI',
            reservePercent: 25,
          },
        },
      ],
    };
    const expanded = augmentRouteWithSameAccountRemoteFailovers(route, catalog);
    const failover = expanded.route.candidates.find((c) => c.agentDeviceId === 'company-studio');
    expect(failover).toBeDefined();
    expect(failover?.via).toBeUndefined();
    expect(failover?.reservePercent).toBe(25);
    expect(candidateReservePercent(expanded.route, failover!)).toBe(25);
  });
});
