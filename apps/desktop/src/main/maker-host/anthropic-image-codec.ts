import { isStrictBase64Chars } from '@cindy/maker-shared';
import type {
  AnthropicImageCodec,
  AnthropicImageCodecInput,
  AnthropicImageCodecOutput,
} from '@cindy/responses-anthropic-bridge';
import { Buffer } from 'node:buffer';
import { hash } from 'node:crypto';
import { getSharp } from '../utils/lazySharp.js';

const MAX_INPUT_PIXELS = 100_000_000;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_CACHE_ENTRIES = 256;
const WHITESPACE_RE = /\s/;
const PASSTHROUGH_MEDIA_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);
const MEDIA_TYPE_BY_SHARP_FORMAT: Readonly<Record<string, string>> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

type NormalizeInput = AnthropicImageCodecInput & { allowedMediaTypes?: readonly string[] };

type CachedNormalizedImage =
  | { kind: 'passthrough'; mediaType: string }
  | { kind: 'encoded'; data: string; mediaType: string; bytes: number }
  | { kind: 'rejected' };

interface NormalizeUncachedResult {
  entry: CachedNormalizedImage;
  cacheable: boolean;
}

export interface AnthropicImageCodecOptions {
  sharpFactory?: typeof getSharp;
  maxCacheBytes?: number;
  maxCacheEntries?: number;
}

function strictBase64Bytes(data: string): Buffer | null {
  const compact = WHITESPACE_RE.test(data) ? data.replace(/\s/g, '') : data;
  if (
    compact.length === 0
    || compact.length % 4 === 1
    || !isStrictBase64Chars(compact, { allowEmpty: true })
  ) return null;
  try {
    return Buffer.from(compact, 'base64');
  } catch {
    return null;
  }
}

function normalizeCacheKey(input: NormalizeInput): string {
  const allowedKey = input.allowedMediaTypes === undefined
    ? 'any'
    : `only:${[...new Set(input.allowedMediaTypes)].sort().join('\0')}`;
  return `${hash('sha256', input.data, 'hex')}:${input.data.length}:${input.maxEdge}:${input.hardCap}:${input.qualities.join(',')}:${allowedKey}`;
}

function materializeCachedOutput(
  entry: CachedNormalizedImage,
  originalData: string,
): AnthropicImageCodecOutput | null {
  if (entry.kind === 'rejected') return null;
  if (entry.kind === 'passthrough') return { data: originalData, mediaType: entry.mediaType };
  return { data: entry.data, mediaType: entry.mediaType };
}

function cacheEntryBytes(entry: CachedNormalizedImage | undefined): number {
  return entry?.kind === 'encoded' ? entry.bytes : 0;
}

class DesktopAnthropicImageCodec implements AnthropicImageCodec {
  private readonly cache = new Map<string, CachedNormalizedImage>();
  private readonly pending = new Map<string, Promise<CachedNormalizedImage>>();
  private readonly sharpFactory: typeof getSharp;
  private readonly maxCacheBytes: number;
  private readonly maxCacheEntries: number;
  private cachedBytes = 0;
  private cacheGeneration = 0;

  constructor(options: AnthropicImageCodecOptions = {}) {
    this.sharpFactory = options.sharpFactory ?? getSharp;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  }

  clear(): void {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.pending.clear();
    this.cachedBytes = 0;
  }

  private storeCacheEntry(key: string, entry: CachedNormalizedImage): void {
    const entryBytes = cacheEntryBytes(entry);
    if (entryBytes > this.maxCacheBytes || this.maxCacheEntries <= 0) return;
    this.cachedBytes -= cacheEntryBytes(this.cache.get(key));
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.cachedBytes += entryBytes;
    while (this.cachedBytes > this.maxCacheBytes || this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cachedBytes -= cacheEntryBytes(this.cache.get(oldest));
      this.cache.delete(oldest);
    }
  }

  private async normalizeUncached(input: NormalizeInput): Promise<NormalizeUncachedResult> {
    const bytes = strictBase64Bytes(input.data);
    if (!bytes) return { entry: { kind: 'rejected' }, cacheable: true };
    try {
      const source = this.sharpFactory()(bytes, {
        failOn: 'error',
        limitInputPixels: MAX_INPUT_PIXELS,
        animated: false,
      }).rotate();
      const metadata = await source.metadata();
      const width = metadata.width ?? 0;
      const height = metadata.height ?? 0;
      const decodedMediaType = metadata.format
        ? MEDIA_TYPE_BY_SHARP_FORMAT[metadata.format]
        : undefined;
      if (
        width <= 0
        || height <= 0
        || width * height > MAX_INPUT_PIXELS
      ) return { entry: { kind: 'rejected' }, cacheable: true };

      if (
        decodedMediaType
        && PASSTHROUGH_MEDIA_TYPES.has(decodedMediaType)
        && (!input.allowedMediaTypes || input.allowedMediaTypes.includes(decodedMediaType))
        && (!input.allowedMediaTypes || !metadata.orientation || metadata.orientation === 1)
        && width <= input.maxEdge
        && height <= input.maxEdge
        && input.data.length <= input.hardCap
      ) {
        await source.clone().resize(1, 1).jpeg({ quality: 1 }).toBuffer();
        return { entry: { kind: 'passthrough', mediaType: decodedMediaType }, cacheable: true };
      }

      if (input.allowedMediaTypes && !input.allowedMediaTypes.includes('image/jpeg')) {
        return { entry: { kind: 'rejected' }, cacheable: true };
      }
      const resized = source.resize({
        width: input.maxEdge,
        height: input.maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
      });
      let last: Buffer | null = null;
      for (const quality of input.qualities) {
        last = await resized.clone().jpeg({ quality }).toBuffer();
        const data = last.toString('base64');
        if (data.length <= input.hardCap) {
          return {
            entry: { kind: 'encoded', data, mediaType: 'image/jpeg', bytes: data.length },
            cacheable: true,
          };
        }
      }
      if (!last) return { entry: { kind: 'rejected' }, cacheable: true };
      const data = last.toString('base64');
      return {
        entry: { kind: 'encoded', data, mediaType: 'image/jpeg', bytes: data.length },
        cacheable: true,
      };
    } catch {
      return { entry: { kind: 'rejected' }, cacheable: false };
    }
  }

  async normalize(input: NormalizeInput): Promise<AnthropicImageCodecOutput | null> {
    if (input.data.length === 0) return null;
    const key = normalizeCacheKey(input);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return materializeCachedOutput(cached, input.data);
    }
    const existing = this.pending.get(key);
    if (existing) {
      return materializeCachedOutput(await existing, input.data);
    }
    const generation = this.cacheGeneration;
    const flight = this.normalizeUncached(input).then((result) => {
      if (result.cacheable && generation === this.cacheGeneration) {
        this.storeCacheEntry(key, result.entry);
      }
      return result.entry;
    });
    this.pending.set(key, flight);
    try {
      return materializeCachedOutput(await flight, input.data);
    } finally {
      if (this.pending.get(key) === flight) this.pending.delete(key);
    }
  }
}

export interface DesktopAnthropicImageCodecHandle extends AnthropicImageCodec {
  normalize(input: NormalizeInput): Promise<AnthropicImageCodecOutput | null>;
  clear(): void;
}

export function createAnthropicImageCodec(
  options?: AnthropicImageCodecOptions,
): DesktopAnthropicImageCodecHandle {
  return new DesktopAnthropicImageCodec(options);
}

export const desktopAnthropicImageCodec: DesktopAnthropicImageCodecHandle =
  createAnthropicImageCodec();
