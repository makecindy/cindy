import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseAttachmentOssRef,
  type AttachmentIntegrity,
  type ComposerDraftChangedEvent,
  type ComposerDraftGetResult,
  type ComposerDraftListResult,
  type ComposerDraftMutateResult,
} from '@cindy/device-link';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createComposerDraftStore,
  type ComposerDraftMutationContext,
} from '../../../desktop/src/main/maker-host/composerDraftsCore.js';
import { isOwnerBoundaryPending, ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { hostChatAttachments } from '../media-store.js';

export type HostDraftAttachmentDownloader = (
  ossKey: string,
  destination: string,
  integrity?: AttachmentIntegrity,
) => Promise<void>;

const listeners = new Set<(event: ComposerDraftChangedEvent) => void>();
let attachmentDownloader: HostDraftAttachmentDownloader | null = null;

function sanitizeFileSegment(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const trimmed = base.replace(/^\.+/, '');
  return (trimmed || 'attachment').slice(0, 120);
}

function isOwnerDraftAttachmentsPath(candidate: string): boolean {
  try {
    const root = path.resolve(path.join(ownerScopedPath('chat-attachments'), 'drafts'));
    const resolved = path.resolve(candidate);
    return resolved.startsWith(`${root}${path.sep}`);
  } catch {
    return false;
  }
}

export function configureHostComposerDraftAttachmentDownloader(
  downloader: HostDraftAttachmentDownloader | null,
): void {
  attachmentDownloader = downloader;
}

const store = createComposerDraftStore({
  resolveOwnerScope: activeOwnerScopeKey,
  resolveFilePath: () => ownerScopedPath('composer-drafts.json'),
  isBoundaryPending: isOwnerBoundaryPending,
  isLocalStagedPathAllowed: (stagedPath) => path.isAbsolute(stagedPath),
  materializeAttachment: async ({ attachment, assertScopeCurrent }) => {
    const downloader = attachmentDownloader;
    if (!downloader) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Host remote attachment download is not configured');
    }
    const parsed = attachment.remoteRef ? parseAttachmentOssRef(attachment.remoteRef) : null;
    if (!parsed) {
      throwIpcError('INVALID_PARAMS', 'Invalid remote attachment reference');
    }
    assertScopeCurrent();
    const capturedDraftsDir = path.join(ownerScopedPath('chat-attachments'), 'drafts');
    const capturedDb = attachment.category === 'image' ? getDbClient().drizzle : undefined;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-draft-attach-'));
    const safeName = sanitizeFileSegment(parsed.originalName ?? attachment.name);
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
          { buffer, mimeType },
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
      await fs.mkdir(capturedDraftsDir, { recursive: true, mode: 0o700 });
      assertScopeCurrent();
      const destPath = path.join(capturedDraftsDir, `${randomUUID()}-${safeName}`);
      await fs.copyFile(tmpFile, destPath);
      try {
        assertScopeCurrent();
      } catch (err) {
        await fs.unlink(destPath).catch(() => undefined);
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
  cleanupMaterializedAttachment: async (attachment) => {
    if (attachment.stagedPath && isOwnerDraftAttachmentsPath(attachment.stagedPath)) {
      await fs.unlink(attachment.stagedPath).catch(() => undefined);
    }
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

export function getHostComposerDraft(sessionKey: unknown): Promise<ComposerDraftGetResult> {
  return store.get(sessionKey);
}

export function listHostComposerDrafts(): Promise<ComposerDraftListResult> {
  return store.list();
}

export function mutateHostComposerDraft(
  mutation: unknown,
  context: ComposerDraftMutationContext,
): Promise<ComposerDraftMutateResult> {
  return store.mutate(mutation, context);
}

export function clearHostComposerDraftForLifecycle(
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
): Promise<ComposerDraftMutateResult | null> {
  return store.clearForLifecycle(sessionKey, reason, opts);
}

export function getHostProtectedDraftMediaUrlsSync(): string[] {
  return store.getAllProtectedMediaUrlsSync();
}

export function resetHostComposerDraftsCacheForTest(): void {
  store.resetCache();
  attachmentDownloader = null;
}
