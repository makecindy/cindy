import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import type { CindyEvaluateToolRequest } from 'cindy-tools';
import { GatewayConnectionError } from '../model-access/gatewayConnectionCore.js';
import type { UtilityTextRequestOptions } from '../utility-model/oneShotCandidatesCore.js';
import { computeGatewayTurnCost } from '../usage/turnCostCalculator.js';
import { parseGatewayMediaBillingHeader } from '../usage/gatewayMediaBillingHeader.js';
import type { GatewayMediaBillingRecorder } from '../usage/gatewayMediaBillingCore.js';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import { EvaluationError } from './errors.js';
import { evaluationFailure, ownModelFailure } from './ownModelFailure.js';
import type { OwnDecisionModel } from './ownModelsCore.js';
import { planTextDecisions, readTextDecisionAnswers } from './textDecisions.js';
import { EVALUATION_GUIDE } from './guide.js';
import { MAX_BYTES, prepareState, responseJson, type EvaluationContext } from './decisionInput.js';
import { decisionsNativeFirst } from './decisionModelExecution.js';

const OWN_MODEL_TIMEOUT_MS = 60_000;

export type EvaluationApi = 'decisions' | 'rerank';
export type EvaluationModelRow = { id: string; provider_id: string; name: string } & Record<string, unknown>;

export interface EvaluationGatewayConnection {
  baseUrl: string;
  apiKey: string;
  onUnauthorized(): void;
}

export interface EvaluationRemoteCall {
  agentDeviceId: string;
  providerId?: string;
  modelId?: string;
  questions: Record<string, unknown>;
  state: unknown;
  assertCurrent(): void;
  readImage?: EvaluationContext['readImage'];
  signal?: AbortSignal;
}

export interface EvaluationNativeCall {
  model: OwnDecisionModel;
  questions: Record<string, unknown>;
  state: unknown;
  context: EvaluationContext;
}

export interface EvaluationServicePorts {
  ownerGeneration(): unknown;
  listModels(api: EvaluationApi): EvaluationModelRow[];
  ownModels: {
    list(): OwnDecisionModel[];
    resolve(modelId: string, providerId?: string): OwnDecisionModel | undefined;
  };
  remote?: {
    list(): Promise<DecisionModelExecution[]>;
    call(input: EvaluationRemoteCall): Promise<Record<string, unknown>>;
  };
  native?: { run(input: EvaluationNativeCall): Promise<Record<string, unknown>> };
  systemOne?: { run(input: EvaluationNativeCall): Promise<Record<string, unknown>> };
  unsupportedMessage?: { remote: string; native: string };
  requestUtilityText(prompt: string, options: UtilityTextRequestOptions): Promise<UtilityTextResult>;
  gatewayConnection(): EvaluationGatewayConnection;
  refreshGatewayModels(): Promise<void>;
  priceQuote(model: string): Promise<ModelPriceQuote | undefined>;
  prepareBilling(input: {
    model: string;
    sessionId?: string;
    estimatedBilling: () => { amount: number; currency: 'USD' | 'CNY' } | null;
  }): Promise<GatewayMediaBillingRecorder>;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export async function readEvaluationImageFile(path: string): Promise<Buffer> {
  const file = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_BYTES)) throw new EvaluationError('INVALID_INPUT', '图片文件过大或不是普通文件');
    const size = Number(stat.size);
    const data = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const bound = await fs.stat(path, { bigint: true });
    if (offset !== size || bound.dev !== stat.dev || bound.ino !== stat.ino) throw new EvaluationError('INVALID_INPUT', '图片文件在读取期间发生变化');
    return data.subarray(0, offset);
  } finally { await file.close(); }
}

function assertDecisionInput(request: CindyEvaluateToolRequest): asserts request is CindyEvaluateToolRequest & { questions: Record<string, unknown> } {
  if (!request.questions || typeof request.questions !== 'object' || Array.isArray(request.questions) || !Object.keys(request.questions).length || (request.state === null || (typeof request.state !== 'string' && typeof request.state !== 'object'))) throw new EvaluationError('INVALID_INPUT', 'decisions 必须提供 questions 和 state');
  for (const question of Object.values(request.questions)) {
    if (!question || typeof question !== 'object' || !('type' in question) || !['noul', 'choice', 'score', 'box'].includes(String(question.type)) || !('instructions' in question) || typeof question.instructions !== 'string') throw new EvaluationError('INVALID_INPUT', '问题必须提供合法 type 和 instructions');
  }
}

export function createEvaluationService(ports: EvaluationServicePorts) {
  const unsupported = (kind: 'remote' | 'native') =>
    new EvaluationError('UNSUPPORTED_CAPABILITY', ports.unsupportedMessage?.[kind] ?? '当前主机不支持这种模型');

  function readOwnDecisionModels(): OwnDecisionModel[] {
    try {
      return ports.ownModels.list().filter(model => model.execution_mode !== 'native'
        || (model.nativeAuth === 'systemone' ? Boolean(ports.systemOne) : Boolean(ports.native)));
    } catch { return []; }
  }

  function selectOwnDecisionModel(request: CindyEvaluateToolRequest, native: readonly { id: string }[]): OwnDecisionModel | undefined {
    if (request.provider_id === 'xd') return undefined;
    const external = Boolean(request.provider_id);
    if (!external && (!request.model_id || native.some(item => item.id === request.model_id))) return undefined;
    if (!request.model_id) throw new EvaluationError('MODEL_REQUIRED', '请从 list_models 返回的模型中指定 model_id');
    const match = ports.ownModels.resolve(request.model_id, request.provider_id || undefined);
    if (!match && external) throw new EvaluationError('MODEL_NOT_AUTHORIZED', '模型不可用或已停用');
    return match;
  }

  async function callEvaluate(request: CindyEvaluateToolRequest, context: EvaluationContext): Promise<Record<string, unknown>> {
    let submitted = false;
    let finishBilling: (() => void) | undefined;
    const generation = ports.ownerGeneration();
    const assertCurrent = () => {
      context.signal?.throwIfAborted();
      context.assertCurrent();
      if (ports.ownerGeneration() !== generation) throw new EvaluationError('ACCOUNT_CHANGED', '调用期间账号发生变化');
    };
    try {
      assertCurrent();
      const api = request.action === 'list_models' ? request.api : request.action;
      if (api !== 'decisions' && api !== 'rerank') throw new EvaluationError('INVALID_INPUT', 'api 必须是 decisions 或 rerank');
      const models = ports.listModels(api);
      if (request.action === 'list_models') {
        if (api === 'rerank') return { ok: true, models, guide: EVALUATION_GUIDE[api] };
        if (request.include_remote === true && !ports.remote) throw unsupported('remote');
        const remote = request.include_remote === true && ports.remote ? await ports.remote.list() : [];
        assertCurrent();
        return { ok: true, guide: EVALUATION_GUIDE[api], models: [
          ...models.map(item => ({ ...item, source: 'cindy' })),
          ...[
            ...readOwnDecisionModels().map(({ id, provider_id, name, source, subscription, execution_mode, capabilities }) => ({
              id, provider_id, name, source, subscription, execution_mode, capabilities,
            })),
            ...remote,
          ].sort(decisionsNativeFirst),
        ] };
      }
      if (api === 'rerank' && request.agent_device_id) {
        throw new EvaluationError('INVALID_INPUT', '重排暂不支持远程供应商');
      }
      if (api === 'decisions' && request.agent_device_id) {
        if (!ports.remote) throw unsupported('remote');
        assertDecisionInput(request);
        return await ports.remote.call({
          agentDeviceId: request.agent_device_id,
          providerId: request.provider_id,
          modelId: request.model_id,
          questions: request.questions,
          state: request.state,
          assertCurrent,
          readImage: context.readImage,
          ...(context.signal ? { signal: context.signal } : {}),
        });
      }
      const own = api === 'decisions' ? selectOwnDecisionModel(request, models) : undefined;
      if (!own && request.provider_id && request.provider_id !== 'xd') throw new EvaluationError('MODEL_NOT_FOUND', '该来源不支持决策或重排');
      const model = own?.id ?? request.model_id ?? (models.length === 1 ? models[0].id : undefined);
      if (!model) throw new EvaluationError('MODEL_REQUIRED', '请从 list_models 返回的模型中指定 model_id');
      if (!own && !models.some(item => item.id === model)) throw new EvaluationError('MODEL_NOT_AUTHORIZED', '模型不可用或已停用');
      let body: Record<string, unknown>;
      if (api === 'decisions') {
        assertDecisionInput(request);
        if (own?.execution_mode === 'native') {
          const nativeRunner = own.nativeAuth === 'systemone' ? ports.systemOne : ports.native;
          if (!nativeRunner) throw unsupported('native');
          const result = await nativeRunner.run({
            model: own, questions: request.questions, state: request.state, context: { ...context, assertCurrent },
          });
          if (result.ok !== true) return result;
          return { ...result, model: own.id, provider_id: own.provider_id, source: 'own', estimated_cost: null };
        }
        if (own) {
          const plan = planTextDecisions(request.questions, request.state);
          if (typeof plan === 'string') throw new EvaluationError('INVALID_INPUT', plan);
          assertCurrent();
          let answers = null as Record<string, unknown> | null;
          let blocked = false;
          submitted = true;
          const result = await ports.requestUtilityText(plan.prompt, {
            source: 'decisions', sessionId: context.sessionId, providerId: own.provider_id, agentKind: own.agentKind,
            model: own.id, maxTokens: plan.maxTokens, timeoutMs: OWN_MODEL_TIMEOUT_MS, disableReasoning: true,
            ...(context.signal ? { signal: context.signal } : {}),
            validateResponse: text => (answers = readTextDecisionAnswers(text, plan)) !== null,
            beforeDispatch: async () => {
              try { assertCurrent(); return true; } catch { blocked = true; return false; }
            },
          });
          if (blocked) submitted = false;
          assertCurrent();
          if (!result.ok) return ownModelFailure(result);
          answers ??= readTextDecisionAnswers(result.text, plan);
          if (!answers) return evaluationFailure('BAD_MODEL_OUTPUT', '所选模型没有按题目给出概率，可重试或换用其他模型', true);
          return { ok: true, model: own.id, provider_id: own.provider_id, source: 'own', answers, usage: null, estimated_cost: null };
        }
        body = { model, questions: request.questions, state: await prepareState(request.state, { ...context, assertCurrent }, model) };
      } else {
        if (typeof request.query !== 'string' || !Array.isArray(request.documents) || !request.documents.length || request.documents.some(item => typeof item !== 'string') || (request.top_n !== undefined && (!Number.isInteger(request.top_n) || request.top_n < 1 || request.top_n > request.documents.length))) throw new EvaluationError('INVALID_INPUT', 'rerank 必须提供 query、非空 documents 和合法的 top_n');
        body = { model, query: request.query, documents: request.documents, ...(request.top_n !== undefined ? { top_n: request.top_n } : {}) };
      }
      const encoded = JSON.stringify(body);
      if (Buffer.byteLength(encoded) > MAX_BYTES) throw new EvaluationError('INVALID_INPUT', '请求体超过 32 MiB');
      let connection = ports.gatewayConnection();
      const quote = await ports.priceQuote(model);
      let estimate: { amount: number; currency: 'USD' | 'CNY' } | null = null;
      const recordBilling = await ports.prepareBilling({ model, sessionId: context.sessionId,
        estimatedBilling: () => estimate });
      finishBilling = recordBilling.finish;
      assertCurrent();
      const currentConnection = ports.gatewayConnection();
      if (currentConnection.baseUrl !== connection.baseUrl || currentConnection.apiKey !== connection.apiKey) throw new EvaluationError('ACCOUNT_CHANGED', '模型连接发生变化');
      if (!ports.listModels(api).some(item => item.id === model)) throw new EvaluationError('MODEL_NOT_AUTHORIZED', '模型已停用');
      const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(context.signal ? [context.signal] : [])]);
      submitted = true;
      const dispatch = () => ports.fetch(new URL(api === 'decisions' ? '/api/alpha/decisions' : '/v1/rerank', connection.baseUrl).toString(), {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${connection.apiKey}`, 'Content-Type': 'application/json' }, body: encoded,
      });
      let response = await dispatch();
      if (response.status === 401) {
        connection.onUnauthorized();
        const rejected = await responseJson(response).catch(() => ({} as Record<string, unknown>));
        const rejectedError = rejected.error as { message?: unknown } | undefined;
        const rejectedMessage = String(rejectedError?.message ?? 'HTTP 401').split(connection.apiKey).join('[redacted]').slice(0, 1000);
        await ports.refreshGatewayModels();
        assertCurrent();
        signal.throwIfAborted();
        const refreshed = ports.gatewayConnection();
        if (refreshed.apiKey === connection.apiKey) return evaluationFailure('CONNECTION_UNAVAILABLE', `Cindy AI 凭证已被拒绝，请重新连接：${rejectedMessage}`);
        if (!ports.listModels(api).some(item => item.id === model)) return evaluationFailure('MODEL_NOT_AUTHORIZED', '模型不可用或已停用');
        connection = refreshed;
        response = await dispatch();
        if (response.status === 401) connection.onUnauthorized();
      }
      const actualBilling = parseGatewayMediaBillingHeader(response.headers.get('X-Nova-AIGateway-Billing'))
        ? recordBilling(response) : undefined;
      let data: Record<string, unknown>;
      try {
        data = await responseJson(response).catch((error): Record<string, unknown> => {
          if (!response.ok) return {};
          throw error;
        });
      } finally { await actualBilling; }
      if (!response.ok) {
        const error = data.error as { message?: unknown } | undefined;
        const detail = String(error?.message ?? `HTTP ${response.status}`).split(connection.apiKey).join('[redacted]').slice(0, 1000);
        const code = response.status === 400 ? 'INVALID_INPUT' : response.status === 403 ? 'MODEL_NOT_AUTHORIZED' : response.status === 404 ? 'MODEL_NOT_FOUND' : response.status === 401 ? 'CONNECTION_UNAVAILABLE' : 'UPSTREAM_UNAVAILABLE';
        if (response.status >= 500) return evaluationFailure(code, `${detail}；请求可能已执行，请勿自动重提`, false, false);
        return evaluationFailure(code, detail, response.status === 429);
      }
      const usage = data.usage as Record<string, unknown> | undefined;
      const inputTokens = api === 'rerank' ? usage?.total_tokens : usage?.input_tokens;
      const outputTokens = api === 'rerank' ? 0 : usage?.output_tokens;
      if (typeof inputTokens === 'number' && Number.isFinite(inputTokens) && inputTokens >= 0 && typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens >= 0) {
        const amount = computeGatewayTurnCost({ inputTokens, outputTokens, cacheReadTokens: 0, cacheCreateTokens: 0 }, quote);
        if (amount !== null && Number.isFinite(amount) && quote) estimate = { amount: amount * (1 - (quote.costDiscount ?? 0)), currency: quote.currency };
      }
      if (!actualBilling) await recordBilling(response);
      assertCurrent();
      if (api === 'decisions' && !Object.hasOwn(data, 'answers')) throw new Error('Invalid decisions response');
      if (api === 'decisions') return { ok: true, model: data.model ?? model, answers: data.answers, usage: data.usage, estimated_cost: estimate };
      if (!Array.isArray(data.results)) throw new Error('Invalid rerank response');
      const results = data.results.map(item => {
        if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= request.documents!.length || typeof item.relevance_score !== 'number' || !Number.isFinite(item.relevance_score)) throw new Error('Invalid rerank result');
        return { index: item.index, relevance_score: item.relevance_score };
      });
      return { ok: true, model: data.model ?? model, results, usage: data.usage, estimated_cost: estimate };
    } catch (error) {
      if (error instanceof EvaluationError || error instanceof GatewayConnectionError) return evaluationFailure(
        error.code, submitted ? `${error.message}；请求可能已经执行，请勿自动重提` : error.message, false, !submitted,
      );
      return submitted ? evaluationFailure('SUBMISSION_OUTCOME_UNKNOWN', '请求结果无法确认，请勿自动重提', false, false)
        : evaluationFailure('INVALID_INPUT', '调用未发出，请检查参数、图片和连接状态');
    } finally { finishBilling?.(); }
  }

  return { callEvaluate };
}
