import { app, net } from 'electron';
import { request as httpRequest } from 'node:http';
import * as https from 'node:https';
import { ChatOfflineError, isUnreachableTransportError } from './chatTransportRecovery.js';

export const CHAT_REQUEST_TIMEOUT_MS = 15_000;
const REPORTED_OFFLINE_RESPONSE_TIMEOUT_MS = 5_000;
export const CHAT_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

export interface ChatTransportResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: Buffer;
}

export type ChatFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ChatHttpRequestOptions {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: ChatFetchLike;
  useNetFetch?: boolean;
}

const CHROMIUM_NET_CODE_PATTERN = /\bnet::(ERR_[A-Z0-9_]{1,56})\b/;

const keepAliveHttpsAgent = (() => {
  try {
    if (!Object.keys(https).includes('Agent') || typeof https.Agent !== 'function') return undefined;
    return new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16 });
  } catch {
    return undefined;
  }
})();

export function normalizeNetFetchError(error: unknown, timedOut: boolean): Error {
  if (timedOut) return new Error('REQUEST_TIMEOUT');
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return new Error('REQUEST_TIMEOUT');
    const existingCode = (error as { code?: unknown }).code;
    if (typeof existingCode === 'string' && existingCode.length > 0) return error;
    const match = CHROMIUM_NET_CODE_PATTERN.exec(error.message);
    if (match?.[1]) {
      return Object.assign(new Error(match[1]), { code: match[1], cause: error });
    }
    return error;
  }
  return new Error(String(error));
}

export function shouldUseElectronNetFetch(): boolean {
  if (!process.versions?.electron) return false;
  if (typeof net?.fetch !== 'function') return false;
  if (typeof app?.isReady === 'function' && !app.isReady()) return false;
  return true;
}

async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<Buffer> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
    return buffer;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  controller.signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const next = await reader.read();
      controller.signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        controller.abort();
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(next.value);
    }
  } finally {
    controller.signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function performWithNetFetch(
  fetchImpl: ChatFetchLike,
  options: ChatHttpRequestOptions,
): Promise<ChatTransportResponse> {
  const timeoutMs = options.timeoutMs ?? CHAT_REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? CHAT_RESPONSE_MAX_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('REQUEST_TIMEOUT'));
      reject(new Error('REQUEST_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    const fetchPromise = fetchImpl(options.url.href, {
      method: options.method,
      headers: options.headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });
    void fetchPromise.then(
      lateResponse => { if (timedOut) void lateResponse.body?.cancel?.().catch(() => undefined); },
      () => undefined,
    );
    const response = await Promise.race([fetchPromise, timeoutPromise]);
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error('CHAT_REDIRECT_REFUSED');
    }
    const bodyPromise = readResponseWithLimit(response, maxBytes, controller);
    void bodyPromise.catch(() => undefined);
    const body = await Promise.race([bodyPromise, timeoutPromise]);
    return {
      status: response.status,
      headers: { get: name => response.headers.get(name) },
      body,
    };
  } catch (error) {
    throw normalizeNetFetchError(error, timedOut);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function performWithNodeHttp(options: ChatHttpRequestOptions): Promise<ChatTransportResponse> {
  const timeoutMs = options.timeoutMs ?? CHAT_REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? CHAT_RESPONSE_MAX_BYTES;
  return new Promise<ChatTransportResponse>((resolve, reject) => {
    const req = (options.url.protocol === 'https:' ? https.request : httpRequest)(options.url, {
      method: options.method,
      headers: options.headers,
      timeout: timeoutMs,
      ...(options.url.protocol === 'https:' && keepAliveHttpsAgent ? { agent: keepAliveHttpsAgent } : {}),
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) res.destroy(new Error('RESPONSE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400) {
          reject(new Error('CHAT_REDIRECT_REFUSED'));
          return;
        }
        resolve({
          status,
          headers: {
            get: name => {
              const header = res.headers[name.toLowerCase()];
              return typeof header === 'string' ? header : null;
            },
          },
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('REQUEST_TIMEOUT')));
    req.on('error', reject);
    req.end(options.body);
  });
}

async function fetchWhileReportedOffline(url: string, init: RequestInit = {}): Promise<Response> {
  const attempt = new AbortController();
  const timer = setTimeout(() => attempt.abort(), REPORTED_OFFLINE_RESPONSE_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await net.fetch(url, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, attempt.signal]) : attempt.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function performWhileReportedOffline(options: ChatHttpRequestOptions): Promise<ChatTransportResponse> {
  try {
    return await performWithNetFetch(fetchWhileReportedOffline, options);
  } catch (error) {
    throw isUnreachableTransportError(error) ? new ChatOfflineError({ cause: error }) : error;
  }
}

export function performChatHttpRequest(options: ChatHttpRequestOptions): Promise<ChatTransportResponse> {
  if (options.fetchImpl) return performWithNetFetch(options.fetchImpl, options);
  const useNetFetch = options.useNetFetch ?? shouldUseElectronNetFetch();
  if (useNetFetch) {
    if (options.method === 'GET' && options.url.protocol === 'https:'
      && /^\/v1\/conversations(?:\/[^/]+\/snapshot)?$/.test(options.url.pathname)
      && net.isOnline?.() === false) return performWhileReportedOffline(options);
    return performWithNetFetch((url, init) => net.fetch(url, init), options);
  }
  return performWithNodeHttp(options);
}

export { isTransientGetTransportReset } from './chatTransportRecovery.js';
