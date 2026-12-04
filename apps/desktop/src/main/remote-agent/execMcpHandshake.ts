/**
 * 远程插件引擎（ACP）启动期的 MCP 握手就绪判定（控制端与被控端共用）。
 *
 * 背景：
 * - 2026-12-02 `ec7cc30f`：远端 `agy` 在 `session/load` 期间经本机隧道连回控制端的 `/mcp/cindy_exec`，
 *   撞上 device-link 超时或熔断，MCP 初始化超时放弃，`agy` 仍静默返回成功，拉起 0 MCP 工具的会话。
 * - 2026-12-03 `bd7b181d`（#13143）：中继拥塞（每次往返 7–19 秒）时启动拖到 241 秒，会话里
 *   `cindy_exec`、`cindy`、`cindy_helper` 等一个都没有。`agy` 只给 MCP 预加载 5 秒，且任何一个服务
 *   超时就**整批**丢弃；只看 `cindy_exec` 的旧判定漏掉了「它握手成功、别的服务超时」与
 *   「启动期间一次都没连 `cindy_exec`」两种情况。
 *
 * 这里只观察隧道上 `POST /mcp/<服务>` 的真实 JSON-RPC 握手结果（`initialize` 与 `tools/list`；新版协议的
 * `server/discover` 成功也算连上，失败只是能力探测，客户端随后改用 `initialize`，不计失败）：
 * - `cindy_exec` 必须至少完成一次成功的 `initialize`：插件引擎只在虚拟工作区的普通任务上运行，
 *   文件与命令只能经它回到任务所在电脑，启动时没连上就是没有工具；
 * - 启动期间发起过握手的每个服务，都必须完成成功的 `initialize`；尝试过的 `tools/list`，以及握手
 *   失败之后，都要有成功的 `tools/list` 兜底。否则拒绝放行，由控制端有界重开一次后明确报错，
 *   不让任务静默跑在没有工具的环境里。
 */

export const REMOTE_EXEC_MCP_UNREADY_MARKER = '[REMOTE_EXEC_MCP_UNREADY]';
const startupErrorPrefix = `[REMOTE_AGENT_UNAVAILABLE] ${REMOTE_EXEC_MCP_UNREADY_MARKER}`;
const executorDetail = 'The file and command executor (cindy_exec) did not finish connecting. Check the connection between the two computers and retry.';
const otherMcpDetail = 'The file and command executor connected, but another MCP server did not finish connecting. Check MCP server availability and authentication on the task computer, then retry.';
const unknownDetail = 'The remote engine could not confirm which startup tool failed. Check the connection between the computers and the MCP settings on the task computer, then retry.';

export function startupMcpErrorMessage(unready: readonly string[]): string {
  return `${startupErrorPrefix} ${unready.includes(REQUIRED_STARTUP_SERVER) ? executorDetail : otherMcpDetail}`;
}

/** Older peers only send the marker. Never copy a peer's free-form details into diagnostics. */
export function describeStartupMcpError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  for (const detail of [executorDetail, otherMcpDetail]) {
    if (message.includes(`${startupErrorPrefix} ${detail}`)) return detail;
  }
  return unknownDetail;
}

export function normalizedStartupMcpError(error: unknown): Error {
  return new Error(`${startupErrorPrefix} ${describeStartupMcpError(error)}`);
}

/** 文件与命令工具所在的服务：插件引擎经远程供应商运行时必须连上。 */
const REQUIRED_STARTUP_SERVER = 'cindy_exec';
/** 握手请求都很小；更大的正文是工具调用，不解析。 */
const MAX_HANDSHAKE_BODY_BYTES = 64 * 1024;

export function isRemoteExecMcpUnreadyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(REMOTE_EXEC_MCP_UNREADY_MARKER);
}

export interface McpHandshakeRequestInfo {
  server: string;
  hasInitialize: boolean;
  hasToolsList: boolean;
  hasDiscover?: boolean;
}

export interface McpServerHandshake {
  attempted: number;
  failed: number;
  initialized: boolean;
  toolsListAttempted: boolean;
  toolsListed: boolean;
}

/** 启动期间各服务的握手观测，按服务名。 */
export type McpHandshakeSnapshot = Record<string, McpServerHandshake>;

function serverOf(requestPath: string): string | null {
  const match = /^\/mcp\/([^/?#]+)$/.exec(requestPath.split('?')[0]);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * 识别 `POST /mcp/<服务>` 上的 JSON-RPC 2.0 握手请求（`initialize` / `tools/list` / `server/discover`）。
 * 忽略 `GET`（405 探测或 SSE 流）、`DELETE` 与无 `id` 的通知（`notifications/initialized` 等）。
 */
export function parseMcpHandshakeRequest(
  method: string,
  requestPath: string,
  body: Buffer | undefined,
): McpHandshakeRequestInfo | null {
  if (method.toUpperCase() !== 'POST') return null;
  const server = serverOf(requestPath);
  if (!server || !body || body.length === 0 || body.length > MAX_HANDSHAKE_BODY_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  let hasInitialize = false;
  let hasToolsList = false;
  let hasDiscover = false;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as { jsonrpc?: unknown; id?: unknown; method?: unknown };
    if (msg.jsonrpc !== '2.0' || msg.id === undefined || typeof msg.method !== 'string') continue;
    if (msg.method === 'initialize') hasInitialize = true;
    else if (msg.method === 'tools/list') hasToolsList = true;
    else if (msg.method === 'server/discover') hasDiscover = true;
  }
  if (hasInitialize || hasToolsList) return { server, hasInitialize, hasToolsList, ...(hasDiscover ? { hasDiscover } : {}) };
  return hasDiscover ? { server, hasInitialize, hasToolsList, hasDiscover } : null;
}

function jsonRpcItemHasError(item: unknown): boolean {
  if (!item || typeof item !== 'object') return true;
  return 'error' in item && (item as { error?: unknown }).error != null;
}

/** 回包里的 JSON-RPC 消息：纯 JSON，或 Streamable HTTP 的 SSE 正文（每个事件的 `data:` 是一条消息）。 */
function responseMessages(text: string): unknown[] | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    /* 不是整段 JSON，按 SSE 读。 */
  }
  const messages: unknown[] = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
    if (!data.length) continue;
    try {
      messages.push(JSON.parse(data.join('\n')));
    } catch {
      return null;
    }
  }
  return messages.length ? messages : null;
}

/** 一次握手请求的结果：成功；对方正常答复了 JSON-RPC 错误；或没拿到可用回包（超时、取消、非 200、坏正文）。 */
export type McpHandshakeOutcome = 'ok' | 'rpc-error' | 'failed';

/**
 * HTTP 200 且 JSON-RPC 响应（JSON 或 SSE 正文）无 error 字段时为 `ok`。服务明确拒绝的 4xx（如尚无会话时
 * 对 discover 的 400）与 JSON-RPC 错误同属 `rpc-error`；超时与限流（408、429）和其它状态为 `failed`。
 */
export function mcpHandshakeOutcome(status: number, body: Buffer | undefined): McpHandshakeOutcome {
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return 'rpc-error';
  if (status !== 200) return 'failed';
  if (!body || body.length === 0) return 'ok';
  const messages = responseMessages(body.toString('utf8'));
  if (!messages || messages.length === 0) return 'failed';
  return messages.every((item) => !jsonRpcItemHasError(item)) ? 'ok' : 'rpc-error';
}

/**
 * 在放行时统一判定。控制端已生成的回包可能还在传输，供应端的取消仍能使它失效。
 * 只有后续成功的 tools/list 能恢复一次失败，未完成的握手也按失败处理。
 */
export function createMcpHandshakeTracker() {
  type Attempt = { info: McpHandshakeRequestInfo; signal?: AbortSignal; outcome?: McpHandshakeOutcome };
  let attempts: Attempt[] | undefined = [];
  return {
    begin(info: McpHandshakeRequestInfo, signal?: AbortSignal): ((outcome: McpHandshakeOutcome) => void) | undefined {
      if (!attempts) return undefined;
      const attempt: Attempt = { info, signal };
      attempts.push(attempt);
      return (outcome) => { attempt.outcome ??= outcome; };
    },
    finish(): McpHandshakeSnapshot {
      const servers = new Map<string, McpServerHandshake>();
      for (const { info, signal, outcome } of attempts ?? []) {
        const result = signal?.aborted ? 'failed' : outcome;
        const probeOnly = !info.hasInitialize && !info.hasToolsList;
        if (probeOnly && result === 'rpc-error') continue;
        const entry = servers.get(info.server) ?? {
          attempted: 0, failed: 0, initialized: false, toolsListAttempted: false, toolsListed: false,
        };
        servers.set(info.server, entry);
        entry.attempted += 1;
        if (info.hasToolsList) entry.toolsListAttempted = true;
        if (result === 'ok') {
          if (info.hasInitialize || info.hasDiscover) entry.initialized = true;
          if (info.hasToolsList) entry.toolsListed = true;
        } else {
          entry.failed += 1;
          entry.toolsListed = false;
        }
      }
      attempts = undefined;
      return Object.fromEntries(servers);
    },
  };
}

function serverIncomplete(entry: McpServerHandshake): boolean {
  if (!entry.initialized) return true;
  if (entry.toolsListAttempted && !entry.toolsListed) return true;
  return entry.failed > 0 && !entry.toolsListed;
}

/**
 * 启动期握手没有就绪的服务名（`cindy_exec` 排在前面）；全部就绪时返回空数组。
 * `cindy_exec` 未曾成功 `initialize`（含从未尝试）也算未就绪。
 */
export function unreadyStartupMcpServers(snapshot: McpHandshakeSnapshot): string[] {
  const unready = Object.entries(snapshot)
    .filter(([name, entry]) => name !== REQUIRED_STARTUP_SERVER && serverIncomplete(entry))
    .map(([name]) => name)
    .sort();
  const required = snapshot[REQUIRED_STARTUP_SERVER];
  return !required || serverIncomplete(required) ? [REQUIRED_STARTUP_SERVER, ...unready] : unready;
}
