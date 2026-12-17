import {
  isBlockedHostnameOrIp,
  matchesHostnameAllowlist,
  normalizeHostname,
  resolvePinnedHostnameWithPolicy,
  type LookupFn,
} from './shim/security-runtime.js';

export type { LookupFn };

export interface BrowserProxyRoute {
  readonly mode: 'direct' | 'proxied';
  readonly server?: string;
  readonly username?: string;
  readonly password?: string;
  readonly allowedHostnames?: readonly string[];
}

const SUPPORTED_SCHEMES = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks5:']);
const MAX_ALLOWED_HOSTNAMES = 32;
const MAX_HOSTNAME_LENGTH = 253;
const MAX_DNS_LABEL_LENGTH = 63;
const MAX_PROXY_SERVER_LENGTH = 2_048;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function assertValidDnsName(hostname: string, what: string): void {
  if (hostname.length > MAX_HOSTNAME_LENGTH) {
    throw invalidProxy(`${what} must be at most ${MAX_HOSTNAME_LENGTH} characters`);
  }
  for (const label of hostname.split('.')) {
    if (label.length === 0) {
      throw invalidProxy(`${what} must not contain empty DNS labels`);
    }
    if (label.length > MAX_DNS_LABEL_LENGTH) {
      throw invalidProxy(`${what} labels must be at most ${MAX_DNS_LABEL_LENGTH} characters`);
    }
    if (!DNS_LABEL_PATTERN.test(label)) {
      throw invalidProxy(
        `${what} labels must contain only letters, digits, and non-edge hyphens`,
      );
    }
  }
}

function invalidProxy(message: string): Error {
  return new Error(`invalid proxyServer: ${message}`);
}

function parseAllowedProxyHostname(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!value || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw invalidProxy('allowed hostnames must be non-empty DNS names without whitespace');
  }
  const wildcard = value.startsWith('*.');
  const hostname = wildcard ? value.slice(2) : value;
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw invalidProxy('allowed hostnames must be public DNS names');
  }
  assertValidDnsName(hostname, 'allowed hostnames');
  let parsed: URL;
  try {
    parsed = new URL(`https://${hostname}`);
  } catch {
    throw invalidProxy('allowed hostnames must be valid DNS names');
  }
  if (
    parsed.hostname !== hostname
    || parsed.port
    || parsed.username
    || parsed.password
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash
  ) {
    throw invalidProxy('allowed hostnames must not include a scheme, port, path, or credentials');
  }
  if (
    !hostname.includes('.')
    || hostname.startsWith('.')
    || hostname.endsWith('.')
    || /^\d+(?:\.\d+){3}$/.test(hostname)
    || hostname.includes(':')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
  ) {
    throw invalidProxy('allowed hostnames must be public DNS names, not IP or local-network targets');
  }
  return wildcard ? `*.${hostname}` : hostname;
}

function parseAllowedProxyHostnames(raw: unknown): readonly string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ALLOWED_HOSTNAMES) {
    throw invalidProxy(`allowed hostnames must contain 1-${MAX_ALLOWED_HOSTNAMES} DNS patterns`);
  }
  const normalized = Array.from(new Set(raw.map((value) => {
    if (typeof value !== 'string') {
      throw invalidProxy('allowed hostnames must be strings');
    }
    return parseAllowedProxyHostname(value);
  })));
  return normalized.toSorted();
}

export function parseBrowserProxyServer(
  raw: unknown,
  rawAllowedHostnames?: unknown,
): BrowserProxyRoute {
  if (raw === undefined || raw === null) {
    if (rawAllowedHostnames !== undefined && rawAllowedHostnames !== null) {
      throw invalidProxy('allowed hostnames require proxyServer');
    }
    return { mode: 'direct' };
  }
  if (typeof raw !== 'string') {
    throw invalidProxy('expected a URL string');
  }
  const value = raw.trim();
  if (!value || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw invalidProxy('must be a non-empty URL without whitespace');
  }
  if (value.length > MAX_PROXY_SERVER_LENGTH) {
    throw invalidProxy(`must be at most ${MAX_PROXY_SERVER_LENGTH} characters`);
  }
  if (value.includes(',') || value.includes(';') || value.includes('"') || value.includes("'")) {
    throw invalidProxy('proxy lists and argument quoting are not supported');
  }

  const schemeSeparator = value.indexOf('://');
  const authorityAndSuffix = schemeSeparator >= 0 ? value.slice(schemeSeparator + 3) : '';
  const authority = authorityAndSuffix.endsWith('/')
    ? authorityAndSuffix.slice(0, -1)
    : authorityAndSuffix;
  if (!authority || /[/?#]/.test(authority)) {
    throw invalidProxy('path, query, and fragment are not supported');
  }
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  if (hostPort.startsWith('[')) {
    const closingBracket = hostPort.indexOf(']');
    if (closingBracket < 0) throw invalidProxy('port is malformed');
    const suffix = hostPort.slice(closingBracket + 1);
    if (suffix !== '' && !/^:\d+$/.test(suffix)) {
      throw invalidProxy('port is malformed');
    }
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon >= 0 && !/^\d+$/.test(hostPort.slice(colon + 1))) {
      throw invalidProxy('port is malformed');
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalidProxy('must use a supported proxy URL format');
  }
  if (!SUPPORTED_SCHEMES.has(parsed.protocol)) {
    throw invalidProxy('scheme must be http, https, socks, socks4, or socks5');
  }
  if (!parsed.hostname || parsed.host === '') {
    throw invalidProxy('host is required');
  }
  if (!parsed.hostname.startsWith('[')) {
    assertValidDnsName(parsed.hostname, 'proxy host');
  }
  if (parsed.port && (!/^\d+$/.test(parsed.port) || Number(parsed.port) > 65535)) {
    throw invalidProxy('port is malformed');
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw invalidProxy('path, query, and fragment are not supported');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw invalidProxy('authenticated proxies are not supported; omit the username and password');
  }
  const allowedHostnames = parseAllowedProxyHostnames(rawAllowedHostnames);

  const server = `${parsed.protocol}//${parsed.host}`;
  return {
    mode: 'proxied',
    server,
    ...(allowedHostnames ? { allowedHostnames } : {}),
  };
}

export function browserProxyRouteKey(route: BrowserProxyRoute): string {
  return JSON.stringify([
    route.mode,
    route.server ?? null,
    route.username ?? null,
    route.password ?? null,
    route.allowedHostnames ?? null,
  ]);
}

export function redactBrowserProxyRoute(route: BrowserProxyRoute | undefined): {
  mode: 'direct' | 'proxied' | 'unknown';
  server?: string;
} {
  if (!route) return { mode: 'unknown' };
  return route.mode === 'direct'
    ? { mode: 'direct' }
    : { mode: 'proxied', server: route.server };
}

export function isBrowserProxyRequestUrlAllowed(
  rawUrl: string,
  route: BrowserProxyRoute,
): boolean {
  if (route.mode !== 'proxied') return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const hostname = normalizeHostname(parsed.hostname);
  if (isBlockedHostnameOrIp(hostname)) return false;
  const allowlist = (route.allowedHostnames ?? []).map((pattern) => normalizeHostname(pattern));
  if (allowlist.length === 0) return false;
  return matchesHostnameAllowlist(hostname, allowlist);
}

const dnsVerdictCache = new Map<string, { allowed: boolean; expiresAt: number }>();
const DNS_VERDICT_TTL_MS = 30_000;
const DNS_VERDICT_CACHE_MAX = 256;

export async function isBrowserProxyRequestUrlAllowedAsync(
  rawUrl: string,
  route: BrowserProxyRoute,
  deps: { lookupFn?: LookupFn; now?: () => number } = {},
): Promise<boolean> {
  if (!isBrowserProxyRequestUrlAllowed(rawUrl, route)) return false;
  if (route.mode !== 'proxied') return true;

  let hostname: string;
  try {
    hostname = normalizeHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }

  const now = deps.now ?? Date.now;
  const cached = dnsVerdictCache.get(hostname);
  if (cached && !cached.allowed && cached.expiresAt > now()) return false;

  let allowed: boolean;
  try {
    await resolvePinnedHostnameWithPolicy(hostname, {
      ...(deps.lookupFn ? { lookupFn: deps.lookupFn } : {}),
      policy: {
        allowRfc2544BenchmarkRange: true,
      },
    });
    allowed = true;
  } catch {
    allowed = false;
  }

  if (allowed) {
    dnsVerdictCache.delete(hostname);
    return true;
  }
  if (dnsVerdictCache.size >= DNS_VERDICT_CACHE_MAX) {
    const oldest = dnsVerdictCache.keys().next();
    if (!oldest.done) dnsVerdictCache.delete(oldest.value);
  }
  dnsVerdictCache.set(hostname, { allowed: false, expiresAt: now() + DNS_VERDICT_TTL_MS });
  return false;
}

export function resetBrowserProxyDnsVerdictCache(): void {
  dnsVerdictCache.clear();
}

function isSchemeChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
    || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

export function redactBrowserProxyText(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  if (!text.includes('://')) return text;
  let out = '';
  let cursor = 0;
  for (;;) {
    const sep = text.indexOf('://', cursor);
    if (sep < 0) return out + text.slice(cursor);
    let schemeStart = sep;
    while (schemeStart > cursor && isSchemeChar(text.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    while (schemeStart < sep && !isAsciiLetter(text.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }
    const restStart = sep + 3;
    if (schemeStart >= sep) {
      out += text.slice(cursor, restStart);
      cursor = restStart;
      continue;
    }
    let restEnd = restStart;
    while (restEnd < text.length && !/\s/.test(text[restEnd]!)) {
      restEnd += 1;
    }
    if (restEnd > restStart) {
      const scheme = text.slice(schemeStart, restStart);
      const rest = text.slice(restStart, restEnd);
      const delimiter = rest.lastIndexOf('@');
      out += text.slice(cursor, schemeStart);
      out += delimiter < 0 ? text.slice(schemeStart, restEnd) : `${scheme}[REDACTED]@${rest.slice(delimiter + 1)}`;
      cursor = restEnd;
    } else {
      out += text.slice(cursor, restStart);
      cursor = restStart;
    }
  }
}
