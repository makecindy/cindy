import { hasAuthorizationHeader, McpToolSchemaError } from '../../shared/customMcp.js';
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import type { McpOAuth } from './oauth.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { AnySchema, SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { z } from 'zod';
import { getSharedMcpJsonSchemaValidator } from 'cindy-tools/json-schema-validator';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { homedir } from 'node:os';
import { STDIO_MCP_STARTUP_TIMEOUT_MS, type StdioMcpConfig } from '../../shared/stdioMcp.js';
import {
  ListToolsResultSchema,
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  LoggingMessageNotificationSchema,
  TaskStatusNotificationSchema,
  CancelledNotificationSchema,
  type Notification,
  type ClientCapabilities,
  type RequestId,
  type Request,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

type AppServerNotification = Notification;
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { createLogger } from '../logger.js';
import { MCP_APPS_EXTENSION } from './protocol.js';

const log = createLogger('mcp-apps');
const STDIO_START_LOG_INTERVAL_MS = 60_000;
const stdioStartLogAt = new Map<string, number>();

export function stdioStartDiagnostic(error: unknown, stderr: boolean): { stage: 'connect'; reason: string; stderr: boolean } {
  const reasons = new Set<string>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const { code, name, message } = current as { code?: unknown; name?: unknown; message?: unknown };
    if (typeof code === 'string') reasons.add(code);
    if (typeof name === 'string') reasons.add(name);
    if (typeof message === 'string' && /timed?\s*out/i.test(message)) reasons.add('timeout');
    current = (current as { cause?: unknown }).cause;
  }
  const reason = reasons.has('ENOENT') ? 'executable_missing'
    : reasons.has('EACCES') || reasons.has('EPERM') ? 'permission_denied'
    : reasons.has('timeout') || reasons.has('TimeoutError') || reasons.has('AbortError') || reasons.has('ETIMEDOUT') ? 'init_timeout'
    : reasons.has('ConnectionClosed') ? 'connection_closed'
    : 'start_failed';
  return { stage: 'connect', reason, stderr };
}

export function localMcpEnvironment(overrides: Record<string, string>, platform = process.platform): Record<string, string> {
  const defaults = getDefaultEnvironment();
  if (platform !== 'win32') return { ...defaults, ...overrides };
  return Object.fromEntries([...Object.entries(defaults), ...Object.entries(overrides)]
    .map(([name, value]) => [name.toUpperCase(), value]));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const customHttpToolListSchema = z.unknown().transform((value) => {
  if (isJsonObject(value) && Array.isArray(value.tools)) {
    for (const tool of value.tools) {
      if (!isJsonObject(tool)) continue;
      for (const schema of [tool.inputSchema, tool.outputSchema]) {
        if (!isJsonObject(schema) || !isJsonObject(schema.properties)) continue;
        for (const [key, property] of Object.entries(schema.properties)) {
          if (typeof property === 'boolean') schema.properties[key] = property ? {} : { not: {} };
        }
      }
    }
  }
  const parsed = ListToolsResultSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (parsed.error.issues.some(({ path }) => path[0] === 'tools' &&
      (path[2] === 'inputSchema' || path[2] === 'outputSchema'))) {
    throw new McpToolSchemaError();
  }
  throw parsed.error;
});

class CustomHttpMcpClient extends Client {
  override request<T extends AnySchema>(request: Request, resultSchema: T, options?: RequestOptions): Promise<SchemaOutput<T>> {
    const schema = request.method === 'tools/list' && Object.is(resultSchema, ListToolsResultSchema)
      ? customHttpToolListSchema as unknown as T
      : resultSchema;
    return super.request(request, schema, options);
  }
}

export interface AppServerConfig {
  id: string;
  name?: string;
  url: string;
  transport: 'http' | 'sse' | 'in-process' | 'stdio';
  stdio?: StdioMcpConfig;
  plugin?: {
    ghostId?: string;
    namespace?: string | null;
    instance: string;
    revision: string;
    packageSha256: string;
    directory: string;
    title: string;
    trust: string;
    installationSource?: import('@cindy/maker-shared/mcp-apps').PluginInstallationSource;
    assetPage(uri: string): { file: string; assetRoot: string } | undefined;
    isLocalOnly?(uri: string): boolean;
    browserFeatures(uri: string): readonly import('@cindy/plugin-protocol').GhostUiBrowserFeature[] | undefined;
    domains: string[];
    assertCurrent(sessionId?: string): void;
    createTransport(): Transport;
  };
  headers?: Record<string, string>;
  oauth?: McpOAuth;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object') return value;
  const target = value as object;
  if (seen.has(target) || Object.isFrozen(target)) return value;
  seen.add(target);
  if (Array.isArray(target)) {
    for (const item of target) deepFreeze(item, seen);
  } else {
    for (const prop of Object.values(target as Record<string, unknown>)) {
      deepFreeze(prop, seen);
    }
  }
  return Object.freeze(value);
}

export type McpAppInitializeFailureCategory =
  | 'unauthorized'
  | 'http_client_error'
  | 'http_server_error'
  | 'http_redirect'
  | 'network_error';

export interface McpAppInitializeDiagnostic {
  httpStatus?: number;
  category: McpAppInitializeFailureCategory;
  hasAuthChallenge: boolean;
}

const bearerChallenges = new WeakSet<object>();

function includesBearerScheme(header: string): boolean {
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= header.length; i++) {
    if (quoted && header[i] === '\\') i++;
    else if (header[i] === '"') quoted = !quoted;
    else if (!quoted && (header[i] === ',' || i === header.length)) {
      if (/^\s*Bearer(?!\s*=)(?:\s|$)/i.test(header.slice(start, i))) return true;
      start = i + 1;
    }
  }
  return false;
}

export function hasBearerChallenge(error: unknown): boolean {
  return typeof error === 'object' && error !== null && bearerChallenges.has(error);
}

const initializeDiagnostics = new WeakMap<object, McpAppInitializeDiagnostic>();

function categoryForHttpStatus(status: number): McpAppInitializeFailureCategory | undefined {
  if (status === 401) return 'unauthorized';
  if (status >= 400 && status < 500) return 'http_client_error';
  if (status >= 500 && status < 600) return 'http_server_error';
  if (status >= 300 && status < 400) return 'http_redirect';
  return undefined;
}

function diagnosticFromInitializeFailure(
  error: unknown,
  recordedStatus: number | undefined,
  recordedHasAuthChallenge: boolean,
  networkFailed: boolean,
  authorizationFailed: boolean,
): McpAppInitializeDiagnostic | undefined {
  if (authorizationFailed) return { category: 'unauthorized', hasAuthChallenge: false };
  const errorCode =
    error instanceof StreamableHTTPError || error instanceof SseError ? error.code : undefined;
  if (errorCode !== undefined && Number.isInteger(errorCode)) {
    const category = categoryForHttpStatus(errorCode);
    if (category) {
      return {
        httpStatus: errorCode,
        category,
        hasAuthChallenge: recordedStatus === errorCode ? recordedHasAuthChallenge : false,
      };
    }
  }
  if (networkFailed || (error instanceof SseError && (errorCode === 0 || errorCode === undefined))) {
    return { category: 'network_error', hasAuthChallenge: false };
  }
  if (recordedStatus !== undefined) {
    const category = categoryForHttpStatus(recordedStatus);
    if (category) {
      return { httpStatus: recordedStatus, category, hasAuthChallenge: recordedHasAuthChallenge };
    }
  }
  return undefined;
}

export function mcpAppInitializeDiagnostic(error: unknown): McpAppInitializeDiagnostic | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const attached = initializeDiagnostics.get(error);
  return attached ? { ...attached } : undefined;
}

export class AppConnection {
  private createClient(): Client {
    const capabilities = this.config.plugin ? {} : this.peer?.capabilities() ?? {};
    const McpClient = !this.config.plugin && this.config.transport === 'http' ? CustomHttpMcpClient : Client;
    const client = new McpClient(
      { name: 'Cindy', version: '1.0.0' },
      {
        capabilities: {
          ...capabilities,
          extensions: {
            ...capabilities.extensions,
            [MCP_APPS_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] },
          },
        },
        jsonSchemaValidator: getSharedMcpJsonSchemaValidator(),
      },
    );
    if (this.peer && !this.config.plugin) {
      const peer = this.peer;
      const pending = new Map<RequestId, AbortController>();
      client.fallbackRequestHandler = async (request, extra) => {
        const cancelled = new AbortController();
        pending.set(extra.requestId, cancelled);
        try {
          return await peer.request(request, {
            ...extra,
            signal: AbortSignal.any([extra.signal, cancelled.signal]),
          });
        } finally {
          pending.delete(extra.requestId);
        }
      };
      client.setNotificationHandler(CancelledNotificationSchema, (message) => {
        const requestId = message.params.requestId;
        if (requestId !== undefined) pending.get(requestId)?.abort(message.params.reason);
      });
    }
    return client;
  }
  private client?: Client;
  private connecting?: Promise<Client>;
  private closed = false;
  private toolsVersion = 0;
  private cachedTools?: { client: Client; tools: readonly Tool[] };
  private toolsInFlight?: {
    client: Client;
    promise: Promise<Tool[]>;
    controller: AbortController;
    waiters: Set<symbol>;
  };
  private readonly listeners = new Set<(message: AppServerNotification) => void>();
  get isClosed(): boolean {
    return this.closed;
  }

  constructor(
    readonly config: AppServerConfig,
    private readonly peer?: {
      capabilities(): ClientCapabilities;
      request: NonNullable<Client['fallbackRequestHandler']>;
    },
    private onClosed?: () => void,
  ) {}

  private invalidateTools(abortInFlight?: Error): void {
    this.toolsVersion += 1;
    this.cachedTools = undefined;
    const inFlight = this.toolsInFlight;
    this.toolsInFlight = undefined;
    if (abortInFlight && inFlight && !inFlight.controller.signal.aborted) {
      inFlight.controller.abort(abortInFlight);
    }
  }

  private canCacheTools(client: Client): boolean {
    if (this.config.plugin) return true;
    return client.getServerCapabilities?.()?.tools?.listChanged === true;
  }

  private challenge?: ReturnType<typeof extractWWWAuthenticateParams>;

  async authorize(): Promise<void> {
    const { oauth, url, plugin, headers } = this.config;
    if (!oauth || plugin || hasAuthorizationHeader(headers)) throw new Error('MCP_OAUTH_UNAVAILABLE');
    const signal = oauth.signal?.();
    signal?.throwIfAborted();
    oauth.assertCurrent?.();
    let canRetryAfterGrantCleared = !this.challenge && Boolean(oauth.read());
    while (!this.challenge) {
      try {
        const client = await this.getClient(signal);
        await client.close();
        signal?.throwIfAborted();
        oauth.assertCurrent?.();
        const probe = new AppConnection({ ...this.config, oauth: { ...oauth, read: () => '' } });
        try {
          await probe.getClient(signal);
        } catch (error) {
          if (signal?.aborted || (error instanceof Error && (error.message === 'MCP_OAUTH_CHANGED' || error.message === 'MCP_OAUTH_STOPPED'))) {
            throw error;
          }
          this.challenge = probe.challenge;
        } finally {
          await probe.close();
        }
        if (!this.challenge) throw new Error('MCP_OAUTH_UNAVAILABLE');
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && (error.message === 'MCP_OAUTH_CHANGED' || error.message === 'MCP_OAUTH_STOPPED'))) {
          throw error;
        }
        if (this.challenge) break;
        if (!canRetryAfterGrantCleared || oauth.read()) throw new Error('MCP_OAUTH_UNAVAILABLE');
        canRetryAfterGrantCleared = false;
      }
    }
    const challenge = this.challenge;
    this.challenge = undefined;
    await oauth.login(new URL(url), oauth, challenge);
    signal?.throwIfAborted();
    oauth.assertCurrent?.();
    await this.getClient(signal);
  }

  async getClient(signal?: AbortSignal): Promise<Client> {
    this.config.plugin?.assertCurrent();
    signal?.throwIfAborted();
    if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
    if (!this.connecting) {
      const client = this.createClient();
      this.client = client;
      const requestInit = { headers: this.config.headers };
      const local = this.config.transport === 'stdio';
      if (local && !this.config.stdio) throw new Error('MCP_STDIO_CONFIG_MISSING');
      const url = this.config.plugin || local ? undefined : new URL(this.config.url);
      let initializeHttpStatus: number | undefined;
      let initializeHasAuthChallenge = false;
      let initializeNetworkFailed = false;
      let initializeAuthorizationFailed = false;
      let initializePending = true;
      let bearerChallenge = false;
      const trackedFetch: FetchLike = async (input, init) => {
        try {
          const oauth = !this.config.plugin && !hasAuthorizationHeader(this.config.headers) && this.config.oauth;
          const response = oauth && url ? await oauth.fetch(url, oauth, input, init) : await fetch(input, init);
          if (oauth && response.status === 401 && !response.redirected) {
            this.challenge = extractWWWAuthenticateParams(response);
          }
          if (initializePending) {
            const method = init?.method?.toUpperCase() ?? 'GET';
            const tolerated405 = this.config.transport === 'http' && method === 'GET' && response.status === 405;
            if (!response.ok && !tolerated405) {
              initializeHttpStatus = response.status;
              const challenge = response.headers.get('www-authenticate');
              initializeHasAuthChallenge = challenge !== null;
              bearerChallenge = response.status === 401 && includesBearerScheme(challenge ?? '') && Boolean(oauth);
            } else {
              initializeHttpStatus = undefined;
              initializeHasAuthChallenge = false;
              initializeAuthorizationFailed = false;
            }
            initializeNetworkFailed = false;
          }
          return response;
        } catch (error) {
          if (initializePending) {
            initializeHttpStatus = undefined;
            initializeHasAuthChallenge = false;
            initializeAuthorizationFailed =
              error instanceof Error &&
              (error.message === 'MCP_OAUTH_REQUIRED' || error.message === 'MCP_OAUTH_INVALID');
            initializeNetworkFailed = !initializeAuthorizationFailed && !(
              error instanceof Error && (error.message === 'MCP_OAUTH_STOPPED' || error.message === 'MCP_OAUTH_CHANGED')
            );
          }
          throw error;
        }
      };
      const transport =
        this.config.plugin ? this.config.plugin.createTransport() : local
          ? new StdioClientTransport({
              ...this.config.stdio!,
              env: localMcpEnvironment(this.config.stdio!.env),
              cwd: homedir(),
              stderr: 'pipe',
            })
          : this.config.transport === 'sse'
          ? new SSEClientTransport(url!, {
              requestInit,
              fetch: trackedFetch,
              eventSourceInit: {
                fetch: (input, init) => {
                  const headers = new Headers(this.config.headers);
                  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
                  return trackedFetch(input, { ...init, headers });
                },
              },
            })
          : new StreamableHTTPClientTransport(url!, { requestInit, fetch: trackedFetch });
      let stdioStderr = false;
      if (local && transport instanceof StdioClientTransport) {
        transport.stderr?.on('data', () => { stdioStderr = true; });
      }
      const retire = () => {
        if (this.client !== client) return;
        this.client = undefined;
        this.connecting = undefined;
        this.invalidateTools(new Error('MCP_APP_CONNECTION_CLOSED'));
      };
      client.onclose = retire;
      this.connecting = client.connect(transport, { timeout: local ? STDIO_MCP_STARTUP_TIMEOUT_MS : 30_000 }).then(() => {
        if (this.closed || this.client !== client) throw new Error('MCP_APP_CONNECTION_CLOSED');
        initializePending = false;
        for (const schema of [
          ToolListChangedNotificationSchema,
          ResourceListChangedNotificationSchema,
          PromptListChangedNotificationSchema,
          ResourceUpdatedNotificationSchema,
          LoggingMessageNotificationSchema,
          TaskStatusNotificationSchema,
        ]) {
          client.setNotificationHandler(schema, (message) => {
            if (schema === ToolListChangedNotificationSchema) {
              this.invalidateTools();
            }
            this.listeners.forEach((listener) => listener(message));
          });
        }
        client.fallbackNotificationHandler = async (message) => {
          this.listeners.forEach((listener) => listener(message));
        };
        return client;
      }).catch(async (error) => {
        retire();
        await client.close().catch(() => {});
        if (local) {
          const now = Date.now();
          const last = stdioStartLogAt.get(this.config.id) ?? 0;
          if (now - last >= STDIO_START_LOG_INTERVAL_MS) {
            stdioStartLogAt.set(this.config.id, now);
            log.warn('stdio mcp start failed', stdioStartDiagnostic(error, stdioStderr));
          }
          throw new Error('MCP_STDIO_START_FAILED');
        }
        if (
          !this.config.plugin &&
          error &&
          typeof error === 'object' &&
          !(error instanceof Error && error.message === 'MCP_APP_CONNECTION_CLOSED')
        ) {
          const diagnostic = diagnosticFromInitializeFailure(
            error,
            initializeHttpStatus,
            initializeHasAuthChallenge,
            initializeNetworkFailed,
            initializeAuthorizationFailed,
          );
          if (diagnostic) initializeDiagnostics.set(error, diagnostic);
          if (diagnostic?.httpStatus === 401 && diagnostic.hasAuthChallenge && bearerChallenge)
            bearerChallenges.add(error);
        }
        throw error;
      });
    }
    if (!signal) return this.connecting;
    const connecting = this.connecting;
    return new Promise<Client>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      connecting.then(
        (client) => {
          signal.removeEventListener('abort', abort);
          resolve(client);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  private async fetchTools(client: Client, signal: AbortSignal): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { signal });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('MCP_APP_INVALID_PAGINATION');
      if (cursor) seen.add(cursor);
      if (seen.size > 100 || tools.length > 10_000) throw new Error('MCP_APP_TOOL_LIST_TOO_LARGE');
    } while (cursor);
    return tools;
  }

  async tools(signal?: AbortSignal): Promise<Tool[]> {
    const client = await this.getClient(signal);
    this.config.plugin?.assertCurrent();
    signal?.throwIfAborted();
    if (this.closed || (this.client !== undefined && this.client !== client)) {
      throw new Error('MCP_APP_CONNECTION_CLOSED');
    }
    if (this.cachedTools && this.cachedTools.client === client) {
      return this.cachedTools.tools.slice();
    }
    let flight = this.toolsInFlight;
    if (!flight || flight.client !== client) {
      const version = this.toolsVersion;
      const controller = new AbortController();
      const waiters = new Set<symbol>();
      const promise = this.fetchTools(client, controller.signal)
        .then((tools) => {
          if (
            !this.closed &&
            (this.client === undefined || this.client === client) &&
            this.toolsVersion === version &&
            this.canCacheTools(client)
          ) {
            const frozenTools = tools.map((tool) => deepFreeze(tool));
            this.cachedTools = { client, tools: Object.freeze(frozenTools) };
          }
          return tools;
        })
        .finally(() => {
          if (this.toolsInFlight?.promise === promise) {
            this.toolsInFlight = undefined;
          }
        });
      flight = { client, promise, controller, waiters };
      this.toolsInFlight = flight;
    }
    const token = Symbol('tools-waiter');
    const activeFlight = flight;
    activeFlight.waiters.add(token);
    const leaveWaiter = (abortUpstreamIfLast: boolean) => {
      activeFlight.waiters.delete(token);
      if (abortUpstreamIfLast && activeFlight.waiters.size === 0 && !activeFlight.controller.signal.aborted) {
        if (this.toolsInFlight === activeFlight) {
          this.toolsInFlight = undefined;
        }
        activeFlight.controller.abort(signal?.reason);
      }
    };
    if (!signal) {
      try {
        const tools = await activeFlight.promise;
        this.config.plugin?.assertCurrent();
        return tools.slice();
      } finally {
        leaveWaiter(false);
      }
    }
    return new Promise<Tool[]>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        leaveWaiter(true);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      activeFlight.promise.then(
        (tools) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          leaveWaiter(false);
          try {
            this.config.plugin?.assertCurrent();
            resolve(tools.slice());
          } catch (error) {
            reject(error);
          }
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          leaveWaiter(false);
          reject(error);
        },
      );
      if (signal.aborted) onAbort();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    this.invalidateTools(new Error('MCP_APP_CONNECTION_CLOSED'));
    const onClosed = this.onClosed;
    this.onClosed = undefined;
    onClosed?.();
    await this.client?.close();
  }

  listen(listener: (message: AppServerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async resource(uri: string, signal?: AbortSignal) {
    const client = await this.getClient(signal);
    const result = await client.readResource({ uri }, { signal });
    if (result.contents.some((item) => item.uri === uri && item._meta?.ui !== undefined))
      return { result };
    let cursor: string | undefined;
    const seen = new Set<string>();
    try {
      do {
        const page = await client.listResources(cursor ? { cursor } : undefined, { signal });
        const resource = page.resources.find((item) => item.uri === uri);
        if (resource) return { result, meta: resource._meta?.ui };
        cursor = page.nextCursor;
        if (cursor && (seen.has(cursor) || seen.size >= 100))
          throw new Error('MCP_APP_INVALID_PAGINATION');
        if (cursor) seen.add(cursor);
      } while (cursor);
    } catch {
    }
    return { result };
  }
}

const pluginConnections = new WeakMap<object, Map<string, AppConnection>>();
export function sharedPluginConnection(config: AppServerConfig, owner: object): AppConnection {
  let entries = pluginConnections.get(owner);
  if (!entries) pluginConnections.set(owner, entries = new Map());
  const key = JSON.stringify([config.id, config.plugin?.revision, config.plugin?.packageSha256, config.plugin?.directory]);
  let connection = entries.get(key);
  if (!connection || connection.isClosed) {
    const ownerEntries = entries;
    const created = new AppConnection(config, undefined, () => {
      if (ownerEntries.get(key) === created) {
        ownerEntries.delete(key);
        if (ownerEntries.size === 0 && pluginConnections.get(owner) === ownerEntries) {
          pluginConnections.delete(owner);
        }
      }
    });
    ownerEntries.set(key, created);
    connection = created;
  }
  return connection;
}

export function sharedPluginConnectionCount(owner: object): number {
  return pluginConnections.get(owner)?.size ?? 0;
}
