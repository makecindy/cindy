import { isKnownEmbeddingModel } from '@cindy/embedding-client';

import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { isXdGatewayProviderReadyWith } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import { isCatalogMediaModelVisible } from '../../../desktop/src/main/cindy-brain/mediaDisplayVisibility.js';
import { callCindyMedia } from '../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog, getXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import {
  isMediaModelExecutableForLegacyInput,
  listExecutableMediaModels,
} from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { captureHostMediaWriter } from '../agent/media-invocation-runtime.js';
import { hostBlobStore, hostMediaJournal } from '../media-store.js';
import {
  hostPluginImageCatalog,
  type HostPluginCindyImagePorts,
  type HostPluginImageCatalogSources,
} from '../plugins/pluginCindyImageCore.js';
import { hostPluginInflightLimit, hostPluginModelAccess, type HostPluginModelAccessSource } from './plugin-model-access.js';

const log = createLogger('plugin-cindy-images');

export interface HostPluginCindyImageSources {
  modelAccess(): HostPluginModelAccessSource | null;
  holdGeneration(): number;
  assertWritable(): void;
}

export function hostPluginCatalogSources(modelAccess: () => { gateway: { endpoint: string } } | null): HostPluginImageCatalogSources {
  return {
    disableOverrides: () => readModelDisableOverrides(),
    providers: () => getActiveCatalog().providers,
    xdGatewayModels: () => getXdGatewayModels(),
    isExecutableForLegacyInput: (modelId, capability) => isMediaModelExecutableForLegacyInput(modelId, capability),
    isKnownEmbeddingModel: modelId => isKnownEmbeddingModel(modelId),
    isXdGatewayProviderReady: providerId => isXdGatewayProviderReadyWith(providerId, {
      get canUseCindyGateway() { return getAppCapabilities().canUseCindyGateway; },
      baseUrl: () => modelAccess()?.gateway.endpoint ?? '',
    }),
    isMediaModelVisible: (providerId, modelId, defaultEnabled, kind) =>
      isCatalogMediaModelVisible(providerId, modelId, defaultEnabled, undefined, kind),
    warn: (message, meta) => log.warn(message, meta),
  };
}

export function createHostPluginCindyImagePorts(sources: HostPluginCindyImageSources): HostPluginCindyImagePorts {
  const modelAccess = hostPluginModelAccess(() => sources.modelAccess());
  return {
    ...hostPluginImageCatalog(hostPluginCatalogSources(() => sources.modelAccess())),
    prepare: async () => {
      if (modelAccess.ready()) await listExecutableMediaModels([], { includeDisabled: true, includeSharedImages: false });
    },
    modelAccess,
    inflightLimit: hostPluginInflightLimit,
    invoke: (request, context, sessionId) => callCindyMedia(request, context, sessionId),
    captureWriter: () => captureHostMediaWriter(() => sources.holdGeneration(), () => sources.assertWritable()),
    blobs: hostBlobStore,
    journal: hostMediaJournal,
  };
}
