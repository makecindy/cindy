import { describe, expect, it } from 'vitest';

import {
  applyKnownXaiCorrections,
  applyGrok47CatalogAddition,
  preferredDefaultEffort,
} from '../../../../tools/pi/xai-catalog-corrections.mjs';
import { applyAstraCatalogAdditions } from '../../../../tools/pi/openai-catalog-corrections.mjs';
import { providerCatalogForPi } from '../providerModelCatalog.js';
const piCatalog = providerCatalogForPi();
import { BUNDLED_CATALOG } from '../catalog.js';
import { modelProtocolComparison } from '../modelProtocol.js';
import { toCindyProviderModel } from '../../../../tools/pi/catalog-format.mjs';

import { piNativeCatalogModelDefaults } from '../piNativeCatalog.js';

describe('Hy4 catalog thinking effort', () => {
  it.each([
    ['openrouter', 'tencent/hy4', 'openai-completions'],
    ['openrouter', 'tencent/hy4-preview', 'openai-completions'],
    ['vercel-ai-gateway', 'tencent/hy4', 'anthropic-messages'],
    ['vercel-ai-gateway', 'tencent/hy4-preview', 'anthropic-messages'],
  ])('keeps %s/%s single-tier in the exported Pi catalog', (provider, id, api) => {
    const row = piCatalog.providers[provider].find(model => model.id === id)!;
    expect(row.api).toBe(api);
    expect(piNativeCatalogModelDefaults(provider, id)).toMatchObject({
      efforts: ['high'], defaultEffort: 'high',
    });
    expect(toCindyProviderModel({
      ...row, cost: row.cost ? { ...row.cost } : undefined, defaultEffort: 'medium',
      thinkingLevelMap: { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' },
    })).toMatchObject({
      efforts: ['high'], defaultEffort: 'high',
      execution: { pi: { thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: null, high: 'high' } } },
    });
  });
});

describe('Pi xAI catalog corrections', () => {
  it('adds Grok 4.7 reproducibly and preserves newer upstream definitions', () => {
    const providers = applyGrok47CatalogAddition({});
    const model = providers.xai[0];
    expect(toCindyProviderModel(model)).toMatchObject({
      id: 'grok-4.7', contextWindow: 500_000, maxOutput: 500_000,
      supportsImageInput: true,
      efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
      execution: { pi: { api: 'openai-responses', thinkingLevelMap: { xhigh: 'xhigh' } } },
    });
    expect(piCatalog.providers.xai.find(row => row.id === model.id)).toMatchObject({
      api: model.api, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      thinkingLevelMap: model.thinkingLevelMap, cost: model.cost,
    });
    expect(applyGrok47CatalogAddition(providers)).toEqual(providers);
    expect(toCindyProviderModel({ ...model, defaultEffort: 'max' }).defaultEffort).toBe('medium');
    const future = { ...model, contextWindow: 600_000 };
    expect(applyGrok47CatalogAddition({ xai: [future] }).xai).toEqual([future]);
    const { defaultEffort: _default, ...upstream } = future;
    const imported = applyGrok47CatalogAddition({ xai: [upstream] });
    expect(imported.xai).toEqual([{ ...upstream, defaultEffort: 'high' }]);
    expect(toCindyProviderModel(imported.xai[0]).defaultEffort).toBe('high');
    expect(upstream).not.toHaveProperty('defaultEffort');
    expect(applyGrok47CatalogAddition(imported)).toEqual(imported);
    const explicit = { ...upstream, defaultEffort: 'xhigh' };
    expect(applyGrok47CatalogAddition({ xai: [explicit] }).xai).toEqual([explicit]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(BUNDLED_CATALOG.providers.find(row => row.id === 'xai')?.models[agent]
        ?.find(row => row.id === (agent === 'pi' ? 'grok-4.7' : 'xai/grok-4.7')))
        .toMatchObject({ efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' });
    }
  });
  it('keeps official Grok 4.6 xhigh + default high when pi.dev still ships no thinking map', () => {
    const stale = [
      {
        id: 'grok-4.6',
        provider: 'xai',
        reasoning: true,
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
        },
      },
    ];
    const [corrected] = applyKnownXaiCorrections(stale);
    expect(corrected).toMatchObject({
      thinkingLevelMap: {
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
      },
      compat: { supportsReasoningEffort: true },
    });
    expect(
      preferredDefaultEffort('grok-4.6', ['low', 'medium', 'high', 'xhigh'], () => 'medium'),
    ).toBe('high');
  });

  it('pins the bundled snapshot and Pi fallback to the official Grok 4.6 ladder', () => {
    const snapshot = piCatalog.providers.xai.find((model) => model.id === 'grok-4.6');
    expect(snapshot).toMatchObject({
      thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
      compat: { supportsReasoningEffort: true },
    });
    expect(
      BUNDLED_CATALOG.providers
        .find((provider) => provider.id === 'xai')
        ?.models.pi?.find((model) => model.id === 'grok-4.6'),
    ).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
  });

  it('keeps every online xAI Pi protocol aligned with the imported Pi catalog', () => {
    const online = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xai')?.models.pi;
    expect(online).toBeDefined();
    expect(Object.fromEntries(online!.map((model) => [model.id, model.piApi]))).toEqual(
      Object.fromEntries(piCatalog.providers.xai.map((model) => [model.id, model.api])),
    );
  });
});

describe('Pi Astra catalog additions', () => {
  it("projects subscription Responses without rewriting the specialized Pi transport", () => {
    const provider = BUNDLED_CATALOG.providers.find(
      (provider) => provider.id === "openai",
    )!;
    const models = provider.models.pi!;
    expect(models).not.toHaveLength(0);
    for (const model of models) {
      expect(model.piApi).toBe("openai-responses");
      expect(
        modelProtocolComparison(provider, {
          pi: { ...model, nativeApi: "openai-responses" },
        }).forAgent("pi"),
      ).toMatchObject({ outbound: "openai-responses", mode: "matching" });
    }
    expect(
      piCatalog.providers["openai-codex"].every(
        (model) => model.api === "openai-codex-responses",
      ),
    ).toBe(true);
  });

  it('regenerates separate API and subscription profiles and yields to upstream metadata', () => {
    const providers = applyAstraCatalogAdditions({});
    expect(providers.openai[0]).toMatchObject({
      api: 'openai-responses', contextWindow: 1_050_000,
      thinkingLevelMap: { off: 'low', max: 'max' },
      cost: { cacheWrite: 12.5, tiers: [{ inputTokensAbove: 272_000, cacheWrite: 25 }] },
    });
    expect(providers['openai-codex'][0]).toMatchObject({ api: 'openai-codex-responses', contextWindow: 272_000 });
    const native = { id: 'gpt-6-astra', contextWindow: 872_000, upstreamField: true };
    expect(applyAstraCatalogAdditions({ openai: [native] }).openai).toEqual([native]);
    expect(applyAstraCatalogAdditions(providers)).toEqual(providers);
    expect(piCatalog.providers.openai.find(model => model.id === 'gpt-6-astra')).toMatchObject(providers.openai[0]);
    expect(piCatalog.providers['openai-codex'].find((model) => model.id === 'gpt-6-astra')).toMatchObject(providers['openai-codex'][0]);
  });
});
