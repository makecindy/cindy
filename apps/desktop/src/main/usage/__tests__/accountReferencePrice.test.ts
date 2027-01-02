import { setActiveLedgerCurrency, __resetActiveLedgerCurrencyForTesting } from '../ledgerCurrency.js';
import { applyModelPriceOverrides, readModelPriceOverrideView } from '../modelPriceOverrideStore.js';
import { resolveTurnCost } from '../turnCostCalculator.js';
import { describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_CATALOG,
  buildUserProvider,
  mergeDiscoveredRuntimeModels,
  parseModelsListResponse,
  providerPresetOAuth,
  providerPresetOAuthRuntimes,
} from '@cindy/model-providers';
import { providerReferencePriceQuote, getModelPriceQuote, modelPricingKey } from '../../../shared/modelPriceQuote.js';
import { resolveSubscriptionPlanPreset } from '../../../shared/subscriptionPlanRoute.js';

const accountCatalog = { ...BUNDLED_CATALOG, providers: [buildUserProvider({
    id: 'openai-account', name: 'Account', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [{ id: 'gpt-5.6-luna', name: 'Luna' }] } },
  }), {
    ...BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!,
    id: 'openai-sub-fixture', subscriptionPool: 'openai' as const,
  }, buildUserProvider({ id: 'router-account', name: 'Router', runtimes: {
    pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat', models: [
      { id: 'aion-labs/aion-3.0-mini', name: 'Aion' },
      { id: 'new/model', name: 'New', discoveredCost: { input: 0, output: 0.5 } },
    ] },
  } }), buildUserProvider({
    id: 'openrouter-oauth', name: 'OpenRouter',
    auth: { method: 'oauth', oauth: { authorizeUrl: 'https://openrouter.ai/auth', tokenUrl: 'https://openrouter.ai/api/v1/auth/keys', clientId: 'cindy', scopes: '' } },
    runtimes: { pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat', models: [
      { id: 'oauth/new', name: 'OAuth New', discoveredCost: { input: 0.1, output: 0.2 } },
    ] } },
  }), ...['mimo-account', 'mimo-second'].map(id => buildUserProvider({
    id, name: 'MiMo', runtimes: Object.fromEntries(
      (['claude-code', 'codex', 'pi'] as const).map(agent => [agent, {
        baseUrl: `https://token-plan-cn.xiaomimimo.com/${agent === 'claude-code' ? 'anthropic' : 'v1'}`,
        wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-chat',
        catalogPresetId: 'xiaomi-mimo-token-plan-cn',
        models: [{ id: 'mimo-v2.6-pro', name: 'MiMo' }],
      }]),
    ),
  })), ...(['claude', 'xai'] as const).map(native => {
    const provider = buildUserProvider({
      id: `${native}-account`, name: 'Account', auth: { method: 'oauth', native }, runtimes: {},
    });
    if (native === 'claude') provider.models.codex = [{ id: 'claude-sonnet-4-6', name: 'Sonnet', contextWindow: 200000, efforts: [], defaultEffort: null }];
    return provider;
  })] };

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => accountCatalog,
}));
vi.mock('../modelPriceOverrideStore.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelPriceOverrideStore.js')>(),
  applyModelPriceOverrides: vi.fn((pricing: unknown) => pricing),
  mergeStoredModelPriceOverride: vi.fn(),
  readModelPriceOverridesSnapshot: vi.fn(),
}));

import { accountReferencePriceQuote } from '../accountReferencePrice.js';
import { BrowserWindow } from 'electron';
import type { CatalogModel } from '@cindy/model-providers';
import { projectSubscriptionPoolCatalog } from '../../maker-host/subscriptionPoolCatalog.js';
import {
  broadcastReferenceModelPricing, followReferenceModelPricingAfterProviderChange,
  getReferenceModelPricing, getCodexProviderSubscriptionValuePrice, REFERENCE_MODEL_PRICING_CHANGED_CHANNEL,
  setReferencePricingDisplayProviders,
} from '../referenceModelPricing.js';

describe('independent subscription account reference prices', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)(
    'resolves MiMo %s prices through the preset while retaining account ownership', (agent) => {
      const model = 'mimo-v2.6-pro';
      const base = providerReferencePriceQuote('xiaomi-mimo-token-plan-cn', model,
        BUNDLED_CATALOG.modelRegistry, { agent, officialOnly: true });
      expect(base).toBeDefined();
      const own = { ...base!, providerId: 'mimo-account', source: 'user-override' as const,
        inputPerMtok: 123, outputPerMtok: 456 };
      const pricing = { 'mimo-account': { [modelPricingKey(model, agent)]: own } };
      expect(getCodexProviderSubscriptionValuePrice('mimo-account', model, {}, undefined, undefined, agent))
        .toEqual({ ...base, providerId: 'mimo-account', modelId: model });
      expect(getCodexProviderSubscriptionValuePrice('mimo-account', model, pricing, undefined, undefined, agent))
        .toEqual(own);
      expect(getCodexProviderSubscriptionValuePrice('mimo-second', model, pricing, undefined, undefined, agent))
        .toEqual({ ...base, providerId: 'mimo-second', modelId: model });
      expect(getCodexProviderSubscriptionValuePrice('mimo-account', 'unknown-model', {}, undefined, undefined, agent))
        .toBeUndefined();
    },
  );
  it('publishes imported and discovered BYOK prices under the actual connection and engine', () => {
    const pricing = getReferenceModelPricing();
    expect(getModelPriceQuote(pricing, 'router-account', 'aion-labs/aion-3.0-mini', 'pi'))
      .toMatchObject({ currency: 'USD', source: 'provider-reference', inputPerMtok: 0.7, outputPerMtok: 1.4 });
    expect(getModelPriceQuote(pricing, 'router-account', 'new/model', 'pi'))
      .toMatchObject({ inputPerMtok: 0, outputPerMtok: 0.5 });
    const target = { providerId: 'router-account', agent: 'pi' as const, modelId: 'new/model' };
    expect(readModelPriceOverrideView(target, accountCatalog.modelRegistry).reference)
      .toEqual(getModelPriceQuote(pricing, target.providerId, target.modelId, target.agent));
    expect(readModelPriceOverrideView({ ...target, agent: 'codex' }, accountCatalog.modelRegistry).reference)
      .toBeNull();
    expect(getModelPriceQuote(pricing, 'another-account', 'new/model', 'pi')).toBeUndefined();
    expect(getModelPriceQuote(pricing, 'router-account', 'new/model', 'codex')).toBeUndefined();
    expect(getModelPriceQuote(pricing, 'openrouter-oauth', 'oauth/new', 'pi'))
      .toMatchObject({ inputPerMtok: 0.1, outputPerMtok: 0.2, source: 'provider-reference' });
  });
  it.each([
    ['claude', 'anthropic', 'claude-sonnet-4-6'],
    ['xai', 'xai', 'xai/grok-4.6'],
  ])('shares %s public tariffs without changing account attribution', (native, publicId, modelId) => {
    const options = { agent: 'codex' as const, at: '2026-09-09' };
    const base = providerReferencePriceQuote(publicId, modelId, BUNDLED_CATALOG.modelRegistry, options);
    expect(base).toBeDefined();
    const actual = accountReferencePriceQuote(`${native}-account`, modelId, BUNDLED_CATALOG.modelRegistry, options);
    expect(actual).toEqual({ ...base, providerId: `${native}-account`, modelId });
    expect(getCodexProviderSubscriptionValuePrice(`${native}-account`, modelId, {}, options.at)).toEqual(actual);
    expect(getModelPriceQuote(getReferenceModelPricing(), `${native}-account`, modelId, 'codex')).toMatchObject({
      providerId: `${native}-account`, modelId, source: 'provider-reference',
    });
  });
  it('shares historical public tariffs without changing account attribution', () => {
    const options = { agent: 'codex' as const, at: '2026-09-09' };
    const base = providerReferencePriceQuote('openai', 'gpt-5.6-luna', BUNDLED_CATALOG.modelRegistry, options);
    expect(base).toBeDefined();
    const actual = accountReferencePriceQuote('openai-account', 'gpt-5.6-luna', BUNDLED_CATALOG.modelRegistry, options);
    expect(actual).toEqual({ ...base, providerId: 'openai-account' });
    expect(getCodexProviderSubscriptionValuePrice('openai-account', 'gpt-5.6-luna', {}, options.at)).toEqual(actual);
    expect(getCodexProviderSubscriptionValuePrice('openai-sub-fixture', 'gpt-5.6-luna', {}, options.at))
      .toEqual({ ...base, providerId: 'openai-sub-fixture' });
    expect(accountReferencePriceQuote('unrelated', 'gpt-5.6-luna', BUNDLED_CATALOG.modelRegistry, options)).toBeUndefined();
  });
  it('publishes distinct model keys for Codex and Pi without borrowing default account overrides', () => {
    const pricing = getReferenceModelPricing();
    for (const [agent, model] of [['codex', 'gpt-5.6-luna'], ['pi', 'chatgpt/gpt-5.6-luna']] as const) {
      expect(getModelPriceQuote(pricing, 'openai-account', model, agent)).toMatchObject({
        providerId: 'openai-account', modelId: model, source: 'provider-reference',
      });
    }
  });
});

it.each(['pi', 'claude-code'] as const)('uses account overrides before public prices for %s', (agent) => {
  for (const [native, publicId, model] of [
    ['claude', 'anthropic', 'claude-sonnet-4-6'], ['xai', 'xai', 'xai/grok-4.6'],
  ]) {
    const providerId = `${native}-account`;
    const key = modelPricingKey(model, agent);
    const own = { providerId, modelId: model, currency: 'USD' as const,
      source: 'user-override' as const, approximate: false, inputPerMtok: 123, outputPerMtok: 456 };
    expect(getCodexProviderSubscriptionValuePrice(providerId, model, {
      [providerId]: { [key]: own },
      [publicId]: { [key]: { ...own, providerId: publicId, inputPerMtok: 999 } },
    }, undefined, undefined, agent)).toEqual(own);
    const base = providerReferencePriceQuote(publicId, model, BUNDLED_CATALOG.modelRegistry, { agent });
    expect(base).toBeDefined();
    expect(getCodexProviderSubscriptionValuePrice(providerId, model, {}, undefined, undefined, agent))
      .toEqual({ ...base, providerId, modelId: model });
  }
});

it('values subscriptions from manufacturer prices even when the supplier publishes a different tariff', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const entry = registry.models.find(model => model.id === 'openai/gpt-5.6-luna')!;
  const route = entry.routes[0];
  const original = route.referencePrices;
  const official = registry.baseModels!.find(model => model.id === entry.modelRef)!.referencePriceGroups![0].prices;
  try {
    route.referencePrices = official.map(price => ({ ...price, inputPerMtok: 999, cacheWritePerMtok: undefined }));
    expect(accountReferencePriceQuote('openai-account', 'gpt-5.6-luna', registry)?.inputPerMtok).toBe(999);
    for (const agent of ['codex', 'claude-code', 'pi'] as const) {
      expect(getCodexProviderSubscriptionValuePrice('openai-account', 'gpt-5.6-luna', {}, '2026-09-11', undefined, agent))
        .toMatchObject({ inputPerMtok: 0.2, cacheCreatePerMtok: 0.25, providerId: 'openai-account' });
    }
    expect(getCodexProviderSubscriptionValuePrice('xd', 'openai/gpt-5.6-luna', {})).toBeUndefined();
  } finally {
    if (original === undefined) delete route.referencePrices;
    else route.referencePrices = original;
  }
});

it('resolves the reference catalog for a historical day with route tariffs', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const route = registry.models.find(model => model.id === 'openai/gpt-5.6-luna')!.routes[0];
  const original = route.referencePrices;
  const source = { kind: 'provider-official' as const, url: 'https://example.com', verifiedAt: '2026-01-01' };
  try {
    route.referencePrices = [
      { currency: 'USD', variant: 'standard', inputPerMtok: 111, outputPerMtok: 1,
        effectiveFrom: '2026-01-01', effectiveUntil: '2026-06-01', source },
      { currency: 'USD', variant: 'standard', inputPerMtok: 222, outputPerMtok: 1,
        effectiveFrom: '2026-06-01', effectiveUntil: '2026-08-01', source },
    ];
    const quote = (at?: string) => getModelPriceQuote(getReferenceModelPricing({ at }), 'openai', 'gpt-5.6-luna');
    expect(quote('2026-03-01')?.inputPerMtok).toBe(111);
    expect(quote('2026-07-01')?.inputPerMtok).toBe(222);
    expect(quote('2025-12-01')).toBeUndefined();
    expect(quote()).toBeUndefined();
    expect(getModelPriceQuote(getReferenceModelPricing({ at: '2026-07-15' }), 'openai-account', 'gpt-5.6-luna', 'codex'))
      .toMatchObject({ providerId: 'openai-account', inputPerMtok: 1 });
  } finally {
    if (original === undefined) delete route.referencePrices;
    else route.referencePrices = original;
  }
});

it('quotes models added by an account\'s own discovery, once per burst and only when prices change', async () => {
  const sent: Array<Record<string, Record<string, unknown>>> = [];
  const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([{
    isDestroyed: () => false,
    webContents: { send: (channel: string, pricing: never) => {
      if (channel === REFERENCE_MODEL_PRICING_CHANGED_CHANNEL) sent.push(pricing);
    } },
  } as never]);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const known = accountCatalog.providers.find(provider => provider.id === 'openai-account')!.models.codex![0]!;
  let discovered: CatalogModel[] = [];
  setReferencePricingDisplayProviders(() => projectSubscriptionPoolCatalog(accountCatalog, {
    readPool: () => ({ legacyCodexAccounts: { 'openai-account': 'pool-account' }, accounts: [{ id: 'pool-account' }] }) as never,
    codexAccountState: () => ({ authenticated: true }),
    readSubscriptionPoolCodexModels: providerId => providerId === 'openai-account' ? discovered : null,
    getActiveCatalogWithCodexModels: models => ({ ...accountCatalog, providers: [{
      ...accountCatalog.providers[0]!, id: 'openai', models: { codex: [...models] },
    }] }),
    readSubscriptionPoolClaudeModels: () => null,
    getActiveCatalogWithClaudeModels: () => accountCatalog,
    readMergedProviderAccount: () => undefined,
    accountProviderId: () => 'openai-account',
    readProviderBoundAccountIds: () => new Set<string>(),
  }, true).providers);
  const key = modelPricingKey('gpt-5.6-sol', 'codex');
  try {
    broadcastReferenceModelPricing();
    expect(sent).toHaveLength(1);
    expect(sent[0]['openai-account'][modelPricingKey(known.id, 'codex')]).toBeDefined();
    expect(sent[0]['openai-account'][key]).toBeUndefined();

    followReferenceModelPricingAfterProviderChange();
    await tick();
    expect(sent).toHaveLength(1);

    discovered = [{ ...known, id: 'gpt-5.6-sol', name: 'Sol' }];
    expect(getReferenceModelPricing()['openai-account'][key]).toBeUndefined();
    for (let i = 0; i < 5; i++) followReferenceModelPricingAfterProviderChange();
    expect(sent).toHaveLength(1);
    await tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]['openai-account'][key]).toMatchObject({ providerId: 'openai-account', modelId: 'gpt-5.6-sol' });

    await tick();
    expect(sent).toHaveLength(2);
  } finally {
    setReferencePricingDisplayProviders(null);
    windows.mockRestore();
  }
});

it('keeps a failing window or account read inside the deferred follow-up', async () => {
  const received: unknown[] = [];
  const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([
    { isDestroyed: () => false, webContents: { send: () => { throw new Error('Object has been destroyed'); } } },
    { isDestroyed: () => false, webContents: { send: (_channel: string, pricing: unknown) => received.push(pricing) } },
  ] as never);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const account = accountCatalog.providers.find(provider => provider.id === 'openai-account')!;
  const before = account.models.codex!;
  try {
    broadcastReferenceModelPricing();
    expect(received).toHaveLength(1);

    account.models.codex = [...before, { ...before[0]!, id: 'gpt-5.6-sol', name: 'Sol' }];
    followReferenceModelPricingAfterProviderChange();
    await tick();
    expect(received).toHaveLength(2);

    setReferencePricingDisplayProviders(() => { throw new Error('pool unreadable'); });
    followReferenceModelPricingAfterProviderChange();
    await tick();
    expect(received).toHaveLength(2);
  } finally {
    account.models.codex = before;
    setReferencePricingDisplayProviders(null);
    windows.mockRestore();
  }
});

describe('API-key preset reference prices and static cost precedence', () => {
  const geminiAccount = buildUserProvider({
    id: 'gemini-work',
    name: 'Gemini Work',
    runtimes: {
      pi: {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        catalogPresetId: 'google-gemini-api',
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', api: 'google-generative-ai' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', api: 'google-generative-ai' },
          { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview', api: 'google-generative-ai' },
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', api: 'google-generative-ai' },
        ],
      },
    },
  });
  const openaiApiAccount = buildUserProvider({
    id: 'openai-api-work',
    name: 'OpenAI API Work',
    runtimes: {
      codex: {
        baseUrl: 'https://api.openai.com/v1',
        catalogPresetId: 'openai-api',
        models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }],
      },
    },
  });
  const xaiApiAccount = buildUserProvider({
    id: 'xai-api-work',
    name: 'xAI API Work',
    runtimes: {
      pi: {
        baseUrl: 'https://api.x.ai/v1',
        wireProtocol: 'openai-responses',
        catalogPresetId: 'xai-api',
        models: [{ id: 'grok-4.7', name: 'Grok 4.7' }],
      },
    },
  });
  const openrouterGemini = buildUserProvider({
    id: 'openrouter-work',
    name: 'OpenRouter Work',
    runtimes: {
      pi: {
        baseUrl: 'https://openrouter.ai/api/v1',
        wireProtocol: 'openai-chat',
        models: [{ id: 'google/gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' }],
      },
    },
  });
  it.each(['USD', 'CNY'] as const)(
    'preserves the Kimi CN tariff on a %s account', async (currency) => {
      const realStore = await vi.importActual<typeof import('../modelPriceOverrideStore.js')>('../modelPriceOverrideStore.js');
      vi.mocked(applyModelPriceOverrides).mockImplementationOnce(realStore.applyModelPriceOverrides);
      setActiveLedgerCurrency(currency);
      try {
        const provider = buildUserProvider({ id: 'moonshot-kimi-cn', name: 'Kimi', runtimes: { pi: {
          baseUrl: 'https://api.moonshot.cn/v1', wireProtocol: 'openai-chat', catalogPresetId: 'moonshot-kimi-cn',
          models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }],
        } } });
        const pricing = getReferenceModelPricing({ at: '2026-11-20', providers: [provider], overrides: {} });
        const target = { providerId: provider.id, agent: 'pi' as const, modelId: 'kimi-k3.1-pro' };
        expect(readModelPriceOverrideView(target, BUNDLED_CATALOG.modelRegistry, provider)).toMatchObject({
          reference: { currency: 'CNY', inputPerMtok: 13 },
          effective: { currency: 'CNY', inputPerMtok: 13 },
          allowedCurrencies: currency === 'USD' ? ['USD'] : ['USD', 'CNY'],
        });
        expect(resolveTurnCost({
          agent: 'pi', rawModel: 'kimi-k3.1-pro', pricing,
          tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
          context: { providerId: provider.id, billingRoute: 'provider-api', region: 'global' },
        })).toMatchObject({ source: 'reference', money: { currency: 'CNY', amount: 13, kind: 'value-estimate' } });
      } finally {
        __resetActiveLedgerCurrencyForTesting();
      }
    },
  );
  it.each([
    ['https://api.deepseek.com/v1', undefined],
    ['https://api.deepseek.com', '/chat/completions'],
    ['https://api.deepseek.com/v1/', '/chat/completions'],
  ] as const)('estimates cached DeepSeek tokens on the official route %s %s', (baseUrl, requestPath) => {
    for (const currentModel of ['deepseek-v4-pro', 'deepseek-flash']) {
      const provider = buildUserProvider({ id: 'deepseek', name: 'DeepSeek', runtimes: { pi: {
        baseUrl, wireProtocol: 'openai-chat', requestPath, catalogPresetId: 'deepseek',
        models: [{ id: currentModel, name: currentModel }],
      } } });
      const pricing = getReferenceModelPricing({ at: '2026-11-20', providers: [provider] });
      for (const sdkCostDelta of [1.32, undefined]) {
        expect(resolveTurnCost({
          agent: 'pi', rawModel: 'deepseek-v4-pro', sdkCostDelta, pricing,
          tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheCreateTokens: 0 },
          context: { providerId: 'deepseek', billingRoute: 'provider-api', region: 'global' },
        })).toMatchObject({ source: 'reference', money: { amount: 0.044, currency: 'USD', kind: 'value-estimate' } });
      }
    }
  });
  it('uses the model endpoint without the runtime relay path when estimating a DeepSeek turn', () => {
    const provider = buildUserProvider({ id: 'deepseek', name: 'DeepSeek', runtimes: { pi: {
      baseUrl: 'https://relay.example/v1', requestPath: '/relay', catalogPresetId: 'deepseek',
      models: [{ id: 'deepseek-v4-pro', name: 'Pro', route: { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat' } }],
    } } });
    const pricing = getReferenceModelPricing({ at: '2026-11-20', providers: [provider] });
    for (const sdkCostDelta of [1.32, undefined]) {
      expect(resolveTurnCost({
        agent: 'pi', rawModel: 'deepseek-v4-pro', sdkCostDelta, pricing,
        tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheCreateTokens: 0 },
        context: { providerId: provider.id, billingRoute: 'provider-api', region: 'global' },
      })).toMatchObject({ source: 'reference', money: { amount: 0.044, currency: 'USD', kind: 'value-estimate' } });
    }
  });

  it('merges a removed model’s output override onto the historical day’s verified input price', async () => {
    const realStore = await vi.importActual<typeof import('../modelPriceOverrideStore.js')>('../modelPriceOverrideStore.js');
    vi.mocked(applyModelPriceOverrides).mockImplementationOnce(realStore.applyModelPriceOverrides);
    const provider = buildUserProvider({ id: 'deepseek', name: 'DeepSeek', runtimes: { pi: {
      baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat', catalogPresetId: 'deepseek',
      models: [{ id: 'deepseek-flash', name: 'Flash' }],
    } } });
    accountCatalog.providers.push(provider);
    try {
      const record = { providerId: provider.id, modelId: 'deepseek-v4-pro', agent: 'pi' as const,
        updatedAt: '2026-08-10', values: { outputPerMtok: 2 }, baseReference: {
          currency: 'USD' as const, inputPerMtok: 0.435, outputPerMtok: 0.87,
          cacheReadPerMtok: 0.003625, cacheCreatePerMtok: null,
        } };
      const pricing = getReferenceModelPricing({ at: '2026-11-20', overrides: { [realStore.__testing.overrideKey(record)]: record } });
      expect(getModelPriceQuote(pricing, provider.id, record.modelId, 'pi')).toMatchObject({
        inputPerMtok: 1.32, outputPerMtok: 2, cacheReadPerMtok: 0.044, source: 'user-override',
      });
    } finally {
      accountCatalog.providers.pop();
    }
  });

  it('prices removed DeepSeek models only on an official historical route', () => {
    const runtime = { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat' as const,
      catalogPresetId: 'deepseek', models: [{ id: 'deepseek-flash', name: 'Flash' }] };
    const relay = { ...runtime, baseUrl: 'https://relay.example/v1' };
    const project = (runtimes: Parameters<typeof buildUserProvider>[0]['runtimes']) =>
      getReferenceModelPricing({ at: '2026-11-20', providers: [buildUserProvider({
        id: 'deepseek', name: 'DeepSeek', runtimes,
      })] });
    const model = 'deepseek-v4-pro';
    const expected = { inputPerMtok: 1.32, outputPerMtok: 3.96 };
    const official = project({ pi: runtime });
    expect(getModelPriceQuote(official, 'deepseek', model, 'pi')).toMatchObject(expected);
    expect(getModelPriceQuote(official, 'deepseek', model)).toMatchObject(expected);
    const mixed = project({ pi: runtime, codex: relay });
    expect(getModelPriceQuote(mixed, 'deepseek', model, 'pi')).toMatchObject(expected);
    expect(getModelPriceQuote(mixed, 'deepseek', model, 'codex')).toBeUndefined();
    expect(getModelPriceQuote(mixed, 'deepseek', model)).toBeUndefined();
    expect(getModelPriceQuote(project({ pi: { ...runtime, requestPath: '/custom' } }), 'deepseek', model, 'pi')).toBeUndefined();
  });
  it('retains removed Gemini models on the declared native endpoint until the tariff expires', () => {
    const provider = buildUserProvider({ id: 'google-gemini-api', name: 'Native', runtimes: { pi: {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai',
      models: [{ id: 'gemini-4-carbon', name: 'Carbon' }],
    } } });
    const quote = (at: string) => getModelPriceQuote(getReferenceModelPricing({ at, providers: [provider] }),
      provider.id, 'gemini-2.5-pro', 'pi');
    expect(quote('2026-11-20')).toMatchObject({ inputPerMtok: 1.25, outputPerMtok: 10 });
    expect(quote('2026-12-01')).toBeUndefined();
  });
  it.each([true, false])('keeps relay estimates local when a discovered price is present: %s', hasCost => {
    const relay = buildUserProvider({ id: 'openai-api', name: 'Relay', runtimes: { pi: {
      baseUrl: 'https://relay.example/v1', catalogPresetId: 'openai-api',
      models: [{ id: 'gpt-6.2-sol', name: 'Sol', ...(hasCost ? { discoveredCost: { input: 0.5, output: 1 } } : {}) }],
    } } });
    const pricing = getReferenceModelPricing({ at: '2026-11-20', providers: [relay] });
    const quote = getModelPriceQuote(pricing, relay.id, 'gpt-6.2-sol', 'pi');
    if (hasCost) expect(quote).toMatchObject({ inputPerMtok: 0.5, outputPerMtok: 1 });
    else expect(quote).toBeUndefined();
  });
  it.each([
    { wireProtocol: 'openai-responses' as const, requestPath: '/custom' },
    { wireProtocol: 'anthropic-messages' as const },
  ])('preserves discovered prices on a custom request path or protocol', route => {
    const account = buildUserProvider({ id: 'custom-openai', name: 'Custom', runtimes: { pi: {
      baseUrl: 'https://api.openai.com/v1', catalogPresetId: 'openai-api',
      models: [{ id: 'gpt-6.2-sol', name: 'Sol', api: route.wireProtocol,
        route: { baseUrl: 'https://api.openai.com/v1', ...route }, discoveredCost: { input: 0.5, output: 1 } }],
    } } });
    const pricing = getReferenceModelPricing({ at: '2026-11-20', providers: [account] });
    expect(getModelPriceQuote(pricing, account.id, 'gpt-6.2-sol', 'pi')).toMatchObject({ inputPerMtok: 0.5, outputPerMtok: 1 });
  });
  const constructorIdAccount = buildUserProvider({
    id: 'constructor',
    name: 'Constructor',
    runtimes: {
      pi: {
        baseUrl: 'https://openrouter.ai/api/v1',
        wireProtocol: 'openai-chat',
        models: [{ id: 'new/model', name: 'New', discoveredCost: { input: 0.4, output: 1.6 } }],
      },
    },
  });

  it('prefers dated, tiered Registry tariffs over static model.cost on custom API-key accounts', () => {
    expect(geminiAccount.models.pi?.find(m => m.id === 'gemini-4-carbon')?.cost).toMatchObject({ input: 2, output: 10 });
    expect(geminiAccount.models.pi?.find(m => m.id === 'gemini-2.5-pro')?.cost).toMatchObject({ input: 1.25, output: 10 });
    const providers = [geminiAccount, openaiApiAccount, xaiApiAccount, openrouterGemini, constructorIdAccount];
    const nov19 = getReferenceModelPricing({ at: '2026-11-19', providers });
    const nov20 = getReferenceModelPricing({ at: '2026-11-20', providers });
    const dec01 = getReferenceModelPricing({ at: '2026-12-01', providers });

    expect(getModelPriceQuote(nov20, 'gemini-work', 'gemini-4-neon', 'pi')).toMatchObject({
      providerId: 'gemini-work',
      currency: 'USD',
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.15,
      priority: { inputPerMtok: 5.4, outputPerMtok: 27, cacheReadPerMtok: 0.27 },
    });

    expect(getModelPriceQuote(nov20, 'gemini-work', 'gemini-4-carbon', 'pi')).toMatchObject({
      inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.1,
    });
    expect(getModelPriceQuote(dec01, 'gemini-work', 'gemini-4-carbon', 'pi')).toMatchObject({
      inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2,
    });

    expect(getModelPriceQuote(nov20, 'gemini-work', 'gemini-3.1-pro-preview', 'pi')?.inputTokenPriceBands).toEqual([
      expect.objectContaining({ minInputTokens: 0, maxInputTokens: 200001, inputPerMtok: 2, outputPerMtok: 12 }),
      expect.objectContaining({ minInputTokens: 200001, inputPerMtok: 4, outputPerMtok: 18 }),
    ]);

    expect(getModelPriceQuote(nov19, 'gemini-work', 'gemini-2.5-pro', 'pi')).toMatchObject({
      inputPerMtok: 1.25, outputPerMtok: 10,
    });
    expect(getModelPriceQuote(nov20, 'gemini-work', 'gemini-2.5-pro', 'pi')).toMatchObject({
      inputPerMtok: 1.25, outputPerMtok: 10,
    });
    expect(getModelPriceQuote(dec01, 'gemini-work', 'gemini-2.5-pro', 'pi')).toBeUndefined();

    expect(getModelPriceQuote(nov20, 'openai-api-work', 'gpt-6.2-sol', 'codex')).toMatchObject({
      providerId: 'openai-api-work',
      currency: 'USD',
      inputPerMtok: 2,
      outputPerMtok: 10,
    });

    expect(getModelPriceQuote(nov20, 'xai-api-work', 'grok-4.7', 'pi')).toMatchObject({
      providerId: 'xai-api-work',
      modelId: 'grok-4.7',
      currency: 'USD',
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.5,
      priority: { inputPerMtok: 4, outputPerMtok: 12, cacheReadPerMtok: 1 },
    });

    expect(getModelPriceQuote(nov20, 'constructor', 'new/model', 'pi')).toMatchObject({
      providerId: 'constructor',
      modelId: 'new/model',
      inputPerMtok: 0.4,
      outputPerMtok: 1.6,
    });

    expect(getModelPriceQuote(nov20, 'openrouter-work', 'google/gemini-3.1-pro-preview', 'pi')).toMatchObject({
      providerId: 'openrouter-work',
      inputPerMtok: 2,
      outputPerMtok: 12,
      inputTokenPriceBands: [
        expect.objectContaining({ minInputTokens: 0, maxInputTokens: 200001, inputPerMtok: 2, outputPerMtok: 12 }),
        expect.objectContaining({ minInputTokens: 200001, inputPerMtok: 4, outputPerMtok: 18 }),
      ],
    });
  });

  it.each([
    ['USD', { k3: [3, 15], pro: [2, 10], highspeed: [4, 20] }],
    ['CNY', { k3: [20, 100], pro: [13, 68], highspeed: [26, 136] }],
  ] as const)('estimates Kimi Code plan prices from official Registry base models in %s without leaking Pi static costs', (currency, expected) => {
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'moonshot-kimi-code')!;
    const planModels = [
      { id: 'k3', name: 'K3' },
      { id: 'k3-256k', name: 'K3-256k' },
      { id: 'k3.1-pro', name: 'K3.1 Pro' },
      { id: 'k3.1-pro-highspeed', name: 'K3.1 Pro Highspeed' },
      { id: 'kimi-for-coding', name: 'Kimi K2.8 Preview' },
      { id: 'kimi-for-coding-highspeed', name: 'Kimi For Coding HighSpeed' },
    ];
    const provider = buildUserProvider({
      id: 'kimi-code-plan',
      name: 'Kimi Code',
      runtimes: {
        'claude-code': { ...preset.runtimes['claude-code']!, catalogPresetId: preset.id, models: planModels },
        codex: { ...preset.runtimes.codex!, catalogPresetId: preset.id, models: planModels },
        pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: planModels },
      },
    });
    expect(provider.models.pi?.find(m => m.id === 'k3-256k')?.cost).toMatchObject({ input: 0, output: 0 });
    expect(provider.models.pi?.find(m => m.id === 'kimi-for-coding-highspeed')?.cost).toMatchObject({ input: 1.9, output: 8 });

    setActiveLedgerCurrency(currency);
    try {
      const pricing = getReferenceModelPricing({ at: '2026-11-20', providers: [provider] });
      for (const agent of ['claude-code', 'codex', 'pi'] as const) {
        for (const [modelId, [inputPerMtok, outputPerMtok]] of [
          ['k3', expected.k3],
          ['k3-256k', expected.k3],
          ['k3.1-pro', expected.pro],
          ['k3.1-pro-highspeed', expected.highspeed],
        ] as const) {
          const tableQuote = getModelPriceQuote(pricing, provider.id, modelId, agent);
          expect(tableQuote).toMatchObject({
            providerId: provider.id,
            modelId,
            currency,
            source: 'subscription-reference',
            inputPerMtok,
            outputPerMtok,
          });
          const panelView = readModelPriceOverrideView(
            { providerId: provider.id, agent, modelId },
            BUNDLED_CATALOG.modelRegistry,
            provider,
          );
          expect(panelView.reference).toMatchObject({
            providerId: provider.id,
            modelId,
            currency,
            source: 'subscription-reference',
            inputPerMtok,
            outputPerMtok,
          });
          expect(panelView.effective).toEqual(panelView.reference);
        }
        for (const unpricedId of ['kimi-for-coding', 'kimi-for-coding-highspeed']) {
          expect(getModelPriceQuote(pricing, provider.id, unpricedId, agent)).toBeUndefined();
          expect(
            readModelPriceOverrideView(
              { providerId: provider.id, agent, modelId: unpricedId },
              BUNDLED_CATALOG.modelRegistry,
              provider,
            ).reference,
          ).toBeNull();
        }
      }
      expect(resolveTurnCost({
        agent: 'codex',
        rawModel: 'k3.1-pro',
        pricing,
        tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
        context: { providerId: provider.id, billingRoute: 'provider-api', region: 'global' },
      })).toMatchObject({
        source: 'reference',
        money: {
          currency,
          amount: expected.pro[0],
          kind: 'value-estimate',
          estimateReasons: ['subscription-value', 'reference-price'],
        },
      });
    } finally {
      __resetActiveLedgerCurrencyForTesting();
    }
  });

  it('uses regional Registry official prices on coding plans and blocks Pi static cost fallback on Registry-managed API providers', () => {
    const cnPlanPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'zhipu-coding-plan-cn')!;
    const globalPlanPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'zai-coding-plan-global')!;
    const cnPlan = buildUserProvider({
      id: 'zhipu-plan-cn',
      name: 'Zhipu Plan CN',
      runtimes: {
        'claude-code': {
          ...cnPlanPreset.runtimes['claude-code']!,
          catalogPresetId: cnPlanPreset.id,
          models: [
            { id: 'glm-5.3', name: 'GLM-5.3' },
            { id: 'glm-5.3[1m]', name: 'GLM-5.3 1M' },
            { id: 'glm-4.7', name: 'GLM-4.7' },
          ],
        },
      },
    });
    const globalPlan = buildUserProvider({
      id: 'zai-plan-global',
      name: 'Z.ai Plan Global',
      runtimes: {
        'claude-code': {
          ...globalPlanPreset.runtimes['claude-code']!,
          catalogPresetId: globalPlanPreset.id,
          models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
        },
      },
    });
    const opencodeGoPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'opencode-go')!;
    const opencodeGoPlan = buildUserProvider({
      id: 'opencode-go-plan',
      name: 'OpenCode Go',
      runtimes: {
        'claude-code': {
          ...opencodeGoPreset.runtimes['claude-code']!,
          catalogPresetId: opencodeGoPreset.id,
          models: [{ id: 'minimax-m2.5', name: 'MiniMax M2.5' }],
        },
      },
    });
    const registryManagedApi = buildUserProvider({
      id: 'kimi-cn-api',
      name: 'Kimi CN API',
      runtimes: {
        pi: {
          baseUrl: 'https://api.moonshot.cn/v1',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'moonshot-kimi-cn',
          models: [{ id: 'unregistered-kimi-model', name: 'Unregistered' }],
        },
      },
    });
    registryManagedApi.models.pi![0] = {
      ...registryManagedApi.models.pi![0]!,
      cost: { input: 9, output: 18 },
    };

    const pricing = getReferenceModelPricing({
      at: '2026-11-21',
      providers: [cnPlan, globalPlan, opencodeGoPlan, registryManagedApi],
    });
    expect(getModelPriceQuote(pricing, cnPlan.id, 'glm-5.3', 'claude-code')).toMatchObject({
      currency: 'CNY',
      source: 'subscription-reference',
    });
    expect(getModelPriceQuote(pricing, cnPlan.id, 'glm-5.3[1m]', 'claude-code')).toMatchObject({
      currency: 'CNY',
      source: 'subscription-reference',
    });
    expect(getModelPriceQuote(pricing, cnPlan.id, 'glm-4.7', 'claude-code')).toBeUndefined();
    expect(getModelPriceQuote(pricing, globalPlan.id, 'glm-5.3', 'claude-code')).toMatchObject({
      currency: 'USD',
      source: 'subscription-reference',
    });
    expect(getModelPriceQuote(pricing, opencodeGoPlan.id, 'minimax-m2.5', 'claude-code')).toMatchObject({
      currency: 'USD',
      source: 'subscription-reference',
    });
    expect(getModelPriceQuote(pricing, registryManagedApi.id, 'unregistered-kimi-model', 'pi')).toBeUndefined();
    expect(
      readModelPriceOverrideView(
        { providerId: registryManagedApi.id, agent: 'pi', modelId: 'unregistered-kimi-model' },
        BUNDLED_CATALOG.modelRegistry,
        registryManagedApi,
      ).reference,
    ).toBeNull();
  });

  it('indexes subscription plan presets without re-parsing preset URLs per model', () => {
    const bulkProvider = buildUserProvider({
      id: 'bulk-custom-relay',
      name: 'Bulk Custom Relay',
      runtimes: {
        pi: {
          baseUrl: 'https://relay.example.com/v1',
          wireProtocol: 'openai-chat',
          models: Array.from({ length: 200 }, (_, index) => ({
            id: `custom-model-${index}`,
            name: `Custom Model ${index}`,
          })),
        },
      },
    });
    const kimiAltProvider = buildUserProvider({
      id: 'kimi-alt-endpoint',
      name: 'Kimi Alt',
      runtimes: {
        pi: {
          baseUrl: 'https://api.kimi.ai/coding/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'k3.1-pro', name: 'K3.1 Pro' }],
        },
      },
    });
    const miniMaxPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const miniMaxOAuthRuntime = providerPresetOAuthRuntimes(miniMaxPreset).pi!;
    const miniMaxOAuthProvider = buildUserProvider({
      id: 'minimax-oauth-sub',
      name: 'MiniMax OAuth',
      auth: { method: 'oauth', oauth: providerPresetOAuth('minimax-cn')! },
      runtimes: {
        pi: {
          ...miniMaxOAuthRuntime,
          catalogPresetId: 'minimax-cn',
          models: [{ id: 'MiniMax-M2.5', name: 'MiniMax M2.5' }],
        },
      },
    });
    const miniMaxApiKeyProvider = buildUserProvider({
      id: 'minimax-api-key',
      name: 'MiniMax API Key',
      runtimes: {
        pi: {
          ...miniMaxOAuthRuntime,
          catalogPresetId: 'minimax-cn',
          models: [{ id: 'MiniMax-M2.5', name: 'MiniMax M2.5' }],
        },
      },
    });

    getReferenceModelPricing({ at: '2026-11-20', providers: [bulkProvider, kimiAltProvider] });

    const OriginalURL = globalThis.URL;
    const parsedUrls: string[] = [];
    const TrackedURL = new Proxy(OriginalURL, {
      construct(target, args, newTarget) {
        parsedUrls.push(String(args[0]));
        return Reflect.construct(target, args, newTarget);
      },
    });
    globalThis.URL = TrackedURL;
    try {
      getReferenceModelPricing({
        at: '2026-11-20',
        providers: [bulkProvider],
      });
      expect(parsedUrls).toEqual([]);
    } finally {
      globalThis.URL = OriginalURL;
    }

    const kimiPricing = getReferenceModelPricing({
      at: '2026-11-20',
      providers: [kimiAltProvider],
    });
    expect(getModelPriceQuote(kimiPricing, kimiAltProvider.id, 'k3.1-pro', 'pi')).toMatchObject({
      providerId: kimiAltProvider.id,
      source: 'subscription-reference',
    });

    expect(
      resolveSubscriptionPlanPreset(miniMaxOAuthProvider, 'pi', miniMaxOAuthProvider.models.pi![0]!, BUNDLED_CATALOG),
    ).toMatchObject({ preset: { id: 'minimax-cn' }, miniMax: true });
    expect(
      resolveSubscriptionPlanPreset(miniMaxApiKeyProvider, 'pi', miniMaxApiKeyProvider.models.pi![0]!, BUNDLED_CATALOG),
    ).toBeUndefined();
    expect(
      resolveSubscriptionPlanPreset(kimiAltProvider, 'pi', kimiAltProvider.models.pi![0]!, BUNDLED_CATALOG),
    ).toMatchObject({ preset: { id: 'moonshot-kimi-code' }, miniMax: false });
  });
});

it.each([
  ['zhipu-coding-plan-cn', 'CNY', 8, 28, 2],
  ['zai-coding-plan-global', 'USD', 1.4, 4.4, 0.26],
] as const)('uses dated official GLM route prices without a base model for %s', (
  presetId, currency, inputPerMtok, outputPerMtok, cacheReadPerMtok,
) => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === presetId)!;
  const provider = buildUserProvider({
    id: 'glm-plan-account',
    name: 'GLM Plan',
    runtimes: Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [
      agent, { ...runtime, catalogPresetId: presetId },
    ])),
  });
  const prices = getReferenceModelPricing({ providers: [provider], at: '2026-12-05' });
  const earlier = getReferenceModelPricing({ providers: [provider], at: '2026-12-04' });
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const modelId = agent === 'claude-code' ? 'glm-5.4[1m]' : 'glm-5.4';
    const target = { providerId: provider.id, agent, modelId };
    const expected = {
      providerId: provider.id, modelId, source: 'subscription-reference',
      currency, inputPerMtok, outputPerMtok, cacheReadPerMtok,
    };
    expect(getModelPriceQuote(earlier, provider.id, modelId, agent)).toBeUndefined();
    expect(getModelPriceQuote(prices, provider.id, modelId, agent)).toMatchObject(expected);
    expect(readModelPriceOverrideView(target, BUNDLED_CATALOG.modelRegistry, provider).reference)
      .toMatchObject(expected);
  }
});

it('omits unconfirmed zero static costs while preserving confirmed free models', () => {
  const openrouterPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'openrouter')!;
  const discovered = parseModelsListResponse({ data: [
    { id: 'openrouter/free', pricing: { prompt: '0', completion: '0' } },
    { id: 'google/gemma-4-31b-it:free', pricing: { prompt: '0', completion: '0' } },
  ] }, 'https://openrouter.ai/api/v1/models')!;
  const openrouter = buildUserProvider({
    id: 'openrouter-account',
    name: 'OpenRouter',
    runtimes: { pi: {
      ...openrouterPreset.runtimes.pi!, catalogPresetId: 'openrouter',
      models: mergeDiscoveredRuntimeModels(openrouterPreset.runtimes.pi!.models, discovered),
    } },
  });
  const huggingfacePreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'huggingface')!;
  const huggingface = buildUserProvider({
    id: 'huggingface-account',
    name: 'Hugging Face',
    runtimes: { pi: { ...huggingfacePreset.runtimes.pi!, catalogPresetId: 'huggingface' } },
  });
  const nvidiaPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'nvidia')!;
  const nvidia = buildUserProvider({
    id: 'nvidia-account',
    name: 'NVIDIA',
    runtimes: { pi: { ...nvidiaPreset.runtimes.pi!, catalogPresetId: 'nvidia' } },
  });
  const siliconflowPreset = BUNDLED_CATALOG.presets!.find(item => item.id === 'siliconflow-cn')!;
  const siliconflow = buildUserProvider({
    id: 'siliconflow-account',
    name: 'SiliconFlow',
    runtimes: {
      pi: {
        ...siliconflowPreset.runtimes.pi!,
        catalogPresetId: 'siliconflow-cn',
        models: [
          ...siliconflowPreset.runtimes.pi!.models,
          { id: 'PaddlePaddle/PaddleOCR-VL-1.5', name: 'PaddleOCR-VL-1.5' },
        ],
      },
    },
  });

  const pricing = getReferenceModelPricing({
    at: '2026-12-20',
    providers: [openrouter, huggingface, nvidia, siliconflow],
  });

  expect(getModelPriceQuote(pricing, openrouter.id, 'auto', 'pi')).toBeUndefined();
  expect(getModelPriceQuote(pricing, openrouter.id, 'z-ai/glm-5.2:free', 'pi')).toBeUndefined();
  expect(getModelPriceQuote(pricing, openrouter.id, 'openrouter/fusion', 'pi')).toBeUndefined();
  expect(getModelPriceQuote(pricing, openrouter.id, 'openrouter/auto-code', 'pi')).toBeUndefined();
  expect(getModelPriceQuote(pricing, huggingface.id, 'zai-org/GLM-4.7-Flash', 'pi')).toBeUndefined();
  expect(
    getModelPriceQuote(pricing, nvidia.id, 'deepseek-ai/deepseek-v4-pro-0813', 'pi'),
  ).toBeUndefined();

  expect(getModelPriceQuote(pricing, openrouter.id, 'openrouter/free', 'pi')).toMatchObject({
    providerId: openrouter.id,
    modelId: 'openrouter/free',
    inputPerMtok: 0,
    outputPerMtok: 0,
  });
  expect(
    getModelPriceQuote(pricing, openrouter.id, 'google/gemma-4-31b-it:free', 'pi'),
  ).toMatchObject({
    providerId: openrouter.id,
    modelId: 'google/gemma-4-31b-it:free',
    inputPerMtok: 0,
    outputPerMtok: 0,
  });
  expect(
    getModelPriceQuote(pricing, siliconflow.id, 'PaddlePaddle/PaddleOCR-VL-1.5', 'pi'),
  ).toMatchObject({
    providerId: siliconflow.id,
    modelId: 'PaddlePaddle/PaddleOCR-VL-1.5',
    currency: 'CNY',
    inputPerMtok: 0,
    outputPerMtok: 0,
  });
});
