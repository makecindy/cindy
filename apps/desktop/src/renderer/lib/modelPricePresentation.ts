import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { modelPricePresentation, type ModelPricePresentation } from '@/lib/modelPriceFormat';

import { getModel, isByokProviderId, type ProviderView } from '@cindy/model-providers';

import { effectiveGatewayModelCost, getModelPriceQuote, modelCostQuote } from '../../shared/modelPriceQuote';
import type { ModelPricingCatalog } from '../../shared/regionalMoney';

export interface ModelPricePresentationInput {
  providerId: string | null;
  modelId: string;
  agent: AgentKind | null;
  providers: ProviderView[];
  gatewayPricing: ModelPricingCatalog | null;
  referencePricing: ModelPricingCatalog | null;
}

export function resolveModelPricePresentation({
  providerId,
  modelId,
  agent,
  providers,
  gatewayPricing,
  referencePricing,
}: ModelPricePresentationInput): ModelPricePresentation | null {
  const pricing = providerId === 'xd' ? gatewayPricing : referencePricing;
  const pricedAs = providers.find((item) => item.id === providerId)?.subscriptionPool ?? providerId;
  const quote = getModelPriceQuote(pricing, pricedAs, modelId, agent ?? undefined);
  if (providerId === 'xd' && (!quote || quote.source === 'gateway')) {
    if (!quote && gatewayPricing == null) return null;
    const provider = providers.find((item) => item.id === providerId);
    const effectiveCost = provider && agent ? getModel(provider, modelId, agent)?.cost : undefined;
    return modelPricePresentation(quote ?? null, effectiveCost);
  }
  const media = providerId !== null && isByokProviderId(providerId)
    ? providers.find(item => item.id === providerId)?.byokMediaModels?.find(model => model.id === modelId) : undefined;
  if (providerId !== null && media) {
    const cost = effectiveGatewayModelCost({ ...media, outputCostPerToken: media.inputCostPerToken });
    const listCost = effectiveGatewayModelCost({ ...media, outputCostPerToken: media.inputCostPerToken, costDiscount: undefined });
    const published = media.currency && listCost ? modelCostQuote(providerId, { ...media, cost: listCost }) : undefined;
    return published ? modelPricePresentation({ ...published, currency: media.currency!, approximate: false }, cost) : null;
  }
  if (agent === null && isByokProviderId(providerId)) {
    const model = providers.find(item => item.id === providerId)?.byokPluginModels?.find(model => model.id === modelId);
    const publishedQuote = model?.currency ? modelCostQuote(providerId, model) : undefined;
    const displayQuote = publishedQuote && model?.currency
      ? { ...publishedQuote, currency: model.currency, approximate: false }
      : quote?.approximate ? { ...quote, approximate: false } : quote ?? null;
    return modelPricePresentation(displayQuote, model?.cost);
  }
  if (!quote) return null;
  const displayQuote = quote.approximate ? { ...quote, approximate: false } : quote;
  const provider =
    isByokProviderId(providerId) && quote.source === 'provider-reference'
      ? providers.find((item) => item.id === providerId)
      : undefined;
  const effectiveCost = provider && agent ? getModel(provider, modelId, agent)?.cost : undefined;
  return modelPricePresentation(displayQuote, effectiveCost);
}
