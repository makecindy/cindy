import { ACCEPTED_ATTACHMENT_REPLAY, acceptedAttachmentReplay } from '../../desktop/src/main/maker-ipc/attachmentReplay.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { describeSafeWin32Error } from '../../desktop/src/main/utils/win32NativeProbe.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAttachmentOssRef, isPeerAttachmentRef, type AttachmentIntegrity } from '@cindy/device-link';
import { getDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import type { RemoteAttachment } from '../../desktop/src/main/device-link/remoteAttachmentCore.js';
import { createAttachmentNormalizer, type AttachmentNormalizerIO } from '../../desktop/src/main/maker-ipc/normalizeAttachments.js';
import { buildMakerUserMessage, type AgentInputQueuedMessage } from '../../desktop/src/shared/agentInputQueue.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import * as ledger from '../../desktop/src/main/cindy-media/ledger.js';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.js';
import {
  assertRemoteAttachmentWithinLimit, authorizeRemoteAttachmentCaller, createRemoteAttachmentDestinationGuard,
  createRemoteAttachmentTransferError, isPreservedHostAttachmentIpcError, parseHostRemoteAttachmentRef,
  resolveAttachmentTransfer, throwRemoteAttachmentTransferError, type HostRemoteAttachmentBinding,
  type HostRemoteAttachmentPort, type HostRemoteAttachmentTransfer,
} from './agent/remoteAttachmentsCore.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from './media-store.js';

const log = createLogger('host-attachments');
const processOwner = { instanceId: randomUUID(), processId: process.pid };
const unsupportedRemote = (): never => throwIpcError('UNSUPPORTED_CAPABILITY',
  'Remote attachments require the shared relay transfer service, which Host has not connected yet');

export function createHostAttachments(deps: {
  getOwner(): CurrentDbClientSnapshot | null;
  assertCurrent(): void;
  getTempDir?: () => string;
  imageCacheStore?: ReturnType<typeof createImageCacheStore>;
  blobStore?: typeof hostBlobStore;
  ingest?: typeof hostMediaIngest;
  journal?: typeof hostMediaJournal;
  mediaTransfer?: HostRemoteAttachmentTransfer;
  remoteAttachments?: HostRemoteAttachmentPort;
}) {
  const blobs = deps.blobStore ?? hostBlobStore;
  const images = deps.imageCacheStore ?? createImageCacheStore(getUserDataDir);
  const ingest = deps.ingest ?? hostMediaIngest;
  const journal = deps.journal ?? hostMediaJournal;
  const remotePort: HostRemoteAttachmentPort | undefined = deps.remoteAttachments
    ?? (deps.mediaTransfer ? { transfer: deps.mediaTransfer } : undefined);
  const isRemoteRef = (value: string): boolean => isAttachmentOssRef(value) || isPeerAttachmentRef(value);
  const operations = new AsyncLocalStorage<{
    owner: CurrentDbClientSnapshot;
    caller: DeviceLinkInvokeContext | null;
    signal?: AbortSignal;
    check(): void;
    checkCaller?: () => void;
    remoteTransferAttempted?: boolean;
    error?: unknown;
  }>();

  const ensureCallerAuthorized = (operation: NonNullable<ReturnType<typeof operations.getStore>>) => {
    if (!operation.checkCaller) {
      operation.checkCaller = authorizeRemoteAttachmentCaller(operation.caller, remotePort?.captureRemoteControllerAccess);
    } else operation.checkCaller();
  };

  const downloadRemote = async (
    binding: HostRemoteAttachmentBinding | null, ref: RemoteAttachment, destination: string,
    integrity?: AttachmentIntegrity, signal?: AbortSignal, check?: () => void,
  ) => {
    if (ref.peer) throwIpcError('UNSUPPORTED_CAPABILITY', 'Direct peer attachments are not supported on this Host; retry to send via relay');
    if (!binding) return unsupportedRemote();
    const guardCheck = check ?? (() => {});
    const accessAbort = new AbortController();
    const unsubAccess = remotePort?.subscribeAccessChange?.(() => {
      try { guardCheck(); }
      catch (error) { if (!accessAbort.signal.aborted) accessAbort.abort(error); }
    });
    const combinedSignal = AbortSignal.any([binding.signal, accessAbort.signal, ...(signal ? [signal] : [])]);
    const guard = createRemoteAttachmentDestinationGuard(destination, guardCheck, combinedSignal);
    try {
      await binding.downloadToFile(ref.ossKey, destination, integrity, bytes => {
        assertRemoteAttachmentWithinLimit(bytes);
        guardCheck();
      }, combinedSignal, guard);
    } finally { unsubAccess?.(); }
  };

  const parseRemote = (value: string): RemoteAttachment | null => {
    const operation = operations.getStore();
    const parsed = parseHostRemoteAttachmentRef(value, operation?.caller ?? getDeviceLinkInvokeContext());
    if (parsed && operation) ensureCallerAuthorized(operation);
    return parsed;
  };

  const readableHere = (ref: string): boolean => {
    try { return parseHostRemoteAttachmentRef(ref, operations.getStore()?.caller ?? null) !== null; }
    catch { return false; }
  };

  const captureIO = (): AttachmentNormalizerIO => {
    const operation = operations.getStore();
    if (!operation) throw new Error('Attachment operation is not bound to an account');
    const { owner, check } = operation;
    check();
    const scope = journal.captureMediaRefCompensationScope(`${owner.userId}:${owner.clientEpoch}`);
    const binding = resolveAttachmentTransfer(remotePort);
    const assertRemovalOwnerCurrent = () => {
      deps.assertCurrent();
      if (deps.getOwner() !== owner) throw new Error('Attachment owner changed');
    };
    return {
      imageCacheStore: images,
      cindyMediaBlobStore: blobs,
      cindyMediaLedger: {
        removeRefById: id => ledger.removeRefById(id, owner.client.drizzle),
      },
      ingestMedia: async params => {
        try {
          return await ingest.ingestMedia({ ...params, assertStillValid: check,
            refCompensationScope: scope }, owner.client.drizzle);
        } catch (error) {
          operation.error = error;
          throw error;
        }
      },
      materializeRemoteAttachment: async (ref, destination, integrity) => {
        const checkOrRecord = () => {
          if (operation.error) throw operation.error;
          try {
            ensureCallerAuthorized(operation);
            operation.check();
            if (!binding) throw unsupportedRemote();
            if (!binding.isCurrent()) {
              throw createIpcError('PRECONDITION_FAILED', 'Host remote attachment transfer retired');
            }
          } catch (cancelled) {
            operation.error = cancelled;
            throw cancelled;
          }
          if (operation.signal?.aborted && operation.signal.reason !== undefined) {
            operation.error = operation.signal.reason;
            throw operation.signal.reason;
          }
        };
        checkOrRecord();
        operation.remoteTransferAttempted = true;
        try {
          await downloadRemote(binding, ref, destination, integrity, operation.signal, checkOrRecord);
        } catch (error) {
          checkOrRecord();
          if (!operation.error) {
            operation.error = createRemoteAttachmentTransferError(error, normalizer.attachmentFailureReason(error));
          }
          throw error;
        }
        checkOrRecord();
      },
      removeRemote: async key => {
        if (!binding) return;
        await binding.removeRemote(key, assertRemovalOwnerCurrent);
      },
    };
  };
  const normalizer = createAttachmentNormalizer({
    getTempDir: deps.getTempDir ?? os.tmpdir,
    imageCacheStore: images,
    cindyMediaBlobStore: blobs,
    cindyMediaLedger: ledger,
    ingestMedia: ingest.ingestMedia,
    isRemoteAttachmentRef: (value): value is string => isAttachmentOssRef(value) || isPeerAttachmentRef(value),
    parseRemoteAttachmentRef: parseRemote,
    materializeRemoteAttachment: async (ref, destination, integrity) =>
      downloadRemote(resolveAttachmentTransfer(remotePort), ref, destination, integrity),
    removeRemote: async key => {
      const binding = resolveAttachmentTransfer(remotePort);
      if (binding) await binding.removeRemote(key);
    },
    captureIO,
    rejectAttachment: (cause, reason) => {
      const store = operations.getStore();
      if (store?.error) throw store.error;
      if (isPreservedHostAttachmentIpcError(cause)) throw cause;
      if (store?.remoteTransferAttempted) throwRemoteAttachmentTransferError(cause, reason);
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
    const operation: {
      owner: CurrentDbClientSnapshot;
      caller: DeviceLinkInvokeContext | null;
      signal?: AbortSignal;
      check(): void;
      checkCaller?: () => void;
      remoteTransferAttempted?: boolean;
      error?: unknown;
    } = {
      owner,
      caller: getDeviceLinkInvokeContext(),
      signal,
      check() {
        deps.assertCurrent();
        if (deps.getOwner() !== owner) throw new Error('Attachment owner changed');
        operation.checkCaller?.();
        checkAdmission();
      },
      error: undefined,
    };
    return operations.run(operation, async () => {
      operation.check();
      await (ready ??= normalizer.cleanupOrphanedTempAttachments({ currentOwner: processOwner }).catch(error => {
        log.warn('failed to clean orphaned temporary attachments', {
          error: describeSafeWin32Error(error),
        });
      }));
      operation.check();
      return fn(() => { operation.check(); if (operation.error) throw operation.error; });
    });
  }

  async function validateRef(ref: string, allowCleanedImage = false): Promise<boolean> {
    const operation = operations.getStore()!;
    operation.check();
    if (isRemoteRef(ref)) {
      parseHostRemoteAttachmentRef(ref, operation.caller);
      ensureCallerAuthorized(operation);
      operation.check();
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
      return operations.run({ owner, caller: getDeviceLinkInvokeContext(), check }, () =>
        normalizer.restoreQueuedAttachmentParts(id, receipts, check));
    },
    async materialize(id: string, item: AgentInputQueuedMessage, checkAdmission: () => void, signal?: AbortSignal, keepRemoteRefs?: ReadonlySet<string>) {
      return run(checkAdmission, async check => {
        await validateMessage(buildMakerUserMessage(item));
        for (const ref of normalizer.collectQueuedAttachmentRefs({ persistedContent: item.persistedContent })) {
          await validateRef(ref);
        }
        check();
        const result = await normalizer.materializeQueuedOssAttachmentsDeferred(id, item, {
          keepRemoteRefs: keepRemoteRefs && new Set([...keepRemoteRefs].filter(readableHere)),
        });
        try { check(); return result; }
        catch (error) { await result.cleanupBeforeAcceptance?.(); throw error; }
      }, signal);
    },
    async materializeDirectSend(id: string, message: UserMessage, sendOpts: unknown, checkAdmission: () => void, signal?: AbortSignal) {
      return run(checkAdmission, async check => {
        const replaySessionId = acceptedAttachmentReplay(sendOpts) === ACCEPTED_ATTACHMENT_REPLAY ? id : undefined;
        const validated = await validateMessage(message, replaySessionId);
        const persist = sendOpts && typeof sendOpts === 'object' && !Array.isArray(sendOpts)
          ? (sendOpts as { persistUserMessage?: unknown }).persistUserMessage : undefined;
        const persistedContent = persist && typeof persist === 'object' && !Array.isArray(persist)
          ? (persist as { content?: unknown }).content : undefined;
        if (typeof persistedContent === 'string') {
          for (const ref of normalizer.collectQueuedAttachmentRefs({ persistedContent })) await validateRef(ref, !!replaySessionId);
        }
        check();
        const result = await normalizer.materializeDirectSendOssAttachments(id, validated, sendOpts);
        try { check(); return result; }
        catch (error) { await result.cleanupBeforeAcceptance?.(); throw error; }
      }, signal);
    },
    async prepareUserMessage(id: string, message: UserMessage, replay?: typeof ACCEPTED_ATTACHMENT_REPLAY, signal?: AbortSignal) {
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
