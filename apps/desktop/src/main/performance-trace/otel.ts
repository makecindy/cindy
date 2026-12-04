import { createHash } from 'node:crypto';
import type { DiagnosticPriceSnapshot, DiagnosticReceiptPrice } from '../../shared/regionalMoney';
import type { TraceLineage, TraceLink } from './lineage';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ROOT_CONTEXT, SpanStatusCode, trace, type Span, type Context } from '@opentelemetry/api';
import { TracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace';
import { TASK_TRACE_UI_OPERATIONS, type PerformanceTraceMode } from '../../shared/performanceTrace';

/** Recording-scoped SDK: no global provider, auto instrumentation, network exporter or env config. */
const MAX_SPANS = 3000;
const context = new AsyncLocalStorage<{ recording: LocalTraceRecording; value: Context }>();
let active: LocalTraceRecording | null = null;
const epoch = () => performance.timeOrigin + performance.now();
const hrTime = (ms: number): [number, number] => [
  Math.floor(ms / 1000),
  Math.floor((ms % 1000) * 1_000_000),
];
const nanos = (time: readonly number[]) =>
  (BigInt(time[0]) * 1_000_000_000n + BigInt(time[1])).toString();
const numericKeys = new Set([
  'mcp.rpc_id',
  'mcp.pid',
  'mcp.response_observed',
  'mcp.test_peer_instance',
  'agent.persistence.content_encode',
  'agent.persistence.meta_encode',
  'agent.persistence.encode_calls',
  'gen_ai.upstream.task_link_known',
  'gen_ai.upstream.declared_stream',
  'gen_ai.upstream.sse_response',
  'gen_ai.upstream.body_end_observed',
  'agent.request.preparation_ms',
  'agent.request.diagnostic_projection_ms',
  'agent.request.payload_bytes',
  'agent.request.tool_count',
  'agent.request.message_count',
  'gen_ai.upstream.headers_ms',
  'gen_ai.upstream.http_status',
  'gen_ai.upstream.first_content_ms',
  'gen_ai.upstream.dispatch_to_first_body_chunk_ms',
  'gen_ai.upstream.request_body_bytes',
  'gen_ai.upstream.response_body_bytes',
  'gen_ai.model_source.upstream_responses',
  'gen_ai.model_source.upstream_chat',
  'gen_ai.retry.local_normalization',
  'gen_ai.upstream.completed',
  'gen_ai.upstream.incomplete',
  'gen_ai.upstream.failed',
  'gen_ai.upstream.cancelled',
  'gen_ai.upstream.truncated',
  'ssh.remote_handler_ms',
  'ssh.remote_handler_observed',
  'db.queue_ms',
  'db.worker_wait_ms',
  'db.execution_ms',
  'db.delivery_ms',
  'db.in_flight',
  'db.queued',
  'db.history.read_wait_ms',
  'db.history.projection_ms',
  'db.history.hydration_ms',
  'db.history.validation_ms',
  'db.history.read_calls',
  'db.history.scanned_rows',
  'db.history.scanned_bytes',
  'db.history.page_items',
  'task.session',
  'task.turn',
  'task.cancelled',
  'task.terminal_event_observed',
  'task.unfinished',
  'task.remote',
  'task.remote_receipt',
  'agent.ui.renderer_lag_ms',
  'reply.stream.delta_count',
  'reply.stream.store_batch_count',
  'reply.stream.latest_age_ms',
  'reply.stream.oldest_age_ms',
  'task.native_identity_observed',
  'task.coverage_from_acceptance',
  'task.coverage_terminal_only',
  'task.usage_mirror',
  'task.tool',
  'gen_ai.retry.no_response_waited_ms',
  'gen_ai.retry.next_header_window_ms',
  'gen_ai.retry.attempt',
  'gen_ai.retry.request_link_known',
  'gen_ai.retry.planned_delay_ms',
  'gen_ai.request.sequence',
  'gen_ai.request_start_observed',
  'gen_ai.model_source.claude_message_start',
  'gen_ai.model_source.pi_response_model',
  'tool.provider_execution_ms',
  'tool.provider_review_ms',
  'tool.started_delivery_ms',
  'tool.result_delivery_ms',
  'agent.compaction.duration_known',
  'agent.compaction.local_interval_ms',
  'agent.compaction.sdk_reported_ms',
  'agent.compaction.trigger_manual',
  'agent.compaction.pre_tokens',
  'agent.compaction.post_tokens',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.cache_read_tokens',
  'gen_ai.usage.cache_write_tokens',
  'gen_ai.usage.reasoning_tokens',
  'gen_ai.usage.reported_cost_usd',
  'gen_ai.usage.complete',
  'gen_ai.usage.segments_complete',
  'gen_ai.usage.receipts_truncated',
  'billing.price_snapshot',
  'billing.price_known',
  'billing.price_complete',
  'billing.amount',
  'billing.estimate',
  'billing.approximate',
  'billing.settlement',
  'billing.revision',
  'billing.receipt_pricing_complete',
  'billing.receipt_pricing_count',
]);

export interface LocalSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  links?: Array<{ traceId: string; spanId: string }>;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{
    key: string;
    value: { stringValue?: string; doubleValue?: number; boolValue?: boolean };
  }>;
  status: { code: number };
}
export interface LocalTraceData {
  receiptPricingUnmapped?: number;
  receiptPricing?: Array<{
    receiptSpanId: string;
    turnSpanId: string;
    settlement: number;
    revision: number;
    priceSnapshot: number;
    tokens: DiagnosticReceiptPrice['tokens'];
    variant: DiagnosticReceiptPrice['variant'];
    amount: number;
  }>;
  skippedObservations?: Partial<
    Record<
      | 'delivery_capacity'
      | 'delivery_source_unavailable'
      | 'native_identity_capacity'
      | 'native_identity_invalid'
      | 'native_terminal_unobserved',
      number
    >
  >;
  priceSnapshots?: Array<{ id: number; fingerprint: string; snapshot: DiagnosticPriceSnapshot }>;
  resourceSpans: Array<{
    resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
    scopeSpans: Array<{ scope: { name: string }; spans: LocalSpan[] }>;
  }>;
  droppedSpans: number;
  incompleteSpans: number;
}
export interface DiagnosticSpan {
  context(): { traceId: string; spanId: string };
  link(other: DiagnosticSpan): void;
  linkContext(other: TraceLink): void;
  run<T>(fn: () => T): T;
  /** Only known public model identifiers; aliases, endpoints and custom names are omitted. */
  model(value: unknown, reported?: boolean | 'usage'): void;
  annotate(attributes: Record<string, number>): void;
  end(ok: boolean | undefined, attributes?: Record<string, number>, observedEnd?: number): void;
}

export class LocalTraceRecording {
  private skipped: NonNullable<LocalTraceData['skippedObservations']> = {};
  skipObservation(reason: keyof NonNullable<LocalTraceData['skippedObservations']>): void {
    if (!this.closed) this.skipped[reason] = (this.skipped[reason] ?? 0) + 1;
  }
  private receiptIdentities = new Map<
    string,
    { spanId: string; tokens: DiagnosticReceiptPrice['tokens'] } | null
  >();
  private receiptPricingUnmapped = 0;
  private receiptPrices: NonNullable<LocalTraceData['receiptPricing']> = [];
  registerUsageReceipt(
    parent: DiagnosticSpan,
    id: unknown,
    span: DiagnosticSpan,
    raw: Record<string, unknown>,
  ): void {
    if (
      this.closed ||
      typeof id !== 'string' ||
      !id ||
      id.length > 1024 ||
      raw.complete !== true ||
      this.receiptIdentities.size >= 3000
    )
      return;
    const tokens = {
      inputTokens: raw.inputTokens,
      outputTokens: raw.outputTokens,
      cacheReadTokens: raw.cacheReadTokens,
      cacheCreateTokens: raw.cacheCreateTokens,
      cacheCreate1hTokens: raw.cacheCreate1hTokens ?? 0,
    };
    if (!Object.values(tokens).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0))
      return;
    const key = JSON.stringify([parent.context().spanId, id]);
    // A repeated receipt within one turn is ambiguous; never pick the latest silently.
    this.receiptIdentities.set(
      key,
      this.receiptIdentities.has(key)
        ? null
        : { spanId: span.context().spanId, tokens: tokens as DiagnosticReceiptPrice['tokens'] },
    );
  }
  recordReceiptPricing(
    parent: DiagnosticSpan,
    settlement: number,
    revision: number,
    price: DiagnosticReceiptPrice,
  ): boolean {
    if (this.closed) return false;
    const unknown = () => {
      this.receiptPricingUnmapped++;
      return false;
    };
    if (this.receiptPrices.length >= 3000 || !Number.isFinite(price.amount) || price.amount < 0)
      return unknown();
    const owner = parent.context().spanId;
    const receipt = this.receiptIdentities.get(JSON.stringify([owner, price.receiptId]));
    if (!receipt || JSON.stringify(receipt.tokens) !== JSON.stringify(price.tokens))
      return unknown();
    const snapshot = this.priceSnapshot(price.price);
    if (snapshot === undefined) return unknown();
    const duplicate = this.receiptPrices.some(
      (p) =>
        p.receiptSpanId === receipt.spanId &&
        p.settlement === settlement &&
        p.revision === revision,
    );
    if (duplicate) return true;
    this.receiptPrices.push({
      receiptSpanId: receipt.spanId,
      turnSpanId: owner,
      settlement,
      revision,
      priceSnapshot: snapshot,
      tokens: { ...price.tokens },
      variant: price.variant,
      amount: price.amount,
    });
    return true;
  }
  private spans: LocalSpan[] = [];
  private prices: NonNullable<LocalTraceData['priceSnapshots']> = [];
  priceSnapshot(snapshot: DiagnosticPriceSnapshot): number | undefined {
    if (this.closed) return;
    const bytes = JSON.stringify(snapshot);
    const fingerprint = createHash('sha256').update(bytes).digest('hex');
    const prior = this.prices.find((p) => p.fingerprint === fingerprint);
    if (prior) return prior.id;
    if (this.prices.length >= 256 || bytes.length > 32768) return;
    const id = this.prices.length + 1;
    this.prices.push({ id, fingerprint, snapshot: JSON.parse(bytes) });
    return id;
  }
  private pending = new Set<Span>();
  private count = 0;
  private dropped = 0;
  private incomplete = 0;
  private closed = false;
  private finishCallbacks: Array<() => void> = [];
  private provider: TracerProvider;
  private tracer;
  constructor(
    readonly mode: PerformanceTraceMode = 'performance',
    readonly lineage?: TraceLineage,
  ) {
    const processor: SpanProcessor = {
      onStart: () => {},
      onEnd: (span: ReadableSpan) => {
        this.spans.push({
          traceId: span.spanContext().traceId,
          spanId: span.spanContext().spanId,
          ...(span.parentSpanContext ? { parentSpanId: span.parentSpanContext.spanId } : {}),
          ...(span.links.length
            ? {
                links: span.links.map((link) => ({
                  traceId: link.context.traceId,
                  spanId: link.context.spanId,
                })),
              }
            : {}),
          name: span.name,
          kind: span.kind + 1,
          startTimeUnixNano: nanos(span.startTime),
          endTimeUnixNano: nanos(span.endTime),
          attributes: Object.entries(span.attributes).flatMap<LocalSpan['attributes'][number]>(
            ([key, value]) => {
              if (typeof value === 'number') return [{ key, value: { doubleValue: value } }];
              if (typeof value === 'boolean') return [{ key, value: { boolValue: value } }];
              if (
                ['gen_ai.request.model', 'gen_ai.response.model', 'gen_ai.usage.model'].includes(
                  key,
                ) &&
                typeof value === 'string'
              )
                return [{ key, value: { stringValue: value } }];
              return [];
            },
          ),
          status: { code: span.status.code },
        });
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    };
    this.provider = new TracerProvider({
      spanProcessors: [processor],
      spanLimits: { attributeCountLimit: 24, eventCountLimit: 0, linkCountLimit: 16 },
    });
    this.tracer = this.provider.getTracer('cindy.local-performance');
  }
  start(name: string, startTime = epoch(), root = false): DiagnosticSpan | undefined {
    if (this.closed) return;
    if (this.mode === 'task-chain' && !/^(task\.|agent\.|gen_ai\.)/.test(name)) return;
    if (this.count >= MAX_SPANS) {
      this.dropped++;
      return;
    }
    this.count++;
    const inherited = context.getStore();
    const parent = !root && inherited?.recording === this ? inherited.value : ROOT_CONTEXT;
    const span = this.tracer.startSpan(name, { startTime: hrTime(startTime) }, parent);
    this.pending.add(span);
    const annotate = (attributes: Record<string, number>) => {
      if (!this.pending.has(span)) return;
      for (const [key, value] of Object.entries(attributes)) {
        if (numericKeys.has(key) && Number.isFinite(value) && value >= 0)
          span.setAttribute(key, value);
      }
    };
    return {
      context: () => ({ traceId: span.spanContext().traceId, spanId: span.spanContext().spanId }),
      linkContext: (other) => {
        if (this.pending.has(span)) span.addLink({ context: { ...other, traceFlags: 0 } });
      },
      link: (other) => {
        if (this.pending.has(span))
          span.addLink({ context: { ...other.context(), traceFlags: 1 } });
      },
      annotate,
      model: (value, reported = false) => {
        if (
          typeof value === 'string' &&
          value.length <= 80 &&
          /^(?:auto|gpt-\d+(?:\.\d+)?(?:-(?:sol|astra|luna|mini|nano|codex|pro))?|claude-(?:opus|sonnet|haiku)-\d+(?:[-.]\d+)?(?:-\d{8})?)$/.test(
            value,
          )
        )
          span.setAttribute(
            reported === 'usage'
              ? 'gen_ai.usage.model'
              : reported
                ? 'gen_ai.response.model'
                : 'gen_ai.request.model',
            value,
          );
      },
      run: (fn) => context.run({ recording: this, value: trace.setSpan(parent, span) }, fn),
      end: (ok, attributes = {}, observedEnd) => {
        annotate(attributes);
        if (!this.pending.delete(span)) return;
        span.setStatus({
          code:
            ok === undefined ? SpanStatusCode.UNSET : ok ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        });
        span.end(hrTime(observedEnd ?? epoch()));
      },
    };
  }
  onFinish(callback: () => void): void {
    if (this.closed) callback();
    else this.finishCallbacks.push(callback);
  }
  /** Only validated fixed-vocabulary renderer events reach this entry. They are separate roots. */
  interval(
    name: string,
    start: number,
    duration: number,
    ok: boolean,
    attributes: Record<string, number> = {},
  ): void {
    if (this.closed || this.count >= MAX_SPANS) {
      this.dropped++;
      return;
    }
    this.count++;
    const span = this.tracer.startSpan(name, { startTime: hrTime(start) }, ROOT_CONTEXT);
    for (const [key, value] of Object.entries(attributes))
      if (numericKeys.has(key) && Number.isFinite(value)) span.setAttribute(key, value);
    span.setStatus({
      code: ok === undefined ? SpanStatusCode.UNSET : ok ? SpanStatusCode.OK : SpanStatusCode.ERROR,
    });
    span.end(hrTime(start + duration));
  }
  hasPendingSpans(): boolean {
    return this.pending.size > 0;
  }

  finish(): LocalTraceData {
    if (!this.closed) {
      this.closed = true;
      if (active === this) active = null;
      const end = epoch();
      this.incomplete = this.pending.size;
      for (const span of this.pending) {
        span.setAttribute('cindy.recording_truncated', true);
        span.end(hrTime(end));
      }
      this.pending.clear();
      this.receiptIdentities.clear();
      for (const callback of this.finishCallbacks) {
        try {
          callback();
        } catch {
          /* diagnostics only */
        }
      }
      this.finishCallbacks = [];
      void this.provider.shutdown().catch(() => {});
    }
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'cindy-desktop' } }],
          },
          scopeSpans: [{ scope: { name: 'cindy.local-performance' }, spans: this.spans }],
        },
      ],
      priceSnapshots: this.prices,
      receiptPricing: this.receiptPrices,
      receiptPricingUnmapped: this.receiptPricingUnmapped,
      skippedObservations: { ...this.skipped },
      droppedSpans: this.dropped,
      incompleteSpans: this.incomplete,
    };
  }
}
export function beginLocalTrace(
  mode: PerformanceTraceMode = 'performance',
  lineage?: TraceLineage,
): LocalTraceRecording {
  active?.finish();
  active = new LocalTraceRecording(mode, lineage);
  return active;
}
export function startDiagnosticSpan(name: string): DiagnosticSpan | undefined {
  // An async continuation from an older recording must never join the next recording.
  const inherited = context.getStore();
  if (inherited && inherited.recording !== active) return;
  return active?.start(name);
}
/** Main-only recording identity; callers must not retain business IDs beyond this recording. */
export function currentLocalTrace(): LocalTraceRecording | null {
  const inherited = context.getStore();
  return inherited && inherited.recording !== active ? null : active;
}
/** Local request interval, with a remote monotonic duration; never a remote timestamp. */
export function observePiManagerRequest(
  method: string,
): ((outcome: { ok: boolean; remoteHandlerDurationMs?: number }) => void) | undefined {
  const names: Record<string, string> = {
    'protocol/hello': 'hello',
    'pi/ensure': 'ensure',
    'pi/kill': 'kill',
    'pi/list': 'list',
    'pi/shutdown': 'shutdown',
  };
  return observeSshManagerRequest(method, names, 'pi_manager');
}

export function observeCcManagerRequest(
  method: string,
): ((outcome: { ok: boolean; remoteHandlerDurationMs?: number }) => void) | undefined {
  return observeSshManagerRequest(
    method,
    {
      'protocol/hello': 'hello',
      'query/start': 'start',
      'query/send': 'send',
      'query/setModel': 'set_model',
      'query/setPermissionMode': 'set_permission_mode',
      'query/applyFlagSettings': 'apply_flag_settings',
      'query/getContextUsage': 'get_context_usage',
      'query/interrupt': 'interrupt',
      'query/stopTask': 'stop_task',
      'query/close': 'close',
      'session/attach': 'attach',
      'session/list': 'list',
      'session/kill': 'kill',
    },
    'cc_manager',
  );
}

export function observeCodexSshRequest(method: string): ((ok: boolean) => void) | undefined {
  const finish = observeSshManagerRequest(
    method,
    {
      initialize: 'initialize',
      'thread/start': 'thread_start',
      'thread/resume': 'thread_resume',
      'thread/fork': 'thread_fork',
      'turn/start': 'turn_start',
      'turn/steer': 'turn_steer',
      'turn/interrupt': 'turn_interrupt',
      'thread/read': 'thread_read',
      'thread/unsubscribe': 'thread_unsubscribe',
      'model/list': 'model_list',
    },
    'codex_rpc',
  );
  return finish ? (ok) => finish({ ok }) : undefined;
}

function observeSshManagerRequest(
  method: string,
  names: Record<string, string>,
  manager: 'pi_manager' | 'cc_manager' | 'codex_rpc',
): ((outcome: { ok: boolean; remoteHandlerDurationMs?: number }) => void) | undefined {
  if (!Object.hasOwn(names, method)) return;
  const span = startDiagnosticSpan(`task.ssh.${manager}.${names[method]}`);
  if (!span) return;
  return ({ ok, remoteHandlerDurationMs }) => {
    const known =
      typeof remoteHandlerDurationMs === 'number' &&
      Number.isFinite(remoteHandlerDurationMs) &&
      remoteHandlerDurationMs >= 0 &&
      remoteHandlerDurationMs <= 86_400_000;
    span.end(ok, {
      'ssh.remote_handler_observed': known ? 1 : 0,
      ...(known ? { 'ssh.remote_handler_ms': remoteHandlerDurationMs } : {}),
    });
  };
}

export function traceDiagnosticOperation<T>(name: string, fn: () => T): T {
  const span = startDiagnosticSpan(name);
  if (!span) return fn();
  return span.run(() => {
    try {
      const result = fn();
      if (result instanceof Promise)
        return result.then(
          (value) => {
            span.end(true);
            return value;
          },
          (error) => {
            span.end(false);
            throw error;
          },
        ) as T;
      span.end(true);
      return result;
    } catch (error) {
      span.end(false);
      throw error;
    }
  });
}

/** Renderer intervals are independent roots, not claimed to be propagated IPC parents. */
export function appendRendererSpans(
  data: LocalTraceData,
  events: Array<{
    kind: string;
    label: string;
    at: number;
    durationMs: number;
    outcome?: string;
    deltaCount?: number;
    storeBatchCount?: number;
    latestAgeMs?: number;
  }>,
): void {
  const renderer = new LocalTraceRecording();
  const target = data.resourceSpans[0].scopeSpans[0].spans;
  let available = MAX_SPANS - target.length;
  for (const event of events) {
    if (
      !(event.kind === 'reply-stream' && event.label === 'reply.stream.dom_commit') &&
      !(
        event.kind === 'operation' &&
        (event.label === 'companion.entry.read' || TASK_TRACE_UI_OPERATIONS.has(event.label))
      )
    )
      continue;
    if (available-- <= 0) {
      data.droppedSpans++;
      continue;
    }
    renderer.interval(
      event.label,
      event.at,
      event.durationMs,
      event.kind === 'reply-stream' || event.outcome === 'ok',
      event.kind === 'reply-stream'
        ? {
            'reply.stream.delta_count': event.deltaCount ?? 0,
            'reply.stream.store_batch_count': event.storeBatchCount ?? 0,
            'reply.stream.latest_age_ms': event.latestAgeMs ?? 0,
          }
        : {},
    );
  }
  target.push(...renderer.finish().resourceSpans[0].scopeSpans[0].spans);
}
