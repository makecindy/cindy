import { beginOutboxUpload } from '@/session/outboxUploadProgress';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { attachmentFailureDiagnostic, attachmentFailureMessage } from './attachmentUploadFailure';
import type { DurableOutboxRecord, DurableUpload, DurableUploadPendingTransfer } from './durableOutbox';
import { matchesPendingOssUpload, persistDurableUploadResult } from './durableOutbox';
import { finishDurableUploadTransfer } from './durableOutboxUpload';
import { durableOutboxUploadUri } from './durableOutboxFiles';
import { claimAdoptedInFlightUpload, outboxUploadAdoptionKey } from './inFlightUploadAdoption';
import { discardMobileUploadedAttachment, uploadMobileAttachmentFromFile, type MobileAttachmentOssPendingTransfer } from './mobileAttachmentUpload';
import { categorizeMobileAttachment, extractRemoteFileExt, mimeTypeForMobileAttachment } from './attachments';
import type { RemoteSerializedAttachment } from './types';
import type { MobileAttachmentHandoff, MobileAttachmentHandoffReleaseOptions, PreparedOutboxAttachment } from './mobileLocalAttachmentUpload';
import { recordMediaUploadFailureDiagnostic } from '@/debug/structuredDiagnosticEvents';
import type { UploadFailurePoint } from '@/debug/uploadFailureEvidence';

export async function handoffNewSessionAttachments<T>(
  begin: () => Promise<MobileAttachmentHandoff>,
  signal: AbortSignal,
  save: (sources: PreparedOutboxAttachment[]) => Promise<T>,
  finishPickerUpload?: Parameters<MobileAttachmentHandoff['finishPickerUploads']>[0],
  adoptForSaved?: (saved: T) => MobileAttachmentHandoffReleaseOptions['adopt'] | undefined,
): Promise<T> {
  const handoff = await begin();
  let committed = false;
  let adopt: MobileAttachmentHandoffReleaseOptions['adopt'] | undefined;
  let cancelPreparation: (() => void) | undefined;
  try {
    if (signal.aborted) throw new Error('OUTBOX_OWNER_CHANGED');
    const cancelled = new Promise<never>((_, reject) => {
      cancelPreparation = () => reject(new Error('OUTBOX_OWNER_CHANGED'));
      signal.addEventListener('abort', cancelPreparation);
    });
    const preparing = finishPickerUpload
      ? handoff.finishPickerUploads(finishPickerUpload).then(() => [])
      : handoff.prepare();
    const sources = await Promise.race([preparing, cancelled]);
    if (signal.aborted) throw new Error('OUTBOX_OWNER_CHANGED');
    const saved = await save(sources);
    committed = true;
    adopt = adoptForSaved?.(saved);
    return saved;
  } finally {
    if (cancelPreparation) signal.removeEventListener('abort', cancelPreparation);
    handoff.release(committed, adopt ? { adopt } : undefined);
  }
}

export function creationEditorAttachments(record: DurableOutboxRecord): RemoteSerializedAttachment[] {
  return record.item.attachmentSlots.flatMap((_, slot) => creationEditorAttachment(record, slot) ?? []);
}

export function creationEditorAttachment(record: DurableOutboxRecord, slot: number): RemoteSerializedAttachment | null {
  const attachment = record.item.attachmentSlots[slot];
  if (attachment) return attachment;
  const upload = record.uploads.find(u => u.slot === slot);
  if (!upload) return null;
  const path = durableOutboxUploadUri(record, upload);
  const ext = extractRemoteFileExt(upload.name);
  const category = upload.kind === 'image' ? 'image' : categorizeMobileAttachment(upload.name);
  return { id: `${record.item.clientId}-${upload.fileName}`, path, name: upload.name, ext, category,
    ...(category === 'image' ? { url: path } : {}), size: upload.size,
    mimeType: upload.mimeType ?? mimeTypeForMobileAttachment(ext, category),
    annotated: upload.annotated, annotationRegions: upload.annotationRegions };
}

export async function uploadRetainedAttachment(
  record: DurableOutboxRecord,
  upload: DurableUpload,
  getToken: () => Promise<string | null>,
  isCurrent: () => boolean,
  signal?: AbortSignal,
  onPendingTransfer?: (transfer: DurableUploadPendingTransfer | null) => Promise<void> | void,
  at: UploadFailurePoint = { phase: 'upload' },
) {
  const applyAnnotation = (attachment: RemoteSerializedAttachment) =>
    upload.annotated
      ? { ...attachment, annotated: true, ...(upload.annotationRegions?.length ? { annotationRegions: upload.annotationRegions } : {}) }
      : attachment;
  const key = outboxUploadAdoptionKey(record, upload.slot);
  const adopted = claimAdoptedInFlightUpload(key);
  if (adopted) {
    const onAbort = () => adopted.abort();
    if (signal?.aborted) adopted.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const attachment = await adopted.promise;
      if (!isCurrent()) {
        adopted.discard(attachment);
        throw new Error('OUTBOX_OWNER_CHANGED');
      }
      return applyAnnotation(attachment);
    } catch (error) {
      if (!isCurrent() || signal?.aborted) throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  at.phase = 'token';
  const token = await getToken();
  at.phase = 'source';
  if (!isCurrent()) throw new Error('OUTBOX_OWNER_CHANGED');
  let ossPendingTransfer: MobileAttachmentOssPendingTransfer | undefined = upload.pendingTransfer?.kind === 'oss'
    ? { ...upload.pendingTransfer, kind: 'oss' }
    : undefined;
  const progress = beginOutboxUpload(key, signal);
  const attachment = await uploadMobileAttachmentFromFile(upload, durableOutboxUploadUri(record, upload), {
    token,
    at,
    deviceId: record.deviceId,
    sharedTaskId: parseSharedTaskPeer(record.deviceId)?.sharedTaskId,
    isActive: isCurrent,
    signal,
    onProgress: progress.onProgress,
    restartProgress: progress.restartProgress,
    ...(ossPendingTransfer ? { pendingTransfer: ossPendingTransfer } : {}),
    ...(onPendingTransfer
      ? {
          onPendingTransfer: async (transfer) => {
            await onPendingTransfer(transfer ? { ...transfer, mimeType: transfer.mimeType ?? 'application/octet-stream' } : null);
            ossPendingTransfer = transfer ?? undefined;
          },
        }
      : {}),
  }).finally(progress.finish);
  if (!isCurrent()) {
    if (!matchesPendingOssUpload(ossPendingTransfer, attachment)) {
      discardMobileUploadedAttachment(attachment, { getToken: async () => token });
    }
    throw new Error('OUTBOX_OWNER_CHANGED');
  }
  return applyAnnotation(attachment);
}

const MAX_CONCURRENT_CREATION_UPLOADS = 3;

export async function completeCreationAttachments(record: DurableOutboxRecord, deps: {
  current: (record: DurableOutboxRecord) => boolean;
  isUploadCurrent?: () => boolean;
  upload: (
    record: DurableOutboxRecord,
    source: DurableUpload,
    isCurrent: () => boolean,
    at: UploadFailurePoint,
  ) => Promise<RemoteSerializedAttachment>;
  update: (record: DurableOutboxRecord, patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>;
  discard: (record: DurableOutboxRecord, attachments: RemoteSerializedAttachment[]) => void;
}): Promise<RemoteSerializedAttachment[]> {
  if (record.refreshUploads) {
    if (!deps.current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
    const slots = new Set(record.uploads.map(u => u.slot));
    const superseded = record.item.attachmentSlots.filter((attachment, slot): attachment is RemoteSerializedAttachment =>
      attachment !== null && !attachment.path.startsWith('file://') && slots.has(slot));
    record = await deps.update(record, { refreshUploads: false, item: { ...record.item,
      attachmentSlots: record.item.attachmentSlots.map((attachment, slot) => slots.has(slot) ? null : attachment) } });
    deps.discard(record, superseded);
  }
  const pendingUploads = record.uploads.filter((source) => {
    const existing = record.item.attachmentSlots[source.slot];
    return !existing || existing.path.startsWith('file://');
  });
  if (pendingUploads.length > 0) {
    let nextIndex = 0;
    let firstFailure: unknown = null;
    let recordedFailedSlot = false;
    let updatingRecord = false;
    let writeChain: Promise<void> = Promise.resolve();
    const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
      const next = writeChain.then(op, op);
      writeChain = next.catch(() => undefined);
      return next;
    };
    const isRecordCurrent = () => deps.current(record);
    const isUploadCurrent = () =>
      deps.isUploadCurrent ? deps.isUploadCurrent() : (updatingRecord || isRecordCurrent());
    const worker = async (): Promise<void> => {
      while (true) {
        if (firstFailure !== null || !isUploadCurrent()) return;
        const index = nextIndex++;
        if (index >= pendingUploads.length) return;
        const source = pendingUploads[index]!;
        let attachment: RemoteSerializedAttachment;
        const at: UploadFailurePoint = { phase: 'upload' };
        try {
          attachment = await deps.upload(record, source, isUploadCurrent, at);
        } catch (error) {
          const isOwnerChanged =
            error instanceof Error &&
            (error.message === 'OUTBOX_OWNER_CHANGED' || error.message === 'AGENT_NET_OWNER_CHANGED');
          if (isOwnerChanged) {
            if (firstFailure === null) firstFailure = new Error('OUTBOX_OWNER_CHANGED');
            return;
          }
          const diagnostic = attachmentFailureDiagnostic(error, (key) => i18n.t(key));
          if (diagnostic.report && isUploadCurrent()) {
            recordMediaUploadFailureDiagnostic({
              error: diagnostic.error,
              uploadKind: source.kind,
              mimeType: source.mimeType,
              sizeBytes: source.size,
              stage: 'outbox',
              at,
            });
          }
          const formatted = new Error(i18n.t('session.screen.fileUploadFailed', {
            name: source.name, reason: attachmentFailureMessage(error, (key) => i18n.t(key)),
          })) as Error & { code?: unknown; retryable?: boolean; cause?: unknown };
          if (error && typeof error === 'object') {
            if ('code' in error && (error as { code?: unknown }).code !== undefined) {
              formatted.code = (error as { code?: unknown }).code;
            }
            if ('retryable' in error && (error as { retryable?: unknown }).retryable === true) {
              formatted.retryable = true;
            }
          }
          formatted.cause = error;
          if (firstFailure === null) firstFailure = formatted;
          await enqueueWrite(async () => {
            if (isRecordCurrent() && !recordedFailedSlot) {
              recordedFailedSlot = true;
              updatingRecord = true;
              try {
                record = await deps.update(record, { failedUploadSlot: source.slot });
              } finally {
                updatingRecord = false;
              }
            }
          }).catch(() => undefined);
          return;
        }
        await enqueueWrite(async () => {
          const pending = record.uploads.find(entry => entry.slot === source.slot)?.pendingTransfer;
          if (!isRecordCurrent()) {
            if (!matchesPendingOssUpload(pending, attachment)) deps.discard(record, [attachment]);
            if (firstFailure === null) firstFailure = new Error('OUTBOX_OWNER_CHANGED');
            return;
          }
          updatingRecord = true;
          try {
            record = await persistDurableUploadResult(record, source.slot, attachment, patch => deps.update(record, {
              ...patch,
              ...(!recordedFailedSlot ? { failedUploadSlot: undefined } : {}),
            }), finishDurableUploadTransfer);
          } catch (error) {
            if (!matchesPendingOssUpload(pending, attachment)) deps.discard(record, [attachment]);
            if (firstFailure === null) firstFailure = error;
          } finally {
            updatingRecord = false;
          }
        });
      }
    };
    const workerCount = Math.min(MAX_CONCURRENT_CREATION_UPLOADS, pendingUploads.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    await writeChain;
    if (!deps.current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
    if (firstFailure !== null) throw firstFailure;
  }
  if (!deps.current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
  return record.item.attachmentSlots.map(attachment => {
    if (!attachment || attachment.path.startsWith('file://')) throw new Error(i18n.t('session.outbox.restoreFailed'));
    return attachment;
  });
}
