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
import {
  ErrorCode,
  McpError,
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
import { MCP_APPS_EXTENSION } from './protocol.js';

const SAFE_READ_ONLY_MCP_METHODS: ReadonlySet<string> = new Set([
  'ping',
  'tools/list',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'prompts/list',
  'prompts/get',
  'completion/complete',
]);

export function isSafeReadOnlyMcpMethod(method: string): boolean {
  return SAFE_READ_ONLY_MCP_METHODS.has(method);
}

function isStreamableHttpNotFoundError(error: unknown): boolean {
  return error instanceof StreamableHTTPError && error.code === 404;
}

function isConnectionClosedOrAbortError(error: unknown): boolean {
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return true;
  return error instanceof Error && error.name === 'AbortError';
}

interface ClientSession {
  readonly client: Client;
  readonly transport: Transport;
  readonly streamableHttp: boolean;
  hadSessionId: boolean;
  recovery?: Promise<Client>;
  retireTimer?: ReturnType<typeof setTimeout>;
}

export interface ExecuteSessionOptions {
  signal?: AbortSignal;
  retryOnExpiredSession?: boolean;
  assertCurrent?: () => unknown;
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
  transport: 'http' | 'sse' | 'in-process';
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
  private activeSession?: ClientSession;
  private readonly sessions = new WeakMap<Client, ClientSession>();
  private connecting?: Promise<Client>;
  private closed = false;
  private pendingToolsRefreshNotification = false;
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

  private isExpiredSessionError(session: ClientSession | undefined, error: unknown): boolean {
    return Boolean(session?.streamableHttp && session.hadSessionId && isStreamableHttpNotFoundError(error));
  }

  private detachSession(session: ClientSession, options?: { abortInFlightTools?: Error }): void {
    if (session.retireTimer !== undefined) {
      clearTimeout(session.retireTimer);
      session.retireTimer = undefined;
    }
    session.client.onclose = undefined;
    session.client.onerror = undefined;
    if (this.client === session.client) {
      this.client = undefined;
      this.activeSession = undefined;
      this.connecting = undefined;
      this.invalidateTools(options?.abortInFlightTools);
    }
  }

  private emitToolsListChanged(): void {
    const notification: AppServerNotification = { method: 'notifications/tools/list_changed' };
    this.listeners.forEach((listener) => listener(notification));
  }

  private retireIfCurrent(failedClient: Client): void {
    const session = this.sessions.get(failedClient);
    if (!session || this.activeSession !== session) return;
    this.pendingToolsRefreshNotification = true;
    this.detachSession(session);
    this.emitToolsListChanged();
    void failedClient.close().catch(() => {});
  }

  private waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  private startConnect(): Promise<Client> {
    const client = this.createClient();
    const requestInit = { headers: this.config.headers };
    const url = this.config.plugin ? undefined : new URL(this.config.url);
    const streamableHttp = !this.config.plugin && this.config.transport !== 'sse';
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
            bearerChallenge = false;
          }
          initializeNetworkFailed = false;
        }
        return response;
      } catch (error) {
        if (initializePending) {
          initializeHttpStatus = undefined;
          initializeHasAuthChallenge = false;
          bearerChallenge = false;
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
      this.config.plugin ? this.config.plugin.createTransport() : this.config.transport === 'sse'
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
    const session: ClientSession = {
      client,
      transport,
      streamableHttp,
      hadSessionId: false,
    };
    this.sessions.set(client, session);
    this.client = client;
    this.activeSession = session;
    const retire = () => {
      if (this.client !== client) return;
      this.detachSession(session, { abortInFlightTools: new Error('MCP_APP_CONNECTION_CLOSED') });
    };
    client.onclose = retire;
    client.onerror = (error) => {
      if (!this.isExpiredSessionError(session, error)) return;
      if (session.recovery || session.retireTimer !== undefined || this.activeSession !== session) return;
      const timer = setTimeout(() => {
        session.retireTimer = undefined;
        if (this.closed || this.activeSession !== session || session.recovery) return;
        this.pendingToolsRefreshNotification = true;
        this.detachSession(session, { abortInFlightTools: new Error('MCP_APP_CONNECTION_CLOSED') });
        this.emitToolsListChanged();
        void client.close().catch(() => {});
      }, 0);
      timer.unref?.();
      session.retireTimer = timer;
    };
    const connecting = client.connect(transport, { timeout: 30_000 }).then(() => {
      if (this.closed || this.client !== client) throw new Error('MCP_APP_CONNECTION_CLOSED');
      initializePending = false;
      session.hadSessionId = transport instanceof StreamableHTTPClientTransport && typeof transport.sessionId === 'string' && transport.sessionId.length > 0;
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
      if (this.pendingToolsRefreshNotification) {
        this.pendingToolsRefreshNotification = false;
        this.invalidateTools();
        this.emitToolsListChanged();
      }
      return client;
    }).catch(async (error) => {
      retire();
      await client.close().catch(() => {});
      if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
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
    this.connecting = connecting;
    return connecting;
  }

  private async recoverExpiredSession(
    failedClient: Client,
    signal?: AbortSignal,
    assertCurrent?: () => unknown,
  ): Promise<Client> {
    this.config.plugin?.assertCurrent();
    await assertCurrent?.();
    signal?.throwIfAborted();
    if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
    const session = this.sessions.get(failedClient);
    if (!session) return this.getClient(signal);
    if (session.recovery) {
      const recovered = await this.waitWithSignal(session.recovery, signal);
      if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
      if (this.client === recovered) return recovered;
      return this.getClient(signal);
    }
    if (this.activeSession !== session) {
      return this.getClient(signal);
    }
    this.pendingToolsRefreshNotification = true;
    this.detachSession(session);
    this.emitToolsListChanged();
    const recovery = this.startConnect();
    session.recovery = recovery;
    void recovery.catch(() => {});
    void failedClient.close().catch(() => {});
    return this.waitWithSignal(recovery, signal);
  }

  async getClient(signal?: AbortSignal): Promise<Client> {
    this.config.plugin?.assertCurrent();
    signal?.throwIfAborted();
    if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
    if (!this.connecting) {
      this.startConnect();
    }
    return this.waitWithSignal(this.connecting!, signal);
  }

  async execute<T>(
    operation: (client: Client) => Promise<T>,
    options: ExecuteSessionOptions = {},
  ): Promise<T> {
    const { signal, retryOnExpiredSession = false, assertCurrent } = options;
    let retried = false;
    for (;;) {
      const client = await this.getClient(signal);
      this.config.plugin?.assertCurrent();
      await assertCurrent?.();
      signal?.throwIfAborted();
      const session = this.sessions.get(client);
      try {
        return await operation(client);
      } catch (error) {
        const expired = this.isExpiredSessionError(session, error);
        const replacedByRecovery = Boolean(
          retryOnExpiredSession &&
          !retried &&
          session?.recovery &&
          !signal?.aborted &&
          !this.closed &&
          isConnectionClosedOrAbortError(error),
        );
        if (!expired && !replacedByRecovery) {
          throw error;
        }
        if (retryOnExpiredSession && !retried) {
          retried = true;
          await this.recoverExpiredSession(client, signal, assertCurrent);
          this.config.plugin?.assertCurrent();
          await assertCurrent?.();
          signal?.throwIfAborted();
          continue;
        }
        if (expired) {
          if (retried) {
            this.retireIfCurrent(client);
          } else {
            await this.recoverExpiredSession(client, signal, assertCurrent).catch(() => undefined);
          }
        }
        throw error;
      }
    }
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

  async tools(signal?: AbortSignal, assertCurrent?: () => unknown): Promise<Tool[]> {
    const client = await this.getClient(signal);
    this.config.plugin?.assertCurrent();
    await assertCurrent?.();
    signal?.throwIfAborted();
    if (this.closed || (this.client !== undefined && this.client !== client)) {
      throw new Error('MCP_APP_CONNECTION_CLOSED');
    }
    if (this.cachedTools && this.cachedTools.client === client) {
      return this.cachedTools.tools.slice();
    }
    let flight = this.toolsInFlight;
    if (!flight || flight.client !== client) {
      const controller = new AbortController();
      const waiters = new Set<symbol>();
      const load = async (): Promise<Tool[]> => {
        let activeClient = client;
        let retried = false;
        for (;;) {
          const version = this.toolsVersion;
          const session = this.sessions.get(activeClient);
          try {
            const tools = await this.fetchTools(activeClient, controller.signal);
            if (
              !this.closed &&
              (this.client === undefined || this.client === activeClient) &&
              this.toolsVersion === version &&
              this.canCacheTools(activeClient)
            ) {
              const frozenTools = tools.map((tool) => deepFreeze(tool));
              this.cachedTools = { client: activeClient, tools: Object.freeze(frozenTools) };
            }
            return tools;
          } catch (error) {
            const expired = this.isExpiredSessionError(session, error);
            const replacedByRecovery = Boolean(
              !retried &&
              session?.recovery &&
              !controller.signal.aborted &&
              !this.closed &&
              isConnectionClosedOrAbortError(error),
            );
            if ((expired || replacedByRecovery) && !retried) {
              retried = true;
              activeClient = await this.recoverExpiredSession(activeClient, controller.signal, assertCurrent);
              this.config.plugin?.assertCurrent();
              await assertCurrent?.();
              controller.signal.throwIfAborted();
              continue;
            }
            if (expired && retried) {
              this.retireIfCurrent(activeClient);
            }
            throw error;
          }
        }
      };
      const promise = load().finally(() => {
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
        await assertCurrent?.();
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
        async (tools) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          leaveWaiter(false);
          try {
            this.config.plugin?.assertCurrent();
            await assertCurrent?.();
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
    this.pendingToolsRefreshNotification = false;
    this.listeners.clear();
    const active = this.activeSession;
    const currentClient = this.client;
    if (active) {
      this.detachSession(active, { abortInFlightTools: new Error('MCP_APP_CONNECTION_CLOSED') });
    } else {
      this.invalidateTools(new Error('MCP_APP_CONNECTION_CLOSED'));
    }
    const onClosed = this.onClosed;
    this.onClosed = undefined;
    onClosed?.();
    await currentClient?.close();
  }

  listen(listener: (message: AppServerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async resource(uri: string, signal?: AbortSignal) {
    return this.execute(async (client) => {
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
    }, { signal, retryOnExpiredSession: true });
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
