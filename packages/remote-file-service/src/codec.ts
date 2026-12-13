import { StringDecoder } from 'node:string_decoder';

export interface NdjsonLineDecoderOptions {
  onCorruptLine?: (line: string, error: Error) => void;
}

const MAX_BUFFER_CHARS = 16 * 1024 * 1024;
const FRAGMENT_BATCH_SIZE = 1024;

export class NdjsonLineDecoder {
  private readonly blocks: string[] = [];
  private readonly fragments: string[] = [];
  private pendingChars = 0;
  private readonly decoder = new StringDecoder('utf8');
  private readonly onCorruptLine?: (line: string, error: Error) => void;

  constructor(opts: NdjsonLineDecoderOptions = {}) {
    this.onCorruptLine = opts.onCorruptLine;
  }

  private appendFragment(text: string): void {
    this.pendingChars += text.length;
    this.fragments.push(text);
    if (this.fragments.length === FRAGMENT_BATCH_SIZE) {
      this.blocks.push(this.fragments.join(''));
      this.fragments.length = 0;
    }
  }

  private finishLine(tail: string): string {
    if (!this.pendingChars) return tail;
    this.fragments.push(tail);
    const last = this.fragments.join('');
    if (this.blocks.length) this.blocks.push(last);
    const line = this.blocks.length ? this.blocks.join('') : last;
    this.clearPending();
    return line;
  }

  private clearPending(): void {
    this.blocks.length = 0;
    this.fragments.length = 0;
    this.pendingChars = 0;
  }

  push(chunk: string | Buffer): unknown[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const length = this.pendingChars + text.length;
    if (length > MAX_BUFFER_CHARS) {
      let preview = '';
      for (const part of [...this.blocks, ...this.fragments, text]) {
        preview += part.slice(0, 200 - preview.length);
        if (preview.length === 200) break;
      }
      this.clearPending();
      this.onCorruptLine?.(
        `${preview}…(${length} chars)`,
        new Error(`ndjson buffer exceeded ${MAX_BUFFER_CHARS} chars without newline`),
      );
      return [];
    }
    const out: unknown[] = [];
    let start = 0;
    let idx: number;
    while ((idx = text.indexOf('\n', start)) >= 0) {
      const raw = this.finishLine(text.slice(start, idx));
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      start = idx + 1;
      if (line.trim() === '') continue;
      try {
        out.push(JSON.parse(line));
      } catch (err) {
        this.onCorruptLine?.(line, err as Error);
      }
    }
    if (start < text.length) this.appendFragment(text.slice(start));
    return out;
  }
}

export function encodeNdjsonFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
