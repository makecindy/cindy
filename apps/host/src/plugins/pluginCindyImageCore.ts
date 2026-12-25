import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { CindyMediaToolRequest } from 'cindy-tools';

import { recordGhostCallMedia } from '../../../desktop/src/main/cindy-brain/ghostMediaLedger.js';
import { probeImageSize } from '../../../desktop/src/main/cindy-brain/imageProbe.js';
import type { CindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalog.js';
import {
  humanizeImageChannelError,
  readCindyMediaCatalogConfig,
  type CindyMediaCatalogPorts,
  type LegacyCindyMediaAction,
} from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import { invokeLegacyMedia } from '../../../desktop/src/main/cindy-media/legacyMediaInvocation.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import type { MediaDownloadContext } from '../../../desktop/src/main/cindy-media/mediaDownloadCore.js';
import type { MediaRefCompensationScope } from '../../../desktop/src/main/cindy-media/refCompensationJournal.js';
import type { GhostPipeModelResult, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { waitForMediaCatalog } from './pluginMediaCatalogWait.js';

export const HOST_CINDY_IMAGE_KINDS: ReadonlySet<string> = new Set(['gen_image', 'edit_image']);

const IMAGE_TIMEOUT_MS = 600_000;
const ACCOUNT_CHANGED = '媒体任务期间账号已切换,本次结果已丢弃';
const PAGE_UNAVAILABLE = '插件页面已不可用,本次结果已丢弃';
const MODEL_UNAVAILABLE = '图像模型不可用(可能已停用或来源凭证未就绪),本次生成已取消';
const GATEWAY_ONLY: GhostPipeModelResult = {
  ok: false,
  errorCode: 'UNSUPPORTED_CAPABILITY',
  message: 'Host 目前只支持 Cindy AI 网关的图像模型；用户自带或共享的图像来源在 Host 上暂不可用，本次没有生成，也没有扣费。',
};

export interface HostPluginImageOwner {
  key: string;
  db: ledger.LedgerDb;
}

export interface HostPluginImageCall {
  isLive(): boolean;
  signal?: AbortSignal;
  prepareSignal?: AbortSignal;
}

export interface HostPluginCindyImagePorts {
  prepare(): Promise<unknown>;
  config(action: LegacyCindyMediaAction): CindyMediaCatalogConfig;
  gatewayModelIds(): readonly string[];
  modelAccess: { ready(): boolean; transient(): boolean };
  inflightLimit(ghostId: string): number | null;
  invoke(request: CindyMediaToolRequest, context: MediaDownloadContext, sessionId?: string): Promise<Record<string, unknown>>;
  captureWriter(): () => void;
  blobs: {
    blobUrl(hash: string, ext: string): string;
    parseBlobUrl(url: string): { hash: string; ext: string } | null;
    resolveSafe(url: string): { absPath: string };
    resolveHashRef(hash: string, ext: string): { absPath: string };
  };
  journal: {
    captureMediaRefCompensationScope(ownerKey: string): MediaRefCompensationScope;
    withMediaRefCompensation<T>(params: {
      scope: MediaRefCompensationScope;
      refIds: readonly string[];
      perform: () => Promise<T>;
      compensate: (refId: string) => Promise<unknown>;
    }): Promise<T>;
  };
}

export type HostPluginImageCatalogSources = Omit<CindyMediaCatalogPorts,
  'imageReadiness' | 'videoAliases' | 'isVideoProviderReady'>;

export function hostGatewayOnlyCatalogPorts(sources: HostPluginImageCatalogSources): CindyMediaCatalogPorts {
  return {
    ...sources,
    imageReadiness: () => null,
    videoAliases: () => null,
    isVideoProviderReady: () => false,
  };
}

export function hostPluginImageCatalog(
  sources: HostPluginImageCatalogSources,
): Pick<HostPluginCindyImagePorts, 'config' | 'gatewayModelIds'> {
  const gatewayOnly = hostGatewayOnlyCatalogPorts(sources);
  return {
    config: action => readCindyMediaCatalogConfig(gatewayOnly, 'image', action),
    gatewayModelIds: () => [
      ...(sources.providers().find(provider => provider.id === 'xd')?.imageModels ?? []).map(model => model.id),
      ...sources.xdGatewayModels().filter(model => model.mode === 'image_generation').map(model => model.id),
    ],
  };
}

type ImageSlotDeps = Required<Pick<CindySlotDeps,
  | 'invokeMedia'
  | 'imageCapabilities'
  | 'resolveOwnedMedia'
  | 'getImageConfig'
  | 'saveGhostMedia'
  | 'getInflightLimit'
  | 'isModelAccessReady'
  | 'isModelAccessTransientlyUnavailable'
>>;

export function pluginTaskSourceSessionId(
  ghostId: string,
  callId: string,
  sources: {
    pendingSession(ghostId: string, callId: string): string | null;
    callInfo(callId: string): { ghostId: string; sessionId: string | null; remoteHostId?: string | null } | null;
  },
): string | undefined {
  const sessionId = sources.pendingSession(ghostId, callId);
  const call = sources.callInfo(callId);
  return sessionId && call?.ghostId === ghostId && !call.remoteHostId && call.sessionId === sessionId
    ? sessionId
    : undefined;
}

function matchesModel(ids: readonly string[], requested: string): boolean {
  return ids.some(id => id === requested)
    || (!requested.includes('/') && ids.some(id => id.slice(id.lastIndexOf('/') + 1) === requested));
}

export function createHostPluginCindyImages(
  ports: HostPluginCindyImagePorts,
  scope: { owner(): HostPluginImageOwner | null; call(): HostPluginImageCall | undefined },
) {
  const requestGuard = (owner: HostPluginImageOwner) => {
    const isLive = scope.call()?.isLive ?? (() => false);
    return () => {
      if (scope.owner()?.key !== owner.key) throw new Error(ACCOUNT_CHANGED);
      if (!isLive()) throw new Error(PAGE_UNAVAILABLE);
    };
  };
  const requireOwner = (ownerScopeKey: string) => {
    const owner = scope.owner();
    if (!owner || owner.key !== ownerScopeKey) throw new Error(ACCOUNT_CHANGED);
    return owner;
  };

  async function gate(ghost: InstalledGhost | null, payload: unknown): Promise<GhostPipeModelResult | null> {
    const p = payload as { kind?: unknown; prompt?: unknown; model?: unknown; providerId?: unknown } | null;
    const action: LegacyCindyMediaAction = p?.kind === 'edit_image' ? 'edit' : 'generate';
    const declared: readonly string[] = ghost?.enabled ? ghost.manifest.cindy?.image ?? [] : [];
    if (!declared.includes(action) || typeof p?.prompt !== 'string' || p.prompt.trim().length === 0) return null;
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

  const deps: ImageSlotDeps = {
    getImageConfig: action => ports.config(action ?? 'generate'),
    imageCapabilities: (_model, providerId) => (providerId === 'xd' ? {} : null),
    getInflightLimit: ghostId => ports.inflightLimit(ghostId),
    isModelAccessReady: () => ports.modelAccess.ready(),
    isModelAccessTransientlyUnavailable: () => ports.modelAccess.transient(),
    async resolveOwnedMedia(ghostId, hash, ownerScopeKey) {
      const owner = requireOwner(ownerScopeKey);
      const canRead = await ledger.ghostCanRead(hash, ghostId, owner.db);
      requireOwner(ownerScopeKey);
      if (!canRead) return null;
      const info = await ledger.getBlobInfo(hash, owner.db);
      requireOwner(ownerScopeKey);
      if (!info) return null;
      let absPath: string;
      try {
        absPath = ports.blobs.resolveHashRef(hash, info.ext).absPath;
      } catch {
        return null;
      }
      requireOwner(ownerScopeKey);
      return { absPath, url: ports.blobs.blobUrl(hash, info.ext) };
    },
    async invokeMedia({ imagePaths: _paths, imageRefs, sessionId, assertCurrent, ...request }) {
      if (request.kind !== 'gen_image' && request.kind !== 'edit_image') {
        throw new Error('UNSUPPORTED_CAPABILITY: this Host service is not connected');
      }
      const owner = scope.owner();
      if (!owner) throw new Error(ACCOUNT_CHANGED);
      const call = scope.call();
      const stillValid = requestGuard(owner);
      const assertWriter = ports.captureWriter();
      const writable = () => {
        assertCurrent();
        if (scope.owner()?.key !== owner.key) throw new Error(ACCOUNT_CHANGED);
        assertWriter();
      };
      const check = () => {
        writable();
        stillValid();
        call?.signal?.throwIfAborted();
      };
      check();
      const action: LegacyCindyMediaAction = request.kind === 'edit_image' ? 'edit' : 'generate';
      const enabled = ports.config(action).models.some(candidate =>
        candidate.id === request.model && (!request.providerId || candidate.providerId === request.providerId));
      if (!enabled) throw new Error(MODEL_UNAVAILABLE);
      const input = { ...request, ...(imageRefs.length ? { images: imageRefs } : {}) };
      const result = await invokeLegacyMedia(input, {
        callCore: (operation, context) => ports.invoke(operation, {
          ...context,
          assertProfileWritable: writable,
          ...(call?.signal ? { signal: call.signal } : {}),
        }, sessionId),
        assertCurrent: check,
        timeoutMs: IMAGE_TIMEOUT_MS,
      }).catch(humanizeImageChannelError);
      check();
      const parsed = ports.blobs.parseBlobUrl(result.url);
      if (!parsed) throw new Error('Core 媒体结果地址不合法');
      const info = await ledger.getBlobInfo(parsed.hash, owner.db);
      check();
      if (!info || info.ext !== parsed.ext) throw new Error('Core 媒体结果缺少入仓记录');
      const dims = probeImageSize(await fs.readFile(ports.blobs.resolveSafe(result.url).absPath));
      check();
      return { url: result.url, hash: parsed.hash, ...info, ...(dims ?? {}) };
    },
    async saveGhostMedia({ ghostId, media, ownerScopeKey, label, callId }) {
      const owner = requireOwner(ownerScopeKey);
      const stillValid = requestGuard(owner);
      const assertWriter = ports.captureWriter();
      const check = () => {
        requireOwner(ownerScopeKey);
        stillValid();
        assertWriter();
      };
      check();
      const captured = ports.journal.captureMediaRefCompensationScope(owner.key);
      const refId = randomUUID();
      await ports.journal.withMediaRefCompensation({
        scope: {
          journalDir: captured.journalDir,
          ownerStorageKey: captured.ownerStorageKey,
          assertStillValid: () => {
            captured.assertStillValid();
            check();
          },
        },
        refIds: [refId],
        perform: async () => {
          check();
          await ledger.addRef({
            id: refId, hash: media.hash, refKind: 'ghost-gallery', refId: ghostId,
            originKind: 'ghost', originId: ghostId, ...(label ? { label } : {}),
          }, owner.db);
          check();
        },
        compensate: id => ledger.removeRefById(id, owner.db),
      });
      check();
      recordGhostCallMedia(ghostId, callId, media.url);
      return { url: media.url, hash: media.hash, ext: media.ext };
    },
  };

  return { gate, deps };
}
