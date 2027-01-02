import { isCatalogMediaModelVisible } from '../../../desktop/src/main/cindy-brain/mediaDisplayVisibility.js';
import { getXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { fetchMediaInvocationGuide } from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { pluginMediaModelAllowed } from '../../../desktop/src/main/model-access/pluginMediaModelPolicy.js';
import { createPluginMediaRequester } from '../../../desktop/src/main/model-access/pluginMediaRequest.js';
import type { VideoSettlementObserver } from '../../../desktop/src/main/usage/gatewayVideoSettlementObservation.js';
import { prepareHostGatewayMediaBilling } from '../agent/media-invocation-runtime.js';
import { hostOutbound } from '../outbound.mjs';
import type { HostPluginMediaRequestPorts } from '../plugins/pluginCindyMediaRequestCore.js';

export interface HostPluginMediaRequestSources {
  gatewayConnection(): { baseUrl: string; apiKey: string; onUnauthorized(): void };
  settlementObserver(): VideoSettlementObserver | undefined;
  captureWriter(): () => void;
  prepare(): Promise<unknown>;
}

export function createHostPluginMediaRequestPorts(sources: HostPluginMediaRequestSources): HostPluginMediaRequestPorts {
  const dispatch = createPluginMediaRequester({
    getConnection: () => sources.gatewayConnection(),
    allowsModel: (model, operation) => pluginMediaModelAllowed({
      models: getXdGatewayModels(),
      overrides: readModelDisableOverrides(),
      isVisible: (id, defaultEnabled, kind) => isCatalogMediaModelVisible('xd', id, defaultEnabled, undefined, kind),
    }, model, operation),
    getGuide: model => fetchMediaInvocationGuide(model),
    prepareBilling: async input => {
      if (!input.preSend) throw new Error('Host media billing needs the write check of the request');
      return prepareHostGatewayMediaBilling(input, input.preSend);
    },
    getSettlementObserver: () => sources.settlementObserver(),
    send: (url, init, beforeDispatch) => hostOutbound.outboundFetch(url, init, beforeDispatch),
  });
  return { prepare: () => sources.prepare(), captureWriter: () => sources.captureWriter(), dispatch };
}
