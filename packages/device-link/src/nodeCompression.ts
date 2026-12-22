import { performance } from 'node:perf_hooks';
import { deflateRawSync, gunzip, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';

export interface CompressionStats {
  originalBytes: number;
  gzipBytes: number;
  wireBytes: number;
  compressionMs: number;
}

function result(input: Buffer, compressed: Buffer, started: number, base64: boolean) {
  const stats: CompressionStats = {
    originalBytes: input.length,
    gzipBytes: compressed.length,
    wireBytes: base64 ? 4 * Math.ceil(compressed.length / 3) : compressed.length,
    compressionMs: performance.now() - started,
  };
  return { compressed, stats };
}

export function compressGzipSync(input: Buffer, level: number, base64 = false) {
  const started = performance.now();
  return result(input, gzipSync(input, { level }), started, base64);
}

function assertValidMaxChars(maxChars: number): void {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    throw new RangeError('invalid maxChars limit');
  }
}

export function gunzipBase64TextBounded(base64: string, maxChars: number): string {
  assertValidMaxChars(maxChars);
  const text = gunzipSync(Buffer.from(base64, 'base64'), { maxOutputLength: maxChars * 3 }).toString('utf8');
  if (text.length > maxChars) throw new RangeError('decompressed text exceeds limit');
  return text;
}

export function gunzipBase64TextBoundedAsync(base64: string, maxChars: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let compressed: Buffer;
    try {
      assertValidMaxChars(maxChars);
      compressed = Buffer.from(base64, 'base64');
    } catch (error) {
      reject(error);
      return;
    }
    gunzip(compressed, { maxOutputLength: maxChars * 3 }, (error, output) => {
      if (error) {
        reject(error);
        return;
      }
      try {
        const text = output.toString('utf8');
        if (text.length > maxChars) {
          reject(new RangeError('decompressed text exceeds limit'));
          return;
        }
        resolve(text);
      } catch (decodeError) {
        reject(decodeError);
      }
    });
  });
}

export function deflateRawBase64Sync(text: string, level: number, dictionary: string) {
  const started = performance.now();
  const input = Buffer.from(text, 'utf8');
  return result(input, deflateRawSync(input, { level, dictionary: dictionaryBytes(dictionary) }), started, true);
}

export function inflateRawBase64TextBounded(base64: string, maxChars: number, dictionary: string): string {
  assertValidMaxChars(maxChars);
  const text = inflateRawSync(Buffer.from(base64, 'base64'), {
    dictionary: dictionaryBytes(dictionary),
    maxOutputLength: maxChars * 3,
  }).toString('utf8');
  if (text.length > maxChars) throw new RangeError('decompressed text exceeds limit');
  return text;
}

const dictionaries = new Map<string, Buffer>();
function dictionaryBytes(dictionary: string): Buffer {
  let bytes = dictionaries.get(dictionary);
  if (!bytes) {
    bytes = Buffer.from(dictionary, 'latin1');
    if (dictionaries.size >= 4) dictionaries.clear();
    dictionaries.set(dictionary, bytes);
  }
  return bytes;
}
