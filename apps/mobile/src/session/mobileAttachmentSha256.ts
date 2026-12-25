
import { sha256 } from '@noble/hashes/sha256';
import { i18n } from '@/i18n';

export const HASH_CHUNK_BYTES = 256 * 1024;
const NON_CANCELLABLE_NATIVE_HASH_MAX_BYTES = 16 * 1024 * 1024;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE_TABLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export type MobileAttachmentChunkReader = (
  uri: string,
  position: number,
  length: number,
) => Promise<string>;

export interface MobileAttachmentFileHandle {
  offset: number | null;
  readBytes(length: number): Promise<Uint8Array>;
  close(): void;
}

export type MobileAttachmentFileOpener = (
  uri: string,
) => Promise<MobileAttachmentFileHandle> | MobileAttachmentFileHandle;

export async function sha256MobileAttachmentFile(
  uri: string,
  expectedSize: number,
  options: {
    readChunk?: MobileAttachmentChunkReader;
    openFile?: MobileAttachmentFileOpener;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  assertExpectedSize(expectedSize);
  if (!options.readChunk && !options.openFile && uri.startsWith('file://')) {
    if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
    const nativeResult = await trySha256FileNative(uri, expectedSize, options.signal);
    if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
    if (nativeResult) {
      if (nativeResult.bytesRead !== expectedSize) {
        throw new Error(i18n.t('composer.upload.incompleteRead', { expected: expectedSize, actual: nativeResult.bytesRead }));
      }
      if (/^[a-f0-9]{64}$/.test(nativeResult.sha256)) {
        return nativeResult.sha256;
      }
    }
  }
  const hash = sha256.create();
  if (!options.readChunk && (options.openFile || uri.startsWith('file://'))) {
    if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
    const handle = options.openFile
      ? await options.openFile(uri)
      : await openFileHandleNative(uri);
    try {
      for (let position = 0; position < expectedSize; position += HASH_CHUNK_BYTES) {
        if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
        const length = Math.min(HASH_CHUNK_BYTES, expectedSize - position);
        handle.offset = position;
        const bytes = await handle.readBytes(length);
        if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
        if (bytes.byteLength !== length) {
          throw new Error(i18n.t('composer.upload.incompleteRead', { expected: length, actual: bytes.byteLength }));
        }
        hash.update(bytes);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
      }
      return toHex(hash.digest());
    } finally {
      try {
        handle.close();
      } catch {
      }
    }
  }
  const readChunk = options.readChunk ?? readFileChunkBase64;
  for (let position = 0; position < expectedSize; position += HASH_CHUNK_BYTES) {
    if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
    const length = Math.min(HASH_CHUNK_BYTES, expectedSize - position);
    const encoded = await readChunk(uri, position, length);
    if (options.signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
    const bytes = decodeBase64(encoded);
    if (bytes.byteLength !== length) {
      throw new Error(i18n.t('composer.upload.incompleteRead', { expected: length, actual: bytes.byteLength }));
    }
    hash.update(bytes);
  }
  return toHex(hash.digest());
}
export async function sha256MobileAttachmentBody(
  body: BodyInit,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<string> {
  assertExpectedSize(expectedSize);
  const hash = sha256.create();
  let seen = 0;

  if (body instanceof Blob) {
    for (let position = 0; position < body.size; position += HASH_CHUNK_BYTES) {
      if (signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
      const bytes = new Uint8Array(
        await body.slice(position, position + HASH_CHUNK_BYTES).arrayBuffer(),
      );
      seen += bytes.byteLength;
      hash.update(bytes);
    }
  } else if (body instanceof ArrayBuffer) {
    const bytes = new Uint8Array(body);
    seen = bytes.byteLength;
    hash.update(bytes);
  } else if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    seen = bytes.byteLength;
    hash.update(bytes);
  } else if (typeof body === 'string') {
    const bytes = utf8Bytes(body);
    seen = bytes.byteLength;
    hash.update(bytes);
  } else {
    throw new Error(i18n.t('composer.upload.integrityUnavailable'));
  }

  if (seen !== expectedSize) {
    throw new Error(i18n.t('composer.upload.sizeChanged', { expected: expectedSize, actual: seen }));
  }
  return toHex(hash.digest());
}

function matchesNativeErrorCode(error: unknown, expected: string): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  return code === expected || message.includes(expected);
}

async function loadAgentNetNative(): Promise<typeof import('../../modules/cindy-agent-net/src').agentNetNative | null> {
  try {
    const { agentNetNative } = await import('../../modules/cindy-agent-net/src');
    return agentNetNative ?? null;
  } catch {
    return null;
  }
}

async function trySha256FileNative(
  uri: string,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytesRead: number } | null> {
  const agentNetNative = await loadAgentNetNative();
  if (!agentNetNative) return null;
  if (typeof agentNetNative?.beginSha256File === 'function'
    && typeof agentNetNative?.sha256FileCancellable === 'function'
    && typeof agentNetNative?.cancelSha256File === 'function') {
    if (signal?.aborted) throw new Error(i18n.t('composer.upload.cancelled'));
    let taskId: string;
    try {
      taskId = agentNetNative.beginSha256File();
    } catch (error) {
      if (signal?.aborted || matchesNativeErrorCode(error, 'AGENT_NET_HASH_CANCELLED')) {
        throw new Error(i18n.t('composer.upload.cancelled'));
      }
      throw error;
    }
    const cancelNative = () => {
      try {
        agentNetNative.cancelSha256File?.(taskId);
      } catch {
      }
    };
    signal?.addEventListener('abort', cancelNative, { once: true });
    let started = false;
    try {
      if (signal?.aborted) {
        cancelNative();
        throw new Error(i18n.t('composer.upload.cancelled'));
      }
      const pending = agentNetNative.sha256FileCancellable(taskId, uri, expectedSize);
      started = true;
      return await pending;
    } catch (error) {
      if (!started) cancelNative();
      if (signal?.aborted || matchesNativeErrorCode(error, 'AGENT_NET_HASH_CANCELLED')) {
        throw new Error(i18n.t('composer.upload.cancelled'));
      }
      if (matchesNativeErrorCode(error, 'AGENT_NET_INVALID_FILE_SIZE')) {
        return null;
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancelNative);
    }
  }
  if (typeof agentNetNative?.sha256File !== 'function') return null;
  if (signal && expectedSize > NON_CANCELLABLE_NATIVE_HASH_MAX_BYTES) return null;
  try {
    return await agentNetNative.sha256File(uri, expectedSize);
  } catch (error) {
    if (matchesNativeErrorCode(error, 'AGENT_NET_INVALID_FILE_SIZE')) {
      return null;
    }
    throw error;
  }
}

async function openFileHandleNative(uri: string): Promise<MobileAttachmentFileHandle> {
  const { File } = await import('expo-file-system');
  return new File(uri).open();
}

async function readFileChunkBase64(uri: string, position: number, length: number): Promise<string> {
  const FileSystem = await import('expo-file-system/legacy');
  return FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
    position,
    length,
  });
}

function assertExpectedSize(size: number): void {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(i18n.t('composer.upload.invalidSize'));
  }
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function utf8Bytes(input: string): Uint8Array {
  const escaped = encodeURIComponent(input);
  const bytes: number[] = [];
  for (let index = 0; index < escaped.length; index += 1) {
    const char = escaped[index];
    if (char === '%') {
      bytes.push(Number.parseInt(escaped.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(char.charCodeAt(0));
    }
  }
  return Uint8Array.from(bytes);
}

function decodeBase64(input: string): Uint8Array {
  const clean = input.replace(/\s/g, '');
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error(i18n.t('composer.upload.invalidBase64'));
  }
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const output = new Uint8Array((clean.length / 4) * 3 - pad);
  let out = 0;
  for (let index = 0; index < clean.length; index += 4) {
    const isLast = index + 4 === clean.length;
    const c1 = decodeBase64Char(clean.charCodeAt(index));
    const c2 = decodeBase64Char(clean.charCodeAt(index + 1));
    const ch3 = clean.charCodeAt(index + 2);
    const ch4 = clean.charCodeAt(index + 3);
    const c3 = isLast && ch3 === 61 ? -1 : decodeBase64Char(ch3);
    const c4 = isLast && ch4 === 61 ? -1 : decodeBase64Char(ch4);
    if (c3 < 0 && c4 >= 0) {
      throw new Error(i18n.t('composer.upload.invalidBase64'));
    }
    output[out++] = (c1 << 2) | (c2 >> 4);
    if (c3 >= 0) output[out++] = ((c2 & 0x0f) << 4) | (c3 >> 2);
    if (c4 >= 0) output[out++] = ((c3 & 0x03) << 6) | c4;
  }
  return output;
}

function decodeBase64Char(code: number): number {
  const index = code >= 0 && code < 128 ? BASE64_DECODE_TABLE[code]! : -1;
  if (index < 0) throw new Error(i18n.t('composer.upload.invalidBase64'));
  return index;
}
