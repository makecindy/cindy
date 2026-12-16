import * as FileSystem from "expo-file-system/legacy";
import { Directory } from "expo-file-system";
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DURABLE_OUTBOX_PREFIX, isLoadableOutboxRecord, type DurableOutboxRecord, type DurableUpload } from "./durableOutbox";
import type { RemoteSerializedAttachment } from './types';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { localDraftAttachment, readSyncedComposerDraftSync } from './syncedComposerDraftStore';
import { confirmsDraftUpload } from './rewindDraftUploads';
import type { MobileLocalAttachmentUploadCandidate } from "./mobileLocalAttachmentUpload";
import { isAttachmentOssRef } from './attachmentOssRef';
import { isPeerAttachmentRef } from '@cindy/device-link';
import { sanitizeAnnotationRegions, summarizeAnnotationRegions } from '@cindy/maker-shared/image-annotation';

export function outboxAttachmentNeedsLocalBytes(attachment: { path: string }): boolean {
  return isAttachmentOssRef(attachment.path) || isPeerAttachmentRef(attachment.path);
}

function segment(value: string): string {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}
export function durableOutboxDirectory(
  record: Pick<DurableOutboxRecord, "accountId" | "deviceId" | "item" | "storageSessionId">,
): string {
  if (!FileSystem.documentDirectory)
    throw new Error("OUTBOX_STORAGE_UNAVAILABLE");
  const deviceSegment = record.deviceId || "__chat__";
  return `${FileSystem.documentDirectory}message-outbox/${[record.accountId, deviceSegment, record.storageSessionId ?? record.item.sessionId, record.item.clientId].map(segment).join("/")}/`;
}
export function durableOutboxUploadUri(
  record: DurableOutboxRecord,
  upload: DurableUpload,
): string {
  if (!/^slot-\d+(?:-[a-z0-9]+)?\.[a-z0-9]{1,12}$/.test(upload.fileName))
    throw new Error("OUTBOX_FILE_INVALID");
  return durableOutboxDirectory(record) + upload.fileName;
}
type RetainSource = MobileLocalAttachmentUploadCandidate &
  Partial<Pick<DurableUpload, "annotated" | "annotationRegions">>;

function annotationFieldsFor(
  source: RetainSource,
): Pick<DurableUpload, "annotated" | "annotationRegions"> {
  if (source.annotation) {
    if (source.annotation.baseAnnotated) return { annotated: true };
    const regions = summarizeAnnotationRegions(source.annotation.strokes);
    return { annotated: true, ...(regions.length > 0 ? { annotationRegions: regions } : {}) };
  }
  if (source.annotated !== true) return {};
  const regions = sanitizeAnnotationRegions(source.annotationRegions);
  return { annotated: true, ...(regions ? { annotationRegions: regions } : {}) };
}

export async function retainOutboxFile(
  record: DurableOutboxRecord,
  slot: number,
  source: RetainSource,
): Promise<DurableUpload> {
  await initializeOutboxFiles();
  const extension =
    source.name.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase() ?? "bin";
  const upload: DurableUpload = {
    slot,
    fileName: `slot-${slot}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.${extension}`,
    name: source.name,
    mimeType: source.mimeType,
    kind: source.kind,
    size: source.size,
    ...annotationFieldsFor(source),
  };
  await FileSystem.makeDirectoryAsync(durableOutboxDirectory(record), {
    intermediates: true,
  });
  const target = durableOutboxUploadUri(record, upload);
  return { ...upload, size: await copyRetainedBytes(source.uri, target, source.size) };
}

export async function retainComposerUploads(
  record: DurableOutboxRecord,
  getSource: (id: string) => MobileLocalAttachmentUploadCandidate | undefined,
  missing: () => Error,
) {
  const { deviceId, item, accountId } = record;
  const { sessionId, attachmentSlots } = item;
  const owner = getMobileAuthOwner();
  if (owner.accountKey !== accountId) throw missing();
  const slots = [...attachmentSlots];
  const slotMeta = [...item.slotMeta];
  function applyConfirmedUpload(slot: number, file: RemoteSerializedAttachment) {
    if (!isMobileAuthOwnerCurrent(owner) || !record.draftHandoff?.replacementIds?.includes(file.id)) return false;
    const draft = readSyncedComposerDraftSync(deviceId, sessionId);
    if (!draft?.skippedHostAttachmentIds?.length) return false;
    const confirmed = draft.attachments.find(item => confirmsDraftUpload(file, item));
    const path = file.category === 'image' ? confirmed?.mediaUrl : confirmed?.stagedPath;
    if (!path) return false;
    slots[slot] = { ...file, path, url: file.category === 'image' ? path : undefined };
    slotMeta[slot] = { ...slotMeta[slot], previewUri: null };
    return true;
  }
  for (const [slot, file] of attachmentSlots.entries()) {
    if (!file) continue;
    if (!isMobileAuthOwnerCurrent(owner)) throw missing();
    const local = localDraftAttachment(deviceId, sessionId, file.id);
    if (local) {
      if (local.size !== file.size || local.name !== file.name || (file.path.startsWith('file:') && file.path !== local.path)) throw missing();
      const upload = await retainOutboxFile(record, slot, {
        ...local, uri: local.path, kind: local.category === 'image' ? 'image' : 'file',
      }).catch(error => {
        if (!applyConfirmedUpload(slot, file)) throw error;
      });
      if (!upload) continue;
      record.uploads.push(upload);
      slots[slot] = null;
      slotMeta[slot] = { kind: upload.kind, name: upload.name,
        previewUri: upload.kind === 'image' ? durableOutboxUploadUri(record, upload) : null };
      continue;
    }
    const source = getSource(file.id);
    if (source) record.uploads.push(await retainOutboxFile(record, slot, source));
    else if ((file.path.startsWith('file:') || outboxAttachmentNeedsLocalBytes(file)) && !applyConfirmedUpload(slot, file)) throw missing();
  }
  record.item = { ...item, attachmentSlots: slots, slotMeta };
}

const runtime = globalThis as typeof globalThis & {
  __cindyOutboxStageInitialized?: boolean;
  __cindyOutboxFilesInitialized?: Promise<void>;
};

export function initializeOutboxFiles(): Promise<void> {
  if (runtime.__cindyOutboxFilesInitialized) return runtime.__cindyOutboxFilesInitialized;
  const pending = (async () => {
    if (!FileSystem.documentDirectory) throw new Error('OUTBOX_STORAGE_UNAVAILABLE');
    const root = `${FileSystem.documentDirectory}message-outbox/`;
    const retained = new Set<string>();
    const keys = await AsyncStorage.getAllKeys();
    for (const key of keys.filter((key) => key.startsWith(DURABLE_OUTBOX_PREFIX))) {
      const raw = await AsyncStorage.getItem(key);
      if (raw === null) continue;
      const record = JSON.parse(raw) as DurableOutboxRecord;
      if (record?.deviceId === '' && record.accountId
        && isLoadableOutboxRecord(record, record.accountId, key)) {
        for (const upload of record.uploads) retained.add(durableOutboxUploadUri(record, upload));
        continue;
      }
      if (record.version !== 1 || !record.accountId || !record.deviceId
        || !record.item?.sessionId || !record.item.clientId || !Array.isArray(record.uploads)) {
        throw new Error('OUTBOX_STORAGE_INVALID');
      }
      for (const upload of record.uploads) retained.add(durableOutboxUploadUri(record, upload));
    }
    const visit = async (directory: string, depth: number): Promise<void> => {
      const info = await FileSystem.getInfoAsync(directory);
      if (!info.exists || !info.isDirectory) return;
      for (const name of await FileSystem.readDirectoryAsync(directory)) {
        if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) continue;
        const uri = directory + (depth < 4 ? segment(name) : encodeURIComponent(name));
        if (depth < 4) await visit(uri + '/', depth + 1);
        else if (/^slot-\d+(?:-[a-z0-9]+)?\.[a-z0-9]{1,12}$/.test(name) && !retained.has(uri)) {
          await FileSystem.deleteAsync(uri, { idempotent: true });
        }
      }
    };
    await visit(root, 0);
  })();
  runtime.__cindyOutboxFilesInitialized = pending;
  void pending.catch(() => {
    if (runtime.__cindyOutboxFilesInitialized === pending) delete runtime.__cindyOutboxFilesInitialized;
  });
  return pending;
}
export function initializeComposerAttachmentStage(): void {
  if (runtime.__cindyOutboxStageInitialized) return;
  if (!FileSystem.documentDirectory) throw new Error('OUTBOX_STORAGE_UNAVAILABLE');
  const directory = new Directory(`${FileSystem.documentDirectory}outbox-attachment-stage/`);
  if (directory.exists) directory.delete();
  runtime.__cindyOutboxStageInitialized = true;
}

export async function retainComposerAttachmentFile(owner: string, attachmentId: string, uri: string, size: number): Promise<string> {
  if (!FileSystem.documentDirectory) throw new Error('OUTBOX_STORAGE_UNAVAILABLE');
  initializeComposerAttachmentStage();
  const directory = `${FileSystem.documentDirectory}outbox-attachment-stage/${segment(owner)}/`;
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  const target = directory + segment(attachmentId);
  await copyRetainedBytes(uri, target, size);
  return target;
}

async function copyRetainedBytes(uri: string, target: string, size: number): Promise<number> {
  try {
    await FileSystem.copyAsync({ from: uri, to: target });
    const stat = await FileSystem.getInfoAsync(target);
    if (
      !stat.exists ||
      stat.isDirectory ||
      stat.size <= 0 ||
      (size > 0 && stat.size !== size)
    ) {
      throw new Error("OUTBOX_FILE_COPY_FAILED");
    }
    return stat.size;
  } catch (error) {
    await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => undefined);
    throw error;
  }
}
export async function removeRetainedOutboxFiles(record: DurableOutboxRecord): Promise<void> {
  await Promise.all(record.uploads.map((upload) =>
    FileSystem.deleteAsync(durableOutboxUploadUri(record, upload), { idempotent: true }),
  ));
}
export async function removeOutboxFiles(
  record: DurableOutboxRecord,
): Promise<void> {
  await FileSystem.deleteAsync(durableOutboxDirectory(record), {
    idempotent: true,
  });
}
