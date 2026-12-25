import { Transform, type TransformCallback } from 'node:stream';

const SYNTHETIC_STREAM_ERROR_EVENT =
  'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Server error"}}\n\n';

interface PendingToolBlock {
  rawEvents: Buffer[];
  partialJson: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findEventBoundary(buffer: Buffer, start: number): number | null {
  for (let i = start; i < buffer.length; i++) {
    const byte = buffer[i];
    if (byte === 0x0A) {
      if (i + 1 >= buffer.length) return null;
      if (buffer[i + 1] === 0x0A) return i + 2;
      if (buffer[i + 1] === 0x0D) {
        if (i + 2 >= buffer.length) return null;
        if (buffer[i + 2] === 0x0A) return i + 3;
      }
      continue;
    }
    if (byte === 0x0D) {
      if (i + 1 >= buffer.length) return null;
      if (buffer[i + 1] !== 0x0A) continue;
      if (i + 2 >= buffer.length) return null;
      if (buffer[i + 2] === 0x0A) return i + 3;
      if (buffer[i + 2] === 0x0D) {
        if (i + 3 >= buffer.length) return null;
        if (buffer[i + 3] === 0x0A) return i + 4;
      }
    }
  }
  return null;
}

function parseEventData(raw: Buffer): Record<string, unknown> | null {
  const lines = raw.toString('utf8').split(/\r\n|\r|\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5);
    dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
  }
  if (dataLines.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(dataLines.join('\n'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isCommentOnlyEvent(raw: Buffer): boolean {
  const lines = raw.toString('utf8').split(/\r\n|\r|\n/);
  return lines.some((line) => line.startsWith(':'))
    && lines.every((line) => line === '' || line.startsWith(':'));
}

function isToolUseStart(event: Record<string, unknown> | null): event is Record<string, unknown> & { index: number } {
  if (!event || event.type !== 'content_block_start' || typeof event.index !== 'number') return false;
  return isRecord(event.content_block) && event.content_block.type === 'tool_use';
}

function isCompleteToolInput(partialJson: string): boolean {
  if (partialJson.length === 0) return true;
  try {
    JSON.parse(partialJson);
    return true;
  } catch {
    return false;
  }
}

class UnparsedToolInputStreamSanitizer extends Transform {
  private pendingBytes: Buffer = Buffer.alloc(0);
  private readonly pendingTools = new Map<number, PendingToolBlock>();
  private interrupted = false;

  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      const buffer = this.pendingBytes.length === 0 ? chunk : Buffer.concat([this.pendingBytes, chunk]);
      let start = 0;
      while (true) {
        const boundary = findEventBoundary(buffer, start);
        if (boundary === null) break;
        this.processEvent(buffer.subarray(start, boundary));
        start = boundary;
      }
      this.pendingBytes = start < buffer.length ? Buffer.from(buffer.subarray(start)) : Buffer.alloc(0);
      callback();
    } catch (err) {
      callback(err as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      if (this.pendingBytes.length > 0) {
        const tail = this.pendingBytes;
        this.pendingBytes = Buffer.alloc(0);
        this.processEvent(tail);
      }
      if (this.pendingTools.size > 0) this.interruptWithStreamError();
      callback();
    } catch (err) {
      callback(err as Error);
    }
  }

  private flushTool(block: PendingToolBlock): void {
    for (const raw of block.rawEvents) this.push(raw);
  }

  private interruptWithStreamError(): void {
    this.pendingTools.clear();
    if (this.interrupted) return;
    this.push(SYNTHETIC_STREAM_ERROR_EVENT);
    this.interrupted = true;
  }

  private processEvent(raw: Buffer): void {
    if (this.interrupted) return;
    if (this.pendingTools.size === 0) {
      if (!raw.includes('content_block_start')) {
        this.push(raw);
        return;
      }
      const event = parseEventData(raw);
      if (isToolUseStart(event)) {
        this.pendingTools.set(event.index, {
          rawEvents: [Buffer.from(raw)],
          partialJson: '',
        });
        return;
      }
      this.push(raw);
      return;
    }

    if (isCommentOnlyEvent(raw)) {
      this.push(raw);
      return;
    }

    const event = parseEventData(raw);
    if (!event) {
      this.interruptWithStreamError();
      return;
    }

    if (isToolUseStart(event)) {
      if (this.pendingTools.has(event.index)) {
        this.interruptWithStreamError();
        return;
      }
      this.pendingTools.set(event.index, {
        rawEvents: [Buffer.from(raw)],
        partialJson: '',
      });
      return;
    }

    if (event.type === 'content_block_delta' && typeof event.index === 'number') {
      const pending = this.pendingTools.get(event.index);
      if (!pending) {
        this.push(raw);
        return;
      }
      pending.rawEvents.push(Buffer.from(raw));
      const delta = isRecord(event.delta) ? event.delta : null;
      if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        pending.partialJson += delta.partial_json;
      }
      return;
    }

    if (event.type === 'content_block_stop' && typeof event.index === 'number') {
      const pending = this.pendingTools.get(event.index);
      if (pending) {
        this.pendingTools.delete(event.index);
        if (isCompleteToolInput(pending.partialJson)) {
          this.flushTool(pending);
          this.push(raw);
        } else {
          this.interruptWithStreamError();
        }
        return;
      }
    }

    if (event.type === 'error') {
      this.pendingTools.clear();
      this.push(raw);
      this.interrupted = true;
      return;
    }

    if (event.type === 'message_delta' || event.type === 'message_stop') {
      this.interruptWithStreamError();
      return;
    }

    this.push(raw);
  }
}

export function createUnparsedToolInputStreamSanitizer(): Transform {
  return new UnparsedToolInputStreamSanitizer();
}
