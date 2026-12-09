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

export interface CreateSeedanceProviderOptions {
  baseUrl: string;
  submitPath?: string;
  pollPathTemplate?: string;
  getApiKey: GatewayHttpAuth['getApiKey'];
  fetchImplementation?: typeof fetch;
  logger?: LiziMcpLogger;
}

const DEFAULT_SUBMIT_PATH = '/volcengine/api/v3/contents/generations/tasks';
const DEFAULT_POLL_TEMPLATE =
  '/volcengine/api/v3/contents/generations/tasks/{id}';

const CAPABILITIES: VideoProviderCapabilities = {
  modelAliases: [
    {
      alias: 'seedance-fast',
      summary: '快(~2min) - 默认,首选',
      internalModel: 'doubao-seedance-2-0-fast-260128',
    },
    {
      alias: 'seedance-pro',
      summary: '精(~5min) - 用户显式要"高质量"再选',
      internalModel: 'doubao-seedance-2-0-260128',
    },
  ],
  supportedDurations: [4, 6, 8, 10],
  supportedResolutions: ['480p', '720p', '1080p'],
  supportedRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
  supportedFps: [24],
  maxImagesByRefMode: {
    first_and_last_frame: 2,
    reference_image: 9,
  },
  supportsAudio: true,
  audioDefault: true,
  expectedSecondsByAlias: {
    'seedance-fast': 120,
    'seedance-pro': 300,
  },
  defaults: {
    duration: 4,
    resolution: '720p',
    ratio: '16:9',
    fps: 24,
  },
};

const SEEDANCE_25_DURATIONS: ReadonlyArray<number> = Array.from(
  { length: 27 },
  (_, i) => i + 4,
);

const CAPABILITIES_25: VideoProviderCapabilities = {
  modelAliases: [
    {
      alias: 'bytedance/seedance-2.5',
      summary: '2.5(有声,最长 30s) - 用户显式点名再选',
      internalModel: 'bytedance/seedance-2.5',
    },
  ],
  supportedDurations: SEEDANCE_25_DURATIONS,
  supportedResolutions: ['480p', '720p', '1080p'],
  supportedRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
  supportedFps: [24],
  maxImagesByRefMode: {
    first_and_last_frame: 2,
    reference_image: 9,
  },
  supportsAudio: true,
  audioDefault: true,
  expectedSecondsByAlias: {
    'bytedance/seedance-2.5': 360,
  },
  defaults: {
    duration: 5,
    resolution: '720p',
    ratio: 'adaptive',
    fps: 24,
  },
};

interface SeedancePollResponse {
  id: string;
  model: string;
  status: 'pending' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  content?: { video_url?: string };
  error?: { message?: string; code?: string };
  resolution?: string;
  ratio?: string;
  duration?: number;
  framespersecond?: number;
  usage?: Record<string, unknown>;
}

function buildSeedancePromptText(req: VideoGenerationRequest): string {
  const flags: string[] = [];
  const d = req.duration ?? CAPABILITIES.defaults.duration;
  const r = req.resolution ?? CAPABILITIES.defaults.resolution;
  const ar = req.ratio ?? CAPABILITIES.defaults.ratio;
  const fps = req.fps ?? CAPABILITIES.defaults.fps;
  flags.push(`--duration ${d}`);
  flags.push(`--resolution ${r}`);
  flags.push(`--ratio ${ar}`);
  flags.push(`--fps ${fps}`);
  return `${req.prompt} ${flags.join(' ')}`;
}

function buildSeedance25PromptText(req: VideoGenerationRequest): string {
  const flags: string[] = [];
  const d = req.duration ?? CAPABILITIES_25.defaults.duration;
  const r = req.resolution ?? CAPABILITIES_25.defaults.resolution;
  const ar = req.ratio ?? CAPABILITIES_25.defaults.ratio;
  flags.push(`--duration ${d}`);
  flags.push(`--resolution ${r}`);
  if (ar !== 'adaptive') flags.push(`--ratio ${ar}`);
  return `${req.prompt} ${flags.join(' ')}`;
}

interface SeedanceContentItem {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
  role?: 'first_frame' | 'last_frame' | 'reference_image';
}

function buildSeedanceContent(
  req: VideoGenerationRequest,
  buildText: (req: VideoGenerationRequest) => string,
): SeedanceContentItem[] {
  const content: SeedanceContentItem[] = [
    { type: 'text', text: buildText(req) },
  ];
  const images = req.images ?? [];
  if (req.refMode === 'reference_image') {
    for (const url of images) {
      content.push({
        type: 'image_url',
        image_url: { url },
        role: 'reference_image',
      });
    }
    return content;
  }
  if (images.length > 0) {
    content.push({
      type: 'image_url',
      image_url: { url: images[0] },
      role: 'first_frame',
    });
  }
  if (images.length > 1) {
    content.push({
      type: 'image_url',
      image_url: { url: images[1] },
      role: 'last_frame',
    });
  }
  return content;
}

interface SeedanceVariant {
  id: string;
  capabilities: VideoProviderCapabilities;
  buildPromptText: (req: VideoGenerationRequest) => string;
}

const VARIANT_20: SeedanceVariant = {
  id: 'seedance',
  capabilities: CAPABILITIES,
  buildPromptText: buildSeedancePromptText,
};

const VARIANT_25: SeedanceVariant = {
  id: 'seedance-2.5',
  capabilities: CAPABILITIES_25,
  buildPromptText: buildSeedance25PromptText,
};

function createArkSeedanceProvider(
  variant: SeedanceVariant,
  opts: CreateSeedanceProviderOptions,
): VideoProvider {
  const submitPath = opts.submitPath ?? DEFAULT_SUBMIT_PATH;
  const pollTemplate = opts.pollPathTemplate ?? DEFAULT_POLL_TEMPLATE;
  const submitUrl = joinProxyUrl(opts.baseUrl, submitPath);
  const doFetch = opts.fetchImplementation ?? fetch;
  const caps = variant.capabilities;

  function pollUrl(taskId: string): string {
    const path = pollTemplate.replace('{id}', encodeURIComponent(taskId));
    return joinProxyUrl(opts.baseUrl, path);
  }

  async function submit(
    req: VideoGenerationRequest,
    alias: string,
    signal?: AbortSignal,
  ): Promise<VideoTaskHandle> {
    const aliasInfo = caps.modelAliases.find((a) => a.alias === alias);
    if (!aliasInfo) {
      throw new GatewayHttpError(
        `${variant.id}: unknown alias '${alias}'`,
        400,
      );
    }
    const apiKey = await requireApiKey({ getApiKey: opts.getApiKey });
    const body = {
      model: aliasInfo.internalModel,
      content: buildSeedanceContent(req, variant.buildPromptText),
      ...(req.audio !== undefined ? { generate_audio: req.audio } : {}),
    };
    const res = await doFetch(submitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
    const parsed = await parseJsonResponse<{ id?: string }>(res, opts.logger);
    if (!parsed.id) {
      throw new GatewayHttpError(
        `${variant.id} submit response missing id`,
        res.status,
        parsed,
      );
    }
    return {
      providerId: variant.id,
      taskId: parsed.id,
      modelUsed: aliasInfo.internalModel,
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
    const data = await parseJsonResponse<SeedancePollResponse>(res, opts.logger);
    switch (data.status) {
      case 'pending':
      case 'queued':
        return { state: 'pending', raw: data };
      case 'running':
        return { state: 'running', raw: data };
      case 'failed':
      case 'cancelled':
        return {
          state: 'failed',
          error:
            data.error?.message ??
            `${variant.id} task ${data.status} (no error message)`,
          raw: data,
        };
      case 'succeeded': {
        const url = data.content?.video_url;
        if (!url) {
          return {
            state: 'failed',
            error: `${variant.id} reported succeeded but no video_url in content`,
            raw: data,
          };
        }
        return {
          state: 'succeeded',
          videoUrl: url,
          meta: {
            durationSec: data.duration,
            resolution: data.resolution,
            ratio: data.ratio,
            fps: data.framespersecond,
            usage: data.usage,
          },
          raw: data,
        };
      }
      default:
        return {
          state: 'running',
          raw: data,
        };
    }
  }

  async function download(
    videoUrl: string,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const res = await doFetch(videoUrl, { method: 'GET', signal });
    if (!res.ok) {
      throw new GatewayHttpError(
        `${variant.id} download failed HTTP ${res.status}`,
        res.status,
      );
    }
    const ab = await res.arrayBuffer();
    const mimeType = res.headers.get('content-type') ?? 'video/mp4';
    return { buffer: Buffer.from(ab), mimeType };
  }

  return {
    id: variant.id,
    capabilities: caps,
    submit,
    poll,
    download,
  };
}

export function createSeedanceProvider(
  opts: CreateSeedanceProviderOptions,
): VideoProvider {
  return createArkSeedanceProvider(VARIANT_20, opts);
}

export function createSeedance25Provider(
  opts: CreateSeedanceProviderOptions,
): VideoProvider {
  return createArkSeedanceProvider(VARIANT_25, opts);
}
