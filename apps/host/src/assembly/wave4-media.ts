import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import * as legacyDeadDirs from '../../../desktop/src/main/cindy-media/legacyDeadDirs.js';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import type { StorageScanResult } from '../../../desktop/src/main/cindy-media/storageIpc.js';
import { loadAllQueueSnapshotPayloads } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getHostProtectedDraftMediaUrlsSync } from '../agent/composer-drafts.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { captureSenderOutbox, createMediaDraftProtector, type MediaDocument, type MediaDraftPorts } from '../agent/wave4/mediaDraftProtector.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import { hostBlobStore, hostChatAttachments } from '../media-store.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly mediaAdmission?: () => AdmissionLease | null; }
}

const report = 'cindy-media:report-draft-urls';
const scan = 'cindy-media:storage-scan';
const log = createLogger('host-media-scan');

function denied(): never {
  throwIpcError('PRECONDITION_FAILED', 'Media authority unavailable');
}

function bindMedia(ctx: HostAssemblyContext): Record<string, HostIpcBinding> {
  const authority = ctx.localDbAdmission;
  const admission = () => ctx.mediaAdmission?.() ?? null;
  const documents = new WeakMap<AbortSignal, MediaDocument>();
  let generation = 0;
  let protector: ReturnType<typeof createMediaDraftProtector> | undefined;
  const publication = createMediaPublicationLock(() => ctx.profileDir);

  function document(request: HostIpcHandlerContext) {
    const signal = getHostDocumentLifetime(request);
    const documentId = request.callerDocument;
    if (!documentId || !request.assertCallerAuthorized || !request.registerReplyCheck) denied();
    let doc = documents.get(signal);
    if (!doc) {
      doc = {
        signal, documentId, owner: request.owner, generation: ++generation, identity: signal,
        assertCurrent: () => signal.throwIfAborted(),
      };
      documents.set(signal, doc);
    }
    if (doc.documentId !== documentId) denied();
    return doc;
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

  function bind(channel: typeof report | typeof scan): HostIpcBinding {
    return async (args, request) => {
      const doc = document(request);
      const db = getCurrentDbClientSnapshot();
      const lease = ctx.admission;
      const check = captureHostTaskWriteAdmission(authority, request);
      const verify = () => {
        check();
        request.assertCallerAuthorized!();
        if (!db || db.userId !== request.owner.dataOwnerId || getCurrentDbClientSnapshot() !== db ||
            admission() !== lease || realpathSync.native(getUserDataDir()) !== lease.profile) denied();
      };
      verify();
      const shared = protector ??= createMediaDraftProtector({
        profile: ctx.profileDir, authority, admission, captureDocument: document, captureMedia,
        captureOutbox: () => captureSenderOutbox([]),
      });
      shared.enrollDocument(doc);
      const run = async () => {
        verify();
        const result = await shared.bindings[channel]!(args, request);
        if (channel === scan && !(result as StorageScanResult).success) denied();
        return result;
      };
      return channel === report ? publication.withRootLock(run) : run();
    };
  }

  return { [report]: bind(report), [scan]: bind(scan) };
}

export const wave4MediaFamily = {
  family: 'wave4-media',
  ports: { mediaAdmission: 'eager' },
  bind: bindMedia,
  replyChannels: [report, scan],
  replyScope: ctx => {
    const db = getCurrentDbClientSnapshot();
    const lease = ctx.mediaAdmission?.();
    return () => !!db && db === getCurrentDbClientSnapshot() && !!lease && lease === ctx.mediaAdmission?.()
      && !ctx.localDbAdmission.isOwnerBoundaryPending();
  },
  resultFields: {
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
