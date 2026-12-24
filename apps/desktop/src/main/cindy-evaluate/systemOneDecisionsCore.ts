import type { NativeDecisionUsage } from '../../shared/decisionModels.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { MAX_BYTES, prepareState, responseJson, type EvaluationContext } from './decisionInput.js';
import { SYSTEM_ONE_DECISION_EXECUTION } from './decisionModelExecution.js';
import { readDecisionQuestions } from './decisionQuestions.js';
import { EvaluationError } from './errors.js';
import { readAnswers, readUsage, toInput, toQuestion } from './nativeDecisionWire.js';
import { evaluationFailure, type EvaluationFailure } from './ownModelFailure.js';
import type { OwnDecisionModel } from './ownModelsCore.js';

const NATIVE_TIMEOUT_MS = 60_000;

function unknownOutcome(): EvaluationFailure {
  return evaluationFailure('SUBMISSION_OUTCOME_UNKNOWN', 'System One 决策的调用结果无法确认，请勿自动重提', false, false);
}

function upstreamFailure(status: number): EvaluationFailure {
  if (status >= 500) return unknownOutcome();
  const code = status === 400 || status === 413 ? 'INVALID_INPUT'
    : status === 401 ? 'CONNECTION_UNAVAILABLE' : status === 403 ? 'MODEL_NOT_AUTHORIZED'
      : status === 404 ? 'MODEL_NOT_FOUND' : 'UPSTREAM_UNAVAILABLE';
  return evaluationFailure(code, `System One 决策接口拒绝了请求（HTTP ${status}）`, status === 429);
}

export interface SystemOneDecisionPorts {
  fetch(url: string, init: RequestInit, beforeDispatch?: () => void): Promise<Response>;
  resolve(modelId: string, providerId?: string): OwnDecisionModel | undefined;
  readHeaders(model: OwnDecisionModel): Record<string, string>;
}

export interface SystemOneDecisionOptions {
  model: OwnDecisionModel;
  questions: Record<string, unknown>;
  state: unknown;
  context: EvaluationContext;
  onUsage?(usage: NativeDecisionUsage): void | Promise<void>;
}

export function createSystemOneDecisions(ports: SystemOneDecisionPorts) {
  return async function runSystemOneNativeDecisions(options: SystemOneDecisionOptions): Promise<EvaluationFailure | { ok: true; answers: Record<string, unknown>; usage: NativeDecisionUsage | null }> {
    const { model, context } = options;
    if (model.nativeAuth !== 'systemone' || !model.nativeEndpoint) {
      return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选供应商未启用 System One 原生决策');
    }
    let endpoint: string;
    try {
      const url = new URL(model.nativeEndpoint);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选供应商的 System One 端点无效');
      }
      endpoint = url.toString();
    } catch {
      return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选供应商的 System One 端点无效');
    }
    const questions = readDecisionQuestions(options.questions, {
      maxQuestions: SYSTEM_ONE_DECISION_EXECUTION.capabilities.max_questions, minOptions: 2, maxOptions: 255,
    });
    if (typeof questions === 'string') return evaluationFailure('INVALID_INPUT', questions);
    const signal = AbortSignal.any([AbortSignal.timeout(NATIVE_TIMEOUT_MS), ...(context.signal ? [context.signal] : [])]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      context.assertCurrent();
    };
    let body: string;
    try {
      assertCurrent();
      const state = await prepareState(options.state, { ...context, assertCurrent }, model.id);
      body = JSON.stringify({
        model: model.id, input: toInput(state),
        questions: [...questions.values()].map((question, index) => toQuestion(question, `q${index}`)),
      });
      if (Buffer.byteLength(body) > MAX_BYTES) return evaluationFailure('INVALID_INPUT', '请求体超过 32 MiB');
    } catch (error) {
      if (isMemberBudgetPaused(error)) return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的模型额度已达上限');
      if (error instanceof EvaluationError) return evaluationFailure(error.code, error.message);
      return evaluationFailure('INVALID_INPUT', '调用未发出，请检查判断材料和图片');
    }
    let submitted = false;
    try {
      assertCurrent();
      const headers = model.nativeAuthMode === 'none' ? {} : ports.readHeaders(model);
      if (model.nativeAuthMode !== 'none' && !headers.Authorization) {
        return evaluationFailure('CONNECTION_UNAVAILABLE', '所选供应商的凭证不可用');
      }
      const credentialStillCurrent = () => model.nativeAuthMode === 'none'
        || JSON.stringify(ports.readHeaders(model)) === JSON.stringify(headers);
      const response = await ports.fetch(endpoint, {
        method: 'POST', redirect: 'error', signal, body,
        headers: { ...headers, 'Content-Type': 'application/json' },
      }, () => {
        assertCurrent();
        const current = ports.resolve(model.id, model.provider_id);
        if (current?.nativeAuth !== 'systemone' || current.agentKind !== model.agentKind || current.id !== model.id
          || current.nativeEndpoint !== model.nativeEndpoint || current.nativeAuthMode !== model.nativeAuthMode) {
          throw new EvaluationError('MODEL_NOT_AUTHORIZED', '所选模型的供应商连接已变化');
        }
        if (!credentialStillCurrent()) throw new EvaluationError('CONNECTION_UNAVAILABLE', '所选供应商的凭证已变化');
        submitted = true;
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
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
      if (!answers) return evaluationFailure('BAD_MODEL_OUTPUT', 'System One 未为每道题返回有效的判断结果');
      return { ok: true, answers, usage };
    } catch (error) {
      if (submitted) return unknownOutcome();
      if (isMemberBudgetPaused(error)) return evaluationFailure('UPSTREAM_UNAVAILABLE', '该共享供应商的模型额度已达上限');
      if (error instanceof EvaluationError) return evaluationFailure(error.code, error.message);
      return evaluationFailure('CONNECTION_UNAVAILABLE', 'System One 决策请求未发出，请检查连接或凭证');
    }
  };
}
