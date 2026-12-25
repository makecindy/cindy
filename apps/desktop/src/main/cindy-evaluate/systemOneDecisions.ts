import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { buildApiKeyHeaders } from './nativeDecisionAuth.js';
import { readOwnDecisionRouteHeaders, resolveOwnDecisionModel, type OwnDecisionModel } from './ownModels.js';
import { createSystemOneDecisions } from './systemOneDecisionsCore.js';

export const runSystemOneNativeDecisions = createSystemOneDecisions({
  fetch: (url, init, beforeDispatch) => outboundFetch(url, init, beforeDispatch),
  resolve: (modelId, providerId) => resolveOwnDecisionModel(modelId, providerId),
  readHeaders: (model: OwnDecisionModel) => model.nativeAuthMode === 'none' ? {} : buildApiKeyHeaders(
    readOwnDecisionRouteHeaders(model), readCustomProviderKey(model.provider_id, model.agentKind),
  ),
});
