import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { AcpConnectionClosedError, AgentStartupStoppedError } from '@cindy/maker-core';
import { createAnthropicCompatProxy } from '@cindy/anthropic-compat-proxy';
import type { GhostByokModelRelayMetadata } from '@cindy/plugin-protocol';

import type { PluginHarnessModelProxyHandle } from './pluginHarnessModelProxy.js';

const PATH = '/v1/messages';
const REVOKED_CODE = 'byok_relay_revoked';
const FALLBACK_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [250, 750];
const TRANSIENT_STATUS = new Set([502, 503, 504, 529]);
const MAX_USAGE_CHARS = 16 * 1024;
const MAX_PARTIAL_SSE_CHARS = 4 * 1024 * 1024;
const MAX_PENDING = 8;

type Usage = Partial<Record<'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens', number>>;
const ERROR_TYPES = [
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'overloaded_error', 'api_error',
] as const;
type ErrorType = typeof ERROR_TYPES[number];

function errorBody(type: ErrorType, message: string, code?: string) {
  return { type: 'error', error: { type, message, ...(code ? { code } : {}) } };
}

function fail(res: ServerResponse, status: number, type: ErrorType, message: string, retryAfter?: string | null, code?: string) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json', 'cache-control': 'no-store',
    ...(retryAfter ? { 'retry-after': retryAfter } : {}),
  });
  res.end(JSON.stringify(errorBody(type, message, code)));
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

function failedBeforeConnect(error: unknown): boolean {
  const value = object(error);
  const cause = object(value?.cause);
  const failure = cause ?? value;
  // A generic reset/timeout may happen after the POST reached the gateway.
  return failure?.code === 'UND_ERR_CONNECT_TIMEOUT'
    || (failure?.code === 'ECONNREFUSED' && failure.syscall === 'connect');
}

function validRetryAfter(value: string | null): string | null {
  if (!value || /^\d+$/.test(value)) return value;
  const date = new Date(value);
  // Accept the HTTP-date formats only; Date.parse also accepts many forms
  // that are not legal headers or can contain untrusted text.
  if (!Number.isFinite(date.getTime())) return null;
  if (date.toUTCString() === value) return value;
  const [weekday, day, month, year, time] = date.toUTCString().split(' ');
  const rfc850 = date.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
    + `, ${day}-${month}-${year.slice(-2)} ${time} GMT`;
  const asctime = `${weekday.slice(0, -1)} ${month} ${String(Number(day)).padStart(2)} ${time} ${year}`;
  return value === rfc850 || value === asctime ? value : null;
}

function sseErrorFrame(type: ErrorType, message: string): string {
  return `event: error\ndata: ${JSON.stringify(errorBody(type, message))}\n\n`;
}

/** Observe only the top-level usage object, wherever it occurs in the JSON,
 * without retaining text/content or mistaking a nested usage for the receipt. */
function observeJsonUsage() {
  const decoder = new TextDecoder();
  let depth = 0;
  let inString = false;
  let escaped = false;
  let phase: 'key' | 'colon' | 'value' | 'skip' = 'skip';
  let key: string | null = null;
  let usageKey = false;
  let capture: string | null = null;
  let usage: unknown;
  let started = false;
  let invalid = false;
  const feed = (text: string) => {
    for (const char of text) {
      if (invalid) return;
      if (capture !== null) capture = capture.length < MAX_USAGE_CHARS ? capture + char : null;
      if (key !== null) key = key.length < 32 ? key + char : null;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') {
          inString = false;
          if (depth === 1 && phase === 'key') {
            try { usageKey = key !== null && JSON.parse(key) === 'usage'; }
            catch { invalid = true; }
            key = null;
            phase = 'colon';
          }
        }
        continue;
      }
      if (/^[ \t\r\n]$/.test(char)) continue;
      if (depth === 0) {
        if (started || char !== '{') { invalid = true; return; }
        started = true;
        depth = 1;
        phase = 'key';
        continue;
      }
      if (depth === 1 && char === ':') { phase = 'value'; continue; }
      if (depth === 1 && char === ',') { phase = 'key'; continue; }
      if (depth === 1 && phase === 'value') {
        if (usageKey) {
          usage = undefined;
          if (char === '{') capture = '{';
        }
        phase = 'skip';
      }
      if (char === '"') {
        inString = true;
        if (depth === 1 && phase === 'key') key = '"';
      } else if (char === '{' || char === '[') {
        depth++;
      } else if (char === '}' || char === ']') {
        if (--depth === 1 && capture !== null) {
          try { usage = JSON.parse(capture); } catch { /* Ignore malformed usage. */ }
          capture = null;
        }
        if (depth === 0 && char !== '}') invalid = true;
      }
    }
  };
  return {
    write(chunk: Uint8Array) { feed(decoder.decode(chunk, { stream: true })); },
    finish(): unknown {
      feed(decoder.decode());
      return started && !invalid && depth === 0 && !inString ? usage : undefined;
    },
  };
}

interface ByokModelRelayPorts {
  metadata: GhostByokModelRelayMetadata;
  /** Synchronous Main-owned stamps, checked at admission and again wherever dispatch can await. */
  current(): boolean;
  /** Never put a real provider key on inbound request state or the wrapper-facing handle. */
  resolveUpstream(): { url: string; key: string } | null;
  outboundFetch(url: string, init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  /** Capture the accounting scope once, before dispatch, never at response time. */
  beginUsage(): (usage: Usage, at: number) => void;
  watchAuthority(recheck: () => void): () => void;
}

export function byokModelRelayRevokedStartupError(): AgentStartupStoppedError {
  return new AgentStartupStoppedError(new AcpConnectionClosedError({
    reason: 'closed-by-client', hostStopReason: 'byok-model-relay-revoked',
  }));
}

export async function openByokModelRelay(ports: ByokModelRelayPorts): Promise<PluginHarnessModelProxyHandle> {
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
  const authorityCurrent = (): boolean => {
    if (authorityRevoked || Date.now() >= expiresAt) return false;
    try { return ports.current(); } catch { return false; }
  };
  const current = () => !lifetime.signal.aborted && authorityCurrent();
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
    if (!current()) throw new Error('Enterprise BYOK model permission is no longer current');
  };

  proxy = await createAnthropicCompatProxy({
    upstream: null,
    host: '127.0.0.1',
    transformRequest: [],
    anthropicRequestErrors: true,
    authorizeInbound: ({ method, url, authority, authorizationCount, headers }) => {
      const supplied = Buffer.from(headers.authorization ?? '');
      if (authorizationCount !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return { status: 401, code: 'byok_relay_auth_required', message: 'Enterprise BYOK model relay authentication failed.' };
      }
      if (!current()) {
        queueMicrotask(recheck);
        return { status: 403, code: REVOKED_CODE, message: 'Enterprise BYOK model permission has changed. Restart the task engine.' };
      }
      if (method !== 'POST' || url !== PATH || headers.origin !== undefined || headers.upgrade !== undefined
        || headers['x-api-key'] !== undefined || !proxy || authority !== new URL(proxy.url).host) {
        return { status: 403, code: 'byok_relay_invalid_target', message: 'The enterprise BYOK model relay accepts only local Anthropic Messages requests.' };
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
          fail(res, 529, 'overloaded_error', 'The enterprise BYOK model relay is busy.');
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
          const recordUsage = ports.beginUsage();
          for (let attempt = 0; ; attempt++) {
            authorizeForward(signal);
            const upstream = ports.resolveUpstream();
            if (!upstream) {
              fail(res, 403, 'permission_error', 'The enterprise BYOK model is no longer available. Restart the task engine.', undefined, REVOKED_CODE);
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
              if (!signal.aborted && current() && failedBeforeConnect(error) && attempt < RETRY_DELAYS_MS.length) {
                await delay(RETRY_DELAYS_MS[attempt], undefined, { signal });
                continue;
              }
              throw error;
            }
            const retryAfter = validRetryAfter(response.headers.get('retry-after'));
            if (TRANSIENT_STATUS.has(response.status) && !retryAfter && attempt < RETRY_DELAYS_MS.length) {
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
              const safeStatus = status >= 400 ? status : 502;
              if (type === 'rate_limit_error') {
                res.writeHead(safeStatus, { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) });
                res.end(JSON.stringify({ type: 'error', error: { type, message: 'The enterprise BYOK model supplier is rate limiting requests.' } }));
              } else {
                fail(res, safeStatus, type, 'The enterprise BYOK model supplier rejected the request.', retryAfter);
              }
              return;
            }
            if (!response.body) {
              fail(res, 502, 'api_error', 'The enterprise BYOK model supplier returned no response.');
              return;
            }
            const contentType = response.headers.get('content-type') ?? 'application/json';
            const sse = /^text\/event-stream\b/i.test(contentType);
            const reader = response.body.getReader();
            // SSE ignores one BOM at the start only, even when it arrives in chunks.
            const decoder = new TextDecoder('utf8', { ignoreBOM: !sse });
            const usage: Usage = {};
            let observation = '';
            const jsonUsage = sse ? undefined : observeJsonUsage();
            let committed = false;
            let terminalEvent = false;
            const write = async (chunk: Uint8Array | string) => {
              if (!committed) {
                res.writeHead(response.status, { 'content-type': contentType, 'cache-control': 'no-store' });
                committed = true;
              }
              if (!res.write(chunk)) await once(res, 'drain', { signal });
            };
            const writeSse = async (text: string, final = false) => {
              const from = Math.max(0, observation.length - 4);
              observation += text;
              // Accept LF, CRLF and CR line endings without splitting a CRLF.
              const boundaries = /\r\n(?:\r\n|\r(?!\n)|\n)|(?<!\r)\n(?:\r\n|\r(?!\n)|\n)|\r(?!\n)(?:\r\n|\r(?!\n))/g;
              boundaries.lastIndex = from;
              let frameStart = 0;
              let pendingStart = 0;
              for (let end = boundaries.exec(observation); end; end = boundaries.exec(observation)) {
                const frameEnd = boundaries.lastIndex;
                // A final CR may be the first half of a CRLF in the next chunk.
                if (!final && frameEnd === observation.length && observation.endsWith('\r')) break;
                if (frameEnd - frameStart > MAX_PARTIAL_SSE_CHARS) throw new Error('An upstream event exceeded the streaming limit');
                const frame = observation.slice(frameStart, end.index);
                const data = frame.split(/\r\n|[\r\n]/).filter(line => line.startsWith('data:'))
                  .map(line => line.slice(5)).join('\n');
                let parsed: Record<string, unknown> | undefined;
                if (data) {
                  try { parsed = object(JSON.parse(data)); }
                  catch { /* An upstream event need not contain JSON usage. */ }
                }
                if (parsed?.type === 'error' || /^event: ?error$/m.test(frame)) {
                  terminalEvent = true;
                  const type = object(parsed?.error)?.type;
                  if (pendingStart < frameStart) await write(observation.slice(pendingStart, frameStart));
                  await write(sseErrorFrame(ERROR_TYPES.find(known => known === type) ?? 'api_error',
                    'The enterprise BYOK model supplier reported an error.'));
                  pendingStart = frameEnd;
                } else {
                  if (parsed?.type === 'message_stop' || /^event: ?message_stop$/m.test(frame)) terminalEvent = true;
                  readUsage(parsed, usage);
                }
                frameStart = frameEnd;
              }
              if (pendingStart < frameStart) await write(observation.slice(pendingStart, frameStart));
              observation = observation.slice(frameStart);
              if (observation.length > MAX_PARTIAL_SSE_CHARS) throw new Error('An upstream event exceeded the streaming limit');
            };
            try {
              for (;;) {
                const next = await reader.read();
                if (next.done) break;
                signal.throwIfAborted();
                if (!next.value.byteLength) continue;
                if (sse) {
                  // Only the unfinished frame stays buffered. This allows a valid
                  // Anthropic error frame on a truncated stream without appending it
                  // to half a JSON event or changing the bytes of completed frames.
                  await writeSse(decoder.decode(next.value, { stream: true }));
                } else {
                  jsonUsage?.write(next.value);
                  await write(next.value);
                }
              }
              if (sse) {
                await writeSse(decoder.decode(), true);
                if (!terminalEvent) throw new Error('The upstream closed without an Anthropic terminal event');
              }
              if (jsonUsage) readUsage({ usage: jsonUsage.finish() }, usage);
              if (!committed) fail(res, 502, 'api_error', 'The enterprise BYOK model supplier returned no response.');
              else res.end();
            } catch (error) {
              if (!signal.aborted && committed && sse && !res.destroyed) {
                res.end(sseErrorFrame('api_error', 'The enterprise BYOK model stream was interrupted.'));
              } else if (committed) res.destroy();
              else throw error;
            } finally {
              await reader.cancel().catch(() => {});
              if (Object.keys(usage).length) {
                try { recordUsage(usage, Date.now()); } catch { /* Do not interrupt Anthropic delivery for local accounting. */ }
              }
            }
            return;
          }
        } catch {
          if (!caller.signal.aborted && !res.headersSent && !res.destroyed) {
            if (!current()) fail(res, 403, 'permission_error', 'Enterprise BYOK model permission has changed. Restart the task engine.', undefined, REVOKED_CODE);
            else fail(res, 502, 'api_error', 'Could not reach the enterprise BYOK model supplier.');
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
    throw byokModelRelayRevokedStartupError();
  }
  return {
    url: proxy.url, token,
    protocol: ports.metadata.protocol, modelId: ports.metadata.modelId,
    // Process cleanup closes the listener; it does not revoke the underlying approval.
    byokRelay: { ...ports.metadata, current: authorityCurrent, revoke: () => { void close().catch(() => {}); } },
    close,
    onRevoked(listener) {
      if (authorityRevoked) { listener(); return () => {}; }
      if (lifetime.signal.aborted) return () => {};
      revoked.add(listener);
      return () => { revoked.delete(listener); };
    },
  };
}
