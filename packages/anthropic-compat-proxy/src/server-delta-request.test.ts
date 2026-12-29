import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Headers } from 'undici';
import { clearManagedRequestDeltaGateway, clearManagedRequestDeltas, createAnthropicCompatProxy, discardManagedRequestDeltaBases } from './index.js';
import { closeTestConnections, fetchOverTestConnections as fetch, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import { requestDeltas } from './delta-request.js';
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
const messagesBody = (text: string) => JSON.stringify({
  model: 'fixture-model', messages: [{ role: 'user', content: fixture }, { role: 'user', content: text }], max_tokens: 8,
});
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
  rejectDelta?: string;
  holdStream?: (response: ServerResponse) => void;
  omitVersion?: boolean;
  drop?: 'socket' | 'headers' | 'stream';
  text?: string;
  beforeReply?: () => void | Promise<void>;
}

async function setup(plan: Result[] = [], options: (upstream: string) => Partial<ProxyOptions> = () => ({})) {
  const bases = new Map<string, { body: Buffer; session: string }>();
  const calls: Call[] = [];
  const executed: string[] = [];
  const upgrades: IncomingHttpHeaders[] = [];
  const violations: string[] = [];
  let gatewayCredential = 'fixture-key';
  let identity: string | null = 'thread';
  const reply = async (call: Call, res: ServerResponse) => {
    const { headers, wire } = call;
    const session = headers['x-delta-session'] as string;
    const delta = headers['x-delta-base'];
    const rule = plan.shift() ?? {};
    if (rule.beforeReply) await rule.beforeReply();
    let current = wire;
    if (Number(headers['content-length']) !== wire.length) throw new Error('wrong content-length');
    if (headers['x-delta-accept'] === '1' && !/^[A-Za-z0-9_-]{22}$/.test(session)) throw new Error('invalid session');
    if (typeof delta === 'string') {
      const { v, h, t, n, s } = JSON.parse(delta);
      if (rule.rejectDelta === 'miss') bases.delete(v);
      const rejectDelta = (result: string) => {
        res.writeHead(409, { 'content-type': 'application/json', 'x-delta-result': result });
        res.end('{"rejected":true}');
      };
      const base = bases.get(v);
      if (!base) { rejectDelta('miss'); return; }
      if (rule.rejectDelta && ['busy', 'unavailable', 'disabled'].includes(rule.rejectDelta)) {
        rejectDelta(rule.rejectDelta);
        return;
      }
      if (rule.rejectDelta === 'invalid') { rejectDelta('invalid'); return; }
      if ( base.session !== session || JSON.stringify(Object.keys(JSON.parse(delta))) !== '["v","h","t","n","s"]'
        || delta.length > 512 || wire.subarray(0, 8).toString('hex') !== '0044454c5441310a'
        || h + t + wire.length - 8 !== n || h + t > base.body.length) throw new Error('invalid delta');
      current = Buffer.concat([base.body.subarray(0, h), wire.subarray(8), base.body.subarray(base.body.length - t)]);
      const digest = createHash('sha256').update(current);
      if (rule.rejectDelta === 'mismatch') digest.update('wrong-base');
      if (digest.digest('hex') !== s) {
        if (rule.rejectDelta !== 'mismatch') throw new Error('checksum mismatch');
        rejectDelta('mismatch');
        return;
      }
    }
    const status = rule.status ?? 200;
    JSON.parse(current.toString('utf8'));
    executed.push(current.toString('utf8'));
    if (rule.drop === 'socket') { res.destroy(); return; }
    if (rule.drop === 'headers') return;
    const version = `1.${Math.floor(Date.now() / 1000) + 600}.${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
    if (!rule.omitVersion && status >= 200 && status < 300 && headers['x-delta-accept'] === '1') {
      bases.set(version, { body: current, session });
      res.setHeader('x-delta-version', version);
    }
    if (rule.result ?? delta) res.setHeader('x-delta-result', rule.result ?? 'applied');
    res.setHeader('x-delta-unknown', 'hidden');
    if (rule.holdStream) {
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      res.write('event: response.created\ndata: {}\n\n');
      rule.holdStream(res);
      return;
    }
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
    req.on('end', async () => {
      try {
        const call = { wire: Buffer.concat(chunks), headers: req.headers, path: req.url ?? '/' };
        calls.push(call);
        await reply(call, res);
      } catch (error) {
        violations.push(String(error));
        res.writeHead(500);
        res.end();
      }
    });
  });
  server.on('upgrade', (req, socket) => {
    upgrades.push(req.headers);
    socket.end('HTTP/1.1 401 Unauthorized\r\nx-delta-version: hidden\r\nx-fixture: forwarded\r\nContent-Length: 0\r\n\r\n');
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
    isRequestDeltaEnabled: () => true,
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
  return { calls, executed, upgrades, post, proxy, upstream, rotate: () => { gatewayCredential = 'rotated'; }, forgetIdentity: () => { identity = null; } };
}

function deltaHeaders(headers: IncomingHttpHeaders | Headers): string[] {
  const names = 'keys' in headers && typeof headers.keys === 'function' ? [...headers.keys()] : Object.keys(headers);
  return names.filter(name => name.startsWith('x-delta-')).sort();
}

describe('managed delta HTTP forwarding', () => {
  it('sends full requests without protocol headers if the rollout callback is absent', async () => {
    const { post, calls } = await setup([], () => ({ isRequestDeltaEnabled: undefined }));
    for (const marker of ['initial', 'followup']) await (await post(body(marker))).text();
    expect(calls).toHaveLength(2);
    expect(calls.map(call => deltaHeaders(call.headers))).toEqual([[], []]);
    expect(calls.map(call => call.wire.toString())).toEqual([body('initial'), body('followup')]);
  });


  it.each(['applied', 'miss', 'busy'] as const)('keeps business dispatch correct when rolling off an in-flight %s', async result => {
    let enabled = false;
    const disable = () => { enabled = false; discardManagedRequestDeltaBases(); };
    const { post, calls, executed } = await setup([
      {}, {}, { beforeReply: disable, ...(result === 'applied' ? {} : { rejectDelta: result }) },
    ], () => ({ isRequestDeltaEnabled: () => enabled }));
    await (await post(body('disabled'))).text();
    expect(deltaHeaders(calls[0].headers)).toEqual([]);
    expect(calls[0].wire.toString()).toBe(body('disabled'));
    enabled = true;
    await (await post(body('seed'))).text();
    expect(calls[1].headers['x-delta-accept']).toBe('1');
    const during = await post(body('during'));
    expect(during.status).toBe(200);
    await during.text();
    expect(calls[2].headers['x-delta-base']).toBeDefined();
    if (result !== 'applied') {
      expect(deltaHeaders(calls[3].headers)).toEqual([]);
      expect(calls[3].wire.toString()).toBe(body('during'));
    }
    expect(executed).toEqual(['disabled', 'seed', 'during'].map(marker => body(marker)));
    await (await post(body('after'))).text();
    expect(deltaHeaders(calls.at(-1)!.headers)).toEqual([]);
    enabled = true;
    await (await post(body('after reactivation'))).text();
    expect(calls.at(-1)!.headers['x-delta-accept']).toBe('1');
    expect(calls.at(-1)!.headers['x-delta-session']).not.toBe(calls[1].headers['x-delta-session']);
    expect(calls.at(-1)!.headers['x-delta-base']).toBeUndefined();
  });

  it('sends a full body once if rollout closes during delta preparation', async () => {
    let enabled = true;
    const { post, calls, executed } = await setup([], () => ({ isRequestDeltaEnabled: () => enabled }));
    await (await post(body('seed'))).text();
    const prepare = requestDeltas.prepare.bind(requestDeltas);
    const spy = vi.spyOn(requestDeltas, 'prepare').mockImplementation(async (...args) => {
      const result = await prepare(...args);
      enabled = false;
      discardManagedRequestDeltaBases();
      return result;
    });
    try {
      const response = await post(body('during preparation'));
      expect(response.status).toBe(200);
      await response.text();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(executed).toEqual([body('seed'), body('during preparation')]);
      expect(deltaHeaders(calls[1].headers)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('negotiates and retries the real beta Messages path without mixing baselines', async () => {
    const { post, calls, executed } = await setup([{}, {}, { rejectDelta: 'miss' }]);
    const beta = '/v1/messages?beta=true';
    await post(messagesBody('seed'), {}, beta);
    await post(messagesBody('plain'), {}, '/v1/messages');
    expect((await post(messagesBody('turn'), {}, beta)).status).toBe(200);
    expect(calls.map(call => call.path)).toEqual([beta, '/v1/messages', beta, beta]);
    expect(calls.map(call => !!call.headers['x-delta-base'])).toEqual([false, false, true, false]);
    expect(calls[0].headers['x-delta-session']).not.toBe(calls[1].headers['x-delta-session']);
    expect(executed).toEqual([messagesBody('seed'), messagesBody('plain'), messagesBody('turn')]);
  });

  it.each(['account', 'credential', 'gateway', 'generation', 'authorization'])(
    'stops sending when %s changes during preparation', async change => {
      let allowed = true;
      let identity = 'initial';
      let credential = 'fixture-key';
      let gateway: string | undefined;
      const { post, calls } = await setup([], upstream => ({
        routingTransform: () => ({ dispatchGenerationValid: () => allowed }),
        isRequestDeltaEnabled: () => true,
        resolveDeltaContext: () => ({ gateway: gateway ?? upstream, endpoint: upstream, credential, identity }),
      }));
      await post(body('seed'));
      const prepare = requestDeltas.prepare.bind(requestDeltas);
      const mock = vi.spyOn(requestDeltas, 'prepare').mockImplementationOnce(async (input, generation) => {
        const pending = prepare(input, generation);
        if (change === 'account') identity = 'different';
        if (change === 'credential') credential = 'changed';
        if (change === 'gateway') gateway = 'http://127.0.0.1:1';
        if (change === 'authorization') allowed = false;
        if (change === 'generation') clearManagedRequestDeltas();
        return await pending;
      });
      try {
        expect((await post(body('turn'))).status).toBe(503);
        expect(calls).toHaveLength(1);
      } finally {
        mock.mockRestore();
      }
    },
  );

  it('keeps the gateway credential out of delta logs, lifecycle diagnostics and local errors', async () => {
    const capture = vi.fn();
    const onFailure = vi.fn();
    let invalid = false;
    const { post, calls } = await setup([], () => ({
      logger: { debug: capture, info: capture, warn: capture, error: capture, isDebugEnabled: () => true },
      routingTransform: () => ({
        forwardLifecycle: { onFailure },
        ...(invalid ? { headerOverride: { 'x-fixture': 'invalid\nheader' } } : {}),
      }),
    }));
    expect((await post(body('seed'))).status).toBe(200);
    expect((await post(body('turn'))).status).toBe(200);
    expect(calls[1].headers['x-delta-base']).toBeDefined();
    invalid = true;
    const response = await post(body('invalid'));
    expect(response.status).toBe(502);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('request-error', undefined);
    expect(capture).toHaveBeenCalledWith('upstream dispatch failed', expect.objectContaining({ code: 'upstream_dispatch_failed' }));
    const diagnostic = inspect([capture.mock.calls, onFailure.mock.calls], { depth: null });
    expect(diagnostic).not.toContain('fixture-key');
    expect(await response.text()).not.toContain('fixture-key');
  });

  it('returns a local error and finishes lifecycle when the final header value is invalid', async () => {
    const onFailure = vi.fn();
    const { post, calls } = await setup([], () => ({
      routingTransform: () => ({
        headerOverride: { 'x-fixture': 'invalid\nheader' },
        forwardLifecycle: { onFailure },
      }),
    }));
    const res = await post(body('turn'));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'upstream_dispatch_failed' } });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('request-error', undefined);
    expect(calls).toHaveLength(0);
  }, 1500);

  it.each([413, 400, 422])('returns a local error if the %i recovery cannot create an upstream request', async status => {
    let upstreamHeaders: Record<string, string> | undefined;
    const onFailure = vi.fn();
    const recover = () => {
      upstreamHeaders!['x-fixture'] = 'invalid\nheader';
      return Buffer.from(body('ok'));
    };
    const { post, calls } = await setup([{ status, text: '{"error":"request too large"}' }], () => ({
      routingTransform: () => {
        upstreamHeaders = {};
        return { headerOverride: upstreamHeaders, forwardLifecycle: { onFailure } };
      },
      oversizedRequestRecovery: () => async () => recover(),
      requestSizeRetry: async () => recover(),
      recoveryRules: [{ id: 'fixture', statusCodes: [422], enabled: () => true, matches: () => true, strip: recover }],
    }));
    const res = await post(body('unrecovered'));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'upstream_dispatch_failed' } });
    expect(calls).toHaveLength(1);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('request-error', undefined);
  });

  it('provides response observers with the metadata of the final outbound Responses body', async () => {
    const observed = vi.fn();
    const { post } = await setup([], () => ({
      transformRequest: [value => ({ ...value as object, model: 'rewritten', metadata: { service_tier: 'nested' }, serviceTier: 'priority' })],
      responseObserver: ctx => { observed(ctx.requestMeta); },
    }));
    expect((await post(body('turn'))).status).toBe(200);
    expect(observed).toHaveBeenCalledExactlyOnceWith({ model: 'rewritten', requestServiceTier: 'priority' });
  });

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
      const { post, calls, executed } = await setup([{}, { rejectDelta: result }]);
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

  it.each(['busy', 'unavailable', 'disabled'])('cools the group after %s even if its session was evicted', async result => {
    let upstream: string;
    const { post, calls, executed } = await setup([{}, {
      rejectDelta: result,
      beforeReply: async () => {
        const group = requestDeltas.retainGateway(upstream, 'fixture-key');
        try {
          const replacement = Buffer.from('{}');
          const version = `1.${Math.floor(Date.now() / 1000) + 600}.${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
          for (let index = 0; index < 64; index++) {
            const session = (await requestDeltas.prepare({
              upstream, identity: 'competing-' + index, path: '/v1/responses', model: 'fixture-model', body: replacement,
            }, group))!;
            expect(requestDeltas.markSent(session)).toBe(true);
            requestDeltas.settle(session, replacement, 200, version);
          }
        } finally { requestDeltas.releaseGateway(group); }
      },
    }], endpoint => { upstream = endpoint; return {}; });
    for (const marker of ['seed', 'turn', 'next']) {
      const response = await post(body(marker));
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(calls).toHaveLength(4);
    expect(calls[1].headers['x-delta-base']).toBeDefined();
    expect(deltaHeaders(calls[2].headers)).toEqual([]);
    expect(executed).toEqual(['seed', 'turn', 'next'].map(marker => body(marker)));
    expect(deltaHeaders(calls[3].headers)).toEqual([]);
  });

  it('does not cool a replacement group when an old request receives busy', async () => {
    let upstream: string;
    let replacement: ReturnType<typeof requestDeltas.retainGateway> | undefined;
    const { post, calls, executed } = await setup([{}, {
      rejectDelta: 'busy',
      beforeReply: () => {
        clearManagedRequestDeltaGateway(upstream, 'fixture-key');
        replacement = requestDeltas.retainGateway(upstream, 'fixture-key');
      },
    }], endpoint => { upstream = endpoint; return {}; });
    try {
      await (await post(body('seed'))).text();
      const stale = await post(body('old'));
      expect(stale.status).toBe(503);
      await stale.text();
      const next = await post(body('new'));
      expect(next.status).toBe(200);
      await next.text();
      expect(calls).toHaveLength(3);
      expect(calls[1].headers['x-delta-base']).toBeDefined();
      expect(deltaHeaders(calls[2].headers)).toEqual(['x-delta-accept', 'x-delta-session']);
      expect(executed).toEqual(['seed', 'new'].map(marker => body(marker)));
    } finally {
      if (replacement) requestDeltas.releaseGateway(replacement);
    }
  });

  it('reports invalid outbound headers on the one permitted miss fallback', async () => {
    let outgoing: Record<string, string> | undefined;
    const { post, calls, executed } = await setup([{}, {
      rejectDelta: 'miss',
      beforeReply: () => { outgoing!['x-fixture'] = 'invalid\nheader'; },
    }], () => ({
      routingTransform: () => { outgoing = {}; return { headerOverride: outgoing }; },
    }));
    await (await post(body('seed'))).text();
    const response = await post(body('turn'));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: 'upstream_dispatch_failed' } });
    expect(calls).toHaveLength(2);
    expect(executed).toEqual([body('seed')]);
  });

  it('rejects delta negotiation for case-variant duplicate auth in route overrides before Node merges them', async () => {
    const { post, calls } = await setup([], () => ({
      routingTransform: () => ({ headerOverride: { authorization: 'Bearer fixture-key', Authorization: 'Bearer fixture-key' } }),
    }));
    expect((await post(body('duplicate'))).status).toBe(200);
    expect(deltaHeaders(calls[0].headers)).toEqual([]);
  });

  it.each(['Api-Key', 'X-LiteLLM-Api-Key', 'X-Goog-Api-Key', 'Ocp-Apim-Subscription-Key'])(
    'skips delta when %s introduces another credential', async name => {
      const { post, calls } = await setup([], () => ({
        routingTransform: () => ({ headerOverride: { [name]: 'another-fixture' } }),
      }));
      expect((await post(body('credential'))).status).toBe(200);
      expect(deltaHeaders(calls[0].headers)).toEqual([]);
    },
  );

  it('does not fall back twice if the second request also receives a protocol rejection', async () => {
    const { post, calls, executed } = await setup([{}, { rejectDelta: 'miss' }, { status: 409, result: 'miss' }]);
    await post(body('seed'));
    expect((await post(body('turn'))).status).toBe(409);
    expect(calls).toHaveLength(3);
    expect(executed).toEqual([body('seed'), body('turn')]);
  });

  it('checks dispatch authorization again before a protocol fallback', async () => {
    let revoked = false;
    const { post, calls, executed } = await setup([{}, { rejectDelta: 'miss', beforeReply: () => { revoked = true; } }], () => ({
      routingTransform: () => ({ dispatchGenerationValid: () => !revoked }),
    }));
    expect((await post(body('seed'))).status).toBe(200);
    expect((await post(body('turn'))).status).toBe(503);
    expect(calls).toHaveLength(2);
    expect(executed).toEqual([body('seed')]);
  });

  it('does not reuse an in-flight ticket across a gateway or account reset', async () => {
    const { post, calls, executed } = await setup([{}, {
      rejectDelta: 'miss', beforeReply: clearManagedRequestDeltas,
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

  it('does not run an otherwise matching recovery rule for unmarked 400 on a delta', async () => {
    const strip = vi.fn(() => Buffer.from(body('rewritten')));
    const matches = vi.fn(() => true);
    const { post, calls, executed } = await setup([{}, { status: 400, result: '' }], () => ({
      recoveryRules: [{ id: 'fixture', enabled: () => true, matches, strip }],
    }));
    await post(body('seed'));
    expect((await post(body('turn'))).status).toBe(400);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['x-delta-base']).toBeDefined();
    expect(executed).toEqual([body('seed'), body('turn')]);
    expect(matches).not.toHaveBeenCalled();
    expect(strip).not.toHaveBeenCalled();
  });

  it('releases both confirmed and current request buffers while a response is still streaming', async () => {
    const prior: WeakRef<Buffer>[] = [];
    const current: WeakRef<Buffer>[] = [];
    const observedLengths: Array<() => number> = [];
    let stream: ServerResponse | undefined;
    const { post } = await setup([{}, { holdStream: res => { stream = res; } }], () => ({
      responseObserver: ctx => {
        current.push(new WeakRef(ctx.requestBody));
        observedLengths.push(() => ctx.requestBody.length);
      },
      transformResponse: ctx => {
        observedLengths.push(() => ctx.requestBody.length);
        return null;
      },
    }));
    const seeded = await post(body('seed'));
    await seeded.text();
    const storage = requestDeltas as unknown as { scopes: Map<string, { base?: { body: Buffer } }> };
    const cachedBodies = () => [...storage.scopes.values()].flatMap(state => state.base ? [new WeakRef(state.base.body)] : []);
    prior.push(...cachedBodies());
    expect(prior).toHaveLength(1);
    const live = await post(body('live'));
    const reader = live.body!.getReader();
    await reader.read();
    try {
      expect(stream?.writableEnded).toBe(false);
      expect(current).toHaveLength(2);
      expect(observedLengths.slice(2).map(read => read())).toEqual([0, 0]);
      const confirmed = cachedBodies();
      expect(confirmed).toHaveLength(1);
      clearManagedRequestDeltas();
      setFlagsFromString('--expose-gc');
      const collect = runInNewContext('gc') as () => void;
      setFlagsFromString('--no-expose-gc');
      for (let turn = 0; turn < 3; turn++) {
        await setImmediate();
        collect();
      }
      expect(prior[0].deref()).toBeUndefined();
      expect(confirmed[0].deref()).toBeUndefined();
      expect(current[1].deref()).toBeUndefined();
    } finally {
      stream?.end();
      reader.releaseLock();
    }
  });

  it.each([400, 409, 502, 504])('forwards applied %s as a business response', async status => {
    const { post, calls } = await setup([{}, { status, result: 'applied', text: '{"error":"business"}' }]);
    await post(body('seed'));
    const res = await post(body('turn'));
    expect(res.status).toBe(status);
    expect(await res.text()).toBe('{"error":"business"}');
    expect(calls).toHaveLength(2);
  });

  it.each([413, 400, 422].flatMap(status => ['key', 'gateway', 'Pi registration'].map(change => [status, change] as const)))(
    'blocks %i business recovery after changing %s', async (status, change) => {
      let key = 'fixture-key';
      let gateway: string | undefined;
      let registration = 'original';
      const recovered = () => Buffer.from(change === 'gateway' ? '{"model":"fixture-model","input":"short"}' : body('ok'));
      const { post, calls } = await setup([{}, {
        status, result: 'applied', text: '{"error":"request too large"}',
        beforeReply: () => {
          if (change === 'key') key = 'replacement';
          if (change === 'gateway') gateway = 'http://127.0.0.1:1';
          if (change === 'Pi registration') registration = 'replacement';
        },
      }], upstream => ({
        isRequestDeltaEnabled: () => true,
        resolveDeltaContext: () => ({ gateway: gateway ?? upstream, endpoint: gateway ?? upstream, credential: key, identity: registration }),
        oversizedRequestRecovery: () => async () => recovered(),
        requestSizeRetry: async () => recovered(),
        recoveryRules: [{ id: 'fixture', statusCodes: [422], enabled: () => true, matches: () => true, strip: recovered }],
      }));
      await (await post(body('seed'))).text();
      expect((await post(body('turn'))).status).toBe(503);
      expect(calls).toHaveLength(2);
      expect(calls[1].headers['x-delta-base']).toBeDefined();
      if (change === 'Pi registration') {
        expect((await post(body('ok'))).status).toBe(200);
        expect(calls[2].wire.toString()).toBe(body('ok'));
        expect(calls[2].headers['x-delta-base']).toBeUndefined();
      }
    },
  );

  it.each([413, 400, 422])('keeps the existing %i recovery independent of protocol retry', async status => {
    const recovered = async () => Buffer.from(body('ok'));
    const { post, calls, executed } = await setup([
      {}, { status, result: 'applied', text: '{"error":"request too large"}' }, { rejectDelta: 'miss' },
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
      {}, { rejectDelta: 'miss' }, { status, text: '{"error":"request too large"}' },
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

  it.each(['rotation', 'revocation', 'provider change'])('fences enterprise recovery after %s without affecting the platform gateway session', async change => {
    const platform = 'fixture-key';
    const enterprise = 'enterprise-fixture-key';
    let enterpriseKey: string | null = enterprise;
    let enterpriseRoute = 1;
    const businessRecovery = change === 'revocation';
    let upstream: string;
    const { post, executed, calls } = await setup([{}, {}, {}, {
      ...(businessRecovery ? { status: 422, result: 'applied' } : { rejectDelta: 'miss' }),
      beforeReply: () => {
        clearManagedRequestDeltaGateway(upstream, enterprise);
        enterpriseRoute++;
        if (change === 'rotation') enterpriseKey = 'replacement-enterprise-fixture-key';
        if (change === 'revocation') enterpriseKey = null;
      },
    }], base => {
      upstream = base;
      return {
        recoveryRules: [{ id: 'fixture', statusCodes: [422], enabled: () => true, matches: () => true,
          strip: () => Buffer.from(body('recovered enterprise')) }],
        resolveDeltaContext: ({ request }) => {
          const isEnterprise = request.headers['x-fixture-provider'] === 'enterprise';
          const credential = isEnterprise ? enterpriseKey : platform;
          return credential ? { gateway: base, endpoint: base, credential, identity: isEnterprise ? String(enterpriseRoute) : 'platform' } : null;
        },
      };
    });
    const platformTurn = (stage: string) => post(body(stage));
    const enterpriseTurn = (stage: string) => post(body(stage), {
      authorization: `Bearer ${enterpriseKey ?? enterprise}`, 'x-fixture-provider': 'enterprise',
    });
    await (await platformTurn('platform seed')).text();
    await (await enterpriseTurn('enterprise seed')).text();
    await (await platformTurn('platform continuation')).text();
    expect((await enterpriseTurn('enterprise continuation')).status).toBe(503);
    expect(calls).toHaveLength(4);
    expect(calls.map(call => Boolean(call.headers['x-delta-base']))).toEqual([false, false, true, true]);
    await (await platformTurn('platform after change')).text();
    expect(calls[4].headers['x-delta-base']).toBeDefined();
    expect(executed).toEqual(['platform seed', 'enterprise seed', 'platform continuation',
      ...(businessRecovery ? ['enterprise continuation'] : []), 'platform after change'].map(marker => body(marker)));
    if (enterpriseKey) {
      await (await enterpriseTurn('enterprise rebound')).text();
      expect(calls[5].headers['x-delta-accept']).toBe('1');
      expect(calls[5].headers['x-delta-base']).toBeUndefined();
    }
  });

  it.each(['revision', 'revocation'].flatMap(change => ['comparison', 'miss recovery'].map(phase => [change, phase] as const)))(
    'keeps a sibling with the same key active during %s and %s', async (change, phase) => {
      const enterprise = 'fixture-shared-organization-key';
      const primary = 'byok-first';
      const sibling = 'byok-second';
      let revision = 1;
      let revoked = false;
      let endpoint: string;
      const updateFirst = () => {
        clearManagedRequestDeltaGateway(endpoint, enterprise, primary);
        if (change === 'revision') revision++;
        else revoked = true;
      };
      const { post, calls, executed } = await setup([{}, {}, {}, ...(phase === 'miss recovery' ? [
        { rejectDelta: 'miss', beforeReply: updateFirst },
      ] : [])], base => {
        endpoint = base;
        return { resolveDeltaContext: ({ request }) => {
          const providerId = request.headers['x-fixture-provider'];
          if (providerId === primary && revoked) return null;
          const credential = providerId ? enterprise : 'fixture-key';
          return { gateway: base, endpoint: base, credential, providerId,
            identity: providerId === primary ? 'primary-' + revision : providerId ?? 'platform' };
        } };
      });
      const turn = (marker: string, providerId?: string) => post(body(marker), providerId
        ? { authorization: `Bearer ${enterprise}`, 'x-fixture-provider': providerId } : {});
      await Promise.all([turn('platform seed'), turn('first seed', primary), turn('second seed', sibling)]
        .map(async pending => { const res = await pending; expect(res.status).toBe(200); await res.text(); }));

      const prepare = requestDeltas.prepare.bind(requestDeltas);
      const delay = vi.spyOn(requestDeltas, 'prepare').mockImplementation(async (...args) => {
        const result = await prepare(...args);
        if (phase === 'comparison' && args[0].identity === sibling) {
          expect(result?.sentDelta).toBe(true);
          updateFirst();
        }
        return result;
      });
      try {
        const response = await turn('sibling continuation', sibling);
        expect(response.status).toBe(200);
        await response.text();
      } finally {
        delay.mockRestore();
      }
      const continuation = calls.slice(3);
      expect(continuation.map(call => Boolean(call.headers['x-delta-base']))).toEqual(
        phase === 'comparison' ? [true] : [true, false]);
      expect(executed.filter(value => value === body('sibling continuation'))).toHaveLength(1);
      await (await turn('platform continuation')).text();
      expect(calls.at(-1)?.headers['x-delta-base']).toBeDefined();

      if (revoked) {
        await (await turn('first revoked', primary)).text();
        expect(deltaHeaders(calls.at(-1)!.headers)).toEqual([]);
        revoked = false;
      }
      await (await turn('first after change', primary)).text();
      expect(calls.at(-1)?.headers['x-delta-accept']).toBe('1');
      expect(calls.at(-1)?.headers['x-delta-base']).toBeUndefined();
      expect((await turn('sibling again', sibling)).status).toBe(200);
      expect(calls.at(-1)?.headers['x-delta-base']).toBeDefined();
    },
  );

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
    await post(JSON.stringify({ model: 'fixture-model', input: 'small' }), { 'x-delta-test': 'fake' });
    await post(body('wrong'), { authorization: 'Bearer foreign', 'x-delta-test': 'fake' });
    await post(body('other'), {}, '/v1/models');
    await post(body('other-query'), {}, '/v1/responses?beta=true');
    await post(body('extra-query'), {}, '/v1/messages?beta=true&extra=1');
    await post(body('messages-without-version'), {}, '/messages');
    await post(body('other-beta'), {}, '/v1/messages?beta=false');
    await post(body('foreign'), {}, '/different?subscription=1');
    forgetIdentity();
    await post(body('unknown'));
    expect(calls.map(call => deltaHeaders(call.headers))).toEqual(Array.from({ length: 9 }, () => []));
  });

  it('keeps duplicate authentication headers out of delta negotiation even when Node keeps only one', async () => {
    const { proxy, calls } = await setup();
    const payload = body('duplicate');
    const { request: httpRequest } = await vi.importActual<typeof import('node:http')>('node:http');
    const url = new URL('/v1/responses', proxy.url);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(url, {
        method: 'POST',
        headers: [
          'host', url.host, 'content-type', 'application/json', 'content-length', String(Buffer.byteLength(payload)),
          'Authorization', 'Bearer fixture-key', 'authorization', 'Bearer fixture-key',
          'x-api-key', 'fixture-key',
        ],
      }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
        response.on('error', reject);
      });
      request.on('error', reject);
      request.end(payload);
    });
    expect(status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].wire.toString()).toBe(payload);
    expect(deltaHeaders(calls[0].headers)).toEqual([]);
  });

  it('negotiates with a chunked engine request and recalculates the outbound length', async () => {
    const { proxy, calls } = await setup();
    const res = await fetch(proxy.url + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-key' },
      body: (async function* () { yield Buffer.from(body('chunked')); })(),
      duplex: 'half',
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(deltaHeaders(calls[0].headers)).toEqual(['x-delta-accept', 'x-delta-session']);
    expect(Number(calls[0].headers['content-length'])).toBe(Buffer.byteLength(body('chunked')));
  });

  it('strips engine headers from local handlers and both sides of WebSocket upgrades', async () => {
    let localHeaders: IncomingHttpHeaders | undefined;
    const resolveDeltaContext = vi.fn(() => null);
    const prepareWebSocketRequest = vi.fn<NonNullable<ProxyOptions['prepareWebSocketRequest']>>(async ctx => ({
      headers: { ...ctx.headers, 'X-Delta-Session': 'from-host' },
      signal: new AbortController().signal,
    }));
    const { post, calls, proxy, upgrades, upstream } = await setup([], () => ({
      resolveDeltaContext,
      prepareWebSocketRequest,
      routingTransform: (_body, ctx) => ctx.url === '/local' ? {
        localHandler: async ({ res, ctx }) => {
          localHeaders = ctx.headers;
          res.end('local');
        },
      } : null,
    }));
    expect(await (await post(body('local'), { 'x-delta-session': 'engine' }, '/local')).text()).toBe('local');
    expect(deltaHeaders(localHeaders ?? { sentinel: 'absent' })).toEqual([]);
    resolveDeltaContext.mockClear();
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
    expect(reply).toContain('HTTP/1.1 401 Unauthorized');
    expect(reply.toLowerCase()).toContain('x-fixture: forwarded');
    expect(reply.toLowerCase()).not.toContain('x-delta-');
    expect(resolveDeltaContext).not.toHaveBeenCalled();
    expect(prepareWebSocketRequest).toHaveBeenCalledExactlyOnceWith({
      url: '/v1/responses', headers: expect.any(Object), upstreamBase: upstream,
    });
    expect(deltaHeaders(prepareWebSocketRequest.mock.calls[0][0].headers)).toEqual([]);
    expect(upgrades).toHaveLength(1);
    expect(deltaHeaders(upgrades[0])).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
