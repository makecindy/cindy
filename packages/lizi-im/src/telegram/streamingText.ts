import type { StreamingReplaceOptions, StreamingTextHandle } from '../types.js';
import {
  createTelegramMessageLifecycle,
  type TelegramFinalIntent,
  type TelegramMessageLifecycle,
} from './messageLifecycle.js';
import {
  isTelegramProgressFrameSilent,
  NO_REPLY_SENTINEL,
  TELEGRAM_PROGRESS_FRAME_MAX_CHARS,
} from './progressFrame.js';

export { NO_REPLY_SENTINEL };

export const TELEGRAM_UPDATE_THROTTLE_MS = 1500;
const IMAGE_ONLY_PLACEHOLDER = '🖼️';

function isNoReply(text: string): boolean {
  return text.trim() === NO_REPLY_SENTINEL;
}

export class TelegramFinalUnconfirmedError extends Error {
  readonly name = 'TelegramFinalUnconfirmedError';
  constructor(
    readonly firstChunkConfirmed: boolean,
    readonly unconfirmedChunks: readonly number[],
  ) {
    super(
      `telegram final delivery unconfirmed: firstChunk=${firstChunkConfirmed ? 'confirmed' : 'unconfirmed'}` +
        `${unconfirmedChunks.length > 0 ? `, chunks=[${unconfirmedChunks.join(',')}]` : ''}` +
        ' (content may already be delivered; do not resend)',
    );
  }
}

function isDefiniteRejection(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { errorCode?: unknown }).errorCode;
  if (typeof code !== 'number') return false;
  return code >= 400 && code < 500;
}

export interface TelegramProgressDeps {
  send: (markdown: string) => Promise<string>;
  edit: (messageId: string, markdown: string) => Promise<void>;
}

export interface TelegramStreamingDeps extends TelegramProgressDeps {
  repost?: (markdown: string) => Promise<string>;
  uploadImages: (
    messageId: string,
    imageUrls: string[],
    opts?: { startIndex?: number; onProgress?: (deliveredCount: number) => void },
  ) => Promise<void>;
  chunk: (text: string) => string[];
  extractImageUrls: (markdown: string) => string[];
  sendFinal?: (markdown: string, reuseReplyTarget: boolean) => Promise<string | null>;
  sendFinalChunk?: (markdown: string, part: number, reuseReplyTarget?: boolean) => Promise<string>;
  deleteMessage?: (messageId: string) => Promise<void>;
}

export function startTelegramStreaming(
  deps: TelegramStreamingDeps,
  initial?: string,
): Promise<StreamingTextHandle> {
  return TelegramStreamingTextHandle.create(deps, initial);
}

export interface TelegramProgressCarrier {
  readonly messageId: string;
  replace(fullText: string, options?: StreamingReplaceOptions): void;
  flush(): Promise<void>;
  close(): void;
}

export function startTelegramProgressCarrier(deps: TelegramProgressDeps): TelegramProgressCarrier {
  const handle = TelegramStreamingTextHandle.createProgressOnly(deps);
  return {
    get messageId() {
      return handle.messageId;
    },
    replace: (fullText, options) => handle.replace(fullText, options),
    flush: () => handle.flush(),
    close: () => handle.close(),
  };
}

export interface TelegramTurnCarrier extends TelegramProgressCarrier {
  finalize(finalText: string): Promise<void>;
}

export function startTelegramTurnCarrier(deps: TelegramStreamingDeps): TelegramTurnCarrier {
  const handle = TelegramStreamingTextHandle.createWithDeps(deps);
  return {
    get messageId() {
      return handle.messageId;
    },
    replace: (fullText, options) => handle.replace(fullText, options),
    flush: () => handle.flush(),
    close: () => handle.close(),
    finalize: (finalText) => handle.finalize(finalText),
  };
}

function finalUnsupported(): never {
  throw new Error('telegram progress carrier does not publish finals');
}

class TelegramStreamingTextHandle implements StreamingTextHandle {
  private buffer = '';
  private flushed = '';
  private plan: StreamingReplaceOptions['plan'];
  private flushedPlan = false;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private done = false;
  private finalizing: Promise<void> | null = null;
  private deliveredChunks = 0;
  private deliveredImages = 0;
  private firstChunkConfirmed = false;
  private readonly unconfirmedChunks = new Set<number>();
  private carrierMessageId: string | null = null;
  private readonly lifecycle: TelegramMessageLifecycle;
  private extraImageAbsPaths: string[] = [];
  private messageIdValue = '';

  private constructor(
    private readonly deps: TelegramStreamingDeps,
    lifecycle: TelegramMessageLifecycle,
  ) {
    this.lifecycle = lifecycle;
  }

  get messageId(): string {
    return this.messageIdValue;
  }

  static createProgressOnly(deps: TelegramProgressDeps): TelegramStreamingTextHandle {
    return TelegramStreamingTextHandle.createWithDeps({
      send: deps.send,
      edit: deps.edit,
      chunk: finalUnsupported,
      extractImageUrls: finalUnsupported,
      uploadImages: finalUnsupported,
    });
  }

  static createWithDeps(deps: TelegramStreamingDeps): TelegramStreamingTextHandle {
    return new TelegramStreamingTextHandle(deps, createTelegramMessageLifecycle());
  }

  static async create(
    deps: TelegramStreamingDeps,
    initial?: string,
  ): Promise<TelegramStreamingTextHandle> {
    const handle = new TelegramStreamingTextHandle(deps, createTelegramMessageLifecycle());
    if (initial !== undefined && initial.trim() !== '' && initial !== '…') {
      handle.lifecycle.acceptProgress();
      handle.messageIdValue = await deps.send(initial);
      handle.flushed = initial;
      handle.buffer = initial;
    }
    return handle;
  }

  append(delta: string): void {
    if (this.done || !this.lifecycle.acceptProgress()) return;
    this.buffer += delta;
    this.scheduleFlush();
  }

  replace(fullText: string, options?: StreamingReplaceOptions): void {
    if (this.done || !this.lifecycle.acceptProgress()) return;
    this.buffer = fullText;
    this.plan = options?.plan;
    this.scheduleFlush();
  }

  addExtraImageAbsPath(absPath: string): void {
    if (this.done || !absPath || this.extraImageAbsPaths.includes(absPath)) return;
    this.extraImageAbsPaths.push(absPath);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.lifecycle.cancel();
    this.clearPending();
  }

  async flush(): Promise<void> {
    if (this.done) return;
    this.clearPending();
    await this.flushIntermediate();
  }

  async finalize(finalText: string): Promise<void> {
    if (this.finalizing) return this.finalizing;
    if (this.lifecycle.phase === 'final-sent' || this.lifecycle.phase === 'complete') return;
    const intent = this.lifecycle.beginFinal();
    if (!intent) return;
    this.done = true;
    this.clearPending();
    this.finalizing = this.finalizeOnce(finalText, intent).finally(() => {
      this.finalizing = null;
    });
    return this.finalizing;
  }

  private async sendFinalTracked(
    finalText: string,
    reuseReplyTarget: boolean,
    chunkCount: number,
  ): Promise<string | null> {
    try {
      return await this.deps.sendFinal!(finalText, reuseReplyTarget);
    } catch (err) {
      if (!isDefiniteRejection(err)) {
        this.deliveredChunks = chunkCount;
        this.unconfirmedChunks.add(0);
      }
      throw err;
    }
  }

  private async finalizeOnce(finalText: string, intent: TelegramFinalIntent): Promise<void> {
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
      }
    }

    this.carrierMessageId ??= this.messageIdValue;
    const staleMessageId = this.carrierMessageId;
    const imageUrls = this.deps.extractImageUrls(finalText);
    const chunks = this.deps.chunk(finalText);
    const firstChunk = chunks[0] ?? '';
    const seed =
      firstChunk.trim().length > 0
        ? firstChunk
        : imageUrls.length > 0 || this.extraImageAbsPaths.length > 0
          ? IMAGE_ONLY_PLACEHOLDER
          : '';
    if (isNoReply(finalText) || seed === '') {
      this.lifecycle.cancel();
      if (staleMessageId) {
        try {
          await this.deps.deleteMessage?.(staleMessageId);
        } catch {
        }
      }
      return;
    }

    try {
      if (this.deliveredChunks === 0) {
        const markFirstChunk = (messageId: string, text: string, chunkCount: number): void => {
          this.messageIdValue = messageId;
          this.flushed = text;
          this.deliveredChunks = chunkCount;
          this.firstChunkConfirmed = true;
          this.unconfirmedChunks.delete(0);
        };
        const sendFirstChunk = async (
          attempt: () => Promise<string>,
          text: string,
          chunkCount: number,
        ): Promise<void> => {
          try {
            markFirstChunk(await attempt(), text, chunkCount);
          } catch (err) {
            if (!isDefiniteRejection(err)) {
              this.deliveredChunks = chunkCount;
              this.unconfirmedChunks.add(0);
            }
            throw err;
          }
        };

        const richEligible =
          imageUrls.length === 0 && this.extraImageAbsPaths.length === 0 && this.deps.sendFinal;
        const richMessageId = richEligible
          ? await this.sendFinalTracked(finalText, staleMessageId !== '', chunks.length)
          : null;
        if (richMessageId) {
          markFirstChunk(richMessageId, finalText, chunks.length);
        } else {
          const sendFinalChunk = this.deps.sendFinalChunk;
          const post = sendFinalChunk
            ? (markdown: string) => sendFinalChunk(markdown, 0, staleMessageId !== '')
            : staleMessageId
              ? (this.deps.repost ?? this.deps.send)
              : this.deps.send;
          await sendFirstChunk(() => post(seed), seed, 1);
        }
      }
      while (this.deliveredChunks < chunks.length) {
        const index = this.deliveredChunks;
        const chunk = chunks[index]!;
        this.deliveredChunks += 1;
        try {
          await (this.deps.sendFinalChunk
            ? this.deps.sendFinalChunk(chunk, index, false)
            : this.deps.send(chunk));
          this.unconfirmedChunks.delete(index);
        } catch (err) {
          if (isDefiniteRejection(err)) {
            this.deliveredChunks -= 1;
          } else {
            this.unconfirmedChunks.add(index);
          }
          throw err;
        }
      }
      const allImageRefs = [
        ...imageUrls,
        ...this.extraImageAbsPaths.map((absPath) => `abs:${absPath}`),
      ];
      if (!this.firstChunkConfirmed && allImageRefs.length > 0) {
        throw new Error(
          'telegram final image upload deferred: first chunk delivery unconfirmed (no final message id)',
        );
      }
      if (this.deliveredImages < allImageRefs.length) {
        await this.deps.uploadImages(this.messageIdValue, allImageRefs, {
          startIndex: this.deliveredImages,
          onProgress: (deliveredCount) => {
            if (deliveredCount > this.deliveredImages) this.deliveredImages = deliveredCount;
          },
        });
        this.deliveredImages = allImageRefs.length;
      }
      if (!this.firstChunkConfirmed || this.unconfirmedChunks.size > 0) {
        throw new TelegramFinalUnconfirmedError(
          this.firstChunkConfirmed,
          [...this.unconfirmedChunks].sort((a, b) => a - b),
        );
      }
      this.lifecycle.markFinalSent(intent);
    } catch (err) {
      this.lifecycle.markFinalFailed(intent);
      throw err;
    }

    if (!staleMessageId) return;
    if (!this.lifecycle.beginCleanup()) return;
    try {
      await this.deps.deleteMessage?.(staleMessageId);
    } catch {
    } finally {
      this.lifecycle.finishCleanup();
    }
  }

  private scheduleFlush(): void {
    if (this.pending || this.done) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      void this.flushIntermediate();
    }, TELEGRAM_UPDATE_THROTTLE_MS);
  }

  private async flushIntermediate(): Promise<void> {
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
      }
    }
    if (this.done || !this.lifecycle.progressOpen || this.buffer === this.flushed) return;
    if (this.buffer.length > TELEGRAM_PROGRESS_FRAME_MAX_CHARS) return;
    const clearsPlan = this.buffer === '' && this.plan === null && this.flushedPlan;
    if (isTelegramProgressFrameSilent(this.buffer) && !clearsPlan) return;

    const snapshot = this.buffer;
    const hasPlan = Boolean(this.plan);
    const next = clearsPlan ? '…' : snapshot;
    this.inFlight = (async () => {
      try {
        if (!this.lifecycle.progressOpen || this.done) return;
        if (!this.messageIdValue) {
          this.messageIdValue = await this.deps.send(next);
        } else {
          await this.deps.edit(this.messageIdValue, next);
        }
        this.flushed = snapshot;
        this.flushedPlan = hasPlan;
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
