import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { createAnthropicCompatProxy } from '@cindy/anthropic-compat-proxy';
import type { GhostEnterpriseModelRelayMetadata } from '@cindy/plugin-protocol';

import type { PluginHarnessModelProxyHandle } from './pluginHarnessModelProxy.js';

const PATH = '/v1/messages';
const FALLBACK_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [250, 750];
const TRANSIENT_STATUS = new Set([502, 503, 504, 529]);
const MAX_USAGE_FRAME_BYTES = 256 * 1024;
const MAX_PARTIAL_SSE_CHARS = 4 * 1024 * 1024;
const MAX_PENDING = 8;

type Usage = Partial<Record<'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens', number>>;
type ErrorType = 'invalid_request_error' | 'authentication_error' | 'permission_error' | 'overloaded_error' | 'api_error';

function errorBody(type: ErrorType, message: string) {
  return { type: 'error', error: { type, message } };
}

function fail(res: ServerResponse, status: number, type: ErrorType, message: string, retryAfter?: string | null) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json', 'cache-control': 'no-store',
    ...(retryAfter ? { 'retry-after': retryAfter } : {}),
  });
  res.end(JSON.stringify(errorBody(type, message)));
}

function object(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

function readUsage(value: unknown, usage: Usage): void {
  const parsed = object(value);
  const counts = object(object(parsed?.message)?.usage) ?? object(parsed?.usage);
  if (!counts) return;
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
    const count = counts[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
}

function retryableNetwork(error: unknown): boolean {
  const value = object(error);
  const cause = object(value?.cause);
  const code = cause?.code ?? value?.code;
  return typeof code === 'string' && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
}

interface EnterpriseModelRelayPorts {
  metadata: GhostEnterpriseModelRelayMetadata;
  /** Synchronous Main-owned stamps, checked at admission and again wherever dispatch can await. */
  current(): boolean;
  /** Never put a real provider key on inbound request state or the wrapper-facing handle. */
  resolveUpstream(): { url: string; key: string } | null;
  outboundFetch(url: string, init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  recordUsage(usage: Usage, at: number): void;
  watchAuthority(recheck: () => void): () => void;
}

export async function openEnterpriseModelRelay(ports: EnterpriseModelRelayPorts): Promise<PluginHarnessModelProxyHandle> {
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const lifetime = new AbortController();
  const expiresAt = Date.now() + FALLBACK_LIFETIME_MS;
  const revoked = new Set<() => void>();
  let authorityRevoked = false;
  let pending = 0;
  let stopWatching: (() => void) | undefined;
  let proxy: Awaited<ReturnType<typeof createAnthropicCompatProxy>> | undefined;
  let closing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = (): boolean => {
    if (lifetime.signal.aborted || Date.now() >= expiresAt) return false;
    try { return ports.current(); } catch { return false; }
  };
  const close = () => {
    if (!lifetime.signal.aborted) lifetime.abort();
    if (timer) clearTimeout(timer);
    stopWatching?.();
    if (proxy) closing ??= proxy.dispose();
    return closing ?? Promise.resolve();
  };
  const revoke = () => {
    if (lifetime.signal.aborted) return;
    authorityRevoked = true;
    void close().catch(() => {});
    for (const notify of revoked) notify();
    revoked.clear();
  };
  const recheck = () => { if (!current()) revoke(); };
  const authorizeForward = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!current()) throw new Error('Enterprise model permission is no longer current');
  };

  proxy = await createAnthropicCompatProxy({
    upstream: null,
    host: '127.0.0.1',
    transformRequest: [],
    anthropicRequestErrors: true,
    authorizeInbound: ({ method, url, authority, authorizationCount, headers }) => {
      const supplied = Buffer.from(headers.authorization ?? '');
      if (authorizationCount !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return { status: 401, code: 'enterprise_relay_auth_required', message: 'Enterprise model relay authentication failed.' };
      }
      if (!current()) {
        queueMicrotask(recheck);
        return { status: 403, code: 'enterprise_relay_revoked', message: 'Enterprise model permission has changed. Restart the task engine.' };
      }
      if (method !== 'POST' || url !== PATH || headers.origin !== undefined || headers.upgrade !== undefined
        || headers['x-api-key'] !== undefined || !proxy || authority !== new URL(proxy.url).host) {
        return { status: 403, code: 'enterprise_relay_invalid_target', message: 'The enterprise relay accepts only local Anthropic Messages requests.' };
      }
      delete headers.authorization;
      return null;
    },
    routeOpaqueRequestBody: () => true,
    routingTransform: (body, ctx) => ({
      localHandler: async ({ res }) => {
        const request = object(body);
        if (!request || typeof request.model !== 'string' || ctx.headers['content-encoding']
          || !ctx.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          fail(res, 400, 'invalid_request_error', 'Expected a JSON Anthropic Messages request.');
          return;
        }
        if (request.model !== ports.metadata.modelId) {
          fail(res, 403, 'permission_error', 'This task is not authorized to use the requested model.');
          return;
        }
        if (pending >= MAX_PENDING) {
          fail(res, 529, 'overloaded_error', 'The enterprise model relay is busy.');
          return;
        }
        // Re-encode the validated object so upstream cannot interpret duplicate JSON
        // keys (including model) differently from the admission check.
        const payload = JSON.stringify(request);
        const caller = new AbortController();
        const disconnect = () => caller.abort();
        res.once('close', disconnect);
        const signal = AbortSignal.any([caller.signal, lifetime.signal]);
        pending++;
        try {
          for (let attempt = 0; ; attempt++) {
            authorizeForward(signal);
            const upstream = ports.resolveUpstream();
            if (!upstream) {
              fail(res, 403, 'permission_error', 'The enterprise model is no longer available. Restart the task engine.');
              revoke();
              return;
            }
            let response: Response;
            try {
              response = await ports.outboundFetch(upstream.url, {
                method: 'POST', signal, redirect: 'error',
                headers: {
                  'content-type': 'application/json', 'accept-encoding': 'identity',
                  'anthropic-version': ctx.headers['anthropic-version'] ?? '2023-06-01',
                  ...(ctx.headers['anthropic-beta'] ? { 'anthropic-beta': ctx.headers['anthropic-beta'] } : {}),
                  'x-api-key': upstream.key, authorization: `Bearer ${upstream.key}`,
                },
                body: payload,
              }, () => authorizeForward(signal));
            } catch (error) {
              if (!signal.aborted && current() && retryableNetwork(error) && attempt < RETRY_DELAYS_MS.length) {
                await delay(RETRY_DELAYS_MS[attempt], undefined, { signal });
                continue;
              }
              throw error;
            }
            if (TRANSIENT_STATUS.has(response.status) && !response.headers.has('retry-after') && attempt < RETRY_DELAYS_MS.length) {
              await response.body?.cancel();
              await delay(RETRY_DELAYS_MS[attempt], undefined, { signal });
              continue;
            }
            authorizeForward(signal);
            if (!response.ok) {
              await response.body?.cancel();
              const { status } = response;
              const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error'
                : status === 429 ? 'rate_limit_error' : status === 529 || status === 503 ? 'overloaded_error'
                : status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error';
              const retryAfter = response.headers.get('retry-after');
              const safeStatus = status >= 400 ? status : 502;
              if (type === 'rate_limit_error') {
                res.writeHead(safeStatus, { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) });
                res.end(JSON.stringify({ type: 'error', error: { type, message: 'The enterprise model supplier is rate limiting requests.' } }));
              } else {
                fail(res, safeStatus, type, 'The enterprise model supplier rejected the request.', retryAfter);
              }
              return;
            }
            if (!response.body) {
              fail(res, 502, 'api_error', 'The enterprise model supplier returned no response.');
              return;
            }
            const contentType = response.headers.get('content-type') ?? 'application/json';
            const sse = /^text\/event-stream\b/i.test(contentType);
            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf8', { ignoreBOM: true });
            const usage: Usage = {};
            let observation = '';
            let observationEnabled = true;
            let received = false;
            let committed = false;
            let terminalEvent = false;
            const write = async (chunk: Uint8Array | string) => {
              if (!committed) {
                res.writeHead(response.status, { 'content-type': contentType, 'cache-control': 'no-store' });
                committed = true;
              }
              if (!res.write(chunk)) await once(res, 'drain', { signal });
            };
            try {
              for (;;) {
                const next = await reader.read();
                if (next.done) break;
                signal.throwIfAborted();
                if (!next.value.byteLength) continue;
                received = true;
                if (sse) {
                  // Only the unfinished frame stays buffered. This allows a valid
                  // Anthropic error frame on a truncated stream without appending it
                  // to half a JSON event or changing the bytes of completed frames.
                  const from = Math.max(0, observation.length - 3);
                  observation += decoder.decode(next.value, { stream: true });
                  const boundaries = /\r?\n\r?\n/g;
                  boundaries.lastIndex = from;
                  let frameStart = 0;
                  for (let end = boundaries.exec(observation); end; end = boundaries.exec(observation)) {
                    const frameEnd = boundaries.lastIndex;
                    if (frameEnd - frameStart <= MAX_USAGE_FRAME_BYTES) {
                      const frame = observation.slice(frameStart, end.index);
                      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
                        .map(line => line.slice(5)).join('\n');
                      if (/^event:\s*(?:message_stop|error)\s*$/m.test(frame)) terminalEvent = true;
                      if (data) {
                        try {
                          const decoded: unknown = JSON.parse(data);
                          readUsage(decoded, usage);
                          const type = object(decoded)?.type;
                          if (type === 'message_stop' || type === 'error') terminalEvent = true;
                        } catch { /* An upstream event need not contain JSON usage. */ }
                      }
                    }
                    frameStart = frameEnd;
                  }
                  if (frameStart) {
                    await write(observation.slice(0, frameStart));
                    observation = observation.slice(frameStart);
                  }
                  if (observation.length > MAX_PARTIAL_SSE_CHARS) throw new Error('An upstream event exceeded the streaming limit');
                } else {
                  if (observationEnabled) {
                    observation += decoder.decode(next.value, { stream: true });
                    if (observation.length > MAX_USAGE_FRAME_BYTES) { observation = ''; observationEnabled = false; }
                  }
                  await write(next.value);
                }
              }
              if (sse && !terminalEvent) throw new Error('The upstream closed without an Anthropic terminal event');
              if (!sse && observationEnabled && observation) {
                try { readUsage(JSON.parse(observation + decoder.decode()), usage); } catch { /* Not confirmed usage. */ }
              }
              if (!committed) fail(res, 502, 'api_error', 'The enterprise model supplier returned no response.');
              else res.end();
            } catch (error) {
              if (!received && !signal.aborted && current() && retryableNetwork(error) && attempt < RETRY_DELAYS_MS.length) {
                await delay(RETRY_DELAYS_MS[attempt], undefined, { signal });
                continue;
              }
              if (!signal.aborted && committed && sse && !res.destroyed) {
                res.end(`event: error\ndata: ${JSON.stringify(errorBody('api_error', 'The enterprise model stream was interrupted.'))}\n\n`);
              } else if (committed) res.destroy();
              else throw error;
            } finally {
              await reader.cancel().catch(() => {});
              if (Object.keys(usage).length) {
                try { ports.recordUsage(usage, Date.now()); } catch { /* Do not interrupt Anthropic delivery for local accounting. */ }
              }
            }
            return;
          }
        } catch {
          if (!caller.signal.aborted && !res.headersSent && !res.destroyed) {
            if (!current()) fail(res, 403, 'permission_error', 'Enterprise model permission has changed. Restart the task engine.');
            else fail(res, 502, 'api_error', 'Could not reach the enterprise model supplier.');
          }
        } finally {
          pending--;
          res.off('close', disconnect);
        }
      },
    }),
  });
  stopWatching = ports.watchAuthority(recheck);
  timer = setTimeout(revoke, FALLBACK_LIFETIME_MS);
  timer.unref();
  if (!current()) {
    await close();
    throw new Error('Enterprise model permission is no longer current');
  }
  return {
    url: proxy.url, token,
    protocol: ports.metadata.protocol, modelId: ports.metadata.modelId,
    enterprise: { ...ports.metadata, current, revoke: () => { void close().catch(() => {}); } },
    close,
    onRevoked(listener) {
      if (authorityRevoked) { listener(); return () => {}; }
      if (lifetime.signal.aborted) return () => {};
      revoked.add(listener);
      return () => { revoked.delete(listener); };
    },
  };
}
