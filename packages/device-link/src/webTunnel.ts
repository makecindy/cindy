import { isSshTunnelId, sshTunnelChunkBytes } from './sshTunnel.js';

export const WEB_TUNNEL_CHANNEL = 'device-link:web-tunnel:v1';
export const WEB_TUNNEL_MAX_CHUNK_BYTES = 32 * 1024;
export const WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER = 12;
export const WEB_TUNNEL_MAX_CONNECTIONS_PER_CONTROLLER = 32;
export const WEB_TUNNEL_MAX_LINKED_ORIGINS = 3;
export const WEB_TUNNEL_READ_WAIT_MS = 10_000;
export const WEB_TUNNEL_IDLE_MS = 30 * 60_000;

export type WebTunnelHost = 'localhost' | '127.0.0.1';

export interface WebTunnelAddress { host: WebTunnelHost; port: number }

export type WebTunnelRequest =
  | { action: 'authorize'; sessionId: string; host: WebTunnelHost; port: number; pluginPreview?: true }
  | { action: 'open'; grantId: string; tunnelId: string }
  | { action: 'write'; tunnelId: string; seq: number; data: string }
  | { action: 'read'; tunnelId: string; offset: number }
  | { action: 'close'; tunnelId: string }
  | { action: 'release'; grantId: string };

export interface WebTunnelAuthorizeReply { grantId: string; linkedOrigins?: string[] }
export interface WebTunnelReleaseReply { released: true }

const ERROR_CODES = [
  'WEB_TUNNEL_UNAVAILABLE',
  'WEB_TUNNEL_INVALID',
  'WEB_TUNNEL_TASK_UNAVAILABLE',
  'WEB_TUNNEL_RUNS_ELSEWHERE',
  'WEB_TUNNEL_NOT_IN_TASK',
  'WEB_TUNNEL_PORT_BLOCKED',
  'WEB_TUNNEL_UNREACHABLE',
  'WEB_TUNNEL_LIMIT',
  'WEB_TUNNEL_CLOSED',
] as const;

export type WebTunnelErrorCode = (typeof ERROR_CODES)[number];

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_URL_CHARS = 4096;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isHost = (value: unknown): value is WebTunnelHost => value === 'localhost' || value === '127.0.0.1';

const isPort = (value: unknown): value is number => isCount(value) && value >= 1 && value <= 65_535;

export function webTunnelAddress(value: unknown): WebTunnelAddress | null {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || url.username || url.password || !isHost(url.hostname)) return null;
  const port = url.port ? Number(url.port) : 80;
  return isPort(port) ? { host: url.hostname, port } : null;
}

export function webTunnelOrigin({ host, port }: WebTunnelAddress): string {
  return `http://${host}${port === 80 ? '' : `:${port}`}`;
}

export function parseWebTunnelLinkedOrigins(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > WEB_TUNNEL_MAX_LINKED_ORIGINS) return null;
  const origins = new Set<string>();
  for (const entry of value) {
    const address = webTunnelAddress(entry);
    if (!address || webTunnelOrigin(address) !== entry) return null;
    origins.add(entry);
  }
  return origins.size === value.length ? [...origins] : null;
}

export function textMentionsWebAddress(text: string, address: WebTunnelAddress): boolean {
  const host = address.host.replace(/\./g, '\\.');
  const port = address.port === 80 ? '(?::80)?' : `:${address.port}`;
  return new RegExp(`http://${host}${port}(?![A-Za-z0-9:@_-]|\\.[A-Za-z0-9])`, 'i').test(text);
}

export function parseWebTunnelRequest(value: unknown): WebTunnelRequest | null {
  const root = record(value);
  if (!root) return null;
  switch (root.action) {
    case 'authorize':
      return typeof root.sessionId === 'string' && SESSION_ID.test(root.sessionId) && isHost(root.host) && isPort(root.port)
        && (root.pluginPreview === undefined || root.pluginPreview === true)
        ? { action: 'authorize', sessionId: root.sessionId, host: root.host, port: root.port,
            ...(root.pluginPreview === true ? { pluginPreview: true as const } : {}) } : null;
    case 'release': return isSshTunnelId(root.grantId) ? { action: 'release', grantId: root.grantId } : null;
    case 'open':
      return isSshTunnelId(root.grantId) && isSshTunnelId(root.tunnelId)
        ? { action: 'open', grantId: root.grantId, tunnelId: root.tunnelId } : null;
    case 'close': return isSshTunnelId(root.tunnelId) ? { action: 'close', tunnelId: root.tunnelId } : null;
    case 'read':
      return isSshTunnelId(root.tunnelId) && isCount(root.offset)
        ? { action: 'read', tunnelId: root.tunnelId, offset: root.offset } : null;
    case 'write': {
      const bytes = sshTunnelChunkBytes(root.data);
      return isSshTunnelId(root.tunnelId) && isCount(root.seq) && bytes !== null && bytes > 0
        ? { action: 'write', tunnelId: root.tunnelId, seq: root.seq, data: root.data as string } : null;
    }
    default: return null;
  }
}

export function parseWebTunnelAuthorizeReply(value: unknown): WebTunnelAuthorizeReply | null {
  const root = record(value);
  if (!root || !isSshTunnelId(root.grantId)) return null;
  const linkedOrigins = parseWebTunnelLinkedOrigins(root.linkedOrigins);
  return { grantId: root.grantId, ...(linkedOrigins ? { linkedOrigins } : {}) };
}

export function webTunnelErrorCode(message: unknown): WebTunnelErrorCode | null {
  const code = typeof message === 'string' ? /\[(WEB_TUNNEL_[A-Z_]+)\]/.exec(message)?.[1] : undefined;
  return ERROR_CODES.find((known) => known === code) ?? null;
}

function requestAction(channel: string, args: readonly unknown[] | undefined): unknown {
  return channel === WEB_TUNNEL_CHANNEL ? record(args?.[0])?.action : undefined;
}

export function isWebTunnelLinkInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  const action = requestAction(channel, args);
  return action === 'authorize' || action === 'open';
}

export function isWebTunnelReadInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  return requestAction(channel, args) === 'read';
}

export function isWebTunnelTeardownInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  const action = requestAction(channel, args);
  return action === 'close' || action === 'release';
}

export function webTunnelInvokeHoldMs(channel: string, args: readonly unknown[] | undefined): number {
  return isWebTunnelReadInvoke(channel, args) ? WEB_TUNNEL_READ_WAIT_MS : 0;
}

const ID = 'tunnel_0123456789abcdef';
const GRANT = 'grant_0123456789abcdef0';

export const WEB_TUNNEL_EXAMPLES = {
  request: {
    valid: [
      { input: { action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 5173 }, expected: { action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 5173 } },
      { input: { action: 'authorize', sessionId: 'task-1', host: '127.0.0.1', port: 80, future: 1 }, expected: { action: 'authorize', sessionId: 'task-1', host: '127.0.0.1', port: 80 } },
      { input: { action: 'open', grantId: GRANT, tunnelId: ID }, expected: { action: 'open', grantId: GRANT, tunnelId: ID } },
      { input: { action: 'write', tunnelId: ID, seq: 0, data: 'R0VUIC8=' }, expected: { action: 'write', tunnelId: ID, seq: 0, data: 'R0VUIC8=' } },
      { input: { action: 'read', tunnelId: ID, offset: 65_536 }, expected: { action: 'read', tunnelId: ID, offset: 65_536 } },
      { input: { action: 'close', tunnelId: ID }, expected: { action: 'close', tunnelId: ID } },
      { input: { action: 'release', grantId: GRANT }, expected: { action: 'release', grantId: GRANT } },
    ],
    invalid: [
      null,
      [],
      { action: 'authorize', sessionId: 'task-1', host: '10.0.0.5', port: 5173 },
      { action: 'authorize', sessionId: 'task-1', host: '0.0.0.0', port: 5173 },
      { action: 'authorize', sessionId: 'task-1', host: '::1', port: 5173 },
      { action: 'authorize', sessionId: 'task-1', host: 'LOCALHOST', port: 5173 },
      { action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 0 },
      { action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 65_536 },
      { action: 'authorize', sessionId: 'task-1', host: 'localhost', port: '5173' },
      { action: 'authorize', sessionId: 'task/1', host: 'localhost', port: 5173 },
      { action: 'authorize', host: 'localhost', port: 5173 },
      { action: 'open', tunnelId: ID },
      { action: 'open', tunnelId: ID, host: 'localhost', port: 5173 },
      { action: 'open', grantId: 'short', tunnelId: ID },
      { action: 'write', tunnelId: ID, seq: 0, data: '' },
      { action: 'write', tunnelId: ID, seq: -1, data: 'AA==' },
      { action: 'read', tunnelId: ID },
      { action: 'release' },
      { action: 'connect', tunnelId: ID },
    ],
  },
} as const;
