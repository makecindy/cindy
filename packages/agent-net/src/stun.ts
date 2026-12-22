import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import type { ClientRequest } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIPv4 } from 'node:net';
import type { Address } from '@cindy/agent-net-core/node';
import { isFakeIp, parseDohIpv4, parseDohIpv4All, splitHostPort } from './doh.js';
export { classifyNatMapping, formatTransportDiagnosticsLog } from './types.js';
export { isFakeIp, parseDohIpv4, parseDohIpv4All, splitHostPort } from './doh.js';

const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const MAGIC_COOKIE = 0x2112a442;
const MAPPED_ADDRESS = 0x0001;
const XOR_MAPPED_ADDRESS = 0x0020;

const DOH_TIMEOUT_MS = 2_000;
const MAX_DOH_BODY_BYTES = 16 * 1024;
const DOH_SERVERS: ReadonlyArray<{ host: string; servername: string; path: (name: string) => string; accept?: string }> = [
  { host: '223.5.5.5', servername: 'dns.alidns.com', path: (name) => `/resolve?name=${encodeURIComponent(name)}&type=A` },
  { host: '1.1.1.1', servername: 'cloudflare-dns.com', path: (name) => `/dns-query?name=${encodeURIComponent(name)}&type=A`, accept: 'application/dns-json' },
];
const inFlightRealLookups = new Map<string, Promise<string | null>>();
const inFlightRealAllLookups = new Map<string, Promise<string[]>>();

export interface ResolveUdpHostDeps {
  systemLookup?: (host: string) => Promise<string>;
  systemLookupAll?: (host: string) => Promise<readonly string[]>;
  resolveReal?: (host: string) => Promise<string | null>;
  resolveAllReal?: (host: string) => Promise<readonly string[]>;
}

function queryOneDohAll(
  server: (typeof DOH_SERVERS)[number],
  host: string,
  timeoutMs: number,
): { promise: Promise<string[]>; cancel: () => void } {
  let req: ClientRequest | null = null;
  let timer: NodeJS.Timeout | null = null;
  let settled = false;
  let finish!: (value: string[]) => void;
  const done = (value: string[]) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    finish(value);
  };
  const promise = new Promise<string[]>((resolve) => {
    finish = resolve;
    timer = setTimeout(() => { req?.destroy(); done([]); }, timeoutMs);
    timer.unref();
    req = httpsGet({
      host: server.host,
      port: 443,
      servername: server.servername,
      path: server.path(host),
      headers: server.accept ? { accept: server.accept } : undefined,
      agent: false,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); done([]); return; }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_DOH_BODY_BYTES) { res.destroy(); done([]); return; }
        chunks.push(chunk);
      });
      res.on('end', () => done(parseDohIpv4All(Buffer.concat(chunks).toString('utf8'))));
      res.on('error', () => done([]));
    });
    req.on('error', () => done([]));
  });
  return {
    promise,
    cancel: () => { req?.destroy(); done([]); },
  };
}

function resolveAllViaDoh(host: string, timeoutMs = DOH_TIMEOUT_MS): Promise<string[]> {
  return new Promise<string[]>((resolve) => {
    const queries = DOH_SERVERS.map((server) => queryOneDohAll(server, host, timeoutMs));
    let remaining = queries.length;
    let settled = false;
    const settle = (value: string[]) => {
      if (settled) return;
      settled = true;
      for (const query of queries) query.cancel();
      resolve(value);
    };
    for (const query of queries) {
      void query.promise.then((addresses) => {
        if (addresses.length > 0) { settle(addresses); return; }
        remaining -= 1;
        if (remaining === 0) settle([]);
      });
    }
  });
}

function resolveViaDoh(host: string, timeoutMs = DOH_TIMEOUT_MS): Promise<string | null> {
  return resolveAllViaDoh(host, timeoutMs).then((addresses) => addresses[0] ?? null);
}

function resolveRealDeduplicated(host: string, resolveReal: (host: string) => Promise<string | null>): Promise<string | null> {
  const existing = inFlightRealLookups.get(host);
  if (existing) return existing;
  const pending = resolveReal(host).catch(() => null).finally(() => {
    if (inFlightRealLookups.get(host) === pending) inFlightRealLookups.delete(host);
  });
  inFlightRealLookups.set(host, pending);
  return pending;
}

function resolveAllRealDeduplicated(host: string, resolveAllReal: (host: string) => Promise<readonly string[]>): Promise<string[]> {
  const existing = inFlightRealAllLookups.get(host);
  if (existing) return existing;
  const pending = resolveAllReal(host)
    .then((list) => {
      const unique: string[] = [];
      for (const addr of list) {
        if (isIPv4(addr) && !isFakeIp(addr) && !unique.includes(addr)) unique.push(addr);
      }
      return unique;
    })
    .catch(() => [] as string[])
    .finally(() => {
      if (inFlightRealAllLookups.get(host) === pending) inFlightRealAllLookups.delete(host);
    });
  inFlightRealAllLookups.set(host, pending);
  return pending;
}

export async function resolveUdpHosts(host: string, deps: ResolveUdpHostDeps = {}): Promise<string[]> {
  if (isIPv4(host)) return [host];
  const raw = deps.systemLookupAll
    ? await deps.systemLookupAll(host)
    : deps.systemLookup
      ? [await deps.systemLookup(host)]
      : (await lookup(host, { family: 4, all: true })).map((entry) => entry.address);
  const addresses: string[] = [];
  for (const addr of raw) {
    if (isIPv4(addr) && !addresses.includes(addr)) addresses.push(addr);
  }
  if (addresses.length === 0) throw new Error(`NO_UDP_HOST_ADDRESS: ${host}`);
  if (!addresses.every((addr) => isFakeIp(addr))) return addresses.filter((addr) => !isFakeIp(addr));
  if (deps.resolveAllReal) {
    const real = await resolveAllRealDeduplicated(host, deps.resolveAllReal);
    return real.length > 0 ? real : addresses;
  }
  if (deps.resolveReal) {
    const real = await resolveRealDeduplicated(host, deps.resolveReal);
    return real && isIPv4(real) && !isFakeIp(real) ? [real] : addresses;
  }
  const real = await resolveAllRealDeduplicated(host, resolveAllViaDoh);
  return real.length > 0 ? real : addresses;
}

export async function resolveUdpHost(host: string, deps: ResolveUdpHostDeps = {}): Promise<string> {
  if (isIPv4(host)) return host;
  const address = deps.systemLookup ? await deps.systemLookup(host) : (await lookup(host, { family: 4 })).address;
  if (!isFakeIp(address)) return address;
  const real = await resolveRealDeduplicated(host, deps.resolveReal ?? resolveViaDoh);
  return real && isIPv4(real) && !isFakeIp(real) ? real : address;
}

interface Pending {
  resolve: (address: Address | null) => void;
  timer: NodeJS.Timeout;
}

export class StunClient {
  private readonly pending = new Map<string, Pending>();
  private closed = false;
  close(): void {
    this.closed = true;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve(null); }
    this.pending.clear();
  }

  constructor(
    private readonly send: (to: Address, datagram: Uint8Array) => void,
    private readonly resolveHost: (host: string) => Promise<string> = resolveUdpHost,
  ) {}

  readonly intercept = (datagram: Uint8Array): boolean => {
    const bytes = Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
    if (bytes.length < 20 || bytes.readUInt32BE(4) !== MAGIC_COOKIE) return false;
    const id = bytes.subarray(8, 20).toString('hex');
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(bytes.readUInt16BE(0) === BINDING_SUCCESS ? parseMapped(bytes) : null);
    return true;
  };

  async query(server: string, timeoutMs = 1_500): Promise<Address | null> {
    const [host, port] = splitHostPort(server);
    const address = await this.resolveHost(host);
    if (this.closed) return null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.closed) return null;
      const id = randomBytes(12);
      const request = Buffer.alloc(20);
      request.writeUInt16BE(BINDING_REQUEST, 0);
      request.writeUInt32BE(MAGIC_COOKIE, 4);
      id.copy(request, 8);
      const reply = new Promise<Address | null>((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id.toString('hex'));
          resolve(null);
        }, timeoutMs / 3);
        timer.unref();
        this.pending.set(id.toString('hex'), { resolve, timer });
      });
      try { this.send({ address, port }, request); }
      catch {
        const pending = this.pending.get(id.toString('hex'));
        if (pending) { clearTimeout(pending.timer); this.pending.delete(id.toString('hex')); pending.resolve(null); }
        return null;
      }
      const mapped = await reply;
      if (mapped) return mapped;
    }
    return null;
  }
}

function parseMapped(message: Buffer): Address | null {
  let offset = 20;
  const end = Math.min(message.length, 20 + message.readUInt16BE(2));
  let plain: Address | null = null;
  while (offset + 4 <= end) {
    const type = message.readUInt16BE(offset);
    const length = message.readUInt16BE(offset + 2);
    const value = message.subarray(offset + 4, offset + 4 + length);
    if ((type === XOR_MAPPED_ADDRESS || type === MAPPED_ADDRESS) && value.length >= 8 && value[1] === 0x01) {
      const xor = type === XOR_MAPPED_ADDRESS;
      const port = value.readUInt16BE(2) ^ (xor ? MAGIC_COOKIE >>> 16 : 0);
      const ip = value.readUInt32BE(4) ^ (xor ? MAGIC_COOKIE : 0);
      const address = { address: [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.'), port };
      if (xor) return address;
      plain = address;
    }
    offset += 4 + length + ((4 - (length % 4)) % 4);
  }
  return plain;
}
