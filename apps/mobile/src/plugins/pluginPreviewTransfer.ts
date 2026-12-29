import { createFileReadQueue, isSharedTaskPeer, type PluginPageFetchResult, type PluginPreviewReadOptions } from '@cindy/device-link';
import { Inflate } from 'pako';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { assertHtmlSnapshotActive } from '@/session/htmlDirectorySnapshot';
import { base64ToUint8Array } from '@/utils/gzipBase64';

export type PreviewReader = (
  url: string, offset: number, revision?: string, options?: PluginPreviewReadOptions, signal?: AbortSignal,
) => Promise<PluginPageFetchResult>;

export interface PreviewBytes { expected?: number; received?: number; cached?: number; transferred?: number; size?: number }

const maxCacheBytes = 16 * 1024 * 1024;
const cache = new Map<string, { sha256: string; bytes: Uint8Array }>();
let cacheBytes = 0;
subscribeMobileAuthOwner(() => { cache.clear(); cacheBytes = 0; });

function remember(key: string, sha256: string, bytes: Uint8Array) {
  cacheBytes -= cache.get(key)?.bytes.length ?? 0;
  cache.delete(key);
  if (bytes.length > maxCacheBytes) return;
  cache.set(key, { sha256, bytes });
  cacheBytes += bytes.length;
  while (cacheBytes > maxCacheBytes) {
    const oldest = cache.keys().next().value!;
    cacheBytes -= cache.get(oldest)!.bytes.length;
    cache.delete(oldest);
  }
}

const invalid = () => new Error('INVALID_PREVIEW_RESPONSE');

function join(chunks: Uint8Array[], size: number) {
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of chunks) { bytes.set(part, at); at += part.length; }
  return bytes;
}

export function createPreviewTransfer(read: PreviewReader, scope?: { deviceId: string; pluginId: string; keepTrying?: boolean }) {
  const owner = getMobileAuthOwner();
  const queue = createFileReadQueue();
  let nextLane = 0;
  const canCache = scope && owner.accountId && !isSharedTaskPeer(scope.deviceId);
  return async (url: string, signal: AbortSignal, onBytes?: (part: PreviewBytes) => void, limit = Infinity, keepTrying = scope?.keepTrying) => {
    const key = canCache && !new URL(url).search && /\.(?:m?js|css|wasm|webp|png|jpe?g|woff2?|mp3|ogg)$/i.test(url)
      ? JSON.stringify([owner.accountKey, scope.deviceId, scope.pluginId, url]) : undefined;
    const hit = key ? cache.get(key) : undefined;
    const check = () => {
      assertHtmlSnapshotActive(signal);
      if (!isMobileAuthOwnerCurrent(owner)) throw new Error('PLUGIN_PAGE_CLOSED');
    };
    const request = (offset: number, revision?: string) => queue(String(nextLane++ % 3), async () => {
      const part = await withTransientRemoteRetry(() => {
        check();
        return revision ? read(url, offset, revision, undefined, signal)
          : read(url, 0, undefined, { revalidate: true, acceptGzip: true, ...(hit && { ifSha256: hit.sha256 }) }, signal);
      }, { maxAttempts: keepTrying ? Infinity : 2, shouldRetry: () => !signal.aborted });
      check();
      if (!part || typeof part.revision !== 'string' || !part.revision || typeof part.base64 !== 'string' ||
          !/^[a-z]+\/[a-z0-9.+-]+$/.test(part.mime) || part.base64.length > 65536 ||
          (part.encoding !== undefined && part.encoding !== 'gzip') || (revision && part.revision !== revision))
        throw invalid();
      if (part.status !== 200) throw new Error(part.status === 404 ? 'NOT_FOUND' : 'PREVIEW_HTTP_ERROR');
      return part;
    }, signal);
    const first = await request(0);
    check();
    if (first.notModified) {
      if (!key || !hit || first.sha256 !== hit.sha256 || hit.bytes.length > limit || first.nextOffset !== undefined || first.base64) throw invalid();
      remember(key, hit.sha256, hit.bytes);
      onBytes?.({ expected: hit.bytes.length, cached: hit.bytes.length });
      return { mime: first.mime, bytes: hit.bytes, route: 'cache' };
    }
    const total = first.transferSize;
    if (total !== undefined && (!Number.isSafeInteger(total) || total < 0 || total > limit)) throw invalid();
    if (total) onBytes?.({ size: total });
    const gzip = first.encoding === 'gzip' ? new Inflate({ windowBits: 31 }) : undefined;
    const chunks: Uint8Array[] = [];
    let length = 0;
    let complete = false;
    let reported = 0;
    if (gzip) {
      gzip.onData = (part) => {
        if (!(part instanceof Uint8Array) || part.length > limit - length) throw invalid();
        chunks.push(part);
        length += part.length;
      };
      gzip.onEnd = (status) => { complete = status === 0; };
    } else if (total) onBytes?.({ expected: total });
    let offset = 0;
    let more = true;
    const append = (part: PluginPageFetchResult) => {
      check();
      if (!more || part.notModified || part.encoding !== first.encoding || part.mime !== first.mime) throw invalid();
      const chunk = base64ToUint8Array(part.base64);
      offset += chunk.length;
      more = part.nextOffset !== undefined;
      if (offset > limit || (more && (part.nextOffset !== offset || !chunk.length)) ||
          (total !== undefined && (offset > total || more !== (offset < total)))) throw invalid();
      if (total === undefined) onBytes?.({ size: chunk.length });
      if (gzip) {
        if (!gzip.push(chunk, !more) || gzip.err) throw invalid();
        const decoded = length - reported;
        reported = length;
        onBytes?.(decoded > 0 ? { received: decoded, transferred: chunk.length } : { transferred: chunk.length });
      } else {
        chunks.push(chunk);
        onBytes?.({ received: chunk.length, transferred: chunk.length });
      }
    };
    append(first);
    const stride = 48 * 1024;
    while (more) {
      if (total === undefined || first.nextOffset !== stride) {
        append(await request(offset, first.revision));
      } else {
        const parts = [];
        for (let start = offset; start < total && parts.length < 3; start += stride)
          parts.push(request(start, first.revision));
        for (const part of parts) void part.catch(() => {});
        for (const part of parts) append(await part);
      }
    }
    check();
    if (total !== undefined && offset !== total) throw invalid();
    if (gzip && !complete) throw invalid();
    const bytes = join(chunks, gzip ? length : offset);
    if (gzip) onBytes?.({ expected: length });
    if (key && first.sha256 && /^[a-f0-9]{64}$/.test(first.sha256)) remember(key, first.sha256, bytes);
    return { mime: first.mime, bytes, route: first.encoding ?? 'plugin' };
  };
}
