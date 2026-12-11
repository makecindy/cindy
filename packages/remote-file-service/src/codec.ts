import { StringDecoder } from 'node:string_decoder';

export interface NdjsonLineDecoderOptions {
  onCorruptLine?: (line: string, error: Error) => void;
}

const MAX_BUFFER_CHARS = 16 * 1024 * 1024;

export class NdjsonLineDecoder {
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly onCorruptLine?: (line: string, error: Error) => void;

  constructor(opts: NdjsonLineDecoderOptions = {}) {
    this.onCorruptLine = opts.onCorruptLine;
  }

  push(chunk: string | Buffer): unknown[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      const dropped = this.buffer;
      this.buffer = '';
      this.onCorruptLine?.(
        `${dropped.slice(0, 200)}…(${dropped.length} chars)`,
        new Error(`ndjson buffer exceeded ${MAX_BUFFER_CHARS} chars without newline`),
      );
      return [];
    }
    const out: unknown[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim() === '') continue;
      try {
        out.push(JSON.parse(line));
      } catch (err) {
        this.onCorruptLine?.(line, err as Error);
      }
    }
    return out;
  }
}

export function encodeNdjsonFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
