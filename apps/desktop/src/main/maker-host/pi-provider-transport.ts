import { bridgeImages, fitBridgeImages, imageAdvice, retryImageBudget } from './bridgeImages.js';
import { observeVertexStatus } from './vertexResponseStatus.js';
import { requestImageRejection } from '@cindy/model-compat';
import { randomUUID, createHash } from 'node:crypto';
import { parseBase64DataUrl } from '@cindy/maker-shared';
import { reconcileOutboundReasoningEffort } from './outbound-reasoning-effort.js';
import { withOpenCodeGoSessionHeader } from './opencode-go-session.js';
import { withProviderAppAttribution } from './provider-app-attribution.js';
import { withCopilotInferenceHeaders } from './copilot-account-url.js';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { ChatSseTranslator, translateResponsesRequestWithContext, isUnsupportedResponsesFeatureError, unsupportedFeatureErrorBody, type ResponsesRequest } from '@cindy/responses-chat-bridge';
import type { Api, Model, Context, AssistantMessage, TextContent, ImageContent, ThinkingLevel, ProviderStreams } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as googleGenerativeAi from '@earendil-works/pi-ai/api/google-generative-ai';
import * as googleVertex from '@earendil-works/pi-ai/api/google-vertex';
import * as azureOpenaiResponses from '@earendil-works/pi-ai/api/azure-openai-responses';
import * as bedrockConverseStream from '@earendil-works/pi-ai/api/bedrock-converse-stream';
import * as mistralConversations from '@earendil-works/pi-ai/api/mistral-conversations';
import { copilotModelsUrl, PI_REASONING_EFFORTS, PROVIDER_MODEL_CATALOG, providerEndpointBindings, providerModelRecord, providerModelGenerationRecord, providerModelAdapterId, providerPresetModelRecord, type CatalogModel, type ProviderModelRecord, type PiModelApi } from '@cindy/model-providers';

export function invocationModelRecord(model: CatalogModel, upstream: string, api?: PiModelApi): ProviderModelRecord | undefined {
  const selected = model.api ?? api;
  const known = providerModelRecord(model.id, upstream, selected)
    ?? (selected ? providerPresetModelRecord(model.catalogPresetId, model.id, selected, upstream) : undefined)
    ?? providerModelGenerationRecord(model.id, upstream, selected, model.catalogPresetId);
  if (!selected && !known) return undefined;
  const supportsImageInput = model.supportsImageInput ?? model.modalities?.input.includes('image')
    ?? known?.supportsImageInput ?? known?.modalities?.input.includes('image') ?? true;
  return {
    ...(known ?? {}), id: model.id, name: model.name, upstream,
    contextWindow: model.contextWindowMax ?? model.contextWindow,
    maxOutput: model.maxOutput ?? known?.maxOutput,
    modalities: model.modalities ?? known?.modalities ?? { input: supportsImageInput ? ['text', 'image'] : ['text'], output: ['text'] },
    supportsImageInput,
    supportsFastMode: model.supportsFastMode,
    reasoning: model.efforts.length > 0, efforts: model.efforts, defaultEffort: model.defaultEffort,
    execution: { pi: { ...known?.execution.pi, api: selected ?? known!.execution.pi.api,
      thinkingLevelMap: { ...known?.execution.pi.thinkingLevelMap, ...(model.reasoningRequired ? { off: null } : {}) },
    } },
  };
}

export const NATIVE_ADAPTER_ERROR_BODY_LIMIT = 16 * 1024;

const BEDROCK_FAILURE_CODES = new Set([
  'AccessDeniedException', 'ResourceNotFoundException', 'ThrottlingException',
  'ValidationException', 'InternalServerException', 'ServiceUnavailableException',
  'ModelErrorException', 'ModelNotReadyException', 'ModelTimeoutException',
  'ServiceQuotaExceededException', 'UnrecognizedClientException', 'ExpiredTokenException',
]);

export function bedrockFailureDiagnostic(message: Pick<AssistantMessage, 'diagnostics'>): {
  status?: number; detail: string;
} | undefined {
  if (!Array.isArray(message.diagnostics) || message.diagnostics.length > 32) return;
  for (const diagnostic of message.diagnostics) {
    if (!diagnostic || diagnostic.type !== 'bedrock_response_failure') continue;
    const details = diagnostic.details;
    if (!details || typeof details !== 'object' || Array.isArray(details)) continue;
    const status = typeof details.status === 'number' && Number.isInteger(details.status)
      && details.status >= 400 && details.status < 600 ? details.status : undefined;
    const errorCode = typeof details.errorCode === 'string' && BEDROCK_FAILURE_CODES.has(details.errorCode)
      ? details.errorCode : undefined;
    const requestId = typeof details.requestId === 'string' && details.requestId.length === 36
      && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(details.requestId)
      ? details.requestId : undefined;
    if (status === undefined && !errorCode && !requestId) continue;
    return { status, detail: [errorCode && `errorCode=${errorCode}`, requestId && `providerRequest=${requestId}`]
      .filter(Boolean).join('; ') };
  }
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes = NATIVE_ADAPTER_ERROR_BODY_LIMIT,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const next = await reader.read();
      if (next.done) break;
      const value = next.value;
      if (!value?.byteLength) continue;
      const take = value.byteLength > maxBytes - size ? value.subarray(0, maxBytes - size) : value;
      chunks.push(take);
      size += take.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

const adapters: Record<string, ProviderStreams> = {
  'openai-completions': openaiCompletions,
  'openai-responses': openaiResponses,
  'anthropic-messages': anthropicMessages,
  'google-generative-ai': googleGenerativeAi,
  'google-vertex': googleVertex,
  'azure-openai-responses': azureOpenaiResponses,
  'bedrock-converse-stream': bedrockConverseStream,
  'mistral-conversations': mistralConversations,
};
const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

const HISTORY_PREFIX = 'cindy-pi-history-v1:';
function harnessCallId(id: string, api: Api): string {
  if (api !== 'openai-responses' && api !== 'azure-openai-responses') return id;
  const separator = id.indexOf('|');
  return separator > 0 ? id.slice(0, separator) : id;
}
function visibleHistoryKey(content: AssistantMessage['content'], api: Api): string {
  return JSON.stringify({ text: content.filter(block => block.type === 'text').map(block => block.text).join('').trim(),
    calls: content.filter(block => block.type === 'toolCall').map(block => [harnessCallId(block.id, api), block.name, block.arguments]) });
}
function validHistoryContent(value: unknown): value is AssistantMessage['content'] {
  return Array.isArray(value) && value.every(block => block && typeof block === 'object' && (
    (block.type === 'text' && typeof block.text === 'string' && (block.textSignature === undefined || typeof block.textSignature === 'string')) ||
    (block.type === 'thinking' && typeof block.thinking === 'string' && (block.thinkingSignature === undefined || typeof block.thinkingSignature === 'string')) ||
    (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string' && block.arguments && typeof block.arguments === 'object'
      && !Array.isArray(block.arguments) && (block.thoughtSignature === undefined || typeof block.thoughtSignature === 'string'))));
}

export function sanitizePiAssistantContent(content: AssistantMessage['content']): AssistantMessage['content'] {
  return content.filter(block => (
    !(block.type === 'thinking' && block.thinkingSignature === '')
    && !(block.type === 'text' && block.text.trim().length === 0)
  ));
}

function nativeHistory(request: ResponsesRequest, identity: string, api: Api): Map<string, AssistantMessage['content'][]> {
  const saved = new Map<string, AssistantMessage['content'][]>();
  for (const item of Array.isArray(request.input) ? request.input : []) {
    const encrypted = (item as Record<string, unknown>).encrypted_content;
    if (typeof encrypted !== 'string' || !encrypted.startsWith(HISTORY_PREFIX) || encrypted.length > 4 * 1024 * 1024) continue;
    try {
      const value = JSON.parse(Buffer.from(encrypted.slice(HISTORY_PREFIX.length), 'base64').toString());
      if (value.identity !== identity || !validHistoryContent(value.content)) continue;
      const content = sanitizePiAssistantContent(value.content);
      if (content.length === 0) continue;
      const key = visibleHistoryKey(content, api);
      saved.set(key, [...(saved.get(key) ?? []), content]);
    } catch { }
  }
  return saved;
}

export interface PiProviderTransportOptions {
  row: ProviderModelRecord;
  providerId: string;
  catalogPresetId?: string;
  upstream?: string;
  copilotOAuth?: boolean;
  apiKey: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  onPayload?: (payload: unknown) => unknown;
  fetchImpl: typeof fetch;
}

export const NATIVE_BRIDGE_SESSION_HEADER = 'x-cindy-native-bridge-session';

function nativeBridgeSessionId(init: RequestInit | undefined): string | undefined {
  const headers = init?.headers;
  if (!headers) return undefined;
  const value = headers instanceof Headers ? headers.get(NATIVE_BRIDGE_SESSION_HEADER)
    : Array.isArray(headers) ? headers.find(([name]) => name.toLowerCase() === NATIVE_BRIDGE_SESSION_HEADER)?.[1]
      : Object.entries(headers).find(([name]) => name.toLowerCase() === NATIVE_BRIDGE_SESSION_HEADER)?.[1];
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || undefined;
}

export function requiresNativeProviderAuth(row: ProviderModelRecord | undefined): boolean {
  const identity = row && providerModelAdapterId(row);
  return identity === 'github-copilot' || identity === 'cloudflare-ai-gateway';
}

const HOST_CREDENTIAL_APIS = new Set<string>(['google-vertex', 'bedrock-converse-stream']);

export function hostCredentialEndpointAllowed(api: string, destination: string): boolean {
  if (!HOST_CREDENTIAL_APIS.has(api)) return true;
  return Object.values(PROVIDER_MODEL_CATALOG.providers).some((rows) =>
    rows.some((row) => row.execution.pi.api === api && providerEndpointBindings(row.upstream, destination) !== null));
}

function assertHostCredentialEndpoint(api: string, destination: string, apiKey?: string): void {
  if (!HOST_CREDENTIAL_APIS.has(api)) return;
  if (api === 'google-vertex' && apiKey?.trim()) return;
  if (hostCredentialEndpointAllowed(api, destination)) return;
  throw new Error('Native provider request requires an approved cloud endpoint');
}

export function nativeBridgeApiKey(headers: Readonly<Record<string, string>>): string {
  const authorization = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  if (authorization) return authorization.replace(/^Bearer\s+/i, '');
  return Object.entries(headers).find(([name]) => name.toLowerCase() === 'x-api-key')?.[1] ?? '';
}

function isNativePlaceholderKey(apiKey: string | undefined): boolean {
  const token = apiKey?.trim();
  return !token
    || token === 'pi-native-keyless'
    || token === 'cindy-pi-provider-auth-placeholder'
    || token === 'cindy-local-provider';
}

function cloudflareGatewayHeaders(
  apiKey: string | undefined,
  headers: Record<string, string> | undefined,
): Record<string, string | null> {
  const token = isNativePlaceholderKey(apiKey) ? undefined : apiKey?.trim();
  return {
    ...headers,
    ...(token ? { 'cf-aig-authorization': `Bearer ${token}` } : {}),
    Authorization: null,
    'x-api-key': null,
  };
}

function nativeThinkingLevel(requested: unknown, row: ProviderModelRecord, model: Model<Api>): ThinkingLevel | undefined {
  const efforts = row.efforts ?? [];
  const effort = reconcileOutboundReasoningEffort(requested, efforts);
  if (effort || !model.reasoning || model.thinkingLevelMap?.off !== null) return effort as ThinkingLevel | undefined;
  return reconcileOutboundReasoningEffort(row.defaultEffort, efforts) as ThinkingLevel | undefined;
}

function nativeInvocationModel(options: PiProviderTransportOptions, modelId: string): Model<Api> {
  const row = options.row;
  const destination = options.upstream ?? row.upstream;
  assertHostCredentialEndpoint(row.execution.pi.api, destination, options.apiKey);
  const headers = withProviderAppAttribution(destination, options.headers, row.execution.pi.headers);
  const adapter = providerModelAdapterId(row);
  const api = row.execution.pi.api;
  const copilot = options.copilotOAuth && !!copilotModelsUrl(destination);
  const copilotChat = copilot && (api === 'openai-completions' || api === 'anthropic-messages');
  const model: Model<Api> = { id: modelId, name: row.name, provider: adapter ?? (copilotChat ? 'github-copilot' : options.providerId),
    api: row.execution.pi.api, baseUrl: destination, contextWindow: row.contextWindow ?? 200_000,
    maxTokens: row.maxOutput ?? Math.min(4096, row.contextWindow ?? 200_000), reasoning: row.reasoning ?? (row.efforts?.length ?? 0) > 0,
    input: (row.supportsImageInput ?? row.modalities?.input.includes('image') ?? true) ? ['text', 'image'] : ['text'],
    cost: { input: row.cost?.input ?? 0, output: row.cost?.output ?? 0,
      cacheRead: row.cost?.cacheRead ?? 0, cacheWrite: row.cost?.cacheWrite ?? 0 },
    thinkingLevelMap: { ...row.execution.pi.thinkingLevelMap, ...Object.fromEntries(PI_REASONING_EFFORTS.map(level =>
      [level, row.efforts?.includes(level) ? row.execution.pi.thinkingLevelMap?.[level] ?? level : null])) },
    compat: row.execution.pi.compat,
    samplingParams: row.execution.pi.samplingParams,
    headers: (copilot && api === 'openai-responses') || copilotChat
      ? withCopilotInferenceHeaders(destination, headers)
      : headers,
  };
  return model;
}

export async function probePiProvider(options: PiProviderTransportOptions, signal: AbortSignal, maxTokens?: number): Promise<AssistantMessage> {
  const model = nativeInvocationModel(options, options.row.id);
  const adapter = adapters[model.api];
  if (!adapter) throw new Error('Native API is not supported by the bundled Pi adapter');
  const cloudflare = model.provider === 'cloudflare-ai-gateway';
  return adapter.streamSimple(model, { messages: [{ role: 'user', content: 'ping', timestamp: 0 }] }, {
    apiKey: cloudflare ? undefined : options.apiKey,
    env: options.env,
    headers: cloudflare ? cloudflareGatewayHeaders(options.apiKey, options.headers)
      : withProviderAppAttribution(model.baseUrl, options.headers),
    ...(!['google-vertex', 'bedrock-converse-stream'].includes(model.api)
      ? { fetch: options.fetchImpl } : {}),
    signal, maxRetries: 0, maxTokens: Math.min(maxTokens ?? 16, model.maxTokens),
    ...(maxTokens !== undefined ? { reasoning: nativeThinkingLevel(undefined, options.row, model) } : {}),
  }).result();
}

const LUNA_CHAT_MODEL_ID_RE = /(^|[/.])gpt-6-luna(?:\[1m\])?$/i;

export function lunaChatToolPayload(payload: unknown, model: { api?: string; id?: string }): unknown {
  if (model.api !== 'openai-completions' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const body = payload as Record<string, unknown>;
  if (!Array.isArray(body.tools) || typeof body.reasoning_effort !== 'string'
      || !body.reasoning_effort || body.reasoning_effort === 'none') return payload;
  const id = typeof body.model === 'string' ? body.model : model.id;
  if (typeof id !== 'string' || !LUNA_CHAT_MODEL_ID_RE.test(id)
      || !body.tools.some(tool => tool && typeof tool === 'object' && (tool as { type?: unknown }).type === 'function')) {
    return payload;
  }
  return { ...body, reasoning_effort: 'none' };
}

export function createPiProviderFetch(options: PiProviderTransportOptions): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as ResponsesRequest;
    const converted = translateResponsesRequestWithContext(request, { capabilities: {
      imageInput: 'image_url', reasoningHistoryField: 'reasoning_content',
    } });
    const model = nativeInvocationModel(options, request.model);
    const identity = createHash('sha256').update(JSON.stringify([options.providerId, model.api, model.baseUrl, model.id])).digest('hex');
    const savedHistory = nativeHistory(request, identity, model.api);
    const context: Context = { messages: [] };
    const nativeTools = new Map<string, { id: string; name: string }>();
    for (const message of converted.request.messages) {
      if (message.role === 'system' || message.role === 'developer') {
        context.systemPrompt = [context.systemPrompt, message.content].filter(Boolean).join('\n\n');
      } else if (message.role === 'user') {
        const content: Array<TextContent | ImageContent> = typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }] : message.content.map(part => {
            if (part.type === 'text') return { type: 'text', text: part.text };
            if (part.type === 'image_url') {
              const parsed = parseBase64DataUrl(part.image_url.url, /^data:([^;,]+);base64$/, {
                allowLineTerminators: true,
              });
              if (parsed) return { type: 'image', mimeType: parsed.header[1], data: parsed.payload };
            }
            throw new Error('This native API requires inline text or image content');
          });
        context.messages.push({ role: 'user', content, timestamp: 0 });
      } else if (message.role === 'assistant') {
        const content: AssistantMessage['content'] = [];
        if (message.reasoning_content) content.push({ type: 'thinking', thinking: message.reasoning_content });
        if (message.content) content.push({ type: 'text', text: message.content });
        for (const tool of message.tool_calls ?? []) {
          content.push({ type: 'toolCall', id: tool.id, name: tool.function.name, arguments: JSON.parse(tool.function.arguments) });
        }
        const sanitized = sanitizePiAssistantContent(content);
        if (sanitized.length === 0) continue;
        const restored = savedHistory.get(visibleHistoryKey(sanitized, model.api))?.shift() ?? sanitized;
        for (const block of restored) {
          if (block.type !== 'toolCall') continue;
          nativeTools.set(block.id, block);
          nativeTools.set(harnessCallId(block.id, model.api), block);
        }
        context.messages.push({ role: 'assistant', api: model.api, provider: model.provider,
          model: model.id, content: restored, usage: zeroUsage(), stopReason: message.tool_calls?.length ? 'toolUse' : 'stop', timestamp: 0 });
      } else if (message.role === 'tool') {
        const tool = nativeTools.get(message.tool_call_id);
        context.messages.push({ role: 'toolResult', toolCallId: tool?.id ?? message.tool_call_id,
          toolName: tool?.name ?? '', content: [{ type: 'text', text: message.content }], isError: false, timestamp: 0 });
      }
    }
    context.tools = converted.request.tools?.map(tool => ({ name: tool.function.name,
      description: tool.function.description ?? '', parameters: tool.function.parameters as never }));
    const adapter = adapters[model.api];
    if (!adapter) throw new Error('Native API is not supported by the bundled Pi adapter');
    const abort = new AbortController();
    const signal = init?.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal;
    let httpStatus: number | undefined;
    let rejectionReason: 'context_length_exceeded' | undefined;
    const diagnosticFetch: typeof fetch = async (input, init) => {
      httpStatus = undefined;
      rejectionReason = undefined;
      const response = await options.fetchImpl(input, init);
      httpStatus = response.status;
      if (response.status !== 400 || !response.body) return response;
      const chunks: Uint8Array[] = [];
      let size = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (chunk.byteLength && size <= NATIVE_ADAPTER_ERROR_BODY_LIMIT) chunks.push(chunk.slice());
          else if (size > NATIVE_ADAPTER_ERROR_BODY_LIMIT) chunks.length = 0;
          controller.enqueue(chunk);
        },
        flush() {
          if (size > NATIVE_ADAPTER_ERROR_BODY_LIMIT) return;
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            const error = (parsed as Record<string, unknown>).error;
            if (!error || typeof error !== 'object' || Array.isArray(error)) return;
            const { code, type } = error as Record<string, unknown>;
            if (code === 'context_length_exceeded' || type === 'context_length_exceeded') {
              rejectionReason = 'context_length_exceeded';
            }
          } catch { }
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    const failureMessage = (phase: 'adapter-event' | 'stream-read', error?: AssistantMessage) => {
      const diagnostic = model.api === 'bedrock-converse-stream' && error ? bedrockFailureDiagnostic(error) : undefined;
      const failureStatus = diagnostic?.status ?? httpStatus;
      const category = failureStatus === 401 ? 'authentication'
        : failureStatus === 403 ? 'permission'
        : failureStatus === 429 ? 'rate_limit'
        : failureStatus !== undefined && failureStatus >= 500 ? 'provider_unavailable'
        : failureStatus !== undefined && failureStatus >= 400 ? 'request_rejected'
        : 'unknown';
      const status = failureStatus !== undefined && failureStatus >= 400 && failureStatus < 600
        ? `; HTTP ${failureStatus}` : '';
      const reason = rejectionReason ? `; reason=${rejectionReason}` : '';
      const provider = diagnostic?.detail ? `; ${diagnostic.detail}` : '';
      return `Native provider request failed [phase=${phase}${status}; category=${category}${reason}${provider}; request=${responseId}]`;
    };
    const cloudflareGateway = model.provider === 'cloudflare-ai-gateway';
    const sessionId = nativeBridgeSessionId(init);
    const addPriorityTier = options.row.supportsFastMode === true && request.service_tier === 'priority' &&
      ['openai-responses', 'azure-openai-responses', 'openai-completions'].includes(model.api);
    const lunaChatCandidate = model.api === 'openai-completions' && LUNA_CHAT_MODEL_ID_RE.test(model.id);
    const onPayload = options.onPayload || addPriorityTier || lunaChatCandidate
      ? (payload: unknown) => {
        const transformed = options.onPayload ? options.onPayload(payload) : payload;
        const withTier = addPriorityTier && transformed && typeof transformed === 'object' && !Array.isArray(transformed)
          ? { ...transformed, service_tier: 'priority' }
          : transformed;
        return lunaChatToolPayload(withTier, model);
      }
      : undefined;
    const routeHeaders = withOpenCodeGoSessionHeader(withProviderAppAttribution(model.baseUrl, options.headers), {
      providerId: options.providerId, catalogPresetId: options.catalogPresetId, upstream: model.baseUrl, sessionId,
    });
    const scope = bridgeImages.getStore();
    const start = (high?: number, rejected?: number) => adapter.streamSimple(model, context, {
      apiKey: cloudflareGateway ? undefined : options.apiKey, env: options.env,
      headers: cloudflareGateway ? cloudflareGatewayHeaders(options.apiKey, routeHeaders) : routeHeaders,
      ...(sessionId ? { sessionId } : {}),
      ...(!['google-vertex', 'bedrock-converse-stream'].includes(model.api)
        ? { fetch: diagnosticFetch } : {}),
      signal, maxRetries: 0,
      ...(scope ? {
        onPayload: async (payload: unknown) => {
          const transformed = onPayload ? onPayload(payload) : payload;
          const fitted = await fitBridgeImages(scope, transformed, high);
          imageCount = fitted.images;
          if (rejected !== undefined && imageCount >= rejected) throw new Error(imageAdvice);
          return fitted.payload;
        },
        ...(model.api === 'bedrock-converse-stream' ? {
          onResponse: (response: { status: number }) => { httpStatus = response.status; },
        } : {}),
      } : onPayload ? { onPayload } : {}),
      reasoning: nativeThinkingLevel(request.reasoning?.effort, options.row, model),
      maxTokens: typeof request.max_output_tokens === 'number' ? Math.min(request.max_output_tokens, model.maxTokens) : model.maxTokens,
    });
    let imageCount = 0;
    async function* send() {
      let high = scope?.high;
      let rejected: number | undefined;
      let delivered = false;
      for (;;) {
        const observer = scope && model.api === 'google-vertex' ? observeVertexStatus(model.baseUrl, signal) : undefined;
        try {
          const invoke = () => start(high, rejected);
          const events = observer ? observer.run(invoke) : invoke();
          const source = events[Symbol.asyncIterator]();
          try {
            for (;;) {
              const next = await (observer ? observer.run(() => source.next()) : source.next());
              if (next.done) return;
              if (observer) httpStatus = observer.status();
              const event = next.value;
              if (scope && event.type === 'error' && !delivered && !signal.aborted) {
                const limit = retryImageBudget(scope, imageCount, httpStatus, event.error.errorMessage ?? '');
                if (limit !== undefined) {
                  rejected = imageCount;
                  high = limit;
                  httpStatus = undefined;
                  break;
                }
              }
              delivered = true;
              yield event;
              if (event.type === 'done' || event.type === 'error') return;
            }
          } finally { await source.return?.(); }
        } finally { observer?.close(); }
        signal.throwIfAborted();
      }
    }
    const iterator = scope ? send() : start()[Symbol.asyncIterator]();
    const translator = new ChatSseTranslator(model.id, { toolContext: converted.toolContext });
    const encoder = new TextEncoder();
    const pending: Uint8Array[] = [];
    const responseId = randomUUID();
    let sequence = 0;
    let ended = false;
    let historyItem: Record<string, unknown> | undefined;
    let lastOutputIndex = -1;
    const emit = (values: unknown[]) => values.forEach(value => {
      const event = value as Record<string, unknown>;
      if (typeof event.output_index === 'number') lastOutputIndex = Math.max(lastOutputIndex, event.output_index);
      if (historyItem && event.response && typeof event.response === 'object' && ['response.completed', 'response.incomplete'].includes(String(event.type))) {
        const response = event.response as Record<string, unknown>;
        response.output = [...(Array.isArray(response.output) ? response.output : []), historyItem];
      }
      pending.push(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`));
    });
    const chunk = (delta: object, finish_reason: string | null = null, usage?: object) => emit(translator.push({
      id: responseId, model: model.id, choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
    }));
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (!pending.length && !ended) {
            const next = await iterator.next();
            if (next.done) { emit(translator.finish(true)); ended = true; break; }
            const event = next.value;
            if (event.type === 'text_delta') chunk({ content: event.delta });
            else if (event.type === 'thinking_delta') chunk({ reasoning_content: event.delta });
            else if (event.type === 'toolcall_end') chunk({ tool_calls: [{ index: event.contentIndex,
              id: harnessCallId(event.toolCall.id, model.api), type: 'function', function: { name: event.toolCall.name, arguments: JSON.stringify(event.toolCall.arguments) } }] });
            else if (event.type === 'done') {
              const usage = event.message.usage;
              chunk({}, event.reason === 'toolUse' ? 'tool_calls' : event.reason === 'length' ? 'length' : 'stop',
                { prompt_tokens: usage.input + usage.cacheRead + usage.cacheWrite, completion_tokens: usage.output,
                  prompt_tokens_details: { cached_tokens: usage.cacheRead } });
              const closingEvents: unknown[] = [];
              const terminalEvents: unknown[] = [];
              for (const value of translator.finish(true)) {
                const type = (value as Record<string, unknown>).type;
                if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
                  terminalEvents.push(value);
                } else {
                  closingEvents.push(value);
                }
              }
              emit(closingEvents);
              if (event.message.content.some(block => (block.type === 'toolCall' && harnessCallId(block.id, model.api) !== block.id)
                || ('thinkingSignature' in block && block.thinkingSignature) || ('thoughtSignature' in block && block.thoughtSignature) || ('textSignature' in block && block.textSignature))) {
                historyItem = { type: 'reasoning', id: `rs_${randomUUID().replaceAll('-', '')}`, summary: [],
                  encrypted_content: HISTORY_PREFIX + Buffer.from(JSON.stringify({ identity, content: event.message.content })).toString('base64') };
                const output_index = lastOutputIndex + 1;
                emit([{ type: 'response.output_item.added', output_index, item: { ...historyItem, encrypted_content: undefined } },
                  { type: 'response.output_item.done', output_index, item: historyItem }]);
              }
              emit(terminalEvents); ended = true;
            } else if (event.type === 'error') {
              const countFailure = scope && (scope.retried || ((httpStatus === 400 || httpStatus === undefined)
                && requestImageRejection(event.error.errorMessage ?? '') !== undefined));
              emit(translator.fail((countFailure ? imageAdvice + ' ' : '') + failureMessage('adapter-event', event.error)));
              ended = true;
            }
            if (ended) await iterator.return?.(undefined);
          }
          if (pending.length) controller.enqueue(pending.shift()!);
          else controller.close();
        } catch { abort.abort(); controller.error(new Error(failureMessage('stream-read'))); }
      },
      async cancel() { abort.abort(); await iterator.return?.(undefined); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
}


export async function handlePiProviderRequest(
  fetchImpl: typeof fetch, body: ResponsesRequest, res: ServerResponse,
): Promise<void> {
  const abort = new AbortController();
  const closed = () => abort.abort();
  res.once('close', closed);
  try {
    const response = await fetchImpl('https://cindy-native-adapter.invalid', {
      method: 'POST', body: JSON.stringify(body), signal: abort.signal,
    });
    if (!response.body) throw new Error('Native provider returned no response');
    if (body.stream !== true) {
      const text = await response.text();
      const terminal = text.split('\n\n').map(frame => frame.split('\n').find(line => line.startsWith('data: ')))
        .filter((line): line is string => !!line).map(line => JSON.parse(line.slice(6)))
        .find(event => ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type));
      if (!terminal?.response) throw new Error('Native provider returned no final response');
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(terminal.response));
      return;
    }
    res.writeHead(response.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const reader = response.body.getReader();
    try {
      while (!res.destroyed) {
        const next = await reader.read();
        if (next.done) break;
        if (!res.write(next.value)) await once(res, 'drain', { signal: abort.signal });
      }
      if (!res.destroyed) res.end();
    } finally { await reader.cancel().catch(() => undefined); }
  } catch (error) {
    if (isUnsupportedResponsesFeatureError(error) && !res.headersSent) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(unsupportedFeatureErrorBody(error)));
      return;
    }
    throw error;
  } finally { res.off('close', closed); abort.abort(); }
}
