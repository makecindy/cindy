import { createHash } from 'node:crypto';
import {
  compressGzipSync,
  deflateRawBase64Sync,
  gunzipBase64TextBounded,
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

export const desktopTransferCodec: DeviceLinkTransferCodec = {
  gzipBase64: (text) => {
    const { compressed, stats } = compressGzipSync(Buffer.from(text, 'utf8'), 4, true);
    recordCompression(stats);
    return compressed.toString('base64');
  },
  gunzipBase64: gunzipBase64TextBounded,
  contentTag: (text) => createHash('sha256').update(text).digest('base64url'),
  deflateRawBase64: (text, dictionary) => {
    const { compressed, stats } = deflateRawBase64Sync(text, 4, dictionary);
    recordPushCompression(stats);
    return compressed.toString('base64');
  },
  inflateRawBase64: inflateRawBase64TextBounded,
};
