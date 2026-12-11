import type { StreamingTextHandle } from '../types.js';
import type { chunkDiscordFinalText } from './chunk.js';
import type { markdownToDiscord } from './markdown.js';

export const UPDATE_THROTTLE_MS = 1300;
const INTERMEDIATE_EDIT_LIMIT = 1900;
const IMAGE_ONLY_PLACEHOLDER = '🖼️';

export function startStreaming(
  deps: {
    send: (text: string) => Promise<string>;
    edit: (messageId: string, text: string) => Promise<void>;
    remove: (messageId: string) => Promise<void>;
    markdownToDiscord: typeof markdownToDiscord;
    chunk: typeof chunkDiscordFinalText;
    resolveImageUrl?: (url: string) => string;
    uploadImages: (messageId: string, absPaths: string[]) => Promise<void>;
  },
  initial?: string,
): Promise<StreamingTextHandle> {
  return DiscordStreamingTextHandle.create(deps, initial);
}

class DiscordStreamingTextHandle implements StreamingTextHandle {
  readonly messageId: string;

  private buffer = '';
  private flushed = '';
  private pending: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private done = false;
  private extraImageAbsPaths: string[] = [];

  private constructor(
    messageId: string,
    private readonly deps: Parameters<typeof startStreaming>[0],
  ) {
    this.messageId = messageId;
  }

  static async create(
    deps: Parameters<typeof startStreaming>[0],
    initial?: string,
  ): Promise<DiscordStreamingTextHandle> {
    const messageId = await deps.send(initial ?? '…');
    return new DiscordStreamingTextHandle(messageId, deps);
  }

  append(delta: string): void {
    if (this.done) return;
    this.buffer += delta;
    this.scheduleFlush();
  }

  replace(fullText: string): void {
    if (this.done) return;
    this.buffer = fullText;
    this.scheduleFlush();
  }

  addExtraImageAbsPath(absPath: string): void {
    if (this.done || !absPath || this.extraImageAbsPaths.includes(absPath)) return;
    this.extraImageAbsPaths.push(absPath);
  }

  close(): void {
    this.done = true;
    this.clearPending();
  }

  async finalize(finalText: string): Promise<void> {
    if (this.done) return;
    this.done = true;
    this.clearPending();
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
      }
    }

    const imageAbsPaths = [...this.extraImageAbsPaths];
    const seenAbsPaths = new Set(imageAbsPaths);
    const { text, imageUrls } = this.deps.markdownToDiscord(finalText);
    for (const url of imageUrls) {
      if (!this.deps.resolveImageUrl) continue;
      try {
        const absPath = this.deps.resolveImageUrl(url);
        if (seenAbsPaths.has(absPath)) continue;
        seenAbsPaths.add(absPath);
        imageAbsPaths.push(absPath);
      } catch {
      }
    }

    const [firstChunk, ...remainingChunks] = this.deps.chunk(text);
    if (firstChunk !== undefined) {
      await this.settleFirstMessage(firstChunk);
    } else if (imageAbsPaths.length > 0) {
      await this.settleFirstMessage(IMAGE_ONLY_PLACEHOLDER);
    } else {
      await this.deps.remove(this.messageId);
      return;
    }
    for (const chunk of remainingChunks) {
      await this.deps.send(chunk);
    }

    if (imageAbsPaths.length > 0) {
      await this.deps.uploadImages(this.messageId, imageAbsPaths);
    }
  }

  private async settleFirstMessage(text: string): Promise<void> {
    try {
      await this.deps.edit(this.messageId, text);
    } catch {
      await this.deps.send(text);
      await this.deps.remove(this.messageId).catch(() => undefined);
    }
  }

  private scheduleFlush(): void {
    if (this.pending || this.done) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      void this.flushIntermediate();
    }, UPDATE_THROTTLE_MS);
  }

  private async flushIntermediate(): Promise<void> {
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
      }
    }
    if (this.done || this.buffer === this.flushed) return;
    if (!this.buffer.trim()) return;
    if (this.buffer.length > INTERMEDIATE_EDIT_LIMIT) return;

    const next = this.buffer;
    this.inFlight = (async () => {
      try {
        await this.deps.edit(this.messageId, next);
        this.flushed = next;
      } catch {
      } finally {
        this.inFlight = null;
      }
    })();
    await this.inFlight;
  }

  private clearPending(): void {
    if (!this.pending) return;
    clearTimeout(this.pending);
    this.pending = null;
  }
}
