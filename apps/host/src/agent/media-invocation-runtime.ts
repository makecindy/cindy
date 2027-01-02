import type { CindyMediaToolRequest } from 'cindy-tools';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import {
  callCindyMedia,
  configureMediaInvocationRuntime,
  type MediaInvocationRuntime,
} from '../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import {
  authorizeLocalMediaPath,
  verifyContainedRegularFile,
} from '../../../desktop/src/main/cindy-media/localPathAccessCore.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { downloadMediaResultWith, MediaDownloadError } from '../../../desktop/src/main/cindy-media/mediaDownloadCore.js';
import { createMediaDownloadSourcesStore } from '../../../desktop/src/main/cindy-media/mediaDownloadSourcesCore.js';
import { createVideoTaskContent } from '../../../desktop/src/main/cindy-media/videoTaskContentCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { createReservedMediaResolver, RESERVED_VIDEO_MIME_BY_EXT, reservedVideoHosts } from '../../../desktop/src/main/reservedMediaUrlCore.js';
import { getByokPricing } from '../../../desktop/src/main/model-access/byokPricing.js';
import { resolveGatewayConnectionWith } from '../../../desktop/src/main/model-access/gatewayConnectionCore.js';
import {
  configureMediaModelServerAccess,
  fetchMediaInvocationGuide,
  getMediaGuide,
  listAvailableMediaModels,
  listExecutableMediaModels,
  MediaGuideCompatibilityError,
  MediaModelCatalogError,
} from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { ServerApiError, type ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { captureByokMediaValueTurnWith, recordByokMediaValueWith, type ByokMediaValuePorts } from '../../../desktop/src/main/usage/byokMediaValueCore.js';
import {
  prepareGatewayMediaBillingWith,
  type GatewayMediaBillingInput,
  type GatewayMediaBillingRecorder,
} from '../../../desktop/src/main/usage/gatewayMediaBillingCore.js';
import { captureMediaUserTurn, refreshMediaUserTurnCost } from '../../../desktop/src/main/usage/mediaTurnCost.js';
import { broadcastSessionSpend } from '../../../desktop/src/main/sessionSpendBroadcasterCore.js';
import { broadcastTurnCostPayload } from '../../../desktop/src/main/turnCostBroadcasterCore.js';
import { rebroadcastTodaySpend } from '../../../desktop/src/main/usageBroadcasterCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { modelPricingKey } from '../../../desktop/src/shared/modelPriceQuote.js';
import type { MoneyCurrency } from '../../../desktop/src/shared/regionalMoney.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';
import { notifyHostScheduleChanged } from './schedule-changed.js';
import { createHostSvgPreviewRenderer } from './svg-preview.js';
import { createHostImageMediaGate, type HostImageMediaGate } from './wave4/hostImageMediaCore.js';

export interface HostMediaInvocationPorts {
  gateway(): { endpoint: string; credential: string; reportRejected(usedKey: string): void } | null;
  account(): { authenticated: boolean; realm: string | null; userId: string | null };
  serverApi<T>(path: string, options: ApiFetchOptions): Promise<T>;
  modelAccessApiBaseUrl(): string;
  billingCurrency(): Promise<MoneyCurrency | null>;
  assertProfileWritable(): void;
  holdGeneration(): number;
  enqueueSessionWrite<T>(sessionId: string, label: string, write: () => Promise<T> | T): Promise<T>;
}

export function captureHostMediaWriter(holdGeneration: () => number, assertWritable?: () => void): () => void {
  const captured = getCurrentDbClientSnapshot();
  if (!captured) throw new MediaDownloadError('CONNECTION_UNAVAILABLE', '当前账号的本地数据尚未就绪');
  const hold = holdGeneration();
  return () => {
    assertWritable?.();
    if (holdGeneration() !== hold) {
      throw new MediaDownloadError('PROFILE_HELD', '媒体调用期间本机资料曾交给桌面端处理，本次结果不再写入');
    }
    const current = getCurrentDbClientSnapshot();
    if (current?.client !== captured.client || current.clientEpoch !== captured.clientEpoch || current.userId !== captured.userId) {
      throw new MediaDownloadError('ACCOUNT_CHANGED', '媒体调用期间本机账号数据已切换');
    }
  };
}

function createHostByokMediaValue(ports: HostMediaInvocationPorts): MediaInvocationRuntime['byokMediaValue'] {
  const value = (taskId: string): ByokMediaValuePorts => ({
    enqueueDurableWrite: (label, write) => {
      const assertWriter = captureHostMediaWriter(() => ports.holdGeneration(), () => ports.assertProfileWritable());
      return ports.enqueueSessionWrite(taskId, label, () => {
        assertWriter();
        return write();
      });
    },
    captureMediaUserTurn: (db, sessionId) => captureMediaUserTurn(db, sessionId),
    broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
    priceQuote: (providerId, modelId) => getByokPricing()[providerId]?.[modelPricingKey(modelId)],
    providerName: providerId => getActiveCatalog().providers.find(provider => provider.id === providerId)?.name,
    refreshUserTurnCost: (db, sessionId, clientId, preSend) => refreshMediaUserTurnCost(db, sessionId, clientId, preSend),
  });
  return {
    captureTurn: (db, sessionId) => captureByokMediaValueTurnWith(value(sessionId), db, sessionId),
    record: input => recordByokMediaValueWith(value(input.target.sessionId), input),
  };
}

type HostMediaBilling = (input: GatewayMediaBillingInput, assertWritable?: () => void) => Promise<GatewayMediaBillingRecorder>;

let installedBilling: HostMediaBilling | null = null;

export function prepareHostGatewayMediaBilling(
  input: GatewayMediaBillingInput,
  assertWritable: () => void,
): Promise<GatewayMediaBillingRecorder> {
  if (!installedBilling) return Promise.reject(new Error('Host media billing is not installed'));
  return installedBilling(input, assertWritable);
}

function createHostMediaBilling(ports: HostMediaInvocationPorts): HostMediaBilling {
  return (input, assertWritable) => prepareGatewayMediaBillingWith({
    getGatewayMediaBillingCurrency: () => ports.billingCurrency(),
    enqueueDurableWrite: async (_label, write) => {
      ports.assertProfileWritable();
      assertWritable?.();
      return write();
    },
    rebroadcastTodaySpend: scope => rebroadcastTodaySpend(scope),
    sessionTurn: {
      captureMediaUserTurn: (db, sessionId) => captureMediaUserTurn(db, sessionId),
      refreshMediaUserTurnCost: (db, sessionId, clientId, preSend) => refreshMediaUserTurnCost(db, sessionId, clientId, preSend),
      broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
      broadcastSchedulerChanged: scheduleId => notifyHostScheduleChanged(scheduleId),
      broadcastSessionSpend: (payload, scope) => broadcastSessionSpend(payload, scope),
    },
  }, input);
}

export function installHostMediaInvocationRuntime(ports: HostMediaInvocationPorts): HostImageMediaGate {
  const billing = createHostMediaBilling(ports);
  installedBilling = billing;
  const localImageCache = createImageCacheStore(getUserDataDir);
  const videoHosts = reservedVideoHosts(getUserDataDir);
  configureMediaModelServerAccess({
    serverApiFetch: (path, options) => ports.serverApi(path, options),
    ServerApiError,
    modelAccessApiBaseUrl: () => ports.modelAccessApiBaseUrl(),
  });
  const downloadSources = createMediaDownloadSourcesStore({ getUserDataDir });
  configureMediaInvocationRuntime({
    auth: {
      getAuthState() {
        const session = getActiveAppSession();
        const account = ports.account();
        return {
          mode: isAppSessionBoundaryPending() ? 'signed-out' : session.mode,
          user: account.authenticated && account.userId ? { id: account.userId } : null,
          dataOwnerId: session.dataOwnerId,
          ownerGeneration: session.generation,
        };
      },
      getActiveAuthRealm: () => ports.account().realm ?? '',
    },
    resolveGatewayConnection: providerId => {
      const gateway = providerId === 'xd' ? ports.gateway() : null;
      return resolveGatewayConnectionWith({
        canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway,
        baseUrl: () => gateway?.endpoint ?? '',
        apiKey: () => gateway?.credential ?? '',
        reportRejectedKey: apiKey => gateway?.reportRejected(apiKey),
      }, providerId);
    },
    ServerApiError,
    outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    mediaModels: {
      fetchMediaInvocationGuide,
      getMediaGuide,
      listAvailableMediaModels,
      listExecutableMediaModels,
      MediaGuideCompatibilityError,
      MediaModelCatalogError,
    },
    blobStore: hostBlobStore,
    imageCache: localImageCache,
    videoCache: { resolveSafe: createReservedMediaResolver('xdt-video', videoHosts, RESERVED_VIDEO_MIME_BY_EXT) },
    localPathAccess: {
      authorize: (input, db) => authorizeLocalMediaPath(input, db),
      resolveImageCache: url => localImageCache.resolveSafe(url),
      parseSessionImageUrl: url => localImageCache.parseSessionImageUrl(url),
      isReservedImageUrl: url => localImageCache.isReservedImageUrl(url),
      verifyContainedFile: (absPath, kind, url) => {
        const rootDir =
          kind === 'blob'
            ? hostBlobStore.getBlobsRoot()
            : kind === 'image-cache'
              ? localImageCache.resolveRootForUrl(url)
              : videoHosts['lizi-art-media-videos']();
        return verifyContainedRegularFile(absPath, rootDir, getUserDataDir());
      },
    },
    ingestMedia: (...args) => hostMediaIngest.ingestMedia(...args),
    renderSvgPreview: createHostSvgPreviewRenderer(),
    downloadMediaResult: input => downloadMediaResultWith(hostOutbound.guardedOutboundFetch,
      { ...input, isTrustedHost: downloadSources.isTrusted }),
    videoTaskContent: createVideoTaskContent((url, init) => hostOutbound.outboundFetch(url, init)),
    prepareGatewayMediaBilling: input => billing(input),
    byokMediaValue: createHostByokMediaValue(ports),
  });
  return createHostImageMediaGate({
    invoke: (request: CindyMediaToolRequest, context) => callCindyMedia(request, context),
    captureWriter: () => captureHostMediaWriter(() => ports.holdGeneration()),
  });
}
