const BASE64_CHUNK = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pipeThrough(
  input: Uint8Array,
  transform: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const stream = new Blob([input as BlobPart]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gzipTextToBase64(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const gz = await pipeThrough(bytes, new CompressionStream('gzip'));
  return bytesToBase64(gz);
}

export async function gunzipBase64ToText(b64: string, maxBytes?: number): Promise<string> {
  const gz = base64ToBytes(b64);
  const transform = new DecompressionStream('gzip');
  if (maxBytes === undefined) return new TextDecoder().decode(await pipeThrough(gz, transform));
  const reader = new Blob([gz as BlobPart]).stream().pipeThrough(transform).getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Decompressed data exceeds its size limit');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    return chunks.join('') + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
