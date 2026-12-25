import { isStrictCompatibleSchema } from './strict-schema.js';
import type {
  AnthropicContentBlock,
  AnthropicMessage,
  AnthropicMessagesRequest,
  AnthropicToolChoice,
  ResponsesContentPart,
  ResponsesFunctionTool,
  ResponsesInputContentPart,
  ResponsesInputItem,
  ResponsesRequest,
  ResponsesServerTool,
  ResponsesTool,
  ResponsesToolChoice,
} from './types.js';

function systemToInstructions(system: AnthropicMessagesRequest['system']): string | undefined {
  if (system == null) return undefined;
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }
  return undefined;
}

function toolResultToOutput(content: unknown, isError: boolean | undefined): string | ResponsesInputContentPart[] {
  if (isError === true && (content === undefined || content === '' || (Array.isArray(content) && content.length === 0))) {
    return '[Tool reported an error without details.]';
  }
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content.map((b): ResponsesInputContentPart => {
      if (b && typeof b === 'object') {
        const rec = b as Record<string, unknown>;
        if (rec.type === 'text' && typeof rec.text === 'string') return { type: 'input_text', text: rec.text };
        if (rec.type === 'image') {
          const url = imageToDataUrl(rec as Extract<AnthropicContentBlock, { type: 'image' }>);
          return url
            ? { type: 'input_image', image_url: url }
            : { type: 'input_text', text: '[image omitted: missing or unsupported image source]' };
        }
        if (rec.type === 'document') return { type: 'input_text', text: documentToText(rec) };
        return { type: 'input_text', text: JSON.stringify(rec) };
      }
      return { type: 'input_text', text: String(b) };
    });
    if (parts.some(part => part.type === 'input_image')) return parts;
    return parts.map(part => part.type === 'input_text' ? part.text : '').join('\n');
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function documentToText(block: Record<string, unknown>): string {
  const source = block.source as Record<string, unknown> | null | undefined;
  if (source?.type === 'base64') {
    return '[document omitted: this model connection cannot read attached document files. '
      + 'Do not guess its contents; extract its text or render its pages as images with another tool.]';
  }
  if (source?.type === 'text' && typeof source.data === 'string') return source.data;
  return JSON.stringify(block);
}

function imageToDataUrl(block: Extract<AnthropicContentBlock, { type: 'image' }>): string | null {
  const src = block.source;
  if (!src) return null;
  if (src.type === 'url' && src.url) return src.url;
  if (src.type === 'base64' && src.data) {
    const mt = src.media_type ?? 'image/png';
    return `data:${mt};base64,${src.data}`;
  }
  return null;
}

interface ReasoningReplayOpts {
  providerPrefix: string;
  dropAll: boolean;
}

function splitReasoningBlob(blob: string): { id?: string; encrypted: string } {
  if (blob.startsWith('#id=')) {
    const end = blob.indexOf('#', 4);
    if (end > 4) return { id: blob.slice(4, end), encrypted: blob.slice(end + 1) };
  }
  return { encrypted: blob };
}

function messageToInputItems(msg: AnthropicMessage, reasoning: ReasoningReplayOpts): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  const role: 'user' | 'assistant' | 'developer' = msg.role === 'system' ? 'developer' : msg.role;
  const isAssistant = role === 'assistant';

  if (typeof msg.content === 'string') {
    if (msg.content.length === 0) return items;
    const part: ResponsesContentPart = isAssistant
      ? { type: 'output_text', text: msg.content }
      : { type: 'input_text', text: msg.content };
    items.push({ type: 'message', role, content: [part] });
    return items;
  }

  let pending: ResponsesContentPart[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    items.push({ type: 'message', role, content: pending });
    pending = [];
  };

  for (const block of msg.content) {
    switch (block.type) {
      case 'text': {
        const text = (block as { text?: string }).text ?? '';
        pending.push(isAssistant ? { type: 'output_text', text } : { type: 'input_text', text });
        break;
      }
      case 'image': {
        const url = imageToDataUrl(block as Extract<AnthropicContentBlock, { type: 'image' }>);
        if (url) pending.push({ type: 'input_image', image_url: url });
        break;
      }
      case 'document': {
        pending.push({ type: 'input_text', text: documentToText(block) });
        break;
      }
      case 'tool_use': {
        flush();
        const tu = block as Extract<AnthropicContentBlock, { type: 'tool_use' }>;
        items.push({
          type: 'function_call',
          name: tu.name,
          arguments: JSON.stringify(tu.input ?? {}),
          call_id: tu.id,
        });
        break;
      }
      case 'tool_result': {
        flush();
        const tr = block as Extract<AnthropicContentBlock, { type: 'tool_result' }>;
        items.push({
          type: 'function_call_output',
          call_id: tr.tool_use_id,
          output: toolResultToOutput(tr.content, tr.is_error),
        });
        break;
      }
      case 'thinking': {
        flush();
        if (reasoning.dropAll) break;
        const th = block as Extract<AnthropicContentBlock, { type: 'thinking' }>;
        if (!th.signature) break;
        if (!reasoning.providerPrefix || !th.signature.startsWith(reasoning.providerPrefix)) break;
        {
          const blob = splitReasoningBlob(th.signature.slice(reasoning.providerPrefix.length));
          items.push({
            type: 'reasoning',
            ...(blob.id ? { id: blob.id } : {}),
            summary: th.thinking ? [{ type: 'summary_text', text: th.thinking }] : [],
            encrypted_content: blob.encrypted,
          });
        }
        break;
      }
      case 'redacted_thinking': {
        flush();
        if (reasoning.dropAll) break;
        const rt = block as Extract<AnthropicContentBlock, { type: 'redacted_thinking' }>;
        if (!reasoning.providerPrefix || !rt.data.startsWith(reasoning.providerPrefix)) break;
        const blob = splitReasoningBlob(rt.data.slice(reasoning.providerPrefix.length));
        items.push({
          type: 'reasoning',
          ...(blob.id ? { id: blob.id } : {}),
          summary: [],
          encrypted_content: blob.encrypted,
        });
        break;
      }
      default:
        break;
    }
  }
  flush();
  return items;
}

function toolChoiceToResponses(tc: AnthropicToolChoice | undefined): ResponsesToolChoice | undefined {
  if (!tc) return undefined;
  switch (tc.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return { type: 'function', name: tc.name };
    default:
      return undefined;
  }
}

function budgetToEffort(thinking: AnthropicMessagesRequest['thinking']): 'low' | 'medium' | 'high' {
  if (!thinking || thinking.type !== 'enabled') return 'medium';
  const b = thinking.budget_tokens ?? 0;
  if (b <= 0) return 'medium';
  if (b <= 4096) return 'low';
  if (b <= 16384) return 'medium';
  return 'high';
}

function resolveToolChoice(
  raw: AnthropicToolChoice | undefined,
  functionTools: ResponsesFunctionTool[],
  hasServerSideTools: boolean,
): ResponsesToolChoice | undefined {
  const choice = toolChoiceToResponses(raw);
  if (choice !== 'required' || !hasServerSideTools) return choice;
  if (functionTools.length === 1) return { type: 'function', name: functionTools[0].name };
  return choice;
}

export type ResponsesReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export interface TranslateRequestOptions {
  model: string;
  promptCacheKey?: string;
  maxOutputTokensSupported?: boolean;
  reasoningEffort?: ResponsesReasoningEffort | 'none';
  serviceTier?: string;
  providerPrefix?: string;
  preserveReasoningState?: boolean;
  serverSideTools?: ResponsesServerTool[];
  strictFunctionTools?: boolean;
}

export function translateRequest(
  req: AnthropicMessagesRequest,
  opts: TranslateRequestOptions,
): ResponsesRequest {
  const input: ResponsesInputItem[] = [];
  const reasoningReplay: ReasoningReplayOpts = {
    providerPrefix: opts.providerPrefix ?? '',
    dropAll: opts.reasoningEffort === 'none' && !opts.preserveReasoningState,
  };
  for (const msg of req.messages ?? []) {
    input.push(...messageToInputItems(msg, reasoningReplay));
  }

  const strictEnabled = opts.strictFunctionTools === true;
  const functionTools: ResponsesFunctionTool[] = (req.tools ?? []).map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    strict: strictEnabled && isStrictCompatibleSchema(t.input_schema),
    parameters: t.input_schema ?? { type: 'object', properties: {} },
  }));
  const serverSideTools = opts.serverSideTools ?? [];
  const tools: ResponsesTool[] = [...functionTools, ...serverSideTools];
  const toolChoice = resolveToolChoice(req.tool_choice, functionTools, serverSideTools.length > 0);

  const out: ResponsesRequest = {
    model: opts.model,
    input,
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
  };

  if (opts.reasoningEffort !== 'none') {
    out.reasoning = { effort: opts.reasoningEffort ?? budgetToEffort(req.thinking), summary: 'auto' };
  }
  if (opts.serviceTier) out.service_tier = opts.serviceTier;

  const instructions = systemToInstructions(req.system);
  if (instructions) out.instructions = instructions;
  if (tools.length > 0) out.tools = tools;
  if (functionTools.length > 0) {
    const choice = req.tool_choice;
    const supportsSerial = choice?.type === 'auto' || choice?.type === 'any'
      || (choice?.type === 'tool'
        && typeof choice.name === 'string'
        && /^[a-zA-Z0-9_-]{1,128}$/.test(choice.name)
        && functionTools.some((tool) => tool.name === choice.name));
    out.parallel_tool_calls = !(supportsSerial && choice.disable_parallel_tool_use === true);
  }
  if (toolChoice && (functionTools.length > 0 || toolChoice === 'none')) {
    out.tool_choice = toolChoice;
  }
  if (opts.maxOutputTokensSupported && typeof req.max_tokens === 'number' && req.max_tokens > 0) {
    out.max_output_tokens = req.max_tokens;
  }
  if (opts.promptCacheKey) out.prompt_cache_key = opts.promptCacheKey;

  return out;
}
