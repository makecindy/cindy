import { isCatalogMediaModelVisible } from '../cindy-brain/mediaDisplayVisibility.js';
import { isModelDisabledWithUniqueLegacyBasename, isProviderDisabled } from '@cindy/model-providers';
import { getAppCapabilities } from '../appCapabilities.js';
import { getXdGatewayModels, type XdGatewayModelInfo } from '../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';
import { OPENAI_DECISION_EXECUTION } from './decisionModelExecution.js';

export function gatewayDecisionExecution(model: XdGatewayModelInfo): DecisionModelExecution {
  if (model.id === 'openai/gpt-6-luna-decisions') return OPENAI_DECISION_EXECUTION;
  const jev = /^typesafe\/jev-1\.(13|14)(?:\.\d+)?$/.exec(model.id);
  return {
    execution_mode: 'native',
    capabilities: {
      images: Boolean(jev || model.modalities?.input.includes('image')),
      box: jev?.[1] === '14',
      max_questions: Number.MAX_SAFE_INTEGER,
    },
  };
}

export function listEvaluationModels(api: 'decisions' | 'rerank', options: { includeHidden?: boolean } = {}) {
  const access = readModelDisableOverrides();
  if (!getAppCapabilities().canUseCindyGateway || isProviderDisabled(access, 'xd')) return [];
  const models = getXdGatewayModels();
  const ids = models.map(model => model.id);
  return models.filter(model => model.mode === (api === 'decisions' ? 'evaluation' : 'rerank')
    && model.availability !== 'requires_payment'
    && (options.includeHidden || isCatalogMediaModelVisible('xd', model.id, model.defaultEnabled))
    && !isModelDisabledWithUniqueLegacyBasename(access, 'xd', model.id, ids))
    .map(model => ({
      id: model.id, provider_id: 'xd', name: model.name ?? model.id,
      ...(api === 'decisions' ? gatewayDecisionExecution(model) : {}),
    }));
}
