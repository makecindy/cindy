import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER, type WebTunnelRequest } from '@cindy/device-link';
import { connectLoopback } from '../connectLoopback.js';
import { createWebGateways, WebGatewayError, type WebGateways } from '../webGateway.js';
import { createPluginPreviewAddresses, type PluginPreviewAddresses } from '../pluginPreviewAddresses.js';
import { createWebTunnelTarget, type WebTunnelTarget } from '../webTunnelTarget.js';

const DEVICE = 'studio-0011223344556677';
const TASK = 'task-1';

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

let site: http.Server;
let siteUrl: string;
let handler: http.RequestListener;
let target: WebTunnelTarget;
let gateways: WebGateways;
let owner: string | null;
let controlEnabled: boolean;
let targetAnswers: boolean;
let mentioned: boolean;
let isolated: boolean;
let linkClosed: Array<() => void>;
let requests: WebTunnelRequest[];
let clock: number;
let previews: PluginPreviewAddresses;

beforeEach(async () => {
  owner = 'account-1';
  controlEnabled = true;
  targetAnswers = true;
  mentioned = true;
  isolated = true;
  linkClosed = [];
  requests = [];
  clock = 0;
  previews = createPluginPreviewAddresses();
  handler = (_req, res) => res.end('hello');
  site = http.createServer((req, res) => handler(req, res));
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  siteUrl = `http://localhost:${(site.address() as AddressInfo).port}`;
  const log = { info() {}, warn() {} };
  target = createWebTunnelTarget({
    task: async () => ({ open: true, runsElsewhere: false }),
    mentions: async () => mentioned,
    preview: (sessionId, address) => previews.find(sessionId, address),
    ownPort: () => false,
    relayed: () => false,
    connect: connectLoopback,
    log,
  });
  gateways = createWebGateways({
    owner: () => owner,
    assertTarget: () => { if (!controlEnabled) throw new Error('control disabled'); },
    invoke: async (_deviceId, request) => {
      requests.push(request);
      if (!targetAnswers) return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not allowed' } };
      try {
        return { ok: true, result: await target.handle('laptop', request) };
      } catch (error) {
        return { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } };
      }
    },
    onLinkClosed: (_deviceId, listener) => {
      linkClosed.push(listener);
      return () => { linkClosed = linkClosed.filter((entry) => entry !== listener); };
    },
    resolvesToLoopback: async () => isolated,
    page: (kind) => ({ title: `<${kind}>`, body: 'body' }),
    now: () => clock,
    log,
  });
});

afterEach(() => {
  gateways.closeAll();
  target.closeAll();
  site.closeAllConnections();
  site.close();
});

function request(url: string, options: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {}): Promise<Reply> {
  const { port, host, pathname, search } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathname + search, method: options.method ?? 'GET', agent: false,
      headers: { Host: host, ...options.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

async function openPage(path = '/', sessionId = TASK, pluginPreview?: true) {
  const { url } = await gateways.open({ deviceId: DEVICE, sessionId, url: siteUrl + path, pluginPreview });
  const entry = await request(url);
  const cookie = entry.headers['set-cookie']![0]!.split(';')[0]!;
  return { url, entry, cookie, origin: new URL(url).origin, landing: entry.headers.location! };
}

it('opens the clicked address through a one-time entry on this computer', async () => {
  const page = await openPage('/app?tab=1#top');
  expect(page.entry.status).toBe(302);
  expect(page.entry.headers['set-cookie']![0]).toMatch(/HttpOnly; SameSite=Strict; Path=\/$/);
  expect(page.landing).toBe(`${page.origin}/app?tab=1#top`);
  expect(new URL(page.origin).hostname).toMatch(/^cindy-[0-9a-f]{16}\.localhost$/);
  await expect(request(`${page.origin}/app`, { headers: { Cookie: page.cookie } })).resolves.toMatchObject({ status: 200, body: 'hello' });
  await expect(request(page.url)).resolves.toMatchObject({ status: 410 });
});

it('issues distinct signed cookies for repeated entries and binds them to their gateway', async () => {
  const first = await openPage();
  const second = await openPage('/again');
  const other = await openPage('/', 'task-2');
  expect(second.origin).toBe(first.origin);
  const [name, value] = first.cookie.split('=');
  const [nonce, signature] = value!.split('.');
  const [nextNonce, nextSignature] = second.cookie.split('=')[1]!.split('.');
  expect(nonce !== nextNonce && signature !== nextSignature).toBe(true);
  for (const cookie of [first.cookie, second.cookie]) {
    await expect(request(first.origin, { headers: { Cookie: cookie } })).resolves.toMatchObject({ status: 200 });
  }
  for (const cookie of [
    `${name}=${nonce}.${nextSignature}`,
    `${name}=${nextNonce}.${signature}`,
    `${name}=${other.cookie.split('=')[1]}`,
  ]) {
    await expect(request(first.origin, { headers: { Cookie: cookie } })).resolves.toMatchObject({ status: 403 });
  }
});

it('refuses other sites, other host names, forged origins and requests without the entry cookie', async () => {
  let reached = 0;
  handler = (_req, res) => { reached += 1; res.end(); };
  const { origin, cookie } = await openPage();
  const attempts: http.OutgoingHttpHeaders[] = [
    {},
    { Cookie: `${cookie}0` },
    { Cookie: cookie, Host: `127.0.0.1:${new URL(origin).port}` },
    { Cookie: cookie, Host: 'attacker.example' },
    { Cookie: cookie, Origin: 'https://attacker.example' },
    { Cookie: cookie, Origin: 'null' },
    { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
    { Cookie: cookie, 'Sec-Fetch-Site': 'same-site' },
  ];
  for (const headers of attempts) await expect(request(origin, { headers }), JSON.stringify(headers)).resolves.toMatchObject({ status: 403 });
  expect(reached).toBe(0);
});

it('sends the site its own host, origin and cookies, and streams uploads', async () => {
  let seen: { headers: http.IncomingHttpHeaders; body: string; method?: string } | undefined;
  handler = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen = { headers: req.headers, method: req.method, body: Buffer.concat(chunks).toString() };
      res.setHeader('Set-Cookie', ['sid=1; Domain=localhost; Path=/', 'theme=dark']);
      res.setHeader('Strict-Transport-Security', 'max-age=1');
      res.end('saved');
    });
  };
  const { origin, cookie } = await openPage();
  const body = 'x'.repeat(200_000);
  const reply = await request(`${origin}/save`, {
    method: 'POST', body, headers: { Cookie: `${cookie}; sid=9`, Origin: origin, Referer: `${origin}/form`, 'Sec-Fetch-Site': 'same-origin' },
  });
  expect(reply).toMatchObject({ status: 200, body: 'saved' });
  expect(reply.headers['set-cookie']).toEqual(['sid=1; Path=/', 'theme=dark']);
  expect(reply.headers['strict-transport-security']).toBeUndefined();
  expect(seen?.method).toBe('POST');
  expect(seen?.body.length).toBe(body.length);
  expect(seen?.headers).toMatchObject({ host: new URL(siteUrl).host, origin: siteUrl, referer: `${siteUrl}/form`, cookie: 'sid=9' });
});

it('isolates same-name cookies across local sites and fallback gateways, including logout', async () => {
  isolated = false;
  handler = (req, res) => {
    if (req.url === '/login') res.setHeader('Set-Cookie', [
      'sid=remote==; Domain=localhost; Path=/; HttpOnly; SameSite=Lax',
      '__Host-pref=dark; Secure; Path=/',
    ]);
    if (req.url === '/logout') res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
    res.end(req.headers.cookie ?? '');
  };
  const first = await openPage();
  const second = await openPage('/', 'task-2');
  expect(new URL(first.origin).hostname).toBe('127.0.0.1');
  const local = 'sid=local; other_app=private';
  const visit = (page: typeof first, path: string, extra = '') => request(page.origin + path, {
    headers: { Cookie: [page.cookie, local, extra].filter(Boolean).join('; ') },
  });
  const login = await visit(first, '/login');
  expect(login.body).toBe('');
  const [sid, pref] = login.headers['set-cookie']!;
  expect(sid).toMatch(/^[^=]+?=remote==; Path=\/; HttpOnly; SameSite=Lax$/);
  expect(sid).not.toMatch(/^sid=/);
  expect(pref).toMatch(/^__Host-[^=]+=dark; Secure; Path=\/$/);
  const stored = [sid, pref].map((value) => value!.split(';')[0]).join('; ');
  expect((await visit(first, '/')).body).toBe('');
  expect((await visit(first, '/', stored)).body).toBe('sid=remote==; __Host-pref=dark');
  const other = await visit(second, '/login', stored);
  expect(other.body).toBe('');
  expect(other.headers['set-cookie']![0]).not.toBe(sid);
  expect((await visit(second, '/', stored)).body).toBe('');
  const logout = await visit(first, '/logout', stored);
  expect(logout.headers['set-cookie']).toEqual([`${sid!.split('=')[0]}=; Path=/; Max-Age=0`]);
});

it('keeps near-limit fallback cookies within the browser budget and never combines different updates', async () => {
  isolated = false;
  const name = '__Host-layout';
  const large = 'x'.repeat(4096 - name.length - 2) + '==';
  handler = (req, res) => {
    if (req.url === '/set') res.setHeader('Set-Cookie', `${name}=${large}; Domain=localhost; Path=/; Secure; HttpOnly`);
    if (req.url === '/rotate') res.setHeader('Set-Cookie', `${name}=${'z'.repeat(large.length)}; Path=/; Secure; HttpOnly`);
    if (req.url === '/shrink') res.setHeader('Set-Cookie', `${name}=small; Path=/; Secure; HttpOnly; Max-Age=600`);
    if (req.url === '/invalid') res.setHeader('Set-Cookie', `${name}=${large}x; Path=/; Secure; HttpOnly`);
    if (req.url === '/clear') res.setHeader('Set-Cookie', `${name}=; Path=/; Secure; HttpOnly; Max-Age=0`);
    res.end(req.headers.cookie ?? '');
  };
  const page = await openPage();
  const visit = (path: string, stored: string[] = []) => request(page.origin + path, {
    headers: { Cookie: [page.cookie, ...stored].join('; ') },
  });
  const read = async (path: string) => {
    const headers = (await visit(path)).headers['set-cookie']!;
    for (const header of headers) {
      expect(header).toMatch(/^__Host-[^=]+=.*; Path=\/; Secure; HttpOnly$/);
      expect(Buffer.byteLength(header.split(';')[0]!) - 1).toBeLessThanOrEqual(4096);
    }
    return headers.map((header) => header.split(';')[0]!);
  };
  const first = await read('/set');
  expect(first).toHaveLength(2);
  expect((await visit('/', [...first].reverse())).body).toBe(`${name}=${large}`);
  const next = await read('/rotate');
  expect((await visit('/', [first[0]!, next[1]!])).body).toBe('');
  expect((await visit('/', [next[0]!])).body).toBe('');
  expect((await visit('/', [first[1]!])).body).toBe('');
  const short = (await visit('/shrink')).headers['set-cookie']!;
  expect(short[0]).toBe(`${first[0]!.split('=')[0]}=small; Path=/; Secure; HttpOnly; Max-Age=600`);
  expect(short[1]).toBe(`${first[1]!.split('=')[0]}=; Path=/; Secure; HttpOnly; Max-Age=0`);
  expect((await visit('/', [short[0]!.split(';')[0]!, next[1]!])).body).toBe(`${name}=small`);
  expect((await visit('/invalid')).headers['set-cookie']).toBeUndefined();
  const cleared = (await visit('/clear')).headers['set-cookie']!;
  expect(cleared.map((part) => part.split('=')[0])).toEqual(first.map((part) => part.split('=')[0]));
  for (const part of cleared) expect(part).toContain('Max-Age=0');
});

it('accepts the extra request bytes of several split fallback cookies before restoring them', async () => {
  isolated = false;
  const preferences = ['grid', 'tabs', 'menu', 'view'].map((name, index) =>
    `${name}=${'p'.repeat(4096 - name.length - (index === 3 ? 256 : 0))}`);
  const original = preferences.join('; ');
  handler = (req, res) => {
    if (req.url === '/first') res.setHeader('Set-Cookie', preferences.slice(0, 2));
    if (req.url === '/second') res.setHeader('Set-Cookie', preferences.slice(2));
    res.end(req.headers.cookie === original ? 'restored' : 'other');
  };
  const { origin, cookie } = await openPage();
  const stored = [cookie];
  for (const path of ['/first', '/second']) {
    const reply = await request(origin + path, { headers: { Cookie: stored.join('; ') } });
    stored.push(...reply.headers['set-cookie']!.map((header) => header.split(';')[0]!));
  }
  const encoded = stored.join('; ');
  expect(Buffer.byteLength(original)).toBeLessThan(http.maxHeaderSize);
  expect(Buffer.byteLength(encoded)).toBeGreaterThan(http.maxHeaderSize);
  const reply = await request(origin + '/settings', { headers: { Cookie: encoded } });
  expect(reply.status).toBe(200);
  expect(reply.body).toBe('restored');
});

it('follows redirects on the same server and stops those to another local port', async () => {
  handler = (req, res) => {
    const to = new URL(req.url!, siteUrl).searchParams.get('to')!;
    res.writeHead(302, { Location: to });
    res.end();
  };
  const { origin, cookie } = await openPage();
  const go = (to: string) => request(`${origin}/go?to=${encodeURIComponent(to)}`, { headers: { Cookie: cookie } });
  expect((await go('/login?next=1')).headers.location).toBe(`${origin}/login?next=1`);
  expect((await go(`${siteUrl.replace('localhost', '127.0.0.1')}/home`)).headers.location).toBe(`${origin}/home`);
  expect((await go('https://example.com/sso')).headers.location).toBe('https://example.com/sso');
  for (const to of ['http://localhost:1/', 'http://127.0.0.1:1/', 'http://[::1]:1/', 'http://x.localhost:1/']) {
    const reply = await go(to);
    expect([reply.status, reply.headers.location]).toEqual([502, undefined]);
    expect(reply.body).toContain('&#60;moved&#62;');
  }
});

it('carries WebSocket traffic both ways and only from the page itself', async () => {
  site.on('upgrade', (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Origin: ${req.headers.origin}\r\n\r\n`);
    socket.on('data', (chunk: Buffer) => socket.write(`echo:${chunk}`));
    socket.on('error', () => undefined);
  });
  const { origin, cookie } = await openPage();
  const { port, host } = new URL(origin);
  const dial = async (from: string | null) => {
    const socket = net.connect(Number(port), '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(`GET /hmr HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: ${cookie}\r\n${from ? `Origin: ${from}\r\n` : ''}\r\n`);
    const [first] = await once(socket, 'data') as [Buffer];
    return { socket, first: first.toString() };
  };
  const page = await dial(origin);
  expect(page.first).toMatch(/^HTTP\/1\.1 101 /);
  expect(page.first).toContain(`X-Origin: ${siteUrl}`);
  page.socket.write('ping');
  expect(String((await once(page.socket, 'data'))[0])).toBe('echo:ping');
  for (const from of ['https://attacker.example', null]) {
    const refused = await dial(from);
    expect(refused.first).toMatch(/^HTTP\/1\.1 403 /);
    refused.socket.destroy();
  }
  const closed = once(page.socket, 'close');
  linkClosed.forEach((listener) => listener());
  await closed;
});

it.each<[string, () => void]>([
  ['the link closes', () => linkClosed.forEach((listener) => listener())],
  ['the account changes', () => { owner = 'account-2'; }],
  ['control of the device is turned off', () => { controlEnabled = false; }],
  ['the other computer ends access', () => target.closeAll()],
])('shows a closed page once %s', async (_name, end) => {
  const { origin, cookie } = await openPage();
  end();
  const reply = await request(origin, { headers: { Cookie: cookie, 'Sec-Fetch-Dest': 'document' } });
  expect(reply.status).toBe(410);
  expect(reply.body).toContain('&#60;expired&#62;');
  expect(gateways.openCount()).toBe(0);
});

it('reports a stopped web service without closing the page', async () => {
  const { origin, cookie } = await openPage();
  site.closeAllConnections();
  await new Promise((resolve) => { site.close(resolve); });
  const reply = await request(origin, { headers: { Cookie: cookie } });
  expect(reply.status).toBe(502);
  expect(reply.body).toContain('&#60;unreachable&#62;');
  expect(gateways.openCount()).toBe(1);
});

it('reuses the page of the same address and replaces the oldest beyond the limit', async () => {
  const first = await openPage();
  clock += 1;
  expect((await openPage('/again')).origin).toBe(first.origin);
  for (let n = 0; n < WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER; n += 1) {
    clock += 1;
    await openPage('/', `other-${n}`);
  }
  expect(gateways.openCount()).toBe(WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER);
  await expect(request(first.origin, { headers: { Cookie: first.cookie } })).resolves.toMatchObject({ status: 410 });
  expect(target.portCount()).toBe(WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER);
});

it('tells an older computer, a wrong address and a refused task apart', async () => {
  const failure = (raw: unknown) => gateways.open(raw).then(() => null, (error: WebGatewayError) => error.code);
  await expect(failure({ deviceId: DEVICE, sessionId: TASK, url: 'http://192.0.2.10:80/' })).resolves.toBe('INVALID_TARGET');
  await expect(failure(null)).resolves.toBe('INVALID_TARGET');
  expect(requests).toEqual([]);
  targetAnswers = false;
  await expect(failure({ deviceId: DEVICE, sessionId: TASK, url: siteUrl })).resolves.toBe('CHANNEL_NOT_ALLOWED');
  owner = null;
  await expect(failure({ deviceId: DEVICE, sessionId: TASK, url: siteUrl })).resolves.toBe('WEB_TUNNEL_UNAVAILABLE');
  expect(gateways.openCount()).toBe(0);
});

describe('a plugin preview', () => {
  const sites: http.Server[] = [];
  let enabled: boolean;

  beforeEach(() => { enabled = true; });
  afterEach(() => {
    for (const server of sites.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  async function openLinked(path = '/studio', also: string[] = []) {
    const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
    const content = http.createServer((req, res) => {
      seen.push({ url: req.url!, headers: req.headers });
      if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Referrer-Policy', 'unsafe-url');
      res.end('game');
    });
    content.listen(0, '127.0.0.1');
    await once(content, 'listening');
    sites.push(content);
    const contentUrl = `http://127.0.0.1:${(content.address() as AddressInfo).port}`;
    previews.note({ sessionId: TASK, url: siteUrl + path, linkedOrigins: [contentUrl, ...also], isCurrent: () => enabled });
    const opened = await gateways.open({ deviceId: DEVICE, sessionId: TASK, url: siteUrl + path, pluginPreview: true });
    const entry = await request(opened.url);
    const cookie = entry.headers['set-cookie']![0]!.split(';')[0]!;
    const { origin } = new URL(opened.url);
    const linked = async () => JSON.parse((await visit(origin, cookie, '/origins')).body) as Record<string, string>;
    return { ...opened, origin, cookie, contentUrl, seen, linked };
  }

  const visit = (origin: string, cookie: string, path: string) => request(origin + path, { headers: { Cookie: cookie } });

  beforeEach(() => {
    handler = (req, res) => {
      if (req.url === '/origins') return res.end(req.headers['x-cindy-linked-origins'] ?? '{}');
      return res.end('studio');
    };
  });

  it('opens every address on this computer and tells each server which addresses the page uses', async () => {
    isolated = false;
    const page = await openLinked('/studio?game=1#look');
    expect(page.pageUrl).toBe(`${page.origin}/studio?game=1#look`);
    const origins = await page.linked();
    expect(Object.keys(origins)).toEqual([siteUrl, page.contentUrl]);
    expect(origins[siteUrl]).toBe(page.origin);
    const game = origins[page.contentUrl]!;
    expect(new URL(game).hostname).toMatch(/^cindy-[0-9a-f]{16}\.localhost$/);
    expect(game).not.toBe(page.origin);
    await expect(request(`${game}/index.html`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).resolves.toMatchObject({ status: 200, body: 'game' });
    expect((await request(`${game}/index.html`)).headers['referrer-policy']).toBe('no-referrer');
    expect((await visit(page.origin, page.cookie, '/studio')).headers['referrer-policy']).toBe('no-referrer');
    expect(page.seen[0]!.headers).toMatchObject({ host: new URL(page.contentUrl).host, 'x-cindy-linked-origins': JSON.stringify(origins) });
  });

  it('lets the sandboxed game and the page read embedded files, and nobody else', async () => {
    const page = await openLinked();
    const game = (await page.linked())[page.contentUrl]!;
    const load = (headers: http.OutgoingHttpHeaders) => request(`${game}/pack.json`, { headers });
    expect((await load({ Origin: 'null' })).headers['access-control-allow-origin']).toBe('null');
    const fromPage = await load({ Origin: page.origin, 'X-Cindy-Linked-Origins': '{"forged":"1"}' });
    expect(fromPage.headers['access-control-allow-origin']).toBe(page.origin);
    expect(page.seen.at(-1)!.headers.origin).toBe(siteUrl);
    expect(page.seen.at(-1)!.headers['x-cindy-linked-origins']).not.toContain('forged');
    const reached = page.seen.length;
    for (const headers of [
      { Origin: 'https://attacker.example' },
      { Host: `127.0.0.1:${new URL(game).port}` },
      { Host: `localhost:${new URL(game).port}` },
    ]) await expect(load(headers), JSON.stringify(headers)).resolves.toMatchObject({ status: 403 });
    expect(page.seen).toHaveLength(reached);
    await expect(request(page.origin, { headers: { Origin: 'null', Cookie: page.cookie } })).resolves.toMatchObject({ status: 403 });
    await expect(request(page.origin)).resolves.toMatchObject({ status: 403 });
  });

  it('follows redirects between its own addresses and still stops the others', async () => {
    let to = '';
    handler = (req, res) => {
      if (req.url === '/origins') return res.end(req.headers['x-cindy-linked-origins']);
      return res.writeHead(302, { Location: to }).end();
    };
    const page = await openLinked();
    const game = (await page.linked())[page.contentUrl]!;
    to = `${page.contentUrl}/feed?game=1`;
    expect((await visit(page.origin, page.cookie, '/feed')).headers).toMatchObject({
      location: `${game}/feed?game=1`,
      'referrer-policy': 'no-referrer',
    });
    to = 'http://127.0.0.1:1/';
    expect((await visit(page.origin, page.cookie, '/feed')).status).toBe(502);
  });

  it('follows a redirect to another name on the same port instead of looping back', async () => {
    const feed = siteUrl.replace('localhost', '127.0.0.1');
    handler = (req, res) => {
      if (req.url === '/origins') return res.end(req.headers['x-cindy-linked-origins']);
      if (req.headers.host!.startsWith('localhost')) return res.writeHead(302, { Location: feed + req.url }).end();
      return res.end('feed');
    };
    const page = await openLinked('/studio', [feed]);
    const { location } = (await visit(page.origin, page.cookie, '/feed?game=1')).headers;
    expect(location).toBe(`${(await page.linked())[feed]}/feed?game=1`);
    await expect(request(location!)).resolves.toMatchObject({ status: 200, body: 'feed' });
  });

  it.each([
    ['a single origin', false],
    ['linked origins', true],
  ] as const)('recovers a preview with %s after the connection drops and returns', async (_label, linked) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: reload\n\n');
    };
    if (!linked) previews.note({ sessionId: TASK, url: siteUrl, linkedOrigins: [], isCurrent: () => enabled });
    const page = linked ? await openLinked() : await openPage('/', TASK, true);
    const listen = () => new Promise<{ first: string; closed: Promise<unknown> }>((resolve, reject) => {
      const { port, host } = new URL(page.origin);
      const req = http.get({ host: '127.0.0.1', port, path: '/events', agent: false, headers: { Host: host, Cookie: page.cookie, Accept: 'text/event-stream' } }, (res) => {
        const closed = new Promise((done) => res.once('close', done));
        res.on('error', () => undefined);
        res.once('data', (chunk: Buffer) => resolve({ first: chunk.toString(), closed }));
      });
      req.on('error', reject);
    });
    const events = await listen();
    expect(events.first).toBe('event: reload\n\n');
    linkClosed.forEach((listener) => listener());
    target.closeAll();
    await events.closed;
    targetAnswers = false;
    await expect(listen()).rejects.toThrow();
    await expect(visit(page.origin, page.cookie, '/')).resolves.toMatchObject({ status: 502 });
    requests = [];
    targetAnswers = true;
    expect((await listen()).first).toBe('event: reload\n\n');
    expect(requests.filter(({ action }) => action === 'authorize')).toEqual([
      { action: 'authorize', sessionId: TASK, host: 'localhost', port: Number(new URL(siteUrl).port), pluginPreview: true },
    ]);
    expect(gateways.openCount()).toBe(linked ? 2 : 1);
  });

  it('keeps the same addresses when reopened, so an open page is not reloaded', async () => {
    const first = await openLinked();
    const before = await first.linked();
    const again = await gateways.open({ deviceId: DEVICE, sessionId: TASK, url: `${siteUrl}/studio`, pluginPreview: true });
    expect(again.pageUrl).toBe(first.pageUrl);
    expect(again.url).not.toBe(first.url);
    expect(await first.linked()).toEqual(before);
    expect(gateways.openCount()).toBe(2);
  });

  it('asks for access again when the other computer reclaimed an idle address', async () => {
    const page = await openLinked();
    const game = (await page.linked())[page.contentUrl]!;
    target.closeAll();
    requests = [];
    await expect(request(`${game}/late.js`)).resolves.toMatchObject({ status: 200 });
    expect(requests.map(({ action }) => action)).toContain('authorize');
    await expect(visit(page.origin, page.cookie, '/')).resolves.toMatchObject({ status: 200, body: 'studio' });
  });

  it('ends all addresses together once the plugin is turned off', async () => {
    const page = await openLinked();
    const game = (await page.linked())[page.contentUrl]!;
    enabled = false;
    mentioned = false;
    target.closeAll();
    expect(previews.find(TASK, { host: '127.0.0.1', port: Number(new URL(page.contentUrl).port) })).toBeNull();
    await expect(request(game)).resolves.toMatchObject({ status: 410 });
    await expect(visit(page.origin, page.cookie, '/')).resolves.toMatchObject({ status: 410 });
    expect(gateways.openCount()).toBe(0);
  });
});
