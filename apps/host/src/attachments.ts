import { ACCEPTED_ATTACHMENT_REPLAY } from '../../desktop/src/main/maker-ipc/attachmentReplay.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAttachmentOssRef, isPeerAttachmentRef, parseAttachmentOssRef, type AttachmentIntegrity } from '@cindy/device-link';
import { isAgentNetMediaReference } from '../../desktop/src/main/device-link/agentNetMediaRouting.js';
import type { RemoteAttachment } from '../../desktop/src/main/device-link/remoteAttachment.js';
import type { HostMediaTransfer } from './media-transfer.js';
import { createAttachmentNormalizer, type AttachmentNormalizerIO } from '../../desktop/src/main/maker-ipc/normalizeAttachments.js';
import { buildMakerUserMessage, type AgentInputQueuedMessage } from '../../desktop/src/shared/agentInputQueue.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import * as ledger from '../../desktop/src/main/cindy-media/ledger.js';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from './media-store.js';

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
  /** Relay transfer for remote attachments; absent means the feature is unavailable. */
  mediaTransfer?: Pick<HostMediaTransfer, 'downloadToFile' | 'removeRemote'>;
}) {
  const blobs = deps.blobStore ?? hostBlobStore;
  const images = deps.imageCacheStore ?? createImageCacheStore(getUserDataDir);
  const ingest = deps.ingest ?? hostMediaIngest;
  const journal = deps.journal ?? hostMediaJournal;
  const transfer = deps.mediaTransfer;
  // Boolean wrappers keep the type guards from narrowing a string to never.
  const isRemoteRef = (value: string): boolean => isAttachmentOssRef(value) || isPeerAttachmentRef(value);
  const isOssRef = (value: string): boolean => isAttachmentOssRef(value);
  // The controller uploads bytes to the relay's object store and sends only this
  // reference; the Host downloads them into its own media store, or refuses.
  const downloadRemote = async (
    ref: RemoteAttachment,
    destination: string,
    integrity?: AttachmentIntegrity,
    signal?: AbortSignal,
  ) => {
    if (!transfer) return unsupportedRemote();
    if (ref.peer) throwIpcError('UNSUPPORTED_CAPABILITY', 'Peer attachments are not supported on this Host');
    if (isAgentNetMediaReference(ref.ossKey)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Agent-Net encrypted media is not supported on this Host');
    }
    await transfer.downloadToFile(ref.ossKey, destination, integrity, undefined, signal);
  };
  const dropRemote = async (key: string) => { if (transfer) await transfer.removeRemote(key); };
  const parseRemote = (value: string): RemoteAttachment | null => {
    if (!isAttachmentOssRef(value)) {
      if (isPeerAttachmentRef(value)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Peer attachments are not supported on this Host');
      return null;
    }
    const parsed = parseAttachmentOssRef(value);
    // The normalizer collapses every other code into INTERNAL; this one reaches the controller.
    if (!parsed) throwIpcError('UNSUPPORTED_CAPABILITY', 'Attachment reference is malformed');
    if (isAgentNetMediaReference(parsed.ossKey)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Agent-Net encrypted media is not supported on this Host');
    }
    return parsed;
  };
  const operations = new AsyncLocalStorage<{
    owner: CurrentDbClientSnapshot;
    check(): void;
    signal?: AbortSignal;
    error?: unknown;
  }>();
  const captureIO = (): AttachmentNormalizerIO => {
    const operation = operations.getStore();
    if (!operation) throw new Error('Attachment operation is not bound to an account');
    const { owner, check } = operation;
    check();
    const scope = journal.captureMediaRefCompensationScope(`${owner.userId}:${owner.clientEpoch}`);
    return {
      imageCacheStore: images,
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
      materializeRemoteAttachment: async (ref, destination, integrity) => {
        const checkOrRecord = () => {
          try { operation.check(); }
          catch (cancelled) { operation.error = cancelled; throw cancelled; }
          if (operation.signal?.aborted && operation.signal.reason !== undefined) {
            operation.error = operation.signal.reason;
            throw operation.signal.reason;
          }
        };
        checkOrRecord();
        try {
          await downloadRemote(ref, destination, integrity, operation.signal);
        } catch (error) {
          checkOrRecord();
          throw error;
        }
        checkOrRecord();
      },
      removeRemote: key => dropRemote(key),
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
    isRemoteAttachmentRef: (value): value is string => isAttachmentOssRef(value) || isPeerAttachmentRef(value),
    parseRemoteAttachmentRef: parseRemote,
    materializeRemoteAttachment: downloadRemote,
    removeRemote: dropRemote,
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

  async function run<T>(
    checkAdmission: () => void,
    fn: (check: () => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    deps.assertCurrent();
    const owner = deps.getOwner();
    if (!owner) throw new Error('DbClient not ready');
    const operation = { owner, signal, check() {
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

  async function validateRef(ref: string, allowCleanedImage = false): Promise<boolean> {
    const operation = operations.getStore()!;
    operation.check();
    if (isRemoteRef(ref)) {
      if (!isOssRef(ref)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Peer attachments are not supported on this Host');
      const parsed = parseAttachmentOssRef(ref);
      if (parsed && isAgentNetMediaReference(parsed.ossKey)) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Agent-Net encrypted media is not supported on this Host');
      }
      return true;
    }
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
      return operations.run({ owner, check }, () => normalizer.restoreQueuedAttachmentParts(id, receipts, check));
    },
    async materialize(id: string, item: AgentInputQueuedMessage, checkAdmission: () => void, signal?: AbortSignal) {
      return run(checkAdmission, async check => {
        await validateMessage(buildMakerUserMessage(item));
        // Validate hidden transcript refs as well as the model's input. No
        // remote reference may be acknowledged just because it was not sent.
        for (const ref of normalizer.collectQueuedAttachmentRefs({ persistedContent: item.persistedContent })) {
          await validateRef(ref);
        }
        check();
        const result = await normalizer.materializeQueuedOssAttachmentsDeferred(id, item);
        try { check(); return result; }
        catch (error) { await result.cleanupBeforeAcceptance?.(); throw error; }
      }, signal);
    },
    async prepareUserMessage(
      id: string,
      message: UserMessage,
      replay?: typeof ACCEPTED_ATTACHMENT_REPLAY,
      signal?: AbortSignal,
    ) {
      return run(() => {}, async check => {
        const validated = await validateMessage(message, replay === ACCEPTED_ATTACHMENT_REPLAY ? id : undefined);
        check();
        const normalized = await normalizer.normalizeUserMessage(id, validated);
        check();
        return normalized;
      }, signal);
    },
    closeSession: normalizer.cleanupSessionTempAttachments,
  };
}
