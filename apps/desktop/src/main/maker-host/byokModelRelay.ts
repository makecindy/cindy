import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { MIMEType } from 'node:util';

import { AcpConnectionClosedError, AgentStartupStoppedError } from '@cindy/maker-core';
import { createAnthropicCompatProxy } from '@cindy/anthropic-compat-proxy';

import { apiKeyHeaderMatches, type HostModelProxyLimits, type PluginHarnessModelProxyHandle } from './pluginHarnessModelProxy.js';

const PATH = '/v1/messages';
const REVOKED_CODE = 'byok_relay_revoked';
const FALLBACK_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [250, 750];
const TRANSIENT_STATUS = new Set([502, 503, 504, 529]);
const MAX_USAGE_CHARS = 16 * 1024;
const MAX_HTTP_ERROR_BYTES = 64 * 1024;
const MAX_PARTIAL_SSE_CHARS = 4 * 1024 * 1024;
const MAX_PENDING = 8;

type Usage = Partial<Record<'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens', number>>;
const ERROR_TYPES = [
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'overloaded_error', 'api_error',
] as const;
type ErrorType = typeof ERROR_TYPES[number];

type HeaderEntries = Iterable<readonly [string, string]>;

const SHARED_FETCH_CODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br']);
const HOP_BY_HOP = [
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];
const REQUEST_ONLY_EXCLUSIONS = new Set([
  'authorization', 'x-api-key', 'cookie', 'host', 'content-length', 'forwarded', 'x-real-ip',
]);

function relayHeaders(entries: HeaderEntries, direction: 'request' | 'response'): Record<string, string> {
  const headers = [...entries];
  const excluded = new Set(HOP_BY_HOP);
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== 'connection') continue;
    for (const option of value.split(',')) excluded.add(option.trim().toLowerCase());
  }
  return Object.fromEntries(headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return !excluded.has(lower) && (direction === 'request'
      ? !REQUEST_ONLY_EXCLUSIONS.has(lower) && !lower.startsWith('x-forwarded-')
      : lower !== 'set-cookie');
  }));
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&');
}

function hexPattern(hex: string): string {
  return hex.replace(/[a-f]/gi, letter => '[' + letter.toLowerCase() + letter.toUpperCase() + ']');
}

function percentDecoded(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, bytes =>
    Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'));
}

function jsonUnescaped(value: string): string {
  return value.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g, escape => JSON.parse('"' + escape + '"') as string);
}

function upstreamCredentialRedactor(key: string) {
  const alternatives = new Set<string>();
  for (const secret of key ? ['Bearer ' + key, key] : []) {
    alternatives.add(escapePattern(secret));
    alternatives.add(Array.from(secret, char => {
      const native = escapePattern(JSON.stringify(char).slice(1, -1));
      const unicode = char.split('').map(unit =>
        '\\\\u' + hexPattern(unit.charCodeAt(0).toString(16).padStart(4, '0')),
      ).join('');
      return '(?:' + native + (char === '/' ? '|\\\\/' : '') + '|' + unicode + ')';
    }).join(''));
    const form = new URLSearchParams({ key: secret }).toString().slice('key='.length);
    for (const encoded of [encodeURIComponent(secret), form]) {
      alternatives.add(encoded.split(/(%[0-9A-F]{2})/).map(part =>
        /^%[0-9A-F]{2}$/.test(part) ? hexPattern(part) : escapePattern(part),
      ).join(''));
    }
  }
  const pattern = alternatives.size ? new RegExp([...alternatives].join('|'), 'g') : null;
  return (value: string): string | undefined => {
    if (!pattern) return value;
    const redacted = value.replace(pattern, '[REDACTED]');
    if (redacted.includes(key)) return undefined;
    const json = jsonUnescaped(redacted);
    if (json.includes(key)) return undefined;
    for (const source of [redacted, json]) {
      for (const input of [source, source.replaceAll('+', ' ')]) {
        const percent = percentDecoded(input);
        if (percent.includes(key) || jsonUnescaped(percent).includes(key)) return undefined;
      }
    }
    return redacted;
  };
}

const SINGLE_MEDIA_TYPE = /^[!#$%&'*+.^_\x60|~0-9a-z-]+\/[!#$%&'*+.^_\x60|~0-9a-z-]+(?:[ \t]*;(?:[ \t]*[!#$%&'*+.^_\x60|~0-9a-z-]+=(?:[!#$%&'*+.^_\x60|~0-9a-z-]+|"(?:[^"\\\r\n]|\\[^\r\n])*"))?)*[ \t]*$/i;
const MEDIA_TYPE_PARAMETER = /;[ \t]*([!#$%&'*+.^_\x60|~0-9a-z-]+)=(?:[!#$%&'*+.^_\x60|~0-9a-z-]+|"(?:[^"\\\r\n]|\\[^\r\n])*")/gi;

function parseRelayMediaType(contentType: string | null): { sse: boolean; inspectableCharset: boolean } | null {
  if (contentType === null) return { sse: false, inspectableCharset: true };
  if (!SINGLE_MEDIA_TYPE.test(contentType)) return null;
  try {
    const type = new MIMEType(contentType);
    const charsets = [...contentType.matchAll(MEDIA_TYPE_PARAMETER)]
      .filter(([, name]) => name.toLowerCase() === 'charset').length;
    const charset = type.params.get('charset')?.toLowerCase();
    return {
      sse: type.essence === 'text/event-stream',
      inspectableCharset: charsets === 0
        || (charsets === 1 && (charset === 'utf-8' || charset === 'us-ascii')),
    };
  } catch {
    return null;
  }
}

function inspectableBodyCoding(codings: string[]): 'identity' | 'decoded' | 'unsupported' {
  if (codings.length === 0) return 'identity';
  const [coding] = codings;
  if (codings.length !== 1) return 'unsupported';
  if (coding === 'identity') return 'identity';
  return SHARED_FETCH_CODINGS.has(coding) ? 'decoded' : 'unsupported';
}

function inspectedErrorBody(body: Buffer, redact: (value: string) => string | undefined): Buffer | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    if (text.includes('\0')) return undefined;
    const checked = redact(text);
    if (checked !== undefined) return Buffer.from(checked, 'utf8');
  } catch { }
  return undefined;
}

async function readBoundedErrorBody(body: Response['body']): Promise<Buffer | undefined> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > MAX_HTTP_ERROR_BYTES) return undefined;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function errorBody(type: ErrorType, message: string, code?: string) {
  return { type: 'error', error: { type, message, ...(code ? { code } : {}) } };
}

function fail(res: ServerResponse, status: number, type: ErrorType, message: string, retryAfter?: string | null, code?: string,
  headers?: Record<string, string>) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'cache-control': 'no-store', ...headers, 'content-type': 'application/json',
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
  return failure?.code === 'UND_ERR_CONNECT_TIMEOUT'
    || (failure?.code === 'ECONNREFUSED' && failure.syscall === 'connect');
}

function validRetryAfter(value: string | null): string | null {
  if (!value || /^\d+$/.test(value)) return value;
  const date = new Date(value);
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
          try { usage = JSON.parse(capture); } catch { }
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
  metadata: HostModelProxyLimits & { modelId: string; protocol: 'anthropic-messages' };
  current(): boolean;
  bindingRemoved?(): boolean;
  readEffort?(): import('@cindy/maker-core').Effort | null;
  resolveUpstream(): { url: string; key: string } | null;
  outboundFetch(url: string, init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  beginUsage(): (usage: Usage, at: number) => void;
  watchAuthority(recheck: () => void): () => void;
}

export function byokModelRelayRevokedStartupError(bindingRemoved?: boolean): AgentStartupStoppedError {
  return new AgentStartupStoppedError(new AcpConnectionClosedError({
    reason: 'closed-by-client', hostStopReason: 'byok-model-relay-revoked',
    ...(bindingRemoved ? { byokBindingRemoved: true } as const : {}),
  }));
}

export async function openByokModelRelay(ports: ByokModelRelayPorts): Promise<PluginHarnessModelProxyHandle> {
  const token = randomBytes(32).toString('base64url');
  const lifetime = new AbortController();
  const expiresAt = Date.now() + FALLBACK_LIFETIME_MS;
  const revoked = new Set<() => void>();
  let authorityRevoked = false;
  let bindingWasRemoved = false;
  const bindingRemoved = () => {
    if (authorityRevoked) return bindingWasRemoved;
    try { return ports.bindingRemoved?.() === true; } catch { return false; }
  };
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
  const revoke = (removed = false) => {
    if (lifetime.signal.aborted) return;
    bindingWasRemoved = removed;
    authorityRevoked = true;
    void close().catch(() => {});
    for (const notify of revoked) notify();
    revoked.clear();
  };
  const recheck = () => { if (!current()) revoke(bindingRemoved()); };
  const authorizeForward = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!current()) throw new Error('Enterprise BYOK model permission is no longer current');
  };

  proxy = await createAnthropicCompatProxy({
    upstream: null,
    host: '127.0.0.1',
    transformRequest: [],
    anthropicRequestErrors: true,
    authorizeInbound: ({ method, url, authority, connection, headers, authorizationCount = 0, apiKeyCount = 0 }) => {
      const matches = authorizationCount > 0 && apiKeyCount > 0
        ? apiKeyHeaderMatches({ authorization: headers.authorization }, token)
          && apiKeyHeaderMatches({ 'x-api-key': headers['x-api-key'] }, token)
        : apiKeyHeaderMatches(headers, token);
      if (authorizationCount > 1 || apiKeyCount > 1 || !matches) {
        return { status: 401, code: 'byok_relay_auth_required', message: 'Enterprise BYOK model relay authentication failed.' };
      }
      if (!current()) {
        queueMicrotask(recheck);
        return { status: 403, code: REVOKED_CODE, message: 'Enterprise BYOK model permission has changed. Restart the task engine.' };
      }
      if (method !== 'POST' || url.split('?', 1)[0] !== PATH || url.includes('#') || headers.origin !== undefined || headers.upgrade !== undefined
        || !proxy || authority !== new URL(proxy.url).host) {
        return { status: 403, code: 'byok_relay_invalid_target', message: 'The enterprise BYOK model relay accepts only local Anthropic Messages requests.' };
      }
      delete headers.authorization;
      delete headers['x-api-key'];
      if (connection !== undefined) headers.connection = connection;
      return null;
    },
    routeOpaqueRequestBody: () => true,
    routingTransform: (body, ctx) => ({
      localHandler: async ({ res }) => {
        const request = object(body);
        if (!request || ctx.headers['content-encoding']
          || !ctx.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          fail(res, 400, 'invalid_request_error', 'Expected a JSON Anthropic Messages request.');
          return;
        }
        if (pending >= MAX_PENDING) {
          fail(res, 529, 'overloaded_error', 'The enterprise BYOK model relay is busy.');
          return;
        }
        const effort = ports.readEffort?.();
        const outputConfig = object(request.output_config);
        if (effort && (request.output_config === undefined || (outputConfig && !Object.hasOwn(outputConfig, 'effort')))) {
          request.output_config = { ...outputConfig, effort };
        }
        const payload = JSON.stringify({ ...request, model: ports.metadata.modelId });
        const queryStart = ctx.url.indexOf('?');
        const rawQuery = queryStart === -1 ? '' : ctx.url.slice(queryStart);
        const requestHeaders = relayHeaders(Object.entries(ctx.headers), 'request');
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
              revoke(bindingRemoved());
              return;
            }
            let response: Response;
            try {
              response = await ports.outboundFetch(upstream.url + rawQuery, {
                method: 'POST', signal, redirect: 'manual',
                headers: { ...requestHeaders, 'accept-encoding': 'identity',
                  'x-api-key': upstream.key, authorization: `Bearer ${upstream.key}` },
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
            const redact = upstreamCredentialRedactor(upstream.key);
            const responseHeaders = relayHeaders(response.headers, 'response');
            for (const [name, value] of Object.entries(responseHeaders)) {
              const checked = redact(value);
              if (redact(name) !== name || checked === undefined) delete responseHeaders[name];
              else responseHeaders[name] = checked;
            }
            const codings = response.headers.get('content-encoding')?.toLowerCase().split(',')
              .map(coding => coding.trim()) ?? [];
            const coding = inspectableBodyCoding(codings);
            const media = parseRelayMediaType(response.headers.get('content-type'));
            if (!response.ok) {
              const { status } = response;
              const readable = coding !== 'unsupported' && media?.inspectableCharset === true;
              const body = readable ? await readBoundedErrorBody(response.body).catch(() => undefined) : undefined;
              if (!readable) await response.body?.cancel();
              authorizeForward(signal);
              const outgoing = body && inspectedErrorBody(body, redact);
              if (outgoing !== undefined) {
                if (coding === 'decoded') delete responseHeaders['content-encoding'];
                if (!response.body) delete responseHeaders['content-length'];
                else if (responseHeaders['content-length'] !== undefined) {
                  responseHeaders['content-length'] = String(outgoing.byteLength);
                }
                res.writeHead(status, responseHeaders);
                res.end(outgoing);
                return;
              }
              delete responseHeaders['content-length'];
              delete responseHeaders['content-encoding'];
              const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error'
                : status === 429 ? 'rate_limit_error' : status === 529 || status === 503 ? 'overloaded_error'
                : status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error';
              if (type === 'rate_limit_error') {
                res.writeHead(status, { ...responseHeaders, 'content-type': 'application/json' });
                res.end(JSON.stringify(errorBody(type, 'The enterprise BYOK model supplier is rate limiting requests.')));
              } else {
                fail(res, status, type, 'The enterprise BYOK model supplier rejected the request.',
                  undefined, undefined, responseHeaders);
              }
              return;
            }
            if (!media || (media.sse && (coding === 'unsupported' || !media.inspectableCharset))) {
              await response.body?.cancel();
              authorizeForward(signal);
              fail(res, 502, 'api_error', 'The enterprise BYOK model stream was interrupted.');
              return;
            }
            if (!response.body) {
              fail(res, 502, 'api_error', 'The enterprise BYOK model supplier returned no response.');
              return;
            }
            const { sse } = media;
            const decoded = sse ? coding === 'decoded' : codings.length > 0
              && codings.every(value => SHARED_FETCH_CODINGS.has(value) || value === 'zstd');
            if (decoded) delete responseHeaders['content-encoding'];
            if (sse || decoded) delete responseHeaders['content-length'];
            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf8', { ignoreBOM: !sse, fatal: sse });
            const usage: Usage = {};
            let observation = '';
            const jsonUsage = sse ? undefined : observeJsonUsage();
            let committed = false;
            let terminalEvent = false;
            const write = async (chunk: Uint8Array | string) => {
              if (!committed) {
                res.writeHead(response.status, responseHeaders);
                committed = true;
              }
              if (!res.write(chunk)) await once(res, 'drain', { signal });
            };
            const writeSse = async (text: string, final = false) => {
              const from = Math.max(0, observation.length - 4);
              observation += text;
              const boundaries = /\r\n(?:\r\n|\r(?!\n)|\n)|(?<!\r)\n(?:\r\n|\r(?!\n)|\n)|\r(?!\n)(?:\r\n|\r(?!\n))/g;
              boundaries.lastIndex = from;
              let frameStart = 0;
              let pendingStart = 0;
              for (let end = boundaries.exec(observation); end; end = boundaries.exec(observation)) {
                const frameEnd = boundaries.lastIndex;
                if (!final && frameEnd === observation.length && observation.endsWith('\r')) break;
                if (frameEnd - frameStart > MAX_PARTIAL_SSE_CHARS) throw new Error('An upstream event exceeded the streaming limit');
                const frame = observation.slice(frameStart, end.index);
                const data = frame.split(/\r\n|[\r\n]/).filter(line => line.startsWith('data:'))
                  .map(line => line.slice(5)).join('\n');
                let parsed: Record<string, unknown> | undefined;
                if (data) {
                  try { parsed = object(JSON.parse(data)); }
                  catch { }
                }
                if (parsed?.type === 'error' || /^event: ?error$/m.test(frame)) {
                  terminalEvent = true;
                  if (pendingStart < frameStart) await write(observation.slice(pendingStart, frameStart));
                  const checked = redact(observation.slice(frameStart, frameEnd));
                  await write(checked ?? sseErrorFrame('api_error', 'The enterprise BYOK model supplier reported an error.'));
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
                try { recordUsage(usage, Date.now()); } catch { }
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
    const removed = bindingRemoved();
    await close();
    throw byokModelRelayRevokedStartupError(removed);
  }
  return {
    url: proxy.url + '/v1', token,
    ...ports.metadata,
    byokRelay: { current: authorityCurrent, bindingRemoved, revoke: () => { void close().catch(() => {}); } },
    close,
    onRevoked(listener) {
      if (authorityRevoked) { listener(); return () => {}; }
      if (lifetime.signal.aborted) return () => {};
      revoked.add(listener);
      return () => { revoked.delete(listener); };
    },
  };
}
