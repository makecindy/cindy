import type { ServerResponse } from 'node:http';

export interface ResponsesAnthropicLogger {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  info?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface ResponsesAnthropicRequestContext {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ResponsesAnthropicErrorInfo {
  status: number;
  body: string;
  requestHeaders: Readonly<Record<string, string>>;
}

export interface ResponsesAnthropicAuthRetryInfo {
  status: 401 | 403;
  body: string;
  requestHeaders: Readonly<Record<string, string>>;
}

export interface AnthropicImageCodecInput {
  data: string;
  mediaType: string;
  maxEdge: number;
  qualities: readonly number[];
  hardCap: number;
}

export interface AnthropicImageCodecOutput {
  data: string;
  mediaType: string;
}

export interface AnthropicImageCodec {
  normalize(input: AnthropicImageCodecInput): Promise<AnthropicImageCodecOutput | null>;
}

export interface ResponsesAnthropicProviderConfig {
  upstreamBase: string;
  requestPath?: string;
  authMode?: 'api-key' | 'oauth';
  buildHeaders: () => Promise<Record<string, string>>;
  refreshHeaders?: (
    info: ResponsesAnthropicAuthRetryInfo,
  ) => Promise<Record<string, string> | null>;
  rewriteModel?: (model: string) => string;
  defaultMaxTokens?: number;
  supportsAdaptiveThinking?: (model: string) => boolean;
  supportsThinking?: (model: string) => boolean;
  promptCaching?: boolean;
  automaticPromptCaching?: boolean;
  strictTools?: boolean;
  imageCodec?: AnthropicImageCodec;
  onUpstreamError?: (info: ResponsesAnthropicErrorInfo) => void | Promise<void>;
  onUpstreamResponse?: (info: ResponsesAnthropicResponseInfo) => void | Promise<void>;
}

export interface ResponsesAnthropicResponseInfo {
  status: number;
  responseHeaders: Headers;
  requestHeaders: Readonly<Record<string, string>>;
}

export interface ResponsesAnthropicHandleArgs {
  parsedBody: unknown;
  ctx: ResponsesAnthropicRequestContext;
  res: ServerResponse;
}

export interface ResponsesAnthropicHandler {
  handle(args: ResponsesAnthropicHandleArgs): Promise<void>;
}

export interface ResponsesRequest {
  model: string;
  instructions?: string | unknown[];
  input?: string | unknown[];
  tools?: unknown[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  max_output_tokens?: number;
  reasoning?: { effort?: string; [key: string]: unknown };
  stream?: boolean;
  prompt_cache_key?: string;
  temperature?: number;
  top_p?: number;
  stop?: string | string[] | null;
  [key: string]: unknown;
}

export interface AnthropicRequest {
  model: string;
  system?: Array<{ type: 'text'; text: string; cache_control?: CacheControl }>;
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  tools?: unknown[];
  tool_choice?: unknown;
  max_tokens: number;
  stream: boolean;
  thinking?: { type: 'enabled'; budget_tokens: number } | { type: 'adaptive' } | { type: 'disabled' };
  output_config?: { effort: string };
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  cache_control?: CacheControl;
  [key: string]: unknown;
}

export interface CacheControl {
  type: 'ephemeral';
  ttl?: '5m' | '1h';
}

export type ToolCallKind = 'function' | 'namespace' | 'custom' | 'tool_search';

export interface ToolCallMapping {
  wireName: string;
  name: string;
  namespace?: string;
  kind: ToolCallKind;
}

export interface ToolContext {
  byWireName: ReadonlyMap<string, ToolCallMapping>;
  byResponseName: ReadonlyMap<string, ToolCallMapping>;
}

export class UnsupportedResponsesFeatureError extends Error {
  readonly feature: string;

  constructor(feature: string) {
    super(`Responses feature is not supported by the Anthropic bridge: ${feature}`);
    this.name = 'UnsupportedResponsesFeatureError';
    this.feature = feature;
  }
}

export class InvalidResponsesRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidResponsesRequestError';
  }
}
