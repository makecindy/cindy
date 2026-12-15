import { usageTokenCount, type AuxiliaryTokens } from '../../shared/auxiliaryUsage.js';
import type { NativeDecisionUsage } from '../../shared/decisionModels.js';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { getChatgptBridgeAuthForDispatch } from '../maker-host/anthropic-responses-bridge-host.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { acquireSubscriptionAccount } from '../subscription-accounts/runtime.js';
import { MAX_BYTES, prepareState, responseJson, type EvaluationContext } from './decisionInput.js';
import { OPENAI_DECISION_ENDPOINT, OPENAI_DECISION_EXECUTION, OPENAI_DECISION_MODEL } from './decisionModelExecution.js';
import { isRecord, readDecisionQuestions, type DecisionQuestion } from './decisionQuestions.js';
import { EvaluationError } from './errors.js';
import { evaluationFailure, type EvaluationFailure } from './ownModelFailure.js';
import { readOwnDecisionRouteHeaders, resolveOwnDecisionModel, type OwnDecisionModel } from './ownModels.js';

const NATIVE_TIMEOUT_MS = 60_000;

function readApiKeyHeaders(model: OwnDecisionModel): Record<string, string> {
  const configured = new Headers(readOwnDecisionRouteHeaders(model));
  const key = readCustomProviderKey(model.provider_id, model.agentKind)?.trim();
  const legacyKey = configured.get('x-api-key');
  const authorization = key ? `Bearer ${key}`
    : configured.get('authorization') || (legacyKey ? `Bearer ${legacyKey}` : null);
  const headers: Record<string, string> = {};
  if (authorization) headers.Authorization = authorization;
  for (const name of ['OpenAI-Organization', 'OpenAI-Project']) {
    const value = configured.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

function toQuestion(question: DecisionQuestion, name: string) {
  const { instructions } = question;
  if (question.type === 'noul') {
    const criteria = [instructions];
    if (question.criteria?.true) criteria.push(`The condition is true when: ${question.criteria.true}`);
    if (question.criteria?.false) criteria.push(`The condition is false when: ${question.criteria.false}`);
    return { name, type: 'predicate', instructions: criteria.join('\n') };
  }
  if (question.type === 'choice') {
    return { name, type: 'choice', instructions,
      choices: question.options.map(([value, description]) => ({ value, description })) };
  }
  return { name, type: 'score', instructions,
    levels: question.levels.map((description, index) => ({ label: String(index), description })) };
}

function toInput(state: unknown) {
  if (typeof state === 'string') return state;
  if (!Array.isArray(state) || !state.length) return JSON.stringify(state);
  return [{ role: 'user', content: state.map(item => {
    if (isRecord(item) && item.type === 'image_url' && isRecord(item.image_url)) {
      return { type: 'input_image', image_url: item.image_url.url };
    }
    const text = isRecord(item) && item.type === 'text' && typeof item.text === 'string'
      ? item.text : typeof item === 'string' ? item : JSON.stringify(item);
    return { type: 'input_text', text };
  }) }];
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function readProbabilities(raw: unknown, values: Array<string | number>): Record<string, number> | null {
  if (!Array.isArray(raw) || raw.length !== values.length) return null;
  const remaining = new Set(values);
  const entries: Array<[string, number]> = [];
  for (const item of raw) {
    if (!isRecord(item) || !isProbability(item.probability)
      || (typeof item.value !== 'string' && typeof item.value !== 'number')
      || !remaining.delete(item.value)) return null;
    entries.push([String(item.value), item.probability]);
  }
  return Object.fromEntries(entries);
}

function readAnswer(answer: Record<string, unknown>, question: DecisionQuestion): unknown {
  if (question.type === 'noul') {
    return answer.type === 'predicate' && isProbability(answer.probability)
      ? { type: 'noul', noul: answer.probability } : null;
  }
  if (answer.type !== question.type || !isProbability(answer.confidence)) return null;
  const { confidence } = answer;
  if (question.type === 'choice') {
    const probabilities = readProbabilities(answer.probabilities, question.options.map(([value]) => value));
    return probabilities && typeof answer.choice === 'string' && Object.hasOwn(probabilities, answer.choice)
      ? { type: 'choice', choice: answer.choice, probabilities, confidence } : null;
  }
  const probabilities = readProbabilities(answer.probabilities, question.levels.map((_, index) => index));
  const { score } = answer;
  if (!probabilities || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > question.levels.length - 1) return null;
  const legend = Object.fromEntries(question.levels.map((label, index) => [String(index), label]));
  return { type: 'score', score, probabilities, confidence, legend };
}

function readAnswers(raw: unknown, questions: ReadonlyMap<string, DecisionQuestion>): Record<string, unknown> | null {
  if (!Array.isArray(raw) || raw.length !== questions.size) return null;
  const byName = new Map<string, Record<string, unknown>>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string' || byName.has(item.name)) return null;
    byName.set(item.name, item);
  }
  const answers: Array<[string, unknown]> = [];
  for (const [index, [id, question]] of [...questions].entries()) {
    const answer = byName.get(`q${index}`);
    const parsed = answer && readAnswer(answer, question);
    if (!parsed) return null;
    answers.push([id, parsed]);
  }
  return Object.fromEntries(answers);
}

function readUsage(raw: unknown): NativeDecisionUsage | null {
  if (!isRecord(raw) || raw.output_tokens !== 0) return null;
  const input = usageTokenCount(raw.input_tokens);
  if (input === undefined) return null;
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const cached = usageTokenCount(details.cached_tokens) ?? 0;
  const writes = usageTokenCount(details.cache_write_tokens) ?? 0;
  if (cached + writes > input) return null;
  return { input_tokens: input, output_tokens: 0, cached_tokens: cached, cache_write_tokens: writes };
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
  remote?: { ownComputer: boolean };
  onUsage?(usage: NativeDecisionUsage): void | Promise<void>;
}): Promise<EvaluationFailure | { ok: true; answers: Record<string, unknown>; usage: NativeDecisionUsage | null }> {
  const { model, context } = options;
  const mode = model.nativeAuth;
  if (!mode) return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选供应商未启用 OpenAI 原生决策');
  const questions = readDecisionQuestions(options.questions, {
    maxQuestions: OPENAI_DECISION_EXECUTION.capabilities.max_questions, minOptions: 2, maxOptions: 255,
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
        resuming: false, ...(options.remote ? { remote: true, ownComputer: options.remote.ownComputer } : {}),
      });
      if (mode === 'subscription_pool' && !lease) return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 订阅池没有可用账号');
      assertCurrent();
      lease?.assertDispatchable();
      lease?.running(true);
      const auth = await getChatgptBridgeAuthForDispatch(mode === 'subscription_pool' ? 'openai' : model.provider_id, lease?.account);
      headers = auth.accessToken.trim() ? { Authorization: `Bearer ${auth.accessToken}` } : {};
      credentialStillCurrent = auth.canDispatch;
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
    if (error instanceof EvaluationError) return evaluationFailure(error.code, error.message);
    return evaluationFailure('CONNECTION_UNAVAILABLE', 'OpenAI 决策请求未发出，请检查连接或登录状态');
  } finally {
    lease?.release();
  }
}
