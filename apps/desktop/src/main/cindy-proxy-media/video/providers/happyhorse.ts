import { Buffer } from 'node:buffer';
import {
  joinProxyUrl,
  parseJsonResponse,
  requireApiKey,
  GatewayHttpError,
  type GatewayHttpAuth,
} from '../../api/gatewayHttp.js';
import type { LiziMcpLogger } from '@cindy/mcps';
import type {
  VideoGenerationRequest,
  VideoProvider,
  VideoProviderCapabilities,
  VideoTaskHandle,
  VideoTaskStatus,
} from '../types.js';

export interface CreateHappyhorseProviderOptions {
  baseUrl: string;
  submitPath?: string;
  pollPathTemplate?: string;
  getApiKey: GatewayHttpAuth['getApiKey'];
  fetchImplementation?: typeof fetch;
  logger?: LiziMcpLogger;
}

const DEFAULT_SUBMIT_PATH =
  '/dashscope/api/v1/services/aigc/video-generation/video-synthesis';
const DEFAULT_POLL_TEMPLATE = '/dashscope/api/v1/tasks/{id}';

const INTERNAL_T2V = 'happyhorse-1.0-t2v';
const INTERNAL_I2V = 'happyhorse-1.0-i2v';
const INTERNAL_R2V = 'happyhorse-1.0-r2v';

const R2V_RESOLUTIONS = new Set(['720p', '1080p']);

const CAPABILITIES: VideoProviderCapabilities = {
  modelAliases: [
    {
      alias: 'happyhorse',
      summary: 'HappyHorse 1.0 (~3min) - 仅用户显式提及时选择',
      internalModel: INTERNAL_T2V,
    },
  ],
  supportedDurations: [5],
  supportedResolutions: ['480p', '720p', '1080p'],
  supportedRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
  supportedFps: [24],
  maxImagesByRefMode: {
    first_and_last_frame: 1,
    reference_image: 9,
  },
  supportsAudio: false,
  expectedSecondsByAlias: {
    happyhorse: 180,
  },
  defaults: {
    duration: 5,
    resolution: '720p',
    ratio: '16:9',
    fps: 24,
  },
};

interface DashScopeSubmitResponse {
  request_id?: string;
  output?: {
    task_id?: string;
    task_status?: string;
  };
  code?: string;
  message?: string;
}

interface DashScopePollResponse {
  request_id?: string;
  output?: {
    task_id?: string;
    task_status?: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';
    video_url?: string;
    message?: string;
  };
  usage?: {
    duration?: number;
    SR?: number;
    ratio?: string;
    [k: string]: unknown;
  };
}

function pickInternalModel(req: VideoGenerationRequest): string {
  const imageCount = (req.images ?? []).length;
  if (imageCount === 0) return INTERNAL_T2V;
  return req.refMode === 'reference_image' ? INTERNAL_R2V : INTERNAL_I2V;
}

function buildInput(
  req: VideoGenerationRequest,
): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt: req.prompt };
  const images = req.images ?? [];
  if (images.length > 0) {
    const type = req.refMode === 'reference_image' ? 'reference_image' : 'first_frame';
    input.media = images.map((url) => ({ type, url }));
  }
  return input;
}

function buildParameters(
  req: VideoGenerationRequest,
  internalModel: string,
): Record<string, unknown> | undefined {
  const params: Record<string, unknown> = {};
  if (req.resolution) {
    params.resolution = req.resolution.toUpperCase();
  }
  if (req.duration) {
    params.duration = req.duration;
  }
  if (internalModel === INTERNAL_R2V) {
    if (req.ratio) params.ratio = req.ratio;
    return Object.keys(params).length > 0 ? params : undefined;
  }
  if (req.ratio) {
    const sr = req.resolution ?? CAPABILITIES.defaults.resolution;
    const longSide =
      sr === '1080p' ? 1920 : sr === '480p' ? 854 : 1280;
    const shortSide =
      sr === '1080p' ? 1080 : sr === '480p' ? 480 : 720;
    const ratioMap: Record<string, string> = {
      '16:9': `${longSide}*${shortSide}`,
      '9:16': `${shortSide}*${longSide}`,
      '1:1': `${shortSide}*${shortSide}`,
      '4:3': `${Math.round((shortSide * 4) / 3)}*${shortSide}`,
      '3:4': `${Math.round((shortSide * 3) / 4)}*${shortSide}`,
    };
    const size = ratioMap[req.ratio];
    if (size) params.size = size;
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

export function createHappyhorseProvider(
  opts: CreateHappyhorseProviderOptions,
): VideoProvider {
  const submitPath = opts.submitPath ?? DEFAULT_SUBMIT_PATH;
  const pollTemplate = opts.pollPathTemplate ?? DEFAULT_POLL_TEMPLATE;
  const submitUrl = joinProxyUrl(opts.baseUrl, submitPath);
  const doFetch = opts.fetchImplementation ?? fetch;

  function pollUrl(taskId: string): string {
    const path = pollTemplate.replace('{id}', encodeURIComponent(taskId));
    return joinProxyUrl(opts.baseUrl, path);
  }

  async function submit(
    req: VideoGenerationRequest,
    alias: string,
    signal?: AbortSignal,
  ): Promise<VideoTaskHandle> {
    if (alias !== 'happyhorse') {
      throw new GatewayHttpError(
        `happyhorse: unknown alias '${alias}'`,
        400,
      );
    }
    const apiKey = await requireApiKey({ getApiKey: opts.getApiKey });
    const internalModel = pickInternalModel(req);
    if (
      internalModel === INTERNAL_R2V &&
      req.resolution &&
      !R2V_RESOLUTIONS.has(req.resolution)
    ) {
      throw new GatewayHttpError(
        `happyhorse: refMode 'reference_image' does not support resolution ${req.resolution} (supported: ${[...R2V_RESOLUTIONS].join(', ')})`,
        400,
      );
    }
    const body: Record<string, unknown> = {
      model: internalModel,
      input: buildInput(req),
    };
    const parameters = buildParameters(req, internalModel);
    if (parameters) body.parameters = parameters;

    const res = await doFetch(submitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable',
      },
      body: JSON.stringify(body),
      signal,
    });
    const parsed = await parseJsonResponse<DashScopeSubmitResponse>(
      res,
      opts.logger,
    );
    const taskId = parsed.output?.task_id;
    if (!taskId) {
      throw new GatewayHttpError(
        'happyhorse submit response missing output.task_id',
        res.status,
        parsed,
      );
    }
    return {
      providerId: 'happyhorse',
      taskId,
      modelUsed: internalModel,
      submittedAt: Date.now(),
    };
  }

  async function poll(
    handle: VideoTaskHandle,
    signal?: AbortSignal,
  ): Promise<VideoTaskStatus> {
    const apiKey = await requireApiKey({ getApiKey: opts.getApiKey });
    const res = await doFetch(pollUrl(handle.taskId), {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
    const data = await parseJsonResponse<DashScopePollResponse>(
      res,
      opts.logger,
    );
    const status = data.output?.task_status;
    switch (status) {
      case 'PENDING':
        return { state: 'pending', raw: data };
      case 'RUNNING':
        return { state: 'running', raw: data };
      case 'FAILED':
        return {
          state: 'failed',
          error:
            data.output?.message ??
            'happyhorse task FAILED (no message in output)',
          raw: data,
        };
      case 'SUCCEEDED': {
        const url = data.output?.video_url;
        if (!url) {
          return {
            state: 'failed',
            error:
              'happyhorse reported SUCCEEDED but no output.video_url',
            raw: data,
          };
        }
        const sr = data.usage?.SR;
        const resolution =
          sr === 1080 ? '1080p' : sr === 480 ? '480p' : sr === 720 ? '720p' : undefined;
        return {
          state: 'succeeded',
          videoUrl: url,
          meta: {
            durationSec: data.usage?.duration,
            resolution,
            ratio: data.usage?.ratio,
            usage: data.usage as Record<string, unknown> | undefined,
          },
          raw: data,
        };
      }
      default:
        return { state: 'running', raw: data };
    }
  }

  async function download(
    videoUrl: string,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const res = await doFetch(videoUrl, { method: 'GET', signal });
    if (!res.ok) {
      throw new GatewayHttpError(
        `happyhorse download failed HTTP ${res.status}`,
        res.status,
      );
    }
    const ab = await res.arrayBuffer();
    const mimeType = res.headers.get('content-type') ?? 'video/mp4';
    return { buffer: Buffer.from(ab), mimeType };
  }

  return {
    id: 'happyhorse',
    capabilities: CAPABILITIES,
    submit,
    poll,
    download,
  };
}
