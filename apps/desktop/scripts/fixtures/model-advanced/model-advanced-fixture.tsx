import { useEffect, useState } from 'react';
import { applyReasoningOverride, type ReasoningOverride } from '../../../src/shared/modelReasoningOverride';
import { MemoryRouter } from 'react-router-dom';
import type { PluginEngineView } from '../../../src/shared/pluginEngines';
import { mountPage, subscription } from '../../ui-page/harness';
import { ModelAdvancedDrawer } from '../../../src/renderer/components/settings/ModelAdvancedDrawer';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { buildUnionRows, UnifiedModelList } from '../../../src/renderer/components/settings/UnifiedModelList';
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
const priceLoadFinished = subscription('priceLoadFinished');
let compactionPct: number | null = null;
let contextLimit: number | null = null;
const contextView = (isClaude = false) => isClaude
  ? ({
      limit: contextLimit,
      isCustomized: contextLimit !== null,
      compaction: { pct: compactionPct ?? 90, isCustomized: compactionPct !== null },
    })
  : ({
      limit: contextLimit ?? 272000,
      isCustomized: contextLimit !== null,
      compaction: { pct: compactionPct ?? 90, isCustomized: compactionPct !== null },
      codexContext: {
        contextWindow: contextLimit ?? 272000,
        usableContextWindow: Math.floor((contextLimit ?? 272000) * 0.95),
        autoCompactTokenLimit: Math.floor((contextLimit ?? 272000) * (compactionPct ?? 90) / 100),
        modelMaxContextWindow: 1050000,
        source: 'config',
        fallbackModel: false,
      },
    });

const droidInstance = '_ns__acme__droid';
const byokModel: CatalogModel = { id: 'sonnet', name: 'Sonnet 5.5', contextWindow: 200000, efforts: [], defaultEffort: null, nativeApi: 'anthropic-messages' };

const pluginOnlyModels: CatalogModel[] = [
  { ...byokModel, id: 'claude-sonnet-droid', name: 'Sonnet 5.5 · Droid', supportsImageInput: true, currency: 'CNY' as const, cost: { input: 1, output: 2 } },
  { ...byokModel, id: 'claude-haiku-droid', name: 'Haiku · Droid', cost: { input: 0, output: 0 } },
];

function byokProvider(showListFacts: boolean, locked: boolean): ProviderView {
  const access: Pick<CatalogModel, 'availability' | 'upstreamAccess'> = locked ? {
    availability: 'requires_payment',
    upstreamAccess: { state: 'requires_application', reason: 'revoked', applyUrl: 'https://it.example.test/factory' },
  } : {};
  const boundModels = [byokModel, ...pluginOnlyModels].map(model => ({ ...model, ...access,
    ...(showListFacts && model.id === pluginOnlyModels[0]?.id ? {
      cost: { input: 5.6, output: 28 }, costDiscount: 0.6,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] as CatalogModel['efforts'], defaultEffort: 'high' as const,
    } : {}),
    byokPluginEngine: { wireProtocol: 'anthropic-messages' as const },
  }));
  return {
    id: 'byok-acme', name: 'Acme BYOK', source: 'organization', connected: true, auth: { method: 'apiKey' },
    agents: ['claude-code'],
    models: { 'claude-code': [{ ...byokModel, ...access }] },
    routing: { 'claude-code': { wireProtocol: 'anthropic-messages', upstream: 'https://example.invalid', authStrategy: 'api-key-header' } },
    byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
    byokPluginModels: boundModels,
    byokPluginInstallState: 'installed',
  };
}

function droidEngine(pluginOnly: boolean): PluginEngineView {
  return {
    ghostId: droidInstance, key: droidInstance + ':droid', providerId: 'acp-plugin:' + droidInstance + ':droid',
    harnessId: 'droid', name: 'Factory Droid', models: [],
    iconDataUrl: 'data:image/svg+xml,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="16" rx="6" fill="gray"/><path d="M12 2v3" stroke="gray" stroke-width="2"/><path d="M8 12h1m6 0h1" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>',
    ),
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask', byokModelRelay: true,
    hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok'] },
    boundByokModels: { 'byok-acme': [byokModel.id, ...pluginOnlyModels.map(model => model.id)] },
    availability: pluginOnly ? { state: 'unavailable', reason: 'not-signed-in',
      message: 'Droid 尚未登录。请在终端运行 droid 并选择 Login，然后重试。' } : { state: 'available' },
  };
}

let saveReasoning: ((value: ReasoningOverride | null) => void) | undefined;

function CustomReasoningDrawer() {
  const [value, setValue] = useState<ReasoningOverride | null>(null);
  useEffect(() => {
    saveReasoning = setValue;
    return () => { saveReasoning = undefined; };
  }, []);
  const initial: CatalogModel = { id: 'local-32b', name: 'Local 32B', contextWindow: 32768,
    efforts: [], defaultEffort: null, userModelConfig: { id: 'local-32b', name: 'Local 32B' } };
  const model = value ? applyReasoningOverride(initial, value) : initial;
  const provider: ProviderView = {
    id: 'local', name: 'Local', source: 'user', connected: true, auth: { method: 'none' },
    routing: { pi: { upstream: 'http://127.0.0.1:11434/v1', wireProtocol: 'openai-chat', authStrategy: 'none' } },
    agents: ['pi'], models: { pi: [model] },
  };
  return <ModelAdvancedDrawer provider={provider} row={buildUnionRows(provider)[0]}
    open onOpenChange={()=>{}} pricePresentationOf={()=>null} onDisable={()=>{}}
    disabled={false} paymentRequired={false}/>;
}

void mountPage({
  host: ctx => {
    if (ctx.case === 'owner-repair') setDataOwnerGeneration('fixture-owner', 1);
    let hasLoadedPrice = false;
    return {
      onAuthStateChange: (listener: (state: unknown) => void) => authChanges(state => {
        setDataOwnerGeneration('fixture-owner', 2);
        listener(state);
        queueMicrotask(() => finishOldImageSave?.());
      }),
      ghosts: {
        listSync: () => ({ ghosts: [{ manifest: { id: 'droid', settingsHtml: 'settings.html' },
          namespace: 'acme', namespaceState: 'confirmed' }] }),
        onChanged: subscription('ghostsChanged'),
      },
      maker: {
    listPluginEngines: async () => ctx.case.startsWith('byok-')
      ? [droidEngine(['byok-plugin-only', 'byok-upstream'].includes(ctx.case))] : [],
    onPluginEnginesChanged: subscription('pluginEnginesChanged'),
    setModelDisable: async () => ({ ok: true }),
    getModelPriceOverride: async (target: ModelPriceOverrideTarget) => {
      const previousPriceLoaded = hasLoadedPrice;
      hasLoadedPrice = true;
      const quote = priceView(target);
      if (ctx.case !== 'pricing-switch') return quote;
      if (previousPriceLoaded) {
        await new Promise<void>(resolve => {
          const unsubscribe = priceLoadFinished(() => {
            unsubscribe();
            resolve();
          });
        });
      }
      return {
        ...quote,
        effective: { ...quote.effective, inputPerMtok: previousPriceLoaded ? 2.4 : 1.2 },
        allowedCurrencies: ['USD', 'CNY'],
        registryUpdatedAt: '2026-12-12',
      };
    },
    setModelPriceOverride: async (target: ModelPriceOverrideTarget, desired: ModelPriceOverrideDesiredQuote) => {
      priceOverride = desired;
      return priceView(target);
    },
    resetModelPriceOverride: async (target: ModelPriceOverrideTarget) => {
      priceOverride = null;
      return priceView(target);
    },
    setModelReasoningOverride: async (_target: unknown, value: ReasoningOverride | null) => {
      saveReasoning?.(value);
      return { ok: true };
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
    if (ctx.case.startsWith('byok-')) {
      const provider = byokProvider(ctx.case === 'byok-plugin-only-list', ctx.case === 'byok-upstream');
      return <MemoryRouter><ConfirmDialogProvider>
        <UnifiedModelList provider={provider} />
      </ConfirmDialogProvider></MemoryRouter>;
    }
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
    if (ctx.case === 'custom-reasoning' || ctx.case === 'ollama-context') return <CustomReasoningDrawer />;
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
