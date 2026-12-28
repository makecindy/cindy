import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Headers } from 'undici';
import { clearManagedRequestDeltas, createAnthropicCompatProxy } from './index.js';
import { closeTestConnections, fetchOverTestConnections as fetch, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import type { ProxyOptions } from './types.js';

let timeoutOverride: number | undefined;
vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>();
  return {
    ...actual,
    request: ((options: Record<string, unknown>) => actual.request({
      ...options, ...(timeoutOverride && options.timeout ? { timeout: timeoutOverride } : {}),
    })) as typeof actual.request,
  };
});

const fixture = randomBytes(800_000).toString('base64');
const body = (marker: string, model = 'fixture-model') => JSON.stringify({ model, input: [{ text: fixture }, { text: marker }] });
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  timeoutOverride = undefined;
  while (cleanup.length) await cleanup.pop()!();
  await closeTestConnections();
  clearManagedRequestDeltas();
});

interface Call {
  wire: Buffer;
  headers: IncomingHttpHeaders;
  path: string;
}

interface Result {
  status?: number;
  result?: string;
  omitVersion?: boolean;
  drop?: 'socket' | 'headers' | 'stream';
  text?: string;
  beforeReply?: () => void;
}

async function setup(plan: Result[] = [], options: (upstream: string) => Partial<ProxyOptions> = () => ({})) {
  const bases = new Map<string, { body: Buffer; session: string }>();
  const calls: Call[] = [];
  const executed: string[] = [];
  const upgrades: IncomingHttpHeaders[] = [];
  const violations: string[] = [];
  let gatewayCredential = 'fixture-key';
  let identity: string | null = 'thread';
  const reply = (call: Call, res: ServerResponse) => {
    const { headers, wire } = call;
    const session = headers['x-delta-session'] as string;
    const delta = headers['x-delta-base'];
    const rule = plan.shift() ?? {};
    rule.beforeReply?.();
    let current = wire;
    if (Number(headers['content-length']) !== wire.length) throw new Error('wrong content-length');
    if (headers['x-delta-accept'] === '1' && !/^[A-Za-z0-9_-]{22}$/.test(session)) throw new Error('invalid session');
    if (typeof delta === 'string') {
      const { v, h, t, n, s } = JSON.parse(delta);
      const base = bases.get(v);
      if (!base || base.session !== session || JSON.stringify(Object.keys(JSON.parse(delta))) !== '["v","h","t","n","s"]'
        || delta.length > 512 || wire.subarray(0, 8).toString('hex') !== '0044454c5441310a'
        || h + t + wire.length - 8 !== n || h + t > base.body.length) throw new Error('invalid delta');
      current = Buffer.concat([base.body.subarray(0, h), wire.subarray(8), base.body.subarray(base.body.length - t)]);
      if (createHash('sha256').update(current).digest('hex') !== s) throw new Error('checksum mismatch');
    }
    const status = rule.status ?? 200;
    if (!(status === 409 && rule.result && rule.result !== 'applied')) executed.push(current.toString('utf8'));
    if (rule.drop === 'socket') { res.destroy(); return; }
    if (rule.drop === 'headers') return;
    const version = `1.${Math.floor(Date.now() / 1000) + 600}.${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
    if (!rule.omitVersion && status >= 200 && status < 300 && headers['x-delta-accept'] === '1') {
      bases.set(version, { body: current, session });
      res.setHeader('x-delta-version', version);
    }
    if (rule.result ?? delta) res.setHeader('x-delta-result', rule.result ?? 'applied');
    res.setHeader('x-delta-unknown', 'hidden');
    if (rule.drop === 'stream') {
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      res.write('event: response.created\ndata: {}\n\n', () => res.destroy());
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(rule.text ?? '{"ok":true}');
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const call = { wire: Buffer.concat(chunks), headers: req.headers, path: req.url ?? '/' };
        calls.push(call);
        reply(call, res);
      } catch (error) {
        violations.push(String(error));
        res.writeHead(500);
        res.end();
      }
    });
  });
  server.on('upgrade', (req, socket) => {
    upgrades.push(req.headers);
    socket.end('HTTP/1.1 400 Bad Request\r\nx-delta-version: hidden\r\n\r\n');
  });
  const port = await listenOnAvailableLoopbackPort(server);
  cleanup.push(() => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const upstream = `http://127.0.0.1:${port}`;
  const proxy = await createAnthropicCompatProxy({
    upstream,
    transformRequest: [],
    resolveWebSocketUpstream: () => upstream,
    resolveDeltaContext: () => identity ? { endpoint: upstream, gateway: upstream, identity, credential: gatewayCredential } : null,
    ...options(upstream),
  });
  cleanup.push(async () => {
    await proxy.dispose();
    expect(violations).toEqual([]);
  });
  const post = (requestBody: string, headers: Record<string, string> = {}, path = '/v1/responses') =>
    fetch(proxy.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayCredential}`, ...headers },
      body: requestBody,
      signal: AbortSignal.timeout(8000),
    });
  return { calls, executed, upgrades, post, proxy, rotate: () => { gatewayCredential = 'rotated'; }, forgetIdentity: () => { identity = null; } };
}

function deltaHeaders(headers: IncomingHttpHeaders | Headers): string[] {
  const names = 'keys' in headers && typeof headers.keys === 'function' ? [...headers.keys()] : Object.keys(headers);
  return names.filter(name => name.startsWith('x-delta-')).sort();
}

describe('managed delta HTTP forwarding', () => {
  it('uses the transformed body for transmission and keeps the complete body for observers', async () => {
    const observed: string[] = [];
    const { post, calls, executed } = await setup([], () => ({
      transformRequest: [value => ({ ...value as object, instructions: 'added' })],
      responseObserver: ctx => {
        expect(deltaHeaders(ctx.responseHeaders)).toEqual([]);
        expect(deltaHeaders(ctx.outboundHeaders ?? {})).toEqual([]);
        observed.push(ctx.requestBody.toString('utf8'));
      },
    }));
    const first = await post(body('first'), { 'x-delta-fake': 'injected', 'x-delta-session': 'injected' });
    expect(first.status).toBe(200);
    expect(deltaHeaders(first.headers)).toEqual([]);
    await first.text();
    const second = await post(body('next'));
    expect(second.status).toBe(200);
    expect(deltaHeaders(second.headers)).toEqual([]);
    await second.text();
    expect(deltaHeaders(calls[0].headers)).toEqual(['x-delta-accept', 'x-delta-session']);
    expect(deltaHeaders(calls[1].headers)).toEqual(['x-delta-accept', 'x-delta-base', 'x-delta-session']);
    expect(calls[1].wire.length).toBeLessThan(100);
    expect(executed.map(value => JSON.parse(value).instructions)).toEqual(['added', 'added']);
    expect(observed).toEqual(executed);
  });

  it.each(['miss', 'mismatch', 'invalid', 'busy', 'unavailable', 'disabled'])(
    'falls back exactly once for %s before business dispatch',
    async result => {
      const { post, calls, executed } = await setup([{}, { status: 409, result }]);
      expect((await post(body('seed'))).status).toBe(200);
      const res = await post(body('turn'));
      expect(res.status).toBe(200);
      expect(deltaHeaders(res.headers)).toEqual([]);
      const cooling = ['busy', 'unavailable', 'disabled'].includes(result);
      expect(calls).toHaveLength(3);
      expect(calls[1].headers['x-delta-base']).toBeDefined();
      expect(calls[2].headers['x-delta-base']).toBeUndefined();
      expect(calls[2].headers['x-delta-accept']).toBe(cooling ? undefined : '1');
      expect(calls[2].wire.toString()).toBe(body('turn'));
      expect(executed).toEqual([body('seed'), body('turn')]);
      expect((await post(body('next'))).status).toBe(200);
      expect(calls[3].headers['x-delta-accept']).toBe(cooling ? undefined : '1');
    },
  );

  it('does not fall back twice if the second request also receives a protocol rejection', async () => {
    const { post, calls, executed } = await setup([{}, { status: 409, result: 'miss' }, { status: 409, result: 'miss' }]);
    await post(body('seed'));
    expect((await post(body('turn'))).status).toBe(409);
    expect(calls).toHaveLength(3);
    expect(executed).toEqual([body('seed')]);
  });

  it('checks dispatch authorization again before a protocol fallback', async () => {
    let revoked = false;
    const { post, calls, executed } = await setup([{}, { status: 409, result: 'miss', beforeReply: () => { revoked = true; } }], () => ({
      routingTransform: () => ({ dispatchGenerationValid: () => !revoked }),
    }));
    expect((await post(body('seed'))).status).toBe(200);
    expect((await post(body('turn'))).status).toBe(503);
    expect(calls).toHaveLength(2);
    expect(executed).toEqual([body('seed')]);
  });

  it('does not reuse an in-flight ticket across a gateway or account reset', async () => {
    const { post, calls, executed } = await setup([{}, {
      status: 409, result: 'miss', beforeReply: clearManagedRequestDeltas,
    }]);
    await post(body('seed'));
    expect((await post(body('turn'))).status).toBe(503);
    expect(calls).toHaveLength(2);
    expect(executed).toEqual([body('seed')]);
    expect((await post(body('next'))).status).toBe(200);
    expect(calls[2].headers['x-delta-base']).toBeUndefined();
  });

  it.each([
    { status: 400 }, { status: 409 }, { status: 502 }, { status: 504 },
    { status: 200, omitVersion: true }, { drop: 'socket' }, { drop: 'headers' }, { drop: 'stream' },
  ] as const)('does not submit again after an ambiguous response %j', async action => {
    timeoutOverride = 500;
    const { post, calls, executed } = await setup([{}, { ...action, result: 'drop' in action && action.drop === 'stream' ? 'applied' : '' }]);
    await post(body('seed'));
    const res = await post(body('turn'));
    if ('drop' in action && action.drop === 'stream' && res.status === 200) await expect(res.text()).rejects.toThrow();
    else expect(res.status).toBe('status' in action ? action.status : 502);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['x-delta-base']).toBeDefined();
    expect(executed).toEqual([body('seed'), body('turn')]);
    await post(body('following'));
    expect(calls[2].headers['x-delta-base']).toBeUndefined();
  });

  it.each([400, 409, 502, 504])('forwards applied %s as a business response', async status => {
    const { post, calls } = await setup([{}, { status, result: 'applied', text: '{"error":"business"}' }]);
    await post(body('seed'));
    const res = await post(body('turn'));
    expect(res.status).toBe(status);
    expect(await res.text()).toBe('{"error":"business"}');
    expect(calls).toHaveLength(2);
  });

  it.each([413, 400, 422])('keeps the existing %i recovery independent of protocol retry', async status => {
    const recovered = async () => Buffer.from(body('ok'));
    const { post, calls, executed } = await setup([
      {}, { status, result: 'applied', text: '{"error":"request too large"}' }, { status: 409, result: 'miss' },
    ], () => ({
      oversizedRequestRecovery: () => recovered,
      requestSizeRetry: recovered,
      recoveryRules: [{ id: 'fixture', statusCodes: [422], enabled: () => true, matches: () => true, strip: () => Buffer.from(body('ok')) }],
    }));
    await post(body('seed'));
    const res = await post(body('turn'));
    expect(res.status).toBe(200);
    expect(calls.map(call => !!call.headers['x-delta-base'])).toEqual([false, true, true, false]);
    expect(executed).toEqual([body('seed'), body('turn'), body('ok')]);
  });

  it.each([413, 400, 422])('can recover %i after the first protocol rejection without a second protocol retry', async status => {
    const recovered = async () => Buffer.from(body('ok'));
    const { post, calls, executed } = await setup([
      {}, { status: 409, result: 'miss' }, { status, text: '{"error":"request too large"}' },
    ], () => ({
      oversizedRequestRecovery: () => recovered,
      requestSizeRetry: recovered,
      recoveryRules: [{ id: 'fixture', statusCodes: [422], enabled: () => true, matches: () => true, strip: () => Buffer.from(body('ok')) }],
    }));
    await post(body('seed'));
    expect((await post(body('turn'))).status).toBe(200);
    expect(calls.map(call => !!call.headers['x-delta-base'])).toEqual([false, true, false, false]);
    expect(executed).toEqual([body('seed'), body('turn'), body('ok')]);
  });

  it('keeps using the full body if the gateway issues no ticket', async () => {
    const { post, calls } = await setup([{ omitVersion: true }, { omitVersion: true }]);
    await post(body('seed'));
    await post(body('turn'));
    expect(calls.map(call => !!call.headers['x-delta-base'])).toEqual([false, false]);
  });

  it('preserves model and credential boundaries when history is trimmed', async () => {
    const { post, calls, rotate } = await setup();
    await post(body('old-history' + fixture));
    await post(body('trimmed'));
    await post(body('trimmed', 'other'));
    rotate();
    await post(body('trimmed', 'other'));
    expect(calls.map(call => !!call.headers['x-delta-base'])).toEqual([false, true, false, false]);
  });

  it('omits protocol headers for unknown identity, wrong credentials, paths and changed endpoints', async () => {
    const { post, calls, forgetIdentity } = await setup([], upr => ({
      routingTransform: (_body, ctx) => ctx.url.startsWith('/different?') ? { upstreamOverride: upr + '?v2', pathOverride: '/v1/responses' } : null,
    }));
    await post(body('small').slice(0, 1000), { 'x-delta-test': 'fake' });
    await post(body('wrong'), { authorization: 'Bearer foreign', 'x-delta-test': 'fake' });
    await post(body('other'), {}, '/v1/models');
    await post(body('foreign'), {}, '/different?subscription=1');
    forgetIdentity();
    await post(body('unknown'));
    expect(calls.map(call => deltaHeaders(call.headers))).toEqual([[], [], [], [], []]);
  });

  it('requires a declared length before sending negotiation headers', async () => {
    const { proxy, calls } = await setup();
    const res = await fetch(proxy.url + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-key' },
      body: (async function* () { yield Buffer.from(body('chunked')); })(),
      duplex: 'half',
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(deltaHeaders(calls[0].headers)).toEqual([]);
  });

  it('strips engine headers from local handlers and both sides of WebSocket upgrades', async () => {
    let localHeaders: IncomingHttpHeaders | undefined;
    const { post, calls, proxy, upgrades } = await setup([], () => ({
      routingTransform: (_body, ctx) => ctx.url === '/local' ? {
        localHandler: async ({ res, ctx }) => {
          localHeaders = ctx.headers;
          res.end('local');
        },
      } : null,
    }));
    expect(await (await post(body('local'), { 'x-delta-session': 'engine' }, '/local')).text()).toBe('local');
    expect(deltaHeaders(localHeaders ?? { sentinel: 'absent' })).toEqual([]);
    const url = new URL(proxy.url);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname);
      let response = '';
      socket.setTimeout(3000, () => socket.destroy(new Error('upgrade timeout')));
      socket.on('error', reject);
      socket.on('data', data => { response += data.toString('ascii'); });
      socket.on('end', () => resolve(response));
      socket.on('connect', () => socket.write([
        'GET /v1/responses HTTP/1.1', `Host: ${url.host}`, 'Connection: Upgrade', 'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', 'x-delta-accept: 1', '', '',
      ].join('\r\n')));
    });
    expect(reply).not.toContain('x-delta-');
    expect(upgrades).toHaveLength(1);
    expect(deltaHeaders(upgrades[0])).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
