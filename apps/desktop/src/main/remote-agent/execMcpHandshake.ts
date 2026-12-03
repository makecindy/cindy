/**
 * 远程插件引擎（ACP）启动期的 `cindy_exec` MCP 握手就绪判定（控制端与被控端共用）。
 *
 * 背景（2026-12-02 `ec7cc30f`）：远端 `agy` 在 `session/load` 期间通过本机隧道连回控制端的
 * `/mcp/cindy_exec`；若恰好撞上 device-link 超时或熔断，MCP 初始化超时放弃，但 `agy` 仍静默
 * 降级返回 `session/load` 成功，拉起一个 0 MCP 工具的半残会话且不会自动重建。
 *
 * 这里只观察 `/mcp/cindy_exec` 的真实 HTTP/JSON-RPC 握手结果（`initialize` 与 `tools/list`）：
 * - 启动期间从未尝试过 `/mcp/cindy_exec` 的引擎（例如懒加载引擎或进程内 fake 测试）不误杀；
 * - 一旦发起过握手请求，就必须完成至少一次成功的 `initialize`，且任何尝试过的 `tools/list`
 *   或握手失败之后必须有成功的 `tools/list` 兜底，否则拒绝放行并触发一次有界重开。
 */

export const REMOTE_EXEC_MCP_UNREADY_MARKER = '[REMOTE_EXEC_MCP_UNREADY]';
export const REMOTE_EXEC_MCP_UNREADY_MESSAGE =
  `[REMOTE_AGENT_UNAVAILABLE] ${REMOTE_EXEC_MCP_UNREADY_MARKER} The remote plugin engine could not connect to cindy_exec tools during startup.`;

export function isRemoteExecMcpUnreadyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(REMOTE_EXEC_MCP_UNREADY_MARKER);
}

export interface ExecMcpHandshakeRequestInfo {
  hasInitialize: boolean;
  hasToolsList: boolean;
}

export interface ExecMcpHandshakeSnapshot {
  attempted: number;
  failed: number;
  initialized: boolean;
  toolsListAttempted: boolean;
  toolsListed: boolean;
}

/**
 * 识别 `POST /mcp/cindy_exec` 上的 JSON-RPC 2.0 握手请求（`initialize` / `tools/list`）。
 * 忽略 `GET`（405 探测）、`DELETE` 与无 `id` 的通知（`notifications/initialized` 等）。
 */
export function parseExecMcpHandshakeRequest(
  method: string,
  requestPath: string,
  body: Buffer | undefined,
): ExecMcpHandshakeRequestInfo | null {
  if (method.toUpperCase() !== 'POST' || requestPath.split('?')[0] !== '/mcp/cindy_exec') return null;
  if (!body || body.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  let hasInitialize = false;
  let hasToolsList = false;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as { jsonrpc?: unknown; id?: unknown; method?: unknown };
    if (msg.jsonrpc !== '2.0' || msg.id === undefined || typeof msg.method !== 'string') continue;
    if (msg.method === 'initialize') hasInitialize = true;
    else if (msg.method === 'tools/list') hasToolsList = true;
  }
  return hasInitialize || hasToolsList ? { hasInitialize, hasToolsList } : null;
}

function jsonRpcItemHasError(item: unknown): boolean {
  if (!item || typeof item !== 'object') return true;
  return 'error' in item && (item as { error?: unknown }).error != null;
}

/** 仅当 HTTP 200 且 JSON-RPC 响应无 error 字段时视为握手请求成功。 */
export function isExecMcpHandshakeResponseOk(status: number, body: Buffer | undefined): boolean {
  if (status !== 200) return false;
  if (!body || body.length === 0) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return false;
  }
  if (Array.isArray(parsed)) return parsed.length > 0 && parsed.every((item) => !jsonRpcItemHasError(item));
  return !jsonRpcItemHasError(parsed);
}

/** 启动期间的 `cindy_exec` MCP 握手是否已明确未就绪。 */
export function isExecMcpHandshakeIncomplete(snapshot: ExecMcpHandshakeSnapshot): boolean {
  if (snapshot.attempted === 0) return false;
  if (!snapshot.initialized) return true;
  if (snapshot.toolsListAttempted && !snapshot.toolsListed) return true;
  return snapshot.failed > 0 && !snapshot.toolsListed;
}
