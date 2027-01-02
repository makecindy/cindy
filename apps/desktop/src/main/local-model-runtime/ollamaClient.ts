import http from 'node:http';

import { classifyOllamaPullError, OLLAMA_LOOPBACK_ORIGIN } from '../../shared/localModelRuntime.js';
import { createLogger } from '../logger.js';

export const OLLAMA_PROBE_TIMEOUT_MS = 1_500;

export interface OllamaVersionInfo {
  version: string;
}

export interface OllamaTag {
  name: string;
  size?: number;
  digest?: string;
}

type OllamaEffort = 'low' | 'medium' | 'high';

export type OllamaThinking =
  | { kind: 'levels'; efforts: OllamaEffort[]; defaultEffort?: OllamaEffort }
  | { kind: 'toggle' | 'unsupported' };

function parseThinking(raw: unknown): OllamaThinking | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { values, default: preferred } = raw as { values?: unknown; default?: unknown };
  if (!Array.isArray(values) || !values.length || new Set(values).size !== values.length) return;
  if (values.length === 1 && values[0] === false) return { kind: 'unsupported' };
  if (values.length === 2 && values.includes(true) && values.includes(false)) return { kind: 'toggle' };
  const isEffort = (value: unknown): value is OllamaEffort =>
    value === 'low' || value === 'medium' || value === 'high';
  if (!values.every(isEffort)) return;
  return {
    kind: 'levels', efforts: values,
    ...(isEffort(preferred) && values.includes(preferred) ? { defaultEffort: preferred } : {}),
  };
}

export interface OllamaShowInfo {
  thinking?: OllamaThinking;
  contextLength?: number;
  capabilities?: string[];
  requires?: string;
}

export interface OllamaPullEvent {
  status: string;
  digest?: string;
  completed?: number;
  total?: number;
  error?: string;
}

export type OllamaFetch = (
  url: string,
  init: RequestInit & { redirect: 'manual'; signal: AbortSignal },
) => Promise<Response>;

export class OllamaHttpError extends Error {
  readonly kind: 'refused' | 'conflict' | 'http' | 'timeout' | 'invalid';

  constructor(kind: OllamaHttpError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

function loopbackUrl(path: string): string {
  return `${OLLAMA_LOOPBACK_ORIGIN}${path}`;
}

async function withTimeout(
  fetchImpl: OllamaFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new OllamaHttpError('timeout', `ollama request timed out: ${url}`);
    }
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
      throw new OllamaHttpError('refused', 'ollama is not reachable');
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/fetch failed|ECONNREFUSED|ECONNRESET/i.test(message)) {
      throw new OllamaHttpError('refused', 'ollama is not reachable');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function assertOllamaResponse(response: Response): void {
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new OllamaHttpError('conflict', 'port 11434 redirected away from Ollama');
  }
}

export async function fetchOllamaVersion(
  fetchImpl: OllamaFetch,
  timeoutMs = OLLAMA_PROBE_TIMEOUT_MS,
): Promise<OllamaVersionInfo> {
  const response = await withTimeout(
    fetchImpl,
    loopbackUrl('/api/version'),
    { method: 'GET' },
    timeoutMs,
  );
  assertOllamaResponse(response);
  if (!response.ok) {
    throw new OllamaHttpError('conflict', `port 11434 is not Ollama (HTTP ${response.status})`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OllamaHttpError('conflict', 'port 11434 did not return Ollama JSON');
  }
  const version =
    body && typeof body === 'object' && typeof (body as { version?: unknown }).version === 'string'
      ? (body as { version: string }).version.trim()
      : '';
  if (!version) {
    throw new OllamaHttpError('conflict', 'port 11434 response is not an Ollama version');
  }
  return { version };
}

export async function fetchOllamaTags(fetchImpl: OllamaFetch): Promise<OllamaTag[]> {
  const response = await withTimeout(fetchImpl, loopbackUrl('/api/tags'), { method: 'GET' }, 8_000);
  assertOllamaResponse(response);
  if (!response.ok) {
    throw new OllamaHttpError('http', `ollama /api/tags failed (${response.status})`);
  }
  const body = (await response.json()) as {
    models?: Array<{ name?: string; size?: number; digest?: string }>;
  };
  return (body.models ?? [])
    .filter(
      (model): model is { name: string; size?: number; digest?: string } =>
        typeof model.name === 'string',
    )
    .map((model) => ({
      name: model.name,
      size: model.size,
      digest: model.digest,
    }));
}

export async function deleteOllamaModel(fetchImpl: OllamaFetch, name: string): Promise<void> {
  const response = await withTimeout(
    fetchImpl,
    loopbackUrl('/api/delete'),
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: name, name }),
    },
    8_000,
  );
  assertOllamaResponse(response);
  if (response.status === 404) return;
  if (!response.ok) {
    throw new OllamaHttpError('http', `ollama /api/delete failed (${response.status})`);
  }
}

export async function fetchOllamaShow(
  fetchImpl: OllamaFetch,
  name: string,
): Promise<OllamaShowInfo> {
  const response = await withTimeout(
    fetchImpl,
    loopbackUrl('/api/show'),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    },
    8_000,
  );
  assertOllamaResponse(response);
  if (!response.ok) {
    throw new OllamaHttpError('http', `ollama /api/show failed (${response.status})`);
  }
  const body = (await response.json()) as {
    serving_context_length?: unknown;
    model_info?: Record<string, unknown>;
    details?: { context_length?: number };
    thinking?: unknown;
    capabilities?: unknown;
    requires?: unknown;
  };
  const thinking = parseThinking(body.thinking);
  const capabilities = Array.isArray(body.capabilities)
    ? body.capabilities.filter((value): value is string => typeof value === 'string')
    : undefined;
  const requires = typeof body.requires === 'string' ? body.requires : undefined;
  const serving = body.serving_context_length;
  const fromDetails = body.details?.context_length;
  let contextLength: number | undefined;
  if (typeof serving === 'number' && Number.isSafeInteger(serving) && serving > 0) {
    contextLength = serving;
  } else if (typeof fromDetails === 'number' && fromDetails > 0) {
    contextLength = fromDetails;
  } else {
    for (const [key, value] of Object.entries(body.model_info ?? {})) {
      if (key.endsWith('.context_length') && typeof value === 'number' && value > 0) {
        contextLength = value;
        break;
      }
    }
  }
  return {
    ...(contextLength ? { contextLength } : {}),
    ...(thinking ? { thinking } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(requires ? { requires } : {}),
  };
}

export function parseOllamaPullLine(line: string): OllamaPullEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as OllamaPullEvent;
  } catch {
    return null;
  }
}

function remotePullFailureDetail(detail: string): string {
  return classifyOllamaPullError(detail) === 'refused' ? 'ollama /api/pull failed' : detail;
}

function readPullFailure(response: http.IncomingMessage, finish: (error: Error) => void) {
  const fallback = `ollama /api/pull failed (${response.statusCode ?? 0})`;
  let body = '';
  let bytes = 0;
  const stop = () => {
    clearTimeout(deadline);
    finish(new OllamaHttpError('http', fallback));
    response.destroy();
  };
  const deadline = setTimeout(stop, 5_000);
  response.setEncoding('utf8');
  response.on('error', stop);
  response.on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 4096) return stop();
    body += chunk;
  });
  response.on('end', () => {
    clearTimeout(deadline);
    const detail = parseOllamaPullLine(body)?.error;
    const classified = typeof detail === 'string' ? classifyOllamaPullError(detail) : 'generic';
    const kind = classified === 'refused' ? 'generic' : classified;
    const message = kind === 'generic' ? fallback : `${fallback}: ${kind}`;
    finish(new OllamaHttpError('http', message));
  });
}

const MAX_PULL_EVENT_BYTES = 64 * 1024;
const log = createLogger('local-model-runtime');
const OLLAMA_PULL_STREAM_DIAGNOSTIC_CODES = new Set([
  'ECONNABORTED',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function getOllamaPullStreamDiagnosticCode(error: unknown): string {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' && OLLAMA_PULL_STREAM_DIAGNOSTIC_CODES.has(code)
    ? code
    : 'unknown';
}

export function streamOllamaPull(
  name: string,
  onEvent: (event: OllamaPullEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    if (signal?.aborted) {
      reject(new OllamaHttpError('invalid', 'aborted'));
      return;
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 11434,
        path: '/api/pull',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (response) => {
        if (settled) return response.destroy();
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          readPullFailure(response, finish);
          return;
        }
        response.setEncoding('utf8');
        let buffer = '';
        let bytes = 0;
        let sawSuccess = false;
        const consume = (parsed: OllamaPullEvent) => {
          const event = parsed.error
            ? { ...parsed, error: remotePullFailureDetail(parsed.error) }
            : parsed;
          onEvent(event);
          if (settled) return false;
          if (event.error) {
            req.destroy();
            finish(new OllamaHttpError('invalid', event.error));
            return false;
          }
          if ((event.status ?? '').toLowerCase() === 'success') sawSuccess = true;
          return true;
        };
        response.on('data', (chunk: string) => {
          let start = 0;
          while (!settled && start < chunk.length) {
            const newline = chunk.indexOf('\n', start);
            const fragment = chunk.slice(start, newline < 0 ? chunk.length : newline);
            bytes += Buffer.byteLength(fragment);
            if (bytes > MAX_PULL_EVENT_BYTES) {
              finish(new OllamaHttpError('invalid', 'ollama pull event too large'));
              response.destroy();
              req.destroy();
              return;
            }
            buffer += fragment;
            if (newline < 0) return;
            const parsed = parseOllamaPullLine(buffer);
            buffer = '';
            bytes = 0;
            if (parsed && !consume(parsed)) return;
            start = newline + 1;
          }
        });
        response.on('end', () => {
          if (settled) return;
          const parsed = parseOllamaPullLine(buffer);
          if (parsed && !consume(parsed)) return;
          if (signal?.aborted) {
            finish(new OllamaHttpError('invalid', 'aborted'));
            return;
          }
          if (!sawSuccess) {
            finish(new OllamaHttpError('invalid', 'ollama pull ended without success'));
            return;
          }
          finish();
        });
        const interrupted = (event: 'aborted' | 'error' | 'close', error?: unknown) => {
          if (settled) return;
          log.warn('ollama pull progress stream interrupted', {
            operation: 'pull',
            stage: 'progress-stream',
            event,
            code: getOllamaPullStreamDiagnosticCode(error),
          });
          finish(new OllamaHttpError('refused', 'ollama pull interrupted'));
          req.destroy();
        };
        response.on('aborted', (error) => interrupted('aborted', error));
        response.on('error', (error) => interrupted('error', error));
        response.on('close', (error) => interrupted('close', error));
      },
    );
    req.on('error', (error) => {
      if (signal?.aborted) {
        finish(new OllamaHttpError('invalid', 'aborted'));
        return;
      }
      const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
      finish(
        new OllamaHttpError(
          code === 'ECONNREFUSED' || code === 'ECONNRESET' ? 'refused' : 'http',
          error.message,
        ),
      );
    });
    const onAbort = () => {
      finish(new OllamaHttpError('invalid', 'aborted'));
      req.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.write(JSON.stringify({ name, stream: true }));
    req.end();
  });
}
