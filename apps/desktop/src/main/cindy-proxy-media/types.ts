import type { LiziMcpLogger, SavedImage, SavedVideoRef } from '@cindy/mcps';
import type { VideoProviderRegistry } from './video/registry.js';
import type { VideoProvider } from './video/types.js';

export type CindyProxyMediaMaybePromise<T> = T | Promise<T>;

export interface CindyProxyMediaImageRefResolverResult {
  absPath: string;
}

export interface CindyProxyMediaProxyConfig {
  baseUrl: string;
  generatePath: string;
  editPath: string;
}

export interface CindyProxyMediaImageApiConfig {
  getApiKey(): CindyProxyMediaMaybePromise<string | null>;
  proxy: CindyProxyMediaProxyConfig;
  fetchImplementation?: typeof fetch;
}

export interface CindyProxyMediaStorageAdapter {
  saveImage(b64: string, mime?: string): Promise<SavedImage>;
  resolveImageRef(ref: string): Promise<string>;
}

export interface CindyProxyMediaVideoStorageAdapter {
  saveVideo(buffer: Buffer, mime: string): Promise<SavedVideoRef>;
}

export interface CindyProxyMediaServiceOptions {
  imageApi: CindyProxyMediaImageApiConfig;
  storage: CindyProxyMediaStorageAdapter;
  videoProviders?: ReadonlyArray<VideoProvider>;
  videoStorage?: CindyProxyMediaVideoStorageAdapter;
  logger?: LiziMcpLogger;
}

export interface CindyProxyMediaService {
  backend: CindyProxyMediaBackendDeps;
}

export const GATEWAY_IMAGE_MODELS = [
  { id: 'gpt-image-2', label: 'GPT Image 2' },
  { id: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image' },
  { id: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image' },
] as const;

export type GatewayImageModel = (typeof GATEWAY_IMAGE_MODELS)[number]['id'];

export const GATEWAY_VIDEO_MODELS = [
  { id: 'seedance-fast', label: 'Seedance 快速' },
  { id: 'seedance-pro', label: 'Seedance Pro' },
  { id: 'bytedance/seedance-2.5', label: 'Seedance 2.5' },
  { id: 'happyhorse', label: 'HappyHorse 1.0' },
] as const;

export type GatewayVideoModel = (typeof GATEWAY_VIDEO_MODELS)[number]['id'];

export interface GatewayImageGenerateParams {
  model: string;
  prompt: string;
  size?: string;
  quality?: string;
  n?: number;
  nativeParameters?: Record<string, unknown>;
}

export interface GatewayImageEditParams {
  model: string;
  prompt: string;
  imagePaths: string[];
  size?: string;
  quality?: string;
  n?: number;
  nativeParameters?: Record<string, unknown>;
}

export interface GatewayImageItem {
  b64_json: string;
  revised_prompt?: string;
  url?: string | null;
}

export interface GatewayImageUsage {
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: {
    image_tokens?: number;
    text_tokens?: number;
  };
  output_tokens_details?: {
    image_tokens?: number;
    text_tokens?: number;
  };
}

export interface GatewayImageResponse {
  created: number;
  data: GatewayImageItem[];
  size?: string;
  quality?: string;
  output_format?: string;
  background?: string | null;
  usage?: GatewayImageUsage;
}

export interface CindyProxyMediaBackendDeps {
  generateImage(
    params: GatewayImageGenerateParams,
    signal?: AbortSignal,
  ): Promise<GatewayImageResponse>;
  editImage(
    params: GatewayImageEditParams,
    signal?: AbortSignal,
  ): Promise<GatewayImageResponse>;
  saveImage(b64: string, mime?: string): Promise<SavedImage>;
  resolveImageRef(ref: string): Promise<string>;
  videoRegistry?: VideoProviderRegistry;
  saveVideo?(buffer: Buffer, mime: string): Promise<SavedVideoRef>;
  logger?: LiziMcpLogger;
}
