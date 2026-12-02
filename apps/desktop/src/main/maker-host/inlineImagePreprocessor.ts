import { hash } from 'node:crypto';
import { compressImageBuffer, detectSupportedImageMime, imageCompressionCacheKey, isCompressedImageOutput, rememberCompressedImage } from '@cindy/maker-core/image-compressor';
import { acceptsWebpImageInput } from '@cindy/model-providers';
import { readInlineImageBase64Hint, type ImageRouteInfo, type InlineImagePrepareInput, type InlineImagePreprocessor, type PreparedImage } from '@cindy/anthropic-compat-proxy';

export type { ImageRouteInfo, InlineImagePreprocessor, PreparedImage } from '@cindy/anthropic-compat-proxy';
type Input = InlineImagePrepareInput;

/** Hidden runtime override: XDT_IMAGE_COMPRESSION_DISABLE=1 disables compression;
 * Unset enables the current default. No preferences are written; removing
 * the environment override restores the default. Read for each call, including
 * cache hits. This switch is independent of the proxy's request-size recovery.
 * Memory-only derived cache: at most 64 MiB / 512 entries, no media disk store.
 */
export function createInlineImagePreprocessor(
  enabled: () => boolean = () => process.env.XDT_IMAGE_COMPRESSION_DISABLE !== '1',
  encode: typeof compressImageBuffer = compressImageBuffer,
): InlineImagePreprocessor {
  const cache = new Map<string, PreparedImage | null>();
  // Secondary index mapping (blake2b512(rawBase64) + normalized route) -> same cached
  // PreparedImage | null reference. Bounded to 512 entries and stores zero duplicate
  // image bytes; lets repeat turns skip base64 decoding and redundant input SHA-256.
  const base64Cache = new Map<string, { prepared: PreparedImage | null; cacheKey?: string }>();
  const pending = new Map<string, Promise<PreparedImage | null>>();
  let cachedBytes = 0;
  let active = 0;
  const waiters: Array<() => void> = [];

  const routeSignature = (mimeType: string, route: ImageRouteInfo) => {
    const denied = route.deniedMimeTypes ?? [];
    const rejectsWebp = denied.includes('image/webp');
    const acceptsWebp = Boolean(route.providerId?.trim()) && !rejectsWebp && acceptsWebpImageInput(route);
    const deniedKey = denied.length ? [...denied].sort().join(',') : '';
    return { denied, rejectsWebp, acceptsWebp, deniedKey, mimeLower: mimeType.toLowerCase() };
  };

  const runInternal = async (input: Input, maxBytes?: number): Promise<{ result: PreparedImage | null; cacheable: boolean; cacheKey?: string }> => {
    if (!enabled() || input.signal.aborted) return { result: null, cacheable: false };
    const bytes = input.bytes;
    // Returning null preserves the original bytes, including EXIF orientation.
    // Do this before cache lookup or encoder scheduling; tighten is unaffected.
    if (maxBytes === undefined && detectSupportedImageMime(bytes) === 'image/jpeg') return { result: null, cacheable: true };
    const { denied, rejectsWebp, acceptsWebp, deniedKey } = routeSignature(input.mimeType, input.route);
    const request = { bytes, mimeType: input.mimeType, route: { acceptsWebp, rejectsWebp }, budget: maxBytes === undefined ? undefined : { maxBytes } };
    const key = imageCompressionCacheKey(bytes, request) + ':' + deniedKey;
    // A result fed back through a later request must never be JPEG-recompressed.
    // Explicit format rejection may convert our own WebP output losslessly.
    const convertRejectedWebp = maxBytes === undefined && rejectsWebp && detectSupportedImageMime(bytes) === 'image/webp';
    if (maxBytes === undefined && !convertRejectedWebp && isCompressedImageOutput(bytes)) return { result: null, cacheable: true };
    if (cache.has(key)) {
      const hit = cache.get(key)!;
      cache.delete(key);
      cache.set(key, hit);
      if (hit) rememberCompressedImage(hit.bytes);
      return { result: hit, cacheable: true, cacheKey: key };
    }
    let work = pending.get(key);
    if (!work) {
      // Bound queued source buffers too; overload simply keeps the original.
      if (active >= 2 && waiters.length >= 32) return { result: null, cacheable: false };
      work = (async () => {
        if (active >= 2) await new Promise<void>(resolve => waiters.push(resolve));
        else active++;
        try {
          if (input.signal.aborted || !enabled()) return null;
          const result = await encode(request);
          const accepted = result.changed && !denied.includes(result.mimeType)
            && (maxBytes === undefined || result.bytes.length <= maxBytes) ? result : null;
          // An aborted caller never publishes a late result into the cache.
          if (input.signal.aborted || !enabled()) return null;
          if (!accepted || accepted.bytes.length <= 64 * 1024 * 1024) {
            cache.set(key, accepted);
            cachedBytes += accepted?.bytes.length ?? 0;
            if (accepted) rememberCompressedImage(accepted.bytes);
            while (cachedBytes > 64 * 1024 * 1024 || cache.size > 512) {
              const oldest = cache.keys().next().value!;
              cachedBytes -= cache.get(oldest)?.bytes.length ?? 0;
              cache.delete(oldest);
            }
          }
          return accepted;
        } finally {
          const next = waiters.shift();
          if (next) next();
          else active--;
        }
      })().catch(() => null);
      pending.set(key, work);
      void work.finally(() => pending.delete(key));
    }
    // Abort returns promptly, but encoding retains its semaphore until finished.
    return new Promise(resolve => {
      const abort = () => { input.signal.removeEventListener('abort', abort); resolve({ result: null, cacheable: false }); };
      input.signal.addEventListener('abort', abort, { once: true });
      void work!.then(result => {
        input.signal.removeEventListener('abort', abort);
        const usable = !input.signal.aborted && enabled();
        resolve({ result: usable ? result : null, cacheable: usable && cache.has(key), cacheKey: key });
      }, () => abort());
    });
  };

  const prepare = async (input: Input): Promise<PreparedImage | null> => {
    if (!enabled() || input.signal.aborted) return null;
    const hint = readInlineImageBase64Hint(input);
    if (hint) {
      const { acceptsWebp, rejectsWebp, deniedKey, mimeLower } = routeSignature(input.mimeType, input.route);
      const rawKey = `${hash('blake2b512', hint.base64, 'hex')}:${mimeLower}:${acceptsWebp ? 1 : 0}:${rejectsWebp ? 1 : 0}:${deniedKey}`;
      if (base64Cache.has(rawKey)) {
        hint.markValidated();
        const entry = base64Cache.get(rawKey)!;
        base64Cache.delete(rawKey);
        base64Cache.set(rawKey, entry);
        if (entry.cacheKey && cache.has(entry.cacheKey)) {
          const hit = cache.get(entry.cacheKey)!;
          cache.delete(entry.cacheKey);
          cache.set(entry.cacheKey, hit);
        }
        if (entry.prepared) rememberCompressedImage(entry.prepared.bytes);
        return entry.prepared;
      }
      const out = await runInternal(input);
      if (out.cacheable && !input.signal.aborted && enabled()) {
        base64Cache.delete(rawKey);
        base64Cache.set(rawKey, { prepared: out.result, cacheKey: out.cacheKey });
        while (base64Cache.size > 512) {
          const oldest = base64Cache.keys().next().value!;
          base64Cache.delete(oldest);
        }
      }
      return out.result;
    }
    return (await runInternal(input)).result;
  };

  return {
    prepare,
    tighten: async input => (await runInternal(input, input.maxBytes)).result,
  };
}
