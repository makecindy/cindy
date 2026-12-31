import {
  isModelDisabled,
  isModelVisible,
  isOpenAiSubscriptionProvider,
  isProviderDisabled,
  type AgentKind,
  type Catalog,
  type CatalogModel,
  type ModelDisableOverrides,
  type Provider,
} from '@cindy/model-providers';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';
import { applyProviderOrder } from '../../shared/providerOrder.js';
import { buildTextOneshotPinOptions, displayProviderName } from '../utility-model/textOneshotPinOptions.js';
import {
  decisionsNativeFirst,
  OPENAI_DECISION_ORIGIN,
  OPENAI_DECISION_EXECUTION,
  OPENAI_DECISION_MODEL,
  SIMULATED_DECISION_EXECUTION,
  SYSTEM_ONE_DECISION_EXECUTION,
  SYSTEM_ONE_DECISION_PATH,
  SYSTEM_ONE_DECISION_PROTOCOL,
  unprefixDecisionModelId,
} from './decisionModelExecution.js';
import { EvaluationError } from './errors.js';

export type OwnDecisionModel = DecisionModelExecution & {
  id: string;
  provider_id: string;
  name: string;
  modelName?: string;
  group?: string;
  icon?: string;
  source: 'own';
  subscription: boolean;
  agentKind: AgentKind;
  nativeAuth?: 'subscription' | 'subscription_pool' | 'api_key' | 'systemone';
  nativeAuthMode?: 'api_key' | 'none';
  nativeEndpoint?: string;
};

export interface OwnDecisionModelFilters {
  providerId?: string;
  isAllowed?(providerId: string, model: string): boolean;
}

export interface OwnDecisionModelPorts {
  catalog(): Catalog;
  disableOverrides(): ModelDisableOverrides;
  providerOrder(): readonly string[];
  hasCredential(provider: Provider, agentKind: AgentKind): boolean;
  visibilityOverride(agentKind: AgentKind, providerId: string, modelId: string): boolean | undefined;
}

type NativeAuthTarget = {
  auth: NonNullable<OwnDecisionModel['nativeAuth']>;
  authMode?: OwnDecisionModel['nativeAuthMode'];
  endpoint?: string;
};

const ONESHOT_ROUTE_AGENTS: readonly AgentKind[] = ['codex', 'claude-code', 'pi'];

function systemOneTarget(provider: Provider, agentKind: AgentKind, model: CatalogModel): { endpoint: string; authMode: 'api_key' | 'none' } | undefined {
  if (provider.source !== 'user') return undefined;
  const config = model.userModelConfig;
  const protocol = config?.nativeApi ?? model.nativeApi;
  const mode = config?.mode ?? model.mode;
  if (protocol !== SYSTEM_ONE_DECISION_PROTOCOL || mode !== 'evaluation') return undefined;
  const routing = provider.routing[agentKind];
  if (!routing || routing.disabled) return undefined;
  if (routing.authStrategy !== 'api-key-header' && routing.authStrategy !== 'none') return undefined;
  if (!routing.upstream || !URL.canParse(routing.upstream)) return undefined;
  try {
    const upstream = new URL(routing.upstream);
    if ((upstream.protocol !== 'http:' && upstream.protocol !== 'https:') || upstream.username || upstream.password) return undefined;
    return {
      endpoint: new URL(SYSTEM_ONE_DECISION_PATH, upstream).toString(),
      authMode: routing.authStrategy === 'api-key-header' ? 'api_key' : 'none',
    };
  } catch {
    return undefined;
  }
}

function nativeAuth(provider: Provider, agentKind: AgentKind, modelId: string): NativeAuthTarget | undefined {
  const model = provider.models[agentKind]?.find(item => item.id === modelId);
  const systemOne = model && systemOneTarget(provider, agentKind, model);
  if (systemOne) return { auth: 'systemone', authMode: systemOne.authMode, endpoint: systemOne.endpoint };
  if (unprefixDecisionModelId(modelId) !== OPENAI_DECISION_MODEL) return undefined;
  if (isOpenAiSubscriptionProvider(provider)) {
    return { auth: provider.subscriptionPool === 'openai' ? 'subscription_pool' : 'subscription' };
  }
  const routing = provider.routing[agentKind];
  if (routing?.authStrategy !== 'api-key-header' || !routing.upstream || !URL.canParse(routing.upstream)) return undefined;
  const upstream = new URL(routing.upstream);
  if (upstream.origin === OPENAI_DECISION_ORIGIN && !upstream.username && !upstream.password) return { auth: 'api_key' };
  return undefined;
}

function modelPriority(model: OwnDecisionModel): number {
  return (model.execution_mode === 'native' ? 4 : 0)
    + (model.id === unprefixDecisionModelId(model.id) ? 2 : 0)
    + (model.agentKind === 'codex' ? 1 : 0);
}

export function createOwnDecisionModels(ports: OwnDecisionModelPorts) {
  function list(filters: OwnDecisionModelFilters = {}): OwnDecisionModel[] {
    const catalog = ports.catalog();
    const providers = new Map(catalog.providers.map(provider => [provider.id, provider]));
    const overrides = ports.disableOverrides();
    const order = ports.providerOrder();
    const models = new Map<string, OwnDecisionModel>();
    const add = (
      provider: Provider, agentKind: AgentKind, modelId: string, modelName: string, group: string,
      icon: string | undefined, subscription: boolean, defaultEnabled: boolean | undefined, auth: NativeAuthTarget | undefined,
    ) => {
      if (filters.providerId !== undefined && filters.providerId !== provider.id) return;
      if (!isModelVisible(ports.visibilityOverride(agentKind, provider.id, modelId), defaultEnabled)) return;
      if (filters.isAllowed && !filters.isAllowed(provider.id, modelId)) return;
      const key = `${provider.id}\n${unprefixDecisionModelId(modelId)}`;
      const model: OwnDecisionModel = {
        ...(auth?.auth === 'systemone' ? SYSTEM_ONE_DECISION_EXECUTION : auth ? OPENAI_DECISION_EXECUTION : SIMULATED_DECISION_EXECUTION),
        ...(auth ? { nativeAuth: auth.auth } : {}),
        ...(auth?.auth === 'systemone' ? { nativeAuthMode: auth.authMode, nativeEndpoint: auth.endpoint } : {}),
        id: modelId, provider_id: provider.id, name: `${modelName} · ${group}`,
        modelName, group, ...(icon ? { icon } : {}),
        source: 'own', subscription, agentKind,
      };
      const previous = models.get(key);
      if (!previous || modelPriority(model) > modelPriority(previous)) models.set(key, model);
    };
    const options = buildTextOneshotPinOptions(catalog, overrides, order,
      (provider, agentKind) => ports.hasCredential(provider, agentKind));
    for (const option of options) {
      if (option.providerId === 'xd') continue;
      const provider = providers.get(option.providerId)!;
      add(provider, option.agentKind, option.modelId, option.modelName, option.group, option.icon,
        option.subscription, option.defaultEnabled, nativeAuth(provider, option.agentKind, option.modelId));
    }
    for (const provider of applyProviderOrder(catalog.providers, order && order.length > 0 ? order : ['xd'])) {
      if (provider.id === 'xd' || provider.source !== 'user') continue;
      if (filters.providerId !== undefined && filters.providerId !== provider.id) continue;
      if (isProviderDisabled(overrides, provider.id)) continue;
      for (const agentKind of ONESHOT_ROUTE_AGENTS) {
        if (!provider.agents.includes(agentKind)) continue;
        const routing = provider.routing[agentKind];
        if (!routing || routing.disabled) continue;
        if (!ports.hasCredential(provider, agentKind)) continue;
        for (const model of provider.models[agentKind] ?? []) {
          if (isModelDisabled(overrides, provider.id, model.id)) continue;
          const target = systemOneTarget(provider, agentKind, model);
          if (!target) continue;
          const modelName = model.name || model.id;
          add(provider, agentKind, model.id, modelName, displayProviderName(provider), model.icon,
            provider.access?.kind === 'subscription', model.defaultEnabled,
            { auth: 'systemone', authMode: target.authMode, endpoint: target.endpoint });
        }
      }
    }
    return [...models.values()].sort((a, b) => decisionsNativeFirst(a, b) || Number(b.subscription) - Number(a.subscription));
  }

  function resolve(modelId: string, providerId?: string): OwnDecisionModel | undefined {
    let models: OwnDecisionModel[];
    try {
      models = list({ providerId });
    } catch {
      return undefined;
    }
    const canonical = unprefixDecisionModelId(modelId);
    const matches = models.filter(item => unprefixDecisionModelId(item.id) === canonical);
    if (matches.length > 1) throw new EvaluationError('MODEL_REQUIRED', '同名模型来自多个供应商，请同时传入 list_models 返回的 provider_id');
    return matches[0];
  }

  function routeHeaders(model: OwnDecisionModel): Record<string, string> | undefined {
    const provider = ports.catalog().providers.find(item => item.id === model.provider_id);
    if (!provider) return undefined;
    const target = nativeAuth(provider, model.agentKind, model.id);
    return target?.auth === 'api_key' || (target?.auth === 'systemone' && target.authMode === 'api_key')
      ? provider.routing[model.agentKind]?.headerOverride : undefined;
  }

  return { list, resolve, routeHeaders };
}
