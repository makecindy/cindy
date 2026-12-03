import { measurePcm16Energy } from './codec';
import type { WatchAudioRoute } from './protocol';

export type WatchVadChunk = {
  pcm16: Uint8Array;
  durationMs: number;
  speechActive: boolean;
  bargeIn: boolean;
  dtxSilence: boolean;
  rms: number;
  level: number;
};

export type WatchAudioChunkerOptions = {
  sampleRate?: number;
  /** Coalesced transport frame size in milliseconds (default 80 ms = 2,560 B PCM16 / 644 B ADPCM). */
  frameMs?: number;
  /** Pre-roll ring buffer kept during silence so speech onset syllables are never clipped. */
  preRollMs?: number;
  /**
   * Trailing silence transmitted after speech ends before DTX suppresses silence.
   * Must exceed Desktop Realtime's 850 ms server_vad silence_duration_ms so turns commit reliably.
   */
  hangoverMs?: number;
  /** Minimum sustained speech duration to enter active speech state. */
  attackMs?: number;
  /** Suppress dead-air frames after hangover completes (emits lightweight DTX markers instead). */
  dtxEnabled?: boolean;
  /** Interval between lightweight DTX silence markers while quiet. */
  dtxHeartbeatMs?: number;
  /** Maximum pending PCM buffered before oldest audio is dropped to bound latency. */
  maxPendingMs?: number;
  /** Initial audio route; speaker playback uses a stricter barge-in threshold than headphones. */
  route?: WatchAudioRoute;
};

export type WatchChunkerResult = {
  chunks: WatchVadChunk[];
  speechActive: boolean;
  speechStarted: boolean;
  speechEnded: boolean;
  bargeInTriggered: boolean;
  level: number;
  noiseFloorRms: number;
};

const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_FRAME_MS = 80;
const DEFAULT_PRE_ROLL_MS = 240;
const DEFAULT_HANGOVER_MS = 1_400;
const DEFAULT_ATTACK_MS = 120;
const DEFAULT_DTX_HEARTBEAT_MS = 2_000;
const DEFAULT_MAX_PENDING_MS = 480;

/**
 * Watch-side continuous voice capture segmenter, local acoustic VAD, pre-roll ring
 * buffer, server-VAD-safe DTX gate, and hands-free barge-in detector.
 *
 * Mirrors `CindyWatchVoiceAudioChunker` in `CindyWatchVoiceSessionState.swift` so
 * TS simulation tests and real watchOS audio processing share identical thresholds.
 */
export class WatchAudioChunker {
  private readonly sampleRate: number;
  private readonly frameMs: number;
  private readonly frameBytes: number;
  private readonly preRollFrames: number;
  private readonly hangoverMs: number;
  private readonly attackMs: number;
  private readonly dtxEnabled: boolean;
  private readonly dtxHeartbeatMs: number;
  private readonly maxPendingBytes: number;

  private route: WatchAudioRoute;
  private assistantSpeaking = false;
  private muted = false;

  private pendingBytes: Uint8Array = new Uint8Array(0);
  private preRollRing: Uint8Array[] = [];
  private noiseFloorRms = 80;
  private attackAccumMs = 0;
  private silenceAccumMs = 0;
  private bargeInAccumMs = 0;
  private dtxSilenceAccumMs = 0;
  private speechActive = false;
  private inHangover = false;
  private bargeInFiredForCurrentPlayback = false;

  constructor(options: WatchAudioChunkerOptions = {}) {
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.frameMs = options.frameMs ?? DEFAULT_FRAME_MS;
    this.frameBytes = Math.round((this.sampleRate * this.frameMs) / 1_000) * 2;
    const preRollMs = options.preRollMs ?? DEFAULT_PRE_ROLL_MS;
    this.preRollFrames = Math.max(0, Math.round(preRollMs / this.frameMs));
    this.hangoverMs = options.hangoverMs ?? DEFAULT_HANGOVER_MS;
    this.attackMs = options.attackMs ?? DEFAULT_ATTACK_MS;
    this.dtxEnabled = options.dtxEnabled ?? true;
    this.dtxHeartbeatMs = options.dtxHeartbeatMs ?? DEFAULT_DTX_HEARTBEAT_MS;
    const maxPendingMs = options.maxPendingMs ?? DEFAULT_MAX_PENDING_MS;
    this.maxPendingBytes = Math.max(
      this.frameBytes * 2,
      Math.round((this.sampleRate * maxPendingMs) / 1_000) * 2,
    );
    this.route = options.route ?? 'watch_speaker';
  }

  setRoute(route: WatchAudioRoute): void {
    this.route = route;
  }

  setAssistantSpeaking(speaking: boolean): void {
    if (this.assistantSpeaking === speaking) return;
    this.assistantSpeaking = speaking;
    this.bargeInAccumMs = 0;
    this.bargeInFiredForCurrentPlayback = false;
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) {
      this.pendingBytes = new Uint8Array(0);
      this.preRollRing = [];
      this.attackAccumMs = 0;
      this.silenceAccumMs = 0;
      this.bargeInAccumMs = 0;
      this.speechActive = false;
      this.inHangover = false;
      this.bargeInFiredForCurrentPlayback = false;
    }
  }

  reset(): void {
    this.pendingBytes = new Uint8Array(0);
    this.preRollRing = [];
    this.noiseFloorRms = 80;
    this.attackAccumMs = 0;
    this.silenceAccumMs = 0;
    this.bargeInAccumMs = 0;
    this.dtxSilenceAccumMs = 0;
    this.speechActive = false;
    this.inHangover = false;
    this.bargeInFiredForCurrentPlayback = false;
  }

  getState(): { speechActive: boolean; noiseFloorRms: number; route: WatchAudioRoute; assistantSpeaking: boolean } {
    return {
      speechActive: this.speechActive,
      noiseFloorRms: this.noiseFloorRms,
      route: this.route,
      assistantSpeaking: this.assistantSpeaking,
    };
  }

  pushPcm16(pcmBytes: Uint8Array): WatchChunkerResult {
    if (this.muted || pcmBytes.byteLength < 2) {
      return {
        chunks: [],
        speechActive: false,
        speechStarted: false,
        speechEnded: false,
        bargeInTriggered: false,
        level: 0,
        noiseFloorRms: this.noiseFloorRms,
      };
    }

    const alignedLength = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
    const incoming = alignedLength === pcmBytes.byteLength ? pcmBytes : pcmBytes.subarray(0, alignedLength);

    let merged: Uint8Array;
    if (this.pendingBytes.byteLength === 0) {
      merged = incoming;
    } else {
      merged = new Uint8Array(this.pendingBytes.byteLength + incoming.byteLength);
      merged.set(this.pendingBytes, 0);
      merged.set(incoming, this.pendingBytes.byteLength);
    }

    if (merged.byteLength > this.maxPendingBytes) {
      const keepStart = merged.byteLength - this.maxPendingBytes;
      const alignedStart = keepStart + (keepStart % 2);
      merged = merged.subarray(alignedStart);
    }

    const chunks: WatchVadChunk[] = [];
    let speechStarted = false;
    let speechEnded = false;
    let bargeInTriggered = false;
    let lastLevel = 0;
    let offset = 0;

    while (offset + this.frameBytes <= merged.byteLength) {
      const frame = merged.slice(offset, offset + this.frameBytes);
      offset += this.frameBytes;
      const step = this.processFrame(frame);
      chunks.push(...step.chunks);
      if (step.speechStarted) speechStarted = true;
      if (step.speechEnded) speechEnded = true;
      if (step.bargeInTriggered) bargeInTriggered = true;
      lastLevel = step.level;
    }

    this.pendingBytes = offset < merged.byteLength ? merged.slice(offset) : new Uint8Array(0);
    return {
      chunks,
      speechActive: this.speechActive,
      speechStarted,
      speechEnded,
      bargeInTriggered,
      level: lastLevel,
      noiseFloorRms: this.noiseFloorRms,
    };
  }

  private processFrame(frame: Uint8Array): {
    chunks: WatchVadChunk[];
    speechStarted: boolean;
    speechEnded: boolean;
    bargeInTriggered: boolean;
    level: number;
  } {
    const { rms, level } = measurePcm16Energy(frame);
    const onsetThreshold = Math.max(260, this.noiseFloorRms * 3.0);
    const sustainThreshold = Math.max(170, this.noiseFloorRms * 1.9);
    const activeThreshold = this.speechActive ? sustainThreshold : onsetThreshold;
    const isSound = rms >= activeThreshold;

    // Barge-in detection while assistant audio is playing on Watch.
    // Watch speaker sits centimeters from Watch mic, so require higher energy &
    // hold duration than Bluetooth headphones to prevent speaker self-interruption.
    const bargeInMinRms = this.route === 'bluetooth_headphones' ? 420 : 900;
    const bargeInMultiplier = this.route === 'bluetooth_headphones' ? 3.2 : 4.5;
    const bargeInHoldMs = this.route === 'bluetooth_headphones' ? 160 : 240;
    const bargeInThreshold = Math.max(bargeInMinRms, this.noiseFloorRms * bargeInMultiplier);

    let speechStarted = false;
    let speechEnded = false;
    let bargeInTriggered = false;
    const emitted: WatchVadChunk[] = [];

    if (this.assistantSpeaking && !this.bargeInFiredForCurrentPlayback) {
      if (rms >= bargeInThreshold) {
        this.bargeInAccumMs += this.frameMs;
        if (this.bargeInAccumMs >= bargeInHoldMs) {
          bargeInTriggered = true;
          this.bargeInFiredForCurrentPlayback = true;
          this.assistantSpeaking = false;
          this.speechActive = true;
          this.inHangover = false;
          this.silenceAccumMs = 0;
          this.dtxSilenceAccumMs = 0;
          speechStarted = true;
          this.flushPreRollInto(emitted, true);
          emitted.push({
            pcm16: frame,
            durationMs: this.frameMs,
            speechActive: true,
            bargeIn: true,
            dtxSilence: false,
            rms,
            level,
          });
          return { chunks: emitted, speechStarted, speechEnded, bargeInTriggered, level };
        }
      } else {
        this.bargeInAccumMs = 0;
      }
      // While assistant speaks without confirmed barge-in, buffer into pre-roll so
      // when barge-in triggers 160-240ms later, the interrupting words are preserved.
      this.pushPreRoll(frame);
      // Still emit periodic DTX heartbeat if DTX enabled, or raw frames if continuous.
      if (!this.dtxEnabled) {
        emitted.push({
          pcm16: frame,
          durationMs: this.frameMs,
          speechActive: false,
          bargeIn: false,
          dtxSilence: false,
          rms,
          level,
        });
      }
      return { chunks: emitted, speechStarted, speechEnded, bargeInTriggered, level };
    }

    if (!this.speechActive && !isSound) {
      this.noiseFloorRms = this.noiseFloorRms * 0.96 + Math.min(rms, 420) * 0.04;
    }

    if (isSound) {
      this.attackAccumMs += this.frameMs;
      this.silenceAccumMs = 0;
      this.dtxSilenceAccumMs = 0;
      if (!this.speechActive && this.attackAccumMs >= this.attackMs) {
        this.speechActive = true;
        this.inHangover = false;
        speechStarted = true;
        this.flushPreRollInto(emitted, false);
      }
      if (this.speechActive) {
        emitted.push({
          pcm16: frame,
          durationMs: this.frameMs,
          speechActive: true,
          bargeIn: false,
          dtxSilence: false,
          rms,
          level,
        });
      } else {
        this.pushPreRoll(frame);
        if (!this.dtxEnabled) {
          emitted.push({
            pcm16: frame,
            durationMs: this.frameMs,
            speechActive: false,
            bargeIn: false,
            dtxSilence: false,
            rms,
            level,
          });
        }
      }
      return { chunks: emitted, speechStarted, speechEnded, bargeInTriggered, level };
    }

    // Quiet frame
    this.attackAccumMs = 0;
    if (this.speechActive) {
      this.silenceAccumMs += this.frameMs;
      this.inHangover = true;
      if (this.silenceAccumMs >= this.hangoverMs) {
        this.speechActive = false;
        this.inHangover = false;
        speechEnded = true;
      }
      // Always transmit hangover frames so Desktop/OpenAI server_vad observes clean silence.
      emitted.push({
        pcm16: frame,
        durationMs: this.frameMs,
        speechActive: !speechEnded,
        bargeIn: false,
        dtxSilence: false,
        rms,
        level,
      });
      return { chunks: emitted, speechStarted, speechEnded, bargeInTriggered, level };
    }

    // Idle silence outside hangover
    this.pushPreRoll(frame);
    if (!this.dtxEnabled) {
      emitted.push({
        pcm16: frame,
        durationMs: this.frameMs,
        speechActive: false,
        bargeIn: false,
        dtxSilence: false,
        rms,
        level,
      });
    } else {
      this.dtxSilenceAccumMs += this.frameMs;
      if (this.dtxSilenceAccumMs >= this.dtxHeartbeatMs) {
        this.dtxSilenceAccumMs = 0;
        emitted.push({
          pcm16: new Uint8Array(0),
          durationMs: this.frameMs,
          speechActive: false,
          bargeIn: false,
          dtxSilence: true,
          rms,
          level,
        });
      }
    }
    return { chunks: emitted, speechStarted, speechEnded, bargeInTriggered, level };
  }

  private pushPreRoll(frame: Uint8Array): void {
    if (this.preRollFrames <= 0) return;
    this.preRollRing.push(frame);
    if (this.preRollRing.length > this.preRollFrames) {
      this.preRollRing.shift();
    }
  }

  private flushPreRollInto(target: WatchVadChunk[], bargeIn: boolean): void {
    if (this.preRollRing.length === 0) return;
    const buffered = this.preRollRing.splice(0);
    for (const frame of buffered) {
      const { rms, level } = measurePcm16Energy(frame);
      target.push({
        pcm16: frame,
        durationMs: this.frameMs,
        speechActive: true,
        bargeIn,
        dtxSilence: false,
        rms,
        level,
      });
    }
  }
}
