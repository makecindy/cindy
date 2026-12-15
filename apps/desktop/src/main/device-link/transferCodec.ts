import { createHash } from 'node:crypto';
import {
  compressGzipSync,
  deflateRawBase64Sync,
  gunzipBase64TextBounded,
  gunzipBase64TextBoundedAsync,
  inflateRawBase64TextBounded,
  type CompressionStats,
} from '@cindy/device-link/node-compression';
import type { DeviceLinkTransferCodec } from '@cindy/device-link';
import { createLogger } from '../logger';

const log = createLogger('device-link:compression');

const COMPRESSION_STATS_WINDOW_MS = 5 * 60_000;
const SLOW_COMPRESSION_MS = 100;

export function createCompressionStatsLog(
  emit: (event: string, fields: Record<string, unknown>) => void,
  now: () => number = Date.now,
  windowMs = COMPRESSION_STATS_WINDOW_MS,
  label = 'gzip',
): (stats: CompressionStats) => void {
  let startedAt = 0;
  let count = 0;
  let originalBytes = 0;
  let gzipBytes = 0;
  let wireBytes = 0;
  let compressionMs = 0;
  let maxCompressionMs = 0;
  return (stats) => {
    const at = now();
    if (count > 0 && at - startedAt >= windowMs) {
      emit(`${label} summary`, {
        count, originalBytes, gzipBytes, wireBytes,
        compressionMs: Math.round(compressionMs),
        maxCompressionMs: Math.round(maxCompressionMs),
        elapsedMs: at - startedAt,
      });
      count = 0; originalBytes = 0; gzipBytes = 0; wireBytes = 0; compressionMs = 0; maxCompressionMs = 0;
    }
    if (count === 0) startedAt = at;
    count++;
    originalBytes += stats.originalBytes;
    gzipBytes += stats.gzipBytes;
    wireBytes += stats.wireBytes;
    compressionMs += stats.compressionMs;
    maxCompressionMs = Math.max(maxCompressionMs, stats.compressionMs);
    if (stats.compressionMs >= SLOW_COMPRESSION_MS) emit(`${label} slow candidate`, { ...stats });
  };
}

const recordCompression = createCompressionStatsLog((event, fields) => log.debug(event, fields));
const recordPushCompression = createCompressionStatsLog(
  (event, fields) => log.debug(event, fields), Date.now, COMPRESSION_STATS_WINDOW_MS, 'push deflate',
);

const MAX_PUSH_DEFLATE_CACHE_ENTRIES = 8;
const MAX_PUSH_DEFLATE_CACHE_CHARS = 512 * 1024;
const pushDeflateMemo = new Map<string, Map<string, string>>();
let pushDeflateMemoCount = 0;

function lookupPushDeflateMemo(dictionary: string, text: string): string | undefined {
  const byText = pushDeflateMemo.get(dictionary);
  if (!byText) return undefined;
  const cached = byText.get(text);
  if (cached === undefined) return undefined;
  byText.delete(text);
  byText.set(text, cached);
  pushDeflateMemo.delete(dictionary);
  pushDeflateMemo.set(dictionary, byText);
  return cached;
}

function storePushDeflateMemo(dictionary: string, text: string, encoded: string): void {
  if (text.length > MAX_PUSH_DEFLATE_CACHE_CHARS) return;
  let byText = pushDeflateMemo.get(dictionary);
  if (!byText) {
    byText = new Map<string, string>();
    pushDeflateMemo.set(dictionary, byText);
  } else {
    pushDeflateMemo.delete(dictionary);
    pushDeflateMemo.set(dictionary, byText);
  }
  if (byText.has(text)) {
    byText.delete(text);
    pushDeflateMemoCount -= 1;
  }
  byText.set(text, encoded);
  pushDeflateMemoCount += 1;
  while (pushDeflateMemoCount > MAX_PUSH_DEFLATE_CACHE_ENTRIES) {
    const oldestDictEntry = pushDeflateMemo.entries().next().value as [string, Map<string, string>] | undefined;
    if (!oldestDictEntry) break;
    const [oldestDict, oldestMap] = oldestDictEntry;
    const oldestText = oldestMap.keys().next().value as string | undefined;
    if (oldestText !== undefined) {
      oldestMap.delete(oldestText);
      pushDeflateMemoCount -= 1;
    }
    if (oldestMap.size === 0) pushDeflateMemo.delete(oldestDict);
  }
}

export const desktopTransferCodec: DeviceLinkTransferCodec = {
  gzipBase64: (text) => {
    const { compressed, stats } = compressGzipSync(Buffer.from(text, 'utf8'), 4, true);
    recordCompression(stats);
    return compressed.toString('base64');
  },
  gunzipBase64: gunzipBase64TextBounded,
  gunzipBase64Async: gunzipBase64TextBoundedAsync,
  contentTag: (text) => createHash('sha256').update(text).digest('base64url'),
  deflateRawBase64: (text, dictionary) => {
    const cached = lookupPushDeflateMemo(dictionary, text);
    if (cached !== undefined) return cached;
    const { compressed, stats } = deflateRawBase64Sync(text, 4, dictionary);
    recordPushCompression(stats);
    const encoded = compressed.toString('base64');
    storePushDeflateMemo(dictionary, text, encoded);
    return encoded;
  },
  inflateRawBase64: inflateRawBase64TextBounded,
};
