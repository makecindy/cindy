import type { AudioTrace } from '@cindy/voice-input-core';

import {
  PCM16K_WORKLET_NAME,
  getSharedVoiceInputAudio,
  invalidateSharedVoiceInputAudio,
  prewarmVoiceInputAudio,
} from './audioContextPool';
import {
  isAudioWorkletLoadTimeoutError,
  loadAudioWorkletModule,
} from './audioWorkletLoader';

export type PcmChunk = {
  pcm16k: ArrayBuffer;
  trace: AudioTrace;
};

export type AudioProcessingConfig = {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
};

export type WebMicAudioEngineOptions = {
  workletUrl: string;
  deviceId?: string;
  targetSampleRate?: number;
  chunkMs?: number;
  audioProcessing?: boolean | AudioProcessingConfig;
  latencyMs?: number;
  keepAlive?: boolean;
  releaseAfterUse?: boolean;
  onStateChange?: (event: string, details?: Record<string, unknown>) => void;
  onInterrupted?: (message: string) => void;
};

type LowLatencyMediaTrackConstraints = MediaTrackConstraints & {
  latency?: { ideal: number };
};

type WorkletPcmMessage = {
  type: 'pcm16k';
  pcm16k: ArrayBuffer;
  trace: AudioTrace;
} | {
  type: 'flushed';
  flushId?: number;
};

type KeepAliveSessionKey = string;

type KeepAliveSessionOptions = Required<
  Pick<WebMicAudioEngineOptions, 'workletUrl' | 'targetSampleRate' | 'chunkMs' | 'audioProcessing'>
> & {
  deviceId?: string;
  latencyMs?: number;
};

type KeepAliveActivation = {
  callback: (chunk: PcmChunk) => void;
  onStateChange?: (event: string, details?: Record<string, unknown>) => void;
  onInterrupted?: (message: string) => void;
};

type BenchmarkFixtureAudio = {
  path: string;
  sampleRate: number;
  pcm16k: Int16Array;
  durationMs: number;
};

export class VoiceInputSelectedMicrophoneUnavailableError extends Error {
  constructor() {
    super('Selected microphone is unavailable.');
    this.name = 'VoiceInputSelectedMicrophoneUnavailableError';
  }
}

export class KeepAliveSessionDisposedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Keep-alive microphone session was disposed (${reason}).`);
    this.name = 'KeepAliveSessionDisposedError';
    this.reason = reason;
  }
}

export class VoiceInputStartCancelledError extends Error {
  constructor() {
    super('Voice input microphone start was cancelled.');
    this.name = 'VoiceInputStartCancelledError';
  }
}

export function isVoiceInputStartCancelledError(error: unknown): boolean {
  if (error instanceof VoiceInputStartCancelledError) return true;
  return readErrorString(error, 'name') === 'VoiceInputStartCancelledError';
}

export function isKeepAliveSessionDisposedError(error: unknown): boolean {
  if (error instanceof KeepAliveSessionDisposedError) return true;
  return readErrorString(error, 'name') === 'KeepAliveSessionDisposedError';
}

const POWER_RELEASE_REASONS: ReadonlySet<string> = new Set([
  'system_suspend',
  'screen_locked',
  'power_release',
]);

export function powerReleaseCancellation(): KeepAliveSessionDisposedError {
  return new KeepAliveSessionDisposedError('power_release');
}

const DO_NOT_REBUILD_REASONS: ReadonlySet<string> = new Set([
  'system_suspend',
  'screen_locked',
  'power_release',
  'setting_disabled',
  'hmr',
]);

let powerReleaseGeneration = 0;

const liveDirectCaptureEngines = new Map<WebMicAudioEngine, AudioContext | undefined>();

function releaseDirectCaptureEngines(reason: string): void {
  for (const engine of [...liveDirectCaptureEngines.keys()]) {
    engine.releaseForPowerEvent(reason);
  }
}

export function currentPowerReleaseGeneration(): number {
  return powerReleaseGeneration;
}

export function disposeVoiceInputAudioModuleForHmr(): Promise<void> {
  powerReleaseGeneration += 1;
  lastVoiceInputUseAt = undefined;
  keepAlivePowerReleaseUnsubscribe?.();
  keepAlivePowerReleaseUnsubscribe = undefined;
  keepAlivePowerReleaseListening = false;
  releaseDirectCaptureEngines('hmr');
  return disposeKeepAliveVoiceInputMicrophone('hmr');
}

export function isPowerReleaseCancellation(error: unknown): boolean {
  if (!isKeepAliveSessionDisposedError(error)) return false;
  const reason = readErrorString(error, 'reason');
  return reason !== undefined && POWER_RELEASE_REASONS.has(reason);
}

const AUDIO_FRAME_WATCHDOG_INTERVAL_MS = 1000;
const AUDIO_FRAME_STALL_TIMEOUT_MS = 2500;
const AUDIO_DRAIN_TIMEOUT_MS = 180;
const AUDIO_CONTEXT_RESUME_TIMEOUT_MS = 3_000;
const KEEP_ALIVE_MIC_IDLE_TTL_MS = 30 * 60 * 1000;

function resumeAudioContextWithTimeout(
  context: AudioContext,
  timeoutMs = AUDIO_CONTEXT_RESUME_TIMEOUT_MS,
): Promise<void> {
  const resumePromise = context.resume();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timerId = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      void resumePromise.catch(() => undefined);
      reject(new Error(`Microphone audio context failed to resume within ${timeoutMs}ms.`));
    }, timeoutMs);
    resumePromise.then(
      () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timerId);
        resolve();
      },
      (error) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timerId);
        reject(error);
      },
    );
  });
}
const BENCHMARK_FIXTURE_ENABLED = import.meta.env.DEV;
let benchmarkFixturePromise: Promise<BenchmarkFixtureAudio | null> | null = null;
let keepAliveSession: KeepAliveMicSession | null = null;
let keepAliveSessionPromise: Promise<KeepAliveMicSession> | null = null;
let keepAliveDeviceChangeListening = false;
let keepAlivePowerReleaseListening = false;
let keepAlivePowerReleaseUnsubscribe: (() => void) | undefined;
let keepAliveIdleDisposeTimer: number | undefined;
let keepAliveIdleDeadlineAt: number | undefined;
let lastVoiceInputUseAt: number | undefined;
const pendingSharedAudioContextSuspends = new Map<AudioContext, Promise<void>>();
const retiredSharedAudioContexts = new Set<AudioContext>();
const invalidatedSharedAudioContexts = new WeakSet<AudioContext>();

function isAudioContextInUse(context: AudioContext): boolean {
  if ([...liveDirectCaptureEngines.values()].includes(context)) return true;
  return Boolean(keepAliveSession?.isBusy() && (
    !keepAliveSession.context || keepAliveSession.context === context
  ));
}

function suspendIdleSharedAudioContext(context: AudioContext | undefined): Promise<void> {
  const wasRetired = context !== undefined && invalidatedSharedAudioContexts.has(context);
  for (const failed of retiredSharedAudioContexts) {
    if (isAudioContextInUse(failed)) continue;
    retiredSharedAudioContexts.delete(failed);
    if (failed.state === 'closed') continue;
    void Promise.resolve().then(() => failed.close()).catch(() => undefined);
  }
  if (
    !context || wasRetired || isAudioContextInUse(context) ||
    context.state !== 'running' || typeof context.suspend !== 'function'
  ) {
    return Promise.resolve();
  }
  const task = Promise.resolve()
    .then(() => context.suspend())
    .catch(() => undefined)
    .finally(() => {
      if (pendingSharedAudioContextSuspends.get(context) === task) {
        pendingSharedAudioContextSuspends.delete(context);
      }
    });
  pendingSharedAudioContextSuspends.set(context, task);
  return task;
}

async function ensureAudioContextRunning(context: AudioContext): Promise<void> {
  const pendingSuspend = pendingSharedAudioContextSuspends.get(context);
  if (pendingSuspend) await pendingSuspend;
  if (context.state !== 'running') {
    await resumeAudioContextWithTimeout(context);
  }
}

function isSpecificMicrophoneDeviceId(deviceId?: string): deviceId is string {
  return Boolean(deviceId && deviceId !== 'default');
}

export function prewarmVoiceInputBenchmarkFixture(): Promise<BenchmarkFixtureAudio | null> {
  if (!BENCHMARK_FIXTURE_ENABLED) return Promise.resolve(null);
  benchmarkFixturePromise ??= loadBenchmarkFixtureAudio();
  return benchmarkFixturePromise;
}

async function loadBenchmarkFixtureAudio(): Promise<BenchmarkFixtureAudio | null> {
  const result = await window.electronAPI.voiceInput.getBenchmarkFixtureAudio();
  if (!result.ok) return null;
  const parsed = parseBenchmarkWavPcm16Mono(result.wav);
  return {
    path: result.path,
    sampleRate: parsed.sampleRate,
    pcm16k: resamplePcm16To16k(parsed.samples, parsed.sampleRate),
    durationMs: parsed.samples.length / parsed.sampleRate * 1000,
  };
}

function parseBenchmarkWavPcm16Mono(wav: ArrayBuffer): { sampleRate: number; samples: Int16Array } {
  const view = new DataView(wav);
  const bytes = new Uint8Array(wav);
  const ascii = (start: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(start, start + length));
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') {
    throw new Error('Benchmark fixture must be a RIFF/WAVE file.');
  }

  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let audioFormat = 0;
  let dataOffset = 0;
  let dataSize = 0;
  while (offset + 8 <= view.byteLength) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      audioFormat = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = size;
    }
    offset = body + size + (size % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate <= 0 || dataSize <= 0) {
    throw new Error('Benchmark fixture must be PCM16 WAV audio.');
  }

  const frameCount = Math.floor(dataSize / (channels * 2));
  const samples = new Int16Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += view.getInt16(dataOffset + (frame * channels + channel) * 2, true);
    }
    samples[frame] = Math.max(-32768, Math.min(32767, Math.round(sum / channels)));
  }
  return { sampleRate, samples };
}

function resamplePcm16To16k(samples: Int16Array, sourceRate: number): Int16Array {
  const targetRate = 16_000;
  if (sourceRate === targetRate) return samples;
  const output = new Int16Array(Math.max(1, Math.round(samples.length * targetRate / sourceRate)));
  const ratio = sourceRate / targetRate;
  for (let i = 0; i < output.length; i += 1) {
    const source = i * ratio;
    const left = Math.floor(source);
    const right = Math.min(samples.length - 1, left + 1);
    const fraction = source - left;
    output[i] = Math.round(samples[left] * (1 - fraction) + samples[right] * fraction);
  }
  return output;
}

function buildMediaConstraints(options: {
  deviceId?: string;
  audioProcessing: boolean | AudioProcessingConfig;
  latencyMs?: number;
}): LowLatencyMediaTrackConstraints {
  const processing = typeof options.audioProcessing === 'boolean'
    ? {
        echoCancellation: options.audioProcessing,
        noiseSuppression: options.audioProcessing,
        autoGainControl: options.audioProcessing,
      }
    : options.audioProcessing;
  const audio: LowLatencyMediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: processing.echoCancellation,
    noiseSuppression: processing.noiseSuppression,
    autoGainControl: processing.autoGainControl,
  };
  if (options.latencyMs !== undefined) {
    audio.latency = { ideal: options.latencyMs / 1000 };
  }
  if (isSpecificMicrophoneDeviceId(options.deviceId)) {
    audio.deviceId = { exact: options.deviceId };
  }
  return audio;
}

export function isSelectedMicrophoneUnavailableError(error: unknown): boolean {
  if (error instanceof VoiceInputSelectedMicrophoneUnavailableError) return true;
  return readErrorString(error, 'name') === 'VoiceInputSelectedMicrophoneUnavailableError';
}

export function isMicrophoneDeviceUnavailableError(error: unknown): boolean {
  return isSelectedMicrophoneUnavailableError(error) || isDeviceConstraintError(error);
}

export function isMicrophonePermissionDeniedError(error: unknown): boolean {
  const name = readErrorString(error, 'name');
  return name === 'NotAllowedError' || name === 'SecurityError';
}

function isDeviceConstraintError(error: unknown): boolean {
  const name = readErrorString(error, 'name');
  const message = readErrorString(error, 'message')?.toLowerCase() ?? '';
  return (
    name === 'OverconstrainedError' ||
    name === 'NotFoundError' ||
    message.includes('requested device not found') ||
    message.includes('device not found')
  );
}

function normalizeMicrophoneStartError(error: unknown, deviceId?: string): Error {
  if (isSpecificMicrophoneDeviceId(deviceId) && isDeviceConstraintError(error)) {
    return new VoiceInputSelectedMicrophoneUnavailableError();
  }
  if (error instanceof Error) return error;
  const normalized = new Error(readErrorString(error, 'message') ?? String(error));
  const name = readErrorString(error, 'name');
  if (name) normalized.name = name;
  return normalized;
}

function readErrorString(error: unknown, key: 'name' | 'message' | 'reason'): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function keepAliveKey(options: KeepAliveSessionOptions): KeepAliveSessionKey {
  return JSON.stringify({
    workletUrl: options.workletUrl,
    deviceId: options.deviceId ?? '',
    targetSampleRate: options.targetSampleRate,
    chunkMs: options.chunkMs,
    audioProcessing: options.audioProcessing,
    latencyMs: options.latencyMs ?? null,
  });
}

function normalizeKeepAliveOptions(options: WebMicAudioEngineOptions): KeepAliveSessionOptions {
  return {
    workletUrl: options.workletUrl,
    deviceId: options.deviceId,
    targetSampleRate: options.targetSampleRate ?? 16_000,
    chunkMs: options.chunkMs ?? 100,
    audioProcessing: options.audioProcessing ?? true,
    latencyMs: options.latencyMs,
  };
}

function ensureKeepAliveDeviceChangeListener(): void {
  if (keepAliveDeviceChangeListening || !navigator.mediaDevices?.addEventListener) return;
  keepAliveDeviceChangeListening = true;
  navigator.mediaDevices.addEventListener('devicechange', () => {
    void handleKeepAliveDeviceChange();
  });
}

function ensureKeepAlivePowerReleaseListener(): void {
  if (keepAlivePowerReleaseListening) return;
  const subscribe = window.electronAPI?.voiceInput?.onPowerStateChange;
  if (typeof subscribe !== 'function') return;
  keepAlivePowerReleaseListening = true;
  keepAlivePowerReleaseUnsubscribe = subscribe((payload) => {
    powerReleaseGeneration += 1;
    releaseDirectCaptureEngines(payload.reason);
    void disposeKeepAliveVoiceInputMicrophone(payload.reason);
    lastVoiceInputUseAt = undefined;
  });
}

class KeepAliveMicSession {
  readonly key: KeepAliveSessionKey;
  readonly options: KeepAliveSessionOptions;
  context?: AudioContext;
  stream?: MediaStream;
  private source?: MediaStreamAudioSourceNode;
  private worklet?: AudioWorkletNode;
  private sink?: GainNode;
  private activation?: KeepAliveActivation;
  private trackCleanup: Array<() => void> = [];
  private disposed = false;
  private active = false;
  private staleAfterActiveDeviceChange = false;
  private sinkConnected = false;
  private startPromise?: Promise<void>;
  private disposedReason = 'dispose';
  private recordingReservations = 0;

  constructor(options: KeepAliveSessionOptions) {
    this.options = options;
    this.key = keepAliveKey(options);
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new KeepAliveSessionDisposedError(this.disposedReason));
    if (this.context && this.stream && this.worklet) {
      if (this.context.state === 'running' && !pendingSharedAudioContextSuspends.has(this.context)) {
        return Promise.resolve();
      }
      const context = this.context;
      this.startPromise ??= this.awaitStartupStep(ensureAudioContextRunning(context)).finally(() => {
        this.startPromise = undefined;
      });
      return this.startPromise;
    }
    this.startPromise ??= this.startInternal().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async awaitStartupStep<T>(step: Promise<T>): Promise<T> {
    try {
      const value = await step;
      if (this.disposed) throw new KeepAliveSessionDisposedError(this.disposedReason);
      return value;
    } catch (error) {
      if (this.disposed && !isKeepAliveSessionDisposedError(error)) {
        throw new KeepAliveSessionDisposedError(this.disposedReason);
      }
      throw error;
    }
  }

  private async startInternal(): Promise<void> {
    ensureKeepAliveDeviceChangeListener();
    ensureKeepAlivePowerReleaseListener();
    const sharedState = await this.awaitStartupStep(prewarmVoiceInputAudio(this.options.workletUrl));
    this.context = sharedState.context;
    void suspendIdleSharedAudioContext(undefined);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: buildMediaConstraints(this.options),
        video: false,
      });
    } catch (error) {
      if (this.disposed) throw new KeepAliveSessionDisposedError(this.disposedReason);
      throw normalizeMicrophoneStartError(error, this.options.deviceId);
    }
    if (this.disposed) {
      stream.getTracks().forEach((track) => track.stop());
      throw new KeepAliveSessionDisposedError(this.disposedReason);
    }
    this.stream = stream;
    this.stream.getAudioTracks().forEach((track) => this.watchTrack(track));
    this.sink = this.context.createGain();
    this.sink.gain.value = 0;
    this.source = this.context.createMediaStreamSource(this.stream);
    this.worklet = new AudioWorkletNode(this.context, PCM16K_WORKLET_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    this.worklet.port.onmessage = (event: MessageEvent<WorkletPcmMessage>) => {
      if (event.data?.type !== 'pcm16k') return;
      this.activation?.callback({
        pcm16k: event.data.pcm16k,
        trace: event.data.trace,
      });
    };
    this.worklet.port.postMessage({
      type: 'config',
      targetSampleRate: this.options.targetSampleRate,
      chunkMs: this.options.chunkMs,
      timeOriginMs: Date.now() - this.context.currentTime * 1000,
    });
    this.worklet.port.postMessage({ type: 'setActive', active: false, reset: true });
    this.source.connect(this.worklet);
    this.worklet.connect(this.sink);
    await this.awaitStartupStep(ensureAudioContextRunning(this.context));
  }

  private attachOutputPath(): void {
    if (!this.context || !this.sink || this.sinkConnected) return;
    this.sink.connect(this.context.destination);
    this.sinkConnected = true;
  }

  private detachOutputPath(): void {
    if (!this.sink || !this.sinkConnected) return;
    this.sink.disconnect();
    this.sinkConnected = false;
  }

  activate(activation: KeepAliveActivation): void {
    if (this.disposed) throw new KeepAliveSessionDisposedError(this.disposedReason);
    if (this.active) {
      throw new Error('Keep-alive microphone session is already recording.');
    }
    this.activation = activation;
    this.active = true;
    this.attachOutputPath();
    this.worklet?.port.postMessage({ type: 'setActive', active: true, reset: true });
    activation.onStateChange?.('keep_alive_activated', {
      tracks: this.stream?.getAudioTracks().map((track) => this.describeTrack(track)),
      contextState: this.context?.state,
    });
  }

  deactivate(): void {
    this.worklet?.port.postMessage({ type: 'setActive', active: false, reset: true });
    this.detachOutputPath();
    this.activation = undefined;
    this.active = false;
  }

  drainBufferedAudio(): Promise<void> {
    return flushWorkletBufferedAudio(this.worklet);
  }

  isActive(): boolean {
    return this.active;
  }

  isBusy(): boolean {
    return this.active || this.recordingReservations > 0;
  }

  reserveForRecording(): void {
    this.recordingReservations += 1;
  }

  releaseRecordingReservation(): void {
    this.recordingReservations = Math.max(0, this.recordingReservations - 1);
  }

  hasRecordingReservations(): boolean {
    return this.recordingReservations > 0;
  }

  handleDeviceChange(): boolean {
    if (!this.active) return false;
    this.staleAfterActiveDeviceChange = true;
    this.activation?.onStateChange?.('keep_alive_devicechange_deferred', {
      reason: 'active_recording',
    });
    return true;
  }

  markStaleForReplacement(): void {
    this.staleAfterActiveDeviceChange = true;
    this.activation?.onStateChange?.('keep_alive_replacement_deferred', {
      reason: 'active_recording',
    });
  }

  isStaleAfterDeviceChange(): boolean {
    return this.staleAfterActiveDeviceChange;
  }

  async dispose(reason = 'dispose'): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.disposedReason = reason;
    const activation = this.activation;
    const wasActive = this.active;
    activation?.onStateChange?.('keep_alive_disposed', { reason });
    this.activation = undefined;
    this.active = false;
    if (wasActive) {
      activation?.onInterrupted?.('Microphone input stopped unexpectedly. Please try again.');
    }
    this.trackCleanup.splice(0).forEach((cleanup) => cleanup());
    this.worklet?.port.postMessage({ type: 'dispose' });
    this.worklet?.port.close();
    this.worklet?.disconnect();
    this.sink?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    const context = this.context;
    this.sinkConnected = false;
    this.recordingReservations = 0;
    this.worklet = undefined;
    this.sink = undefined;
    this.source = undefined;
    this.stream = undefined;
    this.context = undefined;
    await suspendIdleSharedAudioContext(context);
  }

  private watchTrack(track: MediaStreamTrack): void {
    const onEnded = (): void => {
      this.activation?.onStateChange?.('keep_alive_track_ended', this.describeTrack(track));
      this.activation?.onInterrupted?.('Microphone input stopped unexpectedly. Please try again.');
      void disposeKeepAliveVoiceInputMicrophone('track_ended');
    };
    const onMute = (): void => {
      this.activation?.onStateChange?.('keep_alive_track_muted', this.describeTrack(track));
    };
    const onUnmute = (): void => {
      this.activation?.onStateChange?.('keep_alive_track_unmuted', this.describeTrack(track));
    };
    track.addEventListener('ended', onEnded);
    track.addEventListener('mute', onMute);
    track.addEventListener('unmute', onUnmute);
    this.trackCleanup.push(() => {
      track.removeEventListener('ended', onEnded);
      track.removeEventListener('mute', onMute);
      track.removeEventListener('unmute', onUnmute);
    });
  }

  private describeTrack(track: MediaStreamTrack): Record<string, unknown> {
    return {
      label: track.label,
      enabled: track.enabled,
      muted: track.muted,
      readyState: track.readyState,
      settings: track.getSettings(),
    };
  }
}

async function getOrCreateKeepAliveSession(
  options: KeepAliveSessionOptions,
  { reserveForRecording = false }: { reserveForRecording?: boolean } = {},
): Promise<KeepAliveMicSession> {
  clearKeepAliveIdleDisposeTimer();
  const key = keepAliveKey(options);
  const existing = keepAliveSession;
  if (existing?.isActive()) {
    throw new Error('Keep-alive microphone session is already recording.');
  }
  if (existing?.key === key && (keepAliveSessionPromise || !existing.isStaleAfterDeviceChange())) {
    if (reserveForRecording) existing.reserveForRecording();
    try {
      await (keepAliveSessionPromise ?? existing.start());
    } catch (error) {
      if (reserveForRecording) existing.releaseRecordingReservation();
      throw error;
    }
    return existing;
  }
  if (keepAliveSessionPromise) {
    let releasedReason: string | undefined;
    await keepAliveSessionPromise.catch((error: unknown) => {
      if (isKeepAliveSessionDisposedError(error)) {
        releasedReason = readErrorString(error, 'reason') ?? 'dispose';
      }
    });
    if (releasedReason !== undefined && DO_NOT_REBUILD_REASONS.has(releasedReason)) {
      throw new KeepAliveSessionDisposedError(releasedReason);
    }
  }
  if (keepAliveSession) {
    await keepAliveSession.dispose('replaced');
    keepAliveSession = null;
    keepAliveIdleDeadlineAt = undefined;
  }
  const session = new KeepAliveMicSession(options);
  if (reserveForRecording) session.reserveForRecording();
  keepAliveSession = session;
  keepAliveSessionPromise = session.start()
    .then(() => session)
    .catch(async (error: unknown) => {
      if (keepAliveSession === session) {
        await disposeKeepAliveVoiceInputMicrophone('startup_failed');
      } else {
        await session.dispose('startup_failed');
      }
      throw error;
    })
    .finally(() => {
      if (keepAliveSession === session) keepAliveSessionPromise = null;
    });
  return keepAliveSessionPromise;
}

export function prepareVoiceInputMicrophone(options: WebMicAudioEngineOptions): (() => void) | undefined {
  const normalized = normalizeKeepAliveOptions(options);
  if (keepAliveSessionPromise && !keepAliveSession) return;
  if (keepAliveSession && (
    keepAliveSession.isBusy() || keepAliveSession.isStaleAfterDeviceChange() ||
    keepAliveSession.key !== keepAliveKey(normalized)
  )) return;
  const ready = getOrCreateKeepAliveSession(normalized);
  const session = keepAliveSession;
  void ready.then((prepared) => {
    if (options.keepAlive && !prepared.isBusy()) {
      scheduleKeepAliveIdleDispose(prepared, 'idle_timeout_after_prewarm', { refresh: false });
    }
  }).catch(() => undefined);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (options.keepAlive || !session || keepAliveSession !== session) return;
    if (session.isBusy()) {
      session.markStaleForReplacement();
    } else {
      void disposeKeepAliveVoiceInputMicrophone('press_preparation_cancelled').catch(() => undefined);
    }
  };
}

export async function prewarmVoiceInputMicrophone(options: WebMicAudioEngineOptions): Promise<void> {
  const normalized = normalizeKeepAliveOptions(options);
  if (keepAliveSession?.isBusy()) {
    if (keepAliveSession.key !== keepAliveKey(normalized)) {
      keepAliveSession.markStaleForReplacement();
    }
    return;
  }
  if (!isWithinVoiceInputUseWindow()) {
    await disposeKeepAliveVoiceInputMicrophone('idle_timeout_after_use_window');
    return;
  }
  let session: KeepAliveMicSession;
  try {
    session = await getOrCreateKeepAliveSession(normalized);
  } catch (error) {
    if (isKeepAliveSessionDisposedError(error)) return;
    throw error;
  }
  if (session.isActive() || session.isBusy()) return;
  session.deactivate();
  scheduleKeepAliveIdleDispose(session, 'idle_timeout_after_prewarm', { refresh: false });
  await suspendIdleSharedAudioContext(session.context);
}

export async function prewarmVoiceInputMicrophoneWithAutomaticFallback(
  options: WebMicAudioEngineOptions,
  onFallback?: () => void,
): Promise<void> {
  try {
    await prewarmVoiceInputMicrophone(options);
    return;
  } catch (error) {
    if (!options.deviceId || !isSelectedMicrophoneUnavailableError(error)) {
      throw error;
    }
    onFallback?.();
    await prewarmVoiceInputMicrophone({
      ...options,
      deviceId: undefined,
    });
  }
}

export async function disposeKeepAliveVoiceInputMicrophone(reason = 'dispose'): Promise<void> {
  const active = keepAliveSession;
  if (active?.isActive() && !POWER_RELEASE_REASONS.has(reason)) {
    active.markStaleForReplacement();
    return;
  }
  clearKeepAliveIdleDisposeTimer();
  keepAliveIdleDeadlineAt = undefined;
  const session = keepAliveSession;
  keepAliveSession = null;
  keepAliveSessionPromise = null;
  await session?.dispose(reason);
}

async function handleKeepAliveDeviceChange(): Promise<void> {
  const session = keepAliveSession;
  if (session?.handleDeviceChange()) return;
  await disposeKeepAliveVoiceInputMicrophone('devicechange');
}

function clearKeepAliveIdleDisposeTimer(): void {
  if (keepAliveIdleDisposeTimer === undefined) return;
  window.clearTimeout(keepAliveIdleDisposeTimer);
  keepAliveIdleDisposeTimer = undefined;
}

function keepAliveMonotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function noteVoiceInputUse(): void {
  ensureKeepAlivePowerReleaseListener();
  lastVoiceInputUseAt = keepAliveMonotonicNow();
  if (keepAliveSession && !keepAliveSession.isBusy()) {
    scheduleKeepAliveIdleDispose(keepAliveSession, 'idle_timeout_after_use', { refresh: true });
  }
}

function isWithinVoiceInputUseWindow(): boolean {
  if (lastVoiceInputUseAt === undefined) return false;
  return keepAliveMonotonicNow() - lastVoiceInputUseAt < KEEP_ALIVE_MIC_IDLE_TTL_MS;
}

function keepAliveDeadlineAfterLastUse(now: number): number {
  const useAt = lastVoiceInputUseAt ?? now;
  return useAt + KEEP_ALIVE_MIC_IDLE_TTL_MS;
}

function scheduleKeepAliveIdleDispose(
  session: KeepAliveMicSession,
  reason: string,
  { refresh }: { refresh: boolean },
): void {
  if (keepAliveSession !== session) return;
  clearKeepAliveIdleDisposeTimer();
  const now = keepAliveMonotonicNow();
  if (!refresh && keepAliveIdleDeadlineAt !== undefined && keepAliveIdleDeadlineAt <= now) {
    keepAliveIdleDeadlineAt = undefined;
    keepAliveSession = null;
    keepAliveSessionPromise = null;
    void session.dispose('idle_timeout_expired');
    return;
  }
  if (refresh || keepAliveIdleDeadlineAt === undefined) {
    keepAliveIdleDeadlineAt = keepAliveDeadlineAfterLastUse(now);
  }
  const deadlineAt = keepAliveIdleDeadlineAt;
  keepAliveIdleDisposeTimer = window.setTimeout(() => {
    keepAliveIdleDisposeTimer = undefined;
    if (keepAliveSession !== session || session.isActive()) return;
    keepAliveIdleDeadlineAt = undefined;
    keepAliveSession = null;
    keepAliveSessionPromise = null;
    void session.dispose(reason);
  }, Math.max(0, deadlineAt - now));
}

export class WebMicAudioEngine {
  private readonly workletUrl: string;
  private readonly deviceId?: string;
  private readonly targetSampleRate: number;
  private readonly chunkMs: number;
  private readonly audioProcessing: boolean | AudioProcessingConfig;
  private readonly latencyMs?: number;
  private readonly keepAlive: boolean;
  private readonly releaseAfterUse: boolean;
  private readonly onStateChange?: (event: string, details?: Record<string, unknown>) => void;
  private readonly onInterrupted?: (message: string) => void;
  private keepAliveSession?: KeepAliveMicSession;
  private stream?: MediaStream;
  private context?: AudioContext;
  private source?: MediaStreamAudioSourceNode;
  private worklet?: AudioWorkletNode;
  private processor?: ScriptProcessorNode;
  private sink?: GainNode;
  private pending: number[] = [];
  private carry = 0;
  private previousSample = 0;
  private chunkIndex = 0;
  private trackCleanup: Array<() => void> = [];
  private watchdogId?: number;
  private lastAudioFrameAt = 0;
  private ready = false;
  private stopped = true;
  private interrupted = false;
  private usingSharedContext = false;
  private usingKeepAliveSession = false;
  private powerGenerationAtStart = 0;
  private startupAbort?: { promise: Promise<never>; abort: () => void };
  private pcmCallback: (chunk: PcmChunk) => void = () => {};

  constructor(options: WebMicAudioEngineOptions) {
    this.workletUrl = options.workletUrl;
    this.deviceId = options.deviceId;
    this.targetSampleRate = options.targetSampleRate ?? 16_000;
    this.chunkMs = options.chunkMs ?? 100;
    this.audioProcessing = options.audioProcessing ?? true;
    this.latencyMs = options.latencyMs;
    this.keepAlive = options.keepAlive ?? false;
    this.releaseAfterUse = options.releaseAfterUse ?? false;
    this.onStateChange = options.onStateChange;
    this.onInterrupted = options.onInterrupted;
  }

  onPcm16k(callback: (chunk: PcmChunk) => void): void {
    this.pcmCallback = callback;
  }

  async start(): Promise<void> {
    if (this.context) return;
    this.stopped = false;
    this.interrupted = false;
    this.ready = false;
    this.lastAudioFrameAt = Date.now();
    this.powerGenerationAtStart = currentPowerReleaseGeneration();
    const startupAbort = this.beginStartupAbort();
    let skipWorkletPrewarm = false;

    try {
      if (this.keepAlive) {
        try {
          await this.startKeepAlive();
          return;
        } catch (error) {
          if (isSelectedMicrophoneUnavailableError(error)) throw error;
          if (isMicrophonePermissionDeniedError(error)) throw error;
          if (isPowerReleaseCancellation(error)) throw error;
          if (isVoiceInputStartCancelledError(error)) throw error;
          if (isAudioWorkletLoadTimeoutError(error)) {
            skipWorkletPrewarm = true;
            this.onStateChange?.('audio_worklet_prewarm_timeout', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          this.onStateChange?.('keep_alive_unavailable', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      this.assertStartupActive(this.powerGenerationAtStart);
      ensureKeepAlivePowerReleaseListener();
      const powerGenerationAtStart = currentPowerReleaseGeneration();
      liveDirectCaptureEngines.set(this, undefined);

      const audio = buildMediaConstraints({
        deviceId: this.deviceId,
        audioProcessing: this.audioProcessing,
        latencyMs: this.latencyMs,
      });

      let prewarmWorkletTimedOut = skipWorkletPrewarm;
      const sharedContextPromise = skipWorkletPrewarm
        ? Promise.resolve(null)
        : prewarmVoiceInputAudio(this.workletUrl).catch((error) => {
            if (isAudioWorkletLoadTimeoutError(error)) {
              prewarmWorkletTimedOut = true;
              this.onStateChange?.('audio_worklet_prewarm_timeout', {
                error: error instanceof Error ? error.message : String(error),
              });
            }
            return null;
          });
      if (!skipWorkletPrewarm) {
        liveDirectCaptureEngines.set(this, getSharedVoiceInputAudio()?.context);
      }
      const benchmarkFixturePromise = BENCHMARK_FIXTURE_ENABLED
        ? prewarmVoiceInputBenchmarkFixture().catch(() => null)
        : Promise.resolve(null);
      this.assertStartupActive(powerGenerationAtStart);

      try {
        const directStream = await this.awaitDirectStartupStep(
          navigator.mediaDevices.getUserMedia({
            audio,
            video: false,
          }),
          powerGenerationAtStart,
          (stream) => stream.getTracks().forEach((track) => track.stop()),
        ).catch((error) => {
          if (isPowerReleaseCancellation(error) || isVoiceInputStartCancelledError(error)) {
            throw error;
          }
          throw normalizeMicrophoneStartError(error, this.deviceId);
        });

        this.stream = directStream;
        this.assertStartupActive(powerGenerationAtStart);
        this.stream.getAudioTracks().forEach((track) => this.watchTrack(track));
        this.onStateChange?.('stream_started', {
          tracks: this.stream.getAudioTracks().map((track) => ({
            label: track.label,
            enabled: track.enabled,
            muted: track.muted,
            readyState: track.readyState,
            settings: track.getSettings(),
          })),
        });

        const sharedState = await this.awaitDirectStartupStep(
          sharedContextPromise,
          powerGenerationAtStart,
        );
        if (sharedState) {
          this.context = sharedState.context;
          this.usingSharedContext = true;
          this.onStateChange?.('shared_audio_context_used', {
            state: this.context.state,
            sampleRate: this.context.sampleRate,
          });
        } else {
          this.context = new AudioContext();
          this.usingSharedContext = false;
        }
        liveDirectCaptureEngines.set(this, this.context);
        void suspendIdleSharedAudioContext(undefined);
        this.context.onstatechange = () => {
          this.onStateChange?.('context_state_changed', {
            state: this.context?.state,
            sampleRate: this.context?.sampleRate,
          });
          if (this.ready && !this.stopped && this.context?.state !== 'running') {
            this.interrupt(`Microphone audio context stopped (${this.context?.state ?? 'unknown'}). Please try again.`);
          }
        };
        this.onStateChange?.('context_created', {
          state: this.context.state,
          sampleRate: this.context.sampleRate,
        });

        const benchmarkFixture = await this.awaitDirectStartupStep(
          benchmarkFixturePromise,
          powerGenerationAtStart,
        );
        if (benchmarkFixture) {
          this.onStateChange?.('benchmark_fixture_ready', {
            path: benchmarkFixture.path,
            sourceSampleRate: benchmarkFixture.sampleRate,
            durationMs: Math.round(benchmarkFixture.durationMs),
          });
          await this.awaitDirectStartupStep(
            ensureAudioContextRunning(this.context),
            powerGenerationAtStart,
          );
          this.onStateChange?.('context_ready', {
            state: this.context.state,
            sampleRate: this.context.sampleRate,
          });
          this.assertStartupActive(powerGenerationAtStart);
          this.ready = true;
          this.startWatchdog();
          void this.playBenchmarkFixture(benchmarkFixture);
          return;
        }

        this.sink = this.context.createGain();
        this.sink.gain.value = 0;
        this.source = this.context.createMediaStreamSource(this.stream);
        await this.connectProcessor(powerGenerationAtStart, prewarmWorkletTimedOut);
        await this.awaitDirectStartupStep(
          ensureAudioContextRunning(this.context),
          powerGenerationAtStart,
        );
        this.onStateChange?.('context_ready', {
          state: this.context.state,
          sampleRate: this.context.sampleRate,
        });
        this.assertStartupActive(powerGenerationAtStart);
        this.ready = true;
        this.startWatchdog();
      } catch (error) {
        await this.stop().catch(() => undefined);
        if (currentPowerReleaseGeneration() !== powerGenerationAtStart) {
          throw powerReleaseCancellation();
        }
        throw error;
      }
    } finally {
      if (this.startupAbort === startupAbort) {
        this.startupAbort = undefined;
      }
    }
  }

  private beginStartupAbort(): { promise: Promise<never>; abort: () => void } {
    this.startupAbort?.abort();
    let rejectAbort!: (error: Error) => void;
    const promise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    void promise.catch(() => undefined);
    let aborted = false;
    const handle = {
      promise,
      abort: () => {
        if (aborted) return;
        aborted = true;
        rejectAbort(new VoiceInputStartCancelledError());
      },
    };
    this.startupAbort = handle;
    return handle;
  }

  private abortPendingStartup(): void {
    const pending = this.startupAbort;
    this.startupAbort = undefined;
    pending?.abort();
  }

  private async awaitDirectStartupStep<T>(
    step: Promise<T>,
    generationAtStart: number,
    disposeValue?: (value: T) => void,
  ): Promise<T> {
    let disposed = false;
    const disposeOnce = (value: T): void => {
      if (disposed) return;
      disposed = true;
      disposeValue?.(value);
    };

    if (this.stopped) {
      if (disposeValue) {
        void step.then(disposeOnce, () => undefined);
      } else {
        void step.catch(() => undefined);
      }
      throw new VoiceInputStartCancelledError();
    }

    let settled = false;
    if (disposeValue) {
      void step.then(
        (value) => {
          if (settled) return;
          if (this.stopped || currentPowerReleaseGeneration() !== generationAtStart) {
            disposeOnce(value);
          }
        },
        () => undefined,
      );
    } else {
      void step.catch(() => undefined);
    }

    const startupAbort = this.startupAbort;
    try {
      const value = startupAbort ? await Promise.race([step, startupAbort.promise]) : await step;
      settled = true;
      if (currentPowerReleaseGeneration() !== generationAtStart) {
        disposeOnce(value);
        throw powerReleaseCancellation();
      }
      if (this.stopped) {
        disposeOnce(value);
        throw new VoiceInputStartCancelledError();
      }
      return value;
    } catch (error) {
      if (
        currentPowerReleaseGeneration() !== generationAtStart &&
        !isPowerReleaseCancellation(error)
      ) {
        throw powerReleaseCancellation();
      }
      if (
        this.stopped &&
        !isPowerReleaseCancellation(error) &&
        !isVoiceInputStartCancelledError(error)
      ) {
        throw new VoiceInputStartCancelledError();
      }
      throw error;
    }
  }

  private assertStartupActive(generationAtStart: number): void {
    if (currentPowerReleaseGeneration() !== generationAtStart) {
      throw powerReleaseCancellation();
    }
    if (this.stopped) {
      throw new VoiceInputStartCancelledError();
    }
  }

  releaseForPowerEvent(reason: string): void {
    this.onStateChange?.('direct_capture_power_release', { reason });
    if (this.ready) {
      this.interrupt('Microphone input stopped unexpectedly. Please try again.');
    }
    void this.stop().catch((error: unknown) => {
      this.onStateChange?.('direct_capture_power_release_stop_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async stop(): Promise<void> {
    liveDirectCaptureEngines.delete(this);
    const wasRecording = this.ready;
    this.stopped = true;
    this.ready = false;
    this.abortPendingStartup();
    this.clearWatchdog();
    if (wasRecording && currentPowerReleaseGeneration() === this.powerGenerationAtStart) {
      noteVoiceInputUse();
    }
    if (this.usingKeepAliveSession) {
      const session = this.keepAliveSession;
      const sessionContext = session?.context;
      if (this.releaseAfterUse) session?.markStaleForReplacement();
      session?.releaseRecordingReservation();
      if (session && !session.hasRecordingReservations()) {
        session.deactivate();
        if (session.isStaleAfterDeviceChange()) {
          await disposeKeepAliveVoiceInputMicrophone('devicechange_after_recording');
        } else {
          scheduleKeepAliveIdleDispose(session, 'idle_timeout_after_recording', { refresh: true });
          await suspendIdleSharedAudioContext(sessionContext);
        }
      }
      this.keepAliveSession = undefined;
      this.usingKeepAliveSession = false;
      this.stream = undefined;
      this.context = undefined;
      return;
    }
    this.trackCleanup.splice(0).forEach((cleanup) => cleanup());
    if (this.context) this.context.onstatechange = null;
    if (this.processor) this.processor.onaudioprocess = null;
    this.flushPendingFrame(Date.now());
    this.worklet?.port.postMessage({ type: 'dispose' });
    this.worklet?.port.close();
    this.worklet?.disconnect();
    this.processor?.disconnect();
    this.sink?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());

    const context = this.context;
    const usingSharedContext = this.usingSharedContext;
    this.usingSharedContext = false;

    this.processor = undefined;
    this.worklet = undefined;
    this.sink = undefined;
    this.source = undefined;
    this.stream = undefined;
    this.context = undefined;
    this.pending = [];
    this.carry = 0;
    this.previousSample = 0;

    if (context && !usingSharedContext && context.state !== 'closed') {
      await context.close();
    }
    await suspendIdleSharedAudioContext(usingSharedContext ? context : undefined);
  }

  async drainBufferedAudio(): Promise<void> {
    if (this.usingKeepAliveSession) {
      await this.keepAliveSession?.drainBufferedAudio();
      return;
    }
    if (this.worklet) {
      await flushWorkletBufferedAudio(this.worklet);
      return;
    }
    this.flushPendingFrame(Date.now());
  }

  private async startKeepAlive(): Promise<void> {
    this.stopped = false;
    this.interrupted = false;
    this.ready = false;
    this.lastAudioFrameAt = Date.now();
    const session = await this.awaitDirectStartupStep(
      getOrCreateKeepAliveSession({
        workletUrl: this.workletUrl,
        deviceId: this.deviceId,
        targetSampleRate: this.targetSampleRate,
        chunkMs: this.chunkMs,
        audioProcessing: this.audioProcessing,
        latencyMs: this.latencyMs,
      }, { reserveForRecording: true }),
      this.powerGenerationAtStart,
      (prepared) => {
        if (this.releaseAfterUse) prepared.markStaleForReplacement();
        prepared.releaseRecordingReservation();
        if (!prepared.hasRecordingReservations() && !prepared.isActive()) {
          if (prepared.isStaleAfterDeviceChange()) {
            void disposeKeepAliveVoiceInputMicrophone('devicechange_after_cancelled_start');
          } else {
            void suspendIdleSharedAudioContext(prepared.context);
            scheduleKeepAliveIdleDispose(prepared, 'idle_timeout_after_cancelled_start', { refresh: false });
          }
        }
      },
    );
    try {
      this.keepAliveSession = session;
      this.usingKeepAliveSession = true;
      this.context = session.context;
      this.stream = session.stream;
      clearKeepAliveIdleDisposeTimer();
      session.activate({
        callback: (chunk) => {
          this.lastAudioFrameAt = Date.now();
          this.pcmCallback(chunk);
        },
        onStateChange: this.onStateChange,
        onInterrupted: (message) => this.interrupt(message),
      });
    } catch (error) {
      session.releaseRecordingReservation();
      this.keepAliveSession = undefined;
      this.usingKeepAliveSession = false;
      this.context = undefined;
      this.stream = undefined;
      throw error;
    }
    this.onStateChange?.('keep_alive_microphone_started', {
      chunkMs: this.chunkMs,
      contextState: this.context?.state,
      tracks: this.stream?.getAudioTracks().map((track) => this.describeTrack(track)),
    });
    this.ready = true;
    this.startWatchdog();
  }

  private async connectProcessor(
    powerGenerationAtStart: number,
    skipWorkletLoad: boolean,
  ): Promise<void> {
    if (!this.context || !this.source || !this.sink) return;

    if (skipWorkletLoad) {
      this.onStateChange?.('audio_worklet_fallback', {
        error: 'AudioWorklet load timed out during prewarm.',
      });
    } else {
      try {
        if (!this.usingSharedContext) {
          await this.awaitDirectStartupStep(
            loadAudioWorkletModule(this.context, this.workletUrl),
            powerGenerationAtStart,
          );
        }
        this.worklet = new AudioWorkletNode(this.context, PCM16K_WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        this.worklet.port.onmessage = (event: MessageEvent<WorkletPcmMessage>) => {
          if (event.data?.type !== 'pcm16k') return;
          this.lastAudioFrameAt = Date.now();
          this.pcmCallback({
            pcm16k: event.data.pcm16k,
            trace: event.data.trace,
          });
        };
        this.worklet.port.postMessage({
          type: 'config',
          targetSampleRate: this.targetSampleRate,
          chunkMs: this.chunkMs,
          timeOriginMs: Date.now() - this.context.currentTime * 1000,
        });
        this.source.connect(this.worklet);
        this.worklet.connect(this.sink);
        this.sink.connect(this.context.destination);
        this.onStateChange?.('audio_worklet_ready', {
          chunkMs: this.chunkMs,
          targetSampleRate: this.targetSampleRate,
        });
        return;
      } catch (error) {
        if (isPowerReleaseCancellation(error) || isVoiceInputStartCancelledError(error)) {
          throw error;
        }
        this.onStateChange?.('audio_worklet_fallback', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.processor = this.context.createScriptProcessor(1024, 1, 1);
    this.processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      this.handleInputFrame(input, this.context?.sampleRate ?? event.inputBuffer.sampleRate);
    };

    this.source.connect(this.processor);
    this.processor.connect(this.sink);
    this.sink.connect(this.context.destination);
    this.onStateChange?.('script_processor_ready', {
      bufferSize: this.processor.bufferSize,
      chunkMs: this.chunkMs,
      targetSampleRate: this.targetSampleRate,
    });
  }

  private handleInputFrame(input: Float32Array, sourceSampleRate: number): void {
    const capturedAt = Date.now();
    this.lastAudioFrameAt = capturedAt;
    const resampled = this.resample(input, sourceSampleRate, this.targetSampleRate);
    for (const sample of resampled) {
      this.pending.push(sample);
    }

    const chunkSamples = Math.max(160, Math.round(this.targetSampleRate * (this.chunkMs / 1000)));
    while (this.pending.length >= chunkSamples) {
      const frame = this.pending.splice(0, chunkSamples);
      this.emitFrame(frame, capturedAt);
    }
  }

  private flushPendingFrame(capturedAt: number): void {
    if (this.pending.length === 0) return;
    this.emitFrame(this.pending.splice(0), capturedAt);
  }

  private emitFrame(frame: number[], capturedAt: number): void {
    const pcm = new Int16Array(frame.length);
    for (let i = 0; i < frame.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, frame[i]));
      pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }

    const convertedAt = Date.now();
    const pcm16k = pcm.buffer.slice(0);
    this.pcmCallback({
      pcm16k,
      trace: {
        capturedAt,
        convertedAt,
        chunkIndex: this.chunkIndex,
        sampleRate: this.targetSampleRate,
        durationMs: (pcm.length / this.targetSampleRate) * 1000,
      },
    });
    this.chunkIndex += 1;
  }

  private async playBenchmarkFixture(fixture: BenchmarkFixtureAudio): Promise<void> {
    const chunkSamples = Math.max(160, Math.round(this.targetSampleRate * (this.chunkMs / 1000)));
    this.lastAudioFrameAt = Date.now();
    for (let offset = 0; offset < fixture.pcm16k.length && !this.stopped; offset += chunkSamples) {
      const frame = fixture.pcm16k.subarray(offset, Math.min(fixture.pcm16k.length, offset + chunkSamples));
      const capturedAt = Date.now();
      const pcm16k = new ArrayBuffer(frame.byteLength);
      new Int16Array(pcm16k).set(frame);
      this.lastAudioFrameAt = capturedAt;
      this.pcmCallback({
        pcm16k,
        trace: {
          capturedAt,
          convertedAt: capturedAt,
          chunkIndex: this.chunkIndex,
          sampleRate: this.targetSampleRate,
          durationMs: (frame.length / this.targetSampleRate) * 1000,
        },
      });
      this.chunkIndex += 1;
      await new Promise((resolve) => window.setTimeout(resolve, this.chunkMs));
    }
    this.onStateChange?.('benchmark_fixture_finished', {
      durationMs: Math.round(fixture.durationMs),
      chunkIndex: this.chunkIndex,
    });
    const silence = new Int16Array(chunkSamples);
    while (!this.stopped) {
      const capturedAt = Date.now();
      const pcm16k = new ArrayBuffer(silence.byteLength);
      this.lastAudioFrameAt = capturedAt;
      this.pcmCallback({
        pcm16k,
        trace: {
          capturedAt,
          convertedAt: capturedAt,
          chunkIndex: this.chunkIndex,
          sampleRate: this.targetSampleRate,
          durationMs: (silence.length / this.targetSampleRate) * 1000,
        },
      });
      this.chunkIndex += 1;
      await new Promise((resolve) => window.setTimeout(resolve, this.chunkMs));
    }
  }

  private watchTrack(track: MediaStreamTrack): void {
    const onEnded = (): void => {
      this.onStateChange?.('track_ended', this.describeTrack(track));
      this.interrupt('Microphone input stopped unexpectedly. Please try again.');
    };
    const onMute = (): void => {
      this.onStateChange?.('track_muted', this.describeTrack(track));
    };
    const onUnmute = (): void => {
      this.onStateChange?.('track_unmuted', this.describeTrack(track));
    };
    track.addEventListener('ended', onEnded);
    track.addEventListener('mute', onMute);
    track.addEventListener('unmute', onUnmute);
    this.trackCleanup.push(() => {
      track.removeEventListener('ended', onEnded);
      track.removeEventListener('mute', onMute);
      track.removeEventListener('unmute', onUnmute);
    });
  }

  private describeTrack(track: MediaStreamTrack): Record<string, unknown> {
    return {
      label: track.label,
      enabled: track.enabled,
      muted: track.muted,
      readyState: track.readyState,
    };
  }

  private startWatchdog(): void {
    this.clearWatchdog();
    noteVoiceInputUse();
    this.watchdogId = window.setInterval(() => this.checkAudioHealth(), AUDIO_FRAME_WATCHDOG_INTERVAL_MS);
  }

  private clearWatchdog(): void {
    if (this.watchdogId === undefined) return;
    window.clearInterval(this.watchdogId);
    this.watchdogId = undefined;
  }

  private checkAudioHealth(): void {
    if (this.stopped || !this.ready) return;
    const elapsedMs = Date.now() - this.lastAudioFrameAt;
    if (elapsedMs <= AUDIO_FRAME_STALL_TIMEOUT_MS) return;
    this.onStateChange?.('audio_frame_stalled', {
      elapsedMs,
      contextState: this.context?.state,
      tracks: this.stream?.getAudioTracks().map((track) => this.describeTrack(track)),
    });
    this.interrupt('Microphone input stopped unexpectedly. Please try again.');
  }

  private interrupt(message: string): void {
    if (this.stopped || this.interrupted) return;
    this.interrupted = true;
    if (this.context && (this.usingSharedContext || this.usingKeepAliveSession)) {
      invalidateSharedVoiceInputAudio(this.context);
      retiredSharedAudioContexts.add(this.context);
      invalidatedSharedAudioContexts.add(this.context);
      if (keepAliveSession?.context === this.context) {
        keepAliveSession.markStaleForReplacement();
      }
    }
    this.onInterrupted?.(message);
  }

  private resample(input: Float32Array, fromRate: number, toRate: number): number[] | Float32Array {
    if (input.length === 0) return [];
    if (fromRate === toRate) return input;

    const ratio = fromRate / toRate;
    const output: number[] = [];
    let sourceIndex = this.carry;

    while (sourceIndex < input.length - 1) {
      const left = Math.floor(sourceIndex);
      const right = Math.min(left + 1, input.length - 1);
      const fraction = sourceIndex - left;
      const leftSample = left < 0 ? this.previousSample : input[left];
      output.push(leftSample + (input[right] - leftSample) * fraction);
      sourceIndex += ratio;
    }

    this.carry = sourceIndex - input.length;
    this.previousSample = input[input.length - 1];
    return output;
  }
}

function flushWorkletBufferedAudio(worklet?: AudioWorkletNode): Promise<void> {
  if (!worklet) return Promise.resolve();
  const flushId = Date.now() + Math.random();
  return new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      window.clearTimeout(timer);
      worklet.port.removeEventListener('message', handleFlushMessage);
      resolve();
    };
    const timer = window.setTimeout(finish, AUDIO_DRAIN_TIMEOUT_MS);
    const handleFlushMessage = (event: MessageEvent<WorkletPcmMessage>) => {
      if (event.data?.type === 'flushed' && event.data.flushId === flushId) {
        finish();
      }
    };
    worklet.port.addEventListener('message', handleFlushMessage);
    worklet.port.postMessage({ type: 'flush', flushId });
  });
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    void disposeVoiceInputAudioModuleForHmr();
  });
}
