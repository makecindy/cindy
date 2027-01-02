import { AsyncLocalStorage } from 'node:async_hooks';
import {
  StreamableHTTPServerTransport, type StreamableHTTPServerTransportOptions,
} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCMessage, type RequestId, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from '@cindy/maker-core';
import { ANTIGRAVITY_MCP_CLIENT_NAME } from '@cindy/maker-shared/branding';
import { readAcpMcpInvocationId } from '@cindy/maker-core';
import {
  collectNativeToolMedia,
  type NativeToolMedia,
} from '@cindy/maker-shared/tool-process-media';

const ANTIGRAVITY_CLIENT_NAME = ANTIGRAVITY_MCP_CLIENT_NAME;
export const ANTIGRAVITY_TOTAL_DECLARATION_BYTES = 12_000;
const DESCRIBE_TOOL = 'describe_tool';
const RUN_TOOL = 'run_tool';
const SUMMARY_MAX_BYTES = 100;
const DETAILS_HINT = ' See describe_tool.';

const SHARE_WEIGHT: Record<string, number> = { cindy: 3, cindy_orca: 3.5, cindy_helper: 2, orca_worker_bridge: 1.5 };

const PREFERRED: Record<string, Array<[name: string, summary?: string]>> = {
  cindy: [
    ['ghost_info', 'Inspect a Cindy plugin and its tools.'],
    ['ghost_call', 'Call a Cindy plugin tool.'],
    ['ghost_manual', 'Read a Cindy plugin manual.'],
    ['ghost_market_search', 'Search plugin market.'],
    ['ghost_list', 'List installed Cindy plugins.'],
    ['connect_account', 'Show the sign-in button for a plugin or service account.'],
  ],
  cindy_orca: [
    ['start_team', 'Start an Orca team.'],
    ['create_workers', 'Create multiple Workers with initial tasks.'],
    ['send_to_worker', 'Send a message to a Worker.'],
    ['list_workers', 'List the team\'s Workers.'],
    ['read_report', 'Read one Worker report by report_id.'],
    ['read_worker', 'Read a Worker\'s latest output.'],
    ['list_available_models', 'List available Worker models.'],
    ['set_worker_runtime', 'Change a Worker runtime.'],
  ],
  orca_worker_bridge: [['send_to_lead', 'Report to the Lead.'], ['read_lead'], ['lead_status']],
  cindy_helper: [
    ['list_tools', 'Find tools and task models.'],
    ['ask_user_question_async', 'Ask without waiting.'],
    ['call_tool', 'Call a tool that list_tools returned.'],
    ['request_input_handoff'],
  ],
  cindy_feishu_bot: [['list_tools'], ['call_tool'], ['send_text'], ['send_markdown']],
  cindy_im: [
    ['list_targets', 'List IM chats, capabilities, and formatting guides.'],
    ['send_message', 'Send a message to an IM target_id.'],
    ['send_file', 'Send an authorized local file to an IM target_id.'],
    ['edit_message', 'Edit a bot-sent IM message in place.'],
    ['delete_message', 'Retract/delete one or more bot-sent IM messages.'],
    ['set_reaction', 'Add or remove an emoji reaction on an IM message.'],
    ['pin_message', 'Pin or unpin an IM message.'],
    ['read_messages', 'Read recent messages from an IM target_id.'],
    ['send_poll', 'Send a native poll to a supported IM chat.'],
  ],
};
const GATEWAY_GUIDES: Record<string, Record<string, string[]>> = {
  cindy_browser: {
    call_tool: [
      'Browser: call_tool({name:"browser",args:{action,...}}). Read text: {action:"read",url} or pages:[urls]. '
        + 'Interact: {action:"open",url,afterSnapshot:{}} then {action:"act",targetId,request:{kind:"click"|"type"|"press"|"select"|"scroll",ref}} with refs from the latest snapshot. '
        + 'Known steps: {action:"batch",targetId,steps:[...]}. Wait: act kind "wait". Login, recipes, upload, proxy: list_tools.',
      'Browser: args.action read{url} | open{url,afterSnapshot:{}} | act{targetId,request:{kind,ref}} | batch{steps}. More: list_tools.',
    ],
    list_tools: [
      'Browser rules: no args returns core rules and topics; {topic} returns one topic (login, recipes, upload, proxy...).',
      'Browser rules; {topic} for details.',
    ],
  },
};
const GATEWAY_NAME = /(^|_)(list_tools|call_tool)$/;

type Definition = Pick<Tool, 'name' | 'description' | 'inputSchema'>;

function declarationBytes(tool: Tool): number {
  return Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema }));
}

function summarize(description: string | undefined): string {
  const first = (description ?? '').trim().split(/\n|(?<=[。！？])|(?<=[.!?])\s/u)[0]?.trim() ?? '';
  if (Buffer.byteLength(first) <= SUMMARY_MAX_BYTES) return first;
  let out = '';
  for (const char of first) {
    if (Buffer.byteLength(out + char) > SUMMARY_MAX_BYTES - 3) break;
    out += char;
  }
  return `${out}…`;
}

function parameterTypes(schema: Tool['inputSchema']) {
  return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const type = property && typeof property === 'object' && 'type' in property ? property.type : undefined;
    return [name, type === 'array' ? { type, items: {} } : type ? { type } : {}];
  }));
}

function compact(tool: Tool, summary: string | undefined, hint = DETAILS_HINT): Tool {
  return {
    ...tool,
    description: (summary ?? summarize(tool.description)) + hint,
    inputSchema: {
      type: 'object', properties: parameterTypes(tool.inputSchema),
      ...(tool.inputSchema.required?.length ? { required: tool.inputSchema.required } : {}),
    },
  };
}

const describeDeclaration: Tool = {
  name: DESCRIBE_TOOL,
  description: 'List tools; with name, full usage.',
  inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
  annotations: { readOnlyHint: true },
};
const runDeclaration: Tool = {
  name: RUN_TOOL,
  description: 'Run an undeclared tool.',
  inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] },
};

export interface CatalogProjection {
  tools: Tool[];
  hidden: string[];
}

export function projectAntigravityCatalog(serverName: string, tools: Tool[], budgetBytes: number): CatalogProjection {
  const own = tools.filter(tool => tool.name !== DESCRIBE_TOOL && tool.name !== RUN_TOOL);
  if (own.reduce((sum, tool) => sum + declarationBytes(tool), 0) <= budgetBytes) return { tools: own, hidden: [] };

  const preferred = PREFERRED[serverName] ?? [];
  const summaries = new Map(preferred.map(([name, summary]) => [name, summary]));
  const sum = (list: Tool[]) => list.reduce((total, tool) => total + declarationBytes(tool), 0);

  if (own.every(tool => GATEWAY_NAME.test(tool.name))) {
    const guides = GATEWAY_GUIDES[serverName] ?? {};
    const tiers = Math.max(0, ...Object.values(guides).map(list => list.length));
    for (let tier = 0; tier <= tiers; tier += 1) {
      const gateways = own.map(tool => compact(tool, guides[tool.name]?.[tier] ?? summaries.get(tool.name), ''));
      if (sum(gateways) <= budgetBytes) return { tools: gateways, hidden: [] };
    }
  }
  const compacted = own.map(tool => compact(tool, summaries.get(tool.name)));
  if (sum(compacted) + declarationBytes(describeDeclaration) <= budgetBytes) {
    return { tools: [...compacted, describeDeclaration], hidden: [] };
  }

  const rank = (name: string) => {
    const index = preferred.findIndex(([preferredName]) => preferredName === name);
    return index >= 0 ? index : GATEWAY_NAME.test(name) ? preferred.length : Number.POSITIVE_INFINITY;
  };
  const candidates = compacted.filter(tool => Number.isFinite(rank(tool.name)))
    .sort((a, b) => rank(a.name) - rank(b.name));
  if (serverName === 'cindy_helper') {
    const gateway = candidates.filter(tool => tool.name === 'list_tools' || tool.name === 'call_tool');
    const questions = candidates.filter(tool => tool.name === 'ask_user_question_async');
    const fallback = [describeDeclaration, runDeclaration];
    if (sum([...gateway, ...questions, ...fallback]) > budgetBytes) {
      const selected: Tool[] = [];
      let remaining = budgetBytes;
      for (const group of [fallback, questions, gateway]) {
        const minimal = group.map(tool => ({ ...tool, description: undefined }));
        const bytes = sum(minimal);
        if (bytes > remaining) break;
        remaining -= bytes;
        selected.unshift(...minimal);
      }
      for (const tool of selected) {
        const description = summaries.get(tool.name) ?? fallback.find(entry => entry.name === tool.name)?.description;
        const extra = declarationBytes({ ...tool, description }) - declarationBytes(tool);
        if (extra <= remaining) {
          tool.description = description;
          remaining -= extra;
        }
      }
      const declared = new Set(selected.map(tool => tool.name));
      return { tools: selected, hidden: own.filter(tool => !declared.has(tool.name)).map(tool => tool.name) };
    }
  }
  let used = declarationBytes(describeDeclaration) + declarationBytes(runDeclaration);
  const direct = new Set<string>();
  for (const tool of candidates) {
    const bytes = declarationBytes(tool);
    if (used + bytes > budgetBytes) continue;
    direct.add(tool.name);
    used += bytes;
  }
  return {
    tools: [...candidates.filter(tool => direct.has(tool.name)), describeDeclaration, runDeclaration],
    hidden: own.filter(tool => !direct.has(tool.name)).map(tool => tool.name),
  };
}

export function antigravityServerBudget(serverName: string, serverNames: readonly string[]): number {
  const weight = (name: string) => SHARE_WEIGHT[name] ?? 1;
  const total = serverNames.reduce((sum, name) => sum + weight(name), 0) || 1;
  return Math.floor(ANTIGRAVITY_TOTAL_DECLARATION_BYTES * weight(serverName) / total);
}

function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) };
}

export interface ObservedMcpToolCallResult {
  serverName: string;
  toolName: string;
  invocationId?: string;
  input: unknown;
  fullText: string;
  isError: boolean;
  processMedia?: NativeToolMedia[];
}

export interface AntigravityCatalogClientDiagnostic {
  clientNameExactMatch: boolean;
  catalogTransportSelected: boolean;
}

export interface AntigravityCatalogProjectionDiagnostic {
  budgetBytes: number;
  hiddenToolCount: number;
  originalToolCount: number;
  projectedToolCount: number;
  originalBytes: number;
  projectedBytes: number;
  compressed: boolean;
  projectionSkipped: boolean;
}

export interface AntigravityCatalogDiagnostics {
  onClientMatch?: (diagnostic: AntigravityCatalogClientDiagnostic) => void;
  onToolsListProjection?: (diagnostic: AntigravityCatalogProjectionDiagnostic) => void;
}

function serializedToolListBytes(tools: Tool[]): number {
  return Buffer.byteLength(JSON.stringify(tools), 'utf8');
}

const MAX_IN_FLIGHT_OBSERVED_CALLS = 256;

function extractMcpToolResponse(
  message: JSONRPCMessage,
): { fullText: string; isError: boolean; processMedia?: NativeToolMedia[] } | null {
  if (isJSONRPCResultResponse(message)) {
    const result = message.result as {
      content?: unknown;
      structuredContent?: unknown;
      isError?: unknown;
    };
    const parts: string[] = [];
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') {
          if (block.text.length > 0) parts.push(block.text);
        } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
          const resource = block.resource as Record<string, unknown>;
          if (typeof resource.text === 'string' && resource.text.length > 0) parts.push(resource.text);
          else if (typeof resource.uri === 'string' && resource.uri.length > 0) parts.push(resource.uri);
        } else if (block.type === 'resource_link' && typeof block.uri === 'string' && block.uri.length > 0) {
          parts.push(block.uri);
        }
      }
    }
    const processMedia = collectNativeToolMedia(result.content);
    if (parts.length === 0 && result.structuredContent !== undefined) {
      try {
        const serialized = JSON.stringify(result.structuredContent);
        if (serialized) parts.push(serialized);
      } catch {
      }
    }
    return {
      fullText: parts.join('\n'),
      isError: result.isError === true,
      ...(processMedia.length > 0 ? { processMedia } : {}),
    };
  }
  if (isJSONRPCErrorResponse(message)) {
    const text = typeof message.error?.message === 'string' && message.error.message.length > 0
      ? message.error.message
      : 'MCP tool call failed';
    return { fullText: text, isError: true };
  }
  return null;
}

type CatalogFootprint = (bytes: number, trimmed: boolean) => void;

class ObservedStreamableHTTPServerTransport extends StreamableHTTPServerTransport {
  private readonly listing = new AsyncLocalStorage<RequestId>();
  private readonly inFlightToolCalls = new Map<RequestId, {
    toolName: string;
    input: unknown;
    invocationId?: string | null;
  }>();

  constructor(
    options: StreamableHTTPServerTransportOptions,
    protected readonly observedServerName: string,
    private readonly onToolCallResult?: (receipt: ObservedMcpToolCallResult) => void,
    private readonly onCatalogFootprint?: CatalogFootprint,
  ) {
    super(options);
  }

  override set onmessage(handler: Transport['onmessage']) {
    super.onmessage = handler && ((message, extra) => {
      if (this.onToolCallResult && isJSONRPCRequest(message) && message.method === 'tools/call') {
        const params = message.params as { name?: unknown; arguments?: unknown; _meta?: unknown } | undefined;
        if (typeof params?.name === 'string' && params.name.length > 0) {
          if (this.inFlightToolCalls.size >= MAX_IN_FLIGHT_OBSERVED_CALLS && !this.inFlightToolCalls.has(message.id)) {
            const oldest = this.inFlightToolCalls.keys().next().value;
            if (oldest !== undefined) this.inFlightToolCalls.delete(oldest);
          }
          this.inFlightToolCalls.set(message.id, {
            toolName: params.name,
            input: params.arguments,
            invocationId: readAcpMcpInvocationId(params._meta),
          });
        }
      }
      if (isJSONRPCRequest(message) && message.method === 'tools/list') {
        return this.listing.run(message.id, () => handler(message, extra));
      }
      return handler(message, extra);
    });
  }
  override get onmessage(): Transport['onmessage'] { return super.onmessage; }

  protected projectTools(tools: Tool[], _listId?: RequestId): Tool[] { return tools; }

  override send(message: JSONRPCMessage, options?: TransportSendOptions) {
    const listId = this.listing.getStore();
    if (listId !== undefined && isJSONRPCResultResponse(message) && listId === message.id && Array.isArray(message.result.tools)) {
      const original = message.result.tools as Tool[];
      const tools = this.projectTools(original, listId);
      const result = { ...message.result, tools };
      return super.send({ ...message, result }, options).then(() => {
        this.onCatalogFootprint?.(
          Buffer.byteLength(JSON.stringify(result), 'utf8'),
          tools.length !== original.length || tools.some((tool, index) => tool !== original[index]),
        );
      });
    }
    if (
      this.onToolCallResult &&
      (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
      message.id !== undefined
    ) {
      const pending = this.inFlightToolCalls.get(message.id);
      if (pending) {
        this.inFlightToolCalls.delete(message.id);
        const extracted = extractMcpToolResponse(message);
        if (extracted && pending.invocationId !== null) {
          this.onToolCallResult({
            serverName: this.observedServerName,
            toolName: pending.toolName,
            input: pending.input,
            ...(pending.invocationId ? { invocationId: pending.invocationId } : {}),
            fullText: extracted.fullText,
            isError: extracted.isError,
            ...(extracted.processMedia?.length ? { processMedia: extracted.processMedia } : {}),
          });
        }
      }
    }
    return super.send(message, options);
  }

  protected dropObservedToolCall(id: RequestId): void {
    this.inFlightToolCalls.delete(id);
  }

  override close(): Promise<void> {
    this.inFlightToolCalls.clear();
    return super.close();
  }
}

class AntigravityCatalogTransport extends ObservedStreamableHTTPServerTransport {
  private readonly definitions = new Map<string, Definition>();
  private declaredTools = new Set<string>();
  private hidden = new Set<string>();
  private helpers = false;
  private definitionsStale = false;
  private closed = false;
  private catalogVersion = 0;
  private refreshSeq = 0;
  private refreshInFlight?: { token: symbol; promise: Promise<void> };
  private readonly pendingClientLists = new Map<RequestId, number>();
  private readonly pendingHelperCalls = new Map<RequestId, { cancelled: boolean }>();
  private readonly internalListRequests = new Map<
    RequestId,
    { resolve: (tools: Tool[]) => void; reject: (error: unknown) => void }
  >();

  constructor(
    options: StreamableHTTPServerTransportOptions,
    private readonly serverName: string,
    private readonly budgetBytes: number,
    onToolCallResult?: (receipt: ObservedMcpToolCallResult) => void,
    private readonly diagnostics?: AntigravityCatalogDiagnostics,
    private readonly logger?: Pick<Logger, 'info'>,
    onCatalogFootprint?: CatalogFootprint,
  ) {
    super(options, serverName, onToolCallResult, onCatalogFootprint);
  }

  private unknownTool(name: unknown) {
    return textResult(`No tool named ${String(name)} on this server. Call describe_tool without name to list them.`, true);
  }

  private localResult(name: unknown, args: Record<string, unknown>) {
    if (name === DESCRIBE_TOOL) {
      if (args.name === undefined) {
        const preferred = this.serverName === 'cindy_helper' ? PREFERRED.cindy_helper : undefined;
        return textResult(JSON.stringify([...this.definitions.values()].map(tool => ({
          name: tool.name,
          summary: preferred?.find(([name]) => name === tool.name)?.[1] ?? summarize(tool.description),
          declared: !this.hidden.has(tool.name),
        }))));
      }
      const definition = typeof args.name === 'string' ? this.definitions.get(args.name) : undefined;
      return definition ? textResult(JSON.stringify(definition)) : this.unknownTool(args.name);
    }
    if (name === RUN_TOOL && !(typeof args.name === 'string' && this.definitions.has(args.name))) {
      return this.unknownTool(args.name);
    }
    return undefined;
  }

  private applyRefreshedDefinitions(tools: Tool[]): void {
    this.definitions.clear();
    for (const { name, description, inputSchema } of tools) {
      this.definitions.set(name, { name, description, inputSchema });
    }
    this.hidden = new Set(tools.filter(tool => !this.declaredTools.has(tool.name)).map(tool => tool.name));
  }

  private async ensureFreshDefinitions(
    handler: NonNullable<Transport['onmessage']>,
    extra: Parameters<NonNullable<Transport['onmessage']>>[1],
  ): Promise<void> {
    for (let attempt = 0; attempt < 2 && this.definitionsStale && !this.closed; attempt += 1) {
      if (!this.refreshInFlight) {
        const startVersion = this.catalogVersion;
        const id = `__cindy_catalog_refresh_${++this.refreshSeq}__`;
        const token = Symbol('catalog-refresh');
        const promise = new Promise<Tool[]>((resolve, reject) => {
          this.internalListRequests.set(id, { resolve, reject });
          try {
            handler({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }, extra);
          } catch (error) {
            this.internalListRequests.delete(id);
            reject(error);
          }
        }).then((tools) => {
          if (this.closed) return;
          this.applyRefreshedDefinitions(tools);
          if (this.catalogVersion === startVersion) {
            this.definitionsStale = false;
          }
        }).finally(() => {
          if (this.refreshInFlight?.token === token) {
            this.refreshInFlight = undefined;
          }
        });
        this.refreshInFlight = { token, promise };
      }
      await this.refreshInFlight.promise;
    }
    if (!this.closed && this.definitionsStale) {
      throw new Error('Tool catalog changed during refresh');
    }
  }

  private dispatchHelperToolCall(
    message: Extract<JSONRPCMessage, { id: RequestId; method: string }>,
    params: { name?: unknown; arguments?: unknown },
    handler: NonNullable<Transport['onmessage']>,
    extra: Parameters<NonNullable<Transport['onmessage']>>[1],
  ): void {
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : {};
    const local = this.localResult(params.name, args);
    if (local) {
      void this.send({ jsonrpc: '2.0', id: message.id, result: local }).catch(error => this.onerror?.(error as Error));
      return;
    }
    let forwarded: unknown = args.arguments === undefined ? {} : args.arguments;
    if (typeof forwarded === 'string') {
      try {
        forwarded = JSON.parse(forwarded);
      } catch {
        forwarded = undefined;
      }
    }
    if (!forwarded || typeof forwarded !== 'object' || Array.isArray(forwarded)) {
      void this.send({
        jsonrpc: '2.0', id: message.id,
        result: textResult('Invalid run_tool.arguments: expected an object or a JSON string encoding an object.', true),
      }).catch(error => this.onerror?.(error as Error));
      return;
    }
    handler({ ...message, params: { ...params, name: args.name, arguments: forwarded } }, extra);
  }

  private cancelPendingHelperCall(requestId: RequestId): boolean {
    const pending = this.pendingHelperCalls.get(requestId);
    if (!pending) return false;
    pending.cancelled = true;
    this.pendingHelperCalls.delete(requestId);
    this.dropObservedToolCall(requestId);
    return true;
  }

  override async handleRequest(
    req: Parameters<StreamableHTTPServerTransport['handleRequest']>[0],
    res: Parameters<StreamableHTTPServerTransport['handleRequest']>[1],
    parsedBody?: unknown,
  ): Promise<void> {
    const messages = Array.isArray(parsedBody) ? parsedBody : parsedBody ? [parsedBody] : [];
    const requestIds: RequestId[] = [];
    for (const item of messages) {
      if (item && typeof item === 'object' && isJSONRPCRequest(item as JSONRPCMessage)) {
        requestIds.push((item as Extract<JSONRPCMessage, { id: RequestId }>).id);
      }
    }
    if (requestIds.length > 0) {
      res.once('close', () => {
        if (res.writableEnded) return;
        for (const id of requestIds) {
          this.cancelPendingHelperCall(id);
        }
      });
    }
    return super.handleRequest(req, res, parsedBody);
  }

  override set onmessage(handler: Transport['onmessage']) {
    super.onmessage = handler && ((message, extra) => {
      if (!isJSONRPCRequest(message)) {
        if ('method' in message && message.method === 'notifications/cancelled') {
          const requestId = (message.params as { requestId?: RequestId } | undefined)?.requestId;
          if (requestId !== undefined && this.cancelPendingHelperCall(requestId)) {
            return;
          }
        }
        return handler(message, extra);
      }
      if (message.method === 'tools/list') {
        this.pendingClientLists.set(message.id, this.catalogVersion);
        return handler(message, extra);
      }
      const params = message.params as { name?: unknown; arguments?: unknown } | undefined;
      if (!this.helpers || message.method !== 'tools/call' || (params?.name !== DESCRIBE_TOOL && params?.name !== RUN_TOOL)) {
        return handler(message, extra);
      }
      if (!this.definitionsStale) {
        this.dispatchHelperToolCall(message, params, handler, extra);
        return;
      }
      const pendingCall = { cancelled: false };
      this.pendingHelperCalls.set(message.id, pendingCall);
      void this.ensureFreshDefinitions(handler, extra).then(
        () => {
          this.pendingHelperCalls.delete(message.id);
          if (this.closed || pendingCall.cancelled) {
            this.dropObservedToolCall(message.id);
            return;
          }
          if (this.definitionsStale) {
            void this.send({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32603, message: 'Tool catalog changed during refresh' },
            }).catch(error => this.onerror?.(error as Error));
            return;
          }
          this.dispatchHelperToolCall(message, params, handler, extra);
        },
        () => {
          this.pendingHelperCalls.delete(message.id);
          if (this.closed || pendingCall.cancelled) {
            this.dropObservedToolCall(message.id);
            return;
          }
          void this.send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: 'Failed to refresh tool catalog' },
          }).catch(error => this.onerror?.(error as Error));
        },
      );
    });
  }
  override get onmessage(): Transport['onmessage'] { return super.onmessage; }

  override send(message: JSONRPCMessage, options?: TransportSendOptions) {
    if (
      (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
      message.id !== undefined &&
      this.internalListRequests.has(message.id)
    ) {
      const pending = this.internalListRequests.get(message.id)!;
      this.internalListRequests.delete(message.id);
      if (isJSONRPCResultResponse(message) && Array.isArray(message.result.tools)) {
        pending.resolve(message.result.tools as Tool[]);
      } else if (isJSONRPCErrorResponse(message)) {
        pending.reject(new Error(message.error?.message || 'MCP tools/list refresh failed'));
      } else {
        pending.reject(new Error('Invalid MCP tools/list refresh response'));
      }
      return Promise.resolve();
    }
    if (!('id' in message) && 'method' in message && message.method === 'notifications/tools/list_changed') {
      this.catalogVersion += 1;
      this.definitionsStale = true;
      return super.send(message, options);
    }
    if (isJSONRPCErrorResponse(message) && message.id !== undefined) {
      this.pendingClientLists.delete(message.id);
    }
    return super.send(message, options);
  }

  protected override projectTools(original: Tool[], listId?: RequestId): Tool[] {
    const startVersion = listId !== undefined ? this.pendingClientLists.get(listId) : undefined;
    if (listId !== undefined) this.pendingClientLists.delete(listId);
    const beforeBytes = original.reduce((total, tool) => total + declarationBytes(tool), 0);
    this.definitions.clear();
    for (const { name, description, inputSchema } of original) this.definitions.set(name, { name, description, inputSchema });
    const projectionSkipped = original.some(tool => tool.name === DESCRIBE_TOOL || tool.name === RUN_TOOL);
    const projection = projectionSkipped
      ? { tools: original, hidden: [] }
      : projectAntigravityCatalog(this.serverName, original, this.budgetBytes);
    const afterBytes = projection.tools.reduce((total, tool) => total + declarationBytes(tool), 0);
    this.logger?.info('antigravity tool catalog projection', {
      serverName: this.serverName,
      toolCount: original.length,
      declaredToolCount: projection.tools.length,
      hiddenToolCount: projection.hidden.length,
      budgetBytes: this.budgetBytes,
      beforeBytes,
      afterBytes,
    });
    this.hidden = new Set(projection.hidden);
    this.declaredTools = new Set(
      projection.tools
        .filter(tool => tool.name !== DESCRIBE_TOOL && tool.name !== RUN_TOOL)
        .map(tool => tool.name),
    );
    this.helpers = projection.tools !== original && projection.tools.some(tool => tool.name === DESCRIBE_TOOL);
    if (startVersion === undefined || this.catalogVersion === startVersion) {
      this.definitionsStale = false;
    }
    const onToolsListProjection = this.diagnostics?.onToolsListProjection;
    if (onToolsListProjection) {
      const originalBytes = serializedToolListBytes(original);
      const projectedBytes = serializedToolListBytes(projection.tools);
      onToolsListProjection({
        budgetBytes: this.budgetBytes,
        hiddenToolCount: projection.hidden.length,
        originalToolCount: original.length,
        projectedToolCount: projection.tools.length,
        originalBytes,
        projectedBytes,
        compressed: projectedBytes < originalBytes,
        projectionSkipped,
      });
    }
    return projection.tools;
  }

  override close(): Promise<void> {
    this.closed = true;
    this.definitions.clear();
    this.declaredTools.clear();
    this.hidden.clear();
    this.pendingClientLists.clear();
    for (const pending of this.pendingHelperCalls.values()) {
      pending.cancelled = true;
    }
    this.pendingHelperCalls.clear();
    this.helpers = false;
    this.definitionsStale = false;
    this.refreshInFlight = undefined;
    const closedError = new Error('Transport closed');
    for (const pending of this.internalListRequests.values()) {
      pending.reject(closedError);
    }
    this.internalListRequests.clear();
    return super.close();
  }
}

export function createCatalogTransport(
  clientName: string,
  serverName: string,
  serverNames: readonly string[],
  options: StreamableHTTPServerTransportOptions,
  onToolCallResult?: (receipt: ObservedMcpToolCallResult) => void,
  diagnostics?: AntigravityCatalogDiagnostics,
  logger?: Pick<Logger, 'info'>,
  onCatalogFootprint?: CatalogFootprint,
): StreamableHTTPServerTransport {
  const clientHit = clientName === ANTIGRAVITY_CLIENT_NAME;
  diagnostics?.onClientMatch?.({
    clientNameExactMatch: clientHit,
    catalogTransportSelected: clientHit,
  });
  logger?.info('antigravity tool catalog transport', {
    serverName,
    clientHit,
    serverCount: serverNames.length,
    ...(clientHit ? { budgetBytes: antigravityServerBudget(serverName, serverNames) } : {}),
  });
  if (clientHit) {
    return new AntigravityCatalogTransport(
      options,
      serverName,
      antigravityServerBudget(serverName, serverNames),
      onToolCallResult,
      diagnostics,
      logger,
      onCatalogFootprint,
    );
  }
  return onToolCallResult || onCatalogFootprint
    ? new ObservedStreamableHTTPServerTransport(options, serverName, onToolCallResult, onCatalogFootprint)
    : new StreamableHTTPServerTransport(options);
}
