import { getMaker } from '../maker-host/index.js';
import { requestExplicitUtilityText, requestUtilityText, type UtilityTextRequestOptions } from '../utility-model/oneShotCandidates.js';
import { REMOTE_DECISION_MAX_STATE_CHARS, REMOTE_NATIVE_DECISION_MAX_STATE_BYTES } from '@cindy/device-link';
import { isCanonicalBase64 } from '@cindy/maker-shared';
import { isRecord } from './decisionQuestions.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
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

function visionInput(questions: Record<string, unknown>, state: unknown, native: boolean) {
  const question = questions.cindyTestVision;
  if (Object.keys(questions).length !== 1 || !isRecord(question) || Object.keys(question).length !== 3 ||
      question.type !== 'choice' || question.instructions !== 'cindy-test-vision-v1' ||
      !isRecord(question.criteria) || Object.keys(question.criteria).length !== 1 || question.criteria.stop !== 'stop' ||
      !isRecord(state) || Object.keys(state).length !== 2 || typeof state.prompt !== 'string' ||
      !state.prompt.trim() || state.prompt.length > 16384 || !isRecord(state.image) ||
      Object.keys(state.image).length !== 2) return null;
  const { mediaType, data } = state.image;
  if (typeof data !== 'string' || data.length > REMOTE_NATIVE_DECISION_MAX_STATE_BYTES ||
      (mediaType !== 'image/png' && mediaType !== 'image/jpeg') || !isCanonicalBase64(data)) return null;
  const wire = JSON.stringify(state);
  if (native ? Buffer.byteLength(wire) > REMOTE_NATIVE_DECISION_MAX_STATE_BYTES : wire.length > REMOTE_DECISION_MAX_STATE_CHARS) return null;
  const bytes = Buffer.from(data, 'base64');
  if (mediaType === 'image/png'
    ? bytes.length < 45 || bytes.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452' ||
      bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082'
    : bytes.length < 16 || bytes.subarray(0, 3).toString('hex') !== 'ffd8ff' || bytes.subarray(-2).toString('hex') !== 'ffd9') return null;
  const inlineImage: NonNullable<UtilityTextRequestOptions['inlineImage']> = { mediaType, data };
  return { prompt: state.prompt, inlineImage, maxTokens: 1024 };
}

function visionAnswer(text: string) {
  if (text.length > 8192) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || typeof value.action !== 'string' ||
        !['click', 'drag', 'scroll', 'key', 'done', 'zoom', 'stop'].includes(value.action) ||
        Object.keys(value).some(key => !['action', 'x', 'y', 'toX', 'toY', 'key', 'deltaY', 'label', 'observation',
          'left', 'top', 'width', 'height', 'watch'].includes(key))) return null;
    return { cindyTestVision: { text } };
  } catch {
    return null;
  }
}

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
    }).map(item => {
      const modelName = item.modelName || item.id;
      return {
        id: item.id, providerId: item.provider_id, name: options.isGuest ? modelName : item.name,
        modelName, subscription: item.subscription, execution_mode: item.execution_mode, capabilities: item.capabilities,
        cindyTestVision: true,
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
  if (options.executionMode === 'native' && own.execution_mode !== 'native') {
    return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选模型的原生决策连接已变化，请重新选择模型');
  }
  const requestedVision = Object.hasOwn(options.questions, 'cindyTestVision');
  const vision = requestedVision ? visionInput(options.questions, options.state, options.executionMode === 'native') : null;
  if (requestedVision && !vision) return evaluationFailure('INVALID_INPUT', '测试画面或操作要求无效');
  if (vision && (options.providerId !== own.provider_id || options.model !== own.id || options.signal.aborted))
    return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选模型不可用');
  if (!vision && own.execution_mode === 'native') {
    let usage: RemoteDecisionUsage | undefined;
    const result = await runOpenAiNativeDecisions({
      model: own, questions: options.questions, state: options.state,
      context: { assertCurrent: options.assertAllowed, readImage: readInlineDecisionImage, signal: options.signal },
      remote: { ownComputer: options.ownComputer === true },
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
  const plan = vision ?? planTextDecisions(options.questions, options.state);
  if (typeof plan === 'string') return evaluationFailure('INVALID_INPUT', plan);
  const readAnswers = (text: string) => 'inlineImage' in plan ? visionAnswer(text) : readTextDecisionAnswers(text, plan);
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
  const requestOptions: UtilityTextRequestOptions & { providerId: string } = {
    source: vision ? 'cindy-test' : 'decisions',
    ...(vision ? { inlineImage: vision.inlineImage } : {}),
    providerId: own.provider_id,
    agentKind: own.agentKind,
    model: own.id,
    maxTokens: plan.maxTokens,
    timeoutMs: HOSTED_DECISION_TIMEOUT_MS,
    disableReasoning: true,
    signal: options.signal,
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
    validateResponse: text => (answers = readAnswers(text)) !== null,
    beforeDispatch: async route => {
      try {
        options.assertAllowed();
        if (vision) {
          const live = resolveOwnDecisionModel(options.model, options.providerId);
          if (options.signal.aborted || live?.id !== own.id || live.agentKind !== own.agentKind ||
              live.provider_id !== own.provider_id || route.providerId !== own.provider_id ||
              route.agentKind !== own.agentKind || route.model !== own.id) throw new Error('MODEL_NOT_AUTHORIZED');
        }
        return true;
      } catch (error) {
        blockedError = error;
        return false;
      }
    },
  };
  const result = vision
    ? await requestExplicitUtilityText(plan.prompt, requestOptions)
    : await requestUtilityText(getMaker(), plan.prompt, requestOptions);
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
  if (vision && (result.providerId !== own.provider_id || result.model !== own.id || options.signal.aborted))
    return attachUsage(evaluationFailure('MODEL_NOT_AUTHORIZED', '所选模型不可用'));
  answers = vision ? readAnswers(result.text) : answers ?? readAnswers(result.text);
  if (!answers) return attachUsage(evaluationFailure('BAD_MODEL_OUTPUT', '所选模型没有按题目给出概率，可重试或换用其他模型', true));
  return attachUsage({ ok: true, model: own.id, providerId: own.provider_id, answers });
}
