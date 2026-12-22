import type { ResponseObserver } from '@cindy/anthropic-compat-proxy';
import { MODEL_REQUEST_SOURCE, type ModelRequestIdentity, type ModelRequestSource } from '@cindy/maker-core/tool-lifecycle';
import type { GhostTurnUsageSegment } from '../../shared/ghost.js';
import { createUsagePricingObserver, readResponseUsage } from './model-usage-pricing.js';

type RecordResponse = (body: unknown) => void;
type Scope = { threadId: string; turnId: string };
const MAX_OBSERVATIONS_PER_TURN = 4096;
const turns = new Map<string, ModelRequestUsageTurn>();
const httpRequests = new WeakMap<object, RecordResponse>();
const asRecord = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 512;
const codexKey = (scope: Scope, input: number, output: number, cached: number) =>
  JSON.stringify([scope.threadId, scope.turnId, input, output, cached]);

export class ModelRequestUsageTurn {
  private readonly links = new Map<string, ModelRequestIdentity | null>();
  private readonly responses = new Map<string, string>();
  private readonly claimed = new Map<string, GhostTurnUsageSegment | null>();

  constructor(private readonly sessionId: string) {
    turns.set(sessionId, this);
  }

  close() {
    if (turns.get(this.sessionId) === this) {
      turns.delete(this.sessionId);
      for (const [key, row] of this.claimed) {
        const identity = this.links.get(key);
        if (row && identity) {
          row.requestId = identity.requestId;
          row.requestStartedAt = identity.requestStartedAt;
        }
      }
    }
    this.links.clear();
    this.responses.clear();
    this.claimed.clear();
  }

  observe(identity: ModelRequestIdentity, scope?: Scope): RecordResponse {
    let previous: string | undefined;
    return value => {
      if (turns.get(this.sessionId) !== this) return;
      if (this.links.size >= MAX_OBSERVATIONS_PER_TURN || this.responses.size >= MAX_OBSERVATIONS_PER_TURN) {
        turns.delete(this.sessionId);
        this.close();
        return;
      }
      let key: string;
      if (scope) {
        const usage = readResponseUsage(value);
        if (!usage || !validId(usage.responseId)) return;
        key = codexKey(scope, usage.inputTokens, usage.outputTokens, usage.cacheReadTokens);
        const duplicate = this.responses.get(usage.responseId);
        if (duplicate) {
          this.links.set(duplicate, null);
          this.links.set(key, null);
          return;
        }
        this.responses.set(usage.responseId, key);
      } else {
        const event = asRecord(value);
        const id = event?.type === 'message_start' ? asRecord(event.message)?.id : event?.id;
        if (!validId(id) || (event?.type && event.type !== 'message_start' && event.type !== 'message')) return;
        key = 'cc:' + id;
        if (previous === key) return;
      }
      if (previous) this.links.set(previous, null);
      this.links.set(key, previous || this.links.has(key) ? null : identity);
      previous = key;
    };
  }

  project(raw: { [MODEL_REQUEST_SOURCE]?: ModelRequestSource }, row: GhostTurnUsageSegment) {
    const source = raw[MODEL_REQUEST_SOURCE];
    if (!source || row.requestId || !this.links.size) return;
    let key: string;
    if (source.agent === 'claude-code') {
      key = 'cc:' + source.messageId;
    } else {
      if (row.inputTokens === undefined || row.outputTokens === undefined) return;
      const cached = row.cacheReadTokens ?? 0;
      key = codexKey(source, row.inputTokens + cached + (row.cacheCreationTokens ?? 0), row.outputTokens, cached);
    }
    if (!this.links.has(key)) return;
    const ambiguous = this.claimed.has(key) || row.requestBoundaryUnknown || row.complete === false;
    this.claimed.set(key, ambiguous ? null : row);
    return !ambiguous;
  }
}

export function captureModelResponse(sessionId: string, identity: ModelRequestIdentity, scope?: Scope) {
  return turns.get(sessionId)?.observe(identity, scope);
}

export function bindHttpModelRequest(headers: object, sessionId: string, identity: ModelRequestIdentity, scope?: Scope) {
  const record = captureModelResponse(sessionId, identity, scope);
  if (record) httpRequests.set(headers, record);
}

export function takeHttpModelRequest(headers: object) {
  const record = httpRequests.get(headers);
  httpRequests.delete(headers);
  return record;
}

export class WebSocketModelUsage {
  private pending?: { record: RecordResponse; responseId?: string };
  private outstanding = 0;

  begin(record?: RecordResponse) {
    this.outstanding++;
    this.pending = record && this.outstanding === 1 ? { record } : undefined;
  }

  expects(message: Buffer) {
    return this.outstanding > 0 && ((!!this.pending && message.includes('"response.created"'))
      || message.includes('"response.failed"') || message.includes('"response.cancelled"')
      || message.includes('"response.completed"') || message.includes('"response.incomplete"') || message.includes('"error"'));
  }

  receive(event: Record<string, unknown>) {
    const pending = this.pending;
    const id = asRecord(event.response)?.id;
    if (event.type === 'response.created') {
      if (pending && !pending.responseId && validId(id)) pending.responseId = id;
      else this.pending = undefined;
      return;
    }
    const completed = event.type === 'response.completed' || event.type === 'response.incomplete';
    if (!completed && event.type !== 'response.failed' && event.type !== 'response.cancelled' && event.type !== 'error') return;
    this.outstanding = Math.max(0, this.outstanding - 1);
    this.pending = undefined;
    if (completed && pending?.responseId && pending.responseId === id) pending.record(event);
  }
}

export const observeClaudeModelResponse: ResponseObserver = ctx => {
  const record = takeHttpModelRequest(ctx.requestHeaders);
  return record && ctx.status >= 200 && ctx.status < 300
    ? createUsagePricingObserver(ctx.responseHeaders['content-type'] ?? '', record, ctx.responseHeaders['content-encoding'] ?? '', 'id')
    : null;
};
