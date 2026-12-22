import { Agent, fetch as undiciFetch } from 'undici';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { ghostPreviewUrlAllowed, type InstalledGhost } from '../../shared/ghost.js';
import type { PluginPageFetchResult } from '@cindy/device-link';

const compress = promisify(gzip);
const CHUNK_BYTES = 48 * 1024;
const RETAINED_BYTES = 64 * 1024 * 1024;

interface PreviewResponse {
  cacheable?: boolean;
  status: number;
  mime: string;
  bytes: Uint8Array;
  redirectedUrl?: string;
}

interface StoredResponse extends PreviewResponse {
  id: string;
  sha256?: string;
  encoding?: 'gzip';
  unsentOffsets: Set<number>;
}

export type MobilePreviewReader = (
  url: string,
  assertCurrent: () => void,
) => Promise<PreviewResponse>;
export class MobilePluginPreview {
  private readonly responses = new Map<string, StoredResponse>();
  private readonly pending = new Map<string, Promise<void>>();
  private retainedBytes = 0;
  constructor(
    private readonly entry: string,
    private readonly read: MobilePreviewReader,
  ) {}
  async fetch(
    ghost: InstalledGhost,
    input: Record<string, unknown>,
    assertCurrent: () => void,
  ): Promise<PluginPageFetchResult> {
    assertCurrent();
    if (
      typeof input.url !== 'string' ||
      input.url.length > 4096 ||
      !Number.isSafeInteger(input.offset) ||
      (input.offset as number) < 0
    )
      throw new Error('INVALID_PREVIEW_REQUEST');
    const url = new URL(input.url),
      entry = new URL(this.entry);
    if (
      url.origin !== entry.origin ||
      url.username ||
      url.password ||
      url.hash ||
      !ghostPreviewUrlAllowed(ghost.manifest, url.href)
    )
      throw new Error('PREVIEW_ORIGIN_DENIED');
    const offset = input.offset as number;
    const previous = this.responses.get(url.href);
    if (offset === 0 && input.revision === undefined &&
        (!previous || input.revalidate === true || (previous.encoding && input.acceptGzip !== true))) {
      let work = this.pending.get(url.href);
      if (!work) {
        work = (async () => {
          const response = await this.read(url.href, assertCurrent);
          assertCurrent();
          const size = response.bytes.byteLength;
          const sha256 = response.cacheable && response.status === 200 && input.revalidate === true
            ? createHash('sha256').update(response.bytes).digest('hex') : undefined;
          let bytes = response.bytes;
          let encoding: 'gzip' | undefined;
          if (input.acceptGzip === true && response.status === 200 && size > 4096 &&
              /^(text\/|application\/(javascript|json|wasm)|image\/svg\+xml)/i.test(response.mime)) {
            const compressed = sha256 && sha256 === previous?.sha256 && previous.encoding === 'gzip'
              ? previous.bytes : await compress(bytes, { level: 3 });
            assertCurrent();
            if (compressed.length < size) {
              encoding = 'gzip';
              bytes = compressed;
            }
          }
          const unsentOffsets = new Set([0]);
          for (let at = CHUNK_BYTES; at < bytes.byteLength; at += CHUNK_BYTES) unsentOffsets.add(at);
          this.store(url.href, { ...response, bytes, encoding, sha256, id: randomUUID(), unsentOffsets });
        })();
        this.pending.set(url.href, work);
      }
      try {
        await work;
      } finally {
        if (this.pending.get(url.href) === work) this.pending.delete(url.href);
      }
    }
    assertCurrent();
    const response = this.responses.get(url.href);
    if (
      !response ||
      (offset > 0 && input.revision !== response.id) ||
      (input.revision !== undefined && input.revision !== response.id) ||
      offset > response.bytes.byteLength
    )
      throw new Error('PREVIEW_CHANGED');
    if (offset === 0 && response.sha256 && input.ifSha256 === response.sha256 && input.revalidate === true) {
      response.unsentOffsets.clear();
      return { status: response.status, mime: response.mime, revision: response.id,
        sha256: response.sha256, notModified: true, transferSize: 0, base64: '' };
    }
    const end = Math.min(offset + CHUNK_BYTES, response.bytes.byteLength);
    response.unsentOffsets.delete(offset);
    this.responses.delete(url.href);
    this.responses.set(url.href, response);
    return {
      mime: response.mime,
      status: response.status,
      base64: Buffer.from(response.bytes.subarray(offset, end)).toString('base64'),
      revision: response.id,
      ...(response.encoding && { encoding: response.encoding }),
      ...(response.sha256 && { sha256: response.sha256 }),
      ...(input.revalidate === true && { transferSize: response.bytes.byteLength }),
      ...(response.redirectedUrl ? { redirectedUrl: response.redirectedUrl } : {}),
      ...(end < response.bytes.byteLength ? { nextOffset: end } : {}),
    };
  }

  private store(url: string, response: StoredResponse): void {
    this.release(url);
    this.responses.set(url, response);
    this.retainedBytes += response.bytes.byteLength;
    for (const [key, { unsentOffsets }] of this.responses) {
      if (this.retainedBytes <= RETAINED_BYTES) return;
      if (!unsentOffsets.size) this.release(key);
    }
  }

  private release(url: string): void {
    this.retainedBytes -= this.responses.get(url)?.bytes.byteLength ?? 0;
    this.responses.delete(url);
  }
}

const directAgent = new Agent({ allowH2: false });
const directFetch: typeof fetch = (url, init) =>
  undiciFetch(String(url), { ...init, dispatcher: directAgent } as Parameters<
    typeof undiciFetch
  >[1]) as unknown as Promise<Response>;

export async function readMobilePreview(
  url: string,
  assertCurrent: () => void,
  fetcher: typeof fetch = directFetch,
): Promise<PreviewResponse> {
  const requested = url;
  const origin = new URL(url).origin;
  for (let hop = 0; hop < 5; hop++) {
    assertCurrent();
    const response = await fetcher(url, {
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(30_000),
    });
    assertCurrent();
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      await response.body?.cancel();
      const next = new URL(response.headers.get('location')!, url);
      if (next.origin !== origin || next.username || next.password)
        throw new Error('PREVIEW_ORIGIN_DENIED');
      const fragmentIndex = url.indexOf('#');
      url = next.href.includes('#') || fragmentIndex < 0 ? next.href : next.href + url.slice(fragmentIndex);
      continue;
    }
    const reader = response.body?.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (reader) {
        const part = await reader.read();
        assertCurrent();
        if (part.done) break;
        size += part.value.byteLength;
        parts.push(part.value);
      }
    } finally {
      await reader?.cancel().catch(() => {});
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return {
      status: response.status,
      cacheable: !/\bno-store\b/i.test(response.headers.get('cache-control') ?? ''),
      mime: response.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream',
      bytes,
      ...(url !== requested ? { redirectedUrl: url } : {}),
    };
  }
  throw new Error('PREVIEW_REDIRECT_LIMIT');
}
