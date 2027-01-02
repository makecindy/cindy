import { getMaker } from '../maker-host/index.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { resolveDesktopHostedReservePercent } from '../device-link/providerShareReserveRuntime.js';
import type { GuestUsageSample } from '../remote-agent/host/guestUsage.js';
import { listOwnDecisionModels, resolveOwnDecisionModel } from './ownModels.js';
import { evaluationFailure, ownModelFailure } from './ownModelFailure.js';
import { planTextDecisions, readTextDecisionAnswers } from './textDecisions.js';
import type { RemoteHostedDecisionModel } from './remoteDecisionClient.js';
import type { RemoteDecisionOutcome, RemoteDecisionUsage } from './remoteDecisionJobs.js';
import { readInlineDecisionImage } from './decisionInput.js';
import { nativeDecisionUsageTokens, runOpenAiNativeDecisions } from './openaiNativeDecisions.js';

const HOSTED_DECISION_TIMEOUT_MS = 60_000;
const MAX_USAGE_SAMPLES = 64;

function positiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function listHostedDecisionModels(options: {
  guestProviderId?: string | null;
  isGuest: boolean;
  isAllowed(providerId: string, model: string): boolean;
}): RemoteHostedDecisionModel[] {
  if (options.isGuest && !options.guestProviderId) return [];
  try {
    return listOwnDecisionModels({
      providerId: options.isGuest ? options.guestProviderId ?? undefined : undefined,
      isAllowed: options.isAllowed,
    }).filter(item => item.nativeAuth !== 'systemone').map(item => {
      const modelName = item.modelName || item.id;
      return {
        id: item.id, providerId: item.provider_id, name: options.isGuest ? modelName : item.name,
        modelName, subscription: item.subscription, execution_mode: item.execution_mode, capabilities: item.capabilities,
      };
    });
  } catch {
    return [];
  }
}

export async function runHostedDecision(options: {
  providerId: string;
  model: string;
  questions: Record<string, unknown>;
  state: unknown;
  executionMode?: 'native';
  ownComputer?: boolean;
  assertAllowed(): void;
  signal: AbortSignal;
  onUsage?(usage: RemoteDecisionUsage): void;
}): Promise<RemoteDecisionOutcome> {
  options.assertAllowed();
  const own = resolveOwnDecisionModel(options.model, options.providerId);
  if (!own) return evaluationFailure('MODEL_NOT_AUTHORIZED', '模型不可用或已停用');
  if (own.nativeAuth === 'systemone') return evaluationFailure('MODEL_NOT_AUTHORIZED', '该模型仅支持在本机使用');
  if (options.executionMode === 'native' && own.execution_mode !== 'native') {
    return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选模型的原生决策连接已变化，请重新选择模型');
  }
  const reservePercent = resolveDesktopHostedReservePercent({
    providerId: own.provider_id,
    guest: options.ownComputer !== true,
  }) ?? 0;
  if (own.execution_mode === 'native') {
    let usage: RemoteDecisionUsage | undefined;
    const result = await runOpenAiNativeDecisions({
      model: own, questions: options.questions, state: options.state,
      context: { assertCurrent: options.assertAllowed, readImage: readInlineDecisionImage, signal: options.signal },
      remote: { ownComputer: options.ownComputer === true, ...(reservePercent > 0 ? { reservePercent } : {}) },
      onUsage: nativeUsage => {
        usage = { kind: own.agentKind, samples: [{
          model: own.id, turns: 1, sdkCostUsd: 0, ...nativeDecisionUsageTokens(nativeUsage),
        }] };
        options.onUsage?.(usage);
      },
    });
    return result.ok
      ? { ok: true, model: own.id, providerId: own.provider_id, answers: result.answers,
          ...(usage ? { usage } : {}), ...(result.usage ? { nativeUsage: result.usage } : {}) }
      : { ...result, ...(usage ? { usage } : {}) };
  }
  const plan = planTextDecisions(options.questions, options.state);
  if (typeof plan === 'string') return evaluationFailure('INVALID_INPUT', plan);
  let answers: Record<string, unknown> | null = null;
  let blockedError: unknown;
  let recordedTurn = false;
  const collected = new Map<string, GuestUsageSample>();
  const recordSample = (sample: GuestUsageSample) => {
    const existing = collected.get(sample.model);
    if (existing) {
      existing.turns += sample.turns;
      existing.inputTokens += sample.inputTokens;
      existing.outputTokens += sample.outputTokens;
      existing.cacheReadTokens += sample.cacheReadTokens;
      existing.cacheCreateTokens += sample.cacheCreateTokens;
      existing.sdkCostUsd += sample.sdkCostUsd;
    } else if (collected.size < MAX_USAGE_SAMPLES) {
      collected.set(sample.model, { ...sample });
    } else {
      const last = [...collected.values()][collected.size - 1];
      if (last) {
        last.turns += sample.turns;
        last.inputTokens += sample.inputTokens;
        last.outputTokens += sample.outputTokens;
        last.cacheReadTokens += sample.cacheReadTokens;
        last.cacheCreateTokens += sample.cacheCreateTokens;
        last.sdkCostUsd += sample.sdkCostUsd;
      }
    }
    options.onUsage?.({ kind: own.agentKind, samples: [sample] });
  };
  const attachUsage = <T extends RemoteDecisionOutcome>(outcome: T): T => {
    if (collected.size === 0) return outcome;
    return {
      ...outcome,
      usage: {
        kind: own.agentKind,
        samples: [...collected.values()].map(sample => ({ ...sample })),
      },
    };
  };
  const result = await requestUtilityText(getMaker(), plan.prompt, {
    source: 'decisions',
    providerId: own.provider_id,
    agentKind: own.agentKind,
    model: own.id,
    maxTokens: plan.maxTokens,
    timeoutMs: HOSTED_DECISION_TIMEOUT_MS,
    disableReasoning: true,
    signal: options.signal,
    ...(reservePercent > 0 ? { reservePercent } : {}),
    onUsage: (tokens, route) => {
      const inputTokens = positiveInt(tokens.inputTokens);
      const outputTokens = positiveInt(tokens.outputTokens);
      const cacheReadTokens = positiveInt(tokens.cacheReadTokens);
      const cacheCreateTokens = positiveInt(tokens.cacheCreateTokens);
      if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheCreateTokens) return;
      const turns = recordedTurn ? 0 : 1;
      recordedTurn = true;
      recordSample({
        model: route.model?.trim() || own.id,
        turns,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreateTokens,
        sdkCostUsd: 0,
      });
    },
    validateResponse: text => (answers = readTextDecisionAnswers(text, plan)) !== null,
    beforeDispatch: async () => {
      try {
        options.assertAllowed();
        return true;
      } catch (error) {
        blockedError = error;
        return false;
      }
    },
  });
  if (result.ok && !recordedTurn) {
    recordedTurn = true;
    recordSample({
      model: own.id,
      turns: 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    });
  }
  if (blockedError !== undefined) {
    if (isMemberBudgetPaused(blockedError)) {
      return attachUsage(evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的模型额度已达上限'));
    }
    return attachUsage(evaluationFailure('MODEL_NOT_AUTHORIZED', '模型授权已变化'));
  }
  try {
    options.assertAllowed();
  } catch (error) {
    if (!isMemberBudgetPaused(error)) {
      return attachUsage(evaluationFailure('MODEL_NOT_AUTHORIZED', '模型不可用或已停用'));
    }
  }
  if (!result.ok) return attachUsage(ownModelFailure(result));
  answers ??= readTextDecisionAnswers(result.text, plan);
  if (!answers) return attachUsage(evaluationFailure('BAD_MODEL_OUTPUT', '所选模型没有按题目给出概率，可重试或换用其他模型', true));
  return attachUsage({ ok: true, model: own.id, providerId: own.provider_id, answers });
}
