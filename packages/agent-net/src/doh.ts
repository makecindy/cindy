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

export function isFakeIp(address: string): boolean {
  if (!isIpv4Literal(address)) return false;
  const first = address.indexOf('.');
  const second = address.indexOf('.', first + 1);
  if (Number(address.slice(0, first)) !== 198) return false;
  const octet = Number(address.slice(first + 1, second));
  return octet === 18 || octet === 19;
}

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

export function parseDohIpv4All(body: string): string[] {
  let parsed: { Status?: unknown; Answer?: unknown };
  try { parsed = JSON.parse(body); } catch { return []; }
  if (parsed.Status !== 0 || !Array.isArray(parsed.Answer)) return [];
  const addresses: string[] = [];
  for (const record of parsed.Answer) {
    if (!record || typeof record !== 'object') continue;
    const { type, data } = record as { type?: unknown; data?: unknown };
    if (type === 1 && typeof data === 'string' && isIpv4Literal(data) && !isFakeIp(data) && !addresses.includes(data)) {
      addresses.push(data);
    }
  }
  return addresses;
}

export function parseDohIpv4(body: string): string | null {
  return parseDohIpv4All(body)[0] ?? null;
}

export function selectRelayServerAddress(
  current: string | null,
  candidates: readonly string[],
  preferAlternate = false,
): string | null {
  if (candidates.length === 0) return null;
  if (current === null || !candidates.includes(current)) return candidates[0] ?? null;
  if (!preferAlternate) return current;
  return candidates.find((addr) => addr !== current) ?? current;
}

export interface FetchDohOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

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
        try { controller.abort(); } catch { }
      }
      resolve(value);
    };
    for (const endpoint of FETCH_DOH_ENDPOINTS) {
      const controller = new AbortController();
      controllers.push(controller);
      const timer = setTimeout(() => {
        try { controller.abort(); } catch { }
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
  systemLookup: (host: string) => Promise<string | null>;
  resolveReal?: (host: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  dohTimeoutMs?: number;
}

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
