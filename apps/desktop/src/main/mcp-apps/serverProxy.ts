import { withAppToolCancellation } from './toolCancellation.js';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  Transport,
  TransportSendOptions,
} from '@modelcontextprotocol/sdk/shared/transport.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  CallToolResultSchema,
  CreateTaskResultSchema,
  ResultSchema,
  SetLevelRequestSchema,
  ErrorCode,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type CallToolRequest,
  type CallToolResult,
  type ClientRequest,
  type ClientNotification,
  type Progress,
  type Request,
  type RequestId,
  type ServerCapabilities,
  type ServerNotification,
  type ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpProviderContext } from '@cindy/maker-core';
import type { McpAppRecord } from '../../shared/mcpApps.js';
import {
  AppConnection,
  hasBearerChallenge,
  mcpAppInitializeDiagnostic,
  type AppServerConfig,
  type McpAppInitializeDiagnostic,
} from './connection.js';
import { appServerRevision } from './host.js';
import { toolVisibleTo, uiToolUri } from './protocol.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp-apps');
const MCP_APP_PROXY_REQUEST_TIMEOUT_MS = 10 * 60_000;

function initializeFailureData(error: unknown): McpAppInitializeDiagnostic | undefined {
  if (error instanceof Error && error.message.startsWith('MCP_APP_')) return undefined;
  const diagnostic = mcpAppInitializeDiagnostic(error);
  if (!diagnostic) return undefined;
  return {
    ...(diagnostic.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
    category: diagnostic.category,
    hasAuthChallenge: diagnostic.hasAuthChallenge,
  };
}

function initializeFailureMessage(data: McpAppInitializeDiagnostic | undefined): string {
  if (!data) return 'MCP_APP_INITIALIZE_FAILED';
  return data.httpStatus !== undefined
    ? `MCP_APP_INITIALIZE_FAILED: HTTP ${data.httpStatus} ${data.category}`
    : `MCP_APP_INITIALIZE_FAILED: ${data.category}`;
}

function modelToolResult<T extends { _meta?: unknown }>(result: T) {
  const modelResult = { ...result };
  delete modelResult._meta;
  return modelResult;
}

class AppProxyServer extends McpServer {
  constructor(
    name: string,
    private readonly readInitialize: () => Promise<{
      instructions?: string;
      capabilities: ServerCapabilities;
    }>,
  ) {
    super({ name, version: '1.0.0' });
    this.server.registerCapabilities({
      tools: { listChanged: true },
      resources: { listChanged: true, subscribe: true },
      prompts: { listChanged: true },
      completions: {},
      logging: {},
      tasks: { requests: { tools: { call: {} } } },
    });
  }

  override connect(transport: Transport): Promise<void> {
    const initializing = new Set<RequestId>();
    const wrapped: Transport = {
      get sessionId() {
        return transport.sessionId;
      },
      setProtocolVersion: (version) => transport.setProtocolVersion?.(version),
      start: async () => {
        const onmessage = transport.onmessage;
        const onerror = transport.onerror;
        const onclose = transport.onclose;
        transport.onmessage = (message, extra) => {
          if (isJSONRPCRequest(message) && message.method === 'initialize')
            initializing.add(message.id);
          onmessage?.(message, extra);
          wrapped.onmessage?.(message, extra);
        };
        transport.onerror = (error) => {
          onerror?.(error);
          wrapped.onerror?.(error);
        };
        transport.onclose = () => {
          initializing.clear();
          onclose?.();
          wrapped.onclose?.();
        };
        await transport.start();
      },
      send: async (message, options?: TransportSendOptions) => {
        if (isJSONRPCResultResponse(message) && initializing.delete(message.id)) {
          try {
            const upstream = await this.readInitialize();
            message = { ...message, result: { ...message.result, ...upstream } };
          } catch (error) {
            const data = initializeFailureData(error);
            message = {
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: ErrorCode.InternalError,
                message: initializeFailureMessage(data),
                ...(data ? { data } : {}),
              },
            };
          }
        } else if (isJSONRPCErrorResponse(message) && message.id !== undefined) {
          initializing.delete(message.id);
        }
        await transport.send(message, options);
      },
      close: () => transport.close(),
    };
    return super.connect(wrapped);
  }
}

export interface AppServerProxyOptions {
  retainCapturedConfig?: boolean;
}

function urlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.username}:${parsed.password}?${parsed.search}`;
  } catch {
    return url;
  }
}

function canKeepCapturedConfig(captured: AppServerConfig, current: AppServerConfig): boolean {
  if ((captured.generation ?? 0) !== (current.generation ?? 0)) return false;
  if (urlCredentials(captured.url) !== urlCredentials(current.url)) return false;
  const live = current.headers ?? {};
  return Object.entries(captured.headers ?? {}).every(([name, value]) => live[name] === value);
}

export function createAppServerProxyFactory(ports: Pick<ReturnType<typeof import('./runtimeCore.js').createMcpAppsRuntime>, 'getMcpAppsHost' | 'readAppServer' | 'appServerRegistration'> & {
  reportInitialize?(owner: object, registration: object | undefined, id: string, revision: string, issue?: import('../../shared/customMcp.js').CustomMcpInitializeIssue): void;
}) {
const { getMcpAppsHost, readAppServer, appServerRegistration } = ports;
function createAppServerProxy(
  readConfig: () => AppServerConfig,
  context: McpProviderContext,
  options: AppServerProxyOptions = {},
): McpServer {
  const config = readConfig();
  const registration = appServerRegistration(config.id);
  const liveRevision = appServerRevision(config);
  const host = getMcpAppsHost();
  const owner = host.captureOwner();
  const connection = new AppConnection(config, {
    capabilities: () => server.server.getClientCapabilities() ?? {},
    request: async (request, extra) => {
      assertCurrent();
      const token = request.params?._meta?.progressToken;
      const result = await server.server.request(request as ServerRequest, ResultSchema, {
        signal: extra.signal,
        onprogress: token === undefined ? undefined : (progress) => {
          try { assertCurrent(); } catch { return; }
          void extra.sendNotification({
            method: 'notifications/progress',
            params: { ...progress, progressToken: token },
          }).catch(() => {});
        },
      });
      assertCurrent();
      return result;
    },
  });
  const assertCurrent = () => {
    host.assertOwner(owner);
    const current = readAppServer(config.id);
    if (!current) throw new Error('MCP_APP_SERVER_CHANGED');
    if (options.retainCapturedConfig) {
      if (!canKeepCapturedConfig(config, current)) throw new Error('MCP_APP_SERVER_CHANGED');
      return current;
    }
    if (appServerRevision(current) !== liveRevision)
      throw new Error('MCP_APP_SERVER_CHANGED');
    return current;
  };
  const registerOnUse = () => {
    assertCurrent();
    return host.registerConnection(connection, owner);
  };
  const currentClient = async (signal?: AbortSignal) => {
    registerOnUse();
    const client = await connection.getClient(signal);
    assertCurrent();
    signal?.throwIfAborted();
    return client;
  };
  const requestOptions = (
    request: Request,
    extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
    keepAliveOnProgress = false,
  ) => {
    const token = request.params?._meta?.progressToken;
    return {
      signal: extra.signal,
      timeout: MCP_APP_PROXY_REQUEST_TIMEOUT_MS,
      resetTimeoutOnProgress: true,
      onprogress:
        token === undefined
          ? keepAliveOnProgress
            ? () => {}
            : undefined
          : (progress: Progress) => {
              try {
                assertCurrent();
              } catch {
                return;
              }
              void server.server
                .notification(
                  {
                    method: 'notifications/progress',
                    params: { ...progress, progressToken: token },
                  },
                  { relatedRequestId: extra.requestId },
                )
                .catch(() => {});
            },
    };
  };
  const server: AppProxyServer = new AppProxyServer(config.id, async () => {
    const client = await currentClient().catch((error: unknown) => {
      const data = initializeFailureData(error);
      if (!config.plugin && data) {
        assertCurrent();
        const category = data.category === 'unauthorized' ? (hasBearerChallenge(error) ? 'oauth' : 'unauthorized')
          : data.category === 'http_server_error' ? 'server'
          : data.category === 'network_error' ? 'network' : undefined;
        ports.reportInitialize?.(owner, registration, config.id, liveRevision, category && {
          category, ...(data.httpStatus !== undefined ? { httpStatus: data.httpStatus } : {}),
        });
      }
      throw error;
    });
    if (!config.plugin) ports.reportInitialize?.(owner, registration, config.id, liveRevision);
    return {
      capabilities: client.getServerCapabilities() ?? {},
      instructions: client.getInstructions(),
    };
  });
  const forwardRequest = async (
    request: Request,
    extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  ) => {
    const client = await currentClient(extra.signal);
    const result = await client.request(
      request as ClientRequest,
      ResultSchema,
      requestOptions(request, extra, request.method === 'tasks/result'),
    );
    assertCurrent();
    if (request.method === 'tasks/result') return modelToolResult(result);
    return result;
  };
  server.server.fallbackRequestHandler = forwardRequest;
  server.server.fallbackNotificationHandler = async (message) => {
    const client = await currentClient();
    await client.notification(message as ClientNotification);
    assertCurrent();
  };
  server.server.setRequestHandler(SetLevelRequestSchema, forwardRequest);
  server.server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    registerOnUse();
    const tools = await connection.tools(extra.signal);
    assertCurrent();
    return { tools: tools.filter((tool) => toolVisibleTo(tool, 'model')) };
  });
  const callModelTool = async (request: CallToolRequest, extra: RequestHandlerExtra<ServerRequest, ServerNotification>, discoverySignal: AbortSignal) => {
    const connectionId = registerOnUse();
    const tool = (await connection.tools(discoverySignal)).find(
      (candidate) => candidate.name === request.params.name,
    );
    extra.signal.throwIfAborted();
    const currentConfig = assertCurrent();
    if (!tool || !toolVisibleTo(tool, 'model')) throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
    if (request.params.task) {
      const client = await currentClient(extra.signal);
      const result = await client.request(
        { method: 'tools/call', params: request.params },
        CreateTaskResultSchema,
        requestOptions(request, extra),
      );
      assertCurrent();
      return result;
    }
    const active = context.getSessionContext?.() ?? context;
    const uri = uiToolUri(tool);
    const sessionId = active.sessionId;
    const clientId = `mcp-app:${randomUUID()}`;
    let record: McpAppRecord | undefined;
    if (uri && sessionId) {
      const cardTool = { ...tool, _meta: { ...tool._meta } };
      delete cardTool._meta['cindy/plugin'];
      delete cardTool._meta['cindy/custom-mcp'];
      if (typeof currentConfig.name === 'string' && currentConfig.name.trim())
        cardTool._meta['cindy/custom-mcp'] = { name: currentConfig.name };
      try {
        record = {
          version: 1,
          serverId: config.id,
          serverRevision: host.serverRevision(config),
          resourceUri: uri,
          tool: cardTool,
          arguments: request.params.arguments ?? {},
          connectionId,
        } as McpAppRecord;
        await host.updateResult(sessionId, clientId, record, owner);
      } catch {
        log.warn('Interactive view card could not be stored');
        record = undefined;
      }
    }
    let result: CallToolResult;
    try {
      assertCurrent();
      const client = await currentClient(extra.signal);
      result = (await client.callTool(
        request.params,
        CallToolResultSchema,
        requestOptions(request, extra, true),
      )) as CallToolResult;
      assertCurrent();
    } catch (error) {
      if (record && sessionId) {
        try {
          await host.updateResult(
            sessionId,
            clientId,
            extra.signal.aborted
              ? { ...record, cancelled: 'Tool execution cancelled' }
              : {
                  ...record,
                  result: {
                    isError: true,
                    content: [{ type: 'text', text: 'Interactive view tool execution failed' }],
                  },
                },
            owner,
          );
        } catch {
          log.warn('Interactive view failure card could not be stored');
        }
      }
      throw error;
    }
    if (record && sessionId) {
      try {
        await host.updateResult(sessionId, clientId, { ...record, result }, owner);
      } catch {
        log.warn('Interactive view result card could not be stored');
      }
    }
    assertCurrent();
    return modelToolResult(result);
  };
  server.server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    withAppToolCancellation(extra.signal, () => host.assertOwner(owner), signal =>
      callModelTool(request, { ...extra, signal }, extra.signal)));
  const unlisten = connection.listen((message) => {
    try {
      assertCurrent();
    } catch {
      return;
    }
    void server.server.notification(message).catch(() => {});
  });
  server.server.onclose = () => {
    unlisten();
    void host.releaseConnection(connection).catch(() => {});
  };
  return server;
}

return createAppServerProxy;
}
