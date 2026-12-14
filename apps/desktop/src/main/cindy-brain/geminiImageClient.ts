import fs from 'node:fs/promises';
import path from 'node:path';

import { normalizeImageParameters, type ImageParameters } from '../cindy-media/imageParameters.js';
import type { ImageChannel, ImageChannelResult } from './imageChannelRegistry.js';

export const GEMINI_IMAGE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

interface GeminiInlineData {
  mimeType?: string;
  data?: string;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ inlineData?: GeminiInlineData; text?: string }> };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
  error?: { message?: string; status?: string };
}

export interface CreateGeminiImageChannelOptions {
  getApiKey(): string | null;
  credentialScope?(): string;
  fetchImplementation?: typeof fetch;
  beforeDispatch?(model: string): void | Promise<void>;
}

function upstreamModelId(catalogId: string): string {
  return catalogId.startsWith('gemini/') ? catalogId.slice('gemini/'.length) : catalogId;
}

function extractImage(body: GeminiGenerateContentResponse, model: string): ImageChannelResult {
  const blockReason = body.promptFeedback?.blockReason;
  if (blockReason) {
    throw new Error(`Gemini 拒绝了本次生成(安全策略:${blockReason}),请调整提示词后重试`);
  }
  const parts = body.candidates?.[0]?.content?.parts ?? [];
  const image = parts.find((p) => p.inlineData?.data);
  if (!image?.inlineData?.data) {
    const finish = body.candidates?.[0]?.finishReason;
    throw new Error(
      `Gemini 图像通道未返回图片(model ${JSON.stringify(model)}${finish ? `, finishReason ${finish}` : ''})`,
    );
  }
  const mime = image.inlineData.mimeType ?? 'image/png';
  return {
    data: [{ b64_json: image.inlineData.data }],
    output_format: mime.split('/')[1] ?? 'png',
  };
}

async function humanizeGeminiHttpError(res: Response, model: string): Promise<never> {
  const text = await res.text().catch(() => '');
  let upstreamMessage = '';
  try {
    const parsed = JSON.parse(text) as GeminiGenerateContentResponse;
    upstreamMessage = parsed.error?.message ?? '';
  } catch {
    upstreamMessage = text.slice(0, 200);
  }
  if (res.status === 400 && /API key not valid/i.test(upstreamMessage)) {
    throw new Error('Gemini API key 无效,请在「设置 → 模型供应商」中检查用于 Gemini 生图的连接并重新保存');
  }
  if (res.status === 429) {
    throw new Error('Gemini 图像配额已用尽或请求过于频繁,请稍后重试');
  }
  throw new Error(
    `Gemini image request failed (HTTP ${res.status}, model ${JSON.stringify(model)}): ${upstreamMessage || 'unknown error'}`,
  );
}

export function createGeminiImageChannel(opts: CreateGeminiImageChannelOptions): ImageChannel {
  const doFetch = opts.fetchImplementation ?? fetch;

  function requireApiKey(): string {
    const key = opts.getApiKey()?.trim() ?? '';
    if (!key) {
      throw new Error('Gemini API key 未配置,请在「设置 → 模型供应商」中为 Gemini 生图连接配置 Key 后重试');
    }
    return key;
  }

  async function callGenerateContent(params: ImageParameters & {
    model: string;
    prompt: string;
    imagePaths?: string[];
    signal?: AbortSignal;
  }): Promise<ImageChannelResult> {
    const options = normalizeImageParameters('gemini', params.model, params);
    const config = options.nativeParameters?.generationConfig as Record<string, unknown> | undefined;
    const nativeImageConfig = config?.imageConfig as Record<string, unknown> | undefined;
    const scope = opts.credentialScope?.();
    const apiKey = requireApiKey();
    const upstream = upstreamModelId(params.model);
    const parts: Array<Record<string, unknown>> = [{ text: params.prompt }];
    for (const p of params.imagePaths ?? []) {
      const mime = IMAGE_MIME_BY_EXT[path.extname(p).toLowerCase()];
      if (!mime) throw new Error(`参考图格式不支持:${path.extname(p) || '(无扩展名)'}`);
      const bytes = await fs.readFile(p);
      parts.push({ inlineData: { mimeType: mime, data: bytes.toString('base64') } });
    }
    const body: Record<string, unknown> = {
      ...options.nativeParameters,
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        ...config,
        ...(options.aspectRatio || options.resolution || nativeImageConfig ? { imageConfig: {
          ...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
          ...(options.resolution ? { imageSize: options.resolution } : {}),
          ...nativeImageConfig,
        } } : {}),
      },
    };
    const pending = opts.beforeDispatch?.(params.model);
    if (pending) await pending;
    if ((pending || params.imagePaths?.length) && (scope !== opts.credentialScope?.() || requireApiKey() !== apiKey)) {
      throw new Error('Gemini API Key 已变更，请重新提交本次编辑');
    }
    const res = await doFetch(`${GEMINI_IMAGE_API_BASE}/models/${encodeURIComponent(upstream)}:generateContent`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: params.signal,
    });
    if (!res.ok) await humanizeGeminiHttpError(res, params.model);
    const parsed = (await res.json()) as GeminiGenerateContentResponse;
    return extractImage(parsed, params.model);
  }

  return {
    imageProtocol: 'gemini',
    ready: () => (opts.getApiKey()?.trim() ?? '') !== '',
    generateImage: callGenerateContent,
    editImage: callGenerateContent,
  };
}
