import { createLogger } from '@/lib/logger';
import {
  WebMicAudioEngine,
  currentPowerReleaseGeneration,
  isMicrophonePermissionDeniedError,
  isPowerReleaseCancellation,
  isSelectedMicrophoneUnavailableError,
  powerReleaseCancellation,
  type PcmChunk,
} from './WebMicAudioEngine';
import { createVoiceInputAudioProfile } from './audioProfile';
import { RecordingSoundDetector } from '@cindy/voice-input-core';
import type { VoiceInputStartupTimeline } from './startupTimeline';

const log = createLogger('voice-input-capture');

const MAX_PENDING_AUDIO_CHUNKS = 1500;

export type VoiceInputCaptureSessionStartResult =
  | {
      ok: true;
      drainPendingChunks: () => void;
    }
  | {
      ok: false;
      error: string;
      cancelled?: boolean;
      permissionDenied?: boolean;
    };

type VoiceInputCaptureSessionOptions = {
  label: string;
  workletUrl: string;
  deviceId?: string;
  fastActivationEnabled: boolean;
  temporaryMicrophone?: boolean;
  getRunId: () => string | null;
  setEngine: (engine: WebMicAudioEngine | null) => void;
  isCurrentEngine?: (engine: WebMicAudioEngine) => boolean;
  onCaptureReady?: () => void;
  onSoundEvidenceAvailable?: (hasSound: () => boolean) => void;
  onSoundDetected?: () => void;
  onPcmCaptured?: (pcm16k: ArrayBuffer) => void;
  isInStartCueEchoWindow?: () => boolean;
  onSamples?: (pcm: ArrayBuffer) => void;
  timeline?: VoiceInputStartupTimeline;
  appendAudioChunk: (chunk: PcmChunk) => void;
  onInterrupted: (message: string) => void;
  onStateChange: (event: string, details?: Record<string, unknown>) => void;
  getFallbackMessage: () => string;
  onFallback: (message: string) => void;
  formatStartError: (error: unknown) => string;
  elapsedMs?: () => number;
};

function hasNonZeroSample(pcm: ArrayBuffer): boolean {
  if (pcm.byteLength % 2 !== 0) return true;
  return new Int16Array(pcm).some((sample) => sample !== 0);
}

function isStartCancelledError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'VoiceInputStartCancelledError'
  );
}

function message(label: string, text: string): string {
  return label ? `${label} ${text}` : text;
}

export async function startVoiceInputCaptureSession(
  options: VoiceInputCaptureSessionOptions,
): Promise<VoiceInputCaptureSessionStartResult> {
  const pendingChunks: PcmChunk[] = [];
  let pendingOverflowWarnedAt = 0;
  let firstChunkLogged = false;
  let nonSilentChunkLogged = false;
  let captureReady = false;
  let soundDetected = false;
  const soundDetector = new RecordingSoundDetector();
  options.onSoundEvidenceAvailable?.(() => soundDetector.hasSound);
  let engine: WebMicAudioEngine;

  const createEngine = (deviceId?: string): WebMicAudioEngine => {
    const next = new WebMicAudioEngine({
      workletUrl: options.workletUrl,
      deviceId,
      ...createVoiceInputAudioProfile(options.fastActivationEnabled),
      releaseAfterUse: options.temporaryMicrophone,
      onStateChange: options.onStateChange,
      onInterrupted: options.onInterrupted,
    });
    next.onPcm16k((chunk) => {
      if (options.isCurrentEngine && !options.isCurrentEngine(next)) return;
      if (chunk.pcm16k.byteLength === 0) return;
      options.onPcmCaptured?.(chunk.pcm16k);
      options.onSamples?.(chunk.pcm16k);
      const inCueEchoWindow = options.isInStartCueEchoWindow?.() === true;
      const outgoingChunk: PcmChunk = inCueEchoWindow
        ? { ...chunk, trace: { ...chunk.trace, startCueEchoWindow: true } }
        : chunk;
      if (!soundDetected && soundDetector.append(chunk.pcm16k, {
        durationMs: chunk.trace.durationMs,
        sampleRate: chunk.trace.sampleRate,
        startCueEchoWindow: inCueEchoWindow,
      })) {
        soundDetected = true;
        options.onSoundDetected?.();
      }
      if (!firstChunkLogged) {
        firstChunkLogged = true;
        options.timeline?.mark('first_pcm');
      }
      if (!nonSilentChunkLogged && options.timeline && hasNonZeroSample(chunk.pcm16k)) {
        nonSilentChunkLogged = true;
        options.timeline.mark('first_nonsilent_pcm');
      }
      if (!options.getRunId()) {
        if (pendingChunks.length >= MAX_PENDING_AUDIO_CHUNKS) {
          const now = Date.now();
          if (now - pendingOverflowWarnedAt > 1000) {
            pendingOverflowWarnedAt = now;
            const bufferedMs = pendingChunks.reduce(
              (sum, c) => sum + (c.trace.durationMs ?? 40),
              0,
            );
            log.warn(message(options.label, 'pending audio buffer overflow before start IPC settled, dropping oldest chunk'), {
              pendingChunks: pendingChunks.length,
              bufferedMs: Math.round(bufferedMs),
            });
          }
          pendingChunks.shift();
        }
        pendingChunks.push(outgoingChunk);
        options.timeline?.mark('first_buffered_audio');
      } else {
        options.appendAudioChunk(outgoingChunk);
      }
      if (!captureReady) {
        captureReady = true;
        options.onCaptureReady?.();
      }
    });
    return next;
  };

  engine = createEngine(options.deviceId);
  options.setEngine(engine);
  const powerGenerationAtStart = currentPowerReleaseGeneration();

  const startEngineWithAutomaticFallback = async (): Promise<void> => {
    try {
      await engine.start();
      return;
    } catch (error) {
      if (options.isCurrentEngine && !options.isCurrentEngine(engine)) throw error;
      if (!options.deviceId || !isSelectedMicrophoneUnavailableError(error)) {
        throw error;
      }
      const fallbackMessage = options.getFallbackMessage();
      log.warn(message(options.label, 'selected microphone unavailable, falling back to automatic microphone:'), fallbackMessage);
      options.onFallback(fallbackMessage);
      await engine.stop().catch((stopError) => {
        log.warn(
          message(options.label, 'stop unavailable microphone engine failed:'),
          stopError instanceof Error ? stopError.message : String(stopError),
        );
      });
      if (currentPowerReleaseGeneration() !== powerGenerationAtStart) {
        throw powerReleaseCancellation();
      }
      if (options.isCurrentEngine && !options.isCurrentEngine(engine)) throw error;
      engine = createEngine(undefined);
      options.setEngine(engine);
      await engine.start();
    }
  };

  try {
    options.timeline?.mark('microphone_requested');
    log.debug(message(options.label, 'microphone start requested'), { elapsedMs: options.elapsedMs?.() });
    await startEngineWithAutomaticFallback();
    if (options.isCurrentEngine && !options.isCurrentEngine(engine)) {
      await engine.stop();
      return { ok: false, cancelled: true, error: 'Voice input start was cancelled.' };
    }
    options.timeline?.mark('engine_ready');
    void window.electronAPI.voiceInput.setRendererMicrophonePermissionVerified(true).catch(() => undefined);
    log.info(message(options.label, 'microphone started'), { elapsedMs: options.elapsedMs?.() });
  } catch (error) {
    if (options.isCurrentEngine && !options.isCurrentEngine(engine)) {
      await engine.stop().catch(() => undefined);
      return { ok: false, cancelled: true, error: options.formatStartError(error) };
    }
    if (!options.isCurrentEngine || options.isCurrentEngine(engine)) options.setEngine(null);
    if (isPowerReleaseCancellation(error) || isStartCancelledError(error)) {
      log.debug(message(options.label, 'microphone start cancelled'));
      return {
        ok: false,
        cancelled: true,
        error: options.formatStartError(error),
      };
    }
    if (isMicrophonePermissionDeniedError(error)) {
      log.warn(message(options.label, 'microphone permission denied during capture start'));
      void window.electronAPI.voiceInput
        .setRendererMicrophonePermissionVerified(false)
        .catch(() => undefined);
      return {
        ok: false,
        permissionDenied: true,
        error: options.formatStartError(error),
      };
    }
    return {
      ok: false,
      error: options.formatStartError(error),
    };
  }

  return {
    ok: true,
    drainPendingChunks: () => {
      pendingChunks.splice(0).forEach((chunk) => options.appendAudioChunk(chunk));
    },
  };
}
