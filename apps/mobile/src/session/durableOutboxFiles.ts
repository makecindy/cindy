import * as FileSystem from "expo-file-system/legacy";
import { Directory } from "expo-file-system";
import AsyncStorage from '@react-native-async-storage/async-storage';
import { BOT_GROUP_REJECTED_DRAFTS_PREFIX, DURABLE_OUTBOX_PREFIX, isLoadableOutboxRecord, type DurableOutboxRecord, type DurableUpload } from "./durableOutbox";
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

const runtime = globalThis as typeof globalThis & {
  __cindyOutboxStageInitialized?: boolean;
  __cindyOutboxFilesInitialized?: Promise<void>;
  __cindyActiveRejectedDraftFiles?: Map<string, number>;
  __cindyPendingDeleteRejectedDirs?: Set<string>;
};

function activeRejectedDraftFileCounts(): Map<string, number> {
  runtime.__cindyActiveRejectedDraftFiles ??= new Map<string, number>();
  return runtime.__cindyActiveRejectedDraftFiles;
}

function pendingDeleteRejectedDirs(): Set<string> {
  runtime.__cindyPendingDeleteRejectedDirs ??= new Set<string>();
  return runtime.__cindyPendingDeleteRejectedDirs;
}

function hasActiveRejectedFilesUnder(directory: string): boolean {
  for (const activeUri of activeRejectedDraftFileCounts().keys()) {
    if (activeUri.startsWith(directory)) return true;
  }
  return false;
}

export function acquireRejectedDraftFile(uri: string): void {
  if (!isRejectedDraftFileUri(uri)) return;
  const counts = activeRejectedDraftFileCounts();
  counts.set(uri, (counts.get(uri) ?? 0) + 1);
}

export function releaseRejectedDraftFile(uri: string): void {
  const counts = activeRejectedDraftFileCounts();
  const current = counts.get(uri) ?? 0;
  if (current <= 1) counts.delete(uri);
  else counts.set(uri, current - 1);
  if (counts.has(uri)) return;
  const pending = pendingDeleteRejectedDirs();
  for (const dir of [...pending]) {
    if (!uri.startsWith(dir) || hasActiveRejectedFilesUnder(dir)) continue;
    pending.delete(dir);
    void FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
  }
}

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
    const retainedRejected = new Set<string>();
    for (const key of keys.filter((key) => key.startsWith(BOT_GROUP_REJECTED_DRAFTS_PREFIX))) {
      const raw = await AsyncStorage.getItem(key);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') continue;
        const draft = entry as {
          accountId?: unknown;
          clientId?: unknown;
          pendingFiles?: Array<{ fileKey?: unknown }>;
          previewFileKeys?: Record<string, unknown>;
        };
        if (typeof draft.accountId !== 'string' || !draft.accountId || typeof draft.clientId !== 'string' || !draft.clientId) continue;
        if (Array.isArray(draft.pendingFiles)) {
          for (const file of draft.pendingFiles) {
            if (typeof file?.fileKey === 'string' && file.fileKey) {
              retainedRejected.add(rejectedDraftFileUri(draft.accountId, draft.clientId, file.fileKey));
            }
          }
        }
        if (draft.previewFileKeys && typeof draft.previewFileKeys === 'object') {
          for (const fileKey of Object.values(draft.previewFileKeys)) {
            if (typeof fileKey === 'string' && fileKey) {
              retainedRejected.add(rejectedDraftFileUri(draft.accountId, draft.clientId, fileKey));
            }
          }
        }
      }
    }
    const visitRejected = async (directory: string, depth: number): Promise<void> => {
      const info = await FileSystem.getInfoAsync(directory);
      if (!info.exists || !info.isDirectory) return;
      for (const name of await FileSystem.readDirectoryAsync(directory)) {
        if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) continue;
        const uri = directory + segment(name);
        if (depth < 2) await visitRejected(uri + '/', depth + 1);
        else if (!retainedRejected.has(uri) && !activeRejectedDraftFileCounts().has(uri)) {
          await FileSystem.deleteAsync(uri, { idempotent: true });
        }
      }
    };
    await visitRejected(`${FileSystem.documentDirectory}rejected-draft-files/`, 0);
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

function rejectedDraftDirectory(accountId: string, clientId: string): string {
  if (!FileSystem.documentDirectory) throw new Error('OUTBOX_STORAGE_UNAVAILABLE');
  return `${FileSystem.documentDirectory}rejected-draft-files/${segment(accountId)}/${segment(clientId)}/`;
}

export function isRejectedDraftFileUri(uri: string): boolean {
  if (!FileSystem.documentDirectory) return false;
  return uri.startsWith(`${FileSystem.documentDirectory}rejected-draft-files/`);
}

export function rejectedDraftFileUri(accountId: string, clientId: string, fileKey: string): string {
  return rejectedDraftDirectory(accountId, clientId) + segment(fileKey);
}

export async function retainRejectedDraftFile(
  accountId: string,
  clientId: string,
  fileKey: string,
  uri: string,
  size: number,
): Promise<string> {
  await initializeOutboxFiles();
  const directory = rejectedDraftDirectory(accountId, clientId);
  pendingDeleteRejectedDirs().delete(directory);
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  const target = rejectedDraftFileUri(accountId, clientId, fileKey);
  await copyRetainedBytes(uri, target, size);
  return target;
}

export async function removeRejectedDraftFiles(accountId: string, clientId: string): Promise<void> {
  if (!FileSystem.documentDirectory) return;
  const directory = rejectedDraftDirectory(accountId, clientId);
  if (hasActiveRejectedFilesUnder(directory)) {
    pendingDeleteRejectedDirs().add(directory);
    return;
  }
  pendingDeleteRejectedDirs().delete(directory);
  await FileSystem.deleteAsync(directory, { idempotent: true });
}
