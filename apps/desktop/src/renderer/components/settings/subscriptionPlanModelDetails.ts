import { catalogModelMetadata, defaultWireProtocol, miniMaxPlanModelMetadata, type AgentKind, type ProviderView } from '@cindy/model-providers';

import type { ModelImageInputCatalogModel } from '../../../shared/modelImageInputOverride';
import { resolveSubscriptionPlanPreset } from '../../../shared/subscriptionPlanRoute';

const kimiCodeMaxContext = new Map([
  ['k3.2-flash', 1_048_576], ['k3.1-pro', 1_048_576], ['k3.1-pro-highspeed', 1_048_576], ['k3', 1_048_576],
  ['k3-256k', 262_144], ['kimi-for-coding', 1_048_576], ['kimi-for-coding-highspeed', 262_144],
]);

export function subscriptionPlanModelDetails(provider: ProviderView, agent: AgentKind, model: ModelImageInputCatalogModel) {
  const candidate = resolveSubscriptionPlanPreset(provider, agent, model);
  if (candidate === undefined) return undefined;
  const routing = provider.routing[agent];
  const route = model.route ?? model.userModelConfig?.route;
  const miniMaxPlan = candidate?.miniMax && routing && miniMaxPlanModelMetadata(model.id, provider.auth.oauth, route ?? {
    baseUrl: routing.upstream, wireProtocol: routing.wireProtocol ?? defaultWireProtocol(agent), requestPath: routing.requestPath,
  });
  const declared = candidate?.miniMax
    ? miniMaxPlan ? catalogModelMetadata(model) : undefined
    : candidate?.runtime.models.find(item => item.id === model.id);
  const reported = miniMaxPlan ? undefined : model.userModelConfig?.discoveredMetadata;
  const configuredWindow = model.userModelConfig?.contextWindow === undefined ? undefined : model.contextWindow;
  const planWindow = declared?.contextWindow !== undefined && model.contextWindowVerified === true
    ? model.contextWindow : declared?.contextWindow;
  const isKimiCode = candidate?.preset.id === 'moonshot-kimi-code';
  const kimiProductMax = isKimiCode ? kimiCodeMaxContext.get(model.id) : undefined;
  const baseline = miniMaxPlan ? model.imageInputDefault : undefined;
  return {
    contextWindow: configuredWindow ?? reported?.contextWindow ?? planWindow,
    contextWindowMax: reported?.contextWindowMax ?? kimiProductMax ?? declared?.contextWindowMax,
    maxOutput: reported?.maxOutputTokens ?? (isKimiCode ? undefined : declared?.maxOutputTokens),
    imageInput: reported?.supportsImageInput ?? (kimiProductMax !== undefined ? true : declared?.supportsImageInput),
    imageInputBaseline: baseline
      ? baseline.supportsImageInput ?? baseline.modalities?.input.includes('image') ?? null
      : undefined,
    modalities: reported?.modalities ?? (kimiProductMax !== undefined ? {
      input: model.id === 'k3-256k' ? ['text', 'image'] : ['text', 'image', 'video'], output: [],
    } : declared?.modalities),
    fast: reported?.supportsFastMode ?? declared?.supportsFastMode,
    ultrafast: model.userModelConfig?.supportsUltrafastMode,
  };
}
