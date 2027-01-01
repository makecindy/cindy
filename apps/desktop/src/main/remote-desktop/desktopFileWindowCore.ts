import { createHash } from 'node:crypto';
import {
  DESKTOP_FILE_CHUNK, DESKTOP_FILE_STREAM_CHUNK, DESKTOP_FILE_WINDOW, type DesktopFileEntry,
} from '@cindy/device-link';
import { type CheckTransfer, type DesktopFileSink, type TransferActivity } from './desktopFilesCore.js';

type Block = { offset: number; length: number };

function* fileBlocks(entries: DesktopFileEntry[], start: number, size: number) {
  let base = 0;
  for (const entry of entries) {
    const end = base + (entry.size ?? 0);
    for (let offset = Math.max(base, start); offset < end; offset += size) {
      if ((offset - base) % size) throw new Error('INVALID_REQUEST');
      yield { offset, length: Math.min(size, end - offset) };
    }
    base = end;
  }
  if (start > base) throw new Error('INVALID_REQUEST');
}

export async function transferBlocks(
  entries: DesktopFileEntry[], offset: number, stream: boolean,
  check: CheckTransfer, work: (block: Block) => Promise<string | void>,
  accept: (block: Block, result: string | void) => Promise<void>,
) {
  const size = stream ? DESKTOP_FILE_STREAM_CHUNK : DESKTOP_FILE_CHUNK;
  const width = stream ? DESKTOP_FILE_WINDOW : 1;
  const blocks = fileBlocks(entries, offset, size);
  const pending: Array<Promise<{ block: Block; data: string | void } | { error: unknown }>> = [];
  try {
    while (true) {
      check();
      while (pending.length < width) {
        const next = blocks.next();
        if (next.done) break;
        const block = next.value;
        pending.push(work(block).then(data => ({ block, data }), error => ({ error })));
      }
      if (!pending.length) break;
      const result = await pending.shift()!;
      check();
      if ('error' in result) throw result.error;
      await accept(result.block, result.data);
    }
  } finally {
    await Promise.all(pending);
  }
}

export class DesktopFileReceiver {
  private readonly waiting = new Map<number, string>();
  private readonly recent = new Map<number, string>();
  private readonly plan = new Map<number, number>();
  private readonly blocks: Generator<Block>;
  private tail = Promise.resolve();
  private outstanding = 0;

  constructor(private readonly sink: DesktopFileSink) {
    this.blocks = fileBlocks(sink.entries, sink.offset, DESKTOP_FILE_STREAM_CHUNK);
    this.fill();
  }

  private fill() {
    while (this.plan.size < DESKTOP_FILE_WINDOW) {
      const next = this.blocks.next();
      if (next.done) break;
      this.plan.set(next.value.offset, next.value.length);
    }
  }

  idle() { return this.tail; }

  async write(offset: number, data: string, check: CheckTransfer, onActivity?: TransferActivity): Promise<number> {
    if (this.outstanding >= DESKTOP_FILE_WINDOW * 2) throw new Error('DESKTOP_CLIPBOARD_BUSY');
    this.outstanding++;
    const task = this.tail.then(async () => {
      check();
      const length = Buffer.byteLength(data, 'base64');
      const digest = createHash('sha256').update(data).digest('hex');
      if (offset < this.sink.offset) {
        if (this.recent.get(offset) !== digest) throw new Error('INVALID_REQUEST');
        return offset + length;
      }
      if (this.plan.get(offset) !== length || Buffer.from(data, 'base64').toString('base64') !== data ||
          (this.waiting.has(offset) && this.waiting.get(offset) !== data)) throw new Error('INVALID_REQUEST');
      const acceptedNew = !this.waiting.has(offset);
      const beforeOffset = this.sink.offset;
      if (acceptedNew) onActivity?.('pending');
      this.waiting.set(offset, data);
      while (this.waiting.has(this.sink.offset)) {
        const start = this.sink.offset;
        const bytes = this.waiting.get(start)!;
        await this.sink.write(start, bytes, check, onActivity ? () => onActivity('pending') : undefined);
        this.waiting.delete(start);
        this.plan.delete(start);
        this.recent.set(start, createHash('sha256').update(bytes).digest('hex'));
        if (this.recent.size > DESKTOP_FILE_WINDOW) this.recent.delete(this.recent.keys().next().value!);
        this.fill();
        check();
      }
      if (acceptedNew || this.sink.offset > beforeOffset) onActivity?.('commit');
      return offset + length;
    });
    this.tail = task.then(() => {}, () => {});
    try { return await task; }
    finally { this.outstanding--; }
  }
}
