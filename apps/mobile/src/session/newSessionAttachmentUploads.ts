import { parseSharedTaskPeer } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { attachmentUploadFailureKey } from './attachmentUploadFailure';
import type { DurableOutboxRecord, DurableUpload } from './durableOutbox';
import { withDurableUpload } from './durableOutbox';
import { durableOutboxUploadUri } from './durableOutboxFiles';
import { discardMobileUploadedAttachment, uploadMobileAttachmentFromFile } from './mobileAttachmentUpload';
import { categorizeMobileAttachment, extractRemoteFileExt, mimeTypeForMobileAttachment } from './attachments';
import type { RemoteSerializedAttachment } from './types';
import type { MobileAttachmentHandoff, PreparedOutboxAttachment } from './mobileLocalAttachmentUpload';

/** The picker owns its source until retention commits. Cancellation can interrupt local preparation,
 * while a native copy that already started keeps its lease until it finishes or rolls back. */
export async function handoffNewSessionAttachments<T>(
  begin: () => Promise<MobileAttachmentHandoff>,
  signal: AbortSignal,
  save: (sources: PreparedOutboxAttachment[]) => Promise<T>,
  finishPickerUpload?: Parameters<MobileAttachmentHandoff['finishPickerUploads']>[0],
): Promise<T> {
  const handoff = await begin();
  let committed = false;
  let cancelPreparation: (() => void) | undefined;
  try {
    if (signal.aborted) throw new Error('OUTBOX_OWNER_CHANGED');
    const cancelled = new Promise<never>((_, reject) => {
      cancelPreparation = () => reject(new Error('OUTBOX_OWNER_CHANGED'));
      signal.addEventListener('abort', cancelPreparation);
    });
    // The online-only Plan path keeps its original PUTs, including individual preparation failures.
    const preparing = finishPickerUpload
      ? handoff.finishPickerUploads(finishPickerUpload).then(() => [])
      : handoff.prepare();
    const sources = await Promise.race([preparing, cancelled]);
    if (signal.aborted) throw new Error('OUTBOX_OWNER_CHANGED');
    const saved = await save(sources);
    committed = true;
    return saved;
  } finally {
    if (cancelPreparation) signal.removeEventListener('abort', cancelPreparation);
    handoff.release(committed);
  }
}

/** A local-only reference is for the editor. Delivery must replace it before host creation. */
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

export async function uploadRetainedAttachment(record: DurableOutboxRecord, upload: DurableUpload,
  getToken: () => Promise<string | null>, isCurrent: () => boolean, signal?: AbortSignal) {
  const token = await getToken();
  if (!isCurrent()) throw new Error('OUTBOX_OWNER_CHANGED');
  const attachment = await uploadMobileAttachmentFromFile(upload, durableOutboxUploadUri(record, upload), {
    token, deviceId: record.deviceId, sharedTaskId: parseSharedTaskPeer(record.deviceId)?.sharedTaskId,
    isActive: isCurrent, signal,
  });
  if (!isCurrent()) {
    discardMobileUploadedAttachment(attachment, { getToken: async () => token });
    throw new Error('OUTBOX_OWNER_CHANGED');
  }
  return upload.annotated
    ? { ...attachment, annotated: true, ...(upload.annotationRegions?.length ? { annotationRegions: upload.annotationRegions } : {}) }
    : attachment;
}

const MAX_CONCURRENT_CREATION_UPLOADS = 3;

/** Each completed slot is committed separately so retry resumes from the first missing file. */
export async function completeCreationAttachments(record: DurableOutboxRecord, deps: {
  current: (record: DurableOutboxRecord) => boolean;
  /**
   * Optional batch-identity liveness check for concurrent uploads while a sibling
   * slot commit advances the durable outbox record reference. Falls back to
   * tolerating our own in-flight `deps.update` window before strict CAS checks.
   */
  isUploadCurrent?: () => boolean;
  upload: (
    record: DurableOutboxRecord,
    source: DurableUpload,
    isCurrent: () => boolean,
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
    // Serialize every durable outbox write through the latest record reference so
    // parallel uploads never race or drop completed slots.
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
        try {
          attachment = await deps.upload(record, source, isUploadCurrent);
        } catch (error) {
          const isOwnerChanged =
            error instanceof Error &&
            (error.message === 'OUTBOX_OWNER_CHANGED' || error.message === 'AGENT_NET_OWNER_CHANGED');
          if (isOwnerChanged) {
            if (firstFailure === null) firstFailure = new Error('OUTBOX_OWNER_CHANGED');
            return;
          }
          const key = attachmentUploadFailureKey(error);
          const formatted = new Error(i18n.t('session.screen.fileUploadFailed', {
            name: source.name, reason: key ? i18n.t(key) : formatRemoteError(error),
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
          if (!isRecordCurrent()) {
            deps.discard(record, [attachment]);
            if (firstFailure === null) firstFailure = new Error('OUTBOX_OWNER_CHANGED');
            return;
          }
          updatingRecord = true;
          try {
            record = await deps.update(record, {
              item: withDurableUpload(record, source.slot, attachment),
              ...(!recordedFailedSlot ? { failedUploadSlot: undefined } : {}),
            });
          } catch (error) {
            deps.discard(record, [attachment]);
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
