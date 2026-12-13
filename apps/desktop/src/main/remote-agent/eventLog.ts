export interface EventLogRead {
  from: number;
  cursor: number;
  data?: Buffer;
  done?: true;
}

export class EventLog {
  private chunks: Buffer[] = [];
  private baseOffset = 0;
  private endOffset = 0;
  private ended = false;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly maxUnreadBytes: number) {}

  get unreadBytes(): number {
    return this.endOffset - this.baseOffset;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  append(item: unknown): boolean {
    if (this.ended) return false;
    const line = Buffer.from(`${JSON.stringify(item)}\n`, 'utf8');
    if (this.unreadBytes + line.length > this.maxUnreadBytes) return false;
    this.chunks.push(line);
    this.endOffset += line.length;
    this.wake();
    return true;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.wake();
  }

  isValidCursor(cursor: number): boolean {
    return cursor >= 0 && cursor <= this.endOffset;
  }

  isReady(cursor: number): boolean {
    return cursor < this.endOffset || this.ended;
  }

  onChange(listener: () => void): () => void {
    this.waiters.add(listener);
    return () => this.waiters.delete(listener);
  }

  readNow(cursor: number, maxBytes: number): EventLogRead {
    if (!this.isValidCursor(cursor)) throw new Error('REMOTE_AGENT_INVALID');
    this.acknowledge(cursor);
    const from = Math.max(cursor, this.baseOffset);
    if (from === this.endOffset || maxBytes <= 0) {
      return this.ended && from === this.endOffset ? { from, cursor: from, done: true } : { from, cursor: from };
    }
    const parts: Buffer[] = [];
    let size = 0;
    for (const chunk of this.chunks) {
      if (size >= maxBytes) break;
      const take = Math.min(chunk.length, maxBytes - size);
      parts.push(take === chunk.length ? chunk : chunk.subarray(0, take));
      size += take;
    }
    const next = from + size;
    return {
      from,
      cursor: next,
      data: Buffer.concat(parts, size),
      ...(this.ended && next === this.endOffset ? { done: true as const } : {}),
    };
  }

  async read(cursor: number, maxBytes: number, waitMs: number, signal?: AbortSignal): Promise<EventLogRead> {
    if (!this.isValidCursor(cursor)) throw new Error('REMOTE_AGENT_INVALID');
    if (!this.isReady(cursor) && waitMs > 0) await waitForAny([this], waitMs, signal);
    return this.readNow(cursor, maxBytes);
  }

  private acknowledge(cursor: number): void {
    if (cursor <= this.baseOffset) return;
    let drop = cursor - this.baseOffset;
    while (drop > 0 && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (first.length <= drop) {
        this.chunks.shift();
        drop -= first.length;
        this.baseOffset += first.length;
      } else {
        this.chunks[0] = first.subarray(drop);
        this.baseOffset += drop;
        drop = 0;
      }
    }
  }

  private wake(): void {
    for (const wake of [...this.waiters]) wake();
  }
}

export function waitForAny(logs: readonly EventLog[], waitMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const unsubscribes: Array<() => void> = [];
    const done = () => {
      clearTimeout(timer);
      for (const unsubscribe of unsubscribes) unsubscribe();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    for (const log of logs) unsubscribes.push(log.onChange(done));
    signal?.addEventListener('abort', done, { once: true });
  });
}

export class LineSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(private readonly maxLineBytes: number) {}

  copyBufferedBytes(maxBytes: number): Buffer | null {
    return this.pendingBytes > maxBytes ? null : Buffer.concat(this.pending, this.pendingBytes);
  }

  push(data: Buffer): string[] {
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const index = data.indexOf(0x0a, start);
      if (index < 0) break;
      const piece = data.subarray(start, index);
      const line = this.pending.length ? Buffer.concat([...this.pending, piece]) : piece;
      this.pending = [];
      this.pendingBytes = 0;
      lines.push(line.toString('utf8'));
      start = index + 1;
    }
    if (start < data.length) {
      const rest = data.subarray(start);
      this.pendingBytes += rest.length;
      if (this.pendingBytes > this.maxLineBytes) throw new Error('REMOTE_AGENT_INVALID');
      this.pending.push(Buffer.from(rest));
    }
    return lines;
  }
}
