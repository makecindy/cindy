import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { constants, createZstdCompress, zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodexResponsesCompatibilityAdapter, type RequestTransform } from '@cindy/model-compat';

const runtime = vi.hoisted(() => ({ zstd: true }));
vi.mock('node:zlib', async importOriginal => {
  const actual = await importOriginal<typeof import('node:zlib')>();
  return Object.defineProperty({ ...actual }, 'createZstdDecompress', {
    enumerable: true,
    get: () => runtime.zstd ? actual.createZstdDecompress : undefined,
  });
});

import { createAnthropicCompatProxy, withReplaySpoolRoot } from './server.js';
import type { ProxyOptions } from './types.js';
import { controlRequestSize } from './request-size-control.js';
import { decodeZstdJsonRequest } from './request-body-decoding.js';
import { closeTestConnections, listenOnAvailableLoopbackPort } from './test-loopback-server.js';

const cleanup: Array<() => Promise<void>> = [];
let temporaryRoot: string;
beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'encoded-request-test-'));
  cleanup.push(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, directory);
  expect(tmpdir()).toBe(directory);
  temporaryRoot = directory;
});
afterEach(async () => {
  runtime.zstd = true;
  for (const close of cleanup.splice(0).reverse()) await close();
  await closeTestConnections();
});

const spools = async () => (await readdir(temporaryRoot)).sort();

function payload(images = 8, size = 6000) {
  return Buffer.from(JSON.stringify({ model: 'fixture', input: [
    ...Array.from({ length: images }, (_, index) => ([
      { type: 'function_call', call_id: `call_${index}`, name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: `call_${index}`, output: [
        { type: 'input_text', text: `synthetic result ${index}` },
        { type: 'input_image', image_url: `data:image/png;base64,${randomBytes(size).toString('base64')}` },
      ] },
    ])).flat(),
    { role: 'user', content: [{ type: 'input_text', text: 'synthetic follow up' }] },
  ] }));
}

async function harness(options: {
  limit?: number;
  imageLimit?: number;
  statuses?: number[];
  format?: 'responses' | null;
  enabled?: boolean;
  onControl?: (signal?: AbortSignal) => Promise<void>;
  hold?: (index: number) => Promise<void> | undefined;
  replaySpoolRoot?: string;
} = {}) {
  const limit = options.limit ?? 20_000;
  const received: Array<{ body: Buffer; headers: IncomingHttpHeaders }> = [];
  const sources: Buffer[] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push({ body: Buffer.concat(chunks), headers: req.headers });
    await options.hold?.(received.length - 1);
    const status = options.statuses?.shift() ?? 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 200 ? '{}' : JSON.stringify({ error: { type: 'request_too_large', message: 'request body too large' } }));
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
  const record = (message: string, data?: unknown) => { logs.push([message, data as Record<string, unknown>]); };
  const proxyOptions: ProxyOptions = {
    upstream: `http://127.0.0.1:${port}`, maxRequestBodyBytes: limit, transformRequest: [],
    logger: { info: record, warn: record },
    requestSizeController: {
      enabled: () => options.enabled !== false,
      inspectEncodedImages: () => options.imageLimit !== undefined,
      route: () => ({ imageLimit: options.imageLimit }),
      format: () => options.format === undefined ? 'responses' : options.format,
      control: async (body, format, policy) => {
        sources.push(Buffer.from(body));
        await options.onControl?.(policy.signal);
        return controlRequestSize(body, format, { ...policy, triggerBytes: limit, targetBytes: policy.targetBytes ?? Math.floor(limit * 0.6) },
          async () => '/tmp/synthetic.png');
      },
    },
  };
  const proxy = options.replaySpoolRoot
    ? await withReplaySpoolRoot(proxyOptions, options.replaySpoolRoot, () => createAnthropicCompatProxy(proxyOptions))
    : await createAnthropicCompatProxy(proxyOptions);
  cleanup.push(() => proxy.dispose());
  return { proxy, received, sources, logs };
}

function post(url: string, body: Buffer, headers: Record<string, string | string[]>, chunked = false) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(`${url}/v1/responses`, { method: 'POST', agent: false, headers: {
      'content-type': 'application/json', ...headers, ...(chunked ? {} : { 'content-length': body.length }),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (chunked) {
      for (let offset = 0; offset < body.length; offset += 4096) req.write(body.subarray(offset, offset + 4096));
      req.end();
    } else req.end(body);
  });
}
const zstd = { 'content-encoding': 'zstd' };

describe('oversized zstd requests', () => {
  it.each([false, true])('controls the decoded body like a plain one when chunked is %s', async chunked => {
    const plain = payload();
    const encoded = zstdCompressSync(plain);
    expect(encoded.length).toBeGreaterThan(20_000);
    const { proxy, received, sources } = await harness();
    expect((await post(proxy.url, plain, {}, chunked)).status).toBe(200);
    expect((await post(proxy.url, encoded, zstd, chunked)).status).toBe(200);
    expect(received).toHaveLength(2);
    expect(received[1]!.body.equals(received[0]!.body)).toBe(true);
    expect(received[1]!.headers).not.toHaveProperty('content-encoding');
    expect(Number(received[1]!.headers['content-length'])).toBe(received[1]!.body.length);
    expect(received[1]!.body.length).toBeLessThanOrEqual(20_000);
    expect(sources[1]!.equals(plain)).toBe(true);
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
  });

  it('allows JSON parameters and case-insensitive media types', async () => {
    const { proxy, received } = await harness();
    const headers = { ...zstd, 'content-type': 'Application/JSON; charset=utf-8' };
    expect((await post(proxy.url, zstdCompressSync(payload()), headers)).status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]!.headers['content-encoding']).toBeUndefined();
  });

  it('enforces configured image counts even on small compressed requests', async () => {
    const { proxy, received } = await harness({ imageLimit: 1 });
    const body = zstdCompressSync(payload(3, 600));
    expect(body.length).toBeLessThan(20_000);
    expect((await post(proxy.url, body, zstd)).status).toBe(200);
    expect(received[0].headers['content-encoding']).toBeUndefined();
    expect(received[0].body.toString().match(/"input_image"/g)).toHaveLength(1);
  });

  it('keeps a request within the budget compressed and untouched', async () => {
    const encoded = zstdCompressSync(payload(1, 600));
    const { proxy, received, sources } = await harness();
    expect((await post(proxy.url, encoded, zstd)).status).toBe(200);
    expect(received[0]!.body.equals(encoded)).toBe(true);
    expect(received[0]!.headers['content-encoding']).toBe('zstd');
    expect(sources).toHaveLength(0);
  });

  const good = () => zstdCompressSync(payload());
  it.each<[string, () => Buffer, Record<string, string | string[]>]>([
    ['a truncated stream', () => good().subarray(0, good().length - 2000), zstd],
    ['trailing bytes', () => Buffer.concat([good(), Buffer.from('junk')]), zstd],
    ['a second frame', () => Buffer.concat([good(), zstdCompressSync(Buffer.from('{}'))]), zstd],
    ['decoded text that is not JSON', () => zstdCompressSync(Buffer.from(randomBytes(60_000).toString('base64'))), zstd],
    ['decoded JSON that is not an object', () => zstdCompressSync(Buffer.from(JSON.stringify([randomBytes(30_000).toString('base64')]))), zstd],
    ['invalid UTF-8', () => zstdCompressSync(Buffer.concat([Buffer.from('{"input":"'), randomBytes(40_000), Buffer.from('"}')])), zstd],
    ['output beyond four budgets', () => zstdCompressSync(payload(14, 6000)), zstd],
    ['input beyond four budgets', () => randomBytes(80_001), zstd],
    ['stacked codings', good, { 'content-encoding': 'zstd, zstd' }],
    ['another coding', good, { 'content-encoding': 'br' }],
    ['a body digest', good, { ...zstd, 'content-digest': 'sha-256=:synthetic:' }],
    ['a signed payload hash', good, { ...zstd, 'x-amz-content-sha256': 'synthetic' }],
    ['a request signature', good, { ...zstd, authorization: 'AWS4-HMAC-SHA256 Credential=synthetic' }],
    ['another media type', good, { ...zstd, 'content-type': 'application/octet-stream' }],
    ['a different JSON media type', good, { ...zstd, 'content-type': 'application/json-patch+json' }],
  ])('rejects %s with the local 413 and forwards nothing', async (_name, body, headers) => {
    const { proxy, received, logs } = await harness();
    const result = await post(proxy.url, body(), headers);
    expect(result.status).toBe(413);
    expect(result.text).toContain('exceeds proxy limit of 20000 bytes');
    expect(received).toHaveLength(0);
    expect(JSON.stringify(logs)).not.toMatch(/synthetic result|synthetic follow up|base64/);
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
  });

  it.each([false, true])('never forwards a plain body labelled as zstd when chunked is %s', async chunked => {
    const { proxy, received, sources } = await harness();
    expect((await post(proxy.url, payload(), zstd, chunked)).status).toBe(413);
    expect(received).toHaveLength(0);
    expect(sources).toHaveLength(0);
  });

  it.each([false, true])('refuses oversized encoded input before the body ends when chunked is %s', async chunked => {
    const { proxy, received, sources } = await harness();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${proxy.url}/v1/responses`, { method: 'POST', agent: false, headers: {
        'content-type': 'application/json', ...zstd, ...(chunked ? {} : { 'content-length': 50_000_000 }),
      } }, res => { res.resume(); resolve(res.statusCode!); req.destroy(); });
      req.on('error', reject);
      req.write(Buffer.alloc(chunked ? 90_000 : 16, 1));
    });
    expect(status).toBe(413);
    expect(received).toHaveLength(0);
    expect(sources).toHaveLength(0);
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
  });

  it('rejects a frame that asks for a window above 8 MiB', async () => {
    const chunks: Buffer[] = [];
    const compressor = createZstdCompress({ params: { [constants.ZSTD_c_windowLog]: 24 } });
    compressor.on('data', chunk => chunks.push(chunk));
    await new Promise<void>(resolve => { compressor.on('end', resolve); compressor.end(payload()); });
    const { proxy, received, sources } = await harness();
    expect((await post(proxy.url, Buffer.concat(chunks), zstd)).status).toBe(413);
    expect(received).toHaveLength(0);
    expect(sources).toHaveLength(0);
  });

  it.each(['unsupported runtime', 'unknown format', 'disabled size control'] as const)('rejects with 413 for %s', async mode => {
    runtime.zstd = mode !== 'unsupported runtime';
    const { proxy, received, sources } = await harness({
      format: mode === 'unknown format' ? null : undefined, enabled: mode !== 'disabled size control',
    });
    expect((await post(proxy.url, good(), zstd)).status).toBe(413);
    expect(received).toHaveLength(0);
    expect(sources).toHaveLength(0);
  });

  it('does not keep the maximum decoding allocation alive for a small replay body', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'decoding-replay-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const filePath = join(directory, 'body');
    const plain = payload(5, 6000);
    const encoded = zstdCompressSync(plain);
    expect(encoded.length).toBeGreaterThan(20_000);
    await writeFile(filePath, encoded);
    const decoded = await decodeZstdJsonRequest({
      headers: { 'content-type': 'application/json', ...zstd }, filePath, bytes: encoded.length,
      maxBodyBytes: 20_000, signal: new AbortController().signal,
    });
    if (typeof decoded === 'string') throw new Error(decoded);
    expect(decoded.body.equals(plain)).toBe(true);
    expect(decoded.body.buffer.byteLength).toBe(plain.length);
  });

  it('propagates cancellation instead of reporting a decoding failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'decoding-abort-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const filePath = join(directory, 'body');
    const encoded = good();
    await writeFile(filePath, encoded);
    const abort = new AbortController();
    abort.abort();
    await expect(decodeZstdJsonRequest({
      headers: { 'content-type': 'application/json', ...zstd }, filePath, bytes: encoded.length,
      maxBodyBytes: 20_000, signal: abort.signal,
    })).rejects.toThrow(/abort/i);
  });

  it('stops without forwarding when the client cancels during control', async () => {
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const aborted = vi.fn();
    const { proxy, received } = await harness({ onControl: signal => new Promise<void>((_resolve, reject) => {
      entered();
      signal!.addEventListener('abort', () => { aborted(); reject(signal!.reason); }, { once: true });
    }) });
    const body = good();
    const req = request(`${proxy.url}/v1/responses`, { method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', ...zstd, 'content-length': body.length } });
    req.on('error', () => {});
    req.end(body);
    await started;
    expect(await spools()).toEqual([expect.stringMatching(/^cindy-request-/)]);
    req.destroy();
    await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
    expect(received).toHaveLength(0);
  });

  it('replays the original decoded JSON after an upstream size rejection, including a disk spool', async () => {
    const limit = 4 * 1024 * 1024;
    const plain = payload(6, 1_300_000);
    expect(plain.length).toBeGreaterThan(8 * 1024 * 1024);
    const during: string[][] = [];
    const { proxy, received, sources } = await harness({
      limit, statuses: [413], onControl: async () => { during.push(await spools()); },
    });
    expect((await post(proxy.url, zstdCompressSync(plain), zstd)).status).toBe(200);
    expect(received).toHaveLength(2);
    expect(sources).toHaveLength(2);
    expect(sources[1]!.equals(plain)).toBe(true);
    expect(during).toEqual([
      [expect.stringMatching(/^cindy-request-/)],
      [expect.stringMatching(/^cindy-replay-/)],
    ]);
    for (const attempt of received) {
      expect(attempt.headers).not.toHaveProperty('content-encoding');
      expect(Number(attempt.headers['content-length'])).toBe(attempt.body.length);
      expect(() => JSON.parse(attempt.body.toString())).not.toThrow();
    }
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
  });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { open, opened };
  }

  it('admits one oversized encoded request at a time across proxies and leaves other requests alone', async () => {
    const entered = gate();
    const resume = gate();
    const first = await harness({ onControl: async () => { entered.open(); await resume.opened; } });
    const second = await harness();
    const pending = post(first.proxy.url, good(), zstd);
    await entered.opened;
    const refused = await post(second.proxy.url, good(), zstd);
    expect(refused.status).toBe(413);
    expect(refused.text).toContain('exceeds proxy limit of 20000 bytes');
    expect(second.received).toHaveLength(0);
    expect(second.sources).toHaveLength(0);
    expect((await post(second.proxy.url, payload(), {})).status).toBe(200);
    expect((await post(second.proxy.url, zstdCompressSync(payload(1, 600)), zstd)).status).toBe(200);
    resume.open();
    expect((await pending).status).toBe(200);
    expect((await post(second.proxy.url, good(), zstd)).status).toBe(200);
  });

  it.each(['control failure', 'corrupt body', 'client cancel'] as const)('frees the slot after %s', async mode => {
    const entered = gate();
    let calls = 0;
    const { proxy } = await harness({ onControl: async signal => {
      if (calls++ > 0) return;
      if (mode === 'control failure') throw new Error('synthetic disk failure');
      if (mode === 'client cancel') {
        entered.open();
        await new Promise<void>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
      }
    } });
    if (mode === 'client cancel') {
      const body = good();
      const req = request(`${proxy.url}/v1/responses`, { method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', ...zstd, 'content-length': body.length } });
      req.on('error', () => {});
      req.end(body);
      await entered.opened;
      req.destroy();
    } else {
      const body = mode === 'corrupt body' ? good().subarray(0, good().length - 2000) : good();
      if (mode === 'corrupt body') calls = 1;
      expect((await post(proxy.url, body, zstd)).status).toBe(413);
    }
    await vi.waitFor(async () => expect((await post(proxy.url, good(), zstd)).status).toBe(200));
  });

  it.each(['memory', 'spool', 'failed spool'] as const)('frees the slot while the upstream reply is still open with %s replay', async mode => {
    const resume = gate();
    const limit = mode === 'memory' ? 20_000 : 4 * 1024 * 1024;
    const body = () => zstdCompressSync(mode === 'memory' ? payload() : payload(6, 1_300_000));
    const { proxy, received } = await harness({
      limit, hold: index => index === 0 ? resume.opened : undefined,
      replaySpoolRoot: mode === 'failed spool' ? join(tmpdir(), 'probe-missing-spool-root', 'none') : undefined,
    });
    const pending = post(proxy.url, body(), zstd);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect((await post(proxy.url, body(), zstd)).status).toBe(200);
    resume.open();
    expect((await pending).status).toBe(200);
  });

  it('skips the size retry of a decoded request while another one holds the slot', async () => {
    const reply = gate();
    const entered = gate();
    const resume = gate();
    let calls = 0;
    const { proxy, received } = await harness({
      statuses: [413], hold: index => index === 0 ? reply.opened : undefined,
      onControl: async () => { if (++calls === 2) { entered.open(); await resume.opened; } },
    });
    const rejected = post(proxy.url, good(), zstd);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const holder = post(proxy.url, good(), zstd);
    await entered.opened;
    reply.open();
    expect((await rejected).status).toBe(413);
    expect(calls).toBe(2);
    resume.open();
    expect((await holder).status).toBe(200);
    expect(received).toHaveLength(2);
  });

  it('holds the slot while a size retry has the original body loaded', async () => {
    const entered = gate();
    const resume = gate();
    let calls = 0;
    const { proxy } = await harness({
      statuses: [413], onControl: async () => { if (++calls === 2) { entered.open(); await resume.opened; } },
    });
    const retried = post(proxy.url, good(), zstd);
    await entered.opened;
    expect((await post(proxy.url, good(), zstd)).status).toBe(413);
    resume.open();
    expect((await retried).status).toBe(200);
    expect((await post(proxy.url, good(), zstd)).status).toBe(200);
  });

  async function customToolHarness(options: {
    failedSpool: boolean;
    rejection?: number;
    limit?: number;
    requestSizeRetry?: ProxyOptions['requestSizeRetry'];
  }) {
    const limit = options.limit ?? 4 * 1024 * 1024;
    const received: Buffer[] = [];
    const sources: Buffer[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
      received.push(Buffer.concat(chunks));
      const rejected = received.length === 1;
      res.writeHead(rejected ? options.rejection ?? 413 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rejected
        ? { error: { type: 'request_too_large', message: 'request body too large' } }
        : { output: [{ type: 'function_call', id: 'fc_reply', call_id: 'call_reply', name: 'exec', arguments: '{"input":"synthetic command"}' }] }));
    });
    const port = await listenOnAvailableLoopbackPort(upstream);
    cleanup.push(() => new Promise(resolve => upstream.close(() => resolve())));
    const adapter = createCodexResponsesCompatibilityAdapter();
    const adaptTools: RequestTransform = (body, ctx) => adapter.adaptRequest(body, ctx.reqId);
    adaptTools.onRequestSettled = reqId => adapter.releaseResponse(reqId);
    const proxyOptions: ProxyOptions = {
      upstream: `http://127.0.0.1:${port}`, maxRequestBodyBytes: limit, transformRequest: [adaptTools],
      transformResponse: ctx => adapter.createResponseTransform(ctx.reqId, {
        contentType: ctx.responseHeaders['content-type'] ?? '', contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
      }),
      requestSizeRetry: options.requestSizeRetry,
      requestSizeController: {
        format: () => 'responses',
        control: async (body, format, policy) => {
          sources.push(Buffer.from(body));
          return controlRequestSize(body, format, {
            ...policy, triggerBytes: policy.triggerBytes ?? limit, targetBytes: policy.targetBytes ?? Math.floor(limit * 0.6),
          }, async () => '/tmp/synthetic.png');
        },
      },
    };
    const proxy = await withReplaySpoolRoot(proxyOptions,
      options.failedSpool ? join(temporaryRoot, 'missing-spool-root', 'none') : temporaryRoot,
      () => createAnthropicCompatProxy(proxyOptions));
    cleanup.push(() => proxy.dispose());
    return { proxy, received, sources };
  }

  function customToolPayload(model: string, images = 6, size = 1_300_000) {
    const body = JSON.parse(payload(images, size).toString());
    return Buffer.from(JSON.stringify({ ...body, model, tools: [{ type: 'custom', name: 'exec', description: 'synthetic tool' }] }));
  }

  const replyTypes = (text: string) => (JSON.parse(text).output as Array<{ type: string }> | undefined)?.map(item => item.type);

  it.each([413, 400])('returns the upstream %s when the decoded source was discarded', async rejection => {
    const { proxy, received, sources } = await customToolHarness({ failedSpool: true, rejection });
    const plain = customToolPayload(`discarded-${rejection}`);
    expect(plain.length).toBeGreaterThan(8 * 1024 * 1024);
    const result = await post(proxy.url, zstdCompressSync(plain), zstd);
    expect({ status: result.status, reply: replyTypes(result.text), attempts: received.length, controls: sources.length })
      .toEqual({ status: rejection, reply: undefined, attempts: 1, controls: 1 });
    expect(result.text).toContain('request_too_large');
    expect(sources[0]!.equals(plain)).toBe(true);
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
    const next = await post(proxy.url, zstdCompressSync(plain), zstd);
    expect(next.status).toBe(200);
    expect(replyTypes(next.text)).toEqual(['custom_tool_call']);
  });

  it.each([
    ['a decoded source in memory', true, true, 20_000],
    ['a decoded source on disk', true, false, 4 * 1024 * 1024],
    ['a plain source kept in memory after a failed spool', false, true, 4 * 1024 * 1024],
    ['a plain source on disk', false, false, 4 * 1024 * 1024],
  ] as const)('retries from %s and restores custom tool calls', async (name, encoded, failedSpool, limit) => {
    const { proxy, received, sources } = await customToolHarness({ failedSpool, limit });
    const plain = limit === 20_000 ? customToolPayload(name, 8, 6000) : customToolPayload(name);
    const result = await post(proxy.url, encoded ? zstdCompressSync(plain) : plain, encoded ? zstd : {});
    expect({ status: result.status, reply: replyTypes(result.text), attempts: received.length })
      .toEqual({ status: 200, reply: ['custom_tool_call'], attempts: 2 });
    expect(sources).toHaveLength(2);
    expect(sources[1]!.equals(plain)).toBe(true);
    expect(received[1]!.length).toBeLessThan(received[0]!.length);
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
  });

  function compressiblePayload(images = 6, size = 600_000, text = 200_000) {
    return Buffer.from(JSON.stringify({ model: 'fixture', input: [
      ...Array.from({ length: images }, (_, index) => ([
        { type: 'function_call', call_id: `call_${index}`, name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: `call_${index}`, output: [
          { type: 'input_text', text: `synthetic result ${index}` },
          { type: 'input_image', image_url: `data:image/png;base64,${randomBytes(size).toString('base64')}` },
        ] },
      ])).flat(),
      { role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(text) }] },
    ] }));
  }

  it.each([413, 400])('decodes and trims a within-budget zstd request after an upstream %s', async rejection => {
    const limit = 4 * 1024 * 1024;
    const plain = compressiblePayload();
    const encoded = zstdCompressSync(plain);
    expect(plain.length).toBeGreaterThan(limit);
    expect(encoded.length).toBeLessThanOrEqual(limit);
    const { proxy, received, sources } = await harness({ limit, statuses: [rejection] });
    const result = await post(proxy.url, encoded, zstd);
    expect(result.status).toBe(200);
    expect(received).toHaveLength(2);
    expect(received[0]!.body.equals(encoded)).toBe(true);
    expect(received[0]!.headers['content-encoding']).toBe('zstd');
    expect(received[1]!.body.length).toBeLessThanOrEqual(limit);
    expect(received[1]!.headers['content-encoding']).toBeUndefined();
    expect(Number(received[1]!.headers['content-length'])).toBe(received[1]!.body.length);
    expect(() => JSON.parse(received[1]!.body.toString())).not.toThrow();
    expect(sources).toHaveLength(1);
    expect(sources[0]!.equals(plain)).toBe(true);
    await vi.waitFor(async () => expect(await spools()).toEqual([]));
  });

  it('keeps a size retry that works on the outbound body when the decoded source was discarded', async () => {
    const requestSizeRetry = vi.fn(async (body: Buffer) => Buffer.from(JSON.stringify({ ...JSON.parse(body.toString()), input: [] })));
    const { proxy, received, sources } = await customToolHarness({ failedSpool: true, requestSizeRetry });
    const result = await post(proxy.url, zstdCompressSync(customToolPayload('outbound-retry')), zstd);
    expect(result.status).toBe(200);
    expect(replyTypes(result.text)).toEqual(['custom_tool_call']);
    expect(requestSizeRetry).toHaveBeenCalledOnce();
    expect(requestSizeRetry.mock.calls[0]![0].equals(received[0]!)).toBe(true);
    expect(received).toHaveLength(2);
    expect(sources).toHaveLength(1);
  });
});
