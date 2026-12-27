import { createHash, Hash, randomBytes } from 'node:crypto';
import { createServer, request, type IncomingMessage } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { Readable } from 'node:stream';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAnthropicCompatProxy } from './server.js';
import type { ProxyOptions } from './types.js';
import { controlRequestSize, type RequestSizeControlDiagnostics } from './request-size-control.js';
import { collectRecoverableBody, type OversizedBody, type RecoverableBodyDiagnostics } from './oversized-attachments.js';
import { closeTestConnections, listenOnAvailableLoopbackPort } from './test-loopback-server.js';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const cleanup: Array<() => Promise<void>> = [];
let temporaryRoot: string;

beforeEach(async () => {
  temporaryRoot = await mkdtemp(joinPath(tmpdir(), 'request-size-diagnostics-test-'));
  cleanup.push(async () => {
    vi.unstubAllEnvs();
    await rm(temporaryRoot, { recursive: true, force: true });
  });
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, temporaryRoot);
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await closeTestConnections();
});

function payload(images = 4, imageBytes = 2500) {
  const image = () => ({ type: 'input_image', image_url: `data:image/png;base64,${randomBytes(imageBytes).toString('base64')}` });
  return Buffer.from(JSON.stringify({
    model: 'fixture',
    input: [
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: [
        { type: 'input_text', text: 'synthetic result text' },
        image(), image(),
      ] },
      { role: 'user', content: [{ type: 'input_text', text: 'synthetic follow up' }, image(), image()] },
    ],
  }));
}

interface CapturedLog {
  level: 'info' | 'warn';
  message: string;
  ctx: Record<string, unknown>;
}

async function createHarness(options: { limit?: number; target?: number; observer?: boolean } = {}) {
  const limit = options.limit ?? 9_000;
  const target = options.target ?? 4_500;
  const received: Buffer[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  const port = await listenOnAvailableLoopbackPort(upstream);
  cleanup.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));
  const logs: CapturedLog[] = [];
  const controllerDiagnostics: RequestSizeControlDiagnostics[] = [];
  const proxyOptions: ProxyOptions = {
    upstream: `http://127.0.0.1:${port}`,
    maxRequestBodyBytes: limit,
    transformRequest: [],
    logger: {
      info: (message, ctx) => logs.push({ level: 'info', message, ctx: ctx ?? {} }),
      warn: (message, ctx) => logs.push({ level: 'warn', message, ctx: ctx ?? {} }),
    },
    requestSizeController: {
      enabled: () => true,
      format: () => 'responses',
      control: (body, format, policy) => controlRequestSize(body, format, {
        ...policy, triggerBytes: limit, targetBytes: target,
      }, async () => '/tmp/synthetic-preserved.png', options.observer === false ? undefined : diagnostics => {
        controllerDiagnostics.push({ ...diagnostics });
      }),
    },
  };
  const proxy = await createAnthropicCompatProxy(proxyOptions);
  cleanup.push(() => proxy.dispose());
  return { proxy, port, received, logs, limit, target, controllerDiagnostics };
}

function post(url: string, body: Buffer, headers: Record<string, string>, chunked: boolean) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(`${url}/v1/responses`, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        ...headers,
        ...(chunked ? {} : { 'content-length': body.length }),
      },
    }, res => {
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

async function withHashUpdateSizes<T>(run: () => Promise<T>): Promise<{ result: T; maxUpdateBytes: number }> {
  const originalUpdate = Hash.prototype.update;
  const sizes: number[] = [];
  Hash.prototype.update = function (this: Hash, data: any, ...rest: any[]) {
    sizes.push(typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength);
    return (originalUpdate as (...args: any[]) => Hash).apply(this, [data, ...rest]);
  } as typeof Hash.prototype.update;
  try {
    return { result: await run(), maxUpdateBytes: Math.max(0, ...sizes) };
  } finally {
    Hash.prototype.update = originalUpdate;
  }
}

it('hashes only spilled receive streams and passes the digest to recovery', async () => {
  const small = Buffer.from(JSON.stringify({ input: [] }));
  const smallEvents: RecoverableBodyDiagnostics[] = [];
  const smallRecover = vi.fn();
  const smallResult = await collectRecoverableBody(
    Readable.from([small]) as IncomingMessage, small.length, smallRecover,
    new AbortController().signal, Infinity, diagnostics => smallEvents.push(diagnostics),
  );
  expect(smallResult.equals(small)).toBe(true);
  expect(smallRecover).not.toHaveBeenCalled();
  expect(smallEvents).toEqual([]);

  const raw = payload();
  expect(raw.length).toBeGreaterThan(12_000);
  const events: RecoverableBodyDiagnostics[] = [];
  let recoveredBody: OversizedBody | undefined;
  const chunks = [raw.subarray(0, 5000), raw.subarray(5000, 11_000), raw.subarray(11_000)];
  const result = await collectRecoverableBody(
    Readable.from(chunks) as IncomingMessage, 12_000,
    async body => {
      recoveredBody = body;
      return Buffer.from('{"ok":true}');
    },
    new AbortController().signal, Infinity, diagnostics => events.push(diagnostics),
  );
  expect(result.toString()).toBe('{"ok":true}');
  expect(events).toEqual([{ receivedBytes: raw.length, receivedSha256: sha256(raw) }]);
  expect(recoveredBody?.bytes).toBe(raw.length);
  expect(recoveredBody?.receivedSha256).toBe(sha256(raw));
});

it.each([
  { name: 'plain declared', encoded: false, chunked: false },
  { name: 'plain chunked', encoded: false, chunked: true },
  { name: 'zstd declared', encoded: true, chunked: false },
  { name: 'zstd chunked', encoded: true, chunked: true },
] as const)('aligns receive, temp readback and processed digests under one reqId: $name', async ({ encoded, chunked }) => {
  const harness = await createHarness();
  const plain = payload();
  const sent = encoded ? zstdCompressSync(plain) : plain;
  expect(sent.length).toBeGreaterThan(harness.limit);
  const sentSha256 = sha256(sent);
  const response = await post(harness.proxy.url, sent, {
    authorization: 'Bearer secret-header-value',
    ...(encoded ? { 'content-encoding': 'zstd' } : {}),
  }, chunked);
  expect(response.status).toBe(200);
  expect(response.text).toBe('{}');
  expect(harness.received).toHaveLength(1);
  const processed = harness.received[0]!;
  expect(processed.length).toBeLessThanOrEqual(harness.limit);
  expect(processed.length).toBeLessThan(plain.length);
  expect(processed.toString()).toContain('/tmp/synthetic-preserved.png');
  expect((processed.toString().match(/"input_image"/g) ?? []).length).toBeLessThan(4);
  expect(JSON.parse(processed.toString()).input[0]).toMatchObject({ type: 'function_call', call_id: 'call_1' });

  const applied = harness.logs.find(log => log.message === (encoded
    ? 'request size control applied to decoded body'
    : 'request size control applied from disk spool'));
  expect(applied).toBeDefined();
  expect(applied!.level).toBe('info');
  expect(applied!.ctx).toMatchObject({
    reqId: 1,
    originalBytes: plain.length,
    bytes: processed.length,
    removedImages: expect.any(Number),
    receivedBytes: sent.length,
    receivedSha256: sentSha256,
    tempReadBytes: sent.length,
    tempSha256: sentSha256,
    tempMatchesReceived: true,
    decodedBytes: plain.length,
    decodedSha256: sha256(plain),
    processedBytes: processed.length,
    processedSha256: sha256(processed),
    rawJsonParseable: true,
    stage: 'json_parse',
    firstFailureStage: null,
  });
  if (encoded) expect(applied!.ctx.encodedBytes).toBe(sent.length);
  else expect(applied!.ctx.encodedBytes).toBeUndefined();
  expect(harness.controllerDiagnostics.at(-1)).toMatchObject({
    stage: 'json_parse',
    firstFailureStage: null,
    rawJsonParseable: true,
    processedBytes: processed.length,
    processedSha256: sha256(processed),
  });
  const serialized = JSON.stringify(harness.logs);
  expect(serialized).not.toContain('synthetic result text');
  expect(serialized).not.toContain('synthetic follow up');
  expect(serialized).not.toContain('secret-header-value');
  expect(serialized).not.toContain('data:image/');
  expect(serialized).not.toContain('synthetic-preserved.png');
  expect(serialized).not.toContain(temporaryRoot);
  expect(serialized).not.toContain(`http://127.0.0.1:${harness.port}`);
  await vi.waitFor(async () => expect(await readdir(temporaryRoot)).toEqual([]));
});

it.each([
  { name: 'plain', encoded: false },
  { name: 'zstd', encoded: true },
] as const)('bounds single hash update size while recovering a large $name request', async ({ encoded }) => {
  const limit = 9 * 1024 * 1024;
  const target = 6 * 1024 * 1024;
  const harness = await createHarness({ limit, target });
  const plain = payload(4, 3 * 1024 * 1024);
  expect(plain.length).toBeGreaterThan(limit);
  const sent = encoded ? zstdCompressSync(plain) : plain;
  expect(sent.length).toBeGreaterThan(limit);
  const sentSha256 = sha256(sent);
  const plainSha256 = sha256(plain);
  const { result: response, maxUpdateBytes } = await withHashUpdateSizes(() => post(harness.proxy.url, sent, {
    ...(encoded ? { 'content-encoding': 'zstd' } : {}),
  }, encoded));
  expect(response.status).toBe(200);
  expect(maxUpdateBytes).toBeLessThanOrEqual(64 * 1024);
  expect(harness.received).toHaveLength(1);
  const processed = harness.received[0]!;
  expect(processed.length).toBeLessThanOrEqual(limit);
  const applied = harness.logs.find(log => log.message === (encoded
    ? 'request size control applied to decoded body'
    : 'request size control applied from disk spool'));
  expect(applied?.ctx).toMatchObject({
    reqId: 1,
    receivedBytes: sent.length,
    receivedSha256: sentSha256,
    tempReadBytes: sent.length,
    tempSha256: sentSha256,
    tempMatchesReceived: true,
    decodedBytes: plain.length,
    decodedSha256: plainSha256,
    processedBytes: processed.length,
    processedSha256: sha256(processed),
    rawJsonParseable: true,
    stage: 'json_parse',
    firstFailureStage: null,
  });
  await vi.waitFor(async () => expect(await readdir(temporaryRoot)).toEqual([]));
}, 60_000);

it.each([
  { name: 'plain', encoded: false },
  { name: 'zstd', encoded: true },
] as const)('bounds single hash update size when hashing processed $name output without a controller digest', async ({ encoded }) => {
  const limit = 300_000;
  const target = 200_000;
  const harness = await createHarness({ limit, target, observer: false });
  const plain = payload(4, 100_000);
  expect(plain.length).toBeGreaterThan(limit);
  const sent = encoded ? zstdCompressSync(plain) : plain;
  expect(sent.length).toBeGreaterThan(limit);
  const { result: response, maxUpdateBytes } = await withHashUpdateSizes(() => post(harness.proxy.url, sent, {
    ...(encoded ? { 'content-encoding': 'zstd' } : {}),
  }, false));
  expect(response.status).toBe(200);
  expect(maxUpdateBytes).toBeLessThanOrEqual(64 * 1024);
  expect(harness.controllerDiagnostics).toEqual([]);
  expect(harness.received).toHaveLength(1);
  const processed = harness.received[0]!;
  expect(processed.length).toBeGreaterThan(64 * 1024);
  const applied = harness.logs.find(log => log.message === (encoded
    ? 'request size control applied to decoded body'
    : 'request size control applied from disk spool'));
  expect(applied?.ctx).toMatchObject({
    reqId: 1,
    processedBytes: processed.length,
    processedSha256: sha256(processed),
  });
  await vi.waitFor(async () => expect(await readdir(temporaryRoot)).toEqual([]));
}, 60_000);

it('records zstd decode failures with received and temp digests and null outputs', async () => {
  const harness = await createHarness();
  const sent = randomBytes(harness.limit + 2048);
  const sentSha256 = sha256(sent);
  const response = await post(harness.proxy.url, sent, { 'content-encoding': 'zstd' }, false);
  expect(response.status).toBe(413);
  const skipped = harness.logs.find(log => log.message === 'request size control skipped');
  expect(skipped).toBeDefined();
  expect(skipped!.ctx).toMatchObject({
    reqId: 1,
    reason: 'encoded-invalid',
    originalBytes: sent.length,
    imageCount: 0,
    encodedBytes: sent.length,
    receivedBytes: sent.length,
    receivedSha256: sentSha256,
    tempReadBytes: sent.length,
    tempSha256: sentSha256,
    tempMatchesReceived: true,
    decodedBytes: null,
    decodedSha256: null,
    processedBytes: null,
    processedSha256: null,
    rawJsonParseable: false,
    stage: 'decode',
    firstFailureStage: 'decode',
    bytes: null,
  });
  const rejected = harness.logs.find(log => log.message === '✖ request body exceeds proxy limit → 413');
  expect(rejected?.ctx).toMatchObject({
    receivedBytes: sent.length,
    receivedSha256: sentSha256,
    stage: 'decode',
    firstFailureStage: 'decode',
    rawJsonParseable: false,
    processedBytes: null,
    processedSha256: null,
    bytes: null,
  });
  expect(JSON.stringify(harness.logs)).not.toContain(temporaryRoot);
  expect(JSON.stringify(harness.logs)).not.toContain(`http://127.0.0.1:${harness.port}`);
  await vi.waitFor(async () => expect(await readdir(temporaryRoot)).toEqual([]));
});

it.each([
  { name: 'malformed JSON tail', stage: 'media_scan' },
  { name: 'unterminated string', stage: 'json_parse' },
] as const)('records invalid JSON diagnostics for $name', async ({ stage }) => {
  const harness = await createHarness({ limit: 9_000, target: 4_500 });
  const marker = 'secret-body-marker-'.repeat(600);
  const raw = stage === 'media_scan'
    ? Buffer.concat([Buffer.from(JSON.stringify({
      input: [{ role: 'user', content: [{ type: 'input_text', text: marker }] }],
    })), Buffer.from(' trailing')])
    : Buffer.from(`{"input":"${marker}${'y'.repeat(harness.limit)}`);
  expect(raw.length).toBeGreaterThan(harness.limit);
  const rawSha256 = sha256(raw);
  const response = await post(harness.proxy.url, raw, {}, false);
  expect(response.status).toBe(413);
  const skipped = harness.logs.find(log => log.message === 'request size control skipped');
  expect(skipped).toBeDefined();
  expect(skipped!.ctx).toMatchObject({
    reqId: 1,
    reason: 'error',
    originalBytes: raw.length,
    receivedBytes: raw.length,
    receivedSha256: rawSha256,
    tempReadBytes: raw.length,
    tempSha256: rawSha256,
    tempMatchesReceived: true,
    decodedBytes: raw.length,
    decodedSha256: rawSha256,
    processedBytes: null,
    processedSha256: null,
    rawJsonParseable: false,
    stage,
    firstFailureStage: stage,
    bytes: null,
  });
  const rejected = harness.logs.find(log => log.message === '✖ request body exceeds proxy limit → 413');
  expect(rejected?.ctx).toMatchObject({
    receivedBytes: raw.length,
    receivedSha256: rawSha256,
    stage,
    firstFailureStage: stage,
    rawJsonParseable: false,
    processedBytes: null,
    processedSha256: null,
    bytes: null,
  });
  expect(JSON.stringify(harness.logs)).not.toContain('secret-body-marker');
  expect(JSON.stringify(harness.logs)).not.toContain(temporaryRoot);
  await vi.waitFor(async () => expect(await readdir(temporaryRoot)).toEqual([]));
});

it('records unrecoverable oversized JSON with output_too_large and null processed bytes', async () => {
  const harness = await createHarness({ limit: 9_000, target: 4_500 });
  const marker = 'secret-oversized-marker-'.repeat(600);
  const raw = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_text', text: marker }] }] }));
  expect(raw.length).toBeGreaterThan(harness.limit);
  const rawSha256 = sha256(raw);
  const response = await post(harness.proxy.url, raw, {}, true);
  expect(response.status).toBe(413);
  const skipped = harness.logs.find(log => log.message === 'request size control skipped');
  expect(skipped?.ctx).toMatchObject({
    reqId: 1,
    reason: 'error',
    originalBytes: raw.length,
    receivedBytes: raw.length,
    receivedSha256: rawSha256,
    tempReadBytes: raw.length,
    tempSha256: rawSha256,
    tempMatchesReceived: true,
    decodedBytes: raw.length,
    decodedSha256: rawSha256,
    processedBytes: null,
    processedSha256: null,
    rawJsonParseable: true,
    stage: 'output_too_large',
    firstFailureStage: 'output_too_large',
    bytes: null,
  });
  const rejected = harness.logs.find(log => log.message === '✖ request body exceeds proxy limit → 413');
  expect(rejected?.ctx).toMatchObject({
    receivedBytes: raw.length,
    receivedSha256: rawSha256,
    stage: 'output_too_large',
    firstFailureStage: 'output_too_large',
    rawJsonParseable: true,
    processedBytes: null,
    bytes: null,
  });
  expect(JSON.stringify(harness.logs)).not.toContain('secret-oversized-marker');
  expect(JSON.stringify(harness.logs)).not.toContain(temporaryRoot);
  await vi.waitFor(async () => expect(await readdir(temporaryRoot)).toEqual([]));
});

it('reports controlRequestSize stages and digests through an optional observer without touching the quick path', async () => {
  const raw = payload();
  const limit = 9_000;
  const target = 4_500;
  const events: RequestSizeControlDiagnostics[] = [];
  const result = await controlRequestSize(raw, 'responses', { triggerBytes: limit, targetBytes: target },
    async () => '/tmp/observer-preserved.png', diagnostics => events.push({ ...diagnostics }));
  expect(result).not.toBeNull();
  expect(events.map(event => event.stage)).toEqual(expect.arrayContaining(['media_scan', 'rewrite', 'serialize', 'json_parse']));
  expect(events.at(-1)).toMatchObject({
    originalBytes: raw.length,
    stage: 'json_parse',
    firstFailureStage: null,
    rawJsonParseable: true,
    processedBytes: result!.body.length,
    processedSha256: sha256(result!.body),
    imageCount: 4,
    removedImages: expect.any(Number),
  });
  expect(result!.diagnostics).toEqual(events.at(-1));

  const withoutObserver = await controlRequestSize(raw, 'responses', { triggerBytes: limit, targetBytes: target },
    async () => '/tmp/observer-preserved.png');
  expect(withoutObserver!.diagnostics).toMatchObject({
    stage: 'json_parse',
    rawJsonParseable: true,
    processedBytes: withoutObserver!.body.length,
    processedSha256: null,
  });

  const quickObserver = vi.fn();
  const small = Buffer.from('{"input":[{"role":"user","content":[{"type":"input_text","text":"hello"}]}]}');
  expect(await controlRequestSize(small, 'responses', { triggerBytes: 100, targetBytes: 50 },
    async () => '/tmp/observer-preserved.png', quickObserver)).toBeNull();
  expect(quickObserver).not.toHaveBeenCalled();

  const textOnly = Buffer.from(JSON.stringify({
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'secret-control-marker-'.repeat(400) }] }],
  }));
  const failures: RequestSizeControlDiagnostics[] = [];
  await expect(controlRequestSize(textOnly, 'responses', { triggerBytes: 100, targetBytes: 50 },
    async () => '/tmp/observer-preserved.png', diagnostics => failures.push({ ...diagnostics }))).rejects.toThrow('REQUEST_TEXT_TOO_LARGE');
  expect(failures.at(-1)).toMatchObject({
    stage: 'output_too_large',
    firstFailureStage: 'output_too_large',
    rawJsonParseable: true,
    processedBytes: null,
    processedSha256: null,
  });

  const invalid: RequestSizeControlDiagnostics[] = [];
  await expect(controlRequestSize(Buffer.from('{"input":['), 'responses', { triggerBytes: 1, targetBytes: 1 },
    async () => '/tmp/observer-preserved.png', diagnostics => invalid.push({ ...diagnostics }))).rejects.toThrow();
  expect(invalid.at(-1)).toMatchObject({
    stage: 'media_scan',
    firstFailureStage: 'media_scan',
    rawJsonParseable: false,
    processedBytes: null,
    processedSha256: null,
  });
});

it('retains decoded diagnostics for malformed JSON inside a complete zstd frame', async () => {
  const harness = await createHarness();
  const raw = payload().subarray(0, -1);
  const sent = zstdCompressSync(raw);
  expect(sent.length).toBeGreaterThan(harness.limit);
  expect((await post(harness.proxy.url, sent, { 'content-encoding': 'zstd' }, false)).status).toBe(413);
  for (const message of ['request size control skipped', '✖ request body exceeds proxy limit → 413']) {
    expect(harness.logs.find(log => log.message === message)?.ctx).toMatchObject({
      reqId: 1, decodedBytes: raw.length, decodedSha256: sha256(raw), rawJsonParseable: false,
      stage: 'json_parse', firstFailureStage: 'json_parse', processedBytes: null,
    });
  }
});
