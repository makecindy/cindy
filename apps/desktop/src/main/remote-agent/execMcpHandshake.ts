export const REMOTE_EXEC_MCP_UNREADY_MARKER = '[REMOTE_EXEC_MCP_UNREADY]';
const startupErrorPrefix = `[REMOTE_AGENT_UNAVAILABLE] ${REMOTE_EXEC_MCP_UNREADY_MARKER}`;
const executorDetail = 'The file and command executor (cindy_exec) did not finish connecting. Check the connection between the two computers and retry.';
const otherMcpDetail = 'The file and command executor connected, but another MCP server did not finish connecting. Check MCP server availability and authentication on the task computer, then retry.';
const applicationMcpDetail = 'The application MCP server did not finish connecting. Check the application and the connection between the two computers, then retry.';
const unknownDetail = 'The remote engine could not confirm which startup tool failed. Check the connection between the computers and the MCP settings on the task computer, then retry.';

export function startupMcpErrorMessage(unready: readonly string[], applicationMcp?: string): string {
  const detail = applicationMcp ? applicationMcpDetail
    : unready.includes(REQUIRED_STARTUP_SERVER) ? executorDetail : otherMcpDetail;
  return `${startupErrorPrefix} ${detail}`;
}

export function describeStartupMcpError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  for (const detail of [executorDetail, otherMcpDetail, applicationMcpDetail]) {
    if (message.includes(`${startupErrorPrefix} ${detail}`)) return detail;
  }
  return unknownDetail;
}

export function normalizedStartupMcpError(error: unknown): Error {
  return new Error(`${startupErrorPrefix} ${describeStartupMcpError(error)}`);
}

const REQUIRED_STARTUP_SERVER = 'cindy_exec';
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
  unanswered: number;
  initialized: boolean;
  toolsListAttempted: boolean;
  toolsListed: boolean;
  failure?: {
    method: 'initialize' | 'tools/list' | 'server/discover' | 'batch';
    outcome: Exclude<McpHandshakeOutcome, 'ok'>;
  };
}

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

function responseMessages(text: string): unknown[] | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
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

export type McpHandshakeOutcome = 'ok' | 'rpc-error' | 'failed' | 'unanswered';

function handshakeMethod(info: McpHandshakeRequestInfo) {
  if ([info.hasInitialize, info.hasToolsList, info.hasDiscover].filter(Boolean).length > 1) return 'batch';
  if (info.hasInitialize) return 'initialize';
  return info.hasToolsList ? 'tools/list' : 'server/discover';
}

export function mcpHandshakeOutcome(status: number, body: Buffer | undefined): McpHandshakeOutcome {
  if (status === 408 || status === 504) return 'unanswered';
  if (status >= 400 && status < 500 && status !== 429) return 'rpc-error';
  if (status !== 200) return 'failed';
  if (!body || body.length === 0) return 'ok';
  const messages = responseMessages(body.toString('utf8'));
  if (!messages || messages.length === 0) return 'failed';
  return messages.every((item) => !jsonRpcItemHasError(item)) ? 'ok' : 'rpc-error';
}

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
        const result = signal?.aborted ? 'unanswered' : outcome ?? 'unanswered';
        const probeOnly = !info.hasInitialize && !info.hasToolsList;
        if (probeOnly && result === 'rpc-error') continue;
        const entry = servers.get(info.server) ?? {
          attempted: 0, failed: 0, unanswered: 0, initialized: false, toolsListAttempted: false, toolsListed: false,
        };
        servers.set(info.server, entry);
        entry.attempted += 1;
        if (info.hasToolsList) entry.toolsListAttempted = true;
        if (result === 'ok') {
          if (info.hasInitialize || info.hasDiscover) entry.initialized = true;
          if (info.hasToolsList) entry.toolsListed = true;
        } else {
          entry.failed += 1;
          if (result === 'unanswered') entry.unanswered += 1;
          if (entry.failure?.outcome !== 'unanswered') entry.failure = { method: handshakeMethod(info), outcome: result };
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

function serverStalled(entry: McpServerHandshake): boolean {
  return entry.unanswered > 0 && !entry.toolsListed;
}

export function unreadyStartupMcpServers(snapshot: McpHandshakeSnapshot, requiredServer = REQUIRED_STARTUP_SERVER): string[] {
  const unready = Object.entries(snapshot)
    .filter(([name, entry]) => name !== requiredServer && serverStalled(entry))
    .map(([name]) => name)
    .sort();
  const required = snapshot[requiredServer];
  return !required || serverIncomplete(required) ? [requiredServer, ...unready] : unready;
}

export function skippedStartupMcpServerCount(snapshot: McpHandshakeSnapshot): number {
  return Object.entries(snapshot)
    .filter(([name, entry]) => name !== REQUIRED_STARTUP_SERVER && !serverStalled(entry) && serverIncomplete(entry))
    .length;
}

export function startupMcpFailureFields(snapshot: McpHandshakeSnapshot, unready: readonly string[], applicationMcp?: string) {
  const first = unready[0];
  const entry = snapshot[first];
  const required = applicationMcp ?? REQUIRED_STARTUP_SERVER;
  return {
    ...(applicationMcp ? {} : { execReady: !unready.includes(REQUIRED_STARTUP_SERVER) }),
    unreadyServers: unready.length,
    attemptedServers: Object.keys(snapshot).length,
    serverRole: first !== required ? 'optional' : applicationMcp ? 'application' : 'executor',
    handshakeMethod: entry?.failure?.method ?? (entry?.attempted ? 'initialize' : 'none'),
    handshakeOutcome: entry?.failure?.outcome ?? 'not-observed',
  };
}
