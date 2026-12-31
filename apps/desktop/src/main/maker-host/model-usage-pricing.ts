import { StringDecoder } from 'node:string_decoder';
import type { Transform } from 'node:stream';
import {
  brotliDecompressSync,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
} from 'node:zlib';
import type { ResponseObserverSink } from '@cindy/anthropic-compat-proxy';

type PriceVariant = 'standard' | 'priority';
interface UsageKey {
  threadId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}
type ObservedUsage = { priceVariant?: PriceVariant; model?: string; requestedAt?: number };
type Receipt = UsageKey & ObservedUsage;
const sessions = new Map<string, Receipt[]>();
const claudeRequestStartedAtBySession = new Map<string, Map<string, number>>();
const MAX_CLAUDE_REQUEST_TIMESTAMPS = 128;
const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_COMPRESSED_BUFFER_BYTES = 2 * 1024 * 1024;
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function registerUsagePricing(sessionId: string): (usage: UsageKey) => PriceVariant | undefined;
export function registerUsagePricing(sessionId: string, includeModel: true): (usage: UsageKey) => ObservedUsage | undefined;
export function registerUsagePricing(sessionId: string, includeModel = false) {
  const receipts: Receipt[] = [];
  sessions.set(sessionId, receipts);
  return (usage: UsageKey) => {
    const matches = (receipt: Receipt) =>
      (includeModel || receipt.priceVariant !== undefined)
      && receipt.threadId === usage.threadId
      && receipt.inputTokens === usage.inputTokens && receipt.outputTokens === usage.outputTokens
      && receipt.cacheReadTokens === usage.cacheReadTokens;
    const index = receipts.findIndex(matches);
    if (index < 0) return undefined;
    const [receipt] = receipts.splice(index, 1);
    if (!includeModel) return receipt.priceVariant;
    const ambiguous = receipts.filter(matches);
    if (ambiguous.some(other => other.model !== receipt.model)) {
      for (const other of ambiguous) other.model = undefined;
      return {
        ...(receipt.priceVariant ? { priceVariant: receipt.priceVariant } : {}),
        ...(receipt.requestedAt !== undefined ? { requestedAt: receipt.requestedAt } : {}),
      };
    }
    return {
      ...(receipt.priceVariant ? { priceVariant: receipt.priceVariant } : {}),
      ...(receipt.model ? { model: receipt.model } : {}),
      ...(receipt.requestedAt !== undefined ? { requestedAt: receipt.requestedAt } : {}),
    };
  };
}

export function registerClaudeRequestStartedAt(sessionId: string): (messageId: string) => number | undefined {
  const timestamps = new Map<string, number>();
  claudeRequestStartedAtBySession.set(sessionId, timestamps);
  return (messageId: string) => {
    const startedAt = timestamps.get(messageId);
    if (startedAt !== undefined) timestamps.delete(messageId);
    return startedAt;
  };
}

export function captureClaudeRequestStartedAt(
  sessionId: string,
  messageId: string,
  requestedAt: number,
): void {
  if (!messageId || !Number.isFinite(requestedAt) || requestedAt <= 0) return;
  const timestamps = claudeRequestStartedAtBySession.get(sessionId);
  if (!timestamps) return;
  timestamps.delete(messageId);
  timestamps.set(messageId, requestedAt);
  if (timestamps.size > MAX_CLAUDE_REQUEST_TIMESTAMPS) {
    const oldest = timestamps.keys().next().value;
    if (oldest !== undefined) timestamps.delete(oldest);
  }
}

export function clearUsagePricing(sessionId: string): void {
  sessions.delete(sessionId);
  claudeRequestStartedAtBySession.delete(sessionId);
}

export function readResponseUsage(value: unknown) {
  const body = recordOf(value);
  if (!body) return;
  if (typeof body.type === 'string' && body.type.startsWith('response.')
    && body.type !== 'response.completed' && body.type !== 'response.incomplete') return;
  const response = recordOf(body.response) ?? body;
  const usage = recordOf(response.usage);
  if (!usage) return;
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens;
  const cacheReadTokens =
    recordOf(usage.input_tokens_details)?.cached_tokens ??
    recordOf(usage.prompt_tokens_details)?.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.prompt_cache_hit_tokens ??
    0;
  const validCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!validCount(inputTokens) || !validCount(outputTokens) || !validCount(cacheReadTokens)) return;
  return { responseId: response.id, inputTokens, outputTokens, cacheReadTokens, model: response.model };
}

export function captureUsagePricing(
  sessionId: string,
  priceVariant?: PriceVariant,
  threadId?: string,
  requestedAt?: number,
) {
  const receipts = sessions.get(sessionId);
  const validRequestedAt =
    typeof requestedAt === 'number' && Number.isFinite(requestedAt) && requestedAt > 0
      ? requestedAt
      : undefined;
  return (value: unknown): void => {
    if (!receipts) return;
    const usage = readResponseUsage(value);
    if (!usage) return;
    const { inputTokens, outputTokens, cacheReadTokens } = usage;
    if (receipts.length >= 64) receipts.shift();
    const model = typeof usage.model === 'string' && usage.model.length <= 256 ? usage.model.trim() || undefined : undefined;
    receipts.push({
      threadId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      priceVariant,
      model,
      ...(validRequestedAt !== undefined ? { requestedAt: validRequestedAt } : {}),
    });
  };
}

export type SupportedContentEncoding = 'gzip' | 'deflate' | 'br' | 'zstd';

export function parseContentEncoding(contentEncoding: string): SupportedContentEncoding | 'identity' | 'unsupported' {
  const tokens = contentEncoding
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return 'identity';
  if (tokens.length > 1) return 'unsupported';
  const encoding = tokens[0]!;
  if (encoding === 'identity') return 'identity';
  if (encoding === 'gzip' || encoding === 'x-gzip') return 'gzip';
  if (encoding === 'deflate') return 'deflate';
  if (encoding === 'br') return 'br';
  if (encoding === 'zstd') return 'zstd';
  return 'unsupported';
}

export function decompressBufferSync(encoding: SupportedContentEncoding, data: Buffer): Buffer | null {
  try {
    if (encoding === 'gzip') return gunzipSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    if (encoding === 'deflate') return inflateSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    if (encoding === 'br') return brotliDecompressSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    return zstdDecompressSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch {
    return null;
  }
}

export function createStreamingDecompressor(encoding: SupportedContentEncoding): Transform {
  if (encoding === 'gzip') return createGunzip({ maxOutputLength: MAX_DECOMPRESSED_BYTES });
  if (encoding === 'deflate') return createInflate({ maxOutputLength: MAX_DECOMPRESSED_BYTES });
  if (encoding === 'br') return createBrotliDecompress({ maxOutputLength: MAX_DECOMPRESSED_BYTES });
  return createZstdDecompress({ maxOutputLength: MAX_DECOMPRESSED_BYTES });
}

export function createUsagePricingObserver(
  contentType: string,
  record: (value: unknown) => void,
  contentEncoding = '',
  field: 'usage' | 'id' = 'usage',
): ResponseObserverSink {
  const encoding = parseContentEncoding(contentEncoding);
  if (encoding === 'unsupported') return { onData: () => {}, onEnd: () => {} };
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  let mode: 'sse' | 'json' | 'detect' = mime === 'text/event-stream' ? 'sse' : mime ? 'json' : 'detect';
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let overflow = false;
  const parse = (value: string): void => {
    if (!value.includes(`"${field}"`)) return;
    try { record(JSON.parse(value)); } catch { }
  };
  const ingest = (text: string): void => {
    pending += text;
    if (mode === 'detect') {
      const prefix = pending.trimStart();
      if (/^(?:data:|event:|id:|retry:|:)/.test(prefix)) mode = 'sse';
      else if (prefix.startsWith('{') || prefix.startsWith('[')) mode = 'json';
    }
    if (mode === 'sse') {
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        if (!overflow) parse(frame.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'));
        overflow = false;
      }
    }
    if (pending.length > MAX_DECOMPRESSED_BYTES) { pending = ''; overflow = true; }
  };
  const finish = (): void => {
    ingest(decoder.end());
    if (mode === 'sse') ingest('\n\n');
    else if (!overflow) parse(pending);
  };
  if (encoding === 'identity') {
    return {
      onData: chunk => ingest(decoder.write(chunk)),
      onEnd: finish,
    };
  }
  if (mode === 'json') {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let compressedOverflow = false;
    return {
      onData: chunk => {
        if (compressedOverflow) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_COMPRESSED_BUFFER_BYTES) {
          compressedOverflow = true;
          chunks.length = 0;
          return;
        }
        chunks.push(Buffer.from(chunk));
      },
      onEnd: () => {
        if (compressedOverflow || chunks.length === 0) return;
        const plain = decompressBufferSync(encoding, Buffer.concat(chunks));
        if (!plain) return;
        ingest(decoder.write(plain));
        finish();
      },
    };
  }
  const decompressor = createStreamingDecompressor(encoding);
  let failed = false;
  decompressor.on('data', (chunk: Buffer) => {
    if (!failed) ingest(decoder.write(chunk));
  });
  decompressor.on('end', () => {
    if (!failed) finish();
  });
  decompressor.on('error', () => {
    failed = true;
  });
  return {
    onData: chunk => {
      if (failed) return;
      if (decompressor.writableLength + chunk.length > MAX_COMPRESSED_BUFFER_BYTES) {
        failed = true;
        decompressor.destroy();
        return;
      }
      try {
        decompressor.write(chunk);
      } catch {
        failed = true;
        decompressor.destroy();
      }
    },
    onEnd: () => {
      if (failed) return;
      try { decompressor.end(); } catch { failed = true; }
    },
  };
}
