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
    return filterTerminalReplay(this.chunks.join(''));
  }

  size(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

const CSI_FINAL_MIN = 0x40;
const CSI_FINAL_MAX = 0x7e;

export function filterTerminalReplay(input: string): string {
  let output = '';
  let index = 0;
  while (index < input.length) {
    const char = input[index]!;
    if (char !== '\u001b') {
      output += char;
      index += 1;
      continue;
    }
    const next = input[index + 1];
    if (next === undefined) break;
    if (next === '[') {
      let end = index + 2;
      while (end < input.length) {
        const code = input.charCodeAt(end);
        if (code >= CSI_FINAL_MIN && code <= CSI_FINAL_MAX) break;
        if (code < 0x20 || code > 0x3f) {
          end = -1;
          break;
        }
        end += 1;
      }
      if (end === -1) {
        output += input.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (end >= input.length) break;
      const params = input.slice(index + 2, end);
      if (!isQueryCsi(params, input[end]!)) output += input.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (next === ']') {
      const terminator = findOscTerminator(input, index + 2);
      if (!terminator) break;
      if (!isStripOsc(input.slice(index + 2, terminator.start))) output += input.slice(index, terminator.end);
      index = terminator.end;
      continue;
    }
    if (next === 'P' || next === '_' || next === '^' || next === 'X') {
      const end = findStTerminator(input, index + 2);
      if (end === -1) break;
      index = end;
      continue;
    }
    if (next === 'Z') {
      index += 2;
      continue;
    }
    output += input.slice(index, index + 2);
    index += 2;
  }
  return output;
}

function isQueryCsi(params: string, final: string): boolean {
  if (final === 'c' || final === 'n') return true;
  if (final === 'p' && params.endsWith('$')) return true;
  return final === 'q' && params.startsWith('>');
}

function isStripOsc(body: string): boolean {
  return /^52(?:;|$)/.test(body) || body.endsWith(';?');
}

function findOscTerminator(input: string, start: number): { start: number; end: number } | null {
  for (let index = start; index < input.length; index += 1) {
    const char = input[index]!;
    if (char === '\u0007') return { start: index, end: index + 1 };
    if (char === '\u001b' && input[index + 1] === '\\') return { start: index, end: index + 2 };
  }
  return null;
}

function findStTerminator(input: string, start: number): number {
  for (let index = start; index < input.length - 1; index += 1) {
    if (input[index] === '\u001b' && input[index + 1] === '\\') return index + 2;
  }
  return -1;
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
