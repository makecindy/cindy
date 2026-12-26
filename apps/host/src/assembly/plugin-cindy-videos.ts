import { isKnownEmbeddingModel } from '@cindy/embedding-client';

import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { isXdGatewayProviderReadyWith } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import { isCatalogMediaModelVisible } from '../../../desktop/src/main/cindy-brain/mediaDisplayVisibility.js';
import { callCindyMedia } from '../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import { createGatewayVideoProviders } from '../../../desktop/src/main/cindy-proxy-media/video/gatewayVideoProvidersCore.js';
import { VideoProviderRegistry } from '../../../desktop/src/main/cindy-proxy-media/video/registry.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog, getXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { resolveGatewayConnectionWith } from '../../../desktop/src/main/model-access/gatewayConnectionCore.js';
import {
  isMediaModelExecutableForLegacyInput,
  listExecutableMediaModels,
} from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { broadcastSessionSpend } from '../../../desktop/src/main/sessionSpendBroadcasterCore.js';
import { broadcastTurnCostPayload } from '../../../desktop/src/main/turnCostBroadcasterCore.js';
import { rebroadcastTodaySpend } from '../../../desktop/src/main/usageBroadcasterCore.js';
import { fetchGatewayVideoSettlementWith } from '../../../desktop/src/main/usage/gatewayVideoSettlementPollCore.js';
import {
  createGatewayVideoSettlementService,
  type GatewayVideoSettlementService,
  type VideoSettlementGeneration,
} from '../../../desktop/src/main/usage/gatewayVideoSettlementServiceCore.js';
import { refreshMediaUserTurnCost } from '../../../desktop/src/main/usage/mediaTurnCost.js';
import { captureHostMediaWriter } from '../agent/media-invocation-runtime.js';
import type { GatewayMediaServices } from '../agent/wave4/modelServicesCore.js';
import { notifyHostScheduleChanged } from '../agent/schedule-changed.js';
import { hostBlobStore } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';
import { hostPluginVideoCatalog, type HostPluginCindyVideoService } from '../plugins/pluginCindyVideoCore.js';
import { createHostPluginMediaRequestPorts } from './plugin-cindy-media-requests.js';
import { hostPluginModelAccess, type HostPluginModelAccessSource } from './plugin-model-access.js';

const log = createLogger('plugin-cindy-videos');

export interface HostPluginCindyVideoSources {
  gatewayMedia?(): Pick<GatewayMediaServices, 'captureGateway'> | null | undefined;
  modelAccess(): (HostPluginModelAccessSource & { reportRejectedKey?(usedKey: string): void }) | null;
  holdGeneration(): number;
  assertWritable(): void;
}

export type HostPluginCindyVideos = HostPluginCindyVideoService & { settlement: GatewayVideoSettlementService };

function refuseDispatch(): never {
  throw new Error('Host video requests go through the Cindy media invocation service');
}

export function createHostPluginCindyVideoPorts(sources: HostPluginCindyVideoSources): HostPluginCindyVideos {
  const modelAccess = hostPluginModelAccess(() => sources.modelAccess());
  const endpoint = () => sources.modelAccess()?.gateway.endpoint ?? '';
  let registry: { baseUrl: string; value: VideoProviderRegistry } | null = null;
  const videoRegistry = () => {
    const baseUrl = endpoint().trim();
    if (registry?.baseUrl !== baseUrl) {
      const value = new VideoProviderRegistry();
      if (baseUrl) {
        try {
          for (const provider of createGatewayVideoProviders({ baseUrl, getApiKey: () => null, fetchImplementation: refuseDispatch })) {
            value.register(provider);
          }
        } catch {
          log.warn('Gateway video providers unavailable during registry initialization');
        }
      }
      registry = { baseUrl, value };
    }
    return registry.value;
  };

  const writable = () => {
    try {
      sources.assertWritable();
      return true;
    } catch {
      return false;
    }
  };
  const gatewayConnection = () => {
    if (sources.gatewayMedia) {
      const lease = sources.gatewayMedia()?.captureGateway() ?? null;
      return resolveGatewayConnectionWith({
        canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway,
        baseUrl: () => lease?.endpoint ?? '',
        apiKey: () => lease?.credential ?? '',
        reportRejectedKey: apiKey => lease?.reportRejected(apiKey),
      }, 'xd');
    }
    const original = sources.modelAccess();
    const ready = original && !isAppSessionBoundaryPending() && writable();
    const baseUrl = ready ? original.gateway.endpoint : '';
    const apiKey = ready ? original.gateway.credential : '';
    const owner = getActiveDataOwnerPushStamp();
    const hold = sources.holdGeneration();
    return resolveGatewayConnectionWith({
      canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway,
      baseUrl: () => baseUrl,
      apiKey: () => apiKey,
      reportRejectedKey: usedKey => {
        if (!original?.reportRejectedKey || !apiKey || usedKey !== apiKey || isAppSessionBoundaryPending()) return;
        const now = getActiveDataOwnerPushStamp();
        if (now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration) return;
        if (sources.modelAccess() !== original || sources.holdGeneration() !== hold || !writable()) return;
        original.reportRejectedKey(usedKey);
      },
    }, 'xd');
  };
  const generation = (): VideoSettlementGeneration => `${getActiveAppSession().generation}:${sources.holdGeneration()}`;
  const isCurrent = (snapshot: CurrentDbClientSnapshot, captured: VideoSettlementGeneration) => {
    const session = getActiveAppSession();
    const db = getCurrentDbClientSnapshot();
    return writable() && generation() === captured && session.mode === 'cloud' && session.dataOwnerId === snapshot.userId &&
      !isAppSessionBoundaryPending() && db?.client === snapshot.client && db.clientEpoch === snapshot.clientEpoch;
  };
  const settlement = createGatewayVideoSettlementService({
    snapshot: () => getCurrentDbClientSnapshot(),
    generation,
    isCurrent,
    gatewayConnection,
    fetchSettlement: input => fetchGatewayVideoSettlementWith((url, init) => hostOutbound.outboundFetch(url, init), input),
    enqueueDurableWrite: async (_label, write) => {
      sources.assertWritable();
      return write();
    },
    refreshMediaUserTurnCost: (db, sessionId, clientId, preSend) => refreshMediaUserTurnCost(db, sessionId, clientId, preSend),
    broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
    broadcastSchedulerChanged: scheduleId => notifyHostScheduleChanged(scheduleId),
    broadcastSessionSpend: (payload, scope) => broadcastSessionSpend(payload, scope),
    rebroadcastTodaySpend: scope => rebroadcastTodaySpend(scope),
    log,
  });

  const captureWriter = () => captureHostMediaWriter(() => sources.holdGeneration(), () => sources.assertWritable());
  const prepare = async () => {
    settlement.start();
    if (modelAccess.ready()) await listExecutableMediaModels([], { includeDisabled: true, includeSharedImages: false });
  };
  return {
    ...hostPluginVideoCatalog({
      disableOverrides: () => readModelDisableOverrides(),
      providers: () => getActiveCatalog().providers,
      xdGatewayModels: () => getXdGatewayModels(),
      isExecutableForLegacyInput: (modelId, capability) => isMediaModelExecutableForLegacyInput(modelId, capability),
      isKnownEmbeddingModel: modelId => isKnownEmbeddingModel(modelId),
      isXdGatewayProviderReady: providerId => isXdGatewayProviderReadyWith(providerId, {
        get canUseCindyGateway() { return getAppCapabilities().canUseCindyGateway; },
        baseUrl: endpoint,
      }),
      isMediaModelVisible: (providerId, modelId, defaultEnabled, kind) =>
        isCatalogMediaModelVisible(providerId, modelId, defaultEnabled, undefined, kind),
      warn: (message, meta) => log.warn(message, meta),
    }, videoRegistry),
    prepare,
    registry: videoRegistry,
    invoke: (request, context, sessionId, observeResponse, observer) =>
      callCindyMedia(request, context, sessionId, observeResponse, observer),
    settlementObserver: () => settlement.observer,
    captureWriter,
    blobs: hostBlobStore,
    settlement,
    mediaRequests: createHostPluginMediaRequestPorts({
      gatewayConnection,
      settlementObserver: () => settlement.observer,
      captureWriter,
      prepare,
    }),
  };
}
