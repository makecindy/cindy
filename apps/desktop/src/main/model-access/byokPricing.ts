import type { ByokProvider } from '@cindy/model-providers';
import { gatewayModelPriceQuote, modelPricingKey } from '../../shared/modelPriceQuote.js';
import type { ModelPricingCatalog } from '../../shared/regionalMoney.js';

let pricing: ModelPricingCatalog = {};

export function buildByokPricing(providers: readonly ByokProvider[]): ModelPricingCatalog {
  const result: ModelPricingCatalog = {};
  for (const provider of providers) {
    const quotes = (result[provider.id] = {} as ModelPricingCatalog[string]);
    for (const model of provider.mediaModels ?? []) {
      if (!model.currency || !model.inputCostPerToken) continue;
      const unit = model.inputCostPerToken * 1_000_000;
      quotes[modelPricingKey(model.id)] = {
        modelId: model.id, providerId: provider.id, source: 'provider-reference', approximate: true,
        currency: model.currency, inputPerMtok: unit, outputPerMtok: unit, costDiscount: model.costDiscount,
      };
    }
    for (const model of provider.models) {
      if (!model.currency) continue;
      const quote = gatewayModelPriceQuote(
        model,
        model.currency,
        false,
        {
          allowFreeModel: true,
          includeThresholdBaseline: true,
        },
      );
      if (!quote) continue;
      for (const agent of model.agents ?? []) {
        quotes[modelPricingKey(model.id, agent)] = {
          ...quote,
          providerId: provider.id,
          source: 'provider-reference',
          approximate: true,
        };
      }
    }
  }
  return result;
}

export function setByokPricing(value: ModelPricingCatalog): void {
  pricing = value;
}
export function getByokPricing(): ModelPricingCatalog {
  return structuredClone(pricing);
}
