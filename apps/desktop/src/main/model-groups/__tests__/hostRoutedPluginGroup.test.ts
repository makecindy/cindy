import type { ProviderView } from '@cindy/model-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildModelGroupRouteNote } from '../../../shared/modelGroupRouteNoteText.js';
import {
  clearSessionRuntimeControlState,
  sessionRuntimeInheritedRouteExclusions,
  startSessionRuntimeFallbackTurn,
} from '../../maker-ipc/sessionRuntimeControl.js';
import { modelGroupSourceStatus } from '../sourceStatus.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';
import { modelGroupCandidateKey, type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import {
  pluginEngineHostRoutedProviderId,
  resolveHostRoutedPluginProviderModel,
  type PluginEngineView,
} from '../../../shared/pluginEngines.js';
import { isPluginEngineModelRouteAvailable } from '../../cindy-brain/ghostModelPicker.js';
import { modelGroupFailureCooldown } from '../../maker-ipc/botCandidateRecovery.js';
import { buildAiModelGroupDiscovery, resolveModelLabel } from '../aiDiscovery.js';
import { autoUsageSourceKey } from '../autoUsageProfile.js';
import { createModelGroupResolver, type ModelGroupQuotaWindow } from '../resolver.js';
import {
  clearRouteScopeFailures,
  clearRouteSourceFailure,
  recordRouteSourceFailure,
  resetRouteSourceCooldownsForTests,
  routeSourceCooldownUntil,
} from '../sourceCooldown.js';

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const DAY_MS = 86_400_000;
const DSH_KEY = '_root__dsh-acp:dsh';
const DSH_PROVIDER_ID = `acp-plugin:${DSH_KEY}`;
const OPENCODE_ID = 'custom:opencode-go';
const COMMAND_ID = 'custom:command-code';
const DSH_OPENCODE = pluginEngineHostRoutedProviderId(DSH_KEY, OPENCODE_ID);
const DSH_COMMAND = pluginEngineHostRoutedProviderId(DSH_KEY, COMMAND_ID);

function makeDshEngine(overrides: Partial<PluginEngineView> = {}): PluginEngineView {
  return {
    key: DSH_KEY,
    ghostId: '_root__dsh-acp',
    harnessId: 'dsh',
    providerId: DSH_PROVIDER_ID,
    name: 'DeepSeek Harness',
    standaloneProvider: true,
    availability: { state: 'available' },
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
    permissionModes: [],
    defaultPermissionMode: 'default',
    hostModelRouting: {
      protocols: ['openai-responses', 'openai-chat', 'anthropic-messages', 'google-generative-ai'],
    },
    ...overrides,
  };
}

function makeOpenCodeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: OPENCODE_ID,
    name: 'OpenCode Go',
    source: 'user',
    agents: ['claude-code', 'pi'],
    connected: true,
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': {
        upstream: 'https://opencode.ai/zen/go',
        wireProtocol: 'anthropic-messages',
      },
      pi: {
        upstream: 'https://opencode.ai/zen/go/v1',
        wireProtocol: 'openai-completions',
      },
    },
    models: {
      'claude-code': [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high'], contextWindow: 128_000 },
      ],
      codex: [],
      pi: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high'], contextWindow: 128_000 },
      ],
    },
    ...overrides,
  } as unknown as ProviderView;
}

function makeCommandCodeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: COMMAND_ID,
    name: 'Command Code',
    source: 'user',
    agents: ['claude-code'],
    connected: true,
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': {
        upstream: 'https://api.commandcode.ai/provider',
        wireProtocol: 'anthropic-messages',
      },
    },
    models: {
      'claude-code': [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: ['low', 'medium', 'high'], contextWindow: 128_000 },
      ],
      codex: [],
      pi: [],
    },
    ...overrides,
  } as unknown as ProviderView;
}

describe('resolveHostRoutedPluginProviderModel', () => {
  it('matches custom providers across openai-completions and anthropic-messages protocols', () => {
    const engine = makeDshEngine();
    const provider = makeOpenCodeProvider();
    const resolved = resolveHostRoutedPluginProviderModel(engine, provider, 'deepseek-v4.1-flash');
    expect(resolved).toMatchObject({
      agent: 'pi',
      agents: ['pi', 'claude-code'],
      wireModelId: 'deepseek-v4.1-flash',
      efforts: ['low', 'medium', 'high'],
    });
    expect(resolved?.model?.name).toBe('DeepSeek V4.1 Flash');
  });

  it('rejects disconnected, suspended, protocol-incompatible, or native OAuth providers', () => {
    const engine = makeDshEngine({ hostModelRouting: { protocols: ['google-generative-ai'] } });
    expect(resolveHostRoutedPluginProviderModel(engine, makeOpenCodeProvider(), 'deepseek-v4.1-flash')).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), makeOpenCodeProvider({ connected: false }), 'deepseek-v4.1-flash')).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), makeOpenCodeProvider({ suspended: true }), 'deepseek-v4.1-flash')).toBeNull();

    const openaiOauth = {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      connected: true,
      auth: { method: 'oauth', native: 'openai' },
      routing: { codex: { upstream: 'https://chatgpt.com' } },
      models: { codex: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['medium'] }], 'claude-code': [], pi: [] },
    } as unknown as ProviderView;
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), openaiOauth, 'gpt-5')).toBeNull();

    const xaiOnlyEngine = makeDshEngine({
      hostModelRouting: { protocols: ['openai-responses', 'anthropic-messages'], providers: ['xai'] },
    });
    expect(resolveHostRoutedPluginProviderModel(xaiOnlyEngine, makeOpenCodeProvider(), 'deepseek-v4.1-flash')).toBeNull();

    const disabledModelProvider = makeOpenCodeProvider({
      routing: {
        'claude-code': { upstream: 'https://opencode.ai/zen/go', wireProtocol: 'anthropic-messages', disabled: true },
        pi: { upstream: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-completions' },
      },
      models: {
        'claude-code': [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: [] }],
        codex: [],
        pi: [],
      },
    } as unknown as Partial<ProviderView>);
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), disabledModelProvider, 'deepseek-v4.1-flash')).toBeNull();
  });

  it('rejects models whose upstream interface is unavailable', () => {
    const unavailable = (providerModels: ProviderView['models']) => makeOpenCodeProvider({ models: providerModels });
    const flash = { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: ['low'], interfaceUnavailable: true };
    expect(resolveHostRoutedPluginProviderModel(
      makeDshEngine(),
      unavailable({ 'claude-code': [flash], codex: [], pi: [flash] } as unknown as ProviderView['models']),
      'deepseek-v4.1-flash',
    )).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(
      makeDshEngine(),
      unavailable({ 'claude-code': [flash], codex: [], pi: [{ ...flash, interfaceUnavailable: false }] } as unknown as ProviderView['models']),
      'deepseek-v4.1-flash',
    )).toMatchObject({ agents: ['pi'] });
    const xaiProvider = {
      id: 'xai',
      name: 'xAI',
      source: 'builtin',
      connected: true,
      auth: { method: 'oauth', native: 'xai' },
      routing: { codex: { upstream: 'https://api.x.ai/v1', wireProtocol: 'openai-responses' } },
      models: { codex: [{ id: 'xai/grok-4', name: 'Grok 4', efforts: [], interfaceUnavailable: true }], 'claude-code': [], pi: [] },
    } as unknown as ProviderView;
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), xaiProvider, 'grok-4')).toBeNull();
  });

  it('matches a model requested by its interface wire id and applies the selectable checks to the catalog model', () => {
    const snapshot = (wireModelId: string) => ({ wireModelId }) as never;
    const model = (patch: Record<string, unknown> = {}) => ({
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      efforts: ['low'],
      selectedInterface: snapshot('flash-wire'),
      availableInterfaces: [snapshot('flash-wire'), snapshot('flash-alt-wire')],
      ...patch,
    });
    const provider = (patch: Record<string, unknown> = {}) => makeOpenCodeProvider({
      models: { 'claude-code': [model(patch)], codex: [], pi: [model(patch)] },
    } as unknown as Partial<ProviderView>);
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), provider(), 'flash-wire')).toMatchObject({
      agents: ['pi', 'claude-code'],
      wireModelId: 'flash-wire',
    });
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), provider(), 'flash-alt-wire')?.wireModelId).toBe('flash-alt-wire');
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), provider({ disabled: true }), 'flash-wire')).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), provider({ interfaceUnavailable: true }), 'flash-wire')).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(makeDshEngine(), provider(), 'unknown-wire')).toBeNull();
  });

  it('validates protocol against the matched interface rather than the currently selected interface', () => {
    const anthropicInterface = {
      wireModelId: 'flash-anthropic',
      api: 'anthropic-messages',
      route: { baseUrl: 'https://opencode.ai/zen/go', wireProtocol: 'anthropic-messages' },
    } as never;
    const openaiInterface = {
      wireModelId: 'flash-openai',
      api: 'openai-completions',
      route: { baseUrl: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-chat' },
    } as never;
    const dualProtocolModel = {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      efforts: ['low'],
      api: 'anthropic-messages',
      piApi: 'anthropic-messages',
      selectedInterface: anthropicInterface,
      availableInterfaces: [anthropicInterface, openaiInterface],
    };
    const provider = makeOpenCodeProvider({
      models: { 'claude-code': [dualProtocolModel], codex: [], pi: [dualProtocolModel] },
    } as unknown as Partial<ProviderView>);
    const anthropicOnly = makeDshEngine({ hostModelRouting: { protocols: ['anthropic-messages'] } });
    const openaiOnly = makeDshEngine({ hostModelRouting: { protocols: ['openai-chat'] } });

    expect(resolveHostRoutedPluginProviderModel(anthropicOnly, provider, 'flash-anthropic')?.wireModelId).toBe('flash-anthropic');
    expect(resolveHostRoutedPluginProviderModel(anthropicOnly, provider, 'flash-openai')).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(openaiOnly, provider, 'flash-openai')?.wireModelId).toBe('flash-openai');
    expect(resolveHostRoutedPluginProviderModel(openaiOnly, provider, 'flash-anthropic')).toBeNull();
  });

  it('matches xAI subscription providers and strips xai prefixes', () => {
    const xaiProvider = {
      id: 'xai',
      name: 'xAI',
      source: 'builtin',
      connected: true,
      auth: { method: 'oauth', native: 'xai' },
      routing: { codex: { upstream: 'https://api.x.ai/v1', wireProtocol: 'openai-responses' } },
      models: {
        codex: [{ id: 'xai/grok-4', name: 'Grok 4', efforts: ['low', 'high'] }],
        'claude-code': [],
        pi: [],
      },
    } as unknown as ProviderView;
    const resolved = resolveHostRoutedPluginProviderModel(makeDshEngine(), xaiProvider, 'grok-4');
    expect(resolved).toMatchObject({
      agent: 'codex',
      agents: ['codex'],
      wireModelId: 'grok-4',
      efforts: ['low', 'high'],
    });
  });

  it('matches bound BYOK organization providers', () => {
    const byokEngine = makeDshEngine({
      hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok'] },
      byokModelRelay: true,
      boundByokModels: { 'byok-corp': ['claude-sonnet-4-6'] },
    });
    const byokProvider = {
      id: 'byok-corp',
      name: 'Corp BYOK',
      source: 'organization',
      access: { kind: 'managed' },
      connected: true,
      routing: { 'claude-code': { upstream: 'https://byok.internal', wireProtocol: 'anthropic-messages' } },
      byokPluginModels: [{ id: 'claude-sonnet-4-6', efforts: ['low', 'high'], byokPluginEngine: { wireProtocol: 'anthropic-messages' } }],
      models: {
        'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'high'] }],
        codex: [],
        pi: [],
      },
    } as unknown as ProviderView;
    const modelId = 'claude-sonnet-4-6';
    const manual = makeDshEngine({ byokModelRelay: true });
    expect(resolveHostRoutedPluginProviderModel(manual, byokProvider, modelId)?.agent).toBe('claude-code');
    expect(resolveHostRoutedPluginProviderModel(manual, byokProvider, 'removed')).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(manual, { ...byokProvider, routing: {} }, modelId)).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(manual, { ...byokProvider, access: undefined }, modelId)).toBeNull();
    expect(resolveHostRoutedPluginProviderModel(byokEngine, {
      ...byokProvider, byokPluginModels: byokProvider.byokPluginModels?.map(model => ({ ...model, disabled: true })),
    }, modelId)).toBeNull();
    const resolved = resolveHostRoutedPluginProviderModel(byokEngine, byokProvider, modelId);
    expect(resolved).toMatchObject({
      agent: 'claude-code',
      agents: ['claude-code'],
      wireModelId: 'claude-sonnet-4-6',
      efforts: ['low', 'high'],
    });
  });
});

describe('createModelGroupResolver with host-routed ACP candidates', () => {
  beforeEach(() => {
    resetRouteSourceCooldownsForTests();
  });

  function makeResolver(options: {
    route: ModelGroupRoute;
    views: ProviderView[];
    engines: PluginEngineView[];
    quotas: Map<string, ModelGroupQuotaWindow[]>;
    localPluginEngineAvailable?: ReturnType<typeof vi.fn>;
    refreshPluginEngineModels?: ReturnType<typeof vi.fn>;
    billingUnavailable?: (providerId: string) => boolean;
    runningSourceCounts?: () => ReadonlyMap<string, number>;
  }) {
    const config: ModelGroupsConfig = { routes: [options.route] };
    return createModelGroupResolver({
      scope: () => 'owner-a',
      now: () => NOW,
      config: () => config,
      views: async () => options.views,
      agents: () => ['claude-code', 'codex', 'pi'],
      pluginEngines: () => options.engines,
      quotaWindows: async () => options.quotas,
      harnessInstalled: async () => true,
      ...(options.localPluginEngineAvailable ? { localPluginEngineAvailable: options.localPluginEngineAvailable } : {}),
      ...(options.refreshPluginEngineModels ? { refreshPluginEngineModels: options.refreshPluginEngineModels } : {}),
      ...(options.billingUnavailable ? { billingUnavailable: options.billingUnavailable } : {}),
      ...(options.runningSourceCounts ? { runningSourceCounts: options.runningSourceCounts } : {}),
    });
  }

  const model = 'deepseek-v4.1-flash';
  const native = { agentKind: 'cc', providerId: OPENCODE_ID, model } as const;
  const hosted = { agentKind: 'acp', providerId: DSH_OPENCODE, model } as const;
  const backup = { ...hosted, providerId: DSH_COMMAND };

  function boundRoute(candidates: ModelGroupCandidate[], host = makeOpenCodeProvider(), autoSwitch = true) {
    const route: ModelGroupRoute = {
      id: 'host-fallback', name: 'Local', strategy: 'order', candidates, ...(autoSwitch ? {} : { autoSwitch: false as const }),
    };
    const views = [host, makeCommandCodeProvider()];
    const engines = [makeDshEngine()];
    const resolver = makeResolver({ route, views, engines, quotas: new Map() });
    const current = { ...candidates[0], source: 'desktop' };
    const binding = { selection: { type: 'route' as const, id: route.id }, pickedKey: modelGroupCandidateKey(current), at: NOW };
    return {
      current,
      deps: {
        readBinding: () => binding,
        readSession: async () => current,
        config: () => ({ routes: [route] }),
        isShared: () => false,
        hasGoal: async () => false,
        now: () => NOW,
        candidateFacts: resolver.candidateFacts,
        pickWithRouteState: resolver.pickWithRouteState,
        sourceStatus: (source: Parameters<typeof modelGroupSourceStatus>[0]) => modelGroupSourceStatus(source, views, engines, {}),
      },
    };
  }

  it('leaves a suspended host before sending even with automatic switching off', async () => {
    const { current, deps } = boundRoute([hosted, backup], makeOpenCodeProvider({ suspended: true }), false);
    await expect(evaluateModelGroupBeforeSend(deps, 'bound', current, { hardDisabledOnly: true }))
      .resolves.toMatchObject({ action: 'switch', cause: 'source-disabled', target: backup });
  });

  it('requires a confirmed local stop and distinguishes engine, host and model controls', () => {
    const host = makeOpenCodeProvider();
    const engine = makeDshEngine();
    const deleted = new Map([[OPENCODE_ID, { name: host.name, agents: host.agents }]]);
    expect(modelGroupSourceStatus(hosted, [], [engine], {})).toEqual({ kind: 'unknown' });
    expect(modelGroupSourceStatus(hosted, [host], [engine], {}, deleted)).toEqual({ kind: 'normal' });
    expect(modelGroupSourceStatus(hosted, [], [], {}, deleted)).toMatchObject({ reason: 'removed' });
    expect(modelGroupSourceStatus(hosted, [{ ...host, removed: true }], [], {})).toMatchObject({ reason: 'removed' });
    expect(modelGroupSourceStatus(hosted, [host], [{ ...engine, suspended: true }], {}))
      .toMatchObject({ reason: 'suspended', sourceName: engine.name });
    expect(modelGroupSourceStatus(hosted, [host], [engine], { disabledProviders: { [host.id]: true } }))
      .toMatchObject({ reason: 'suspended', sourceName: host.name });
    expect(modelGroupSourceStatus(hosted, [host], [engine], { disabledModels: { [host.id + ':' + model]: true } }))
      .toMatchObject({ reason: 'model-disabled' });
    expect(modelGroupSourceStatus({ ...hosted, agentDeviceId: 'peer' }, [], [], {}, deleted)).toEqual({ kind: 'unknown' });
  });

  it('recognizes disabled subscription aliases and bound enterprise models', () => {
    const disabled = { contextWindow: 128_000, disabled: true, efforts: [], defaultEffort: null };
    const provider = makeOpenCodeProvider({
      id: 'xai', agents: ['codex'], auth: { method: 'oauth', native: 'xai' },
      models: { codex: [{ ...disabled, id: 'xai/grok-4', name: 'Grok 4' }], pi: [], 'claude-code': [] },
    });
    const grok = { ...hosted, providerId: pluginEngineHostRoutedProviderId(DSH_KEY, provider.id), model: 'grok-4' };
    expect(modelGroupSourceStatus(grok, [provider], [makeDshEngine()], {}))
      .toMatchObject({ reason: 'model-disabled', modelName: 'Grok 4' });
    const org = makeOpenCodeProvider({
      id: 'byok-org', source: 'organization', byokPluginModels: [{ ...disabled, id: model, name: model }],
    });
    const engine = makeDshEngine({ byokModelRelay: true, boundByokModels: { [org.id]: [model] } });
    const bound = { ...hosted, providerId: pluginEngineHostRoutedProviderId(DSH_KEY, org.id) };
    expect(modelGroupSourceStatus(bound, [org], [engine], {})).toMatchObject({ reason: 'model-disabled' });
  });

  it('keeps a native host eligible after a plugin failure', async () => {
    const { deps } = boundRoute([hosted, native, backup]);
    await expect(computeModelGroupSwitchOffer(deps, 'bound')).resolves.toMatchObject(native);
  });

  it('respects account, device and group scope when filtering dependent routes', async () => {
    const first = { ...native, accountId: 'one' };
    const other = { ...hosted, accountId: 'two' };
    const { deps } = boundRoute([first, other, backup]);
    await expect(computeModelGroupSwitchOffer(deps, 'bound')).resolves.toMatchObject(other);
    await expect(computeModelGroupSwitchOffer(deps, 'bound', undefined, { providerGroupExhausted: true }))
      .resolves.toMatchObject(backup);
    const remote = boundRoute([{ ...native, agentDeviceId: 'peer' }, hosted, backup]);
    await expect(computeModelGroupSwitchOffer(remote.deps, 'bound')).resolves.toMatchObject(hosted);
  });

  it('discards tentative exclusions when recovery defers to another fallback', async () => {
    const { deps } = boundRoute([native, hosted]);
    const recordUnavailable = vi.fn();
    const inheritedRouteExclusions = new Set<string>();
    await expect(computeModelGroupSwitchOffer(deps, 'bound', {
      current: native, visited: new Set(), accountUnavailable: true, inheritedRouteExclusions,
      discardUnavailableOnNull: true, recordUnavailable,
    })).resolves.toBeNull();
    expect(recordUnavailable).not.toHaveBeenCalled();
    expect(inheritedRouteExclusions.size).toBe(0);
  });

  it('keeps inherited exclusions local to one turn and out of model-wide refusals', async () => {
    const session = 'host-inheritance';
    const alternate = { ...hosted, model: 'other' };
    const healthy = { ...backup, model: alternate.model };
    const { deps } = boundRoute([native, alternate, backup, healthy]);
    const facts = { ...deps, candidateFacts: async (route: ModelGroupRoute) => route.candidates.map(candidate => ({
      available: !candidate.off, modelName: candidate.model, sourceName: candidate.providerId, windows: null,
    })) };
    const visited = new Set<string>();
    const recordUnavailable = (candidate: ModelGroupCandidate) => { visited.add(modelGroupCandidateKey(candidate)); };
    try {
      const inheritedRouteExclusions = sessionRuntimeInheritedRouteExclusions(session);
      const recovery = { visited, inheritedRouteExclusions, recordUnavailable };
      await expect(computeModelGroupSwitchOffer(facts, session, {
        ...recovery, current: native, accountUnavailable: true,
      })).resolves.toMatchObject(backup);
      expect(visited).toEqual(new Set([modelGroupCandidateKey(native)]));
      expect(inheritedRouteExclusions).toEqual(new Set([modelGroupCandidateKey(alternate)]));
      await expect(computeModelGroupSwitchOffer(facts, session, {
        ...recovery, current: backup, accountUnavailable: false, excludeCurrentModel: true,
      })).resolves.toMatchObject(healthy);
      startSessionRuntimeFallbackTurn(session);
      expect(sessionRuntimeInheritedRouteExclusions(session).size).toBe(0);
    } finally {
      clearSessionRuntimeControlState(session);
    }
  });

  it('offers a different host for a manual switch after a native failure', async () => {
    const { deps } = boundRoute([native, hosted, backup]);
    await expect(computeModelGroupSwitchOffer(deps, 'bound')).resolves.toMatchObject(backup);
  });

  it('skips the failed host in automatic recovery without cooling the untried plugin', async () => {
    const { deps } = boundRoute([native, hosted, backup]);
    const recordUnavailable = vi.fn();
    const offer = await computeModelGroupSwitchOffer(deps, 'bound', {
      current: native, visited: new Set(), accountUnavailable: false, connectionUnreachable: true,
      discardUnavailableOnNull: true, recordUnavailable,
    });
    expect(offer).toMatchObject(backup);
    expect(recordUnavailable.mock.calls).toEqual([[native]]);
  });

  it('inherits host provider quota windows for host-routed ACP candidates and skips plugin-own probes', async () => {
    const route: ModelGroupRoute = {
      id: 'ds-route',
      name: 'DeepSeek V4.1',
      strategy: 'expiring',
      candidates: [
        { agentKind: 'cc', providerId: COMMAND_ID, model: 'deepseek-v4.1-flash' },
        { agentKind: 'cc', providerId: OPENCODE_ID, model: 'deepseek-v4.1-flash' },
        { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' },
        { agentKind: 'acp', providerId: DSH_COMMAND, model: 'deepseek-v4.1-flash' },
      ],
    };
    const localPluginEngineAvailable = vi.fn().mockResolvedValue(false);
    const refreshPluginEngineModels = vi.fn().mockResolvedValue(undefined);
    const quotas = new Map<string, ModelGroupQuotaWindow[]>([
      [COMMAND_ID, [{ usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS, plan: 'command-code', agent: 'claude-code' }]],
      [OPENCODE_ID, [
        { usedPercent: 29, resetAtMs: NOW + 5 * DAY_MS, windowMs: 7 * DAY_MS, plan: 'opencode-go', agent: 'claude-code' },
        { usedPercent: 29, resetAtMs: NOW + 5 * DAY_MS, windowMs: 7 * DAY_MS, plan: 'opencode-go', agent: 'pi' },
      ]],
    ]);
    const resolver = makeResolver({
      route,
      views: [makeCommandCodeProvider(), makeOpenCodeProvider()],
      engines: [makeDshEngine()],
      quotas,
      localPluginEngineAvailable,
      refreshPluginEngineModels,
    });

    const result = await resolver.resolve({ selection: { type: 'route', id: 'ds-route' }, dryRun: true });
    expect(result.outcome).toBe('routed');
    if (result.outcome !== 'routed') return;
    expect(result.route.providerId).toBe(COMMAND_ID);
    expect(localPluginEngineAvailable).not.toHaveBeenCalled();
    expect(refreshPluginEngineModels).not.toHaveBeenCalled();

    const dshOpenCodeTrace = result.trace.find((entry) => entry.providerId === DSH_OPENCODE);
    const dshCommandTrace = result.trace.find((entry) => entry.providerId === DSH_COMMAND);
    expect(dshOpenCodeTrace).toMatchObject({
      state: 'standby',
      modelName: 'DeepSeek V4.1 Flash',
      sourceName: 'OpenCode Go',
      quota: { usedPercent: 29, resetAtMs: NOW + 5 * DAY_MS, windowMs: 7 * DAY_MS },
    });
    expect(dshCommandTrace).toMatchObject({
      state: 'standby',
      modelName: 'DeepSeek V4.1 Flash',
      sourceName: 'Command Code',
      quota: { usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS },
    });
  });

  it('picks host-routed ACP candidate with sooner expiring host quota and formats route note with harness name', async () => {
    const route: ModelGroupRoute = {
      id: 'dsh-only',
      name: 'DeepSeek Harness Group',
      strategy: 'expiring',
      candidates: [
        { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' },
        { agentKind: 'acp', providerId: DSH_COMMAND, model: 'deepseek-v4.1-flash' },
      ],
    };
    const quotas = new Map<string, ModelGroupQuotaWindow[]>([
      [OPENCODE_ID, [{ usedPercent: 29, resetAtMs: NOW + 5 * DAY_MS, windowMs: 7 * DAY_MS, plan: 'opencode-go', agent: 'pi' }]],
      [COMMAND_ID, [{ usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS, plan: 'command-code', agent: 'claude-code' }]],
    ]);
    const resolver = makeResolver({
      route,
      views: [makeOpenCodeProvider(), makeCommandCodeProvider()],
      engines: [makeDshEngine()],
      quotas,
    });

    const result = await resolver.resolve({ selection: { type: 'route', id: 'dsh-only' }, dryRun: true });
    expect(result.outcome).toBe('routed');
    if (result.outcome !== 'routed') return;
    expect(result.route).toMatchObject({
      agentKind: 'acp',
      providerId: DSH_COMMAND,
      model: 'deepseek-v4.1-flash',
    });
    expect(result.quota).toEqual({ usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS });

    const note = buildModelGroupRouteNote(
      result,
      'fallback',
      (key) => key,
      'en-US',
      (id) => id,
      () => 'DeepSeek Harness',
    );
    expect(note?.modelName).toBe('DeepSeek V4.1 Flash · Command Code · DeepSeek Harness');
  });

  it('marks host-routed ACP unavailable when engine is suspended, host is disconnected, billed-held, or remote', async () => {
    const route: ModelGroupRoute = {
      id: 'guard-route',
      name: 'Guards',
      strategy: 'order',
      candidates: [
        { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' },
        { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash', agentDeviceId: 'peer-1' },
      ],
    };

    const suspended = await makeResolver({
      route,
      views: [makeOpenCodeProvider()],
      engines: [makeDshEngine({ suspended: true })],
      quotas: new Map(),
    }).resolve({ selection: { type: 'route', id: 'guard-route' }, dryRun: true });
    expect(suspended.outcome).toBe('unavailable');

    const disconnected = await makeResolver({
      route,
      views: [makeOpenCodeProvider({ connected: false })],
      engines: [makeDshEngine()],
      quotas: new Map(),
    }).resolve({ selection: { type: 'route', id: 'guard-route' }, dryRun: true });
    expect(disconnected.outcome).toBe('unavailable');

    const held = await makeResolver({
      route,
      views: [makeOpenCodeProvider()],
      engines: [makeDshEngine()],
      quotas: new Map(),
      billingUnavailable: (id) => id === OPENCODE_ID,
    }).resolve({ selection: { type: 'route', id: 'guard-route' }, dryRun: true, context: { scheduled: true } });
    expect(held.outcome).toBe('unavailable');

    const remoteOnly = await makeResolver({
      route,
      views: [makeOpenCodeProvider({ remoteInvocationEnabled: true })],
      engines: [makeDshEngine()],
      quotas: new Map(),
    }).resolve({ selection: { type: 'route', id: 'guard-route' }, dryRun: true, remoteInvocableOnly: true });
    expect(remoteOnly.outcome).toBe('unavailable');
  });

  it('keeps native routing on the same provider after a plugin proxy connection failure', async () => {
    const model = 'deepseek-v4.1-flash';
    const route: ModelGroupRoute = {
      id: 'native', name: 'Native', strategy: 'order',
      candidates: [{ agentKind: 'pi', providerId: OPENCODE_ID, model }, { agentKind: 'cc', providerId: COMMAND_ID, model }],
    };
    const resolver = makeResolver({
      route, views: [makeOpenCodeProvider(), makeCommandCodeProvider()], engines: [makeDshEngine()], quotas: new Map(),
    });
    const pick = () => resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });
    expect(await pick()).toMatchObject({ outcome: 'routed', route: { providerId: OPENCODE_ID } });
    const failure = modelGroupFailureCooldown({ reason: 'LAZY_CREATE_FAILED', message: 'connect ECONNREFUSED 127.0.0.1:55555' });
    expect(failure).toEqual({ kind: 'connection', providerWide: true });
    const plugin = { agentKind: 'acp' as const, providerId: DSH_OPENCODE, model };
    const until = recordRouteSourceFailure('owner-a', plugin, failure!.kind, { now: NOW, providerWide: failure!.providerWide });
    expect(routeSourceCooldownUntil('owner-a', plugin, NOW)).toBe(NOW + 120_000);
    expect(await pick()).toMatchObject({ outcome: 'routed', route: { providerId: OPENCODE_ID } });
    expect(routeSourceCooldownUntil('owner-a', plugin, until)).toBeNull();
  });

  it('isolates plugin account failures and recovery while respecting host account holds', () => {
    const plugin = { agentKind: 'acp' as const, providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash', accountId: 'one' };
    const host = { ...plugin, agentKind: 'cc' as const, providerId: OPENCODE_ID };
    const sibling = { ...plugin, providerId: pluginEngineHostRoutedProviderId('other:engine', OPENCODE_ID) };
    const until = recordRouteSourceFailure('owner-a', plugin, 'billing', { now: NOW });
    expect(routeSourceCooldownUntil('owner-a', plugin, NOW)).toBe(until);
    expect(routeSourceCooldownUntil('owner-a', host, NOW)).toBeNull();
    expect(routeSourceCooldownUntil('owner-a', sibling, NOW)).toBeNull();
    clearRouteSourceFailure('owner-a', host);
    expect(routeSourceCooldownUntil('owner-a', plugin, NOW)).toBe(until);
    clearRouteScopeFailures('owner-a', { providerId: DSH_OPENCODE });
    expect(routeSourceCooldownUntil('owner-a', plugin, NOW)).toBeNull();
    const hold = recordRouteSourceFailure('owner-a', host, 'billing', { now: NOW });
    clearRouteSourceFailure('owner-a', plugin);
    expect(routeSourceCooldownUntil('owner-a', host, NOW)).toBe(hold);
    expect(routeSourceCooldownUntil('owner-a', plugin, NOW)).toBe(hold);
    expect(routeSourceCooldownUntil('owner-a', { ...plugin, accountId: 'two' }, NOW)).toBeNull();
    expect(routeSourceCooldownUntil('owner-a', { ...plugin, agentDeviceId: 'peer' }, NOW)).toBeNull();
  });

  it('inherits host cooldowns without allowing plugin resets to clear them and shares concurrency keys', () => {
    recordRouteSourceFailure('owner-a', { providerId: OPENCODE_ID }, 'connection', { now: NOW, providerWide: true });
    const dshCandidate = { agentKind: 'acp' as const, providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' };
    expect(routeSourceCooldownUntil('owner-a', dshCandidate, NOW)).toBeGreaterThan(NOW);

    clearRouteScopeFailures('owner-a', { providerId: OPENCODE_ID, agentDeviceId: null });
    expect(routeSourceCooldownUntil('owner-a', dshCandidate, NOW)).toBeNull();

    recordRouteSourceFailure('owner-a', { providerId: OPENCODE_ID }, 'connection', { now: NOW, providerWide: true });
    clearRouteScopeFailures('owner-a', { providerId: DSH_OPENCODE, agentDeviceId: null });
    expect(routeSourceCooldownUntil('owner-a', dshCandidate, NOW)).toBe(NOW + 120_000);
    recordRouteSourceFailure('owner-a', dshCandidate, 'billing', { now: NOW });
    expect(routeSourceCooldownUntil('owner-a', dshCandidate, NOW)).toBe(NOW + 300_000);
    clearRouteScopeFailures('owner-a', { providerMatches: (id) => id === OPENCODE_ID });
    expect(routeSourceCooldownUntil('owner-a', dshCandidate, NOW)).toBeNull();

    expect(autoUsageSourceKey(null, DSH_OPENCODE)).toBe(autoUsageSourceKey(null, OPENCODE_ID));
  });

  it('validates host-routed ACP in ghostModelPicker and aiDiscovery while preserving standalone ACP', () => {
    const engines = [makeDshEngine()];
    const views = [makeOpenCodeProvider()];
    const route = { agentKind: 'acp' as const, providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash', effort: '', fastMode: false as const };
    expect(isPluginEngineModelRouteAvailable(route, engines)).toBe(false);
    expect(isPluginEngineModelRouteAvailable({ ...route, agentDeviceId: 'peer' }, engines, views)).toBe(false);
    expect(isPluginEngineModelRouteAvailable({ ...route, effort: 'xhigh' }, engines, views)).toBe(false);
    expect(isPluginEngineModelRouteAvailable({ ...route, providerId: DSH_PROVIDER_ID, model: 'deepseek-v4' }, engines)).toBe(true);
    expect(isPluginEngineModelRouteAvailable(
      { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash', effort: 'high', fastMode: false },
      engines,
      views,
    )).toBe(true);
    expect(isPluginEngineModelRouteAvailable(
      { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'missing-model', effort: '', fastMode: false },
      engines,
      views,
    )).toBe(false);
    expect(isPluginEngineModelRouteAvailable(
      { agentKind: 'acp', providerId: DSH_PROVIDER_ID, model: 'deepseek-v4', effort: '', fastMode: false },
      engines,
      views,
    )).toBe(true);

    const config: ModelGroupsConfig = {
      routes: [{
        id: 'r1',
        name: 'Route 1',
        strategy: 'order',
        candidates: [{ agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' }],
      }],
    };
    expect(resolveModelLabel(config.routes[0].candidates[0], config, { providers: views, pluginEngines: engines }))
      .toBe('DeepSeek V4.1 Flash');
    const discovered = buildAiModelGroupDiscovery(config, { providers: views, pluginEngines: engines });
    expect(discovered.customRoutes[0]?.available).toBe(true);
  });
});
