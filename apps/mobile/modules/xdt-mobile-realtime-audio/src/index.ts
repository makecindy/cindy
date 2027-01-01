import {
  requireNativeModule,
  type EventSubscription,
} from 'expo-modules-core';

export type XdtMobileAudioChunkEvent = {
  captureId?: string;
  captureRound?: number;
  base64Pcm16: string;
  capturedAt: number;
  chunkIndex: number;
  sampleRate: number;
  durationMs: number;
};

export type XdtMobileAudioErrorEvent = {
  message: string;
  captureId?: string;
};

export type XdtMobilePlaybackLevelEvent = {
  itemId: string;
  level: number;
  playedMs: number;
};

export type XdtMobilePlaybackFinishedEvent = {
  itemId: string;
  playedMs: number;
};

export type XdtMobileRealtimeAudioStartOptions = {
  sampleRate?: number;
  bufferSize?: number;
  captureId?: string;
  voiceProcessing?: boolean;
  allowBackground?: boolean;
  playbackSampleRate?: number;
  captureMuted?: boolean;
  captureRound?: number;
};

export type XdtMobileRealtimeAudioModule = {
  start(options?: XdtMobileRealtimeAudioStartOptions): Promise<{
    backend?: 'ios-native' | 'android-native';
    inputPortTypes: string[];
    inputSampleRate: number;
    inputChannels: number;
    ioBufferDurationMs?: number;
    sessionActivatedAt?: number;
    engineStartedAt?: number;
    voiceProcessingActive?: boolean;
    captureRound?: number;
  } | void>;
  stop(): Promise<void>;
  stopAndDrain?(afterIndex: number, stoppedAt: number): Promise<XdtMobileAudioChunkEvent[]>;
  prewarm(): Promise<void>;
  enqueuePlayback?(
    itemId: string,
    base64Pcm16: string,
    sampleRate: number,
    done: boolean,
  ): Promise<boolean>;
  stopPlayback?(): Promise<{ itemId?: string | null; playedMs: number }>;
  setCaptureMuted?(muted: boolean, round?: number): Promise<void>;
  playCue?(kind: 'connected' | 'disconnect' | 'reconnected'): Promise<void>;
};

type XdtMobileRealtimeAudioEvents = {
  onAudioChunk: (event: XdtMobileAudioChunkEvent) => void;
  onAudioError: (event: XdtMobileAudioErrorEvent) => void;
  onPlaybackLevel: (event: XdtMobilePlaybackLevelEvent) => void;
  onPlaybackFinished: (event: XdtMobilePlaybackFinishedEvent) => void;
};

type NativeEventSource<TEvents extends Record<string, (event: never) => void>> = {
  addListener<EventName extends keyof TEvents>(
    eventName: EventName,
    listener: TEvents[EventName],
  ): EventSubscription;
};

type XdtMobileRealtimeAudioNativeModule =
  & XdtMobileRealtimeAudioModule
  & NativeEventSource<XdtMobileRealtimeAudioEvents>;

const nativeModule = requireNativeModule<XdtMobileRealtimeAudioNativeModule>('XdtMobileRealtimeAudio');

export function addAudioChunkListener(listener: (event: XdtMobileAudioChunkEvent) => void) {
  return nativeModule.addListener('onAudioChunk', listener);
}

export function addAudioErrorListener(listener: (event: XdtMobileAudioErrorEvent) => void) {
  return nativeModule.addListener('onAudioError', listener);
}

export function addPlaybackLevelListener(listener: (event: XdtMobilePlaybackLevelEvent) => void) {
  return nativeModule.addListener('onPlaybackLevel', listener);
}

export function addPlaybackFinishedListener(listener: (event: XdtMobilePlaybackFinishedEvent) => void) {
  return nativeModule.addListener('onPlaybackFinished', listener);
}

export async function startRealtimeAudio(options?: XdtMobileRealtimeAudioStartOptions): Promise<void> {
  await nativeModule.start(options);
}

export async function stopRealtimeAudio(): Promise<void> {
  await nativeModule.stop();
}

export async function prewarmRealtimeAudio(): Promise<void> {
  await nativeModule.prewarm();
}
