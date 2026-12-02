import { ACCEPTED_ATTACHMENT_REPLAY } from '../../desktop/src/main/maker-ipc/attachmentReplay.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAttachmentOssRef, isPeerAttachmentRef } from '@cindy/device-link';
import { isBrowserAttachmentRef } from '../../desktop/src/shared/browserAttachment.js';
import { createAttachmentNormalizer, type AttachmentNormalizerIO } from '../../desktop/src/main/maker-ipc/normalizeAttachments.js';
import { buildMakerUserMessage, type AgentInputQueuedMessage } from '../../desktop/src/shared/agentInputQueue.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import * as ledger from '../../desktop/src/main/cindy-media/ledger.js';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from './media-store.js';
import { hostBrowserAttachments } from './browser-attachments.js';

// Owner runtimes have separate temporary roots, even for identical task ids.
// They share the process identity so orphan recovery never deletes a live peer.
const log = createLogger('host-attachments');
const processOwner = { instanceId: randomUUID(), processId: process.pid };
const unsupportedRemote = () => throwIpcError('UNSUPPORTED_CAPABILITY',
  'Remote attachments require the shared relay transfer service, which Host has not connected yet');

export function createHostAttachments(deps: {
  getOwner(): CurrentDbClientSnapshot | null;
  assertCurrent(): void;
  getTempDir?: () => string;
  imageCacheStore?: ReturnType<typeof createImageCacheStore>;
  blobStore?: typeof hostBlobStore;
  ingest?: typeof hostMediaIngest;
  journal?: typeof hostMediaJournal;
  browserInbox?: typeof hostBrowserAttachments;
}) {
  const blobs = deps.blobStore ?? hostBlobStore;
  const images = deps.imageCacheStore ?? createImageCacheStore(getUserDataDir);
  const ingest = deps.ingest ?? hostMediaIngest;
  const journal = deps.journal ?? hostMediaJournal;
  const inbox = deps.browserInbox ?? hostBrowserAttachments;
  type BrowserReceipt = Awaited<ReturnType<typeof inbox.resolve>>;
  const operations = new AsyncLocalStorage<{
    owner: CurrentDbClientSnapshot; sessionId: string; browserRefs: Map<string, BrowserReceipt>; check(): void; error?: unknown;
  }>();
  const captureIO = (): AttachmentNormalizerIO => {
    const operation = operations.getStore();
    if (!operation) throw new Error('Attachment operation is not bound to an account');
    const { owner, sessionId, check } = operation;
    check();
    const scope = journal.captureMediaRefCompensationScope(`${owner.userId}:${owner.clientEpoch}`);
    return {
      imageCacheStore: {
        ...images,
        copyFromPath: async params => {
          const copied = await images.copyFromPath(params);
          if (operation.browserRefs.size) {
            check();
            await inbox.recordFileGrant(owner.userId, sessionId, images.resolveSafe(copied.url).absPath);
          }
          return copied;
        },
        removeFile: async url => {
          let absPath: string | null = null;
          try { absPath = images.resolveSafe(url).absPath; } catch { /* ignore invalid url */ }
          await images.removeFile(url);
          if (absPath && operation.browserRefs.size) {
            await inbox.revokeFileGrant(owner.userId, sessionId, absPath).catch(() => {});
          }
        },
      },
      cindyMediaBlobStore: {
        ...blobs,
        // Byte deletion needs a recycler that accounts for every profile using
        // this shared root. No queue cleanup is allowed to delete those bytes.
        deleteBlobFile: async () => { throw new Error('Host media recycling is not connected'); },
      },
      cindyMediaLedger: {
        removeRefById: id => ledger.removeRefById(id, owner.client.drizzle),
        // Keep the zero-ref record with its bytes for formal recycling. Looking
        // at only this owner's ledger cannot prove another owner has no refs.
        deleteZeroRefBlobRecord: async () => false,
      },
      ingestMedia: async params => {
        try {
          return await ingest.ingestMedia({ ...params, assertStillValid: check,
            refCompensationScope: scope }, owner.client.drizzle);
        } catch (error) {
          // Preserve the owning store's original error across shared preparation and cleanup.
          operation.error = error;
          throw error;
        }
      },
      materializeRemoteAttachment: async (ref, destination) => {
        if (!ref.peer) return unsupportedRemote();
        await inbox.copy(owner.userId, ref.peer, destination, check);
      },
      removeRemote: async () => unsupportedRemote(),
    };
  };
  // Defaults are never used: every non-text entry is bound by run(). No current
  // account lookup may escape into the deferred cleanup callbacks.
  const normalizer = createAttachmentNormalizer({
    getTempDir: deps.getTempDir ?? os.tmpdir,
    imageCacheStore: images,
    cindyMediaBlobStore: blobs,
    cindyMediaLedger: ledger,
    ingestMedia: ingest.ingestMedia,
    isRemoteAttachmentRef: (value): value is string => isBrowserAttachmentRef(value) || isAttachmentOssRef(value) || isPeerAttachmentRef(value),
    parseRemoteAttachmentRef: value => {
      const peer = operations.getStore()?.browserRefs.get(value);
      if (!peer) return unsupportedRemote();
      return { ...peer, peer, ossKey: '' };
    },
    materializeRemoteAttachment: async () => unsupportedRemote(),
    removeRemote: async () => unsupportedRemote(),
    captureIO,
    // Keep Host's pre-dispatch classifications and the original account-bound ingest failure.
    rejectAttachment: cause => {
      const failedIngest = operations.getStore()?.error;
      if (failedIngest) throw failedIngest;
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'UNSUPPORTED_CAPABILITY') throw cause;
      throwIpcError('INTERNAL', 'Attachment preparation failed');
    },
  });
  normalizer.configureTempAttachmentOwner(processOwner);
  let ready: Promise<unknown> | undefined;

  async function run<T>(sessionId: string, checkAdmission: () => void, fn: (check: () => void) => Promise<T>): Promise<T> {
    deps.assertCurrent();
    const owner = deps.getOwner();
    if (!owner) throw new Error('DbClient not ready');
    const operation = { owner, sessionId, browserRefs: new Map<string, BrowserReceipt>(), check() {
      deps.assertCurrent();
      if (deps.getOwner() !== owner) throw new Error('Attachment owner changed');
      checkAdmission();
    }, error: undefined as unknown };
    return operations.run(operation, async () => {
      operation.check();
      await (ready ??= normalizer.cleanupOrphanedTempAttachments({ currentOwner: processOwner }));
      operation.check();
      return fn(() => { operation.check(); if (operation.error) throw operation.error; });
    });
  }

  async function bindBrowserDrafts(check: () => void) {
    const operation = operations.getStore()!;
    check();
    if (operation.browserRefs.size) await inbox.bindDrafts(operation.owner.userId, operation.sessionId, operation.browserRefs.values(), check);
    check();
  }

  async function validateRef(ref: string, allowCleanedImage = false): Promise<boolean> {
    const operation = operations.getStore()!;
    operation.check();
    if (isBrowserAttachmentRef(ref)) {
      if (!operation.browserRefs.has(ref)) {
        const receipt = await inbox.resolve(operation.owner.userId, operation.sessionId, ref, operation.check);
        operation.browserRefs.set(ref, receipt);
      }
      return true;
    }
    if (isAttachmentOssRef(ref) || isPeerAttachmentRef(ref)) unsupportedRemote();
    let file = ref;
    let cachedImage = false;
    if (ref.startsWith('cindy-media://')) {
      const resolved = blobs.resolveSafe(ref);
      if (!await ledger.getBlobInfo(resolved.hash, operation.owner.client.drizzle)) {
        throwIpcError('NOT_FOUND', 'Attachment is not available in this account');
      }
      file = resolved.absPath;
      cachedImage = resolved.mimeType.startsWith('image/');
    } else if (ref.startsWith('xdt-image://')) {
      const resolved = images.resolveSafe(ref);
      file = resolved.absPath;
      cachedImage = resolved.mimeType.startsWith('image/');
    } else if (!path.isAbsolute(ref)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot resolve this attachment source');
    }
    try { await fs.access(file); }
    catch (error) {
      if (!allowCleanedImage || !cachedImage || (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      operation.check();
      return false;
    }
    operation.check();
    return true;
  }

  type UserMessage = Parameters<typeof normalizer.normalizeUserMessage>[1];
  async function validateMessage(message: UserMessage, replaySessionId?: string): Promise<UserMessage> {
    if (typeof message === 'string' || typeof message.content === 'string') return message;
    const retained = [];
    for (const block of message.content) {
      if (block.type !== 'image' && block.type !== 'file') { retained.push(block); continue; }
      const attachment = block as { path?: string; base64?: string };
      // Memory images are materialized by the shared normalizer at dispatch.
      const source = attachment.path ?? '';
      if (!attachment.base64 && !await validateRef(source, !!replaySessionId && block.type === 'image')) continue;
      retained.push(block);
    }
    const count = message.content.length - retained.length;
    if (!count) return message;
    log.warn('skipped cleaned cache images during accepted input replay', { sessionId: replaySessionId, count });
    return { ...message, content: retained };
  }

  return {
    collectRefs: normalizer.collectQueuedAttachmentRefs,
    restoreQueuedParts(id: string, receipts: Parameters<typeof normalizer.restoreQueuedAttachmentParts>[1]) {
      const owner = deps.getOwner();
      if (!owner) throw new Error('DbClient not ready');
      const check = () => {
        deps.assertCurrent();
        if (deps.getOwner() !== owner) throw new Error('Attachment owner changed');
      };
      return operations.run({ owner, sessionId: id, browserRefs: new Map(), check },
        () => normalizer.restoreQueuedAttachmentParts(id, receipts, check));
    },
    async materialize(id: string, item: AgentInputQueuedMessage, checkAdmission: () => void) {
      return run(id, checkAdmission, async check => {
        await validateMessage(buildMakerUserMessage(item));
        // Validate hidden transcript refs as well as the model's input. No
        // remote reference may be acknowledged just because it was not sent.
        for (const ref of normalizer.collectQueuedAttachmentRefs({ persistedContent: item.persistedContent })) {
          await validateRef(ref);
        }
        await bindBrowserDrafts(check);
        const result = await normalizer.materializeQueuedOssAttachmentsDeferred(id, item);
        try { check(); return result; }
        catch (error) { await result.cleanupBeforeAcceptance?.(); throw error; }
      });
    },
    async prepareUserMessage(id: string, message: UserMessage, replay?: typeof ACCEPTED_ATTACHMENT_REPLAY) {
      return run(id, () => {}, async check => {
        const validated = await validateMessage(message, replay === ACCEPTED_ATTACHMENT_REPLAY ? id : undefined);
        await bindBrowserDrafts(check);
        const normalized = await normalizer.normalizeUserMessage(id, validated);
        check();
        return normalized;
      });
    },
    closeSession: normalizer.cleanupSessionTempAttachments,
  };
}
