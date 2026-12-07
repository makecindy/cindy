/**
 * Server-reported generation time of one Codex model response.
 *
 * The Responses API returns, with each WebSocket response, how many tokens the
 * engine sampled and how long sampling and streaming took. Codex does not pass
 * this on through the app-server protocol; it only writes it to its trace log
 * (`codex_api::responses_websocket_timing`). Cindy enables that one target and
 * reads the line here, solely to show an exact tok/s: a response that is only a
 * tool call streams nothing the client could time, and its wait before the first
 * token varies by seconds. The line never drives any other behaviour and is not
 * written to Cindy's own logs (it carries thread and response ids).
 *
 * The payload is undocumented and its fields are known to be null in some
 * releases (openai/codex#56481): anything missing or malformed yields
 * `undefined`, and the client-side measurement stays in charge.
 */

import { normalizeRustTracingLine, parseRustTracingEvent, readRustTracingField, type RustTracingEvent } from './rust-tracing.js';

const TARGET = 'codex_api::responses_websocket_timing';

/** Added to RUST_LOG for Cindy's local app-server: one trace line per response. */
export const CODEX_RESPONSE_TIMING_LOG_DIRECTIVE = TARGET + '=trace';

/** Codex writes nothing to stderr below `error` by default; keep that and add the timing target. */
export function withResponseTimingLogFilter(current: string | undefined): string {
  const existing = current?.trim();
  if (!existing) return `error,${CODEX_RESPONSE_TIMING_LOG_DIRECTIVE}`;
  if (existing.includes('responses_websocket_timing')) return existing;
  return `${existing},${CODEX_RESPONSE_TIMING_LOG_DIRECTIVE}`;
}

export interface CodexResponseTiming {
  threadId: string;
  turnId: string;
  responseId: string;
  /** Tokens sampled so far in this native turn, this response included. */
  sampledTokensTotal: number;
  /** Time this response spent sampling and streaming tokens. */
  samplingMs: number;
}

/** A total that stops increasing starts a new provider accumulation. */
export function codexResponseSampledTokens(total: number, previous: number): number {
  return total > previous ? total - previous : total;
}

const MARKER = 'responses websocket timing';

/** The privacy decision also covers malformed, truncated and oversized traces. */
export function isCodexResponseTimingLine(line: string, event?: RustTracingEvent): boolean {
  return line.includes(MARKER) || line.includes(TARGET) || event?.target === TARGET;
}

export function parseCodexResponseTiming(input: string | RustTracingEvent): CodexResponseTiming | undefined {
  const event = typeof input === 'string' ? parseRustTracingEvent(normalizeRustTracingLine(input)) : input;
  if (event?.target !== TARGET || event.message !== MARKER) return undefined;
  // The pre-connection warm-up request samples nothing and is not a model response.
  const warmup = event.fields.warmup;
  if (warmup !== undefined && warmup !== (event.format === 'json' ? false : 'false')) return undefined;
  if (event.format === 'text' && (event.hasSpan || event.fields.session_id !== undefined)) return undefined;
  if (event.format === 'text' &&
      !['thread_id', 'turn_id', 'payload'].every((name) => event.fields[name]?.startsWith('"'))) return undefined;
  const threadId = readRustTracingField(event, 'thread_id');
  const turnId = readRustTracingField(event, 'turn_id');
  const payloadField = readRustTracingField(event, 'payload');
  if (typeof threadId !== 'string' || !threadId || typeof turnId !== 'string' || !turnId ||
      typeof payloadField !== 'string') return undefined;
  let metrics: Record<string, unknown>;
  try {
    const payload = JSON.parse(payloadField) as { timing_metrics?: unknown } | null;
    if (!payload?.timing_metrics || typeof payload.timing_metrics !== 'object') return undefined;
    metrics = payload.timing_metrics as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const path = metrics.critical_path as Record<string, unknown> | undefined;
  const responseId = metrics.response_id;
  const sampled = metrics.num_sampled_tokens_total;
  const samplingMs = path?.sampling_and_stream_total_ms;
  if (typeof responseId !== 'string' || !responseId) return undefined;
  if (typeof sampled !== 'number' || !Number.isFinite(sampled) || sampled <= 0) return undefined;
  if (typeof samplingMs !== 'number' || !Number.isFinite(samplingMs) || samplingMs <= 0) return undefined;
  return { threadId, turnId, responseId, sampledTokensTotal: Math.round(sampled), samplingMs };
}

/**
 * Thread config that keeps RUST_LOG out of the commands Codex runs, keeping every
 * exclusion the user already has (`policy` is `shell_environment_policy` from
 * `config/read`). Undefined when the policy cannot be read safely: replacing a list
 * that was not read could expose a variable the user keeps from commands.
 */
export function codexCommandRustLogExclusion(policy: unknown): Record<string, unknown> | undefined {
  if (policy !== undefined && policy !== null && (typeof policy !== 'object' || Array.isArray(policy))) return undefined;
  const exclude = (policy as { exclude?: unknown } | null | undefined)?.exclude;
  if (exclude !== undefined && exclude !== null &&
    (!Array.isArray(exclude) || !exclude.every((entry) => typeof entry === 'string'))) return undefined;
  const existing = (exclude ?? []) as string[];
  if (existing.includes('RUST_LOG')) return {};
  return { 'shell_environment_policy.exclude': [...existing, 'RUST_LOG'] };
}
