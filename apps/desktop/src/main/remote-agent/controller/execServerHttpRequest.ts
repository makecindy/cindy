import type { ExecutorWorkspace } from '../executor/workspace';
import type { ConfiguredHttpServer } from './execServerDiscovery';
import { mapMcpRequestBody } from './mcpArguments';

export const HTTP_REQUEST_METHOD = 'http/request';
export const FORWARD_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['content-type', 'mcp-session-id', 'mcp-protocol-version']);

const HTTP_METHODS: ReadonlySet<unknown> = new Set(['GET', 'POST', 'DELETE']);
const HEADER_NAMES = new Set([
  'accept', 'content-type', 'user-agent', 'last-event-id', 'traceparent', 'tracestate',
  'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name',
]);
const PARAMETER_HEADER_PREFIX = 'mcp-param-';
const ENCODED_HEADER_VALUE = /^=\?base64\?(.*)\?=$/;
const PLAIN_HEADER_VALUE = /^[!-~](?:[ -~]*[!-~])?$/;
const MAX_BODY_CHARS = Math.ceil((8 * 1024 * 1024) / 3) * 4;
const OPENAI_DOCS_URL = 'https://developers.openai.com/mcp';

interface RequestedHeaders {
  headers: Array<Record<string, string>>;
  tokenVariable?: string;
}

function requestedHeaders(value: unknown): RequestedHeaders | null {
  if (!Array.isArray(value)) return null;
  const requested: RequestedHeaders = { headers: [] };
  for (const item of value) {
    const { name, value: content, valueEnvVar } = (item ?? {}) as Record<string, unknown>;
    if (typeof name !== 'string' || typeof content !== 'string') return null;
    const key = name.toLowerCase();
    if (key === 'authorization') {
      if (content !== 'Bearer ' || typeof valueEnvVar !== 'string' || requested.tokenVariable !== undefined) return null;
      requested.tokenVariable = valueEnvVar;
      requested.headers.push({ name: key, value: content, valueEnvVar });
    } else if (HEADER_NAMES.has(key) || key.startsWith(PARAMETER_HEADER_PREFIX)) {
      if (valueEnvVar !== undefined && valueEnvVar !== null) return null;
      requested.headers.push({ name: key, value: content });
    }
  }
  return requested;
}

function requestAddress(requested: unknown, configured: string): string | undefined {
  if (typeof requested !== 'string' || !URL.canParse(requested)) return undefined;
  const addresses = [configured, ...(configured === OPENAI_DOCS_URL ? [`${OPENAI_DOCS_URL}?source=codex`] : [])];
  return addresses.map((address) => new URL(address).href).find((address) => address === new URL(requested).href);
}

export function withForwardedHeaders(result: Record<string, unknown>): Record<string, unknown> {
  if (typeof result.status !== 'number' || !Array.isArray(result.headers)) return result;
  const headers = result.headers.filter((header: { name?: unknown } | null) => (
    typeof header?.name === 'string' && FORWARD_RESPONSE_HEADERS.has(header.name.toLowerCase())
  ));
  return { ...result, headers };
}

interface HttpRequestParams {
  method: unknown;
  url: string;
  headers: Array<Record<string, string>>;
  bodyBase64: string | null;
  timeoutMs: unknown;
  redirectPolicy: 'stop';
  requestId: string;
  streamResponse: boolean;
}

function localHeaderValue(value: string, changes: ReadonlyMap<string, string>): string {
  const encoded = ENCODED_HEADER_VALUE.exec(value)?.[1];
  const local = changes.get(encoded === undefined ? value : Buffer.from(encoded, 'base64').toString('utf8'));
  if (local === undefined) return value;
  return PLAIN_HEADER_VALUE.test(local) && !ENCODED_HEADER_VALUE.test(local)
    ? local : `=?base64?${Buffer.from(local, 'utf8').toString('base64')}?=`;
}

export function withLocalArguments(params: HttpRequestParams, workspace: ExecutorWorkspace): HttpRequestParams {
  if (params.bodyBase64 === null) return params;
  const changes = new Map<string, string>();
  const body = Buffer.from(params.bodyBase64, 'base64');
  const mapped = mapMcpRequestBody(body, workspace, undefined, changes);
  if (mapped === body) return params;
  const headers = params.headers.map((header) => (
    header.name.startsWith(PARAMETER_HEADER_PREFIX) ? { ...header, value: localHeaderValue(header.value, changes) } : header
  ));
  return { ...params, headers, bodyBase64: mapped.toString('base64') };
}

export function configuredHttpRequest(
  value: unknown,
  servers: readonly ConfiguredHttpServer[],
): HttpRequestParams | null {
  const params = (value ?? {}) as Record<string, unknown>;
  const { method, bodyBase64 = null, timeoutMs = null, requestId, streamResponse = false } = params;
  const requested = requestedHeaders(params.headers ?? []);
  if (!requested || !HTTP_METHODS.has(method) || typeof streamResponse !== 'boolean') return null;
  if (typeof requestId !== 'string' || requestId.length > 128) return null;
  if (bodyBase64 !== null && (typeof bodyBase64 !== 'string' || bodyBase64.length > MAX_BODY_CHARS)) return null;
  if (timeoutMs !== null && !(Number.isSafeInteger(timeoutMs) && (timeoutMs as number) >= 0)) return null;
  for (const server of servers) {
    const url = requestAddress(params.url, server.url);
    if (url === undefined || (requested.tokenVariable !== undefined && requested.tokenVariable !== server.tokenVariable)) continue;
    return { method, url, headers: requested.headers, bodyBase64, timeoutMs, redirectPolicy: 'stop', requestId, streamResponse };
  }
  return null;
}
