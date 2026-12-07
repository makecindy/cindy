import { mountPage, subscription } from '../../ui-page/harness';
import { ModelAdvancedDrawer } from '../../../src/renderer/components/settings/ModelAdvancedDrawer';
import { buildUnionRows } from '../../../src/renderer/components/settings/UnifiedModelList';
import { BUNDLED_CATALOG, resolveModelMetadata, type CatalogModel, type ProviderView } from '@cindy/model-providers';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import type { ModelPriceOverrideDesiredQuote, ModelPriceOverrideTarget } from '../../../src/shared/modelPriceOverride';
import { thirdPartySpeedProvider } from './third-party-speed-provider';

let priceOverride: ModelPriceOverrideDesiredQuote | null = null;
const priceView = (target: ModelPriceOverrideTarget) => {
  const reference = { providerId: target.providerId, modelId: target.modelId, source: 'provider-reference' as const,
    currency: 'USD' as const, approximate: true, inputPerMtok: 1.2, outputPerMtok: 4.8 };
  return { target, editable: true, reference, effective: priceOverride ? {
    ...reference, ...priceOverride, source: 'user-override' as const,
    cacheReadPerMtok: priceOverride.cacheReadPerMtok ?? undefined,
    cacheCreatePerMtok: priceOverride.cacheCreatePerMtok ?? undefined,
  } : reference, override: priceOverride, conflict: false, allowedCurrencies: ['USD'], registryUpdatedAt: null };
};

let imageInput: boolean | null = null;
let finishOldImageSave: (() => void) | null = null;
const authChanges = subscription('authChanged');
let compactionPct: number | null = null;
let contextLimit: number | null = null;
const contextView = (isClaude = false) => isClaude
  ? ({
      limit: contextLimit,
      isCustomized: contextLimit !== null,
      compaction: { pct: compactionPct ?? 90, isCustomized: compactionPct !== null, source: compactionPct !== null ? 'custom' : 'default' },
    })
  : ({
      limit: contextLimit ?? 272000,
      isCustomized: contextLimit !== null,
      compaction: { pct: compactionPct ?? 90, isCustomized: compactionPct !== null, source: compactionPct !== null ? 'custom' : 'default' },
      codexContext: {
        contextWindow: contextLimit ?? 272000,
        usableContextWindow: Math.floor((contextLimit ?? 272000) * 0.95),
        autoCompactTokenLimit: Math.floor((contextLimit ?? 272000) * (compactionPct ?? 90) / 100),
        modelMaxContextWindow: 1050000,
        source: 'config',
        fallbackModel: false,
      },
    });

void mountPage({
  host: ctx => {
    if (ctx.case === 'owner-repair') setDataOwnerGeneration('fixture-owner', 1);
    return {
      onAuthStateChange: (listener: (state: unknown) => void) => authChanges(state => {
        setDataOwnerGeneration('fixture-owner', 2);
        listener(state);
        queueMicrotask(() => finishOldImageSave?.());
      }),
      maker: {
    getModelPriceOverride: async (target: ModelPriceOverrideTarget) => priceView(target),
    setModelPriceOverride: async (target: ModelPriceOverrideTarget, desired: ModelPriceOverrideDesiredQuote) => {
      priceOverride = desired;
      return priceView(target);
    },
    resetModelPriceOverride: async (target: ModelPriceOverrideTarget) => {
      priceOverride = null;
      return priceView(target);
    },
    getModelImageInputOverride: async () => ({
      value: imageInput ?? (ctx.case === 'image-inherited' ? true : null),
      mixed: ctx.case === 'image-inherited' && imageInput === null,
    }),
    setModelImageInputOverride: async (_target: unknown, value: boolean | null) => {
      imageInput = value;
      if (ctx.case === 'owner-repair' && value === false) {
        return new Promise<{ value: boolean; mixed: boolean }>(resolve => {
          finishOldImageSave = () => resolve({ value: true, mixed: false });
        });
      }
      return { value, mixed: false };
    },
    getModelContextLimit: async () => contextView(ctx.case === 'claude-400k'),
    setModelContextLimit: async (_target: unknown, limit: number | null) => {
      contextLimit = limit;
      return contextView(ctx.case === 'claude-400k');
    },
    resetModelContextLimit: async () => {
      contextLimit = null;
      return contextView(ctx.case === 'claude-400k');
    },
    setModelCompaction: async (_target: unknown, pct: number | null) => {
      compactionPct = pct;
      return contextView(ctx.case === 'claude-400k');
    },
    onProvidersChanged: subscription('providersChanged'),
    } };
  },
  render: ctx => {
    if (ctx.case === 'third-party-speed') {
      const provider = thirdPartySpeedProvider();
      return <ModelAdvancedDrawer provider={provider} row={buildUnionRows(provider)[0]}
        open onOpenChange={()=>{}} pricePresentationOf={()=>null} onDisable={()=>{}}
        disabled={false} paymentRequired={false}/>;
    }
    if (ctx.case === 'claude-400k') {
      const id = 'claude-opus-4-6';
      const meta = resolveModelMetadata(BUNDLED_CATALOG.modelRegistry, 'anthropic', id, undefined, undefined, 'claude-code');
      const model: CatalogModel = {
        id,
        name: meta.name ?? 'Claude Opus 4.6',
        group: 'anthropic',
        nativeApi: 'anthropic-messages',
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
        maxOutput: meta.maxOutput ?? 128_000,
        efforts: meta.efforts ?? ['low', 'medium', 'high', 'max'],
        defaultEffort: meta.defaultEffort ?? 'high',
        supportsImageInput: true,
      };
      const baseProvider = BUNDLED_CATALOG.providers.find(p => p.id === 'anthropic') ?? BUNDLED_CATALOG.providers[0];
      const provider: ProviderView = {
        ...baseProvider,
        connected: true,
        agents: ['claude-code'],
        models: { 'claude-code': [model] },
      };
      return <ModelAdvancedDrawer provider={provider} row={buildUnionRows(provider)[0]}
        open onOpenChange={()=>{}} pricePresentationOf={()=>null} onDisable={()=>{}}
        disabled={false} paymentRequired={false}/>;
    }
    const id = ctx.case === 'sol' ? 'gpt-6.1-sol' : ctx.case === 'legacy-sol' ? 'gpt-6-sol' : 'gpt-6-astra';
    const models = Object.fromEntries((['codex', 'claude-code', 'pi'] as const).map(agent => {
      const meta = resolveModelMetadata(BUNDLED_CATALOG.modelRegistry, 'openai', id, undefined, undefined, agent);
      const model: CatalogModel = {
        id: ctx.case === 'image-unknown' ? 'private-undeclared-model' : agent === 'claude-code' ? `chatgpt/${id}` : id,
        name:meta.name ?? id, group:'gpt', nativeApi:'openai-responses',
        contextWindow:meta.contextWindow ?? 272000, contextWindowMax:1050000, maxOutput:128000,
        efforts:meta.efforts ?? [], defaultEffort:meta.defaultEffort ?? 'medium',
        supportsImageInput:ctx.case === 'image-unknown' ? undefined
          : ctx.case === 'image-unsupported' || (ctx.case === 'image-mixed' && agent === 'claude-code') ? false : true,
        ...(ctx.case === 'image-inherited' ? { imageInputDefault: { supportsImageInput: agent !== 'codex' } } : {}),
        supportsFastMode:true,
        supportsUltrafastMode:agent === 'codex' && ctx.case !== 'unavailable' && ctx.case !== 'legacy-sol',
      };
      return [agent, [model]];
    }));
    const provider: ProviderView = {
      ...BUNDLED_CATALOG.providers.find(p=>p.id==='openai')!,
      connected:true, agents:['codex','claude-code','pi'], models,
    };
    return <ModelAdvancedDrawer provider={provider} row={buildUnionRows(provider)[0]}
      open onOpenChange={()=>{}} pricePresentationOf={()=>null} onDisable={()=>{}}
      disabled={false} paymentRequired={false}/>;
  },
});
