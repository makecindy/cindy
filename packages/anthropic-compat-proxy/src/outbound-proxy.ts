import { type Agent as HttpAgent, request as httpRequest, type ClientRequestArgs, type RequestOptions } from 'node:http';
import { Agent as HttpsAgent, type AgentOptions } from 'node:https';
import type { Socket, TcpSocketConnectOpts } from 'node:net';
import type { Duplex } from 'node:stream';
import { URL } from 'node:url';

export interface OutboundProxyTarget {
  kind: 'http' | 'socks5';
  url: string;
  hostname: string;
  port: number;
  authHeader?: string;
  username?: string;
  password?: string;
}

export type OutboundProxyAgent = HttpAgent;

export type OutboundProxyResolver = (
  upstreamUrl: string,
) => string | null | undefined | Promise<string | null | undefined>;

export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = stripIpv6Brackets(hostname.toLowerCase());
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h.startsWith('127.');
}

export function formatAuthority(hostname: string, port: number): string {
  const bare = stripIpv6Brackets(hostname);
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

export function formatHostHeader(hostname: string, port: number, protocol: 'http:' | 'https:'): string {
  const defaultPort = protocol === 'https:' ? 443 : 80;
  const bare = stripIpv6Brackets(hostname);
  const bracketed = bare.includes(':') ? `[${bare}]` : bare;
  return port === defaultPort ? bracketed : `${bracketed}:${port}`;
}

function safeDecodeUserinfo(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const SOCKS5_PROTOCOLS = new Set(['socks5:', 'socks5h:', 'socks:']);
const DEFAULT_SOCKS_PORT = 1080;

export const SOCKS5_CREDENTIAL_MAX_BYTES = 255;

export function parseOutboundProxyUrl(raw: string | null | undefined): OutboundProxyTarget | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  const isSocks5 = SOCKS5_PROTOCOLS.has(u.protocol);
  if (u.protocol !== 'http:' && !isSocks5) return null;
  if (!u.hostname) return null;
  const port = u.port ? Number(u.port) : (isSocks5 ? DEFAULT_SOCKS_PORT : 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const user = u.username ? safeDecodeUserinfo(u.username) : '';
  const pass = u.password ? safeDecodeUserinfo(u.password) : '';
  const hostname = stripIpv6Brackets(u.hostname);

  if (isSocks5) {
    const withinLimit = Buffer.byteLength(user, 'utf8') <= SOCKS5_CREDENTIAL_MAX_BYTES
      && Buffer.byteLength(pass, 'utf8') <= SOCKS5_CREDENTIAL_MAX_BYTES;
    const useCredentials = user !== '' && withinLimit;
    return {
      kind: 'socks5',
      url: `socks5://${u.host}${u.port ? '' : `:${port}`}`,
      hostname,
      port,
      username: useCredentials ? user : undefined,
      password: useCredentials ? pass : undefined,
    };
  }
  return {
    kind: 'http',
    url: `http://${u.host}`,
    hostname,
    port,
    authHeader: user ? `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}` : undefined,
  };
}

export function redactProxyUrlForLog(raw: string): string {
  try {
    const u = new URL(raw.trim());
    return `${u.protocol}//${u.host}`;
  } catch {
    return '<unparseable proxy url>';
  }
}

const ENV_HTTPS_KEYS = ['HTTPS_PROXY', 'https_proxy'] as const;
const ENV_HTTP_KEYS = ['HTTP_PROXY', 'http_proxy'] as const;
const ENV_ALL_KEYS = ['ALL_PROXY', 'all_proxy'] as const;
const ENV_NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy'] as const;

export const CINDY_CLI_PROXY_BRIDGE_ENV_KEY = 'CINDY_CLI_PROXY_BRIDGE_URL';

const BRIDGE_STRIPPABLE_PROXY_KEYS = new Set(['https_proxy', 'http_proxy', 'all_proxy']);

function normalizeLoopbackBridgeUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
    return `http://127.0.0.1:${parsed.port}`;
  } catch {
    return null;
  }
}

function readCliProxyBridgeUrl(env: NodeJS.ProcessEnv): string | null {
  const direct = normalizeLoopbackBridgeUrl(env[CINDY_CLI_PROXY_BRIDGE_ENV_KEY]);
  if (direct) return direct;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === CINDY_CLI_PROXY_BRIDGE_ENV_KEY) {
      const normalized = normalizeLoopbackBridgeUrl(env[key]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function isInheritedCliProxyBridgeValue(value: string | undefined, bridgeUrl: string | null): boolean {
  return bridgeUrl !== null && normalizeLoopbackBridgeUrl(value) === bridgeUrl;
}

function firstEnvValue(env: NodeJS.ProcessEnv, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function firstProxyEnvValue(
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
  bridgeUrl: string | null,
): string | null {
  for (const key of keys) {
    const value = env[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (isInheritedCliProxyBridgeValue(trimmed, bridgeUrl)) continue;
    return trimmed;
  }
  return null;
}

export function stripInheritedCliProxyBridgeEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const bridgeUrl = readCliProxyBridgeUrl(env);
  const stripped: string[] = [];
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === CINDY_CLI_PROXY_BRIDGE_ENV_KEY) {
      if (env[key] !== undefined) {
        delete env[key];
        stripped.push(key);
      }
      continue;
    }
    if (
      bridgeUrl
      && BRIDGE_STRIPPABLE_PROXY_KEYS.has(key.toLowerCase())
      && isInheritedCliProxyBridgeValue(env[key], bridgeUrl)
    ) {
      delete env[key];
      stripped.push(key);
    }
  }
  return stripped;
}

export function hasProxyEnvConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const bridgeUrl = readCliProxyBridgeUrl(env);
  return firstProxyEnvValue(env, [...ENV_HTTPS_KEYS, ...ENV_HTTP_KEYS, ...ENV_ALL_KEYS], bridgeUrl) !== null;
}

function noProxyMatches(noProxy: string, hostname: string, port: number): boolean {
  const host = stripIpv6Brackets(hostname.toLowerCase());
  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryHost = entry;
    let entryPort: number | null = null;
    if (entry.startsWith('[')) {
      const close = entry.indexOf(']');
      if (close === -1) continue;
      entryHost = entry.slice(1, close);
      const rest = entry.slice(close + 1);
      if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
        entryPort = Number(rest.slice(1));
      } else if (rest) {
        continue;
      }
    } else {
      const first = entry.indexOf(':');
      if (first !== -1 && first === entry.lastIndexOf(':') && /^\d+$/.test(entry.slice(first + 1))) {
        entryHost = entry.slice(0, first);
        entryPort = Number(entry.slice(first + 1));
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    const bare = entryHost.startsWith('.') ? entryHost.slice(1) : entryHost;
    if (!bare) continue;
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

export function createEnvOutboundProxyResolver(
  env: NodeJS.ProcessEnv = process.env,
): (upstreamUrl: string) => string | null {
  return (upstreamUrl: string): string | null => {
    let u: URL;
    try {
      u = new URL(upstreamUrl);
    } catch {
      return null;
    }
    if (isLoopbackHostname(u.hostname)) return null;
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    const noProxy = firstEnvValue(env, ENV_NO_PROXY_KEYS);
    if (noProxy && noProxyMatches(noProxy, u.hostname, port)) return null;
    const bridgeUrl = readCliProxyBridgeUrl(env);
    const primary = u.protocol === 'https:' ? ENV_HTTPS_KEYS : ENV_HTTP_KEYS;
    return firstProxyEnvValue(env, primary, bridgeUrl) ?? firstProxyEnvValue(env, ENV_ALL_KEYS, bridgeUrl);
  };
}

const PROXY_CONNECT_TIMEOUT_MS = 15 * 1000;

const PROXY_CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

export interface HttpProxyTunnelOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function connectHttpProxyTunnel(
  proxy: OutboundProxyTarget,
  targetHost: string,
  targetPort: number,
  options?: HttpProxyTunnelOptions,
): Promise<Socket> {
  const authority = formatAuthority(targetHost, targetPort);
  return new Promise<Socket>((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error(`outbound proxy ${proxy.url} CONNECT ${authority} aborted`));
      return;
    }
    const timeoutMs = options?.timeoutMs ?? PROXY_CONNECT_TIMEOUT_MS;
    let settled = false;
    const cleanup = (): void => {
      options?.signal?.removeEventListener('abort', onAbort);
    };
    const settle = (err: Error | null, socket?: Socket): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(socket!);
    };

    const connectOptions: RequestOptions & Pick<TcpSocketConnectOpts, 'autoSelectFamilyAttemptTimeout'> = {
      host: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxy.authHeader ? { 'proxy-authorization': proxy.authHeader } : {}),
      },
      agent: false,
      timeout: timeoutMs,
      autoSelectFamilyAttemptTimeout: Math.min(PROXY_CONNECT_ATTEMPT_TIMEOUT_MS, timeoutMs),
    };
    const connectReq = httpRequest(connectOptions);

    const onAbort = (): void => {
      const err = new Error(`outbound proxy ${proxy.url} CONNECT ${authority} aborted`);
      connectReq.destroy(err);
      settle(err);
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    connectReq.on('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        settle(new Error(`outbound proxy ${proxy.url} CONNECT ${authority} failed: HTTP ${res.statusCode}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      settle(null, socket);
    });
    connectReq.on('timeout', () => {
      connectReq.destroy(new Error(`outbound proxy ${proxy.url} CONNECT ${authority} timed out`));
    });
    connectReq.on('error', (err) => {
      settle(new Error(`outbound proxy ${proxy.url} unreachable: ${err.message}`, { cause: err }));
    });
    connectReq.end();
  });
}

export class TunnelingHttpsAgent extends HttpsAgent {
  private readonly proxy: OutboundProxyTarget;

  constructor(proxy: OutboundProxyTarget, opts?: AgentOptions) {
    super({ keepAlive: true, ...opts });
    this.proxy = proxy;
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    if (!callback) throw new Error('TunnelingHttpsAgent requires callback-style createConnection');
    const targetHost = options.host ?? 'localhost';
    const targetPort = Number(options.port) || 443;
    const settle = callback as (err: Error | null, stream?: Duplex) => void;
    connectHttpProxyTunnel(this.proxy, targetHost, targetPort)
      .then((socket) => {
        try {
          const tlsSocket = (HttpsAgent.prototype as unknown as {
            createConnection: (opts: unknown) => Duplex;
          }).createConnection.call(this, { ...options, socket });
          settle(null, tlsSocket);
        } catch (err) {
          socket.destroy();
          settle(err instanceof Error ? err : new Error(String(err)));
        }
      })
      .catch((err: unknown) => settle(err instanceof Error ? err : new Error(String(err))));
    return undefined;
  }
}

const AGENT_POOL_MAX_ENTRIES = 8;

export function outboundProxyAgentKey(proxy: OutboundProxyTarget, upstreamProtocol: 'http:' | 'https:'): string {
  return JSON.stringify([
    proxy.kind,
    proxy.url,
    proxy.authHeader ?? '',
    proxy.username ?? '',
    proxy.password ?? '',
    upstreamProtocol,
  ]);
}

export class OutboundProxyAgentPool {
  private readonly agents = new Map<string, OutboundProxyAgent>();

  get(key: string, create: () => OutboundProxyAgent): OutboundProxyAgent {
    const existing = this.agents.get(key);
    if (existing) return existing;
    if (this.agents.size >= AGENT_POOL_MAX_ENTRIES) {
      const oldest = this.agents.keys().next().value;
      if (oldest !== undefined) {
        this.agents.get(oldest)?.destroy();
        this.agents.delete(oldest);
      }
    }
    const agent = create();
    this.agents.set(key, agent);
    return agent;
  }

  destroy(): void {
    for (const agent of this.agents.values()) agent.destroy();
    this.agents.clear();
  }
}
