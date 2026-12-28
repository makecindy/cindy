import { attachmentFields, attachmentReplies, bindAttachmentIngress } from './attachment-ingress.js';
import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import * as legacyDeadDirs from '../../../desktop/src/main/cindy-media/legacyDeadDirs.js';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import type { StorageCleanupResult, StorageScanResult } from '../../../desktop/src/main/cindy-media/storageIpc.js';
import { collectPluginAttachmentPayloadTexts } from '../../../desktop/src/main/cindy-media/pluginMessageDeliveryCore.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { remoteMediaTraffic } from '../../../desktop/src/main/device-link/remoteMediaDrainCore.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { loadAllQueueSnapshotPayloads } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { includeStoredMediaReferences } from '../agent/wave4/mediaStoredReferencesCore.js';
import { captureMediaCleanupParticipants, scanProfileWriters } from '../agent/wave4/mediaCleanupParticipantsCore.js';
import { createCleanupProtection, type QueueProtection } from '../agent/wave4/mediaCleanupProtectionCore.js';
import type { createInputQueue } from '../agent/input-queue.mjs';
import { createMediaRemoteCleanup } from '../agent/wave4/mediaRemoteCleanup.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import { getHostProtectedDraftMediaUrlsSync } from '../agent/composer-drafts.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { captureSenderOutbox, createMediaDraftProtector, type MediaDraftPorts } from '../agent/wave4/mediaDraftProtector.js';
import type { AppearanceSettings } from '../../../desktop/src/shared/appearanceSettings.js';
import { COMPANION_WALLPAPERS_CHANGED_CHANNEL, type CompanionWallpaperSettings } from '../../../desktop/src/shared/companionWallpapers.js';
import type { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import { hostBlobStore, hostChatAttachments } from '../media-store.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly mediaAdmission?: () => AdmissionLease | null;
    readonly mediaRuntime?: () => {
      capture: ReturnType<typeof createWave4RuntimeOwners>['capture'];
      register: ReturnType<typeof createWave4RuntimeOwners>['registerMedia'];
      windows?(): Partial<Pick<ReturnType<typeof createHostConfirmations>,
        'captureDocument' | 'captureDocuments' | 'captureWindowSet'>> | null;
      queue?(): ReturnType<typeof createInputQueue> | null;
    };
  }
}

const clearChatAttachments = 'cindy-media:chat-attachments-clear';
const report = 'cindy-media:report-draft-urls';
const scan = 'cindy-media:storage-scan';
const cleanup = 'cindy-media:storage-cleanup';
const removal = { deleted: 'required', freedBytes: 'required', skipped: 'required' } as const;
const companionWallpapers = [
  'companion-wallpapers:delete-entry', 'companion-wallpapers:import-wallpaper',
  'companion-wallpapers:remove-wallpaper', 'companion-wallpapers:reset', 'companion-wallpapers:set-patch',
] as const;
const companionSet = new Set<string>(companionWallpapers);
const appearanceWallpapers = [
  'appearance-settings:import-wallpaper', 'appearance-settings:remove-wallpaper',
  'appearance-settings:reset-fields', 'appearance-settings:select-theme',
] as const;
const appearanceSet = new Set<string>(appearanceWallpapers);
const wallpapers = [...appearanceWallpapers, ...companionWallpapers] as const;
const appearanceFields = {
  result: {
    density: 'required', motion: 'required', uiFamily: 'required', codeFamily: 'required', terminalFamily: 'required',
    uiSize: 'required', codeSize: 'required', terminalSize: 'required', windowZoom: 'required', appIcon: 'required',
    wallpaperId: 'required', wallpaperOverlay: 'required', wallpaperMotion: 'required', wallpaperBlur: 'optional',
    wallpaperVisibility: 'optional', desktopVisibility: 'optional', customizedKeys: 'optional',
    customWallpaperUrl: 'optional', customWallpaperFallbackUrl: 'optional', singleWallpaperUrlDuringPlaylist: 'optional',
    terminalFontResource: 'optional', uiFontResource: 'optional', codeFontResource: 'optional', bodyFontResource: 'optional',
    uiFontTraits: 'optional', codeFontTraits: 'optional', bodyFont: 'optional', reading: 'optional',
    contentStyle: 'optional', themeColors: 'optional',
  } satisfies ResultFields<AppearanceSettings>,
};
const companionFields = {
  'result[*]': {
    wallpaperId: 'optional', wallpaperMotion: 'optional', wallpaperOverlay: 'optional', wallpaperVisibility: 'optional',
    desktopVisibility: 'optional', wallpaperBlur: 'optional', customWallpaperUrl: 'optional',
  } satisfies ResultFields<CompanionWallpaperSettings>,
};
const log = createLogger('host-media-scan');

function denied(): never {
  throwIpcError('PRECONDITION_FAILED', 'Media authority unavailable');
}

function bindMedia(ctx: HostAssemblyContext): Record<string, HostIpcBinding> {
  const authority = ctx.localDbAdmission;
  const admission = () => ctx.mediaAdmission?.() ?? null;
  let protector: ReturnType<typeof createMediaDraftProtector> | undefined;
  const publication = createMediaPublicationLock(() => ctx.profileDir);

  const runtime = () => ctx.mediaRuntime?.() ?? denied();

  function capture(request: HostIpcHandlerContext) {
    return runtime().capture(request) ?? denied();
  }

  const attachments = bindAttachmentIngress({ profile: ctx.profileDir, authority, admission, capture: req => capture(req).scope });
  const leases = new WeakMap<AdmissionLease, AdmissionLease & { assertDeliveryCurrent(): void }>();
  function cleanupLease() {
    const lease = admission();
    if (!lease) return null;
    const view = leases.get(lease) ?? Object.freeze({
      profile: lease.profile, release: denied,
      assertCurrent: () => lease.assertCurrent(), assertDeliveryCurrent: () => lease.assertCurrent(),
    });
    leases.set(lease, view);
    return view;
  }

  async function storageCleanup(args: readonly unknown[], request: HostIpcHandlerContext): Promise<StorageCleanupResult> {
    if (request.caller !== 'local' || getDeviceLinkInvokeContext()) denied();
    const grant = capture(request);
    grant.scope.assertBeforeCommit();
    const windows = runtime().windows?.();
    const captureDocument = windows?.captureDocument, captureDocuments = windows?.captureDocuments;
    const captureWindowSet = windows?.captureWindowSet;
    const queue = runtime().queue?.();
    if (!captureDocument || !captureDocuments || !captureWindowSet || !queue) denied();
    const owner = { ...request.owner };
    const ownerId = owner.dataOwnerId;
    const snapshot = getCurrentDbClientSnapshot();
    if (!ownerId || !snapshot || snapshot.userId !== ownerId) denied();
    const profile = realpathSync.native(ctx.profileDir);
    const current = () => {
      grant.scope.assertCurrent();
      assertHostTaskOwner(authority, owner);
      if (snapshot !== getCurrentDbClientSnapshot() || runtime().queue?.() !== queue) denied();
    };
    const participants = await captureMediaCleanupParticipants({
      profile, ledger: ownerDatabasePath(profile, ownerId), owner, admission, windows: { captureDocuments, captureWindowSet },
      scanWriters: () => scanProfileWriters(profile),
    });
    current();
    const run = createMediaRemoteCleanup({
      participants, authority, admission: cleanupLease,
      captureDocument: (context, readOwner, lease) => {
        if (context !== request || !lease) return null;
        try {
          const currentOwner = readOwner();
          if (!currentOwner || currentOwner.dataOwnerId !== request.owner.dataOwnerId ||
              currentOwner.ownerGeneration !== request.owner.ownerGeneration) return null;
          grant.scope.assertCurrent();
          lease.assertCurrent();
          return grant.scope;
        } catch {
          return null;
        }
      },
      captureProtection(root, stamp) {
        const saved = attachments.captureOutbox(request, root, stamp);
        const hashes = new Set(hostChatAttachments.collectCindyMediaHashes([...saved.urls, ...saved.stagedPaths, ...saved.groupLinks]));
        return { complete: saved.complete, hashes, assertCurrent: saved.assertCurrent };
      },
      base: {
        log, captureRemoteMediaOwner: () => current, beginRemoteMediaCacheCleanup: () => remoteMediaTraffic.pause(),
        clearRemoteMediaMemory: () => () => {},
        protection: createCleanupProtection({
          current, queued: loadAllQueueSnapshotPayloads, drafts: () => getHostProtectedDraftMediaUrlsSync(ownerId),
          deliveries: collectPluginAttachmentPayloadTexts, queue: (): QueueProtection => queue.mediaProtection(),
          hashes: texts => hostChatAttachments.collectCindyMediaHashes([...texts]),
        }),
      },
    });
    return run(args[0] as Parameters<typeof run>[0], request);
  }

  const captureMedia: MediaDraftPorts['captureMedia'] = (doc, request) => {
    const snapshot = getCurrentDbClientSnapshot();
    const ownerId = doc.owner.dataOwnerId;
    if (!snapshot || !ownerId || snapshot.userId !== ownerId) denied();
    const current = () => {
      request.signal.throwIfAborted();
      doc.assertCurrent();
      assertHostTaskOwner(authority, doc.owner);
      if (snapshot !== getCurrentDbClientSnapshot()) denied();
    };
    return {
      database: snapshot.client.drizzle,
      maintenance: () => ({
        log, legacyDeadDirs, blobStore: hostBlobStore,
        legacyRoot: () => legacyDeadDirs.legacyMediaRoot(ctx.profileDir),
        captureRemoteMediaOwner: () => current,
        beginRemoteMediaCacheCleanup: denied,
        async protection(urls) {
          current();
          let loaded = false;
          request.registerReplyCheck!(() => loaded);
          const queued = await loadAllQueueSnapshotPayloads();
          current();
          const drafts = getHostProtectedDraftMediaUrlsSync(ownerId);
          const live = new Set(hostChatAttachments.collectCindyMediaHashes([...urls, ...queued, ...drafts]));
          includeStoredMediaReferences(snapshot.client, live);
          current();
          loaded = true;
          return { live, complete: false, assertCurrent: current };
        },
      }),
      wallpaper: { cached: denied, temp: denied, cdn: denied, request: denied, publish: denied, download: denied, log },
      companion: { clear: denied, drop: denied, patch: denied, recycle: denied },
      clearGlobalWallpaper: denied, clearCustomSelectionUnlessPlaylistActive: denied, appearance: denied,
      canDiscard: denied, ownsSession: denied, openGrantedImage: denied, progress: denied,
      source: { isPathAllowed: denied, realpath: denied, stat: denied, openSource: denied },
    };
  };

  function bind(channel: typeof clearChatAttachments | typeof report | typeof scan): HostIpcBinding {
    return async (args, request) => {
      const { scope } = capture(request);
      const db = getCurrentDbClientSnapshot();
      const lease = ctx.admission;
      const check = captureHostTaskWriteAdmission(authority, request);
      const verify = () => {
        scope.assertBeforeCommit();
        check();
        request.assertCallerAuthorized!();
        if (!db || db.userId !== request.owner.dataOwnerId || getCurrentDbClientSnapshot() !== db ||
            admission() !== lease || realpathSync.native(getUserDataDir()) !== lease.profile) denied();
      };
      verify();
      if (!protector) {
        const shared = createMediaDraftProtector({
          profile: ctx.profileDir, authority, admission, captureDocument: req => capture(req).scope.document, captureMedia,
          captureOutbox: () => captureSenderOutbox([]),
        });
        runtime().register(ctx.profileDir, shared);
        protector = shared;
      }
      const shared = protector;
      shared.enrollDocument(scope.document);
      const run = async () => {
        verify();
        if (channel === report) attachments.report(scope, request, args[0]);
        const result = await shared.bindings[channel]!(args, request);
        if (channel === scan && !(result as StorageScanResult).success) denied();
        return result;
      };
      return channel === report ? publication.withRootLock(run) : run();
    };
  }

  const bindings: Record<string, HostIpcBinding> = {
    ...attachments.bindings,
    [clearChatAttachments]: bind(clearChatAttachments),
    [report]: bind(report),
    [scan]: bind(scan),
    [cleanup]: (args, request) => storageCleanup(args, request),
  };
  for (const name of wallpapers) {
    bindings[name] = async (args, request) => {
      const grant = capture(request);
      const perform = grant.operation('wallpaper', name) ?? denied();
      const result = await perform(args);
      grant.scope.assertCurrent();
      if (appearanceSet.has(name)) {
        ctx.publish({ type: 'settings_changed', domain: 'appearance', value: result });
      } else if (companionSet.has(name)) {
        ctx.publish({
          type: 'plugin_push',
          channel: COMPANION_WALLPAPERS_CHANGED_CHANNEL,
          payload: result,
          ownerStamp: { ...request.owner },
        });
        if (name === 'companion-wallpapers:delete-entry') return undefined;
      }
      return result;
    };
  }
  return bindings;
}

export const wave4MediaFamily = {
  family: 'wave4-media',
  ports: { mediaAdmission: 'eager', mediaRuntime: 'eager' },
  nativeOwnerPushChannels: [COMPANION_WALLPAPERS_CHANGED_CHANNEL],
  bind: bindMedia,
  replyChannels: [clearChatAttachments, report, scan, cleanup, ...attachmentReplies, ...wallpapers],
  replyScope: (ctx, channel) => {
    const db = getCurrentDbClientSnapshot();
    const lease = ctx.mediaAdmission?.();
    const media = attachmentReplies.some(name => name === channel) || channel === clearChatAttachments || channel === report || channel === scan ||
      channel === cleanup;
    return () => (!media || (!!db && db === getCurrentDbClientSnapshot())) && !!lease && lease === ctx.mediaAdmission?.()
      && !ctx.localDbAdmission.isOwnerBoundaryPending();
  },
  resultFields: {
    ...attachmentFields,
    [clearChatAttachments]: { result: { cleared: 'required' } },
    'companion-wallpapers:import-wallpaper': companionFields,
    'companion-wallpapers:reset': companionFields,
    'companion-wallpapers:set-patch': companionFields,
    'companion-wallpapers:remove-wallpaper': companionFields,
    'appearance-settings:import-wallpaper': appearanceFields,
    'appearance-settings:remove-wallpaper': appearanceFields,
    'appearance-settings:reset-fields': appearanceFields,
    'appearance-settings:select-theme': appearanceFields,
    [cleanup]: {
      result: {
        protectionComplete: 'optional', zeroRef: 'required', cacheEvicted: 'required', deadDirs: 'required',
        tmpFilesRemoved: 'required', tmpFilesSkipped: 'required', freedBytes: 'required',
      } satisfies ResultFields<StorageCleanupResult>,
      'result.zeroRef': removal satisfies ResultFields<StorageCleanupResult['zeroRef']>,
      'result.cacheEvicted': removal satisfies ResultFields<StorageCleanupResult['cacheEvicted']>,
      'result.deadDirs': {
        removed: 'required', skipped: 'required', freedBytes: 'required',
      } satisfies ResultFields<StorageCleanupResult['deadDirs']>,
    },
    [scan]: {
      result: {
        success: 'required', error: 'optional', protectionComplete: 'optional', zeroRef: 'required', cache: 'required',
        tmpFileCount: 'required', deadDirs: 'required',
      } satisfies ResultFields<StorageScanResult>,
      'result.zeroRef': {
        count: 'required', bytes: 'required', hashes: 'required', protectedCount: 'required',
      } satisfies ResultFields<StorageScanResult['zeroRef']>,
      'result.cache': {
        totalBytes: 'required', count: 'required', limitBytes: 'required', excessBytes: 'required', evictable: 'required',
      } satisfies ResultFields<StorageScanResult['cache']>,
      'result.cache.evictable[]': {
        hash: 'required', ext: 'required', bytes: 'required',
      } satisfies ResultFields<StorageScanResult['cache']['evictable'][number]>,
      'result.deadDirs[]': {
        name: 'required', exists: 'required', bytes: 'required', fileCount: 'required', newestMtimeMs: 'required', eligible: 'required',
      } satisfies ResultFields<StorageScanResult['deadDirs'][number]>,
    },
  },
} satisfies HostFamilyAssembly;
