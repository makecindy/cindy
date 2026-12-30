import type { AuxiliaryTokens } from '../../shared/auxiliaryUsage.js';
import type { NativeDecisionUsage } from '../../shared/decisionModels.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { getChatgptBridgeAuthForDispatch } from '../maker-host/anthropic-responses-bridge-host.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import {
  acquireSubscriptionAccount,
  readLegacySubscriptionBelowReserve,
  reserveUsageWaitTimeoutMs,
} from '../subscription-accounts/runtime.js';
import { MAX_BYTES, prepareState, responseJson, type EvaluationContext } from './decisionInput.js';
import { OPENAI_DECISION_ENDPOINT, OPENAI_DECISION_EXECUTION, OPENAI_DECISION_MODEL } from './decisionModelExecution.js';
import { readDecisionQuestions } from './decisionQuestions.js';
import { EvaluationError } from './errors.js';
import { buildApiKeyHeaders } from './nativeDecisionAuth.js';
import { readAnswers, readUsage, toInput, toQuestion } from './nativeDecisionWire.js';
import { evaluationFailure, type EvaluationFailure } from './ownModelFailure.js';
import { readOwnDecisionRouteHeaders, resolveOwnDecisionModel, type OwnDecisionModel } from './ownModels.js';

const NATIVE_TIMEOUT_MS = 60_000;

export function readApiKeyHeaders(model: OwnDecisionModel): Record<string, string> {
  return buildApiKeyHeaders(readOwnDecisionRouteHeaders(model), readCustomProviderKey(model.provider_id, model.agentKind));
}

export function nativeDecisionUsageTokens(usage: NativeDecisionUsage): Required<AuxiliaryTokens> {
  return {
    inputTokens: usage.input_tokens - usage.cached_tokens - usage.cache_write_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cached_tokens,
    cacheCreateTokens: usage.cache_write_tokens,
  };
}

function unknownOutcome(): EvaluationFailure {
  return evaluationFailure('SUBMISSION_OUTCOME_UNKNOWN', 'OpenAI 决策的调用结果无法确认，请勿自动重提', false, false);
}

function upstreamFailure(status: number): EvaluationFailure {
  if (status >= 500) return unknownOutcome();
  const code = status === 400 || status === 413 ? 'INVALID_INPUT'
    : status === 401 ? 'CONNECTION_UNAVAILABLE' : status === 403 ? 'MODEL_NOT_AUTHORIZED'
      : status === 404 ? 'MODEL_NOT_FOUND' : 'UPSTREAM_UNAVAILABLE';
  return evaluationFailure(code, `OpenAI 决策接口拒绝了请求（HTTP ${status}）`, status === 429);
}

export async function runOpenAiNativeDecisions(options: {
  model: OwnDecisionModel;
  questions: Record<string, unknown>;
  state: unknown;
  context: EvaluationContext;
  remote?: { ownComputer: boolean; reservePercent?: number };
  onUsage?(usage: NativeDecisionUsage): void | Promise<void>;
}): Promise<EvaluationFailure | { ok: true; answers: Record<string, unknown>; usage: NativeDecisionUsage | null }> {
  const { model, context } = options;
  const mode = model.nativeAuth;
  if (!mode) return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选供应商未启用 OpenAI 原生决策');
  const questions = readDecisionQuestions(options.questions, {
    maxQuestions: OPENAI_DECISION_EXECUTION.capabilities.max_questions, minOptions: 2, maxOptions: 255,
  });
  if (typeof questions === 'string') return evaluationFailure('INVALID_INPUT', questions);
  const startedAt = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(NATIVE_TIMEOUT_MS), ...(context.signal ? [context.signal] : [])]);
  const assertCurrent = () => {
    signal.throwIfAborted();
    context.assertCurrent();
  };
  let body: string;
  try {
    assertCurrent();
    const state = await prepareState(options.state, { ...context, assertCurrent }, OPENAI_DECISION_MODEL);
    body = JSON.stringify({
      model: OPENAI_DECISION_MODEL, input: toInput(state),
      questions: [...questions.values()].map((question, index) => toQuestion(question, `q${index}`)),
    });
    if (Buffer.byteLength(body) > MAX_BYTES) return evaluationFailure('INVALID_INPUT', '请求体超过 32 MiB');
  } catch (error) {
    if (isMemberBudgetPaused(error)) return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的模型额度已达上限');
    if (error instanceof EvaluationError) return evaluationFailure(error.code, error.message);
    return evaluationFailure('INVALID_INPUT', '调用未发出，请检查判断材料和图片');
  }
  let submitted = false;
  let lease: Awaited<ReturnType<typeof acquireSubscriptionAccount>> = null;
  try {
    assertCurrent();
    let headers: Record<string, string>;
    let credentialStillCurrent: () => boolean;
    if (mode === 'api_key') {
      headers = readApiKeyHeaders(model);
      credentialStillCurrent = () => JSON.stringify(readApiKeyHeaders(model)) === JSON.stringify(headers);
    } else {
      lease = await acquireSubscriptionAccount(model.provider_id, OPENAI_DECISION_MODEL, [], false, {
        resuming: false,
        ...(options.remote ? {
          remote: true,
          ownComputer: options.remote.ownComputer,
          ...(options.remote.reservePercent ? { reservePercent: options.remote.reservePercent } : {}),
        } : {}),
      });
      if (mode === 'subscription_pool' && !lease) return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 订阅池没有可用账号');
      if (!lease && model.provider_id !== 'openai') {
        assertCurrent();
        const auth = await getChatgptBridgeAuthForDispatch(model.provider_id);
        headers = auth.accessToken.trim() ? { Authorization: `Bearer ${auth.accessToken}` } : {};
        credentialStillCurrent = auth.canDispatch;
        if (!headers.Authorization) return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 凭证不可用');
        if (options.remote?.reservePercent) {
          const belowReserve = await readLegacySubscriptionBelowReserve(
            'openai',
            OPENAI_DECISION_MODEL,
            options.remote.reservePercent,
            model.provider_id,
            auth.accountId,
            {
              signal,
              waitTimeoutMs: reserveUsageWaitTimeoutMs(NATIVE_TIMEOUT_MS - (Date.now() - startedAt)),
            },
          );
          assertCurrent();
          if (!credentialStillCurrent()) return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 凭证已变化');
          if (belowReserve === true) {
            return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的剩余配额已达保留阈值');
          }
        }
      } else {
        if (!lease && options.remote?.reservePercent
          && await readLegacySubscriptionBelowReserve('openai', OPENAI_DECISION_MODEL, options.remote.reservePercent) === true) {
          return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的剩余配额已达保留阈值');
        }
        assertCurrent();
        lease?.assertDispatchable();
        lease?.running(true);
        const auth = await getChatgptBridgeAuthForDispatch(mode === 'subscription_pool' ? 'openai' : model.provider_id, lease?.account);
        headers = auth.accessToken.trim() ? { Authorization: `Bearer ${auth.accessToken}` } : {};
        credentialStillCurrent = auth.canDispatch;
      }
    }
    if (!headers.Authorization) return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 凭证不可用');
    const response = await outboundFetch(OPENAI_DECISION_ENDPOINT, {
      method: 'POST', redirect: 'error', signal, body,
      headers: { ...headers, 'Content-Type': 'application/json' },
    }, () => {
      assertCurrent();
      const current = resolveOwnDecisionModel(model.id, model.provider_id);
      if (current?.nativeAuth !== mode || current.agentKind !== model.agentKind || current.id !== model.id) {
        throw new EvaluationError('MODEL_NOT_AUTHORIZED', '所选模型的供应商连接已变化');
      }
      lease?.assertDispatchable();
      if (!credentialStillCurrent()) throw new EvaluationError('CONNECTION_UNAVAILABLE', 'OpenAI 凭证已变化');
      submitted = true;
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      lease?.observeFailure({ errorStatus: response.status }, OPENAI_DECISION_MODEL, 'run');
      return upstreamFailure(response.status);
    }
    const data = await responseJson(response);
    const usage = readUsage(data.usage);
    if (usage) await options.onUsage?.(usage);
    signal.throwIfAborted();
    try {
      context.assertCurrent();
    } catch (error) {
      if (!isMemberBudgetPaused(error)) throw error;
    }
    const answers = readAnswers(data.answers, questions);
    if (!answers) return evaluationFailure('BAD_MODEL_OUTPUT', 'OpenAI 未为每道题返回有效的判断结果');
    return { ok: true, answers, usage };
  } catch (error) {
    if (submitted) return unknownOutcome();
    if (isMemberBudgetPaused(error)) return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的模型额度已达上限');
    if (error instanceof Error && error.message.includes('[MODEL_SELECTION_UNAVAILABLE]') && error.message.includes('belowReserve')) {
      return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的剩余配额已达保留阈值');
    }
    if (error instanceof EvaluationError) return evaluationFailure(error.code, error.message);
    return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 决策请求未发出，请检查连接或登录状态');
  } finally {
    lease?.release();
  }
}
