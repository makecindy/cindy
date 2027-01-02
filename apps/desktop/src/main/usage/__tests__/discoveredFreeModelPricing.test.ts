import { describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, mergeDiscoveredRuntimeModels, parseModelsListResponse } from '@cindy/model-providers';
import { getModelPriceQuote } from '../../../shared/modelPriceQuote.js';
import { getReferenceModelPricing } from '../referenceModelPricingCore.js';

vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => BUNDLED_CATALOG }));
vi.mock('../ledgerCurrency.js', () => ({ currentLedgerCurrency: () => 'USD' }));
vi.mock('../modelPriceOverrideStore.js', () => ({
  applyModelPriceOverrides: (pricing: unknown) => pricing,
  mergeStoredModelPriceOverride: vi.fn(),
  readModelPriceOverridesSnapshot: vi.fn(),
}));

describe('reference pricing for discovered free models', () => {
  it.each([
    ['https://opencode.ai/zen/v1', 'big-pickle'],
    ['https://ai-gateway.vercel.sh/v1', 'recursive/flint-v1.1'],
    ['https://ai-gateway.vercel.sh/v1', 'reflection/beam-contributor'],
    ['https://ai-gateway.vercel.sh/v1', 'stealth/glyph-cluster'],
  ])('quotes a confirmed zero tariff for %s / %s only from its official route', (baseUrl, id) => {
    const record = { id, type: baseUrl.includes('vercel') ? 'language' : 'chat',
      pricing: { input: '0', output: '0' },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    };
    const discovered = parseModelsListResponse({ data: [record] }, baseUrl + '/models')!;
    const models = mergeDiscoveredRuntimeModels([], discovered);
    const official = buildUserProvider({ id: 'official', name: 'Official', runtimes: { pi: { baseUrl, models } } });
    const relay = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: { pi: {
      baseUrl: 'https://relay.example/v1', models,
    } } });
    const alternateList = buildUserProvider({ id: 'alternate-list', name: 'Alternate', runtimes: { pi: {
      baseUrl, modelsUrl: 'https://relay.example/v1/models', models,
    } } });
    const pricing = getReferenceModelPricing({ providers: [official, relay, alternateList] });
    expect(getModelPriceQuote(pricing, 'official', id, 'pi')).toMatchObject({ inputPerMtok: 0, outputPerMtok: 0 });
    expect(getModelPriceQuote(pricing, 'relay', id, 'pi')).toBeUndefined();
    expect(getModelPriceQuote(pricing, 'alternate-list', id, 'pi')).toBeUndefined();
  });
});
