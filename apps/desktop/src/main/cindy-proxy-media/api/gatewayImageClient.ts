import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  GatewayImageEditParams,
  GatewayImageGenerateParams,
  GatewayImageResponse,
} from '../types.js';
import type { LiziMcpLogger } from '@cindy/mcps';
import type { CindyProxyMediaMaybePromise, CindyProxyMediaProxyConfig } from '../types.js';
import {
  mediaRequestParamsForLog,
  mediaRequestUrlForLog,
} from '../../cindy-media/mediaRequestLog.js';
import { parseDataUrl } from '../../cindy-media/dataUrl.js';

export class GatewayImageError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'GatewayImageError';
  }
}

export interface CreateGatewayImageClientOptions {
  getApiKey(): CindyProxyMediaMaybePromise<string | null>;
  getRequestHeaders?(): CindyProxyMediaMaybePromise<Record<string, string>>;
  proxy: CindyProxyMediaProxyConfig;
  fetchImplementation?: typeof fetch;
  logger?: LiziMcpLogger;
  beforeDispatch?(model: string): void;
  brandLabel?: string;
  supportsEdit?: boolean;
  allowSizeQuality?: boolean;
  missingKeyMessage?: string;
  maxResponseBytes?: number;
}

function gatewayErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const parsed = body as {
    code?: unknown;
    error?: { code?: unknown; type?: unknown };
  };
  const value = parsed.error?.code ?? parsed.code ?? parsed.error?.type;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

function requestErrorMessage(params: {
  status: number;
  model: string;
  message: string;
  brandLabel: string;
  body?: unknown;
}): string {
  const code = gatewayErrorCode(params.body);
  const context = [
    `HTTP ${params.status}`,
    `model ${JSON.stringify(params.model)}`,
    ...(code ? [`code ${JSON.stringify(code)}`] : []),
  ].join(', ');
  return `${params.brandLabel} image request failed (${context}): ${params.message}`;
}

async function parseResponse(
  res: Response,
  model: string,
  brandLabel: string,
  maxResponseBytes?: number,
): Promise<GatewayImageResponse> {
  const text = await readResponseText(res, model, brandLabel, maxResponseBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GatewayImageError(
      requestErrorMessage({
        status: res.status,
        model,
        brandLabel,
        message: `non-JSON response: ${text.slice(0, 200)}`,
      }),
      res.status,
      text,
    );
  }

  if (!res.ok) {
    const errMsg =
      (parsed as { error?: { message?: string } })?.error?.message ??
      `${brandLabel} HTTP ${res.status}`;
    throw new GatewayImageError(
      requestErrorMessage({ status: res.status, model, brandLabel, message: errMsg, body: parsed }),
      res.status,
      parsed,
    );
  }

  const body = parsed as GatewayImageResponse;
  if (!body?.data || !Array.isArray(body.data) || body.data.length === 0) {
    throw new GatewayImageError(
      requestErrorMessage({
        status: res.status,
        model,
        brandLabel,
        message: 'response missing data[]',
        body: parsed,
      }),
      res.status,
      parsed,
    );
  }
  return body;
}

async function readResponseText(res: Response, model: string, brandLabel: string, maxBytes?: number): Promise<string> {
  if (maxBytes === undefined) return res.text();
  const tooLarge = () => new GatewayImageError(requestErrorMessage({
    status: res.status, model, brandLabel, message: `response exceeds ${maxBytes} byte limit`,
  }), res.status);
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw tooLarge();
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function mimeFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

export function createGatewayImageClient(opts: CreateGatewayImageClientOptions): {
  generateImage(
    params: GatewayImageGenerateParams,
    signal?: AbortSignal,
  ): Promise<GatewayImageResponse>;
  editImage(
    params: GatewayImageEditParams,
    signal?: AbortSignal,
  ): Promise<GatewayImageResponse>;
} {
  const beforeDispatch = opts.beforeDispatch;
  const brandLabel = opts.brandLabel ?? 'XD Gateway';
  const supportsEdit = opts.supportsEdit ?? true;
  const allowSizeQuality = opts.allowSizeQuality ?? true;
  const baseUrl = normalizeBaseUrl(opts.proxy.baseUrl);
  const generateUrl = joinProxyUrl(baseUrl, opts.proxy.generatePath);
  const editUrl = joinProxyUrl(baseUrl, opts.proxy.editPath);
  const doFetch = opts.fetchImplementation ?? fetch;

  async function loggedFetch(
    url: string,
    init: RequestInit,
    model: string,
    params: unknown,
  ): Promise<Response> {
    const requestId = randomUUID();
    const startedAt = Date.now();
    const requestLog = {
      requestId,
      provider: brandLabel,
      modelId: model,
      method: init.method ?? 'GET',
      url: mediaRequestUrlForLog(url),
    };
    opts.logger?.info('media request dispatch', {
      ...requestLog,
      params: mediaRequestParamsForLog(params),
    });
    try {
      const response = await doFetch(url, init);
      opts.logger?.info('media request response', {
        ...requestLog,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      return response;
    } catch (error) {
      opts.logger?.warn('media request failed', {
        ...requestLog,
        durationMs: Date.now() - startedAt,
        error: mediaRequestParamsForLog(error instanceof Error ? error.message : String(error)),
      });
      throw error;
    }
  }

  async function requireApiKey(): Promise<string> {
    const key = await Promise.resolve(opts.getApiKey());
    if (!key) {
      throw new GatewayImageError(
        opts.missingKeyMessage ?? 'XD Gateway api key not found - please log in via Feishu first',
        401,
      );
    }
    return key;
  }

  async function requestHeaders(): Promise<Record<string, string>> {
    if (opts.getRequestHeaders) return { ...await opts.getRequestHeaders() };
    return { Authorization: `Bearer ${await requireApiKey()}` };
  }

  function assertSizeQualityAllowed(params: {
    size?: string;
    quality?: string;
    nativeParameters?: Record<string, unknown>;
  }): void {
    if (allowSizeQuality) return;
    if (
      params.size !== undefined || params.quality !== undefined ||
      params.nativeParameters?.size !== undefined || params.nativeParameters?.quality !== undefined
    ) {
      throw new GatewayImageError(
        `${brandLabel} 图像通道不支持画幅/档位参数(size/quality),请去掉后重试`,
        400,
      );
    }
  }

  async function generateImage(
    params: GatewayImageGenerateParams,
    signal?: AbortSignal,
  ): Promise<GatewayImageResponse> {
    assertSizeQualityAllowed(params);
    const headers = await requestHeaders();
    const body: Record<string, unknown> = {
      n: params.n ?? 1,
      ...(allowSizeQuality ? { size: params.size ?? 'auto' } : {}),
      ...(params.quality ? { quality: params.quality } : {}),
      ...params.nativeParameters,
      model: params.model,
      prompt: params.prompt,
    };

    beforeDispatch?.(params.model);
    const res = await loggedFetch(
      generateUrl,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      },
      params.model,
      body,
    );
    return parseResponse(res, params.model, brandLabel, opts.maxResponseBytes);
  }

  async function editImage(
    params: GatewayImageEditParams,
    signal?: AbortSignal,
  ): Promise<GatewayImageResponse> {
    if (!supportsEdit) {
      throw new GatewayImageError(`${brandLabel} 图像通道不支持改图,请换支持改图的模型`, 400);
    }
    assertSizeQualityAllowed(params);
    const headers = await requestHeaders();
    if (params.imagePaths.length === 0) {
      throw new GatewayImageError('image_edit requires at least 1 image', 400);
    }

    const body: Record<string, unknown> = {
      n: params.n ?? 1,
      ...(allowSizeQuality ? { size: params.size ?? 'auto' } : {}),
      ...(params.quality ? { quality: params.quality } : {}),
      ...params.nativeParameters,
      model: params.model,
      prompt: params.prompt,
    };
    const form = new FormData();
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      const media = key !== 'model' && key !== 'prompt' && typeof value === 'string'
        ? parseDataUrl(value) : null;
      if (media?.base64) {
        form.append(
          key,
          new Blob([Buffer.from(media.payload, 'base64')], { type: media.mimeType }),
          `input.${media.mimeType.split('/')[1]}`,
        );
      } else {
        form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
    }

    const imageParams: Array<{ filename: string; mimeType: string; bytes: number }> = [];
    for (const p of params.imagePaths) {
      const buf = await fs.readFile(p);
      const filename = path.basename(p);
      const mimeType = mimeFromFilename(filename);
      form.append('image[]', new Blob([buf], { type: mimeType }), filename);
      imageParams.push({ filename, mimeType, bytes: buf.byteLength });
    }

    beforeDispatch?.(params.model);
    const res = await loggedFetch(
      editUrl,
      {
        method: 'POST',
        headers,
        body: form as unknown as BodyInit,
        signal,
      },
      params.model,
      { ...body, images: imageParams },
    );
    return parseResponse(res, params.model, brandLabel, opts.maxResponseBytes);
  }

  return { generateImage, editImage };
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error('art: proxy.baseUrl is required');
  }
  return trimmed.replace(/\/+$/, '');
}

function joinProxyUrl(baseUrl: string, endpointPath: string): string {
  const trimmed = endpointPath.trim();
  if (!trimmed) {
    throw new Error('art: proxy endpoint path is required');
  }
  const path = trimmed.replace(/^\/+/, '');
  if (path.startsWith('v1/')) {
    const base = URL.parse(baseUrl);
    if (base?.pathname.endsWith('/v1') && !base.search && !base.hash) {
      return `${baseUrl}/${path.slice('v1/'.length)}`;
    }
  }
  return `${baseUrl}/${path}`;
}
