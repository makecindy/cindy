import { getMaker } from '../maker-host/index.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { listOwnDecisionModels, type OwnDecisionModel } from './ownModels.js';
import { evaluationFailure, ownModelFailure } from './ownModelFailure.js';
import { planTextDecisions, readTextDecisionAnswers } from './textDecisions.js';
import type { RemoteHostedDecisionModel } from './remoteDecisionClient.js';
import type { RemoteDecisionOutcome } from './remoteDecisionJobs.js';

const HOSTED_DECISION_TIMEOUT_MS = 60_000;

function readOwnModels(): OwnDecisionModel[] {
  try {
    return listOwnDecisionModels();
  } catch {
    return [];
  }
}

export function listHostedDecisionModels(options: {
  guestProviderId?: string | null;
  isGuest: boolean;
  isAllowed(providerId: string, model: string): boolean;
}): RemoteHostedDecisionModel[] {
  const own = readOwnModels();
  const models: RemoteHostedDecisionModel[] = [];
  for (const item of own) {
    if (options.isGuest && item.provider_id !== options.guestProviderId) continue;
    if (!options.isAllowed(item.provider_id, item.id)) continue;
    const modelName = item.modelName || item.id;
    models.push({
      id: item.id,
      providerId: item.provider_id,
      name: options.isGuest ? modelName : item.name,
      modelName,
      subscription: item.subscription,
    });
  }
  return models;
}

export async function runHostedDecision(options: {
  providerId: string;
  model: string;
  questions: Record<string, unknown>;
  state: unknown;
  assertAllowed(): void;
  signal: AbortSignal;
}): Promise<RemoteDecisionOutcome> {
  options.assertAllowed();
  const own = readOwnModels().find(item => item.provider_id === options.providerId && item.id === options.model);
  if (!own) return evaluationFailure('MODEL_NOT_AUTHORIZED', '模型不可用或已停用');
  const plan = planTextDecisions(options.questions, options.state);
  if (typeof plan === 'string') return evaluationFailure('INVALID_INPUT', plan);
  let answers: Record<string, unknown> | null = null;
  let blocked = false;
  const result = await requestUtilityText(getMaker(), plan.prompt, {
    source: 'decisions',
    providerId: own.provider_id,
    agentKind: own.agentKind,
    model: own.id,
    maxTokens: plan.maxTokens,
    timeoutMs: HOSTED_DECISION_TIMEOUT_MS,
    disableReasoning: true,
    signal: options.signal,
    validateResponse: text => (answers = readTextDecisionAnswers(text, plan)) !== null,
    beforeDispatch: async () => {
      try {
        options.assertAllowed();
        return true;
      } catch {
        blocked = true;
        return false;
      }
    },
  });
  if (blocked) return evaluationFailure('MODEL_NOT_AUTHORIZED', '模型授权已变化');
  options.assertAllowed();
  if (!result.ok) return ownModelFailure(result);
  answers ??= readTextDecisionAnswers(result.text, plan);
  if (!answers) return evaluationFailure('BAD_MODEL_OUTPUT', '所选模型没有按题目给出概率，可重试或换用其他模型', true);
  return { ok: true, model: own.id, providerId: own.provider_id, answers };
}
