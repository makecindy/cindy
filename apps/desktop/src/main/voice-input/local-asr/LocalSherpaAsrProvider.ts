import { pcm16ToFloat, type AsrEvent, type AsrProvider } from '@cindy/voice-input-core';

import type { LocalAsrDecodeEngine } from './localAsrEngineHost.js';
import { joinDecodedPieces, quietestCut } from './localAsrSegments.js';

const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_PARTIAL_INTERVAL_MS = 700;
const DEFAULT_MIN_PARTIAL_AUDIO_MS = 400;
/** Recording memory bound: 30 minutes of 16 kHz PCM16 is about 58 MB. */
const MAX_BUFFERED_AUDIO_SECONDS = 30 * 60;
/**
 * Once the not-yet-final audio reaches this length, the part up to a quiet
 * moment is decoded once and kept as final text. Previews then only decode
 * the short remainder, so their cost stays flat however long the user talks.
 */
const COMMIT_AFTER_SECONDS = 12;
/** The commit cut is searched after this point, so committed pieces carry context. */
const COMMIT_MIN_SECONDS = 6;

export type LocalSherpaAsrProviderOptions = {
  engine: LocalAsrDecodeEngine;
  language?: string;
  sampleRate?: number;
  /** Interval between preview decodes; set <= 0 to disable partials. */
  partialIntervalMs?: number;
  minPartialAudioMs?: number;
};

/**
 * On-device recognition backed by sherpa-onnx in an isolated worker.
 *
 * Works with no network, no Cindy account and no API key:
 * - Warms the recognizer in `start()`.
 * - Buffers 16 kHz PCM16 audio. Every preview tick decodes either the next
 *   finished piece (cut at a quiet moment) or the open remainder, and emits the
 *   whole transcript so far, as the controller expects from every provider.
 * - `flushAudio()` decodes what is left and emits the full text as `stable`.
 */
export class LocalSherpaAsrProvider implements AsrProvider {
  private readonly listeners: Array<(event: AsrEvent) => void> = [];
  private readonly sampleRate: number;
  private readonly partialIntervalMs: number;
  private readonly minPartialAudioMs: number;
  private readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  /** Bytes already decoded into `committedPieces`. */
  private committedBytes = 0;
  private committedPieces: string[] = [];
  private running = false;
  private dirty = false;
  private lastEmittedPartial = '';
  private partialTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(private readonly options: LocalSherpaAsrProviderOptions) {
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.partialIntervalMs = options.partialIntervalMs ?? DEFAULT_PARTIAL_INTERVAL_MS;
    this.minPartialAudioMs = options.minPartialAudioMs ?? DEFAULT_MIN_PARTIAL_AUDIO_MS;
    this.maxBytes = this.sampleRate * 2 * MAX_BUFFERED_AUDIO_SECONDS;
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  async start(): Promise<void> {
    await this.options.engine.warm(this.options.language);
    this.chunks = [];
    this.totalBytes = 0;
    this.committedBytes = 0;
    this.committedPieces = [];
    this.dirty = false;
    this.lastEmittedPartial = '';
    this.running = true;
    this.emit({ type: 'connected', at: Date.now() });

    if (this.partialIntervalMs > 0) {
      this.partialTimer = setInterval(() => {
        this.runBackgroundDecode();
      }, this.partialIntervalMs);
      this.partialTimer.unref?.();
    }
  }

  appendAudio(chunk: ArrayBuffer): void {
    if (!this.running || chunk.byteLength === 0) return;
    // Past the memory bound, keep what was said and ignore further audio so the
    // final text still arrives; an error here would discard the whole recording.
    if (this.totalBytes + chunk.byteLength > this.maxBytes) return;
    const copy = new Uint8Array(chunk.slice(0));
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;
    this.dirty = true;
  }

  async flushAudio(): Promise<void> {
    this.stopPartialTimer();
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
    if (!this.running) return;
    const remainder = this.totalBytes > this.committedBytes
      ? (await this.options.engine.transcribe(
          this.buildFloatSamples(this.committedBytes, this.totalBytes),
          this.sampleRate,
          this.options.language,
        )).trim()
      : '';
    if (!this.running) return;
    const text = joinDecodedPieces([...this.committedPieces, remainder]);
    if (text) {
      this.emit({ type: 'stable', text, at: Date.now() });
    }
  }

  async stop(): Promise<void> {
    this.stopPartialTimer();
    const wasRunning = this.running;
    this.running = false;
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
    this.chunks = [];
    this.totalBytes = 0;
    this.committedBytes = 0;
    this.committedPieces = [];
    this.dirty = false;
    if (wasRunning) {
      this.emit({ type: 'disconnected', at: Date.now() });
    }
  }

  /** One decode per tick at most: commit a finished piece, or refresh the preview. */
  private runBackgroundDecode(): void {
    if (!this.running || this.inFlight) return;
    const bytesPerSecond = this.sampleRate * 2;
    const openBytes = this.totalBytes - this.committedBytes;
    if (openBytes >= COMMIT_AFTER_SECONDS * bytesPerSecond) {
      this.track(this.commitPiece());
      return;
    }
    if (!this.dirty) return;
    if ((this.totalBytes / bytesPerSecond) * 1000 < this.minPartialAudioMs) return;
    this.dirty = false;
    this.track(this.previewOpenAudio());
  }

  private async commitPiece(): Promise<void> {
    const start = this.committedBytes;
    const open = this.buildFloatSamples(start, this.totalBytes);
    const cutSample = quietestCut(open, this.sampleRate, COMMIT_MIN_SECONDS * this.sampleRate, open.length);
    const piece = open.subarray(0, cutSample);
    const text = (await this.options.engine.transcribe(piece, this.sampleRate, this.options.language)).trim();
    // A restart between ticks resets the buffer; drop results from the old run.
    if (!this.running || this.committedBytes !== start) return;
    this.committedPieces.push(text);
    this.committedBytes = start + cutSample * 2;
    this.dirty = true;
  }

  private async previewOpenAudio(): Promise<void> {
    const start = this.committedBytes;
    const openText = this.totalBytes > start
      ? (await this.options.engine.transcribe(
          this.buildFloatSamples(start, this.totalBytes),
          this.sampleRate,
          this.options.language,
        )).trim()
      : '';
    if (!this.running || this.committedBytes !== start) return;
    const text = joinDecodedPieces([...this.committedPieces, openText]);
    if (text && text !== this.lastEmittedPartial) {
      this.lastEmittedPartial = text;
      this.emit({ type: 'partial', text, at: Date.now() });
    }
  }

  private track(run: Promise<void>): void {
    const tracked = run
      .catch(() => {
        // Non-fatal while previewing; flushAudio() surfaces authoritative errors.
      })
      .finally(() => {
        if (this.inFlight === tracked) this.inFlight = null;
      });
    this.inFlight = tracked;
  }

  /** PCM16 bytes [fromByte, toByte) of the recording as float samples. */
  private buildFloatSamples(fromByte: number, toByte: number): Float32Array {
    const length = Math.max(0, toByte - fromByte);
    const merged = new Uint8Array(length - (length % 2));
    let skip = fromByte;
    let offset = 0;
    for (const chunk of this.chunks) {
      if (offset >= merged.byteLength) break;
      if (skip >= chunk.byteLength) {
        skip -= chunk.byteLength;
        continue;
      }
      const len = Math.min(chunk.byteLength - skip, merged.byteLength - offset);
      merged.set(chunk.subarray(skip, skip + len), offset);
      offset += len;
      skip = 0;
    }
    return pcm16ToFloat(merged.buffer);
  }

  private stopPartialTimer(): void {
    if (this.partialTimer) {
      clearInterval(this.partialTimer);
      this.partialTimer = null;
    }
  }

  private emit(event: AsrEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
