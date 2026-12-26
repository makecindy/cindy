import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const SHA256_UPDATE_CHUNK_BYTES = 64 * 1024;
const YIELD_SLICE_MS = 8;

export async function sha256HexChunked(bytes: Uint8Array): Promise<string> {
  const hash = createHash('sha256');
  if (bytes.byteLength <= SHA256_UPDATE_CHUNK_BYTES) {
    hash.update(bytes);
    return hash.digest('hex');
  }
  let sliceStart = performance.now();
  for (let offset = 0; offset < bytes.byteLength; offset += SHA256_UPDATE_CHUNK_BYTES) {
    hash.update(bytes.subarray(offset, Math.min(offset + SHA256_UPDATE_CHUNK_BYTES, bytes.byteLength)));
    if (performance.now() - sliceStart >= YIELD_SLICE_MS) {
      await new Promise<void>(resolve => setImmediate(resolve));
      sliceStart = performance.now();
    }
  }
  return hash.digest('hex');
}
