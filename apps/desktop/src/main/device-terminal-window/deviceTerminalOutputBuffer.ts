export class DeviceTerminalOutputBuffer {
  private chunks: string[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(chunk: string): void {
    if (!chunk || this.maxBytes <= 0) return;
    const size = Buffer.byteLength(chunk);
    if (size >= this.maxBytes) {
      const trimmed = trimHeadToBytes(chunk, this.maxBytes);
      this.chunks = [trimmed];
      this.totalBytes = Buffer.byteLength(trimmed);
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += size;
    while (this.chunks.length > 1 && this.totalBytes - Buffer.byteLength(this.chunks[0]!) >= this.maxBytes) {
      this.totalBytes -= Buffer.byteLength(this.chunks.shift()!);
    }
    if (this.totalBytes > this.maxBytes) {
      const head = this.chunks[0]!;
      const keep = Buffer.byteLength(head) - (this.totalBytes - this.maxBytes);
      const trimmed = trimHeadToBytes(head, keep);
      this.chunks[0] = trimmed;
      this.totalBytes -= Buffer.byteLength(head) - Buffer.byteLength(trimmed);
    }
  }

  snapshot(): string {
    return this.chunks.join('');
  }

  size(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

function trimHeadToBytes(chunk: string, maxBytes: number): string {
  let bytes = Buffer.byteLength(chunk);
  let index = 0;
  while (bytes > maxBytes && index < chunk.length) {
    const code = chunk.codePointAt(index)!;
    const step = code > 0xffff ? 2 : 1;
    bytes -= Buffer.byteLength(chunk.slice(index, index + step));
    index += step;
  }
  return chunk.slice(index);
}
