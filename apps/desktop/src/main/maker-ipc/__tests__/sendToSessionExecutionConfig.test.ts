import type { AgentKind } from '@cindy/maker-core';
import { providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import { BUNDLED_CATALOG, buildRegistry, type ModelDisableOverrides, type ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';

import type { PluginEngineView } from '../../../shared/pluginEngines';
import type { OrcaWorkerProviderRoutingContext } from '../orcaWorkerCreationService';
import {
  resolveSendToSessionCreateRoute,
  resolveSendToSessionExecutionConfig,
  resolveSendToSessionPluginEngineConfig,
  type SendToSessionRoutingSnapshot,
} from '../sendToSessionExecutionConfig';

const available = (agent: AgentKind) => (
  agent === 'codex'
    ? [
        {
          id: 'gpt-5.6-sol',
          efforts: ['high', 'xhigh', 'max', 'ultra'],
          defaultEffort: 'xhigh',
          supportsFastMode: true,
        },
      ]
    : agent === 'pi'
      ? [
          {
            id: 'pi-model',
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
            supportsFastMode: true,
          },
        ]
      : [
        {
          id: 'claude-fable-5',
          efforts: ['high'],
          defaultEffort: 'high',
          supportsFastMode: false,
        },
        {
          id: 'claude-opus-fast',
          efforts: ['high'],
          defaultEffort: 'high',
          supportsFastMode: true,
        },
      ]
);

const fableSource = () => ({
  agentKind: 'claude-code' as const,
  model: 'claude-fable-5',
  effort: 'high' as const,
  fastMode: false,
  providerId: 'anthropic',
});

const providerRouting = (
  defaults: Partial<Record<AgentKind, string>> = {},
): OrcaWorkerProviderRoutingContext => ({
  availability: {
    'claude-code': [{
      id: 'anthropic',
      name: 'Anthropic',
      models: ['claude-fable-5', 'claude-opus-fast'],
      fastModels: ['claude-opus-fast'],
      effortMetaByModel: {
        'claude-fable-5': { efforts: ['high'], defaultEffort: 'high' },
        'claude-opus-fast': { efforts: ['high'], defaultEffort: 'high' },
      },
    }],
    codex: [{
      id: 'openai',
      name: 'OpenAI',
      models: ['gpt-5.6-sol'],
      fastModels: ['gpt-5.6-sol'],
      effortMetaByModel: {
        'gpt-5.6-sol': {
          efforts: ['high', 'xhigh', 'max', 'ultra'],
          defaultEffort: 'xhigh',
        },
      },
    }],
    pi: [{
      id: 'xd',
      name: 'Cindy AI',
      models: ['pi-model'],
      fastModels: ['pi-model'],
      effortMetaByModel: {
        'pi-model': { efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
      },
    }],
  },
  resolveDefaultProviderIdForModel: (agent: AgentKind) => defaults[agent] ?? (
    agent === 'claude-code' ? 'anthropic' : agent === 'codex' ? 'openai' : 'xd'
  ),
});

const sourceFor = (agent: AgentKind) => {
  if (agent === 'claude-code') return fableSource();
  if (agent === 'codex') {
    return {
      agentKind: 'codex' as const,
      model: 'gpt-5.6-sol',
      effort: 'xhigh' as const,
      fastMode: true,
      providerId: 'openai',
    };
  }
  return {
    agentKind: 'pi' as const,
    model: 'pi-model',
    effort: 'high' as const,
    fastMode: true,
    providerId: 'xd',
  };
};

const targetFor = (agent: AgentKind) => {
  if (agent === 'claude-code') {
    return {
      agentKind: 'claude-code' as const,
      model: 'claude-opus-fast',
      effort: 'high' as const,
      fastMode: true,
    };
  }
  if (agent === 'codex') {
    return {
      agentKind: 'codex' as const,
      model: 'gpt-5.6-sol',
      effort: 'max' as const,
      fastMode: true,
    };
  }
  return {
    agentKind: 'pi' as const,
    model: 'pi-model',
    effort: 'max' as const,
    fastMode: true,
  };
};

describe('resolveSendToSessionExecutionConfig', () => {
  it.each([
    ['claude-code', 'codex'],
    ['claude-code', 'pi'],
    ['codex', 'claude-code'],
    ['codex', 'pi'],
    ['pi', 'claude-code'],
    ['pi', 'codex'],
  ] satisfies ReadonlyArray<readonly [AgentKind, AgentKind]>) (
    'resolves %s → %s through the same target execution gateway',
    (sourceAgent, targetAgent) => {
      const target = targetFor(targetAgent);
      expect(resolveSendToSessionExecutionConfig({
        source: sourceFor(sourceAgent),
        overrides: target,
        availableModels: available(targetAgent),
        providerRouting: providerRouting(),
        hasCindyAiApiKey: true,
      })).toEqual({
        ok: true,
        config: {
          ...target,
          providerId: null,
        },
      });
    },
  );

  it('resolves Claude/Fable → Codex/gpt with explicit effort and clears the old provider', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: {
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
        effort: 'xhigh',
      },
      availableModels: available('codex'),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toEqual({
      ok: true,
      config: {
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
        effort: 'xhigh',
        fastMode: false,
        providerId: null,
      },
    });
  });

  it('resolves Claude/Fable → Pi with provider-aware effort and Fast', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: {
        agentKind: 'pi',
        model: 'pi-model',
        effort: 'max',
        fastMode: true,
      },
      availableModels: available('pi'),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toEqual({
      ok: true,
      config: {
        agentKind: 'pi',
        model: 'pi-model',
        effort: 'max',
        fastMode: true,
        providerId: null,
      },
    });
  });

  it('pins the default Pi BYOM route when another provider exposes the same model', () => {
    const routing = providerRouting({ pi: 'local-pi' });
    routing.availability.pi.push({
      id: 'local-pi',
      name: 'Local Pi',
      models: ['pi-model'],
      fastModels: ['pi-model'],
      effortMetaByModel: {
        'pi-model': { efforts: ['high', 'max'], defaultEffort: 'max' },
      },
      requiresExplicitRoute: true,
    });

    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: {
        agentKind: 'pi',
        model: 'pi-model',
        effort: 'max',
        fastMode: true,
      },
      availableModels: available('pi'),
      providerRouting: routing,
      hasCindyAiApiKey: true,
    })).toEqual({
      ok: true,
      config: {
        agentKind: 'pi',
        model: 'pi-model',
        effort: 'max',
        fastMode: true,
        providerId: 'local-pi',
      },
    });
  });

  it('fails closed when only Agent changes and the inherited model is unavailable', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: { agentKind: 'codex' },
      availableModels: available('codex'),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: expect.stringContaining('claude-fable-5'),
    });
  });

  it('rejects unsupported explicit effort and Fast values', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: { effort: 'xhigh' },
      availableModels: available('claude-code'),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: { fastMode: true },
      availableModels: available('claude-code'),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });

  it('keeps an explicit effort for a custom model whose capabilities were never declared (#5535)', () => {
    const undeclared = { id: 'custom/step-5-preview', efforts: [], defaultEffort: null, effortsUnknown: true };
    const routing: OrcaWorkerProviderRoutingContext = {
      availability: {
        codex: [], pi: [],
        'claude-code': [{
          id: 'custom-anthropic',
          name: 'Custom Anthropic Messages',
          models: [undeclared.id],
          effortMetaByModel: { [undeclared.id]: { efforts: [], defaultEffort: null, effortsUnknown: true } },
          requiresExplicitRoute: true,
        }],
      },
      resolveDefaultProviderIdForModel: (agent, model) =>
        agent === 'claude-code' && model === undeclared.id ? 'custom-anthropic' : null,
    };
    expect(resolveSendToSessionExecutionConfig({
      source: { agentKind: 'claude-code', model: undeclared.id, fastMode: false, providerId: 'custom-anthropic' },
      overrides: { effort: 'medium' },
      availableModels: [undeclared],
      providerRouting: routing,
      hasCindyAiApiKey: false,
    })).toEqual({
      ok: true,
      config: {
        agentKind: 'claude-code',
        model: undeclared.id,
        effort: 'medium',
        fastMode: false,
        providerId: 'custom-anthropic',
      },
    });

    const declaredNone = { id: 'custom/no-reasoning', efforts: [], defaultEffort: null };
    expect(resolveSendToSessionExecutionConfig({
      source: { agentKind: 'claude-code', model: declaredNone.id, fastMode: false, providerId: 'custom-anthropic' },
      overrides: { effort: 'medium' },
      availableModels: [declaredNone],
      providerRouting: {
        ...routing,
        availability: {
          ...routing.availability,
          'claude-code': [{
            ...routing.availability['claude-code'][0]!,
            models: [declaredNone.id],
            effortMetaByModel: { [declaredNone.id]: { efforts: [], defaultEffort: null } },
          }],
        },
        resolveDefaultProviderIdForModel: () => 'custom-anthropic',
      },
      hasCindyAiApiKey: false,
    })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', message: expect.stringContaining('valid: none') });
  });

  it('keeps the legacy inherited route when no Agent/model change is requested', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: { effort: 'high' },
      availableModels: available('claude-code'),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toMatchObject({
      ok: true,
      config: { providerId: 'anthropic', agentKind: 'claude-code' },
    });
  });

  it('returns the existing budget-model API-mode error before creation', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: { agentKind: 'codex', model: 'codex/gpt-5.6-sol' },
      availableModels: [{
        id: 'codex/gpt-5.6-sol',
        efforts: ['xhigh'],
        defaultEffort: 'xhigh',
      }],
      providerRouting: {
        availability: {
          'claude-code': [],
          codex: [{
            id: 'xd',
            name: 'Cindy AI',
            models: ['codex/gpt-5.6-sol'],
            fastModels: [],
            effortMetaByModel: {
              'codex/gpt-5.6-sol': { efforts: ['xhigh'], defaultEffort: 'xhigh' },
            },
          }],
          pi: [],
        },
        resolveDefaultProviderIdForModel: () => 'xd',
      },
      hasCindyAiApiKey: false,
    })).toMatchObject({
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
    });
  });

  it('uses the routed provider copy as the authority for effort and Fast capabilities', () => {
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: {
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
        effort: 'xhigh',
        fastMode: true,
      },
      availableModels: [{
        id: 'gpt-5.6-sol',
        efforts: ['high'],
        defaultEffort: 'high',
        supportsFastMode: false,
      }],
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })).toMatchObject({
      ok: true,
      config: { effort: 'xhigh', fastMode: true },
    });
  });

  it.each([true, false])('uses the selected account Ultrafast entitlement (%s)', (entitled) => {
    const model = 'gpt-5.6-sol';
    const routing = providerRouting();
    const primary = routing.availability.codex[0];
    routing.availability.codex = [
      { ...primary, ultrafastModels: entitled ? [] : [model] },
      { ...primary, id: 'selected-account', ultrafastModels: entitled ? [model] : [] },
    ];
    routing.resolveDefaultProviderIdForModel = () => 'selected-account';
    for (const routeChanged of [false, true]) {
      const source = routeChanged
        ? { ...fableSource(), fastMode: 'ultrafast' as const }
        : { ...sourceFor('codex'), providerId: 'selected-account', fastMode: 'ultrafast' as const };
      const base = {
        source, availableModels: [{ ...available('codex')[0], supportsUltrafastMode: !entitled }],
        providerRouting: routing, hasCindyAiApiKey: true,
      };
      const routeOverrides = routeChanged ? { agentKind: 'codex' as const, model } : {};
      expect(resolveSendToSessionExecutionConfig({
        ...base, overrides: { ...routeOverrides, fastMode: 'ultrafast' },
      })).toMatchObject(entitled
        ? { ok: true, config: { fastMode: 'ultrafast' } }
        : { ok: false, errorCode: 'INVALID_ARGS' });
      expect(resolveSendToSessionExecutionConfig({
        ...base, overrides: routeOverrides,
      })).toMatchObject({ ok: true, config: { fastMode: entitled ? 'ultrafast' : false } });
    }
  });

  it('fails before creation when no connected provider can route the selected model', () => {
    const routing = providerRouting();
    routing.availability.codex = [];
    expect(resolveSendToSessionExecutionConfig({
      source: fableSource(),
      overrides: { agentKind: 'codex', model: 'gpt-5.6-sol' },
      availableModels: available('codex'),
      providerRouting: routing,
      hasCindyAiApiKey: true,
    })).toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
    });
  });
});

describe('resolveSendToSessionCreateRoute', () => {
  const SELF = 'self-device';
  const deviceSnapshot = (models: string[] = ['claude-fable-5']): SendToSessionRoutingSnapshot => ({
    availableModels: available('claude-code').filter((model) => models.includes(model.id)),
    providerRouting: {
      availability: {
        'claude-code': [{
          id: 'device-b-anthropic',
          name: 'Anthropic (device-b)',
          models,
          requiresExplicitRoute: true,
          effortMetaByModel: Object.fromEntries(models.map((id) => [id, { efforts: ['high'], defaultEffort: 'high' }])),
        }],
        codex: [],
        pi: [],
      },
      resolveDefaultProviderIdForModel: () => 'device-b-anthropic',
    },
    hasCindyAiApiKey: true,
  });
  const routingDeps = (device: () => Promise<SendToSessionRoutingSnapshot> = async () => deviceSnapshot()) => ({
    isSelfDeviceId: (deviceId: string) => deviceId === SELF,
    readLocalRouting: vi.fn(async (agentKind: AgentKind): Promise<SendToSessionRoutingSnapshot> => ({
      availableModels: available(agentKind),
      providerRouting: providerRouting(),
      hasCindyAiApiKey: true,
    })),
    readDeviceRouting: vi.fn((_deviceId: string, _agentKind: AgentKind) => device()),
  });

  it('pins the initial config to an available local connection without fallback', async () => {
    const deps = routingDeps();
    const snapshot = await deps.readLocalRouting('claude-code');
    const catalog = snapshot.providerRouting.availability;
    const second = { id: 'second', name: 'Secondary', models: ['claude-fable-5'] };
    deps.readLocalRouting.mockResolvedValue({ ...snapshot, providerRouting: {
      ...snapshot.providerRouting, availability: { ...catalog, 'claude-code': [...catalog['claude-code'], second] },
    } });
    const request = { source: fableSource(), sourceAgentDeviceId: null, sourceIsSsh: false };
    const overrides = { providerId: second.id };
    expect(await resolveSendToSessionCreateRoute(request, deps))
      .toMatchObject({ ok: true, config: { providerId: 'anthropic' } });
    expect(await resolveSendToSessionCreateRoute({ ...request, overrides }, deps))
      .toMatchObject({ ok: true, config: { providerId: second.id } });
    for (const invalid of [{ providerId: 'offline' }, { ...overrides, model: 'claude-opus-fast' }]) {
      expect(await resolveSendToSessionCreateRoute({ ...request, overrides: invalid }, deps))
        .toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
    }
    expect(await resolveSendToSessionCreateRoute({ ...request, sourceAgentDeviceId: 'device-b', overrides }, deps))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(deps.readDeviceRouting).not.toHaveBeenCalled();
  });

  it('SC1: 指定另一台电脑 → 位置为那台，沿用来源模型 id，来源按那台的供应商解析', async () => {
    const deps = routingDeps();
    const result = await resolveSendToSessionCreateRoute({
      source: fableSource(), sourceAgentDeviceId: null, sourceIsSsh: false, requestedAgentDeviceId: 'device-b',
    }, deps);
    expect(result).toEqual({
      ok: true,
      agentDeviceId: 'device-b',
      config: { agentKind: 'claude-code', model: 'claude-fable-5', effort: 'high', fastMode: false, providerId: 'device-b-anthropic' },
    });
    expect(deps.readDeviceRouting).toHaveBeenCalledWith('device-b', 'claude-code');
    expect(deps.readLocalRouting).not.toHaveBeenCalled();
  });

  it.each([
    { name: '来源在本机', sourceAgentDeviceId: null },
    { name: '来源在另一台电脑', sourceAgentDeviceId: 'device-a' },
  ])('SC2: 不指定位置 → 继承来源位置与配置，不读任何供应商 ($name)', async ({ sourceAgentDeviceId }) => {
    const deps = routingDeps();
    const result = await resolveSendToSessionCreateRoute({
      source: fableSource(), sourceAgentDeviceId, sourceIsSsh: false,
    }, deps);
    expect(result).toEqual({ ok: true, agentDeviceId: sourceAgentDeviceId, config: fableSource() });
    expect(deps.readDeviceRouting).not.toHaveBeenCalled();
    expect(deps.readLocalRouting).not.toHaveBeenCalled();
  });

  it.each([
    { requested: null, label: '"local"' },
    { requested: SELF, label: '本机设备 id' },
  ])('SC3: $label → 新任务在本机；来源在另一台时按本机供应商重新解析', async ({ requested }) => {
    const deps = routingDeps();
    const fromRemote = await resolveSendToSessionCreateRoute({
      source: { ...fableSource(), providerId: 'device-a-sub' },
      sourceAgentDeviceId: 'device-a', sourceIsSsh: false, requestedAgentDeviceId: requested,
    }, deps);
    expect(fromRemote).toMatchObject({ ok: true, agentDeviceId: null, config: { model: 'claude-fable-5', providerId: null } });
    expect(deps.readLocalRouting).toHaveBeenCalledWith('claude-code');
    expect(deps.readDeviceRouting).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: '格式不对',
      params: { sourceIsSsh: false, requestedAgentDeviceId: 'bad id!' },
      device: async () => deviceSnapshot(),
      errorCode: 'INVALID_ARGS',
    },
    {
      name: 'SSH 来源指定位置',
      params: { sourceIsSsh: true, requestedAgentDeviceId: 'device-b' },
      device: async () => deviceSnapshot(),
      errorCode: 'INVALID_ARGS',
    },
    {
      name: 'SSH 来源显式 "local"',
      params: { sourceIsSsh: true, requestedAgentDeviceId: null },
      device: async () => deviceSnapshot(),
      errorCode: 'INVALID_ARGS',
    },
    {
      name: 'SSH 来源显式本机设备 id',
      params: { sourceIsSsh: true, requestedAgentDeviceId: SELF },
      device: async () => deviceSnapshot(),
      errorCode: 'INVALID_ARGS',
    },
    {
      name: '那台没有来源模型',
      params: { sourceIsSsh: false, requestedAgentDeviceId: 'device-b' },
      device: async () => deviceSnapshot(['claude-opus-fast']),
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
    },
    {
      name: '那台读不到供应商',
      params: { sourceIsSsh: false, requestedAgentDeviceId: 'device-b' },
      device: async (): Promise<SendToSessionRoutingSnapshot> => { throw new Error('device offline'); },
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
    },
  ])('SC4: $name → $errorCode，不换模型也不建任务', async ({ params, device, errorCode }) => {
    const result = await resolveSendToSessionCreateRoute({
      source: fableSource(), sourceAgentDeviceId: null, ...params,
    }, routingDeps(device));
    expect(result).toMatchObject({ ok: false, errorCode });
  });

  it('继承来的位置读不到供应商时保持原有失败方式(抛给 create 分支)，不改成换电脑的失败码', async () => {
    const deps = routingDeps(async () => { throw new Error('device offline'); });
    await expect(resolveSendToSessionCreateRoute({
      source: fableSource(), sourceAgentDeviceId: 'device-a', sourceIsSsh: false,
      overrides: { effort: 'high' },
    }, deps)).rejects.toThrow('device offline');
  });

  describe('plugin engines (agent_kind="acp")', () => {
    const AGY_PROVIDER = 'acp-plugin:antigravity:antigravity';
    const DSH_PROVIDER = 'acp-plugin:_ns__local__dsh-acp:dsh';
    const agyEngine = (patch: Partial<PluginEngineView> = {}): PluginEngineView => ({
      key: 'antigravity:antigravity',
      providerId: AGY_PROVIDER,
      ghostId: 'antigravity',
      harnessId: 'antigravity',
      name: 'Antigravity',
      availability: { state: 'available' },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'gemini-no-levels', displayName: 'No Levels' },
      ],
      permissionModes: [
        { id: 'default', displayName: 'Default' },
        { id: 'acceptEdits', displayName: 'Accept edits' },
        { id: 'auto', displayName: 'Auto' },
        { id: 'plan', displayName: 'Plan' },
        { id: 'bypassPermissions', displayName: 'Full access' },
      ],
      defaultPermissionMode: 'default',
      ...patch,
    });
    const dshEngine = (patch: Partial<PluginEngineView> = {}): PluginEngineView => ({
      key: '_ns__local__dsh-acp:dsh',
      providerId: DSH_PROVIDER,
      ghostId: '_ns__local__dsh-acp',
      harnessId: 'dsh',
      name: 'DeepSeek Harness',
      availability: { state: 'available' },
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['low', 'high', 'max'] }],
      permissionModes: [
        { id: 'ask', displayName: 'Ask' },
        { id: 'bypassPermissions', displayName: 'Full access' },
      ],
      defaultPermissionMode: 'ask',
      ...patch,
    });

    const pluginDeps = (opts: {
      local?: PluginEngineView[];
      remote?: () => Promise<PluginEngineView[]>;
    } = {}) => ({
      ...routingDeps(),
      readLocalPluginEngines: vi.fn(() => opts.local ?? [agyEngine(), dshEngine()]),
      readDevicePluginEngines: vi.fn(opts.remote ?? (async () => [agyEngine()])),
    });

    it('resolves built-in → local plugin engine with explicit model & effort and clears inherited Fast', async () => {
      const deps = pluginDeps();
      const result = await resolveSendToSessionCreateRoute({
        source: { ...sourceFor('codex'), fastMode: true, permissionMode: 'ask' },
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: {
          agentKind: 'acp',
          providerId: AGY_PROVIDER,
          model: 'gemini-4-neon',
          effort: 'xhigh',
        },
      }, deps);
      expect(result).toEqual({
        ok: true,
        agentDeviceId: null,
        config: {
          agentKind: 'acp',
          providerId: AGY_PROVIDER,
          model: 'gemini-4-neon',
          effort: 'xhigh',
          fastMode: false,
          permissionMode: 'default',
        },
      });
      expect(deps.readLocalRouting).not.toHaveBeenCalled();
    });

    it('defaults model to "default" when switching from built-in to acp without specifying model, and uses saved effort', async () => {
      const deps = pluginDeps({
        local: [agyEngine({ modelEfforts: { 'gemini-4-neon': 'xhigh' } })],
      });
      const defaultModel = await resolveSendToSessionCreateRoute({
        source: fableSource(),
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: { agentKind: 'acp', providerId: AGY_PROVIDER },
      }, deps);
      expect(defaultModel).toMatchObject({
        ok: true,
        config: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'default', effort: undefined, fastMode: false },
      });

      const savedEffort = await resolveSendToSessionCreateRoute({
        source: fableSource(),
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
      }, deps);
      expect(savedEffort).toMatchObject({
        ok: true,
        config: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'gemini-4-neon', effort: 'xhigh', fastMode: false },
      });
    });

    it('allows a plugin-engine source to change model/effort on the same engine or switch to another engine', async () => {
      const deps = pluginDeps();
      const acpSource = {
        agentKind: 'acp' as const,
        providerId: AGY_PROVIDER,
        model: 'gemini-4-neon',
        effort: 'medium' as const,
        fastMode: false as const,
        permissionMode: 'bypassPermissions' as const,
      };
      expect(await resolveSendToSessionCreateRoute({
        source: acpSource,
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: { effort: 'xhigh' },
      }, deps)).toMatchObject({
        ok: true,
        config: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'gemini-4-neon', effort: 'xhigh', permissionMode: 'bypassPermissions' },
      });
      expect(await resolveSendToSessionCreateRoute({
        source: { ...acpSource, permissionMode: 'acceptEdits' as const },
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: { agentKind: 'acp', providerId: DSH_PROVIDER, model: 'deepseek-v4', effort: 'max' },
      }, deps)).toMatchObject({
        ok: true,
        config: { agentKind: 'acp', providerId: DSH_PROVIDER, model: 'deepseek-v4', effort: 'max', permissionMode: 'ask' },
      });
    });

    it('switches from a plugin engine to a built-in engine and preserves explicit-route providers (BYOM)', async () => {
      const deps = pluginDeps();
      const routing = providerRouting({ pi: 'local-pi' });
      routing.availability.pi.push({
        id: 'local-pi',
        name: 'Local Pi',
        models: ['pi-model'],
        fastModels: ['pi-model'],
        effortMetaByModel: { 'pi-model': { efforts: ['high', 'max'], defaultEffort: 'max' } },
        requiresExplicitRoute: true,
      });
      deps.readLocalRouting.mockResolvedValueOnce({
        availableModels: available('pi'),
        providerRouting: routing,
        hasCindyAiApiKey: true,
      });
      const acpSource = {
        agentKind: 'acp' as const,
        providerId: AGY_PROVIDER,
        model: 'gemini-4-neon',
        effort: 'xhigh' as const,
        fastMode: false as const,
      };
      expect(await resolveSendToSessionCreateRoute({
        source: acpSource,
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: { agentKind: 'pi', model: 'pi-model', effort: 'max' },
      }, deps)).toEqual({
        ok: true,
        agentDeviceId: null,
        config: { agentKind: 'pi', model: 'pi-model', effort: 'max', fastMode: false, providerId: 'local-pi' },
      });
      expect(await resolveSendToSessionCreateRoute({
        source: acpSource,
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        overrides: { agentKind: 'codex' },
      }, deps)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    });

    it('resolves remote computer and shared plugin engines via provider_device_id', async () => {
      for (const targetLocation of ['device-b', 'share:s1'] as const) {
        const deps = pluginDeps();
        const result = await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          requestedAgentDeviceId: targetLocation,
          overrides: {
            agentKind: 'acp',
            providerId: AGY_PROVIDER,
            model: 'gemini-4-neon',
            effort: 'xhigh',
          },
        }, deps);
        expect(result).toMatchObject({
          ok: true,
          agentDeviceId: targetLocation,
          config: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'gemini-4-neon', effort: 'xhigh', fastMode: false },
        });
        expect(deps.readDevicePluginEngines).toHaveBeenCalledWith(targetLocation);
        expect(deps.readLocalPluginEngines).not.toHaveBeenCalled();
      }
    });

    it('preserves the source model and effort when a plugin-engine task only changes provider_device_id', async () => {
      const acpSource = {
        agentKind: 'acp' as const,
        providerId: AGY_PROVIDER,
        model: 'gemini-4-neon',
        effort: 'xhigh' as const,
        fastMode: false as const,
        permissionMode: 'bypassPermissions' as const,
      };
      const remoteOnlyLocation = pluginDeps({
        remote: async () => [agyEngine({ defaultModelAllowed: false })],
      });
      expect(await resolveSendToSessionCreateRoute({
        source: acpSource,
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        requestedAgentDeviceId: 'device-b',
      }, remoteOnlyLocation)).toEqual({
        ok: true,
        agentDeviceId: 'device-b',
        config: {
          agentKind: 'acp',
          providerId: AGY_PROVIDER,
          model: 'gemini-4-neon',
          effort: 'xhigh',
          fastMode: false,
          permissionMode: 'bypassPermissions',
        },
      });

      const backToLocal = pluginDeps({
        local: [agyEngine({
          models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
          modelEfforts: { 'gemini-4-neon': 'high' },
        })],
      });
      expect(await resolveSendToSessionCreateRoute({
        source: acpSource,
        sourceAgentDeviceId: 'device-a',
        sourceIsSsh: false,
        requestedAgentDeviceId: null,
      }, backToLocal)).toMatchObject({
        ok: true,
        agentDeviceId: null,
        config: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'gemini-4-neon', effort: 'high' },
      });

      for (const remoteModels of [[{ id: 'gemini-no-levels', displayName: 'No Levels' }], []]) {
        const missingOnTarget = pluginDeps({
          remote: async () => [agyEngine({ models: remoteModels })],
        });
        expect(await resolveSendToSessionCreateRoute({
          source: acpSource,
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          requestedAgentDeviceId: 'device-b',
        }, missingOnTarget)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
      }

      const switchedEngine = pluginDeps({
        remote: async () => [dshEngine()],
      });
      expect(await resolveSendToSessionCreateRoute({
        source: acpSource,
        sourceAgentDeviceId: null,
        sourceIsSsh: false,
        requestedAgentDeviceId: 'device-b',
        overrides: { agentKind: 'acp', providerId: DSH_PROVIDER },
      }, switchedEngine)).toMatchObject({
        ok: true,
        agentDeviceId: 'device-b',
        config: { agentKind: 'acp', providerId: DSH_PROVIDER, model: 'default', effort: undefined },
      });
    });

    it.each([
      {
        name: 'missing provider_id when switching from built-in',
        overrides: { agentKind: 'acp' as const, model: 'gemini-4-neon' },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'non-acp provider_id with agent_kind=acp',
        overrides: { agentKind: 'acp' as const, providerId: 'anthropic', model: 'gemini-4-neon' },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'acp provider_id without agent_kind=acp from built-in source',
        overrides: { providerId: AGY_PROVIDER },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'explicit fast=true on plugin engine',
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon', fastMode: true },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'unsupported effort level (ultra) on plugin engine model',
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon', effort: 'ultra' as const },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'effort on model without levels',
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-no-levels', effort: 'high' as const },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'unknown model id',
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'neon-typo' },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'engine not installed / removed',
        overrides: { agentKind: 'acp' as const, providerId: 'acp-plugin:missing:eng', model: 'default' },
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      },
      {
        name: 'engine suspended in Settings',
        local: [agyEngine({ suspended: true })],
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      },
      {
        name: 'engine unavailable',
        local: [agyEngine({ availability: { state: 'unavailable', message: 'CLI missing' } })],
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      },
      {
        name: 'model disabled in Settings',
        local: [agyEngine({
          models: [{ id: 'gemini-no-levels', displayName: 'No Levels' }],
          disabledModels: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
          defaultModelAllowed: false,
        })],
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      },
      {
        name: 'default model disallowed when some models are off/restricted',
        local: [agyEngine({ defaultModelAllowed: false })],
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER },
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      },
      {
        name: 'SSH source requesting plugin engine',
        sourceIsSsh: true,
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'raw shared-task peer location',
        requestedAgentDeviceId: sharedTaskGuestPeer('t1', 'm1', 'd1'),
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'raw provider-share wire peer location',
        requestedAgentDeviceId: providerShareGuestPeer('s1', 'm1', 'd1'),
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'INVALID_ARGS',
      },
      {
        name: 'remote computer unreachable',
        requestedAgentDeviceId: 'device-b',
        remote: async () => { throw new Error('offline'); },
        overrides: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: 'gemini-4-neon' },
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      },
    ])('rejects $name with $errorCode', async ({ local, remote, sourceIsSsh, requestedAgentDeviceId, overrides, errorCode }) => {
      const result = await resolveSendToSessionCreateRoute({
        source: fableSource(),
        sourceAgentDeviceId: null,
        sourceIsSsh: sourceIsSsh ?? false,
        ...(requestedAgentDeviceId !== undefined ? { requestedAgentDeviceId } : {}),
        overrides,
      }, pluginDeps({ local, remote }));
      expect(result).toMatchObject({ ok: false, errorCode });
    });

    it('rejects empty/whitespace model in direct plugin-engine helper', () => {
      expect(resolveSendToSessionPluginEngineConfig({
        source: fableSource(),
        overrides: { agentKind: 'acp', providerId: AGY_PROVIDER, model: '   ' },
        engines: [agyEngine()],
        agentDeviceId: null,
        locationChanged: false,
      })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    });

    describe('host-routed plugin harnesses', () => {
      const GROK_KEY = 'grok-acp:grok';
      const GROK_XAI_PROVIDER = `acp-plugin:${GROK_KEY}@xai`;
      const grokEngine = (patch: Partial<PluginEngineView> = {}): PluginEngineView => ({
        key: GROK_KEY,
        providerId: `acp-plugin:${GROK_KEY}`,
        ghostId: 'grok-acp',
        harnessId: 'grok',
        name: 'Grok Harness',
        availability: { state: 'available' },
        models: [],
        permissionModes: [
          { id: 'ask', displayName: 'Ask' },
          { id: 'bypassPermissions', displayName: 'Full access' },
        ],
        defaultPermissionMode: 'ask',
        hostModelRouting: { protocols: ['openai-responses'], providers: ['xai'] },
        hostModelRoutingDeclared: true,
        ...patch,
      });
      const customOpenAiProvider = (connected = true): ProviderView => ({
        id: 'custom-openai',
        name: 'Custom OpenAI',
        source: 'user',
        connected,
        agents: ['pi'],
        auth: { method: 'apiKey' },
        routing: {
          pi: { upstream: 'https://custom.invalid/v1', wireProtocol: 'openai-chat', authStrategy: 'api-key-header' },
        },
        models: {
          pi: [
            {
              id: 'org/my-model',
              name: 'My Model',
              piApi: 'openai-completions',
              contextWindow: 128_000,
              efforts: ['low', 'high'],
              defaultEffort: 'low',
              status: 'active',
            },
          ],
        },
      });
      const hostCatalog = (
        connected: Record<string, boolean> = { xai: true, openai: true, xd: true },
        hostModelAccess: ModelDisableOverrides = {},
        extraProviders: ProviderView[] = [],
      ) => ({
        providers: [...buildRegistry(BUNDLED_CATALOG, connected, {}, hostModelAccess), ...extraProviders],
        hostModelAccess,
      });

      it('resolves pure host-routed Grok Harness with concrete xAI model and effort, ignoring stale suspended flag', async () => {
        const deps = {
          ...pluginDeps({ local: [grokEngine({ suspended: true }), agyEngine()] }),
          readLocalHostModelCatalog: vi.fn(async () => hostCatalog()),
        };
        const result = await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            effort: 'high',
          },
        }, deps);
        expect(result).toEqual({
          ok: true,
          agentDeviceId: null,
          config: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            effort: 'high',
            fastMode: false,
          },
        });
        expect(deps.readLocalHostModelCatalog).toHaveBeenCalledTimes(1);

        const prefixed = await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'xai/grok-4.7',
          },
        }, deps);
        expect(prefixed).toMatchObject({
          ok: true,
          config: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'xai/grok-4.7',
            effort: 'high',
            fastMode: false,
          },
        });

        const inherited = await resolveSendToSessionCreateRoute({
          source: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            effort: 'medium',
            fastMode: false,
          },
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
        }, deps);
        expect(inherited).toMatchObject({
          ok: true,
          config: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            effort: 'medium',
            fastMode: false,
          },
        });
      });

      it('rejects default model and bare provider_id for pure host-routed harnesses', async () => {
        const deps = {
          ...pluginDeps({ local: [grokEngine()] }),
          readLocalHostModelCatalog: vi.fn(async () => hostCatalog()),
        };
        for (const overrides of [
          { agentKind: 'acp' as const, providerId: GROK_XAI_PROVIDER, model: 'default' },
          { agentKind: 'acp' as const, providerId: GROK_XAI_PROVIDER },
          { agentKind: 'acp' as const, providerId: `acp-plugin:${GROK_KEY}`, model: 'default' },
          { agentKind: 'acp' as const, providerId: `acp-plugin:${GROK_KEY}`, model: 'grok-4.7' },
        ]) {
          expect(await resolveSendToSessionCreateRoute({
            source: fableSource(),
            sourceAgentDeviceId: null,
            sourceIsSsh: false,
            overrides,
          }, deps)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
        }
      });

      it('rejects disabled, disconnected, or incompatible host providers, disabled models, and remote host-routed requests', async () => {
        const cases = [
          {
            name: 'disabled host provider',
            catalog: hostCatalog({ xai: true }, { disabledProviders: { xai: true } }),
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
          {
            name: 'disconnected host provider',
            catalog: hostCatalog({ xai: false }),
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
          {
            name: 'disabled host model via xai/ prefix override',
            catalog: hostCatalog({ xai: true }, { disabledModels: { 'xai:xai/grok-4.7': true } }),
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
          {
            name: 'disabled host model via unprefixed override',
            catalog: hostCatalog({ xai: true }, { disabledModels: { 'xai:grok-4.7': true } }),
            providerId: GROK_XAI_PROVIDER,
            model: 'xai/grok-4.7',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
          {
            name: 'incompatible builtin provider openai',
            catalog: hostCatalog({ xai: true, openai: true }),
            providerId: `acp-plugin:${GROK_KEY}@openai`,
            model: 'gpt-5.6-sol',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
          {
            name: 'user custom provider outside xai allowlist',
            catalog: hostCatalog({ xai: true }, {}, [customOpenAiProvider(true)]),
            providerId: `acp-plugin:${GROK_KEY}@custom-openai`,
            model: 'org/my-model',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
          {
            name: 'unknown concrete model on compatible xai provider',
            catalog: hostCatalog({ xai: true }),
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-does-not-exist',
            errorCode: 'INVALID_ARGS' as const,
          },
          {
            name: 'unsupported effort on compatible xai model',
            catalog: hostCatalog({ xai: true }),
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            effort: 'ultra' as const,
            errorCode: 'INVALID_ARGS' as const,
          },
          {
            name: 'host-routed provider on remote computer',
            catalog: hostCatalog({ xai: true }),
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.7',
            requestedAgentDeviceId: 'device-b',
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' as const,
          },
        ];

        for (const item of cases) {
          const deps = {
            ...pluginDeps({ local: [grokEngine()], remote: async () => [grokEngine()] }),
            readLocalHostModelCatalog: vi.fn(async () => item.catalog),
          };
          expect(await resolveSendToSessionCreateRoute({
            source: fableSource(),
            sourceAgentDeviceId: null,
            sourceIsSsh: false,
            ...(item.requestedAgentDeviceId ? { requestedAgentDeviceId: item.requestedAgentDeviceId } : {}),
            overrides: {
              agentKind: 'acp',
              providerId: item.providerId,
              model: item.model,
              ...(item.effort ? { effort: item.effort } : {}),
            },
          }, deps), item.name).toMatchObject({ ok: false, errorCode: item.errorCode });
        }
      });

      it('does not read local host model catalog for standalone ACP plugin engines', async () => {
        const readLocalHostModelCatalog = vi.fn(async () => hostCatalog());
        const deps = {
          ...pluginDeps({ local: [agyEngine(), grokEngine()] }),
          readLocalHostModelCatalog,
        };
        const result = await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'default' },
        }, deps);
        expect(result).toMatchObject({
          ok: true,
          config: { agentKind: 'acp', providerId: AGY_PROVIDER, model: 'default', fastMode: false },
        });
        expect(readLocalHostModelCatalog).not.toHaveBeenCalled();
      });

      it('rejects xAI subscription routes for harnesses lacking openai-responses while allowing custom Anthropic providers', async () => {
        const anthropicOnlyEngine = grokEngine({
          key: 'claude-acp:claude',
          providerId: 'acp-plugin:claude-acp:claude',
          ghostId: 'claude-acp',
          harnessId: 'claude',
          name: 'Anthropic Only Harness',
          hostModelRouting: { protocols: ['anthropic-messages'] },
        });
        const multiProtocolEngine = grokEngine({
          key: 'multi-acp:multi',
          providerId: 'acp-plugin:multi-acp:multi',
          ghostId: 'multi-acp',
          harnessId: 'multi',
          name: 'Multi Protocol Harness',
          hostModelRouting: { protocols: ['openai-responses', 'anthropic-messages'] },
        });
        const baseXai = buildRegistry(BUNDLED_CATALOG, { xai: true }).find((item) => item.id === 'xai')!;
        const secondaryXai: ProviderView = {
          ...baseXai,
          id: 'xai-work',
          name: 'xAI Work',
          source: 'user',
          auth: { method: 'oauth', native: 'xai' },
        };
        const customAnthropic: ProviderView = {
          id: 'custom-anthropic',
          name: 'Custom Anthropic',
          source: 'user',
          connected: true,
          agents: ['claude-code'],
          auth: { method: 'apiKey' },
          routing: {
            'claude-code': {
              upstream: 'https://messages.invalid/v1',
              wireProtocol: 'anthropic-messages',
              authStrategy: 'api-key-header',
            },
          },
          models: {
            'claude-code': [
              {
                id: 'claude-relay-1',
                name: 'Claude Relay 1',
                contextWindow: 200_000,
                efforts: ['low', 'high'],
                defaultEffort: 'high',
                status: 'active',
              },
            ],
          },
        };
        const deps = {
          ...pluginDeps({ local: [anthropicOnlyEngine, multiProtocolEngine] }),
          readLocalHostModelCatalog: vi.fn(async () => hostCatalog({ xai: true }, {}, [secondaryXai, customAnthropic])),
        };

        for (const hostId of ['xai', 'xai-work']) {
          for (const model of ['grok-4.7', 'xai/grok-4.7']) {
            expect(await resolveSendToSessionCreateRoute({
              source: fableSource(),
              sourceAgentDeviceId: null,
              sourceIsSsh: false,
              overrides: {
                agentKind: 'acp',
                providerId: `acp-plugin:claude-acp:claude@${hostId}`,
                model,
              },
            }, deps)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
          }
        }

        expect(await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: {
            agentKind: 'acp',
            providerId: 'acp-plugin:claude-acp:claude@custom-anthropic',
            model: 'claude-relay-1',
            effort: 'high',
          },
        }, deps)).toMatchObject({
          ok: true,
          config: {
            agentKind: 'acp',
            providerId: 'acp-plugin:claude-acp:claude@custom-anthropic',
            model: 'claude-relay-1',
            effort: 'high',
            fastMode: false,
          },
        });

        expect(await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: {
            agentKind: 'acp',
            providerId: 'acp-plugin:multi-acp:multi@xai',
            model: 'xai/grok-4.20',
            effort: 'xhigh',
          },
        }, deps)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

        expect(await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: {
            agentKind: 'acp',
            providerId: 'acp-plugin:multi-acp:multi@xai',
            model: 'xai/grok-4.20',
            effort: 'high',
          },
        }, deps)).toMatchObject({
          ok: true,
          config: {
            agentKind: 'acp',
            providerId: 'acp-plugin:multi-acp:multi@xai',
            model: 'xai/grok-4.20',
            effort: 'high',
            fastMode: false,
          },
        });
      });

      it('normalizes supported xAI model aliases for catalog entries stored only with xai/ prefix', async () => {
        const baseXai = buildRegistry(BUNDLED_CATALOG, { xai: true }).find((item) => item.id === 'xai')!;
        const secondaryXai: ProviderView = {
          ...baseXai,
          id: 'xai-work',
          name: 'xAI Work',
          source: 'user',
          auth: { method: 'oauth', native: 'xai' },
        };
        const deps = {
          ...pluginDeps({ local: [grokEngine()] }),
          readLocalHostModelCatalog: vi.fn(async () => hostCatalog({ xai: true }, {}, [secondaryXai])),
        };

        const inheritedBare = await resolveSendToSessionCreateRoute({
          source: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.20-multi-agent-0309',
            fastMode: false,
          },
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
        }, deps);
        expect(inheritedBare).toEqual({
          ok: true,
          agentDeviceId: null,
          config: {
            agentKind: 'acp',
            providerId: GROK_XAI_PROVIDER,
            model: 'grok-4.20-multi-agent-0309',
            effort: undefined,
            fastMode: false,
          },
        });

        for (const [providerId, model] of [
          [GROK_XAI_PROVIDER, 'grok-4.20-multi-agent-0309'],
          [GROK_XAI_PROVIDER, 'x-ai/grok-4.20-multi-agent-0309'],
          [`acp-plugin:${GROK_KEY}@xai-work`, 'grok-4.20-multi-agent-0309'],
          [`acp-plugin:${GROK_KEY}@xai-work`, 'xai-work/grok-4.20-multi-agent-0309'],
        ] as const) {
          expect(await resolveSendToSessionCreateRoute({
            source: fableSource(),
            sourceAgentDeviceId: null,
            sourceIsSsh: false,
            overrides: { agentKind: 'acp', providerId, model },
          }, deps), `${providerId}:${model}`).toMatchObject({
            ok: true,
            config: { agentKind: 'acp', providerId, model, fastMode: false },
          });
        }

        expect(await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: { agentKind: 'acp', providerId: GROK_XAI_PROVIDER, model: 'grok-4.20', effort: 'high' },
        }, deps)).toMatchObject({
          ok: true,
          config: { agentKind: 'acp', providerId: GROK_XAI_PROVIDER, model: 'grok-4.20', effort: 'high', fastMode: false },
        });
        expect(await resolveSendToSessionCreateRoute({
          source: fableSource(),
          sourceAgentDeviceId: null,
          sourceIsSsh: false,
          overrides: { agentKind: 'acp', providerId: GROK_XAI_PROVIDER, model: 'grok-4.20', effort: 'xhigh' },
        }, deps)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

        for (const invalidModel of ['other/grok-4.20-multi-agent-0309', 'grok-4.20-does-not-exist']) {
          expect(await resolveSendToSessionCreateRoute({
            source: fableSource(),
            sourceAgentDeviceId: null,
            sourceIsSsh: false,
            overrides: { agentKind: 'acp', providerId: GROK_XAI_PROVIDER, model: invalidModel },
          }, deps)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
        }

        const disabledDeps = {
          ...pluginDeps({ local: [grokEngine()] }),
          readLocalHostModelCatalog: vi.fn(async () =>
            hostCatalog({ xai: true }, { disabledModels: { 'xai:xai/grok-4.20-multi-agent-0309': true } }),
          ),
        };
        for (const blockedModel of ['grok-4.20-multi-agent-0309', 'x-ai/grok-4.20-multi-agent-0309']) {
          expect(await resolveSendToSessionCreateRoute({
            source: fableSource(),
            sourceAgentDeviceId: null,
            sourceIsSsh: false,
            overrides: { agentKind: 'acp', providerId: GROK_XAI_PROVIDER, model: blockedModel },
          }, disabledDeps)).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
        }
      });
    });
  });
});
