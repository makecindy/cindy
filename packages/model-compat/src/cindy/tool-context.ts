import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import type {
  ChatCompletionsRequest,
  ResponsesCustomTool,
  ResponsesFunctionTool,
  ResponsesNamespaceTool,
  ResponsesRequest,
} from './types.js';

type ResponseTool = NonNullable<ResponsesRequest['tools']>[number];
const CHAT_TOOL_NAME_MAX_LENGTH = 64;
const TOOL_SEARCH_CHAT_NAME = 'tool_search';
const BUILTIN_FUNCTIONS_NAMESPACE = 'functions';
const CODE_MODE_EXEC_TOOL_NAME = 'exec';
const CUSTOM_TOOL_INPUT_DESCRIPTION =
  'Raw string input for the original custom tool. Preserve formatting exactly.';
const CUSTOM_EXEC_DESCRIPTION_MAX_BYTES = 32 * 1024;
const COMPACT_CUSTOM_EXEC_DESCRIPTION = [
  'Execute JavaScript in the Code Mode runtime. Pass the complete JavaScript source in `input`.',
  'Call tools on the global `tools` object with `await tools.<name>(...)`; namespace tools use',
  'the flattened `await tools.<namespace>__<name>(...)` form.',
  'Inspect `ALL_TOOLS` for available shell, patch, plugin, connector, and MCP tools.',
  'Use `yield_control()` to yield while execution continues, and `exit()` to stop early.',
  'Return user-visible output with `text(...)`, `image(...)`, `audio(...)`, or',
  '`generatedImage(...)`. Share serializable state across exec calls with `store(key, value)`',
  'and `load(key)`, and report progress with `notify(value)`.',
].join(' ');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RESPONSES_DESCRIPTION_LIMIT = 1_048_576;

function exceedsDescriptionLimit(value: string): boolean {
  if (value.length <= RESPONSES_DESCRIPTION_LIMIT) return false;
  let offset = 0;
  for (let count = 0; count < RESPONSES_DESCRIPTION_LIMIT; count++) {
    if (offset >= value.length) return false;
    offset += value.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return offset < value.length;
}

function replaceChanged(items: unknown, transform: (item: unknown) => unknown): unknown[] | null {
  if (!Array.isArray(items)) return null;
  let changed: unknown[] | null = null;
  for (let i = 0; i < items.length; i++) {
    const next = transform(items[i]);
    if (next === items[i]) continue;
    changed ??= items.slice();
    changed[i] = next;
  }
  return changed;
}

function compactExec(tool: unknown): unknown {
  if (!isPlainObject(tool) || tool.type !== 'custom' || tool.name !== CODE_MODE_EXEC_TOOL_NAME
    || typeof tool.description !== 'string' || !exceedsDescriptionLimit(tool.description)) return tool;
  const header = tool.description.slice(0, 8192);
  const catalog = header.indexOf('\n### `');
  const description = catalog > 0 && header.slice(0, catalog).includes('ALL_TOOLS')
    ? header.slice(0, catalog) + '\nInspect ALL_TOOLS for individual tool declarations before calling them.'
    : COMPACT_CUSTOM_EXEC_DESCRIPTION;
  return { ...tool, description };
}

function compactToolGroup(group: Record<string, unknown>): unknown[] | null {
  return replaceChanged(group.tools, tool => {
    if (!isPlainObject(tool) || tool.type !== 'namespace' || tool.name !== BUILTIN_FUNCTIONS_NAMESPACE) {
      return compactExec(tool);
    }
    const tools = replaceChanged(tool.tools, compactExec);
    return tools ? { ...tool, tools } : tool;
  });
}

export function compactOversizedCodexExec(body: unknown): Record<string, unknown> | null {
  if (!isPlainObject(body)) return null;
  const tools = compactToolGroup(body);
  const input = replaceChanged(body.input, item => {
    if (!isPlainObject(item) || item.type !== 'additional_tools') return item;
    const nested = compactToolGroup(item);
    return nested ? { ...item, tools: nested } : item;
  });
  return tools || input ? { ...body, ...(tools && { tools }), ...(input && { input }) } : null;
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function clampChatToolName(name: string): string {
  const illegal = /[^A-Za-z0-9_-]/.test(name);
  if (!illegal && name.length <= CHAT_TOOL_NAME_MAX_LENGTH) return name;
  const suffix = `__${shortHash(name)}`;
  const head = illegal ? name.replace(/[^A-Za-z0-9_-]/g, '_') : name;
  return `${head.slice(0, CHAT_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}

function normalizeFunctionParameters(parameters: unknown): Record<string, unknown> {
  if (!isPlainObject(parameters)) return { type: 'object', properties: {} };
  return parameters.type === 'object'
    ? { ...parameters }
    : { ...parameters, type: 'object' };
}

function stableToolDescription(tool: ResponsesCustomTool): string {
  const metadata: Record<string, unknown> = { ...tool };
  delete metadata.description;
  try {
    return `Original Responses custom tool metadata:\n${JSON.stringify(metadata)}`;
  } catch {
    return 'Original Responses custom tool metadata is unavailable.';
  }
}

function chatCustomToolDescription(tool: ResponsesCustomTool, namespace?: string): string {
  const metadata = stableToolDescription(tool);
  if (typeof tool.description !== 'string') return metadata;
  if (!tool.description) return metadata;
  const description = namespace === undefined
    && tool.name === 'exec'
    && Buffer.byteLength(tool.description, 'utf8') > CUSTOM_EXEC_DESCRIPTION_MAX_BYTES
    ? COMPACT_CUSTOM_EXEC_DESCRIPTION
    : tool.description;
  return `${description}\n\n${metadata}`;
}

export type ChatBridgeToolKind = 'function' | 'namespace' | 'custom' | 'tool_search';
type ResponseToolIdentityKind = 'function' | 'custom' | 'tool_search';

export interface ChatBridgeToolSpec {
  kind: ChatBridgeToolKind;
  chatName: string;
  name: string;
  namespace?: string;
}

function responseToolIdentity(
  kind: ResponseToolIdentityKind,
  name: string,
  namespace?: string,
): string {
  return `${kind}\0${namespace ?? ''}\0${name}`;
}

function indexOfCurrentTurnInlineTools(input: ResponsesRequest['input']): number {
  if (!Array.isArray(input)) return -1;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (isPlainObject(item) && item.type === 'additional_tools' && Array.isArray(item.tools)) {
      return index;
    }
  }
  return -1;
}

function specIdentity(spec: ChatBridgeToolSpec): string {
  const kind = spec.kind === 'custom' || spec.kind === 'tool_search'
    ? spec.kind
    : 'function';
  return responseToolIdentity(kind, spec.name, spec.namespace);
}

export class ChatBridgeToolContext {
  private readonly chatToolsValue: NonNullable<ChatCompletionsRequest['tools']> = [];
  private readonly specsByChatName = new Map<string, ChatBridgeToolSpec>();
  private readonly chatNamesByResponseName = new Map<string, string>();
  private readonly currentSelectors = new Map<string, string | null>();
  private readonly currentBareSelectors = new Map<string, string>();
  private readonly currentIdentities = new Map<string, string>();

  static fromRequest(request: ResponsesRequest): ChatBridgeToolContext {
    const context = new ChatBridgeToolContext();
    for (const tool of request.tools ?? []) context.addResponseTool(tool);
    context.addCurrentInlineTools(request.input);
    context.addToolSearchForLoadedInput(request.input);
    context.addLoadedToolSearchTools(request.input);
    context.recordCurrentSelectors();
    context.collectHistoryTools(request.input);
    return context;
  }

  get chatTools(): ChatCompletionsRequest['tools'] {
    return this.chatToolsValue.length > 0 ? this.chatToolsValue : undefined;
  }

  lookupChatName(chatName: string): ChatBridgeToolSpec | undefined {
    return this.specsByChatName.get(chatName);
  }

  hasChatNamePrefix(prefix: string): boolean {
    if (!prefix) return false;
    for (const chatName of this.specsByChatName.keys()) {
      if (chatName !== prefix && chatName.startsWith(prefix)) return true;
    }
    return false;
  }

  chatNameForResponse(
    name: string,
    namespace?: string,
    kind: ResponseToolIdentityKind = 'function',
  ): string {
    return this.chatNamesByResponseName.get(responseToolIdentity(kind, name, namespace))
      ?? clampChatToolName(namespace ? `${namespace}__${name}` : name);
  }

  chatNameForToolChoice(
    name: string,
    namespace?: string,
    kind: ResponseToolIdentityKind = 'function',
  ): string {
    const selectorKind = kind === 'custom' ? 'custom' : 'function';
    if (namespace === BUILTIN_FUNCTIONS_NAMESPACE) {
      const bareDecl = this.currentBareSelectors.get(`${selectorKind}\0${name}`);
      return clampChatToolName(bareDecl === undefined ? name : bareDecl);
    }
    const selectorName = namespace === undefined ? name : namespace + '.' + name;
    const recorded = this.currentSelectors.get(`${selectorKind}\0${selectorName}`);
    if (recorded) return recorded;
    const fallbackName = clampChatToolName(namespace === undefined ? name : `${namespace}__${name}`);
    const advertised = this.specsByChatName.get(fallbackName);
    const currentIdentity = this.currentIdentities.get(kind + '\0' + (namespace === undefined ? '' : namespace) + '\0' + name);
    if (advertised !== undefined && advertised.kind === selectorKind) return advertised.chatName;
    if (currentIdentity !== undefined) return currentIdentity;
    if (namespace !== undefined) return fallbackName;
    return clampChatToolName(name);
  }

  private reserveName(preferred: string, identity: string): string {
    const clamped = clampChatToolName(preferred);
    const existing = this.specsByChatName.get(clamped);
    if (!existing) return clamped;
    if (specIdentity(existing) === identity) return clamped;
    for (let attempt = 0; ; attempt += 1) {
      const suffix = `__${shortHash(attempt === 0 ? identity : `${identity}\0${attempt}`)}`;
      const candidate = `${clamped.slice(0, CHAT_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
      const occupant = this.specsByChatName.get(candidate);
      if (!occupant || specIdentity(occupant) === identity) return candidate;
    }
  }

  private addFunction(tool: ResponsesFunctionTool, namespace?: string): void {
    const nested = isPlainObject((tool as unknown as Record<string, unknown>).function)
      ? (tool as unknown as Record<string, unknown>).function
      : undefined;
    const source = nested ? { ...tool, ...nested } as ResponsesFunctionTool : tool;
    if (typeof source.name !== 'string' || source.name.trim().length === 0) return;
    if (source.description !== undefined && typeof source.description !== 'string') {
      delete (source as { description?: unknown }).description;
    }
    const identity = responseToolIdentity('function', source.name, namespace);
    const chatName = this.reserveName(namespace ? `${namespace}__${source.name}` : source.name, identity);
    if (this.specsByChatName.has(chatName)) return;
    const spec: ChatBridgeToolSpec = {
      kind: namespace ? 'namespace' : 'function',
      chatName,
      name: source.name,
      ...(namespace ? { namespace } : {}),
    };
    this.specsByChatName.set(chatName, spec);
    this.chatNamesByResponseName.set(identity, chatName);
    this.chatToolsValue.push({
      type: 'function',
      function: {
        name: chatName,
        ...(source.description ? { description: source.description } : {}),
        parameters: normalizeFunctionParameters(source.parameters),
        ...(typeof source.strict === 'boolean' ? { strict: source.strict } : {}),
      },
    });
  }

  private addCustom(tool: ResponsesCustomTool, namespace?: string): void {
    if (typeof tool.name !== 'string' || tool.name.trim().length === 0) return;
    const identity = responseToolIdentity('custom', tool.name, namespace);
    const chatName = this.reserveName(namespace ? `${namespace}__${tool.name}` : tool.name, identity);
    if (this.specsByChatName.has(chatName)) return;
    const spec: ChatBridgeToolSpec = {
      kind: 'custom',
      chatName,
      name: tool.name,
      ...(namespace ? { namespace } : {}),
    };
    this.specsByChatName.set(chatName, spec);
    this.chatNamesByResponseName.set(identity, chatName);
    this.chatToolsValue.push({
      type: 'function',
      function: {
        name: chatName,
        description: chatCustomToolDescription(tool, namespace),
        parameters: {
          type: 'object',
          properties: {
            input: {
              type: 'string',
              description: CUSTOM_TOOL_INPUT_DESCRIPTION,
            },
          },
          required: ['input'],
        },
      },
    });
  }

  private addToolSearch(): void {
    const identity = responseToolIdentity('tool_search', TOOL_SEARCH_CHAT_NAME);
    const chatName = this.reserveName(TOOL_SEARCH_CHAT_NAME, identity);
    if (this.specsByChatName.has(chatName)) return;
    const spec: ChatBridgeToolSpec = {
      kind: 'tool_search',
      chatName,
      name: TOOL_SEARCH_CHAT_NAME,
    };
    this.specsByChatName.set(chatName, spec);
    this.chatNamesByResponseName.set(identity, chatName);
    this.chatToolsValue.push({
      type: 'function',
      function: {
        name: chatName,
        description: 'Search and load Codex tools, plugins, connectors, and MCP namespaces.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query for tools or connectors to load.' },
            limit: { type: 'integer', description: 'Maximum number of tool groups to return.' },
          },
          required: ['query'],
        },
      },
    });
  }

  private addNamespace(tool: ResponsesNamespaceTool): void {
    if (typeof tool.name !== 'string' || tool.name.trim().length === 0) return;
    const namespace = tool.name === BUILTIN_FUNCTIONS_NAMESPACE ? undefined : tool.name;
    const children = tool.tools ?? tool.children;
    if (!Array.isArray(children)) return;
    for (const child of children) {
      if (!isPlainObject(child) || typeof child.name !== 'string') continue;
      if (child.type === 'function') this.addFunction(child as unknown as ResponsesFunctionTool, namespace);
      if (child.type === 'custom') this.addCustom(child as unknown as ResponsesCustomTool, namespace);
    }
  }

  private addResponseTool(tool: ResponseTool): void {
    if (typeof tool === 'string') {
      this.addCustom({ type: 'custom', name: tool });
      return;
    }
    if (!isPlainObject(tool)) return;
    if (tool.type === 'function') this.addFunction(tool as unknown as ResponsesFunctionTool);
    if (tool.type === 'custom') this.addCustom(tool as unknown as ResponsesCustomTool);
    if (tool.type === 'tool_search') this.addToolSearch();
    if (tool.type === 'namespace') this.addNamespace(tool as unknown as ResponsesNamespaceTool);
  }

  private recordCurrentSelectors(): void {
    for (const [identity, chatName] of this.chatNamesByResponseName) {
      const [kind, namespace, name] = identity.split('\0');
      if (!name) continue;
      const identityKey = kind + '\0' + (namespace === undefined ? '' : namespace) + '\0' + name;
      this.currentIdentities.set(identityKey, chatName);
      if (!namespace) {
        this.recordCurrentSelector(kind, name, chatName);
        this.currentBareSelectors.set(kind + '\0' + name, chatName);
        continue;
      }
      if (name !== CODE_MODE_EXEC_TOOL_NAME) this.recordCurrentSelector(kind, name, chatName);
      this.recordCurrentSelector(kind, namespace + '.' + name, chatName);
      this.recordCurrentSelector(kind, `${namespace}__${name}`, chatName);
    }
  }

  private recordCurrentSelector(kind: string, selector: string, chatName: string): void {
    const key = kind + '\0' + selector;
    const existing = this.currentSelectors.get(key);
    this.currentSelectors.set(key, existing === undefined || existing === chatName ? chatName : null);
  }

  private addToolSearchForLoadedInput(input: ResponsesRequest['input']): void {
    if (!Array.isArray(input)) return;
    const boundary = indexOfCurrentTurnInlineTools(input);
    for (let index = 0; index < input.length; index += 1) {
      const item = input[index];
      if (!isPlainObject(item)) continue;
      if (item.type !== 'tool_search_call') continue;
      if (boundary >= 0 && index < boundary) continue;
      this.addToolSearch();
      return;
    }
  }
  private addLoadedToolSearchTools(input: ResponsesRequest['input']): void {
    if (!Array.isArray(input)) return;
    const boundary = indexOfCurrentTurnInlineTools(input);
    for (let index = 0; index < input.length; index += 1) {
      const item = input[index];
      if (!isPlainObject(item)) continue;
      if (item.type !== 'tool_search_output' && item.type !== 'tool_search_call_output') continue;
      const loaded = item.tools;
      if (!Array.isArray(loaded)) continue;
      if (boundary >= 0 && index < boundary) continue;
      for (const tool of loaded) this.addResponseTool(tool as ResponseTool);
    }
  }
  private addCurrentInlineTools(input: ResponsesRequest['input']): void {
    if (!Array.isArray(input)) return;
    const index = indexOfCurrentTurnInlineTools(input);
    if (index < 0) return;
    const declared = (input[index] as { tools?: unknown }).tools;
    if (!Array.isArray(declared)) return;
    for (const tool of declared) this.addResponseTool(tool as ResponseTool);
  }

  private collectHistoryTools(input: ResponsesRequest['input']): void {
    if (!Array.isArray(input)) return;
    const currentBoundary = indexOfCurrentTurnInlineTools(input);
    for (let index = 0; index < input.length; index += 1) {
      const item = input[index];
      if (!isPlainObject(item)) continue;
      if (item.type === 'tool_search_call') this.addToolSearch();
      if (item.type === 'custom_tool_call' && typeof item.name === 'string') {
        this.addCustom(
          { type: 'custom', name: item.name },
          typeof item.namespace === 'string' ? item.namespace : undefined,
        );
      }
      if (
        (item.type === 'tool_search_output' || item.type === 'tool_search_call_output')
        && Array.isArray(item.tools)
      ) {
        if (currentBoundary >= 0 && index < currentBoundary) {
          for (const tool of item.tools) this.addResponseTool(tool as ResponseTool);
        }
      }
    }
  }

}

