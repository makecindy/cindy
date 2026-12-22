import type { CindyProxyMediaMaybePromise } from '../types.js';

export type VideoMaybePromise<T> = CindyProxyMediaMaybePromise<T>;

export const VIDEO_REF_MODES = ['first_and_last_frame', 'reference_image'] as const;
export type VideoRefMode = (typeof VIDEO_REF_MODES)[number];

export const DEFAULT_VIDEO_REF_MODE: VideoRefMode = 'first_and_last_frame';

export interface VideoGenerationRequest {
  prompt: string;
  refMode?: VideoRefMode;
  duration?: number;
  resolution?: string;
  ratio?: string;
  ratioWasExplicit?: boolean;
  fps?: number;
  audio?: boolean;
  images?: string[];
  extra?: Record<string, unknown>;
}

export interface VideoTaskHandle {
  providerId: string;
  taskId: string;
  modelUsed: string;
  submittedAt: number;
  ownerScopeKey?: string;
  credentialGeneration?: number;
}

export interface VideoResultMeta {
  durationSec?: number;
  resolution?: string;
  ratio?: string;
  fps?: number;
  audio?: boolean;
  usage?: Record<string, unknown>;
}

export type VideoTaskStatus =
  | { state: 'pending'; raw?: unknown }
  | { state: 'running'; raw?: unknown }
  | {
      state: 'succeeded';
      videoUrl: string;
      meta: VideoResultMeta;
      raw?: unknown;
    }
  | { state: 'failed'; error: string; raw?: unknown };

export interface VideoModelAlias {
  alias: string;
  summary: string;
  internalModel: string;
}

export interface VideoProviderCapabilities {
  modelAliases: ReadonlyArray<VideoModelAlias>;
  supportedDurations: ReadonlyArray<number>;
  supportedResolutions: ReadonlyArray<string>;
  supportedRatios: ReadonlyArray<string>;
  supportedFps: ReadonlyArray<number>;
  maxImagesByRefMode: Readonly<Partial<Record<VideoRefMode, number>>>;
  supportsAudio: boolean;
  audioDefault?: boolean;
  expectedSecondsByAlias: Readonly<Record<string, number>>;
  defaults: Readonly<{
    duration: number;
    resolution: string;
    ratio: string;
    fps: number;
  }>;
}

export interface VideoProvider {
  readonly id: string;
  readonly capabilities: VideoProviderCapabilities;
  submit(
    req: VideoGenerationRequest,
    alias: string,
    signal?: AbortSignal,
  ): VideoMaybePromise<VideoTaskHandle>;
  poll(
    handle: VideoTaskHandle,
    signal?: AbortSignal,
  ): VideoMaybePromise<VideoTaskStatus>;
  download(
    videoUrl: string,
    signal?: AbortSignal,
  ): VideoMaybePromise<{ buffer: Buffer; mimeType: string }>;
}
