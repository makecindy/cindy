import { createSingleFlightFlusher, type SingleFlightFlusher } from '../streamingFlush.js';
import type { StreamingReplaceOptions, StreamingTextHandle } from '../types.js';
import {
  createTelegramMessageLifecycle,
  type TelegramFinalIntent,
  type TelegramMessageLifecycle,
} from './messageLifecycle.js';
import { isTelegramRateLimited, telegramRateLimitWaitMs } from './outboundPolicy.js';
import {
  isTelegramProgressFrameSilent,
  NO_REPLY_SENTINEL,
  TELEGRAM_PROGRESS_FRAME_MAX_CHARS,
} from './progressFrame.js';

export { NO_REPLY_SENTINEL };

export const TELEGRAM_UPDATE_THROTTLE_MS = 1500;
export const TELEGRAM_UPDATE_INTERVAL_MAX_MS = TELEGRAM_UPDATE_THROTTLE_MS * 8;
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

export class TelegramProgressBehindError extends Error {
  readonly name = 'TelegramProgressBehindError';
  constructor(
    readonly messageId: string,
    readonly rateLimit: unknown,
  ) {
    super('telegram progress message landed with an older frame', { cause: rateLimit });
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
  readonly rateLimitedUntil: number;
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
    get rateLimitedUntil() {
      return handle.rateLimitedUntil;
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
    get rateLimitedUntil() {
      return handle.rateLimitedUntil;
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
  private updateIntervalMs = TELEGRAM_UPDATE_THROTTLE_MS;
  private nextFrameAt = 0;
  private rateLimitedUntilValue = 0;
  private rateLimitedFrame: string | null = null;
  private readonly flusher: SingleFlightFlusher;

  private constructor(
    private readonly deps: TelegramStreamingDeps,
    lifecycle: TelegramMessageLifecycle,
  ) {
    this.lifecycle = lifecycle;
    this.flusher = createSingleFlightFlusher({
      throttleMs: () => Math.max(TELEGRAM_UPDATE_THROTTLE_MS, this.nextFrameAt - Date.now()),
      isHeld: () => Date.now() < this.rateLimitedUntilValue,
      isActive: () => !this.done && this.lifecycle.progressOpen,
      hasChanges: () =>
        this.buffer !== this.flushed &&
        this.buffer.length <= TELEGRAM_PROGRESS_FRAME_MAX_CHARS &&
        (!isTelegramProgressFrameSilent(this.buffer) || this.clearsFlushedPlan()),
      run: () => this.flushIntermediate(),
    });
  }

  get messageId(): string {
    return this.messageIdValue;
  }

  get rateLimitedUntil(): number {
    return this.rateLimitedUntilValue;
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
      handle.buffer = initial;
      await handle.flushIntermediate();
    }
    return handle;
  }

  append(delta: string): void {
    if (this.done || !this.lifecycle.acceptProgress()) return;
    this.buffer += delta;
    this.flusher.markDirty();
  }

  replace(fullText: string, options?: StreamingReplaceOptions): void {
    if (this.done || !this.lifecycle.acceptProgress()) return;
    this.buffer = fullText;
    this.plan = options?.plan;
    this.flusher.markDirty();
  }

  addExtraImageAbsPath(absPath: string): void {
    if (this.done || !absPath || this.extraImageAbsPaths.includes(absPath)) return;
    this.extraImageAbsPaths.push(absPath);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.lifecycle.cancel();
    this.flusher.cancel();
  }

  flush(): Promise<void> {
    if (this.done) return Promise.resolve();
    return this.flusher.flush();
  }

  async finalize(finalText: string): Promise<void> {
    if (this.finalizing) return this.finalizing;
    if (this.lifecycle.phase === 'final-sent' || this.lifecycle.phase === 'complete') return;
    const intent = this.lifecycle.beginFinal();
    if (!intent) return;
    this.done = true;
    this.flusher.cancel();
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
    const draining = this.flusher.drain();
    if (draining) await draining;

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

  private clearsFlushedPlan(): boolean {
    return this.buffer === '' && this.plan === null && this.flushedPlan;
  }

  private async flushIntermediate(): Promise<void> {
    const snapshot = this.buffer;
    const hasPlan = Boolean(this.plan);
    const next = this.clearsFlushedPlan() ? '…' : snapshot;
    try {
      if (!this.messageIdValue) {
        this.messageIdValue = await this.deps.send(next);
      } else {
        await this.deps.edit(this.messageIdValue, next);
      }
    } catch (err) {
      const behind = err instanceof TelegramProgressBehindError ? err : null;
      if (behind) this.messageIdValue = behind.messageId;
      const cause = behind ? behind.rateLimit : err;
      if (!isTelegramRateLimited(cause)) {
        this.nextFrameAt = Date.now() + this.updateIntervalMs;
        throw err;
      }
      this.slowDownAfterRateLimit(cause, snapshot);
      return;
    }
    this.nextFrameAt = Date.now() + this.updateIntervalMs;
    this.rateLimitedFrame = null;
    this.flushed = snapshot;
    this.flushedPlan = hasPlan;
  }

  private slowDownAfterRateLimit(rateLimit: unknown, frame: string): void {
    const now = Date.now();
    this.updateIntervalMs = Math.min(this.updateIntervalMs * 2, TELEGRAM_UPDATE_INTERVAL_MAX_MS);
    this.rateLimitedUntilValue = now + telegramRateLimitWaitMs(rateLimit);
    this.nextFrameAt = Math.max(this.rateLimitedUntilValue, now + this.updateIntervalMs);
    const alreadyResent = this.rateLimitedFrame === frame;
    this.rateLimitedFrame = frame;
    if (!alreadyResent) this.flusher.markDirty();
  }
}
