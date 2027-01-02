import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { Transform } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createResponsesCustomToolFunctionAdapter } from '@cindy/model-compat';
import {
  createAnthropicCompatProxy,
  isFetchBlockedPort,
  listenOnFetchSafeLoopbackPort,
} from './server.js';
import {
  createActiveStripTransform,
  createDuplicateToolUseIdRecoveryRule,
  createEmptyAssistantMessageRecoveryRule,
  createEmptyThinkingRecoveryRule,
  createAnthropicContextManagementRecoveryRule,
  createEncryptedContentRecoveryRule,
  createImageGenerationIdRecoveryRule,
  createToolExchangeAdjacencyRecoveryRule,
  createToolUseProviderSpecificFieldsRecoveryRule,
  createToolReferenceRecoveryRule,
  createNativeMcpHistoryRecoveryRule,
  createVllmResponsesCompatibilityRule,
  dedupeDuplicateToolUseIds,
  repairToolExchangeAdjacency,
  stripEmptyThinkingFromBody,
  stripEncryptedContentFromBody,
} from './transform.js';
import { createXaiModelInputRecoveryRule } from './xai-model-input.js';
import { createMissingReasoningItemRecoveryRule } from './missing-reasoning-recovery.js';
import { createAnthropicEffortCompatibilityRule } from './anthropic-effort-compatibility.js';
import { closeTestConnections, fetchOverTestConnections as fetch, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import { createThreadStripController } from './thread-strip-controller.js';
import type { ProxyHandle, RequestTransform } from './types.js';

const TEST_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TEST_PI_BINARY = path.join(
  TEST_REPO_ROOT,
  'apps',
  'pi-bin',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'pi.exe' : 'pi',
);

function startFakeUpstream(
  handler: (reqIndex: number, body: string, res: ServerResponse) => void,
): Promise<{ url: string; bodies: string[]; rawBodies: Buffer[]; headers: Array<Record<string, string>>; rawHeaders: string[][]; paths: string[]; close: () => Promise<void> }> {
  const bodies: string[] = [];
  const rawBodies: Buffer[] = [];
  const headers: Array<Record<string, string>> = [];
  const rawHeaders: string[][] = [];
  const paths: string[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const body = rawBody.toString('utf8');
      const idx = bodies.length;
      bodies.push(body);
      rawBodies.push(rawBody);
      const flat: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) flat[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      headers.push(flat);
      rawHeaders.push([...req.rawHeaders]);
      paths.push(req.url ?? '');
      handler(idx, body, res);
    });
  });
  return listenOnAvailableLoopbackPort(server).then((port) => ({
    url: `http://127.0.0.1:${port}`,
    bodies,
    rawBodies,
    headers,
    rawHeaders,
    paths,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }));
}

const ENC_ERROR_BODY = JSON.stringify({
  error: { message: 'Encrypted content gAAA... could not be decrypted or parsed.', code: 'invalid_encrypted_content' },
});

const XAI_ENC_ERROR_BODY = JSON.stringify({
  code: 'invalid-argument',
  error: 'Could not decrypt the provided encrypted_content. Ensure the value is the unmodified encrypted_content from a previous response.',
});

const IMAGE_GENERATION_ID_ERROR_BODY = JSON.stringify({
  error: {
    message: 'Image generation items without `id` are not supported for this request.',
    type: 'invalid_request_error',
    param: 'input',
    code: null,
  },
});

const TOOL_USE_PROVIDER_SPECIFIC_FIELDS_ERROR_BODY = JSON.stringify({
  error: {
    message: 'messages.2.content.0.tool_use.provider_specific_fields: Extra inputs are not permitted',
    type: 'invalid_request_error',
  },
});

let proxy: ProxyHandle | null = null;
let upstreamClose: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (proxy) { await proxy.dispose(); proxy = null; }
  await closeTestConnections();
  if (upstreamClose) { await upstreamClose(); upstreamClose = null; }
});

async function post(url: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${url}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thread-a' },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

describe('stateless Responses reasoning recovery', () => {
  const missingReasoningItemRecoveryRule = createMissingReasoningItemRecoveryRule(() => true);
  const stale = { type: 'reasoning', id: 'rs_deepseek', encrypted_content: null };
  const retained = [
    { type: 'reasoning', id: 'rs_deepseek', encrypted_content: 'sealed' },
    { type: 'reasoning', id: 'rs_healthy', encrypted_content: 'healthy' },
    { type: 'item_reference', id: 'msg_prior' },
    { type: 'function_call_output', call_id: 'call_1', output: 'done' },
    { type: 'compaction', encrypted_content: 'compacted-context' },
    { role: 'user', content: 'continue' },
  ];
  const missing = JSON.stringify({
    error: { message: "Item with id 'rs_deepseek' not found. Items are not persisted when `store` is set to false." },
  });

  it.each([
    { name: 'full stateless history', link: {} },
    { name: 'history linked to a response', link: { previous_response_id: 'resp_prior' } },
    { name: 'history linked to a conversation', link: { conversation: 'conv_prior' } },
  ])('recovers a gzip 404 with $name in one retry', async ({ link }) => {
    const otherStale = { type: 'reasoning', id: 'rs_other', encrypted_content: null };
    const linked = Object.keys(link).length > 0;
    const upstream = await startFakeUpstream((_idx, body, res) => {
      const { input } = JSON.parse(body) as { input: Array<{ id?: string; encrypted_content?: string }> };
      const missingId = input.find((item) =>
        (item.id === stale.id || (!linked && item.id === otherStale.id)) && !item.encrypted_content,
      )?.id;
      if (missingId) {
        res.writeHead(404, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gzipSync(missing.replace(stale.id, missingId)));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"output":[]}');
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [missingReasoningItemRecoveryRule],
    });

    const reference = { type: 'item_reference', id: stale.id };
    const otherReference = { type: 'item_reference', id: otherStale.id };
    const request = {
      model: 'gpt-6.2-sol', store: false, ...link, input: [stale, reference, otherStale, otherReference, ...retained],
    };
    const recovered = { ...request, input: linked ? [otherStale, otherReference, ...retained] : retained };
    expect(await post(proxy.url, request)).toEqual({ status: 200, text: '{"output":[]}' });
    expect(upstream.bodies.map((body) => JSON.parse(body))).toEqual([request, recovered]);
  });

  it.each([
    { name: 'full stateless history', link: {} },
    { name: 'history linked to a response', link: { previous_response_id: 'resp_prior' } },
    { name: 'history linked to a conversation', link: { conversation: 'conv_prior' } },
  ])('recovers encrypted reasoning after the missing-item retry with $name', async ({ link }) => {
    const linked = Object.keys(link).length > 0;
    const foreignSealed = { type: 'reasoning', id: 'rs_foreign_sealed', encrypted_content: 'foreign' };
    const anotherForeign = { type: 'reasoning', id: 'rs_another_foreign', encrypted_content: 'foreign-2' };
    const anotherReference = { type: 'item_reference', id: anotherForeign.id };
    const preserved = [
      ...retained.slice(2),
      { type: 'reasoning', summary: [] },
      { type: 'function_call_output', call_id: 'call_2', output: '{"encrypted_content":"business-data"}' },
    ];
    const invalid = (id: string) => JSON.stringify({ error: {
      code: 'invalid_encrypted_content',
      message: `The encrypted content for item ${id} could not be verified. Reason: Encrypted content could not be decrypted or parsed.`,
    } });
    const upstream = await startFakeUpstream((_idx, body, res) => {
      const { input } = JSON.parse(body) as {
        input: Array<{ id?: string; type?: string; encrypted_content?: string | null }>;
      };
      const missingId = input.some((item) => item.id === stale.id && item.encrypted_content === null)
        ? stale.id
        : !linked && input.some((item) => item.type === 'item_reference' && item.id === anotherReference.id) &&
          !input.some((item) => item.type === 'reasoning' && item.id === anotherReference.id)
          ? anotherReference.id : undefined;
      const rejected = input.find((item) => item.type === 'reasoning' && (
        item.id === foreignSealed.id || (!linked && item.id === anotherForeign.id)
      ))?.id;
      res.writeHead(missingId ? 404 : rejected ? 400 : 200, { 'content-type': 'application/json' });
      res.end(missingId ? missing.replace(stale.id, missingId) : rejected ? invalid(rejected) : '{"output":[]}');
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url, transformRequest: [], recoveryRules: [missingReasoningItemRecoveryRule],
    });
    const remaining = [anotherForeign, anotherReference, ...retained.slice(0, 2)];
    const afterMissing = [foreignSealed, ...remaining, ...preserved];
    const request = { store: false, ...link, input: [stale, ...afterMissing] };
    const recovered = linked ? [...remaining, ...preserved] : preserved;
    expect(await post(proxy.url, request)).toEqual({ status: 200, text: '{"output":[]}' });
    expect(upstream.bodies.map((body) => JSON.parse(body)))
      .toEqual([request, { ...request, input: afterMissing }, { ...request, input: recovered }]);
  });

  it('passes through a chunked 404 above the inspection cap without dropping bytes or retrying', async () => {
    const tail = 'x'.repeat(128 * 1024);
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.write(missing);
      res.end(tail);
    });
    upstreamClose = upstream.close;
    const observed: Buffer[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [missingReasoningItemRecoveryRule],
      responseObserver: () => ({ onData: (chunk) => observed.push(chunk) }),
    });

    expect(await post(proxy.url, { store: false, input: [stale] }))
      .toEqual({ status: 404, text: missing + tail });
    expect(Buffer.concat(observed).toString()).toBe(missing + tail);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('passes through a gzip 404 whose decoded body exceeds the inspection cap', async () => {
    const original = missing + ' '.repeat(128 * 1024);
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(404, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(original));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [missingReasoningItemRecoveryRule],
    });

    expect(await post(proxy.url, { store: false, input: [stale] }))
      .toEqual({ status: 404, text: original });
    expect(upstream.bodies).toHaveLength(1);
  });

  it.each([
    { store: true, firstError: missing, requestCount: 1 },
    { store: false, firstError: '{"error":"route not found"}', requestCount: 1 },
    { store: false, firstError: missing, requestCount: 2 },
  ])('preserves $firstError with store=$store after the available retry budget', async ({ store, firstError, requestCount }) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(firstError);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [missingReasoningItemRecoveryRule],
    });

    expect(await post(proxy.url, { store, input: [stale] })).toEqual({ status: 404, text: firstError });
    expect(upstream.bodies).toHaveLength(requestCount);
  });
});

describe('anthropic-compat-proxy loopback port guard', () => {
  it('tracks Fetch standard bad ports used by HTTP clients', () => {
    expect(isFetchBlockedPort(6000)).toBe(true);
    expect(isFetchBlockedPort(6001)).toBe(false);
    expect(isFetchBlockedPort(6063)).toBe(false);
    expect(isFetchBlockedPort(6566)).toBe(true);
    expect(isFetchBlockedPort(6667)).toBe(true);
    expect(isFetchBlockedPort(6679)).toBe(true);
    expect(isFetchBlockedPort(10080)).toBe(true);
    expect(isFetchBlockedPort(49152)).toBe(false);
  });

  it('returns a proxy URL that fetch can request directly', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const port = Number(new URL(proxy.url).port);
    expect(isFetchBlockedPort(port)).toBe(false);

    const result = await post(proxy.url, { model: 'test-model' });
    expect(result).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
  });

  it('connects directly to an IPv6 literal and keeps the brackets in the HTTP Host header', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ host: req.headers.host }));
    });
    const port = await listenOnFetchSafeLoopbackPort(server, '::1', {});
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));
    proxy = await createAnthropicCompatProxy({ upstream: `http://[::1]:${port}`, transformRequest: [] });

    const result = await post(proxy.url, { model: 'x', input: 'hello' });
    expect(result.status).toBe(200);
    expect(new URL(`http://${JSON.parse(result.text).host}`).hostname).toBe('[::1]');
  });

  it('reports a refused loopback upstream as "nothing is listening" with a stable code (#4100)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const port = Number(new URL(upstream.url).port);
    await upstream.close();

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const result = await post(proxy.url, { model: 'test-model' });
    expect(result.status).toBe(502);
    const json = JSON.parse(result.text) as { error: { type: string; code?: string; message: string } };
    expect(json.error.type).toBe('proxy_error');
    expect(json.error.code).toBe('upstream_loopback_refused');
    expect(json.error.message).toMatch(new RegExp(`connect ECONNREFUSED 127\\.0\\.0\\.1:${port}`));
    expect(json.error.message).toMatch(/nothing is listening on that local port/);
    expect(json.error.message).toMatch(/local proxy or an SSH tunnel/);
  });

  it.each([false, true])('logs upstream upload failures safely (debug: %s)', async (debug) => {
    const server = createServer((req) => {
      req.once('data', () => req.socket.destroy());
    });
    const port = await listenOnAvailableLoopbackPort(server);
    upstreamClose = () => new Promise<void>((r) => server.close(() => r()));
    const errors: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: `http://127.0.0.1:${port}/base?key=secret-in-query`,
      transformRequest: [],
      logger: { isDebugEnabled: () => debug, error: (msg, ctx) => errors.push({ msg, ctx }) },
    });

    const payload = { model: 'test-model', input: 'x'.repeat(4 * 1024 * 1024) };
    const result = await post(proxy.url, payload);

    expect(result.status).toBe(502);
    expect(JSON.parse(result.text).error.message).toMatch(/^upstream unreachable: /);
    const failure = errors.find((e) => e.msg === 'upstream request failed');
    if (!debug) {
      expect(errors).toEqual([{ msg: 'upstream request failed', ctx: { reason: 'request-error' } }]);
      return;
    }
    expect(failure?.ctx).toMatchObject({
      upstreamOrigin: `http://127.0.0.1:${port}`,
      bodyBytes: Buffer.byteLength(JSON.stringify(payload)),
      reusedSocket: false,
      elapsedMs: expect.any(Number),
    });
    expect(failure?.ctx?.errorCode).toMatch(/^(?:EPIPE|ECONNRESET)$/);
    expect(JSON.stringify(failure?.ctx)).not.toContain('secret-in-query');
  });

  it('pipes successful response bodies through a request-scoped transform', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      const payload = '{"source":"upstream"}';
      res.writeHead(200, {
        'content-type': 'application/json', 'content-length': String(payload.length),
      }).end(payload);
    });
    upstreamClose = upstream.close;
    let requestBody = '';

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [(body) => ({ ...(body as object), routed: true })],
      transformResponse: (ctx) => {
        requestBody = ctx.requestBody.toString('utf8');
        return new Transform({
          transform(chunk, _encoding, callback) {
            callback(null, String(chunk).replace('upstream', 'adapted-provider'));
          },
        });
      },
    });

    const response = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{"model":"test-model"}',
    });
    expect(await response.json()).toEqual({ source: 'adapted-provider' });
    expect(response.headers.get('content-length')).toBeNull();
    expect(JSON.parse(requestBody)).toEqual({ model: 'test-model', routed: true });
  });

  it.each([false, true])('creates the stream adapter with verified MIME (upstream header: %s)', async (withMime) => {
    const sse = 'data: {"type":"response.created"}\n\n';
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, {
        ...(withMime ? { 'content-type': 'text/event-stream' } : {}),
        'content-length': Buffer.byteLength(sse),
      });
      res.write(sse.slice(0, 3));
      setImmediate(() => res.end(sse.slice(3)));
    });
    upstreamClose = upstream.close;
    const transformResponse = vi.fn((ctx) => {
      if (ctx.responseHeaders['content-type'] !== 'text/event-stream') {
        throw new Error(`unsupported content type '${ctx.responseHeaders['content-type'] ?? ''}'`);
      }
      return new Transform({
        transform(chunk, _encoding, callback) {
          callback(null, chunk);
        },
        flush(callback) {
          callback(null, ': adapted\n\n');
        },
      });
    });
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformResponse });
    const response = await fetch(`${proxy.url}/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: true }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('content-length')).toBeNull();
    expect(await response.text()).toBe(`${sse}: adapted\n\n`);
    expect(transformResponse).toHaveBeenCalledOnce();
  });

  it('returns 502 before committing inferred SSE if adapter construction fails', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200).end('data: {"type":"response.created"}\n\n');
    });
    upstreamClose = upstream.close;
    const transformResponse = vi.fn(() => { throw new Error('adapter unavailable'); });
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformResponse });
    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    expect(JSON.parse(result.text).error.code).toBe('response_transform_unavailable');
    expect(transformResponse).toHaveBeenCalledOnce();
  });

  it.each(['reject', 'oversize', 'stale'])('does not forward a route body rewrite that is %s', async (mode) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => res.end('{}'));
    upstreamClose = upstream.close;
    let current = true;
    const rewrite = vi.fn(async () => {
      if (mode === 'reject') throw new Error('Invalid request');
      if (mode === 'stale') current = false;
      return { body: Buffer.from('x'.repeat(mode === 'oversize' ? 200 : 2)) };
    });
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      maxRequestBodyBytes: 100,
      bypassRequestTransforms: () => true,
      routingTransform: () => ({ transformRequestBody: rewrite, dispatchGenerationValid: () => current }),
    });
    const result = await post(proxy.url, { model: 'test' });
    expect(result.status).toBe(mode === 'reject' ? 502 : mode === 'oversize' ? 413 : 503);
    expect(rewrite).toHaveBeenCalledOnce();
    expect(upstream.bodies).toEqual([]);
  });

  it('can preserve an image request body without changing normal response transforms', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = upstream.close;

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [(body) => ({ ...(body as object), transformed: true })],
      bypassRequestTransforms: (_body, ctx) => ctx.url.endsWith('/images/generations'),
    });

    await fetch(`${proxy.url}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"gpt-image-2","prompt":"draw"}',
    });
    await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"chat-model"}',
    });

    expect(upstream.bodies).toEqual([
      '{"model":"gpt-image-2","prompt":"draw"}',
      '{"model":"chat-model","transformed":true}',
    ]);
  });

  it('routes selected multipart requests while preserving their original bytes and headers', async () => {
    const defaultUpstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(500).end();
    });
    const routedUpstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    upstreamClose = async () => {
      await Promise.all([defaultUpstream.close(), routedUpstream.close()]);
    };
    const boundary = 'cindy-image-boundary';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\ndraw\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="raw.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from([0, 255, 13, 10, 128, 42]),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    proxy = await createAnthropicCompatProxy({
      upstream: defaultUpstream.url,
      transformRequest: [() => ({ should: 'never run' })],
      routeOpaqueRequestBody: (ctx) => ctx.url === '/_cindy/custom-provider/route/images/edits',
      bypassRequestTransforms: (_body, ctx) =>
        ctx.url === '/_cindy/custom-provider/route/images/edits',
      routingTransform: (parsed, ctx) => {
        expect(parsed).toBeUndefined();
        expect(ctx.headers['content-type']).toBe(`multipart/form-data; boundary=${boundary}`);
        return {
          upstreamOverride: routedUpstream.url,
          pathOverride: '/images/edits',
          headerOverride: { authorization: 'Bearer routed-key' },
        };
      },
    });

    const response = await fetch(`${proxy.url}/_cindy/custom-provider/route/images/edits`, {
      method: 'POST',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(body.length),
        authorization: 'Bearer loopback-placeholder',
      },
      body,
    });

    expect(response.status).toBe(200);
    expect(defaultUpstream.rawBodies).toHaveLength(0);
    expect(routedUpstream.paths).toEqual(['/images/edits']);
    expect(routedUpstream.rawBodies[0]).toEqual(body);
    expect(routedUpstream.headers[0]?.['content-type']).toBe(
      `multipart/form-data; boundary=${boundary}`,
    );
    expect(routedUpstream.headers[0]?.['content-length']).toBe(String(body.length));
    expect(routedUpstream.headers[0]?.authorization).toBe('Bearer routed-key');
  });

  it('reports content-free lifecycle events at real JSON, multipart, and transport terminal points', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"private":"response"}');
    });
    upstreamClose = upstream.close;
    const events: Array<Record<string, unknown>> = [];
    const prefix = '/_cindy/custom-provider/0123456789abcdefabcd';

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      routeOpaqueRequestBody: (ctx) => ctx.url === `${prefix}/images/edits`,
      routingTransform: (_body, ctx) => ({
        pathOverride: ctx.url.endsWith('/images/edits')
          ? '/images/edits'
          : ctx.url.endsWith('/images/generations')
            ? '/images/generations'
            : ctx.url,
        ...(ctx.url.startsWith(`${prefix}/images/`)
          ? { forwardLifecycle: {
          onStart: () => events.push({ type: 'start' }),
          onComplete: (status) => events.push({ type: 'complete', status }),
          onFailure: (failure, status) => events.push({
            type: 'transport-error',
            failure,
            ...(status === undefined ? {} : { status }),
          }),
            } }
          : {}),
      }),
    });

    const generation = await fetch(`${proxy.url}${prefix}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"prompt":"private prompt"}',
    });
    expect(generation.status).toBe(201);

    const multipart = Buffer.from('private multipart bytes');
    const edit = await fetch(`${proxy.url}${prefix}/images/edits`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=private-boundary' },
      body: multipart,
    });
    expect(edit.status).toBe(201);

    await fetch(`${proxy.url}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await fetch(`${proxy.url}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(events).toEqual([
      { type: 'start' },
      { type: 'complete', status: 201 },
      { type: 'start' },
      { type: 'complete', status: 201 },
    ]);

    await upstream.close();
    upstreamClose = async () => undefined;
    const unavailable = await fetch(`${proxy.url}${prefix}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"prompt":"must not reach lifecycle callbacks"}',
    });
    expect(unavailable.status).toBe(502);
    expect(events.slice(4)).toEqual([
      { type: 'start' },
      { type: 'transport-error', failure: 'request-error' },
    ]);
    expect(JSON.stringify(events)).not.toMatch(
      /private prompt|multipart|boundary|response|127\.0\.0\.1|ECONNREFUSED/,
    );
  });

  it('emits one terminal lifecycle event for HTTP errors, aborted responses, and successful retry', async () => {
    const retryAttempts = new Map<string, number>();
    const upstream = await startFakeUpstream((_idx, body, res) => {
      const request = JSON.parse(body) as { mode?: string };
      if (request.mode === 'http-error') {
        res.writeHead(503, { 'content-type': 'application/json' }).end('{"private":"failure"}');
        return;
      }
      if (request.mode === 'aborted-response') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"private":"partial"');
        setImmediate(() => res.destroy());
        return;
      }
      const attempts = (retryAttempts.get(request.mode ?? '') ?? 0) + 1;
      retryAttempts.set(request.mode ?? '', attempts);
      if (request.mode === 'retry-success' && attempts === 1) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(ENC_ERROR_BODY);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    upstreamClose = upstream.close;
    const events: Array<Record<string, unknown>> = [];
    let requestId = 0;

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      routingTransform: () => {
        const id = ++requestId;
        return {
          forwardLifecycle: {
            onStart: () => events.push({ id, type: 'start' }),
            onComplete: (status) => events.push({ id, type: 'complete', status }),
            onFailure: (failure, status) => events.push({
              id,
              type: 'failure',
              failure,
              ...(status === undefined ? {} : { status }),
            }),
          },
        };
      },
    });

    expect((await post(proxy.url, { mode: 'http-error' })).status).toBe(503);
    await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'aborted-response' }),
    }).then((response) => response.text()).catch(() => undefined);
    expect((await post(proxy.url, {
      mode: 'retry-success',
      input: [{ type: 'reasoning', encrypted_content: 'gAAA-private' }],
    })).status).toBe(200);

    expect(upstream.bodies).toHaveLength(4);
    expect(events.filter((event) => event.id === 1)).toEqual([
      { id: 1, type: 'start' },
      { id: 1, type: 'complete', status: 503 },
    ]);
    expect(events.filter((event) => event.id === 2)).toEqual([
      { id: 2, type: 'start' },
      {
        id: 2,
        type: 'failure',
        failure: expect.stringMatching(/^response-(error|aborted|closed)$/),
        status: 200,
      },
    ]);
    expect(events.filter((event) => event.id === 3)).toEqual([
      { id: 3, type: 'start' },
      { id: 3, type: 'complete', status: 200 },
    ]);
  });

  it('settles retry rejection and retry hook failure without a second upstream attempt', async () => {
    let mode: 'idle' | 'reject' | 'throw' = 'idle';
    const upstream = await startFakeUpstream((_idx, body, res) => {
      mode = (JSON.parse(body) as { mode: 'reject' | 'throw' }).mode;
      res.writeHead(400, { 'content-type': 'application/json' }).end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    const events: Array<Record<string, unknown>> = [];
    let requestId = 0;

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      routingTransform: () => {
        const id = ++requestId;
        return {
          forwardLifecycle: {
            onStart: () => events.push({ id, type: 'start' }),
            onComplete: (status) => events.push({ id, type: 'complete', status }),
            onFailure: (failure) => events.push({ id, type: 'failure', failure }),
          },
        };
      },
      revalidateBeforeDispatch: () => {
        if (mode === 'throw') throw new Error('private retry hook error');
        if (mode === 'reject') {
          return {
            localHandler: async ({ res }) => {
              res.writeHead(503, { 'content-type': 'application/json' }).end('{}');
            },
          };
        }
        return null;
      },
    });

    expect((await post(proxy.url, {
      mode: 'reject',
      input: [{ type: 'reasoning', encrypted_content: 'gAAA-private' }],
    })).status).toBe(503);
    mode = 'idle';
    expect((await post(proxy.url, {
      mode: 'throw',
      input: [{ type: 'reasoning', encrypted_content: 'gAAA-private' }],
    })).status).toBe(503);

    expect(upstream.bodies).toHaveLength(2);
    expect(events).toEqual([
      { id: 1, type: 'start' },
      { id: 1, type: 'failure', failure: 'retry-rejected' },
      { id: 2, type: 'start' },
      { id: 2, type: 'failure', failure: 'retry-error' },
    ]);
    expect(JSON.stringify(events)).not.toContain('private retry hook error');
  });

  it('rejects a transparent retry when its routed credential generation changes', async () => {
    let generationValid = true;
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      generationValid = false;
      res.writeHead(400, { 'content-type': 'application/json' }).end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    const events: Array<Record<string, unknown>> = [];

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      routingTransform: () => ({
        headerOverride: { authorization: 'Bearer old-generation-fixture' },
        dispatchGenerationValid: () => generationValid,
        forwardLifecycle: {
          onStart: () => events.push({ type: 'start' }),
          onComplete: (status) => events.push({ type: 'complete', status }),
          onFailure: (failure) => events.push({ type: 'failure', failure }),
        },
      }),
    });

    expect((await post(proxy.url, {
      input: [{ type: 'reasoning', encrypted_content: 'gAAA-private' }],
    })).status).toBe(503);
    expect(upstream.bodies).toHaveLength(1);
    expect(upstream.headers).toHaveLength(1);
    expect(upstream.headers[0]?.authorization).toBe('Bearer old-generation-fixture');
    expect(events).toEqual([
      { type: 'start' },
      { type: 'failure', failure: 'retry-rejected' },
    ]);
  });

  it('rejects an already-stale routed decision before its first upstream dispatch', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    upstreamClose = upstream.close;
    const events: Array<Record<string, unknown>> = [];

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      routingTransform: () => ({
        dispatchGenerationValid: () => false,
        forwardLifecycle: {
          onStart: () => events.push({ type: 'start' }),
          onComplete: (status) => events.push({ type: 'complete', status }),
          onFailure: (failure) => events.push({ type: 'failure', failure }),
        },
      }),
    });

    expect((await post(proxy.url, { input: [] })).status).toBe(503);
    expect(upstream.bodies).toHaveLength(0);
    expect(upstream.headers).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it('settles a client cancellation while waiting for retry revalidation', async () => {
    let releaseGate!: () => void;
    let markGateEntered!: () => void;
    const gateEntered = new Promise<void>((resolve) => { markGateEntered = resolve; });
    const gateReleased = new Promise<void>((resolve) => { releaseGate = resolve; });
    let retryPending = false;
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      retryPending = true;
      res.writeHead(400, { 'content-type': 'application/json' }).end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    const events: Array<Record<string, unknown>> = [];

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      routingTransform: () => ({
        forwardLifecycle: {
          onStart: () => events.push({ type: 'start' }),
          onComplete: (status) => events.push({ type: 'complete', status }),
          onFailure: (failure) => events.push({ type: 'failure', failure }),
        },
      }),
      revalidateBeforeDispatch: () => retryPending
        ? {
            localHandler: async () => {
              markGateEntered();
              await gateReleased;
            },
          }
        : null,
    });

    const controller = new AbortController();
    const request = fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: [{ type: 'reasoning', encrypted_content: 'gAAA-private' }],
      }),
      signal: controller.signal,
    }).catch(() => null);
    await gateEntered;
    controller.abort();
    await request;
    await vi.waitFor(() => expect(events).toEqual([
      { type: 'start' },
      { type: 'failure', failure: 'client-aborted' },
    ]));
    releaseGate();
    await new Promise((resolve) => setImmediate(resolve));

    expect(upstream.bodies).toHaveLength(1);
    expect(events).toEqual([
      { type: 'start' },
      { type: 'failure', failure: 'client-aborted' },
    ]);
  });

  it('settles request-scoped transform state for each locally handled route', async () => {
    const onRequestSettled = vi.fn();
    const requestTransform: RequestTransform = vi.fn((body) => body);
    requestTransform.onRequestSettled = onRequestSettled;
    proxy = await createAnthropicCompatProxy({
      upstream: 'http://127.0.0.1:1',
      routingTransform: () => ({
        localHandler: async ({ res }) => { res.writeHead(200).end('{}'); },
      }),
      transformRequest: [requestTransform],
    });

    for (const model of ['first', 'second']) {
      expect((await post(proxy.url, { model })).status).toBe(200);
    }
    expect(requestTransform).not.toHaveBeenCalled();
    expect(onRequestSettled.mock.calls).toEqual([[1], [2]]);
  });

  it('settles request-scoped transform state after a non-2xx response', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'provider_unavailable' } }));
    });
    upstreamClose = upstream.close;
    const onRequestSettled = vi.fn();
    const requestTransform: RequestTransform = (body) => body;
    requestTransform.onRequestSettled = onRequestSettled;

    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [requestTransform],
    });

    const response = await post(proxy.url, { model: 'test-model' });

    expect(response.status).toBe(503);
    expect(onRequestSettled).toHaveBeenCalledOnce();
    expect(onRequestSettled).toHaveBeenCalledWith(1);
  });

  it('settles request-scoped transform state when the client closes during an async transform', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    upstreamClose = upstream.close;
    let resolveTransform!: () => void;
    let markTransformStarted!: () => void;
    const transformStarted = new Promise<void>((resolve) => {
      markTransformStarted = resolve;
    });
    const transformReleased = new Promise<void>((resolve) => {
      resolveTransform = resolve;
    });
    const onRequestSettled = vi.fn();
    const requestTransform: RequestTransform = async (body) => {
      markTransformStarted();
      await transformReleased;
      return body;
    };
    requestTransform.onRequestSettled = onRequestSettled;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [requestTransform],
    });

    const controller = new AbortController();
    const response = fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"test-model"}',
      signal: controller.signal,
    }).catch(() => null);
    await transformStarted;
    controller.abort();
    await response;
    expect(onRequestSettled).not.toHaveBeenCalled();

    resolveTransform();
    await vi.waitFor(() => expect(onRequestSettled).toHaveBeenCalledOnce());
    expect(onRequestSettled).toHaveBeenCalledWith(1);
  });

  it('fails the client when a response transform rejects during async flush', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      transformResponse: () => new Transform({
        transform(chunk, _encoding, callback) {
          callback(null, chunk);
        },
        flush(callback) {
          setImmediate(() => callback(new Error('response transform flush failed')));
        },
      }),
    });

    const controller = new AbortController();
    const resultPromise = fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"test-model"}',
      signal: controller.signal,
    }).then(async (response) => {
      await response.text();
      return 'resolved' as const;
    }).catch(() => 'rejected' as const);
    const result = await Promise.race([
      resultPromise,
      // real-wait: bound the proxy request while the upstream cancellation path is under test.
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000)),
    ]);
    controller.abort();

    expect(result).toBe('rejected');
  });

  it('jumps out of a Windows excluded-port range after EACCES and cleans listeners', async () => {
    const attemptedPorts: number[] = [];
    let boundPort = 0;
    const fakeServer = new EventEmitter() as EventEmitter & {
      address: () => { address: string; family: string; port: number } | null;
      listen: (port: number) => void;
    };
    fakeServer.address = () => boundPort === 0
      ? null
      : { address: '127.0.0.1', family: 'IPv4', port: boundPort };
    fakeServer.listen = (port: number) => {
      attemptedPorts.push(port);
      queueMicrotask(() => {
        if (attemptedPorts.length === 1) {
          fakeServer.emit(
            'error',
            Object.assign(new Error('permission denied'), { code: 'EACCES' }),
          );
          return;
        }
        boundPort = port;
        fakeServer.emit('listening');
      });
    };

    const random = vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.05)
      .mockReturnValueOnce(0.75);
    try {
      const port = await listenOnFetchSafeLoopbackPort(
        fakeServer as unknown as Server,
        '127.0.0.1',
        {},
      );
      expect(port).toBe(61440);
      expect(attemptedPorts).toEqual([49971, 61440]);
      expect(fakeServer.listenerCount('error')).toBe(0);
      expect(fakeServer.listenerCount('listening')).toBe(0);
    } finally {
      random.mockRestore();
    }
  });

  it('closes a listening proxy server before rejecting an invalid address', async () => {
    let closed = false;
    const fakeServer = new EventEmitter() as EventEmitter & {
      address: () => null;
      close: (callback: () => void) => void;
      listen: () => void;
    };
    fakeServer.address = () => null;
    fakeServer.close = (callback) => {
      closed = true;
      queueMicrotask(callback);
    };
    fakeServer.listen = () => queueMicrotask(() => fakeServer.emit('listening'));

    await expect(listenOnFetchSafeLoopbackPort(
      fakeServer as unknown as Server,
      '127.0.0.1',
      {},
    )).rejects.toThrow('anthropic-compat-proxy: failed to bind loopback port');
    expect(closed).toBe(true);
    expect(fakeServer.listenerCount('error')).toBe(0);
    expect(fakeServer.listenerCount('listening')).toBe(0);
  });

  it('closes a listening test server before rejecting an invalid address', async () => {
    let closed = false;
    const fakeServer = new EventEmitter() as EventEmitter & {
      address: () => null;
      close: (callback: () => void) => void;
      listen: () => void;
    };
    fakeServer.address = () => null;
    fakeServer.close = (callback) => {
      closed = true;
      queueMicrotask(callback);
    };
    fakeServer.listen = () => queueMicrotask(() => fakeServer.emit('listening'));

    await expect(
      listenOnAvailableLoopbackPort(fakeServer as unknown as Server),
    ).rejects.toThrow('test loopback server failed to resolve its listening port');
    expect(closed).toBe(true);
    expect(fakeServer.listenerCount('error')).toBe(0);
    expect(fakeServer.listenerCount('listening')).toBe(0);
  });

  it('reports a stable Error after exhausting test-server bind retries', async () => {
    const fakeServer = new EventEmitter() as EventEmitter & {
      address: () => null;
      listen: () => void;
    };
    fakeServer.address = () => null;
    fakeServer.listen = () => queueMicrotask(() => {
      fakeServer.emit(
        'error',
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
    });

    await expect(
      listenOnAvailableLoopbackPort(fakeServer as unknown as Server),
    ).rejects.toThrow(
      'test loopback server failed to bind after 32 attempts; last error permission denied',
    );
    expect(fakeServer.listenerCount('error')).toBe(0);
    expect(fakeServer.listenerCount('listening')).toBe(0);
  });
});

describe('anthropic-compat-proxy tool_use provider field compatibility', () => {
  const bodyWithProviderSpecificFields = {
    model: 'claude-fable-5',
    messages: [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Bash',
            input: { command: 'Get-ChildItem' },
            provider_specific_fields: null,
          },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    ],
  };

  it('strips tool_use.provider_specific_fields before forwarding by default', async () => {
    const upstream = await startFakeUpstream((_idx, body, res) => {
      expect(body).not.toContain('provider_specific_fields');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;

    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const r = await post(proxy.url, bodyWithProviderSpecificFields);

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('strips and retries once when LiteLLM rejects the provider field', async () => {
    const upstream = await startFakeUpstream((idx, body, res) => {
      if (idx === 0) {
        expect(body).toContain('provider_specific_fields');
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(TOOL_USE_PROVIDER_SPECIFIC_FIELDS_ERROR_BODY);
        return;
      }
      expect(body).not.toContain('provider_specific_fields');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createToolUseProviderSpecificFieldsRecoveryRule()],
    });

    const r = await post(proxy.url, bodyWithProviderSpecificFields);

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
  });
});

describe('unsupported native tool references (#8593)', () => {
  const request = {
    model: 'opencode-go/glm-5.3-flash', max_tokens: 128,
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'Find the lookup tool' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'search-1', name: 'ToolSearch', input: { query: 'lookup' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'search-1',
        content: [{ type: 'tool_reference', tool_name: 'lookup' }, { type: 'text', text: 'found' }] }] },
    ],
  };
  it.each(['encrypted', 'empty-thinking'] as const)('preserves native tool references when %s recovery retries', async kind => {
    const error = kind === 'encrypted' ? ENC_ERROR_BODY
      : JSON.stringify({ error: { message: 'each thinking block must contain thinking' } });
    const upstream = await startFakeUpstream((index, _raw, res) => {
      res.writeHead(index === 0 ? 400 : 200, { 'content-type': 'application/json' });
      res.end(index === 0 ? error : JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true }), createEmptyThinkingRecoveryRule(),
        createToolReferenceRecoveryRule()] });
    const input = kind === 'encrypted' ? { ...request, encrypted_content: 'ciphertext' }
      : { ...request, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '' },
        ...request.messages[1]!.content] }, request.messages[2]] };
    const response = await post(proxy.url, input);
    expect(response.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    const retried = JSON.parse(upstream.bodies[1]!);
    expect(retried.encrypted_content).toBeUndefined();
    expect(retried.messages).toEqual(kind === 'encrypted' ? request.messages
      : [{ role: 'assistant', content: request.messages[1]!.content }, request.messages[2]]);
    expect(retried.tools).toEqual(request.tools);
  });
  it.each(['unsupported', 'supported', 'unrelated-error'] as const)('%s upstream preserves the retry boundary', async mode => {
    const upstream = await startFakeUpstream((_idx, raw, res) => {
      const body = JSON.parse(raw);
      const content = body.messages.at(-1).content[0].content;
      const rejected = mode === 'unrelated-error' || mode === 'unsupported' && content[0].type === 'tool_reference';
      res.writeHead(rejected ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rejected ? { error: { message: mode === 'unrelated-error'
        ? 'invalid API key' : 'messages[6].content[0].content[0].type: content type tool_reference requires a native Anthropic Messages target' } }
        : { ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url,
      transformRequest: [repairToolExchangeAdjacency, dedupeDuplicateToolUseIds],
      recoveryRules: [createToolReferenceRecoveryRule()] });
    for (let turn = 0; turn < 2; turn++) {
      const response = await fetch(`${proxy.url}/v1/messages`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
      expect(response.status).toBe(mode === 'unrelated-error' ? 400 : 200);
      await response.text();
    }
    expect(upstream.bodies).toHaveLength(mode === 'unsupported' ? 4 : 2);
    if (mode === 'unsupported') {
      const retried = JSON.parse(upstream.bodies[1]!);
      expect(retried.messages.at(-1).content[0]).toEqual({ type: 'tool_result', tool_use_id: 'search-1',
        content: [{ type: 'text', text: 'Available tool: lookup' }, { type: 'text', text: 'found' }] });
      expect(retried.tools).toEqual(request.tools);
    } else expect(JSON.parse(upstream.bodies[0]!)).toEqual(request);
  });
});

describe('native MCP history recovery', () => {
  const nativeUse = {
    type: 'mcp_tool_use', id: 'mcp-1', name: 'lookup', server_name: 'example', input: { query: 'color' },
  };
  const nativeResult = {
    type: 'mcp_tool_result', tool_use_id: 'mcp-1', is_error: false,
    content: [{ type: 'text', text: 'color: blue' }],
  };
  const ordinaryUse = { type: 'tool_use', id: 'tool-1', name: 'echo', input: {} };
  const ordinaryResult = { type: 'tool_result', tool_use_id: 'tool-1', content: 'echoed' };
  const request = {
    model: 'MiniMax-test', max_tokens: 128,
    tools: [{ name: 'echo', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'Look up the color' },
      { role: 'assistant', content: [{ type: 'text', text: 'Looking it up' }, nativeUse, nativeResult, ordinaryUse] },
      { role: 'user', content: [ordinaryResult, { type: 'text', text: 'Continue' }] },
    ],
  };
  const rejection = "invalid params, messages.1.content.1: unsupported content type 'mcp_tool_use' (2013)";

  it.each([
    ['recovered', 200, 2],
    ['accepted', 200, 1],
    ['unrelated rejection', 400, 1],
    ['still rejected after retry', 400, 2],
  ] as const)('%s keeps the original exchange and bounds the retry', async (scenario, expectedStatus, count) => {
    const upstream = await startFakeUpstream((index, _raw, res) => {
      const accepted = scenario === 'accepted' || (scenario === 'recovered' && index > 0);
      res.writeHead(accepted ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(accepted ? { content: [{ type: 'text', text: 'blue' }] } : {
        error: { message: scenario === 'unrelated rejection' ? 'invalid API key' : rejection },
      }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [repairToolExchangeAdjacency, dedupeDuplicateToolUseIds],
      recoveryRules: [createToolReferenceRecoveryRule(), createNativeMcpHistoryRecoveryRule()],
    });

    const response = await post(proxy.url, request);

    expect(response.status).toBe(expectedStatus);
    expect(upstream.bodies).toHaveLength(count);
    expect(JSON.parse(upstream.bodies[0]!)).toEqual(request);
    if (count === 2) {
      const retried = JSON.parse(upstream.bodies[1]!);
      const content = retried.messages[1].content;
      expect(content[0]).toEqual(request.messages[1]!.content[0]);
      expect(content[1]).toEqual({ type: 'text', text: 'Historical MCP call: ' + JSON.stringify(nativeUse) });
      expect(content[2]).toEqual({ type: 'text', text: 'Historical MCP result: ' + JSON.stringify(nativeResult) });
      expect(content[3]).toEqual(ordinaryUse);
      expect(retried.messages[2]).toEqual(request.messages[2]);
      expect(retried.tools).toEqual(request.tools);
    }
  });
});

describe('Anthropic context management rejection (#7041)', () => {
  const request = {
    model: 'claude-opus-test', max_tokens: 128,
    context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
    messages: [{ role: 'user', content: 'hello' }],
  };
  it.each([
    [400, 'ValidationException: context_management: Extra inputs are not permitted', 200, 2],
    [400, 'ValidationException: context_management: Extra inputs are not permitted', 400, 2],
    [200, '{}', 200, 1],
    [400, 'ValidationException: unrelated_field: Extra inputs are not permitted', 400, 1],
  ] as const)('only retries an explicit context_management rejection (%s, %s)', async (status, error, expectedStatus, count) => {
    const upstream = await startFakeUpstream((index, _body, res) => {
      res.writeHead(index === 0 ? status : expectedStatus, { 'content-type': 'application/json' });
      res.end(index === 0 ? JSON.stringify({ error: { message: error } }) : '{}');
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url, transformRequest: [],
      recoveryRules: [createAnthropicContextManagementRecoveryRule()],
    });
    const response = await post(proxy.url, request);
    expect(response.status).toBe(expectedStatus);
    expect(upstream.bodies).toHaveLength(count);
    expect(JSON.parse(upstream.bodies[0]!)).toEqual(request);
    if (count === 2) {
      expect(JSON.parse(upstream.bodies[1]!)).toEqual({
        model: request.model, max_tokens: request.max_tokens, messages: request.messages,
      });
    }
  });
});

describe('anthropic-compat-proxy encrypted content retry', () => {
  it('normalizes and retries the vLLM Qwen Responses incompatibility once', async () => {
    const upstream = await startFakeUpstream((idx, body, res) => {
      if (idx === 0) {
        expect(JSON.parse(body)).toMatchObject({
          instructions: 'base instructions',
          reasoning: { effort: 'high' },
          input: [
            { type: 'message', role: 'developer', content: 'permissions' },
            { type: 'message', role: 'user', content: 'hello' },
          ],
        });
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            message: 'Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.',
            type: 'BadRequestError',
          },
        }));
        return;
      }
      expect(JSON.parse(body)).toEqual({
        model: 'qwen3.8-27b-fp8',
        reasoning: { effort: 'xhigh' },
        input: [
          { type: 'message', role: 'system', content: 'base instructions' },
          { type: 'message', role: 'system', content: 'permissions' },
          { type: 'message', role: 'user', content: 'hello' },
        ],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createVllmResponsesCompatibilityRule()],
    });

    const result = await post(proxy.url, {
      model: 'qwen3.8-27b-fp8',
      instructions: 'base instructions',
      reasoning: { effort: 'high' },
      input: [
        { type: 'message', role: 'developer', content: 'permissions' },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    });

    expect(result.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('omits output_config.effort and retries once when a custom Anthropic gateway rejects the effort (#5032)', async () => {
    const upstream = await startFakeUpstream((idx, rawBody, res) => {
      const body = JSON.parse(rawBody) as { output_config?: { effort?: string } };
      if (idx === 0) {
        expect(body.output_config?.effort).toBe('high');
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.' },
        }));
        return;
      }
      expect(body).not.toHaveProperty('output_config');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createAnthropicEffortCompatibilityRule()],
    });

    const result = await post(proxy.url, {
      model: 'Qwen3.8-Flash-Next',
      max_tokens: 1024,
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(result.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('surfaces the gateway effort rejection as-is when the rule is not registered (#5032 baseline)', async () => {
    const upstream = await startFakeUpstream((_idx, _rawBody, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.' } }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [], recoveryRules: [] });

    const result = await post(proxy.url, {
      model: 'Qwen3.8-Flash-Next',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(result.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('does not retry an unrelated 400 through the effort rule (#5032)', async () => {
    const upstream = await startFakeUpstream((_idx, _rawBody, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages: at least one message is required' } }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createAnthropicEffortCompatibilityRule()],
    });

    const result = await post(proxy.url, {
      model: 'Qwen3.8-Flash-Next',
      output_config: { effort: 'high' },
      messages: [],
    });

    expect(result.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('preserves readable agent progress when foreign reasoning ciphertext triggers recovery', async () => {
    const upstream = await startFakeUpstream((_idx, rawBody, res) => {
      const body = JSON.parse(rawBody) as {
        input?: Array<{ type?: string; content?: unknown[]; encrypted_content?: unknown }>;
      };
      const encryptedParts = (body.input ?? [])
        .filter((item) => item.type === 'agent_message' && Array.isArray(item.content))
        .flatMap((item) => item.content ?? [])
        .filter((part): part is Record<string, unknown> => (
          typeof part === 'object'
          && part !== null
          && 'type' in part
          && part.type === 'encrypted_content'
        ));
      const foreignReasoning = (body.input ?? []).some((item) => (
        item.type === 'reasoning'
        && item.encrypted_content === 'gAAAAA-foreign-reasoning'
      ));
      if (encryptedParts.some((part) => typeof part.encrypted_content !== 'string')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            message: "Missing required parameter: 'input[2].content[1].encrypted_content'.",
            code: 'missing_required_parameter',
          },
        }));
      } else if (foreignReasoning) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    const controller = createThreadStripController();
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [createActiveStripTransform({
        controller,
        enabled: () => true,
        strip: stripEncryptedContentFromBody,
      })],
      recoveryRules: [createEncryptedContentRecoveryRule({
        enabled: () => true,
        onRetry: (threadId, model) => controller.markActive(threadId, model),
      })],
    });
    const request = {
      model: 'gpt-5.6-sol',
      input: [
        { type: 'message', role: 'user', content: 'go' },
        {
          type: 'reasoning',
          id: 'foreign-reasoning',
          summary: [],
          encrypted_content: 'gAAAAA-foreign-reasoning',
        },
        {
          type: 'agent_message',
          author: '/root/progress_test',
          recipient: '/root',
          content: [
            { type: 'input_text', text: 'progress' },
            { type: 'encrypted_content', encrypted_content: 'gAAAAA-progress' },
          ],
          internal_chat_message_metadata_passthrough: { source: 'send_message' },
        },
        {
          type: 'agent_message',
          author: '/root/progress_test',
          recipient: '/root',
          content: [{ type: 'input_text', text: 'complete' }],
        },
        {
          type: 'agent_message',
          author: '/root/opaque',
          content: [{ type: 'encrypted_content', encrypted_content: 'gAAAAA-only' }],
        },
      ],
    };

    expect((await post(proxy.url, request)).status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(JSON.parse(upstream.bodies[1]).input).toEqual([
      { type: 'message', role: 'user', content: 'go' },
      {
        type: 'agent_message',
        author: '/root/progress_test',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'progress' }],
        internal_chat_message_metadata_passthrough: { source: 'send_message' },
      },
      {
        type: 'agent_message',
        author: '/root/progress_test',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'complete' }],
      },
    ]);

    expect((await post(proxy.url, request)).status).toBe(200);
    expect(upstream.bodies).toHaveLength(3);
    expect(upstream.bodies[2]).toBe(upstream.bodies[1]);
  });

  it.each([false, true])('classifies rejected compaction after safe reasoning retry (reasoning=%s)', async (reasoning) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(ENC_ERROR_BODY));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });
    const compaction = { type: 'compaction', encrypted_content: 'opaque-prior-state' };
    const message = { role: 'user', content: 'keep the original fact' };
    const result = await post(proxy.url, { model: 'gpt-6-astra', input: [
      message, compaction,
      ...(reasoning ? [{ type: 'reasoning', encrypted_content: 'old-credentials' }] : []),
    ] });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text).error.code).toBe('CINDY_ENCRYPTED_COMPACTION_INCOMPATIBLE');
    expect(upstream.bodies).toHaveLength(reasoning ? 2 : 1);
    const final = JSON.parse(upstream.bodies.at(-1)!);
    expect(final.input).toContainEqual(compaction);
    expect(final.input).toContainEqual(message);
    expect(final.input.some((item: { type?: string }) => item.type === 'reasoning')).toBe(false);
  });

  it('preserves a compatible compaction without retry or classification', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })] });
    const input = [{ type: 'compaction', encrypted_content: 'still-compatible' }];
    const result = await post(proxy.url, { model: 'gpt-6-astra', input });
    expect(result.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
    expect(JSON.parse(upstream.bodies[0]).input).toEqual(input);
  });

  it('leaves compaction errors unchanged when encrypted recovery is disabled', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => false })] });
    const result = await post(proxy.url, { model: 'gpt-6-astra', input: [
      { type: 'compaction', encrypted_content: 'opaque-prior-state' },
    ] });
    expect(result.text).toBe(ENC_ERROR_BODY);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('retries invalid_encrypted_content once when enabled and marks the thread active', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    let marked: { threadId: string; model: string } | null = null;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({
        enabled: () => true,
        onRetry: (threadId, model) => { marked = { threadId, model }; },
      })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ type: 'reasoning', encrypted_content: 'gAAAsecret' }] });

    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({ ok: true });
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[0]).toContain('encrypted_content');
    expect(upstream.bodies[1]).not.toContain('encrypted_content');
    expect(marked).toEqual({ threadId: 'thread-a', model: 'gpt-5.5' });
  });

  it('retries xAI encrypted_content decrypt failures on 422', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(XAI_ENC_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, { model: 'grok-4.5', input: [{ type: 'reasoning', encrypted_content: 'gAAAsecret' }] });

    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({ ok: true });
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[0]).toContain('encrypted_content');
    expect(upstream.bodies[1]).not.toContain('encrypted_content');
  });

  it('retries LiteLLM-wrapped xAI ModelInput 422 after sanitizing input', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: 'litellm.BadRequestError: XaiException - {"error":"Failed to deserialize the JSON body into the target type: data did not match any variant of untagged enum ModelInput"}',
        }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createXaiModelInputRecoveryRule()],
    });

    const r = await post(proxy.url, {
      model: 'my-custom-grok',
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'agent_message', author: 'bot', content: 'done' },
      ],
    });

    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({ ok: true });
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[0]).toContain('agent_message');
    expect(upstream.bodies[1]).not.toContain('agent_message');
    expect(JSON.parse(upstream.bodies[1]).input).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '[collab bot]\ndone' }],
      },
    ]);
  });

  it('does not rewrite OpenAI collab history when another recovery rule retries', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [
        createEncryptedContentRecoveryRule({ enabled: () => true }),
        createXaiModelInputRecoveryRule(),
      ],
    });

    const r = await post(proxy.url, {
      model: 'gpt-5.5',
      input: [
        { type: 'reasoning', encrypted_content: 'gAAAsecret' },
        { type: 'agent_message', author: 'bot', content: 'keep me' },
      ],
    });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(JSON.parse(upstream.bodies[1]).input).toEqual([
      { type: 'agent_message', author: 'bot', content: 'keep me' },
    ]);
  });

  it('does not stack encrypted-content strip onto a ModelInput 422 retry', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: 'litellm.BadRequestError: XaiException - {"error":"data did not match any variant of untagged enum ModelInput"}',
        }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [
        createEncryptedContentRecoveryRule({ enabled: () => true }),
        createXaiModelInputRecoveryRule(),
      ],
    });

    const r = await post(proxy.url, {
      model: 'grok-4.5',
      input: [
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'gAAAkeep' },
        { type: 'agent_message', author: 'bot', content: 'done' },
      ],
    });

    expect(r.status).toBe(200);
    expect(JSON.parse(upstream.bodies[1]).input).toEqual([
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'gAAAkeep' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '[collab bot]\ndone' }],
      },
    ]);
  });

  it('keeps proactive stripping active when a provider transform rewrites the model id', async () => {
    const upstream = await startFakeUpstream((_idx, body, res) => {
      if (body.includes('encrypted_content')) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(XAI_ENC_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    const controller = createThreadStripController();
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [
        createActiveStripTransform({
          controller,
          enabled: () => true,
          strip: stripEncryptedContentFromBody,
        }),
        (body) => {
          const request = body as { model?: unknown };
          if (typeof request.model !== 'string' || !request.model.startsWith('xai/')) return null;
          return { ...request, model: request.model.slice('xai/'.length) };
        },
      ],
      recoveryRules: [createEncryptedContentRecoveryRule({
        enabled: () => true,
        onRetry: (threadId, model) => controller.markActive(threadId, model),
      })],
    });
    const body = {
      model: 'xai/grok-4.5',
      input: [{ type: 'reasoning', encrypted_content: 'gAAAsecret' }],
    };

    expect((await post(proxy.url, body)).status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect((await post(proxy.url, body)).status).toBe(200);

    expect(upstream.bodies).toHaveLength(3);
    expect(upstream.bodies[2]).not.toContain('encrypted_content');
    expect(upstream.bodies.map((requestBody) => JSON.parse(requestBody).model)).toEqual([
      'grok-4.5',
      'grok-4.5',
      'grok-4.5',
    ]);
  });

  it('returns invalid_encrypted_content 400 without retry when disabled', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => false })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] });

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('passes through ordinary 400 responses without retry', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: "Unknown parameter: 'foo'", code: 'invalid_request_error' } }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] });

    expect(r.status).toBe(400);
    expect(r.text).toContain('Unknown parameter');
    expect(upstream.bodies).toHaveLength(1);
  });

  it('returns original 400 when the request has no encrypted_content to strip', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ role: 'user', content: 'hi' }] });

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('passes through 2xx requests without proactive stripping', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [] });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
    expect(upstream.bodies[0]).toContain('encrypted_content');
  });

  it('does not retry a second time after retry still returns invalid_encrypted_content', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(ENC_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] });

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('encrypted_content');
  });
});

describe('anthropic-compat-proxy image generation id retry', () => {
  it('applies other safe recovery strippers before the single retry', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    const marked: string[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [
        createEncryptedContentRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => { marked.push(`encrypted:${threadId}:${model}`); },
        }),
        createImageGenerationIdRecoveryRule({
          onRetry: (threadId, model) => { marked.push(`image:${threadId}:${model}`); },
        }),
      ],
    });

    const r = await post(proxy.url, {
      model: 'gpt-5.5',
      tools: [{ type: 'image_generation' }],
      input: [
        { type: 'reasoning', encrypted_content: 'gAAA' },
        { type: 'image_generation_end', call_id: 'ig_1', result: 'data:image/png;base64,xxx' },
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
      ],
    });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('encrypted_content');
    expect(upstream.bodies[1]).not.toContain('image_generation_end');
    expect(upstream.bodies[1]).toContain('image_generation_call');
    expect(upstream.bodies[1]).toContain('"tools":[{"type":"image_generation"}]');
    expect(marked).toEqual(['encrypted:thread-a:gpt-5.5', 'image:thread-a:gpt-5.5']);
  });

  it('retries once after removing image generation history items without id', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(IMAGE_GENERATION_ID_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: idx }));
      }
    });
    upstreamClose = upstream.close;
    let marked: { threadId: string; model: string } | null = null;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createImageGenerationIdRecoveryRule({
        onRetry: (threadId, model) => { marked = { threadId, model }; },
      })],
    });

    const r = await post(proxy.url, {
      model: 'gpt-5.5',
      input: [
        { type: 'image_generation_end', call_id: 'ig_1', result: 'data:image/png;base64,xxx' },
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
      ],
    });

    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({ ok: true });
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[0]).toContain('image_generation_end');
    expect(upstream.bodies[1]).not.toContain('image_generation_end');
    expect(upstream.bodies[1]).toContain('image_generation_call');
    expect(marked).toEqual({ threadId: 'thread-a', model: 'gpt-5.5' });
  });
});

async function postWithAuth(url: string, body: unknown, authorization: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${url}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thread-a', authorization },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function postMessages(
  url: string,
  body: unknown = { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }] },
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${url}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thread-a' },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

describe('anthropic-compat-proxy upstream base /v1 overlap (#12233)', () => {
  it('forwards /v1/messages to a /v1-suffixed base without duplicating the prefix, keeping ?beta=true', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/v1/messages?beta=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const port = await listenOnAvailableLoopbackPort(server);
    upstreamClose = () => new Promise<void>((r) => server.close(() => r()));

    proxy = await createAnthropicCompatProxy({
      upstream: `http://127.0.0.1:${port}/v1`,
      transformRequest: [],
    });

    const result = await postMessages(proxy.url);
    expect(result.status).toBe(200);
    expect(seen).toEqual(['/v1/messages?beta=true']);
  });

  it('removes only the overlapping segment for a gateway-prefixed base (/proxy/v1 → /proxy/v1/messages)', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${upstream.url}/proxy/v1`,
      transformRequest: [],
    });

    const result = await postMessages(proxy.url);
    expect(result.status).toBe(200);
    expect(upstream.paths).toEqual(['/proxy/v1/messages?beta=true']);
  });

  it('honors an explicit requestPath override through the same single join rule', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${upstream.url}/proxy/v1`,
      transformRequest: [],
      routingTransform: () => ({ pathOverride: '/v1/messages?beta=true' }),
    });

    const res = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'thread-a' },
      body: JSON.stringify({ model: 'claude-test', input: 'hi' }),
    });
    expect(res.status).toBe(200);
    expect(upstream.paths).toEqual(['/proxy/v1/messages?beta=true']);
  });

  it('keeps bases without a trailing /v1 untouched (no over-stripping)', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${upstream.url}/api`,
      transformRequest: [],
    });

    const result = await postMessages(proxy.url);
    expect(result.status).toBe(200);
    expect(upstream.paths).toEqual(['/api/v1/messages?beta=true']);
  });
});

describe('anthropic-compat-proxy routingTransform', () => {
  it('routes an explicit upstream override without resolving an unavailable default upstream', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'custom' }));
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: () => '',
      transformRequest: [],
      routingTransform: () => ({ upstreamOverride: custom.url }),
    });

    const result = await post(proxy.url, { model: 'custom-model' });
    expect(result).toEqual({ status: 200, text: JSON.stringify({ from: 'custom' }) });
    expect(custom.bodies).toHaveLength(1);
  });

  it('forwards to an exact same-origin path override instead of appending the client path', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${custom.url}/base`,
      transformRequest: [],
      routingTransform: () => ({ pathOverride: '/tenant/acme/infer?stream=1' }),
    });

    await post(proxy.url, { model: 'custom-model' });
    expect(custom.paths).toEqual(['/base/tenant/acme/infer?stream=1']);
  });

  it('accepts a root override when the upstream base already names the endpoint', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${custom.url}/inference-endpoint`,
      transformRequest: [],
      routingTransform: () => ({ pathOverride: '/' }),
    });

    await post(proxy.url, { model: 'custom-model' });
    expect(custom.paths).toEqual(['/inference-endpoint/']);
  });

  it('preserves the upstream base query when applying a path override', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${custom.url}/base?tenant=acme`,
      transformRequest: [],
      routingTransform: () => ({ pathOverride: '/infer?stream=1&next=%2fadmin' }),
    });

    await post(proxy.url, { model: 'custom-model' });
    expect(custom.paths).toEqual(['/base/infer?tenant=acme&stream=1&next=%2fadmin']);
  });

  it.each([
    '//evil.example/infer',
    '/infer#fragment',
    '/infer\r\nx-injected: yes',
    '/my path',
    '/infer\tmode',
    '/infer\u0000mode',
    '/infer\u007fmode',
    '/infer\u0085mode',
    '/café',
    '/../admin',
    '/.%2e/admin',
    '/%2e%2e%2fadmin',
    '/safe%5Cpart',
    '/a<b',
    '/infer%2',
    '/%ZZ',
    '/模型',
    '/v1\\messages',
    `/${'a'.repeat(2_048)}`,
  ])('rejects an unsafe path override before contacting the upstream: %j', async (pathOverride) => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: `${custom.url}/base`,
      transformRequest: [],
      routingTransform: () => ({ pathOverride }),
    });

    const result = await post(proxy.url, { model: 'custom-model' });
    expect(result.status).toBe(502);
    expect(JSON.parse(result.text)).toEqual({
      error: { type: 'proxy_error', message: 'selected request path invalid' },
    });
    expect(custom.paths).toHaveLength(0);
  });

  it('revalidateBeforeDispatch can divert a localHandler after routingTransform', async () => {
    let innerRan = false;
    proxy = await createAnthropicCompatProxy({
      upstream: () => '',
      transformRequest: [],
      routingTransform: () => ({
        localHandler: async ({ res }) => {
          innerRan = true;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ from: 'inner' }));
        },
      }),
      revalidateBeforeDispatch: () => ({
        localHandler: async ({ res }) => {
          res.writeHead(503, {
            'content-type': 'application/json',
            'retry-after': '1',
          });
          res.end(JSON.stringify({
            error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
          }));
        },
      }),
    });

    const result = await post(proxy.url, { model: 'subscription-direct-model' });
    expect(result.status).toBe(503);
    expect(JSON.parse(result.text)).toEqual({
      error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
    });
    expect(innerRan).toBe(false);
  });

  it('revalidates after async request transforms and does not forward', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    let pending = false;
    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [async () => {
        pending = true;
        return null;
      }],
      routingTransform: () => ({ headerOverride: { authorization: 'Bearer previous-owner' } }),
      revalidateBeforeDispatch: () => (pending
        ? {
          localHandler: async ({ res }) => {
            res.writeHead(503, {
              'content-type': 'application/json',
              'retry-after': '1',
            });
            res.end(JSON.stringify({
              error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
            }));
          },
        }
        : null),
    });

    const result = await post(proxy.url, { model: 'claude-haiku-4-5-20251001' });
    expect(result.status).toBe(503);
    expect(JSON.parse(result.text)).toEqual({
      error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
    });
    expect(custom.bodies).toHaveLength(0);
  });

  it('revalidates when owner scope changes during async transforms even if pending stays false', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    let ownerScope = 'cloud:owner-a:1';
    const ownerScopeByCtx = new WeakMap<object, string>();
    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [async () => {
        ownerScope = 'cloud:owner-b:2';
        return null;
      }],
      routingTransform: (_body, ctx) => {
        ownerScopeByCtx.set(ctx, ownerScope);
        return { headerOverride: { authorization: 'Bearer previous-owner' } };
      },
      revalidateBeforeDispatch: (_decision, ctx) => {
        const start = ctx ? ownerScopeByCtx.get(ctx) : undefined;
        if (start !== undefined && start !== ownerScope) {
          return {
            localHandler: async ({ res }) => {
              res.writeHead(503, {
                'content-type': 'application/json',
                'retry-after': '1',
              });
              res.end(JSON.stringify({
                error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
              }));
            },
          };
        }
        return null;
      },
    });

    const result = await post(proxy.url, { model: 'claude-haiku-4-5-20251001' });
    expect(result.status).toBe(503);
    expect(JSON.parse(result.text)).toEqual({
      error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
    });
    expect(custom.bodies).toHaveLength(0);
  });

  it('stamps owner scope before collecting the body so a switch during upload cannot re-baseline', async () => {
    const custom = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    let ownerScope = 'cloud:owner-a:1';
    const ownerScopeByCtx = new WeakMap<object, string>();
    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [],
      routingTransform: () => {
        ownerScope = 'cloud:owner-b:2';
        return { headerOverride: { authorization: 'Bearer previous-owner' } };
      },
      revalidateBeforeDispatch: (_decision, ctx) => {
        if (ctx && !ownerScopeByCtx.has(ctx)) ownerScopeByCtx.set(ctx, ownerScope);
        const start = ctx ? ownerScopeByCtx.get(ctx) : undefined;
        if (start !== undefined && start !== ownerScope) {
          return {
            localHandler: async ({ res }) => {
              res.writeHead(503, {
                'content-type': 'application/json',
                'retry-after': '1',
              });
              res.end(JSON.stringify({
                error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
              }));
            },
          };
        }
        return null;
      },
    });

    const result = await post(proxy.url, { model: 'claude-haiku-4-5-20251001' });
    expect(result.status).toBe(503);
    expect(JSON.parse(result.text)).toEqual({
      error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
    });
    expect(custom.bodies).toHaveLength(0);
    expect(custom.headers).toHaveLength(0);
  });

  it('revalidates owner scope before a transparent recovery retry', async () => {
    let ownerScope = 'cloud:owner-a:1';
    const ownerScopeByCtx = new WeakMap<object, string>();
    const custom = await startFakeUpstream((idx, _body, res) => {
      ownerScope = 'cloud:owner-b:2';
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [],
      routingTransform: () => ({ headerOverride: { authorization: 'Bearer previous-owner' } }),
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      revalidateBeforeDispatch: (_decision, ctx) => {
        if (ctx && !ownerScopeByCtx.has(ctx)) ownerScopeByCtx.set(ctx, ownerScope);
        const start = ctx ? ownerScopeByCtx.get(ctx) : undefined;
        if (start !== undefined && start !== ownerScope) {
          return {
            localHandler: async ({ res }) => {
              res.writeHead(503, {
                'content-type': 'application/json',
                'retry-after': '1',
              });
              res.end(JSON.stringify({
                error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
              }));
            },
          };
        }
        return null;
      },
    });

    const r = await post(proxy.url, {
      model: 'gpt-5.5',
      input: [{ type: 'reasoning', encrypted_content: 'gAAAsecret' }],
    });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.text)).toEqual({
      error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
    });
    expect(custom.bodies).toHaveLength(1);
    expect(custom.headers[0]?.authorization).toBe('Bearer previous-owner');
  });

  it('runs a local handler without resolving an unavailable default upstream', async () => {
    proxy = await createAnthropicCompatProxy({
      upstream: () => '',
      transformRequest: [],
      routingTransform: () => ({
        localHandler: async ({ res }) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ from: 'local-handler' }));
        },
      }),
    });

    const result = await post(proxy.url, { model: 'subscription-direct-model' });
    expect(result).toEqual({ status: 200, text: JSON.stringify({ from: 'local-handler' }) });
  });

  it('returns a controlled 503 only when the request actually needs an unavailable default upstream', async () => {
    proxy = await createAnthropicCompatProxy({
      upstream: () => '',
      transformRequest: [],
      routingTransform: () => ({ headerOverride: { authorization: 'Bearer gateway-key' } }),
    });

    const result = await post(proxy.url, { model: 'gateway-model' });
    expect(result.status).toBe(503);
    expect(JSON.parse(result.text)).toEqual({
      error: { type: 'proxy_error', message: 'default upstream unavailable' },
    });
  });

  it('awaits async routingTransform decisions before forwarding', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'gateway' }));
    });
    const xai = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'xai' }));
    });
    upstreamClose = async () => { await gateway.close(); await xai.close(); };

    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: async () => ({
        upstreamOverride: xai.url,
        headerOverride: { authorization: 'Bearer xai-token' },
      }),
    });

    const r = await postWithAuth(proxy.url, { model: 'xai/grok-4.3', input: [] }, 'Bearer openai-token');
    expect(JSON.parse(r.text)).toMatchObject({ from: 'xai' });
    expect(xai.headers.at(-1)?.authorization).toBe('Bearer xai-token');
    expect(gateway.bodies).toHaveLength(0);
  });

  it('overrides upstream and authorization header per request', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'gateway' }));
    });
    const chatgpt = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'chatgpt' }));
    });
    upstreamClose = async () => { await gateway.close(); await chatgpt.close(); };

    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body) => {
        const model = (body as { model?: string }).model ?? '';
        if (model.startsWith('codex/')) return { headerOverride: { authorization: 'Bearer gw-key' } };
        return { upstreamOverride: chatgpt.url };
      },
    });

    const r1 = await postWithAuth(proxy.url, { model: 'codex/gpt-5.5', input: [] }, 'Bearer oauth-token');
    expect(JSON.parse(r1.text)).toMatchObject({ from: 'gateway' });
    expect(gateway.headers.at(-1)?.authorization).toBe('Bearer gw-key');

    const r2 = await postWithAuth(proxy.url, { model: 'gpt-5.5', input: [] }, 'Bearer oauth-token');
    expect(JSON.parse(r2.text)).toMatchObject({ from: 'chatgpt' });
    expect(chatgpt.headers.at(-1)?.authorization).toBe('Bearer oauth-token');
  });

  it('deletes headers after merging headerOverride (e.g. strip the OAuth beta for gateway models)', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'gateway' }));
    });
    upstreamClose = gateway.close;

    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body) => {
        const model = (body as { model?: string }).model ?? '';
        if (model.startsWith('claude-')) return null;
        return { headerOverride: { authorization: 'Bearer gw-key' }, headerDelete: ['anthropic-beta'] };
      },
    });

    const provider = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'thread-id': 'thread-a',
        authorization: 'Bearer oauth-token',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      body: JSON.stringify({ model: 'gpt-5.5', messages: [] }),
    });
    expect(JSON.parse(await provider.text())).toMatchObject({ from: 'gateway' });
    expect(gateway.headers.at(-1)?.authorization).toBe('Bearer gw-key');
    expect(gateway.headers.at(-1)?.['anthropic-beta']).toBeUndefined();

    const anthropic = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'thread-id': 'thread-a',
        authorization: 'Bearer oauth-token',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      body: JSON.stringify({ model: 'claude-opus-4-8', messages: [] }),
    });
    await anthropic.text();
    expect(gateway.headers.at(-1)?.authorization).toBe('Bearer oauth-token');
    expect(gateway.headers.at(-1)?.['anthropic-beta']).toBe('oauth-2025-04-20');
  });

  it('replaces inbound headers case-insensitively on headerOverride without emitting duplicate wire headers while preserving post-merge headerDelete', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = gateway.close;

    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({
        headerOverride: {
          Originator: 'codex_cli_rs',
          'User-Agent': 'codex_cli_rs/0.118.0',
          'Anthropic-Beta': 'must-still-delete',
          Host: 'spoofed.invalid',
          'Content-Length': '999999',
          'Transfer-Encoding': 'chunked',
          Connection: 'keep-alive',
          'Keep-Alive': 'timeout=5',
        },
        headerDelete: ['anthropic-beta'],
      }),
    });

    const response = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        originator: 'cindy',
        'user-agent': 'cindy/0.1.200',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
    });
    expect(response.status).toBe(200);
    await response.text();

    const raw = gateway.rawHeaders.at(-1) ?? [];
    const wireEntries = (target: string): string[] => {
      const matched: string[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        if (raw[i]!.toLowerCase() === target) matched.push(`${raw[i]}:${raw[i + 1]}`);
      }
      return matched;
    };

    expect(wireEntries('originator')).toEqual(['Originator:codex_cli_rs']);
    expect(wireEntries('user-agent')).toEqual(['User-Agent:codex_cli_rs/0.118.0']);
    expect(wireEntries('anthropic-beta')).toEqual([]);
    expect(wireEntries('transfer-encoding')).toEqual([]);
    expect(wireEntries('keep-alive')).toEqual([]);
    expect(wireEntries('host')).toHaveLength(1);
    expect(gateway.headers.at(-1)?.host).not.toBe('spoofed.invalid');
    expect(wireEntries('content-length')).toHaveLength(1);
    expect(gateway.headers.at(-1)?.['content-length']).toBe(String(gateway.rawBodies.at(-1)!.length));
  });

  it('keeps requestGuard accept-encoding=identity even when headerOverride or headerDelete targets Accept-Encoding', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = gateway.close;

    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      requestGuard: () => ({
        transformBody: (body) => body,
        response: () => new Transform({ transform(chunk, _enc, cb) { cb(null, chunk); } }),
      }),
      routingTransform: () => ({
        headerOverride: {
          'Accept-Encoding': 'gzip, br',
          Originator: 'codex_cli_rs',
        },
        headerDelete: ['Accept-Encoding'],
      }),
    });

    const response = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
    });
    expect(response.status).toBe(200);
    await response.text();

    const raw = gateway.rawHeaders.at(-1) ?? [];
    const wireEntries = (target: string): string[] => {
      const matched: string[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        if (raw[i]!.toLowerCase() === target) matched.push(`${raw[i]}:${raw[i + 1]}`);
      }
      return matched;
    };
    expect(wireEntries('accept-encoding')).toEqual(['accept-encoding:identity']);
    expect(wireEntries('originator')).toEqual(['Originator:codex_cli_rs']);
  });

  it('routes by the ORIGINAL body even when a transform rewrites model', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    const chatgpt = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    upstreamClose = async () => { await gateway.close(); await chatgpt.close(); };

    proxy = await createAnthropicCompatProxy({
      upstream: chatgpt.url,
      transformRequest: [(body) => {
        const b = body as { model?: string };
        if (typeof b.model === 'string' && b.model.startsWith('codex/')) return { ...b, model: b.model.slice('codex/'.length) };
        return null;
      }],
      routingTransform: (body) => {
        const model = (body as { model?: string }).model ?? '';
        return model.startsWith('codex/') ? { upstreamOverride: gateway.url } : null;
      },
    });

    await post(proxy.url, { model: 'codex/gpt-5.5', input: [] });
    expect(gateway.bodies).toHaveLength(1);
    expect(chatgpt.bodies).toHaveLength(0);
    expect(JSON.parse(gateway.bodies[0]).model).toBe('gpt-5.5');
  });

  it('without routingTransform, always uses default upstream (backward compat)', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({ upstream: gateway.url, transformRequest: [] });
    await post(proxy.url, { model: 'gpt-5.5', input: [] });
    expect(gateway.bodies).toHaveLength(1);
  });

  it('runs routingTransform for body-less GET (e.g. /models poll) with undefined body and applies upstreamOverride', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ from: 'gateway' })); });
    const official = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ from: 'official' })); });
    upstreamClose = async () => { await gateway.close(); await official.close(); };

    let bodyForGet: unknown = 'untouched';
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body, ctx) => {
        if (ctx.method === 'GET' && ctx.url.startsWith('/models')) {
          bodyForGet = body;
          return { upstreamOverride: official.url };
        }
        return null;
      },
    });

    const res = await fetch(`${proxy.url}/models?client_version=0.135.0`, { method: 'GET' });
    expect(JSON.parse(await res.text())).toMatchObject({ from: 'official' });
    expect(bodyForGet).toBeUndefined();
    expect(official.paths.at(-1)).toContain('/models');
    expect(gateway.bodies).toHaveLength(0);
  });

  it('GET with a null-returning routingTransform still uses default upstream (backward compat)', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ from: 'gateway' })); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => null,
    });
    const res = await fetch(`${proxy.url}/models`, { method: 'GET' });
    expect(JSON.parse(await res.text())).toMatchObject({ from: 'gateway' });
    expect(gateway.paths.at(-1)).toContain('/models');
  });

  it('▶ inbound 日志的 upstreamBase 显示本请求**最终**发往的 upstream(override / 默认)', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    const direct = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    upstreamClose = async () => { await gateway.close(); await direct.close(); };

    const debugs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body) => {
        const model = (body as { model?: string }).model ?? '';
        return model.startsWith('gpt-') ? { upstreamOverride: direct.url } : null;
      },
      logger: { isDebugEnabled: () => true, debug: (msg, ctx) => debugs.push({ msg, ctx }) },
    });

    await post(proxy.url, { model: 'gpt-5.5', input: [] });
    expect(debugs.find((d) => d.msg.includes('inbound request'))?.ctx?.upstreamBase).toBe(direct.url);

    debugs.length = 0;
    await post(proxy.url, { model: 'claude-opus-4-8', input: [] });
    expect(debugs.find((d) => d.msg.includes('inbound request'))?.ctx?.upstreamBase).toBe(gateway.url);
  });

  it.each([
    ['limit', false], ['echo', false], ['text', false],
    ['limit', true], ['echo', true], ['text', true],
  ] as const)('logs safe default HTTP diagnostics (%s, buffered: %s)', async (kind, buffered) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': kind === 'text' ? 'text/plain; fixture=private' : 'application/json' });
      res.end(kind === 'text' ? 'private echo' : JSON.stringify({ error: {
        type: 'private-type', code: 'private-code',
        message: kind === 'limit' ? 'Invalid input: Maximum of 2048 items allowed in input.' : 'private echo',
      } }));
    });
    upstreamClose = upstream.close;
    const warns: unknown[][] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url, transformRequest: [],
      logger: { warn: (...args) => warns.push(args) },
      recoveryRules: buffered ? [createEncryptedContentRecoveryRule({ enabled: () => true })] : [],
    });
    warns.length = 0;
    const r = await post(proxy.url, { model: 'codex/gpt-5.5', input: ['private input'] });

    expect(r.status).toBe(400);
    expect(warns).toEqual([
      ['anthropic passthrough upstream response rejected', {
        status: 400, reason: kind === 'limit' ? 'input-item-limit' : 'unknown', inputItemCount: 1,
      }],
    ]);
  });

  const itemLimit = 'Invalid input: Maximum of 1000 items allowed in input.';
  const parameterLimit = 'The parameter `input` specified in the request are not valid: ' + itemLimit;
  const gatewayLimit = 'Gateway - ' + JSON.stringify({ error: { message: itemLimit } });
  const limitCases = [
    { name: 'parameter prefix', error: { type: 'invalid_request_error', message: 'InvalidParameter: ' + parameterLimit } },
    { name: 'gateway message', message: gatewayLimit },
    { name: 'nested gateway message', error: { message: gatewayLimit } },
    { name: 'short message', message: itemLimit },
    { name: 'parameter message without code', message: parameterLimit },
    { name: 'short message with code', code: 'InvalidParameter', message: itemLimit },
    { name: 'no final period', error: { message: parameterLimit.slice(0, -1) } },
    { name: 'detail', detail: parameterLimit },
  ].flatMap(({ name, ...payload }) => [false, true].map(buffered => ({ name, buffered, payload })));
  it.each(limitCases)('recognizes an input limit in $name without logging it (buffered: $buffered)', async ({ buffered, payload }) => {
    const body = JSON.stringify({ ...payload, request_id: 'private-id' });
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(body);
    });
    upstreamClose = upstream.close;
    const warns: unknown[][] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url, transformRequest: [],
      logger: { warn: (...args) => warns.push(args) },
      recoveryRules: buffered ? [createEncryptedContentRecoveryRule({ enabled: () => true })] : [],
    });
    warns.length = 0;
    const response = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tongyi/deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(body);
    expect(warns).toEqual([['anthropic passthrough upstream response rejected', { status: 400, reason: 'input-item-limit' }]]);
  });

  it('decodes a gzip-encoded non-2xx error body for errorType + debug dump', async () => {
    const errorJson = JSON.stringify({
      error: { message: 'Rate limit reached for gpt-5.5', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
    });
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(Buffer.from(errorJson, 'utf8')));
    });
    upstreamClose = upstream.close;

    const warns: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: { isDebugEnabled: () => true, warn: (msg, ctx) => warns.push({ msg, ctx }) },
    });

    const r = await post(proxy.url, { model: 'codex/gpt-5.5', input: [] });

    expect(r.status).toBe(429);
    expect(JSON.parse(r.text)).toMatchObject({ error: { type: 'rate_limit_error' } });

    const warn = warns.find((w) => w.msg.includes('non-2xx'));
    expect(warn?.ctx?.errorType).toBe('rate_limit_error');
    expect(String(warn?.ctx?.body)).toContain('Rate limit reached');
    expect(String(warn?.ctx?.body)).not.toContain('�');
  });

  it('detects gzip-encoded invalid_encrypted_content and still triggers transparent retry', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gzipSync(Buffer.from(ENC_ERROR_BODY, 'utf8')));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('encrypted_content');
  });

  it('encrypted retry after override still hits the override upstream', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    const chatgpt = await startFakeUpstream((idx, _b, res) => {
      if (idx === 0) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(ENC_ERROR_BODY); }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }
    });
    upstreamClose = async () => { await gateway.close(); await chatgpt.close(); };

    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({ upstreamOverride: chatgpt.url }),
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [{ encrypted_content: 'gAAA' }] });
    expect(r.status).toBe(200);
    expect(chatgpt.bodies).toHaveLength(2);
    expect(gateway.bodies).toHaveLength(0);
  });

  it('tees successful responses to responseObserver without changing the response', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_123', service_tier: 'priority' }));
    });
    upstreamClose = upstream.close;
    const chunks: string[] = [];
    let observedEnd = false;
    let transformedReqId: number | null = null;
    let observedCtx: { reqId: number; url: string; status: number; upstreamBase: string } | null = null;
    const upstreamWithQuery = `${upstream.url}/tenant/acme?region=us`;
    proxy = await createAnthropicCompatProxy({
      upstream: upstreamWithQuery,
      transformRequest: [(_body, ctx) => {
        transformedReqId = ctx.reqId;
        return null;
      }],
      responseObserver: (ctx) => {
        observedCtx = {
          reqId: ctx.reqId,
          url: ctx.url,
          status: ctx.status,
          upstreamBase: ctx.upstreamBase,
        };
        return {
          onData: (chunk) => chunks.push(chunk.toString('utf8')),
          onEnd: () => { observedEnd = true; },
        };
      },
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [] });

    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ id: 'resp_123', service_tier: 'priority' });
    expect(transformedReqId).toBeTypeOf('number');
    expect(observedCtx).toEqual({
      reqId: transformedReqId,
      url: '/v1/responses',
      status: 200,
      upstreamBase: upstreamWithQuery,
    });
    expect(chunks.join('')).toBe(r.text);
    expect(observedEnd).toBe(true);
  });

  it('feeds observer on 400 buffered by recovery branch when no rule matches', async () => {
    const errBody = JSON.stringify({ error: { type: 'invalid_request_error', message: 'model x not found' } });
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(errBody);
    });
    upstreamClose = upstream.close;
    const chunks: string[] = [];
    let observedStatus = -1;
    let observedEnd = false;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      responseObserver: (ctx) => {
        observedStatus = ctx.status;
        return {
          onData: (chunk) => chunks.push(chunk.toString('utf8')),
          onEnd: () => { observedEnd = true; },
        };
      },
    });

    const r = await post(proxy.url, { model: 'gpt-5.5', input: [] });
    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
    expect(observedStatus).toBe(400);
    expect(chunks.join('')).toBe(errBody);
    expect(observedEnd).toBe(true);
  });

  it('exposes the final routed headers to the observer, not the client-sent ones', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated:bad-credentials' }));
    });
    upstreamClose = upstream.close;
    let observedRequestAuth: string | undefined;
    let observedOutboundAuth: string | undefined;
    let observedOutboundBeta: string | undefined;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      routingTransform: () => ({
        headerOverride: { authorization: 'Bearer routed-xai-token' },
        headerDelete: ['anthropic-beta'],
      }),
      responseObserver: (ctx) => {
        observedRequestAuth = ctx.requestHeaders.authorization;
        observedOutboundAuth = ctx.outboundHeaders?.authorization;
        observedOutboundBeta = ctx.outboundHeaders?.['anthropic-beta'];
        return null;
      },
    });

    const r = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'thread-id': 'thread-a',
        authorization: 'Bearer client-subprocess-token',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      body: JSON.stringify({ model: 'gpt-5.5', input: [] }),
    });

    expect(r.status).toBe(403);
    expect(observedRequestAuth).toBe('Bearer client-subprocess-token');
    expect(observedOutboundAuth).toBe('Bearer routed-xai-token');
    expect(observedOutboundBeta).toBeUndefined();
  });
});

const THINKING_ERROR_BODY = JSON.stringify({
  error: {
    type: 'invalid_request_error',
    message: 'messages.7.content.0.thinking: each thinking block must contain thinking',
  },
});

const WHITESPACE_THINKING_ERROR_BODY = JSON.stringify({
  error: {
    type: 'invalid_request_error',
    message: 'messages.167.content.0.thinking: each thinking block must contain non-whitespace thinking',
  },
});

describe('anthropic-compat-proxy mixed sync+async transform chain', () => {
  it('awaits async transforms in order and keeps sync passthrough', async () => {
    const order: string[] = [];
    const custom = await startFakeUpstream((_i, body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ echoed: JSON.parse(body) }));
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [
        () => {
          order.push('sync-passthrough');
          return null;
        },
        async (body) => {
          order.push('async-begin');
          await new Promise((r) => setTimeout(r, 20));
          order.push('async-end');
          return { ...(body as Record<string, unknown>), model: 'rewritten-by-async' };
        },
        (body) => {
          order.push('sync-after-async');
          return { ...(body as Record<string, unknown>), extra: true };
        },
      ],
    });

    await post(proxy.url, { model: 'original', messages: [{ role: 'user', content: 'x' }] });
    expect(order).toEqual(['sync-passthrough', 'async-begin', 'async-end', 'sync-after-async']);
    expect(custom.bodies).toHaveLength(1);
    const sent = JSON.parse(custom.bodies[0]);
    expect(sent.model).toBe('rewritten-by-async');
    expect(sent.extra).toBe(true);
  });

  it('recovers from a throwing async transform by skipping it (passthrough)', async () => {
    const custom = await startFakeUpstream((_i, body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ echoed: JSON.parse(body) }));
    });
    upstreamClose = custom.close;

    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [
        async () => {
          throw new Error('boom');
        },
        (body) => ({ ...(body as Record<string, unknown>), survived: true }),
      ],
    });

    await post(proxy.url, { model: 'original', messages: [] });
    expect(custom.bodies).toHaveLength(1);
    expect(JSON.parse(custom.bodies[0]).survived).toBe(true);
  });

  it('rejects locally when a fail-closed request transform throws', async () => {
    const custom = await startFakeUpstream((_i, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = custom.close;
    const rejectingTransform: RequestTransform = () => {
      throw new Error('request cannot be adapted safely');
    };
    rejectingTransform.errorMode = 'reject-request';

    proxy = await createAnthropicCompatProxy({
      upstream: custom.url,
      transformRequest: [rejectingTransform],
    });

    const response = await post(proxy.url, { model: 'original', input: [] });

    expect(response.status).toBe(502);
    expect(JSON.parse(response.text)).toMatchObject({ error: { type: 'proxy_error' } });
    expect(custom.bodies).toHaveLength(0);
  });
});

function anthropicBodyWithEmptyThinking(): unknown {
  return {
    model: 'claude-sonnet-4-6',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: '' },
          { type: 'text', text: 'ok' },
        ],
      },
    ],
  };
}

describe('anthropic-compat-proxy empty-thinking recovery', () => {
  it.each([
    { kind: 'empty', thinking: '', error: THINKING_ERROR_BODY },
    { kind: 'space', thinking: ' ', error: WHITESPACE_THINKING_ERROR_BODY },
    { kind: 'newline', thinking: '\n', error: WHITESPACE_THINKING_ERROR_BODY },
  ])('strips only the $kind thinking block on retry and subsequent requests', async ({ thinking, error }) => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(error);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    const controller = createThreadStripController();
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [createActiveStripTransform({
        controller,
        enabled: () => true,
        strip: stripEmptyThinkingFromBody,
      })],
      recoveryRules: [createEmptyThinkingRecoveryRule({
        onRetry: (threadId, model) => controller.markActive(threadId, model),
      })],
    });

    const kept = [
      { type: 'thinking', thinking: 'real reasoning', signature: 'valid-signature' },
      { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} },
    ];
    const request = (content: unknown[]) => ({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'done' }] },
      ],
    });
    const original = request([{ type: 'thinking', thinking, signature: '' }, ...kept]);
    const cleaned = request(kept);

    expect((await postMessages(proxy.url, original)).status).toBe(200);
    expect(upstream.bodies.map((body) => JSON.parse(body))).toEqual([original, cleaned]);
    expect((await postMessages(proxy.url, original)).status).toBe(200);
    expect(upstream.bodies.map((body) => JSON.parse(body))).toEqual([original, cleaned, cleaned]);
  });

  const nonempty = {
    model: 'claude-sonnet-4-6',
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'real reasoning', signature: '' }] }],
  };

  it.each([
    { kind: 'empty warning with nonempty thinking', original: nonempty, error: THINKING_ERROR_BODY },
    { kind: 'whitespace warning with nonempty thinking', original: nonempty, error: WHITESPACE_THINKING_ERROR_BODY },
    {
      kind: 'invalid signature',
      original: anthropicBodyWithEmptyThinking(),
      error: JSON.stringify({ error: { message: 'messages.1.content.0.thinking.signature: Invalid signature in thinking block' } }),
    },
    {
      kind: 'empty text',
      original: anthropicBodyWithEmptyThinking(),
      error: JSON.stringify({ error: { message: 'messages.1.content.0: text content blocks must contain non-whitespace text' } }),
    },
  ])('passes through the 400 without retry for $kind', async ({ original, error }) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(error);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyThinkingRecoveryRule()],
    });

    expect(await postMessages(proxy.url, original)).toEqual({ status: 400, text: error });
    expect(upstream.bodies).toEqual([JSON.stringify(original)]);
  });

  it.each([THINKING_ERROR_BODY, WHITESPACE_THINKING_ERROR_BODY])('retries only once on repeated 400s: %s', async (error) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(error);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyThinkingRecoveryRule({ enabled: () => true })],
    });

    const r = await postMessages(proxy.url, anthropicBodyWithEmptyThinking());

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('dispatches the right rule when encrypted + thinking rules coexist', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(THINKING_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [
        createEncryptedContentRecoveryRule({ enabled: () => true }),
        createEmptyThinkingRecoveryRule({ enabled: () => true }),
      ],
    });

    const r = await post(proxy.url, anthropicBodyWithEmptyThinking());

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('"thinking":""');
  });

  it('decodes a gzip-encoded thinking 400 and still triggers the retry', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gzipSync(Buffer.from(THINKING_ERROR_BODY, 'utf8')));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyThinkingRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, anthropicBodyWithEmptyThinking());

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('"thinking":""');
  });

  it('passes through a clean 2xx Anthropic request byte-identical (cache safe)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyThinkingRecoveryRule({ enabled: () => true })],
    });

    const clean = {
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'deep', signature: 'sig' }, { type: 'text', text: 'a' }] }],
    };
    const r = await post(proxy.url, clean);

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
    expect(upstream.bodies[0]).toBe(JSON.stringify(clean));
  });
});

const MOONSHOT_EMPTY_ASSISTANT_ERROR_BODY = JSON.stringify({
  error: {
    type: 'invalid_request_error',
    message: "Invalid request: the message at position 395 with role 'assistant' must not be empty",
  },
  request_id: 'f1b34454-8a63-11f1-bf3c-9ac780b5488d',
  type: 'error',
});

function kimiBodyWithEmptyAssistant(): unknown {
  return {
    model: 'moonshot/kimi-k3',
    messages: [
      { role: 'user', content: 'run ls' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }] },
      { role: 'user', content: 'continue' },
    ],
  };
}

function kimiBodyWithDuplicatedToolUseIds(): Record<string, unknown> {
  return {
    model: 'moonshot/kimi-k3',
    messages: [
      { role: 'user', content: '把 race-2 修掉' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { file: 'a.ts', old: 'x', new: 'y' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'has been updated successfully' }] },
      { role: 'assistant', content: [{ type: 'text', text: '继续修复计划' }, { type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { file: 'a.ts', old: 'x', new: 'y' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'String to replace not found' }] },
    ],
  };
}

const DUPLICATE_TOOL_USE_ID_ERROR_BODY = JSON.stringify({
  error: { type: 'invalid_request_error', message: 'messages: `tool_use` ids must be unique' },
});

const MOONSHOT_TOOL_CALL_ID_NOT_FOUND_BODY = JSON.stringify({
  error: { type: 'invalid_request_error', message: 'Invalid request: tool_call_id  is not found' },
});

describe('anthropic-compat-proxy duplicate tool_use id (kimi/moonshot 序号 id 复用)', () => {
  it('proactively rewrites duplicated ids before forwarding — no 400 needed', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [repairToolExchangeAdjacency, dedupeDuplicateToolUseIds],
      recoveryRules: [],
    });

    const r = await post(proxy.url, kimiBodyWithDuplicatedToolUseIds());

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
    const sent = JSON.parse(upstream.bodies[0]);
    expect(sent.messages[1].content[0].id).toBe('Edit_306');
    expect(sent.messages[2].content[0].tool_use_id).toBe('Edit_306');
    expect(sent.messages[3].content[1].id).toBe('Edit_306_2');
    expect(sent.messages[4].content[0].tool_use_id).toBe('Edit_306_2');
    expect(sent.messages[3].content[0]).toEqual({ type: 'text', text: '继续修复计划' });
    expect(sent.messages[3].content[1].input).toEqual({ file: 'a.ts', old: 'x', new: 'y' });
  });

  it('passes a clean paired history through byte-identical (zero interference)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [repairToolExchangeAdjacency, dedupeDuplicateToolUseIds],
      recoveryRules: [],
    });

    const cleanBody = {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'run ls' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_256', name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Bash_256', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Read_257', name: 'Read', input: { file: 'a.ts' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Read_257', content: 'file content' }] },
      ],
    };
    const r = await post(proxy.url, cleanBody);

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
    expect(upstream.bodies[0]).toBe(JSON.stringify(cleanBody));
  });

  it('recovers from a 400 "`tool_use` ids must be unique" via transparent retry', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(DUPLICATE_TOOL_USE_ID_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createDuplicateToolUseIdRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, kimiBodyWithDuplicatedToolUseIds());

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[0]).toBe(JSON.stringify(kimiBodyWithDuplicatedToolUseIds()));
    const retried = JSON.parse(upstream.bodies[1]);
    expect(retried.messages[3].content[1].id).toBe('Edit_306_2');
    expect(retried.messages[4].content[0].tool_use_id).toBe('Edit_306_2');
  });

  it('recovers from the moonshot "tool_call_id is not found" 400 by dropping the orphan result', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(MOONSHOT_TOOL_CALL_ID_NOT_FOUND_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createToolExchangeAdjacencyRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_1', name: 'Bash', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'Bash_1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'Edit_999', content: 'stray' },
          ],
        },
      ],
    });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    const retried = JSON.parse(upstream.bodies[1]);
    expect(retried.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'Bash_1', content: 'ok' },
    ]);
  });

  it('returns the 400 as-is when the history has nothing to repair', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(DUPLICATE_TOOL_USE_ID_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createDuplicateToolUseIdRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, {
      model: 'moonshot/kimi-k3',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('repairs a multiply-polluted history in one proactive pass (host chain order)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [repairToolExchangeAdjacency, dedupeDuplicateToolUseIds],
      recoveryRules: [],
    });

    const r = await post(proxy.url, {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { a: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { a: 2 } }] },
        { role: 'user', content: [{ type: 'text', text: 'intervening' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Edit_306', content: 'late' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Edit_306', name: 'Edit', input: { a: 3 } }] },
        { role: 'assistant', content: [{ type: 'text', text: '我以为发出去了' }] },
      ],
    });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(1);
    const sent = JSON.parse(upstream.bodies[0]);
    const callIds = sent.messages
      .filter((m: { role: string }) => m.role === 'assistant')
      .flatMap((m: { content: Array<{ id?: string }> }) => m.content)
      .filter((b: { id?: string }) => b.id !== undefined)
      .map((b: { id?: string }) => b.id);
    expect(callIds).toEqual(['Edit_306', 'Edit_306_2', 'Edit_306_3']);
    const roles = sent.messages.map((m: { role: string }) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(sent.messages[4].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'Edit_306_2', content: 'late' });
    expect(sent.messages[6].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'Edit_306_3' });
  });
});

describe('anthropic-compat-proxy empty-assistant-message recovery (moonshot/kimi)', () => {
  it('drops the empty assistant message and retries once on the moonshot 400', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(MOONSHOT_EMPTY_ASSISTANT_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    let marked: { threadId: string; model: string } | null = null;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyAssistantMessageRecoveryRule({
        enabled: () => true,
        onRetry: (threadId, model) => { marked = { threadId, model }; },
      })],
    });

    const r = await post(proxy.url, kimiBodyWithEmptyAssistant());

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[0]).toContain('"thinking":""');
    const retried = JSON.parse(upstream.bodies[1]);
    expect(retried.messages).toHaveLength(4);
    expect(retried.messages.map((m: { role: string }) => m.role)).toEqual([
      'user', 'assistant', 'user', 'user',
    ]);
    expect(upstream.bodies[1]).not.toContain('"thinking":""');
    expect(marked).toEqual({ threadId: 'thread-a', model: 'moonshot/kimi-k3' });
  });

  it('does not retry when there is no empty assistant message to drop', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(MOONSHOT_EMPTY_ASSISTANT_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyAssistantMessageRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'real reasoning', signature: '' }, { type: 'text', text: 'ok' }] },
      ],
    });

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('does not retry a second time after the retry still returns the moonshot 400', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(MOONSHOT_EMPTY_ASSISTANT_ERROR_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyAssistantMessageRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, kimiBodyWithEmptyAssistant());

    expect(r.status).toBe(400);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('also recovers when the stale assistant carries an empty text block instead of empty thinking', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(MOONSHOT_EMPTY_ASSISTANT_ERROR_BODY);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyAssistantMessageRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, {
      model: 'moonshot/kimi-k3',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: '' }] },
        { role: 'user', content: 'continue' },
      ],
    });

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(JSON.parse(upstream.bodies[1]).messages).toHaveLength(2);
  });

  it('decodes a gzip-encoded moonshot 400 and still triggers the retry', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gzipSync(Buffer.from(MOONSHOT_EMPTY_ASSISTANT_ERROR_BODY, 'utf8')));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEmptyAssistantMessageRecoveryRule({ enabled: () => true })],
    });

    const r = await post(proxy.url, kimiBodyWithEmptyAssistant());

    expect(r.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('"thinking":""');
  });
});

describe('anthropic-compat-proxy localHandler(路由决策交本地 handler,不转发上游)', () => {
  it.skipIf(!existsSync(TEST_PI_BINARY))(
    'real PI zstd request crosses the proxy parse boundary and reaches the raw local handler',
    { timeout: 30_000 },
    async () => {
      const gateway = await startFakeUpstream((_i, _b, res) => {
        res.writeHead(500);
        res.end('default upstream must not be reached');
      });
      upstreamClose = gateway.close;
      let seen: { raw: Buffer; encoding: string | undefined; parsed: unknown; url: string } | null = null;
      let resolveSeen: (() => void) | null = null;
      const seenPromise = new Promise<void>((resolve) => { resolveSeen = resolve; });
      proxy = await createAnthropicCompatProxy({
        upstream: gateway.url,
        transformRequest: [],
        routingTransform: (body, ctx) => {
          if (ctx.headers['x-native-route'] !== 'openai') return null;
          return {
            localHandler: async ({ rawBody, parsedBody, res }) => {
              seen = {
                raw: Buffer.from(rawBody),
                encoding: ctx.headers['content-encoding'],
                parsed: parsedBody,
                url: ctx.url,
              };
              resolveSeen?.();
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end('{"error":{"message":"intentional test stop"}}');
            },
          };
        },
      });
      const configHome = mkdtempSync(path.join(tmpdir(), 'pi-zstd-proxy-e2e-'));
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
      const placeholderJwt = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
        'https://api.openai.com/auth': { chatgpt_account_id: 'cindy-pi-proxy' },
      })}.`;
      let child: ChildProcessWithoutNullStreams | null = null;
      try {
        writeFileSync(path.join(configHome, 'models.json'), JSON.stringify({
          providers: {
            'openai-codex': {
              baseUrl: proxy.url,
              apiKey: '$CINDY_PI_OPENAI_PROXY_KEY',
              headers: { 'x-native-route': 'openai' },
              models: [{
                id: 'gpt-cindy-zstd-test',
                name: 'GPT Cindy zstd test',
                reasoning: false,
                input: ['text'],
                contextWindow: 128_000,
                maxTokens: 16_000,
              }],
            },
          },
        }));
        writeFileSync(path.join(configHome, 'settings.json'), JSON.stringify({ transport: 'sse' }));
        child = spawn(TEST_PI_BINARY, [
          '--provider', 'openai-codex',
          '--model', 'gpt-cindy-zstd-test',
          '--no-session',
          '--no-tools',
          '--no-extensions',
          '--no-skills',
          '--no-prompt-templates',
          '--no-context-files',
          '--mode', 'rpc',
        ], {
          cwd: TEST_REPO_ROOT,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: configHome,
            CINDY_PI_OPENAI_PROXY_KEY: placeholderJwt,
          },
        });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        child.stdin.write(JSON.stringify({ id: 'test-prompt', type: 'prompt', message: 'ping' }) + '\n');
        let reachTimeout: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            seenPromise,
            new Promise<never>((_resolve, reject) => {
              // real-wait: bound the real PI process handshake if the proxy is never reached.
              reachTimeout = setTimeout(
                () => reject(new Error(`real PI did not reach proxy: ${stderr}`)),
                10_000,
              );
            }),
          ]);
        } finally {
          if (reachTimeout) clearTimeout(reachTimeout);
        }

        const observed = seen as {
          raw: Buffer;
          encoding: string | undefined;
          parsed: unknown;
          url: string;
        } | null;
        expect(observed).not.toBeNull();
        expect(observed?.url).toBe('/codex/responses');
        expect(observed?.encoding).toBe('zstd');
        expect(observed?.parsed).toBeUndefined();
        expect([...observed!.raw.subarray(0, 4)]).toEqual([0x28, 0xb5, 0x2f, 0xfd]);
        expect(gateway.bodies).toHaveLength(0);
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            // real-wait: bound child shutdown after sending SIGTERM to the real PI process.
            const timer = setTimeout(() => {
              if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
              resolve();
            }, 1_000);
            child!.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            child!.kill('SIGTERM');
          });
        }
        rmSync(configHome, { recursive: true, force: true });
      }
    },
  );

  it('JSON content-type with compressed bytes still routes by headers and preserves raw body', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    const compressed = gzipSync(Buffer.from(JSON.stringify({ model: 'gpt-native' })));
    let seen: Buffer | null = null;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body, ctx) => {
        expect(body).toBeUndefined();
        if (ctx.headers['x-native-route'] !== 'openai') return null;
        return {
          localHandler: async ({ rawBody, parsedBody, res }) => {
            seen = Buffer.from(rawBody);
            expect(parsedBody).toBeUndefined();
            res.writeHead(204);
            res.end();
          },
        };
      },
    });

    const response = await fetch(`${proxy.url}/codex/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'x-native-route': 'openai',
      },
      body: compressed,
    });

    expect(response.status).toBe(204);
    expect(seen).toEqual(compressed);
    expect(gateway.bodies).toHaveLength(0);
  });

  it('命中 handler:收到原始字节 + 已解析 body + ctx,自写响应(含 SSE 流式),上游零请求', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    const seen: Array<{ parsed: unknown; raw: string; url: string; hasHeader: boolean }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body) => {
        const model = (body as { model?: string } | undefined)?.model ?? '';
        if (!model.startsWith('chatgpt/')) return null;
        return {
          localHandler: async ({ rawBody, parsedBody, ctx, res }) => {
            seen.push({ parsed: parsedBody, raw: rawBody.toString('utf8'), url: ctx.url, hasHeader: ctx.headers['thread-id'] === 'thread-a' });
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('event: message_start\ndata: {}\n\n');
            res.end('event: message_stop\ndata: {}\n\n');
          },
        };
      },
    });

    const body = { model: 'chatgpt/gpt-5.5', messages: [] };
    const r = await post(proxy.url, body);
    expect(r.status).toBe(200);
    expect(r.text).toContain('message_start');
    expect(r.text).toContain('message_stop');
    expect(seen).toHaveLength(1);
    expect(seen[0].parsed).toEqual(body);
    expect(seen[0].raw).toBe(JSON.stringify(body));
    expect(seen[0].url).toContain('/v1/responses');
    expect(seen[0].hasHeader).toBe(true);
    expect(gateway.bodies).toHaveLength(0);

    const r2 = await post(proxy.url, { model: 'claude-opus-4-8', messages: [] });
    expect(r2.status).toBe(200);
    expect(gateway.bodies).toHaveLength(1);
  });

  it('tees local handler responses to localResponseObserver without changing the response', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    const observed: Array<{ status: number; base: string; url: string; headers: Record<string, string> }> = [];
    let streamed = '';
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({
        localHandler: async ({ res }) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: message_start\ndata: {"message":{"id":"msg_local"}}\n\n');
          res.end('event: message_stop\ndata: {}\n\n');
        },
      }),
      localResponseObserver: (ctx) => {
        observed.push({ status: ctx.status, base: ctx.upstreamBase, url: ctx.url, headers: ctx.responseHeaders });
        return { onData: chunk => { streamed += chunk.toString('utf8'); } };
      },
    });
    const r = await post(proxy.url, { model: 'chatgpt/gpt-5.5', messages: [] });
    expect(r.status).toBe(200);
    expect(r.text).toContain('message_start');
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ status: 200, base: 'local-handler' });
    expect(observed[0].url).toContain('/v1/responses');
    expect(observed[0].headers['content-type']).toBe('text/event-stream');
    expect(streamed).toContain('message_start');
    expect(streamed).toContain('message_stop');
    expect(gateway.bodies).toHaveLength(0);
  });

  it('handler 抛错且未写头 → 502 fail-open;上游不受影响', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({ localHandler: async () => { throw new Error('boom'); } }),
    });
    const r = await post(proxy.url, { model: 'chatgpt/gpt-5.5' });
    expect(r.status).toBe(502);
    expect(r.text).toContain('local handler failed');
    expect(gateway.bodies).toHaveLength(0);
  });

  it('handler resolve 但没 end 响应 → 防御性收尾(未写头按 502),请求不悬挂', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({ localHandler: async () => { } }),
    });
    const r = await post(proxy.url, { model: 'chatgpt/gpt-5.5' });
    expect(r.status).toBe(502);
    expect(r.text).toContain('no response');
  });

  it('handler 已写头后抛错 → 连接被 destroy(与上游流中断语义一致)', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({
        localHandler: async ({ res }) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: message_start\ndata: {}\n\n');
          throw new Error('mid-stream boom');
        },
      }),
    });
    await expect(post(proxy.url, { model: 'chatgpt/gpt-5.5' })).rejects.toThrow();
  });

  it('GET(无 body)也可命中 handler:parsedBody undefined、rawBody 空', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: (body, ctx) => {
        if (body !== undefined || !ctx.url.includes('/bridge-models')) return null;
        return {
          localHandler: async ({ rawBody, parsedBody, res }) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ raw: rawBody.length, parsed: parsedBody === undefined }));
          },
        };
      },
    });
    const res = await fetch(`${proxy.url}/bridge-models`, { method: 'GET' });
    expect(JSON.parse(await res.text())).toEqual({ raw: 0, parsed: true });
    expect(gateway.bodies).toHaveLength(0);
  });

  it('decision 同时给 handler 与转发字段时 handler 优先,转发字段忽略(互斥契约)', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      routingTransform: () => ({
        upstreamOverride: gateway.url,
        headerOverride: { authorization: 'Bearer x' },
        localHandler: async ({ res }) => { res.writeHead(204); res.end(); },
      }),
    });
    const r = await post(proxy.url, { model: 'chatgpt/gpt-5.5' });
    expect(r.status).toBe(204);
    expect(gateway.bodies).toHaveLength(0);
  });
});

describe('anthropic-compat-proxy request body limit(超限回可读 413,不斩连接)', () => {
  it('content-length 声明超限 → 立即 413 可读 JSON + connection: close,上游零请求', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    const warns: Array<Record<string, unknown>> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      logger: {
        warn: (msg, ctx) => {
          if (msg === '✖ request body exceeds proxy limit → 413') warns.push(ctx ?? {});
        },
      },
    });
    const body = JSON.stringify({ model: 'gpt-5.5', input: 'x'.repeat(4096) });
    const res = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'thread-huge' },
      body,
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('connection')).toBe('close');
    const json = await res.json() as { error: { type: string; message: string } };
    expect(json.error.type).toBe('proxy_error');
    expect(json.error.message).toContain('1024');
    expect(gateway.bodies).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0].threadId).toBe('thread-huge');
    expect(warns[0].limitBytes).toBe(1024);
    expect(warns[0].declaredBytes).toBe(Buffer.byteLength(body));
  });

  it('chunked 上传(无 content-length)超限 → 流式守卫命中,仍收到完整 413', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    const warns: Array<Record<string, unknown>> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 256 * 1024,
      logger: {
        warn: (msg, ctx) => {
          if (msg === '✖ request body exceeds proxy limit → 413') warns.push(ctx ?? {});
        },
      },
    });
    const chunk = new Uint8Array(64 * 1024).fill(0x78);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 16; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const res = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      ...({ duplex: 'half' } as Record<string, unknown>),
    });
    expect(res.status).toBe(413);
    const json = await res.json() as { error: { type: string } };
    expect(json.error.type).toBe('proxy_error');
    expect(gateway.bodies).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0].declaredBytes).toBeUndefined();
    expect(Number(warns[0].receivedBytes)).toBeGreaterThan(256 * 1024);
  });

  it('自定义上限内的请求正常转发,行为不受影响', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024 * 1024,
    });
    const r = await post(proxy.url, { model: 'gpt-5.5', input: 'x'.repeat(4096) });
    expect(r.status).toBe(200);
    expect(gateway.bodies).toHaveLength(1);
  });

  it('超出硬上限但在有界 ingress 内时先压缩,压缩后正常转发', async () => {
    const gateway = await startFakeUpstream((_i, body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bytes: Buffer.byteLength(body, 'utf8'), body: JSON.parse(body) }));
    });
    upstreamClose = gateway.close;
    let compactorCalls = 0;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      oversizedRequestIngressBytes: 8 * 1024,
      oversizedRequestCompactor: (body) => {
        compactorCalls += 1;
        return { model: (body as Record<string, unknown>).model, compacted: true };
      },
    });
    const res = await post(proxy.url, { model: 'test-model', history: 'x'.repeat(4096) });
    expect(res.status).toBe(200);
    const json = JSON.parse(res.text) as { bytes: number; body: Record<string, unknown> };
    expect(json.body.compacted).toBe(true);
    expect(json.bytes).toBeLessThan(1024);
    expect(compactorCalls).toBe(1);
  });

  it('命中 localHandler 时同样先压缩超限 JSON,再交给 handler', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(500);
      res.end('local handler must prevent forwarding');
    });
    upstreamClose = gateway.close;
    let compactorCalls = 0;
    let seen: { raw: string; parsed: Record<string, unknown> } | null = null;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      oversizedRequestIngressBytes: 8 * 1024,
      oversizedRequestCompactor: (body) => {
        compactorCalls += 1;
        return { model: (body as Record<string, unknown>).model, compacted: true };
      },
      routingTransform: () => ({
        localHandler: async ({ rawBody, parsedBody, res }) => {
          seen = { raw: rawBody.toString('utf8'), parsed: parsedBody as Record<string, unknown> };
          res.writeHead(204);
          res.end();
        },
      }),
    });

    const res = await post(proxy.url, { model: 'gpt-5.5', history: 'x'.repeat(4096) });
    expect(res.status).toBe(204);
    expect(compactorCalls).toBe(1);
    expect(seen).toEqual({
      raw: JSON.stringify({ model: 'gpt-5.5', compacted: true }),
      parsed: { model: 'gpt-5.5', compacted: true },
    });
    expect(gateway.bodies).toHaveLength(0);
  });

  it('硬上限以内的请求完全跳过 oversized compactor', async () => {
    const gateway = await startFakeUpstream((_i, _body, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    let compactorCalls = 0;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 8 * 1024,
      oversizedRequestCompactor: () => {
        compactorCalls += 1;
        return null;
      },
    });
    const res = await post(proxy.url, { model: 'test-model', input: 'small' });
    expect(res.status).toBe(200);
    expect(compactorCalls).toBe(0);
  });

  it('压缩器无法安全缩小时,最终仍返回结构化 413', async () => {
    const gateway = await startFakeUpstream((_i, _body, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      oversizedRequestIngressBytes: 8 * 1024,
      oversizedRequestCompactor: () => null,
    });
    const res = await post(proxy.url, { model: 'test-model', history: 'x'.repeat(4096) });
    expect(res.status).toBe(413);
    const json = JSON.parse(res.text) as { error: { reason: string } };
    expect(json.error.reason).toBe('request_body_too_large');
    expect(gateway.bodies).toHaveLength(0);
  });

  it('超过 ingress 上限时仍立即 413,不会把无限 body 读入内存', async () => {
    const gateway = await startFakeUpstream((_i, _body, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    let compactorCalls = 0;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      oversizedRequestIngressBytes: 2048,
      oversizedRequestCompactor: () => {
        compactorCalls += 1;
        return null;
      },
    });
    const body = JSON.stringify({ model: 'test-model', history: 'x'.repeat(4096) });
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(413);
    const json = await res.json() as { error: { reason: string } };
    expect(json.error.reason).toBe('request_body_too_large');
    expect(compactorCalls).toBe(0);
    expect(gateway.bodies).toHaveLength(0);
  });

  it('非法 ingress 配置不会关闭流式大小守卫', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    let compactorCalls = 0;
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      oversizedRequestIngressBytes: Number.NaN,
      oversizedRequestCompactor: () => {
        compactorCalls += 1;
        return null;
      },
    });
    const body = JSON.stringify({ model: 'test-model', history: 'x'.repeat(4096) });
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(413);
    expect(compactorCalls).toBe(0);
    expect(gateway.bodies).toHaveLength(0);
  });

  it('启用压缩器时,非 JSON 请求仍按硬上限预检', async () => {
    const gateway = await startFakeUpstream((_i, _b, res) => { res.writeHead(200); res.end('{}'); });
    upstreamClose = gateway.close;
    const warns: Array<Record<string, unknown>> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: gateway.url,
      transformRequest: [],
      maxRequestBodyBytes: 1024,
      oversizedRequestIngressBytes: 8 * 1024,
      oversizedRequestCompactor: () => null,
      logger: {
        warn: (msg, ctx) => {
          if (msg === '✖ request body exceeds proxy limit → 413') warns.push(ctx ?? {});
        },
      },
    });
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x'.repeat(4096),
    });
    expect(res.status).toBe(413);
    expect(warns).toHaveLength(1);
    expect(warns[0].receivedBytes).toBe(0);
    expect(gateway.bodies).toHaveLength(0);
  });
});

describe('anthropic-compat-proxy 客户端中断传播', () => {
  it('客户端在上游响应前取消时记录零字节和空的末块时间', async () => {
    const controller = new AbortController();
    let sawClose!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => { sawClose = resolve; });
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.once('close', sawClose);
      controller.abort();
    });
    upstreamClose = upstream.close;
    const disconnects: Array<Record<string, unknown> | undefined> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: {
        info: (msg, ctx) => {
          if (msg.includes('client disconnected')) disconnects.push(ctx);
        },
      },
    });

    await expect(fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    await upstreamClosed;
    expect(disconnects).toEqual([expect.objectContaining({
      bytes: 0, lastChunkBytes: 0, lastChunkAt: null, elapsedMs: expect.any(Number),
    })]);
  });

  it('客户端在流式响应中途断开时,同步掐掉上游请求(费用泄漏止血)', async () => {
    let sawAbort!: () => void;
    const upstreamAborted = new Promise<void>((r) => { sawAbort = r; });
    const errorLogs: string[] = [];
    const disconnects: Array<Record<string, unknown> | undefined> = [];
    const first = 'event: message_start\ndata: {"text":"示例"}\n\n';
    const second = ':';
    let sendSecond!: () => void;
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sendSecond = () => res.write(second);
      res.write(first);
      res.on('close', () => sawAbort());
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: {
        error: (msg) => { errorLogs.push(msg); },
        info: (msg, ctx) => {
          if (msg.includes('client disconnected')) disconnects.push(ctx);
        },
      },
    });

    const controller = new AbortController();
    const res = await fetch(`${proxy.url}/v1/messages?source=private`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model' }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let readBytes = 0;
    while (readBytes < Buffer.byteLength(first)) {
      const { done, value } = await reader.read();
      if (done) break;
      readBytes += value.byteLength;
    }
    expect(readBytes).toBe(Buffer.byteLength(first));
    const beforeSecond = Date.now();
    sendSecond();
    expect((await reader.read()).value?.byteLength).toBe(Buffer.byteLength(second));
    controller.abort();
    await upstreamAborted;
    expect(errorLogs.filter((m) => m.includes('upstream response stream error'))).toHaveLength(0);
    expect(disconnects).toEqual([{
      reqId: expect.anything(),
      method: 'POST',
      path: '/v1/messages',
      bytes: Buffer.byteLength(first + second),
      lastChunkBytes: Buffer.byteLength(second),
      lastChunkAt: expect.any(Number),
      elapsedMs: expect.any(Number),
    }]);
    expect(disconnects[0]?.lastChunkAt).toBeGreaterThanOrEqual(beforeSecond);
    expect(disconnects[0]?.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it.each([
    { mode: 'arguments' as const, label: '持续发参数 delta' },
    { mode: 'keepalive' as const, label: '只发保活' },
    { mode: 'silent' as const, label: '完全停发' },
  ])('断开日志报出 exec 参数是否仍在产出 ($label)', async ({ mode }) => {
    const disconnects: Array<Record<string, unknown> | undefined> = [];
    let sawAbort!: () => void;
    const upstreamAborted = new Promise<void>((resolve) => { sawAbort = resolve; });
    const adapter = createResponsesCustomToolFunctionAdapter(['exec']);
    const created = 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-1"}}\n\n';
    const delta = '{"input":"text(1)"}';
    let added = '';
    let extra = '';
    const upstream = await startFakeUpstream((_idx, body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const request = JSON.parse(body) as { tools?: Array<{ name?: string }> };
      const name = request.tools?.[0]?.name ?? '';
      added = `event: response.output_item.added\ndata: ${JSON.stringify({
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'fc_exec_1', type: 'function_call', call_id: 'call-1', name, arguments: '' },
      })}\n\n`;
      if (mode === 'arguments') {
        extra = `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
          type: 'response.function_call_arguments.delta',
          output_index: 0,
          item_id: 'fc_exec_1',
          delta,
        })}\n\n`;
      } else if (mode === 'keepalive') {
        extra = 'event: ping\ndata: {"type":"ping"}\n\n';
      }
      res.write(created);
      res.write(added);
      if (extra) res.write(extra);
      res.on('close', () => sawAbort());
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [(body, ctx) => adapter.adaptRequest(body, ctx.reqId)],
      transformResponse: (ctx) => adapter.createResponseTransform(ctx.reqId, {
        contentType: ctx.responseHeaders['content-type'] ?? '',
        contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
      }),
      logger: {
        info: (msg, ctx) => {
          if (msg.includes('client disconnected')) disconnects.push(ctx);
        },
      },
    });

    const controller = new AbortController();
    const res = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        tools: [{ type: 'custom', name: 'exec' }],
        input: [],
      }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let received = '';
    const marker = mode === 'arguments' ? 'text(1)' : mode === 'keepalive' ? '"ping"' : '';
    const deadline = AbortSignal.timeout(2_000);
    const deadlineReached = new Promise<null>((resolve) => {
      deadline.addEventListener('abort', () => resolve(null));
    });
    while (!received.includes('response.output_item.added') || (marker && !received.includes(marker))) {
      const next = await Promise.race([reader.read(), deadlineReached]);
      if (!next || next.done) break;
      received += Buffer.from(next.value).toString('utf8');
    }
    controller.abort();
    await upstreamAborted;

    const disconnect = disconnects[0];
    expect(disconnect).toBeDefined();
    if (mode === 'arguments') {
      expect(disconnect?.execArgumentBytes).toBe(Buffer.byteLength(delta, 'utf8'));
      expect(disconnect?.lastExecArgumentDeltaAt).toEqual(expect.any(Number));
    } else {
      expect(disconnect?.execArgumentBytes).toBe(0);
      expect(disconnect?.lastExecArgumentDeltaAt).toBeNull();
    }
  });

  it.each([
    {
      name: 'terminal event forwarded → complete',
      events: 'event: response.created\ndata: {"type":"response.created"}\n\n'
        + 'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
      waitFor: 'response.completed',
      expected: { type: 'complete', status: 200 },
      observerEnds: 1,
      disconnectLogs: 0,
    },
    {
      name: 'terminal event only half sent (no blank line yet) → client-aborted',
      events: 'event: response.created\ndata: {"type":"response.created"}\n\n'
        + 'event: response.completed\n',
      waitFor: 'response.completed',
      expected: { type: 'failure', failure: 'client-aborted' },
      observerEnds: 0,
      disconnectLogs: 1,
    },
    {
      name: 'no terminal event yet → client-aborted',
      events: 'event: response.created\ndata: {"type":"response.created"}\n\n',
      waitFor: 'response.created',
      expected: { type: 'failure', failure: 'client-aborted' },
      observerEnds: 0,
      disconnectLogs: 1,
    },
  ])('client close after SSE: $name', async ({ events: sse, waitFor, expected, observerEnds, disconnectLogs }) => {
    let sawUpstreamClose!: () => void;
    const upstreamClosed = new Promise<void>((r) => { sawUpstreamClose = r; });
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse);
      res.on('close', () => sawUpstreamClose());
    });
    upstreamClose = upstream.close;
    const lifecycle: Array<Record<string, unknown>> = [];
    const infoLogs: string[] = [];
    let ends = 0;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: { info: (msg) => { infoLogs.push(msg); } },
      routingTransform: () => ({
        forwardLifecycle: {
          onComplete: (status) => lifecycle.push({ type: 'complete', status }),
          onFailure: (failure) => lifecycle.push({ type: 'failure', failure }),
        },
      }),
      responseObserver: () => ({ onEnd: () => { ends += 1; } }),
    });

    const controller = new AbortController();
    const res = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: true }),
      signal: controller.signal,
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let received = '';
    while (!received.includes(waitFor)) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    controller.abort();
    await upstreamClosed;
    await vi.waitFor(() => expect(lifecycle).toEqual([expected]));
    expect(ends).toBe(observerEnds);
    expect(infoLogs.filter((m) => m.includes('client disconnected'))).toHaveLength(disconnectLogs);
  });

  it.each([false, true])('透明重试后的上游 2xx SSE 中断时立即收口 (debug: %s)', async (debug) => {
    const errorLogs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const infoLogs: string[] = [];
    const observerErrors: string[] = [];
    let observerEnds = 0;
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {}\n\n');
      setTimeout(() => res.destroy(), 50);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
      logger: {
        isDebugEnabled: () => debug,
        info: (msg) => infoLogs.push(msg),
        error: (msg, ctx) => errorLogs.push({ msg, ctx }),
      },
      responseObserver: () => ({
        onEnd: () => { observerEnds += 1; },
        onError: (err) => { observerErrors.push(err.message); },
      }),
    });

    const controller = new AbortController();
    let responseStatus: number | null = null;
    let clientError: unknown = null;
    const operation = fetch(`${proxy.url}/v1/messages?api_key=must-not-appear-in-logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        input: [{ type: 'reasoning', encrypted_content: 'gAAAsecret' }],
      }),
      signal: controller.signal,
    }).then(async (res) => {
      responseStatus = res.status;
      await res.text();
    }).catch((err: unknown) => {
      clientError = err;
    });
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      operation.then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => {
        // real-wait: watchdog the upstream abort path so a hung response cannot stall the test.
        timeoutHandle = setTimeout(() => resolve('timeout'), 1000);
      }),
    ]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (outcome === 'timeout') controller.abort();

    expect(outcome).toBe('settled');
    expect(responseStatus).toBe(200);
    expect(clientError).toBeInstanceOf(Error);
    expect(upstream.bodies).toHaveLength(2);
    expect(infoLogs.filter((m) => m.includes('client disconnected'))).toHaveLength(0);
    const responseFailures = errorLogs.filter((entry) => entry.msg === 'upstream response stream error');
    expect(responseFailures).toHaveLength(1);
    if (debug) {
      expect(responseFailures[0].ctx).toMatchObject({
        status: 200,
        reason: expect.stringMatching(/^(error|aborted|close)$/),
        bytes: expect.any(Number),
        lastChunkBytes: expect.any(Number),
        lastChunkAt: expect.any(Number),
      });
      expect(responseFailures[0].ctx?.path).toBe('/v1/messages');
      expect(JSON.stringify(responseFailures[0].ctx)).not.toContain('must-not-appear-in-logs');
      expect(Number(responseFailures[0].ctx?.bytes)).toBeGreaterThan(0);
      expect(responseFailures[0].ctx).not.toHaveProperty('body');
      expect(responseFailures[0].ctx).not.toHaveProperty('requestBody');
      expect(responseFailures[0].ctx).not.toHaveProperty('chunk');
    } else {
      expect(errorLogs).toEqual([{
        msg: 'upstream response stream error',
        ctx: { reason: expect.stringMatching(/^(error|aborted|close)$/) },
      }]);
    }
    expect(observerErrors).toHaveLength(1);
    expect(observerEnds).toBe(0);
  });

  it('正常完成的响应不受影响:不误判为客户端断开,连接复用下后续请求照常', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreamClose = upstream.close;
    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: {
        info: (msg) => { infoLogs.push(msg); },
        error: (msg) => { errorLogs.push(msg); },
      },
    });

    const r1 = await post(proxy.url, { model: 'test-model' });
    const r2 = await post(proxy.url, { model: 'test-model' });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(upstream.bodies).toHaveLength(2);
    expect(infoLogs.filter((m) => m.includes('client disconnected'))).toHaveLength(0);
    expect(errorLogs.filter((m) => m.includes('upstream response stream error'))).toHaveLength(0);
  });
});

describe('anthropic-compat-proxy 入站请求体 dump 开关(debugDumpRequestBody,默认关)', () => {
  it('默认(不传开关)debug inbound 日志只有元数据,不含 body dump', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = upstream.close;

    const debugs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: { isDebugEnabled: () => true, debug: (msg, ctx) => debugs.push({ msg, ctx }) },
    });

    await post(proxy.url, { model: 'test-model', secretPayload: 'x'.repeat(2048) });
    const inbound = debugs.find((d) => d.msg.includes('inbound request'));
    expect(inbound).toBeDefined();
    expect(inbound?.ctx?.method).toBe('POST');
    expect(typeof inbound?.ctx?.bytes).toBe('number');
    expect(inbound?.ctx).not.toHaveProperty('body');
  });

  it('显式开启后 debug inbound 日志携带截断 dump(诊断模式)', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreamClose = upstream.close;

    const debugs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      debugDumpRequestBody: true,
      logger: { isDebugEnabled: () => true, debug: (msg, ctx) => debugs.push({ msg, ctx }) },
    });

    await post(proxy.url, { model: 'test-model', marker: 'dump-me' });
    const inbound = debugs.find((d) => d.msg.includes('inbound request'));
    expect(String(inbound?.ctx?.body)).toContain('dump-me');
  });

  it('localHandler 分支同样受开关约束(默认不 dump)', async () => {
    const debugs: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: () => '',
      transformRequest: [],
      routingTransform: () => ({
        localHandler: async ({ res }) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        },
      }),
      logger: { isDebugEnabled: () => true, debug: (msg, ctx) => debugs.push({ msg, ctx }) },
    });

    await post(proxy.url, { model: 'local-model', secretPayload: 'y'.repeat(2048) });
    const inbound = debugs.find((d) => d.msg.includes('inbound request'));
    expect(inbound).toBeDefined();
    expect(inbound?.ctx).not.toHaveProperty('body');
  });
});

describe('tool_use id 响应流去重改写(kimi 撞车自愈)', () => {
  const SSE_BODY =
    'event: message_start\n' +
    'data: {"type":"message_start","message":{"id":"chatcmpl-x","role":"assistant","content":[]}}\n\n' +
    'event: content_block_start\n' +
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"想"}}\n\n' +
    'event: content_block_start\n' +
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"Bash_210","name":"Bash","input":{}}}\n\n' +
    'event: content_block_start\n' +
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"Bash_999","name":"Bash","input":{}}}\n\n' +
    'event: message_stop\n' +
    'data: {"type":"message_stop"}\n\n';

  function sseUpstream() {
    return startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(SSE_BODY);
    });
  }

  it('请求历史带铸造形态 id 时, 响应里撞车的 tool_use id 被改名, 新 id 不动', async () => {
    const upstream = await sseUpstream();
    upstreamClose = upstream.close;
    const infos: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      logger: { info: (msg, ctx) => infos.push({ msg, ctx }) },
    });

    const res = await post(proxy.url, {
      model: 'kimi-k3',
      messages: [
        { role: 'user', content: '分析' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'Bash_210', content: 'ok' }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"id":"Bash_210_dup2"');
    expect(res.text).toContain('"id":"Bash_999"');
    expect(res.text).not.toContain('"id":"Bash_210"');
    expect(res.text).toContain('event: message_stop');
    expect(
      infos.some(
        (l) => l.msg.includes('renamed duplicate tool_use id') && l.ctx?.from === 'Bash_210' && l.ctx?.to === 'Bash_210_dup2',
      ),
    ).toBe(true);
  });

  it('请求历史无铸造形态 id 时, 响应流字节透传(零干预)', async () => {
    const upstream = await sseUpstream();
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const res = await post(proxy.url, {
      model: 'claude-sonnet-4',
      messages: [
        { role: 'user', content: '分析' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01Jx4AbC', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01Jx4AbC', content: 'ok' }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.text).toBe(SSE_BODY);
  });

  it('非 SSE 响应不接管(字节透传)', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-x',
          content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }],
        }),
      );
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const res = await post(proxy.url, {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"id":"Bash_210"');
  });

  it('SSE 改写长度变化时自动剥离 content-length,客户端不截断(GPT-5.5 第 5 轮 P1)', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      const sseBody =
        'event: content_block_start\n' +
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"Bash_210","name":"Bash","input":{}}}\n\n' +
        'event: message_stop\n' +
        'data: {"type":"message_stop"}\n\n';
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'content-length': String(Buffer.byteLength(sseBody)),
      });
      res.end(sseBody);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const res = await post(proxy.url, {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"id":"Bash_210_dup2"');
    expect(res.text).toContain('"type":"message_stop"');
  });
});

describe('压缩 SSE 不接管(Greptile review)', () => {
  it('content-encoding 存在时保持字节透传,不改名、不删 content-length', async () => {
    const { gzipSync } = await import('node:zlib');
    const upstream = await startFakeUpstream((_i, _b, res) => {
      const sseBody =
        'event: content_block_start\n' +
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"Bash_210","name":"Bash","input":{}}}\n\n';
      const gzipped = gzipSync(Buffer.from(sseBody, 'utf8'));
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'content-encoding': 'gzip',
        'content-length': String(gzipped.length),
      });
      res.end(gzipped);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const res = await post(proxy.url, {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"id":"Bash_210"');
    expect(res.text).not.toContain('Bash_210_dup2');
  });

  it('content-encoding: identity(明文,不压缩)仍接管改写(Greptile P1)', async () => {
    const upstream = await startFakeUpstream((_i, _b, res) => {
      const sseBody =
        'event: content_block_start\n' +
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"Bash_210","name":"Bash","input":{}}}\n\n';
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'content-encoding': 'identity',
        'content-length': String(Buffer.byteLength(sseBody)),
      });
      res.end(sseBody);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
    });

    const res = await post(proxy.url, {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"id":"Bash_210_dup2"');
  });
});

describe('per-thread 已见 id 缓存(codex-connector P1:请求体缺席历史 id 时仍拦截重铸)', () => {
  const MINTED_SSE =
    'event: content_block_start\n' +
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"Bash_210","name":"Bash","input":{}}}\n\n';

  function mintingUpstream() {
    return startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(MINTED_SSE);
    });
  }

  async function setupSingleProxy(compatibilityProfiles?: string[]): Promise<void> {
    const upstream = await mintingUpstream();
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [],
      ...(compatibilityProfiles ? { routingTransform: () => ({ upstreamOverride: upstream.url, compatibilityProfiles }) } : {}),
    });
  }

  async function postAs(sessionId: string, body: unknown): Promise<string> {
    const res = await fetch(`${proxy!.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': sessionId },
      body: JSON.stringify(body),
    });
    return res.text();
  }

  it('全新 kimi 会话(无 minted id 历史)仍接管并记录首个 streamed id(codex-connector P1)', async () => {
    await setupSingleProxy();
    const r1 = await postAs('sess-fresh', {
      model: 'moonshot/kimi-k3',
      messages: [{ role: 'user', content: '你好' }],
    });
    expect(r1).toContain('"id":"Bash_210"');

    const r2 = await postAs('sess-fresh', {
      model: 'moonshot/kimi-k3',
      messages: [{ role: 'user', content: '继续' }],
    });
    expect(r2).not.toContain('"id":"Bash_210"');
    expect(r2).toMatch(/Bash_210_dup\d+/);
  });

  it.each(['k3', 'k3-256k', 'k3.1-pro', 'k3.1-pro-highspeed', 'future-catalog-model'])('Kimi Code 的 %s 首次工具流在 rewind 后仍去重 (#7005)', async (model) => {
    await setupSingleProxy(model === 'future-catalog-model' ? ['kimi-tool-ids-v1'] : undefined);
    const r1 = await postAs('sess-k3', {
      model,
      messages: [{ role: 'user', content: '你好' }],
    });
    expect(r1).toContain('"id":"Bash_210"');

    const r2 = await postAs('sess-k3', {
      model,
      messages: [{ role: 'user', content: '继续' }],
    });
    expect(r2).not.toContain('"id":"Bash_210"');
    expect(r2).toMatch(/Bash_210_dup\d+/);
  });

  it('请求1(历史含 Bash_210)改名;请求2(同 session,历史不含 Bash_210)仍拦截重铸', async () => {
    await setupSingleProxy();
    const r1 = await postAs('sess-1', {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    expect(r1).toContain('"id":"Bash_210_dup2"');

    const r2 = await postAs('sess-1', {
      model: 'kimi-k3',
      messages: [{ role: 'user', content: '继续分析' }],
    });
    expect(r2).not.toContain('"id":"Bash_210"');
    expect(r2).toMatch(/Bash_210_dup\d+/);
  });

  it('请求2 仍含部分铸造 id 时,缓存里缺席的旧 id 也并入种子(codex-connector P1)', async () => {
    await setupSingleProxy();
    const r1 = await postAs('sess-partial', {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    expect(r1).toContain('"id":"Bash_210_dup2"');

    const r2 = await postAs('sess-partial', {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Read_5', name: 'Read', input: {} }] },
      ],
    });
    expect(r2).not.toContain('"id":"Bash_210"');
    expect(r2).toMatch(/Bash_210_dup\d+/);
  });

  it('非 Kimi 请求历史仅含 call_42 时不入线程缓存, 回退后上游重铸 call_42 原样透传', async () => {
    const callSse =
      'event: content_block_start\n' +
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_42","name":"Bash","input":{}}}\n\n';
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(callSse);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformRequest: [] });

    const r1 = await postAs('sess-call', {
      model: 'claude-sonnet-4',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_42', name: 'Bash', input: {} }] },
      ],
    });
    expect(r1).toBe(callSse);

    const r2 = await postAs('sess-call', {
      model: 'claude-sonnet-4',
      messages: [{ role: 'user', content: '继续分析' }],
    });
    expect(r2).toBe(callSse);
    expect(r2).not.toContain('call_42_dup2');
  });

  it.each([
    ['kimi-k2', undefined],
    ['future-catalog-model', ['kimi-tool-ids-v1']],
  ] as const)('Kimi 请求(%s, profile=%s)历史仅含 call_42 时仍改名防重铸', async (model, profiles) => {
    const callSse =
      'event: content_block_start\n' +
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_42","name":"Bash","input":{}}}\n\n';
    const upstream = await startFakeUpstream((_i, _b, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(callSse);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      transformRequest: [],
      ...(profiles
        ? { routingTransform: () => ({ upstreamOverride: upstream.url, compatibilityProfiles: [...profiles] }) }
        : {}),
    });

    const r1 = await postAs('sess-kimi-call', {
      model,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_42', name: 'Bash', input: {} }] },
      ],
    });
    expect(r1).toContain('"id":"call_42_dup2"');
  });

  it('不同 session 的缓存互不串扰', async () => {
    await setupSingleProxy();
    await postAs('sess-A', {
      model: 'kimi-k3',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} }] },
      ],
    });
    const r2 = await postAs('sess-B', {
      model: 'kimi-k3',
      messages: [{ role: 'user', content: '你好' }],
    });
    expect(r2).toContain('"id":"Bash_210"');
    expect(r2).not.toContain('Bash_210_dup2');
  });
});

describe('streaming response validity gate (#2242)', () => {
  const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8' };
  const SSE_BODY = 'event: message_start\ndata: {"type":"message_start"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';

  it('流式请求收到空 2xx → 结构化 502(empty_stream_response)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, SSE_HEADERS);
      res.end();
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    const parsed = JSON.parse(result.text) as { error: { type: string; code?: string } };
    expect(parsed.error.type).toBe('proxy_error');
    expect(parsed.error.code).toBe('empty_stream_response');
  });

  it('流式请求收到非 SSE 2xx → 502(non_sse_stream_response)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'gateway_hiccup', message: 'nope' } }));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    expect((JSON.parse(result.text) as { error: { code?: string } }).error.code)
      .toBe('non_sse_stream_response');
  });

  it('Codex HTTP fallback accepts SSE without Content-Type after encrypted reasoning recovery', async () => {
    const upstream = await startFakeUpstream((idx, _body, res) => {
      if (idx === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(ENC_ERROR_BODY);
        return;
      }
      res.writeHead(200);
      res.write(': keepalive\r\n\r\nev');
      setImmediate(() => res.end(SSE_BODY.slice(2)));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      recoveryRules: [createEncryptedContentRecoveryRule({ enabled: () => true })],
    });
    const response = await fetch(`${proxy.url}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-astra', stream: true, input: [
        { type: 'reasoning', encrypted_content: 'foreign-reasoning', summary: [] },
        { role: 'user', content: 'Remember the test code' },
      ] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe(`: keepalive\r\n\r\n${SSE_BODY}`);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.bodies[1]).not.toContain('foreign-reasoning');
    expect(upstream.bodies[1]).toContain('Remember the test code');
  });

  it('accepts a large complete first SSE event without Content-Type', async () => {
    const created = JSON.stringify({
      type: 'response.created',
      response: { instructions: 'large-context-fixture '.repeat(12_000), output: [] },
    });
    const body = `event: response.created\ndata: ${created}\n\ndata: {"type":"response.completed"}\n\n`;
    expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024);
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200);
      res.write(body.slice(0, 80 * 1024));
      setImmediate(() => res.end(body.slice(80 * 1024)));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const response = await fetch(`${proxy.url}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: true }),
    });
    const responseText = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(responseText).toBe(body);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('bounds an unfinished inferred SSE event with its dedicated error code', async () => {
    const body = `event: response.created\ndata: ${'x'.repeat(8 * 1024 * 1024)}`;
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200);
      res.end(body);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    expect(JSON.parse(result.text).error.code).toBe('sse_inference_limit_exceeded');
  });

  it('commits a complete inferred event before rejecting bytes after its cap', async () => {
    const prefix = 'event: response.created\ndata: ';
    const firstEvent = `${prefix}${'x'.repeat(8 * 1024 * 1024 - Buffer.byteLength(prefix) - 18)}\n\n`;
    const remainder = 'data: {"type":"response.completed"}\n\n';
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200);
      res.end(`${firstEvent}${remainder}`);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result).toEqual({ status: 200, text: `${firstEvent}${remainder}` });
  });

  it('infers a complete event with mixed LF and CRLF event delimiters', async () => {
    const body = 'event: response.created\ndata: {}\n\r\n';
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200);
      res.end(body);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result).toEqual({ status: 200, text: body });
  });

  it('still rejects a large unfinished inferred SSE event below its cap', async () => {
    const body = `event: response.created\ndata: ${'x'.repeat(128 * 1024)}`;
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200);
      res.end(body);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    expect(JSON.parse(result.text).error.code).toBe('non_sse_stream_response');
  });

  it.each([
    { kind: 'declared', headers: SSE_HEADERS, splitAt: 3 },
    { kind: 'inferred', headers: undefined, splitAt: 1 },
    { kind: 'inferred', headers: undefined, splitAt: 2 },
  ])('forwards $kind SSE when the first chunk ends at UTF-8 BOM byte $splitAt', async ({ headers, splitAt }) => {
    const body = Buffer.from('\uFEFFdata: {"type":"response.completed"}\n\n');
    const firstChunk = Promise.withResolvers<void>();
    const upstream = await startFakeUpstream(async (_idx, _body, res) => {
      res.writeHead(200, headers);
      res.write(body.subarray(0, splitAt));
      await firstChunk.promise;
      res.end(body.subarray(splitAt));
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({
      upstream: upstream.url,
      responseObserver: () => ({ onData: () => firstChunk.resolve() }),
    });

    const response = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: true }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(headers?.['content-type'] ?? 'text/event-stream');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
  });

  it.each([
    { name: 'JSON without MIME', body: '{"ok":true}', headers: {} },
    { name: 'two leading BOMs', body: '\uFEFF\uFEFFdata: {}\n\n', headers: {} },
    { name: 'HTML containing an SSE line', body: '<html>\ndata: fake\n</html>', headers: {} },
    { name: 'explicit HTML MIME with SSE bytes', body: SSE_BODY, headers: { 'content-type': 'text/html' } },
    { name: 'comment-only body without MIME', body: ': keepalive\n\n', headers: {} },
    { name: 'metadata without data', body: 'retry: 3000\n\nid: 42\n\n', headers: {} },
    { name: 'invalid retry before data', body: 'retry: later\ndata: {}\n\n', headers: {} },
    { name: 'an ID containing a null byte', body: 'id: a\0b\ndata: {}\n\n', headers: {} },
    { name: 'an ID before unfinished data', body: 'id: 42\ndata: {}\n', headers: {} },
    { name: 'truncated data field', body: 'data: upstream timeout', headers: {} },
    { name: 'data line without event boundary', body: 'data: upstream timeout\n', headers: {} },
    { name: 'event-only block', body: 'event: response.created\n\n', headers: {} },
    { name: 'heartbeat followed by unfinished data', body: ': ping\n\ndata: {}\n', headers: {} },
  ])('does not infer SSE from $name', async ({ body, headers }) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, headers);
      res.end(body);
    });
    upstreamClose = upstream.close;
    const transformResponse = vi.fn(() => { throw new Error('must not adapt invalid streams'); });
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url, transformResponse });
    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    expect(JSON.parse(result.text).error.code).toBe('non_sse_stream_response');
    expect(transformResponse).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'LF', body: ': keepalive\n\nevent: response.created\ndata: {}\n\n' },
    { name: 'CRLF', body: ': keepalive\r\n\r\nevent: response.created\r\ndata: {}\r\n\r\n' },
    { name: 'leading ID', body: 'id: 42\ndata: {}\n\n' },
    { name: 'retry block', body: 'retry: 3000\r\n\r\n: ping\r\nevent: response.created\r\ndata: {}\r\n\r\n' },
  ])('infers a complete data event across chunk boundaries ($name)', async ({ body }) => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200);
      const chunks = [...Buffer.from(body)];
      const writeNext = () => {
        const byte = chunks.shift();
        if (byte === undefined) {
          res.end();
        } else {
          res.write(Buffer.from([byte]));
          setImmediate(writeNext);
        }
      };
      writeNext();
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });
    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result).toEqual({ status: 200, text: body });
  });

  it('零事件 SSE(只有注释/心跳)正常结束 → 502(sse_without_events)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, SSE_HEADERS);
      res.write(': ping\n\n');
      res.end(': bye\n\n');
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(502);
    expect((JSON.parse(result.text) as { error: { code?: string } }).error.code)
      .toBe('sse_without_events');
  });

  it('合法 SSE 原样透传,事件前的注释心跳不丢', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, SSE_HEADERS);
      res.write(': keepalive\n\n');
      res.end(SSE_BODY);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(200);
    expect(result.text).toBe(`: keepalive\n\n${SSE_BODY}`);
  });

  it('压缩 SSE 不按明文扫行:首字节提交并透传', async () => {
    const gz = gzipSync(Buffer.from(SSE_BODY, 'utf8'));
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { ...SSE_HEADERS, 'content-encoding': 'gzip' });
      res.end(gz);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model', stream: true });
    expect(result.status).toBe(200);
    expect(result.text).toBe(SSE_BODY);
  });

  it('非流式请求不受门控:空 200 照旧字节透传(行为保持)', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end();
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    const result = await post(proxy.url, { model: 'test-model' });
    expect(result).toEqual({ status: 200, text: '' });
  });

  it('已提交后的截断保持连接失败语义,不补成正常结束', async () => {
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, SSE_HEADERS);
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      setTimeout(() => res.destroy(), 30);
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });

    await expect(post(proxy.url, { model: 'test-model', stream: true })).rejects.toThrow();
  });
});

describe('anthropic-compat-proxy stream gate pending-buffer boundary', () => {
  it('commits every gated byte when the pending buffer lands exactly on the gate cap', async () => {
    const pad = 'x'.repeat(64 * 1024);
    const marker = 'event: message_start\ndata: {"type":"message_start"}\n\n';
    const upstream = await startFakeUpstream((_idx, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(pad);
      res.write(marker);
      res.end();
    });
    upstreamClose = upstream.close;
    proxy = await createAnthropicCompatProxy({ upstream: upstream.url });
    const result = await post(proxy.url, { model: 'test-model', stream: true });

    expect(result.status).toBe(200);
    expect(result.text).toBe(pad + marker);
  });
});
