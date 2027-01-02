export interface CaptureMetadata {
  jpeg?: string | Uint8Array<ArrayBuffer>;
  cursor?: unknown;
  same?: unknown;
  change?: unknown;
  binary?: unknown;
  pacedFps?: unknown;
}

export class MacCaptureReply {
  private readonly chunks: Buffer[] = [];
  private headerBytes = 0;
  private payload?: Uint8Array<ArrayBuffer>;
  private offset = 0;
  private metadata?: CaptureMetadata;

  constructor(private readonly limit: number) {}

  get remainingBytes(): number {
    return (this.payload?.length ?? 0) - this.offset;
  }

  push(chunk: Buffer): CaptureMetadata | undefined {
    if (!this.payload) {
      const end = chunk.indexOf(0x0a);
      const header = end === -1 ? chunk : chunk.subarray(0, end);
      this.headerBytes += header.length;
      if (this.headerBytes > 166_664) throw new Error('INVALID_CURSOR_FRAME');
      this.chunks.push(header);
      if (end === -1) return;
      const value = JSON.parse(Buffer.concat(this.chunks, this.headerBytes).toString('utf8'));
      chunk = chunk.subarray(end + 1);
      if (value.same === true) {
        if (value.bytes !== undefined || chunk.length) throw new Error('INVALID_CURSOR_FRAME');
        return { same: true, cursor: value.cursor };
      }
      if (!Number.isSafeInteger(value.bytes) || value.bytes < 4 || value.bytes > this.limit)
        throw new Error('INVALID_CURSOR_FRAME');
      this.metadata = { cursor: value.cursor, change: value.change, pacedFps: value.pacedFps };
      this.payload = new Uint8Array(value.bytes);
    }
    const jpeg = this.payload;
    if (this.offset + chunk.length > jpeg.length) throw new Error('INVALID_CURSOR_FRAME');
    jpeg.set(chunk, this.offset);
    this.offset += chunk.length;
    if (this.offset < jpeg.length) return;
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg.at(-2) !== 0xff || jpeg.at(-1) !== 0xd9)
      throw new Error('INVALID_CURSOR_FRAME');
    return { ...this.metadata, jpeg };
  }
}
