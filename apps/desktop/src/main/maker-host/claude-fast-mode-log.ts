import type {
  ProxyLogger,
  RequestTransform,
  ResponseObserver,
  ResponseObserverCtx,
} from '@cindy/anthropic-compat-proxy';
import { Buffer } from 'node:buffer';
import type { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const FAST_MODE_BETA = 'fast-mode';
const OBSERVER_MAX_BYTES = 2 * 1024 * 1024;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringField(o: Record<string, unknown>, key: string): string | null {
  const v = o[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v;
  }
  return '';
}

function requestHasFastBeta(headers: Readonly<Record<string, string>>): boolean {
  return headerValue(headers, 'anthropic-beta').toLowerCase().includes(FAST_MODE_BETA);
}

export function makeDecompressor(contentEncoding: string): Transform | null {
  switch (contentEncoding.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return createGunzip();
    case 'br':
      return createBrotliDecompress();
    case 'deflate':
      return createInflate();
    default:
      return null;
  }
}

export function isMessagesPath(url: string): boolean {
  const path = url.split('?', 1)[0] ?? url;
  return path === '/v1/messages' || path.endsWith('/messages');
}

export function extractResponseSpeed(data: Record<string, unknown>): string | null {
  const message = isPlainObject(data.message) ? data.message : null;
  const startUsage = message && isPlainObject(message.usage) ? message.usage : null;
  if (startUsage) {
    const s = stringField(startUsage, 'speed');
    if (s) return s;
  }
  const usage = isPlainObject(data.usage) ? data.usage : null;
  if (usage) {
    const s = stringField(usage, 'speed');
    if (s) return s;
  }
  return null;
}

export function readSseFrameData(frame: string, onInvalidData?: () => void): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const part of frame.split(/\r?\n/)) {
    if (part.startsWith('data:')) dataLines.push(part.slice('data:'.length).trimStart());
  }
  if (dataLines.length === 0) return null;
  const text = dataLines.join('\n').trim();
  if (!text || text === '[DONE]') return null;
  const data = parseJsonObject(text);
  if (!data) onInvalidData?.();
  return data;
}

export function createClaudeFastModeRequestTransform(log: ProxyLogger): RequestTransform {
  return (body, ctx) => {
    if (!(log.isDebugEnabled?.() ?? false)) return null;
    if (ctx.method !== 'POST' || !isMessagesPath(ctx.url)) return null;
    if (isPlainObject(body)) {
      log.debug?.('claude fast mode requested (request side)', {
        model: stringField(body, 'model'),
        requestSpeed: stringField(body, 'speed'),
        fastBeta: requestHasFastBeta(ctx.headers),
      });
    }
    return null;
  };
}

export function createClaudeFastModeResponseObserver(log: ProxyLogger): ResponseObserver {
  return (ctx: ResponseObserverCtx) => {
    if (!(log.isDebugEnabled?.() ?? false)) return null;
    if (ctx.method !== 'POST' || !isMessagesPath(ctx.url)) return null;
    if (ctx.status < 200 || ctx.status >= 300) return null;
    const contentType = (ctx.responseHeaders['content-type'] ?? '').toLowerCase();
    const isSse = contentType.includes('text/event-stream');
    const isJson = contentType.includes('application/json');
    if (!isSse && !isJson) return null;

    const reqBody = parseJsonObject(ctx.requestBody.toString('utf8'));
    const model = reqBody ? stringField(reqBody, 'model') : null;
    const requestSpeed = reqBody ? stringField(reqBody, 'speed') : null;
    const fastBeta = requestHasFastBeta(ctx.requestHeaders);

    const contentEncoding = headerValue(ctx.responseHeaders, 'content-encoding');
    let done = false;
    let total = 0;
    let buf = '';
    let lastUsage: Record<string, unknown> | null = null;

    const emit = (responseSpeed: string | null): void => {
      done = true;
      log.debug?.('claude fast mode applied (usage.speed observed)', {
        reqId: ctx.reqId,
        upstreamBase: ctx.upstreamBase,
        status: ctx.status,
        model,
        requestSpeed,
        fastBeta,
        contentEncoding: contentEncoding || 'identity',
        responseSpeed,
        appliedFast: responseSpeed === 'fast',
      });
    };

    const processFrame = (frame: string): void => {
      const data = readSseFrameData(frame);
      if (!data) return;
      const message = isPlainObject(data.message) ? data.message : null;
      if (message && isPlainObject(message.usage)) lastUsage = message.usage;
      else if (isPlainObject(data.usage)) lastUsage = data.usage;
      const speed = extractResponseSpeed(data);
      if (speed) emit(speed);
    };

    const drain = (flush: boolean): void => {
      const frames = buf.split(/\r?\n\r?\n/);
      buf = frames.pop() ?? '';
      for (const frame of frames) {
        processFrame(frame);
        if (done) return;
      }
      if (!done && flush && buf.trim()) {
        processFrame(buf);
        buf = '';
      }
    };

    const appendText = (text: string): void => {
      if (done) return;
      total += text.length;
      if (total > OBSERVER_MAX_BYTES) {
        done = true;
        log.debug?.('claude fast mode observer skipped oversized response', {
          reqId: ctx.reqId,
          bytes: total,
        });
        return;
      }
      buf += text;
      if (isSse) drain(false);
    };

    const finalize = (): void => {
      if (done) return;
      if (isSse) {
        drain(true);
        if (!done) {
          log.debug?.('claude fast mode: usage.speed not seen in response', {
            reqId: ctx.reqId,
            model,
            requestSpeed,
            fastBeta,
            contentEncoding: contentEncoding || 'identity',
            usageKeys: lastUsage ? Object.keys(lastUsage) : null,
            usage: lastUsage,
          });
        }
        return;
      }
      const body = parseJsonObject(buf);
      emit(body ? extractResponseSpeed(body) : null);
    };

    const decoder = makeDecompressor(contentEncoding);
    if (decoder) {
      decoder.on('data', (d: Buffer) => appendText(d.toString('utf8')));
      decoder.on('end', () => finalize());
      decoder.on('error', (err: Error) => {
        if (done) return;
        done = true;
        log.debug?.('claude fast mode observer decompress error', {
          reqId: ctx.reqId,
          contentEncoding,
          err: err.message,
        });
      });
    }

    return {
      onData: (chunk: Buffer) => {
        if (done) return;
        if (decoder) {
          try {
            decoder.write(chunk);
          } catch {
          }
        } else {
          appendText(chunk.toString('utf8'));
        }
      },
      onEnd: () => {
        if (decoder) {
          try {
            decoder.end();
          } catch {
          }
          return;
        }
        finalize();
      },
      onError: (err: Error) => {
        if (done) return;
        if (decoder) decoder.destroy();
        log.debug?.('claude fast mode observer stream error', {
          reqId: ctx.reqId,
          err: err.message,
        });
      },
    };
  };
}
