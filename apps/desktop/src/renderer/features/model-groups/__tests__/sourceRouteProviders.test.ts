import { describe, expect, it, vi } from 'vitest';
import type { AgentKind, ProviderView } from '@cindy/model-providers';

import { visiblePluginEngineChoices, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import { resolvePluginEngineFavorite } from '@/lib/pluginEngineFavorites';
import { modelGroupsConfigForRemote, modelGroupsConfigFromRemote, type ModelGroupsConfig } from '../../../../shared/modelGroups';
import { accountsRouteOf, refreshModelGroups, saveModelGroups } from '../modelGroupsClient';
import {
  attachedSourceRouteForPluginEngine,
  filterRemoteDeviceModelGroupsConfig,
  implicitSourceRouteSelection,
  isLocalCustomModelGroupSelection,
  resolveDraftPluginSourceRoute,
  sourceRouteMembersShow,
  sourceRouteRowMember,
  userDefinedModelGroupRoutes,
  withSourceRoutePluginEngines,
  withSourceRouteProviders,
} from '../sourceRouteProviders';
import {
  buildPanelModelGroups,
  resolveModelSelectorDeviceGroups,
  resolveModelSelectorRoutingMode,
  resolveModelSelectorTriggerRouting,
  resolveStoredPluginEngineAlias,
  resolveStoredPluginEngineIdentity,
  resolveStoredSourceRouteIdentity,
} from '../../../components/new-chat/modelSelectorSmartRouting';

const provider = (id: string, modelIds: string[]) => ({
  id, name: id, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
  models: { codex: modelIds.map((modelId) => ({ id: modelId, name: modelId, efforts: [] })) },
}) as unknown as ProviderView;

const PROVIDERS = [provider('xd', ['gpt-5.5']), provider('openai', ['gpt-6-luna']), provider('byok-1', ['byok/gpt-6-luna', 'byok/only-here'])];
const config = (hidden = false): ModelGroupsConfig => ({
  sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, ...(hidden ? { hidden: true as const } : {}),
    sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] }],
  routes: [{ id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' },
    ...(hidden ? { hidden: true as const } : {}),
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
      { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6-luna' },
    ] }],
});

describe('provider routes in the model picker', () => {
  it('shows one remote model when only the ninth provider of eighteen channels makes it visible', () => {
    const providers = Array.from({ length: 9 }, (_, i) => provider(`p${i}`, ['first/gpt', 'second/gpt']));
    const host: ModelGroupsConfig = {
      sourceRoutes: [{ id: 'many', name: 'Many', strategy: 'order', sources: providers.map(({ id }) => ({ providerId: id })) }],
      routes: [{ id: 'src:many', name: 'gpt', strategy: 'order', parent: { id: 'many', name: 'Many', model: 'gpt' },
        candidates: providers.flatMap((item) => item.models.codex!.map(({ id }) => ({ agentKind: 'codex' as const, providerId: item.id, model: id }))),
      }],
    };
    const remote = modelGroupsConfigFromRemote(JSON.parse(JSON.stringify(modelGroupsConfigForRemote(host, { includeSourceRoutes: true }))));
    const listed = withSourceRouteProviders(providers, remote);
    expect(listed.providers[0].models.codex?.map(({ name }) => name)).toEqual(['gpt']);
    expect(listed.hit('sroute:many', 'first/gpt')?.route.candidates).toHaveLength(18);
    expect(listed.isModelVisible('sroute:many', 'first/gpt', 'codex', (member) => member.providerId === 'p8')).toBe(true);
    for (const model of ['first/gpt', 'second/gpt']) expect(listed.mergedOf('p8', model)).toEqual({ providerId: 'sroute:many', modelId: 'first/gpt' });
  });

  it('shows one model row and maps every channel of every provider back to that row', () => {
    const relay = provider('relay', ['codex-only/gpt-6.1-sol', 'coding/gpt-6.1-sol']);
    const backup = provider('backup', ['primary/gpt-6.1-sol', 'reserve/gpt-6.1-sol']);
    const merged: ModelGroupsConfig = {
      sourceRoutes: [{ id: 'multi', name: 'Multi', strategy: 'order', sources: [{ providerId: relay.id }, { providerId: backup.id }] }],
      routes: [{ id: 'src:multi-sol', name: 'gpt-6.1-sol', strategy: 'order',
        parent: { id: 'multi', name: 'Multi', model: 'gpt-6.1-sol' },
        candidates: [relay, backup].flatMap((item) => item.models.codex!.map((model) => ({
          agentKind: 'codex' as const, providerId: item.id, model: model.id,
        }))),
      }],
    };
    const listed = withSourceRouteProviders([relay, backup], merged);
    expect(listed.providers[0].models.codex?.map((model) => model.name)).toEqual(['GPT-6.1 Sol']);
    const representative = { providerId: 'sroute:multi', modelId: 'codex-only/gpt-6.1-sol' };
    expect(listed.isModelVisible(representative.providerId, representative.modelId, 'codex',
      (member) => member.model.id.startsWith('coding/'))).toBe(true);
    for (const candidate of merged.routes[0].candidates) {
      expect(listed.mergedOf(candidate.providerId, candidate.model)).toEqual(representative);
    }
    expect(listed.hit(representative.providerId, representative.modelId)?.route.candidates).toHaveLength(4);
  });

  it('lists one merged entry in the first member\'s place and maps a chosen row to a real member and its route', () => {
    const listed = withSourceRouteProviders(PROVIDERS, config());
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.hit('sroute:auto:openai', 'gpt-6-luna')).toMatchObject({ route: { id: 'src:luna' }, candidate: { providerId: 'openai', model: 'gpt-6-luna' } });
    expect(listed.hit('xd', 'gpt-5.5')).toBeNull();
    expect(listed.hit('openai', 'gpt-6-luna')).toBeNull();
    expect(listed.shownAs('openai')).toBeNull();
    expect(listed.shownAs(null, 'src:luna')).toBe('sroute:auto:openai');
  });

  it('finds the merged row for a stored member selection, including a member with its own model prefix', () => {
    const listed = withSourceRouteProviders(PROVIDERS, config());
    expect(listed.mergedOf('openai', 'gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
    expect(listed.mergedOf('byok-1', 'byok/gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
    expect(listed.mergedOf('xd', 'gpt-5.5')).toBeNull();
  });

  it('follows the members\' display switches for a merged model unless the user set it on the route', () => {
    const openai = provider('openai', ['gpt-6-luna', 'gpt-pinned', 'gpt-off']);
    const base = config();
    const child = (id: string, model: string, extra: object) => ({ id, name: model, strategy: 'expiring' as const,
      parent: { id: 'auto:openai', name: 'OpenAI', model }, candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model }], ...extra });
    const listed = withSourceRouteProviders([openai, PROVIDERS[2]], {
      ...base, routes: [...base.routes, child('src:pinned', 'gpt-pinned', { shown: true }), child('src:off', 'gpt-off', { hidden: true })],
    });
    expect(listed.providers[0].models?.codex?.map((model) => model.id)).toEqual(['gpt-6-luna', 'gpt-pinned']);
    const memberShows = vi.fn(() => false);
    expect(listed.isModelVisible('sroute:auto:openai', 'gpt-6-luna', 'codex', memberShows)).toBe(false);
    expect(listed.isModelVisible('sroute:auto:openai', 'gpt-pinned', 'codex', memberShows)).toBe(true);
    expect(listed.isModelVisible('sroute:auto:openai', 'gpt-6-luna', 'codex', (member) => member.providerId === 'byok-1')).toBe(true);
  });

  it('keeps the merged entry, now empty, when every child model is hidden', () => {
    const hidden = { ...config(), routes: config().routes.map((child) => ({ ...child, hidden: true as const })) };
    const listed = withSourceRouteProviders(PROVIDERS, hidden);
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.providers[0]?.models?.codex).toBeUndefined();
    expect(listed.hit('sroute:auto:openai', 'gpt-6-luna')).toBeNull();
  });

  it('says a provider\'s accounts are managed by a route only while they join a visible route account by account', () => {
    const route = (sources: object[], hidden = false) => ({ routes: [],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, ...(hidden ? { hidden: true } : {}), sources }] }) as ModelGroupsConfig;
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a' }, { providerId: 'openai', accountId: 'b', off: true }]), 'openai')?.name).toBe('OpenAI');
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a' }], true), 'openai')).toBeNull();
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a', off: true }]), 'openai')).toBeNull();
    expect(accountsRouteOf(route([{ providerId: 'openai' }, { providerId: 'openai', accountId: 'a', agentDeviceId: 'mac-mini' }]), 'openai')).toBeNull();
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a' }]), 'anthropic')).toBeNull();
  });

  it('leaves the list alone when the user hid the route', () => {
    expect(withSourceRouteProviders(PROVIDERS, config(true)).providers).toBe(PROVIDERS);
  });

  it('routes a task whose draft points straight at a member, unless the route is hidden or the provider is not a member', () => {
    expect(implicitSourceRouteSelection(config(), { providerId: 'byok-1', model: 'byok/gpt-6-luna' })).toEqual({ type: 'route', id: 'src:luna' });
    expect(implicitSourceRouteSelection(config(), { providerId: 'xd', model: 'gpt-5.5' })).toBeNull();
    expect(implicitSourceRouteSelection(config(true), { providerId: 'openai', model: 'gpt-6-luna' })).toBeNull();
  });

  it('merges local and shared ACP plugin engines into one picker entry and maps picks back to real member + route', () => {
    const localAgy: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' }, reportsUsage: true,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const sharedAgy: PluginEngineChoice = {
      ...localAgy, deviceId: 'share:dash-agy', deviceName: '来自 dash 的分享',
    };
    const otherPlugin: PluginEngineChoice = {
      ...localAgy, key: 'dsh:dsh', providerId: 'acp-plugin:dsh:dsh', name: 'DeepSeek',
    };
    const acpConfig: ModelGroupsConfig = {
      sourceRoutes: [
        {
          id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true,
          sources: [
            { providerId: 'acp-plugin:antigravity:agy' },
            { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' },
          ],
        },
        {
          id: 'manual:mixed', name: 'Mixed', strategy: 'order',
          sources: [
            { providerId: 'openai' },
            { providerId: 'acp-plugin:dsh:dsh' },
          ],
        },
      ],
      routes: [
        {
          id: 'src:neon', name: 'Gemini 4 Neon', strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
          ],
        },
        {
          id: 'src:mixed', name: 'Mixed Model', strategy: 'order',
          parent: { id: 'manual:mixed', name: 'Mixed' },
          candidates: [
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
            { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'gemini-4-neon' },
          ],
        },
      ],
    };
    const label = (name: string, n: number) => `${name} (${n})`;
    const listed = withSourceRoutePluginEngines([localAgy, sharedAgy, otherPlugin], acpConfig, null, label);
    expect(listed.engines.map((e) => e.providerId)).toEqual([
      'sroute:auto:antigravity',
      'acp-plugin:antigravity:agy',
      'acp-plugin:antigravity:agy',
      'acp-plugin:dsh:dsh',
    ]);
    expect(listed.engines[0]?.name).toBe('Antigravity (2)');
    expect(listed.shortName('sroute:auto:antigravity')).toBe('Antigravity');
    expect(listed.engines[0]?.reportsUsage).toBeUndefined();
    expect(listed.hit('sroute:auto:antigravity', 'gemini-4-neon')).toMatchObject({
      route: { id: 'src:neon' },
      candidate: { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
    });
    expect(listed.shownAs('acp-plugin:antigravity:agy', null, 'share:dash-agy')).toBeNull();
    expect(listed.shownAs(null, 'src:neon')).toBe('sroute:auto:antigravity');
    const flattenedAgy = withSourceRoutePluginEngines([localAgy], {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'acp-plugin:antigravity:agy', accountId: 'default' },
          { providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-2' },
          { providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-3' },
        ],
      }],
      routes: [{
        id: 'src:neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity', model: 'gemini-4-neon' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'default', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-2', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-3', model: 'gemini-4-neon' },
        ],
      }],
    }, null, label);
    expect(flattenedAgy.engines.map((e) => e.providerId)).toEqual(['sroute:auto:antigravity', 'acp-plugin:antigravity:agy']);
    expect(flattenedAgy.engines[0]?.name).toBe('Antigravity (3)');
    expect(flattenedAgy.shortName('sroute:auto:antigravity')).toBe('Antigravity');
    const hidden = withSourceRoutePluginEngines([localAgy, sharedAgy, otherPlugin], {
      ...acpConfig, routes: acpConfig.routes.map((child) => child.id === 'src:neon' ? { ...child, hidden: true } : child),
    });
    expect(hidden.engines.map((engine) => engine.providerId)).toEqual([
      'sroute:auto:antigravity',
      'acp-plugin:antigravity:agy',
      'acp-plugin:antigravity:agy',
      'acp-plugin:dsh:dsh',
    ]);
    expect(hidden.hit('sroute:auto:antigravity', 'gemini-4-neon')).toBeNull();
  });

  it('keeps a merged ACP route visible and selectable when the first member is unavailable or suspended while another member is available', () => {
    const unavailableFirst: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'unavailable', reason: 'not-signed-in' }, suspended: true,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const availableSecond: PluginEngineChoice = {
      ...unavailableFirst,
      availability: { state: 'available' },
      suspended: undefined,
      deviceId: 'share:dash-agy',
      deviceName: '来自 dash 的分享',
    };
    const acpConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'manual:agy', name: 'Antigravity Pool', strategy: 'order',
        sources: [
          { providerId: 'acp-plugin:antigravity:agy' },
          { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' },
        ],
      }],
      routes: [{
        id: 'src:neon', name: 'Gemini 4 Neon', strategy: 'order',
        parent: { id: 'manual:agy', name: 'Antigravity Pool' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
        ],
      }],
    };
    const partial = withSourceRoutePluginEngines([unavailableFirst, availableSecond], acpConfig);
    expect(partial.engines[0]?.availability.state).toBe('available');
    expect(visiblePluginEngineChoices(partial.engines).map((e) => e.providerId)).toEqual([
      'sroute:manual:agy',
      'acp-plugin:antigravity:agy',
    ]);
    expect(partial.hit('sroute:manual:agy', 'gemini-4-neon')?.candidate).toMatchObject({
      agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy',
    });

    const bothDown = withSourceRoutePluginEngines(
      [unavailableFirst, { ...availableSecond, availability: { state: 'unavailable' } }],
      acpConfig,
    );
    expect(bothDown.engines[0]?.availability.state).toBe('unavailable');
    expect(visiblePluginEngineChoices(bothDown.engines)).toEqual([]);
  });

  it('keeps a plugin engine that only lends its same-named models listed on its own', () => {
    const AGY = 'acp-plugin:antigravity:agy';
    const engine: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: AGY, ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' }, reportsUsage: true,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, { id: 'gpt-6-luna', displayName: 'GPT-6 Luna' }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const lent = (openAiOff = false): ModelGroupsConfig => ({
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [{ providerId: 'openai', ...(openAiOff ? { off: true } : {}) }, { providerId: AGY, sameModelsOnly: true }] }],
      routes: [{ id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', ...(openAiOff ? { off: true } : {}) },
          { agentKind: 'acp', providerId: AGY, model: 'gpt-6-luna' },
        ] }],
    });
    const listed = withSourceRouteProviders(PROVIDERS, lent(), undefined, (name, members) => `${name} · ${members}`);
    expect(listed.providers.map((item) => [item.id, item.name])).toEqual([['sroute:auto:openai', 'OpenAI · 2'], ['xd', 'xd'], ['openai', 'openai'], ['byok-1', 'byok-1']]);
    expect(withSourceRoutePluginEngines([engine], lent()).engines.map((item) => item.providerId)).toEqual([AGY]);
    expect(withSourceRoutePluginEngines([engine], lent(true)).engines.map((item) => item.providerId)).toEqual([AGY]);
    expect(implicitSourceRouteSelection(lent(), { providerId: AGY, model: 'gpt-6-luna' })).toBeNull();
    expect(implicitSourceRouteSelection(lent(), { providerId: 'openai', model: 'gpt-6-luna' })).toEqual({ type: 'route', id: 'src:luna' });
  });

  it('asks the members of the row\'s own engine whether a merged model is shown, as the picker does', () => {
    const viaCodex = provider('openai', ['gpt-6-luna']);
    const viaPi = { ...provider('byok-1', []), agents: ['pi'], routing: { pi: {} }, models: { pi: [{ id: 'gpt-6-luna', name: 'gpt-6-luna', efforts: [] }] } } as unknown as ProviderView;
    const child = { candidates: [
      { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-luna' },
      { agentKind: 'pi' as const, providerId: 'byok-1', model: 'gpt-6-luna' },
    ] };
    const memberOf = (candidate: { providerId: string }) => {
      const found = [viaCodex, viaPi].find((item) => item.id === candidate.providerId);
      return found ? { provider: found } : undefined;
    };
    const row = sourceRouteRowMember(child, memberOf);
    expect(row).toMatchObject({ agent: 'codex', candidate: { providerId: 'openai' } });
    const shownBy = (agent?: AgentKind) => sourceRouteMembersShow(
      child,
      (candidate, candidateAgent) => memberOf(candidate)?.provider.models?.[candidateAgent]?.find((item) => item.id === candidate.model),
      (member) => member.providerId === 'byok-1',
      agent,
    );
    expect(shownBy(row!.agent)).toBe(false);
    expect(shownBy()).toBe(true);
    const hiddenFirst = sourceRouteRowMember(child, (candidate) => {
      const found = memberOf(candidate);
      return found && candidate.providerId === 'openai' ? { provider: { ...found.provider, hidden: true } as ProviderView } : found;
    });
    expect(hiddenFirst).toMatchObject({ agent: 'pi', candidate: { providerId: 'byok-1' } });
  });

  it('restores a turned-off source as an independent provider and does not route it back into the source route', () => {
    const shareDeviceId = 'share:yan-1';
    const remoteMap = new Map([[shareDeviceId, [provider('openai', ['gpt-6-luna'])]]]);
    const pausedConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'openai' },
          { providerId: 'byok-1', off: true },
          { providerId: 'openai', agentDeviceId: shareDeviceId, off: true },
        ],
      }],
      routes: [{
        id: 'src:luna',
        name: 'GPT-6-LUNA',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6-luna', off: true },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: shareDeviceId, off: true },
        ],
      }],
    };
    const listed = withSourceRouteProviders(PROVIDERS, pausedConfig, remoteMap, (name, count) => `${name} (${count})`);
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.providers[0]?.name).toBe('OpenAI (1)');
    expect(listed.mergedOf('byok-1', 'byok/gpt-6-luna')).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6-luna', shareDeviceId)).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
    expect(implicitSourceRouteSelection(pausedConfig, { providerId: 'openai', model: 'gpt-6-luna' })).toEqual({ type: 'route', id: 'src:luna' });
    expect(implicitSourceRouteSelection(pausedConfig, { providerId: 'byok-1', model: 'byok/gpt-6-luna' })).toBeNull();
    expect(implicitSourceRouteSelection(pausedConfig, { providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: shareDeviceId })).toBeNull();
  });

  it('keeps detached concrete members visible and maps cross-prefix managed member wire ids', () => {
    const shareDeviceId = 'share:yan-1';
    const remoteMap = new Map<string, readonly ProviderView[]>([[shareDeviceId, [provider('openai', ['gpt-6-luna'])]]]);
    const sharedConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }, { providerId: 'openai', agentDeviceId: shareDeviceId }],
      }],
      routes: [{
        id: 'src:luna',
        name: 'GPT-6-LUNA',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6-luna' },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: shareDeviceId },
        ],
      }],
    };
    const listed = withSourceRouteProviders(PROVIDERS, sharedConfig, remoteMap);
    expect(listed.shownAs('openai', null, shareDeviceId)).toBeNull();
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.shownAs('byok-1', 'src:luna')).toBe('sroute:auto:openai');
    expect(listed.shownModelId('byok-1', 'byok/gpt-6-luna', 'src:luna')).toBe('gpt-6-luna');
    expect(listed.shownModelId('byok-1', 'byok/gpt-6-luna', null)).toBeNull();
    expect(listed.mergedOf('byok-1', 'byok/gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
  });

  it('floats higher-priority models to the top under Auto (expiring) merged routes only', () => {
    const multiProviders = [
      provider('openai', ['gpt-5-mini', 'gpt-6-astra', 'gpt-6-sol']),
      provider('byok-1', ['byok/gpt-5-mini', 'byok/gpt-6-astra', 'byok/gpt-6-sol']),
    ];
    const makeCfg = (strategy: 'expiring' | 'order'): ModelGroupsConfig => ({
      autoModelPriorities: { 'gpt-6-sol': 1, 'gpt-6-astra': 0.5 },
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy,
        auto: true,
        sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }],
      }],
      routes: [
        {
          id: 'src:mini', name: 'GPT-5-mini', strategy, parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5-mini' }],
        },
        {
          id: 'src:astra', name: 'GPT-6-Astra', strategy, parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-astra' }],
        },
        {
          id: 'src:sol', name: 'GPT-6-Sol', strategy, parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-sol' }],
        },
      ],
    });
    const autoListed = withSourceRouteProviders(multiProviders, makeCfg('expiring'));
    expect(autoListed.providers[0]?.models.codex?.map((m) => m.id)).toEqual(['gpt-6-sol', 'gpt-6-astra', 'gpt-5-mini']);
    const orderListed = withSourceRouteProviders(multiProviders, makeCfg('order'));
    expect(orderListed.providers[0]?.models.codex?.map((m) => m.id)).toEqual(['gpt-5-mini', 'gpt-6-astra', 'gpt-6-sol']);
  });

  it('does not inherit hidden/suspended from first member, evaluates member visibility, and respects ACP keepMember', () => {
    const hiddenFirst = {
      ...provider('openai', ['gpt-6-luna']),
      hidden: true,
      suspended: true,
      subscriptionAccountPool: 'openai' as const,
      models: { codex: [{ id: 'gpt-6-luna', name: 'gpt-6-luna', defaultEnabled: false, efforts: [] }] },
    } as unknown as ProviderView;
    const healthySecond = {
      ...provider('byok-1', ['byok/gpt-6-luna']),
      models: { codex: [{ id: 'byok/gpt-6-luna', name: 'byok/gpt-6-luna', defaultEnabled: false, efforts: [] }] },
    } as unknown as ProviderView;
    const listed = withSourceRouteProviders([hiddenFirst, healthySecond], config());
    const merged = listed.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(merged.hidden).toBeUndefined();
    expect(merged.suspended).toBeUndefined();
    expect(merged.subscriptionAccountPool).toBeUndefined();
    expect(merged.connected).toBe(true);
    expect(listed.hit('sroute:auto:openai', 'byok/gpt-6-luna')?.candidate.providerId).toBe('byok-1');
    expect(listed.usageMember('sroute:auto:openai')?.provider.id).toBe('byok-1');
    expect(
      listed.isModelVisible('sroute:auto:openai', 'byok/gpt-6-luna', 'codex', (member) => member.providerId === 'byok-1'),
    ).toBe(true);
    expect(
      listed.isModelVisible('sroute:auto:openai', 'byok/gpt-6-luna', 'codex', () => false),
    ).toBe(false);

    const localAgy: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const sharedAgy: PluginEngineChoice = { ...localAgy, deviceId: 'share:dash-agy', deviceName: 'dash' };
    const acpConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true,
        sources: [
          { providerId: 'acp-plugin:antigravity:agy' },
          { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' },
        ],
      }],
      routes: [{
        id: 'src:neon', name: 'Gemini 4 Neon', strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
        ],
      }],
    };
    const detachedAcp = withSourceRoutePluginEngines(
      [localAgy, sharedAgy],
      acpConfig,
      { providerId: 'acp-plugin:antigravity:agy', modelId: 'gemini-4-neon', deviceId: 'share:dash-agy', keepMember: true },
    );
    expect(detachedAcp.engines.some((item) => item.providerId === 'acp-plugin:antigravity:agy' && item.deviceId === 'share:dash-agy')).toBe(true);
    expect(detachedAcp.shownAs('acp-plugin:antigravity:agy', null, 'share:dash-agy')).toBeNull();
  });
});

describe('modelSelectorSmartRouting', () => {
  it.each([false, true])('projects a pending route from its owning catalog (remote=%s)', (remote) => {
    const selection = { type: 'route' as const, id: 'src:luna', ...(remote ? { deviceId: 'mac-b' } : {}) };
    const input = {
      modelGroups: {
        config: config(), active: selection, onSelect: vi.fn(), onPickMerged: vi.fn(),
        managedMeta: { selection, routeName: 'OpenAI', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
        devices: [{ deviceId: 'mac-b', name: 'Mac B', config: { routes: [
          { id: 'src:luna', name: 'Remote Mode', strategy: 'order' as const, candidates: [] },
        ] } }],
      },
      hasUnifiedSelect: true, providersOverride: false, sshCatalog: false, checkSavedSource: false,
      currentProviderId: 'xd', modelId: 'gpt-5.5', agentDeviceId: null,
      t: ((key: string) => key) as unknown as import('i18next').TFunction,
    };
    const pending = resolveModelSelectorTriggerRouting(input);
    expect(pending.shownModelGroupRow?.name).toBe(remote ? 'Remote Mode · Mac B' : 'GPT-6-LUNA');
    expect(pending.activeManagedRouteName).toBeNull();
    expect(pending.activeRouteBadgeName).toBe('OpenAI');
    const newerManual = resolveModelSelectorTriggerRouting({ ...input, pendingSelection: true });
    expect(newerManual.shownModelGroupRow).toBeNull();
    expect(newerManual.activeRouteBadgeName).toBeNull();
    const missingCatalog = resolveModelSelectorTriggerRouting({ ...input, modelGroups: {
      ...input.modelGroups, config: remote ? config() : { routes: [] }, devices: [],
    } });
    expect(missingCatalog.shownModelGroupRow?.name).toBe('OpenAI');
    const settled = resolveModelSelectorTriggerRouting({ ...input, modelGroups: {
      ...input.modelGroups, managedMeta: { ...input.modelGroups.managedMeta, pendingSwitch: false },
    } });
    expect(settled.shownModelGroupRow).toBeNull();
    expect(settled.activeManagedRouteName).toBe('OpenAI');
  });

  it('falls back to the parent route name when a local pending source route has no enabled candidate', () => {
    const selection = { type: 'route' as const, id: 'src:luna' };
    const t = ((key: string) => key) as unknown as import('i18next').TFunction;
    const base = config();
    const route = base.routes[0]!;
    const withCandidates = (candidates: ModelGroupsConfig['routes'][number]['candidates']) =>
      resolveModelSelectorTriggerRouting({
        modelGroups: {
          config: { ...base, routes: [{ ...route, candidates }] },
          active: selection, onSelect: vi.fn(), onPickMerged: vi.fn(),
          managedMeta: { selection, routeName: 'OpenAI', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
        },
        hasUnifiedSelect: true, providersOverride: false, sshCatalog: false, checkSavedSource: false,
        currentProviderId: 'openai', modelId: 'gpt-6-luna', agentDeviceId: null, t,
      }).shownModelGroupRow;
    expect(withCandidates(route.candidates)?.name).toBe('GPT-6-LUNA');
    const allOff = route.candidates.map((candidate) => ({ ...candidate, off: true as const }));
    expect(withCandidates([])?.name).toBe('OpenAI');
    expect(withCandidates(allOff)?.name).toBe('OpenAI');
    expect(withCandidates([{ ...allOff[0]!, off: false }, allOff[1]!])?.name).toBe('GPT-6-LUNA');
  });

  it('keeps the active row for remote and custom pending routes with empty or off candidates', () => {
    const t = ((key: string) => key) as unknown as import('i18next').TFunction;
    const remoteSelection = { type: 'route' as const, id: 'src:luna', deviceId: 'mac-b' };
    const remote = resolveModelSelectorTriggerRouting({
      modelGroups: {
        config: config(), active: remoteSelection, onSelect: vi.fn(), onPickMerged: vi.fn(),
        managedMeta: { selection: remoteSelection, routeName: 'OpenAI', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
        devices: [{ deviceId: 'mac-b', name: 'Mac B', config: { routes: [{
          id: 'src:luna', name: 'Remote Mode', strategy: 'order' as const,
          candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-luna', off: true as const }],
        }] } }],
      },
      hasUnifiedSelect: true, providersOverride: false, sshCatalog: false, checkSavedSource: false,
      currentProviderId: 'xd', modelId: 'gpt-5.5', agentDeviceId: null, t,
    });
    expect(remote.shownModelGroupRow?.name).toBe('Remote Mode · Mac B');
    const customSelection = { type: 'route' as const, id: 'custom:expert' };
    const custom = resolveModelSelectorTriggerRouting({
      modelGroups: {
        config: { routes: [{ id: 'custom:expert', name: 'Expert Mode', strategy: 'order', candidates: [] }] },
        active: customSelection, onSelect: vi.fn(), onPickMerged: vi.fn(),
        managedMeta: { selection: customSelection, routeName: 'Expert Parent', isSourceRoute: false, autoSwitch: true, pendingSwitch: true },
      },
      hasUnifiedSelect: true, providersOverride: false, sshCatalog: false, checkSavedSource: false,
      currentProviderId: 'xd', modelId: 'gpt-5.5', agentDeviceId: null, t,
    });
    expect(custom.shownModelGroupRow?.name).toBe('Expert Mode');
  });

  it('filters remote device routes to user-defined remote-invocable modes while keeping hours targets and active selection', () => {
    const remoteConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [{ providerId: 'openai' }],
      }],
      routes: [
        {
          id: 'src:gpt', name: 'GPT-6', strategy: 'expiring',
          parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
        },
        {
          id: 'r-ok', name: 'Remote OK', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
        },
        {
          id: 'r-private', name: 'Private Only', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'local-only', model: 'gpt-6' }],
        },
        {
          id: 'r-hop', name: 'Second Hop', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6', agentDeviceId: 'third-pc' }],
        },
        {
          id: 'r-hours', name: 'Night Redirect', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'local-only', model: 'gpt-6' }],
          exceptions: [{ when: { type: 'hours', from: 22, to: 8 }, use: { type: 'route', routeId: 'r-ok' } }],
        },
      ],
    };
    expect(userDefinedModelGroupRoutes(remoteConfig).map((r) => r.id)).toEqual(['r-ok', 'r-private', 'r-hop', 'r-hours']);
    const filtered = filterRemoteDeviceModelGroupsConfig(remoteConfig, {
      remoteInvocableProviderIds: new Set(['openai']),
    });
    expect(filtered.routes.map((r) => r.id)).toEqual(['r-ok', 'r-hours']);

    const choices = resolveModelSelectorDeviceGroups({
      devices: [
        { deviceId: 'mac-b', name: 'Mac B', config: remoteConfig },
        { deviceId: 'mac-c', name: 'Mac C', config: { routes: [remoteConfig.routes[0]!] } },
      ],
      remoteAgentGroups: [
        { deviceId: 'mac-b', providers: [provider('openai', ['gpt-6'])] },
        { deviceId: 'mac-c', providers: [provider('openai', ['gpt-6'])] },
      ],
      active: { type: 'route', id: 'r-private', deviceId: 'mac-b' },
    });
    expect(choices.map((d) => d.deviceId)).toEqual(['mac-b']);
    expect(choices[0]?.config.routes.map((r) => r.id)).toEqual(['r-ok', 'r-private', 'r-hours']);
  });

  it('treats a draft the user picked on a member\'s own cell as that member only, and an unmarked draft as routed', () => {
    const input = {
      hasUnifiedSelect: true, providersOverride: false, sshCatalog: false,
      currentProviderId: 'openai', modelId: 'gpt-6-luna', remoteAgentDeviceId: null,
    };
    const routes = { config: config(), active: null, onSelect: vi.fn(), onAttach: vi.fn() };
    expect(resolveModelSelectorRoutingMode({ ...input, modelGroups: routes }).effectiveActive).toEqual({ type: 'route', id: 'src:luna' });
    const pinned = resolveModelSelectorRoutingMode({ ...input, modelGroups: { ...routes, memberPinned: true } });
    expect(pinned.effectiveActive).toBeNull();
    expect(pinned.activeSourceRouteAtOpen).toBe(false);
  });

  it('evaluates implicit source routes against activePluginEngine and respects memberPinned when pulled out of a merged plugin route', () => {
    const pluginRouteConfig: ModelGroupsConfig = {
      sourceRoutes: [
        ...config().sourceRoutes!,
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          sources: [
            { providerId: 'acp-plugin:antigravity' },
            { providerId: 'acp-plugin:antigravity', agentDeviceId: 'seoul-desktop' },
          ],
        },
      ],
      routes: [
        ...config().routes,
        {
          id: 'src:agy-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-4-neon', agentDeviceId: 'seoul-desktop' },
          ],
        },
      ],
    };
    const baseInput = {
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      remoteAgentDeviceId: null,
      activePluginEngine: {
        providerId: 'acp-plugin:antigravity',
        modelId: 'gemini-4-neon',
        deviceId: 'seoul-desktop',
      },
    };
    const routes = { config: pluginRouteConfig, active: null, onSelect: vi.fn(), onAttach: vi.fn() };
    expect(resolveModelSelectorRoutingMode({ ...baseInput, modelGroups: routes }).effectiveActive)
      .toEqual({ type: 'route', id: 'src:agy-neon' });
    const pinnedMode = resolveModelSelectorRoutingMode({
      ...baseInput,
      modelGroups: { ...routes, memberPinned: true },
    });
    expect(pinnedMode.effectiveActive).toBeNull();
    expect(pinnedMode.activeSourceRouteAtOpen).toBe(false);
    const pinnedTrigger = resolveModelSelectorTriggerRouting({
      modelGroups: { ...routes, memberPinned: true },
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      checkSavedSource: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      agentDeviceId: null,
      activePluginEngine: baseInput.activePluginEngine,
      t: ((key: string) => key) as unknown as Parameters<typeof resolveModelSelectorTriggerRouting>[0]['t'],
    });
    expect(pinnedTrigger.effectiveTriggerModelGroup).toBeNull();
    expect(pinnedTrigger.activeSourceRouteName).toBeNull();
  });

  it('keeps routing mode, catalog host fallback, panel sanitization, trigger projection, and stored identity consistent', () => {
    const cfg = config();
    const controlledSession = resolveModelSelectorRoutingMode({
      modelGroups: { config: cfg, active: null, onSelect: vi.fn(), onPickMerged: vi.fn() },
      hasUnifiedSelect: false,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      remoteAgentDeviceId: null,
      deviceIdProp: 'host-mac',
    });
    expect(controlledSession.mergedSourceRoutesEnabled).toBe(true);
    expect(controlledSession.sourceRouteCatalogHostId).toBe('host-mac');
    expect(controlledSession.keepCurrentMember).toBe(true);

    const degradedDraft = resolveModelSelectorRoutingMode({
      modelGroups: { config: cfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
      hasUnifiedSelect: false,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      remoteAgentDeviceId: null,
    });
    expect(degradedDraft.mergedSourceRoutesEnabled).toBe(false);
    const panelGroups = buildPanelModelGroups({
      modelGroups: { config: cfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
      mergedSourceRoutesEnabled: degradedDraft.mergedSourceRoutesEnabled,
      devices: [],
    });
    expect(panelGroups?.config.routes.map((r) => r.id)).toEqual(['src:luna']);

    const remoteChoiceTrigger = resolveModelSelectorTriggerRouting({
      modelGroups: {
        config: cfg,
        active: { type: 'route', id: 'src:luna', deviceId: 'mac-b' },
        onSelect: vi.fn(),
        onAttach: vi.fn(),
        devices: [{
          deviceId: 'mac-b',
          name: 'Mac B',
          config: { routes: [{ id: 'src:luna', name: 'Remote Mode', strategy: 'order', candidates: [] }] },
        }],
      },
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      checkSavedSource: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      agentDeviceId: null,
      t: ((key: string) => key) as unknown as import('i18next').TFunction,
    });
    expect(remoteChoiceTrigger.activeSourceRouteName).toBeNull();
    expect(remoteChoiceTrigger.shownModelGroupRow?.name).toBe('Remote Mode · Mac B');

    const shareOnlyConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'manual:share-only', name: 'Share Pool', strategy: 'order',
        sources: [{ providerId: 'openai', agentDeviceId: 'share:s1' }],
      }],
      routes: [{
        id: 'src:share-luna', name: 'GPT-6-LUNA', strategy: 'order',
        parent: { id: 'manual:share-only', name: 'Share Pool' },
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: 'share:s1' }],
      }],
    };
    const localMerged = withSourceRouteProviders(PROVIDERS, cfg);
    expect(resolveStoredSourceRouteIdentity(localMerged, 'sroute:auto:openai', 'gpt-6-luna')).toEqual({
      providerId: 'openai',
      modelId: 'gpt-6-luna',
    });
    const shareOnlyMerged = withSourceRouteProviders(
      [],
      shareOnlyConfig,
      new Map([['share:s1', [provider('openai', ['gpt-6-luna'])]]]),
    );
    expect(resolveStoredSourceRouteIdentity(shareOnlyMerged, 'sroute:manual:share-only', 'gpt-6-luna')).toBeNull();
  });

  it('exposes shortName without merged-label suffix and strips account details on auto routes', () => {
    const xai = { ...provider('xai', ['grok-4.7']), name: 'xAI · dashhuang@gmail.com', logoKind: 'xai' } as ProviderView;
    const xai2 = { ...provider('xai-2', ['grok-4.7']), name: 'xAI', logoKind: 'xai' } as ProviderView;
    const cfg: ModelGroupsConfig = {
      sourceRoutes: [
        { id: 'auto:xai', name: 'xAI · dashhuang@gmail.com', strategy: 'expiring', auto: true, sources: [{ providerId: 'xai' }, { providerId: 'xai-2' }] },
        { id: 'manual:team', name: '团队主力', strategy: 'order', sources: [{ providerId: 'xai' }, { providerId: 'xai-2' }] },
      ],
      routes: [
        { id: 'src:auto-grok', name: 'Grok 4.7', strategy: 'expiring', parent: { id: 'auto:xai', name: 'xAI · dashhuang@gmail.com' }, candidates: [
          { agentKind: 'codex', providerId: 'xai', model: 'grok-4.7' },
          { agentKind: 'codex', providerId: 'xai-2', model: 'grok-4.7' },
        ] },
        { id: 'src:manual-grok', name: 'Grok 4.7', strategy: 'order', parent: { id: 'manual:team', name: '团队主力' }, candidates: [
          { agentKind: 'codex', providerId: 'xai', model: 'grok-4.7' },
          { agentKind: 'codex', providerId: 'xai-2', model: 'grok-4.7' },
        ] },
      ],
    };
    const listed = withSourceRouteProviders([xai, xai2], cfg, undefined, (name, count) => `${name} · 路由（${count} 个来源）`);
    expect(listed.shortName('sroute:auto:xai')).toBe('xAI');
    expect(listed.providers.find((item) => item.id === 'sroute:auto:xai')?.name).toBe('xAI · 路由（2 个来源）');
    expect(listed.shortName('sroute:manual:team')).toBe('团队主力');
    expect(listed.providers.find((item) => item.id === 'sroute:manual:team')?.name).toBe('团队主力 · 路由（2 个来源）');
    expect(listed.shortName('xai')).toBeNull();
  });

  it('resolves merged plugin engine model identity, de-virtualizes favorites, and aliases stored member favorites onto the merged route', () => {
    const providerId = 'acp-plugin:agy:agy';
    const localEngine: PluginEngineChoice = {
      key: 'agy:agy',
      providerId,
      ghostId: 'agy',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'only-direct', displayName: 'Only Direct', efforts: ['low', 'high'], defaultEffort: 'high' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'default',
      defaultModelAllowed: false,
    };
    const remoteEngine: PluginEngineChoice = {
      ...localEngine,
      deviceId: 'mac-studio',
      deviceName: 'Mac Studio',
    };
    const offEngine: PluginEngineChoice = {
      ...localEngine,
      deviceId: 'mac-off',
      deviceName: 'Mac Off',
    };
    const cfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId },
          { providerId, agentDeviceId: 'mac-studio' },
          { providerId, agentDeviceId: 'mac-off', off: true },
        ],
      }],
      routes: [{
        id: 'src:agy-neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId, model: 'gemini-4-neon', agentDeviceId: 'mac-studio' },
          { agentKind: 'acp', providerId, model: 'gemini-4-neon' },
        ],
      }],
    };
    const merged = withSourceRoutePluginEngines([remoteEngine, localEngine, offEngine], cfg, null, (name, count) => `${name} · 路由 (${count})`);
    expect(merged.shownAs(null, 'src:agy-neon')).toBe('sroute:auto:antigravity');
    expect(merged.shownModelId('src:agy-neon')).toBe('gemini-4-neon');
    expect(merged.shownModelId('missing')).toBeNull();

    expect(merged.mergedOf(providerId, 'gemini-4-neon', null)).toEqual({ providerId: 'sroute:auto:antigravity', modelId: 'gemini-4-neon' });
    expect(merged.mergedOf(providerId, 'gemini-4-neon', 'mac-studio')).toEqual({ providerId: 'sroute:auto:antigravity', modelId: 'gemini-4-neon' });
    expect(merged.mergedOf(providerId, 'gemini-4-neon', 'mac-off')).toBeNull();
    expect(merged.mergedOf(providerId, 'only-direct', null)).toBeNull();
    const overlap = withSourceRoutePluginEngines([remoteEngine, localEngine, offEngine], {
      ...cfg,
      sourceRoutes: [...cfg.sourceRoutes!, { ...cfg.sourceRoutes![0], id: 'manual:agy', auto: undefined }],
      routes: [...cfg.routes, { ...cfg.routes[0], id: 'src:manual-agy', parent: { id: 'manual:agy', name: 'Antigravity' } }],
    });
    expect(overlap.mergedOf(providerId, 'gemini-4-neon')).toEqual({ providerId: 'sroute:auto:antigravity', modelId: 'gemini-4-neon' });

    expect(resolveStoredPluginEngineIdentity(merged, 'sroute:auto:antigravity', 'gemini-4-neon')).toEqual({
      providerId,
      modelId: 'gemini-4-neon',
    });
    expect(resolveStoredPluginEngineIdentity(merged, providerId, 'gemini-4-neon')).toBeNull();

    const remoteOnlyCfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId, agentDeviceId: 'mac-studio' }],
      }],
      routes: [{
        id: 'src:agy-neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [{ agentKind: 'acp', providerId, model: 'gemini-4-neon', agentDeviceId: 'mac-studio' }],
      }],
    };
    const remoteOnly = withSourceRoutePluginEngines([remoteEngine], remoteOnlyCfg);
    expect(resolveStoredPluginEngineIdentity(remoteOnly, 'sroute:auto:antigravity', 'gemini-4-neon')).toEqual({
      providerId,
      modelId: 'gemini-4-neon',
      deviceId: 'mac-studio',
    });

    const localDown = withSourceRoutePluginEngines(
      [{ ...localEngine, availability: { state: 'unavailable', message: 'offline' } }, remoteEngine],
      cfg,
    );
    const resolved = resolvePluginEngineFavorite(
      { uid: 'fav-1', providerId, modelId: 'gemini-4-neon', agent: 'cc', effort: 'xhigh' },
      localDown.engines,
      { resolveAlias: (pid, mid, dev) => resolveStoredPluginEngineAlias(localDown, true, pid, mid, dev) },
    );
    expect(resolved?.engine.providerId).toBe('sroute:auto:antigravity');
    expect(resolved?.row.id).toBe('gemini-4-neon');
    expect(resolved?.effort).toBe('xhigh');
    expect(resolveStoredPluginEngineAlias(localDown, false, providerId, 'gemini-4-neon', null)).toBeNull();
  });

  it('validates attached plugin engine source routes and never lets dormant built-in routes hijack plugin engine drafts', () => {
    const agyProviderId = 'acp-plugin:agy:agy';
    const mixedCfg: ModelGroupsConfig = {
      sourceRoutes: [
        {
          id: 'auto:anthropic',
          name: 'Anthropic',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: 'share:a' }],
        },
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: agyProviderId }, { providerId: agyProviderId, agentDeviceId: 'share:agy' }],
        },
        {
          id: 'auto:lent',
          name: 'Lent Pool',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: agyProviderId, sameModelsOnly: true }],
        },
      ],
      routes: [
        {
          id: 'src:anthropic-fable',
          name: 'Claude Fable 5.2',
          strategy: 'expiring',
          parent: { id: 'auto:anthropic', name: 'Anthropic' },
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2' },
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2', agentDeviceId: 'share:a' },
          ],
        },
        {
          id: 'src:agy-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon', agentDeviceId: 'share:agy' },
          ],
        },
        {
          id: 'src:lent-neon',
          name: 'Gemini 4 Lent',
          strategy: 'expiring',
          parent: { id: 'auto:lent', name: 'Lent Pool' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-lent' }],
        },
        {
          id: 'src:hidden-agy',
          name: 'Gemini 4 Hidden',
          strategy: 'expiring',
          hidden: true,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' }],
        },
        {
          id: 'src:off-agy',
          name: 'Gemini 4 Off',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon', off: true }],
        },
        {
          id: 'custom:expert',
          name: '专家',
          strategy: 'order',
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' }],
        },
      ],
    };
    const agyNeon = { providerId: agyProviderId, modelId: 'gemini-4-neon' };
    const agySharedNeon = { providerId: agyProviderId, modelId: 'gemini-4-neon', deviceId: 'share:agy' };
    const agyDirect = { providerId: agyProviderId, modelId: 'gemini-4-direct' };
    const poisoned = { type: 'route' as const, id: 'src:anthropic-fable' };
    const agyRoute = { type: 'route' as const, id: 'src:agy-neon' };

    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, agyNeon)).toEqual(agyRoute);
    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, agySharedNeon)).toEqual(agyRoute);
    expect(attachedSourceRouteForPluginEngine(mixedCfg, poisoned, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'custom:expert' }, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'src:lent-neon' }, { providerId: agyProviderId, modelId: 'gemini-4-lent' })).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'src:hidden-agy' }, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'src:off-agy' }, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, agyDirect)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, { ...agyNeon, deviceId: 'other-mac' })).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { ...agyRoute, deviceId: 'other-mac' }, agyNeon)).toBeNull();

    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: poisoned, sourceRoutesImplicit: true, pluginEngine: agyNeon })).toEqual(agyRoute);
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: poisoned, sourceRoutesImplicit: true, pluginEngine: agySharedNeon })).toEqual(agyRoute);
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: poisoned, sourceRoutesImplicit: true, pluginEngine: agyDirect })).toBeNull();
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: agyRoute, sourceRoutesImplicit: false, pluginEngine: agyNeon })).toBeNull();

    expect(isLocalCustomModelGroupSelection(mixedCfg, { type: 'route', id: 'custom:expert' }, false)).toBe(true);
    expect(isLocalCustomModelGroupSelection(mixedCfg, { type: 'route', id: 'custom:expert' }, true)).toBe(false);
    expect(isLocalCustomModelGroupSelection(mixedCfg, { type: 'route', id: 'custom:expert', deviceId: 'other-mac' }, false)).toBe(false);
    expect(isLocalCustomModelGroupSelection(mixedCfg, agyRoute, false)).toBe(false);

    const t = ((key: string) => key) as unknown as import('i18next').TFunction;
    const baseInput = {
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      checkSavedSource: false,
      currentProviderId: 'anthropic',
      activeSourceId: 'anthropic',
      modelId: 'claude-fable-5-2',
      agentDeviceId: null,
      t,
    };

    const implicitMerged = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agyNeon,
      modelGroups: { config: mixedCfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(implicitMerged.effectiveTriggerModelGroup).toEqual(agyRoute);
    expect(implicitMerged.activeSourceRouteName).toBe('Antigravity');

    const implicitSharedMerged = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agySharedNeon,
      modelGroups: { config: mixedCfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(implicitSharedMerged.effectiveTriggerModelGroup).toEqual(agyRoute);
    expect(implicitSharedMerged.activeSourceRouteName).toBe('Antigravity');

    const pinnedPluginMode = resolveModelSelectorRoutingMode({
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'anthropic',
      modelId: 'claude-fable-5-2',
      remoteAgentDeviceId: null,
      activePluginEngine: agyNeon,
      modelGroups: { config: mixedCfg, active: null, memberPinned: true, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(pinnedPluginMode.effectiveActive).toBeNull();
    expect(pinnedPluginMode.activeSourceRouteAtOpen).toBe(false);

    const poisonedDirect = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agyDirect,
      modelGroups: { config: mixedCfg, active: poisoned, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(poisonedDirect.effectiveTriggerModelGroup).toBeNull();
    expect(poisonedDirect.activeSourceRouteName).toBeNull();

    const customSelected = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agyNeon,
      modelGroups: { config: mixedCfg, active: { type: 'route', id: 'custom:expert' }, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(customSelected.shownModelGroupRow?.name).toBe('专家');
    expect(customSelected.activeSourceRouteName).toBeNull();
  });
});

describe('modelGroupsClient refresh/save race', () => {
  it('reloads newly discovered routes without overwriting saved edits after an overlapping refresh', async () => {
    const initial: ModelGroupsConfig = {
      routes: [{ id: 'r1', name: 'Route 1', strategy: 'expiring', candidates: [] }],
    };
    const agyCandidate = {
      agentKind: 'acp' as const,
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
      agentDeviceId: 'share:dash-agy',
    };
    let resolveStaleGet!: (value: ModelGroupsConfig) => void;
    let persisted = initial;
    const discoveredRoute = {
      id: 'auto:antigravity',
      name: 'Antigravity',
      strategy: 'expiring' as const,
      auto: true as const,
      sources: [
        { providerId: agyCandidate.providerId },
        { providerId: agyCandidate.providerId, agentDeviceId: agyCandidate.agentDeviceId },
      ],
    };
    const get = vi.fn(async (): Promise<ModelGroupsConfig> => ({ ...persisted, sourceRoutes: [discoveredRoute] }))
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise<ModelGroupsConfig>((resolve) => { resolveStaleGet = resolve; }));
    const set = vi.fn(async (next: ModelGroupsConfig) => { persisted = next; return next; });
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.assign(globalThis, { window: { electronAPI: { modelGroups: { get, set } } } });
    try {
      await refreshModelGroups();
      const staleRefresh = refreshModelGroups();
      await saveModelGroups((latest) => ({
        ...latest,
        routes: latest.routes.map((route) => (route.id === 'r1' ? { ...route, candidates: [agyCandidate] } : route)),
      }));
      resolveStaleGet(initial);
      await staleRefresh;
      const afterStrategy = await saveModelGroups((latest) => ({
        ...latest,
        routes: latest.routes.map((route) => (route.id === 'r1' ? { ...route, strategy: 'weighted' } : route)),
      }));
      expect(afterStrategy.routes[0]?.strategy).toBe('weighted');
      expect(afterStrategy.routes[0]?.candidates).toEqual([agyCandidate]);
      expect(afterStrategy.sourceRoutes).toEqual([discoveredRoute]);
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.assign(globalThis, { window: prevWindow });
    }
  });

  it('strips member subscriptionPool from synthetic source-route provider views', () => {
    const createdSub = {
      ...provider('openai-sub-a1b2c3d4', ['gpt-6-luna']),
      auth: { method: 'oauth' },
      subscriptionPool: 'openai',
      subscriptionAccountPool: 'openai',
    } as unknown as ProviderView;
    const listed = withSourceRouteProviders([createdSub], {
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: createdSub.id }] }],
      routes: [{
        id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [{ agentKind: 'codex', providerId: createdSub.id, model: 'gpt-6-luna' }],
      }],
    });
    const virtual = listed.providers.find((entry) => entry.id === 'sroute:auto:openai');
    expect(virtual).toBeDefined();
    expect(virtual?.subscriptionPool).toBeUndefined();
    expect(virtual?.subscriptionAccountPool).toBeUndefined();
  });

  it('keeps custom automatic smart provider names intact without scrubbing suffixes', () => {
    const p1 = { ...provider('openai', ['gpt-6-luna']), logoKind: 'openai' } as unknown as ProviderView;
    const listed = withSourceRouteProviders([p1], {
      sourceRoutes: [{
        id: 'auto:openai',
        name: '工作池 · OpenAI (2)',
        strategy: 'expiring',
        auto: true,
        customName: true,
        sources: [{ providerId: 'openai' }],
      }],
      routes: [{
        id: 'src:luna',
        name: 'GPT-6-LUNA',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: '工作池 · OpenAI (2)' },
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' }],
      }],
    });
    expect(listed.shortName('sroute:auto:openai')).toBe('工作池 · OpenAI (2)');
    expect(listed.providers.find((entry) => entry.id === 'sroute:auto:openai')?.name).toBe('工作池 · OpenAI (2)');
  });
});
