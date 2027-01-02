import { Agent, createServer, request } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { createAnthropicCompatProxy, ReplaySourceStore, withReplaySpoolRoot } from './server.js';
import type { LocalRequestHandler, ProxyOptions } from './types.js';
import { controlRequestSize, type InlineImagePreprocessor } from './request-size-control.js';
import { recoverInlineAttachments as recover, type RecoveredAttachment } from './oversized-attachments.js';
import { closeTestConnections, fetchOverTestConnections as fetch, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
const recoverInlineAttachments = (body: Parameters<typeof recover>[0], limit: number, prepare: (a: RecoveredAttachment) => Promise<string>) =>
  recover(body, limit, { prepare, commit: async () => {} });

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); await closeTestConnections(); });

it('attests measured local bytes before dispatch and leaves upstream 413 responses unattested', async () => {
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'proxy_error', reason: 'request_body_too_large' } }));
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const attest = vi.fn(() => 'fixture-receipt');
  const dispatch = vi.fn(async () => undefined);
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, maxRequestBodyBytes: 128, attestLocalRequestBodyLimit: attest,
    requestGuard: ctx => ctx.url.endsWith('/expand') ? {
      transformBody: () => Buffer.alloc(243), response: () => new PassThrough(),
    } : null,
    routingTransform: (_body, ctx) => ctx.url.endsWith('/expand') ? { localHandler: dispatch } : null,
  });
  cleanup.push(() => proxy.dispose());
  const local = await fetch(`${proxy.url}/v1/responses/expand`, { method: 'POST', body: '{}' });
  expect(local.status).toBe(413);
  expect(local.headers.get('x-request-id')).toBe('fixture-receipt');
  expect(await local.json()).not.toHaveProperty('error.cindy_request_receipt');
  expect(attest).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST' }), {
    measurement: 'exact', observedBytes: 243, limitBytes: 128,
  });
  expect(dispatch).not.toHaveBeenCalled();
  const remote = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', body: '{}' });
  expect(remote.status).toBe(413);
  expect(remote.headers.get('x-request-id')).toBeNull();
  expect(await remote.json()).not.toHaveProperty('error.cindy_request_receipt');
  expect(attest).toHaveBeenCalledOnce();
});

it('invalidates the spooled parsed body after a text-only guard before local bridging', async () => {
  const received: unknown[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString())); res.end('ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const control = vi.fn<NonNullable<ProxyOptions['requestSizeController']>['control']>((body, format, policy) =>
    controlRequestSize(body, format, { ...policy, triggerBytes: 8192, targetBytes: 4096 }, async () => '/tmp/image.png'));
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, maxRequestBodyBytes: 8192,
    requestSizeController: { format: () => 'responses', control },
    requestGuard: () => ({
      transformBody: body => {
        const parsed = JSON.parse(body.toString()); delete parsed.tools;
        return Buffer.from(JSON.stringify(parsed));
      },
      response: () => new PassThrough(),
    }),
    routingTransform: () => ({ localHandler: async ({ parsedBody, res }) => {
      const upstreamResponse = await fetch(`http://127.0.0.1:${port}`, { method: 'POST', body: JSON.stringify(parsedBody) });
      res.end(await upstreamResponse.text());
    } }),
  });
  cleanup.push(() => proxy.dispose());
  const response = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tools: [{ type: 'function', name: 'execute' }], input: [{ role: 'user', content: [
      { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(9000).toString('base64')}` },
    ] }] }),
  });
  expect(response.status).toBe(200); expect(await response.text()).toBe('ok');
  expect(control).toHaveBeenCalledOnce();
  expect(received).toHaveLength(1);
  expect(received[0]).not.toHaveProperty('tools');
});

it.each(['complete', 'partial'] as const)('returns a readable %s gzip 413 when recovery is unavailable', async mode => {
  const error = { error: { message: 'The upstream request is too large.' } };
  const compressed = gzipSync(JSON.stringify(error));
  let attempts = 0;
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    attempts++;
    res.writeHead(413, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': compressed.length });
    if (mode === 'complete') res.end(compressed);
    else res.write(compressed.subarray(0, 12));
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: { format: () => 'responses', control: async () => null },
  });
  cleanup.push(() => proxy.dispose());
  const response = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"input":"hello"}' });
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual(mode === 'complete' ? error
    : { error: { type: 'request_too_large', message: 'Upstream rejected this request as too large.' } });
  expect(attempts).toBe(1);
});

it.each(['recover', 'still-413', 'storage-failure', 'text', 'not-smaller'] as const)(
  'handles upstream 413 below the local limit without an unbounded retry: %s', async mode => {
    const bodies: Buffer[] = [];
    const error = 'Failed to buffer the request body: length limit exceeded';
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      bodies.push(body);
      res.statusCode = mode === 'recover' && body.length < 1000 ? 200 : 413;
      res.end(res.statusCode === 200 ? 'ok' : error);
    });
    const port = await listenOnAvailableLoopbackPort(upstream);
    cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
    const original = Buffer.alloc(8000, 2);
    const keep = vi.fn(async (attachment: RecoveredAttachment) => {
      if (mode === 'storage-failure') throw new Error('disk full');
      expect(await readFile(attachment.filePath)).toEqual(original);
      return '/tmp/kept.png';
    });
    const raw = JSON.stringify({ messages: [{ role: 'user', content: mode === 'text'
      ? 'x'.repeat(12000)
      : [1, 2].map(() => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${original.toString('base64')}` } })) }] });
    const proxy = await createAnthropicCompatProxy({
      upstream: `http://127.0.0.1:${port}`,
      oversizedRequestRecovery: () => (body, limit) => mode === 'not-smaller'
        ? Promise.resolve(Buffer.from(raw))
        : recoverInlineAttachments(body, limit, keep),
    });
    cleanup.push(() => proxy.dispose());
    const response = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
    });
    expect(response.status).toBe(mode === 'recover' ? 200 : 413);
    expect(await response.text()).toBe(mode === 'recover' ? 'ok' : error);
    expect(bodies).toHaveLength(mode === 'recover' || mode === 'still-413' ? 2 : 1);
    expect(bodies[0]).toEqual(Buffer.from(raw));
    if (bodies.length === 2) {
      expect(keep).toHaveBeenCalledTimes(2);
      expect(bodies[1].length).toBeLessThan(1000);
      expect(bodies[1].toString()).not.toContain('base64');
    }
  },
);

it('cancels upstream 413 preservation without dispatching a retry', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const upstreamCall = vi.fn();
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) { void chunk; }
    upstreamCall();
    res.writeHead(413); res.end('too large');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  let signal: AbortSignal | undefined;
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`,
    oversizedRequestRecovery: () => async body => {
      signal = body.signal; entered(); await gate;
      body.signal.throwIfAborted();
      return Buffer.from('{}');
    },
  });
  cleanup.push(() => proxy.dispose());
  const abort = new AbortController();
  const pending = fetch(`${proxy.url}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: '{"messages":[]}', signal: abort.signal,
  }).catch(() => undefined);
  await started;
  abort.abort();
  await pending;
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  release();
  expect(upstreamCall).toHaveBeenCalledOnce();
});

it.each(['/v1/responses', '/v1/responses/compact', '/v1/messages', '/v1/chat/completions'])('recovers declared and chunked oversized requests before dispatch: %s', async endpoint => {
  const bodies: string[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString());
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const original = Buffer.alloc(90_000, 2);
  const keep = vi.fn(async attachment => {
    expect(await readFile(attachment.filePath)).toEqual(original);
    return '/tmp/kept-image.png';
  });
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, maxRequestBodyBytes: 1000,
    oversizedRequestRecovery: () => (body, limit) => recoverInlineAttachments(body, limit, keep),
  });
  cleanup.push(() => proxy.dispose());
  const raw = JSON.stringify({ model: 'gpt-test', input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${original.toString('base64')}` }] }] });
  const agent = new Agent({ keepAlive: true });
  cleanup.push(async () => agent.destroy());
  for (const chunked of [false, true]) {
    const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(`${proxy.url}${endpoint}`, { method: 'POST', agent, headers: { 'content-type': 'application/json', ...(chunked ? {} : { 'content-length': Buffer.byteLength(raw) }) } }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      req.on('error', reject);
      req.write(raw.slice(0, 200)); req.end(raw.slice(200));
    });
    expect(response).toEqual({ status: 200, text: '{"ok":true}' });
  }
  expect(keep).toHaveBeenCalledTimes(2);
  expect(bodies).toHaveLength(2);
  for (const body of bodies) {
    expect(Buffer.byteLength(body)).toBeLessThan(1000);
    expect(JSON.parse(body).input[0].content[0].text).toContain('/tmp/kept-image.png');
  }
});

it('uses the same recovered body for local provider handlers, and does not dispatch when preservation fails', async () => {
  const local = vi.fn<LocalRequestHandler>(async ({ rawBody, res }) => { res.end(rawBody); });
  let fail = false;
  const keep = vi.fn(async () => { if (fail) throw new Error('disk full'); return '/tmp/kept'; });
  const proxy = await createAnthropicCompatProxy({
    upstream: 'http://127.0.0.1:1', maxRequestBodyBytes: 1000,
    routingTransform: () => ({ localHandler: local }),
    oversizedRequestRecovery: () => (body, limit) => recoverInlineAttachments(body, limit, keep),
  });
  cleanup.push(() => proxy.dispose());
  const raw = JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(90_000).toString('base64')}` }] }] });
  const send = () => fetch(`${proxy.url}/v1/responses/compact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect((await send()).status).toBe(200);
  expect(local).toHaveBeenCalledTimes(1);
  fail = true;
  expect((await send()).status).toBe(413);
  expect(local).toHaveBeenCalledTimes(1);
});

it('spools a request beyond the configured ingress window before request-size control', async () => {
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.end('ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`,
    maxRequestBodyBytes: 100,
    requestSizeController: {
      enabled: () => true,
      format: () => 'responses',
      route: () => ({}),
      control: async () => ({ body: Buffer.from('{}'), changed: true, originalBytes: 0, bytes: 2, removedImages: 1, imageCount: 1, reason: 'test' }),
    },
  });
  cleanup.push(() => proxy.dispose());
  const raw = JSON.stringify({ model: 'gpt-test', input: [{ role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(10_000) }] }] });
  const response = await fetch(`${proxy.url}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) }, body: raw,
  });
  expect(response.status).toBe(200);
  expect(received).toEqual([Buffer.from('{}')]);
});

it.each(['ingress', 'upstream-413', 'upstream-400'] as const)(
  'disabled size control matches legacy %s bytes while retaining preprocessing', async mode => {
    let received: Buffer[] = [];
    let rejectNext = false;
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push(Buffer.concat(chunks));
      if (rejectNext) {
        rejectNext = false;
        res.statusCode = mode === 'upstream-413' ? 413 : 400;
        res.end('Exceeded maximum number of images (50) allowed in the request.');
      } else res.end('ok');
    });
    const port = await listenOnAvailableLoopbackPort(upstream);
    cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
    const image = (bytes: number) => ({ type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(bytes, 3).toString('base64')}` });
    const raw = Buffer.from(JSON.stringify({ model: 'gpt-test', input: [{ role: 'user', content: mode === 'ingress'
      ? [image(6000), image(2000)]
      : [{ type: 'input_text', text: 't'.repeat(12000) }, image(6000)] }] }));
    const prepare = vi.fn<InlineImagePreprocessor['prepare']>(async () => null);
    const retry = vi.fn(async () => Buffer.from('{}'));
    const targets: number[][] = [[], []];
    const sent: Buffer[][] = [];
    for (const disabled of [false, true]) {
      const index = Number(disabled);
      const options: ProxyOptions = {
        upstream: `http://127.0.0.1:${port}`, transformRequest: [],
        maxRequestBodyBytes: mode === 'ingress' ? 8192 : 32768,
        oversizedRequestRecovery: () => (body, target) => {
          targets[index].push(target);
          return recoverInlineAttachments(body, target, async () => '/tmp/legacy-kept.png');
        },
        ...(disabled ? {
          requestSizeController: {
            enabled: () => false,
            format: () => 'responses' as const,
            preprocessor: { prepare }, retry,
            control: (body, format, policy) => controlRequestSize(body, format,
              { ...policy, modelFamily: 'gpt', preprocessor: { prepare } }, async () => '/tmp/new-path-must-not-be-used.png'),
          },
          requestSizeRetry: retry,
        } : {}),
      };
      const proxy = await createAnthropicCompatProxy(options);
      cleanup.push(() => proxy.dispose());
      received = [];
      rejectNext = mode !== 'ingress';
      const response = await fetch(`${proxy.url}/v1/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
      });
      expect(response.status).toBe(mode === 'upstream-400' ? 400 : 200);
      await response.text();
      sent.push(received);
    }
    expect(sent[1]).toEqual(sent[0]);
    expect(targets[1]).toEqual(targets[0]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    if (mode === 'ingress') {
      expect(sent[1][0].length).toBeLessThanOrEqual(8192);
      expect(sent[1][0].toString()).toContain('Preserved local file:');
    } else if (mode === 'upstream-413') {
      expect(sent[1]).toHaveLength(2);
      expect(sent[1][1].length).toBeGreaterThan(raw.length * 0.44);
      expect(targets[1]).toEqual([raw.length - 1]);
    } else expect(sent[1]).toHaveLength(1);
  },
);

it.each(['format-unknown', 'error'] as const)('logs %s without changing the forwarded request', async reason => {
  let received: Buffer | undefined;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks);
    res.end('ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const info = vi.fn();
  const warn = vi.fn();
  const control = vi.fn(async () => { throw new TypeError('private content /secret/path bearer-secret'); });
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [], logger: { info, warn },
    requestSizeController: { format: () => reason === 'format-unknown' ? null : 'responses', control } });
  cleanup.push(() => proxy.dispose());
  const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }] }] }));
  const response = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect(response.status).toBe(200);
  await response.text();
  expect(received).toEqual(raw);
  expect(info).toHaveBeenCalledWith('request size control skipped', {
    reqId: expect.any(Number), reason, originalBytes: raw.length, imageCount: 1,
    toolResultImageCount: 0, toolResultEncodedBytes: 0,
    otherImageCount: 1, otherEncodedBytes: 4, totalEncodedBytes: 4,
    ...(reason === 'error' ? { errorType: 'TypeError' } : {}),
  });
  expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain('bearer-secret');
  if (reason === 'format-unknown') expect(control).not.toHaveBeenCalled();
});

it.each(['/v1/responses', '/v1/responses/compact'])('logs pre-control image source stats below threshold and when trimming: %s', async endpoint => {
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.end('ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const info = vi.fn();
  const warn = vi.fn();
  let triggerBytes = 32 * 1024 * 1024;
  let targetBytes = 14 * 1024 * 1024;
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, transformRequest: [], logger: { info, warn },
    requestSizeController: {
      format: () => 'responses',
      control: (body, format, policy) => controlRequestSize(body, format,
        { ...policy, triggerBytes, targetBytes }, async () => '/tmp/preserved-image.png'),
    },
  });
  cleanup.push(() => proxy.dispose());
  const userImage = Buffer.alloc(300, 1).toString('base64');
  const toolImage = Buffer.alloc(600, 2).toString('base64');
  const raw = Buffer.from(JSON.stringify({ model: 'gpt-test', input: [
    { role: 'user', content: [
      { type: 'input_text', text: 'secret-body-text' },
      { type: 'input_image', image_url: `data:image/png;base64,${userImage}` },
    ] },
    { type: 'function_call_output', call_id: 'shot', output: [
      { type: 'input_image', image_url: `data:image/png;base64,${toolImage}` },
    ] },
  ] }));
  const stats = {
    imageCount: 2, toolResultImageCount: 1, toolResultEncodedBytes: toolImage.length,
    otherImageCount: 1, otherEncodedBytes: userImage.length,
    totalEncodedBytes: userImage.length + toolImage.length,
  };
  const send = async () => {
    const response = await fetch(`${proxy.url}${endpoint}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer secret-header-value' }, body: raw,
    });
    expect(response.status).toBe(200);
    await response.text();
  };

  await send();
  expect(received).toEqual([raw]);
  expect(info).toHaveBeenCalledWith('request size control skipped', {
    reqId: expect.any(Number), reason: 'unchanged', originalBytes: raw.length, ...stats,
  });

  info.mockClear();
  triggerBytes = raw.length - 1;
  targetBytes = raw.length - 250;
  await send();
  expect(received).toHaveLength(2);
  expect(received[1].length).toBeLessThan(raw.length);
  expect(received[1].toString()).toContain('/tmp/preserved-image.png');
  expect(info).toHaveBeenCalledWith('request size control applied', {
    reqId: expect.any(Number), originalBytes: raw.length, bytes: received[1].length,
    removedImages: expect.any(Number), reason: 'budget', elapsedMs: expect.any(Number), ...stats,
  });
  const logged = JSON.stringify([info.mock.calls, warn.mock.calls]);
  expect(logged).not.toContain('secret-body-text');
  expect(logged).not.toContain('secret-header-value');
  expect(logged).not.toContain(userImage);
  expect(logged).not.toContain(toolImage);
  expect(logged).not.toContain('/tmp/preserved-image.png');
});

it.each(['anthropic', 'chat', 'responses'] as const)('reuses a learned 413 budget on the next spooled %s request', async format => {
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.statusCode = received.length === 1 ? 413 : 200;
    res.end(received.length === 1 ? 'request too large' : 'ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const routePath = format === 'anthropic' ? '/v1/messages' : format === 'chat' ? '/v1/chat/completions' : '/v1/responses';
  const wire = (count: number, small = false) => Buffer.from(JSON.stringify({ metadata: { model: 'nested-decoy', note: 'a "quote" and a brace {' }, [format === 'responses' ? 'input' : 'messages']:
    Array.from({ length: count }, (_, index) => {
      const data = Buffer.alloc(small ? 120 : count > 2 && index === 0 ? 60_000 : 2400, index + 1).toString('base64');
      const image = format === 'anthropic' ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }
        : format === 'chat' ? { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }
        : { type: 'input_image', image_url: `data:image/png;base64,${data}` };
      return { role: 'user', content: [image] };
    }), model: 'gpt-test' }));
  const policies: unknown[] = [];
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [], maxRequestBodyBytes: 8192,
    oversizedRequestRecovery: () => (body, target) => recoverInlineAttachments(body, target, async () => '/tmp/kept.png'),
    requestSizeController: {
      format: () => format,
      route: (ctx, body) => ({ endpoint: ctx.url, providerId: 'test-provider', modelId: (body as { model: string }).model, deniedMimeTypes: ['image/webp'] }),
      control: (body, wireFormat, policy) => {
        policies.push(Object.fromEntries(Object.entries(policy).filter(([key]) => key !== 'signal' && key !== 'context')));
        return controlRequestSize(body, wireFormat, { ...policy, triggerBytes: policy.triggerBytes ?? 8192, targetBytes: policy.targetBytes ?? 6000 },
          async () => '/tmp/kept.png');
      },
    },
  });
  cleanup.push(() => proxy.dispose());
  const send = async (body: Buffer) => {
    const response = await fetch(`${proxy.url}${routePath}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-only' }, body });
    expect(response.status).toBe(200);
    await response.text();
  };
  const initial = wire(2);
  const followup = wire(4);
  expect(initial.length).toBeLessThan(8192);
  expect(followup.lastIndexOf(Buffer.from('"model"'))).toBeGreaterThan(64 * 1024);
  await send(initial);
  const learnedTrigger = Math.floor(received[0].length * 0.44);
  const learnedTarget = Math.floor(learnedTrigger * 0.44);
  expect(received[1].length).toBeLessThanOrEqual(learnedTrigger);
  await send(followup);
  expect(received).toHaveLength(3);
  expect(received[2].length).toBeLessThanOrEqual(learnedTrigger);
  const spooledPolicy = policies.at(-1);
  expect(spooledPolicy).toMatchObject({ triggerBytes: learnedTrigger, targetBytes: learnedTarget, reason: 'learned', allowRemoval: true,
    route: { providerId: 'test-provider', modelId: 'gpt-test', deniedMimeTypes: ['image/webp'] } });
  await send(initial);
  expect(policies.at(-1)).toEqual(spooledPolicy);
  expect(received[3]).toEqual(received[1]);
  const small = wire(1, true);
  await send(small);
  expect(received.at(-1)).toEqual(small);
});

it.each(['controlled', 'disabled', 'unowned-above', 'unowned-below'] as const)(
  'applies the 42 MiB fallback contract through scaled ingress: %s', async mode => {
    const received: Buffer[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push(Buffer.concat(chunks));
      res.end('ok');
    });
    const port = await listenOnAvailableLoopbackPort(upstream);
    cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
    const limit = 42 * 1024;
    const target = 14 * 1024;
    const unowned = mode.startsWith('unowned');
    const prepare = vi.fn<InlineImagePreprocessor['prepare']>(async ({ bytes, mimeType }) => mode === 'unowned-above'
      ? { bytes: bytes.subarray(0, bytes.length - 64), mimeType, width: 1, height: 1, changed: true, cacheKey: 'fake' }
      : null);
    const preserve = vi.fn(async () => '/tmp/controlled.png');
    const recover = vi.fn((body: Parameters<typeof recoverInlineAttachments>[0], budget: number) =>
      recoverInlineAttachments(body, budget, async () => '/tmp/legacy.png'));
    let controlledBytes: number | undefined;
    const proxy = await createAnthropicCompatProxy({
      upstream: `http://127.0.0.1:${port}`, transformRequest: [], maxRequestBodyBytes: limit,
      oversizedRequestRecovery: () => unowned ? null : recover,
      requestSizeController: {
        enabled: () => mode !== 'disabled', format: () => 'responses',
        control: async (body, format, policy) => {
          const result = await controlRequestSize(body, format, {
            ...policy, allowRemoval: unowned ? false : policy.allowRemoval, preprocessor: { prepare },
            triggerBytes: 32 * 1024, targetBytes: target,
          }, preserve);
          controlledBytes = result?.bytes ?? body.length;
          return result;
        },
      },
    });
    cleanup.push(() => proxy.dispose());
    const request = { model: 'gpt-test', input: [{ role: 'user', content: [
      { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(30_000, 7).toString('base64')}` },
    ] }], padding: '' };
    const bytes = mode === 'unowned-below' ? Math.floor(41.9 * 1024) : 44 * 1024;
    request.padding = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(request)));
    const raw = Buffer.from(JSON.stringify(request));
    expect(raw.length).toBe(bytes);
    const response = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(bytes) }, body: raw,
    });
    expect(response.status).toBe(mode === 'unowned-above' ? 413 : 200);
    await response.text();
    if (mode === 'unowned-above') {
      expect(prepare).toHaveBeenCalledOnce();
      expect(controlledBytes).toBeLessThan(bytes);
      expect(controlledBytes).toBeGreaterThan(limit);
      expect(preserve).not.toHaveBeenCalled();
      expect(received).toEqual([]);
    } else if (mode === 'unowned-below') {
      expect(prepare).toHaveBeenCalledOnce();
      expect(preserve).not.toHaveBeenCalled();
      expect(received).toEqual([raw]);
    } else if (mode === 'disabled') {
      expect(recover).toHaveBeenCalledOnce();
      expect(recover.mock.calls[0][1]).toBe(limit);
      expect(preserve).not.toHaveBeenCalled();
      expect(received).toHaveLength(1);
      expect(received[0].length).toBeLessThanOrEqual(limit);
      expect(received[0].toString()).toContain('/tmp/legacy.png');
    } else {
      expect(recover).not.toHaveBeenCalled();
      expect(preserve).toHaveBeenCalledOnce();
      expect(received).toHaveLength(1);
      expect(received[0].length).toBeLessThanOrEqual(target);
    }
  },
);

it.each((['responses', 'anthropic', 'chat'] as const).flatMap(format => [
  'replay and route isolation', 'unusable advertised limits', 'progressive tightening',
  'independent byte and count limits', 'tiny count-only retries', 'unknown count limits',
].map(scenario => ({ format, scenario }))))('learns $format count rules: $scenario', async ({ format, scenario }) => {
  const received: Buffer[] = [];
  let reject: { count?: number; failRetry?: boolean; maxBytes?: number } | undefined;
  let pendingFailure = false;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    if (req.headers['x-test-provider'] === 'agnes' && received.length === 1) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'OpenAIException - {"message":"Image count 7 exceeds limit 4 per request.","code":400}' } }));
      return;
    }
    if (pendingFailure) { pendingFailure = false; res.writeHead(503); res.end('retry failed'); return; }
    if (reject) {
      const next = reject; reject = undefined; pendingFailure = next.failRetry === true;
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: `NovaException - ${JSON.stringify({ error: { message: `${next.count === undefined ? 'Too many images.' : `Exceeded maximum number of images (${next.count}) allowed in the request.`}${next.maxBytes ? ` Max size is ${next.maxBytes} bytes` : ''}` } })}` } }));
    } else res.end('ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const path = format === 'responses' ? '/v1/responses' : format === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
  const wire = (count: number, size = 1200) => Buffer.from(JSON.stringify({ model: 'grok-test', [format === 'responses' ? 'input' : 'messages']:
    Array.from({ length: count }, (_, index) => {
      const data = Buffer.alloc(size, index + 1).toString('base64');
      return { role: 'user', content: [format === 'responses' ? { type: 'input_image', image_url: `data:image/png;base64,${data}` }
        : format === 'chat' ? { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }
        : { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] };
    }) }));
  const imageCount = (body: Buffer) => (body.toString().match(/"type":"(?:input_image|image|image_url)"/g) ?? []).length;
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: { format: () => format,
      route: (ctx) => ({ modelId: 'grok-test', providerId: ctx.headers['x-test-provider'] ?? 'route-a' }),
      control: (body, wireFormat, policy) => controlRequestSize(body, wireFormat, policy, async (bytes, mime, index) => `/tmp/image-${index}.${mime.split('/')[1]}-${bytes.length}`),
    },
  });
  cleanup.push(() => proxy.dispose());
  const send = async (count: number, status = 200, provider = 'route-a', size = 1200) => {
    const response = await fetch(`${proxy.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-provider': provider }, body: wire(count, size) });
    expect(response.status).toBe(status); await response.text(); return received.at(-1)!;
  };
  if (scenario === 'replay and route isolation') {
    reject = { count: 50 };
    const retry = await send(60);
    expect(received).toHaveLength(2);
    expect(imageCount(received[0])).toBe(60);
    expect(imageCount(retry)).toBe(31);
    expect(await send(60)).toEqual(retry);
    const appended = await send(61);
    expect(imageCount(appended)).toBe(32);
    expect(appended.subarray(0, retry.length - 2)).toEqual(retry.subarray(0, -2));
    expect(await send(1)).toEqual(wire(1));
    expect(await send(60, 200, 'route-b')).toEqual(wire(60));

    reject = { count: 50, failRetry: true };
    await send(60, 503, 'route-c');
    expect(await send(60, 200, 'route-c')).toEqual(wire(60));
    return;
  }

  if (scenario === 'unusable advertised limits') {
    for (const advertised of [100, 60]) {
      reject = { count: advertised };
      const recovered = await send(60, 200, `route-limit-${advertised}`);
      expect(imageCount(recovered)).toBe(12);
      expect(await send(60, 200, `route-limit-${advertised}`)).toEqual(recovered);
    }
    return;
  }

  if (scenario === 'progressive tightening') {
    reject = { count: 50 };
    expect(imageCount(await send(60))).toBe(31);
    reject = { count: 30 };
    const tightened = await send(60);
    expect(imageCount(tightened)).toBe(24);
    expect(await send(60)).toEqual(tightened);
    reject = { count: 80 };
    const tighterAgain = await send(60);
    expect(imageCount(tighterAgain)).toBe(4);
    expect(await send(60)).toEqual(tighterAgain);
    return;
  }

  if (scenario === 'independent byte and count limits') {
    reject = { count: 50, maxBytes: 32000 };
    const both = await send(60, 200, 'route-d');
    expect(both.length).toBeLessThanOrEqual(32000);
    expect(imageCount(both)).toBeLessThanOrEqual(50);
    expect(await send(60, 200, 'route-d')).toEqual(both);
    expect(imageCount(await send(60, 200, 'route-d', 3))).toBe(31);
    expect((await send(6, 200, 'route-d', 5000)).length).toBeLessThanOrEqual(32000);
    return;
  }

  if (scenario === 'tiny count-only retries') {
    if (format === 'anthropic') {
      const retry = await send(7, 200, 'agnes', 3);
      expect(received).toHaveLength(2);
      expect(received[0]).toEqual(wire(7, 3));
      expect(imageCount(retry)).toBeLessThanOrEqual(4);
      expect(JSON.parse(retry.toString()).messages.at(-1)).toEqual(JSON.parse(wire(7, 3).toString()).messages.at(-1));
    }
    reject = { count: 50 };
    const tinyRetry = await send(60, 200, 'route-e', 3);
    expect(imageCount(tinyRetry)).toBe(31);
    expect(tinyRetry.length).toBeGreaterThan(wire(60, 3).length);
    expect(await send(60, 200, 'route-e', 3)).toEqual(tinyRetry);
    return;
  }

  expect(scenario).toBe('unknown count limits');
  reject = {};
  const unknownCount = await send(60, 200, 'route-f');
  expect(imageCount(unknownCount)).toBe(12);
  expect(await send(60, 200, 'route-f')).toEqual(unknownCount);
});

it.each([400, 413])('does not learn a rule when the %i recovery retry fails', async status => {
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.statusCode = received.length === 1 ? status : received.length === 2 ? 503 : 200;
    res.end(received.length === 1 ? (status === 400 ? 'Exceeded maximum number of images (50) allowed in the request.' : 'Request size is too large') : 'ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const raw = Buffer.from(JSON.stringify({ model: 'grok-test', input: Array.from({ length: 60 }, () => ({ role: 'user', content: [
    { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(1200, 1).toString('base64')}` },
  ] })) }));
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    oversizedRequestRecovery: () => (body, limit) => recoverInlineAttachments(body, limit, async () => '/tmp/kept.png'),
    requestSizeController: { format: () => 'responses', control: (body, format, policy) => controlRequestSize(body, format, policy, async () => '/tmp/kept.png') },
  });
  cleanup.push(() => proxy.dispose());
  const send = () => fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  const first = await send(); expect(first.status).toBe(503); await first.text();
  expect(received).toHaveLength(2);
  const next = await send(); expect(next.status).toBe(200); await next.text();
  expect(received.at(-1)).toEqual(raw);
});

it('keeps the stricter rule when an earlier, looser retry completes last', async () => {
  let finishEarlier!: () => void;
  const count = (body: Buffer) => (body.toString().match(/"type":"input_image"/g) ?? []).length;
  const received: Array<{ lane: string; body: Buffer }> = [];
  const attempts = new Map<string, number>();
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    const lane = String(req.headers['x-test-lane']);
    received.push({ lane, body: Buffer.concat(chunks) });
    const attempt = (attempts.get(lane) ?? 0) + 1; attempts.set(lane, attempt);
    if (attempt === 1 && lane !== 'check') {
      res.writeHead(400); res.end(`Exceeded maximum number of images (${lane === 'earlier' ? 50 : 30}) allowed.`);
    } else if (lane === 'earlier') {
      res.writeHead(200); res.write('accepted'); finishEarlier = () => res.end('done');
    } else res.end('ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const raw = Buffer.from(JSON.stringify({ model: 'grok-test', input: Array.from({ length: 60 }, () => ({ role: 'user', content: [
    { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(1200, 1).toString('base64')}` },
  ] })) }));
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: { format: () => 'responses', control: (body, format, policy) => controlRequestSize(body, format, policy, async () => '/tmp/kept.png') },
  });
  cleanup.push(() => proxy.dispose());
  const send = (lane: string) => fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-lane': lane }, body: raw });
  const earlier = await send('earlier');
  try {
    const tighter = await send('tighter'); expect(tighter.status).toBe(200); await tighter.text();
    expect(count(received.find(item => item.lane === 'tighter')!.body)).toBe(60);
    expect(count(received.at(-1)!.body)).toBe(24);
  } finally { finishEarlier(); await earlier.text(); }
  const check = await send('check'); expect(check.status).toBe(200); await check.text();
  expect(count(received.at(-1)!.body)).toBe(24);
});

it('replays and learns across protocol translation and an upstream model alias', async () => {
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.statusCode = received.length === 1 ? 400 : 200;
    res.end(received.length === 1 ? 'Too many images.' : 'ok');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    routingTransform: () => ({ transformRequestBody: body => {
      const original = JSON.parse(body.toString());
      return { body: Buffer.from(JSON.stringify({ model: 'upstream-alias', messages: original.input.map((item: { role: string; content: Array<{ type: string; image_url?: string; text?: string }> }) => ({
        role: item.role, content: item.content.map(block => block.type === 'input_image'
          ? { type: 'image_url', image_url: { url: block.image_url } } : { type: 'text', text: block.text }),
      })) })) };
    } }),
    requestSizeController: {
      format: () => 'responses', route: (_ctx, body) => ({ modelId: (body as { model: string }).model }),
      control: (body, format, policy) => controlRequestSize(body, format, policy, async () => '/tmp/media.png'),
    },
  });
  cleanup.push(() => proxy.dispose());
  const raw = Buffer.from(JSON.stringify({ model: 'grok-original', input: Array.from({ length: 60 }, (_, i) => ({ role: 'user',
    content: [{ type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(1200, i).toString('base64')}` }],
  })) }));
  for (let i = 0; i < 2; i++) {
    const response = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
    expect(response.status).toBe(200);
    await response.text();
  }
  expect(received).toHaveLength(3);
  const retried = JSON.parse(received[1].toString());
  expect(retried.model).toBe('upstream-alias');
  expect(retried.messages.filter((item: { content: Array<{ type: string }> }) => item.content[0].type === 'image_url')).toHaveLength(12);
  expect(received[2]).toEqual(received[1]);
});

it('shrinks a 14 MiB rejection with a misleading 100 MB limit and learns the tighter rule', async () => {
  const received: Buffer[] = [];
  let reject = true;
  const error = JSON.stringify({ error: 'Request size is too large. Max size is 100 MB' });
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.statusCode = reject ? 413 : 200;
    res.end(reject ? error : 'ok'); reject = false;
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const policies: Array<{ triggerBytes?: number; targetBytes?: number }> = [];
  const proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: { format: () => 'responses', route: () => ({ modelId: 'gpt-test' }),
      control: (body, format, policy) => {
        policies.push(policy);
        return controlRequestSize(body, format, { ...policy, modelFamily: 'gpt' }, async () => '/tmp/saved.png');
      },
    },
  });
  cleanup.push(() => proxy.dispose());
  const raw = Buffer.from(JSON.stringify({ input: Array.from({ length: 3 }, (_, index) => ({ role: 'user', content: [
    { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(3.5 * 1024 * 1024, index).toString('base64')}` },
  ] })) }));
  const send = async (body: Buffer, status = 200) => {
    const response = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(response.status).toBe(status); return response.text();
  };
  await send(raw);
  expect(received).toHaveLength(2);
  const trigger = Math.floor(raw.length * 0.44);
  expect(policies[1]).toMatchObject({ triggerBytes: trigger, targetBytes: Math.floor(trigger * 0.44) });
  expect(received[1].length).toBeLessThanOrEqual(trigger);
  await send(raw);
  expect(received[2].equals(received[1])).toBe(true);
  reject = true;
  const text = Buffer.from(JSON.stringify({ input: 'no images to remove' }));
  const before = received.length;
  expect(await send(text, 413)).toBe(error);
  expect(received).toHaveLength(before + 1);
});

it('spools oversized replaySource to disk for 413 retry and releases spool on 2xx streaming headers', async () => {
  const spoolRoot = await mkdtemp(joinPath(tmpdir(), 'cindy-replay-test-'));
  cleanup.push(() => rm(spoolRoot, { recursive: true, force: true }));
  const listReplayDirs = async () => (await readdir(spoolRoot)).filter(name => name.startsWith('cindy-replay-'));

  let mode: '413-then-200' | 'stream-200' = '413-then-200';
  let releaseStream!: () => void;
  let notifyStreamHeaders!: () => void;
  const streamHeadersSent = new Promise<void>(resolve => { notifyStreamHeaders = resolve; });
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    if (mode === '413-then-200') {
      if (received.length === 1) {
        res.statusCode = 413;
        res.end('Request size is too large');
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ok\n\n');
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {}\n\n');
    notifyStreamHeaders();
    await new Promise<void>(resolve => { releaseStream = resolve; });
    res.end('event: message_stop\ndata: {}\n\n');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));

  const compressedByAttempt: number[] = [];
  const preprocessor: InlineImagePreprocessor = {
    async prepare({ bytes }) {
      return { bytes: bytes.subarray(0, 600 * 1024), mimeType: 'image/webp', width: 10, height: 10, changed: true, cacheKey: `spool-${bytes[0]}` };
    },
  };
  const proxyOpts: ProxyOptions = {
    upstream: `http://127.0.0.1:${port}`,
    transformRequest: [],
    requestSizeController: {
      format: () => 'responses',
      route: () => ({ modelId: 'gpt-spool-test' }),
      control: (body, format, policy) => {
        compressedByAttempt.push(body.length);
        return controlRequestSize(body, format, { ...policy, modelFamily: 'gpt', preprocessor }, async () => '/tmp/spooled-retry.png');
      },
    },
  };
  const proxy = await withReplaySpoolRoot(proxyOpts, spoolRoot, () => createAnthropicCompatProxy(proxyOpts));
  cleanup.push(() => proxy.dispose());

  const raw = Buffer.from(JSON.stringify({
    model: 'gpt-spool-test',
    stream: true,
    input: Array.from({ length: 3 }, (_, index) => ({
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(2_350_000, index + 1).toString('base64')}` }],
    })),
  }));
  expect(raw.length).toBeGreaterThan(8 * 1024 * 1024);

  const retryResp = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect(retryResp.status).toBe(200);
  expect(await retryResp.text()).toBe('data: ok\n\n');
  expect(received).toHaveLength(2);
  expect(compressedByAttempt).toEqual([raw.length, raw.length]);
  expect(received[1].length).toBeLessThan(received[0].length);

  mode = 'stream-200';
  const streamPromise = fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  await streamHeadersSent;
  await vi.waitFor(async () => {
    expect(await listReplayDirs()).toEqual([]);
  });
  releaseStream();
  const streamResp = await streamPromise;
  expect(streamResp.status).toBe(200);
  await streamResp.text();
});

it('awaits in-flight replay spool reads and directory deletion before ReplaySourceStore.release resolves', async () => {
  const spoolRoot = await mkdtemp(joinPath(tmpdir(), 'cindy-replay-test-'));
  cleanup.push(() => rm(spoolRoot, { recursive: true, force: true }));
  const listReplayDirs = async () => (await readdir(spoolRoot)).filter(name => name.startsWith('cindy-replay-'));

  let readEntered!: () => void;
  const readStarted = new Promise<void>(resolve => { readEntered = resolve; });
  let finishRead!: () => void;
  const allowReadFinish = new Promise<void>(resolve => { finishRead = resolve; });
  let rmEntered!: () => void;
  const rmStarted = new Promise<void>(resolve => { rmEntered = resolve; });
  let finishRm!: () => void;
  const allowRmFinish = new Promise<void>(resolve => { finishRm = resolve; });

  const registry = new Set<ReplaySourceStore>();
  const store = new ReplaySourceStore(registry, {
    spoolRoot,
    readSpoolFile: async (filePath, options) => {
      readEntered();
      await allowReadFinish;
      return readFile(filePath, options);
    },
    removeSpoolDir: async (dir) => {
      rmEntered();
      await allowRmFinish;
      await rm(dir, { recursive: true, force: true });
    },
  });
  cleanup.push(() => { finishRead(); finishRm(); return store.release(); });

  const big = Buffer.alloc(9 * 1024 * 1024, 0x61);
  const out = Buffer.from('{"ok":true}');
  store.setMemory(big);
  await store.spillIfLarge(out);

  const createdDirs = await listReplayDirs();
  expect(createdDirs).toHaveLength(1);
  expect(registry.has(store)).toBe(true);

  const readPromise = store.read();
  await readStarted;

  let releaseSettled = false;
  const releasePromise = store.release().then(() => { releaseSettled = true; });
  await Promise.resolve();
  await Promise.resolve();
  expect(releaseSettled).toBe(false);
  expect(await listReplayDirs()).toEqual(createdDirs);

  finishRead();
  const readBytes = await readPromise;
  expect(readBytes?.length).toBe(big.length);
  await rmStarted;
  expect(registry.has(store)).toBe(true);
  let disposeReleaseSettled = false;
  const disposeReleasePromise = store.release().then(() => { disposeReleaseSettled = true; });
  await Promise.resolve();
  await Promise.resolve();
  expect(releaseSettled).toBe(false);
  expect(disposeReleaseSettled).toBe(false);

  finishRm();
  await Promise.all([releasePromise, disposeReleasePromise]);
  expect(releaseSettled).toBe(true);
  expect(disposeReleaseSettled).toBe(true);
  expect(registry.has(store)).toBe(false);
  expect(await listReplayDirs()).toEqual([]);
});

it('does not retry or learn a route budget when a Chinese image-count 400 has zero inline images', async () => {
  const errorBody = JSON.stringify({ error: { message: '请求中的图片数量超过上限（最多 50 张，当前 51 张）' } });
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.writeHead(received.length === 1 ? 400 : 200, { 'content-type': 'application/json' });
    res.end(received.length === 1 ? errorBody : '{"ok":true}');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: {
      format: () => 'chat',
      route: (_ctx, body) => ({ modelId: (body as { model: string }).model }),
      control: async (body, _format, policy) => {
        if (!policy.reason?.startsWith('retry:')) return null;
        const parsed = JSON.parse(body.toString()) as Record<string, unknown>;
        const next = Buffer.from(JSON.stringify({ ...parsed, metadata: 'rewritten' }));
        return { body: next, changed: true, originalBytes: body.length, bytes: next.length, removedImages: 0, imageCount: 0, reason: 'retry-noop' };
      },
    },
  });
  cleanup.push(() => proxy.dispose());
  const remoteOnly = Buffer.from(JSON.stringify({
    model: 'zero-inline-model',
    messages: Array.from({ length: 51 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `https://example.invalid/synthetic-${i}.png` } }],
    })),
  }));
  const first = await fetch(`${proxy.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: remoteOnly });
  expect(first.status).toBe(400);
  expect(await first.text()).toBe(errorBody);
  expect(received).toHaveLength(1);

  const inlinePng = Buffer.alloc(64, 1).toString('base64');
  const followUp = Buffer.from(JSON.stringify({
    model: 'zero-inline-model',
    messages: Array.from({ length: 51 }, () => ({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${inlinePng}` } }],
    })),
  }));
  const second = await fetch(`${proxy.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: followUp });
  expect(second.status).toBe(200);
  await second.text();
  expect(received).toHaveLength(2);
  expect((received[1].toString().match(/"type":"image_url"/g) ?? []).length).toBe(51);
});

it('does not retry or learn a route budget when recovery changes bytes without reducing inline image count', async () => {
  const errorBody = JSON.stringify({ error: { message: '请求中的图片数量超过上限（最多 50 张，当前 51 张）' } });
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.writeHead(received.length === 1 ? 400 : 200, { 'content-type': 'application/json' });
    res.end(received.length === 1 ? errorBody : '{"ok":true}');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: {
      format: () => 'anthropic',
      route: (_ctx, body) => ({ modelId: (body as { model: string }).model }),
      control: async (body, _format, policy) => {
        if (!policy.reason?.startsWith('retry:')) return null;
        const parsed = JSON.parse(body.toString()) as Record<string, unknown>;
        const next = Buffer.from(JSON.stringify({ ...parsed, metadata: 'rewritten' }));
        return { body: next, changed: true, originalBytes: body.length, bytes: next.length, removedImages: 0, imageCount: 51, reason: 'retry-noop' };
      },
    },
  });
  cleanup.push(() => proxy.dispose());
  const inlinePng = Buffer.alloc(64, 2).toString('base64');
  const raw = Buffer.from(JSON.stringify({
    model: 'noop-count-model',
    messages: Array.from({ length: 51 }, () => ({
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: inlinePng } }],
    })),
  }));
  const first = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect(first.status).toBe(400);
  expect(await first.text()).toBe(errorBody);
  expect(received).toHaveLength(1);

  const second = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect(second.status).toBe(200);
  await second.text();
  expect(received).toHaveLength(2);
  expect((received[1].toString().match(/"type":"image"/g) ?? []).length).toBe(51);
});

it('retries once and learns a route budget when a Chinese image-count 400 reduces inline images', async () => {
  const errorBody = JSON.stringify({ error: { message: '请求中的图片数量超过上限（最多 50 张，当前 51 张）' } });
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    const count = (received.at(-1)!.toString().match(/"type":"image"/g) ?? []).length;
    res.writeHead(count > 50 ? 400 : 200, { 'content-type': 'application/json' });
    res.end(count > 50 ? errorBody : '{"ok":true}');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const proxy = await createAnthropicCompatProxy({
    upstream: `http://127.0.0.1:${port}`, transformRequest: [],
    requestSizeController: {
      format: () => 'anthropic',
      route: (_ctx, body) => ({ modelId: (body as { model: string }).model }),
      control: (body, format, policy) => controlRequestSize(body, format, policy, async () => '/tmp/media.png'),
    },
  });
  cleanup.push(() => proxy.dispose());
  const inlinePng = Buffer.alloc(64, 3).toString('base64');
  const raw = Buffer.from(JSON.stringify({
    model: 'chinese-count-ok-model',
    messages: Array.from({ length: 51 }, () => ({
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: inlinePng } }],
    })),
  }));
  const first = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect(first.status).toBe(200);
  await first.text();
  expect(received).toHaveLength(2);
  expect((received[0].toString().match(/"type":"image"/g) ?? []).length).toBe(51);
  expect((received[1].toString().match(/"type":"image"/g) ?? []).length).toBe(22);

  const second = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  expect(second.status).toBe(200);
  await second.text();
  expect(received).toHaveLength(3);
  expect((received[2].toString().match(/"type":"image"/g) ?? []).length).toBe(22);
});
