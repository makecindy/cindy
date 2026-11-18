import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getSharedMcpJsonSchemaValidator } from 'cindy-tools/json-schema-validator';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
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
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

type AppServerNotification = Notification;
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { MCP_APPS_EXTENSION } from './protocol.js';
import { AppStdioTransport } from './stdioTransport.js';

interface AppServerBase {
  id: string;
  name?: string;
}
export type AppServerConfig = AppServerBase & ({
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
} | {
  transport: 'stdio';
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  plugin?: never;
});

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

export class AppConnection {
  private createClient(): Client {
    const capabilities = this.config.plugin ? {} : this.peer?.capabilities() ?? {};
    const client = new Client(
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
    if (this.config.transport === 'stdio') {
      const close = client.close.bind(client);
      let closing: Promise<void> | undefined;
      client.close = () => {
        if (!closing) { closing = close(); void closing.catch(() => {}); }
        return closing;
      };
    }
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
  private transport?: Transport;
  private closing?: Promise<void>;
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

  async getClient(signal?: AbortSignal): Promise<Client> {
    this.config.plugin?.assertCurrent();
    signal?.throwIfAborted();
    if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
    if (!this.connecting) {
      const client = this.createClient();
      this.client = client;
      const config = this.config;
      const transport = config.plugin ? config.plugin.createTransport()
        : config.transport === 'stdio' ? new AppStdioTransport(config)
        : config.transport === 'sse'
          ? new SSEClientTransport(new URL(config.url), {
              requestInit: { headers: config.headers },
              eventSourceInit: { fetch: (input, init) =>
                fetch(input, { ...init, headers: { ...config.headers, ...init?.headers } }) },
            })
          : new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
      this.transport = transport;
      const retire = () => {
        if (this.client !== client) return;
        this.client = undefined;
        this.connecting = undefined;
        this.invalidateTools(new Error('MCP_APP_CONNECTION_CLOSED'));
      };
      let cleaningFailedInitialization = false;
      client.onclose = () => { if (!cleaningFailedInitialization) retire(); };
      this.connecting = client.connect(transport, { timeout: 30_000 }).then(() => {
        if (this.closed || this.client !== client) throw new Error('MCP_APP_CONNECTION_CLOSED');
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
        if (config.transport === 'stdio') {
          cleaningFailedInitialization = true;
          try {
            await client.close();
            await transport.close();
          } catch {
            this.closed = true;
            throw new Error('MCP_STDIO_CLOSE_FAILED');
          } finally { retire(); }
        } else {
          retire();
          await client.close().catch(() => {});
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
    if (!this.closing) {
      const closing = this.config.transport === 'stdio'
        ? this.transport?.close() ?? Promise.resolve()
        : this.client?.close() ?? Promise.resolve();
      this.closing = closing;
      void closing.catch(() => {
        if (this.config.transport === 'stdio' && this.closing === closing) this.closing = undefined;
      });
    }
    return this.closing;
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
