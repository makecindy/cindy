import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  WEB_TUNNEL_IDLE_MS,
  WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER,
  parseWebTunnelAuthorizeReply,
  webTunnelAddress,
  webTunnelErrorCode,
  webTunnelOrigin,
  type WebTunnelAddress,
  type WebTunnelAuthorizeReply,
  type WebTunnelErrorCode,
  type WebTunnelRequest,
} from '@cindy/device-link';
import type { RemoteWebPage, RemoteWebPageTarget } from '../../shared/remoteWebPage.js';
import { TunnelSocket } from './tunnelSocket.js';
import { createWebProxy } from './webProxy.js';

const OPEN_PATH = '/__cindy/open/';
const TOKEN_MS = 60_000;
const SWEEP_MS = 30_000;
const EXPIRED_PAGE_MS = 5 * 60_000;
const FALLBACK_COOKIE_HEADER_RESERVE_BYTES = 8 * 1024;
const ID = /^[A-Za-z0-9._:-]{1,256}$/;
const ENDED = new Set<WebTunnelErrorCode>([
  'WEB_TUNNEL_CLOSED', 'WEB_TUNNEL_NOT_IN_TASK', 'WEB_TUNNEL_TASK_UNAVAILABLE', 'WEB_TUNNEL_PORT_BLOCKED', 'WEB_TUNNEL_RUNS_ELSEWHERE', 'WEB_TUNNEL_UNAVAILABLE',
]);

type InvokeResult = { ok: true; result: unknown } | { ok: false; error?: { code: string; message?: string } };
export type WebGatewayPage = 'expired' | 'unreachable' | 'moved';

export class WebGatewayError extends Error {
  constructor(readonly code: WebTunnelErrorCode | 'CHANNEL_NOT_ALLOWED' | 'INVALID_TARGET' | 'LINK_FAILED', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WebGatewayError';
  }
}

export interface WebGatewayPorts {
  owner(): string | null;
  assertTarget(deviceId: string): void;
  invoke(deviceId: string, request: WebTunnelRequest): Promise<InvokeResult>;
  onLinkClosed(deviceId: string, listener: () => void): () => void;
  resolvesToLoopback(hostname: string): Promise<boolean>;
  page(kind: WebGatewayPage): { title: string; body: string };
  now?(): number;
  log: { info(message: string): void; warn(message: string): void };
}

interface Gateway {
  key: string;
  deviceId: string;
  origin: string;
  lastUsed: number;
  grant(): string;
  setGrant(grantId: string): void;
  issue(path: string): RemoteWebPage;
  end(reason: string, releaseGrant?: boolean): Promise<void>;
}

interface LinkedPages {
  origins: Map<string, string>;
  members: Gateway[];
}

interface GatewayStart {
  key: string;
  owner: string;
  deviceId: string;
  sessionId: string;
  address: WebTunnelAddress;
  grantId: string;
  pluginPreview: boolean;
  linked?: { pages: LinkedPages; embedded: boolean };
}

function parseTarget(raw: unknown): { deviceId: string; sessionId: string; address: WebTunnelAddress; path: string; pluginPreview: boolean } {
  const value = raw as Partial<RemoteWebPageTarget> | null;
  const address = webTunnelAddress(value?.url);
  if (!value || !address || ![value.deviceId, value.sessionId].every((id) => typeof id === 'string' && ID.test(id)))
    throw new WebGatewayError('INVALID_TARGET', 'not a local web address of a remote task');
  const url = new URL(value.url!);
  return { deviceId: value.deviceId!, sessionId: value.sessionId!, address, path: url.pathname + url.search + url.hash, pluginPreview: value.pluginPreview === true };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function pageHtml(page: { title: string; body: string }): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(page.title)}</title><style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:14px;line-height:1.5;color:CanvasText;background:Canvas}
    main{max-width:320px;padding:24px;text-align:center}
    h1{font-size:15px;font-weight:600;margin:0 0 6px}
    p{margin:0;opacity:.68}
  </style></head><body><main><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.body)}</p></main></body></html>`;
}

function createGatewayCookie() {
  const name = `cindy_web_${randomBytes(6).toString('hex')}`;
  const key = randomBytes(32);
  const sign = (nonce: string) => createHmac('sha256', key).update(nonce).digest();
  return {
    name,
    issue() {
      const nonce = randomBytes(16).toString('hex');
      return `${name}=${nonce}.${sign(nonce).toString('hex')}; HttpOnly; SameSite=Strict; Path=/`;
    },
    matches(pair: string) {
      if (!pair.startsWith(`${name}=`)) return false;
      const match = /^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(pair.slice(name.length + 1));
      return match !== null && timingSafeEqual(sign(match[1]!), Buffer.from(match[2]!, 'hex'));
    },
  };
}

export type WebGateways = ReturnType<typeof createWebGateways>;

export function createWebGateways(ports: WebGatewayPorts) {
  const now = () => ports.now?.() ?? Date.now();
  const gateways = new Map<string, Gateway>();
  const starting = new Map<string, Promise<Gateway>>();

  async function call(deviceId: string, request: WebTunnelRequest): Promise<unknown> {
    const reply = await ports.invoke(deviceId, request);
    if (reply.ok) return reply.result;
    const message = reply.error?.message ?? '';
    const code = webTunnelErrorCode(message);
    if (code) throw new WebGatewayError(code, `[${code}]`);
    if (reply.error?.code === 'CHANNEL_NOT_ALLOWED') throw new WebGatewayError('CHANNEL_NOT_ALLOWED', 'the other computer does not offer web pages');
    throw new WebGatewayError('LINK_FAILED', reply.error?.code ?? 'failed');
  }

  const pagesOf = (deviceId: string) =>
    [...gateways.values()].filter((gateway) => gateway.deviceId === deviceId).sort((a, b) => a.lastUsed - b.lastUsed);

  async function authorize(deviceId: string, sessionId: string, address: WebTunnelAddress, pluginPreview: boolean): Promise<WebTunnelAuthorizeReply> {
    const request: WebTunnelRequest = {
      action: 'authorize', sessionId, ...address, ...(pluginPreview ? { pluginPreview: true as const } : {}),
    };
    const reply = parseWebTunnelAuthorizeReply(await call(deviceId, request).catch(async (error: unknown) => {
      const oldest = pagesOf(deviceId)[0];
      if (!oldest || !(error instanceof WebGatewayError) || error.code !== 'WEB_TUNNEL_LIMIT') throw error;
      await oldest.end('replaced');
      return call(deviceId, request);
    }));
    if (!reply) throw new WebGatewayError('LINK_FAILED', 'unexpected authorize reply');
    if (pluginPreview && !reply.linkedOrigins) {
      throw new WebGatewayError('CHANNEL_NOT_ALLOWED', 'the other computer does not offer plugin previews');
    }
    return reply;
  }

  async function start({ key, owner, deviceId, sessionId, address, grantId: firstGrant, pluginPreview, linked }: GatewayStart): Promise<Gateway> {
    const cookie = createGatewayCookie();
    const tokens = new Map<string, { path: string; expires: number }>();
    const upgraded = new Set<Duplex>();
    const tunnels = new Set<TunnelSocket>();
    const remoteOrigin = webTunnelOrigin(address);
    const name = `cindy-${randomBytes(8).toString('hex')}.localhost`;
    const isolatedCookies = linked !== undefined || await ports.resolvesToLoopback(name).catch(() => false);
    let grantId = firstGrant;
    let renewing: Promise<string> | null = null;
    let ended = false;
    let offLinkClosed: () => void = () => undefined;
    let sweep: ReturnType<typeof setInterval> | undefined;

    const touch = () => { gateway.lastUsed = now(); };
    const current = () => {
      if (ended) return false;
      try {
        if (ports.owner() !== owner) throw new Error('owner changed');
        ports.assertTarget(deviceId);
        return true;
      } catch {
        void gateway.end('access-ended');
        return false;
      }
    };

    const renewGrant = (stale: string): Promise<string> => {
      if (grantId !== stale) return Promise.resolve(grantId);
      renewing ??= authorize(deviceId, sessionId, address, pluginPreview)
        .then((reply) => { grantId = reply.grantId; return grantId; })
        .finally(() => { renewing = null; });
      return renewing;
    };

    const send = async (request: WebTunnelRequest): Promise<unknown> => {
      try {
        return await call(deviceId, request);
      } catch (error) {
        if (!pluginPreview || request.action !== 'open' || !(error instanceof WebGatewayError) || error.code !== 'WEB_TUNNEL_CLOSED') throw error;
        return call(deviceId, { ...request, grantId: await renewGrant(request.grantId) });
      }
    };

    const connect = () => {
      const socket = new TunnelSocket(async (request) => {
        if (request.action !== 'close' && !current()) throw new WebGatewayError('WEB_TUNNEL_CLOSED', 'the page is closed');
        try {
          return await send(request);
        } catch (error) {
          if (request.action === 'open' && error instanceof WebGatewayError && ENDED.has(error.code as WebTunnelErrorCode)) void gateway.end('ended-by-target');
          throw error;
        }
      }, grantId, touch);
      tunnels.add(socket);
      socket.once('close', () => tunnels.delete(socket));
      return socket;
    };

    const show = (kind: WebGatewayPage, status: number, req: http.IncomingMessage, res: http.ServerResponse) => {
      const navigation = ['document', 'iframe', 'frame'].includes(String(req.headers['sec-fetch-dest'] ?? 'document'));
      res.writeHead(status, { 'Cache-Control': 'no-store', ...(navigation ? { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } : {}) });
      res.end(navigation && req.method !== 'HEAD' ? pageHtml(ports.page(kind)) : undefined);
    };

    const proxy = createWebProxy(connect, () => ({
      remoteOrigin, localOrigin: gateway.origin, gatewayCookie: cookie.name, isolatedCookies,
      ...(linked ? { linkedOrigins: linked.pages.origins } : {}),
    }), {
      failed: (_error, req, res) => {
        if (ended) show('expired', 410, req, res);
        else if (pluginPreview && req.headers.accept?.includes('text/event-stream')) res.destroy();
        else show('unreachable', 502, req, res);
      },
      movedAway: (req, res) => show('moved', 502, req, res),
    });

    const hasCookie = (req: http.IncomingMessage) =>
      (req.headers.cookie ?? '').split(';').some((pair) => cookie.matches(pair.trim()));
    const sameOrigin = (req: http.IncomingMessage) => {
      if (req.headers.host !== gateway.origin.slice('http://'.length)) return false;
      if (req.headers.origin !== undefined && req.headers.origin !== gateway.origin) return false;
      const site = req.headers['sec-fetch-site'];
      return site === undefined || site === 'none' || site === 'same-origin';
    };
    const embeddedByPage = (req: http.IncomingMessage) => {
      const { host, origin } = req.headers;
      return host === gateway.origin.slice('http://'.length)
        && (origin === undefined || origin === 'null' || [...linked!.pages.origins.values()].includes(origin));
    };
    const reachable = linked?.embedded ? embeddedByPage : sameOrigin;
    const admitted = linked?.embedded ? () => true : hasCookie;

    const maxHeaderSize = http.maxHeaderSize + (isolatedCookies ? 0 : FALLBACK_COOKIE_HEADER_RESERVE_BYTES);
    const server = http.createServer({ requestTimeout: 0, maxHeaderSize }, (req, res) => {
      const deny = (status: number) => {
        res.writeHead(status, { 'Cache-Control': 'no-store' });
        res.end();
      };
      if (!reachable(req)) return deny(403);
      if (!linked?.embedded && req.url?.startsWith(OPEN_PATH)) {
        const token = req.url.slice(OPEN_PATH.length);
        const issued = tokens.get(token);
        tokens.delete(token);
        if (!issued || issued.expires < now() || !current()) return show('expired', 410, req, res);
        touch();
        res.writeHead(302, {
          Location: gateway.origin + issued.path, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Set-Cookie': cookie.issue(),
        });
        res.end();
        return;
      }
      if (!admitted(req)) return deny(403);
      if (!current()) return show('expired', 410, req, res);
      touch();
      proxy.forward(req, res);
    });
    server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => socket.destroy());
      if (!reachable(req) || req.headers.origin === undefined || !admitted(req) || !current()) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      touch();
      upgraded.add(socket);
      socket.once('close', () => upgraded.delete(socket));
      proxy.upgrade(req, socket, head);
    });

    const gateway: Gateway = {
      key,
      deviceId,
      origin: '',
      lastUsed: now(),
      grant: () => grantId,
      setGrant(next) { grantId = next; },
      issue(path) {
        for (const [token, issued] of tokens) if (issued.expires < now()) tokens.delete(token);
        const token = randomBytes(24).toString('hex');
        tokens.set(token, { path, expires: now() + TOKEN_MS });
        return { url: `${gateway.origin}${OPEN_PATH}${token}`, pageUrl: gateway.origin + path };
      },
      async end(reason, releaseGrant = true) {
        if (ended) return;
        ended = true;
        if (gateways.get(key) === gateway) gateways.delete(key);
        clearInterval(sweep);
        offLinkClosed();
        tokens.clear();
        for (const socket of [...upgraded]) socket.destroy();
        for (const tunnel of [...tunnels]) tunnel.destroy();
        proxy.close();
        const stop = setTimeout(() => {
          server.close();
          server.closeAllConnections();
        }, EXPIRED_PAGE_MS);
        stop.unref?.();
        ports.log.info(`web page of ${deviceId.slice(0, 8)} closed (${reason}); ${gateways.size} open`);
        await Promise.all((linked?.pages.members ?? []).map((member) => member.end(reason, releaseGrant)));
        if (releaseGrant && ports.owner() === owner && ![...gateways.values()].some((other) => other.grant() === grantId))
          await ports.invoke(deviceId, { action: 'release', grantId }).catch(() => undefined);
      },
    };

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', () => void gateway.end('server-failed'));
    server.unref();
    gateway.origin = `http://${isolatedCookies ? name : '127.0.0.1'}:${(server.address() as AddressInfo).port}`;
    const dropTunnels = () => { for (const tunnel of [...tunnels]) tunnel.destroy(); };
    offLinkClosed = ports.onLinkClosed(deviceId, pluginPreview ? dropTunnels : () => void gateway.end('link-closed', false));
    sweep = setInterval(() => {
      if (linked && tunnels.size) for (const member of linked.pages.members) member.lastUsed = now();
      if (current() && now() - gateway.lastUsed > WEB_TUNNEL_IDLE_MS) void gateway.end('idle');
    }, SWEEP_MS);
    sweep.unref?.();
    while (pagesOf(deviceId).length >= WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER) await pagesOf(deviceId)[0]!.end('replaced');
    gateways.set(key, gateway);
    linked?.pages.origins.set(remoteOrigin, gateway.origin);
    linked?.pages.members.push(gateway);
    ports.log.info(`web page of ${deviceId.slice(0, 8)} opened; ${gateways.size} open`);
    return gateway;
  }

  async function startLinked(page: GatewayStart, embedded: ReadonlyArray<Pick<GatewayStart, 'key' | 'address' | 'grantId'>>): Promise<Gateway> {
    const pages: LinkedPages = { origins: new Map(), members: [] };
    try {
      const gateway = await start({ ...page, linked: { pages, embedded: false } });
      for (const part of embedded) await start({ ...page, ...part, linked: { pages, embedded: true } });
      return gateway;
    } catch (error) {
      await pages.members[0]?.end('start-failed');
      throw error;
    }
  }

  async function open(raw: unknown): Promise<RemoteWebPage> {
    const target = parseTarget(raw);
    const { deviceId, sessionId, address, pluginPreview } = target;
    const owner = ports.owner();
    if (!owner) throw new WebGatewayError('WEB_TUNNEL_UNAVAILABLE', 'signed out');
    ports.assertTarget(deviceId);
    const { grantId, linkedOrigins = [] } = await authorize(deviceId, sessionId, address, pluginPreview);
    const pageKey = [owner, deviceId, sessionId, address.host, address.port, pluginPreview, ...linkedOrigins];
    const key = JSON.stringify(pageKey);
    const embedded: Array<Pick<GatewayStart, 'key' | 'address' | 'grantId'>> = [];
    for (const origin of linkedOrigins) {
      const part = webTunnelAddress(origin)!;
      embedded.push({ key: JSON.stringify([...pageKey, { embedded: origin }]), address: part, grantId: (await authorize(deviceId, sessionId, part, pluginPreview)).grantId });
    }
    let gateway = gateways.get(key);
    if (gateway) {
      gateway.setGrant(grantId);
      for (const part of embedded) gateways.get(part.key)?.setGrant(part.grantId);
    } else {
      const page: GatewayStart = { key, owner, deviceId, sessionId, address, grantId, pluginPreview };
      const run = starting.get(key)
        ?? (embedded.length ? startLinked(page, embedded) : start(page)).finally(() => starting.delete(key));
      starting.set(key, run);
      gateway = await run;
    }
    if (ports.owner() !== owner) {
      void gateway.end('access-ended');
      throw new WebGatewayError('WEB_TUNNEL_CLOSED', 'the account changed');
    }
    ports.assertTarget(deviceId);
    return gateway.issue(target.path);
  }

  return {
    open,
    closeAll(): void {
      for (const gateway of [...gateways.values()]) void gateway.end('stopped');
    },
    openCount: () => gateways.size,
  };
}
