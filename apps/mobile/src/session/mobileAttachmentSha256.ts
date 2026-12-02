
import { sha256 } from '@noble/hashes/sha256';
import { i18n } from '@/i18n';

const HASH_CHUNK_BYTES = 1024 * 1024;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE_TABLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/** 可注入的分块文件读取器；返回指定字节区间的 base64。 */
export type MobileAttachmentChunkReader = (
  uri: string,
  position: number,
  length: number,
) => Promise<string>;

/** 与 expo-file-system FileHandle 对齐的最小分块二进制句柄接口。 */
export interface MobileAttachmentFileHandle {
  offset: number | null;
  readBytes(length: number): Promise<Uint8Array>;
  close(): void;
}

/** 可注入的文件句柄打开器（默认走 expo-file-system File.open 直读字节）。 */
export type MobileAttachmentFileOpener = (
  uri: string,
) => Promise<MobileAttachmentFileHandle> | MobileAttachmentFileHandle;

/**
 * 以固定大小分块计算本地文件 SHA-256，避免把完整附件加载进 Hermes 堆。
 * 本地 file:// 默认经 expo-file-system FileHandle.readBytes 直读字节，绕过 Base64 编解码与重复开关句柄；
 * 调用方注入 readChunk 或传入非 file:// URI 时走兼容分块读取路径。
 */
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
      }
      return toHex(hash.digest());
    } finally {
      try {
        handle.close();
      } catch {
        // 句柄关闭失败不掩盖已产出的摘要或真实读取异常。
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
/** 对内存上传 body 分块计算同语义摘要。 */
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

async function openFileHandleNative(uri: string): Promise<MobileAttachmentFileHandle> {
  const { File } = await import('expo-file-system');
  return new File(uri).open();
}

async function readFileChunkBase64(uri: string, position: number, length: number): Promise<string> {
  const FileSystem = await import('expo-file-system/legacy');
  // Expo legacy readAsStringAsync defines position/length in raw file bytes, even when Base64 is returned.
  // The decoded-length check above also guards adapters with different offset semantics.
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

/** Hermes 兼容的 UTF-8 编码，避免附件上传依赖 TextEncoder 全局对象。 */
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
