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
  // The active catalog is authoritative; unknown capability must not silently
  // discard images in native bridges while the Pi runtime allows them.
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

/** Diagnostic prefix only. Cancel the remaining body so a huge error cannot hang the clone. */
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
    // A cloned response's cancellation waits for the other branch to settle.
    // The adapter cannot consume that branch until this diagnostic read returns.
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
const COMPOSITE_TOOL_CALL_ID_APIS = new Set<Api>(['openai-responses', 'azure-openai-responses']);

/**
 * Pi's Responses adapters encode `${call_id}|${item_id}` inside `ToolCall.id` so multi-turn
 * replay can keep upstream `fc_*` item IDs. Downstream harnesses (Codex, Claude) must only
 * receive the wire `call_id`; opaque Responses item IDs (e.g. 428-byte Copilot IDs) stay in
 * `cindy-pi-history-v1` and are re-attached on replay for both the call and its tool result.
 */
export function splitPiResponsesToolCallId(id: string): { callId: string; itemId?: string } {
  const separatorIndex = id.indexOf('|');
  if (separatorIndex <= 0) return { callId: id };
  const callId = id.slice(0, separatorIndex);
  const itemId = id.slice(separatorIndex + 1);
  return itemId && itemId !== 'undefined' ? { callId, itemId } : { callId };
}

function wireToolCallId(id: string, usesCompositeToolCallId: boolean): string {
  return usesCompositeToolCallId ? splitPiResponsesToolCallId(id).callId : id;
}

function visibleHistoryKey(content: AssistantMessage['content'], usesCompositeToolCallId: boolean): string {
  return JSON.stringify({ text: content.filter(block => block.type === 'text').map(block => block.text).join(''),
    calls: content.filter(block => block.type === 'toolCall').map(block => [
      wireToolCallId(block.id, usesCompositeToolCallId), block.name, block.arguments,
    ]) });
}
function validHistoryContent(value: unknown): value is AssistantMessage['content'] {
  return Array.isArray(value) && value.every(block => block && typeof block === 'object' && (
    (block.type === 'text' && typeof block.text === 'string' && (block.textSignature === undefined || typeof block.textSignature === 'string')) ||
    (block.type === 'thinking' && typeof block.thinking === 'string' && (block.thinkingSignature === undefined || typeof block.thinkingSignature === 'string')) ||
    (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string' && block.arguments && typeof block.arguments === 'object'
      && !Array.isArray(block.arguments) && (block.thoughtSignature === undefined || typeof block.thoughtSignature === 'string'))));
}

/** Remove only provider-invalid remnants from a failed assistant attempt. */
export function sanitizePiAssistantContent(content: AssistantMessage['content']): AssistantMessage['content'] {
  return content.filter(block => !(block.type === 'thinking' && block.thinkingSignature === ''));
}

function nativeHistory(
  request: ResponsesRequest,
  identity: string,
  usesCompositeToolCallId: boolean,
): Map<string, AssistantMessage['content'][]> {
  const saved = new Map<string, AssistantMessage['content'][]>();
  for (const item of Array.isArray(request.input) ? request.input : []) {
    const encrypted = (item as Record<string, unknown>).encrypted_content;
    if (typeof encrypted !== 'string' || !encrypted.startsWith(HISTORY_PREFIX) || encrypted.length > 4 * 1024 * 1024) continue;
    try {
      const value = JSON.parse(Buffer.from(encrypted.slice(HISTORY_PREFIX.length), 'base64').toString());
      if (value.identity !== identity || !validHistoryContent(value.content)) continue;
      const content = sanitizePiAssistantContent(value.content);
      if (content.length === 0) continue;
      const key = visibleHistoryKey(content, usesCompositeToolCallId);
      saved.set(key, [...(saved.get(key) ?? []), content]);
    } catch { /* Foreign or incomplete opaque history never becomes native content. */ }
  }
  return saved;
}

/** Pi owns native payloads, thinking dialects and response parsing. Cindy translates harness envelopes. */
export interface PiProviderTransportOptions {
  row: ProviderModelRecord;
  providerId: string;
  /** Catalog preset the connection was created from; survives renames and endpoint edits. */
  catalogPresetId?: string;
  /** Account-specific destination; the catalog row still identifies its adapter. */
  upstream?: string;
  copilotOAuth?: boolean;
  apiKey: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  fetchImpl: typeof fetch;
}

/**
 * Internal request header that carries the caller's stable conversation identity into
 * `createPiProviderFetch` (the Claude bridge sets it from `x-claude-code-session-id`).
 * The SDK rebuilds the outbound request from `options.headers`, so the inbound `init.headers`
 * never reach the upstream — this carrier is read here, handed to the adapter as `sessionId`
 * and turned into the provider-specific conversation header (OpenCode Go: `x-opencode-session`,
 * #5325). It is a per-request value, never shared mutable state.
 */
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

/** Provider-specific authentication must not be bypassed by a matching harness wire. */
export function requiresNativeProviderAuth(row: ProviderModelRecord | undefined): boolean {
  const identity = row && providerModelAdapterId(row);
  return identity === 'github-copilot' || identity === 'cloudflare-ai-gateway';
}

const HOST_CREDENTIAL_APIS = new Set<string>(['google-vertex', 'bedrock-converse-stream']);

/** Vertex ADC / Bedrock IAM may only target Main-approved cloud endpoints. */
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

/**
 * Pi adapters read a missing level as "thinking off" (Z.AI sends `thinking.type=disabled`).
 * Models whose catalog marks `off` unsupported reject that: GLM-5.3 answers 400/1210 (#5402).
 * For those, a request without an effort uses the declared default instead.
 */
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

/** Use the same SDK, model identity and destination as chat, with a bounded probe. */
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

export function createPiProviderFetch(options: PiProviderTransportOptions): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as ResponsesRequest;
    const converted = translateResponsesRequestWithContext(request, { capabilities: {
      imageInput: 'image_url', reasoningHistoryField: 'reasoning_content',
    } });
    const model = nativeInvocationModel(options, request.model);
    const usesCompositeToolCallId = COMPOSITE_TOOL_CALL_ID_APIS.has(model.api);
    const identity = createHash('sha256').update(JSON.stringify([options.providerId, model.api, model.baseUrl, model.id])).digest('hex');
    const savedHistory = nativeHistory(request, identity, usesCompositeToolCallId);
    const context: Context = { messages: [] };
    const toolNames = new Map<string, string>();
    const pendingToolCallIds = new Map<string, string[]>();
    const lastToolCallIds = new Map<string, string>();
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
          toolNames.set(tool.id, tool.function.name);
          content.push({ type: 'toolCall', id: tool.id, name: tool.function.name, arguments: JSON.parse(tool.function.arguments) });
        }
        const sanitized = sanitizePiAssistantContent(content);
        if (sanitized.length === 0) continue;
        const restoredContent = savedHistory.get(visibleHistoryKey(sanitized, usesCompositeToolCallId))?.shift() ?? sanitized;
        pendingToolCallIds.clear();
        for (const block of restoredContent) {
          if (block.type !== 'toolCall') continue;
          const wireId = wireToolCallId(block.id, usesCompositeToolCallId);
          const queue = pendingToolCallIds.get(wireId) ?? [];
          queue.push(block.id);
          pendingToolCallIds.set(wireId, queue);
          lastToolCallIds.set(wireId, block.id);
        }
        context.messages.push({ role: 'assistant', api: model.api, provider: model.provider,
          model: model.id, content: restoredContent, usage: zeroUsage(), stopReason: message.tool_calls?.length ? 'toolUse' : 'stop', timestamp: 0 });
      } else if (message.role === 'tool') {
        const wireId = wireToolCallId(message.tool_call_id, usesCompositeToolCallId);
        const toolCallId = pendingToolCallIds.get(wireId)?.shift() ?? lastToolCallIds.get(wireId) ?? message.tool_call_id;
        context.messages.push({ role: 'toolResult', toolCallId,
          toolName: toolNames.get(message.tool_call_id) ?? '', content: [{ type: 'text', text: message.content }], isError: false, timestamp: 0 });
      }
    }
    context.tools = converted.request.tools?.map(tool => ({ name: tool.function.name,
      description: tool.function.description ?? '', parameters: tool.function.parameters as never }));
    const adapter = adapters[model.api];
    if (!adapter) throw new Error('Native API is not supported by the bundled Pi adapter');
    const abort = new AbortController();
    const signal = init?.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal;
    // Keep diagnostics local to this invocation. Adapter error messages may contain
    // response bodies, credentials or user content, so never forward those strings.
    let httpStatus: number | undefined;
    let rejectionReason: 'context_length_exceeded' | undefined;
    const diagnosticFetch: typeof fetch = async (input, init) => {
      httpStatus = undefined;
      rejectionReason = undefined;
      const response = await options.fetchImpl(input, init);
      httpStatus = response.status;
      if (response.status !== 400 || !response.body) return response;
      // Observe the SDK's existing read, with no tee, extra request or delayed body
      // consumption. Only a complete bounded JSON object can supply a safe enum;
      // arbitrary messages (including strings resembling codes) stay private.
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
          } catch { /* Unknown, malformed or incomplete bodies retain the safe fallback. */ }
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    const failureMessage = (phase: 'adapter-event' | 'stream-read') => {
      const category = httpStatus === 401 ? 'authentication'
        : httpStatus === 403 ? 'permission'
        : httpStatus === 429 ? 'rate_limit'
        : httpStatus !== undefined && httpStatus >= 500 ? 'provider_unavailable'
        : httpStatus !== undefined && httpStatus >= 400 ? 'request_rejected'
        : 'unknown';
      const status = httpStatus !== undefined && httpStatus >= 400 && httpStatus < 600
        ? `; HTTP ${httpStatus}` : '';
      const reason = rejectionReason ? `; reason=${rejectionReason}` : '';
      return `Native provider request failed [phase=${phase}${status}; category=${category}${reason}; request=${responseId}]`;
    };
    const cloudflareGateway = model.provider === 'cloudflare-ai-gateway';
    // Conversation identity is per request. OpenCode Go rejects requests without a stable
    // `x-opencode-session`; without an inbound identity the route falls back to the helper's
    // one-shot (per-request) value rather than inventing a shared or pseudo-stable id.
    const sessionId = nativeBridgeSessionId(init);
    const routeHeaders = withOpenCodeGoSessionHeader(withProviderAppAttribution(model.baseUrl, options.headers), {
      providerId: options.providerId, catalogPresetId: options.catalogPresetId, upstream: model.baseUrl, sessionId,
    });
    const events = adapter.streamSimple(model, context, {
      apiKey: cloudflareGateway ? undefined : options.apiKey, env: options.env,
      headers: cloudflareGateway ? cloudflareGatewayHeaders(options.apiKey, routeHeaders) : routeHeaders,
      ...(sessionId ? { sessionId } : {}),
      ...(!['google-vertex', 'bedrock-converse-stream'].includes(model.api)
        ? { fetch: diagnosticFetch } : {}),
      signal, maxRetries: 0,
      ...(options.row.supportsFastMode === true && request.service_tier === 'priority' &&
        ['openai-responses', 'azure-openai-responses', 'openai-completions'].includes(model.api)
        ? { onPayload: (payload: unknown) => payload && typeof payload === 'object' && !Array.isArray(payload)
          ? { ...payload, service_tier: 'priority' } : payload } : {}),
      reasoning: nativeThinkingLevel(request.reasoning?.effort, options.row, model),
      maxTokens: typeof request.max_output_tokens === 'number' ? Math.min(request.max_output_tokens, model.maxTokens) : model.maxTokens,
    });
    const iterator = events[Symbol.asyncIterator]();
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
              id: wireToolCallId(event.toolCall.id, usesCompositeToolCallId), type: 'function',
              function: { name: event.toolCall.name, arguments: JSON.stringify(event.toolCall.arguments) } }] });
            else if (event.type === 'done') {
              const usage = event.message.usage;
              chunk({}, event.reason === 'toolUse' ? 'tool_calls' : event.reason === 'length' ? 'length' : 'stop',
                { prompt_tokens: usage.input + usage.cacheRead + usage.cacheWrite, completion_tokens: usage.output,
                  prompt_tokens_details: { cached_tokens: usage.cacheRead } });
              // Names such as create_worker/create_workers keep the shorter tool
              // pending until finish(). Flush those reserved output indices before
              // assigning an index to native history; otherwise history can occupy
              // the pending tool's slot and the Anthropic bridge drops the call.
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
              const needsNativeHistory = event.message.content.some(block =>
                ('thinkingSignature' in block && block.thinkingSignature)
                || ('thoughtSignature' in block && block.thoughtSignature)
                || ('textSignature' in block && block.textSignature)
                || (usesCompositeToolCallId && block.type === 'toolCall' && Boolean(splitPiResponsesToolCallId(block.id).itemId)));
              if (needsNativeHistory) {
                historyItem = { type: 'reasoning', id: `rs_${randomUUID().replaceAll('-', '')}`, summary: [],
                  encrypted_content: HISTORY_PREFIX + Buffer.from(JSON.stringify({ identity, content: event.message.content })).toString('base64') };
                const output_index = lastOutputIndex + 1;
                emit([{ type: 'response.output_item.added', output_index, item: { ...historyItem, encrypted_content: undefined } },
                  { type: 'response.output_item.done', output_index, item: historyItem }]);
              }
              emit(terminalEvents); ended = true;
            } else if (event.type === 'error') { emit(translator.fail(failureMessage('adapter-event'))); ended = true; }
          }
          if (pending.length) controller.enqueue(pending.shift()!);
          else controller.close();
        } catch { abort.abort(); controller.error(new Error(failureMessage('stream-read'))); }
      },
      async cancel() { abort.abort(); await iterator.return?.(); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
}


/** Responses-facing adapter used by Codex. Cancellation remains owned by the inbound request. */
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
    // 「协议特性不支持」是确定性错误:必须落成终态 400,不能冒泡出去让代理兜底包成
    // 502 —— Codex 把 502 当成瞬态网关故障,会反复重提同一个失败请求(自动续跑死循环,#9344)。
    if (isUnsupportedResponsesFeatureError(error) && !res.headersSent) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(unsupportedFeatureErrorBody(error)));
      return;
    }
    throw error;
  } finally { res.off('close', closed); abort.abort(); }
}
