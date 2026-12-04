import type { DiagnosticSpan, LocalTraceRecording } from './otel';

const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object'
  && !Array.isArray(v) ? v as Record<string, unknown> : {};
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
/** Claude's SDK aggregate/cost can be cumulative. Only proven complete turn segments yield totals. */
export function claudeTaskUsage(value: unknown): Record<string, unknown> {
  const data = object(value);
  const segments = Array.isArray(data.usageSegments) ? data.usageSegments : [];
  const complete = data.usageSegmentsComplete === true && segments.length > 0 && segments.length <= 1000;
  const usage: Record<string, unknown> = { segments, segmentsComplete: complete };
  if (!complete) return usage;
  const unique = new Map<unknown, Record<string, unknown>>();
  for (const raw of segments) { const s = object(raw); unique.set(typeof s.id === 'string' ? s.id : raw, s); }
  for (const [target, source] of Object.entries({ inputTokens: 'inputTokens', outputTokens: 'outputTokens',
    cacheReadTokens: 'cacheReadTokens', cacheCreationTokens: 'cacheCreateTokens' })) {
    const values = [...unique.values()].map(s => s[source]);
    if (values.every(finite)) usage[target] = values.reduce((a, b) => a + b, 0);
  }
  return usage;
}
/** Consume the engine's turn delta, never a session cumulative status or inferred price. */
export function appendTaskUsage(recording: LocalTraceRecording, parent: DiagnosticSpan | undefined,
  value: unknown): void {
  if (!parent) return;
  const usage = object(value);
  const fields = {
    'gen_ai.usage.input_tokens': usage.promptTokens ?? usage.inputTokens,
    'gen_ai.usage.output_tokens': usage.completionTokens ?? usage.outputTokens,
    'gen_ai.usage.cache_read_tokens': usage.cachedTokens ?? usage.cacheReadTokens,
    'gen_ai.usage.cache_write_tokens': usage.cacheCreationTokens,
    'gen_ai.usage.reasoning_tokens': usage.reasoningTokens,
  };
  parent.annotate(Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, number] => finite(entry[1]))));
  if (!Array.isArray(usage.segments)) return;
  const unique = new Map<unknown, Record<string, unknown>>();
  for (const raw of usage.segments.slice(0, 1000)) {
    const segment = object(raw);
    unique.set(typeof segment.id === 'string' ? segment.id : raw, segment);
  }
  for (const segment of unique.values()) {
    // A completed usage receipt has no reliable start time. Do not invent request duration.
    const span = parent.run(() => recording.start('gen_ai.usage.receipt'));
    if (!span) break;
    recording.registerUsageReceipt(parent, segment.id, span, segment);
    // Translators may fall back to configuration; this is a billing model, not routing proof.
    span.model(segment.model, 'usage');
    const attrs = {
      'gen_ai.usage.input_tokens': segment.inputTokens,
      'gen_ai.usage.output_tokens': segment.outputTokens,
      'gen_ai.usage.cache_read_tokens': segment.cacheReadTokens,
      'gen_ai.usage.cache_write_tokens': segment.cacheCreateTokens,
      'gen_ai.usage.reasoning_tokens': segment.reasoningTokens,
      // Diagnostic upstream amount only: not proof of actual charges or an authoritative bill.
      'gen_ai.usage.reported_cost_usd': segment.costUsd,
      'gen_ai.usage.complete': segment.complete === true ? 1 : 0,
    };
    span.end(undefined, Object.fromEntries(Object.entries(attrs).filter((entry): entry is [string, number] => finite(entry[1]))));
  }
  parent.annotate({ 'gen_ai.usage.segments_complete': usage.segmentsComplete === true && usage.segments.length <= 1000 ? 1 : 0,
    'gen_ai.usage.receipts_truncated': usage.segments.length > 1000 ? 1 : 0 });
}
