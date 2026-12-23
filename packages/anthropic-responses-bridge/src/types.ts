export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: AnthropicImageSource }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content?: unknown; is_error?: boolean }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: string; [k: string]: unknown };

export interface AnthropicImageSource {
  type: 'base64' | 'url';
  media_type?: string;
  data?: string;
  url?: string;
}

export interface AnthropicMessage {
  role: 'user' | 'assistant' | 'system';
  content: string | AnthropicContentBlock[];
}

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
}

export type AnthropicToolChoice =
  | { type: 'auto'; disable_parallel_tool_use?: boolean }
  | { type: 'any'; disable_parallel_tool_use?: boolean }
  | { type: 'tool'; name: string; disable_parallel_tool_use?: boolean }
  | { type: 'none' };

export interface AnthropicThinkingConfig {
  type: 'enabled' | 'disabled';
  budget_tokens?: number;
}

export interface AnthropicMessagesRequest {
  model: string;
  messages: AnthropicMessage[];
  system?: string | Array<{ type: 'text'; text: string }>;
  tools?: AnthropicTool[];
  tool_choice?: AnthropicToolChoice;
  thinking?: AnthropicThinkingConfig;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  metadata?: { user_id?: string; [k: string]: unknown };
  [k: string]: unknown;
}

export type ResponsesInputItem =
  | {
      type: 'message';
      role: 'user' | 'assistant' | 'developer';
      content: ResponsesContentPart[];
    }
  | { type: 'function_call'; name: string; arguments: string; call_id: string }
  | { type: 'function_call_output'; call_id: string; output: string | ResponsesInputContentPart[] }
  | {
      type: 'reasoning';
      id?: string;
      encrypted_content?: string;
      summary: Array<{ type: 'summary_text'; text: string }>;
      content?: unknown[];
    };

export type ResponsesInputContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string };

export type ResponsesContentPart = ResponsesInputContentPart | { type: 'output_text'; text: string };

export interface ResponsesFunctionTool {
  type: 'function';
  name: string;
  description?: string;
  strict?: boolean;
  parameters: Record<string, unknown>;
}

export interface ResponsesServerTool {
  type: string;
  [k: string]: unknown;
}

export type ResponsesTool = ResponsesFunctionTool | ResponsesServerTool;

export type ResponsesToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; name: string };

export interface ResponsesRequest {
  model: string;
  instructions?: string;
  input: ResponsesInputItem[];
  tools?: ResponsesTool[];
  tool_choice?: ResponsesToolChoice;
  parallel_tool_calls?: boolean;
  store: false;
  stream: boolean;
  include?: string[];
  prompt_cache_key?: string;
  max_output_tokens?: number;
  reasoning?: { effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent'; summary?: 'auto' | 'concise' | 'detailed' | 'none' };
  service_tier?: string;
}

export interface BridgeLogger {
  debug?: (msg: string, meta?: Record<string, unknown>) => void;
  info?: (msg: string, meta?: Record<string, unknown>) => void;
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
  error?: (msg: string, meta?: Record<string, unknown>) => void;
  isDebugEnabled?: () => boolean;
}

export type BridgeWireProtocol = 'openai-responses';

export interface BridgeUpstreamErrorInfo {
  status: number;
  body: string;
  requestHeaders: Readonly<Record<string, string>>;
}

export interface BridgeProviderConfig {
  prefix: string;
  reasoningNamespace?: string;
  preserveReasoningState?: boolean;
  wireProtocol?: BridgeWireProtocol;
  upstreamBase: string;
  buildHeaders: (ctx: { sessionId?: string }) => Promise<Record<string, string>>;
  onUpstreamError?: (info: BridgeUpstreamErrorInfo) => void | Promise<void>;
  maxOutputTokensSupported?: boolean;
  supportsReasoning?: (model: string) => boolean;
  supportedReasoningEfforts?: (model: string) => readonly string[] | undefined;
  strictFunctionTools?: (model: string) => boolean;
  serverSideTools?: (model: string) => ResponsesServerTool[];
  fastServiceTier?: string;
  fastModel?: (model: string) => string | undefined;
  onRateLimit?: (info: UpstreamRateLimitInfo, requestHeaders: Readonly<Record<string, string>>) => void;
}

export interface UpstreamRateLimitInfo {
  limitRequests?: number;
  remainingRequests?: number;
  limitTokens?: number;
  remainingTokens?: number;
}
