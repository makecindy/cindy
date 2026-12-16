import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateGhostManifest } from '../../../shared/ghost.js';
import { GhostInstallReceiptStore, createGhostInstallReceipt } from '../../cindy-brain/ghostInstallReceipt.js';
import { PluginMarketLedger } from '../../plugin-market/ledger.js';
import { createByokSync } from '../../model-access/byokSync.js';
import { boundByokModelsForRecord } from '../../model-access/byokCredentials.js';
import { waitForRevokedByokEngineStops } from '../../cindy-brain/pluginHarnesses.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import type { ByokProvider } from '@cindy/model-providers';
import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { fetch as undiciFetch } from 'undici';
import { PassThrough } from 'node:stream';
import { AcpConnectionClosedError, AgentStartupStoppedError, type AgentEvent, type Logger } from '@cindy/maker-core';
import { modelGroupFailureScope } from '../../maker-ipc/botCandidateRecovery.js';
import { isInterruptedTurnError } from '../../maker-ipc/interruptedTurnAutoResume.js';
import { classifyNetworkRecoveryReason } from '../../maker-ipc/networkRecoveryAutoResume.js';
import { buildAcpAgentCore } from '../acpHostCore.js';
import type { NodeWorkerProcess } from '../../cindy-brain/nodeRuntimeBroker.js';
import { describe, expect, it, vi } from 'vitest';
import { openByokModelRelay } from '../byokModelRelay.js';
import { createOutboundTransport } from '../outbound-fetch.js';

type Ports = Parameters<typeof openByokModelRelay>[0];
type Handle = Awaited<ReturnType<typeof openByokModelRelay>>;
const model = 'example/chat';
const upstreamKey = 'invalid-fixture-"key/a?b"';

function fixture(outboundFetch: Ports['outboundFetch'], revokeAtListen = false,
  upstreamUrl = 'https://example.invalid/v1/messages') {
  const state = { current: true, upstreamReady: true, changed: () => {}, readCurrent: undefined as (() => boolean) | undefined };
  const recordUsage = vi.fn();
  const open = () => openByokModelRelay({
    metadata: { modelId: model, protocol: 'anthropic-messages', contextWindow: 10000 },
    current: () => state.readCurrent?.() ?? state.current,
    resolveUpstream: () => state.upstreamReady ? { url: upstreamUrl, key: upstreamKey } : null,
    outboundFetch,
    beginUsage: () => recordUsage,
    watchAuthority: fn => { if (revokeAtListen) state.current = false; state.changed = fn; return () => { state.changed = () => {}; }; },
  });
  return { open, state, recordUsage };
}

function request(proxy: Handle, { selected = model, useToken = true, signal, pathname = '/messages', headers }: {
  selected?: string; useToken?: boolean; signal?: AbortSignal; pathname?: string; headers?: Record<string, string>;
} = {}) {
  return fetch(`${proxy.url}${pathname}`, {
    method: 'POST', signal, redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(useToken ? { authorization: `Bearer ${proxy.token}` } : {}), ...headers },
    body: JSON.stringify({ model: selected, messages: [] }),
  });
}

type FixtureHeaders = Record<string, string | string[]>;

function rawRequest(proxy: Handle, headers: FixtureHeaders, body = JSON.stringify({ model, messages: [] })) {
  const raw = Object.entries({
    host: new URL(proxy.url).host,
    ...('transfer-encoding' in headers ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
    'content-type': 'application/json', authorization: 'Bearer ' + proxy.token, ...headers,
  }).flatMap(([name, value]) => [value].flat().flatMap(entry => [name, entry]));
  return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(proxy.url + '/messages', { method: 'POST', headers: raw }, res => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function withGateway(
  reply: (res: ServerResponse) => void | Promise<void>,
  check: (proxy: Handle, recordUsage: ReturnType<typeof fixture>['recordUsage']) => Promise<void>,
  observeFirstChunk?: (chunk: Uint8Array | undefined) => void,
) {
  const upstream = createServer((req, res) => {
    req.resume();
    void reply(res);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  let proxy: Handle | undefined;
  try {
    const { open, recordUsage } = fixture(async (url, init, beforeDispatch) => {
      beforeDispatch();
      const response = await undiciFetch(url, init as Parameters<typeof undiciFetch>[1]);
      if (observeFirstChunk) {
        const reader = response.clone().body!.getReader();
        const first = await reader.read();
        observeFirstChunk(first.value);
        void reader.cancel();
      }
      return response as unknown as Response;
    }, false, 'http://127.0.0.1:' + address.port + '/v1/messages');
    proxy = await open();
    await check(proxy, recordUsage);
  } finally {
    await proxy?.close();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
  }
}

const genericUpstreamError = { type: 'error', error: {
  type: 'invalid_request_error', message: 'The enterprise BYOK model supplier rejected the request.',
} };

describe('BYOK Messages relay over loopback', () => {
  it('preserves end-to-end HTTP headers and replaces only the admitted request credentials', async () => {
    let seen: { headers: IncomingHttpHeaders; body: string } | undefined;
    const paths: Array<string | undefined> = [];
    const result = JSON.stringify({ usage: { input_tokens: 1 } });
    const upstream = createServer(async (req, res) => {
      paths.push(req.url);
      if (req.url?.endsWith('?redirect=true')) {
        req.resume();
        res.writeHead(302, { location: '/never-follow', 'content-type': 'text/plain' });
        res.end('fixture redirect');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      seen = { headers: req.headers, body: Buffer.concat(chunks).toString() };
      const bytes = gzipSync(result);
      res.writeHead(200, {
        'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': bytes.length,
        'request-id': 'req-fixture', 'anthropic-ratelimit-requests-remaining': '3', 'retry-after': '7',
        'x-custom-reply': 'preserve', 'set-cookie': 'fixture=filtered',
        connection: 'x-upstream-hop', 'x-upstream-hop': 'filtered', 'proxy-connection': 'filtered',
      });
      res.end(bytes);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('Expected a TCP listener');
    let proxy: Handle | undefined;
    try {
      const { outboundFetch } = createOutboundTransport(() => null, { warn() {}, debug() {} });
      proxy = await fixture(outboundFetch, false, 'http://127.0.0.1:' + upstreamAddress.port + '/enterprise/v1/messages').open();
      const body = '{ "model":"first-unselected-model", "model":"second-unselected-model", "messages":[] }';
      const response = await rawRequest(proxy, {
        'proxy-authorization': 'fixture-client-proxy',
        cookie: 'fixture=client', connection: 'X-Plugin-Hop', 'x-plugin-hop': 'remove',
        'keep-alive': 'remove', 'proxy-connection': 'remove', te: 'trailers', trailer: 'X-Trailing',
        forwarded: 'for=fixture', 'x-forwarded-for': 'fixture', 'x-forwarded-host': 'fixture', 'x-real-ip': 'fixture',
        'user-agent': 'fixture-engine', 'x-custom-foo': 'custom', 'anthropic-beta': 'fixture-beta',
        'content-type': 'application/json; charset=utf-8', 'accept-encoding': 'gzip', 'transfer-encoding': 'chunked',
      }, body);
      expect(response.status).toBe(200);
      expect(response.body).toBe(result);
      expect(seen?.headers).toMatchObject({
        'user-agent': 'fixture-engine', 'x-custom-foo': 'custom', 'anthropic-beta': 'fixture-beta',
        'content-type': 'application/json; charset=utf-8', 'accept-encoding': 'identity',
        authorization: `Bearer ${upstreamKey}`, 'x-api-key': upstreamKey,
        host: `127.0.0.1:${upstreamAddress.port}`, 'content-length': String(Buffer.byteLength(seen!.body)),
      });
      expect(seen?.body).toBe(JSON.stringify({ model, messages: [] }));
      for (const header of ['proxy-authorization', 'cookie', 'x-plugin-hop', 'proxy-connection', 'te',
        'trailer', 'transfer-encoding', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip']) {
        expect(seen?.headers[header], header).toBeUndefined();
      }
      expect(seen?.headers.connection).not.toBe('X-Plugin-Hop');
      expect(seen?.headers['keep-alive']).not.toBe('remove');
      expect(response.headers).toMatchObject({
        'request-id': 'req-fixture', 'anthropic-ratelimit-requests-remaining': '3',
        'x-custom-reply': 'preserve', 'retry-after': '7',
      });
      for (const header of ['set-cookie', 'x-upstream-hop', 'proxy-connection', 'content-encoding', 'content-length']) {
        expect(response.headers[header], header).toBeUndefined();
      }
      const redirect = await request(proxy, { pathname: '/messages?redirect=true' });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get('location')).toBe('/never-follow');
      expect(await redirect.text()).toBe('fixture redirect');
      expect(paths).toEqual(['/enterprise/v1/messages', '/enterprise/v1/messages?redirect=true']);
    } finally {
      await proxy?.close();
      await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    }
  });

  it('uses a generic HTTP error for a UTF-16 gateway error', async () => {
    await withGateway(res => {
      res.writeHead(404, { 'content-type': 'application/json; charset="UTF-16LE"' });
      res.end(Buffer.from(JSON.stringify({ error: upstreamKey }), 'utf16le'));
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(await response.json()).toEqual(genericUpstreamError);
    });
  });

  it.each([false, true])('passes a UTF-8 gateway error with a redacted key (split=%s)', async split => {
    const prefix = 'fixture detail: ' + upstreamKey.slice(0, 8);
    const tail = upstreamKey.slice(8) + ' / 你好';
    const firstChunk = Promise.withResolvers<void>();
    let observed: Uint8Array | undefined;
    await withGateway(async res => {
      res.writeHead(404, { 'content-type': 'text/plain; Charset="UTF-8"' });
      if (!split) { res.end(prefix + tail); return; }
      res.write(prefix);
      await firstChunk.promise;
      res.end(tail);
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe('text/plain; Charset="UTF-8"');
      expect(await response.text()).toBe('fixture detail: [REDACTED] / 你好');
      if (split) expect(Buffer.from(observed!).toString()).toBe(prefix);
    }, split ? chunk => { observed = chunk; firstChunk.resolve(); } : undefined);
  });

  const escapedByte = (byte: number) => '%' + byte.toString(16).padStart(2, '0');
  const allPercent = Array.from(Buffer.from(upstreamKey), (byte, i) =>
    i % 2 ? escapedByte(byte).toUpperCase() : escapedByte(byte)).join('');
  const partialPercent = '%69' + encodeURIComponent(upstreamKey.slice(1));

  it.each([['all bytes', allPercent], ['partial', partialPercent], [
    'JSON and percent escapes', '%5Cu0069' + encodeURIComponent(upstreamKey.slice(1)),
  ]])('drops an HTTP error and Location when a %s encoding leaves a recoverable key', async (_variant, key) => {
    await withGateway(res => {
      res.writeHead(404, { 'content-type': 'application/json', location: '/fixture?arg=' + key, 'request-id': 'keep' });
      res.end(JSON.stringify({ type: 'error', error: { message: 'fixture detail ' + key } }));
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.get('request-id')).toBe('keep');
      expect(await response.json()).toEqual(genericUpstreamError);
    });
  });

  it.each(['gzip', 'br'])('inspects the decoded HTTP error from a single %s coding', async encoding => {
    await withGateway(res => {
      const error = JSON.stringify({ type: 'error', error: { message: 'fixture detail ' + upstreamKey } });
      const bytes = encoding === 'br' ? brotliCompressSync(error) : gzipSync(error);
      res.writeHead(404, {
        'content-type': 'application/json', 'content-encoding': encoding, 'content-length': bytes.length,
      });
      res.end(bytes);
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(response.headers.get('content-encoding')).toBeNull();
      const body = await response.text();
      expect(JSON.parse(body)).toEqual({ type: 'error', error: { message: 'fixture detail [REDACTED]' } });
      expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
    });
  });

  it.each([
    { status: 429, encoding: 'gzip', retryAfter: '30' },
    { status: 404, encoding: 'br', retryAfter: undefined },
  ])('keeps $status on a corrupt $encoding upstream error body', async ({ status, encoding, retryAfter }) => {
    await withGateway(res => {
      res.writeHead(status, {
        'content-type': 'application/json', 'content-encoding': encoding,
        'request-id': 'fixture-error', ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      });
      res.end(Buffer.alloc(24, 0xff));
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(status);
      expect(response.headers.get('retry-after')).toBe(retryAfter ?? null);
      expect(response.headers.get('request-id')).toBe('fixture-error');
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.json()).toEqual(status === 429 ? {
        type: 'error', error: {
          type: 'rate_limit_error', message: 'The enterprise BYOK model supplier is rate limiting requests.',
        },
      } : genericUpstreamError);
    });
  });

  const uninspectableCodings = ['x-fixture', 'gzip, x-fixture', 'gzip, , br', 'gzip, br'];
  it.each(uninspectableCodings)('does not relay an ambiguous HTTP error coding (%s)', async encoding => {
    await withGateway(res => {
      const body = gzipSync(JSON.stringify({ type: 'error', error: { message: upstreamKey } }));
      res.writeHead(404, { 'content-type': 'application/json', 'content-encoding': encoding });
      res.end(encoding === 'gzip, br' ? brotliCompressSync(body) : body);
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(await response.json()).toEqual(genericUpstreamError);
    });
  });

  it.each(uninspectableCodings)('does not stream an ambiguous SSE coding (%s)', async encoding => {
    await withGateway(res => {
      const body = gzipSync('event: error\ndata: ' + JSON.stringify({ type: 'error', error: { message: upstreamKey } }) + '\n\n');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': encoding });
      res.end(encoding === 'gzip, br' ? brotliCompressSync(body) : body);
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ type: 'error', error: { type: 'api_error' } });
    });
  });

  it.each([
    ['SSE first', ['text/event-stream', 'application/json']],
    ['SSE last', ['application/json', 'text/event-stream']],
    ['malformed media type', ['text/event-stream; missing-equals']],
  ])('rejects a 2xx before exposing any upstream bytes with %s', async (_label, mediaTypes) => {
    await withGateway(res => {
      res.writeHead(200, mediaTypes.flatMap(type => ['Content-Type', type]));
      res.end('event: error\ndata: ' + JSON.stringify({ type: 'error', error: { message: upstreamKey } }) + '\n\n');
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        type: 'error', error: { type: 'api_error', message: 'The enterprise BYOK model stream was interrupted.' },
      });
    });
  });

  it('accepts an empty trailing media parameter without allowing a second type', async () => {
    const contentType = 'text/event-stream; charset=utf-8;';
    const frames = ': fixture\n\ndata: {"type":"message_stop"}\n\n';
    for (const hasSecondType of [false, true]) {
      await withGateway(res => {
        res.writeHead(200, { 'content-type': contentType + (hasSecondType ? ', application/json' : '') });
        res.end(frames);
      }, async proxy => {
        const response = await request(proxy);
        if (hasSecondType) {
          expect(response.status).toBe(502);
          expect(await response.json()).toMatchObject({ type: 'error', error: { type: 'api_error' } });
        } else {
          expect(response.status).toBe(200);
          expect(response.headers.get('content-type')).toBe(contentType);
          expect(await response.text()).toBe(frames);
        }
      });
    }
  });

  it('retains the upstream status but not a non-2xx body with conflicting media types', async () => {
    await withGateway(res => {
      res.writeHead(404, ['Content-Type', 'application/json', 'Content-Type', 'text/event-stream']);
      res.end('{"detail":"not the generic error"}');
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(genericUpstreamError);
    });
  });

  it.each(['identity', 'br'])('redacts an SSE error for one explicit media type (%s)', async encoding => {
    const event = (message: string) => ': keep\n\nevent: error\ndata: '
      + JSON.stringify({ type: 'error', error: { message } }) + '\n\n';
    await withGateway(res => {
      const bytes = encoding === 'br' ? brotliCompressSync(event(upstreamKey)) : Buffer.from(event(upstreamKey));
      res.writeHead(200, {
        'content-type': 'text/event-stream; fixture="a,b"', 'content-encoding': encoding, 'content-length': bytes.length,
      });
      res.end(bytes);
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBe(encoding === 'br' ? null : encoding);
      expect(await response.text()).toBe(event('[REDACTED]'));
    });
  });

  it('streams a valid single-layer gzip SSE and settles upstream usage once', async () => {
    const events = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":4}}}\n\n',
      'data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n',
      'data: {"type":"message_stop"}\n\n',
    ].join('');
    await withGateway(res => {
      const bytes = gzipSync(events);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=UTF-8', 'content-encoding': 'GZip', 'content-length': bytes.length,
      });
      res.end(bytes);
    }, async (proxy, recordUsage) => {
      const response = await request(proxy);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('content-length')).toBeNull();
      expect(await response.text()).toBe(events);
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith({ input_tokens: 4, output_tokens: 3 }, expect.any(Number));
    });
  });

  it('uses a generic SSE error when an encoded key is still recoverable', async () => {
    await withGateway(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(': normal\n\nevent: error\ndata: ' + JSON.stringify({ type: 'error', error: { message: allPercent } }) + '\n\n');
    }, async proxy => {
      const response = await request(proxy);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toMatch(/^: normal\n\nevent: error\ndata: /);
      expect(text).not.toContain('%');
      expect(text).toContain('"type":"api_error"');
    });
  });

  it('accepts the wrapper x-api-key and pins any requested model to the authorized model', async () => {
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy, {
        pathname: '/messages', selected: 'other/model', useToken: false, headers: { 'x-api-key': proxy.token },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('{}');
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
        body: JSON.stringify({ model, messages: [] }),
        headers: expect.objectContaining({ 'x-api-key': upstreamKey, authorization: 'Bearer ' + upstreamKey }),
      }), expect.any(Function));
      expect(new URL(proxy.url).pathname).toBe('/v1');
    } finally { await proxy.close(); }
  });

  it('refuses duplicate or conflicting BYOK credentials before any upstream call', async () => {
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      const bearer = 'Bearer ' + proxy.token;
      const cases: FixtureHeaders[] = [
        { authorization: [bearer, 'Bearer invalid-fixture-token'] },
        { 'x-api-key': [proxy.token, proxy.token] },
        { 'x-api-key': 'invalid-fixture-token' },
        { authorization: 'Bearer invalid-fixture-token', 'x-api-key': proxy.token },
      ];
      for (const headers of cases) {
        const response = await rawRequest(proxy, headers);
        expect.soft(response.status).toBe(401);
      }
      expect(send).not.toHaveBeenCalled();
      const both = await rawRequest(proxy, { 'x-api-key': proxy.token });
      expect(both.status).toBe(200);
      expect(send).toHaveBeenCalledOnce();
    } finally { await proxy.close(); }
  });

  it('forwards the original Messages query without allowing any other target path', async () => {
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      const query = '?beta=true&foo=%2f+%20&foo=';
      const allowed = await request(proxy, { pathname: `/messages${query}` });
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toBe('{}');
      expect(send).toHaveBeenCalledExactlyOnceWith(
        `https://example.invalid/v1/messages${query}`, expect.anything(), expect.any(Function),
      );
      const forbidden = await request(proxy, { pathname: '/responses?beta=true' });
      expect(forbidden.status).toBe(403);
      expect((await forbidden.json()).error.code).toBe('byok_relay_invalid_target');
      expect(send).toHaveBeenCalledTimes(1);
    } finally { await proxy.close(); }
  });

  it('refuses invalid local credentials, origin and upgrade on the BYOK relay', async () => {
    const send = vi.fn<Ports['outboundFetch']>();
    const proxy = await fixture(send).open();
    try {
      const cases: Array<{ headers: FixtureHeaders; status: number; code: string }> = [
        { headers: { authorization: 'Bearer invalid-fixture-token' }, status: 401, code: 'byok_relay_auth_required' },
        { headers: { origin: 'https://example.invalid' }, status: 403, code: 'byok_relay_invalid_target' },
        { headers: { upgrade: 'websocket' }, status: 403, code: 'byok_relay_invalid_target' },
        { headers: { authorization: 'Bearer invalid-fixture-token', 'x-api-key': 'invalid-plugin-key' }, status: 401, code: 'byok_relay_auth_required' },
      ];
      for (const { headers, status, code } of cases) {
        const response = await rawRequest(proxy, headers);
        expect(response.status).toBe(status);
        expect(JSON.parse(response.body).error.code).toBe(code);
      }
      expect(send).not.toHaveBeenCalled();
    } finally { await proxy.close(); }
  });

  it('returns the original bounded HTTP error with only upstream credential representations redacted', async () => {
    const encoded = encodeURIComponent(upstreamKey);
    const body = JSON.stringify({
      type: 'error', error: { type: 'not_found_error', message: `Try another fixture: Bearer ${upstreamKey}` },
      raw: upstreamKey, encoded,
      lowerHex: encoded.replaceAll('%2F', '%2f'),
      alternativeJson: upstreamKey,
    }).replace('"alternativeJson":' + JSON.stringify(upstreamKey),
      '"alternativeJson":' + JSON.stringify(upstreamKey).replace('"i', '"\\u0069').replace('/', '\\/'));
    const proxy = await fixture(async () => new Response(body, {
      status: 404, headers: { 'content-type': 'application/problem+json', 'request-id': 'fixture-404',
        'x-echo-credential': encoded, 'content-length': String(Buffer.byteLength(body)) },
    })).open();
    try {
      const response = await request(proxy);
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe('application/problem+json');
      expect(response.headers.get('request-id')).toBe('fixture-404');
      expect(response.headers.get('x-echo-credential')).toBe('[REDACTED]');
      const forwarded = await response.text();
      expect(forwarded).toBe(JSON.stringify({
        type: 'error', error: { type: 'not_found_error', message: 'Try another fixture: [REDACTED]' },
        raw: '[REDACTED]', encoded: '[REDACTED]', lowerHex: '[REDACTED]', alternativeJson: '[REDACTED]',
      }));
      expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(forwarded)));
    } finally { await proxy.close(); }
  });

  it('redacts a plaintext HTTP error and returns a generic error when the upstream body exceeds the bound', async () => {
    const send = vi.fn<Ports['outboundFetch']>()
      .mockImplementationOnce(async () => new Response(`Raw: ${upstreamKey}; Bearer ${upstreamKey}`, {
        status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' },
      }))
      .mockImplementationOnce(async () => new Response(upstreamKey + 'x'.repeat(64 * 1024), { status: 404 }));
    const proxy = await fixture(send).open();
    try {
      const raw = await request(proxy);
      expect(raw.status).toBe(404);
      expect(await raw.text()).toBe('Raw: [REDACTED]; [REDACTED]');
      const large = await request(proxy);
      expect(large.status).toBe(404);
      expect(await large.json()).toEqual({ type: 'error', error: {
        type: 'invalid_request_error', message: 'The enterprise BYOK model supplier rejected the request.',
      } });
    } finally { await proxy.close(); }
  });

  it('refuses a caller who only knows the port and requests outside Messages', async () => {
    const send = vi.fn<Ports['outboundFetch']>();
    const proxy = await fixture(send).open();
    try {
      const anonymous = await request(proxy, { useToken: false });
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ type: 'error', error: {
        type: 'authentication_error', code: 'byok_relay_auth_required',
        message: 'Enterprise BYOK model relay authentication failed.',
      } });
      const wrongPath = await request(proxy, { pathname: '/responses' });
      expect(wrongPath.status).toBe(403);
      expect(await wrongPath.json()).toMatchObject({ type: 'error', error: {
        type: 'permission_error', code: 'byok_relay_invalid_target',
        message: 'The enterprise BYOK model relay accepts only local Anthropic Messages requests.',
      } });
      expect(send).not.toHaveBeenCalled();
    } finally { await proxy.close(); }
  });

  it.each(['admission', 'missing upstream', 'failed dispatch'] as const)(
    'returns a stable revocation code on %s',
    async (boundary) => {
      let loseAuthority: () => void;
      const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => {
        loseAuthority();
        throw new Error('fixture dispatch interrupted');
      });
      const { open, state } = fixture(send);
      loseAuthority = () => { state.current = false; };
      const proxy = await open();
      try {
        if (boundary === 'admission') loseAuthority();
        if (boundary === 'missing upstream') state.upstreamReady = false;
        const response = await request(proxy);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          type: 'error', error: {
            type: 'permission_error', code: 'byok_relay_revoked',
            message: boundary === 'missing upstream'
              ? 'The enterprise BYOK model is no longer available. Restart the task engine.'
              : 'Enterprise BYOK model permission has changed. Restart the task engine.',
          },
        });
        expect(send).toHaveBeenCalledTimes(boundary === 'failed dispatch' ? 1 : 0);
      } finally { await proxy.close(); }
    },
  );

  it('returns typed startup revocation after the loopback is listening but before approval recheck', async () => {
    const send = vi.fn<Ports['outboundFetch']>();
    const stopped = await fixture(send, true).open().catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(AgentStartupStoppedError);
    const cause = (stopped as AgentStartupStoppedError).cause;
    expect(cause).toBeInstanceOf(AcpConnectionClosedError);
    expect(cause).toMatchObject({ info: { hostStopReason: 'byok-model-relay-revoked' } });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([401, 402, 403, 429])('does not classify an upstream %s as revocation', async (status) => {
    const send = vi.fn<Ports['outboundFetch']>().mockResolvedValue(new Response(
      JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'fixture upstream response' } }), { status },
    ));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy);
      expect(response.status).toBe(status);
      expect((await response.json()).error).not.toHaveProperty('code');
      expect(proxy.byokRelay?.current()).toBe(true);
    } finally { await proxy.close(); }
  });

  it('retries pre-response overload, preserves SSE, and settles the cumulative usage once', async () => {
    const frames = [
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":4,"cache_read_input_tokens":2}}}\n\n',
      'event: message_delta\ndata: {"usage":{"output_tokens":3}}\n\n',
      'event: message_delta\ndata: {"usage":{"output_tokens":7}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const send = vi.fn<Ports['outboundFetch']>().mockResolvedValueOnce(new Response(null, { status: 529 }))
      .mockImplementationOnce(async (_url, init, beforeDispatch) => {
        beforeDispatch();
        expect(init.headers).toMatchObject({ 'x-api-key': upstreamKey, authorization: `Bearer ${upstreamKey}` });
        expect(init.redirect).toBe('manual');
        return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
      });
    const { open, recordUsage } = fixture(send);
    const proxy = await open();
    try {
      const response = await request(proxy);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(frames);
      expect(send).toHaveBeenCalledTimes(2);
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith({
        input_tokens: 4, output_tokens: 7, cache_read_input_tokens: 2,
      }, expect.any(Number));
    } finally { await proxy.close(); }
  });

  it('does not replay a POST after receiving 200 headers with no body bytes', async () => {
    const interrupted = new ReadableStream({
      start(controller) { controller.error(Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' })); },
    });
    const send = vi.fn<Ports['outboundFetch']>().mockResolvedValueOnce(new Response(interrupted, { status: 200 }))
      .mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy);
      expect(send).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { type: 'api_error' } });
    } finally { await proxy.close(); }
  });

  it.each(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ETIMEDOUT'])(
    'does not replay an ambiguously dispatched POST after %s',
    async (code) => {
      const send = vi.fn<Ports['outboundFetch']>()
        .mockRejectedValueOnce(new Error('fixture dispatch failed', { cause: { code } }))
        .mockImplementation(async () => new Response('{}'));
      const proxy = await fixture(send).open();
      try {
        const response = await request(proxy);
        await response.text();
        expect(send).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(502);
      } finally { await proxy.close(); }
    },
  );

  it('retries a confirmed pre-request connect timeout', async () => {
    const send = vi.fn<Ports['outboundFetch']>()
      .mockRejectedValueOnce(new Error('fixture connect failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }))
      .mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      expect(await (await request(proxy)).text()).toBe('{}');
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await proxy.close(); }
  });

  it('preserves upstream SSE error frames except for the key, and does not scan normal frames', async () => {
    const first = `: normal fixture output ${upstreamKey}\r\n\r\n`;
    const frame = (secret: string) => 'event: error\r\ndata: ' + JSON.stringify({
      type: 'error', error: { type: 'overloaded_error', message: `fixture detail: ${secret}` }, request_id: 'fixture-id',
    }) + '\r\n\r\n';
    const proxy = await fixture(async () => new Response(first + frame(upstreamKey), {
      headers: { 'content-type': 'text/event-stream' },
    })).open();
    try {
      expect(await (await request(proxy)).text()).toBe(first + frame('[REDACTED]'));
    } finally { await proxy.close(); }
  });

  it('redacts a BOM-prefixed data-only first SSE error with the secret split across chunks', async () => {
    const normal = ': preserve interior \uFEFF intact\n\n';
    const frame = (secret: string) => 'data: ' + JSON.stringify({
      type: 'error', error: { type: 'overloaded_error', message: 'fixture detail', key: secret },
    }) + '\n\n';
    const encodedKey = encodeURIComponent(upstreamKey);
    const bytes = new TextEncoder().encode('\uFEFF' + frame(encodedKey) + normal);
    const split = Buffer.from(bytes).indexOf(encodedKey) + 4;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 1));
        controller.enqueue(bytes.subarray(1, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    const proxy = await fixture(async () => new Response(stream, {
      headers: { 'content-type': 'text/event-stream' },
    })).open();
    try {
      expect(await (await request(proxy)).text()).toBe(frame('[REDACTED]') + normal);
    } finally { await proxy.close(); }
  });

  it.each(['12', 'Sat, 05 Dec 2026 12:00:00 GMT', 'upstream-fixture-marker'])(
    'forwards the original Retry-After: %s', async (header) => {
      const proxy = await fixture(async () => new Response(null, {
        status: 429, headers: { 'retry-after': header },
      })).open();
      try {
        const response = await request(proxy);
        await response.text();
        expect(response.headers.get('retry-after')).toBe(header);
      } finally { await proxy.close(); }
    },
  );

  it('does not treat an invalid Retry-After from a transient response as a retry hint', async () => {
    const send = vi.fn<Ports['outboundFetch']>()
      .mockResolvedValueOnce(new Response('retry me', { status: 503, headers: { 'retry-after': 'not-a-date' } }))
      .mockResolvedValueOnce(new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      expect(await (await request(proxy)).text()).toBe('{}');
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await proxy.close(); }
  });

  it('delivers a large non-streaming reply and settles top-level usage exactly once', async () => {
    const text = 'x'.repeat(256 * 1024 + 128);
    const large = JSON.stringify({
      content: [{ text, usage: { input_tokens: 999 } }],
      usage: { input_tokens: 17, output_tokens: 29 },
      extra: { usage: { output_tokens: 999 } },
    });
    const { open, recordUsage } = fixture(async () => new Response(large));
    const proxy = await open();
    try {
      expect(await (await request(proxy)).text()).toBe(large);
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith({ input_tokens: 17, output_tokens: 29 }, expect.any(Number));
    } finally { await proxy.close(); }
  });

  it('does not replay a stream interrupted after its first byte; returns an Anthropic SSE error', async () => {
    let abortStream!: () => void;
    const first = 'event: message_start\ndata: {"type":"message_start"}\n\n';
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(first + 'data: {"partial"'));
        abortStream = () => controller.error(Object.assign(new Error('fixture stream interrupted'), { code: 'ECONNRESET' }));
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
      abortStream();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: error\ndata: {"type":"error","error":{"type":"api_error"');
      expect((await reader.read()).done).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { await proxy.close(); }
  });

  it('cancels one disconnected caller without revoking its wrapper, then revokes on permission loss', async () => {
    let observedAbort!: () => void;
    const upstreamAborted = new Promise<void>(resolve => { observedAbort = resolve; });
    const send = vi.fn<Ports['outboundFetch']>().mockImplementationOnce(async (_url, init) => {
      init.signal!.addEventListener('abort', observedAbort, { once: true });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(': ping\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }).mockResolvedValueOnce(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const { open, state } = fixture(send);
    const proxy = await open();
    try {
      const caller = new AbortController();
      const response = await request(proxy, { signal: caller.signal });
      expect(response.status).toBe(200);
      caller.abort();
      await upstreamAborted;
      expect(await (await request(proxy)).text()).toBe('{}');
      const revoked = vi.fn();
      proxy.onRevoked!(revoked);
      state.current = false;
      state.changed();
      expect(revoked).toHaveBeenCalledOnce();
      expect(proxy.byokRelay!.current()).toBe(false);
      await expect(request(proxy)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await proxy.close(); }
  });
});

it.each(['streaming revocation', 'idle revocation', 'idle expiry', 'process crash'] as const)(
  'classifies the task termination after %s without leaving the old token active',
  async (scenario) => {
    const crashed = scenario === 'process crash';
    const streaming = scenario === 'streaming revocation' || crashed;
    const expired = scenario === 'idle expiry';
    const { promise: upstreamAborted, resolve: markAborted } = Promise.withResolvers<void>();
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async (_url, init) => {
      init.signal!.addEventListener('abort', () => markAborted(), { once: true });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(': ping\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const { open, state } = fixture(send);
    const root = scenario === 'streaming revocation' ? fs.mkdtempSync(path.join(os.tmpdir(), 'byok-revocation-')) : undefined;
    let publishUnbound: ((acknowledged: boolean) => Promise<void>) | undefined;
    if (root) {
      const manifest = validateGhostManifest({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'fixture', name: 'Fixture', version: '1.0.0',
        entry: 'main.js', node: { entry: 'worker.js', entries: ['engine.js'], protocol: 'json-rpc-stdio' },
        harnesses: [{ id: 'engine', name: 'Fixture', protocol: 'acp', entry: 'engine.js', byokModelRelay: { protocol: 'anthropic-messages' } }] });
      if (!manifest.ok) throw new Error(manifest.reason);
      const receipts = new GhostInstallReceiptStore(() => path.join(root, 'receipts'));
      const digest = 'a'.repeat(64);
      const pluginId = 'c' + 'a'.repeat(24);
      await receipts.write(createGhostInstallReceipt({
        manifest: manifest.manifest, namespace: 'org', enabled: true, localeResources: {}, skillContentSha256: {},
        trust: { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false },
        packageSha256: digest, approvedHarnesses: ['engine'],
      }));
      const ledger = new PluginMarketLedger(path.join(root, 'ledger.json'));
      ledger.upsertInstallation({ pluginId, ghostId: 'fixture', namespace: 'org', scope: 'organization', organizationId: 'org-fixture',
        source: 'market', installed: true, byokManaged: true, byokBindingId: pluginId, byokBindingProviderIds: ['byok-fixture'],
        releaseId: 'release', version: '1.0.0', sha256: digest, updatedAt: new Date().toISOString() });
      let directory = { organizationId: 'org-fixture', live: false, authoritative: false, providers: [] as readonly ByokProvider[] };
      let bound = true;
      let acknowledged = true;
      const supplier = { id: 'byok-fixture', name: 'Fixture supplier', connectionRevision: 1,
        pluginEngine: { market: 'organization', pluginId, ghostId: 'fixture', name: 'Fixture' },
        models: [{ id: model, name: 'Fixture', mode: 'chat', agents: [], perAgent: {}, contextWindow: 10000, pluginEngine: { wireProtocol: 'anthropic-messages' } }] };
      const sync = createByokSync({
        fetch: async endpoint => endpoint.includes('/providers?') ? { schemaVersion: 3, ...(acknowledged ? { capabilities: ['byok_plugin_engines'] } : {}), organizationId: 'org-fixture', revision: bound ? '1' : '2', providers: bound ? [supplier] : [] }
          : { schemaVersion: 1, organizationId: 'org-fixture', credentials: [{ providerId: 'byok-fixture', connectionRevision: 1, status: 'ready', endpoint: 'https://example.invalid/v1', apiKey: upstreamKey }] },
        replace: (owner, _connections, providers = [], live = false, authoritative = false) => {
          directory = { organizationId: owner?.organizationId ?? '', live, authoritative, providers };
          state.changed();
        },
      });
      state.readCurrent = () => {
        const receipt = receipts.read('_ns/org/fixture');
        const record = ledger.installationForAuthorization({ ghostId: 'fixture', namespace: 'org' });
        return receipt.state === 'approved' && !!record?.installed && record.sha256 === receipt.receipt.packageSha256
          && receipt.receipt.approvedHarnesses?.includes('engine') === true
          && boundByokModelsForRecord(record, directory)?.['byok-fixture']?.includes(model) === true;
      };
      sync.setOwner({ scope: 'fixture-owner', organizationId: 'org-fixture' });
      await sync.sync();
      publishUnbound = async (ack) => { bound = false; acknowledged = ack; await sync.sync(); };
    }
    const proxy = await open();
    const logger: Logger = { child: () => logger, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { promise: promptStarted, resolve: markPrompt } = Promise.withResolvers<void>();
    let promptId: number | undefined;
    const reply = (message: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const spawn = vi.fn(async () => Object.assign(child, {
      stdout, stderr, stdin: { write(encoded: string) {
        const request = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        queueMicrotask(() => {
          if (request.method === 'session/prompt') {
            promptId = request.id;
            markPrompt();
          } else if (request.id != null) {
            const result = request.method === 'initialize'
              ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
              : {
                  sessionId: 'native-fixture-session',
                  configOptions: [{
                    id: 'model', name: 'Model', category: 'model', type: 'select',
                    currentValue: model, options: [{ value: model, name: 'Fixture model' }],
                  }],
                };
            reply({ id: request.id, result });
          }
        });
        return true;
      } },
      sendControl() {
        if (promptId !== undefined) reply({ id: promptId, error: { code: -32603, message: 'HTTP connection closed' } });
        child.emit('exit', 0, null);
      },
      kill() { child.emit('exit', 1, null); return true; },
    }) as unknown as NodeWorkerProcess);
    const agent = buildAcpAgentCore({
      logger, appVersion: '0.0.0', preparePiExtraSpawnConfig: async () => ({}),
      supportsByokModelRelay: true, openHostModelProxy: async () => state.readCurrent && !state.readCurrent() ? open() : proxy, spawnHarness: spawn,
    });
    let restoreClock: (() => void) | undefined;
    try {
      const handle = await agent.startSession({
        sessionId: 'fixture-task', workingDir: process.cwd(), model, providerId: 'acp-plugin:org__fixture:engine@byok-fixture',
      });
      const events: AgentEvent[] = [];
      const drained = (async () => { for await (const event of handle.events()) events.push(event); })();
      if (streaming) {
        await runDeviceLinkInvokeContext({ channel: 'maker:input:enqueue', controllerDeviceId: 'phone', controllerPlatform: 'ios' }, () => handle.send({ type: 'user', content: [{ type: 'text', text: 'test' }] }));
        await promptStarted;
        const response = await request(proxy);
        expect(response.status).toBe(200);
        expect((await response.body!.getReader().read()).done).toBe(false);
      }
      if (crashed) {
        child.emit('exit', 1, null);
      } else if (expired) {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
        restoreClock = () => clock.mockRestore();
        await request(proxy).then(response => expect(response.status).toBe(403), () => {});
      } else if (publishUnbound) {
        await publishUnbound(false);
        expect(proxy.byokRelay?.current()).toBe(true);
        await publishUnbound(true);
      } else {
        state.current = false;
        state.changed();
      }
      await drained;
      if (streaming) await upstreamAborted;
      const failures = events.filter(event => event.type === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.data).toMatchObject({
        isTerminal: true,
        ...(crashed
          ? { reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' }
          : { reason: 'acp-byok-model-relay-revoked', message: /Authorization to use enterprise BYOK models/ }),
      });
      const signals = failures[0]!.data as { reason: string; message: string };
      expect(isInterruptedTurnError(signals)).toBe(crashed);
      expect(classifyNetworkRecoveryReason(signals)).toBeNull();
      expect(modelGroupFailureScope(signals)).toBe(crashed ? 'transient' : null);
      await expect(request(proxy)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(streaming ? 1 : 0);
      expect(spawn).toHaveBeenCalledOnce();
      if (root) {
        await waitForRevokedByokEngineStops('org__fixture');
        await expect(runDeviceLinkInvokeContext({ channel: 'maker:input:enqueue', controllerDeviceId: 'phone', controllerPlatform: 'ios' },
          () => agent.startSession({ sessionId: 'fixture-task', workingDir: process.cwd(), model, providerId: 'acp-plugin:org__fixture:engine@byok-fixture' }))).rejects.toThrow();
        expect(spawn).toHaveBeenCalledOnce();
      }
    } finally {
      restoreClock?.();
      if (root) fs.rmSync(root, { recursive: true, force: true });
      await proxy.close();
    }
  },
);
