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
import { AppConnection, type AppServerConfig } from './connection.js';
import { appServerRevision } from './host.js';
import { toolVisibleTo, uiToolUri } from './protocol.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp-apps');

/** Tool-result root metadata belongs to Views, including results retrieved from tasks. */
function modelToolResult<T extends { _meta?: unknown }>(result: T) {
  const modelResult = { ...result };
  delete modelResult._meta;
  return modelResult;
}

/** Preserve the SDK handshake while attaching authenticated upstream metadata. */
class AppProxyServer extends McpServer {
  constructor(
    name: string,
    private readonly readInitialize: () => Promise<{
      instructions?: string;
      capabilities: ServerCapabilities;
    }>,
  ) {
    super(
      { name, version: '1.0.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true, subscribe: true },
          prompts: { listChanged: true },
          completions: {},
          logging: {},
          tasks: { requests: { tools: { call: {} } } },
        },
      },
    );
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
            // The SDK's internal superset permits forwarding. Only the actual
            // upstream capabilities are advertised to the model client.
            const upstream = await this.readInitialize();
            message = { ...message, result: { ...message.result, ...upstream } };
          } catch {
            // A failed response send is only reported out of band by the SDK.
            // Return an initialize error instead of leaving the client waiting.
            message = {
              jsonrpc: '2.0',
              id: message.id,
              error: { code: ErrorCode.InternalError, message: 'MCP_APP_INITIALIZE_FAILED' },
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

/**
 * 自定义 MCP 的端点快照策略。
 *
 * 自定义 MCP 是用户自己写的配置：改端点只应让新会话与 Apps View 用新地址。
 * 已开着的会话仍按它创建时拿到的配置调用工具——registry 里 refreshCustomMcpProviders
 * 的注释写着「existing Agent calls retain their snapshot」，而 Host 的 revision 巡检
 * 已经负责回收旧 View。默认(false)保持插件 Apps 的立即吊销语义。
 */
export interface AppServerProxyOptions {
  retainCapturedConfig?: boolean;
}

/**
 * Whether an already-running custom MCP session may keep its captured config.
 *
 * Only an endpoint edit qualifies. Deleting the server and creating another one with the same id
 * bumps the registration generation (the runtime reuses ids by name), and removing a saved
 * credential drops that header from the live config — both must revoke the old session instead of
 * letting it keep calling the removed endpoint with credentials the user just deleted.
 */
/**
 * 自定义 MCP 可能把凭证直接放在 URL 里（userinfo 或 query，例如 `...?api_key=old`）。
 * 路径/主机就是这条选项要放过的「改端点」；query 里的 key 被删除或轮换是**凭证**变化，
 * 必须像 header 里的 token 一样吊销旧会话，否则旧 facade 会继续发用户刚移除的 key。
 */
function urlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.username}:${parsed.password}?${parsed.search}`;
  } catch {
    // 不是合法 URL 时整串参与比较：宁可多吊销，也不把可能带凭证的字符串当成没事。
    return url;
  }
}

function canKeepCapturedConfig(captured: AppServerConfig, current: AppServerConfig): boolean {
  if ((captured.generation ?? 0) !== (current.generation ?? 0)) return false;
  if (urlCredentials(captured.url) !== urlCredentials(current.url)) return false;
  const live = current.headers ?? {};
  return Object.entries(captured.headers ?? {}).every(([name, value]) => live[name] === value);
}

/** Generic MCP facade: the harness keeps its own tool approval, while Main negotiates Apps. */
export function createAppServerProxyFactory(ports: Pick<ReturnType<typeof import('./runtimeCore.js').createMcpAppsRuntime>, 'getMcpAppsHost' | 'readAppServer'>) {
const { getMcpAppsHost, readAppServer } = ports;
function createAppServerProxy(
  readConfig: () => AppServerConfig,
  context: McpProviderContext,
  options: AppServerProxyOptions = {},
): McpServer {
  const config = readConfig();
  // Main-only live checks use a process-private key, independent of the vault.
  // Never persist this fingerprint or expose it as an App-card revision.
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
    // 用户改端点后，已开着的会话继续调用它创建时的地址（插件 Apps 仍按 revision 吊销）。
    // 返回 live 配置只是为了取到最新的展示名等元数据；传输仍走创建时捕获的 AppConnection。
    if (options.retainCapturedConfig) {
      if (!canKeepCapturedConfig(config, current)) throw new Error('MCP_APP_SERVER_CHANGED');
      return current;
    }
    if (appServerRevision(current) !== liveRevision)
      throw new Error('MCP_APP_SERVER_CHANGED');
    return current;
  };
  // Bridge factories are created eagerly, but unused proxies must not retain a Host slot.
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
  ) => {
    const token = request.params?._meta?.progressToken;
    return {
      signal: extra.signal,
      onprogress:
        token === undefined
          ? undefined
          : (progress: Progress) => {
              try {
                assertCurrent();
              } catch {
                return;
              }
              // Upstream owns any task queue; this facade only relays the notification.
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
    const client = await currentClient();
    return {
      capabilities: client.getServerCapabilities() ?? {},
      instructions: client.getInstructions(),
    };
  });
  // Ordinary MCP methods (completion, subscriptions, logging, tasks and
  // extensions) retain their upstream behavior. tools/call stays below the
  // explicit visibility and App-card handling boundary.
  const forwardRequest = async (
    request: Request,
    extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  ) => {
    const client = await currentClient(extra.signal);
    const result = await client.request(
      request as ClientRequest,
      ResultSchema,
      requestOptions(request, extra),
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
  // Override the SDK's local log-level handler; the upstream owns its logging state.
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
      // Reuse the existing configuration check; no extra lookup for a card title.
      if (typeof currentConfig.name === 'string' && currentConfig.name.trim())
        cardTool._meta['cindy/custom-mcp'] = { name: currentConfig.name };
      // Vault and UI persistence failure must not change a tool's actual outcome.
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
        log.warn('MCP App card could not be stored');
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
        requestOptions(request, extra),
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
                    content: [{ type: 'text', text: 'MCP App tool execution failed' }],
                  },
                },
            owner,
          );
        } catch {
          log.warn('MCP App failure card could not be stored');
        }
      }
      throw error;
    }
    if (record && sessionId) {
      try {
        await host.updateResult(sessionId, clientId, { ...record, result }, owner);
      } catch {
        log.warn('MCP App result card could not be stored');
      }
    }
    // Card persistence may yield while the owner or server configuration changes.
    assertCurrent();
    return modelToolResult(result);
  };
  server.server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    withAppToolCancellation(extra.signal, assertCurrent, signal =>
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
