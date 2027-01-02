import { normalizeProviderRequest } from '@cindy/model-compat';
import { createHash } from 'node:crypto';
import type { Effort, ProviderModelRecord } from '@cindy/model-providers';
import { reconcileOutboundReasoningEffort } from './outbound-reasoning-effort.js';
import { createPiProviderFetch, lunaChatToolPayload, nativeBridgeApiKey, NATIVE_BRIDGE_SESSION_HEADER } from './pi-provider-transport.js';
import {
  createResponsesHandler,
  LocalUnsupportedFeatureError,
  type ResponsesBridgeHandler,
  type ResponsesBridgeDiagnostic,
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

export function claudeProviderReasoningNamespace(url: string, providerId?: string): string {
  const material = providerId ? `${providerId}\0${url}` : url;
  return `cindy-provider-${createHash('sha256').update(material).digest('hex')}/`;
}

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

function omitDefaultChatOutputBudget(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([key]) =>
    key !== 'max_tokens' && key !== 'max_completion_tokens'));
}

export function createClaudeProviderBridge(options: {
  url: string;
  protocol: 'openai-chat' | 'openai-responses';
  headers: Readonly<Record<string, string>>;
  efforts: readonly Effort[];
  supportsFastMode?: boolean;
  capabilities?: ChatBridgeCapabilities;
  model?: ProviderModelRecord;
  providerId?: string;
  catalogPresetId?: string;
  copilotOAuth?: boolean;
  nativeUpstream?: string;
  fetchImpl: typeof fetch;
  onDiagnostic?: (diagnostic: ResponsesBridgeDiagnostic) => void;
}): ResponsesBridgeHandler {
  const customChatOutputBudget = options.model !== undefined
    && options.protocol === 'openai-chat'
    && options.model.execution.pi.api === 'openai-completions'
    && options.model.maxOutput === undefined;
  const createNativeFetch = (maxOutput?: number, omitDefaultOutputTokens = false) => options.model ? createPiProviderFetch({ row: {
    ...options.model,
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    supportsFastMode: options.supportsFastMode ?? options.model.supportsFastMode,
  },
    providerId: options.providerId ?? 'custom',
    catalogPresetId: options.catalogPresetId,
    copilotOAuth: options.copilotOAuth,
    upstream: options.nativeUpstream,
    apiKey: nativeBridgeApiKey(options.headers),
    headers: Object.fromEntries(Object.entries(options.headers).filter(([name]) =>
      !['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta'].includes(name.toLowerCase()))),
    ...(omitDefaultOutputTokens ? { onPayload: omitDefaultChatOutputBudget } : {}),
    fetchImpl: options.fetchImpl,
  }) : undefined;
  const nativeFetch = createNativeFetch();
  const upstreamFetch: typeof fetch = async (_url, init) => {
    const responses = JSON.parse(String(init?.body)) as ResponsesRequest;
    if (responses.reasoning) {
      const effort = reconcileOutboundReasoningEffort(responses.reasoning.effort, options.efforts);
      if (effort) responses.reasoning.effort = effort;
      else delete responses.reasoning.effort;
      init = { ...init, body: JSON.stringify(responses) };
    }
    let effectiveNativeFetch = nativeFetch;
    if (customChatOutputBudget && options.model) {
      const requestedOutputTokens = typeof responses.max_output_tokens === 'number'
        && Number.isSafeInteger(responses.max_output_tokens) && responses.max_output_tokens > 0
        ? responses.max_output_tokens : undefined;
      effectiveNativeFetch = createNativeFetch(
        requestedOutputTokens !== undefined
          ? Math.min(requestedOutputTokens, options.model.contextWindow ?? requestedOutputTokens)
          : undefined,
        requestedOutputTokens === undefined,
      );
    }
    if (effectiveNativeFetch) return effectiveNativeFetch(_url, init);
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
    const send = (request: typeof translated.request): Promise<Response> => {
      const normalized = normalizeProviderRequest(request, { harness: 'claude-code', protocol: 'openai-chat', upstreamBase: options.url, model: responses.model }, { reasoningEffortAlreadyMapped: true });
      const body = lunaChatToolPayload(normalized, { api: 'openai-completions', id: responses.model });
      return options.fetchImpl(options.url, { ...init, body: JSON.stringify(body) });
    };
    let upstream = await send(translated.request);
    if (!upstream.ok && options.capabilities?.systemMessagePolicy === undefined
      && options.capabilities?.developerRole !== 'developer') {
      const rejection = classifySystemOrderError(upstream.status, await readBoundedErrorText(upstream.clone()));
      if (rejection && shouldRetrySystemNormalization(rejection, translated.request.messages)) {
        const coalesced = coalesceLeadingSystemMessages(translated.request.messages);
        if (coalesced !== translated.request.messages) {
          translated.request.messages = coalesced;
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
    const emit = (events: unknown[]) => {
      for (const event of events) {
        const value = event as Record<string, unknown>;
        output.push(encoder.encode(`event: ${value.type}\ndata: ${JSON.stringify({ ...value, sequence_number: sequence++ })}\n\n`));
      }
    };
    const frame = (raw: string) => {
      const data = raw.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) return;
      if (data.trim() === '[DONE]') { translator.markTerminal(); emit(translator.finish(true)); ended = true; return; }
      const value = JSON.parse(data);
      if (value.error) {
        const code = value.error.code;
        const message = code === 'invalid_tool_call' ? 'The model returned an invalid tool call.'
          : code === 'incomplete_tool_call' ? 'The model did not finish a tool call.' : undefined;
        const failed = translator.fail(message
          ? message + ' Check which actions finished before retrying; do not repeat completed actions.'
          : 'Upstream chat stream failed');
        const terminal = failed.at(-1) as { type?: string; response?: { error?: { code: string } } } | undefined;
        if (message && terminal?.type === 'response.failed' && terminal.response?.error) {
          terminal.response.error.code = code;
        }
        emit(failed);
        ended = true;
        return;
      }
      emit(translator.push(value));
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (!output.length && !ended) {
            const chunk = await reader.read();
            buffer += decoder.decode(chunk.value, { stream: !chunk.done });
            buffer = buffer.replace(/\r\n/g, '\n');
            let boundary: number;
            while (!ended && (boundary = buffer.indexOf('\n\n')) >= 0) {
              frame(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2);
            }
            if (buffer.length > 4 * 1024 * 1024) throw new Error('Chat stream frame exceeds limit');
            if (chunk.done && !ended) {
              if (buffer.trim()) frame(buffer);
              emit(translator.finish(true)); ended = true;
            }
          }
          if (output.length) controller.enqueue(output.shift()!);
          else { controller.close(); await reader.cancel(); }
        } catch {
          emit(translator.fail('Invalid or interrupted chat stream'));
          ended = true;
          if (output.length) controller.enqueue(output.shift()!);
          else controller.error(new Error('Invalid or interrupted chat stream'));
          await reader.cancel().catch(() => undefined);
        }
      },
      cancel(reason) { return reader.cancel(reason); },
    });
    return new Response(stream, { status: upstream.status, headers: { 'content-type': 'text/event-stream' } });
  };
  return createResponsesHandler({
    providers: [{
      prefix: '', reasoningNamespace: claudeProviderReasoningNamespace(options.url, options.providerId), upstreamBase: options.url, wireProtocol: 'openai-responses',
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
    onDiagnostic: options.onDiagnostic,
  });
}
