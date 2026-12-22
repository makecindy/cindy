import { AsyncLocalStorage } from 'node:async_hooks';

import { GhostCindySlot } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import type { IngestedMedia, IngestMediaParams } from '../../../desktop/src/main/cindy-media/ingestCore.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import type { MediaRefCompensationScope } from '../../../desktop/src/main/cindy-media/refCompensationJournal.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { GhostRuntimeState } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import {
  createHostPluginCindyImages,
  HOST_CINDY_IMAGE_KINDS,
  type HostPluginCindyImagePorts,
} from './pluginCindyImageCore.js';
import { createHostPluginCindyEmbed, HOST_CINDY_EMBED_KINDS, type HostPluginCindyEmbedPorts } from './pluginCindyEmbedCore.js';
import {
  HOST_CINDY_EVALUATE_KINDS,
  hostPluginEvaluationDeps,
  type HostPluginEvaluation,
} from './pluginCindyEvaluateCore.js';
import {
  createHostPluginMediaRequests,
  HOST_CINDY_MEDIA_REQUEST_KIND,
  type HostPluginMediaRequestPorts,
} from './pluginCindyMediaRequestCore.js';
import {
  createHostPluginCindyVideos,
  HOST_CINDY_VIDEO_KINDS,
  type HostPluginCindyVideoPorts,
} from './pluginCindyVideoCore.js';
import {
  createHostPluginOneshotText,
  type HostPluginOneshotGuard,
  type HostPluginOneshotRequestScope,
  type HostPluginOneshotTextPorts,
} from './pluginOneshotTextCore.js';
import { createHostPluginCindySearch, HOST_CINDY_SEARCH_KINDS, type HostPluginCindySearchPorts } from './pluginCindySearchCore.js';

export const HOST_CINDY_REQUEST_KINDS: ReadonlySet<string> = new Set(['deposit_media', 'release_media']);

const ACCOUNT_CHANGED = '媒体任务期间账号已切换,本次结果已丢弃';
const PAGE_UNAVAILABLE = '插件页面已不可用,本次结果已丢弃';

export interface HostPluginCindyOwner {
  key: string;
  db: ledger.LedgerDb;
}

export interface HostPluginCindyRequestPorts {
  getGhost(id: string): InstalledGhost | null;
  isSharedGuestCall?(id: string, callId?: string): boolean;
  owner(): HostPluginCindyOwner | null;
  ingest(params: IngestMediaParams, db: ledger.LedgerDb): Promise<IngestedMedia>;
  compensationScope(ownerKey: string): MediaRefCompensationScope;
  sniff(buffer: Uint8Array): string | null;
  oneshot?: HostPluginOneshotTextPorts;
  images?: HostPluginCindyImagePorts & { sessionIdFor(ghostId: string, callId: string): string | undefined };
  embed?: HostPluginCindyEmbedPorts;
  evaluation?: {
    service: HostPluginEvaluation;
    inflightLimit(ghostId: string): number | null;
    sessionIdFor(ghostId: string, callId: string): string | undefined;
  };
  videos?: HostPluginCindyVideoPorts & {
    holdCall(ghostId: string, callId: string, budgetMs: number): void;
    releaseCall(ghostId: string, callId: string): void;
  };
  mediaRequests?: HostPluginMediaRequestPorts;
  search?: HostPluginCindySearchPorts & { pendingCallSignal(ghostId: string, callId: string): AbortSignal | null };
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

export interface HostPluginCindyRequests {
  handles(payload: unknown): boolean;
  handle(id: string, payload: unknown, isLive: () => boolean, signal?: AbortSignal): Promise<unknown>;
  hasPendingSharedGuestWorkFor(id: string): boolean;
  onRuntimeState(id: string, state: GhostRuntimeState): void;
}

export function createHostPluginCindyRequests(ports: HostPluginCindyRequestPorts): HostPluginCindyRequests {
  const calls = new AsyncLocalStorage<{ isLive(): boolean; signal?: AbortSignal; ghostId: string; callId?: string }>();
  const notConnected = () => { throw new Error('UNSUPPORTED_CAPABILITY: this Host service is not connected'); };
  const requireOwner = () => {
    const owner = ports.owner();
    if (!owner) throw new Error(ACCOUNT_CHANGED);
    return owner;
  };
  const requestGuard = (owner: HostPluginCindyOwner) => {
    const isLive = calls.getStore()?.isLive ?? (() => false);
    return () => {
      if (ports.owner()?.key !== owner.key) throw new Error(ACCOUNT_CHANGED);
      if (!isLive()) throw new Error(PAGE_UNAVAILABLE);
    };
  };
  const captureOneshotGuard = (): HostPluginOneshotRequestScope => {
    const owner = ports.owner();
    const call = calls.getStore();
    const isLive = call?.isLive ?? (() => false);
    const refused: HostPluginOneshotGuard = () => {
      const current = ports.owner();
      if (owner && current && current.key !== owner.key) return 'account';
      return owner && current && isLive() ? null : 'page';
    };
    return { refused, ...(call?.signal ? { signal: call.signal } : {}) };
  };
  const images = ports.images
    ? createHostPluginCindyImages(ports.images, { owner: () => ports.owner(), call: () => calls.getStore() })
    : null;
  const videos = images && ports.videos
    ? createHostPluginCindyVideos(ports.videos, { owner: () => ports.owner(), call: () => calls.getStore() })
    : null;
  const search = ports.search
    ? createHostPluginCindySearch(ports.search, {
      owner: () => ports.owner()?.key ?? null,
      capture: () => {
        const call = calls.getStore();
        const signal = call?.callId ? ports.search?.pendingCallSignal(call.ghostId, call.callId) ?? null : null;
        return { ...captureOneshotGuard(), call: signal };
      },
    })
    : null;
  const mediaRequests = images && ports.mediaRequests
    ? createHostPluginMediaRequests(ports.mediaRequests, { call: () => calls.getStore() })
    : null;
  const kinds = new Set([
    ...HOST_CINDY_REQUEST_KINDS,
    ...(ports.oneshot ? ['oneshot_text'] : []),
    ...(images ? HOST_CINDY_IMAGE_KINDS : []),
    ...(ports.embed ? HOST_CINDY_EMBED_KINDS : []),
    ...(ports.evaluation ? HOST_CINDY_EVALUATE_KINDS : []),
    ...(videos ? HOST_CINDY_VIDEO_KINDS : []),
    ...(search ? HOST_CINDY_SEARCH_KINDS : []),
    ...(mediaRequests ? [HOST_CINDY_MEDIA_REQUEST_KIND] : []),
  ]);
  const slot = new GhostCindySlot({
    ...(search ? search.shared : {}),
    getGhost: id => ports.getGhost(id),
    ...(ports.isSharedGuestCall ? { isSharedGuestCall: (id: string, callId?: string) => ports.isSharedGuestCall!(id, callId) } : {}),
    getOwnerScopeKey: () => ports.owner()?.key ?? '',
    isOwnerBoundaryPending: () => ports.owner() === null,
    invokeMedia: async () => notConnected(),
    resolveOwnedMedia: async () => null,
    getImageConfig: () => ({ models: [], defaults: null }),
    getVideoConfig: () => ({ models: [], defaults: null }),
    saveGhostMedia: async () => notConnected(),
    sniffDepositMime: buffer => ports.sniff(buffer),
    depositMedia: async ({ ghostId, buffer, mimeType, label }) => {
      const owner = requireOwner();
      const assertStillValid = requestGuard(owner);
      assertStillValid();
      const scope = ports.compensationScope(owner.key);
      const saved = await ports.ingest({
        buffer,
        mimeType,
        isCache: false,
        refs: [{ refKind: 'ghost-deposit', refId: ghostId, originKind: 'user', ...(label ? { label } : {}) }],
        assertStillValid,
        refCompensationScope: {
          journalDir: scope.journalDir,
          ownerStorageKey: scope.ownerStorageKey,
          assertStillValid: () => {
            scope.assertStillValid();
            assertStillValid();
          },
        },
      }, owner.db);
      return { url: saved.url, hash: saved.hash, ext: saved.ext, bytes: saved.bytes, deduplicated: saved.deduplicated };
    },
    depositUsageBytes: ghostId => ledger.ghostDepositUsageBytes(ghostId, requireOwner().db),
    releaseDeposit: ({ ghostId, hash }) => {
      const owner = requireOwner();
      requestGuard(owner)();
      return ledger.removeGhostDepositRef({ hash, ghostId }, owner.db);
    },
    ...(ports.oneshot ? createHostPluginOneshotText(ports.oneshot, id => ports.getGhost(id), captureOneshotGuard) : {}),
    ...(images ? images.deps : {}),
    ...(ports.embed ? createHostPluginCindyEmbed(ports.embed) : {}),
    ...(ports.evaluation ? hostPluginEvaluationDeps(ports.evaluation.service, ports.evaluation.inflightLimit, () => calls.getStore()) : {}),
    ...(images && videos && ports.videos ? {
      ...videos.deps,
      invokeMedia: request => (request.kind.endsWith('_video') ? videos.invokeMedia(request) : images.deps.invokeMedia(request)),
      holdPipeCall: ports.videos.holdCall,
      releasePipeCall: ports.videos.releaseCall,
    } : {}),
    ...(search ? search.deps : {}),
    ...(mediaRequests ? mediaRequests.deps : {}),
    ...(ports.log ? { log: ports.log } : {}),
  });

  return {
    handles: payload => kinds.has(String((payload as { kind?: unknown } | null)?.kind)),
    handle: (id, payload, isLive, signal) => {
      const request = payload as { kind?: unknown; callId?: unknown } | null;
      const callId = typeof request?.callId === 'string' ? request.callId : undefined;
      return calls.run({ isLive, ...(signal ? { signal } : {}), ghostId: id, ...(callId !== undefined ? { callId } : {}) }, async () => {
        if (ports.evaluation && typeof request?.kind === 'string' && HOST_CINDY_EVALUATE_KINDS.has(request.kind)) {
          const sessionId = callId !== undefined ? ports.evaluation.sessionIdFor(id, callId) : undefined;
          return slot.handleModelRequest(id, payload, sessionId);
        }
        const kind = typeof request?.kind === 'string' ? request.kind : '';
        const media = HOST_CINDY_IMAGE_KINDS.has(kind) ? images
          : kind === 'gen_video' || kind === 'edit_video' ? videos : null;
        const direct = kind === HOST_CINDY_MEDIA_REQUEST_KIND && mediaRequests !== null;
        if ((!media && !direct) || !ports.images) return slot.handleModelRequest(id, payload);
        const refused = media ? await media.gate(ports.getGhost(id), payload) : null;
        if (refused) return refused;
        const sessionId = callId !== undefined ? ports.images.sessionIdFor(id, callId) : undefined;
        return slot.handleModelRequest(id, payload, sessionId);
      });
    },
    hasPendingSharedGuestWorkFor: id => slot.hasPendingSharedGuestWorkFor(id),
    onRuntimeState: (id, state) => slot.onRuntimeState(id, state),
  };
}
