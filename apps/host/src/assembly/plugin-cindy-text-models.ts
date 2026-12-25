import type { Maker } from '@cindy/maker-core';
import type { AgentKind, Catalog, Provider } from '@cindy/model-providers';

import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { readCindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import { listEvaluationModels } from '../../../desktop/src/main/cindy-evaluate/models.js';
import { createOwnDecisionModels } from '../../../desktop/src/main/cindy-evaluate/ownModelsCore.js';
import { createEmbeddingUsageRecorder } from '../../../desktop/src/main/embedding-host/embeddingUsageRecorder.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { isProviderModelRouteDisabled } from '../../../desktop/src/main/maker-host/model-route-availability.js';
import { getModelVisibilityOverride } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import { getModelPriceQuote, type ModelPricingMap } from '../../../desktop/src/main/usage/modelPricingCore.js';
import type { UtilityTextRequestOptions } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import type { UtilityTextResult } from '../../../desktop/src/shared/utilityTextResult.js';
import { hostGatewayMediaBilling } from '../agent/gateway-media-billing.js';
import { captureHostMediaWriter } from '../agent/media-invocation-runtime.js';
import type { GatewayMediaServices } from '../agent/wave4/modelServicesCore.js';
import { hostOutbound } from '../outbound.mjs';
import { hostGatewayOnlyCatalogPorts } from '../plugins/pluginCindyImageCore.js';
import type { HostPluginCindyEmbedPorts } from '../plugins/pluginCindyEmbedCore.js';
import { buildApiKeyHeaders } from '../../../desktop/src/main/cindy-evaluate/nativeDecisionAuth.js';
import { createSystemOneDecisions } from '../../../desktop/src/main/cindy-evaluate/systemOneDecisionsCore.js';
import { createHostPluginEvaluation, type HostPluginEvaluation } from '../plugins/pluginCindyEvaluateCore.js';
import { hostPluginCatalogSources } from './plugin-cindy-images.js';
import { hostPluginInflightLimit, hostPluginModelAccess, type HostPluginModelAccessSource } from './plugin-model-access.js';

export interface HostPluginCindyTextModelSources {
  graph(): {
    maker: Maker;
    autoReview: { oneShot: { requestUtilityText(maker: Maker, prompt: string, options: UtilityTextRequestOptions): Promise<UtilityTextResult> } };
    modelContext: { getSelectableCatalog(): Catalog };
  } | null;
  gatewayMedia(): GatewayMediaServices | null | undefined;
  modelAccess(): HostPluginModelAccessSource | null;
  auxiliaryModels(): { hasOneshotProviderCredential(provider: Provider, agentKind: AgentKind): boolean };
  readCustomProviderKey?(providerId: string, agentKind: AgentKind): string | null | undefined;
  pricing(): Promise<ModelPricingMap | null>;
  holdGeneration(): number;
  assertWritable(): void;
}

export interface HostPluginCindyTextModelPorts {
  embed: HostPluginCindyEmbedPorts;
  evaluation: HostPluginEvaluation;
}

export function createHostPluginCindyTextModelPorts(sources: HostPluginCindyTextModelSources): HostPluginCindyTextModelPorts {
  const modelAccess = hostPluginModelAccess(() => sources.modelAccess());
  const gateway = () => sources.gatewayMedia()?.captureGateway() ?? null;
  const catalog = hostGatewayOnlyCatalogPorts(hostPluginCatalogSources(() => sources.modelAccess()));
  const writable = (writer: () => void) => () => {
    try { writer(); return true; } catch { return false; }
  };
  const ownModels = createOwnDecisionModels({
    catalog: () => sources.graph()?.modelContext.getSelectableCatalog() ?? getActiveCatalog(),
    disableOverrides: () => readModelDisableOverrides(),
    providerOrder: () => readProviderOrder(),
    hasCredential: (provider, agentKind) => sources.auxiliaryModels().hasOneshotProviderCredential(provider, agentKind),
    visibilityOverride: (agentKind, providerId, modelId) => getModelVisibilityOverride(agentKind, providerId, modelId),
  });
  const runSystemOne = createSystemOneDecisions({
    fetch: (url, init, beforeDispatch) => hostOutbound.outboundFetch(url, init, beforeDispatch),
    resolve: (modelId, providerId) => ownModels.resolve(modelId, providerId),
    readHeaders: model => model.nativeAuthMode === 'none' ? {} : buildApiKeyHeaders(ownModels.routeHeaders(model),
      sources.readCustomProviderKey?.(model.provider_id, model.agentKind)),
  });
  return {
    embed: {
      config: () => readCindyMediaCatalogConfig(catalog, 'embed'),
      gateway,
      isRouteDisabled: model => isProviderModelRouteDisabled('xd', model),
      fetch: (input, init) => hostOutbound.outboundFetch(input, init),
      usageRecorder: request => {
        let canWrite: () => boolean;
        try { canWrite = writable(captureHostMediaWriter(() => sources.holdGeneration())); } catch { canWrite = () => false; }
        return createEmbeddingUsageRecorder(request, canWrite);
      },
      modelAccess,
      inflightLimit: hostPluginInflightLimit,
    },
    evaluation: createHostPluginEvaluation({
      ownerGeneration: () => getActiveAppSession().generation,
      listModels: api => listEvaluationModels(api),
      ownModels: { list: () => ownModels.list(), resolve: (modelId, providerId) => ownModels.resolve(modelId, providerId) },
      systemOne: { run: input => runSystemOne(input) },
      requestUtilityText: (prompt, options) => {
        const graph = sources.graph();
        if (!graph) return Promise.resolve<UtilityTextResult>({ ok: false, reason: 'no_candidate', attempts: [] });
        return graph.autoReview.oneShot.requestUtilityText(graph.maker, prompt, options);
      },
      priceQuote: async model => getModelPriceQuote(await sources.pricing(), 'xd', model),
      prepareBilling: (input, assertWritable) => hostGatewayMediaBilling({
        billingCurrency: () => sources.gatewayMedia()?.billingCurrency() ?? Promise.resolve(null),
        assertProfileWritable: assertWritable,
      })(input),
      fetch: (url, init) => hostOutbound.outboundFetch(url, init),
      canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway,
      gateway,
      assertWritable: () => sources.assertWritable(),
      captureWriter: () => captureHostMediaWriter(() => sources.holdGeneration()),
    }),
  };
}
