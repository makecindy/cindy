import type { RemoteUtilityTextRequest } from '@cindy/device-link';
import { isModelVisible } from '@cindy/model-providers';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import type { RemoteDecisionUsage, RemoteHostedOutcome } from '../cindy-evaluate/remoteDecisionJobs.js';
import { resolveDesktopHostedReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { getDesktopSelectableCatalog } from '../maker-host/createDesktopProviderService.js';
import { getMaker } from '../maker-host/index.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { getModelVisibilityOverride } from '../maker-host/model-visibility-mirror.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { hasOneshotProviderCredential } from './oneshotProviderUsability.js';
import { requestUtilityText } from './oneShotCandidates.js';
import {
  pickHostedUtilityModel,
  type RemoteHostedUtilityModel, type RemoteUtilityAgentKind, type RemoteUtilityTextOutput, type RemoteUtilityTextResult,
} from './remoteUtilityTextClient.js';
import { buildTextOneshotPinOptions } from './textOneshotPinOptions.js';

const DEFAULT_TIMEOUT_MS = 60_000;

export function listHostedUtilityModels(options: {
  isGuest: boolean;
  guestProviderId?: string | null;
  isAllowed(providerId: string, model: string): boolean;
}): RemoteHostedUtilityModel[] {
  if (options.isGuest && !options.guestProviderId) return [];
  return buildTextOneshotPinOptions(
    getDesktopSelectableCatalog(), readModelDisableOverrides(), readProviderOrder(),
    (provider, agentKind) => hasOneshotProviderCredential(provider, agentKind), 'auxiliary',
  ).filter(option => option.providerId !== 'xd'
    && (!options.isGuest || option.providerId === options.guestProviderId)
    && isModelVisible(getModelVisibilityOverride(option.agentKind, option.providerId, option.modelId), option.defaultEnabled)
    && options.isAllowed(option.providerId, option.modelId),
  ).map(option => ({
    id: option.modelId,
    providerId: option.providerId,
    agentKind: option.agentKind as RemoteUtilityAgentKind,
    modelName: option.modelName,
    ...(options.isGuest ? {} : { providerName: option.group }),
    ...(option.icon ? { icon: option.icon } : {}),
    subscription: option.subscription,
    budget: option.budget,
  }));
}

function hostedResult(result: UtilityTextResult): RemoteUtilityTextResult {
  if (result.ok) return { ok: true, text: result.text };
  const attempt = result.attempts.find(item => item.status === 'failed') ?? result.attempts[0];
  if (!attempt) return { ok: false, reason: result.reason === 'no_candidate' ? 'model_unavailable' : 'request_failed' };
  return {
    ok: false,
    reason: attempt.reason,
    ...(attempt.httpStatus !== undefined ? { httpStatus: attempt.httpStatus } : {}),
    ...(attempt.quotaExhausted ? { quotaExhausted: true } : {}),
  };
}

const denied = { ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', message: '模型不可用或已停用', retryable: false, outcomeKnown: true } as const;

export async function runHostedUtilityText(options: {
  request: RemoteUtilityTextRequest;
  ownComputer: boolean;
  assertAllowed(): void;
  signal: AbortSignal;
  onUsage(usage: RemoteDecisionUsage): void;
}): Promise<RemoteHostedOutcome<RemoteUtilityTextOutput>> {
  const { request, assertAllowed, signal, onUsage } = options;
  assertAllowed();
  const model = pickHostedUtilityModel(listHostedUtilityModels({
    isGuest: true, guestProviderId: request.providerId, isAllowed: () => true,
  }), request);
  if (!model) return denied;
  const reservePercent = resolveDesktopHostedReservePercent({
    providerId: model.providerId,
    guest: !options.ownComputer,
  }) ?? 0;
  let recordedTurn = false;
  let blocked: unknown;
  const record = (modelId: string, tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number }) => {
    const turns = recordedTurn ? 0 : 1;
    recordedTurn = true;
    onUsage({ kind: model.agentKind, samples: [{ model: modelId, turns, ...tokens, sdkCostUsd: 0 }] });
  };
  const result = await requestUtilityText(getMaker(), request.prompt, {
    source: 'remote-auxiliary',
    providerId: model.providerId,
    agentKind: model.agentKind,
    model: model.id,
    ...(request.systemPrompt !== undefined ? { systemPrompt: request.systemPrompt } : {}),
    ...(request.responseInstructions !== undefined ? { responseInstructions: request.responseInstructions } : {}),
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
    disableReasoning: request.disableReasoning ?? true,
    timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal,
    ...(reservePercent > 0 ? { reservePercent } : {}),
    onUsage: (tokens, route) => {
      const usage = {
        inputTokens: tokens.inputTokens ?? 0,
        outputTokens: tokens.outputTokens ?? 0,
        cacheReadTokens: tokens.cacheReadTokens ?? 0,
        cacheCreateTokens: tokens.cacheCreateTokens ?? 0,
      };
      if (Object.values(usage).some(count => count > 0)) record(route.model?.trim() || model.id, usage);
    },
    beforeDispatch: async () => {
      try {
        assertAllowed();
        return true;
      } catch (error) {
        blocked = error;
        return false;
      }
    },
  });
  if (blocked !== undefined) {
    return isMemberBudgetPaused(blocked)
      ? { ...denied, errorCode: 'UPSTREAM_UNAVAILABLE', message: '该共享供应商的模型额度已达上限' }
      : denied;
  }
  if (result.ok && !recordedTurn) {
    record(model.id, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 });
  }
  return { ok: true, model: model.id, providerId: request.providerId, result: hostedResult(result) };
}
