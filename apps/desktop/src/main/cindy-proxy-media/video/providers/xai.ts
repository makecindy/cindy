import { Buffer } from 'node:buffer';

import type {
  VideoGenerationRequest,
  VideoProvider,
  VideoProviderCapabilities,
  VideoTaskHandle,
  VideoTaskStatus,
} from '../types.js';
import { sniffMediaMime } from '../../../cindy-media/sniffMediaMime.js';
import { isXaiVideo15, validateCustomVideoBody } from '../../../cindy-media/customVideoProtocol.js';
import { GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE } from '../../../../shared/ghost.js';

const XAI_API_BASE = 'https://api.x.ai/v1';
export const XAI_VIDEO_CATALOG_MODEL_ID = 'xai/grok-imagine-video';
const INTERNAL_CONTENT_PROTOCOL = 'xai-video:';
const INTERNAL_CONTENT_HOST = 'content';
const MAX_VIDEO_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const SUPPORTED_DURATIONS = Array.from({ length: 15 }, (_, index) => index + 1);

const BASE_CAPABILITIES: Omit<
  VideoProviderCapabilities,
  'modelAliases' | 'expectedSecondsByAlias'
> = {
  supportedDurations: SUPPORTED_DURATIONS,
  supportedResolutions: ['480p', '720p', '1080p'],
  supportedRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
  supportedFps: [24],
  maxImagesByRefMode: {
    first_and_last_frame: 1,
  },
  supportsAudio: false,
  audioDefault: true,
  defaults: {
    duration: 6,
    resolution: '720p',
    ratio: '16:9',
    fps: 24,
  },
};

interface XaiVideoErrorBody {
  error?: { message?: string };
  message?: string;
}

interface XaiVideoSubmitResponse extends XaiVideoErrorBody {
  request_id?: string;
}

interface XaiVideoStatusResponse extends XaiVideoErrorBody {
  status?: 'pending' | 'done' | 'expired' | 'failed';
  model?: string;
  video?: {
    url?: string;
    duration?: number;
    aspect_ratio?: string;
    resolution?: string;
    fps?: number;
  };
}

export interface CreateXaiVideoProviderOptions {
  hasOAuthLogin(): boolean;
  getAccessToken(): Promise<string>;
  getCredentialGeneration(): number;
  getOwnerScopeKey(): string;
  isOwnerBoundaryPending(): boolean;
  fetchImplementation?: typeof fetch;
  maxVideoDownloadBytes?: number;
  beforeDispatch?(model: string): void;
  modelAliases?: readonly string[];
  onAuthRejected?(failure: {
    status: number;
    body: string;
    failedAccessToken: string;
  }): Promise<unknown>;
}

function parseJson<T>(text: string, phase: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`xAI 视频${phase}返回了无效响应`);
  }
}

function errorDetail(text: string): string {
  try {
    const parsed = JSON.parse(text) as XaiVideoErrorBody;
    return parsed.error?.message ?? parsed.message ?? text.slice(0, 500) ?? '未知错误';
  } catch {
    return text.slice(0, 500) || '未知错误';
  }
}

function captureOwnerScope(opts: CreateXaiVideoProviderOptions): string {
  if (opts.isOwnerBoundaryPending()) {
    throw new Error('xAI 视频请求期间账号正在切换,请稍后重试');
  }
  return opts.getOwnerScopeKey();
}

function assertOwnerScopeCurrent(
  opts: CreateXaiVideoProviderOptions,
  expected: string,
): void {
  if (opts.isOwnerBoundaryPending() || opts.getOwnerScopeKey() !== expected) {
    throw new Error('xAI 视频请求期间账号已切换,请重试');
  }
}

function assertCredentialGenerationCurrent(
  opts: CreateXaiVideoProviderOptions,
  expected: number,
): void {
  if (opts.getCredentialGeneration() !== expected) {
    throw new Error('xAI 视频请求期间 SuperGrok 凭证已切换,请重试');
  }
}

function assertRequestScopeCurrent(
  opts: CreateXaiVideoProviderOptions,
  ownerScopeKey: string,
  credentialGeneration: number,
): void {
  assertOwnerScopeCurrent(opts, ownerScopeKey);
  assertCredentialGenerationCurrent(opts, credentialGeneration);
}

async function notifyAuthRejected(
  opts: CreateXaiVideoProviderOptions,
  response: Response,
  body: string,
  failedAccessToken: string,
): Promise<unknown> {
  if ((response.status !== 401 && response.status !== 403) || !opts.onAuthRejected) {
    return undefined;
  }
  return await opts
    .onAuthRejected({
      status: response.status,
      body: body.slice(0, 8 * 1024),
      failedAccessToken,
    })
    .catch(() => undefined);
}

function assertXaiVideoUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('xAI 视频任务返回了不可信的下载地址');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !(url.hostname === 'x.ai' || url.hostname.endsWith('.x.ai'))
  ) {
    throw new Error('xAI 视频任务返回了不可信的下载地址');
  }
  return url.toString();
}

async function fetchXaiVideoDownload(
  doFetch: typeof fetch,
  sourceUrl: string,
  signal: AbortSignal | undefined,
  assertStillCurrent: () => void,
): Promise<Response> {
  assertStillCurrent();
  const response = await doFetch(sourceUrl, { method: 'GET', redirect: 'manual', signal });
  assertStillCurrent();
  if (!REDIRECT_STATUSES.has(response.status)) return response;

  const location = response.headers.get('location');
  await response.body?.cancel().catch(() => undefined);
  assertStillCurrent();
  if (!location) throw new Error('xAI 视频下载重定向缺少 Location');
  const redirectUrl = assertXaiVideoUrl(new URL(location, sourceUrl).toString());
  const redirected = await doFetch(redirectUrl, { method: 'GET', redirect: 'manual', signal });
  assertStillCurrent();
  return redirected;
}

function internalContentRef(
  taskId: string,
  ownerScopeKey: string,
  credentialGeneration: number,
  sourceUrl: string,
): string {
  const url = new URL(`${INTERNAL_CONTENT_PROTOCOL}//${INTERNAL_CONTENT_HOST}`);
  url.pathname = `/${encodeURIComponent(taskId)}`;
  url.searchParams.set('owner', ownerScopeKey);
  url.searchParams.set('credential', String(credentialGeneration));
  url.searchParams.set('source', assertXaiVideoUrl(sourceUrl));
  return url.toString();
}

function parseInternalContentRef(raw: string): {
  taskId: string;
  ownerScopeKey: string;
  credentialGeneration: number;
  sourceUrl: string;
} {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('xAI 视频下载引用无效');
  }
  if (
    url.protocol !== INTERNAL_CONTENT_PROTOCOL ||
    url.hostname !== INTERNAL_CONTENT_HOST ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error('xAI 视频下载引用无效');
  }
  const encodedTaskId = url.pathname.slice(1);
  const ownerScopeKey = url.searchParams.get('owner');
  const credentialGenerationRaw = url.searchParams.get('credential');
  const sourceUrl = url.searchParams.get('source');
  const credentialGeneration = Number(credentialGenerationRaw);
  if (
    !encodedTaskId ||
    !ownerScopeKey ||
    credentialGenerationRaw === null ||
    !Number.isSafeInteger(credentialGeneration) ||
    credentialGeneration < 0 ||
    !sourceUrl ||
    [...url.searchParams.keys()].some(
      (key) => key !== 'owner' && key !== 'credential' && key !== 'source',
    )
  ) {
    throw new Error('xAI 视频下载引用无效');
  }
  let taskId: string;
  try {
    taskId = decodeURIComponent(encodedTaskId);
  } catch {
    throw new Error('xAI 视频下载引用无效');
  }
  if (!taskId) throw new Error('xAI 视频下载引用无效');
  return {
    taskId,
    ownerScopeKey,
    credentialGeneration,
    sourceUrl: assertXaiVideoUrl(sourceUrl),
  };
}

async function readBoundedVideo(
  response: Response,
  maxBytes: number,
  assertStillCurrent: () => void,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`xAI 视频下载超过大小上限(${maxBytes} 字节)`);
  }
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      assertStillCurrent();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`xAI 视频下载超过大小上限(${maxBytes} 字节)`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function createXaiVideoProviders(opts: CreateXaiVideoProviderOptions): VideoProvider[] {
  const aliases = opts.modelAliases ?? [XAI_VIDEO_CATALOG_MODEL_ID];
  return [aliases.filter(alias => !isXaiVideo15(alias)), aliases.filter(isXaiVideo15)]
    .filter(group => group.length > 0)
    .map(modelAliases => createXaiVideoProvider({ ...opts, modelAliases }));
}

export function createXaiVideoProvider(opts: CreateXaiVideoProviderOptions): VideoProvider {
  const doFetch = opts.fetchImplementation ?? fetch;
  const requestedLimit = opts.maxVideoDownloadBytes;
  const maxVideoDownloadBytes =
    typeof requestedLimit === 'number' &&
    Number.isSafeInteger(requestedLimit) &&
    requestedLimit > 0
      ? Math.min(requestedLimit, MAX_VIDEO_DOWNLOAD_BYTES)
      : MAX_VIDEO_DOWNLOAD_BYTES;
  const aliases = [...new Set(opts.modelAliases ?? [XAI_VIDEO_CATALOG_MODEL_ID])];
  const upstreamByAlias = new Map<string, string>();
  for (const alias of aliases) {
    if (!alias.startsWith('xai/') || alias.length <= 'xai/'.length) {
      throw new Error(`xAI 视频模型 alias 无效: ${alias}`);
    }
    upstreamByAlias.set(alias, alias.slice('xai/'.length));
  }
  const supportsFrameControls = aliases.some(isXaiVideo15);
  if (supportsFrameControls && aliases.some(alias => !isXaiVideo15(alias))) {
    throw new Error('xAI 经典型号与 1.5 需要分别注册视频执行器');
  }
  const providerId = supportsFrameControls ? 'xai-video-1.5' : 'xai-video';
  const expectedSecondsByAlias = Object.fromEntries(aliases.map((alias) => [alias, 180]));
  const capabilities: VideoProviderCapabilities = {
    ...BASE_CAPABILITIES,
    ...(supportsFrameControls ? { maxImagesByRefMode: GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE } : {}),
    modelAliases: aliases.map((alias) => ({
      alias,
      internalModel: upstreamByAlias.get(alias)!,
      summary: isXaiVideo15(alias) ? 'Grok Imagine Video 1.5（最长 15 秒，支持首尾帧和参考图，参考模式最高 720p）'
        : 'Grok Imagine Video（最长 15 秒，支持单图生视频）',
    })),
    expectedSecondsByAlias,
  };

  async function authorizedJson<T>(
    url: string,
    phase: string,
    ownerScopeKey: string,
    credentialGeneration: number,
    init: RequestInit,
    options?: { retryAfterAuthRefresh?: boolean },
  ): Promise<T> {
    const retryAfterAuthRefresh = options?.retryAfterAuthRefresh === true;
    const maxAttempts = retryAfterAuthRefresh ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
      const token = await opts.getAccessToken();
      assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
      const response = await doFetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
      if (response.ok) return parseJson<T>(text, phase);

      const recovery =
        attempt === 0 ? await notifyAuthRejected(opts, response, text, token) : undefined;
      assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
      if (
        retryAfterAuthRefresh &&
        attempt === 0 &&
        (recovery === 'refreshed' || recovery === 'superseded')
      ) {
        continue;
      }
      throw new Error(`xAI 视频${phase}失败(HTTP ${response.status}):${errorDetail(text)}`);
    }
    throw new Error(`xAI 视频${phase}失败:认证恢复重试耗尽`);
  }

  async function submit(
    req: VideoGenerationRequest,
    alias: string,
    signal?: AbortSignal,
  ): Promise<VideoTaskHandle> {
    const upstreamModelId = upstreamByAlias.get(alias);
    if (!upstreamModelId) {
      throw new Error(`xAI 视频通道不认识模型 '${alias}'`);
    }
    if (!opts.hasOAuthLogin()) {
      throw new Error('xAI 视频能力不可用:请先在设置中连接 SuperGrok');
    }
    opts.beforeDispatch?.(alias);
    const ownerScopeKey = captureOwnerScope(opts);
    const credentialGeneration = opts.getCredentialGeneration();
    assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
    const images = req.images ?? [];
    const body: Record<string, unknown> = {
      model: upstreamModelId,
      prompt: req.prompt,
      duration: req.duration,
      resolution: req.resolution,
    };
    if (images.length > (isXaiVideo15(alias) ? GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE[req.refMode ?? 'first_and_last_frame'] : 1) ||
        (req.refMode === 'reference_image' && !isXaiVideo15(alias)))
      throw new Error('当前 xAI 型号不支持这组参考图或首尾帧');
    if (req.refMode === 'reference_image' && images.length) {
      body.reference_images = images.map(url => ({ url }));
    } else if (images[0]) {
      body.image = { url: images[0] };
      if (images[1]) body.last_frame = { url: images[1] };
      if (req.ratioWasExplicit !== false) body.aspect_ratio = req.ratio;
    } else {
      body.aspect_ratio = req.ratio;
    }
    const { model: _model, ...input } = body;
    validateCustomVideoBody(input, images.length > 0, 'xai-videos', alias);
    opts.beforeDispatch?.(alias);
    const response = await authorizedJson<XaiVideoSubmitResponse>(
      `${XAI_API_BASE}/videos/generations`,
      '提交',
      ownerScopeKey,
      credentialGeneration,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      },
    );
    if (!response.request_id) {
      throw new Error('xAI 视频提交响应缺少 request_id');
    }
    assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
    return {
      providerId,
      taskId: response.request_id,
      modelUsed: upstreamModelId,
      submittedAt: Date.now(),
      ownerScopeKey,
      credentialGeneration,
    };
  }

  async function poll(
    handle: VideoTaskHandle,
    signal?: AbortSignal,
  ): Promise<VideoTaskStatus> {
    if (
      handle.providerId !== providerId ||
      !handle.ownerScopeKey ||
      !Number.isSafeInteger(handle.credentialGeneration) ||
      handle.credentialGeneration! < 0
    ) {
      return { state: 'failed', error: 'xAI 视频任务句柄无效' };
    }
    const credentialGeneration = handle.credentialGeneration!;
    const data = await authorizedJson<XaiVideoStatusResponse>(
      `${XAI_API_BASE}/videos/${encodeURIComponent(handle.taskId)}`,
      '查询',
      handle.ownerScopeKey,
      credentialGeneration,
      { method: 'GET', signal },
      { retryAfterAuthRefresh: true },
    );
    if (data.status === 'pending' || data.status === undefined) {
      return { state: data.status === 'pending' ? 'pending' : 'running', raw: data };
    }
    if (data.status === 'expired' || data.status === 'failed') {
      return {
        state: 'failed',
        error: data.error?.message ?? `xAI 视频任务状态为 ${data.status}`,
        raw: data,
      };
    }
    if (data.status !== 'done') return { state: 'running', raw: data };
    if (!data.video?.url) {
      return { state: 'failed', error: 'xAI 视频任务完成但未返回 video.url', raw: data };
    }
    assertRequestScopeCurrent(opts, handle.ownerScopeKey, credentialGeneration);
    return {
      state: 'succeeded',
      videoUrl: internalContentRef(
        handle.taskId,
        handle.ownerScopeKey,
        credentialGeneration,
        data.video.url,
      ),
      meta: {
        durationSec: data.video?.duration,
        resolution: data.video?.resolution,
        ratio: data.video?.aspect_ratio,
        fps: data.video?.fps,
      },
      raw: data,
    };
  }

  async function download(
    videoUrl: string,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const { ownerScopeKey, credentialGeneration, sourceUrl } = parseInternalContentRef(videoUrl);
    const assertStillCurrent = () =>
      assertRequestScopeCurrent(opts, ownerScopeKey, credentialGeneration);
    assertStillCurrent();
    const response = await fetchXaiVideoDownload(doFetch, sourceUrl, signal, assertStillCurrent);
    assertStillCurrent();
    if (!response.ok) {
      const text = await response.text();
      assertStillCurrent();
      throw new Error(`xAI 视频下载失败(HTTP ${response.status}):${errorDetail(text)}`);
    }
    const buffer = await readBoundedVideo(
      response,
      maxVideoDownloadBytes,
      assertStillCurrent,
    );
    if (buffer.byteLength === 0) throw new Error('xAI 视频下载结果为空');
    const declaredMime =
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    const mimeType = sniffMediaMime(buffer, declaredMime);
    if (!mimeType?.startsWith('video/')) {
      throw new Error('xAI 视频下载结果不是受支持的视频');
    }
    assertStillCurrent();
    return { buffer, mimeType };
  }

  return {
    id: providerId,
    capabilities,
    submit,
    poll,
    download,
  };
}
