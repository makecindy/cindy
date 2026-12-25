import { MEDIA_ENCRYPTED_HEADER_BYTES as HEADER, MEDIA_PLAINTEXT_CHUNK_BYTES as BLOCK, MAX_MEDIA_OBJECT_BYTES, MAX_MEDIA_BINARY_CHUNK_BYTES } from '@cindy/agent-net-protocol';
import { concatBytes, fromBase64Url, toBase64Url } from './portableBytes.js';
import type { NativeEnginePort } from './nativeTransport.js';

export interface NativeMediaApi {
  request<T>(method: string, resource: string, input?: unknown, options?: { signal?: AbortSignal }): Promise<T>;
  createMedia?(recipient: string, size: number, signal?: AbortSignal): Promise<{ id: string; chunkBytes: number }>;
  directUploadChunkLimit?(id: string, chunkBytes: number, totalSize: number, written: number): number;
  putMediaChunk(id: string, offset: number, bytes: Uint8Array, signal?: AbortSignal, assertCurrent?: () => void): Promise<{ received: number; complete: boolean }>;
  withMediaResponse<T>(id: string, range: string, consume: (response: Response, onByteProgress?: (bytes: number) => void) => Promise<T>, signal?: AbortSignal): Promise<T>;
}
export interface NativeMediaReadActivity { (state: 'queued' | 'active', loaded?: number): void; signal?: AbortSignal; }
export interface NativeMediaOptions { signal?: AbortSignal; assertCurrent?(): void; onProgress?(bytes: number, total: number): void; binding?: string; fileUri?: string; }
interface MediaSession { id: number; header: string; size: number; encryptedSize: number; headerSha256: string; binding?: string; }
function check(options: NativeMediaOptions, engine: NativeEnginePort): void {
  if (options.binding !== undefined && !/^[\x21-\x7e]{1,256}$/.test(options.binding)) throw new Error('INVALID_MEDIA_BINDING');
  if (options.signal?.aborted) throw new Error('MEDIA_CANCELLED');
  options.assertCurrent?.(); engine.assertCurrent?.();
}
function sessionValid(value: MediaSession, size?: number): boolean {
  return Number.isSafeInteger(value.id) && value.id > 0 && Number.isSafeInteger(value.size) && value.size >= 0
    && value.size <= 2 * 1024 * 1024 * 1024 && (size === undefined || value.size === size)
    && value.encryptedSize === HEADER + value.size + Math.ceil(value.size / BLOCK) * 16
    && value.encryptedSize <= MAX_MEDIA_OBJECT_BYTES && /^[a-f0-9]{64}$/.test(value.headerSha256);
}
export async function uploadNativeMedia(api: NativeMediaApi, engine: NativeEnginePort, recipient: string, recipientKey: string,
  size: number, read: (offset: number, length: number) => Promise<Uint8Array>, options: NativeMediaOptions = {},
): Promise<{ id: string; sha256: string; headerSha256: string }> {
  check(options, engine);
  const session = await engine.command<MediaSession>({ op: 'mediaCreateUpload', recipientKey, size, ...(options.binding ? { binding: options.binding } : {}) });
  let id: string | undefined;
  try {
    check(options, engine);
    if (!sessionValid(session, size)) throw new Error('INVALID_MEDIA_SESSION');
    if (options.binding !== undefined && session.binding !== options.binding) throw new Error('AGENT_NET_NATIVE_UPDATE_REQUIRED');
    const created = api.createMedia ? await api.createMedia(recipient, session.encryptedSize, options.signal)
      : await api.request<{ id: string; chunkBytes: number }>('POST', '/media', { recipient, size: session.encryptedSize, chunkFormat: 'binary-v1' }, { signal: options.signal });
    id = created.id; check(options, engine);
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(created.chunkBytes) || created.chunkBytes < BLOCK + 16
      || created.chunkBytes > MAX_MEDIA_BINARY_CHUNK_BYTES) throw new Error('MEDIA_STREAM_UNSUPPORTED');
    let batch = [fromBase64Url(session.header)], batchBytes = HEADER, queued = 0, written = 0;
    let inFlight: Promise<void> | null = null;
    let inFlightError: unknown = null;
    const drainInFlight = async () => {
      if (!inFlight) return;
      const pending = inFlight;
      inFlight = null;
      await pending;
      if (inFlightError !== null) {
        const error = inFlightError;
        inFlightError = null;
        throw error;
      }
    };
    const flush = async () => {
      await drainInFlight();
      check(options, engine);
      const body = concatBytes(batch);
      const offset = queued;
      queued += batchBytes;
      batch = []; batchBytes = 0;
      const pending = (async () => {
        const response = await api.putMediaChunk(id!, offset, body, options.signal, () => check(options, engine));
        check(options, engine);
        written += body.length;
        if (response.received !== written) throw new Error('MEDIA_OFFSET_MISMATCH');
      })();
      inFlight = pending.catch((error) => { inFlightError = error; });
    };
    try {
      for (let offset = 0; offset < size; offset += BLOCK) {
        check(options, engine);
        if (inFlightError !== null) await drainInFlight();
        const chunkLength = Math.min(BLOCK, size - offset);
        let cipher: Uint8Array;
        if (options.fileUri && typeof engine.mediaEncryptFileChunk === 'function') {
          cipher = await engine.mediaEncryptFileChunk(session.id, options.fileUri, offset, chunkLength);
          check(options, engine);
        } else {
          const plain = await read(offset, chunkLength); check(options, engine);
          if (plain.length !== chunkLength) throw new Error('MEDIA_SOURCE_CHANGED');
          if (typeof engine.mediaEncryptBytes === 'function') {
            cipher = await engine.mediaEncryptBytes(session.id, plain);
            check(options, engine);
          } else {
            const encoded = await engine.command<string>({ op: 'mediaEncrypt', id: session.id, data: toBase64Url(plain) });
            check(options, engine);
            cipher = fromBase64Url(encoded);
          }
        }
        if (cipher.length !== chunkLength + 16) throw new Error('INVALID_MEDIA_CHUNK');
        const limit = api.directUploadChunkLimit
          ? api.directUploadChunkLimit(id, created.chunkBytes, session.encryptedSize, queued)
          : created.chunkBytes;
        if (batchBytes + cipher.length > limit) await flush();
        batch.push(cipher); batchBytes += cipher.length;
        options.onProgress?.(Math.min(size, offset + chunkLength), size);
      }
      if (batchBytes) await flush();
      await drainInFlight();
    } catch (error) {
      const pending = inFlight as Promise<void> | null;
      if (pending) await pending.catch(() => undefined);
      throw error;
    }
    if (written !== session.encryptedSize) throw new Error('MEDIA_SIZE_MISMATCH');
    const finished = await engine.command<{ sha256: string }>({ op: 'mediaFinish', id: session.id }); check(options, engine);
    if (!/^[a-f0-9]{64}$/.test(finished.sha256)) throw new Error('INVALID_MEDIA_HASH');
    return { id, sha256: finished.sha256, headerSha256: session.headerSha256 };
  } catch (error) {
    if (id) { const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 3000);
      try { await api.request('DELETE', '/media/' + id, undefined, { signal: controller.signal }); } catch { }
      finally { clearTimeout(timer); } }
    throw error;
  } finally { await engine.command({ op: 'mediaClose', id: session.id }).catch(() => undefined); }
}
async function range(api: NativeMediaApi, engine: NativeEnginePort, id: string, start: number, end: number,
  total: number | undefined, options: NativeMediaOptions, progress?: (bytes: number) => void): Promise<{ bytes: Uint8Array; total: number }> {
  check(options, engine);
  const consume = async (response: Response, onByteProgress?: (bytes: number) => void) => {
    check(options, engine);
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (response.status !== 206 || !match || Number(match[1]) !== start || Number(match[2]) !== end
      || !Number.isSafeInteger(Number(match[3])) || Number(match[3]) > MAX_MEDIA_OBJECT_BYTES
      || (total !== undefined && Number(match[3]) !== total)) {
      await response.body?.cancel(); throw new Error('INVALID_MEDIA_RANGE');
    }
    const needed = end - start + 1, reader = response.body?.getReader?.();
    let bytes: Uint8Array;
    if (reader) {
      bytes = new Uint8Array(needed); let received = 0;
      try { for (;;) {
        const chunk = await reader.read(); check(options, engine);
        if (chunk.done) break;
        if (received + chunk.value.length > needed) throw new Error('INVALID_MEDIA_CHUNK');
        bytes.set(chunk.value, received); received += chunk.value.length;
        if (chunk.value.length) { onByteProgress?.(chunk.value.length); progress?.(received); }
      } if (received !== needed) throw new Error('MEDIA_INCOMPLETE'); }
      finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    } else { bytes = new Uint8Array(await response.arrayBuffer()); check(options, engine); }
    if (bytes.length !== needed) throw new Error('MEDIA_INCOMPLETE');
    return { bytes, total: Number(match[3]) };
  };
  const requestRange = `bytes=${start}-${end}`;
  return api.withMediaResponse(id, requestRange, consume, options.signal);
}
export async function openNativeMediaReader(api: NativeMediaApi | (() => NativeMediaApi), engine: NativeEnginePort,
  id: string, headerSha256: string, options: NativeMediaOptions = {}) {
  const currentApi = () => typeof api === 'function' ? api() : api;
  const first = await range(currentApi(), engine, id, 0, HEADER - 1, undefined, options);
  const session = await engine.command<MediaSession>({ op: 'mediaOpen', header: toBase64Url(first.bytes), headerSha256,
    ...(options.binding ? { binding: options.binding } : {}) });
  let closed = false;
  const blocks = new Map<number, Uint8Array>();
  const close = async () => {
    if (closed) return; closed = true;
    for (const block of blocks.values()) block.fill(0); blocks.clear();
    await engine.command({ op: 'mediaClose', id: session.id }).catch(() => undefined);
  };
  try {
    check(options, engine);
    if (!sessionValid(session) || session.encryptedSize !== first.total) throw new Error('INVALID_MEDIA_HEADER');
    if (options.binding !== undefined && session.binding !== options.binding) throw new Error('AGENT_NET_NATIVE_UPDATE_REQUIRED');
    return { size: session.size, close, async read(start: number, requestedEnd: number, write: (bytes: Uint8Array, offset: number) => Promise<void>, activity?: NativeMediaReadActivity) {
      if (closed) throw new Error('MEDIA_CLOSED'); check(options, engine);
      if (session.size === 0 && start === 0 && requestedEnd === -1) return { size: 0, start: 0, end: -1 };
      const end = Math.min(requestedEnd, session.size - 1);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= session.size) throw new Error('INVALID_MEDIA_RANGE');
      activity?.('active'); let received = 0;
      const readOptions = activity?.signal ? { ...options, signal: activity.signal } : options;
      for (let index = Math.floor(start / BLOCK); index <= Math.floor(end / BLOCK); index++) {
        const plainSize = Math.min(BLOCK, session.size - index * BLOCK), cipherStart = HEADER + index * (BLOCK + 16);
        let plain = blocks.get(index);
        if (!plain) {
          const encrypted = await range(currentApi(), engine, id, cipherStart, cipherStart + plainSize + 15, session.encryptedSize, readOptions,
            bytes => activity?.('active', received + bytes));
          const decoded = await engine.command<string>({ op: 'mediaDecrypt', id: session.id, index, data: toBase64Url(encrypted.bytes) });
          check(options, engine); if (closed) throw new Error('MEDIA_CLOSED');
          plain = fromBase64Url(decoded);
          if (plain.length !== plainSize) throw new Error('INVALID_MEDIA_CHUNK');
          const old = blocks.get(index); if (old) old.fill(0);
          blocks.set(index, plain);
          while (blocks.size > 2) { const first = blocks.keys().next().value!; blocks.get(first)!.fill(0); blocks.delete(first); }
        }
        received += plainSize + 16; activity?.('active', received);
        const from = Math.max(0, start - index * BLOCK), to = Math.min(plain.length, end - index * BLOCK + 1);
        await write(plain.slice(from, to), Math.max(start, index * BLOCK) - start); check(options, engine);
        options.onProgress?.(Math.min(end - start + 1, index * BLOCK + to - start), end - start + 1);
      }
      return { size: session.size, start, end };
    } };
  } catch (error) { await close(); throw error; }
}
export async function readNativeMedia(api: NativeMediaApi, engine: NativeEnginePort, id: string, headerSha256: string,
  write: (bytes: Uint8Array, offset: number) => Promise<void>, options: NativeMediaOptions & { start?: number; end?: number } = {},
): Promise<{ size: number; start: number; end: number }> {
  const reader = await openNativeMediaReader(api, engine, id, headerSha256, options);
  try { return await reader.read(options.start ?? 0, options.end ?? reader.size - 1, write); }
  finally { await reader.close(); }
}
