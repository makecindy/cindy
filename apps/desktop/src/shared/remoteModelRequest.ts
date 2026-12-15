export const REMOTE_MODEL_REQUEST_VERSION = 1;
export const REMOTE_MODEL_REQUEST_MAX_CHARS = 1_000_000;
export const REMOTE_MODEL_REQUEST_TIMEOUT_MS = 1_000;
export const REMOTE_MODEL_REQUEST_TURN_TIMEOUT_MS = 5_000;
export const REMOTE_MODEL_REQUEST_MAX_RETAINED = 16_384;

export type RemoteModelRequestAgentKind = 'cc' | 'codex' | 'pi' | 'acp';
export type RemoteModelRequestFailureAction = 'allow' | 'skip' | 'block';

export interface RemoteModelRequestRetainedItem {
  token: string;
  chars: number;
  preview: string;
}

export interface RemoteModelRequestTurn {
  generation: string;
  onFailure: RemoteModelRequestFailureAction;
}

export interface RemoteModelRequestEnvelope {
  requestId: string;
  requestStartedAt: number;
  generation: string;
  budgetMs: number;
  agentKind: RemoteModelRequestAgentKind;
  request: Record<string, unknown>;
  retained?: RemoteModelRequestRetainedItem[];
}

export type RemoteModelRequestVerdict =
  | { action: 'allow' }
  | { action: 'transform'; request: Record<string, unknown> }
  | { action: 'skip' | 'block'; reason: string };

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GENERATION = /^[A-Za-z0-9_:-]{1,128}$/;
const RETAINED_TOKEN = /^[0-9a-f]{16}$/;
const MAX_PREVIEW_CHARS = 2_000;
const MAX_REASON_CHARS = 200;
const AGENT_KINDS: readonly unknown[] = ['cc', 'codex', 'pi', 'acp'] satisfies RemoteModelRequestAgentKind[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new Error('Invalid remote model request');
}

export function parseRemoteModelRequestRetained(value: unknown): RemoteModelRequestRetainedItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > REMOTE_MODEL_REQUEST_MAX_RETAINED) invalid();
  return value.map((item) => {
    if (!isRecord(item) || typeof item.token !== 'string' || !RETAINED_TOKEN.test(item.token)
      || !Number.isSafeInteger(item.chars) || (item.chars as number) < 0
      || typeof item.preview !== 'string' || item.preview.length > MAX_PREVIEW_CHARS) invalid();
    return { token: item.token, chars: item.chars as number, preview: item.preview };
  });
}

export function parseRemoteModelRequestEnvelope(value: unknown): RemoteModelRequestEnvelope {
  if (!isRecord(value)) invalid();
  const { requestId, requestStartedAt, generation, budgetMs, agentKind, request } = value;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)
    || typeof generation !== 'string' || !GENERATION.test(generation)
    || !Number.isSafeInteger(requestStartedAt) || (requestStartedAt as number) < 0
    || typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0
    || !AGENT_KINDS.includes(agentKind) || !isRecord(request)) invalid();
  const retained = parseRemoteModelRequestRetained(value.retained);
  if (JSON.stringify({ request, retained }).length > REMOTE_MODEL_REQUEST_MAX_CHARS) invalid();
  return {
    requestId,
    requestStartedAt: requestStartedAt as number,
    generation,
    budgetMs: Math.min(budgetMs, REMOTE_MODEL_REQUEST_TIMEOUT_MS),
    agentKind: agentKind as RemoteModelRequestAgentKind,
    request,
    ...(retained?.length ? { retained } : {}),
  };
}

export function parseRemoteModelRequestVerdict(value: unknown): RemoteModelRequestVerdict {
  if (!isRecord(value)) invalid();
  if (value.action === 'allow') return { action: 'allow' };
  if (value.action === 'transform') {
    if (!isRecord(value.request)) invalid();
    return { action: 'transform', request: value.request };
  }
  if (value.action !== 'skip' && value.action !== 'block') invalid();
  return { action: value.action, reason: typeof value.reason === 'string' ? value.reason.slice(0, MAX_REASON_CHARS) : '' };
}
