import type { CindyMediaToolRequest } from 'cindy-tools';

import type { CindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalog.js';
import {
  humanizeImageChannelError,
  readCindyMediaCatalogConfig,
  type CindyMediaCatalogPorts,
  type LegacyCindyMediaAction,
} from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import { readImageFileAsDataUri, readRefImagesWithinBudget } from '../../../desktop/src/main/cindy-brain/refImageBudget.js';
import { invokeLegacyMedia, legacyVideoReceipt, type LegacyVideoDefaults } from '../../../desktop/src/main/cindy-media/legacyMediaInvocation.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import type { MediaDownloadContext } from '../../../desktop/src/main/cindy-media/mediaDownloadCore.js';
import type { VideoProviderRegistry } from '../../../desktop/src/main/cindy-proxy-media/video/registry.js';
import type { VideoSettlementObserver } from '../../../desktop/src/main/usage/gatewayVideoSettlementObservation.js';
import type { GhostPipeModelResult, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { HostPluginImageCall, HostPluginImageCatalogSources, HostPluginImageOwner } from './pluginCindyImageCore.js';
import { waitForMediaCatalog } from './pluginMediaCatalogWait.js';
import type { HostPluginMediaRequestPorts } from './pluginCindyMediaRequestCore.js';

export const HOST_CINDY_VIDEO_KINDS: ReadonlySet<string> = new Set(['gen_video', 'edit_video', 'query_job']);

const DEFAULT_TIMEOUT_SECONDS = 600;
const ACCOUNT_CHANGED = '媒体任务期间账号已切换,本次结果已丢弃';
const PAGE_UNAVAILABLE = '插件页面已不可用,本次结果已丢弃';
const MODEL_UNAVAILABLE = '视频模型不可用(可能已停用或来源凭证未就绪),本次生成已取消';
const GATEWAY_ONLY: GhostPipeModelResult = {
  ok: false,
  errorCode: 'UNSUPPORTED_CAPABILITY',
  message: 'Host 目前只支持 Cindy AI 网关的视频模型；用户自带或共享的视频来源在 Host 上暂不可用，本次没有生成，也没有扣费。',
};

export type HostPluginVideoRegistry = Pick<VideoProviderRegistry, 'hasAny' | 'hasAlias' | 'resolveByAlias'>;

export interface HostPluginCindyVideoPorts {
  prepare(): Promise<unknown>;
  config(action: LegacyCindyMediaAction): CindyMediaCatalogConfig;
  gatewayModelIds(): readonly string[];
  registry(): HostPluginVideoRegistry | null;
  invoke(
    request: CindyMediaToolRequest,
    context: MediaDownloadContext,
    sessionId?: string,
    observeResponse?: (response: unknown) => void,
    settlementObserver?: VideoSettlementObserver,
  ): Promise<Record<string, unknown>>;
  settlementObserver(): VideoSettlementObserver | undefined;
  captureWriter(): () => void;
  blobs: { parseBlobUrl(url: string): { hash: string; ext: string } | null };
  wait?(ms: number): Promise<unknown>;
}

export interface HostPluginCindyVideoService extends HostPluginCindyVideoPorts {
  settlement: { start(): void; stop(): void };
  mediaRequests?: HostPluginMediaRequestPorts;
}

export function hostPluginVideoCatalog(
  sources: HostPluginImageCatalogSources,
  registry: () => HostPluginVideoRegistry | null,
): Pick<HostPluginCindyVideoPorts, 'config' | 'gatewayModelIds'> {
  const gatewayOnly: CindyMediaCatalogPorts = {
    ...sources,
    imageReadiness: () => null,
    videoAliases: () => registry(),
    isVideoProviderReady: providerId => providerId === 'xd' && sources.isXdGatewayProviderReady(providerId),
  };
  return {
    config: action => readCindyMediaCatalogConfig(gatewayOnly, 'video', action),
    gatewayModelIds: () => [
      ...(sources.providers().find(provider => provider.id === 'xd')?.videoModels ?? []).map(model => model.id),
      ...sources.xdGatewayModels().filter(model => model.mode === 'video_generation').map(model => model.id),
    ],
  };
}

type VideoSlotDeps = Required<Pick<CindySlotDeps, 'getVideoConfig' | 'videoCapabilities' | 'videoExpectedSeconds'>>;
type InvokeMedia = CindySlotDeps['invokeMedia'];

function matchesModel(ids: readonly string[], requested: string): boolean {
  return ids.some(id => id === requested)
    || (!requested.includes('/') && ids.some(id => id.slice(id.lastIndexOf('/') + 1) === requested));
}

export function createHostPluginCindyVideos(
  ports: HostPluginCindyVideoPorts,
  scope: { owner(): HostPluginImageOwner | null; call(): HostPluginImageCall | undefined },
) {
  const gatewayAlias = (model: string) => {
    try {
      const registry = ports.registry();
      return registry?.hasAlias(model, 'xd') ? registry.resolveByAlias(model) : null;
    } catch {
      return null;
    }
  };

  async function gate(ghost: InstalledGhost | null, payload: unknown): Promise<GhostPipeModelResult | null> {
    const p = payload as { kind?: unknown; prompt?: unknown; model?: unknown; providerId?: unknown } | null;
    if (p?.kind !== 'gen_video' && p?.kind !== 'edit_video') return null;
    const action: LegacyCindyMediaAction = p.kind === 'edit_video' ? 'edit' : 'generate';
    const declared: readonly string[] = ghost?.enabled ? ghost.manifest.cindy?.video ?? [] : [];
    if (!declared.includes(action) || typeof p.prompt !== 'string' || p.prompt.trim().length === 0) return null;
    const call = scope.call();
    if (!await waitForMediaCatalog(() => ports.prepare(), call?.prepareSignal) || call?.prepareSignal?.aborted) {
      return { ok: false, errorCode: 'UNAVAILABLE', message: PAGE_UNAVAILABLE };
    }
    if (p.providerId !== undefined && p.providerId !== 'xd') return GATEWAY_ONLY;
    if (typeof p.model === 'string'
      && !matchesModel([...ports.config(action).models.map(model => model.id), ...ports.gatewayModelIds()], p.model)) {
      return GATEWAY_ONLY;
    }
    return null;
  }

  const deps: VideoSlotDeps = {
    getVideoConfig: action => ports.config(action ?? 'generate'),
    videoCapabilities(model, providerId) {
      if (providerId !== undefined && providerId !== 'xd') return null;
      const caps = gatewayAlias(model)?.provider.capabilities;
      return caps ? {
        durations: caps.supportedDurations,
        resolutions: caps.supportedResolutions,
        ratios: caps.supportedRatios,
        fps: caps.supportedFps,
        maxImagesByRefMode: caps.maxImagesByRefMode,
        supportsAudio: caps.supportsAudio,
      } : null;
    },
    videoExpectedSeconds: model => gatewayAlias(model)?.expectedSeconds ?? null,
  };

  const invokeMedia: InvokeMedia = async ({ imagePaths, imageRefs: _refs, sessionId, assertCurrent, ...request }) => {
    if (request.kind !== 'gen_video' && request.kind !== 'edit_video') {
      throw new Error('UNSUPPORTED_CAPABILITY: this Host service is not connected');
    }
    const owner = scope.owner();
    if (!owner) throw new Error(ACCOUNT_CHANGED);
    const call = scope.call();
    const isLive = call?.isLive ?? (() => false);
    const assertWriter = ports.captureWriter();
    const writable = () => {
      assertCurrent();
      if (scope.owner()?.key !== owner.key) throw new Error(ACCOUNT_CHANGED);
      assertWriter();
    };
    const check = () => {
      writable();
      if (!isLive()) throw new Error(PAGE_UNAVAILABLE);
      call?.signal?.throwIfAborted();
    };
    check();
    const action: LegacyCindyMediaAction = request.kind === 'edit_video' ? 'edit' : 'generate';
    const enabled = ports.config(action).models.some(candidate =>
      candidate.id === request.model && (!request.providerId || candidate.providerId === request.providerId));
    if (!enabled) throw new Error(MODEL_UNAVAILABLE);
    const images = await readRefImagesWithinBudget(imagePaths, readImageFileAsDataUri, request.refMode ?? 'first_and_last_frame');
    check();
    const source = gatewayAlias(request.model);
    const defaults: LegacyVideoDefaults | undefined = source
      ? { ...source.provider.capabilities.defaults, audioDefault: source.provider.capabilities.audioDefault }
      : undefined;
    const input = { ...request, ...(images.length ? { images } : {}), ...(defaults ? { videoDefaults: defaults } : {}) };
    let response: unknown;
    const result = await invokeLegacyMedia(input, {
      callCore: (operation, context) => {
        let accepted = false;
        const assertActive = operation.action === 'request'
          ? () => (accepted ? writable() : context.assertActive())
          : context.assertActive;
        return ports.invoke(operation, {
          ...context,
          assertActive,
          assertProfileWritable: writable,
          ...(operation.action === 'request' ? { assertLedgerWritable: writable } : {}),
          ...(call?.signal ? { signal: call.signal } : {}),
        }, sessionId, value => {
          response = value;
          if (operation.action === 'request') accepted = true;
        }, ports.settlementObserver());
      },
      assertCurrent: check,
      timeoutMs: (source ? source.expectedSeconds * 3 : DEFAULT_TIMEOUT_SECONDS) * 1000,
      ...(ports.wait ? { wait: ports.wait } : {}),
    }).catch(humanizeImageChannelError);
    check();
    const parsed = ports.blobs.parseBlobUrl(result.url);
    if (!parsed) throw new Error('Core 媒体结果地址不合法');
    const info = await ledger.getBlobInfo(parsed.hash, owner.db);
    check();
    if (!info || info.ext !== parsed.ext) throw new Error('Core 媒体结果缺少入仓记录');
    return { url: result.url, hash: parsed.hash, ...info,
      ...(defaults ? { videoParams: legacyVideoReceipt(input, defaults, response) } : {}) };
  };

  return { gate, deps, invokeMedia };
}
