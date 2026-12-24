import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import {
  expandMergedSources,
  modelGroupAutoSwitchFor,
  modelGroupCandidateKey,
  modelGroupsConfigForRemote,
  modelGroupsConfigFromRemote,
  normalizeModelGroupsConfig,
  resolveModelGroupCandidateEffort,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { pickModelGroupCandidate } from '../pick.js';
import { createModelGroupResolver } from '../resolver.js';
import { augmentRouteWithSameAccountRemoteFailovers, effectiveModelGroupsConfig } from '../sourceRoutes.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';

const view = (id: string, name: string, agent: string, modelIds: string[], extra: Record<string, unknown> = {}) => ({
  id, name, source: 'builtin', agents: [agent], auth: { method: 'api-key' }, connected: true, routing: { [agent]: {} },
  models: { [agent]: modelIds.map((modelId, sortOrder) => ({
    id: modelId, name: modelId.split('/').pop()!.toUpperCase(), group: 'gpt', sortOrder, contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFastMode: true,
  })) },
  ...extra,
}) as unknown as ProviderView;

const SUBSCRIPTION = view('openai', 'OpenAI', 'codex', ['gpt-6-luna', 'gpt-5.5']);
const ORGANIZATION = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6-luna'], { source: 'organization', logoKind: 'openai-spectrum' });
const GATEWAY = view('xd', 'Cindy AI', 'codex', ['openai/gpt-6-luna'], { logoKind: 'xd' });
const OTHER = view('anthropic', 'Anthropic', 'claude-code', ['claude-opus-5']);
const AGENTS = ['claude-code', 'codex', 'pi'];

const effective = (stored: ModelGroupsConfig, views: ProviderView[]) =>
  effectiveModelGroupsConfig(stored, { views, agents: AGENTS, available: () => true });
const childrenOf = (config: ModelGroupsConfig, parentId: string) => config.routes.filter((route) => route.parent?.id === parentId);
const sources = (candidates: readonly ModelGroupCandidate[]) => candidates.map((item) => `${item.providerId}:${item.model}`);

describe('provider routes', () => {
  it('reads same-account visual standbys only when the local channels cannot serve an image', async () => {
    const account = { subscriptionAccountKeys: ['shared'] };
    const local = view('relay', 'Local', 'codex', ['vision/gpt', 'text/gpt'], account);
    const remote = view('relay', 'Remote', 'codex', ['vision/gpt'], { ...account, remoteInvocationEnabled: true });
    for (const model of [...local.models.codex!, ...remote.models.codex!]) {
      model.supportsImageInput = model.id === 'vision/gpt';
    }
    const catalog = { views: [local], agents: AGENTS, remote: new Map([['desk', [remote]]]), available: () => true };
    const config = effectiveModelGroupsConfig({
      sourceRoutes: [{ id: 'many', name: 'Many', strategy: 'expiring', sources: [{ providerId: 'relay' }] }],
      routes: [],
    }, catalog);
    const child = childrenOf(config, 'many')[0];
    const selection = { type: 'route' as const, id: child.id };
    const context = { hasImages: true };
    let localVision = true;
    let reads = 0;
    const resolver = createModelGroupResolver({
      config: () => config, views: async () => [local], agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'test', now: () => 0,
      localCandidateAvailable: (_view, _agent, model) => localVision || model === 'text/gpt',
      locations: async () => ({ locations: [{ agentDeviceId: 'desk' }] }),
      remoteViews: async () => {
        reads++;
        return { views: [remote], stale: false };
      },
      augmentFailoverRoute: (route, cfg) => augmentRouteWithSameAccountRemoteFailovers(route, catalog, cfg),
    });
    await expect(resolver.resolve({ selection, context })).resolves.toMatchObject({
      outcome: 'routed', route: { model: 'vision/gpt' }, exceptions: [{ type: 'image' }],
    });
    localVision = false;
    await expect(resolver.resolve({ selection })).resolves.toMatchObject({ outcome: 'routed', route: { model: 'text/gpt' } });
    expect(reads).toBe(0);
    await expect(resolver.resolve({ selection, context })).resolves.toMatchObject({
      outcome: 'routed', route: { model: 'vision/gpt', agentDeviceId: 'desk' }, exceptions: [{ type: 'image' }],
    });
    expect(reads).toBe(1);
    const { route, failoverCovers } = augmentRouteWithSameAccountRemoteFailovers({ ...child, strategy: 'order' }, catalog, config);
    const facts = await resolver.candidateFacts(route, context, { failoverCovers });
    expect(facts[route.candidates.findIndex(candidate => candidate.agentDeviceId === 'desk')]).toMatchObject({
      available: true, acceptsImage: true,
    });
  });

  it.each([false, true])('can switch to the second same-account remote channel when the first is unavailable (nested: %s)', async nested => {
    const attrs = { subscriptionAccountKeys: ['account'] };
    const local = view('relay', 'Local', 'codex', ['local/gpt'], attrs);
    const remote = view('relay', 'Remote', 'codex', ['first/gpt', 'second/gpt'], attrs);
    const catalog = { views: [local], agents: AGENTS, remote: new Map([['desk', [remote]]]), available: () => true };
    const config = effectiveModelGroupsConfig({
      sourceRoutes: [{ id: 'many', name: 'Many', strategy: 'order', reservePercent: 20, sources: [{ providerId: 'relay' }] }],
      routes: [{ id: 'outer', name: 'Outer', strategy: 'order', candidates: [
        { agentKind: 'codex', providerId: 'sroute:many', model: 'gpt', merged: { id: 'many', model: 'gpt' } },
      ] }],
    }, catalog);
    const child = childrenOf(config, 'many')[0];
    const current = child.candidates[0];
    const selection = { type: 'route' as const, id: nested ? 'outer' : child.id };
    const deps = {
      readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey(current), at: 0 }),
      readSession: async () => ({ source: 'desktop', ...current }), isShared: () => false, hasGoal: async () => false,
      config: () => config, now: () => 0,
      augmentFailoverRoute: (route: ModelGroupRoute) => augmentRouteWithSameAccountRemoteFailovers(route, catalog, config),
      candidateFacts: async (route: ModelGroupRoute) => route.candidates.map(candidate => ({
        available: candidate.model !== 'first/gpt', windows: null, modelName: candidate.model, sourceName: candidate.providerId,
      })),
    };
    const recovery = {
      current, visited: new Set<string>(), accountUnavailable: false, connectionUnreachable: true as const,
      recordUnavailable: () => {},
    };
    expect(await computeModelGroupSwitchOffer(deps, 's', recovery)).toMatchObject({
      providerId: 'relay', agentDeviceId: 'desk', model: 'second/gpt',
    });
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, unavailableDeviceId: 'desk' })).toBeNull();
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, excludeCurrentModel: true })).toBeNull();
    const route = nested ? expandMergedSources(config.routes.find(item => item.id === 'outer')!, config) : child;
    const expanded = deps.augmentFailoverRoute(route);
    const backups = expanded.route.candidates.filter(candidate => candidate.agentDeviceId === 'desk');
    expect(backups.map(candidate => candidate.model)).toEqual(['first/gpt', 'second/gpt']);
    for (const backup of backups) {
      expect(expanded.failoverCovers.get(modelGroupCandidateKey(backup))).toEqual([modelGroupCandidateKey(current)]);
      if (nested) expect(backup.reservePercent).toBe(20);
    }
    const off = { autoSources: { many: [{ providerId: 'relay', agentDeviceId: 'desk', off: true as const }] } };
    expect(augmentRouteWithSameAccountRemoteFailovers(route, catalog, off).failoverCovers.size).toBe(0);
    expect(augmentRouteWithSameAccountRemoteFailovers({ ...child, parent: undefined }, catalog).failoverCovers.size).toBe(1);
  });

  it('preserves all channels from nine providers through the remote config round trip', () => {
    const providers = Array.from({ length: 9 }, (_, i) => view(`p${i}`, `P${i}`, 'codex', ['first/gpt', 'second/gpt']));
    const config = effective({ routes: [], sourceRoutes: [{ id: 'many', name: 'Many', strategy: 'order',
      sources: providers.map(({ id }) => ({ providerId: id })),
    }] }, providers);
    const child = childrenOf(config, 'many')[0];
    expect(child.candidates).toHaveLength(18);
    const restored = modelGroupsConfigFromRemote(JSON.parse(JSON.stringify(modelGroupsConfigForRemote(config, { includeSourceRoutes: true }))));
    expect(restored.routes.find(({ id }) => id === child.id)?.candidates).toEqual(child.candidates);
    const custom = normalizeModelGroupsConfig({ routes: [{ ...child, id: 'custom', parent: undefined }] });
    expect(custom.routes[0].candidates).toHaveLength(16);
    const oversized = { ...child, candidates: Array.from({ length: 513 }, (_, i) => ({ ...child.candidates[0], model: `channel-${i}/gpt` })) };
    expect(normalizeModelGroupsConfig({ routes: [oversized] }).routes[0].candidates).toHaveLength(512);
  });

  it.each([[1, 'none'], [3, 'none'], [1, 'channel'], [1, 'source']] as const)('keeps provider weight %s independent of its channel count on committed picks (failure: %s)', async (weight, failure) => {
    const providers = [view('a', 'A', 'codex', ['first/gpt', 'second/gpt']), view('b', 'B', 'codex', ['only/gpt'])];
    const config = effective({ routes: [], sourceRoutes: [{ id: 'weighted', name: 'Weighted', strategy: 'weighted',
      sources: [{ providerId: 'a', weight }, { providerId: 'b', weight: 1 }],
    }] }, providers);
    const child = childrenOf(config, 'weighted')[0];
    const resolver = createModelGroupResolver({ config: () => config, views: async () => providers, agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'test', now: () => 0,
      localCandidateAvailable: (provider, _agent, model) => failure === 'none' || provider.id !== 'a' || (failure === 'channel' && model !== 'first/gpt') });
    const picks: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const selection = { type: 'route', id: child.id } as const;
      await resolver.resolve({ selection, dryRun: true });
      await resolver.resolve({ selection });
      const result = await resolver.resolve({ selection });
      expect(resolver.commit(result.decisionId!)).toBe(true);
      if (failure === 'channel' && result.outcome === 'routed' && result.route.providerId === 'a') expect(result.route.model).toBe('second/gpt');
      if (result.outcome === 'routed') picks.push(result.route.providerId);
    }
    expect(picks.filter((id) => id === 'a')).toHaveLength(failure === 'source' ? 0 : 60 * weight / (weight + 1));
    expect(picks.filter((id) => id === 'b')).toHaveLength(failure === 'source' ? 60 : 60 / (weight + 1));
  });

  it.each([false, true])('rotates equally ranked channels on committed automatic picks (nested: %s)', async nested => {
    const providers = [view('relay', 'Relay', 'codex', ['first/gpt', 'second/gpt'])];
    const config = effective({
      sourceRoutes: [{ id: 'channels', name: 'Channels', strategy: 'expiring', sources: [{ providerId: 'relay' }] }],
      routes: nested ? [{ id: 'outer', name: 'Outer', strategy: 'order', candidates: [{
        agentKind: 'codex', providerId: 'sroute:channels', model: 'gpt', merged: { id: 'channels', model: 'gpt' },
      }] }] : [],
    }, providers);
    const selection = { type: 'route', id: nested ? 'outer' : childrenOf(config, 'channels')[0].id } as const;
    const resolver = createModelGroupResolver({ config: () => config, views: async () => providers, agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'test', now: () => 0 });
    const picks: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await resolver.resolve({ selection, dryRun: true });
      const preview = await resolver.resolve({ selection });
      const result = await resolver.resolve({ selection });
      expect(result.outcome).toBe('routed');
      if (result.outcome !== 'routed' || preview.outcome !== 'routed') throw new Error('expected a channel');
      expect(result.route).toEqual(preview.route);
      expect(resolver.commit(result.decisionId!)).toBe(true);
      picks.push(result.route.model);
    }
    expect(picks).toEqual(['first/gpt', 'second/gpt', 'first/gpt', 'second/gpt', 'first/gpt', 'second/gpt']);
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)('remembers each provider channel across committed picks (stateful: %s, nested: %s)', async (stateful, nested) => {
    const providers = [...['a', 'b'].map(id => view(id, id, 'codex', ['first/gpt', 'second/gpt'])),
      view('api', 'API', 'codex', ['gpt'])];
    const config = effective({
      sourceRoutes: [{ id: 'channels', name: 'Channels', strategy: 'expiring', sources: [{ providerId: 'a' }, { providerId: 'b' }] }],
      routes: nested ? [{ id: 'outer', name: 'Outer', strategy: 'rotate', candidates: [
        { agentKind: 'codex', providerId: 'sroute:channels', model: 'gpt', merged: { id: 'channels', model: 'gpt' } },
        { agentKind: 'codex', providerId: 'api', model: 'gpt' },
      ] }] : [],
    }, providers);
    const selection = { type: 'route', id: nested ? 'outer' : childrenOf(config, 'channels')[0].id } as const;
    const resolver = createModelGroupResolver({ config: () => config, views: async () => providers, agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'test', now: () => 0 });
    const expanded = expandMergedSources(config.routes.find(route => route.id === selection.id)!, config);
    const next = async () => {
      if (stateful) {
        const { pick, decisionId } = await resolver.pickWithRouteState({
          selection, groupName: expanded.name, route: expanded, via: [], needsImage: false,
          facts: expanded.candidates.map(candidate => ({ available: true, windows: null, modelName: candidate.model, sourceName: candidate.providerId })),
        });
        if (pick.index === null) throw new Error('expected a channel');
        const candidate = expanded.candidates[pick.index];
        return { decisionId, key: `${candidate.providerId}:${candidate.model}` };
      }
      await resolver.resolve({ selection, dryRun: true });
      const result = await resolver.resolve({ selection });
      if (result.outcome !== 'routed') throw new Error('expected a channel');
      return { decisionId: result.decisionId, key: `${result.route.providerId}:${result.route.model}` };
    };
    const cycle = ['a:first/gpt', 'b:first/gpt', 'a:second/gpt', 'b:second/gpt'];
    const expected = [...cycle, ...cycle].flatMap(key => nested ? [key, 'api:gpt'] : [key]);
    const picks: string[] = [];
    for (let i = 0; i < expected.length; i += 1) {
      const preview = await next();
      const result = await next();
      expect(result.key).toBe(preview.key);
      expect(resolver.commit(result.decisionId!)).toBe(true);
      picks.push(result.key);
    }
    expect(picks).toEqual(expected);
  });

  it('isolates adopted channel cursors across nested rows, accounts and computers', async () => {
    const route: ModelGroupRoute = { id: 'isolated', name: 'Isolated', strategy: 'rotate', candidates:
      ['one', 'two'].flatMap(key => [
        { accountId: 'one' }, { accountId: 'two' }, { agentDeviceId: 'mini' },
      ].flatMap(location => ['first/gpt', 'second/gpt'].map(model => ({
        agentKind: 'codex' as const, providerId: 'relay', model, ...location,
        via: { key, name: key, strategy: 'expiring' as const },
      })))),
    };
    const resolver = createModelGroupResolver({ config: () => ({ routes: [route] }), views: async () => [], agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'test', now: () => 0 });
    const cycle = ['one:one:first/gpt', 'two:one:first/gpt', 'one:two:first/gpt', 'two:two:first/gpt',
      'one:mini:first/gpt', 'two:mini:first/gpt', 'one:one:second/gpt', 'two:one:second/gpt',
      'one:two:second/gpt', 'two:two:second/gpt', 'one:mini:second/gpt', 'two:mini:second/gpt'];
    const expected = [...cycle, ...cycle];
    const picks: string[] = [];
    for (let i = 0; i < expected.length; i += 1) {
      const { pick, decisionId } = await resolver.pickWithRouteState({
        selection: { type: 'route', id: route.id }, groupName: route.name, route, via: [], needsImage: false,
        facts: route.candidates.map(() => ({ available: true, windows: null, modelName: 'GPT', sourceName: 'Relay' })),
      });
      expect(resolver.commit(decisionId!)).toBe(true);
      const candidate = route.candidates[pick.index!];
      picks.push(`${candidate.via!.key}:${candidate.accountId ?? candidate.agentDeviceId}:${candidate.model}`);
    }
    expect(picks).toEqual(expected);
  });

  it.each([
    ['merged', false], ['merged', true], ['direct', false], ['direct', true],
  ] as const)('excludes same-model wire aliases across mixed rows (current: %s, hint: %s)', async (origin, hint) => {
    const model = 'gpt-6.1-sol';
    const providers = [view('relay', 'Relay', 'codex', [`codex-only/${model}`, `coding/${model}`, 'gpt-6-astra']),
      view('direct', 'Direct', 'codex', [`coding/${model}`])];
    const config = effective({
      sourceRoutes: [{ id: 'channels', name: 'Channels', strategy: 'order', sources: [{ providerId: 'relay' }] }],
      routes: [{ id: 'mixed', name: 'Mixed', strategy: 'order', candidates: [
        { agentKind: 'codex', providerId: 'sroute:channels', model, merged: { id: 'channels', model } },
        { agentKind: 'codex', providerId: 'direct', model: `coding/${model}` },
      ] }],
    }, providers);
    let current: ModelGroupCandidate = { agentKind: 'codex', providerId: origin === 'merged' ? 'relay' : 'direct', model: `coding/${model}` };
    const refusedKey = modelGroupCandidateKey(current);
    const deps = {
      readBinding: () => ({ selection: { type: 'route' as const, id: 'mixed' }, pickedKey: modelGroupCandidateKey(current), at: 0 }),
      readSession: async () => ({ source: 'desktop', ...current }), isShared: () => false, hasGoal: async () => false,
      config: () => config, now: () => 0,
      candidateFacts: async (route: ModelGroupRoute) => route.candidates.map(candidate => ({
        available: true, windows: null, modelName: candidate.model, sourceName: candidate.providerId,
      })),
    };
    const recovery = { visited: new Set<string>(), accountUnavailable: false, recordUnavailable: () => {} };
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, current })).not.toBeNull();
    const refusal = { ...recovery, ...(hint ? {} : { excludeCurrentModel: true as const }) };
    const refusalHint = hint ? { excludeCurrentModel: true } : undefined;
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...refusal, current }, refusalHint)).toBeNull();
    config.routes.find(route => route.id === 'mixed')!.candidates.push({ agentKind: 'codex', providerId: 'relay', model: 'gpt-6-astra' });
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...refusal, current }, refusalHint)).toMatchObject({ model: 'gpt-6-astra' });
    current = { agentKind: 'codex', providerId: 'relay', model: 'gpt-6-astra' };
    expect(await computeModelGroupSwitchOffer(deps, 's', {
      ...refusal, current, visited: new Set([refusedKey]),
    }, refusalHint)).toBeNull();
  });

  it.each(['order', 'rotate', 'weighted', 'expiring'] as const)('recovers by full channel identity and respects account-wide failures with %s', async (strategy) => {
    const providers = ['a', 'b'].map((id) => view(id, id.toUpperCase(), 'codex', ['first/gpt', 'second/gpt']));
    const config = effective({ routes: [], sourceRoutes: [{ id: 'recovery', name: 'Recovery', strategy,
      sources: [{ providerId: 'a' }, { providerId: 'b' }],
    }] }, providers);
    const child = childrenOf(config, 'recovery')[0];
    const current = child.candidates[0];
    let otherAvailable = true;
    const deps = {
      readBinding: () => ({ selection: { type: 'route' as const, id: child.id }, pickedKey: modelGroupCandidateKey(current), at: 0 }),
      readSession: async () => ({ source: 'desktop', ...current }), isShared: () => false, hasGoal: async () => false,
      config: () => config, now: () => 0,
      candidateFacts: async () => child.candidates.map((candidate) => ({ available: candidate.providerId === 'a' || otherAvailable, windows: null, modelName: candidate.model, sourceName: candidate.providerId })),
    };
    const recovery = { current, visited: new Set<string>(), accountUnavailable: false, recordUnavailable: () => {} };
    expect(await computeModelGroupSwitchOffer(deps, 's', recovery)).toMatchObject(
      strategy === 'rotate' || strategy === 'expiring' ? { providerId: 'b', model: 'first/gpt' } : { providerId: 'a', model: 'second/gpt' },
    );
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, accountUnavailable: true })).toMatchObject({ providerId: 'b', model: 'first/gpt' });
    otherAvailable = false;
    expect(await computeModelGroupSwitchOffer(deps, 's', recovery)).toMatchObject({ providerId: 'a', model: 'second/gpt' });
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, accountUnavailable: true })).toBeNull();
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, visited: new Set(child.candidates.slice(1).map(modelGroupCandidateKey)) })).toBeNull();
  });

  it.each([false, true])('merges all channels of matching models without duplicating engines (automatic: %s)', (automatic) => {
    const relay = view('relay', 'Relay', 'codex', [
      'codex-only/gpt-6.1-sol', 'coding/gpt-6.1-sol',
      'codex-only/gpt-6-astra', 'coding/gpt-6-astra',
    ], { source: 'user', logoKind: 'openai', subscriptionAccountKeys: ['relay-account'] });
    relay.models.pi = relay.models.codex;
    relay.agents.push('pi');
    relay.routing.pi = {} as ProviderView['routing']['pi'];
    const backup = view('backup', 'Backup', 'codex', [
      'primary/gpt-6.1-sol', 'reserve/gpt-6.1-sol',
      'primary/gpt-6-astra', 'reserve/gpt-6-astra',
    ], { source: 'user', logoKind: 'openai', subscriptionAccountKeys: ['backup-account'] });
    for (const provider of [relay, backup]) {
      for (const model of provider.models.codex ?? []) model.name = model.id;
    }
    const stored: ModelGroupsConfig = automatic ? { routes: [] } : {
      routes: [], sourceRoutes: [{ id: 'relay-coding', name: 'Relay Coding', strategy: 'order',
        sources: [{ providerId: relay.id }, { providerId: backup.id }] }],
    };
    const config = effective(stored, [relay, backup]);
    const children = childrenOf(config, automatic ? 'auto:openai' : 'relay-coding');
    expect(children).toHaveLength(2);
    for (const model of ['gpt-6.1-sol', 'gpt-6-astra']) {
      const child = children.find((route) => route.parent?.model === model)!;
      expect(sources(child.candidates)).toEqual([
        `relay:codex-only/${model}`, `relay:coding/${model}`,
        `backup:primary/${model}`, `backup:reserve/${model}`,
      ]);
      expect(child.name).toBe(model);
      expect(child.candidates.every((candidate) => candidate.agentKind === 'codex')).toBe(true);
      expect(new Set(child.candidates.map(modelGroupCandidateKey)).size).toBe(4);
    }
  });

  it('resolves an available channel on the same provider without changing the merged model identity', async () => {
    const relay = view('relay', 'Relay', 'codex', ['codex-only/gpt-6.1-sol', 'coding/gpt-6.1-sol'], { source: 'user' });
    const stored: ModelGroupsConfig = { routes: [], sourceRoutes: [{
      id: 'relay-coding', name: 'Relay Coding', strategy: 'order', sources: [{ providerId: relay.id }],
    }] };
    const config = effective(stored, [relay]);
    const child = childrenOf(config, 'relay-coding')[0];
    const withoutUnsupported = effectiveModelGroupsConfig(stored, {
      views: [relay], agents: AGENTS, available: (candidate) => candidate.model.startsWith('coding/'),
    });
    expect(childrenOf(withoutUnsupported, 'relay-coding')[0].id).toBe(child.id);
    expect(sources(childrenOf(withoutUnsupported, 'relay-coding')[0].candidates)).toEqual(['relay:coding/gpt-6.1-sol']);
    const resolver = createModelGroupResolver({
      config: () => config, views: async () => [relay], agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      localCandidateAvailable: (_provider, _agent, model) => model.startsWith('coding/'),
      scope: () => 'test', now: () => 0,
    });
    await expect(resolver.resolve({ selection: { type: 'route', id: child.id }, dryRun: true })).resolves.toMatchObject({
      outcome: 'routed', route: { providerId: 'relay', model: 'coding/gpt-6.1-sol', agentKind: 'codex' },
      trace: [
        { model: 'codex-only/gpt-6.1-sol', state: 'skipped', why: 'unavailable' },
        { model: 'coding/gpt-6.1-sol', state: 'picked' },
      ],
    });
  });

  it('keeps an additional remote channel while deduplicating the same account and exact wire model', () => {
    const local = view('openai', 'OpenAI', 'codex', ['coding/gpt-6.1-sol'], { subscriptionAccountKeys: ['same-account'] });
    const remote = view('openai', 'OpenAI', 'codex', ['codex-only/gpt-6.1-sol', 'coding/gpt-6.1-sol'], { subscriptionAccountKeys: ['same-account'] });
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local], agents: AGENTS, available: () => true, remote: new Map([['laptop', [remote]]]),
    });
    const children = childrenOf(config, 'auto:openai');
    expect(children).toHaveLength(1);
    expect(children[0].candidates.map((candidate) => [candidate.model, candidate.agentDeviceId ?? null])).toEqual([
      ['coding/gpt-6.1-sol', null], ['codex-only/gpt-6.1-sol', 'laptop'],
    ]);
  });

  it.each([false, true])('preserves the remote source weight when a shared standby takes over (nested: %s)', async nested => {
    const account = { subscriptionAccountKeys: ['shared'] };
    const shared = 'coding/gpt-6-luna';
    const distinct = 'codex-only/gpt-6-luna';
    const local = view('openai', 'Local', 'codex', [shared], account);
    const remote = (models: string[]) => view('openai', 'Remote', 'codex', models, { ...account, remoteInvocationEnabled: true });
    const catalog = { views: [local, ORGANIZATION], agents: AGENTS, available: () => true,
      remote: new Map([['laptop', [remote([distinct, shared])]]]) };
    const config = effectiveModelGroupsConfig({
      autoStrategy: { 'auto:openai': 'weighted' },
      autoSources: { 'auto:openai': [
        { providerId: 'openai', weight: 5 }, { providerId: 'openai', agentDeviceId: 'laptop', weight: 3 },
        { providerId: 'byok-1', weight: 1 },
      ] },
      routes: nested ? [{ id: 'outer', name: 'Outer', strategy: 'order', candidates: [{
        agentKind: 'codex', providerId: 'sroute:auto:openai', model: 'gpt-6-luna', weight: 7,
        merged: { id: 'auto:openai', model: 'gpt-6-luna' },
      }] }] : [],
    }, catalog);
    const child = childrenOf(config, 'auto:openai')[0];
    expect(child.candidates.filter(candidate => candidate.agentDeviceId)).toEqual([
      expect.objectContaining({ agentDeviceId: 'laptop', model: distinct, weight: 3 }),
    ]);
    const selection = { type: 'route', id: nested ? 'outer' : child.id } as const;
    const resolver = createModelGroupResolver({
      config: () => config, views: async () => catalog.views, agents: () => AGENTS,
      harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'test', now: () => 0,
      localCandidateAvailable: provider => provider.id !== 'openai',
      locations: async () => ({ locations: [{ agentDeviceId: 'laptop' }] }),
      remoteViews: async () => ({ views: [remote([shared])], stale: false }),
      augmentFailoverRoute: (route, cfg) => augmentRouteWithSameAccountRemoteFailovers(route, catalog, cfg),
    });
    const picks = { standby: 0, other: 0 };
    for (let i = 0; i < 60; i += 1) {
      const result = await resolver.resolve({ selection });
      if (result.outcome !== 'routed') throw new Error('expected a routed pick');
      expect(resolver.commit(result.decisionId!)).toBe(true);
      if (result.route.providerId === 'byok-1') picks.other++;
      else {
        expect(result.route).toMatchObject({ agentDeviceId: 'laptop', model: shared });
        picks.standby++;
      }
    }
    expect(picks).toEqual({ standby: 45, other: 15 });
  });

  it.each(['direct', 'other group', 'other device'] as const)('does not borrow a standby weight from a separate row (%s)', scope => {
    const account = { subscriptionAccountKeys: ['shared'] };
    const local = view('openai', 'Local', 'codex', ['coding/gpt-6-luna'], account);
    const remote = view('openai', 'Remote', 'codex', ['coding/gpt-6-luna'], account);
    const via = scope === 'direct' ? undefined : { key: 'one', strategy: 'weighted' as const, name: 'One' };
    const route: ModelGroupRoute = {
      id: 'outer', name: 'Outer', strategy: 'weighted', candidates: [
        { agentKind: 'codex', providerId: 'openai', model: 'coding/gpt-6-luna', via },
        { agentKind: 'codex', providerId: 'openai', model: 'other/gpt-6-luna', weight: 3,
          agentDeviceId: scope === 'other device' ? 'desk' : 'laptop',
          via: scope === 'other group' ? { key: 'two', strategy: 'weighted', name: 'Two' } : via },
      ],
    };
    const expanded = augmentRouteWithSameAccountRemoteFailovers(route, {
      views: [local], agents: AGENTS, available: () => true, remote: new Map([['laptop', [remote]]]),
    });
    expect(expanded.route.candidates[2]).toMatchObject({ agentDeviceId: 'laptop', model: 'coding/gpt-6-luna', tier: 'fallback' });
    expect(expanded.route.candidates[2].weight).toBeUndefined();
  });

  it('keeps distinct plugin channels in the same model group as API sources', () => {
    const providerId = 'acp-plugin:relay:cli';
    const config = effectiveModelGroupsConfig({ routes: [], sourceRoutes: [{
      id: 'mixed', name: 'Mixed', strategy: 'order', sources: [{ providerId }, { providerId: 'api' }],
    }] }, {
      views: [view('api', 'API', 'codex', ['gpt-6.1-sol'])], agents: AGENTS, available: () => true,
      pluginEngines: [{
        key: 'relay:cli', providerId, ghostId: 'relay', harnessId: 'cli', name: 'Relay',
        availability: { state: 'available' }, permissionModes: [], defaultPermissionMode: 'ask',
        models: ['first/gpt-6.1-sol', 'second/gpt-6.1-sol'].map((id) => ({ id, displayName: id })),
      }],
    });
    const children = childrenOf(config, 'mixed');
    expect(children).toHaveLength(1);
    expect(children[0].name).toBe('gpt-6.1-sol');
    expect(children[0].candidates.map((candidate) => [candidate.agentKind, candidate.model])).toEqual([
      ['acp', 'first/gpt-6.1-sol'], ['acp', 'second/gpt-6.1-sol'], ['codex', 'gpt-6.1-sol'],
    ]);
  });

  it('keeps the order, weight and pause the user set on an automatic route, and still adds new members', () => {
    const config = effective({ routes: [], autoStrategy: { 'auto:openai': 'weighted' },
      autoSources: { 'auto:openai': [{ providerId: 'byok-1', weight: 5 }, { providerId: 'gone' }] } },
    [GATEWAY, SUBSCRIPTION, ORGANIZATION, OTHER]);
    expect(config.sourceRoutes?.[0].sources).toEqual([{ providerId: 'byok-1', weight: 5 }, { providerId: 'openai' }]);
    const shared = childrenOf(config, 'auto:openai').find((route) => route.candidates.length === 2)!;
    expect(shared.candidates.map((candidate) => [candidate.providerId, candidate.weight ?? 1])).toEqual([['byok-1', 5], ['openai', 1]]);
    const paused = effective({ routes: [], autoSources: { 'auto:openai': [{ providerId: 'openai', off: true }] } }, [GATEWAY, SUBSCRIPTION, ORGANIZATION, OTHER]);
    expect(paused.sourceRoutes?.[0].sources).toEqual([{ providerId: 'openai', off: true }, { providerId: 'byok-1' }]);
    expect(childrenOf(paused, 'auto:openai').every((route) => route.candidates.filter((candidate) => candidate.providerId === 'openai').every((candidate) => candidate.off === true))).toBe(true);
  });

  it('carries the exceptions of a provider route into every model it expands into, and drops them with their target', () => {
    const night = { when: { type: 'hours' as const, from: 22, to: 6 }, use: { type: 'route' as const, routeId: 'cheap' } };
    const cheap = { id: 'cheap', name: 'Cheap', strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'xd', model: 'openai/gpt-6-luna' }] };
    const stored = normalizeModelGroupsConfig({
      routes: [cheap],
      sourceRoutes: [{ id: 'mine', name: 'Mine', strategy: 'order', sources: [{ providerId: 'openai' }], exceptions: [night] }],
      autoExceptions: { 'auto:openai': [night, { when: { type: 'image' }, use: 'vision' }] },
    });
    const config = effective(stored, [GATEWAY, SUBSCRIPTION, ORGANIZATION]);
    expect(childrenOf(config, 'mine').every((route) => JSON.stringify(route.exceptions) === JSON.stringify([night]))).toBe(true);
    expect(childrenOf(config, 'auto:openai').every((route) => route.exceptions?.length === 2)).toBe(true);
    const pruned = normalizeModelGroupsConfig({ ...stored, routes: [] });
    expect(pruned.sourceRoutes?.[0].exceptions).toBeUndefined();
    expect(pruned.autoExceptions).toEqual({ 'auto:openai': [{ when: { type: 'image' }, use: 'vision' }] });
  });

  it('combines providers of one brand automatically and expands the route per model', () => {
    const own = { id: 'mine', name: 'Mine', strategy: 'order' as const, candidates: [] };
    const config = effective({ routes: [own] }, [GATEWAY, SUBSCRIPTION, ORGANIZATION, OTHER]);
    expect(config.sourceRoutes).toEqual([{
      id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
      sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }],
    }]);
    expect(config.routes[0]).toEqual(own);
    const children = childrenOf(config, 'auto:openai');
    expect(children.every((route) => route.parent?.name === 'OpenAI' && route.strategy === 'expiring')).toBe(true);
    expect(children.map((route) => sources(route.candidates))).toEqual([
      ['openai:gpt-6-luna', 'byok-1:byok-codex/gpt-6-luna'],
      ['openai:gpt-5.5'],
    ]);
  });

  it('combines the same provider shared by two people, with each share as its own member', () => {
    const shared = view('anthropic', 'Anthropic', 'claude-code', ['claude-opus-5']);
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [{ ...OTHER, connected: false } as ProviderView], agents: AGENTS, available: () => true,
      remote: new Map([['share:a', [shared]], ['share:b', [shared]]]),
    });
    expect(config.sourceRoutes).toEqual([{
      id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true,
      sources: [{ providerId: 'anthropic', agentDeviceId: 'share:a' }, { providerId: 'anthropic', agentDeviceId: 'share:b' }],
    }]);
    expect(childrenOf(config, 'auto:anthropic').map((route) => route.candidates.map((item) => item.agentDeviceId))).toEqual([['share:a', 'share:b']]);
  });

  it('leaves out another computer whose accounts are all already in a member on this computer', () => {
    const accounts = (keys: string[], models = ['gpt-6-luna', 'gpt-5.5']) =>
      view('openai', 'OpenAI', 'codex', models, { subscriptionAccountKeys: keys });
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [accounts(['acct-a', 'acct-b']), ORGANIZATION], agents: AGENTS, available: () => true,
      remote: new Map([
        ['laptop', [accounts(['acct-a'])]],
        ['mini', [accounts(['acct-b'])]],
        ['other', [accounts(['acct-c'])]],
        ['newer', [accounts(['acct-a'], ['gpt-6-luna', 'gpt-5.5', 'gpt-6-sol'])]],
      ]),
    });
    expect(config.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'byok-1' },
      { providerId: 'openai', agentDeviceId: 'other' },
      { providerId: 'openai', agentDeviceId: 'newer' },
    ]);
    const where = childrenOf(config, 'auto:openai').flatMap((route) => route.candidates.map((item) => item.agentDeviceId ?? 'local'));
    expect(where).not.toContain('laptop');
    expect(where).not.toContain('mini');
    const byModel = new Map(childrenOf(config, 'auto:openai').map((route) => [route.name, route.candidates.map((item) => item.agentDeviceId ?? 'local')]));
    expect(byModel.get('GPT-6-SOL')).toEqual(['newer']);
    expect(byModel.get('GPT-6-LUNA')).not.toContain('newer');
    expect(byModel.get('GPT-5.5')).not.toContain('newer');
  });

  it('deduplicates across Fast policy and metadata differences and avoids duplicate candidates on shared models', () => {
    const local = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      subscriptionAccountKeys: ['acct-a', 'acct-b'],
      subscriptionFastPolicy: { allowFast: true, groupAllowsFast: true },
      imageModels: [{ id: 'openai/gpt-image-2', name: 'GPT Image Gen' }],
    });
    local.models.codex = local.models.codex!.map((model) => ({
      ...model, supportsFastMode: true, supportsUltrafastMode: true, effortsUnknown: false,
    }));
    const laptop = view('openai-remote-a', 'OpenAI · a', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      source: 'user',
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-a'],
      subscriptionFastPolicy: { allowFast: false, groupAllowsFast: true },
    });
    laptop.models.codex = laptop.models.codex!.map((model) => ({
      ...model, supportsFastMode: false, supportsUltrafastMode: false,
    }));
    const mini = view('openai-remote-b', 'OpenAI · b', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5.3-codex-spark'], {
      source: 'user',
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-b'],
      subscriptionFastPolicy: { allowFast: true, groupAllowsFast: true },
    });

    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local, ORGANIZATION], agents: AGENTS, available: () => true,
      remote: new Map([['laptop', [laptop]], ['mini', [mini]]]),
    });
    expect(config.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'byok-1' },
      { providerId: 'openai-remote-b', agentDeviceId: 'mini' },
    ]);
    const expanded = new Map(childrenOf(config, 'auto:openai').map((route) => [route.name, route.candidates.map((item) => item.agentDeviceId ?? 'local')]));
    expect(expanded.get('GPT-6.2-SOL')).toEqual(['local']);
    expect(expanded.get('GPT-6.2-ASTRA')).toEqual(['local']);
    expect(expanded.get('GPT-5.3-CODEX-SPARK')).toEqual(['mini']);
  });

  it('keeps a covered remote computer when the local member is turned off or cannot run the engine', () => {
    const accounts = (keys: string[]) => view('openai', 'OpenAI', 'codex', ['gpt-6-luna'], { subscriptionAccountKeys: keys });
    const local = accounts(['acct-a', 'acct-b']);
    const laptop = accounts(['acct-a']);

    const withLocalOff = effectiveModelGroupsConfig({
      routes: [],
      autoSources: { 'auto:openai': [{ providerId: 'openai', off: true }] },
    }, { views: [local], agents: AGENTS, available: () => true, remote: new Map([['laptop', [laptop]]]) });
    expect(withLocalOff.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai', off: true },
      { providerId: 'openai', agentDeviceId: 'laptop' },
    ]);
    expect(childrenOf(withLocalOff, 'auto:openai')[0].candidates).toContainEqual(
      expect.objectContaining({ providerId: 'openai', agentDeviceId: 'laptop' }),
    );

    const withoutLocalCodex = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local], agents: ['claude-code'], available: () => true, remote: new Map([['laptop', [laptop]]]),
    });
    expect(withoutLocalCodex.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'openai', agentDeviceId: 'laptop' },
    ]);
    expect(childrenOf(withoutLocalCodex, 'auto:openai')[0].candidates.map((item) => item.agentDeviceId)).toEqual(['laptop']);

    const withLocalUnavailable = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local], agents: AGENTS, available: (candidate) => Boolean(candidate.agentDeviceId), remote: new Map([['laptop', [laptop]]]),
    });
    expect(withLocalUnavailable.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'openai', agentDeviceId: 'laptop' },
    ]);
    expect(childrenOf(withLocalUnavailable, 'auto:openai')[0].candidates.map((item) => item.agentDeviceId)).toEqual(['laptop']);
  });

  it('drops the automatic route once fewer than two providers of the brand are connected', () => {
    const config = effective({ routes: [] }, [SUBSCRIPTION, { ...ORGANIZATION, connected: false } as ProviderView, GATEWAY]);
    expect(config.sourceRoutes).toBeUndefined();
    expect(config.routes).toEqual([]);
  });

  it('does not count a provider whose account was merged into another provider as a separate member', () => {
    const shell = view('openai-sub-1', 'OpenAI · second', 'codex', ['gpt-6-luna'], { logoKind: 'openai', subscriptionPoolAlias: true });
    expect(effective({ routes: [] }, [SUBSCRIPTION, shell]).sourceRoutes).toBeUndefined();
    const config = effective({ routes: [] }, [SUBSCRIPTION, shell, ORGANIZATION]);
    expect(config.sourceRoutes?.find((route) => route.id === 'auto:openai')?.sources.map((source) => source.providerId))
      .toEqual(['openai', 'byok-1']);
  });

  it('applies what the user changed on an automatic route to every route it expands into', () => {
    const config = effective({
      routes: [], hiddenAuto: ['auto:openai'], autoStrategy: { 'auto:openai': 'order' }, autoSwitchOff: ['auto:openai'],
    }, [SUBSCRIPTION, ORGANIZATION]);
    expect(config.sourceRoutes?.[0]).toMatchObject({ hidden: true, strategy: 'order', autoSwitch: false });
    const children = childrenOf(config, 'auto:openai');
    expect(children.map((route) => [route.hidden, route.strategy, route.autoSwitch])).toEqual([[true, 'order', false], [true, 'order', false]]);
    expect(modelGroupAutoSwitchFor(config, { type: 'route', id: children[0].id })).toBe(false);
  });

  it('carries what the user set to show or hide on a provider route into its models, and keeps disabled apart from hidden', () => {
    const views = [SUBSCRIPTION, ORGANIZATION];
    const before = childrenOf(effective({ routes: [] }, views), 'auto:openai');
    expect(before.map((route) => [route.name, route.parent?.model, route.hidden, route.shown])).toEqual([
      ['GPT-6-LUNA', 'gpt-6-luna', undefined, undefined], ['GPT-5.5', 'gpt-5.5', undefined, undefined],
    ]);
    const config = effective({ routes: [], autoModelShown: { 'auto:openai': { 'gpt-5.5': true, 'gpt-6-luna': false, 'no-longer-offered': false } } }, views);
    expect(config.sourceRoutes?.[0]).toMatchObject({ id: 'auto:openai', modelShown: { 'gpt-5.5': true, 'gpt-6-luna': false, 'no-longer-offered': false } });
    expect(config.sourceRoutes?.[0].hidden).toBeUndefined();
    const children = childrenOf(config, 'auto:openai');
    expect(children.map((route) => [route.id, route.hidden, route.shown])).toEqual([[before[0].id, true, undefined], [before[1].id, undefined, true]]);
    expect(sources(children[0].candidates)).toEqual(sources(before[0].candidates));
    const remote = modelGroupsConfigForRemote(config, { includeSourceRoutes: true });
    expect(remote.expandedRoutes?.map((route) => [route.id, route.shown])).toEqual([[before[1].id, true]]);
    expect(remote.sourceRoutes?.[0]).not.toHaveProperty('modelShown');
    const memberStops = view('openai', 'OpenAI', 'codex', ['gpt-6-luna', 'gpt-5.5']);
    for (const model of (memberStops.models as Record<string, { disabled?: boolean }[]>).codex) model.disabled = true;
    const stoppedConfig = effective({ routes: [], autoModelShown: { 'auto:openai': { 'gpt-5.5': true } } }, [memberStops, ORGANIZATION]);
    expect(childrenOf(stoppedConfig, 'auto:openai').map((route) => [route.parent?.model, sources(route.candidates)])).toEqual([['gpt-6-luna', ['byok-1:byok-codex/gpt-6-luna']]]);
    expect(stoppedConfig.sourceRoutes?.[0].stoppedModels).toEqual([{ model: 'gpt-5.5', name: 'GPT-5.5' }]);
    expect(modelGroupsConfigForRemote(stoppedConfig, { includeSourceRoutes: true }).sourceRoutes?.[0]).not.toHaveProperty('stoppedModels');
    expect(effective({ routes: [], autoSources: { 'auto:openai': [{ providerId: 'openai', off: true }] } }, [memberStops, ORGANIZATION])
      .sourceRoutes?.[0].stoppedModels).toBeUndefined();
    const own = normalizeModelGroupsConfig({ routes: [],
      sourceRoutes: [{ id: 'combo', name: 'GPT anywhere', strategy: 'order', sources: [{ providerId: 'xd' }, { providerId: 'openai' }],
        modelShown: { 'gpt-6-luna': false, 'gpt-5.5': 'yes', '': true }, stoppedModels: [{ model: 'x', name: 'X' }] }] });
    expect(own.sourceRoutes?.[0].modelShown).toEqual({ 'gpt-6-luna': false });
    expect(own.sourceRoutes?.[0].stoppedModels).toBeUndefined();
    expect(childrenOf(effective(own, [GATEWAY, SUBSCRIPTION]), 'combo').map((route) => [route.parent?.model, route.hidden]))
      .toEqual([['gpt-6-luna', true], ['gpt-5.5', undefined]]);
  });

  it('expands a route the user combined by hand, across brands, keeping a member the user turned off', () => {
    const config = effective({
      routes: [],
      sourceRoutes: [{ id: 'combo', name: 'GPT anywhere', strategy: 'order', effort: 'high', sources: [{ providerId: 'xd', off: true }, { providerId: 'openai' }] }],
    }, [GATEWAY, SUBSCRIPTION]);
    const [shared, subscriptionOnly] = childrenOf(config, 'combo');
    expect(shared).toMatchObject({ name: 'GPT-6-LUNA', strategy: 'order', effort: 'high', parent: { id: 'combo', name: 'GPT anywhere' } });
    expect(shared.candidates.map((item) => [item.providerId, item.off === true])).toEqual([['xd', true], ['openai', false]]);
    expect(sources(subscriptionOnly.candidates)).toEqual(['openai:gpt-5.5']);
  });

  it('starts a task on the member the strategy picks and, when it fails, moves to the other member with the same effort and Fast', async () => {
    const config = effective({ routes: [] }, [SUBSCRIPTION, ORGANIZATION]);
    const child = childrenOf(config, 'auto:openai')[0];
    const facts = child.candidates.map(() => ({ available: true, modelName: 'GPT-6-LUNA', sourceName: 'x', windows: null }));
    const picked = pickModelGroupCandidate(child, facts, { now: 0 });
    expect(picked.index).toBe(0);

    const first = child.candidates[0];
    const offerFor = (stored: ModelGroupsConfig) => computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: child.id }, pickedKey: modelGroupCandidateKey(first) }) as never,
      readSession: async () => ({ source: 'desktop', agentKind: first.agentKind, providerId: first.providerId, model: first.model }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => stored,
      candidateFacts: async (route, context) => route.candidates.map((_, index) => ({
        ...facts[index], ...(context?.effort ? { effort: context.effort } : {}), ...(context?.fastMode ? { fastMode: context.fastMode } : {}),
      })),
      now: () => 0,
    }, 'session-1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => undefined,
      current: { agentKind: first.agentKind, providerId: first.providerId, model: first.model, effort: 'high', fastMode: true },
    });
    await expect(offerFor(config)).resolves.toMatchObject({
      groupName: 'OpenAI', providerId: 'byok-1', model: 'byok-codex/gpt-6-luna', effort: 'high', fastMode: true,
    });
    await expect(offerFor(effective({ routes: [], autoSwitchOff: ['auto:openai'] }, [SUBSCRIPTION, ORGANIZATION]))).resolves.toBeNull();
  });

  it('keeps a selected automatic route resolvable to the remaining member after the other connection drops', async () => {
    const both = effective({ routes: [] }, [SUBSCRIPTION, ORGANIZATION]);
    const bound = childrenOf(both, 'auto:openai').find((route) => route.candidates.length === 2)!;
    const first = bound.candidates[0];
    const dropped = [{ ...SUBSCRIPTION, connected: false } as ProviderView, ORGANIZATION];
    const catalog = { views: dropped, agents: AGENTS, available: () => true };
    const listed = effectiveModelGroupsConfig({ routes: [] }, catalog);
    expect(listed.sourceRoutes).toBeUndefined();
    expect(listed.routes.some((route) => route.id === bound.id)).toBe(false);
    const forSelected = (stored: ModelGroupsConfig) => effectiveModelGroupsConfig(stored, catalog, { forSelected: true });
    const kept = forSelected({ routes: [] });
    expect(kept.sourceRoutes).toBeUndefined();
    expect(kept.routes.find((route) => route.id === bound.id)).toMatchObject({ hidden: true, parent: { id: 'auto:openai' } });
    const offerFor = (stored: ModelGroupsConfig) => computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: bound.id }, pickedKey: modelGroupCandidateKey(first) }) as never,
      readSession: async () => ({ source: 'desktop', agentKind: first.agentKind, providerId: first.providerId, model: first.model }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => forSelected(stored),
      candidateFacts: async (route) => route.candidates.map(() => ({ available: true, modelName: 'GPT-6-LUNA', sourceName: 'x', windows: null })),
      now: () => 0,
    }, 'session-1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => undefined,
      current: { agentKind: first.agentKind, providerId: first.providerId, model: first.model },
    });
    await expect(offerFor({ routes: [] })).resolves.toMatchObject({ providerId: 'byok-1', model: 'byok-codex/gpt-6-luna' });
    await expect(offerFor({ routes: [], autoSwitchOff: ['auto:openai'] })).resolves.toBeNull();
  });

  it('merges local and shared ACP plugin engines into an automatic route and expands their models', () => {
    const localAgy = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium' as const, 'high' as const] },
        { id: 'local-only', displayName: 'Local Only' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const sharedAgy = {
      ...localAgy,
      key: '_ns__local__antigravity:agy',
      providerId: 'acp-plugin:_ns__local__antigravity:agy',
      ghostId: '_ns__local__antigravity',
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const] },
      ],
    };
    const unsharedAgy = {
      ...sharedAgy,
      remoteUse: { supported: true, enabled: false, shareSupported: true },
    };
    const out = effectiveModelGroupsConfig({ routes: [] }, {
      views: [],
      agents: AGENTS,
      pluginEngines: [localAgy],
      remotePluginEngines: new Map([
        ['share:dash-agy', [sharedAgy]],
        ['dev-other', [unsharedAgy]],
      ]),
      available: () => true,
    });
    expect(out.sourceRoutes).toEqual([expect.objectContaining({
      id: 'auto:antigravity',
      name: 'Antigravity',
      auto: true,
      sources: [
        { providerId: 'acp-plugin:antigravity:agy' },
        { providerId: 'acp-plugin:_ns__local__antigravity:agy', agentDeviceId: 'share:dash-agy' },
      ],
    })]);
    const expanded = childrenOf(out, 'auto:antigravity');
    expect(expanded.map((item) => item.name)).toEqual(['Gemini 4 Neon', 'Local Only']);
    expect(expanded[0]?.candidates).toEqual([
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: 'acp-plugin:_ns__local__antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
    ]);
    const manual = effectiveModelGroupsConfig({
      routes: [],
      sourceRoutes: [{
        id: 'sr-mix', name: 'Mix', strategy: 'order',
        sources: [{ providerId: 'openai' }, { providerId: 'acp-plugin:antigravity:agy' }],
      }],
    }, {
      views: [SUBSCRIPTION],
      agents: AGENTS,
      pluginEngines: [{ ...localAgy, disabledModels: [{ id: 'local-only', displayName: 'Local Only' }] }],
      available: () => true,
    });
    const mixChildren = childrenOf(manual, 'sr-mix');
    expect(mixChildren.some((item) => item.candidates.some((c) => c.agentKind === 'acp' && c.model === 'gemini-4-neon'))).toBe(true);
    expect(mixChildren.some((item) => item.candidates.some((c) => c.model === 'local-only'))).toBe(false);
  });

  it('counts the same-named models of another brand\'s plugin engine as a source of the brand\'s route, and nothing else of it', async () => {
    const agy = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        { id: 'claude-opus-5', displayName: 'Claude Opus 5 (Thinking)' },
        { id: 'gpt-6-luna', displayName: 'GPT-6 Luna' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const AGY = 'acp-plugin:antigravity:agy';
    const catalog = (views: ProviderView[], engine: Record<string, unknown> = agy) =>
      ({ views, agents: AGENTS, pluginEngines: [engine as never], available: () => true });
    const out = effectiveModelGroupsConfig({ routes: [] }, catalog([OTHER, SUBSCRIPTION, ORGANIZATION]));
    expect(out.sourceRoutes?.map((route) => [route.id, route.name, route.sources])).toEqual([
      ['auto:anthropic', 'Anthropic', [{ providerId: 'anthropic' }, { providerId: AGY, sameModelsOnly: true }]],
      ['auto:openai', 'OpenAI', [{ providerId: 'openai' }, { providerId: 'byok-1' }, { providerId: AGY, sameModelsOnly: true }]],
    ]);
    expect(childrenOf(out, 'auto:anthropic').map((item) => [item.name, sources(item.candidates)])).toEqual([
      ['CLAUDE-OPUS-5', ['anthropic:claude-opus-5', `${AGY}:claude-opus-5`]],
    ]);
    expect(childrenOf(out, 'auto:openai').map((item) => [item.name, sources(item.candidates)])).toEqual([
      ['GPT-6-LUNA', ['openai:gpt-6-luna', 'byok-1:byok-codex/gpt-6-luna', `${AGY}:gpt-6-luna`]],
      ['GPT-5.5', ['openai:gpt-5.5']],
    ]);
    expect(out.routes.some((route) => route.candidates.some((candidate) => candidate.model === 'gemini-4-neon'))).toBe(false);

    const moved = effectiveModelGroupsConfig(normalizeModelGroupsConfig({
      routes: [], autoSources: { 'auto:anthropic': [{ providerId: AGY, off: true, sameModelsOnly: true }, { providerId: 'anthropic' }] },
    }), catalog([OTHER]));
    expect(moved.sourceRoutes?.map((route) => [route.name, route.sources])).toEqual([
      ['Anthropic', [{ providerId: AGY, off: true, sameModelsOnly: true }, { providerId: 'anthropic' }]],
    ]);
    expect(childrenOf(moved, 'auto:anthropic').map((item) => [item.name, item.candidates])).toEqual([
      ['CLAUDE-OPUS-5', [
        { agentKind: 'acp', providerId: AGY, model: 'claude-opus-5', off: true },
        { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5' },
      ]],
    ]);

    const stopped = effectiveModelGroupsConfig({ routes: [] },
      catalog([OTHER, SUBSCRIPTION, ORGANIZATION], { ...agy, disabledModels: [{ id: 'claude-opus-5', displayName: 'Claude Opus 5 (Thinking)' }] }));
    expect(stopped.sourceRoutes?.map((route) => [route.id, route.sources.length, route.stoppedModels])).toEqual([['auto:openai', 3, undefined]]);

    const original = effectiveModelGroupsConfig({ routes: [] }, catalog([OTHER]));
    const selectedId = childrenOf(original, 'auto:anthropic')[0]!.id;
    const disconnected = catalog([{ ...OTHER, connected: false } as ProviderView]);
    expect(effectiveModelGroupsConfig({ routes: [] }, disconnected).sourceRoutes).toBeUndefined();
    const recover = effectiveModelGroupsConfig({ routes: [] }, disconnected, { forSelected: true });
    expect(recover.routes.find((route) => route.id === selectedId)).toMatchObject({
      hidden: true, parent: { id: 'auto:anthropic' },
      candidates: [{ agentKind: 'acp', providerId: AGY, model: 'claude-opus-5' }],
    });
    const first = childrenOf(original, 'auto:anthropic')[0]!.candidates.find((candidate) => candidate.providerId === 'anthropic')!;
    const replacement = await computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: selectedId }, pickedKey: modelGroupCandidateKey(first) }) as never,
      readSession: async () => ({ source: 'desktop', agentKind: first.agentKind, providerId: first.providerId, model: first.model }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => recover,
      candidateFacts: async (route) => route.candidates.map(() => ({ available: true, modelName: 'Opus', sourceName: 'Antigravity', windows: null })),
      now: () => 0,
    }, 'session-1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => undefined,
      current: { agentKind: first.agentKind, providerId: first.providerId, model: first.model },
    });
    expect(replacement).toMatchObject({ providerId: AGY, model: 'claude-opus-5' });

    expect(effectiveModelGroupsConfig({ routes: [] }, catalog([])).sourceRoutes).toBeUndefined();
    expect(effectiveModelGroupsConfig({ routes: [] }, catalog([GATEWAY])).sourceRoutes).toBeUndefined();
  });

  it('flattens local multi-account pools into individual toggleable route sources and deduplicates covered remotes', () => {
    const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      subscriptionAccountKeys: ['acct-a', 'acct-b'],
      subscriptionFastPolicy: { allowFast: true },
    });
    const laptop = view('openai-remote-a', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-a'],
      subscriptionFastPolicy: { allowFast: false },
    });
    const mini = view('openai-remote-b', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-5.3-codex-spark'], {
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-b'],
    });
    const shareAlex = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol'], { logoKind: 'openai' });
    const byok = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6.2-sol'], {
      source: 'organization',
      logoKind: 'openai-spectrum',
    });
    const localAccounts = new Map([
      ['openai', [
        { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
        { id: 'second', label: 'second@example.com', accountKey: 'acct-b', usable: true },
      ]],
    ]);

    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [localOpenAi, byok],
      localAccounts,
      agents: AGENTS,
      remote: new Map([
        ['laptop', [laptop]],
        ['mini', [mini]],
        ['share:alex', [shareAlex]],
      ]),
      available: () => true,
    });
    expect(config.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second' },
      { providerId: 'byok-1' },
      { providerId: 'openai-remote-b', agentDeviceId: 'mini' },
      { providerId: 'openai', agentDeviceId: 'share:alex' },
    ]);
    const expanded = new Map(childrenOf(config, 'auto:openai').map((route) => [route.name, route.candidates]));
    expect(expanded.get('GPT-6.2-SOL')?.map((c) => [c.providerId, c.accountId ?? null, c.agentDeviceId ?? null])).toEqual([
      ['openai', 'default', null],
      ['openai', 'second', null],
      ['byok-1', null, null],
      ['openai', null, 'share:alex'],
    ]);
    expect(expanded.get('GPT-5.3-CODEX-SPARK')?.map((c) => c.agentDeviceId)).toEqual(['mini']);

    const apiKey = view('openai-api', 'OpenAI API', 'codex', ['gpt-6.2-sol'], {
      source: 'user',
      logoKind: 'openai',
      access: { kind: 'api' },
    });
    const reordered = effectiveModelGroupsConfig({
      routes: [],
      autoSources: {
        'auto:openai': [
          { providerId: 'byok-1', tier: 'primary' },
          { providerId: 'openai', accountId: 'default', tier: 'secondary' },
        ],
      },
    }, {
      views: [apiKey, byok, localOpenAi],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(reordered.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'byok-1', tier: 'primary' },
      { providerId: 'openai', accountId: 'default', tier: 'secondary' },
      { providerId: 'openai-api' },
      { providerId: 'openai', accountId: 'second' },
    ]);
    const reorderedCandidates = childrenOf(reordered, 'auto:openai').find((r) => r.name === 'GPT-6.2-SOL')?.candidates;
    expect(reorderedCandidates?.map((c) => [c.providerId, c.accountId ?? null, c.tier ?? null])).toEqual([
      ['byok-1', null, 'primary'],
      ['openai', 'default', 'secondary'],
      ['openai-api', null, null],
      ['openai', 'second', null],
    ]);
    const defaultSorted = effectiveModelGroupsConfig({ routes: [] }, {
      views: [apiKey, byok, localOpenAi],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(defaultSorted.sourceRoutes?.[0]?.name).toBe('OpenAI');
    expect(defaultSorted.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai-api' },
      { providerId: 'byok-1' },
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second' },
    ]);

    const withSecondOff = effectiveModelGroupsConfig({
      routes: [],
      autoSources: {
        'auto:openai': [
          { providerId: 'openai', accountId: 'default' },
          { providerId: 'openai', accountId: 'second', off: true },
          { providerId: 'byok-1' },
        ],
      },
    }, {
      views: [localOpenAi, byok],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(withSecondOff.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second', off: true },
      { providerId: 'byok-1' },
    ]);
    const solWithOff = childrenOf(withSecondOff, 'auto:openai').find((r) => r.name === 'GPT-6.2-SOL');
    expect(solWithOff?.candidates.map((c) => [c.providerId, c.accountId ?? null, c.off === true])).toEqual([
      ['openai', 'default', false],
      ['openai', 'second', true],
      ['byok-1', null, false],
    ]);

    const twoAccountsOnly = effectiveModelGroupsConfig({ routes: [] }, {
      views: [localOpenAi],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(twoAccountsOnly.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second' },
    ]);

    const manualFlattened = effectiveModelGroupsConfig({
      routes: [],
      sourceRoutes: [{
        id: 'custom-gpt', name: 'My GPT', strategy: 'weighted',
        sources: [{ providerId: 'openai', weight: 3 }, { providerId: 'byok-1' }],
      }],
    }, {
      views: [localOpenAi, byok],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(manualFlattened.sourceRoutes?.find((r) => r.id === 'custom-gpt')?.sources).toEqual([
      { providerId: 'openai', accountId: 'default', weight: 3 },
      { providerId: 'openai', accountId: 'second', weight: 3 },
      { providerId: 'byok-1' },
    ]);
  });

  it('keeps an account source and its saved off switch when the other account of the pool is paused', () => {
    const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol'], { subscriptionAccountKeys: ['acct-a', 'acct-b'] });
    const byok = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6.2-sol'], { source: 'organization', logoKind: 'openai-spectrum' });
    const config = effectiveModelGroupsConfig({
      routes: [],
      autoSources: {
        'auto:openai': [
          { providerId: 'byok-1', weight: 2 },
          { providerId: 'openai', accountId: 'default', off: true },
          { providerId: 'openai', accountId: 'second' },
        ],
      },
    }, {
      views: [localOpenAi, byok],
      localAccounts: new Map([['openai', [
        { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
        { id: 'second', label: 'second@example.com', accountKey: 'acct-b', usable: false, paused: true },
      ]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(config.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'byok-1', weight: 2 },
      { providerId: 'openai', accountId: 'default', off: true },
    ]);
    const sol = childrenOf(config, 'auto:openai').find((route) => route.name === 'GPT-6.2-SOL');
    expect(sol?.candidates.map((c) => [c.providerId, c.accountId ?? null, c.off === true])).toEqual([
      ['byok-1', null, false],
      ['openai', 'default', true],
    ]);
  });

  it('strips single-account details and copy suffixes from auto-merged source route names', () => {
    const xaiLocal = view('xai-1', 'xAI · dashhuang@gmail.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
    });
    const xaiRemote = view('xai', 'xAI', 'pi', ['grok-4.7'], { logoKind: 'xai', remoteInvocationEnabled: true });
    const openaiCopy = view('openai-2', 'OpenAI · alice@corp.com (2)', 'codex', ['gpt-6-luna'], {
      logoKind: 'openai',
      openAiAccount: { source: 'oauth', identity: 'alice@corp.com' },
    });
    const openaiByok = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6-luna'], {
      source: 'organization',
      logoKind: 'openai-spectrum',
    });
    const agyAccount = {
      key: '_root__cindy-antigravity-acp:agy~ab12cd34',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy~ab12cd34',
      ghostId: 'cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Antigravity · alice',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const agyRemote = {
      ...agyAccount,
      key: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      name: 'Antigravity',
    };
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [xaiLocal, openaiCopy, openaiByok],
      pluginEngines: [agyAccount],
      remote: new Map([['mac-2', [xaiRemote]]]),
      remotePluginEngines: new Map([['share:s1', [agyRemote]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:xai')?.name).toBe('xAI');
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:openai')?.name).toBe('OpenAI');
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:antigravity')?.name).toBe('Antigravity');
  });

  it('does not auto-merge same-account local and remote xAI connections across different ids', () => {
    const xaiLocal = view('xai-local', 'xAI · dashhuang@gmail.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      auth: { method: 'oauth', native: 'xai' },
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
      subscriptionAccountKeys: ['xai:dashhuang@gmail.com'],
      imageModels: [{ id: 'xai/grok-imagine', name: 'Grok Imagine' }],
    });
    const xaiMiniSame = view('xai-mini', 'xAI · dashhuang@gmail.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      auth: { method: 'oauth', native: 'xai' },
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
      remoteInvocationEnabled: true,
    });
    const sameAccountConfig = effectiveModelGroupsConfig({ routes: [] }, {
      views: [xaiLocal],
      remote: new Map([['mac-mini', [xaiMiniSame]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(sameAccountConfig.sourceRoutes?.find((r) => r.id === 'auto:xai')).toBeUndefined();

    const localSuspended = effectiveModelGroupsConfig({ routes: [] }, {
      views: [{ ...xaiLocal, suspended: true }],
      remote: new Map([['mac-mini', [xaiMiniSame]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(localSuspended.sourceRoutes?.find((r) => r.id === 'auto:xai')).toBeUndefined();

    const xaiMiniOther = view('xai-work', 'xAI · work@xd.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      auth: { method: 'oauth', native: 'xai' },
      subscriptionAccount: { source: 'oauth', identity: 'work@xd.com' },
      remoteInvocationEnabled: true,
    });
    const diffAccountConfig = effectiveModelGroupsConfig({ routes: [] }, {
      views: [xaiLocal],
      remote: new Map([['mac-mini', [xaiMiniOther]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(diffAccountConfig.sourceRoutes?.find((r) => r.id === 'auto:xai')).toMatchObject({
      name: 'xAI',
      sources: [{ providerId: 'xai-local' }, { providerId: 'xai-work', agentDeviceId: 'mac-mini' }],
    });
  });

  it('flattens a multi-account local plugin engine into an automatic source route with per-account controls', () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agy = {
      key: '_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      providerId: agyProviderId,
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'claude-opus-5', displayName: 'Claude Opus 5' },
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const accounts = [
      { id: 'a1', label: 'a1@example.test', usable: true },
      { id: 'a2', label: 'a2@example.test', usable: true, supportedModelIds: new Set(['gemini-4-neon']) },
      { id: 'a3', label: 'a3@example.test', usable: true },
      { id: 'paused', label: 'paused@example.test', paused: true, usable: true },
    ];
    const stored: ModelGroupsConfig = {
      routes: [],
      autoStrategy: { 'auto:antigravity': 'weighted' },
      autoSources: {
        'auto:antigravity': [
          { providerId: agyProviderId, accountId: 'a3', weight: 4 },
          { providerId: agyProviderId, accountId: 'a1', off: true },
        ],
      },
    };
    const config = effectiveModelGroupsConfig(stored, {
      views: [OTHER],
      pluginEngines: [agy],
      localAccounts: new Map([[agyProviderId, accounts]]),
      agents: AGENTS,
      available: () => true,
    });
    const agyRoute = config.sourceRoutes?.find((r) => r.id === 'auto:antigravity');
    expect(agyRoute).toEqual({
      id: 'auto:antigravity',
      name: 'Antigravity',
      strategy: 'weighted',
      auto: true,
      sources: [
        { providerId: agyProviderId, accountId: 'a3', weight: 4 },
        { providerId: agyProviderId, accountId: 'a1', off: true },
        { providerId: agyProviderId, accountId: 'a2' },
      ],
    });
    const agyChildren = childrenOf(config, 'auto:antigravity');
    const opus = agyChildren.find((r) => r.candidates[0]?.model === 'claude-opus-5')!;
    const gemini = agyChildren.find((r) => r.candidates[0]?.model === 'gemini-4-neon')!;
    expect(opus.candidates).toEqual([
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a3', model: 'claude-opus-5', weight: 4 },
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a1', model: 'claude-opus-5', off: true },
    ]);
    expect(gemini.candidates).toEqual([
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a3', model: 'gemini-4-neon', weight: 4 },
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a1', model: 'gemini-4-neon', off: true },
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a2', model: 'gemini-4-neon' },
    ]);
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
      { providerId: 'anthropic' },
      { providerId: agyProviderId, sameModelsOnly: true },
    ]);
    const singleAccount = effectiveModelGroupsConfig({ routes: [] }, {
      views: [OTHER],
      pluginEngines: [agy],
      localAccounts: new Map([[agyProviderId, [accounts[0]!]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(singleAccount.sourceRoutes?.find((r) => r.id === 'auto:antigravity')).toBeUndefined();
  });

  it('skips paused or emptied local plugin engine account pools while keeping selected-route failover to remote', async () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agyLocal = {
      key: '_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      providerId: agyProviderId,
      name: 'Antigravity-HH',
      availability: { state: 'available' as const },
      models: [
        { id: 'claude-opus-5', displayName: 'Claude Opus 5' },
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    const agyRemote = {
      ...agyLocal,
      name: 'Antigravity_新加坡云',
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };

    const bothHealthy = effectiveModelGroupsConfig({ routes: [] }, {
      views: [OTHER],
      pluginEngines: [agyLocal],
      localAccounts: new Map([[agyProviderId, [{ id: 'default', label: 'hh@example.test', paused: false, usable: true }]]]),
      remotePluginEngines: new Map([['cloud-sg', [agyRemote]]]),
      agents: AGENTS,
      available: () => true,
    });
    const geminiId = childrenOf(bothHealthy, 'auto:antigravity').find((r) => r.name === 'Gemini 4 Neon')!.id;
    expect(geminiId).toBeTruthy();

    const singlePausedCatalog = {
      views: [OTHER],
      pluginEngines: [agyLocal],
      localAccounts: new Map([[agyProviderId, [{ id: 'default', label: 'hh@example.test', paused: true, usable: false }]]]),
      remotePluginEngines: new Map([['cloud-sg', [agyRemote]]]),
      agents: AGENTS,
      available: () => true,
    };
    const singlePausedPublic = effectiveModelGroupsConfig({ routes: [] }, singlePausedCatalog);
    expect(singlePausedPublic.sourceRoutes?.find((r) => r.id === 'auto:antigravity')).toBeUndefined();
    expect(singlePausedPublic.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
      { providerId: 'anthropic' },
      { providerId: agyProviderId, agentDeviceId: 'cloud-sg', sameModelsOnly: true },
    ]);

    const singlePausedForSelected = effectiveModelGroupsConfig({ routes: [] }, singlePausedCatalog, { forSelected: true });
    const keptGemini = singlePausedForSelected.routes.find((r) => r.id === geminiId);
    expect(keptGemini).toMatchObject({
      id: geminiId,
      hidden: true,
      candidates: [{ agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' }],
    });

    for (const pool of [
      [
        { id: 'a1', label: 'a1@example.test', paused: true, usable: false },
        { id: 'a2', label: 'a2@example.test', paused: true, usable: false },
      ],
      [],
    ]) {
      const cfg = effectiveModelGroupsConfig({ routes: [] }, {
        ...singlePausedCatalog,
        localAccounts: new Map([[agyProviderId, pool]]),
      }, { forSelected: true });
      expect(cfg.sourceRoutes?.find((r) => r.id === 'auto:antigravity')).toBeUndefined();
      expect(cfg.routes.find((r) => r.id === geminiId)?.candidates).toEqual([
        { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
      ]);
    }

    const splitModelsConfig = effectiveModelGroupsConfig({ routes: [] }, {
      views: [OTHER],
      pluginEngines: [agyLocal],
      localAccounts: new Map([[agyProviderId, [
        { id: 'active-gemini', label: 'g@example.test', paused: false, usable: true, supportedModelIds: new Set(['gemini-4-neon']) },
        { id: 'paused-claude', label: 'c@example.test', paused: true, usable: false, supportedModelIds: new Set(['claude-opus-5']) },
      ]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(splitModelsConfig.sourceRoutes?.find((r) => r.id === 'auto:anthropic')).toBeUndefined();

    const manualStored: ModelGroupsConfig = {
      routes: [],
      sourceRoutes: [{
        id: 'manual-agy',
        name: 'My Agy',
        strategy: 'order',
        sources: [
          { providerId: agyProviderId, accountId: 'paused-slot', weight: 3 },
          { providerId: agyProviderId, accountId: 'removed-slot' },
          { providerId: agyProviderId },
          { providerId: agyProviderId, agentDeviceId: 'cloud-sg' },
        ],
      }],
    };
    const manualConfig = effectiveModelGroupsConfig(manualStored, singlePausedCatalog);
    expect(manualConfig.sourceRoutes?.find((r) => r.id === 'manual-agy')?.sources).toEqual(manualStored.sourceRoutes![0]!.sources);
    const manualGemini = childrenOf(manualConfig, 'manual-agy').find((r) => r.name === 'Gemini 4 Neon');
    expect(manualGemini?.candidates).toEqual([
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
    ]);

    const turnResolverFor = (cfg: ModelGroupsConfig, remoteEngines = [agyRemote]) => createModelGroupResolver({
      config: () => cfg,
      recordDecision: () => undefined,
      views: async () => [OTHER],
      pluginEngines: () => [agyLocal],
      localPluginEngineAvailable: () => false,
      remoteInvocable: () => true,
      agents: () => AGENTS,
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSourceCounts: () => new Map(),
      locations: async () => ({ status: 'complete', locations: [{ kind: 'remote-device', agentDeviceId: 'cloud-sg', name: '新加坡云' }] }),
      remoteViews: async () => ({ stale: false, views: [] }),
      remotePluginEngines: async () => remoteEngines,
      scope: () => 'owner-a',
      now: () => 1_000_000,
    });
    const boundLocalKey = modelGroupCandidateKey({ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' });
    const turnResolver = turnResolverFor(singlePausedForSelected);
    const switched = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => singlePausedForSelected,
        candidateFacts: (r, ctx, opts) => turnResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy',
      {
        source: 'user',
        agentKind: 'acp',
        providerId: agyProviderId,
        model: 'gemini-4-neon',
        sdkSessionId: 'native-1',
        lastTurnEndedAt: 950_000,
      },
    );
    expect(switched).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      selection: { type: 'route', id: geminiId },
      target: { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
      crossLocation: true,
    });
    const readOnlyLane = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => singlePausedForSelected,
        candidateFacts: (r, ctx, opts) => turnResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy-readonly',
      {
        source: 'bot',
        agentKind: 'acp',
        providerId: agyProviderId,
        model: 'gemini-4-neon',
        readOnlyLocal: true,
        sdkSessionId: 'native-1',
        lastTurnEndedAt: 950_000,
      },
    );
    expect(readOnlyLane).not.toMatchObject({ action: 'switch' });

    const boundRemoteKey = modelGroupCandidateKey({
      agentKind: 'acp',
      providerId: agyProviderId,
      agentDeviceId: 'cloud-sg',
      model: 'gemini-4-neon',
    });
    const settledAfterSwitch = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundRemoteKey, at: 1_000_000 }),
        config: () => singlePausedForSelected,
        candidateFacts: (r, ctx, opts) => turnResolver.candidateFacts(r, ctx, opts),
        now: () => 1_001_000,
      },
      'sess-agy',
      {
        source: 'user',
        agentKind: 'acp',
        providerId: agyProviderId,
        agentDeviceId: 'cloud-sg',
        model: 'gemini-4-neon',
        sdkSessionId: 'native-sg-1',
        lastTurnEndedAt: 1_000_500,
      },
    );
    expect(settledAfterSwitch).toEqual({ action: 'keep', reason: 'cache-warm' });

    const autoOffForSelected = effectiveModelGroupsConfig(
      { routes: [], autoSwitchOff: ['auto:antigravity'] },
      singlePausedCatalog,
      { forSelected: true },
    );
    const autoOffResolver = turnResolverFor(autoOffForSelected);
    expect(await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => autoOffForSelected,
        candidateFacts: (r, ctx, opts) => autoOffResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy',
      { source: 'user', agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
    )).toEqual({ action: 'keep', reason: 'auto-switch-off' });

    const remoteMissingModel = { ...agyRemote, models: [{ id: 'claude-opus-5', displayName: 'Claude Opus 5' }] };
    const noAlternativeCfg = effectiveModelGroupsConfig({ routes: [] }, {
      ...singlePausedCatalog,
      remotePluginEngines: new Map([['cloud-sg', [remoteMissingModel]]]),
    }, { forSelected: true });
    const noAltResolver = turnResolverFor(noAlternativeCfg, [remoteMissingModel]);
    expect(await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => noAlternativeCfg,
        candidateFacts: (r, ctx, opts) => noAltResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy',
      { source: 'user', agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
    )).toEqual({ action: 'keep', reason: 'route-missing' });
  });
});

it.each(['subscription', 'mixed'] as const)('lists each real %s account once and restores a detached connection', kind => {
  const aliases = [view('old-openai', 'Old subscription', 'codex', ['gpt-6-luna'], { logoKind: 'openai', subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai' }),
    ...(kind === 'mixed' ? [view('old-key', 'Old Key', 'codex', ['gpt-6-luna'], { logoKind: 'openai', subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai' })] : [])];
  const accounts = [{ id: 'default', label: 'Native A', usable: true }, { id: 'second', label: 'Native B', usable: true },
    ...(kind === 'mixed' ? [{ id: 'key-member', label: 'Key', usable: true }] : [])];
  const selected = accounts.map((account, index) => ({ providerId: 'openai', accountId: account.id, ...(index ? { weight: 7 } : { off: true as const }) }));
  const stored: ModelGroupsConfig = { routes: [], autoSources: { 'auto:openai': [...selected, ...aliases.map(alias => ({ providerId: alias.id }))] } };
  const read = (old: ProviderView[], local = accounts) => effectiveModelGroupsConfig(stored, {
    views: [SUBSCRIPTION, ...old], agents: AGENTS, available: () => true, localAccounts: new Map([['openai', local]]),
  });
  const merged = read(aliases);
  expect(merged.sourceRoutes?.find(route => route.auto)?.sources).toEqual(selected);
  const shared = childrenOf(merged, 'auto:openai').find(route => route.name === 'GPT-6-LUNA')!;
  expect(shared.candidates.map(({ providerId, accountId, off, weight }) => ({ providerId, accountId, ...(off ? { off } : {}), ...(weight ? { weight } : {}) }))).toEqual(selected);
  const split = read(aliases.map(alias => ({ ...alias, subscriptionPoolAlias: undefined, subscriptionPoolTarget: undefined })), accounts.slice(0, 1));
  expect(split.sourceRoutes?.find(route => route.auto)?.sources.some(source => source.providerId === aliases[0].id)).toBe(true);
});

it('does not inherit whole-provider tier overrides onto merged pay-as-you-go API key pool accounts', () => {
  const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6-luna'], { subscriptionAccountKeys: ['acct-a'] });
  const localAccounts = new Map([['openai', [
    { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
    { id: 'key-member', label: 'API Key', apiConnectionId: 'openai-api', usable: true },
  ]]]);
  const autoConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: { 'auto:openai': [{ providerId: 'openai', tier: 'primary' }] },
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: AGENTS,
    available: () => true,
  });
  expect(autoConfig.sourceRoutes?.find((r) => r.id === 'auto:openai')?.sources).toEqual([
    { providerId: 'openai', accountId: 'default', tier: 'primary' },
    { providerId: 'openai', accountId: 'key-member' },
  ]);

  const manualConfig = effectiveModelGroupsConfig({
    routes: [],
    sourceRoutes: [{
      id: 'manual-openai', name: 'Manual OpenAI', strategy: 'expiring',
      sources: [{ providerId: 'openai', tier: 'primary' }],
    }],
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: AGENTS,
    available: () => true,
  });
  expect(manualConfig.sourceRoutes?.find((r) => r.id === 'manual-openai')?.sources).toEqual([
    { providerId: 'openai', accountId: 'default', tier: 'primary' },
    { providerId: 'openai', accountId: 'key-member' },
  ]);
});

it('keeps remote Anthropic pool devices in auto:anthropic when subscriptionAccountKeys are absent and routes to/away from B per toggle', () => {
  const models = ['claude-sonnet-4-6', 'claude-opus-4-6'];
  const claudeView = (extra: Record<string, unknown> = {}) => view('anthropic', 'Anthropic', 'claude-code', models, {
    auth: { method: 'oauth', native: 'claude' },
    logoKind: 'anthropic',
    ...extra,
  });
  const localPoolA = claudeView({ subscriptionAccountPool: 'anthropic' });
  const remotePoolB = claudeView({
    subscriptionAccountPool: 'anthropic',
    remoteInvocationEnabled: true,
    subscriptionAccount: { source: 'local', identity: 'acc1@example.test' },
  });
  const localAccountsA = new Map([['anthropic', [
    { id: 'default', label: 'acc1@example.test', usable: true },
    { id: 'acc-2', label: 'acc2@example.test', usable: true },
  ]]]);
  const catalogA = {
    views: [localPoolA],
    localAccounts: localAccountsA,
    agents: AGENTS,
    remote: new Map([['device-b', [remotePoolB]]]),
    available: () => true,
  };

  const configA = effectiveModelGroupsConfig({ routes: [] }, catalogA);
  expect(configA.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', accountId: 'default' },
    { providerId: 'anthropic', accountId: 'acc-2' },
    { providerId: 'anthropic', agentDeviceId: 'device-b' },
  ]);
  const sonnetDefault = childrenOf(configA, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  expect(sonnetDefault.candidates.map((c) => [c.providerId, c.accountId ?? null, c.agentDeviceId ?? null])).toEqual([
    ['anthropic', 'default', null],
    ['anthropic', 'acc-2', null],
    ['anthropic', null, 'device-b'],
  ]);

  const factsOf = (candidates: readonly ModelGroupCandidate[]) => candidates.map((candidate) => ({
    candidate,
    available: true,
    modelName: candidate.model,
    sourceName: candidate.agentDeviceId ? 'Anthropic · device-b' : 'Anthropic',
    windows: [],
  }));
  const onlyBConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:anthropic': [
        { providerId: 'anthropic', accountId: 'default', off: true },
        { providerId: 'anthropic', accountId: 'acc-2', off: true },
        { providerId: 'anthropic', agentDeviceId: 'device-b' },
      ],
    },
  }, catalogA);
  const sonnetOnlyB = childrenOf(onlyBConfig, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  const pickedB = pickModelGroupCandidate(sonnetOnlyB, factsOf(sonnetOnlyB.candidates), { now: 1_000_000 });
  expect(pickedB.index).not.toBeNull();
  expect(sonnetOnlyB.candidates[pickedB.index!]).toMatchObject({ providerId: 'anthropic', agentDeviceId: 'device-b' });

  const bOffConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:anthropic': [
        { providerId: 'anthropic', accountId: 'default' },
        { providerId: 'anthropic', accountId: 'acc-2', off: true },
        { providerId: 'anthropic', agentDeviceId: 'device-b', off: true },
      ],
    },
  }, catalogA);
  const sonnetBOff = childrenOf(bOffConfig, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  const pickedWithoutB = pickModelGroupCandidate(sonnetBOff, factsOf(sonnetBOff.candidates), { now: 1_000_000 });
  expect(pickedWithoutB.index).not.toBeNull();
  expect(sonnetBOff.candidates[pickedWithoutB.index!]).toMatchObject({ providerId: 'anthropic', accountId: 'default' });
  expect(sonnetBOff.candidates[pickedWithoutB.index!]?.agentDeviceId).toBeUndefined();

  const allOffConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:anthropic': [
        { providerId: 'anthropic', accountId: 'default', off: true },
        { providerId: 'anthropic', accountId: 'acc-2', off: true },
        { providerId: 'anthropic', agentDeviceId: 'device-b', off: true },
      ],
    },
  }, catalogA);
  const sonnetAllOff = childrenOf(allOffConfig, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  const pickedNone = pickModelGroupCandidate(sonnetAllOff, factsOf(sonnetAllOff.candidates), { now: 1_000_000 });
  expect(pickedNone.index).toBeNull();

  const singleLocalVsRemotePool = effectiveModelGroupsConfig({ routes: [] }, {
    views: [claudeView()],
    agents: AGENTS,
    remote: new Map([['device-b', [remotePoolB]]]),
    available: () => true,
  });
  expect(singleLocalVsRemotePool.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic' },
    { providerId: 'anthropic', agentDeviceId: 'device-b' },
  ]);

  const remoteSingleOtherEmail = claudeView({
    remoteInvocationEnabled: true,
    subscriptionAccount: { source: 'local', identity: 'acc4@example.test' },
  });
  const localPoolVsSingleRemote = effectiveModelGroupsConfig({ routes: [] }, {
    views: [localPoolA],
    localAccounts: localAccountsA,
    agents: AGENTS,
    remote: new Map([['device-c', [remoteSingleOtherEmail]]]),
    available: () => true,
  });
  expect(localPoolVsSingleRemote.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', accountId: 'default' },
    { providerId: 'anthropic', accountId: 'acc-2' },
    { providerId: 'anthropic', agentDeviceId: 'device-c' },
  ]);

  const twoRemotePools = effectiveModelGroupsConfig({ routes: [] }, {
    views: [],
    agents: AGENTS,
    remote: new Map([['device-b', [remotePoolB]], ['device-c', [remotePoolB]]]),
    available: () => true,
  });
  expect(twoRemotePools.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', agentDeviceId: 'device-b' },
    { providerId: 'anthropic', agentDeviceId: 'device-c' },
  ]);

  const verifiedLocalB = claudeView({
    subscriptionAccountPool: 'anthropic',
    subscriptionAccountKeys: ['c1', 'c2', 'c3'],
  });
  const verifiedRemoteA = claudeView({
    subscriptionAccountPool: 'anthropic',
    subscriptionAccountKeys: ['c1', 'c2'],
    remoteInvocationEnabled: true,
  });
  const verifiedCoveredOnB = effectiveModelGroupsConfig({ routes: [] }, {
    views: [verifiedLocalB],
    localAccounts: new Map([['anthropic', [
      { id: 'default', label: 'acc1@example.test', accountKey: 'c1', usable: true },
      { id: 'acc-2', label: 'acc2@example.test', accountKey: 'c2', usable: true },
      { id: 'acc-3', label: 'acc3@example.test', accountKey: 'c3', usable: true },
    ]]]),
    agents: AGENTS,
    remote: new Map([['device-a', [verifiedRemoteA]]]),
    available: () => true,
  });
  expect(verifiedCoveredOnB.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', accountId: 'default' },
    { providerId: 'anthropic', accountId: 'acc-2' },
    { providerId: 'anthropic', accountId: 'acc-3' },
  ]);
});

it('applies autoName overrides to automatic smart providers and expanded children, and reverts when cleared', () => {
  const views = [
    view('openai', 'OpenAI', 'codex', ['gpt-6.2'], { logoKind: 'openai' }),
    view('openai-work', 'OpenAI Work', 'codex', ['gpt-6.2'], { logoKind: 'openai' }),
  ];
  const custom = effective({ routes: [], autoName: { 'auto:openai': '工作池 (2)' } }, views);
  const autoRoute = custom.sourceRoutes?.find((r) => r.id === 'auto:openai');
  expect(autoRoute).toMatchObject({ id: 'auto:openai', name: '工作池 (2)', auto: true, customName: true });
  expect(childrenOf(custom, 'auto:openai')[0]?.parent).toMatchObject({ id: 'auto:openai', name: '工作池 (2)' });
  expect(modelGroupsConfigForRemote(custom, { includeSourceRoutes: true }).sourceRoutes?.[0]).toMatchObject({
    id: 'auto:openai',
    name: '工作池 (2)',
    customName: true,
  });

  const reverted = effective({ routes: [] }, views);
  const defaultRoute = reverted.sourceRoutes?.find((r) => r.id === 'auto:openai');
  expect(defaultRoute).toMatchObject({ id: 'auto:openai', name: 'OpenAI', auto: true });
  expect(defaultRoute?.customName).toBeUndefined();
});

it('propagates autoReservePercent and manual source route reservePercent onto expanded children and remote payloads', () => {
  const views = [
    view('openai', 'OpenAI', 'codex', ['gpt-6.2'], { logoKind: 'openai' }),
    view('openai-work', 'OpenAI Work', 'codex', ['gpt-6.2'], { logoKind: 'openai' }),
  ];
  const out = effective({
    routes: [],
    autoReservePercent: { 'auto:openai': 15 },
    sourceRoutes: [{
      id: 'sr-manual',
      name: 'Manual OpenAI',
      strategy: 'order',
      reservePercent: 20,
      sources: [{ providerId: 'openai' }],
    }],
  }, views);
  expect(out.sourceRoutes?.find((r) => r.id === 'auto:openai')?.reservePercent).toBe(15);
  expect(childrenOf(out, 'auto:openai').every((child) => child.reservePercent === 15)).toBe(true);
  expect(childrenOf(out, 'sr-manual').every((child) => child.reservePercent === 20)).toBe(true);
  expect(modelGroupsConfigForRemote(out, { includeSourceRoutes: true }).sourceRoutes?.find((r) => r.id === 'auto:openai')?.reservePercent).toBe(15);
});

it('applies autoEffort to an automatic provider route and its expanded models, and keeps explicit task effort above it', async () => {
  const baseViews = [
    view('openai', 'OpenAI', 'codex', ['gpt-6.2'], { logoKind: 'openai' }),
    view('openai-work', 'OpenAI Work', 'codex', ['gpt-6.2'], { logoKind: 'openai' }),
  ];
  const views = baseViews.map((item) => ({
    ...item,
    models: { codex: item.models.codex!.map((model) => ({ ...model, efforts: ['high', 'max'] as ('high' | 'max')[], defaultEffort: 'high' })) },
  })) as ProviderView[];
  const stored = normalizeModelGroupsConfig({ routes: [], autoEffort: { 'auto:openai': 'max', 'auto:ultra': 'ultra', 'manual:bad': 'high' } });
  expect(stored.autoEffort).toEqual({ 'auto:openai': 'max' });
  const out = effective(stored, views);
  expect(out.sourceRoutes?.find((r) => r.id === 'auto:openai')?.effort).toBe('max');
  expect(childrenOf(out, 'auto:openai').every((child) => child.effort === 'max')).toBe(true);
  expect(modelGroupsConfigForRemote(out, { includeSourceRoutes: true }).sourceRoutes?.find((r) => r.id === 'auto:openai')?.effort).toBe('max');

  const plain = effective({ routes: [] }, views);
  expect(plain.sourceRoutes?.find((r) => r.id === 'auto:openai')?.effort).toBeUndefined();
  expect(childrenOf(plain, 'auto:openai').every((child) => child.effort === undefined)).toBe(true);

  const child = childrenOf(out, 'auto:openai')[0];
  const candidate = child.candidates[0];
  const supported = ['low', 'medium', 'high', 'max'];
  expect(resolveModelGroupCandidateEffort(child, candidate, supported, { effort: 'high', taskEffort: true })).toBe('high');
  expect(resolveModelGroupCandidateEffort(child, candidate, supported, { effort: 'high' })).toBe('max');

  const resolver = createModelGroupResolver({
    config: () => out,
    views: async () => views,
    agents: () => AGENTS,
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    scope: () => 'owner',
    now: () => 1_000_000,
  });
  const selected = { type: 'route' as const, id: child.id };
  await expect(resolver.resolve({ selection: selected })).resolves.toMatchObject({ outcome: 'routed', route: { effort: 'max' } });
  await expect(resolver.resolve({ selection: selected, context: { effort: 'high', taskEffort: true } }))
    .resolves.toMatchObject({ outcome: 'routed', route: { effort: 'high' } });
  const cleared = await createModelGroupResolver({
    config: () => plain,
    views: async () => views,
    agents: () => AGENTS,
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    scope: () => 'owner',
    now: () => 1_000_000,
  }).resolve({ selection: selected });
  expect(cleared.outcome).toBe('routed');
  expect(cleared.outcome === 'routed' ? cleared.route.effort : 'unrouted').toBeUndefined();
});

it('skips disabled local candidates when expanding same-account remote failovers', () => {
  const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6-luna'], {
    auth: { method: 'oauth' },
    subscriptionAccountPool: 'openai',
    subscriptionAccountKeys: ['acct-1'],
  });
  const remoteOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6-luna'], {
    auth: { method: 'oauth' },
    subscriptionAccountPool: 'openai',
    subscriptionAccountKeys: ['acct-1'],
    remoteInvocationEnabled: true,
  });
  const catalog = {
    views: [localOpenAi],
    agents: AGENTS,
    remote: new Map([['studio', [remoteOpenAi]]]),
    localAccounts: new Map([['openai', [{ id: 'a1', label: 'a1', accountKey: 'acct-1', usable: true }]]]),
    available: () => true,
  };
  const disabledOnly = augmentRouteWithSameAccountRemoteFailovers({
    id: 'manual-off',
    name: 'Manual Off',
    strategy: 'order',
    candidates: [{ agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6-luna', off: true }],
  }, catalog);
  expect(disabledOnly.route.candidates).toHaveLength(1);
  expect(disabledOnly.failoverCovers.size).toBe(0);

  const enabled = augmentRouteWithSameAccountRemoteFailovers({
    id: 'manual-on',
    name: 'Manual On',
    strategy: 'order',
    candidates: [{ agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6-luna' }],
  }, catalog);
  expect(enabled.route.candidates).toHaveLength(2);
  expect(enabled.route.candidates[1]).toMatchObject({ agentDeviceId: 'studio', providerId: 'openai', tier: 'fallback' });
});
