import { randomUUID } from 'node:crypto';
import { parseBase64DataUrl } from '@cindy/maker-shared';
import { usageTokenCount, type AuxiliaryTokens } from '../../shared/auxiliaryUsage.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { MAX_BYTES, prepareState, responseJson, type EvaluationContext } from './decisionInput.js';
import { SYSTEM_ONE_DECISION_EXECUTION } from './decisionModelExecution.js';
import { isRecord, readDecisionQuestions, type DecisionQuestion } from './decisionQuestions.js';
import { EvaluationError } from './errors.js';
import { evaluationFailure, type EvaluationFailure } from './ownModelFailure.js';
import type { OwnDecisionModel } from './ownModelsCore.js';

const NATIVE_TIMEOUT_MS = 60_000;

type SystemOneUsage = {
  input_tokens: number;
  output_tokens: number;
  cached_tokens: 0;
  cache_write_tokens: 0;
};

function toQuestion(question: DecisionQuestion) {
  const { type, instructions } = question;
  if (type === 'choice') return { type, instructions, criteria: Object.fromEntries(question.options) };
  if (type === 'score') return { type, instructions, criteria: question.levels };
  return { type, instructions, criteria: question.criteria };
}

function encodeState(state: unknown) {
  const assets: Record<string, { type: 'image'; format: string; data_base64: string }> = {};
  const content = Array.isArray(state) ? state.map((item: unknown) => {
    if (!isRecord(item)) return item;
    if (item.type === 'text' && typeof item.text === 'string') return item.text;
    if (item.type !== 'image_url' || !isRecord(item.image_url) || typeof item.image_url.url !== 'string') return item;
    const image = parseBase64DataUrl(item.image_url.url, /^data:image\/(png|jpeg);base64$/);
    if (!image) throw new EvaluationError('INVALID_INPUT', '图片无法解码');
    const placeholder = randomUUID();
    const format = image.header[1] === 'png' ? 'png' : 'jpeg';
    assets[placeholder] = { type: 'image', format, data_base64: image.payload };
    return placeholder;
  }) : state;
  return { state: content, assets: Object.keys(assets).length ? assets : undefined };
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function readAnswer(raw: unknown, question: DecisionQuestion) {
  if (!isRecord(raw) || raw.type !== question.type) return null;
  if (question.type === 'noul') {
    return isProbability(raw.noul) ? { type: question.type, noul: raw.noul } : null;
  }
  const { confidence, probabilities } = raw;
  if (!isProbability(confidence) || !isRecord(probabilities)) return null;
  const keys = question.type === 'choice' ? question.options.map(([key]) => key)
    : question.levels.map((_, index) => String(index));
  if (Object.keys(probabilities).length !== keys.length
    || !keys.every(key => Object.hasOwn(probabilities, key) && isProbability(probabilities[key]))) return null;
  if (question.type === 'choice') {
    const { choice } = raw;
    return typeof choice === 'string' && Object.hasOwn(probabilities, choice)
      ? { type: question.type, choice, confidence, probabilities } : null;
  }
  const { score } = raw;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > keys.length - 1) return null;
  const legend = Object.fromEntries(question.levels.map((label, index) => [String(index), label]));
  return { type: question.type, score, confidence, probabilities, legend };
}

function readAnswers(raw: unknown, questions: ReadonlyMap<string, DecisionQuestion>): Record<string, unknown> | null {
  if (!isRecord(raw) || Object.keys(raw).length !== questions.size) return null;
  const answers: Array<[string, unknown]> = [];
  for (const [id, question] of questions) {
    const key = `q${answers.length}`;
    const answer = Object.hasOwn(raw, key) ? readAnswer(raw[key], question) : null;
    if (!answer) return null;
    answers.push([id, answer]);
  }
  return Object.fromEntries(answers);
}

function readUsage(raw: unknown): SystemOneUsage | null {
  if (!isRecord(raw)) return null;
  const input = usageTokenCount(raw.input_tokens);
  const output = usageTokenCount(raw.output_tokens);
  return input === undefined || output === undefined ? null
    : { input_tokens: input, output_tokens: output, cached_tokens: 0, cache_write_tokens: 0 };
}

function unknownOutcome(): EvaluationFailure {
  return evaluationFailure('SUBMISSION_OUTCOME_UNKNOWN', 'System One 决策的调用结果无法确认，请勿自动重提', false, false);
}

function upstreamFailure(status: number): EvaluationFailure {
  if (status >= 500) return unknownOutcome();
  const code = status === 400 || status === 413 || status === 422 ? 'INVALID_INPUT'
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
  onUsage?(tokens: AuxiliaryTokens): void | Promise<void>;
}

export function createSystemOneDecisions(ports: SystemOneDecisionPorts) {
  return async function runSystemOneNativeDecisions(options: SystemOneDecisionOptions): Promise<EvaluationFailure | { ok: true; answers: Record<string, unknown>; usage: SystemOneUsage | null }> {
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
    let hasImages: boolean;
    try {
      assertCurrent();
      const state = await prepareState(options.state, { ...context, assertCurrent }, model.id);
      const content = encodeState(state);
      hasImages = content.assets !== undefined;
      body = JSON.stringify({
        model: model.id, ...content,
        questions: Object.fromEntries([...questions.values()].map((question, index) => [`q${index}`, toQuestion(question)])),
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
        headers: { ...headers, 'Content-Type': 'application/json',
          ...(hasImages ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {}) },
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
      if (usage) await options.onUsage?.({
        inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
        cacheReadTokens: usage.cached_tokens, cacheCreateTokens: usage.cache_write_tokens,
      });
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
