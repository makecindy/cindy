import type { ImageParameters, ImageProtocol } from '../cindy-media/imageParameters.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { isLibraryBlobRelPath, isLibrarySidecarRelPath } from './librarySlot.js';

export function assertLibraryEditImageSource(relOrAbs: string): void {
  const rel = relOrAbs.replace(/\\/g, '/');
  const marker = '/assets/';
  const idx = rel.lastIndexOf(marker);
  const candidate = idx >= 0 ? rel.slice(idx + 1) : rel.split('/').slice(-4).join('/');
  if (isLibrarySidecarRelPath(candidate)) {
    throw new Error('sidecar meta.json/preview.webp 禁止当像素');
  }
  if (!isLibraryBlobRelPath(candidate)) {
    throw new Error('editImage 只打开 library 正本 blob');
  }
}

export interface ImageChannelResult {
  data: Array<{ b64_json?: string; url?: string | null }>;
  output_format?: string;
}

export function decodeImageResponse(res: ImageChannelResult): { buffer: Buffer; mimeType: string } {
  const first = res.data[0];
  if (!first?.b64_json) throw new Error('图片通道返回为空');
  const buffer = Buffer.from(first.b64_json, 'base64');
  const sniffed = sniffMediaMime(buffer);
  if (!sniffed || !sniffed.startsWith('image/')) {
    throw new Error('图片通道返回的数据不是有效图片,本次生成已取消');
  }
  return { buffer, mimeType: sniffed };
}

export interface ImageChannel {
  imageProtocol?: ImageProtocol;
  legacyCompatible?: boolean;
  ready(): boolean;
  isModelReady?(modelId: string): boolean;
  maxEditImages?: number;
  supportsEdit?: boolean;
  generateImage(params: ImageParameters & {
    model: string;
    prompt: string;
    signal?: AbortSignal;
  }): Promise<ImageChannelResult>;
  editImage(params: ImageParameters & {
    model: string;
    prompt: string;
    imagePaths: string[];
    signal?: AbortSignal;
  }): Promise<ImageChannelResult>;
}

export class ImageChannelRegistry {
  private channels = new Map<string, ImageChannel>();

  register(providerId: string, channel: ImageChannel): void {
    if (this.channels.has(providerId)) {
      throw new Error(`image channel already registered for provider ${providerId}`);
    }
    this.channels.set(providerId, channel);
  }

  unregister(providerId: string): void {
    this.channels.delete(providerId);
  }

  hasProvider(providerId: string): boolean {
    return this.channels.has(providerId);
  }

  protocolForProvider(providerId: string): ImageProtocol | undefined {
    return this.channels.get(providerId)?.imageProtocol;
  }

  readyChannel(providerId: string): ImageChannel | undefined {
    const channel = this.channels.get(providerId);
    return channel?.ready() === true ? channel : undefined;
  }

  isProviderReady(providerId: string, modelId?: string): boolean {
    const channel = this.readyChannel(providerId);
    return channel !== undefined &&
      (modelId === undefined || channel.isModelReady?.(modelId) !== false);
  }

  isProviderLegacyReady(providerId: string, modelId?: string): boolean {
    return this.channels.get(providerId)?.legacyCompatible !== false &&
      this.isProviderReady(providerId, modelId);
  }

  isProviderEditReady(providerId: string, modelId?: string): boolean {
    const ch = this.channels.get(providerId);
    return this.isProviderReady(providerId, modelId) && ch?.supportsEdit !== false;
  }

  resolve(providerId: string, modelId?: string): ImageChannel {
    const channel = this.channels.get(providerId);
    if (!channel) {
      throw new Error(`图像来源 ${providerId} 没有可用的执行通道`);
    }
    if (!this.isProviderReady(providerId, modelId)) {
      throw new Error(`图像来源 ${providerId} 的凭证未就绪,请先在设置中完成配置`);
    }
    return channel;
  }
}
