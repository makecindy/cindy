import {
  UnavailabilityError,
  requireNativeModule,
  type EventSubscription,
} from 'expo-modules-core';
import type { AudioTrace } from '@cindy/voice-input-core';
import { i18n } from '@/i18n';
import { logMobileVoice, tryMobileVoiceDiagnostics, type MobileVoiceDiagnosticPort } from '@/session/mobileVoiceDiagnostics';

export type MobileRealtimeAudioChunk = {
  pcm16: ArrayBuffer;
  trace: AudioTrace;
  timestampSource?: 'hardware' | 'delivery';
  captureRound?: number;
  drained?: boolean;
  playStartCue?: (onPlaybackRequested?: () => boolean | void) => Promise<boolean>;
};

type NativeCaptureRecovery = {
  trigger: string;
  restarts: number;
  rebuilds: number;
  rebuildReason?: string;
  errorCode?: number;
  failure?: string;
  firstChunkMs?: number;
};

function logCaptureRecovery(captureId: string, recovery: NativeCaptureRecovery | undefined): void {
  if (!recovery) return;
  tryMobileVoiceDiagnostics(() => {
    const { trigger, restarts, rebuilds, rebuildReason, errorCode, failure, firstChunkMs } = recovery;
    logMobileVoice(failure ? 'warn' : 'info', 'voice call capture recovery', {
      captureId, trigger, restarts, rebuilds, rebuildReason, errorCode, failure, firstChunkMs,
    });
  });
}

type NativeAudioChunkEvent = {
  captureRecovery?: NativeCaptureRecovery;
  startCueInputPortTypes?: string[];
  resumedAfterInterruption?: boolean;
  captureRound?: number;
  interruptionReason?: number;
  captureId?: string;
  base64Pcm16: string;
  capturedAt: number;
  chunkIndex: number;
  sampleRate: number;
  durationMs: number;
};

type NativeAudioErrorEvent = {
  captureRecovery?: NativeCaptureRecovery;
  playbackFailed?: boolean;
  interruptionOutcome?: string;
  interruptionReason?: number;
  message: string;
  captureId?: string;
};

type NativePlaybackLevelEvent = {
  itemId: string;
  level: number;
  playedMs: number;
};

type NativePlaybackFinishedEvent = {
  itemId: string;
  playedMs: number;
};

type NativeCaptureRouteChange = {
  captureId: string;
  reason?: number;
  previousInputPortTypes?: string[];
  previousOutputPortTypes?: string[];
  routeInputPortTypes: string[];
  routeOutputPortTypes: string[];
  afterSessionActivationMs?: number;
};

type NativeRealtimeAudioModule = {
  supportsRouteDiagnostics?(): boolean;
  playDictationStartCue?(captureId: string): Promise<boolean>;
  playDictationEndCue?(wav: Uint8Array): Promise<'played' | 'unowned' | 'skipped'>;
  start(options?: {
    sampleRate?: number;
    bufferSize?: number;
    captureId?: string;
    enableStartCue?: boolean;
    voiceProcessing?: boolean;
    allowBackground?: boolean;
    allowKeyboardBackground?: boolean;
    playbackSampleRate?: number;
    captureMuted?: boolean;
    captureRound?: number;
  }): Promise<{
    backend?: 'ios-native' | 'android-native';
    inputPortTypes: string[];
    routeInputs?: MobileVoiceDiagnosticPort[];
    routeOutputs?: MobileVoiceDiagnosticPort[];
    beforeCategoryInputs?: MobileVoiceDiagnosticPort[];
    beforeCategoryOutputs?: MobileVoiceDiagnosticPort[];
    beforeActivationInputs?: MobileVoiceDiagnosticPort[];
    beforeActivationOutputs?: MobileVoiceDiagnosticPort[];
    beforeActivationAvailableInputs?: MobileVoiceDiagnosticPort[];
    availableInputPortTypes?: string[];
    setCategoryMs?: number;
    setActiveMs?: number;
    captureStartMs?: number;
    inputSampleRate: number;
    inputChannels: number;
    ioBufferDurationMs?: number;
    sessionActivatedAt?: number;
    engineStartedAt?: number;
    sessionCategory?: string;
    sessionMode?: string;
    voiceProcessingActive?: boolean;
    captureRound?: number;
  } | void>;
  stop(): Promise<void>;
  stopAndDrain?(afterIndex: number, stoppedAt: number): Promise<NativeAudioChunkEvent[]>;
  prewarm(): Promise<void>;
  enqueuePlayback?(
    itemId: string,
    base64Pcm16: string,
    sampleRate: number,
    done: boolean,
  ): Promise<boolean>;
  stopPlayback?(): Promise<{ itemId?: string | null; playedMs: number }>;
  setCaptureMuted?(muted: boolean, round?: number): Promise<void>;
  setAllowBackground?(allow: boolean): Promise<void>;
  playCue?(kind: 'connected' | 'disconnect' | 'reconnected'): Promise<void>;
};

type NativeRealtimeAudioEvents = {
  onAudioChunk: (event: NativeAudioChunkEvent) => void;
  onAudioError: (event: NativeAudioErrorEvent) => void;
  onCaptureRouteChange: (event: NativeCaptureRouteChange) => void;
  onPlaybackLevel: (event: NativePlaybackLevelEvent) => void;
  onPlaybackFinished: (event: NativePlaybackFinishedEvent) => void;
};

type ExpoAudioStreamBufferEvent = {
  data: ArrayBuffer;
  sampleRate: number;
  channels: number;
  timestamp: number;
};

type ExpoAudioStreamStatusEvent = {
  isStreaming: boolean;
};

type ExpoAudioStreamEvents = {
  audioStreamBuffer: (event: ExpoAudioStreamBufferEvent) => void;
  audioStreamStatus: (event: ExpoAudioStreamStatusEvent) => void;
};

type NativeEventSource<TEvents extends Record<string, (event: never) => void>> = {
  addListener<EventName extends keyof TEvents>(
    eventName: EventName,
    listener: TEvents[EventName],
  ): EventSubscription;
};

type NativeRealtimeAudioBinding =
  & NativeRealtimeAudioModule
  & NativeEventSource<NativeRealtimeAudioEvents>;

type RealtimeAudioNativeBinding = {
  module: NativeRealtimeAudioBinding;
};

type ExpoAudioStream = NativeEventSource<ExpoAudioStreamEvents> & {
  readonly id: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly isStreaming: boolean;
  start(): Promise<void>;
  stop(): void;
  release(): void;
};

type ExpoAudioNativeModule = {
  AudioStream: new (options: {
    sampleRate: number;
    channels: number;
    encoding: 'int16';
  }) => ExpoAudioStream;
};

type ExpoAudioPcm16ResampleState = {
  sourceSampleRate: number;
  sourceChannels: number;
  targetSampleRate: number;
  sourceFramesConsumed: number;
  outputFramesProduced: number;
};

const DEFAULT_NATIVE_AUDIO_BUFFER_SIZE = 4096;
const CUSTOM_NATIVE_FIRST_CHUNK_RECOVERY_MS = 5_500;
const CUSTOM_NATIVE_FIRST_CHUNK_FINAL_TIMEOUT_MS = 3_500;
const EXPO_AUDIO_STREAM_STALL_TIMEOUT_MS = 5_000;
const EXPO_AUDIO_STREAM_WATCHDOG_INTERVAL_MS = 1_000;

let nativeBinding: RealtimeAudioNativeBinding | null | undefined;
let expoAudioNativeModule: ExpoAudioNativeModule | null | undefined;
let customNativeCaptureReleased: Promise<void> = Promise.resolve();
let nextCaptureId = 0;
let nativePrewarm: Promise<void> | undefined;

export function isMobileRealtimeAudioAvailable(): boolean {
  if (isE2eMockRealtimeAudioEnabled()) return true;
  return getNativeBinding() !== null || getExpoAudioNativeModule() !== null;
}

export function shouldShowMobileVoiceUi(
  platform: string,
): boolean {
  if (isE2eMockRealtimeAudioEnabled()) return true;
  return platform !== 'android' || isMobileRealtimeAudioAvailable();
}

export async function startMobileRealtimeAudio(
  options: {
    onChunk: (chunk: MobileRealtimeAudioChunk) => boolean | void;
    onError?: (error: Error) => void;
    sampleRate?: number;
    bufferSize?: number;
    signal?: AbortSignal;
    enableStartCue?: boolean;
    allowKeyboardBackground?: boolean;
  },
): Promise<(stoppedAt?: number) => Promise<void>> {
  if (isE2eMockRealtimeAudioEnabled()) {
    return startE2eMockRealtimeAudio(options);
  }
  const binding = getNativeBinding();
  if (binding) {
    return startCustomNativeRealtimeAudio(binding, options);
  }
  const expoAudioModule = getExpoAudioNativeModule();
  if (expoAudioModule) {
    return startExpoAudioRealtimeAudio(expoAudioModule, options);
  }
  throw new UnavailabilityError('Cindy mobile voice input', 'realtime microphone PCM capture');
}

const START_CUE_ROUTE_WAIT_MS = 200;
const START_CUE_INPUT_PORT_TYPES = new Set(['BluetoothHFP', 'BluetoothLE', 'CarAudio']);

async function startCustomNativeRealtimeAudio(
  binding: RealtimeAudioNativeBinding,
  options: {
    onChunk: (chunk: MobileRealtimeAudioChunk) => boolean | void;
    onError?: (error: Error) => void;
    sampleRate?: number;
    bufferSize?: number;
    signal?: AbortSignal;
    enableStartCue?: boolean;
    allowKeyboardBackground?: boolean;
  },
): Promise<(stoppedAt?: number) => Promise<void>> {
  if (options.signal?.aborted) {
    throw createRealtimeAudioAbortError();
  }
  const previousCapture = customNativeCaptureReleased;
  let releaseCapture!: () => void;
  const currentCapture = new Promise<void>((resolve) => { releaseCapture = resolve; });
  customNativeCaptureReleased = previousCapture.then(() => currentCapture);
  try {
    await waitForCaptureOrAbort(previousCapture, options.signal);
  } catch (error) {
    releaseCapture();
    throw error;
  }
  if (options.signal?.aborted) {
    releaseCapture();
    throw createRealtimeAudioAbortError();
  }
  const subscriptions: EventSubscription[] = [];
  let activeCaptureId = String(++nextCaptureId);
  const enableStartCue = options.enableStartCue === true && typeof binding.module.playDictationStartCue === 'function';
  let startCueRequested = false;
  let startCueRouteAllowed: boolean | undefined;
  let finishStartCueRouteWait: ((allowed: boolean) => void) | undefined;
  const settleStartCueRoute = (allowed: boolean): void => {
    startCueRouteAllowed = allowed;
    finishStartCueRouteWait?.(allowed);
  };
  const readStartCueRoute = (input: Awaited<ReturnType<NativeRealtimeAudioModule['start']>>): void => {
    if (!enableStartCue || startCueRouteAllowed !== undefined) return;
    let allowed = false;
    tryMobileVoiceDiagnostics(() => {
      const ports = input?.inputPortTypes;
      const route = input?.routeInputs;
      allowed = (Array.isArray(ports) && ports.some(port => START_CUE_INPUT_PORT_TYPES.has(port)))
        || (Array.isArray(route) && route.some(port => START_CUE_INPUT_PORT_TYPES.has(port?.portType)));
    });
    settleStartCueRoute(allowed);
  };
  const sessionCaptureIds = new Set([activeCaptureId]);
  let lastChunkIndex = -1;
  let currentCaptureDeliveredChunk = false;
  let firstChunkRecovered = false;
  let stoppingRequested = false;
  let errorReported = false;
  let firstChunkTimer: ReturnType<typeof setTimeout> | null = null;
  let restartInFlight: Promise<void> | null = null;
  let stopping: Promise<void> | undefined;
  const clearFirstChunkTimer = (): void => {
    if (firstChunkTimer !== null) {
      clearTimeout(firstChunkTimer);
      firstChunkTimer = null;
    }
  };
  const deliver = (event: NativeAudioChunkEvent, drained = false): void => {
    if (event.captureId !== undefined && event.captureId !== activeCaptureId) return;
    if (event.chunkIndex <= lastChunkIndex) return;
    if (enableStartCue && !drained && !currentCaptureDeliveredChunk && Array.isArray(event.startCueInputPortTypes)) {
      settleStartCueRoute(event.startCueInputPortTypes.some(port => START_CUE_INPUT_PORT_TYPES.has(port)));
    }
    currentCaptureDeliveredChunk = true;
    clearFirstChunkTimer();
    const captureId = activeCaptureId;
    const playStartCue = enableStartCue && !drained && !startCueRequested && startCueRouteAllowed !== false ? async (onPlaybackRequested?: () => boolean | void) => {
      if (stoppingRequested || activeCaptureId !== captureId || startCueRequested) return false;
      startCueRequested = true;
      const deadline = performance.now() + START_CUE_ROUTE_WAIT_MS;
      const allowed = startCueRouteAllowed ?? await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => finishStartCueRouteWait?.(false), START_CUE_ROUTE_WAIT_MS);
        finishStartCueRouteWait = result => {
          clearTimeout(timer);
          finishStartCueRouteWait = undefined;
          resolve(result);
        };
      });
      if (!allowed || performance.now() > deadline || stoppingRequested || activeCaptureId !== captureId) return false;
      if (onPlaybackRequested?.() === false) return false;
      return await binding.module.playDictationStartCue?.(captureId) ?? false;
    } : undefined;
    const accepted = options.onChunk({
      pcm16: decodeBase64ToArrayBuffer(event.base64Pcm16),
      trace: {
        capturedAt: event.capturedAt,
        convertedAt: Date.now(),
        chunkIndex: event.chunkIndex,
        sampleRate: event.sampleRate,
        durationMs: event.durationMs,
      },
      timestampSource: binding.module.stopAndDrain ? 'hardware' : 'delivery',
      ...(drained ? { drained: true } : {}),
      ...(playStartCue ? { playStartCue } : {}),
    });
    if (accepted !== false) lastChunkIndex = event.chunkIndex;
  };
  const stopCapture = (stopRequestedAt?: number, drain = true): Promise<void> => {
    stoppingRequested = true;
    settleStartCueRoute(false);
    clearFirstChunkTimer();
    stopping ??= (async () => {
      const stoppedAt = stopRequestedAt ?? Date.now();
      try {
        await restartInFlight?.catch(() => undefined);
        try {
          subscriptions.splice(0).forEach((subscription) => subscription.remove());
        } finally {
          if (drain && binding.module.stopAndDrain) {
            const chunks = await binding.module.stopAndDrain(lastChunkIndex, stoppedAt);
            for (const chunk of chunks) deliver(chunk, true);
          } else if (binding.module.stop) {
            await binding.module.stop();
          } else if (binding.module.stopAndDrain) {
            await binding.module.stopAndDrain(lastChunkIndex, stoppedAt);
          }
        }
      } finally {
        releaseCapture();
      }
    })();
    return stopping;
  };
  const reportFailure = (error: Error): void => {
    if (stoppingRequested || errorReported) return;
    errorReported = true;
    void stopCapture(undefined, false).catch(() => undefined);
    options.onError?.(error);
  };
  const diagnosticPorts = (ports: MobileVoiceDiagnosticPort[] | undefined) =>
    Array.isArray(ports) ? ports.map(({ portType, hasHardwareVoiceCallProcessing, isSpatialAudioEnabled, channelCount }) => ({
      portType: typeof portType === 'string' ? portType : 'unknown',
      ...(typeof hasHardwareVoiceCallProcessing === 'boolean' ? { hasHardwareVoiceCallProcessing } : {}),
      ...(typeof isSpatialAudioEnabled === 'boolean' ? { isSpatialAudioEnabled } : {}),
      ...(typeof channelCount === 'number' ? { channelCount } : {}),
    })) : undefined;
  const logCaptureInput = (
    input: Awaited<ReturnType<NativeRealtimeAudioModule['start']>>,
  ) => tryMobileVoiceDiagnostics(() => {
    const routeFields = {
      routeInputs: diagnosticPorts(input?.routeInputs),
      routeOutputs: diagnosticPorts(input?.routeOutputs),
      beforeCategoryInputs: diagnosticPorts(input?.beforeCategoryInputs),
      beforeCategoryOutputs: diagnosticPorts(input?.beforeCategoryOutputs),
      beforeActivationInputs: diagnosticPorts(input?.beforeActivationInputs),
      beforeActivationOutputs: diagnosticPorts(input?.beforeActivationOutputs),
      beforeActivationAvailableInputs: diagnosticPorts(input?.beforeActivationAvailableInputs),
    };
    logMobileVoice('debug', 'capture input', {
      backend: input?.backend ?? 'ios-native',
      ...(input?.sessionMode ? { sessionMode: input.sessionMode, sessionCategory: input.sessionCategory } : {}),
      inputPortTypes: input?.inputPortTypes ?? ['unknown'],
      ...Object.fromEntries(Object.entries(routeFields).filter(([, ports]) => ports !== undefined)),
      ...(input?.availableInputPortTypes === undefined ? {} : { availableInputPortTypes: input.availableInputPortTypes }),
      ...(input?.setCategoryMs === undefined ? {} : { setCategoryMs: input.setCategoryMs }),
      ...(input?.setActiveMs === undefined ? {} : { setActiveMs: input.setActiveMs }),
      ...(input?.captureStartMs === undefined ? {} : { captureStartMs: input.captureStartMs }),
      inputSampleRate: input?.inputSampleRate,
      inputChannels: input?.inputChannels,
      ...(input?.ioBufferDurationMs === undefined ? {} : {
        ioBufferDurationMs: input.ioBufferDurationMs,
        sessionActivatedAt: input.sessionActivatedAt,
        engineStartedAt: input.engineStartedAt,
      }),
    });
  });
  const scheduleFirstChunkWatchdog = (delayMs: number): void => {
    clearFirstChunkTimer();
    if (stoppingRequested || currentCaptureDeliveredChunk) return;
    firstChunkTimer = setTimeout(() => {
      firstChunkTimer = null;
      if (stoppingRequested || currentCaptureDeliveredChunk) return;
      if (firstChunkRecovered) {
        reportFailure(new Error(i18n.t('composer.voice.incomplete')));
        return;
      }
      firstChunkRecovered = true;
      logMobileVoice('warn', 'capture first-chunk stall, restarting native audio', {
        captureId: activeCaptureId,
      });
      restartInFlight = (async () => {
        try {
          if (binding.module.stop) {
            await binding.module.stop();
          } else if (binding.module.stopAndDrain) {
            await binding.module.stopAndDrain(lastChunkIndex, Date.now());
          }
          if (stoppingRequested) return;
          activeCaptureId = String(++nextCaptureId);
          startCueRouteAllowed = undefined;
          sessionCaptureIds.add(activeCaptureId);
          lastChunkIndex = -1;
          currentCaptureDeliveredChunk = false;
          const restarted = await binding.module.start({
            sampleRate: options.sampleRate ?? 16_000,
            bufferSize: options.bufferSize ?? DEFAULT_NATIVE_AUDIO_BUFFER_SIZE,
            captureId: activeCaptureId,
            ...(enableStartCue ? { enableStartCue } : {}),
            ...(options.allowKeyboardBackground ? { allowKeyboardBackground: true } : {}),
          });
          if (stoppingRequested) return;
          readStartCueRoute(restarted);
          logCaptureInput(restarted);
          if (!currentCaptureDeliveredChunk) {
            scheduleFirstChunkWatchdog(CUSTOM_NATIVE_FIRST_CHUNK_FINAL_TIMEOUT_MS);
          }
        } catch (error) {
          reportFailure(error instanceof Error ? error : new Error(String(error)));
        }
      })().finally(() => {
        restartInFlight = null;
      });
    }, delayMs);
  };
  try {
    subscriptions.push(binding.module.addListener('onAudioChunk', (event) => {
      if (stoppingRequested) return;
      deliver(event);
    }));
    subscriptions.push(binding.module.addListener('onAudioError', (event) => {
      if (stoppingRequested) return;
      if (event.captureId !== undefined && !sessionCaptureIds.has(event.captureId)) return;
      reportFailure(new Error(event.message));
    }));
    tryMobileVoiceDiagnostics(() => {
      if (!binding.module.supportsRouteDiagnostics?.()) return;
      subscriptions.push(binding.module.addListener('onCaptureRouteChange', event => {
        tryMobileVoiceDiagnostics(() => {
          if (stoppingRequested || event.captureId !== activeCaptureId) return;
          logMobileVoice('debug', 'capture route changed', {
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.previousInputPortTypes === undefined ? {} : { previousInputPortTypes: event.previousInputPortTypes }),
            ...(event.previousOutputPortTypes === undefined ? {} : { previousOutputPortTypes: event.previousOutputPortTypes }),
            routeInputPortTypes: event.routeInputPortTypes,
            routeOutputPortTypes: event.routeOutputPortTypes,
            ...(event.afterSessionActivationMs === undefined ? {} : { afterSessionActivationMs: event.afterSessionActivationMs }),
          });
        });
      }));
    });
    const input = await binding.module.start({
      sampleRate: options.sampleRate ?? 16_000,
      bufferSize: options.bufferSize ?? DEFAULT_NATIVE_AUDIO_BUFFER_SIZE,
      captureId: activeCaptureId,
      ...(enableStartCue ? { enableStartCue } : {}),
      ...(options.allowKeyboardBackground ? { allowKeyboardBackground: true } : {}),
    });
    if (stoppingRequested || options.signal?.aborted) {
      await stopCapture(undefined, false).catch(() => undefined);
      if (options.signal?.aborted) {
        throw createRealtimeAudioAbortError();
      }
      return (stopRequestedAt) => stopCapture(stopRequestedAt);
    }
    readStartCueRoute(input);
    logCaptureInput(input);
    scheduleFirstChunkWatchdog(CUSTOM_NATIVE_FIRST_CHUNK_RECOVERY_MS);
  } catch (error) {
    stoppingRequested = true;
    settleStartCueRoute(false);
    clearFirstChunkTimer();
    try {
      subscriptions.splice(0).forEach((subscription) => subscription.remove());
    } finally {
      releaseCapture();
    }
    throw error;
  }

  return (stopRequestedAt) => stopCapture(stopRequestedAt);
}

async function startExpoAudioRealtimeAudio(
  module: ExpoAudioNativeModule,
  options: {
    onChunk: (chunk: MobileRealtimeAudioChunk) => boolean | void;
    onError?: (error: Error) => void;
    sampleRate?: number;
  },
): Promise<() => Promise<void>> {
  const targetSampleRate = normalizeSampleRate(options.sampleRate);
  const convertPcm16 = createExpoAudioPcm16Converter(targetSampleRate);
  const stream = new module.AudioStream({
    sampleRate: targetSampleRate,
    channels: 1,
    encoding: 'int16',
  });
  let streamStarted = false;
  let stopping = false;
  let failureReported = false;
  let chunkIndex = 0;
  let lastChunkAt = Date.now();
  let watchdog: ReturnType<typeof setInterval> | null = null;
  const subscriptions: EventSubscription[] = [];

  const stopStream = (): void => {
    if (stopping) return;
    stopping = true;
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    subscriptions.splice(0).forEach((subscription) => subscription.remove());
    try {
      stream.stop();
    } catch {
    }
    try {
      stream.release();
    } catch {
    }
  };

  const reportFailure = (): void => {
    if (stopping || failureReported) return;
    failureReported = true;
    stopStream();
    options.onError?.(new Error(i18n.t('composer.voice.incomplete')));
  };

  subscriptions.push(
    stream.addListener('audioStreamBuffer', (event) => {
      if (stopping) return;
      const capturedAt = Date.now();
      lastChunkAt = capturedAt;
      let pcm16: ArrayBuffer;
      try {
        pcm16 = convertPcm16(
          event.data,
          event.sampleRate,
          event.channels,
        );
      } catch {
        reportFailure();
        return;
      }
      if (pcm16.byteLength === 0) return;
      const convertedAt = Date.now();
      options.onChunk({
        pcm16,
        trace: {
          capturedAt,
          convertedAt,
          chunkIndex,
          sampleRate: targetSampleRate,
          durationMs: pcm16.byteLength / 2 / targetSampleRate * 1_000,
        },
      });
      chunkIndex += 1;
    }),
    stream.addListener('audioStreamStatus', (event) => {
      if (!event.isStreaming && streamStarted && !stopping) {
        reportFailure();
      }
    }),
  );

  try {
    await stream.start();
    logMobileVoice('debug', 'capture input', {
      backend: 'expo-audio',
      inputPortTypes: ['unknown'],
      inputSampleRate: stream.sampleRate,
      inputChannels: stream.channels,
    });
    streamStarted = true;
    lastChunkAt = Date.now();
    watchdog = setInterval(() => {
      if (Date.now() - lastChunkAt > EXPO_AUDIO_STREAM_STALL_TIMEOUT_MS) {
        reportFailure();
      }
    }, EXPO_AUDIO_STREAM_WATCHDOG_INTERVAL_MS);
  } catch (error) {
    stopStream();
    throw error;
  }

  return async () => {
    stopStream();
  };
}

export function requestNativeDictationEndCue(wav: Uint8Array, onDeclined: () => void): boolean {
  if (isE2eMockRealtimeAudioEnabled()) return false;
  const native = getNativeBinding()?.module;
  if (!native?.playDictationEndCue) return false;
  void native.playDictationEndCue(wav).then(
    (result) => { if (result === 'unowned') onDeclined(); },
    () => undefined,
  );
  return true;
}

export function prewarmMobileRealtimeAudio(): void {
  if (isE2eMockRealtimeAudioEnabled()) return;
  const binding = getNativeBinding();
  if (!binding) return;
  nativePrewarm ??= binding.module.prewarm().catch(() => undefined).finally(() => {
    nativePrewarm = undefined;
  });
}

export const __testing = {
  decodeBase64ToArrayBuffer,
  convertExpoAudioPcm16,
  createExpoAudioPcm16Converter,
  resetNativeBindingForTests: () => {
    nativeBinding = undefined;
    expoAudioNativeModule = undefined;
  },
};

function getNativeBinding(): RealtimeAudioNativeBinding | null {
  if (nativeBinding !== undefined) return nativeBinding;
  try {
    const module = requireNativeModule<NativeRealtimeAudioBinding>('XdtMobileRealtimeAudio');
    nativeBinding = {
      module,
    };
  } catch {
    nativeBinding = null;
  }
  return nativeBinding ?? null;
}

function getExpoAudioNativeModule(): ExpoAudioNativeModule | null {
  if (expoAudioNativeModule !== undefined) return expoAudioNativeModule;
  try {
    const module = requireNativeModule<ExpoAudioNativeModule>('ExpoAudio');
    expoAudioNativeModule =
      typeof module.AudioStream === 'function'
        ? module
        : null;
  } catch {
    expoAudioNativeModule = null;
  }
  return expoAudioNativeModule ?? null;
}

export function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = typeof atob === 'function'
    ? atob(base64)
    : decodeBase64(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function decodeBase64(base64: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = base64.replace(/=+$/, '');
  let buffer = 0;
  let bits = 0;
  let output = '';
  for (const char of clean) {
    const value = alphabet.indexOf(char);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output += String.fromCharCode((buffer >> bits) & 0xff);
    }
  }
  return output;
}

function normalizeSampleRate(sampleRate: number | undefined): number {
  if (sampleRate === undefined) return 16_000;
  if (!Number.isFinite(sampleRate) || sampleRate < 8_000 || sampleRate > 192_000) {
    throw new RangeError(`Unsupported realtime audio sample rate: ${sampleRate}`);
  }
  return Math.round(sampleRate);
}

function createExpoAudioPcm16Converter(
  targetSampleRate: number,
): (
  input: ArrayBuffer,
  sourceSampleRate: number,
  sourceChannels: number,
) => ArrayBuffer {
  const state: ExpoAudioPcm16ResampleState = {
    sourceSampleRate: 0,
    sourceChannels: 0,
    targetSampleRate,
    sourceFramesConsumed: 0,
    outputFramesProduced: 0,
  };
  return (input, sourceSampleRate, sourceChannels) => convertExpoAudioPcm16(
    input,
    sourceSampleRate,
    sourceChannels,
    targetSampleRate,
    state,
  );
}

function convertExpoAudioPcm16(
  input: ArrayBuffer,
  sourceSampleRate: number,
  sourceChannels: number,
  targetSampleRate: number,
  state?: ExpoAudioPcm16ResampleState,
): ArrayBuffer {
  if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
    throw new RangeError(`Invalid source sample rate: ${sourceSampleRate}`);
  }
  if (!Number.isInteger(sourceChannels) || sourceChannels <= 0) {
    throw new RangeError(`Invalid source channel count: ${sourceChannels}`);
  }
  if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
    throw new RangeError(`Invalid target sample rate: ${targetSampleRate}`);
  }

  const resampleState = state ?? {
    sourceSampleRate,
    sourceChannels,
    targetSampleRate,
    sourceFramesConsumed: 0,
    outputFramesProduced: 0,
  };
  if (
    resampleState.sourceSampleRate !== sourceSampleRate
    || resampleState.sourceChannels !== sourceChannels
    || resampleState.targetSampleRate !== targetSampleRate
  ) {
    resampleState.sourceSampleRate = sourceSampleRate;
    resampleState.sourceChannels = sourceChannels;
    resampleState.targetSampleRate = targetSampleRate;
    resampleState.sourceFramesConsumed = 0;
    resampleState.outputFramesProduced = 0;
  }

  const bytesPerFrame = sourceChannels * 2;
  const sourceFrameCount = Math.floor(input.byteLength / bytesPerFrame);
  if (sourceFrameCount === 0) return new ArrayBuffer(0);
  const sourceFrameStart = resampleState.sourceFramesConsumed;
  const sourceFrameEnd = sourceFrameStart + sourceFrameCount;
  const outputFrameEnd = Math.ceil(
    sourceFrameEnd * targetSampleRate / sourceSampleRate,
  );
  const outputFrameCount = outputFrameEnd - resampleState.outputFramesProduced;

  if (sourceChannels === 1 && sourceSampleRate === targetSampleRate) {
    resampleState.sourceFramesConsumed = sourceFrameEnd;
    resampleState.outputFramesProduced = outputFrameEnd;
    const alignedByteLength = sourceFrameCount * bytesPerFrame;
    return input.byteLength === alignedByteLength
      ? input
      : input.slice(0, alignedByteLength);
  }

  const inputView = new DataView(input);
  const output = new ArrayBuffer(outputFrameCount * 2);
  const outputView = new DataView(output);

  for (let outputIndex = 0; outputIndex < outputFrameCount; outputIndex += 1) {
    const globalOutputFrameIndex =
      resampleState.outputFramesProduced + outputIndex;
    const sourceFrameIndex = Math.floor(
      globalOutputFrameIndex * sourceSampleRate / targetSampleRate,
    ) - sourceFrameStart;
    if (sourceFrameIndex < 0 || sourceFrameIndex >= sourceFrameCount) {
      throw new RangeError(
        `Invalid realtime audio resampling phase: ${sourceFrameIndex}`,
      );
    }
    let monoSample = 0;
    for (let channelIndex = 0; channelIndex < sourceChannels; channelIndex += 1) {
      const byteOffset = (
        sourceFrameIndex * sourceChannels + channelIndex
      ) * 2;
      monoSample += inputView.getInt16(byteOffset, true);
    }
    const averagedSample = Math.max(
      -32_768,
      Math.min(32_767, Math.round(monoSample / sourceChannels)),
    );
    outputView.setInt16(outputIndex * 2, averagedSample, true);
  }

  resampleState.sourceFramesConsumed = sourceFrameEnd;
  resampleState.outputFramesProduced = outputFrameEnd;
  return output;
}

function createRealtimeAudioAbortError(): Error {
  const error = new Error('Realtime audio capture start aborted.');
  error.name = 'AbortError';
  return error;
}

function waitForCaptureOrAbort<T>(
  capture: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return capture;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createRealtimeAudioAbortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void capture.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function isE2eMockRealtimeAudioEnabled(): boolean {
  return process.env.EXPO_PUBLIC_XDT_MOBILE_E2E_MOCK_AUDIO === '1';
}

function startE2eMockRealtimeAudio(options: {
  onChunk: (chunk: MobileRealtimeAudioChunk) => boolean | void;
  sampleRate?: number;
}): Promise<() => Promise<void>> {
  let stopped = false;
  let chunkIndex = 0;
  const sampleRate = options.sampleRate ?? 16_000;
  const durationMs = 20;
  const sampleCount = Math.round(sampleRate * durationMs / 1000);
  const sendChunk = () => {
    if (stopped) return;
    const pcm = new Int16Array(sampleCount);
    for (let index = 0; index < pcm.length; index += 1) {
      pcm[index] = Math.round(Math.sin((index / pcm.length) * Math.PI * 2) * 900);
    }
    options.onChunk({
      pcm16: pcm.buffer.slice(0),
      trace: {
        capturedAt: Date.now(),
        convertedAt: Date.now(),
        chunkIndex,
        durationMs,
        sampleRate,
      },
    });
    chunkIndex += 1;
  };
  const firstTimer = setTimeout(sendChunk, 20);
  const interval = setInterval(sendChunk, 80);
  return Promise.resolve(async () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(firstTimer);
    clearInterval(interval);
  });
}

export type MobileVoiceCallAudioHandle = {
  enqueuePlayback(itemId: string, base64Pcm16: string, sampleRate: number, done: boolean): Promise<boolean>;
  stopPlayback(): Promise<{ itemId: string | null; playedMs: number }>;
  readonly captureRound?: number;
  setCaptureMuted(muted: boolean, round?: number): Promise<void>;
  setAllowBackground?(allow: boolean): Promise<void>;
  playCue(kind: 'connected' | 'disconnect' | 'reconnected'): Promise<void>;
  stop(): Promise<void>;
};

export function isMobileVoiceCallAudioSupported(): boolean {
  if (isE2eMockRealtimeAudioEnabled()) return true;
  const binding = getNativeBinding();
  return Boolean(
    binding &&
    typeof binding.module.enqueuePlayback === 'function' &&
    typeof binding.module.stopPlayback === 'function',
  );
}

export async function startMobileVoiceCallAudio(options: {
  sampleRate?: number;
  playbackSampleRate?: number;
  allowBackground?: boolean;
  captureState?: () => { muted: boolean; round: number };
  canStart?: () => boolean;
  signal?: AbortSignal;
  onChunk: (chunk: MobileRealtimeAudioChunk) => void;
  onError?: (error: Error, recovery?: { canRetry: boolean; playbackFailed?: boolean }) => void;
  onPlaybackLevel?: (event: NativePlaybackLevelEvent) => void;
  onPlaybackFinished?: (event: NativePlaybackFinishedEvent) => void;
}): Promise<MobileVoiceCallAudioHandle> {
  if (isE2eMockRealtimeAudioEnabled()) {
    if (options.canStart && !options.canStart()) {
      throw new Error('call_ended');
    }
    const stopMock = await startE2eMockRealtimeAudio({
      onChunk: options.onChunk,
      sampleRate: options.sampleRate ?? 16_000,
    });
    let currentItemId: string | null = null;
    return {
      enqueuePlayback: async (itemId, _base64, _rate, done) => {
        currentItemId = itemId;
        options.onPlaybackLevel?.({ itemId, level: 0.4, playedMs: 40 });
        if (done) {
          setTimeout(() => {
            if (currentItemId === itemId) {
              currentItemId = null;
              options.onPlaybackFinished?.({ itemId, playedMs: 80 });
            }
          }, 20);
        }
        return true;
      },
      stopPlayback: async () => {
        const prev = currentItemId;
        currentItemId = null;
        return { itemId: prev, playedMs: prev ? 40 : 0 };
      },
      setCaptureMuted: async () => undefined,
      setAllowBackground: async () => undefined,
      playCue: async () => undefined,
      stop: stopMock,
    };
  }
  const binding = getNativeBinding();
  if (
    !binding ||
    typeof binding.module.enqueuePlayback !== 'function' ||
    typeof binding.module.stopPlayback !== 'function'
  ) {
    throw new UnavailabilityError('Cindy mobile voice call', 'full-duplex realtime audio');
  }
  const previousCapture = customNativeCaptureReleased;
  let releaseCapture!: () => void;
  customNativeCaptureReleased = new Promise<void>((resolve) => {
    releaseCapture = resolve;
  });
  await previousCapture;
  if (options.signal?.aborted || (options.canStart && !options.canStart())) {
    releaseCapture();
    throw new Error('call_ended');
  }

  const subscriptions: EventSubscription[] = [];
  const captureId = String(++nextCaptureId);
  let lastChunkIndex = -1;
  let stopped = false;
  let captureRound: number | undefined;

  try {
    subscriptions.push(
      binding.module.addListener('onAudioChunk', (event) => {
        if (stopped) return;
        if (event.captureId !== undefined && event.captureId !== captureId) return;
        if (event.chunkIndex <= lastChunkIndex) return;
        if (lastChunkIndex === -1) {
          logMobileVoice('debug', 'voice call first audio chunk', {
            captureId, chunkIndex: event.chunkIndex, durationMs: event.durationMs,
          });
        }
        logCaptureRecovery(captureId, event.captureRecovery);
        if (event.resumedAfterInterruption) {
          logMobileVoice('info', 'voice call capture resumed', {
            captureId, interruptionReason: event.interruptionReason, chunkIndex: event.chunkIndex,
          });
        }
        lastChunkIndex = event.chunkIndex;
        options.onChunk({
          pcm16: decodeBase64ToArrayBuffer(event.base64Pcm16),
          trace: {
            capturedAt: event.capturedAt,
            convertedAt: Date.now(),
            chunkIndex: event.chunkIndex,
            sampleRate: event.sampleRate,
            durationMs: event.durationMs,
          },
          timestampSource: 'hardware',
          ...(event.captureRound === undefined ? {} : { captureRound: event.captureRound }),
        });
      }),
    );
    subscriptions.push(
      binding.module.addListener('onAudioError', (event) => {
        if (stopped) return;
        if (event.captureId !== undefined && event.captureId !== captureId) return;
        logCaptureRecovery(captureId, event.captureRecovery);
        const outcome = event.interruptionOutcome;
        if (outcome === 'timed_out' || outcome === 'resume_denied' || outcome === 'resume_failed') {
          logMobileVoice('warn', 'voice call system interruption', {
            captureId, outcome, interruptionReason: event.interruptionReason,
            receivedAudio: lastChunkIndex >= 0,
          });
        }
        options.onError?.(new Error(event.message), {
          canRetry: outcome !== 'timed_out' && outcome !== 'resume_denied',
          ...(event.playbackFailed ? { playbackFailed: true } : {}),
        });
      }),
    );
    if (options.onPlaybackLevel) {
      subscriptions.push(
        binding.module.addListener('onPlaybackLevel', (event) => {
          if (!stopped) options.onPlaybackLevel?.(event);
        }),
      );
    }
    if (options.onPlaybackFinished) {
      subscriptions.push(
        binding.module.addListener('onPlaybackFinished', (event) => {
          if (!stopped) options.onPlaybackFinished?.(event);
        }),
      );
    }
    const initialCapture = options.captureState?.();
    const nativeStart = binding.module.start({
      sampleRate: options.sampleRate ?? 16_000,
      bufferSize: DEFAULT_NATIVE_AUDIO_BUFFER_SIZE,
      captureId,
      voiceProcessing: true,
      ...(initialCapture ? { captureMuted: initialCapture.muted, captureRound: initialCapture.round } : {}),
      ...(options.allowBackground ? { allowBackground: true } : {}),
      playbackSampleRate: options.playbackSampleRate ?? 24_000,
    });
    const input = await waitForCaptureOrAbort(nativeStart, options.signal);
    captureRound = input?.captureRound;
    logMobileVoice('debug', 'voice call capture input', {
      captureId, backend: input?.backend, inputPortTypes: input?.inputPortTypes,
      inputSampleRate: input?.inputSampleRate, inputChannels: input?.inputChannels,
      sessionMode: input?.sessionMode, sessionCategory: input?.sessionCategory,
      voiceProcessingActive: input?.voiceProcessingActive,
    });
  } catch (error) {
    stopped = true;
    try {
      try {
        subscriptions.forEach((subscription) => subscription.remove());
      } finally {
        if (options.signal?.aborted) await binding.module.stop().catch(() => undefined);
      }
    } finally {
      releaseCapture();
    }
    throw error;
  }

  let stopping: Promise<void> | undefined;
  return {
    ...(captureRound === undefined ? {} : { captureRound }),
    enqueuePlayback: async (itemId, base64Pcm16, sampleRate, done) => {
      if (stopped) return false;
      return (await binding.module.enqueuePlayback?.(itemId, base64Pcm16, sampleRate, done)) ?? false;
    },
    stopPlayback: async () => {
      if (stopped) return { itemId: null, playedMs: 0 };
      const res = await binding.module.stopPlayback?.();
      return {
        itemId: typeof res?.itemId === 'string' ? res.itemId : null,
        playedMs: typeof res?.playedMs === 'number' && Number.isFinite(res.playedMs) ? res.playedMs : 0,
      };
    },
    setCaptureMuted: async (muted, round) => {
      if (stopped) return;
      if (captureRound === undefined || round === undefined) await binding.module.setCaptureMuted?.(muted);
      else await binding.module.setCaptureMuted?.(muted, round);
    },
    setAllowBackground: async (allow) => {
      if (stopped) return;
      await binding.module.setAllowBackground?.(allow);
    },
    playCue: async (kind) => {
      if (stopped) return;
      await binding.module.playCue?.(kind);
    },
    stop: () => {
      stopping ??= (async () => {
        stopped = true;
        try {
          try {
            subscriptions.forEach((subscription) => subscription.remove());
          } finally {
            await binding.module.stop().catch(() => undefined);
          }
        } finally {
          releaseCapture();
        }
      })();
      return stopping;
    },
  };
}
