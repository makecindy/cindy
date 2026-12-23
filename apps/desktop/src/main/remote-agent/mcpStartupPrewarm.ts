export const MCP_PREWARM_PATH = '/cindy/mcp-prewarm';

export const MCP_PREWARM_TIMEOUT_MS = 120_000;
export const CODEX_MCP_PREWARM_SERVER_TIMEOUT_MS = 2_000;
export const CODEX_MCP_PREWARM_TIMEOUT_MS = 10_000;
export const CODEX_MCP_INITIALIZE_WAIT_MS = 2_000;

const MAX_SERVERS = 64;
const SERVER_NAME = /^[a-z0-9_-]{1,64}$/i;
const MAX_DISCOVER_BODY = 4096;

export interface PrewarmedMcpServer {
  clientName: string;
  anyClientExcept?: string;
  sessionId?: string;
  protocolVersion: string;
  supportedVersions: string[];
  initialize: Record<string, unknown>;
  tools?: Record<string, unknown>;
  discover?: { rpcError?: { code: number; message: string }; status: number; contentType?: string; body?: string };
}

export type McpPrewarm = Record<string, PrewarmedMcpServer>;

interface HttpRequest { method: string; path: string; headers: Array<[string, string]>; body?: Buffer }
interface HttpResponse { status: number; headers: Array<[string, string]>; body?: Buffer }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function firstMessage(body: Buffer | undefined): Record<string, unknown> | null {
  if (!body?.length) return null;
  const text = body.toString('utf8');
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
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

export async function prewarmStartupMcp(input: {
  servers: readonly string[];
  route(request: HttpRequest, signal: AbortSignal): Promise<HttpResponse>;
  clientName: string;
  anyClientExcept?: string;
  protocolVersion: string;
  supportedVersions(server: string): readonly string[];
  probeDiscover?: boolean;
  perServerTimeoutMs?: number;
  signal: AbortSignal;
}): Promise<McpPrewarm> {
  const post = (server: string, message: Record<string, unknown>, signal: AbortSignal, sessionId?: string, version?: string) => input.route({
    method: 'POST',
    path: `/mcp/${server}`,
    headers: [
      ['content-type', 'application/json'],
      ['accept', 'application/json, text/event-stream'],
      ...(sessionId ? [['mcp-session-id', sessionId] as [string, string]] : []),
      ...(version ? [['mcp-protocol-version', version] as [string, string]] : []),
    ],
    body: Buffer.from(JSON.stringify(message)),
  }, signal);
  const one = async (server: string): Promise<[string, PrewarmedMcpServer] | null> => {
    const serverSignal = input.perServerTimeoutMs && input.perServerTimeoutMs > 0
      ? AbortSignal.any([input.signal, AbortSignal.timeout(input.perServerTimeoutMs)])
      : input.signal;
    try {
      let discover: PrewarmedMcpServer['discover'];
      if (input.probeDiscover !== false) {
        const probe = await post(server, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }, serverSignal);
        const probeReply = probe.status === 200 ? firstMessage(probe.body) : null;
        discover = probe.status === 200
          ? (isRecord(probeReply?.error) && typeof probeReply.error.code === 'number'
            ? { status: 200, rpcError: { code: probeReply.error.code, message: String(probeReply.error.message ?? '') } }
            : undefined)
          : probe.status >= 400 && probe.status < 500 && (probe.body?.length ?? 0) <= MAX_DISCOVER_BODY
            ? { status: probe.status, ...(header(probe.headers, 'content-type') ? { contentType: header(probe.headers, 'content-type') } : {}),
                ...(probe.body?.length ? { body: probe.body.toString('utf8') } : {}) }
            : undefined;
      }
      const init = await post(server, {
        jsonrpc: '2.0', id: 2, method: 'initialize',
        params: { protocolVersion: input.protocolVersion, capabilities: {}, clientInfo: { name: input.clientName, version: '1.0.0' } },
      }, serverSignal);
      const initReply = init.status === 200 ? firstMessage(init.body) : null;
      if (!isRecord(initReply?.result) || typeof initReply.result.protocolVersion !== 'string') return null;
      const sessionId = header(init.headers, 'mcp-session-id');
      const protocolVersion = initReply.result.protocolVersion;
      const initialized = await post(server, { jsonrpc: '2.0', method: 'notifications/initialized' }, serverSignal, sessionId, protocolVersion);
      if (initialized.status >= 300) return null;
      const list = await post(server, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, serverSignal, sessionId, protocolVersion);
      const listReply = list.status === 200 ? firstMessage(list.body) : null;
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

export function prewarmedHandshakes(prewarm: McpPrewarm): Array<{ server: string; toolsListed: boolean }> {
  return Object.entries(prewarm).map(([server, entry]) => ({ server, toolsListed: entry.tools !== undefined }));
}

function stringList(value: unknown, max: number): string[] | null {
  return Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && item.length <= 64)
    ? value as string[]
    : null;
}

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

export function mcpServerNameFromPath(requestPath: string): string | null {
  const match = /^\/mcp\/([^/?#]+)$/.exec(requestPath.split('?')[0]);
  return match?.[1] ?? null;
}

export function isMcpInitializeRequest(request: HttpRequest): boolean {
  if (request.method.toUpperCase() !== 'POST') return false;
  if (!mcpServerNameFromPath(request.path)) return false;
  if (header(request.headers, 'mcp-session-id') !== undefined) return false;
  if (!request.body || request.body.length > 64 * 1024) return false;
  let message: unknown;
  try {
    message = JSON.parse(request.body.toString('utf8'));
  } catch {
    return false;
  }
  return isRecord(message)
    && message.jsonrpc === '2.0'
    && message.method === 'initialize'
    && (typeof message.id === 'string' || typeof message.id === 'number');
}

export function createMcpPrewarmReplay(prewarm: McpPrewarm) {
  const activeServers = new Set<string>();
  return (request: HttpRequest, startup: boolean): HttpResponse | null => {
    const serverName = mcpServerNameFromPath(request.path);
    const entry = serverName ? prewarm[serverName] : undefined;
    if (!entry || !serverName) return null;
    const session = header(request.headers, 'mcp-session-id');
    const sameSession = entry.sessionId ? session === entry.sessionId : session === undefined;
    const method = request.method.toUpperCase();
    if (method === 'DELETE') return entry.sessionId && session === entry.sessionId ? { status: 200, headers: [] } : null;
    if (!startup || activeServers.has(serverName)) return null;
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
      if (!sameSession || !entry.tools || params.cursor !== undefined) {
        activeServers.add(serverName);
        return null;
      }
      return reply(request, { jsonrpc: '2.0', id, result: entry.tools });
    }
    activeServers.add(serverName);
    return null;
  };
}
