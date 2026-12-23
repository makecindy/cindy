import {
  isModelVisible,
  isOpenAiSubscriptionProvider,
  type AgentKind,
  type Catalog,
  type ModelDisableOverrides,
  type Provider,
} from '@cindy/model-providers';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';
import { buildTextOneshotPinOptions } from '../utility-model/textOneshotPinOptions.js';
import { decisionsNativeFirst, OPENAI_DECISION_ORIGIN, OPENAI_DECISION_EXECUTION, OPENAI_DECISION_MODEL, SIMULATED_DECISION_EXECUTION, unprefixDecisionModelId } from './decisionModelExecution.js';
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
  nativeAuth?: 'subscription' | 'subscription_pool' | 'api_key';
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

function nativeAuth(provider: Provider, agentKind: AgentKind, model: string): OwnDecisionModel['nativeAuth'] {
  if (unprefixDecisionModelId(model) !== OPENAI_DECISION_MODEL) return undefined;
  if (isOpenAiSubscriptionProvider(provider)) {
    return provider.subscriptionPool === 'openai' ? 'subscription_pool' : 'subscription';
  }
  const routing = provider.routing[agentKind];
  if (routing?.authStrategy !== 'api-key-header' || !routing.upstream || !URL.canParse(routing.upstream)) return undefined;
  const upstream = new URL(routing.upstream);
  if (upstream.origin === OPENAI_DECISION_ORIGIN && !upstream.username && !upstream.password) return 'api_key';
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
    const models = new Map<string, OwnDecisionModel>();
    const options = buildTextOneshotPinOptions(catalog, ports.disableOverrides(), ports.providerOrder(),
      (provider, agentKind) => ports.hasCredential(provider, agentKind));
    for (const option of options) {
      if (option.providerId === 'xd') continue;
      if (filters.providerId !== undefined && filters.providerId !== option.providerId) continue;
      if (!isModelVisible(ports.visibilityOverride(option.agentKind, option.providerId, option.modelId), option.defaultEnabled)) continue;
      if (filters.isAllowed && !filters.isAllowed(option.providerId, option.modelId)) continue;
      const provider = providers.get(option.providerId)!;
      const auth = nativeAuth(provider, option.agentKind, option.modelId);
      const key = `${option.providerId}\n${unprefixDecisionModelId(option.modelId)}`;
      const model: OwnDecisionModel = {
        ...(auth ? OPENAI_DECISION_EXECUTION : SIMULATED_DECISION_EXECUTION),
        ...(auth ? { nativeAuth: auth } : {}),
        id: option.modelId, provider_id: option.providerId, name: `${option.modelName} · ${option.group}`,
        modelName: option.modelName, group: option.group, ...(option.icon ? { icon: option.icon } : {}),
        source: 'own', subscription: option.subscription, agentKind: option.agentKind,
      };
      const previous = models.get(key);
      if (!previous || modelPriority(model) > modelPriority(previous)) models.set(key, model);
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
    return provider && nativeAuth(provider, model.agentKind, model.id) === 'api_key'
      ? provider.routing[model.agentKind]?.headerOverride : undefined;
  }

  return { list, resolve, routeHeaders };
}
