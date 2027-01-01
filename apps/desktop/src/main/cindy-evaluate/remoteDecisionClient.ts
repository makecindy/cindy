import { setTimeout as delay } from 'node:timers/promises';
import { REMOTE_AGENT_KINDS, remoteAgentErrorCode, type RemoteAgentKind, type RemoteAgentRequest } from '@cindy/device-link';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import type { DecisionModelExecution, NativeDecisionUsage } from '../../shared/decisionModels.js';
import type { GuestUsageSample } from '../remote-agent/host/guestUsage.js';
import type { RemoteDecisionOutcome, RemoteDecisionOutput, RemoteDecisionUsage, RemoteHostedOutcome } from './remoteDecisionJobs.js';
import { OPENAI_DECISION_EXECUTION, SIMULATED_DECISION_EXECUTION } from './decisionModelExecution.js';

type DecisionsRequest = Extract<RemoteAgentRequest, { op: 'decisions' }>;
export type RemoteDecisionStart = Extract<DecisionsRequest, { action: 'start' }>;
type Invoke = (request: DecisionsRequest) => Promise<unknown>;

export type RemoteHostedDecisionModel = DecisionModelExecution & {
  id: string;
  providerId: string;
  name: string;
  modelName: string;
  subscription: boolean;
};

const POLL_INTERVAL_MS = 250;
const MAX_REMOTE_MODELS = 200;
const MAX_REMOTE_USAGE_SAMPLES = 64;
const KNOWN_BEFORE_SEND_CODES = new Set([
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_RESHARE_NOT_ALLOWED',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_BUSY',
  'REMOTE_AGENT_INVALID',
  'REMOTE_AGENT_UNAVAILABLE',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
    : 0;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseNativeUsage(raw: unknown): NativeDecisionUsage | undefined {
  if (!isRecord(raw) || raw.output_tokens !== 0 || !Number.isSafeInteger(raw.input_tokens)) return undefined;
  const input = nonNegativeInt(raw.input_tokens);
  const cached = nonNegativeInt(raw.cached_tokens);
  const writes = nonNegativeInt(raw.cache_write_tokens);
  if (raw.input_tokens !== input || cached + writes > input) return undefined;
  return { input_tokens: input, output_tokens: 0, cached_tokens: cached, cache_write_tokens: writes };
}

function parseExecution(raw: Record<string, unknown>): DecisionModelExecution {
  const caps = raw.capabilities;
  if (raw.execution_mode !== 'native' || !isRecord(caps)
    || typeof caps.images !== 'boolean' || typeof caps.box !== 'boolean'
    || !Number.isSafeInteger(caps.max_questions)) return SIMULATED_DECISION_EXECUTION;
  const max = nonNegativeInt(caps.max_questions);
  if (max === 0 || max > OPENAI_DECISION_EXECUTION.capabilities.max_questions) return SIMULATED_DECISION_EXECUTION;
  return { execution_mode: 'native', capabilities: { images: caps.images, box: caps.box, max_questions: max } };
}

function parseRemoteDecisionUsage(raw: unknown): RemoteDecisionUsage | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.samples)) return undefined;
  const kindText = cleanText(raw.kind, 64);
  if (!(REMOTE_AGENT_KINDS as readonly string[]).includes(kindText)) return undefined;
  const kind = kindText as RemoteAgentKind;
  const samples: GuestUsageSample[] = [];
  for (const item of raw.samples) {
    if (samples.length >= MAX_REMOTE_USAGE_SAMPLES) break;
    if (!isRecord(item)) continue;
    const model = cleanText(item.model, 512);
    if (!model) continue;
    const sample: GuestUsageSample = {
      model,
      turns: nonNegativeInt(item.turns),
      inputTokens: nonNegativeInt(item.inputTokens),
      outputTokens: nonNegativeInt(item.outputTokens),
      cacheReadTokens: nonNegativeInt(item.cacheReadTokens),
      cacheCreateTokens: nonNegativeInt(item.cacheCreateTokens),
      sdkCostUsd: nonNegativeNumber(item.sdkCostUsd),
    };
    if (!sample.turns && !sample.inputTokens && !sample.outputTokens
      && !sample.cacheReadTokens && !sample.cacheCreateTokens && !sample.sdkCostUsd) continue;
    samples.push(sample);
  }
  return samples.length > 0 ? { kind, samples } : undefined;
}

export async function listRemoteHostedDecisions(
  invoke: Invoke,
  options: { relay?: string; reshareKey?: string } = {},
): Promise<RemoteHostedDecisionModel[]> {
  const reply = await invoke({
    op: 'decisions',
    action: 'list',
    ...(options.relay ? { relay: options.relay } : {}),
    ...(options.reshareKey ? { reshareKey: options.reshareKey } : {}),
  });
  if (!isRecord(reply) || !Array.isArray(reply.models)) return [];
  const models: RemoteHostedDecisionModel[] = [];
  for (const raw of reply.models) {
    if (models.length >= MAX_REMOTE_MODELS) break;
    if (!isRecord(raw)) continue;
    const id = cleanText(raw.id, 512);
    const providerId = cleanText(raw.providerId, 512);
    if (!id || !providerId) continue;
    const modelName = cleanText(raw.modelName, 200) || cleanText(raw.name, 200) || id;
    const name = cleanText(raw.name, 200) || modelName;
    models.push({ id, providerId, name, modelName, subscription: raw.subscription === true, ...parseExecution(raw) });
  }
  return models;
}

function failureFromStartError(error: unknown): Extract<RemoteDecisionOutcome, { ok: false }> {
  if (isMemberBudgetPaused(error)) {
    return { ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', message: '该共享供应商的模型额度已达上限', retryable: false, outcomeKnown: true };
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = remoteAgentErrorCode(message);
  if (code === 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED' || code === 'REMOTE_AGENT_RESHARE_NOT_ALLOWED') {
    return { ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', message: '模型不可用或已停用', retryable: false, outcomeKnown: true };
  }
  if (code === 'REMOTE_AGENT_BUSY') {
    return { ok: false, errorCode: 'BUSY', message: '远程供应商同时处理的判断过多，请稍后再试', retryable: true, outcomeKnown: true };
  }
  if (code && KNOWN_BEFORE_SEND_CODES.has(code)) {
    return { ok: false, errorCode: 'CONNECTION_UNAVAILABLE', message: '远程供应商当前不可用', retryable: false, outcomeKnown: true };
  }
  return { ok: false, errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', message: '远程模型的调用结果无法确认，请勿自动重提', retryable: false, outcomeKnown: false };
}

export interface RemoteHostedCalls {
  start(): Promise<unknown>;
  follow(action: 'read' | 'release'): Promise<unknown>;
}

const unknownOutcome = {
  ok: false, errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', message: '远程模型的调用结果无法确认，请勿自动重提', retryable: false, outcomeKnown: false,
} as const;

export async function runRemoteHostedJob<Output extends object>(
  calls: RemoteHostedCalls,
  parse: (reply: Record<string, unknown>) => Output | undefined,
  signal: AbortSignal,
  onUsage?: (usage: RemoteDecisionUsage) => void,
): Promise<RemoteHostedOutcome<Output>> {
  signal.throwIfAborted();
  let started = false;
  let usageReported = false;
  const emitUsage = (raw: unknown): RemoteDecisionUsage | undefined => {
    const usage = parseRemoteDecisionUsage(raw);
    if (!usage) return undefined;
    if (!usageReported) {
      usageReported = true;
      onUsage?.(usage);
    }
    return usage;
  };
  try {
    let start: unknown;
    try {
      start = await calls.start();
    } catch (error) {
      return failureFromStartError(error);
    }
    if (!isRecord(start) || start.accepted !== true) {
      return { ok: false, errorCode: 'CONNECTION_UNAVAILABLE', message: '远程供应商当前不可用', retryable: false, outcomeKnown: true };
    }
    started = true;
    while (true) {
      signal.throwIfAborted();
      let reply: unknown;
      try {
        reply = await calls.follow('read');
      } catch {
        return unknownOutcome;
      }
      signal.throwIfAborted();
      if (!isRecord(reply)) return unknownOutcome;
      if (reply.state === 'pending') {
        await delay(POLL_INTERVAL_MS, undefined, { signal });
        continue;
      }
      const output = reply.state === 'complete' ? parse(reply) : undefined;
      if (output) {
        const usage = emitUsage(reply.usage);
        return { ok: true, ...output, ...(usage ? { usage } : {}) };
      }
      if (reply.state === 'failed') {
        const errorCode = cleanText(reply.errorCode, 64) || 'UPSTREAM_UNAVAILABLE';
        const message = cleanText(reply.message, 300) || '远程模型出错';
        const usage = emitUsage(reply.usage);
        return {
          ok: false, errorCode, message, retryable: reply.retryable === true, outcomeKnown: reply.outcomeKnown === true,
          ...(usage ? { usage } : {}),
        };
      }
      return unknownOutcome;
    }
  } finally {
    if (started) {
      void Promise.resolve()
        .then(() => calls.follow('release'))
        .then(reply => {
          if (isRecord(reply)) emitUsage(reply.usage);
        })
        .catch(() => undefined);
    }
  }
}

export function runRemoteHostedDecision(
  invoke: Invoke,
  request: RemoteDecisionStart,
  signal: AbortSignal,
  onUsage?: (usage: RemoteDecisionUsage) => void,
): Promise<RemoteDecisionOutcome> {
  const { requestId, relay } = request;
  return runRemoteHostedJob<RemoteDecisionOutput>({
    start: () => invoke(request),
    follow: action => invoke({ op: 'decisions', action, requestId, ...(relay ? { relay } : {}) }),
  }, reply => {
    if (!isRecord(reply.answers)) return undefined;
    const nativeUsage = parseNativeUsage(reply.nativeUsage);
    return {
      model: cleanText(reply.model, 512) || request.model,
      providerId: cleanText(reply.providerId, 512) || request.providerId,
      answers: reply.answers,
      ...(nativeUsage ? { nativeUsage } : {}),
    };
  }, signal, onUsage);
}
