import { pcm16ToFloat, type AsrEvent, type AsrProvider } from '@cindy/voice-input-core';

import type { LocalAsrDecodeEngine } from './localAsrEngineHost.js';
import { joinDecodedPieces, quietestCut } from './localAsrSegments.js';

const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_PARTIAL_INTERVAL_MS = 700;
const DEFAULT_MIN_PARTIAL_AUDIO_MS = 400;
const MAX_UNDECODED_AUDIO_SECONDS = 30 * 60;
const COMMIT_AFTER_SECONDS = 12;
const COMMIT_MIN_SECONDS = 6;

export type LocalSherpaAsrProviderOptions = {
  engine: LocalAsrDecodeEngine;
  language?: string;
  sampleRate?: number;
  partialIntervalMs?: number;
  minPartialAudioMs?: number;
};

export class LocalSherpaAsrProvider implements AsrProvider {
  private readonly listeners: Array<(event: AsrEvent) => void> = [];
  private readonly sampleRate: number;
  private readonly partialIntervalMs: number;
  private readonly minPartialAudioMs: number;
  private readonly maxUndecodedBytes: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private committedBytes = 0;
  private releasedBytes = 0;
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
    this.maxUndecodedBytes = this.sampleRate * 2 * MAX_UNDECODED_AUDIO_SECONDS;
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  async start(): Promise<void> {
    await this.options.engine.warm(this.options.language);
    this.chunks = [];
    this.totalBytes = 0;
    this.committedBytes = 0;
    this.releasedBytes = 0;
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
    if (this.totalBytes - this.committedBytes + chunk.byteLength > this.maxUndecodedBytes) return;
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
    this.releasedBytes = 0;
    this.committedPieces = [];
    this.dirty = false;
    if (wasRunning) {
      this.emit({ type: 'disconnected', at: Date.now() });
    }
  }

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
    if (!this.running || this.committedBytes !== start) return;
    this.committedPieces.push(text);
    this.committedBytes = start + cutSample * 2;
    this.releaseCommittedChunks();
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
      })
      .finally(() => {
        if (this.inFlight === tracked) this.inFlight = null;
      });
    this.inFlight = tracked;
  }

  private buildFloatSamples(fromByte: number, toByte: number): Float32Array {
    const length = Math.max(0, toByte - fromByte);
    const merged = new Uint8Array(length - (length % 2));
    let skip = fromByte - this.releasedBytes;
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

  private releaseCommittedChunks(): void {
    let count = 0;
    for (const chunk of this.chunks) {
      if (this.releasedBytes + chunk.byteLength > this.committedBytes) break;
      this.releasedBytes += chunk.byteLength;
      count += 1;
    }
    if (count > 0) this.chunks.splice(0, count);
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
