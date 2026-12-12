export async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function mimeFromHeaders(
  headers: Record<string, unknown> | undefined,
): string {
  if (!headers) return 'application/octet-stream';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-type') {
      const raw = Array.isArray(v) ? String(v[0]) : String(v);
      return raw.split(';')[0]!.trim() || 'application/octet-stream';
    }
  }
  return 'application/octet-stream';
}
