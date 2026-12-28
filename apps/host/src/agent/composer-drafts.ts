import { cleanupDraftStagedFile } from '../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  parseAttachmentOssRef,
  type AttachmentIntegrity,
  type ComposerDraftChangedEvent,
  type ComposerDraftGetResult,
  type ComposerDraftListResult,
  type ComposerDraftMutateResult,
} from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createComposerDraftStore,
  sanitizeDraftAttachmentSegment,
  type ComposerDraftMutationContext,
} from '../../../desktop/src/main/maker-host/composerDraftsCore.js';
import { activeDataOwnerId, hasCommittedOwner, isOwnerBoundaryPending, ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostBlobStore, hostChatAttachments } from '../media-store.js';

export type HostDraftAttachmentDownloader = (
  ossKey: string,
  destination: string,
  integrity?: AttachmentIntegrity,
) => Promise<void>;

const listeners = new Set<(event: ComposerDraftChangedEvent) => void>();
const writes = new Set<Promise<unknown>>();
let captureWriteAdmission: (() => () => void) | undefined;
let profileRoot: () => string = getUserDataDir;

export function pinHostComposerDraftProfile(root: string): void {
  profileRoot = () => root;
}

export function configureHostComposerDraftWrites(capture: () => () => void): void {
  captureWriteAdmission = capture;
}

async function trackDraftOperation<T>(run: () => Promise<T>): Promise<T> {
  const pending = run();
  writes.add(pending);
  try { return await pending; }
  finally { writes.delete(pending); }
}

export async function drainHostComposerDrafts(): Promise<void> {
  await Promise.allSettled([...writes]);
  store.resetCache();
}

let attachmentDownloader: HostDraftAttachmentDownloader | null = null;

export function configureHostComposerDraftAttachmentDownloader(
  downloader: HostDraftAttachmentDownloader | null,
): void {
  attachmentDownloader = downloader;
}

const store = createComposerDraftStore({
  withMediaLock: createMediaPublicationLock(() => profileRoot()).withMediaLock,
  assertMediaAvailable: url => {
    const ref = hostBlobStore.parseBlobUrl(url);
    if (ref && !hostBlobStore.hasContainedBlobSync(ref.hash, ref.ext)) {
      throwIpcError('NOT_FOUND', 'Draft attachment is unavailable');
    }
  },
  resolveOwnerScope: activeOwnerScopeKey,
  resolveProfileRoot: () => profileRoot(),
  resolveFilePath: () => ownerScopedPath('composer-drafts.json'),
  hasDataOwner: hasCommittedOwner,
  isBoundaryPending: isOwnerBoundaryPending,
  isLocalStagedPathAllowed: (stagedPath) => path.isAbsolute(stagedPath),
  materializeAttachment: async ({ attachment, assertScopeCurrent, ensureOwnerDirectory }) => {
    const downloader = attachmentDownloader;
    if (!downloader) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Host remote attachment download is not configured');
    }
    const parsed = attachment.remoteRef ? parseAttachmentOssRef(attachment.remoteRef) : null;
    if (!parsed) {
      throwIpcError('INVALID_PARAMS', 'Invalid remote attachment reference');
    }
    assertScopeCurrent();
    const capturedOwnerDir = path.dirname(ownerScopedPath('composer-drafts.json'));
    const capturedDraftsDir = path.join(capturedOwnerDir, 'chat-attachments', 'drafts');
    const capturedDb = attachment.category === 'image' ? getDbClient().drizzle : undefined;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-draft-attach-'));
    const safeName = sanitizeDraftAttachmentSegment(parsed.originalName ?? attachment.name);
    const tmpFile = path.join(tmpDir, safeName);
    try {
      const integrity =
        parsed.size !== undefined && parsed.sha256
          ? { size: parsed.size, sha256: parsed.sha256 }
          : undefined;
      await downloader(parsed.ossKey, tmpFile, integrity);
      assertScopeCurrent();
      const stat = await fs.stat(tmpFile);
      if (attachment.category === 'image') {
        const buffer = await fs.readFile(tmpFile);
        assertScopeCurrent();
        const mimeType = parsed.mimeType ?? attachment.mimeType ?? 'image/png';
        const ingested = await hostChatAttachments.ingestChatImageBuffer(
          { buffer, mimeType, assertStillValid: assertScopeCurrent },
          capturedDb,
        );
        return {
          mediaUrl: ingested.url,
          mimeType,
          size: stat.size,
          ext: path.extname(ingested.filename).toLowerCase() || attachment.ext,
          name: attachment.name,
          originalName: parsed.originalName ?? attachment.originalName,
        };
      }
      await ensureOwnerDirectory?.();
      await fs.mkdir(capturedDraftsDir, { recursive: true, mode: 0o700 });
      assertScopeCurrent();
      const destPath = path.join(capturedDraftsDir, `${randomUUID()}-${safeName}`);
      let copied = false;
      try {
        await fs.copyFile(tmpFile, destPath);
        copied = true;
        assertScopeCurrent();
      } catch (err) {
        if (copied) {
          try {
            cleanupDraftStagedFile(destPath, capturedOwnerDir);
          } catch {
          }
        }
        throw err;
      }
      await fs.chmod(destPath, 0o600).catch(() => undefined);
      return {
        stagedPath: destPath,
        mimeType: parsed.mimeType ?? attachment.mimeType,
        size: stat.size,
        ext: path.extname(safeName).toLowerCase() || attachment.ext,
        name: attachment.name,
        originalName: parsed.originalName ?? attachment.originalName,
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },
  cleanupMaterializedAttachment: async (attachment, context) => {
    cleanupDraftStagedFile(
      attachment.stagedPath,
      context?.ownerDirectory ?? path.dirname(ownerScopedPath('composer-drafts.json')),
      context,
    );
  },
  log: createLogger('host-composer-drafts'),
  onChanged: (event, ownerScope) => {
    if (isOwnerBoundaryPending()) return;
    try {
      if (activeOwnerScopeKey() !== ownerScope) return;
    } catch {
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
      }
    }
  },
});

export function subscribeHostComposerDraftChanges(
  listener: (event: ComposerDraftChangedEvent) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishHostComposerDraftChanges(publish: (event: unknown) => void): () => void {
  return subscribeHostComposerDraftChanges((event) => {
    publish({ type: 'plugin_push', channel: COMPOSER_DRAFT_CHANGED_CHANNEL, payload: event, ownerStamp: getActiveDataOwnerPushStamp() });
  });
}

export function getHostComposerDraft(sessionKey: unknown): Promise<ComposerDraftGetResult> {
  return store.get(sessionKey, true);
}

export function listHostComposerDrafts(): Promise<ComposerDraftListResult> {
  return store.listSnapshot();
}

export function mutateHostComposerDraft(
  mutation: unknown,
  context: ComposerDraftMutationContext,
  authorize?: () => void,
): Promise<ComposerDraftMutateResult> {
  const admit = captureWriteAdmission?.();
  const check = () => { admit?.(); authorize?.(); };
  check();
  return trackDraftOperation(() => store.mutate(mutation, context, check));
}

export function clearHostComposerDraftForLifecycle(
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
): Promise<ComposerDraftMutateResult | null> {
  const check = captureWriteAdmission?.();
  check?.();
  return trackDraftOperation(() => store.clearForLifecycle(sessionKey, reason, opts, check));
}

export function getHostProtectedDraftMediaUrlsSync(ownerId: string): string[] {
  if (activeDataOwnerId() !== ownerId) throwIpcError('OWNER_CHANGED', 'Draft media belongs to a different account');
  return store.getAllProtectedMediaUrlsSync({ requireOwner: true });
}

export function getHostProtectedComposerDraftSessionKeysSync(): string[] {
  return store.getProtectedDraftSessionKeysSync({ requireOwner: true });
}

export function resetHostComposerDraftsCacheForTest(): void {
  store.resetCache();
  captureWriteAdmission = undefined;
  profileRoot = getUserDataDir;
  attachmentDownloader = null;
}
