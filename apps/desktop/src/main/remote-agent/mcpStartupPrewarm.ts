/**
 * 远程插件引擎启动期的 MCP 握手预备（控制端与被控端共用）。
 *
 * 引擎（agy）只给 MCP 预加载 5 秒，任何一个服务超时就整批丢弃（#13143）。每个服务的握手要好几次
 * 往返（server/discover、initialize、notifications/initialized、GET、tools/list），中继拥塞时一次往返
 * 就要 7–19 秒，在引擎那一侧怎么放宽都赶不上。
 *
 * 所以握手不再跨链路：被控端在启动引擎之前，经一次反向请求 `POST /cindy/mcp-prewarm` 请任务所在电脑
 * 在本机把各服务的握手做好（零延迟），带回结果；引擎启动期间同样的握手由被控端隧道在本机答复，
 * 之后的工具调用、目录刷新照常经隧道回到任务所在电脑。
 *
 * - 只预备 cindy_exec 和本机 MCP 桥的服务。桥的会话由任务所在电脑创建和回收，外部 HTTP MCP
 *   仍由引擎通过隧道协商、调用和关闭。
 * - Cindy 的 MCP 只按 clientInfo 名字区分 agy（工具目录精简），不读客户端声明的能力。预备时用与引擎
 *   相同的名字；引擎报的名字对不上时不代答，照常转发。
 * - 协议版本按服务的支持范围协商，与服务自己答复的结果一致。
 * - discover 只代答没成功的答复（「方法不存在」，或尚无会话时的 400，都与参数无关）；成功的照常转发。
 * - 旧版任务所在电脑不认识这条路径（404），被控端照旧逐条转发；旧版被控端不发这个请求。
 */

export const MCP_PREWARM_PATH = '/cindy/mcp-prewarm';

/** 被控端等预备结果的上限：只是一次往返，但要容得下拥塞的中继。 */
export const MCP_PREWARM_TIMEOUT_MS = 120_000;

const MAX_SERVERS = 64;
const SERVER_NAME = /^[a-z0-9_-]{1,64}$/i;
const MAX_DISCOVER_BODY = 4096;

export interface PrewarmedMcpServer {
  /** 预备 initialize 用的 clientInfo 名字；引擎报的名字相同才代答。 */
  clientName: string;
  /** 设置时改为：引擎报的名字不是它就代答（服务对其它名字一视同仁）。 */
  anyClientExcept?: string;
  sessionId?: string;
  protocolVersion: string;
  supportedVersions: string[];
  initialize: Record<string, unknown>;
  /** 首页 tools/list 的 result。 */
  tools?: Record<string, unknown>;
  /** discover 没成功时服务的原样答复：JSON-RPC 错误（代答时换成引擎的 id），或非 200 的 HTTP 答复。 */
  discover?: { rpcError?: { code: number; message: string }; status: number; contentType?: string; body?: string };
}

export type McpPrewarm = Record<string, PrewarmedMcpServer>;

interface HttpRequest { method: string; path: string; headers: Array<[string, string]>; body?: Buffer }
interface HttpResponse { status: number; headers: Array<[string, string]>; body?: Buffer }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** JSON 或 Streamable HTTP 的 SSE 正文里的第一条 JSON-RPC 消息。 */
function firstMessage(body: Buffer | undefined): Record<string, unknown> | null {
  if (!body?.length) return null;
  const text = body.toString('utf8');
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    /* SSE */
  }
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
    if (!data.length) continue;
    try {
      const parsed = JSON.parse(data.join('\n')) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function header(headers: Array<[string, string]>, name: string): string | undefined {
  return headers.find(([key]) => key.toLowerCase() === name)?.[1];
}

/**
 * 任务所在电脑：在本机依次为每个服务做 discover / initialize / notifications/initialized / tools/list。
 * `route` 是本任务的反向路由（与引擎经隧道的请求走同一条路，身份、目录精简都一样）。
 * 某个服务预备失败就不带它，引擎对它的握手照常转发。
 */
export async function prewarmStartupMcp(input: {
  servers: readonly string[];
  route(request: HttpRequest, signal: AbortSignal): Promise<HttpResponse>;
  clientName: string;
  anyClientExcept?: string;
  protocolVersion: string;
  supportedVersions(server: string): readonly string[];
  signal: AbortSignal;
}): Promise<McpPrewarm> {
  const post = (server: string, message: Record<string, unknown>, sessionId?: string, version?: string) => input.route({
    method: 'POST',
    path: `/mcp/${server}`,
    headers: [
      ['content-type', 'application/json'],
      ['accept', 'application/json, text/event-stream'],
      ...(sessionId ? [['mcp-session-id', sessionId] as [string, string]] : []),
      ...(version ? [['mcp-protocol-version', version] as [string, string]] : []),
    ],
    body: Buffer.from(JSON.stringify(message)),
  }, input.signal);
  const one = async (server: string): Promise<[string, PrewarmedMcpServer] | null> => {
    try {
      const probe = await post(server, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });
      const probeReply = probe.status === 200 ? firstMessage(probe.body) : null;
      const discover: PrewarmedMcpServer['discover'] = probe.status === 200
        ? (isRecord(probeReply?.error) && typeof probeReply.error.code === 'number'
          ? { status: 200, rpcError: { code: probeReply.error.code, message: String(probeReply.error.message ?? '') } }
          : undefined)
        : probe.status >= 400 && probe.status < 500 && (probe.body?.length ?? 0) <= MAX_DISCOVER_BODY
          ? { status: probe.status, ...(header(probe.headers, 'content-type') ? { contentType: header(probe.headers, 'content-type') } : {}),
              ...(probe.body?.length ? { body: probe.body.toString('utf8') } : {}) }
          : undefined;
      const init = await post(server, {
        jsonrpc: '2.0', id: 2, method: 'initialize',
        params: { protocolVersion: input.protocolVersion, capabilities: {}, clientInfo: { name: input.clientName, version: '1.0.0' } },
      });
      const initReply = init.status === 200 ? firstMessage(init.body) : null;
      if (!isRecord(initReply?.result) || typeof initReply.result.protocolVersion !== 'string') return null;
      const sessionId = header(init.headers, 'mcp-session-id');
      const protocolVersion = initReply.result.protocolVersion;
      const initialized = await post(server, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId, protocolVersion);
      if (initialized.status >= 300) return null;
      const list = await post(server, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, sessionId, protocolVersion);
      const listReply = list.status === 200 ? firstMessage(list.body) : null;
      // 分页的目录只代答首页会让引擎少看工具：不带目录，引擎自己去取。
      const tools = isRecord(listReply?.result) && Array.isArray(listReply.result.tools) && listReply.result.nextCursor === undefined
        ? listReply.result
        : undefined;
      return [server, {
        clientName: input.clientName,
        ...(input.anyClientExcept ? { anyClientExcept: input.anyClientExcept } : {}),
        ...(sessionId ? { sessionId } : {}),
        protocolVersion,
        supportedVersions: [...input.supportedVersions(server)],
        initialize: initReply.result,
        ...(tools ? { tools } : {}),
        ...(discover ? { discover } : {}),
      }];
    } catch {
      return null;
    }
  };
  const results = await Promise.all(input.servers.slice(0, MAX_SERVERS).map(one));
  return Object.fromEntries(results.filter((entry): entry is [string, PrewarmedMcpServer] => entry !== null));
}

/** 预备结果里已经就绪的握手（任务所在电脑用来登记启动期门禁）。 */
export function prewarmedHandshakes(prewarm: McpPrewarm): Array<{ server: string; toolsListed: boolean }> {
  return Object.entries(prewarm).map(([server, entry]) => ({ server, toolsListed: entry.tools !== undefined }));
}

function stringList(value: unknown, max: number): string[] | null {
  return Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && item.length <= 64)
    ? value as string[]
    : null;
}

/** 被控端：校验任务所在电脑回来的预备结果；不合法的服务丢掉（照常转发）。 */
export function decodeMcpPrewarm(body: Buffer | undefined): McpPrewarm {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body?.toString('utf8') ?? '');
  } catch {
    return {};
  }
  const servers = isRecord(parsed) && isRecord(parsed.servers) ? parsed.servers : {};
  const out: McpPrewarm = {};
  for (const [name, value] of Object.entries(servers).slice(0, MAX_SERVERS)) {
    if (!SERVER_NAME.test(name) || !isRecord(value)) continue;
    const supportedVersions = stringList(value.supportedVersions, 16);
    if (typeof value.clientName !== 'string' || !value.clientName || value.clientName.length > 128
      || typeof value.protocolVersion !== 'string' || !supportedVersions || !isRecord(value.initialize)) continue;
    if (value.sessionId !== undefined && (typeof value.sessionId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(value.sessionId))) continue;
    out[name] = {
      clientName: value.clientName,
      ...(typeof value.anyClientExcept === 'string' && value.anyClientExcept ? { anyClientExcept: value.anyClientExcept } : {}),
      ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
      protocolVersion: value.protocolVersion,
      supportedVersions,
      initialize: value.initialize,
      ...(isRecord(value.tools) && Array.isArray(value.tools.tools) ? { tools: value.tools } : {}),
      ...decodeDiscover(value.discover),
    };
  }
  return out;
}

function decodeDiscover(value: unknown): { discover?: PrewarmedMcpServer['discover'] } {
  if (!isRecord(value) || typeof value.status !== 'number') return {};
  if (value.status === 200) {
    const error = value.rpcError;
    return isRecord(error) && typeof error.code === 'number' && Number.isInteger(error.code)
      ? { discover: { status: 200, rpcError: { code: error.code, message: String(error.message ?? '').slice(0, 1024) } } }
      : {};
  }
  if (value.status < 400 || value.status >= 500) return {};
  const body = typeof value.body === 'string' && value.body.length <= MAX_DISCOVER_BODY ? value.body : undefined;
  const contentType = typeof value.contentType === 'string' && value.contentType.length <= 128 ? value.contentType : undefined;
  return { discover: { status: value.status, ...(contentType ? { contentType } : {}), ...(body ? { body } : {}) } };
}

function reply(request: HttpRequest, message: Record<string, unknown>, sessionId?: string): HttpResponse {
  const accept = header(request.headers, 'accept') ?? '';
  const sse = accept.includes('text/event-stream') && !accept.includes('application/json');
  const headers: Array<[string, string]> = [['content-type', sse ? 'text/event-stream' : 'application/json']];
  if (sessionId) headers.push(['mcp-session-id', sessionId]);
  const text = JSON.stringify(message);
  return { status: 200, headers, body: Buffer.from(sse ? `event: message\ndata: ${text}\n\n` : text) };
}

/**
 * 被控端：在引擎启动期间按预备结果在本机答复握手；对不上的返回 null（照常转发）。
 * `DELETE` 预备会话在任何时候都在本机应答：会话随运行结束由任务所在电脑回收，引擎侧的预热
 * 逻辑提前关掉它会连带关掉引擎正在用的同一个会话。
 */
export function createMcpPrewarmReplay(prewarm: McpPrewarm) {
  return (request: HttpRequest, startup: boolean): HttpResponse | null => {
    const match = /^\/mcp\/([^/?#]+)$/.exec(request.path.split('?')[0]);
    const entry = match ? prewarm[match[1]] : undefined;
    if (!entry) return null;
    const session = header(request.headers, 'mcp-session-id');
    const sameSession = entry.sessionId ? session === entry.sessionId : session === undefined;
    const method = request.method.toUpperCase();
    if (method === 'DELETE') return entry.sessionId && session === entry.sessionId ? { status: 200, headers: [] } : null;
    if (!startup) return null;
    if (method === 'GET') return sameSession ? { status: 405, headers: [['allow', 'POST, DELETE']] } : null;
    if (method !== 'POST' || !request.body || request.body.length > 64 * 1024) return null;
    let message: unknown;
    try {
      message = JSON.parse(request.body.toString('utf8'));
    } catch {
      return null;
    }
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return null;
    const id = message.id;
    if (message.method === 'notifications/initialized' && id === undefined) {
      return sameSession ? { status: 202, headers: [] } : null;
    }
    if (typeof id !== 'string' && typeof id !== 'number') return null;
    const params = isRecord(message.params) ? message.params : {};
    if (message.method === 'server/discover') {
      // 预备时还没有会话；引擎带着会话来问时转发。
      if (!entry.discover || session !== undefined) return null;
      if (entry.discover.rpcError) return reply(request, { jsonrpc: '2.0', id, error: entry.discover.rpcError });
      return {
        status: entry.discover.status,
        headers: entry.discover.contentType ? [['content-type', entry.discover.contentType]] : [],
        ...(entry.discover.body ? { body: Buffer.from(entry.discover.body) } : {}),
      };
    }
    if (message.method === 'initialize') {
      if (session !== undefined) return null;
      const name = isRecord(params.clientInfo) ? params.clientInfo.name : undefined;
      if (typeof name !== 'string') return null;
      const clientMatches = entry.anyClientExcept ? name !== entry.anyClientExcept : name === entry.clientName;
      if (!clientMatches) return null;
      const requested = params.protocolVersion;
      const protocolVersion = typeof requested === 'string' && entry.supportedVersions.includes(requested)
        ? requested
        : entry.protocolVersion;
      return reply(request, { jsonrpc: '2.0', id, result: { ...entry.initialize, protocolVersion } }, entry.sessionId);
    }
    if (message.method === 'tools/list') {
      if (!sameSession || !entry.tools || params.cursor !== undefined) return null;
      return reply(request, { jsonrpc: '2.0', id, result: entry.tools });
    }
    return null;
  };
}
