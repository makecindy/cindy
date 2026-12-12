import type { VideoProviderRegistry } from './registry.js';
import { DEFAULT_VIDEO_REF_MODE } from './types.js';
import type {
  VideoGenerationRequest,
  VideoRefMode,
  VideoTaskHandle,
  VideoTaskStatus,
} from './types.js';

export interface PollLoopOptions {
  signal?: AbortSignal;
  timeoutMs: number;
}

export async function pollUntilDone(
  registry: VideoProviderRegistry,
  handle: VideoTaskHandle,
  alias: string,
  opts: PollLoopOptions,
): Promise<Extract<VideoTaskStatus, { state: 'succeeded' }>> {
  const { provider } = registry.resolveByAlias(alias);
  const start = Date.now();
  const FAST_PHASE_MS = 30_000;
  const FAST_INTERVAL_MS = 5_000;
  const SLOW_INTERVAL_MS = 10_000;
  while (true) {
    if (Date.now() - start > opts.timeoutMs) {
      throw new Error(
        `art: video task timeout after ${Math.round((Date.now() - start) / 1000)}s (provider=${handle.providerId} task=${handle.taskId})`,
      );
    }
    const status = await provider.poll(handle, opts.signal);
    if (status.state === 'succeeded') return status;
    if (status.state === 'failed') {
      throw new Error(`art: video task failed: ${status.error}`);
    }
    const elapsed = Date.now() - start;
    const interval =
      elapsed < FAST_PHASE_MS ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, interval);
      if (opts.signal) {
        const onAbort = () => {
          clearTimeout(t);
          reject(new Error('art: video poll aborted'));
        };
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}

export interface SubmitAndAwaitVideoParams {
  alias: string;
  prompt: string;
  imageDataUris?: string[];
  refMode?: VideoRefMode;
  duration?: number;
  resolution?: string;
  ratio?: string;
  fps?: number;
  audio?: boolean;
  signal?: AbortSignal;
}

export interface SubmitAndAwaitVideoEffectiveParams {
  duration: number;
  resolution: string;
  ratio: string;
  fps: number;
  audio?: boolean;
}

function assertParamSupported<T extends string | number>(
  alias: string,
  name: string,
  value: T | undefined,
  supported: ReadonlyArray<T>,
): void {
  if (value === undefined || supported.includes(value)) return;
  throw new Error(
    `art: model '${alias}' does not support ${name} ${String(value)} (supported: ${supported.join(', ')})`,
  );
}

export async function submitAndAwaitVideo(
  registry: VideoProviderRegistry,
  params: SubmitAndAwaitVideoParams,
): Promise<{
  buffer: Buffer;
  mimeType: string;
  modelUsed: string;
  effectiveParams: SubmitAndAwaitVideoEffectiveParams;
}> {
  const resolved = registry.resolveByAlias(params.alias);
  const caps = resolved.provider.capabilities;
  const images = params.imageDataUris ?? [];
  const refMode = params.refMode ?? DEFAULT_VIDEO_REF_MODE;
  if (images.length > 0) {
    const maxImages = caps.maxImagesByRefMode[refMode];
    if (maxImages === undefined) {
      const supported = Object.keys(caps.maxImagesByRefMode);
      throw new Error(
        `art: model '${params.alias}' does not support refMode '${refMode}' (supported: ${supported.join(', ') || 'none'})`,
      );
    }
    if (images.length > maxImages) {
      throw new Error(
        `art: model '${params.alias}' supports at most ${maxImages} reference image(s) in refMode '${refMode}', got ${images.length}`,
      );
    }
  }
  assertParamSupported(params.alias, 'duration', params.duration, caps.supportedDurations);
  assertParamSupported(params.alias, 'resolution', params.resolution, caps.supportedResolutions);
  assertParamSupported(params.alias, 'ratio', params.ratio, caps.supportedRatios);
  assertParamSupported(params.alias, 'fps', params.fps, caps.supportedFps);
  if (params.audio !== undefined && !caps.supportsAudio) {
    throw new Error(
      `art: model '${params.alias}' has no audio toggle (omit 'audio' to use the model's own default)`,
    );
  }

  const submitted: SubmitAndAwaitVideoEffectiveParams = {
    duration: params.duration ?? caps.defaults.duration,
    resolution: params.resolution ?? caps.defaults.resolution,
    ratio: params.ratio ?? caps.defaults.ratio,
    fps: params.fps ?? caps.defaults.fps,
  };
  const effectiveAudio = params.audio ?? caps.audioDefault;
  const req: VideoGenerationRequest = {
    prompt: params.prompt,
    ...submitted,
    ratioWasExplicit: params.ratio !== undefined,
    ...(params.audio !== undefined ? { audio: params.audio } : {}),
    images: images.length > 0 ? images : undefined,
    refMode,
  };
  const handle = await resolved.provider.submit(req, params.alias, params.signal);
  const expected = caps.expectedSecondsByAlias[params.alias] ?? 120;
  const status = await pollUntilDone(registry, handle, params.alias, {
    timeoutMs: expected * 3 * 1000,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  const dl = await resolved.provider.download(status.videoUrl, params.signal);
  const audioEcho = status.meta.audio ?? effectiveAudio;
  return {
    buffer: dl.buffer,
    mimeType: dl.mimeType,
    modelUsed: handle.modelUsed,
    effectiveParams: {
      duration: status.meta.durationSec ?? submitted.duration,
      resolution: status.meta.resolution ?? submitted.resolution,
      ratio: status.meta.ratio ?? submitted.ratio,
      fps: status.meta.fps ?? submitted.fps,
      ...(audioEcho !== undefined ? { audio: audioEcho } : {}),
    },
  };
}
