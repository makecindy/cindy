import { normalizeProviderRequest } from '@cindy/model-compat';
import type { observeProviderBoundary } from '../performance-trace/upstream-request.js';
import { createHash } from 'node:crypto';
import type { Effort, ProviderModelRecord } from '@cindy/model-providers';
import { reconcileOutboundReasoningEffort } from './outbound-reasoning-effort.js';
import { createPiProviderFetch, nativeBridgeApiKey, NATIVE_BRIDGE_SESSION_HEADER } from './pi-provider-transport.js';
import {
  createResponsesHandler,
  LocalUnsupportedFeatureError,
  type ResponsesBridgeHandler,
  type ResponsesHandlerOptions,
} from '@cindy/anthropic-responses-bridge';
import {
  type ChatBridgeCapabilities,
  ChatSseTranslator,
  classifySystemOrderError,
  coalesceLeadingSystemMessages,
  isUnsupportedResponsesFeatureError,
  type ResponsesRequest,
  shouldRetrySystemNormalization,
  translateResponsesRequestWithContext,
} from '@cindy/responses-chat-bridge';

/** Reasoning blobs are private to a connection, not to a shared upstream URL. */
export function claudeProviderReasoningNamespace(url: string, providerId?: string): string {
  const material = providerId ? `${providerId}\0${url}` : url;
  return `cindy-provider-${createHash('sha256').update(material).digest('hex')}/`;
}

/**
 * 读错误正文用于判定,带上限:上游可能回超长正文,而这里只为识别一句措辞。
 * 判定句在正文前部(外层 error.message 里),截断不影响命中。
 */
const SYSTEM_ORDER_PROBE_LIMIT = 8 * 1024;

async function readBoundedErrorText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < SYSTEM_ORDER_PROBE_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text.slice(0, SYSTEM_ORDER_PROBE_LIMIT);
  } catch {
    return text.slice(0, SYSTEM_ORDER_PROBE_LIMIT);
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Reuse the two existing translators without opening another server or forwarding client credentials. */
export function createClaudeProviderBridge(options: {
  url: string;
  protocol: 'openai-chat' | 'openai-responses';
  headers: Readonly<Record<string, string>>;
  efforts: readonly Effort[];
  supportsFastMode?: boolean;
  capabilities?: ChatBridgeCapabilities;
  model?: ProviderModelRecord;
  providerId?: string;
  /** Preset the connection derives from; lets the native route keep its provider-specific headers after edits. */
  catalogPresetId?: string;
  copilotOAuth?: boolean;
  nativeUpstream?: string;
  fetchImpl: typeof fetch;
  observeRequest?: ResponsesHandlerOptions['observeRequest'];
  observeProviderBoundary?: typeof observeProviderBoundary;
}): ResponsesBridgeHandler {
  const nativeFetch = options.model ? createPiProviderFetch({ row: {
    ...options.model, supportsFastMode: options.supportsFastMode ?? options.model.supportsFastMode,
  },
    providerId: options.providerId ?? 'custom',
    catalogPresetId: options.catalogPresetId,
    copilotOAuth: options.copilotOAuth,
    upstream: options.nativeUpstream,
    apiKey: nativeBridgeApiKey(options.headers),
    headers: Object.fromEntries(Object.entries(options.headers).filter(([name]) =>
      !['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta'].includes(name.toLowerCase()))),
    fetchImpl: options.fetchImpl,
    observeProviderBoundary: options.observeProviderBoundary,
  }) : undefined;
  const upstreamFetch: typeof fetch = async (_url, init) => {
    const responses = JSON.parse(String(init?.body)) as ResponsesRequest;
    if (responses.reasoning) {
      const effort = reconcileOutboundReasoningEffort(responses.reasoning.effort, options.efforts);
      if (effort) responses.reasoning.effort = effort;
      else delete responses.reasoning.effort;
      init = { ...init, body: JSON.stringify(responses) };
    }
    if (nativeFetch) return nativeFetch(_url, init);
    if (options.protocol === 'openai-responses') return options.fetchImpl(options.url, init);
    let translated: ReturnType<typeof translateResponsesRequestWithContext>;
    try {
      translated = translateResponsesRequestWithContext(responses, { capabilities: {
        ...options.capabilities,
        ...(options.supportsFastMode ? { passthroughFields: [...(options.capabilities?.passthroughFields ?? []), 'service_tier'] } : {}),
      } });
    } catch (error) {
      if (!isUnsupportedResponsesFeatureError(error)) throw error;
      const message = error.feature === "input content part 'input_image'"
        ? 'This model connection does not accept images. Remove the image or select a model connection that supports image input.'
        : error.message;
      throw new LocalUnsupportedFeatureError(error.feature, message);
    }
    let observation: ReturnType<typeof observeProviderBoundary>;
    let requestBodyBytes: number | undefined;
    let responseBodyBytes: number | undefined;
    const finishObservation = (outcome: 'completed' | 'incomplete' | 'failed' | 'truncated' | 'cancelled') => {
      observation?.({ phase: 'end', outcome,
        ...(requestBodyBytes !== undefined ? { requestBodyBytes } : {}),
        ...(responseBodyBytes !== undefined ? { responseBodyBytes } : {}) });
    };
    const send = async (request: typeof translated.request): Promise<Response> => {
      observation = options.observeProviderBoundary?.('chat_request', observation);
      requestBodyBytes = undefined;
      responseBodyBytes = undefined;
      try {
      const body = JSON.stringify(normalizeProviderRequest(request, { harness: 'claude-code', protocol: 'openai-chat', upstreamBase: options.url, model: responses.model }, { reasoningEffortAlreadyMapped: true }));
      if (observation) requestBodyBytes = Buffer.byteLength(body, 'utf8');
      const response = await options.fetchImpl(options.url, {
      ...init,
      body,
      });
      observation?.({ phase: 'headers', status: response.status });
      if (!response.ok || !response.body) finishObservation('failed');
      return response;
      } catch (error) {
        finishObservation(init?.signal?.aborted ? 'cancelled' : 'failed');
        throw error;
      }
    };
    let upstream = await send(translated.request);
    // Claude Code 的 mid-conversation-system 会把 system 消息投到 user 轮次之后;
    // 只接受开头 system 的上游(Google 的 OpenAI 兼容层、Qwen 模板运行器)会整轮 400,
    // 且下一轮原样复现 → 会话卡死。这里与 responses-chat-bridge 的 handler 同口径重试一次:
    // 只并到开头、只限本次请求内,显式策略与原生 developer 语义仍然优先。
    if (!upstream.ok && options.capabilities?.systemMessagePolicy === undefined
      && options.capabilities?.developerRole !== 'developer') {
      // clone:不重试时错误正文要原样留给调用方(handler 读它做上游错误上报与呈现)。
      const rejection = classifySystemOrderError(upstream.status, await readBoundedErrorText(upstream.clone()));
      if (rejection && shouldRetrySystemNormalization(rejection, translated.request.messages)) {
        const coalesced = coalesceLeadingSystemMessages(translated.request.messages);
        if (coalesced !== translated.request.messages) {
          translated.request.messages = coalesced;
          // 首个响应被丢弃 → 立刻释放它的 body,别让废弃的连接/缓冲挂到本轮结束。
          void upstream.body?.cancel().catch(() => undefined);
          upstream = await send(translated.request);
        }
      }
    }
    if (!upstream.ok || !upstream.body) return upstream;
    const translator = new ChatSseTranslator(responses.model, { toolContext: translated.toolContext });
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = '';
    let sequence = 0;
    const output: Uint8Array[] = [];
    let ended = false;
    let sawTerminal = false;
    let incomplete = false;
    const emit = (events: unknown[]) => {
      for (const event of events) {
        const value = event as Record<string, unknown>;
        output.push(encoder.encode(`event: ${value.type}\ndata: ${JSON.stringify({ ...value, sequence_number: sequence++ })}\n\n`));
      }
    };
    const frame = (raw: string) => {
      const data = raw.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) return;
      if (data.trim() === '[DONE]') { finishObservation(incomplete ? 'incomplete' : 'completed'); translator.markTerminal(); emit(translator.finish(true)); ended = true; return; }
      const value = JSON.parse(data);
      if (typeof value.model === 'string') observation?.({ phase: 'model', model: value.model });
      if (Array.isArray(value.choices)) for (const choice of value.choices) {
        if (choice?.finish_reason != null) {
          sawTerminal = true;
          // Filtered/unknown terminal reasons do not prove a complete response.
          incomplete ||= !['stop', 'tool_calls', 'function_call'].includes(choice.finish_reason);
        }
        const delta = choice?.delta;
        if (delta && (typeof delta.content === 'string' && delta.content.length > 0
          || typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
          || Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)) observation?.({ phase: 'first-content' });
      }
      if (value.error) { finishObservation('failed'); emit(translator.fail('Upstream chat stream failed')); ended = true; return; }
      emit(translator.push(value));
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (!output.length && !ended) {
            const chunk = await reader.read();
            if (observation) responseBodyBytes = (responseBodyBytes ?? 0) + (chunk.value?.byteLength ?? 0);
            buffer += decoder.decode(chunk.value, { stream: !chunk.done });
            buffer = buffer.replace(/\r\n/g, '\n');
            let boundary: number;
            while (!ended && (boundary = buffer.indexOf('\n\n')) >= 0) {
              frame(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2);
            }
            if (buffer.length > 4 * 1024 * 1024) throw new Error('Chat stream frame exceeds limit');
            if (chunk.done && !ended) {
              if (buffer.trim()) frame(buffer);
              finishObservation(sawTerminal ? incomplete ? 'incomplete' : 'completed' : 'truncated');
              emit(translator.finish(true)); ended = true;
            }
          }
          if (output.length) controller.enqueue(output.shift()!);
          else { controller.close(); await reader.cancel(); }
        } catch {
          finishObservation(init?.signal?.aborted ? 'cancelled' : 'failed');
          emit(translator.fail('Invalid or interrupted chat stream'));
          ended = true;
          if (output.length) controller.enqueue(output.shift()!);
          else controller.error(new Error('Invalid or interrupted chat stream'));
          await reader.cancel().catch(() => undefined);
        }
      },
      cancel(reason) { finishObservation('cancelled'); return reader.cancel(reason); },
    });
    return new Response(stream, { status: upstream.status, headers: { 'content-type': 'text/event-stream' } });
  };
  return createResponsesHandler({
    providers: [{
      prefix: '', reasoningNamespace: claudeProviderReasoningNamespace(options.url, options.providerId), upstreamBase: options.url, wireProtocol: 'openai-responses',
      // The native branch rebuilds the SDK request from its own headers and never forwards
      // `init.headers`, so the per-request session carrier only travels into
      // createPiProviderFetch (#5325). Pass-through protocols must not receive it.
      buildHeaders: async ({ sessionId }) => ({
        ...Object.fromEntries(Object.entries(options.headers).filter(([name]) =>
          !['x-api-key', 'anthropic-version', 'anthropic-beta'].includes(name.toLowerCase()))),
        ...(nativeFetch && sessionId?.trim() ? { [NATIVE_BRIDGE_SESSION_HEADER]: sessionId.trim() } : {}),
      }),
      preserveReasoningState: !!options.model,
      maxOutputTokensSupported: true,
      supportsReasoning: () => options.efforts.length > 0,
      supportedReasoningEfforts: () => options.efforts,
      ...(options.supportsFastMode ? { fastServiceTier: 'priority' } : {}),
    }],
    fetchImpl: upstreamFetch,
    // Chat/native adapters may synthesize Responses metadata: only actual Responses passthrough qualifies.
    observeRequest: options.protocol === 'openai-responses' && !nativeFetch ? options.observeRequest : undefined,
  });
}
