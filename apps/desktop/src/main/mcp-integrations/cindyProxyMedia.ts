import { AsyncLocalStorage } from 'node:async_hooks';
import { createCindyProxyMediaService } from '../cindy-proxy-media/service.js';
import type { CindyProxyMediaService } from '../cindy-proxy-media/types.js';
import {
  createSeedance25Provider,
  createSeedanceProvider,
} from '../cindy-proxy-media/video/providers/seedance.js';
import { createHappyhorseProvider } from '../cindy-proxy-media/video/providers/happyhorse.js';
import { resolveSafe as resolveXdtImage } from '../imageCacheStore.desktop.js';
import { createBlobImageStorage, createBlobVideoStorage } from '../cindy-media/generatedMedia.js';
import { VideoProviderRegistry } from '../cindy-proxy-media/video/registry.js';
import { createLogger } from '../logger.js';
import { mediaErrorForLog } from '../cindy-media/mediaRequestLog.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { withCindyGatewayKeyRejectionReport } from '../model-access/gatewayKeyRejection.js';
import { getAppCapabilities } from '../appCapabilities.js';

const log = createLogger('art');
const billingSession = new AsyncLocalStorage<string | undefined>();

export function withCindyMediaBillingSession<T>(sessionId: string | undefined, run: () => T): T {
  return billingSession.run(sessionId, run);
}

let artService: CindyProxyMediaService | null = null;
let artServiceBaseUrl: string | null = null;

function readApiKey(): string | null {
  if (!getAppCapabilities().canUseCindyGateway) return null;
  return getProviderSecretStore().get('xd');
}

function getGatewayBaseUrl(): string {
  return effectiveXdGatewayBaseUrl();
}

const gatewayMediaFetch = withCindyGatewayKeyRejectionReport(async (input, init) => {
  if (init?.method?.toUpperCase() !== 'POST') return fetch(input, init);
  let model = 'unknown';
  if (typeof init.body === 'string') {
    try {
      const body = JSON.parse(init.body) as { model?: unknown };
      if (typeof body?.model === 'string') model = body.model;
    } catch { }
  } else if (init.body instanceof FormData) {
    const value = init.body.get('model');
    if (typeof value === 'string') model = value;
  }
  const { prepareGatewayMediaBilling } = await import('../usage/gatewayMediaBilling.js');
  const recordBilling = await prepareGatewayMediaBilling({ model, sessionId: billingSession.getStore() });
  try {
    const response = await fetch(input, init);
    await recordBilling(response);
    return response;
  } finally {
    recordBilling.finish();
  }
});

export function getCindyProxyMediaService(): CindyProxyMediaService {
  if (artService && artServiceBaseUrl !== getGatewayBaseUrl()) {
    artService = null;
  }
  if (!artService) {
    artServiceBaseUrl = getGatewayBaseUrl();
    const mediaStore = createBlobImageStorage({
      resolveLegacyImageRef: (ref) => resolveXdtImage(ref),
    });
    const videoStore = createBlobVideoStorage();
    const videoProviders = createGatewayVideoProviders(artServiceBaseUrl);
    artService = createCindyProxyMediaService({
      imageApi: {
        getApiKey: readApiKey,
        fetchImplementation: gatewayMediaFetch,
        proxy: {
          baseUrl: getGatewayBaseUrl(),
          generatePath: '/v1/images/generations',
          editPath: '/v1/images/edits',
        },
      },
      storage: {
        saveImage: mediaStore.saveImage,
        resolveImageRef: mediaStore.resolveImageRef,
      },
      videoProviders,
      videoStorage: {
        saveVideo: videoStore.saveVideo,
      },
      logger: log,
    });
  }
  return artService;
}

function createGatewayVideoProviders(baseUrl: string) {
  return [
    createSeedanceProvider({
      baseUrl,
      getApiKey: readApiKey,
      fetchImplementation: gatewayMediaFetch,
      logger: log,
    }),
    createSeedance25Provider({
      baseUrl,
      getApiKey: readApiKey,
      fetchImplementation: gatewayMediaFetch,
      logger: log,
    }),
    createHappyhorseProvider({
      baseUrl,
      getApiKey: readApiKey,
      fetchImplementation: gatewayMediaFetch,
      logger: log,
    }),
  ];
}

let videoRegistry: VideoProviderRegistry | null = null;
let videoRegistryBaseUrl: string | null = null;

export function getCindyVideoProviderRegistry(): VideoProviderRegistry {
  const baseUrl = getGatewayBaseUrl();
  if (!videoRegistry || videoRegistryBaseUrl !== baseUrl) {
    const next = new VideoProviderRegistry();
    if (baseUrl.trim()) {
      try {
        for (const provider of createGatewayVideoProviders(baseUrl)) next.register(provider);
      } catch (error) {
        log.warn('Gateway video providers unavailable during registry initialization', {
          error: mediaErrorForLog(error),
        });
      }
    }
    videoRegistry = next;
    videoRegistryBaseUrl = baseUrl;
  }
  return videoRegistry;
}
