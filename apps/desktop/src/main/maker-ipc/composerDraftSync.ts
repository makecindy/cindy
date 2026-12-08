import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_LIST_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  isScopedPeer,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutateResult,
} from '@cindy/device-link';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import { ingestChatImageBuffer } from '../cindy-media/chatAttachments.js';
import {
  getDeviceLinkInvokeContext,
  readDeviceLinkInvokeSourceDevice,
} from '../device-link/invoke-context.js';
import {
  materializeRemoteAttachment,
  parseRemoteAttachmentRef,
} from '../device-link/remoteAttachment.js';
import { createLogger } from '../logger.js';
import { createComposerDraftStore } from '../maker-host/composerDraftsCore.js';
import { createDesktopRemoteOutboxStore } from '../maker-host/remoteOutboxStoreCore.js';
import { ownerScopedPath } from '../ownerContext.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL = 'desktop:remote-outbox:list';
export const DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL = 'desktop:remote-outbox:upsert';
export const DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL = 'desktop:remote-outbox:remove';
export const DESKTOP_REMOTE_OUTBOX_REMOVE_SESSION_CHANNEL = 'desktop:remote-outbox:remove-session';

const log = createLogger('maker-ipc/composer-drafts');

let broadcastChanged: ((event: ComposerDraftChangedEvent) => void) | null = null;

function sanitizeFileSegment(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const trimmed = base.replace(/^\.+/, '');
  return (trimmed || 'attachment').slice(0, 120);
}

function isOwnerChatAttachmentsPath(candidate: string): boolean {
  try {
    const root = path.resolve(ownerScopedPath('chat-attachments'));
    const resolved = path.resolve(candidate);
    return resolved === root || resolved.startsWith(`${root}${path.sep}`);
  } catch {
    return false;
  }
}

const composerDraftStore = createComposerDraftStore({
  resolveOwnerScope: activeOwnerScopeKey,
  resolveFilePath: () => ownerScopedPath('composer-drafts.json'),
  isBoundaryPending: isAppSessionBoundaryPending,
  isLocalStagedPathAllowed: (stagedPath) => path.isAbsolute(stagedPath),
  materializeAttachment: async ({ attachment }) => {
    const parsed = attachment.remoteRef ? parseRemoteAttachmentRef(attachment.remoteRef) : null;
    if (!parsed) {
      throwIpcError('INVALID_PARAMS', 'Invalid remote attachment reference');
    }
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-draft-attach-'));
    const safeName = sanitizeFileSegment(parsed.originalName ?? attachment.name);
    const tmpFile = path.join(tmpDir, safeName);
    try {
      const integrity =
        parsed.size !== undefined && parsed.sha256
          ? { size: parsed.size, sha256: parsed.sha256 }
          : undefined;
      await materializeRemoteAttachment(parsed, tmpFile, integrity);
      const stat = await fs.stat(tmpFile);
      if (attachment.category === 'image') {
        const buffer = await fs.readFile(tmpFile);
        const mimeType = parsed.mimeType ?? attachment.mimeType ?? 'image/png';
        const ingested = await ingestChatImageBuffer({ buffer, mimeType });
        return {
          mediaUrl: ingested.url,
          mimeType,
          size: stat.size,
          ext: path.extname(ingested.filename).toLowerCase() || attachment.ext,
          name: attachment.name,
          originalName: parsed.originalName ?? attachment.originalName,
        };
      }
      const destDir = path.join(ownerScopedPath('chat-attachments'), 'drafts');
      await fs.mkdir(destDir, { recursive: true, mode: 0o700 });
      const destPath = path.join(destDir, `${randomUUID()}-${safeName}`);
      await fs.copyFile(tmpFile, destPath);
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
  onChanged: (event) => {
    broadcastChanged?.(event);
  },
  log,
});

const desktopRemoteOutboxStore = createDesktopRemoteOutboxStore({
  resolveOwnerScope: activeOwnerScopeKey,
  resolveFilePath: () => ownerScopedPath('desktop-remote-outbox.json'),
  isBoundaryPending: isAppSessionBoundaryPending,
  log,
});

function assertDraftCallerAuthorized(event: Electron.IpcMainInvokeEvent | null) {
  const remoteCtx = getDeviceLinkInvokeContext();
  if (remoteCtx) {
    if (remoteCtx.sharedTask || isScopedPeer(remoteCtx.controllerDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
    }
    const src = readDeviceLinkInvokeSourceDevice();
    const sourceDeviceId =
      typeof src === 'string'
        ? src
        : typeof src?.deviceId === 'string' && src.deviceId
          ? src.deviceId
          : remoteCtx.controllerDeviceId;
    return {
      caller: 'remote' as const,
      sourceDeviceId,
    };
  }
  if (event) assertTrustedAppRendererEvent(event);
  return { caller: 'local' as const, sourceDeviceId: undefined };
}

export function registerComposerDraftIpc(deps: {
  broadcastToAllWindows: (channel: string, payload: unknown) => void;
}): void {
  broadcastChanged = (event) => {
    deps.broadcastToAllWindows(COMPOSER_DRAFT_CHANGED_CHANNEL, event);
  };

  ipcMain.handle(COMPOSER_DRAFT_GET_CHANNEL, (event, sessionKey: unknown) => {
    assertDraftCallerAuthorized(event);
    return composerDraftStore.get(sessionKey);
  });

  ipcMain.handle(COMPOSER_DRAFT_LIST_CHANNEL, (event) => {
    assertDraftCallerAuthorized(event);
    return composerDraftStore.list();
  });

  ipcMain.handle(COMPOSER_DRAFT_MUTATE_CHANNEL, (event, mutation: unknown) => {
    const context = assertDraftCallerAuthorized(event);
    return composerDraftStore.mutate(mutation, context);
  });

  ipcMain.handle(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return desktopRemoteOutboxStore.list();
  });

  ipcMain.handle(DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL, (event, record: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopRemoteOutboxStore.upsert(record);
  });

  ipcMain.handle(
    DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL,
    (event, params: { sessionId: string; clientId: string; kind?: 'message' | 'creation' }) => {
      assertTrustedAppRendererEvent(event);
      return desktopRemoteOutboxStore.remove(params);
    },
  );

  ipcMain.handle(DESKTOP_REMOTE_OUTBOX_REMOVE_SESSION_CHANNEL, (event, sessionId: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopRemoteOutboxStore.removeSession(sessionId);
  });
}

export function clearDesktopComposerDraftForLifecycle(
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
): Promise<ComposerDraftMutateResult | null> {
  return composerDraftStore.clearForLifecycle(sessionKey, reason, opts);
}

export function getDesktopProtectedComposerMediaUrlsSync(): string[] {
  const urls = new Set<string>();
  for (const url of composerDraftStore.getAllProtectedMediaUrlsSync()) urls.add(url);
  for (const url of desktopRemoteOutboxStore.getAllProtectedMediaUrlsSync()) urls.add(url);
  return [...urls];
}

export function resetDesktopComposerDraftCaches(): void {
  composerDraftStore.resetCache();
  desktopRemoteOutboxStore.resetCache();
}

export { isOwnerChatAttachmentsPath };
