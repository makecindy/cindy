import type { RemoteAgentRequest } from '@cindy/device-link';
import type { UtilityTextAttemptReason } from '../../shared/utilityTextResult.js';
import { unprefixDecisionModelId } from '../cindy-evaluate/decisionModelExecution.js';
import { runRemoteHostedJob } from '../cindy-evaluate/remoteDecisionClient.js';
import type { RemoteDecisionUsage, RemoteHostedOutcome } from '../cindy-evaluate/remoteDecisionJobs.js';

type UtilityTextRequest = Extract<RemoteAgentRequest, { op: 'utility-text' }>;
type Invoke = (request: UtilityTextRequest) => Promise<unknown>;
export type RemoteUtilityTextStart = Extract<UtilityTextRequest, { action: 'start' }>;
export type RemoteUtilityAgentKind = RemoteUtilityTextStart['agentKind'];

export interface RemoteHostedUtilityModel {
  id: string;
  providerId: string;
  agentKind: RemoteUtilityAgentKind;
  modelName: string;
  providerName?: string;
  icon?: string;
  subscription: boolean;
  budget: boolean;
}

export type RemoteUtilityTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: UtilityTextAttemptReason; httpStatus?: number; quotaExhausted?: true };

export interface RemoteUtilityTextOutput {
  model: string;
  providerId: string;
  result: RemoteUtilityTextResult;
}

const MAX_REMOTE_MODELS = 400;
const AGENT_KINDS: readonly RemoteUtilityAgentKind[] = ['codex', 'claude-code', 'pi'];
const REASONS: ReadonlySet<string> = new Set<UtilityTextAttemptReason>([
  'unsupported_transport', 'agent_unavailable', 'model_unavailable', 'not_authenticated', 'auth_probe_failed',
  'api_key_missing', 'endpoint_missing', 'timeout', 'empty_response', 'http_error', 'request_failed',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export async function listRemoteHostedUtilityModels(
  invoke: Invoke,
  options: { relay?: string; reshareKey?: string } = {},
): Promise<RemoteHostedUtilityModel[]> {
  const reply = await invoke({
    op: 'utility-text', action: 'list',
    ...(options.relay ? { relay: options.relay } : {}),
    ...(options.reshareKey ? { reshareKey: options.reshareKey } : {}),
  });
  if (!isRecord(reply) || !Array.isArray(reply.models)) return [];
  const models: RemoteHostedUtilityModel[] = [];
  for (const raw of reply.models) {
    if (models.length >= MAX_REMOTE_MODELS) break;
    if (!isRecord(raw)) continue;
    const id = cleanText(raw.id, 512);
    const providerId = cleanText(raw.providerId, 512);
    const agentKind = AGENT_KINDS.find(kind => kind === raw.agentKind);
    if (!id || !providerId || !agentKind) continue;
    const providerName = cleanText(raw.providerName, 200);
    const icon = cleanText(raw.icon, 64);
    models.push({
      id, providerId, agentKind, modelName: cleanText(raw.modelName, 200) || id,
      ...(providerName ? { providerName } : {}),
      ...(icon ? { icon } : {}),
      subscription: raw.subscription === true,
      budget: raw.budget === true,
    });
  }
  return models;
}

export function pickHostedUtilityModel<Model extends { id: string; agentKind: string }>(
  models: readonly Model[],
  wanted: { model: string; agentKind: string },
): Model | undefined {
  const canonical = unprefixDecisionModelId(wanted.model);
  const matches = models.filter(item => unprefixDecisionModelId(item.id) === canonical);
  const sameAgent = matches.filter(item => item.agentKind === wanted.agentKind);
  const candidates = sameAgent.length > 0 ? sameAgent : matches;
  return candidates.find(item => item.id === wanted.model) ?? candidates[0];
}

function parseResult(raw: unknown): RemoteUtilityTextResult | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.ok === true) return typeof raw.text === 'string' ? { ok: true, text: raw.text } : undefined;
  if (raw.ok !== false) return undefined;
  const httpStatus = Number.isInteger(raw.httpStatus) && (raw.httpStatus as number) >= 100 && (raw.httpStatus as number) <= 599
    ? raw.httpStatus as number : undefined;
  const reason = typeof raw.reason === 'string' && REASONS.has(raw.reason) ? raw.reason as UtilityTextAttemptReason : 'request_failed';
  return {
    ok: false,
    ...(reason === 'http_error' ? httpStatus ? { reason, httpStatus } : { reason: 'request_failed' } : { reason }),
    ...(raw.quotaExhausted === true ? { quotaExhausted: true } : {}),
  };
}

export function runRemoteHostedUtilityText(
  invoke: Invoke,
  request: RemoteUtilityTextStart,
  signal: AbortSignal,
  onUsage?: (usage: RemoteDecisionUsage) => void,
): Promise<RemoteHostedOutcome<RemoteUtilityTextOutput>> {
  const { requestId, relay } = request;
  return runRemoteHostedJob<RemoteUtilityTextOutput>({
    start: () => invoke(request),
    follow: action => invoke({ op: 'utility-text', action, requestId, ...(relay ? { relay } : {}) }),
  }, reply => {
    const result = parseResult(reply.result);
    return result && {
      model: cleanText(reply.model, 512) || request.model,
      providerId: cleanText(reply.providerId, 512) || request.providerId,
      result,
    };
  }, signal, onUsage);
}
