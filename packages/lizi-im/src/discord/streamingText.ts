import { createSingleFlightFlusher, type SingleFlightFlusher } from '../streamingFlush.js';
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
  private done = false;
  private extraImageAbsPaths: string[] = [];
  private readonly flusher: SingleFlightFlusher;

  private constructor(
    messageId: string,
    private readonly deps: Parameters<typeof startStreaming>[0],
  ) {
    this.messageId = messageId;
    this.flusher = createSingleFlightFlusher({
      throttleMs: UPDATE_THROTTLE_MS,
      isActive: () => !this.done,
      hasChanges: () =>
        this.buffer !== this.flushed &&
        this.buffer.trim().length > 0 &&
        this.buffer.length <= INTERMEDIATE_EDIT_LIMIT,
      run: () => this.flushIntermediate(),
    });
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
    this.flusher.markDirty();
  }

  replace(fullText: string): void {
    if (this.done) return;
    this.buffer = fullText;
    this.flusher.markDirty();
  }

  addExtraImageAbsPath(absPath: string): void {
    if (this.done || !absPath || this.extraImageAbsPaths.includes(absPath)) return;
    this.extraImageAbsPaths.push(absPath);
  }

  close(): void {
    this.done = true;
    this.flusher.cancel();
  }

  async finalize(finalText: string): Promise<void> {
    if (this.done) return;
    this.done = true;
    const draining = this.flusher.drain();
    if (draining) await draining;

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

  private async flushIntermediate(): Promise<void> {
    const next = this.buffer;
    await this.deps.edit(this.messageId, next);
    this.flushed = next;
  }
}
