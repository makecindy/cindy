/**
 * 透明代理 Fake-IP（`198.18.0.0/15`，RFC 2544）判定与直连 IP 的 DoH 解析工具。
 * 无 Node 专用依赖，供 Desktop（Node）与 Mobile（React Native）共用：
 * 仅在系统 DNS 返回 Fake-IP 时改走直连 IP 的 DoH 取回真实 IPv4，普通网络与自建局域网域名不受影响。
 */

const DOH_TIMEOUT_MS = 2_000;
const SYSTEM_LOOKUP_TIMEOUT_MS = 3_000;
const MAX_DOH_BODY_BYTES = 16 * 1024;

const FETCH_DOH_ENDPOINTS: ReadonlyArray<{ url: (host: string) => string; headers?: Record<string, string> }> = [
  { url: (host) => `https://223.5.5.5/resolve?name=${encodeURIComponent(host)}&type=A` },
  {
    url: (host) => `https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`,
    headers: { accept: 'application/dns-json' },
  },
];

const inFlightFetchDoh = new Map<string, Promise<string | null>>();

/** 严格校验十进制点分 IPv4 字面量（拒绝前导零与越界段）。 */
export function isIpv4Literal(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return false;
    if (part.length > 1 && part.charCodeAt(0) === 48) return false;
    let value = 0;
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i);
      if (code < 48 || code > 57) return false;
      value = value * 10 + (code - 48);
    }
    if (value > 255) return false;
  }
  return true;
}

/** 透明代理常用的 Fake-IP 段（RFC 2544：`198.18.0.0/15`）。 */
export function isFakeIp(address: string): boolean {
  if (!isIpv4Literal(address)) return false;
  const first = address.indexOf('.');
  const second = address.indexOf('.', first + 1);
  if (Number(address.slice(0, first)) !== 198) return false;
  const octet = Number(address.slice(first + 1, second));
  return octet === 18 || octet === 19;
}

/** 拆分 `host:port` 或 `[ipv6]:port`。 */
export function splitHostPort(server: string): [string, number] {
  if (server.startsWith('[')) {
    const close = server.indexOf(']:');
    if (close > 1) return [server.slice(1, close), Number(server.slice(close + 2))];
    return ['', Number.NaN];
  }
  const index = server.lastIndexOf(':');
  if (index <= 0) return ['', Number.NaN];
  return [server.slice(0, index), Number(server.slice(index + 1))];
}

/** 从 DoH JSON 响应（AliDNS / Cloudflare 兼容格式）中取出第一个非 Fake-IP 的 IPv4 A 记录。 */
export function parseDohIpv4(body: string): string | null {
  let parsed: { Status?: unknown; Answer?: unknown };
  try { parsed = JSON.parse(body); } catch { return null; }
  if (parsed.Status !== 0 || !Array.isArray(parsed.Answer)) return null;
  for (const record of parsed.Answer) {
    if (!record || typeof record !== 'object') continue;
    const { type, data } = record as { type?: unknown; data?: unknown };
    if (type === 1 && typeof data === 'string' && isIpv4Literal(data) && !isFakeIp(data)) return data;
  }
  return null;
}

export interface FetchDohOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** 经直连 IP 的 DoH（AliDNS 223.5.5.5 与 Cloudflare 1.1.1.1 竞速）解析真实 IPv4。 */
export function resolveHostViaFetchDoh(host: string, options: FetchDohOptions = {}): Promise<string | null> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return Promise.resolve(null);
  const timeoutMs = options.timeoutMs ?? DOH_TIMEOUT_MS;
  return new Promise<string | null>((resolve) => {
    const controllers: AbortController[] = [];
    let remaining = FETCH_DOH_ENDPOINTS.length;
    let settled = false;
    const settle = (value: string | null) => {
      if (settled) return;
      settled = true;
      for (const controller of controllers) {
        try { controller.abort(); } catch { /* ignore */ }
      }
      resolve(value);
    };
    for (const endpoint of FETCH_DOH_ENDPOINTS) {
      const controller = new AbortController();
      controllers.push(controller);
      const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      void (async () => {
        try {
          const response = await fetchFn(endpoint.url(host), {
            method: 'GET',
            headers: endpoint.headers,
            signal: controller.signal,
          });
          if (!response.ok) return null;
          const body = await response.text();
          if (body.length > MAX_DOH_BODY_BYTES) return null;
          return parseDohIpv4(body);
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      })().then((address) => {
        if (address) { settle(address); return; }
        remaining -= 1;
        if (remaining === 0) settle(null);
      });
    }
  });
}

function resolveFetchDohDeduplicated(host: string, options: FetchDohOptions): Promise<string | null> {
  if (options.fetchImpl) return resolveHostViaFetchDoh(host, options);
  const existing = inFlightFetchDoh.get(host);
  if (existing) return existing;
  const pending = resolveHostViaFetchDoh(host, options).catch(() => null).finally(() => {
    if (inFlightFetchDoh.get(host) === pending) inFlightFetchDoh.delete(host);
  });
  inFlightFetchDoh.set(host, pending);
  return pending;
}

export interface ResolveUdpServerPortableOptions {
  /** 系统 DNS 解析（原生 `getaddrinfo` / `InetAddress`），返回首条 IPv4 或 null。 */
  systemLookup: (host: string) => Promise<string | null>;
  /** 检测到 Fake-IP 时的真实解析实现（默认直连 IP DoH）。 */
  resolveReal?: (host: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  dohTimeoutMs?: number;
}

/**
 * 跨平台 STUN / 中转 UDP 服务器地址解析（移动端与 NativeTransport 共享逻辑）：
 * - 已是 IPv4/IPv6 字面量直接原样返回；
 * - 系统 DNS 返回正常地址（含局域网自建域名）直接返回，不走外部 DoH；
 * - 仅当系统 DNS 返回 Fake-IP（`198.18.0.0/15`）时，再经直连 IP 的 DoH 取回真实 IPv4；
 * - 系统解析失败或超时时返回原 `host:port`，交由底层原生引擎兜底重试。
 */
export async function resolveUdpServerPortable(
  server: string,
  options: ResolveUdpServerPortableOptions,
): Promise<string> {
  const [host, port] = splitHostPort(server);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return server;
  if (isIpv4Literal(host) || host.includes(':')) return server;
  const timeoutMs = options.timeoutMs ?? SYSTEM_LOOKUP_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  let address: string | null;
  try {
    address = await Promise.race([
      Promise.resolve(options.systemLookup(host)).catch(() => null),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (!address) return server;
  if (!isFakeIp(address)) return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
  const real = options.resolveReal
    ? await Promise.resolve(options.resolveReal(host)).catch(() => null)
    : await resolveFetchDohDeduplicated(host, { fetchImpl: options.fetchImpl, timeoutMs: options.dohTimeoutMs });
  const chosen = real && isIpv4Literal(real) && !isFakeIp(real) ? real : address;
  return chosen.includes(':') ? `[${chosen}]:${port}` : `${chosen}:${port}`;
}
