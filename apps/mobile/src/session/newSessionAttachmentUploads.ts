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

/** Each completed slot is committed separately so retry resumes from the first missing file. */
export async function completeCreationAttachments(record: DurableOutboxRecord, deps: {
  current: (record: DurableOutboxRecord) => boolean;
  upload: (record: DurableOutboxRecord, source: DurableUpload) => Promise<RemoteSerializedAttachment>;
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
  for (const source of record.uploads) {
    if (!deps.current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
    const existing = record.item.attachmentSlots[source.slot];
    if (existing && !existing.path.startsWith('file://')) continue;
    let attachment: RemoteSerializedAttachment;
    try {
      attachment = await deps.upload(record, source);
    } catch (error) {
      if (deps.current(record)) await deps.update(record, { failedUploadSlot: source.slot });
      const key = attachmentUploadFailureKey(error);
      throw new Error(i18n.t('session.screen.fileUploadFailed', {
        name: source.name, reason: key ? i18n.t(key) : formatRemoteError(error),
      }));
    }
    try {
      if (!deps.current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
      record = await deps.update(record, { item: withDurableUpload(record, source.slot, attachment), failedUploadSlot: undefined });
    } catch (error) {
      deps.discard(record, [attachment]);
      throw error;
    }
  }
  if (!deps.current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
  return record.item.attachmentSlots.map(attachment => {
    if (!attachment || attachment.path.startsWith('file://')) throw new Error(i18n.t('session.outbox.restoreFailed'));
    return attachment;
  });
}
