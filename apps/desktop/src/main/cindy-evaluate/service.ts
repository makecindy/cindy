import { refreshXdGatewayModels } from '../model-access/index.js';
import { getAuthState } from '../authManager.js';
import { resolveGatewayConnection } from '../model-access/gatewayConnection.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { getMaker } from '../maker-host/index.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { getGatewayModelPricing, getModelPriceQuote } from '../usage/modelPricing.js';
import { prepareGatewayMediaBilling } from '../usage/gatewayMediaBilling.js';
import { withAuxiliaryUsage } from '../usage/auxiliaryUsage.js';
import { createEvaluationService } from './evaluationServiceCore.js';
import { listEvaluationModels } from './models.js';
import { listOwnDecisionModels, resolveOwnDecisionModel } from './ownModels.js';
import { callRemoteDecisions, listRemoteDecisionModels } from './remoteDecisions.js';
import { nativeDecisionUsageTokens, runOpenAiNativeDecisions } from './openaiNativeDecisions.js';
import { runSystemOneNativeDecisions } from './systemOneDecisions.js';

export { EvaluationError } from './errors.js';
export { evaluationFailure } from './ownModelFailure.js';
export { listEvaluationModels } from './models.js';
export { readEvaluationImageFile } from './evaluationServiceCore.js';
export type { EvaluationContext } from './decisionInput.js';

const desktopEvaluation = createEvaluationService({
  ownerGeneration: () => getAuthState().ownerGeneration,
  listModels: api => listEvaluationModels(api),
  ownModels: { list: () => listOwnDecisionModels(), resolve: (modelId, providerId) => resolveOwnDecisionModel(modelId, providerId) },
  remote: { list: () => listRemoteDecisionModels(), call: input => callRemoteDecisions(input) },
  native: {
    run: ({ model, questions, state, context }) => withAuxiliaryUsage({
      source: 'decisions', sessionId: context.sessionId, providerId: model.provider_id, model: model.id,
      transport: 'openai-decisions',
    }, record => runOpenAiNativeDecisions({
      model, questions, state, context,
      onUsage: usage => record(nativeDecisionUsageTokens(usage)),
    })),
  },
  systemOne: {
    run: ({ model, questions, state, context }) => withAuxiliaryUsage({
      source: 'decisions', sessionId: context.sessionId, providerId: model.provider_id, model: model.id,
      transport: 'typesafe-system-one',
    }, record => runSystemOneNativeDecisions({
      model, questions, state, context,
      onUsage: usage => record(nativeDecisionUsageTokens(usage)),
    })),
  },
  requestUtilityText: (prompt, options) => requestUtilityText(getMaker(), prompt, options),
  gatewayConnection: () => resolveGatewayConnection('xd'),
  refreshGatewayModels: async () => { await refreshXdGatewayModels(); },
  priceQuote: async model => getModelPriceQuote(await getGatewayModelPricing(), 'xd', model),
  prepareBilling: input => prepareGatewayMediaBilling(input),
  fetch: (url, init) => outboundFetch(url, init),
});

export const callEvaluate = desktopEvaluation.callEvaluate;
