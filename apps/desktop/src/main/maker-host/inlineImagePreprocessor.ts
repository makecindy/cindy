import { hash } from 'node:crypto';
import { MODEL_IMAGE_PREVIEW_BUDGET, compressImageBuffer, detectSupportedImageMime, imageCompressionCacheKey, isCompressedImageOutput, rememberCompressedImage } from '@cindy/maker-core/image-compressor';
import { acceptsWebpImageInput } from '@cindy/model-providers';
import { readInlineImageBase64Hint, type ImageRouteInfo, type InlineImagePrepareInput, type InlineImagePreprocessor, type PreparedImage } from '@cindy/anthropic-compat-proxy';

export type { ImageRouteInfo, InlineImagePreprocessor, PreparedImage } from '@cindy/anthropic-compat-proxy';
type Input = InlineImagePrepareInput;

export function createInlineImagePreprocessor(
  enabled: () => boolean = () => process.env.XDT_IMAGE_COMPRESSION_DISABLE !== '1',
  encode: typeof compressImageBuffer = compressImageBuffer,
): InlineImagePreprocessor {
  type Base64CacheEntry =
    | { kind: 'primary'; cacheKey: string }
    | { kind: 'passthrough' };
  const cache = new Map<string, PreparedImage | null>();
  const base64Cache = new Map<string, Base64CacheEntry>();
  const primaryToRawKeys = new Map<string, Set<string>>();
  const pending = new Map<string, Promise<PreparedImage | null>>();
  const MAX_CACHE_BYTES = 64 * 1024 * 1024;
  const cacheEntryBytes = (item: PreparedImage | null | undefined): number =>
    item ? item.bytes.length + Math.ceil(item.bytes.length / 3) * 4 : 0;
  let cachedBytes = 0;
  let active = 0;
  const waiters: Array<() => void> = [];

  const unlinkRawKey = (rawKey: string, entry: Base64CacheEntry | undefined): void => {
    if (!entry || entry.kind !== 'primary') return;
    const rawKeys = primaryToRawKeys.get(entry.cacheKey);
    if (!rawKeys) return;
    rawKeys.delete(rawKey);
    if (rawKeys.size === 0) primaryToRawKeys.delete(entry.cacheKey);
  };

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
    const needsPreview = maxBytes === undefined && !input.preserveDimensions && bytes.length > MODEL_IMAGE_PREVIEW_BUDGET.maxBytes;
    if (!needsPreview && maxBytes === undefined && detectSupportedImageMime(bytes) === 'image/jpeg') return { result: null, cacheable: true };
    const { denied, rejectsWebp, acceptsWebp, deniedKey } = routeSignature(input.mimeType, input.route);
    const budget = maxBytes !== undefined ? { maxBytes } : needsPreview ? MODEL_IMAGE_PREVIEW_BUDGET : undefined;
    const request = { bytes, mimeType: input.mimeType, route: { acceptsWebp, rejectsWebp }, budget };
    const key = imageCompressionCacheKey(bytes, request) + ':' + deniedKey;
    const convertRejectedWebp = maxBytes === undefined && rejectsWebp && detectSupportedImageMime(bytes) === 'image/webp';
    if (maxBytes === undefined && !needsPreview && !convertRejectedWebp && isCompressedImageOutput(bytes)) return { result: null, cacheable: true };
    if (cache.has(key)) {
      const hit = cache.get(key)!;
      cache.delete(key);
      cache.set(key, hit);
      if (hit) rememberCompressedImage(hit.bytes);
      return { result: hit, cacheable: true, cacheKey: key };
    }
    let work = pending.get(key);
    if (!work) {
      if (active >= 2 && waiters.length >= 32) return { result: null, cacheable: false };
      work = (async () => {
        if (active >= 2) await new Promise<void>(resolve => waiters.push(resolve));
        else active++;
        try {
          if (input.signal.aborted || !enabled()) return null;
          const result = await encode(request);
          const accepted = result.changed && !denied.includes(result.mimeType)
            && (maxBytes === undefined || result.bytes.length <= maxBytes) ? result : null;
          if (input.signal.aborted || !enabled()) return null;
          const entryBytes = cacheEntryBytes(accepted);
          if (!accepted || entryBytes <= MAX_CACHE_BYTES) {
            cachedBytes -= cacheEntryBytes(cache.get(key));
            cache.delete(key);
            cache.set(key, accepted);
            cachedBytes += entryBytes;
            if (accepted) rememberCompressedImage(accepted.bytes);
            while (cachedBytes > MAX_CACHE_BYTES || cache.size > 512) {
              const oldest = cache.keys().next().value!;
              cachedBytes -= cacheEntryBytes(cache.get(oldest));
              cache.delete(oldest);
              const rawKeys = primaryToRawKeys.get(oldest);
              if (rawKeys) {
                for (const rk of rawKeys) base64Cache.delete(rk);
                primaryToRawKeys.delete(oldest);
              }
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
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        input.signal.removeEventListener('abort', fallback);
      };
      const fallback = () => {
        cleanup();
        resolve({ result: null, cacheable: false });
      };
      input.signal.addEventListener('abort', fallback, { once: true });
      if (needsPreview) {
        timer = setTimeout(fallback, 5_000);
        timer.unref?.();
      }
      void work!.then(result => {
        cleanup();
        const usable = !input.signal.aborted && enabled();
        resolve({ result: usable ? result : null, cacheable: usable && cache.has(key), cacheKey: key });
      }, fallback);
    });
  };

  const prepare = async (input: Input): Promise<PreparedImage | null> => {
    if (!enabled() || input.signal.aborted) return null;
    const hint = readInlineImageBase64Hint(input);
    if (hint) {
      const { acceptsWebp, rejectsWebp, deniedKey, mimeLower } = routeSignature(input.mimeType, input.route);
      const rawKey = `${hash('blake2b512', hint.base64, 'hex')}:${mimeLower}:${acceptsWebp ? 1 : 0}:${rejectsWebp ? 1 : 0}:${deniedKey}:${input.preserveDimensions ? 1 : 0}`;
      const existing = base64Cache.get(rawKey);
      if (existing) {
        if (existing.kind === 'passthrough') {
          hint.markValidated();
          base64Cache.delete(rawKey);
          base64Cache.set(rawKey, existing);
          return null;
        }
        if (cache.has(existing.cacheKey)) {
          hint.markValidated();
          base64Cache.delete(rawKey);
          base64Cache.set(rawKey, existing);
          const hit = cache.get(existing.cacheKey)!;
          cache.delete(existing.cacheKey);
          cache.set(existing.cacheKey, hit);
          if (hit) rememberCompressedImage(hit.bytes);
          return hit;
        }
        base64Cache.delete(rawKey);
        unlinkRawKey(rawKey, existing);
      }
      const out = await runInternal(input);
      if (out.cacheable && !input.signal.aborted && enabled()) {
        const nextEntry: Base64CacheEntry | null = out.cacheKey !== undefined
          ? (cache.has(out.cacheKey) ? { kind: 'primary', cacheKey: out.cacheKey } : null)
          : { kind: 'passthrough' };
        if (nextEntry) {
          unlinkRawKey(rawKey, base64Cache.get(rawKey));
          base64Cache.delete(rawKey);
          base64Cache.set(rawKey, nextEntry);
          if (nextEntry.kind === 'primary') {
            let rawKeys = primaryToRawKeys.get(nextEntry.cacheKey);
            if (!rawKeys) {
              rawKeys = new Set();
              primaryToRawKeys.set(nextEntry.cacheKey, rawKeys);
            }
            rawKeys.add(rawKey);
          }
          while (base64Cache.size > 512) {
            const oldest = base64Cache.keys().next().value!;
            unlinkRawKey(oldest, base64Cache.get(oldest));
            base64Cache.delete(oldest);
          }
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
