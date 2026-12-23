import type { AgentKind, CatalogModel, ProviderView } from '@cindy/model-providers';

import { resolveSubscriptionPlanPreset } from '../../../shared/subscriptionPlanRoute';

const kimiCodeMaxContext = new Map([
  ['k3.2-flash', 1_048_576], ['k3.1-pro', 1_048_576], ['k3.1-pro-highspeed', 1_048_576], ['k3', 1_048_576],
  ['k3-256k', 262_144], ['kimi-for-coding', 1_048_576], ['kimi-for-coding-highspeed', 262_144],
]);

export function subscriptionPlanModelDetails(provider: ProviderView, agent: AgentKind, model: CatalogModel) {
  const candidate = resolveSubscriptionPlanPreset(provider, agent, model);
  if (candidate === undefined) return undefined;
  const declared = candidate && !candidate.miniMax
    ? candidate.runtime.models.find(item => item.id === model.id)
    : undefined;
  const reported = model.userModelConfig?.discoveredMetadata;
  const configuredWindow = model.userModelConfig?.contextWindow === undefined ? undefined : model.contextWindow;
  const planWindow = declared?.contextWindow !== undefined && model.contextWindowVerified === true
    ? model.contextWindow : declared?.contextWindow;
  const isKimiCode = candidate?.preset.id === 'moonshot-kimi-code';
  const kimiProductMax = isKimiCode ? kimiCodeMaxContext.get(model.id) : undefined;
  return {
    contextWindow: configuredWindow ?? reported?.contextWindow ?? planWindow,
    contextWindowMax: reported?.contextWindowMax ?? kimiProductMax ?? declared?.contextWindowMax,
    maxOutput: reported?.maxOutputTokens ?? (isKimiCode ? undefined : declared?.maxOutputTokens),
    imageInput: reported?.supportsImageInput ?? (kimiProductMax !== undefined ? true : declared?.supportsImageInput),
    modalities: reported?.modalities ?? (kimiProductMax !== undefined ? {
      input: model.id === 'k3-256k' ? ['text', 'image'] : ['text', 'image', 'video'], output: [],
    } : declared?.modalities),
    fast: reported?.supportsFastMode ?? declared?.supportsFastMode,
    ultrafast: model.userModelConfig?.supportsUltrafastMode,
  };
}
