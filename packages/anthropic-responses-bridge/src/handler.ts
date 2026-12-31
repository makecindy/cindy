import { classifyUpstreamHttpError, isUpstreamHttpStatus, normalizeProviderRequest, responsesInputItemCount } from '@cindy/model-compat';

import type { ServerResponse } from 'node:http';

import { AnthropicMessageCollector } from './anthropic-message-collector.js';
import { translateRequest, type ResponsesReasoningEffort } from './translate-request.js';
import { SseTranslator, type AnthropicSseEvent } from './translate-sse.js';
import { WireDiagnosticsSession } from './wire-diagnostics.js';
import type {
  AnthropicMessagesRequest,
  BridgeLogger,
  BridgeProviderConfig,
  UpstreamRateLimitInfo,
} from './types.js';

function normalizeReasoningEffort(raw: string | undefined, supported?: readonly string[]): ResponsesReasoningEffort | undefined {
  const effort = (raw ?? '').trim().toLowerCase();
  switch (effort) {
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    case 'max':
    case 'ultra':
      if (supported?.includes(effort)) return effort;
      if (effort === 'ultra' && supported?.includes('max')) return 'max';
      return 'xhigh';
    case 'persistent':
      return supported?.includes('max') ? 'max' : 'xhigh';
    default:
      return undefined;
  }
}

function parseRateLimitHeaders(headers: Headers): UpstreamRateLimitInfo | null {
  const num = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw == null) return undefined;
    const v = Number(raw);
    return Number.isFinite(v) ? v : undefined;
  };
  const info: UpstreamRateLimitInfo = {
    limitRequests: num('x-ratelimit-limit-requests'),
    remainingRequests: num('x-ratelimit-remaining-requests'),
    limitTokens: num('x-ratelimit-limit-tokens'),
    remainingTokens: num('x-ratelimit-remaining-tokens'),
  };
  return Object.values(info).some((v) => v !== undefined) ? info : null;
}

function matchProvider(model: string, providers: BridgeProviderConfig[]): BridgeProviderConfig | null {
  let best: BridgeProviderConfig | null = null;
  for (const p of providers) {
    if (model.startsWith(p.prefix) && (!best || p.prefix.length > best.prefix.length)) best = p;
  }
  return best;
}

function anthropicErrorType(status: number): string {
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 400) return 'invalid_request_error';
  if (status >= 500) return 'api_error';
  return 'api_error';
}

export class LocalUnsupportedFeatureError extends Error {
  constructor(readonly feature: string, message: string) {
    super(message);
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) });
  res.end(buf);
}

const OWNER_BOUNDARY_PENDING_MESSAGE =
  'App session is switching; retry after the owner boundary settles.';

function isOwnerBoundaryPendingError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'OwnerBoundaryPendingError') return true;
  if ((err as { code?: unknown }).code === 'owner_boundary_pending') return true;
  return err.message === OWNER_BOUNDARY_PENDING_MESSAGE;
}

function writeOwnerBoundaryPending(res: ServerResponse, err: unknown): void {
  const message = err instanceof Error ? err.message : OWNER_BOUNDARY_PENDING_MESSAGE;
  const buf = Buffer.from(JSON.stringify({
    type: 'error',
    error: {
      type: 'owner_boundary_pending',
      code: 'owner_boundary_pending',
      message,
    },
  }), 'utf8');
  res.writeHead(503, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store',
    'retry-after': '1',
  });
  res.end(buf);
}

function writeSseEvent(res: ServerResponse, ev: AnthropicSseEvent): void {
  res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
}

const MAX_NON_STREAM_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SSE_EVENT_CHARS = 16 * 1024 * 1024;
const TERMINAL_EOF_GRACE_MS = 1_000;

function isTerminalUpstreamEvent(ev: unknown): boolean {
  if (!isPlainObject(ev)) return false;
  const type = typeof ev.type === 'string' ? ev.type : '';
  if (
    type === 'response.completed'
    || type === 'response.incomplete'
    || type === 'response.failed'
    || type === 'error'
  ) {
    return true;
  }
  return !type && Boolean(ev.error && typeof ev.error === 'object');
}

async function readBefore<T>(
  read: Promise<T>,
  deadline: number,
  signal: AbortSignal,
): Promise<T | null> {
  if (signal.aborted) {
    read.catch(() => undefined);
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  read.catch(() => undefined);
  try {
    return await Promise.race([
      read,
      new Promise<null>((resolve) => {
        const finish = (): void => resolve(null);
        onAbort = finish;
        signal.addEventListener('abort', finish, { once: true });
        timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function createTerminalSseDetector(): { push(chunk: string): number } {
  let pendingCR = false;
  let lineParts: string[] = [];
  let lineChars = 0;
  let linePrefix = '';
  let collectLine = true;
  let dataLines: string[] = [];
  let found = false;

  const finishLine = (): void => {
    if (lineChars === 0) {
      if (dataLines.length > 0) {
        const payload = (dataLines.length === 1 ? dataLines[0] : dataLines.join('\n')).trim();
        dataLines = [];
        if (payload && payload !== '[DONE]') {
          try {
            if (isTerminalUpstreamEvent(JSON.parse(payload))) found = true;
          } catch {
          }
        }
      }
    } else if (collectLine && linePrefix.startsWith('data:')) {
      const full = lineParts.length === 1 ? lineParts[0] : lineParts.join('');
      dataLines.push(full.slice(5).trimStart());
    }
    lineParts = [];
    lineChars = 0;
    linePrefix = '';
    collectLine = true;
  };

  const appendSegment = (segment: string): void => {
    if (segment.length === 0) return;
    if (linePrefix.length < 5) {
      linePrefix += segment.slice(0, 5 - linePrefix.length);
      if (linePrefix.length === 5 && !linePrefix.startsWith('data:')) {
        collectLine = false;
        lineParts = [];
      }
    }
    lineChars += segment.length;
    if (collectLine) lineParts.push(segment);
  };

  return {
    push(chunk: string): number {
      if (found || chunk.length === 0) return -1;
      let pos = 0;
      if (pendingCR) {
        pendingCR = false;
        if (chunk.charCodeAt(0) === 0x0a) pos = 1;
      }
      for (let i = pos; i < chunk.length; i += 1) {
        const code = chunk.charCodeAt(i);
        if (code !== 0x0a && code !== 0x0d) continue;
        appendSegment(chunk.slice(pos, i));
        finishLine();
        if (found) return i + 1;
        if (code === 0x0d) {
          if (i + 1 === chunk.length) pendingCR = true;
          else if (chunk.charCodeAt(i + 1) === 0x0a) i += 1;
        }
        pos = i + 1;
      }
      if (pos < chunk.length) appendSegment(pos === 0 ? chunk : chunk.slice(pos));
      return -1;
    },
  };
}

async function readBodyWithLimit(
  response: Response,
  limitBytes: number,
  sseMode: 'sse' | 'sniff' | 'none',
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytesRead = 0;
  let deadline: number | null = null;
  let sseState: 'sse' | 'sniff' | 'none' = sseMode;
  let sniffPrefix = '';
  const detector = sseMode === 'none' ? null : createTerminalSseDetector();
  try {
    for (;;) {
      const next: ReadableStreamReadResult<Uint8Array> | null = deadline === null
        ? await reader.read()
        : Date.now() >= deadline
          ? null
          : await readBefore(reader.read(), deadline, signal).catch(() => null);
      if (next === null) {
        if (signal.aborted) {
          void reader.cancel().catch(() => undefined);
          throw new Error('aborted');
        }
        void reader.cancel().catch(() => undefined);
        return chunks.join('');
      }
      const { done, value } = next;
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > limitBytes) {
        if (deadline !== null) {
          void reader.cancel().catch(() => undefined);
          return chunks.join('');
        }
        await reader.cancel();
        throw new Error(`upstream response exceeds ${limitBytes} bytes`);
      }
      if (deadline !== null) continue;
      const chunkText = decoder.decode(value, { stream: true });
      chunks.push(chunkText);
      if (detector && sseState !== 'none') {
        if (sseState === 'sniff') {
          if (sniffPrefix.length === 0) {
            const trimmed = chunkText.trimStart();
            if (trimmed.length > 0) sniffPrefix = trimmed.slice(0, 16);
          } else if (sniffPrefix.length < 16) {
            sniffPrefix += chunkText.slice(0, 16 - sniffPrefix.length);
          }
          if (sniffPrefix.length > 0) {
            if (looksLikeSse(sniffPrefix)) {
              sseState = 'sse';
            } else if (
              sniffPrefix.length >= 6
              || /[\r\n]/.test(sniffPrefix)
              || !'edir:'.includes(sniffPrefix[0]!)
            ) {
              sseState = 'none';
            }
          }
        }
        const terminalEnd = sseState === 'none' ? -1 : detector.push(chunkText);
        if (terminalEnd >= 0 && sseState === 'sse') {
          chunks[chunks.length - 1] = chunkText.slice(0, terminalEnd);
          deadline = Date.now() + TERMINAL_EOF_GRACE_MS;
        }
      }
    }
    if (deadline === null) {
      const tail = decoder.decode();
      if (tail) chunks.push(tail);
    }
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

function parseSsePayloads(body: string): unknown[] {
  const payloads: unknown[] = [];
  const data: string[] = [];
  let start = 0;
  for (const ending of body.matchAll(/\r\n|[\r\n]/g)) {
    const line = body.slice(start, ending.index);
    start = ending.index + ending[0].length;
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    if (line !== '' || data.length === 0) continue;
    const payload = data.join('\n').trim();
    data.length = 0;
    if (!payload || payload === '[DONE]') continue;
    payloads.push(JSON.parse(payload) as unknown);
  }
  return payloads;
}

function looksLikeSse(body: string): boolean {
  return /^(?:(?:event|data|id|retry):|:)/.test(body.trimStart());
}

const IMAGE_BLOCK_ESTIMATE_CHARS = 1400 * 4;

function estimateTokens(req: AnthropicMessagesRequest): number {
  let chars = 0;
  const sys = req.system;
  if (typeof sys === 'string') chars += sys.length;
  else if (Array.isArray(sys)) for (const b of sys) chars += (b?.text ?? '').length;
  for (const t of req.tools ?? []) {
    chars += (t.name?.length ?? 0) + (t.description?.length ?? 0);
    if (t.input_schema) {
      try {
        chars += JSON.stringify(t.input_schema).length;
      } catch {
      }
    }
  }
  for (const m of req.messages ?? []) {
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        const rec = block as Record<string, unknown>;
        if (typeof rec.text === 'string') chars += rec.text.length;
        else if (rec.type === 'image') chars += IMAGE_BLOCK_ESTIMATE_CHARS;
        else chars += JSON.stringify(rec).length;
      }
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface BridgeSessionPrefs {
  reasoningEffort?: string;
  fast?: boolean | 'ultrafast';
}

export interface BridgeHandleArgs {
  parsedBody: unknown;
  ctx: {
    readonly reqId?: number;
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  };
  res: ServerResponse;
  prefs?: BridgeSessionPrefs;
}

export interface ResponsesBridgeHandler {
  handle(args: BridgeHandleArgs): Promise<void>;
}

export type ResponsesBridgeDiagnostic =
  | { event: 'upstream-http-error'; status: number; reason: ReturnType<typeof classifyUpstreamHttpError>; inputItemCount?: number }
  | { event: 'request-construction-failed' | 'upstream-request-failed' | 'upstream-stream-failed' };

export interface ResponsesHandlerOptions {
  providers: BridgeProviderConfig[];
  logger?: BridgeLogger;
  onDiagnostic?: (diagnostic: ResponsesBridgeDiagnostic) => void;
  fetchImpl?: typeof fetch;
  wireDiagnostics?: boolean;
  wireDiagnosticsStrict?: boolean;
}

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end -= 1;
  return s.slice(0, end);
}

export function createResponsesHandler(opts: ResponsesHandlerOptions): ResponsesBridgeHandler {
  for (const p of opts.providers) {
    if (p.wireProtocol !== undefined && p.wireProtocol !== 'openai-responses') {
      throw new Error(`bridge provider '${p.prefix}' 声明了未实现的 wireProtocol: ${String(p.wireProtocol)}`);
    }
  }
  const providers = opts.providers.map((p) => ({ ...p, upstreamBase: trimTrailingSlashes(p.upstreamBase) }));
  const log = opts.logger ?? {};
  const fetchImpl = opts.fetchImpl ?? fetch;
  let reqSeq = 0;

  async function handle({ parsedBody, ctx, res, prefs }: BridgeHandleArgs): Promise<void> {
    const reqId = ++reqSeq;

    if (!isPlainObject(parsedBody)) {
      writeJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid JSON body' } });
      return;
    }
    const parsed = parsedBody as AnthropicMessagesRequest;

    const wireModel = typeof parsed.model === 'string' ? parsed.model : '';
    const provider = matchProvider(wireModel, providers);
    if (!provider) {
      writeJson(res, 400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: `no bridge provider for model '${wireModel}'` },
      });
      return;
    }
    const realModel = wireModel.slice(provider.prefix.length).replace(/\[1m\]$/, '');

    if (ctx.url.includes('count_tokens')) {
      writeJson(res, 200, { input_tokens: estimateTokens(parsed) });
      return;
    }

    const sessionId =
      ctx.headers['x-claude-code-session-id'] ??
      parsed.metadata?.user_id ??
      undefined;

    let providerHeaders: Record<string, string>;
    try {
      providerHeaders = await provider.buildHeaders({ sessionId });
    } catch (err) {
      if (isOwnerBoundaryPendingError(err)) {
        writeOwnerBoundaryPending(res, err);
        return;
      }
      opts.onDiagnostic?.({ event: 'request-construction-failed' });
      log.error?.('buildHeaders failed', { reqId, prefix: provider.prefix, err: err instanceof Error ? err.message : String(err) });
      writeJson(res, 502, {
        type: 'error',
        error: { type: 'authentication_error', message: `bridge auth unavailable for ${provider.prefix} (订阅登录可能已失效,请重新登录)` },
      });
      return;
    }

    const reasoningSupported = provider.supportsReasoning ? provider.supportsReasoning(realModel) : true;
    const prefEffort = normalizeReasoningEffort(prefs?.reasoningEffort, provider.supportedReasoningEfforts?.(realModel));
    const reasoningEffort = !reasoningSupported ? 'none' : prefEffort;

    const fastModel = prefs?.fast === true ? provider.fastModel?.(realModel) : undefined;
    const serviceTier = !fastModel && prefs?.fast === true ? provider.fastServiceTier : undefined;
    const priceTier = fastModel ? 'priority' : serviceTier ?? 'default';

    const serverSideTools = provider.serverSideTools?.(realModel);

    const downstreamStreaming = parsed.stream === true;
    const wireDiagnosticsEnabled = opts.wireDiagnostics === true
      && provider.prefix === 'xai/'
      && realModel === 'grok-4.6';
    const responsesReq = translateRequest(parsed, {
      model: fastModel ?? realModel,
      promptCacheKey: sessionId,
      maxOutputTokensSupported: provider.maxOutputTokensSupported,
      reasoningEffort,
      serviceTier,
      providerPrefix: provider.reasoningNamespace ?? provider.prefix,
      preserveReasoningState: provider.preserveReasoningState,
      serverSideTools,
      strictFunctionTools: provider.strictFunctionTools?.(realModel) === true
        || (wireDiagnosticsEnabled && opts.wireDiagnosticsStrict === true),
    });
    let finalRequest: unknown;
    try {
      finalRequest = normalizeProviderRequest(responsesReq, { harness: 'claude-code', protocol: 'openai-responses', upstreamBase: provider.upstreamBase, model: responsesReq.model });
    } catch {
      opts.onDiagnostic?.({ event: 'request-construction-failed' });
      writeJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'request cannot be represented by the selected provider protocol' } });
      return;
    }
    const diagnostics = wireDiagnosticsEnabled
      ? new WireDiagnosticsSession(log, {
        requestId: ctx.reqId ?? reqId,
        bridgeReqId: reqId,
        wireModel,
        realModel,
        providerPrefix: provider.reasoningNamespace ?? provider.prefix,
        downstreamStreaming,
      })
      : null;
    diagnostics?.recordRequest(parsed, responsesReq);

    const abort = new AbortController();
    const abortUpstream = (): void => abort.abort();
    res.once('close', abortUpstream);

    try {
      let upstream: Response;
      try {
        upstream = await fetchImpl(`${provider.upstreamBase}/responses`, {
          method: 'POST',
          headers: {
            ...providerHeaders,
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body: JSON.stringify(finalRequest),
          signal: abort.signal,
        });
      } catch (err) {
        if (abort.signal.aborted) {
          diagnostics?.finish({ reason: 'client-aborted-before-upstream-response' });
          return;
        }
        if (err instanceof LocalUnsupportedFeatureError) {
          diagnostics?.finish({ status: 400, reason: 'unsupported-feature' });
          writeJson(res, 400, { type: 'error', error: {
            type: 'invalid_request_error', code: 'unsupported_feature', feature: err.feature, message: err.message,
          } });
          return;
        }
        diagnostics?.finish({ reason: 'upstream-fetch-error' });
        opts.onDiagnostic?.({ event: 'upstream-request-failed' });
        log.error?.('upstream fetch failed', { reqId, err: err instanceof Error ? err.message : String(err) });
        writeJson(res, 502, { type: 'error', error: { type: 'api_error', message: `upstream unreachable: ${String(err)}` } });
        return;
      }

      if (!upstream.ok || !upstream.body) {
        const text = upstream.body ? await upstream.text().catch(() => '') : '';
        const status = upstream.ok ? 502 : upstream.status;
        diagnostics?.finish({ status, reason: upstream.ok ? 'upstream-2xx-without-body' : 'upstream-http-error' });
        if (!upstream.ok && isUpstreamHttpStatus(upstream.status)) {
          const inputItemCount = responsesInputItemCount(finalRequest);
          const detail = {
            status: upstream.status,
            reason: classifyUpstreamHttpError(upstream.status, text),
            ...(inputItemCount === undefined ? {} : { inputItemCount }),
          };
          if (opts.onDiagnostic) opts.onDiagnostic({ event: 'upstream-http-error', ...detail });
          else log.warn?.('upstream non-2xx', detail);
        } else if (upstream.ok) {
          if (opts.onDiagnostic) opts.onDiagnostic({ event: 'upstream-stream-failed' });
          else log.warn?.('upstream 2xx without response body');
        }
        if (!upstream.ok && provider.onUpstreamError) {
          try {
            await provider.onUpstreamError({
              status: upstream.status,
              body: text,
              requestHeaders: providerHeaders,
            });
          } catch (err) {
            log.warn?.('onUpstreamError failed', {
              reqId,
              prefix: provider.prefix,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        writeJson(res, status, {
          type: 'error',
          error: {
            type: anthropicErrorType(status),
            message: text.slice(0, 2000) || (
              upstream.ok
                ? 'provider returned a successful response without a body'
                : `upstream ${upstream.status}`
            ),
          },
        });
        return;
      }

      if (provider.onRateLimit) {
        const rateLimit = parseRateLimitHeaders(upstream.headers);
        if (rateLimit) {
          try {
            provider.onRateLimit(rateLimit, providerHeaders);
          } catch {
          }
        }
      }

      const upstreamContentType = upstream.headers.get('content-type') ?? '';
      const upstreamIsSse = upstreamContentType.toLowerCase().includes('event-stream');

      if (!downstreamStreaming) {
        const translator = new SseTranslator(wireModel, priceTier, provider.reasoningNamespace);
        const collector = new AnthropicMessageCollector();
        const collect = (event: AnthropicSseEvent): void => {
          diagnostics?.recordDownstreamEvent(event);
          collector.push(event);
        };
        try {
          const sseMode = upstreamIsSse ? 'sse' : !upstreamContentType ? 'sniff' : 'none';
          const body = await readBodyWithLimit(upstream, MAX_NON_STREAM_BODY_BYTES, sseMode, abort.signal);
          if (!body.trim()) throw new Error('provider returned an empty response body');
          if (upstreamIsSse || (!upstreamContentType && looksLikeSse(body))) {
            for (const event of parseSsePayloads(body)) {
              diagnostics?.recordUpstreamEvent(event);
              for (const output of translator.push(event)) collect(output);
            }
            for (const output of translator.finish()) collect(output);
          } else {
            const responseJson = JSON.parse(body) as unknown;
            for (const output of translator.pushJson(responseJson)) collect(output);
          }
        } catch (err) {
          if (abort.signal.aborted) {
            diagnostics?.finish({ status: upstream.status, reason: 'client-aborted-while-buffering' });
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          diagnostics?.finish({ status: upstream.status, reason: 'invalid-upstream-non-stream-response' });
          opts.onDiagnostic?.({ event: 'upstream-stream-failed' });
          log.warn?.('upstream non-stream response invalid', { reqId, error: message });
          writeJson(res, 502, {
            type: 'error',
            error: { type: 'api_error', message: `invalid upstream response: ${message}` },
          });
          return;
        }

        const result = collector.finish();
        diagnostics?.finish({ status: 200, reason: result.ok ? 'completed-non-stream' : 'collector-error' });
        if (!result.ok) {
          opts.onDiagnostic?.({ event: 'upstream-stream-failed' });
          writeJson(res, 502, { type: 'error', error: result.error });
          return;
        }
        writeJson(res, 200, result.message);
        return;
      }

      if (!upstreamIsSse) {
        log.warn?.('upstream 2xx with non-SSE content-type', {
          reqId,
          status: upstream.status,
          contentType: upstreamContentType || '(missing)',
        });
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      const translator = new SseTranslator(wireModel, priceTier, provider.reasoningNamespace);
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      const pendingLineChunks: string[] = [];
      let pendingLineChars = 0;
      let firstData: string | null = null;
      let extraData: string[] | null = null;
      let eventChars = 0;
      let readerDone = false;
      const checkEventSize = (chars: number): void => {
        if (chars <= MAX_SSE_EVENT_CHARS) return;
        void reader.cancel().catch((error) => log.warn?.('upstream cancel failed', { reqId, error: String(error) }));
        throw new Error(`upstream SSE event exceeds ${MAX_SSE_EVENT_CHARS} characters`);
      };
      let eventsWritten = 0;
      let terminalAt: number | null = null;
      let rawPrefix = '';
      const RAW_PREFIX_LIMIT = 500;
      const writeOut = (ev: AnthropicSseEvent): void => {
        eventsWritten += 1;
        if (ev.event === 'message_stop' || ev.event === 'error') terminalAt ??= Date.now();
        if (ev.event === 'error') opts.onDiagnostic?.({ event: 'upstream-stream-failed' });
        diagnostics?.recordDownstreamEvent(ev);
        writeSseEvent(res, ev);
      };
      const finalizeStream = (): void => {
        if (eventsWritten === 0) {
          const bodyPrefix = rawPrefix.trim().slice(0, 300);
          log.warn?.('upstream stream yielded no translatable events', {
            reqId,
            contentType: upstreamContentType || '(missing)',
            bodyPrefix,
          });
          writeOut({
            event: 'error',
            data: {
              type: 'error',
              error: {
                type: 'api_error',
                message:
                  `upstream returned HTTP ${upstream.status} but produced no translatable SSE events ` +
                  `(content-type: ${upstreamContentType || 'missing'}${bodyPrefix ? `; body: ${bodyPrefix}` : ''})`,
              },
            },
          });
          return;
        }
        for (const outEv of translator.finish()) writeOut(outEv);
      };
      try {
        for (;;) {
          const next: ReadableStreamReadResult<Uint8Array> | null = terminalAt === null
            ? await reader.read()
            : Date.now() >= terminalAt + TERMINAL_EOF_GRACE_MS
              ? null
              : await readBefore(reader.read(), terminalAt + TERMINAL_EOF_GRACE_MS, abort.signal).catch(() => null);
          if (next === null) break;
          const { done, value } = next;
          if (done) {
            readerDone = true;
            break;
          }
          if (terminalAt !== null) continue;
          const chunkText = decoder.decode(value, { stream: true });
          if (rawPrefix.length < RAW_PREFIX_LIMIT) {
            rawPrefix = (rawPrefix + chunkText).slice(0, RAW_PREFIX_LIMIT);
          }
          if (chunkText.length === 0) continue;
          const firstNl = chunkText.indexOf('\n');
          if (firstNl < 0) {
            pendingLineChunks.push(chunkText);
            pendingLineChars += chunkText.length;
            checkEventSize(eventChars + pendingLineChars);
            continue;
          }
          let buf: string;
          let nl: number;
          if (pendingLineChunks.length > 0) {
            pendingLineChunks.push(chunkText);
            const prefixLen = pendingLineChars;
            buf = pendingLineChunks.join('');
            pendingLineChunks.length = 0;
            pendingLineChars = 0;
            nl = prefixLen + firstNl;
          } else {
            buf = chunkText;
            nl = firstNl;
          }
          let start = 0;
          while (nl >= 0) {
            eventChars += nl - start + 1;
            checkEventSize(eventChars);
            const lineEnd = nl > start && buf.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
            const lineStart = start;
            start = nl + 1;
            if (lineEnd > lineStart) {
              if (buf.startsWith('data:', lineStart)) {
                const valueText = buf.slice(lineStart + 5, lineEnd).trimStart();
                if (firstData === null) firstData = valueText;
                else if (extraData === null) extraData = [firstData, valueText];
                else extraData.push(valueText);
              }
            } else {
              eventChars = 0;
              if (firstData !== null) {
                const payload = (extraData ? extraData.join('\n') : firstData).trim();
                firstData = null;
                extraData = null;
                if (payload && payload !== '[DONE]') {
                  let ev: unknown;
                  try {
                    ev = JSON.parse(payload);
                  } catch {
                    nl = buf.indexOf('\n', start);
                    continue;
                  }
                  diagnostics?.recordUpstreamEvent(ev);
                  for (const outEv of translator.push(ev)) writeOut(outEv);
                  if (terminalAt !== null) break;
                }
              }
            }
            nl = buf.indexOf('\n', start);
          }
          if (terminalAt !== null) {
            pendingLineChunks.length = 0;
            pendingLineChars = 0;
            continue;
          }
          if (start < buf.length) {
            const remainder = buf.slice(start);
            pendingLineChunks.push(remainder);
            pendingLineChars = remainder.length;
          }
          checkEventSize(eventChars + pendingLineChars);
        }
        finalizeStream();
      } catch (err) {
        if (!abort.signal.aborted) {
          const errMsg = err instanceof Error ? err.message : String(err);
          log.warn?.('upstream stream error', { reqId, err: errMsg });
          for (const outEv of translator.fail(`upstream stream error: ${errMsg}`)) writeOut(outEv);
        }
      } finally {
        if (!readerDone) {
          try {
            void reader.cancel().catch(() => undefined);
          } catch {
          }
        }
        try {
          reader.releaseLock();
        } catch {
        }
        diagnostics?.finish({ status: upstream.status, reason: 'stream-finished' });
        res.end();
      }
    } finally {
      res.off('close', abortUpstream);
    }
  }

  log.debug?.('anthropic-responses-bridge handler ready', { providers: providers.map((p) => p.prefix) });
  return { handle };
}
