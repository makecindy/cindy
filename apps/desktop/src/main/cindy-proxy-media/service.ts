import type { CindyProxyMediaBackendDeps } from './types.js';
import type { CindyProxyMediaService, CindyProxyMediaServiceOptions } from './types.js';
import { createGatewayImageClient } from './api/gatewayImageClient.js';
import { isProviderModelRouteDisabled } from '../utility-model/oneShotCandidates.js';
import { VideoProviderRegistry } from './video/registry.js';

export function createCindyProxyMediaService(opts: CindyProxyMediaServiceOptions): CindyProxyMediaService {
  const imageClient = createGatewayImageClient({
    getApiKey: opts.imageApi.getApiKey,
    proxy: opts.imageApi.proxy,
    fetchImplementation: opts.imageApi.fetchImplementation,
    logger: opts.logger,
    beforeDispatch: (model) => {
      if (isProviderModelRouteDisabled('xd', model)) {
        throw new Error('图像模型已在设置中停用,本次生成已取消');
      }
    },
  });

  let videoRegistry: VideoProviderRegistry | undefined;
  if (opts.videoProviders && opts.videoProviders.length > 0) {
    if (!opts.videoStorage) {
      throw new Error(
        'art: videoStorage is required when videoProviders is non-empty',
      );
    }
    videoRegistry = new VideoProviderRegistry();
    for (const p of opts.videoProviders) {
      videoRegistry.register(p);
    }
  }

  const backend: CindyProxyMediaBackendDeps = {
    generateImage: imageClient.generateImage,
    editImage: imageClient.editImage,
    saveImage: opts.storage.saveImage,
    resolveImageRef: opts.storage.resolveImageRef,
    videoRegistry,
    saveVideo: opts.videoStorage?.saveVideo,
    logger: opts.logger,
  };

  return { backend };
}
