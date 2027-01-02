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
  projectComposerDraftGetResultForRemote,
  projectComposerDraftListResultForRemote,
  projectComposerDraftMutateResultForRemote,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutateResult,
} from '@cindy/device-link';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import { ingestChatImageBuffer } from '../cindy-media/chatAttachments.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../device-link/broadcast-tap.js';
import {
  getDeviceLinkInvokeContext,
  readDeviceLinkInvokeSourceDevice,
} from '../device-link/invoke-context.js';
import {
  materializeRemoteAttachment,
  parseRemoteAttachmentRef,
} from '../device-link/remoteAttachment.js';
import { createLogger } from '../logger.js';
import {
  createComposerDraftStore,
  sanitizeDraftAttachmentSegment,
} from '../maker-host/composerDraftsCore.js';
import {
  cleanupDraftStagedFile,
  copyDraftStagedFile,
  createDesktopRemoteOutboxStore,
} from '../maker-host/remoteOutboxStoreCore.js';
import { withOutboxMediaLock, assertOutboxMediaAvailable } from '../cindy-media/outboxProtection.js';
import { getUserDataDir } from '../userDataPath.js';
import { activeDataOwnerId, hasCommittedOwner, ownerScopedPath } from '../ownerContext.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { setDesktopComposerDraftLifecycleClearer } from './composerDraftLifecycle.js';

export const DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL = 'desktop:remote-outbox:list';
export const DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL = 'desktop:remote-outbox:upsert';
export const DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL = 'desktop:remote-outbox:remove';
export const DESKTOP_REMOTE_OUTBOX_REMOVE_SESSION_CHANNEL = 'desktop:remote-outbox:remove-session';

const log = createLogger('maker-ipc/composer-drafts');

let broadcastChanged:
  | ((event: ComposerDraftChangedEvent, ownerScope: DataOwnerBroadcastScope) => void)
  | null = null;

function isOwnerChatAttachmentsPath(candidate: string): boolean {
  try {
    const root = path.resolve(ownerScopedPath('chat-attachments'));
    const resolved = path.resolve(candidate);
    return resolved === root || resolved.startsWith(`${root}${path.sep}`);
  } catch {
    return false;
  }
}


let composerDraftStoreInstance: ReturnType<typeof createComposerDraftStore> | null = null;
let desktopRemoteOutboxStoreInstance: ReturnType<typeof createDesktopRemoteOutboxStore> | null = null;

function getComposerDraftStore() {
  if (!composerDraftStoreInstance) {
    composerDraftStoreInstance = createComposerDraftStore({
      withMediaLock: withOutboxMediaLock,
      assertMediaAvailable: assertOutboxMediaAvailable,
      resolveOwnerScope: activeOwnerScopeKey,
      resolveProfileRoot: () => activeDataOwnerId() ? getUserDataDir() : os.tmpdir(),
      resolveFilePath: () => ownerScopedPath('composer-drafts.json'),
      hasDataOwner: hasCommittedOwner,
      isBoundaryPending: isAppSessionBoundaryPending,
      isLocalStagedPathAllowed: (stagedPath) => path.isAbsolute(stagedPath),
      materializeAttachment: async ({ attachment, assertScopeCurrent, ensureOwnerDirectory }) => {
        const parsed = attachment.remoteRef ? parseRemoteAttachmentRef(attachment.remoteRef) : null;
        if (!parsed) {
          throwIpcError('INVALID_PARAMS', 'Invalid remote attachment reference');
        }
        assertScopeCurrent();
        const capturedOwnerDir = path.dirname(ownerScopedPath('composer-drafts.json'));
        const capturedProfileRoot = activeDataOwnerId() ? getUserDataDir() : os.tmpdir();
        const capturedDb = attachment.category === 'image' ? getDbClient().drizzle : undefined;
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-draft-attach-'));
        const safeName = sanitizeDraftAttachmentSegment(parsed.originalName ?? attachment.name);
        const tmpFile = path.join(tmpDir, safeName);
        try {
          const integrity =
            parsed.size !== undefined && parsed.sha256
              ? { size: parsed.size, sha256: parsed.sha256 }
              : undefined;
          await materializeRemoteAttachment(parsed, tmpFile, integrity);
          assertScopeCurrent();
          const stat = await fs.stat(tmpFile);
          if (attachment.category === 'image') {
            const buffer = await fs.readFile(tmpFile);
            assertScopeCurrent();
            const mimeType = parsed.mimeType ?? attachment.mimeType ?? 'image/png';
            const ingested = await ingestChatImageBuffer(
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
          const staged = await copyDraftStagedFile({
            sourceFile: tmpFile,
            ownerDirectory: capturedOwnerDir,
            profileRoot: capturedProfileRoot,
            fileName: `${randomUUID()}-${safeName}`,
            assertScopeCurrent,
          });
          return {
            stagedPath: staged.stagedPath,
            stagedIdentity: staged.stagedIdentity,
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
      onChanged: (event, ownerScopeKey) => {
        if (isAppSessionBoundaryPending()) return;
        const broadcastScope = captureDataOwnerBroadcastScope();
        if (
          broadcastScope.ownerScopeKey !== ownerScopeKey ||
          !isDataOwnerBroadcastScopeCurrent(broadcastScope)
        ) {
          return;
        }
        broadcastChanged?.(event, broadcastScope);
      },
      log,
    });
  }
  return composerDraftStoreInstance;
}

function getDesktopRemoteOutboxStore() {
  if (!desktopRemoteOutboxStoreInstance) {
    desktopRemoteOutboxStoreInstance = createDesktopRemoteOutboxStore({
      resolveProfileRoot: getUserDataDir,
      resolveOwnerScope: activeOwnerScopeKey,
      resolveFilePath: () => {
        if (!activeDataOwnerId()) throwIpcError('PRECONDITION_FAILED', 'Outbox requires an account');
        return ownerScopedPath('desktop-remote-outbox.json');
      },
      withMediaLock: withOutboxMediaLock,
      assertMediaAvailable: assertOutboxMediaAvailable,
      isBoundaryPending: isAppSessionBoundaryPending,
    });
  }
  return desktopRemoteOutboxStoreInstance;
}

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

export function getDesktopComposerDraft(sessionKey: string) {
  return getComposerDraftStore().get(sessionKey, true);
}

export function registerComposerDraftIpc(deps: {
  broadcastToAllWindows: (
    channel: string,
    payload: unknown,
    ownerScope?: DataOwnerBroadcastScope,
  ) => void;
}): void {
  broadcastChanged = (event, ownerScope) => {
    if (!isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
    deps.broadcastToAllWindows(COMPOSER_DRAFT_CHANGED_CHANNEL, event, ownerScope);
  };
  setDesktopComposerDraftLifecycleClearer(clearDesktopComposerDraftForLifecycle);

  ipcMain.handle(COMPOSER_DRAFT_GET_CHANNEL, async (event, sessionKey: unknown) => {
    const context = assertDraftCallerAuthorized(event);
    const result = await getComposerDraftStore().get(sessionKey);
    return context.caller === 'remote' ? projectComposerDraftGetResultForRemote(result) : result;
  });

  ipcMain.handle(COMPOSER_DRAFT_LIST_CHANNEL, async (event) => {
    const context = assertDraftCallerAuthorized(event);
    const result = await getComposerDraftStore().list();
    return context.caller === 'remote' ? projectComposerDraftListResultForRemote(result) : result;
  });

  ipcMain.handle(COMPOSER_DRAFT_MUTATE_CHANNEL, async (event, mutation: unknown, owner: unknown) => {
    const context = assertDraftCallerAuthorized(event);
    if (context.caller === 'remote') {
      return projectComposerDraftMutateResultForRemote(
        await getComposerDraftStore().mutate(mutation, context),
      );
    }
    const assertCurrent = () => {
      const current = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending() || !current.dataOwnerId || !matchesHostIpcOwnerStamp(owner, current)) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
    };
    assertCurrent();
    return getComposerDraftStore().mutate(mutation, context, assertCurrent);
  });

  ipcMain.handle(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return getDesktopRemoteOutboxStore().list();
  });

  ipcMain.handle(DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL, (event, record: unknown) => {
    assertTrustedAppRendererEvent(event);
    return getDesktopRemoteOutboxStore().upsert(record);
  });

  ipcMain.handle(
    DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL,
    (event, params: { sessionId: string; clientId: string; kind?: 'message' | 'creation' }) => {
      assertTrustedAppRendererEvent(event);
      return getDesktopRemoteOutboxStore().remove(params);
    },
  );

  ipcMain.handle(DESKTOP_REMOTE_OUTBOX_REMOVE_SESSION_CHANNEL, (event, sessionId: unknown) => {
    assertTrustedAppRendererEvent(event);
    return getDesktopRemoteOutboxStore().removeSession(sessionId);
  });
}

export function clearDesktopComposerDraftForLifecycle(
  sessionKey: string,
  reason: 'sent' | 'deleted',
  opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
): Promise<ComposerDraftMutateResult | null> {
  return getComposerDraftStore().clearForLifecycle(sessionKey, reason, opts);
}

export function getDesktopProtectedComposerMediaUrlsSync(): string[] {
  const urls = new Set<string>();
  for (const url of getComposerDraftStore().getAllProtectedMediaUrlsSync({ requireOwner: true })) urls.add(url);
  for (const url of getDesktopRemoteOutboxStore().getAllProtectedMediaUrlsSync()) urls.add(url);
  return [...urls];
}

export function getDesktopProtectedComposerDraftSessionKeysSync(): string[] {
  return getComposerDraftStore().getProtectedDraftSessionKeysSync({ requireOwner: true });
}

export function resetDesktopComposerDraftCaches(): void {
  composerDraftStoreInstance?.resetCache();
}

export { isOwnerChatAttachmentsPath };
