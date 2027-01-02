import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_BROWSER_COMMENT_MAX_EDITABLE_TEXT_LENGTH,
  COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PAGE_URL_LENGTH,
  COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PROVENANCE_LENGTH,
  COMPOSER_DRAFT_BROWSER_COMMENT_MAX_ROLE_LENGTH,
  COMPOSER_DRAFT_BROWSER_COMMENT_MAX_SELECTOR_LENGTH,
  COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MAX_BROWSER_COMMENTS,
  COMPOSER_DRAFT_MAX_BROWSER_COMMENTS_BYTES,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  createComposerDraftUnsupportedPeers,
  isScopedPeer,
  isValidComposerDraftBlobUrl,
  isValidComposerDraftSessionKey,
  parseComposerDraftAnnotationImageSize,
  parseComposerDraftAnnotationStrokes,
  parseComposerDraftBrowserComment,
  parseComposerDraftChangedEvent,
  parseComposerDraftGetResult,
  parseComposerDraftMutateResult,
  shouldPreuploadComposerDraftAttachment,
  utf16ByteLength,
  type ComposerDraftAttachment,
  type ComposerDraftAttachmentCategory,
  type ComposerDraftAttachmentInput,
  type ComposerDraftBrowserComment,
  type ComposerDraftChangedEvent,
  type ComposerDraftClearReason,
  type ComposerDraftGetResult,
  type ComposerDraftListResult,
  type ComposerDraftMutateResult,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import {
  NEW_MAKER_DRAFT_KEY,
  parseRemoteNewMakerDraftKey,
  remoteNewMakerDraftKey,
} from '@/features/cc-agent/newMakerDraftKeys';
import {
  clearMigratedComposerDraft,
  captureLocalComposerDraftStaging,
  captureRemoteSnapshotVersion,
  matchesRemoteSnapshotVersion,
  readMissingHostDrafts,
  updateMissingHostDraft,
  isPersistableComposerDraftSessionId,
  isRemoteComposerDraftPersisted,
  readPersistedComposerDrafts,
  readPersistedRemoteComposerDrafts,
  removePersistedRemoteComposerDraft,
  writePersistedComposerDraft,
  writePersistedLocalComposerDraftReplay,
  writePersistedRemoteComposerDraft,
  type PersistedComposerDraft,
  type PersistedLocalClearBaseline,
  type PersistedLocalComposerDraftPendingClear,
  type PersistedRemoteComposerDraftEntry,
  type PersistedRemoteComposerDraftPendingClear,
  type PersistedRemoteComposerDraftSnapshot,
  type PersistedSupersededRemoteSnapshot,
} from '@/lib/composerDraftPersistence';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
  tiptapDocHasContent,
} from '@/lib/composerListDocument';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { AttachedFile, FileCategory } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';
import { readSessionBatch } from '@/lib/sessionBatchRead';
import { SESSION_READ_BATCH_LIMIT } from '../../shared/sessionRead';
import { isRemoteMaterializationValid } from '@/lib/messageAttachmentPayload';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushStampCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { isRemoteMediaUrl, rewriteToRemoteMedia } from '../../shared/remoteMediaUrl';
import { extractIpcError, extractRemoteOptionalReadMiss } from '../../shared/ipcError';

const log = createLogger('composerDraftSyncBridge');

function usesDesktopDraftOwnerStamp(): boolean {
  return typeof window.electronAPI?.hostClientMode === 'boolean';
}

function captureLocalDraftOwner(ownerId: string): DataOwnerGeneration | undefined {
  if (!usesDesktopDraftOwnerStamp()) return undefined;
  const owner = getDataOwnerGeneration();
  return owner.dataOwnerId === ownerId ? owner : undefined;
}

function invokeLocalDraftMutation(
  api: NonNullable<NonNullable<Window['electronAPI']>['composerDraft']>,
  mutation: ComposerDraftMutation,
  owner: DataOwnerGeneration | undefined,
) {
  if (!usesDesktopDraftOwnerStamp()) return api.mutate(mutation);
  if (!owner || !isDataOwnerGenerationCurrent(owner)) return null;
  return api.mutate(mutation, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
}

export const IME_COMMIT_SETTLE_MS = 50;

function isDraftSyncPeer(deviceId: string | null | undefined): deviceId is string {
  return typeof deviceId === 'string' && deviceId.length > 0 && !isScopedPeer(deviceId);
}

export type DraftSyncTarget =
  | { kind: 'local'; sessionKey: string }
  | { kind: 'remote'; deviceId: string; sessionKey: string };

export interface DraftSyncAdapter {
  beginLocalImageAdd?: (localKey: string, id: string, url: string | null, knownIds: Iterable<string>) => { url?: string; confirm: () => void } | undefined;
  migrateLocalImageUrl?: (localKey: string, id: string, info: { fromUrl: string; toUrl: string; ext: string; mimeType: string; size: number; knownIds: Iterable<string> }) => AttachedFile | null;
  observeLocalImage?: (localKey: string, incoming: AttachedFile) => (() => void) | undefined;
  getActiveOwnerId: () => string | null;
  getOwnerPrefix: () => string;
  getDraftSnapshot: (localKey: string) => {
    text: JSONContent | null;
    attachments: AttachedFile[];
    browserComments?: BrowserCommentDraftItem[];
    hasPendingLocalTextTimer: boolean;
  };
  flushEditor: (localKey: string) => void;
  applySyncedState: (
    localKey: string,
    update: {
      op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment' | 'clear';
      text?: JSONContent | null;
      attachments?: AttachedFile[];
      browserComments?: BrowserCommentDraftItem[];
      preserveLocalOnlyAttachments?: boolean;
      unconfirmedLocalAttachmentIds?: ReadonlySet<string>;
      preserveLocalAnnotationIds?: ReadonlySet<string>;
      hostAuthoritativeAnnotationIds?: ReadonlySet<string>;
      targetDeviceId?: string;
    },
  ) => void;
  tagAttachmentMaterialized: (
    localKey: string,
    attachmentId: string,
    info: {
      deviceId: string;
      mediaUrl?: string;
      stagedPath?: string;
      sourceUrl?: string;
      sourcePath?: string;
    },
  ) => void;
  isKnownLocalSession?: (sessionId: string) => boolean;
  resolveRemoteSessionDeviceId?: (sessionId: string) => string | null;
}

interface PendingRemoteClearEntry {
  ownerId: string;
  localKey: string;
  deviceId: string;
  sessionKey: string;
  reason: ComposerDraftClearReason;
  baseRevision?: number;
  clearedAt: number;
  gestureAt?: number;
  hadSyncedDraft?: boolean;
  attempted?: boolean;
  latestRecord?: ComposerDraftRecord;
  pushedClearRevision?: number;
  pushedClearedAt?: number;
  request?: Promise<boolean>;
}

interface DirtyRemoteTextEntry {
  ownerId: string;
  localKey: string;
  deviceId: string;
  sessionKey: string;
  textDoc: JSONContent | null;
  plain: string;
  richKey: string;
  updatedAt: number;
  gestureAt?: number;
  baseRevision?: number;
  version?: number;
}

type DraftTextWrite = Pick<
  DirtyRemoteTextEntry,
  'textDoc' | 'plain' | 'richKey' | 'updatedAt' | 'gestureAt' | 'baseRevision' | 'version'
>;
type DraftTextIdentity = Pick<DraftTextWrite, 'plain' | 'richKey'>;

function matchesDraftText(left: DraftTextIdentity | undefined, right: DraftTextIdentity): boolean {
  return left?.plain === right.plain && left.richKey === right.richKey;
}

function matchesDirtyRemoteVersion(
  left: DirtyRemoteTextEntry | undefined,
  right: DraftTextWrite,
): boolean {
  return matchesDraftText(left, right) &&
    left?.updatedAt === right.updatedAt &&
    left?.gestureAt === right.gestureAt &&
    left?.version === right.version;
}

export interface RemoteDraftDevicePresence {
  deviceId: string;
  online: boolean;
  appVersion?: string | null;
}

interface RemoteDraftPeerState {
  online?: boolean;
  appVersion?: string;
  epoch: number;
  capabilityEpoch: number;
  acceptedCalls: number;
  refusedEpoch?: number;
  linkScopedRefusal?: boolean;
  refreshOwed?: boolean;
  routineRetryAt?: number;
}

type RemoteDraftPeerMark = Pick<RemoteDraftPeerState, 'epoch' | 'capabilityEpoch' | 'acceptedCalls'>;

const REMOTE_DRAFT_ROUTINE_RETRY_MS = 30_000;
const REMOTE_DRAFT_MAX_TRACKED_PEERS = 256;

type RemoteDraftFlushRequest = 'pending' | 'refresh';

interface RemoteDraftDeviceFlush {
  nextRequest: RemoteDraftFlushRequest | null;
  done: Promise<void>;
}

interface PendingRemoteRemoval {
  awaitingLateAdd: boolean;
  inFlight?: boolean;
  landedRevision?: number;
  addedBack?: 'shown' | 'hidden';
}

interface DroppedAnnotations {
  annotations: string;
  capabilityEpoch: number;
  recordedAt: number;
  revision: number;
}

interface AnnotationWrite {
  sentAt: number;
  annotations: string;
}

interface DirtyAnnotations {
  sent: Set<AnnotationWrite>;
  dropped?: DroppedAnnotations;
}

interface SyncedAttachment {
  signature: string;
  revision?: number;
  addedAt?: number;
}

interface UncertainRemoteAdd {
  lateAdds: number;
  hostHasCopy: boolean;
  unattributedRevision?: number;
}

interface PendingRemoteRemovedAttachmentsEntry {
  ownerId: string;
  localKey: string;
  deviceId: string;
  sessionKey: string;
  ids: Map<string, PendingRemoteRemoval>;
  persistedAt?: number;
}

const VALID_ATTACHMENT_CATEGORIES = new Set<ComposerDraftAttachmentCategory>([
  'image',
  'pdf',
  'audio',
  'video',
  'text',
  'file',
]);

function toDraftAttachmentCategory(category: FileCategory): ComposerDraftAttachmentCategory {
  if (VALID_ATTACHMENT_CATEGORIES.has(category as ComposerDraftAttachmentCategory)) {
    return category as ComposerDraftAttachmentCategory;
  }
  return 'file';
}

export function sameStagedImage(left: AttachedFile, right: AttachedFile): boolean {
  return left.category === 'image' && right.category === 'image' && !left.remoteTargetDeviceId && !right.remoteTargetDeviceId
    && Boolean(left.path) && left.path === right.path && left.ext === right.ext && left.mimeType === right.mimeType && left.size === right.size;
}
function toAttachedFile(
  att: ComposerDraftAttachment,
  remoteDeviceId?: string,
): AttachedFile {
  const category: FileCategory =
    att.category === 'image' ||
    att.category === 'pdf' ||
    att.category === 'text'
      ? att.category
      : 'file';
  const displayUrl =
    remoteDeviceId && att.mediaUrl
      ? rewriteToRemoteMedia(att.mediaUrl, remoteDeviceId)
      : att.mediaUrl;
  const displayPath = att.stagedPath ?? att.mediaUrl ?? '';
  return {
    id: att.id,
    name: att.name,
    path: displayPath,
    ext: att.ext,
    size: att.size,
    category,
    mimeType: att.mimeType,
    ...(displayUrl ? { url: displayUrl } : {}),
    ...(att.originalName ? { originalName: att.originalName } : {}),
    ...(att.cacheUrlShared ? { cacheUrlShared: true } : {}),
    ...(att.stagedPathShared ? { stagedPathShared: true } : {}),
    ...(category === 'image' && att.annotationStrokes?.length
      ? {
          annotationStrokes: structuredClone(att.annotationStrokes),
          ...(att.annotationImageSize ? { annotationImageSize: { ...att.annotationImageSize } } : {}),
        }
      : {}),
    ...(remoteDeviceId
      ? {
          remoteTargetDeviceId: remoteDeviceId,
          ...(att.mediaUrl
            ? {
                remoteMediaUrl: att.mediaUrl,
                ...(displayUrl ? { remoteMaterializedSourceUrl: displayUrl } : {}),
              }
            : {}),
          ...(att.stagedPath
            ? {
                remoteStagedPath: att.stagedPath,
                remoteMaterializedSourcePath: displayPath,
              }
            : {}),
        }
      : {}),
  };
}

function isLegacyXdtImageUrl(value: string | undefined): value is string {
  return typeof value === 'string' && value.startsWith('xdt-image://');
}

function resolveHostAttachmentSource(
  file: { url?: string; path?: string },
  targetKind: DraftSyncTarget['kind'],
): { mediaUrl?: string; stagedPath?: string } {
  const mediaUrl = file.url && isValidComposerDraftBlobUrl(file.url) ? file.url : undefined;
  const stagedPath =
    file.path &&
    !file.path.startsWith('clipboard://') &&
    (targetKind === 'remote' || (!file.path.startsWith('cindy-media://') && !file.path.startsWith('xdt-image://')))
      ? file.path
      : undefined;
  return { mediaUrl, stagedPath };
}

type OutboundDraftAttachmentInput = ComposerDraftAttachmentInput & {
  remoteMaterializedOnTarget?: true;
};

function normalizedDraftAttachmentAnnotations(file: {
  category?: string;
  annotated?: boolean;
  annotationStrokes?: unknown;
  annotationImageSize?: unknown;
}): Pick<ComposerDraftAttachmentInput, 'annotationStrokes' | 'annotationImageSize'> {
  if (file.category !== 'image' || file.annotated === true) return {};
  const annotationStrokes = parseComposerDraftAnnotationStrokes(file.annotationStrokes);
  if (!annotationStrokes) return {};
  const annotationImageSize = parseComposerDraftAnnotationImageSize(file.annotationImageSize);
  return {
    annotationStrokes,
    ...(annotationImageSize ? { annotationImageSize } : {}),
  };
}

function annotationSignaturePart(file: {
  category?: string;
  annotated?: boolean;
  annotationStrokes?: unknown;
  annotationImageSize?: unknown;
}): string {
  const annotations = normalizedDraftAttachmentAnnotations(file);
  if (!annotations.annotationStrokes) return '';
  return JSON.stringify(annotations);
}

function signatureAnnotationPart(signature: string | undefined): string | undefined {
  return signature?.split('\u0000')[3];
}

function signatureHasAnnotations(signature: string | undefined): boolean {
  return Boolean(signatureAnnotationPart(signature));
}

function signatureBasePart(signature: string): string {
  return signature.split('\u0000').slice(0, 3).join('\u0000');
}

function annotationMarksFromPart(part: string | undefined): unknown[] {
  if (!part) return [];
  try {
    const parsed = JSON.parse(part) as { annotationStrokes?: unknown };
    return parseComposerDraftAnnotationStrokes(parsed.annotationStrokes) ?? [];
  } catch {
    return [];
  }
}

function annotationMarkKeys(marks: readonly unknown[] | undefined): string[] {
  return (marks ?? []).map((mark) => JSON.stringify(mark));
}

function annotationMarksContainInOrder(host: readonly unknown[] | undefined, local: readonly unknown[] | undefined): boolean {
  const hostKeys = annotationMarkKeys(host);
  let next = 0;
  for (const key of annotationMarkKeys(local)) {
    next = hostKeys.indexOf(key, next);
    if (next < 0) return false;
    next += 1;
  }
  return true;
}

function annotationMarksCover(marks: readonly unknown[] | undefined, needed: readonly unknown[] | undefined): boolean {
  const counts = new Map<string, number>();
  for (const key of annotationMarkKeys(marks)) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of annotationMarkKeys(needed)) {
    const left = counts.get(key) ?? 0;
    if (left === 0) return false;
    counts.set(key, left - 1);
  }
  return true;
}

function annotationMarksShared(marks: readonly unknown[] | undefined, pool: readonly unknown[] | undefined): unknown[] {
  const counts = new Map<string, number>();
  for (const key of annotationMarkKeys(pool)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return (marks ?? []).filter((mark) => {
    const key = JSON.stringify(mark);
    const left = counts.get(key) ?? 0;
    if (left === 0) return false;
    counts.set(key, left - 1);
    return true;
  });
}

function isRemoteDraftBaseImageMaterialized(
  file: AttachedFile,
  targetRemoteDeviceId: string,
): boolean {
  if (file.category !== 'image') return false;
  if (file.remoteTargetDeviceId !== targetRemoteDeviceId) return false;
  if (!file.remoteMediaUrl || !isValidComposerDraftBlobUrl(file.remoteMediaUrl)) return false;
  if (
    file.remoteMaterializedSourceUrl !== undefined &&
    file.url !== file.remoteMaterializedSourceUrl
  ) {
    return false;
  }
  if (
    file.remoteMaterializedSourcePath !== undefined &&
    file.path !== file.remoteMaterializedSourcePath
  ) {
    return false;
  }
  return true;
}

function storedOnlyOnAnotherDevice(file: AttachedFile): boolean {
  if (!file.remoteTargetDeviceId || (file.url && !isRemoteMediaUrl(file.url))) return false;
  if (!isRemoteMaterializationValid(file, file.remoteTargetDeviceId)) return true;
  return file.remoteStagedPath !== undefined && file.path === file.remoteStagedPath;
}

function toHostAttachmentInput(
  file: AttachedFile,
  target: DraftSyncTarget,
  prevSignature?: string,
): OutboundDraftAttachmentInput | null {
  if (
    file.remoteTargetDeviceId !== undefined &&
    (target.kind !== 'remote' || file.remoteTargetDeviceId !== target.deviceId) &&
    storedOnlyOnAnotherDevice(file)
  ) return null;
  const category = toDraftAttachmentCategory(file.category);
  const annotations = normalizedDraftAttachmentAnnotations(file);
  if (target.kind === 'remote') {
    if (!shouldPreuploadComposerDraftAttachment(category, file.size)) return null;
    if (isRemoteDraftBaseImageMaterialized(file, target.deviceId)) {
      const hasAnnotations = Boolean(annotations.annotationStrokes?.length);
      const prevHadAnnotations = signatureHasAnnotations(prevSignature);
      if (!hasAnnotations && !prevHadAnnotations && prevSignature !== undefined && prevSignature !== '') return null;
      return {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
        ext: file.ext,
        category,
        mediaUrl: file.remoteMediaUrl!,
        ...(file.originalName ? { originalName: file.originalName } : {}),
        ...(file.cacheUrlShared ? { cacheUrlShared: true as const } : {}),
        ...annotations,
        remoteMaterializedOnTarget: true,
      };
    }
    if (isRemoteMaterializationValid(file, target.deviceId)) {
      return null;
    }
  }
  const source = resolveHostAttachmentSource(file, target.kind);
  const mediaUrl = source.mediaUrl;
  const pathFromOtherDevice = target.kind === 'remote' &&
    Boolean(file.remoteTargetDeviceId) && file.path === file.remoteStagedPath;
  const stagedPath = pathFromOtherDevice ? undefined : source.stagedPath;
  if (!mediaUrl && !stagedPath) return null;
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    ext: file.ext,
    category,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(stagedPath ? { stagedPath } : {}),
    ...(file.originalName ? { originalName: file.originalName } : {}),
    ...(file.cacheUrlShared ? { cacheUrlShared: true as const } : {}),
    ...(file.stagedPathShared ? { stagedPathShared: true as const } : {}),
    ...annotations,
  };
}

function truncateOptionalString(value: string | null, maxLen: number): string | null {
  if (value === null) return null;
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function truncateStringRecord(
  record: Record<string, string>,
  maxValueLen: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(record)) {
    if (count >= 64) break;
    const safeKey = key.length > 128 ? key.slice(0, 128) : key;
    if (
      safeKey.length === 0 ||
      safeKey === '__proto__' ||
      safeKey === 'constructor' ||
      safeKey === 'prototype'
    ) {
      continue;
    }
    out[safeKey] = value.length > maxValueLen ? value.slice(0, maxValueLen) : value;
    count += 1;
  }
  return out;
}

function toHostBrowserComment(item: BrowserCommentDraftItem): ComposerDraftBrowserComment {
  const mediaUrl =
    item.screenshot.url && isValidComposerDraftBlobUrl(item.screenshot.url)
      ? item.screenshot.url
      : undefined;
  const baseline = item.target.designBaseline;
  const target: ComposerDraftBrowserComment['target'] = {
    kind: item.target.kind,
    point: { x: item.target.point.x, y: item.target.point.y },
    viewport: { width: item.target.viewport.width, height: item.target.viewport.height },
    region: item.target.region
      ? {
          x: item.target.region.x,
          y: item.target.region.y,
          width: item.target.region.width,
          height: item.target.region.height,
        }
      : null,
    selectedText: truncateOptionalString(item.target.selectedText, 32_768),
    immediate: item.target.immediate,
    targetTag: truncateOptionalString(item.target.targetTag, 128),
    targetLabel: truncateOptionalString(item.target.targetLabel, 2048),
    targetRole: truncateOptionalString(item.target.targetRole, COMPOSER_DRAFT_BROWSER_COMMENT_MAX_ROLE_LENGTH),
    targetSelector: truncateOptionalString(
      item.target.targetSelector,
      COMPOSER_DRAFT_BROWSER_COMMENT_MAX_SELECTOR_LENGTH,
    ),
    targetPath: truncateOptionalString(
      item.target.targetPath,
      COMPOSER_DRAFT_BROWSER_COMMENT_MAX_SELECTOR_LENGTH,
    ),
    nearbyText: truncateOptionalString(item.target.nearbyText, 4096),
    themeVariant: item.target.themeVariant,
    designBaseline: baseline
      ? {
          styles: truncateStringRecord(baseline.styles, 2048),
          editableText:
            baseline.editableText === null ||
            baseline.editableText.length > COMPOSER_DRAFT_BROWSER_COMMENT_MAX_EDITABLE_TEXT_LENGTH
              ? null
              : baseline.editableText,
          provenance: truncateStringRecord(
            baseline.provenance,
            COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PROVENANCE_LENGTH,
          ),
        }
      : null,
    markerNumber: item.target.markerNumber,
  };
  const styleChanges = item.styleChanges?.length
    ? item.styleChanges.slice(0, 64).map((change) => ({
        property: change.property.length > 128 ? change.property.slice(0, 128) : change.property,
        previousValue:
          change.previousValue.length > COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH
            ? change.previousValue.slice(0, COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH)
            : change.previousValue,
        value:
          change.value.length > COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH
            ? change.value.slice(0, COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH)
            : change.value,
      }))
    : undefined;
  return {
    id: item.id,
    markerNumber: item.markerNumber,
    pageUrl:
      item.pageUrl.length > COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PAGE_URL_LENGTH
        ? item.pageUrl.slice(0, COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PAGE_URL_LENGTH)
        : item.pageUrl,
    target,
    comment: item.comment,
    screenshot: {
      id: item.screenshot.id,
      name: item.screenshot.name,
      mimeType: item.screenshot.mimeType || 'image/png',
      size: Number.isFinite(item.screenshot.size) && item.screenshot.size >= 0
        ? Math.floor(item.screenshot.size)
        : 0,
      ext: item.screenshot.ext || '.png',
      category: 'image',
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(item.screenshot.originalName ? { originalName: item.screenshot.originalName } : {}),
      ...(item.screenshot.cacheUrlShared ? { cacheUrlShared: true as const } : {}),
      addedAt: 0,
    },
    ...(styleChanges ? { styleChanges } : {}),
  };
}

function fromHostBrowserComment(item: ComposerDraftBrowserComment): BrowserCommentDraftItem {
  const mediaUrl = item.screenshot.mediaUrl;
  return {
    id: item.id,
    markerNumber: item.markerNumber,
    pageUrl: item.pageUrl,
    target: structuredClone(item.target),
    comment: item.comment,
    screenshot: {
      id: item.screenshot.id,
      name: item.screenshot.name,
      path: mediaUrl ?? '',
      ext: item.screenshot.ext,
      size: item.screenshot.size,
      category: 'image',
      mimeType: item.screenshot.mimeType,
      ...(mediaUrl ? { url: mediaUrl } : {}),
      ...(item.screenshot.originalName ? { originalName: item.screenshot.originalName } : {}),
      ...(item.screenshot.cacheUrlShared ? { cacheUrlShared: true } : {}),
    },
    ...(item.styleChanges?.length ? { styleChanges: structuredClone(item.styleChanges) } : {}),
  };
}

function normalizeHostBrowserComments(
  items: readonly BrowserCommentDraftItem[],
): { comments: ComposerDraftBrowserComment[]; complete: boolean } {
  if (items.length === 0) return { comments: [], complete: true };
  const comments: ComposerDraftBrowserComment[] = [];
  for (const item of items) {
    if (comments.length >= COMPOSER_DRAFT_MAX_BROWSER_COMMENTS) break;
    const parsed = parseComposerDraftBrowserComment(toHostBrowserComment(item));
    if (!parsed) continue;
    const candidate = [...comments, parsed];
    try {
      if (utf16ByteLength(JSON.stringify(candidate)) > COMPOSER_DRAFT_MAX_BROWSER_COMMENTS_BYTES) {
        continue;
      }
    } catch {
      continue;
    }
    comments.push(parsed);
  }
  return { comments, complete: comments.length === items.length };
}

function browserCommentsSignature(items: readonly BrowserCommentDraftItem[]): string {
  const { comments, complete } = normalizeHostBrowserComments(items);
  if (items.length > 0 && comments.length === 0 && !complete) return '';
  return JSON.stringify(comments);
}

function isChannelNotAllowedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message.includes('CHANNEL_NOT_ALLOWED') ||
    message.includes('No handler registered')
  );
}

function missingHostDraftHandler(error: unknown): boolean {
  if (!window.electronAPI?.hostClientMode) return false;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('No handler registered') || message.includes('UNSUPPORTED_CAPABILITY');
}

function mayStillLandOnHost(error: unknown): boolean {
  const ipc = extractIpcError(error);
  return ipc?.code === 'DEVICE_LINK_TIMEOUT' && !/\bno link-accept\b/i.test(ipc.message);
}

function normalizePeerAppVersion(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

function docFromDraftRecord(record: ComposerDraftRecord): JSONContent | null {
  if (record.richDoc && record.richDocText === record.text) {
    return record.richDoc as JSONContent;
  }
  if (record.text.trim().length === 0) return null;
  return plainTextToComposerDocument(record.text);
}

function recordMatchesText(record: ComposerDraftRecord, text: DraftTextIdentity): boolean {
  return record.text === text.plain && JSON.stringify(docFromDraftRecord(record)) === text.richKey;
}

function isExactSetTextNoOpConfirmation(
  res: ComposerDraftMutateResult | null | undefined,
  sessionKey: string,
  sent: Pick<DraftTextWrite, 'plain' | 'richKey' | 'updatedAt' | 'gestureAt'>,
  baseRevision: number | undefined,
): res is ComposerDraftMutateResult & { draft: ComposerDraftRecord } {
  if (!res || res.applied || !res.draft || res.clearedAt !== undefined) return false;
  if (res.draft.sessionKey !== sessionKey || res.revision !== res.draft.revision) return false;
  if (res.draft.text !== sent.plain || JSON.stringify(res.draft.richDoc ?? null) !== sent.richKey) return false;
  if (
    baseRevision !== undefined &&
    baseRevision < res.draft.revision &&
    (sent.gestureAt ?? sent.updatedAt) < res.draft.updatedAt
  ) {
    return false;
  }
  return true;
}

export function fromHostDraftSessionKey(sessionKey: string, remoteDeviceId?: string): string {
  if (sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY) {
    return remoteDeviceId ? remoteNewMakerDraftKey(remoteDeviceId) : NEW_MAKER_DRAFT_KEY;
  }
  return sessionKey;
}

export function isHostComposerDraftBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.electronAPI?.composerDraft);
}

export function createComposerDraftSyncBridge(adapter: DraftSyncAdapter) {
  const lastRevisionByKey = new Map<string, number>();
  const syncedTextByHostKey = new Map<string, {
    revision: number;
    textRevision: number;
    plain: string;
    richKey: string;
    textUpdatedAt?: number;
    updatedAt?: number;
    fromHost?: boolean;
    retained?: { richKey: string; edit: number };
  }>();
  const confirmedLocalWriteByRevKey = new Map<string, {
    revision: number;
    plain: string;
    richKey: string;
    effectiveAt: number;
  }>();
  const observedLocalSpills = new Map<string, Map<string, () => void>>();
  const localRemovalsByKey = new Map<string, { revision: number; ids: Set<string> }>();
  const syncedAttachmentIdsByKey = new Map<string, Map<string, SyncedAttachment>>();
  const syncedBrowserCommentsSigByKey = new Map<string, string>();
  const inFlightBrowserCommentsByKey = new Map<string, { sig: string; clearEpoch: number }>();
  const queuedBrowserCommentsByKey = new Map<
    string,
    { comments: BrowserCommentDraftItem[]; clearEpoch: number; localOwner?: DataOwnerGeneration }
  >();
  const dirtyBrowserCommentsKeys = new Set<string>();
  const pendingRemoteClearsByKey = new Map<string, PendingRemoteClearEntry>();
  const dirtyRemoteTextByKey = new Map<string, DirtyRemoteTextEntry>();
  const pendingRemoteRemovedByKey = new Map<string, PendingRemoteRemovedAttachmentsEntry>();
  const pendingLocalRemovedByKey = new Map<string, Map<string, boolean>>();
  const uncertainRemoteAddsByKey = new Map<string, Map<string, UncertainRemoteAdd>>();
  const knownRemoteDeviceByKey = new Map<string, string>();
  const legacyRemoteDeviceByKey = new Map<string, {
    deviceId: string;
    effectiveAt: number;
    retireReplay: () => void;
    retireLegacy: () => void;
  }>();
  const watchedRemoteDrafts = new Set<{ deviceId: string; sessionKey: string }>();
  const clearEpochByKey = new Map<string, number>();
  const recoveryClearStateByKey = new Map<string, { unconditionalEpoch: number; maxClearedAt?: number }>();
  const inFlightLocalClearsByKey = new Map<string, number>();
  const pendingLocalClearUpdatesByKey = new Map<string, {
    records: Map<number, {
      record: ComposerDraftRecord;
      op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment';
    }>;
    attachmentRevision?: number;
  }>();
  const localClearBatchByKey = new Map<string, {
    unconfirmed: boolean;
    clearRevision: number | undefined;
    requestedAt: number;
    clearRevisionAtStart: number;
    latestClearRevisionAtStart: number;
    observedClearRevisions: Set<number>;
    rejected: boolean;
    rejectedCount: number;
    count: number;
    carriedUnconfirmed: boolean;
    waitedLocalText: boolean;
  }>();
  interface LocalClearRecovery {
    localKey: string;
    ownerAtStart: string;
    generation: number;
    awaitingRefresh?: boolean;
    requestedAt: number;
    clearRevisionAtStart: number;
    latestClearRevisionAtStart: number;
    observedClearRevisions: Set<number>;
    rejectedCount: number;
    count: number;
    carriedUnconfirmed: boolean;
  }
  const pendingLocalClearRecoveriesByKey = new Map<string, LocalClearRecovery>();
  let localClearRecoveryRunToken: object | null = null;
  const localClearRevisionByKey = new Map<string, number>();
  const inFlightTextByKey = new Map<string, DraftTextWrite>();
  const inFlightLocalTextDoneByKey = new Map<string, {
    write: DraftTextWrite;
    done: Promise<void>;
    finish: () => void;
  }>();
  const queuedLocalTextByKey = new Map<string, Pick<DraftTextWrite, 'textDoc' | 'updatedAt' | 'gestureAt'> & {
    allowDuringIme: boolean;
    unverifiedClearRevision?: number;
    unverifiedClearClearedAt?: number;
    baseRevision: number;
    clearEpoch: number;
    localOwner?: DataOwnerGeneration;
  }>();
  const consumedHostClearByRevKey = new Map<string, { revision: number; clearedAt: number }>();
  const liveHostDraftFloorByRevKey = new Map<string, number>();
  const inFlightAddIdsByKey = new Map<string, Set<string>>();
  const dirtyAnnotationIdsByKey = new Map<string, Map<string, DirtyAnnotations>>();
  const cancelledAddIdsByKey = new Map<string, Set<string>>();
  const inFlightAttachmentAdds = new Map<string, Promise<void> | null>();
  const removedAttachmentAdds = new Set<string>();
  const settlingAttachmentRemovals = new Set<string>();
  const legacyImageMigrations = new Map<string, Map<string, { url: string; clearEpoch: number; status: 'pending' | 'failed'; cancelled?: boolean }>>();
  const unsupportedRemoteDevices = createComposerDraftUnsupportedPeers();
  const remotePeers = new Map<string, RemoteDraftPeerState>();
  const remoteDeviceFlushes = new Map<string, RemoteDraftDeviceFlush>();
  const localEdits = new Map<string, number>();
  const confirmedEdits = new Map<string, number>();
  let stopLocalProjectionSubscriptions: (() => void) | undefined;
  let localProjectionConnection: number | null | undefined;
  let listRequest = 0;
  const restoredHostFallbacks = new Map<string, PersistedComposerDraft>();
  const initialReplayByKey = new Map<string, PersistedComposerDraft>();
  const displayedRecoveryByKey = new Map<string, PersistedComposerDraft>();
  interface FailedLocalImport extends PersistedComposerDraft {
    persistedLegacy?: PersistedComposerDraft;
  }
  const failedLocalImports = new Map<string, FailedLocalImport>();
  interface InFlightLocalImport {
    kind: 'legacy' | 'replay' | 'scopedPeer';
    draft: FailedLocalImport;
    retired: boolean;
    onRetire?: () => void;
  }
  const inFlightLocalImports = new Map<string, Set<InFlightLocalImport>>();
  interface PendingOwnershipDraft {
    persistedLegacy?: PersistedComposerDraft;
    persistedReplay?: PersistedComposerDraft;
    snapshotFloor?: number;
    supersededSnapshot?: PersistedSupersededRemoteSnapshot;
    updatedAt: number;
    text?: JSONContent;
    textUpdatedAt?: number;
    textGestureAt?: number;
    pendingClear?: PersistedLocalComposerDraftPendingClear;
  }
  const pendingLegacySessions = new Map<string, PendingOwnershipDraft>();
  const pendingReplaySessions = new Map<string, PendingOwnershipDraft>();
  interface PendingRemoteSnapshot {
    deviceId: string;
    sessionKey: string;
    revision: number;
    hasTextBaseline?: boolean;
    textBaseRevision?: number;
    updatedAt: number;
    snapshotAt: number;
    capturedVersion: PersistedSupersededRemoteSnapshot;
    supersededSnapshot?: PersistedSupersededRemoteSnapshot;
    text?: JSONContent;
    textUpdatedAt?: number;
    textGestureAt?: number;
    persistedReplay?: PersistedComposerDraft;
    pendingClear?: PersistedLocalComposerDraftPendingClear;
    snapshotPendingClear?: PersistedRemoteComposerDraftPendingClear;
    pendingRemovedAttachmentIds?: string[];
  }
  const pendingRemoteSnapshots = new Map<string, PendingRemoteSnapshot>();
  const deferredRemoteEventsByKey = new Map<
    string,
    Map<string, { latestEvent?: ComposerDraftChangedEvent; latestClear?: { revision: number; clearedAt: number } }>
  >();
  const deferredLocalStagingConfirms = new Map<string, () => void>();
  const hydratedOwners = new Set<string>();
  const remoteNewSessionClearedListeners = new Set<() => void>();
  let ownerGeneration = 0;
  let nextRemotePeerEpoch = 0;
  let nextRemoteDraftTextVersion = 0;
  let localPushUnsub: (() => void) | null = null;
  let remotePushUnsub: (() => void) | null = null;
  const defaultImeToken = {};
  const activeImeCompositions = new Map<object, { localKey: string | null; generation: number }>();
  const imeDeferredTextKeys = new Map<string, string>();
  const imeCommittedTextByKey = new Map<string, JSONContent | null>();
  const imeLocalBaselineByKey = new Map<string, JSONContent | null>();
  const imeConfirmedTextKeys = new Map<string, { localKey: string; generation: number; text?: JSONContent | null }>();
  let imeSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredIncomingEvents: Array<{
    event: ComposerDraftChangedEvent;
    remoteDeviceId?: string;
    ownerStamp?: DataOwnerPushStamp;
  }> = [];

  function isOwnerGenerationCurrent(ownerId: string | null, generation: number): boolean {
    return Boolean(ownerId) && generation === ownerGeneration && adapter.getActiveOwnerId() === ownerId;
  }

  function isRequestOwnerCurrent(
    ownerId: string, generation: number, localOwner?: DataOwnerGeneration, target?: DraftSyncTarget,
  ): boolean {
    if (!isOwnerGenerationCurrent(ownerId, generation) || (localOwner && !isDataOwnerGenerationCurrent(localOwner))) return false;
    if (target?.kind !== 'local') return true;
    const localKey = fromHostDraftSessionKey(target.sessionKey);
    return isLocalProjection(localKey, scopedKey(localKey));
  }

  function attachmentSignature(
    file: {
      url?: string;
      path?: string;
      category?: string;
      annotated?: boolean;
      annotationStrokes?: unknown;
      annotationImageSize?: unknown;
    },
    targetKind: DraftSyncTarget['kind'],
  ): string {
    const { mediaUrl, stagedPath } = resolveHostAttachmentSource(file, targetKind);
    const annotations = annotationSignaturePart(file);
    return `${mediaUrl ?? ''}\u0000${stagedPath ?? ''}\u0000${file.url ?? ''}\u0000${annotations}`;
  }

  function rememberRemotePeer(deviceId: string, peer: RemoteDraftPeerState): void {
    remotePeers.delete(deviceId);
    if (remotePeers.size >= REMOTE_DRAFT_MAX_TRACKED_PEERS) {
      const oldest = remotePeers.keys().next().value;
      if (oldest !== undefined) {
        remotePeers.delete(oldest);
        unsupportedRemoteDevices.delete(oldest);
      }
    }
    remotePeers.set(deviceId, peer);
  }

  function markRemotePeerRequest(deviceId: string): RemoteDraftPeerMark {
    const peer = remotePeers.get(deviceId) ??
      { epoch: ++nextRemotePeerEpoch, capabilityEpoch: ++nextRemotePeerEpoch, acceptedCalls: 0 };
    rememberRemotePeer(deviceId, peer);
    return { epoch: peer.epoch, capabilityEpoch: peer.capabilityEpoch, acceptedCalls: peer.acceptedCalls };
  }

  function getRemotePeerSince(deviceId: string, mark: RemoteDraftPeerMark): RemoteDraftPeerState | undefined {
    const peer = remotePeers.get(deviceId);
    return peer?.epoch === mark.epoch && peer.capabilityEpoch === mark.capabilityEpoch ? peer : undefined;
  }

  function isRemoteDeviceUnsupported(deviceId: string): boolean {
    const peer = remotePeers.get(deviceId);
    return peer !== undefined && unsupportedRemoteDevices.has(deviceId, peer.capabilityEpoch);
  }

  function isRemoteDeviceRefusedOnCurrentLink(deviceId: string): boolean {
    const peer = remotePeers.get(deviceId);
    return isRemoteDeviceUnsupported(deviceId) && peer?.refusedEpoch === peer?.epoch;
  }

  function capabilityEpochAfterRelink(peer: RemoteDraftPeerState | undefined): number {
    return peer?.appVersion && !peer.linkScopedRefusal ? peer.capabilityEpoch : ++nextRemotePeerEpoch;
  }

  function recordRemoteDeviceUnsupported(
    deviceId: string,
    mark: RemoteDraftPeerMark,
    channel: string,
    refusal: unknown,
  ): void {
    const peer = getRemotePeerSince(deviceId, mark);
    if (!peer || peer.acceptedCalls !== mark.acceptedCalls) return;
    peer.linkScopedRefusal = !extractRemoteOptionalReadMiss(refusal, channel, { allowMissingHandler: false });
    peer.refusedEpoch = peer.epoch;
    unsupportedRemoteDevices.add(deviceId, peer.capabilityEpoch);
    if (peer.linkScopedRefusal) return;
    for (const [key, clear] of pendingRemoteClearsByKey) {
      if (clear.deviceId !== deviceId || clear.request) continue;
      pendingRemoteClearsByKey.delete(key);
      persistRemoteSnapshot(key, clear.localKey, deviceId, clear.sessionKey);
    }
  }

  function recordRemoteDraftCallAccepted(deviceId: string, mark: RemoteDraftPeerMark): void {
    const peer = getRemotePeerSince(deviceId, mark);
    if (!peer) return;
    peer.acceptedCalls += 1;
    peer.linkScopedRefusal = false;
    unsupportedRemoteDevices.delete(deviceId);
  }

  function rememberDirtyAnnotations(key: string, attachmentId: string): DirtyAnnotations {
    const dirtyIds = dirtyAnnotationIdsByKey.get(key) ?? new Map<string, DirtyAnnotations>();
    const dirty = dirtyIds.get(attachmentId) ?? { sent: new Set<AnnotationWrite>() };
    dirtyIds.set(attachmentId, dirty);
    dirtyAnnotationIdsByKey.set(key, dirtyIds);
    return dirty;
  }

  function forgetDirtyAnnotations(key: string, attachmentId: string): void {
    const dirtyIds = dirtyAnnotationIdsByKey.get(key);
    dirtyIds?.delete(attachmentId);
    if (dirtyIds?.size === 0) dirtyAnnotationIdsByKey.delete(key);
  }

  function resolveIncomingAnnotations(key: string, attachmentId: string, local: string, host: string, addedAt: number | undefined) {
    const synced = syncedAttachmentIdsByKey.get(key)?.get(attachmentId);
    const base = signatureAnnotationPart(synced?.signature);
    const inFlight = Boolean(inFlightAddIdsByKey.get(key)?.has(attachmentId));
    const dirty = dirtyAnnotationIdsByKey.get(key)?.get(attachmentId);
    const own = [...(dirty?.sent ?? [])].some((write) => write.sentAt === addedAt && write.annotations === host);
    const unattributed = base === undefined && inFlight && !own;
    const changed = (dirty !== undefined || inFlight) && local !== (base ?? '');
    const localMarks = annotationMarksFromPart(local);
    const hostMarks = annotationMarksFromPart(host);
    const peerKeepsLocalStrokes = localMarks.length > 0 &&
      annotationMarksContainInOrder(hostMarks, localMarks) &&
      annotationMarksCover(localMarks, annotationMarksFromPart(base)) &&
      [...(dirty?.sent ?? [])].every((write) =>
        annotationMarksCover(localMarks, annotationMarksShared(annotationMarksFromPart(write.annotations), hostMarks)));
    if (host === local && !dirty?.sent.size && !inFlight) forgetDirtyAnnotations(key, attachmentId);
    return {
      preserveLocal: own || unattributed || (changed && !peerKeepsLocalStrokes),
      unattributed,
      overwritten: own && host !== local && !inFlight && (host !== base || addedAt !== synced?.addedAt),
    };
  }

  function wereAnnotationsDropped(key: string, file: AttachedFile, deviceId: string): boolean {
    const dropped = dirtyAnnotationIdsByKey.get(key)?.get(file.id)?.dropped;
    if (!dropped || dropped.capabilityEpoch !== remotePeers.get(deviceId)?.capabilityEpoch) return false;
    const age = Date.now() - dropped.recordedAt;
    return age >= 0 && age < COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS && dropped.annotations === annotationSignaturePart(file);
  }

  function scopedKey(localKey: string): string {
    return `${adapter.getOwnerPrefix()}${localKey}`;
  }

  function observeLiveHostDraft(revKey: string, revision: number): void {
    if (revision <= (liveHostDraftFloorByRevKey.get(revKey) ?? -1)) return;
    liveHostDraftFloorByRevKey.set(revKey, revision);
    const consumed = consumedHostClearByRevKey.get(revKey);
    if (consumed && consumed.revision < revision) consumedHostClearByRevKey.delete(revKey);
  }

  function recordConsumedHostClear(revKey: string, revision: number, clearedAt: number): void {
    const consumed = consumedHostClearByRevKey.get(revKey);
    if (revision <= (liveHostDraftFloorByRevKey.get(revKey) ?? -1)) return;
    if (consumed && revision < consumed.revision) return;
    consumedHostClearByRevKey.set(revKey, { revision, clearedAt });
  }

  function isHostClearConsumed(revKey: string, clearedAt: number): boolean {
    const consumed = consumedHostClearByRevKey.get(revKey);
    return consumed !== undefined && consumed.clearedAt >= clearedAt;
  }

  function hostRevisionKey(key: string, remoteDeviceId?: string): string {
    return remoteDeviceId ? `${key}\u0000remote:${remoteDeviceId}` : `${key}\u0000local`;
  }

  function isDraftSnapshotCurrent(revKey: string, revision: number): boolean {
    return revision >= (lastRevisionByKey.get(revKey) ?? 0);
  }

  function rememberSyncedText(
    revKey: string,
    revision: number,
    plain: string,
    richKey: string,
    retained?: { richKey: string; edit: number },
    hostProjection?: { updatedAt: number; applied: boolean; attachmentOnly?: boolean },
    textUpdatedAt?: number,
    preserveTextMeta = false,
  ): void {
    const previous = syncedTextByHostKey.get(revKey);
    if (revision >= (previous?.revision ?? 0)) {
      const keepTextMeta = Boolean(
        hostProjection?.attachmentOnly ||
        retained ||
        (preserveTextMeta && previous && previous.plain === plain && previous.richKey === richKey),
      );
      const textRevision = keepTextMeta
        ? (previous?.textRevision ?? 0)
        : Math.max(previous?.textRevision ?? 0, revision);
      const nextTextUpdatedAt = keepTextMeta
        ? previous?.textUpdatedAt
        : textUpdatedAt;
      syncedTextByHostKey.set(revKey, {
        revision,
        textRevision,
        plain,
        richKey,
        retained,
        ...(nextTextUpdatedAt !== undefined ? { textUpdatedAt: nextTextUpdatedAt } : {}),
        ...(hostProjection ? { updatedAt: hostProjection.updatedAt, fromHost: hostProjection.applied } : {}),
      });
    }
  }

  function latestPendingClear(
    ...candidates: Array<PersistedLocalComposerDraftPendingClear | undefined>
  ): PersistedLocalComposerDraftPendingClear | undefined {
    let latest: PersistedLocalComposerDraftPendingClear | undefined;
    for (const candidate of candidates) {
      if (candidate && (!latest || candidate.clearedAt >= latest.clearedAt)) {
        latest = candidate;
      }
    }
    return latest;
  }

  function recordPendingOwnership(
    map: Map<string, PendingOwnershipDraft>,
    sessionId: string,
    updatedAt: number,
    text?: JSONContent,
    pendingClear?: PersistedLocalComposerDraftPendingClear,
    textGestureAt?: number,
  ): PendingOwnershipDraft {
    const effectiveAt = Math.max(updatedAt, pendingClear?.clearedAt ?? 0);
    const pending: PendingOwnershipDraft = map.get(sessionId) ?? { updatedAt: effectiveAt };
    pending.updatedAt = Math.max(pending.updatedAt, effectiveAt);
    const mergedClear = latestPendingClear(pending.pendingClear, pendingClear);
    if (mergedClear) pending.pendingClear = mergedClear;
    if (pending.textUpdatedAt === undefined || updatedAt >= pending.textUpdatedAt) {
      if (text !== undefined) {
        pending.text = text;
        pending.textUpdatedAt = updatedAt;
        if (textGestureAt !== undefined && textGestureAt !== updatedAt) {
          pending.textGestureAt = textGestureAt;
        } else {
          delete pending.textGestureAt;
        }
      } else if (pending.textUpdatedAt !== updatedAt) {
        delete pending.text;
        delete pending.textUpdatedAt;
        delete pending.textGestureAt;
      }
    }
    map.set(sessionId, pending);
    return pending;
  }

  function deferLegacyDraft(stored: PersistedComposerDraft, effective = stored): void {
    const newerEffective = isDraftNewer(effective, stored);
    const pending = recordPendingOwnership(
      pendingLegacySessions,
      stored.sessionId,
      effective.updatedAt,
      newerEffective ? effective.text : undefined,
      undefined,
      newerEffective ? effective.gestureAt : undefined,
    );
    pending.persistedLegacy = stored;
  }

  function isUntouchedHostText(
    key: string,
    synced: { richKey: string; fromHost?: boolean; retained?: { richKey: string; edit: number } } | undefined,
    richKey: string,
  ): boolean {
    return Boolean(
      synced?.fromHost &&
      !synced.retained &&
      !localEdits.has(key) &&
      !inFlightTextByKey.has(key) &&
      !queuedLocalTextByKey.has(key) &&
      !imeDeferredTextKeys.has(key) &&
      synced.richKey === richKey,
    );
  }

  function clearUntouchedHostProjection(key: string): void {
    const localSynced = syncedTextByHostKey.get(hostRevisionKey(key));
    if (localSynced?.fromHost) localSynced.fromHost = false;
  }

  function hasConflictingTextWrite(key: string, text: DraftTextIdentity): boolean {
    const writing = inFlightTextByKey.get(key);
    return Boolean(writing && !matchesDraftText(writing, text));
  }

  function effectiveLocalRecordTime(
    key: string,
    revKey: string,
    record: ComposerDraftRecord,
    confirmedText: DraftTextIdentity,
  ): number {
    const inFlight = inFlightTextByKey.get(key);
    if (inFlight && matchesDraftText(inFlight, confirmedText)) {
      return effectiveDraftTime(inFlight);
    }
    const confirmed = confirmedLocalWriteByRevKey.get(revKey);
    if (confirmed && confirmed.revision === record.revision && matchesDraftText(confirmed, confirmedText)) {
      return confirmed.effectiveAt;
    }
    return record.updatedAt;
  }

  function retireConfirmedRemoteText(key: string, text: DraftTextIdentity, supersedesPending = false): boolean {
    return !hasConflictingTextWrite(key, text) &&
      (supersedesPending || matchesDraftText(dirtyRemoteTextByKey.get(key), text)) &&
      dirtyRemoteTextByKey.delete(key);
  }

  function targetRemoteDeviceId(target: DraftSyncTarget): string | undefined {
    return target.kind === 'remote' ? target.deviceId : undefined;
  }

  function clearLegacyConversionsForKey(key: string): void {
    const migrations = legacyImageMigrations.get(key);
    if (!migrations) return;
    for (const entry of migrations.values()) entry.cancelled = true;
    legacyImageMigrations.delete(key);
  }

  function bumpClearEpoch(key: string): number {
    const next = (clearEpochByKey.get(key) ?? 0) + 1;
    clearEpochByKey.set(key, next);
    localRemovalsByKey.delete(key);
    return next;
  }

  function isClearEpochCurrent(key: string, expectedEpoch: number): boolean {
    return (clearEpochByKey.get(key) ?? 0) === expectedEpoch;
  }

  function effectiveDraftTime(draft: {
    updatedAt: number;
    textUpdatedAt?: number;
    gestureAt?: number;
    text?: JSONContent | null;
    dirtyText?: boolean;
    pendingClear?: { clearedAt: number; gestureAt?: number };
  }): number {
    if (draft.gestureAt !== undefined) return draft.gestureAt;
    if (draft.textUpdatedAt !== undefined) return draft.textUpdatedAt;
    if (
      draft.pendingClear &&
      draft.updatedAt <= draft.pendingClear.clearedAt &&
      !draft.dirtyText &&
      (!draft.text || composerDocumentToPlainText(draft.text).trim().length === 0)
    ) {
      return draft.pendingClear.gestureAt ?? draft.pendingClear.clearedAt;
    }
    return draft.updatedAt;
  }

  function isDraftNewer(
    candidate: {
      updatedAt: number;
      textUpdatedAt?: number;
      gestureAt?: number;
      text?: JSONContent | null;
      dirtyText?: boolean;
      pendingClear?: { clearedAt: number; gestureAt?: number };
    },
    baseline: {
      updatedAt: number;
      textUpdatedAt?: number;
      gestureAt?: number;
      text?: JSONContent | null;
      dirtyText?: boolean;
      pendingClear?: { clearedAt: number; gestureAt?: number };
    },
  ): boolean {
    const candidateTime = effectiveDraftTime(candidate);
    const baselineTime = effectiveDraftTime(baseline);
    if (candidateTime < candidate.updatedAt && baselineTime < baseline.updatedAt) {
      if (candidateTime !== baselineTime) {
        return candidateTime > baselineTime;
      }
      return candidate.updatedAt > baseline.updatedAt;
    }
    if (candidate.updatedAt !== baseline.updatedAt) {
      return candidate.updatedAt > baseline.updatedAt;
    }
    return candidateTime > baselineTime;
  }

  function recordRecoveryClear(key: string, clearedAt?: number): void {
    const prev = recoveryClearStateByKey.get(key);
    if (clearedAt === undefined) {
      recoveryClearStateByKey.set(key, {
        unconditionalEpoch: (prev?.unconditionalEpoch ?? 0) + 1,
        ...(prev?.maxClearedAt !== undefined ? { maxClearedAt: prev.maxClearedAt } : {}),
      });
      return;
    }
    const maxClearedAt = prev?.maxClearedAt !== undefined ? Math.max(prev.maxClearedAt, clearedAt) : clearedAt;
    recoveryClearStateByKey.set(key, {
      unconditionalEpoch: prev?.unconditionalEpoch ?? 0,
      maxClearedAt,
    });
  }

  function verifiedPersistedClearBaseline(
    baseline: PersistedLocalClearBaseline | undefined,
  ): PersistedLocalClearBaseline | undefined {
    return baseline &&
      baseline.revision !== undefined &&
      baseline.clearedAt !== undefined &&
      baseline.requestedAt === undefined
      ? baseline
      : undefined;
  }

  function hasExpectedPendingLocalClear(
    pending: {
      count: number;
      rejectedCount: number;
      observedClearRevisions: ReadonlySet<number>;
    } | undefined,
  ): boolean {
    return Boolean(pending && pending.observedClearRevisions.size < pending.count - pending.rejectedCount);
  }

  function isRecoveryCleared(
    key: string,
    updatedAt: number,
    importEpoch = 0,
    options?: { allowPendingLocalClear?: boolean; verifiedBaseline?: PersistedLocalClearBaseline },
  ): boolean {
    const revKey = hostRevisionKey(key);
    if (!options?.allowPendingLocalClear && isLocalClearPending(revKey)) return true;
    const baseline = options?.verifiedBaseline;
    const coversEntry = (clearedAt: number) =>
      updatedAt <= clearedAt && (baseline?.clearedAt === undefined || clearedAt > baseline.clearedAt);
    const state = recoveryClearStateByKey.get(key);
    if (state) {
      if (state.unconditionalEpoch > importEpoch) return true;
      if (state.maxClearedAt !== undefined && coversEntry(state.maxClearedAt)) return true;
    }
    const consumed = consumedHostClearByRevKey.get(revKey);
    if (!consumed || updatedAt > consumed.clearedAt) return false;
    return coversEntry(consumed.clearedAt) ||
      (baseline?.revision !== undefined && consumed.revision > baseline.revision);
  }

  function hasPendingRemoteOwnership(localKey: string): boolean {
    return (
      pendingLegacySessions.has(localKey) ||
      pendingReplaySessions.has(localKey) ||
      pendingRemoteSnapshots.has(localKey)
    );
  }

  function capturePersistedDraftRetirement(
    key: string,
    handoff: { updatedAt: number; gestureAt?: number },
    replay: PersistedComposerDraft | undefined,
    legacy: PersistedComposerDraft | undefined,
  ): { retireReplay: () => void; retireLegacy: () => void } {
    const handoffTime = effectiveDraftTime(handoff);
    const capturedReplay = replay && !isDraftNewer(replay, handoff) && effectiveDraftTime(replay) <= handoffTime
      ? captureLocalComposerDraftStaging(key, replay.text, replay.updatedAt, true)
      : undefined;
    const capturedLegacy = legacy && !isDraftNewer(legacy, handoff) && effectiveDraftTime(legacy) <= handoffTime
      ? legacy
      : undefined;
    return {
      retireReplay: () => { capturedReplay?.(); },
      retireLegacy: () => {
        if (capturedLegacy) {
          clearMigratedComposerDraft(key, capturedLegacy.updatedAt, capturedLegacy.text, true);
        }
      },
    };
  }

  function trackRemoteLegacyDraft(
    key: string,
    deviceId: string,
    handoff: { updatedAt: number; gestureAt?: number },
    replay: PersistedComposerDraft | undefined,
    legacy: PersistedComposerDraft | undefined,
  ): void {
    const captured = capturePersistedDraftRetirement(key, handoff, replay, legacy);
    legacyRemoteDeviceByKey.set(key, {
      deviceId,
      effectiveAt: effectiveDraftTime(handoff),
      retireReplay: captured.retireReplay,
      retireLegacy: captured.retireLegacy,
    });
  }

  function retireRemoteLegacyDraft(key: string, localKey: string, deviceId: string): void {
    const legacy = legacyRemoteDeviceByKey.get(key);
    if (legacy?.deviceId !== deviceId) return;
    const prefix = adapter.getOwnerPrefix();
    if (key !== `${prefix}${localKey}`) return;
    retireHostPersistence(key, localKey, legacy.effectiveAt, true, legacy.retireReplay, legacy.retireLegacy);
    legacyRemoteDeviceByKey.delete(key);
  }

  function normalizedPersistedText(textDoc: JSONContent | null): JSONContent | null {
    return composerDocumentToPlainText(textDoc).trim().length > 0 ? textDoc : null;
  }

  function recordHasNonTextContent(record: ComposerDraftRecord): boolean {
    return record.attachments.length > 0 || (record.browserComments?.length ?? 0) > 0;
  }

  function isNonTextOnlyHostDraft(record: ComposerDraftRecord): boolean {
    return record.text.trim().length === 0 && recordHasNonTextContent(record);
  }

  function persistRemoteSnapshot(
    key: string,
    localKey: string,
    deviceId: string,
    sessionKey: string,
    overrideText?: JSONContent | null,
    overrideUpdatedAt?: number,
    confirmation?: {
      revision: number;
      localUpdatedAt: number;
      localEffectiveAt?: number;
      expectedText?: JSONContent | null;
    },
  ): void {
    const dirty = dirtyRemoteTextByKey.get(key);
    const pendingClear = pendingRemoteClearsByKey.get(key);
    const pendingRemoved = pendingRemoteRemovedByKey.get(key);
    const textDoc =
      overrideText !== undefined
        ? overrideText
        : dirty
          ? dirty.textDoc
          : adapter.getDraftSnapshot(localKey).text;
    const plain = composerDocumentToPlainText(textDoc);
    const hasText = plain.trim().length > 0;
    const removedIds = pendingRemoved ? [...pendingRemoved.ids.keys()] : [];
    if (!hasText && !dirty && !pendingClear && removedIds.length === 0 && !confirmation) {
      removePersistedRemoteComposerDraft(key);
      retireRemoteLegacyDraft(key, localKey, deviceId);
      return;
    }
    const migratingLegacyDraft = legacyRemoteDeviceByKey.get(key)?.deviceId === deviceId;
    const revKey = hostRevisionKey(key, deviceId);
    const synced = syncedTextByHostKey.get(revKey);
    const richKey = JSON.stringify(textDoc ?? null);
    const matchesSyncedText = Boolean(synced && synced.richKey === richKey);
    const updatedAt =
      overrideUpdatedAt ??
      dirty?.updatedAt ??
      pendingClear?.clearedAt ??
      (matchesSyncedText && synced?.textUpdatedAt !== undefined
        ? Math.max(Date.now(), synced.textUpdatedAt)
        : Date.now());
    const textUpdatedAt =
      !dirty &&
      !pendingClear &&
      hasText &&
      matchesSyncedText &&
      synced?.textUpdatedAt !== undefined &&
      synced.textUpdatedAt !== updatedAt
        ? synced.textUpdatedAt
        : undefined;
    const gestureAt =
      dirty && dirty.gestureAt !== undefined && (overrideUpdatedAt === undefined || overrideUpdatedAt === dirty.updatedAt)
        ? dirty.gestureAt
        : undefined;
    const lastRevision = lastRevisionByKey.get(revKey) ?? 0;
    const dirtyBaseRevision = dirty?.baseRevision;
    const snapshotRevision =
      dirtyBaseRevision !== undefined
        ? Math.max(dirtyBaseRevision, removedIds.length > 0 ? lastRevision : 0)
        : lastRevision;
    const textBaseRevision = dirty
      ? dirtyBaseRevision
      : hasText
        ? (matchesSyncedText ? synced!.textRevision : (pendingClear?.baseRevision ?? 0))
        : undefined;
    const written = writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId,
      sessionKey,
      text: hasText ? textDoc : null,
      updatedAt,
      ...(textUpdatedAt !== undefined ? { textUpdatedAt } : {}),
      ...(gestureAt !== undefined ? { gestureAt } : {}),
      revision: snapshotRevision,
      ...(textBaseRevision !== undefined && textBaseRevision !== snapshotRevision
        ? { textBaseRevision }
        : {}),
      ...(dirty ? { dirtyText: true } : {}),
      ...(pendingClear
        ? {
            pendingClear: {
              reason: pendingClear.reason,
              ...(pendingClear.baseRevision !== undefined
                ? { baseRevision: pendingClear.baseRevision }
                : {}),
              clearedAt: pendingClear.clearedAt,
              ...(pendingClear.gestureAt !== undefined
                ? { gestureAt: pendingClear.gestureAt }
                : {}),
            },
          }
        : {}),
      ...(removedIds.length > 0 ? { pendingRemovedAttachmentIds: removedIds } : {}),
    }, migratingLegacyDraft, confirmation);
    if (written && pendingRemoved && removedIds.length > 0) pendingRemoved.persistedAt = updatedAt;
    if ((written || confirmation) && migratingLegacyDraft) retireRemoteLegacyDraft(key, localKey, deviceId);
  }

  function remoteSessionDeviceFor(localKey: string, key: string): string | null {
    const deviceId = adapter.resolveRemoteSessionDeviceId?.(localKey) ?? knownRemoteDeviceByKey.get(key);
    return isDraftSyncPeer(deviceId) ? deviceId : null;
  }

  function isLocalProjection(localKey: string, key: string): boolean {
    return localKey === NEW_MAKER_DRAFT_KEY || !remoteSessionDeviceFor(localKey, key);
  }

  function resolveTarget(localKey: string, rememberRemote = true): DraftSyncTarget | null {
    if (!adapter.getActiveOwnerId()) return null;
    if (localKey === NEW_MAKER_DRAFT_KEY) {
      return { kind: 'local', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY };
    }
    const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
    if (remoteNewDevice) {
      return {
        kind: 'remote',
        deviceId: remoteNewDevice,
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      };
    }
    if (!isPersistableComposerDraftSessionId(localKey)) return null;
    const key = scopedKey(localKey);
    const remoteDeviceId = remoteSessionDeviceFor(localKey, key);
    if (remoteDeviceId) {
      if (rememberRemote) knownRemoteDeviceByKey.set(key, remoteDeviceId);
      return { kind: 'remote', deviceId: remoteDeviceId, sessionKey: localKey };
    }
    if (!isValidComposerDraftSessionKey(localKey)) return null;
    return { kind: 'local', sessionKey: localKey };
  }

  function stageLocalTextEdit(localKey: string, text: JSONContent | null): void {
    if (isComposingDraft(localKey)) return;
    if (resolveTarget(localKey, false)?.kind !== 'local') return;
    const key = scopedKey(localKey);
    restoredHostFallbacks.delete(key);
    localEdits.set(key, (localEdits.get(key) ?? 0) + 1);
    const confirmed = imeConfirmedTextKeys.get(key);
    if (confirmed) {
      if (confirmed.generation === ownerGeneration) confirmed.text = text;
      return;
    }
    stageLocalReplay(localKey, key, text);
  }

  function nextReplayTimestamp(now: number, snapshotAt?: number, replayAt?: number): number {
    return Math.max(now, (snapshotAt ?? 0) + 1, (replayAt ?? 0) + 1);
  }

  function remoteSnapshotTextBaseRevision(snapshot: PersistedRemoteComposerDraftSnapshot): number | undefined {
    if (snapshot.textBaseRevision !== undefined) return snapshot.textBaseRevision;
    if (snapshot.dirtyText || snapshot.text !== null) return snapshot.revision;
    if (snapshot.pendingClear) return snapshot.pendingClear.baseRevision ?? snapshot.revision;
    return undefined;
  }

  function pendingSnapshotTextBaseRevision(snapshot: PendingRemoteSnapshot): number {
    return snapshot.textBaseRevision ?? (snapshot.hasTextBaseline ? snapshot.revision : 0);
  }

  function readSkippedRemoteSnapshot(localKey: string): PendingRemoteSnapshot | undefined {
    const expectedSessionKey = parseRemoteNewMakerDraftKey(localKey) ? COMPOSER_DRAFT_NEW_SESSION_KEY : localKey;
    const stored = readPersistedRemoteComposerDrafts(adapter.getOwnerPrefix()).find(
      entry => entry.localKey === localKey && isDraftSyncPeer(entry.snapshot.deviceId) &&
        entry.snapshot.sessionKey === expectedSessionKey,
    );
    if (!stored) return;
    const { deviceId, sessionKey, revision, updatedAt, pendingClear, pendingRemovedAttachmentIds } = stored.snapshot;
    const snapshotAt = Math.max(updatedAt, pendingClear?.clearedAt ?? 0);
    const textBaseRevision = remoteSnapshotTextBaseRevision(stored.snapshot);
    return {
      deviceId,
      sessionKey,
      revision,
      hasTextBaseline: textBaseRevision !== undefined && textBaseRevision > 0,
      ...(textBaseRevision !== undefined ? { textBaseRevision } : {}),
      snapshotAt,
      capturedVersion: captureRemoteSnapshotVersion(stored.snapshot),
      updatedAt: snapshotAt,
      ...(pendingClear ? { snapshotPendingClear: pendingClear } : {}),
      ...(pendingRemovedAttachmentIds?.length ? { pendingRemovedAttachmentIds } : {}),
    };
  }

  function stageLocalReplay(localKey: string, key: string, text: JSONContent | null): void {
    const doc = text ?? { type: 'doc', content: [] };
    const hasText = composerDocumentToPlainText(doc).trim().length > 0;
    const pendingSnapshot = pendingRemoteSnapshots.get(localKey);
    const pendingReplay = pendingReplaySessions.get(localKey);
    const pendingLegacy = pendingLegacySessions.get(localKey);
    const initialReplay = initialReplayByKey.get(key);
    const displayedRecovery = displayedRecoveryByKey.get(key);
    const failedImport = failedLocalImports.get(key);
    const pendingClear = latestPendingClear(
      pendingLegacy?.pendingClear,
      pendingReplay?.pendingClear,
      pendingSnapshot?.pendingClear,
    );
    const now = Date.now();
    const snapshotFloor = Math.max(
      pendingSnapshot?.updatedAt ?? 0,
      pendingLegacy?.snapshotFloor ?? 0,
      pendingReplay?.snapshotFloor ?? 0,
      pendingClear?.clearedAt ?? 0,
    );
    const pendingFloor = Math.max(pendingReplay?.updatedAt ?? 0, pendingLegacy?.updatedAt ?? 0);
    let inFlightFloor = 0;
    const activeInFlightImports = inFlightLocalImports.get(key);
    if (activeInFlightImports) {
      for (const entry of activeInFlightImports) {
        if (entry.draft.updatedAt > inFlightFloor) inFlightFloor = entry.draft.updatedAt;
      }
    }
    const resolvedRecoveryFloor = Math.max(
      initialReplay?.updatedAt ?? 0,
      displayedRecovery?.updatedAt ?? 0,
      failedImport?.updatedAt ?? 0,
      inFlightFloor,
    );
    const updatedAt = nextReplayTimestamp(
      now,
      snapshotFloor,
      Math.max(pendingFloor, resolvedRecoveryFloor),
    );
    const gestureAt = updatedAt !== now ? now : undefined;
    const supersededSnapshot: PersistedSupersededRemoteSnapshot | undefined = pendingSnapshot
      ? pendingSnapshot.capturedVersion
      : (pendingLegacy?.supersededSnapshot ??
          pendingReplay?.supersededSnapshot ??
          initialReplay?.supersededSnapshot ??
          displayedRecovery?.supersededSnapshot);
    const expectedFutureReplays: PersistedComposerDraft[] = [];
    const addExpectedFutureReplay = (candidate: PersistedComposerDraft | undefined) => {
      if (candidate && !expectedFutureReplays.includes(candidate)) {
        expectedFutureReplays.push(candidate);
      }
    };
    addExpectedFutureReplay(initialReplay);
    addExpectedFutureReplay(displayedRecovery);
    addExpectedFutureReplay(pendingReplay?.persistedReplay);
    addExpectedFutureReplay(pendingLegacy?.persistedReplay);
    addExpectedFutureReplay(pendingSnapshot?.persistedReplay);
    const futureReplacementGuard =
      updatedAt > now
        ? { wallNow: now, expected: expectedFutureReplays }
        : undefined;
    const applyPendingEdit = (
      target:
        | {
            updatedAt: number;
            text?: JSONContent;
            textUpdatedAt?: number;
            textGestureAt?: number;
            supersededSnapshot?: PersistedSupersededRemoteSnapshot;
            pendingClear?: PersistedLocalComposerDraftPendingClear;
          }
        | undefined,
    ) => {
      if (!target) return;
      target.updatedAt = updatedAt;
      target.text = doc;
      target.textUpdatedAt = updatedAt;
      if (gestureAt !== undefined) target.textGestureAt = gestureAt;
      else delete target.textGestureAt;
      if (supersededSnapshot) target.supersededSnapshot = supersededSnapshot;
      if (pendingClear) target.pendingClear = pendingClear;
    };
    let legacyWritten = true;
    let legacyBlockedByNewer = false;
    if (pendingLegacy) {
      const legacyExpected = pendingLegacy.persistedLegacy ? [pendingLegacy.persistedLegacy] : [];
      legacyWritten = writePersistedComposerDraft(key, doc, updatedAt, hasText, {
        ...(updatedAt > now ? { wallNow: now, expected: legacyExpected } : {}),
        ...(gestureAt !== undefined ? { gestureAt } : {}),
        ...(supersededSnapshot ? { supersededSnapshot } : {}),
        onBlocked: () => {
          legacyBlockedByNewer = true;
        },
      });
      if (legacyWritten) {
        pendingLegacy.persistedLegacy = {
          sessionId: localKey,
          text: doc,
          updatedAt,
          ...(gestureAt !== undefined ? { gestureAt } : {}),
          ...(supersededSnapshot ? { supersededSnapshot } : {}),
        };
      }
    }
    if (legacyBlockedByNewer) return;
    const revKey = hostRevisionKey(key);
    const clearing = localClearBatchByKey.get(revKey) ?? pendingLocalClearRecoveriesByKey.get(revKey);
    const observed = consumedHostClearByRevKey.get(revKey);
    const unverifiedObserved = Boolean(
      observed &&
      queuedLocalTextByKey.get(key)?.unverifiedClearRevision === observed.revision,
    );
    const awaitingClearPush = hasExpectedPendingLocalClear(clearing);
    const activeBatch = localClearBatchByKey.get(revKey);
    const observedFromEarlierAck = Boolean(
      awaitingClearPush &&
      activeBatch &&
      observed &&
      activeBatch.clearRevision !== undefined &&
      observed.revision === activeBatch.clearRevision,
    );
    const localClearBaseline: PersistedLocalClearBaseline | undefined =
      clearing
        ? observed &&
          observed.revision > clearing.latestClearRevisionAtStart &&
          observed.revision === lastRevisionByKey.get(revKey)
          ? (unverifiedObserved || observedFromEarlierAck) && clearing.requestedAt >= 0
            ? { revision: observed.revision, clearedAt: observed.clearedAt, requestedAt: clearing.requestedAt }
            : observed
          : awaitingClearPush && clearing.requestedAt >= 0
            ? { requestedAt: clearing.requestedAt }
            : undefined
        : undefined;
    const missingHostHandler = Boolean(
      localClearBaseline ||
      pendingSnapshot ||
      pendingClear ||
      awaitingReplayOwnership(localKey) ||
      (window.electronAPI?.hostClientMode && pendingLegacySessions.has(localKey) && !legacyWritten),
    );
    const replayPayload = {
      v: 1 as const,
      text: doc,
      updatedAt,
      ...(gestureAt !== undefined ? { gestureAt } : {}),
      ...(supersededSnapshot ? { supersededSnapshot } : {}),
      ...(missingHostHandler ? { missingHostHandler: true } : {}),
      ...(localClearBaseline ? { localClearBaseline } : {}),
      ...(pendingClear ? { pendingClear } : {}),
    };
    const emptyReplayDoc: JSONContent = { type: 'doc', content: [] };
    let replayBlockedByNewer = false;
    const replayGuard = {
      ...(futureReplacementGuard ?? {}),
      onBlocked: () => {
        replayBlockedByNewer = true;
      },
    };
    const replayWritten = writePersistedLocalComposerDraftReplay(
      adapter.getOwnerPrefix(),
      key,
      replayPayload,
      replayGuard,
    );
    const minimalEmptyWritten =
      !replayWritten &&
      !replayBlockedByNewer &&
      !hasText &&
      Boolean(missingHostHandler || pendingClear) &&
      JSON.stringify(doc) !== JSON.stringify(emptyReplayDoc) &&
      writePersistedLocalComposerDraftReplay(
        adapter.getOwnerPrefix(),
        key,
        {
          ...replayPayload,
          text: emptyReplayDoc,
        },
        replayGuard,
      );
    if (replayBlockedByNewer) return;
    applyPendingEdit(pendingReplay);
    applyPendingEdit(pendingSnapshot);
    applyPendingEdit(pendingLegacy);
    if (replayWritten || minimalEmptyWritten) {
      const persistedDoc = replayWritten ? doc : emptyReplayDoc;
      const persistedReplay: PersistedComposerDraft = {
        sessionId: localKey,
        text: persistedDoc,
        ...(localClearBaseline ? { localClearBaseline } : {}),
        updatedAt,
        ...(gestureAt !== undefined ? { gestureAt } : {}),
        ...(supersededSnapshot ? { supersededSnapshot } : {}),
        ...(pendingClear ? { pendingClear } : {}),
      };
      if (pendingReplay) pendingReplay.persistedReplay = persistedReplay;
      if (pendingLegacy) pendingLegacy.persistedReplay = persistedReplay;
      if (pendingSnapshot) pendingSnapshot.persistedReplay = persistedReplay;
      if (missingHostHandler || updatedAt > now) {
        initialReplayByKey.set(key, persistedReplay);
      } else {
        initialReplayByKey.delete(key);
      }
      if (!hasText) {
        if (failedImport && !pendingLegacySessions.has(localKey)) {
          retireFailedLocalImport(key, localKey, failedImport);
        }
        retireMatchingInFlightLocalImports(
          key,
          localKey,
          (entry) => isInFlightImportUnowned(entry, localKey),
        );
      }
      return;
    }
    log.warn('could not retain unconfirmed local draft');
    const snapshotText = hasText ? doc : null;
    const fallback = pendingSnapshot ?? (
      !snapshotText && (pendingLegacy || pendingReplay) ? readSkippedRemoteSnapshot(localKey) : undefined
    );
    const replaceFloor = pendingSnapshot ? updatedAt : Math.max(now, snapshotFloor);
    if (fallback && fallback.snapshotAt <= replaceFloor) {
      const {
        deviceId,
        sessionKey,
        revision,
        pendingClear: fallbackPendingClear,
        snapshotPendingClear,
        pendingRemovedAttachmentIds,
      } = fallback;
      const fallbackTextBaseRevision = pendingSnapshotTextBaseRevision(fallback);
      const effectiveLocalClear = latestPendingClear(fallbackPendingClear, pendingClear);
      const effectivePendingClear =
        effectiveLocalClear &&
        (!snapshotPendingClear || effectiveLocalClear.clearedAt >= snapshotPendingClear.clearedAt)
          ? {
              ...effectiveLocalClear,
              ...(fallbackTextBaseRevision > 0 || revision > 0
                ? { baseRevision: fallbackTextBaseRevision }
                : {}),
            }
          : snapshotPendingClear;
      const replacement: PersistedRemoteComposerDraftSnapshot = {
        v: 1,
        deviceId,
        sessionKey,
        revision,
        ...(fallbackTextBaseRevision !== revision ? { textBaseRevision: fallbackTextBaseRevision } : {}),
        updatedAt,
        ...(gestureAt !== undefined ? { gestureAt } : {}),
        text: snapshotText,
        dirtyText: true,
        ...(effectivePendingClear ? { pendingClear: effectivePendingClear } : {}),
        ...(pendingRemovedAttachmentIds?.length ? { pendingRemovedAttachmentIds } : {}),
      };
      if (writePersistedRemoteComposerDraft(key, replacement, true, { replaceSnapshot: fallback.capturedVersion })) {
        fallback.capturedVersion = captureRemoteSnapshotVersion(replacement);
        fallback.snapshotAt = Math.max(fallback.snapshotAt, updatedAt);
      }
    }
    if (!hasText) {
      const retireCapturedReplay = (candidate: PersistedComposerDraft | undefined): boolean => {
        if (!candidate || !composerDocumentToPlainText(candidate.text).trim()) return false;
        const retire = captureLocalComposerDraftStaging(key, candidate.text, candidate.updatedAt, true);
        if (!retire) return false;
        retire();
        return true;
      };
      for (const candidate of expectedFutureReplays) {
        if (!retireCapturedReplay(candidate)) continue;
        if (initialReplayByKey.get(key) === candidate) initialReplayByKey.delete(key);
        if (displayedRecoveryByKey.get(key) === candidate) displayedRecoveryByKey.delete(key);
        if (pendingReplay?.persistedReplay === candidate) delete pendingReplay.persistedReplay;
        if (pendingLegacy?.persistedReplay === candidate) delete pendingLegacy.persistedReplay;
        if (pendingSnapshot?.persistedReplay === candidate) delete pendingSnapshot.persistedReplay;
      }
      if (failedImport && !pendingLegacySessions.has(localKey)) {
        retireFailedLocalImport(key, localKey, failedImport);
      }
      retireMatchingInFlightLocalImports(
        key,
        localKey,
        (entry) => isInFlightImportUnowned(entry, localKey),
      );
    }
  }

  function readLocalDraftText(localKey: string, key: string, revKey: string) {
    const { text, hasPendingLocalTextTimer } = adapter.getDraftSnapshot(localKey);
    const plain = composerDocumentToPlainText(text);
    const richKey = JSON.stringify(text ?? null);
    const synced = syncedTextByHostKey.get(revKey);
    const pending = dirtyRemoteTextByKey.has(key) ||
      queuedLocalTextByKey.has(key) ||
      imeDeferredTextKeys.has(key) ||
      (hasPendingLocalTextTimer &&
        (plain !== (synced?.plain ?? '') ||
          richKey !== (synced?.richKey ?? 'null') ||
          inFlightTextByKey.has(key)));
    return { text, plain, richKey, pending, hasPendingLocalTextTimer };
  }

  function isLocalClearPending(revKey: string): boolean {
    return inFlightLocalClearsByKey.has(revKey) || pendingLocalClearRecoveriesByKey.has(revKey);
  }

  function beginInFlightLocalText(
    key: string,
    write: DraftTextWrite,
  ): () => void {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const finish = () => {
      if (inFlightTextByKey.get(key) === write) inFlightTextByKey.delete(key);
      if (inFlightLocalTextDoneByKey.get(key)?.write === write) inFlightLocalTextDoneByKey.delete(key);
      resolveDone();
    };
    confirmedLocalWriteByRevKey.delete(hostRevisionKey(key));
    inFlightTextByKey.set(key, write);
    inFlightLocalTextDoneByKey.set(key, { write, done, finish });
    return finish;
  }

  function advanceQueuedLocalBaseline(key: string, revision: number): void {
    const queued = queuedLocalTextByKey.get(key);
    if (queued) queued.baseRevision = Math.max(queued.baseRevision, revision);
  }

  function isRejectedTextClear(
    res: ComposerDraftMutateResult,
    localKey?: string,
  ): res is ComposerDraftMutateResult & { clearedAt: number } {
    if (res.applied || res.clearedAt === undefined) return false;
    const draft = res.draft;
    return !draft || (
      localKey !== undefined &&
      fromHostDraftSessionKey(draft.sessionKey) === localKey &&
      draft.revision === res.revision &&
      isNonTextOnlyHostDraft(draft)
    );
  }

  function retireQueuedTextCoveredByRejection(localKey: string, key: string, res: ComposerDraftMutateResult): void {
    if (!isRejectedTextClear(res, localKey)) return;
    const queued = queuedLocalTextByKey.get(key);
    if (!queued || effectiveDraftTime(queued) > res.clearedAt || queued.baseRevision >= res.revision) return;
    queuedLocalTextByKey.delete(key);
    retireHostPersistence(key, localKey, res.clearedAt, true);
  }

  function drainQueuedLocalText(
    localKey: string,
    key: string,
    ownerId: string,
    generation: number,
    skipIfUnchanged?: { clearEpoch: number; plain: string; richKey: string },
  ): void {
    if (!isOwnerGenerationCurrent(ownerId, generation)) return;
    if (inFlightTextByKey.has(key) || isLocalClearPending(hostRevisionKey(key))) return;
    const nextLocal = queuedLocalTextByKey.get(key);
    if (!nextLocal || nextLocal.unverifiedClearRevision !== undefined) return;
    queuedLocalTextByKey.delete(key);
    const queuedOwnerCurrent = nextLocal.localOwner
      ? isDataOwnerGenerationCurrent(nextLocal.localOwner)
      : !usesDesktopDraftOwnerStamp();
    if (!queuedOwnerCurrent) return;
    if (
      skipIfUnchanged &&
      nextLocal.clearEpoch === skipIfUnchanged.clearEpoch &&
      composerDocumentToPlainText(nextLocal.textDoc) === skipIfUnchanged.plain &&
      JSON.stringify(nextLocal.textDoc ?? null) === skipIfUnchanged.richKey
    ) {
      return;
    }
    void pushText(localKey, nextLocal.textDoc, {
      allowDuringIme: nextLocal.allowDuringIme,
      minUpdatedAt: nextLocal.updatedAt,
      localBaseRevision: nextLocal.baseRevision,
      baseRevision: 0,
      gestureAt: nextLocal.gestureAt ?? nextLocal.updatedAt,
    });
  }

  function getPendingLocalClearUpdates(revKey: string) {
    let updates = pendingLocalClearUpdatesByKey.get(revKey);
    if (!updates) {
      updates = { records: new Map() };
      pendingLocalClearUpdatesByKey.set(revKey, updates);
    }
    return updates;
  }

  function stashLocalClearRecord(
    revKey: string,
    record: ComposerDraftRecord,
    op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment',
  ): void {
    const stashedByRevision = getPendingLocalClearUpdates(revKey).records;
    stashedByRevision.set(record.revision, { record, op });
    if (stashedByRevision.size > 32) {
      let latestTextRevision: number | undefined;
      for (const [revision, entry] of stashedByRevision) {
        if ((entry.op === 'setText' || entry.op === 'hydrate')
          && (latestTextRevision === undefined || revision > latestTextRevision)) {
          latestTextRevision = revision;
        }
      }
      let oldestPrunableRevision: number | undefined;
      for (const revision of stashedByRevision.keys()) {
        if (revision === latestTextRevision) continue;
        if (oldestPrunableRevision === undefined || revision < oldestPrunableRevision) {
          oldestPrunableRevision = revision;
        }
      }
      if (oldestPrunableRevision !== undefined) stashedByRevision.delete(oldestPrunableRevision);
    }
  }

  function settleLateAdd(key: string, attachmentId: string, add: UncertainRemoteAdd): void {
    add.lateAdds -= 1;
    if (add.lateAdds > 0) return;
    const adds = uncertainRemoteAddsByKey.get(key);
    adds?.delete(attachmentId);
    if (adds?.size === 0) uncertainRemoteAddsByKey.delete(key);
  }

  function recordUncertainRemoteAdd(key: string, attachmentId: string, mayReplaceHostCopy: boolean): void {
    const adds = uncertainRemoteAddsByKey.get(key) ?? new Map<string, UncertainRemoteAdd>();
    if (
      !mayReplaceHostCopy &&
      adds.get(attachmentId)?.unattributedRevision === undefined &&
      syncedAttachmentIdsByKey.get(key)?.has(attachmentId)
    ) return;
    uncertainRemoteAddsByKey.set(key, adds);
    const add = adds.get(attachmentId);
    if (add) add.lateAdds += 1;
    else adds.set(attachmentId, { lateAdds: 1, hostHasCopy: mayReplaceHostCopy });
  }

  function recordAppliedRemoteAdd(key: string, attachmentId: string, revision: number): void {
    const add = uncertainRemoteAddsByKey.get(key)?.get(attachmentId);
    if (!add) return;
    add.hostHasCopy = true;
    if (add.unattributedRevision !== undefined && add.unattributedRevision >= revision) add.unattributedRevision = undefined;
  }

  function settleUnattributedCopy(key: string, attachmentId: string): void {
    const add = uncertainRemoteAddsByKey.get(key)?.get(attachmentId);
    if (add?.unattributedRevision === undefined) return;
    add.unattributedRevision = undefined;
    settleLateAdd(key, attachmentId, add);
  }

  function rememberHostCopy(key: string, attachmentId: string): void {
    const synced = syncedAttachmentIdsByKey.get(key) ?? new Map<string, SyncedAttachment>();
    if (!synced.has(attachmentId)) synced.set(attachmentId, { signature: '' });
    syncedAttachmentIdsByKey.set(key, synced);
  }

  function landedAfterRemoval(removal: PendingRemoteRemoval | undefined, revision: number): boolean {
    if (removal?.landedRevision === undefined) return false;
    const landed = removal.landedRevision > revision;
    removal.landedRevision = undefined;
    return landed;
  }

  function isRemoteRemovalFinal(key: string, attachmentId: string, applied: boolean): boolean {
    const add = uncertainRemoteAddsByKey.get(key)?.get(attachmentId);
    if (!add) return true;
    if (applied && !add.hostHasCopy) settleLateAdd(key, attachmentId, add);
    add.hostHasCopy = false;
    return add.lateAdds <= 0;
  }

  function observeLateRemoteAdds(key: string, { attachments, revision }: ComposerDraftRecord): string[] {
    const landed: string[] = [];
    for (const { id } of attachments) {
      const add = uncertainRemoteAddsByKey.get(key)?.get(id);
      if (add && !add.hostHasCopy) {
        add.hostHasCopy = true;
        if (inFlightAddIdsByKey.get(key)?.has(id) && add.unattributedRevision === undefined) add.unattributedRevision = revision;
        else settleLateAdd(key, id, add);
      }
      const removal = pendingRemoteRemovedByKey.get(key)?.ids.get(id);
      if (add && removal && !removal.awaitingLateAdd) removal.landedRevision = revision;
      if (!removal?.awaitingLateAdd) continue;
      removal.awaitingLateAdd = false;
      landed.push(id);
    }
    return landed;
  }

  async function retryRemoteRemoval(
    key: string,
    entry: PendingRemoteRemovedAttachmentsEntry,
    attachmentId: string,
    generation: number,
  ): Promise<'done' | 'failed' | 'stale'> {
    const { localKey, deviceId, sessionKey, ownerId } = entry;
    const removal = entry.ids.get(attachmentId);
    if (!removal || removal.awaitingLateAdd || removal.addedBack) return 'done';
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    const target: DraftSyncTarget = { kind: 'remote', deviceId, sessionKey };
    removal.inFlight = true;
    try {
      const baseRevision = lastRevisionByKey.get(hostRevisionKey(key, deviceId));
      const res = await invokeMutate(target, {
        op: 'removeAttachment',
        sessionKey,
        attachmentId,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      });
      if (!isOwnerGenerationCurrent(ownerId, generation) || !isClearEpochCurrent(key, clearEpochAtStart)) return 'stale';
      if (!res) return 'failed';
      applyAttachmentResponse(localKey, target, res, 'removeAttachment');
      if (entry.ids.get(attachmentId) === removal && !removal.addedBack) {
        if (landedAfterRemoval(removal, res.revision)) return await retryRemoteRemoval(key, entry, attachmentId, generation);
        if (isRemoteRemovalFinal(key, attachmentId, res.applied)) entry.ids.delete(attachmentId);
        else removal.awaitingLateAdd = true;
      }
      if (entry.ids.size === 0 && pendingRemoteRemovedByKey.get(key) === entry) {
        pendingRemoteRemovedByKey.delete(key);
      }
      persistRemoteSnapshot(key, localKey, deviceId, sessionKey);
      return 'done';
    } catch {
      return 'failed';
    } finally {
      removal.inFlight = false;
    }
  }

  function applyRecord(
    record: ComposerDraftRecord,
    op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment',
    remoteDeviceId?: string,
    confirmedLocal?: { updatedAt: number; effectiveAt: number; textDoc: JSONContent | null },
    clearedAt?: number,
  ): void {
    const localKey = fromHostDraftSessionKey(record.sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, remoteDeviceId);
    if (!isDraftSnapshotCurrent(revKey, record.revision)) return;
    if (!remoteDeviceId && record.revision <= (localClearRevisionByKey.get(revKey) ?? -1)) return;
    const pending = pendingRemoteClearsByKey.get(key);
    if (pending && pending.deviceId === remoteDeviceId) {
      if (!pending.latestRecord || record.revision > pending.latestRecord.revision) {
        pending.latestRecord = record;
      }
      return;
    }
    if (!remoteDeviceId && isLocalClearPending(revKey)) {
      stashLocalClearRecord(revKey, record, op);
      return;
    }
    lastRevisionByKey.set(revKey, record.revision);
    if (!remoteDeviceId) observeLiveHostDraft(revKey, record.revision);

    adapter.flushEditor(localKey);
    const localText = readLocalDraftText(localKey, key, revKey);
    const dirtyBefore = remoteDeviceId ? dirtyRemoteTextByKey.get(key) : undefined;
    const attachmentEvent = op === 'addAttachment' || op === 'removeAttachment';
    const syncText = Boolean(remoteDeviceId) || !attachmentEvent;

    const landedRemovedIds = remoteDeviceId ? observeLateRemoteAdds(key, record) : [];
    const pendingRemovedIds = pendingRemoteRemovedByKey.get(key)?.ids;
    const cancelledAddIds = cancelledAddIdsByKey.get(key);
    const removals = remoteDeviceId ? undefined : localRemovalsByKey.get(key);
    if (removals && record.revision > removals.revision) localRemovalsByKey.delete(key);
    const removedIds = removals?.revision === record.revision ? removals.ids : undefined;
    const filtered = pendingRemovedIds?.size || cancelledAddIds?.size || removedIds?.size
      ? record.attachments.filter((att) =>
          !pendingRemovedIds?.has(att.id) && !cancelledAddIds?.has(att.id) && !removedIds?.has(att.id))
      : record.attachments;
    const hostAttachments = filtered.map((att) => toAttachedFile(att, remoteDeviceId));
    const previouslySynced = syncedAttachmentIdsByKey.get(key);
    const hostAttachmentIds = new Set(hostAttachments.map((att) => att.id));
    const removedLastAttachment = op === 'removeAttachment' &&
      record.text.trim().length === 0 && hostAttachments.length === 0;
    const hasConvertingImage = [...(legacyImageMigrations.get(key)?.values() ?? [])].some((entry) => !entry.cancelled);
    const unconfirmedLocalAttachmentIds =
      !remoteDeviceId && removedLastAttachment && !hasConvertingImage
        ? undefined
        : new Set(adapter.getDraftSnapshot(localKey).attachments
            .filter((att) =>
              (!previouslySynced?.has(att.id) || (!previouslySynced.get(att.id)?.signature && (Boolean(remoteDeviceId) || storedOnlyOnAnotherDevice(att)))) &&
              !hostAttachmentIds.has(att.id) &&
              !pendingRemovedIds?.has(att.id) &&
              !cancelledAddIds?.has(att.id))
            .map((att) => att.id));
    if (!remoteDeviceId) {
      const previous = observedLocalSpills.get(key);
      const observed = new Map<string, () => void>();
      for (const file of hostAttachments) {
        previous?.delete(file.id);
        const confirm = adapter.observeLocalImage?.(localKey, file);
        if (confirm) observed.set(file.id, confirm);
      }
      if (op === 'removeAttachment') previous?.forEach(confirm => confirm());
      if (observed.size) observedLocalSpills.set(key, observed);
      else observedLocalSpills.delete(key);
    }
    const targetKind: DraftSyncTarget['kind'] = remoteDeviceId ? 'remote' : 'local';
    const currentSnapshotAttachments = adapter.getDraftSnapshot(localKey).attachments;
    const currentById = new Map(currentSnapshotAttachments.map((att) => [att.id, att]));
    const preserveLocalAnnotationIds = new Set<string>();
    const hostAuthoritativeAnnotationIds = new Set<string>();
    const addedAtById = new Map(record.attachments.map((att) => [att.id, att.addedAt]));
    const nextSynced = new Map<string, SyncedAttachment>(hostAttachments.map((att) => [
      att.id, { signature: attachmentSignature(att, targetKind), revision: record.revision, addedAt: addedAtById.get(att.id) },
    ]));
    let resendOverwritten = false;
    for (const att of hostAttachments) {
      const localPrev = currentById.get(att.id);
      if (!localPrev || localPrev.category !== 'image' || localPrev.annotated) continue;
      const hasLocalStrokes = (localPrev.annotationStrokes?.length ?? 0) > 0;
      const localSig = attachmentSignature(localPrev, targetKind);
      const hasUnsyncableLocalStrokes = hasLocalStrokes && !signatureHasAnnotations(localSig);
      const { preserveLocal, unattributed, overwritten } = resolveIncomingAnnotations(
        key, att.id, annotationSignaturePart(localPrev), annotationSignaturePart(att), addedAtById.get(att.id),
      );
      if (unattributed) nextSynced.set(att.id, { signature: '' });
      if (overwritten) resendOverwritten = true;
      if (preserveLocal || hasUnsyncableLocalStrokes) {
        preserveLocalAnnotationIds.add(att.id);
        continue;
      }
      if (!att.annotationStrokes?.length && hasLocalStrokes) {
        if (previouslySynced?.get(att.id)?.signature === localSig) {
          hostAuthoritativeAnnotationIds.add(att.id);
        }
      }
    }
    syncedAttachmentIdsByKey.set(key, nextSynced);

    let nextBrowserComments: BrowserCommentDraftItem[] | undefined;
    if (!remoteDeviceId) {
      const hostBrowserComments = (record.browserComments ?? []).map(fromHostBrowserComment);
      const hostCommentsSig = browserCommentsSignature(hostBrowserComments);
      syncedBrowserCommentsSigByKey.set(key, hostCommentsSig);
      const currentComments = adapter.getDraftSnapshot(localKey).browserComments ?? [];
      const normalizedLocal = normalizeHostBrowserComments(currentComments);
      const localCommentsSig = browserCommentsSignature(currentComments);
      const hasUnsyncableLocalComments = !normalizedLocal.complete;
      const hasLocalCommentFlight =
        inFlightBrowserCommentsByKey.has(key) || queuedBrowserCommentsByKey.has(key);
      if (dirtyBrowserCommentsKeys.has(key) && !hasLocalCommentFlight && hostCommentsSig === localCommentsSig) {
        dirtyBrowserCommentsKeys.delete(key);
      }
      const preserveLocalComments =
        hasLocalCommentFlight ||
        dirtyBrowserCommentsKeys.has(key) ||
        hasUnsyncableLocalComments;
      if (!preserveLocalComments) {
        nextBrowserComments = hostBrowserComments;
      }
    }

    const update: Parameters<DraftSyncAdapter['applySyncedState']>[1] = {
      op: syncText ? op : 'addAttachment',
      attachments: hostAttachments,
      ...(nextBrowserComments !== undefined ? { browserComments: nextBrowserComments } : {}),
      preserveLocalOnlyAttachments: true,
      unconfirmedLocalAttachmentIds,
      ...(preserveLocalAnnotationIds.size > 0 ? { preserveLocalAnnotationIds } : {}),
      ...(hostAuthoritativeAnnotationIds.size > 0 ? { hostAuthoritativeAnnotationIds } : {}),
      targetDeviceId: remoteDeviceId,
    };

    let retiredRemoteText = false;
    let protectedFallback = false;
    if (syncText) {
      const syncedBefore = remoteDeviceId ? undefined : syncedTextByHostKey.get(revKey);
      const nextDoc = docFromDraftRecord(record);
      const nextRichKey = JSON.stringify(nextDoc ?? null);
      const confirmedText = { plain: record.text, richKey: nextRichKey };
      const confirmsLocalText = matchesDraftText(localText, confirmedText) &&
        (!remoteDeviceId || !hasConflictingTextWrite(key, confirmedText));
      const staged = !remoteDeviceId && captureLocalComposerDraftStaging(key, localText.text);
      const restored = remoteDeviceId ? undefined : restoredHostFallbacks.get(key);
      const pendingOwnership = !remoteDeviceId && awaitingDraftOwnership(localKey);
      const restoredMatchesLocal = Boolean(restored && JSON.stringify(restored.text) === localText.richKey);
      const stagedIsRestoredRecovery = Boolean(
        staged &&
        restored &&
        restoredMatchesLocal &&
        !localEdits.has(key) &&
        !localText.pending &&
        captureLocalComposerDraftStaging(key, restored.text, restored.updatedAt, true),
      );
      const effectiveStaged = Boolean(staged) && !stagedIsRestoredRecovery;
      const attachmentOnlyHydrate = op === 'hydrate' && isNonTextOnlyHostDraft(record);
      const textFreshnessConfirmed = op === 'setText' || !recordHasNonTextContent(record);
      if (!remoteDeviceId) {
        const confirmed = confirmedLocalWriteByRevKey.get(revKey);
        if (confirmed && record.revision > confirmed.revision) {
          confirmedLocalWriteByRevKey.delete(revKey);
        }
      }
      const localRecordTime = remoteDeviceId
        ? record.updatedAt
        : effectiveLocalRecordTime(key, revKey, record, confirmedText);
      const restoredSuperseded = Boolean(
        restored &&
        !pendingOwnership &&
        localRecordTime >= effectiveDraftTime(restored) &&
        ((!effectiveStaged && !attachmentOnlyHydrate && textFreshnessConfirmed) || confirmsLocalText),
      );
      protectedFallback = restoredMatchesLocal && !restoredSuperseded;
      if (!protectedFallback && ((!localText.pending && !effectiveStaged) || confirmsLocalText)) {
        update.text = nextDoc;
        if (restored && restoredMatchesLocal && restoredSuperseded) {
          restoredHostFallbacks.delete(key);
          retireSupersededRecovery(key, localKey, restored, localRecordTime);
        }
        if (!remoteDeviceId && !pendingOwnership) captureLocalComposerDraftStaging(key, nextDoc)?.();
        if (remoteDeviceId && confirmsLocalText) {
          retiredRemoteText = retireConfirmedRemoteText(
            key, confirmedText, localText.hasPendingLocalTextTimer,
          );
        }
      } else {
        update.op = 'addAttachment';
      }
      const wasUntouchedHost = isUntouchedHostText(key, syncedBefore, localText.richKey);
      const appliedFromHost = Boolean(
        !remoteDeviceId &&
        update.text !== undefined &&
        !localEdits.has(key) &&
        !localText.pending &&
        !inFlightTextByKey.has(key) &&
        !queuedLocalTextByKey.has(key) &&
        !imeDeferredTextKeys.has(key) &&
        (localText.text === null || wasUntouchedHost || restoredSuperseded || localText.richKey !== nextRichKey),
      );
      const remoteTextTime = retiredRemoteText && dirtyBefore ? effectiveDraftTime(dirtyBefore) : record.updatedAt;
      const localTextFreshnessAt =
        !remoteDeviceId && !attachmentOnlyHydrate && textFreshnessConfirmed
          ? localRecordTime
          : undefined;
      const repeatedRevision = syncedTextByHostKey.get(revKey)?.revision === record.revision;
      rememberSyncedText(
        revKey,
        record.revision,
        record.text,
        nextRichKey,
        undefined,
        remoteDeviceId
          ? undefined
          : { updatedAt: localRecordTime, applied: appliedFromHost, attachmentOnly: attachmentOnlyHydrate },
        remoteDeviceId ? remoteTextTime : localTextFreshnessAt,
        Boolean(
          remoteDeviceId
            ? !retiredRemoteText && (attachmentEvent || repeatedRevision)
            : op === 'hydrate' && localTextFreshnessAt === undefined,
        ),
      );
    }

    adapter.applySyncedState(localKey, update);
    if (remoteDeviceId && update.text !== undefined) {
      restoredHostFallbacks.delete(key);
      clearUntouchedHostProjection(key);
    }
    if (!remoteDeviceId && !localText.pending && syncText && !protectedFallback && !captureLocalComposerDraftStaging(key, localText.text)) {
      confirmedEdits.set(key, localEdits.get(key) ?? 0);
    }
    if (
      remoteDeviceId &&
      update.text !== undefined &&
      !dirtyRemoteTextByKey.has(key) &&
      (retiredRemoteText || !attachmentEvent || localText.richKey !== JSON.stringify(update.text))
    ) {
      if (update.text === null && clearedAt !== undefined && remoteSessionDeviceFor(localKey, key) === remoteDeviceId) {
        restoredHostFallbacks.delete(key);
        updateMissingHostDraft(key, undefined, clearedAt, true);
        const displayed = displayedRecoveryByKey.get(key);
        if (displayed && effectiveDraftTime(displayed) <= clearedAt) displayedRecoveryByKey.delete(key);
        const initial = initialReplayByKey.get(key);
        if (initial && effectiveDraftTime(initial) <= clearedAt) initialReplayByKey.delete(key);
      }
      const localUpdatedAt = confirmedLocal?.updatedAt ?? (retiredRemoteText ? dirtyBefore?.updatedAt : undefined);
      const localEffectiveAt =
        confirmedLocal?.effectiveAt ??
        (retiredRemoteText && dirtyBefore ? (dirtyBefore.gestureAt ?? dirtyBefore.updatedAt) : undefined);
      const confirmedDoc = confirmedLocal
        ? confirmedLocal.textDoc
        : retiredRemoteText
          ? dirtyBefore?.textDoc
          : undefined;
      persistRemoteSnapshot(key, localKey, remoteDeviceId, record.sessionKey, update.text, record.updatedAt,
        localUpdatedAt === undefined
          ? undefined
          : {
              revision: record.revision,
              localUpdatedAt,
              ...(localEffectiveAt !== undefined ? { localEffectiveAt } : {}),
              ...(confirmedDoc !== undefined ? { expectedText: normalizedPersistedText(confirmedDoc) } : {}),
            });
      retireRemoteLegacyDraft(key, localKey, remoteDeviceId);
    }
    const pendingRemoved = pendingRemoteRemovedByKey.get(key);
    if (remoteDeviceId && pendingRemoved) {
      const shownIds = new Set(adapter.getDraftSnapshot(localKey).attachments.map((file) => file.id));
      for (const [id, removal] of pendingRemoved.ids) {
        if (removal.addedBack === 'shown' && !shownIds.has(id)) removal.addedBack = 'hidden';
      }
      for (const id of landedRemovedIds) void retryRemoteRemoval(key, pendingRemoved, id, ownerGeneration);
    }
    if (remoteDeviceId && resendOverwritten) {
      void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
    }
  }

  function settlePushedRemoteClear(key: string, pending: PendingRemoteClearEntry): void {
    const revision = pending.pushedClearRevision;
    if (revision === undefined) return;
    const dirty = dirtyRemoteTextByKey.get(key);
    if (dirty?.deviceId === pending.deviceId && dirty.baseRevision !== undefined && dirty.baseRevision < revision) return;
    settleRemoteClear(key, pending, revision);
  }

  function settleRemoteClear(
    key: string,
    pending: PendingRemoteClearEntry,
    revision: number,
    currentDraft?: ComposerDraftRecord | null,
  ): void {
    if (pendingRemoteClearsByKey.get(key) !== pending) return;
    pendingRemoteClearsByKey.delete(key);
    if (!currentDraft) rememberSyncedText(hostRevisionKey(key, pending.deviceId), revision, '', 'null');
    const record = pending.latestRecord && pending.latestRecord.revision > revision
      ? pending.latestRecord
      : currentDraft;
    if (record) {
      applyRecord(record, 'hydrate', pending.deviceId);
    }
    persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
  }

  function applyClearEvent(
    sessionKey: string,
    revision: number,
    remoteDeviceId?: string,
    sourceDeviceId?: string,
    clearedAt?: number,
    preservedBrowserComments?: BrowserCommentDraftItem[],
  ): void {
    const localKey = fromHostDraftSessionKey(sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, remoteDeviceId);
    if (!isDraftSnapshotCurrent(revKey, revision)) return;
    const inFlightLocal = inFlightLocalClearsByKey.get(revKey) ?? 0;
    const localClearedRev = localClearRevisionByKey.get(revKey) ?? 0;
    const pending = pendingRemoteClearsByKey.get(key);
    const matchesPending = Boolean(
      pending &&
      pending.deviceId === remoteDeviceId &&
      revision > Math.max(pending.baseRevision ?? 0, localClearedRev),
    );
    const laterClear = Boolean(matchesPending && pending?.pushedClearRevision !== undefined);
    if (matchesPending && pending) {
      const dirty = dirtyRemoteTextByKey.get(key);
      if (!laterClear || (dirty?.deviceId === pending.deviceId && clearedAt !== undefined &&
          effectiveDraftTime(dirty) > clearedAt)) {
        lastRevisionByKey.set(revKey, revision);
        localClearRevisionByKey.set(revKey, revision);
        pending.pushedClearRevision = revision;
        if (clearedAt !== undefined) pending.pushedClearedAt = clearedAt;
        if (laterClear && dirty) {
          dirty.baseRevision = Math.max(dirty.baseRevision ?? 0, revision);
        }
        if (!inFlightLocal) settlePushedRemoteClear(key, pending);
        return;
      }
    }
    if ((!laterClear && inFlightLocal > 0) || revision <= localClearedRev) {
      lastRevisionByKey.set(revKey, revision);
      localClearRevisionByKey.set(revKey, Math.max(localClearedRev, revision));
      return;
    }
    const hadPendingLocalComments =
      !remoteDeviceId &&
      Boolean(preservedBrowserComments?.length) &&
      (inFlightBrowserCommentsByKey.has(key) ||
        queuedBrowserCommentsByKey.has(key) ||
        dirtyBrowserCommentsKeys.has(key));
    const hasUnsyncableLocalComments =
      !remoteDeviceId &&
      Boolean(preservedBrowserComments?.length) &&
      !normalizeHostBrowserComments(adapter.getDraftSnapshot(localKey).browserComments ?? []).complete;
    lastRevisionByKey.set(revKey, revision);
    localClearRevisionByKey.set(revKey, Math.max(localClearedRev, revision));
    bumpClearEpoch(key);
    if (!remoteDeviceId) recordRecoveryClear(key, clearedAt);
    if (remoteDeviceId) rememberSyncedText(revKey, revision, '', 'null');
    else {
      syncedTextByHostKey.delete(revKey);
      confirmedLocalWriteByRevKey.delete(revKey);
    }
    observedLocalSpills.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    inFlightBrowserCommentsByKey.delete(key);
    queuedBrowserCommentsByKey.delete(key);
    if (preservedBrowserComments?.length) {
      syncedBrowserCommentsSigByKey.set(key, browserCommentsSignature(preservedBrowserComments));
      if (!hadPendingLocalComments) dirtyBrowserCommentsKeys.delete(key);
    } else {
      syncedBrowserCommentsSigByKey.delete(key);
      dirtyBrowserCommentsKeys.delete(key);
    }
    dirtyRemoteTextByKey.delete(key);
    imeDeferredTextKeys.delete(key);
    imeCommittedTextByKey.delete(key);
    imeLocalBaselineByKey.delete(key);
    imeConfirmedTextKeys.delete(key);
    const clearedRemoved = pendingRemoteRemovedByKey.get(key);
    pendingRemoteClearsByKey.delete(key);
    pendingRemoteRemovedByKey.delete(key);
    pendingLocalRemovedByKey.delete(key);
    uncertainRemoteAddsByKey.delete(key);
    inFlightAddIdsByKey.delete(key);
    dirtyAnnotationIdsByKey.delete(key);
    cancelledAddIdsByKey.delete(key);
    restoredHostFallbacks.delete(key);
    clearLegacyConversionsForKey(key);
    if (remoteDeviceId) {
      clearUntouchedHostProjection(key);
      if (clearedAt !== undefined && remoteSessionDeviceFor(localKey, key) === remoteDeviceId) {
        updateMissingHostDraft(key, undefined, clearedAt, true);
        const displayed = displayedRecoveryByKey.get(key);
        if (displayed && effectiveDraftTime(displayed) <= clearedAt) displayedRecoveryByKey.delete(key);
        const initial = initialReplayByKey.get(key);
        if (initial && effectiveDraftTime(initial) <= clearedAt) initialReplayByKey.delete(key);
      }
      const clearedRemovedIds =
        clearedRemoved?.deviceId === remoteDeviceId && clearedRemoved.sessionKey === sessionKey
          ? [...clearedRemoved.ids.keys()]
          : undefined;
      removePersistedRemoteComposerDraft(key, {
        deviceId: remoteDeviceId,
        sessionKey,
        revision,
        clearedAt,
        ...(clearedRemoved && clearedRemovedIds?.length
          ? { clearedRemovedIds, clearedRemovedAt: clearedRemoved.persistedAt }
          : {}),
      });
      retireRemoteLegacyDraft(key, localKey, remoteDeviceId);
    }
    adapter.flushEditor(localKey);
    adapter.applySyncedState(localKey, {
      op: 'clear',
      text: null,
      attachments: [],
      ...(remoteDeviceId
        ? {}
        : preservedBrowserComments?.length
          ? hadPendingLocalComments || hasUnsyncableLocalComments
            ? {}
            : { browserComments: preservedBrowserComments }
          : { browserComments: [] }),
      targetDeviceId: remoteDeviceId,
    });
    if (hadPendingLocalComments) {
      void syncBrowserCommentsDiff(localKey, adapter.getDraftSnapshot(localKey).browserComments ?? []);
    }
    if (!remoteDeviceId && sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY && sourceDeviceId) {
      for (const listener of [...remoteNewSessionClearedListeners]) {
        try {
          listener();
        } catch {
        }
      }
    }
  }

  function normalizeEmptyTextTombstone(event: ComposerDraftChangedEvent): ComposerDraftChangedEvent {
    if (event.op === 'setText' && event.draft === null && event.clearedAt !== undefined) {
      return { ...event, op: 'clear' };
    }
    return event;
  }

  function deferPreOwnershipRemoteEvent(
    key: string,
    remoteDeviceId: string,
    rawEvent: ComposerDraftChangedEvent,
  ): void {
    const event = normalizeEmptyTextTombstone(rawEvent);
    let byDevice = deferredRemoteEventsByKey.get(key);
    if (!byDevice) {
      byDevice = new Map();
      deferredRemoteEventsByKey.set(key, byDevice);
    }
    const entry = byDevice.get(remoteDeviceId) ?? {};
    if (!entry.latestEvent || event.revision >= entry.latestEvent.revision) {
      entry.latestEvent = event;
    }
    if (
      event.op === 'clear' &&
      event.clearedAt !== undefined &&
      (
        !entry.latestClear ||
        event.revision > entry.latestClear.revision ||
        (event.revision === entry.latestClear.revision && event.clearedAt > entry.latestClear.clearedAt)
      )
    ) {
      entry.latestClear = { revision: event.revision, clearedAt: event.clearedAt };
    }
    byDevice.set(remoteDeviceId, entry);
  }

  function handleIncomingEvent(
    rawEvent: unknown,
    remoteDeviceId?: string,
    ownerStamp?: DataOwnerPushStamp,
  ): void {
    const activeOwner = adapter.getActiveOwnerId();
    if (!activeOwner) return;
    if (ownerStamp && ownerStamp.dataOwnerId && ownerStamp.dataOwnerId !== activeOwner) {
      return;
    }
    if (window.electronAPI?.hostClientMode && !remoteDeviceId && !isDataOwnerPushStampCurrent(ownerStamp)) return;
    const parsedEvent = parseComposerDraftChangedEvent(rawEvent);
    if (!parsedEvent) return;
    let event = parsedEvent;
    if (remoteDeviceId) {
      const localKey = fromHostDraftSessionKey(event.sessionKey, remoteDeviceId);
      if (hasPendingRemoteOwnership(localKey)) {
        deferPreOwnershipRemoteEvent(scopedKey(localKey), remoteDeviceId, event);
        if (
          adapter.resolveRemoteSessionDeviceId?.(localKey) ||
          ((pendingLegacySessions.has(localKey) || pendingReplaySessions.has(localKey)) &&
            adapter.isKnownLocalSession?.(localKey))
        ) {
          resumeLegacyDrafts();
        }
        return;
      }
    }
    const preservedComments =
      !remoteDeviceId && event.op === 'clear' && event.draft?.browserComments?.length
        ? event.draft.browserComments.map(fromHostBrowserComment)
        : undefined;
    if (!remoteDeviceId && window.electronAPI?.hostClientMode) {
      const fromEmptyText =
        parsedEvent.op === 'setText' && parsedEvent.draft === null && parsedEvent.clearedAt !== undefined;
      event = normalizeEmptyTextTombstone(event);
      const localKey = fromHostDraftSessionKey(event.sessionKey);
      const key = scopedKey(localKey);
      if (!isLocalProjection(localKey, key)) return;
      if ((lastRevisionByKey.get(hostRevisionKey(key)) ?? -1) >= event.revision) return;
      if (event.op === 'clear' && event.clearedAt !== undefined) {
        const revKey = hostRevisionKey(key);
        const pendingClearBatch = !event.sourceDeviceId
          ? (localClearBatchByKey.get(revKey) ?? pendingLocalClearRecoveriesByKey.get(revKey))
          : undefined;
        const preserveRequestedAt =
          pendingClearBatch &&
          pendingClearBatch.requestedAt >= 0 &&
          hasExpectedPendingLocalClear(pendingClearBatch)
            ? pendingClearBatch.requestedAt
            : undefined;
        if (awaitingLocalOwnership(localKey)) {
          pendingClearBatch?.observedClearRevisions.add(event.revision);
          recordConsumedHostClear(revKey, event.revision, event.clearedAt);
          return;
        }
        if (!pendingRemoteSnapshots.has(localKey)) {
          retireHostPersistence(key, localKey, event.clearedAt, true, undefined, undefined, preserveRequestedAt);
        }
      }
      if (
        event.op === 'clear' &&
        !shouldClearHostProjection(localKey, event.clearedAt, Boolean(preservedComments?.length))
      ) {
        if (event.clearedAt !== undefined) recordConsumedHostClear(hostRevisionKey(key), event.revision, event.clearedAt);
        retainLocalDraftOverClear(
          event.sessionKey,
          event.revision,
          event.clearedAt,
          event.sourceDeviceId ? 'peer' : 'unverified',
          fromEmptyText,
        );
        return;
      }
    } else if (!remoteDeviceId && event.op === 'clear' && event.clearedAt !== undefined) {
      const localKey = fromHostDraftSessionKey(event.sessionKey);
      const key = scopedKey(localKey);
      const revKey = hostRevisionKey(key);
      if (
        isLocalProjection(localKey, key) &&
        isLocalClearPending(revKey) &&
        (lastRevisionByKey.get(revKey) ?? -1) < event.revision
      ) {
        const pendingClearBatch = !event.sourceDeviceId
          ? (localClearBatchByKey.get(revKey) ?? pendingLocalClearRecoveriesByKey.get(revKey))
          : undefined;
        const preserveRequestedAt =
          pendingClearBatch &&
          pendingClearBatch.requestedAt >= 0 &&
          hasExpectedPendingLocalClear(pendingClearBatch)
            ? pendingClearBatch.requestedAt
            : undefined;
        recordConsumedHostClear(revKey, event.revision, event.clearedAt);
        if (!awaitingLocalOwnership(localKey) && !pendingRemoteSnapshots.has(localKey)) {
          retireHostPersistence(key, localKey, event.clearedAt, true, undefined, undefined, preserveRequestedAt);
          if (preserveRequestedAt !== undefined) {
            const queued = queuedLocalTextByKey.get(key);
            const currentText = queued ? queued.textDoc : adapter.getDraftSnapshot(localKey).text;
            upgradeQueuedLocalClearBaseline(
              localKey,
              key,
              currentText,
              {
                revision: event.revision,
                clearedAt: event.clearedAt,
                requestedAt: preserveRequestedAt,
              },
              preserveRequestedAt,
            );
          }
        }
      }
    }
    if (activeImeCompositions.size > 0) {
      deferredIncomingEvents.push({ event, remoteDeviceId, ownerStamp });
      return;
    }
    if (remoteDeviceId && event.clearedAt !== undefined && !event.draft) {
      const eventKey = scopedKey(fromHostDraftSessionKey(event.sessionKey, remoteDeviceId));
      recordConsumedHostClear(hostRevisionKey(eventKey, remoteDeviceId), event.revision, event.clearedAt);
    }
    if (!remoteDeviceId && window.electronAPI?.hostClientMode && event.op === 'clear' && event.clearedAt !== undefined) {
      const key = scopedKey(fromHostDraftSessionKey(event.sessionKey));
      recordConsumedHostClear(hostRevisionKey(key), event.revision, event.clearedAt);
    }
    if (event.op === 'clear') {
      if (!remoteDeviceId && !event.sourceDeviceId) {
        const localKey = fromHostDraftSessionKey(event.sessionKey);
        const key = scopedKey(localKey);
        const revKey = hostRevisionKey(key);
        if (isLocalProjection(localKey, key) && (lastRevisionByKey.get(revKey) ?? -1) < event.revision) {
          const pending = localClearBatchByKey.get(revKey) ?? pendingLocalClearRecoveriesByKey.get(revKey);
          pending?.observedClearRevisions.add(event.revision);
        }
      }
      applyClearEvent(
        event.sessionKey,
        event.revision,
        remoteDeviceId,
        event.sourceDeviceId,
        event.clearedAt,
        preservedComments,
      );
      return;
    }
    applyRecord(event.draft ?? {
      sessionKey: event.sessionKey,
      text: '',
      attachments: [],
      revision: event.revision,
      updatedAt: event.updatedAt,
    }, event.op, remoteDeviceId, undefined, event.clearedAt);
  }

  function upgradeQueuedLocalClearBaseline(
    localKey: string,
    key: string,
    textDoc: JSONContent | null,
    baseline: PersistedLocalClearBaseline,
    requiredRequestedAt?: number,
  ): void {
    if (!textDoc) return;
    const marked = updateMissingHostDraft(key, textDoc, undefined, false, {
      localClearBaseline: baseline,
      ...(requiredRequestedAt !== undefined ? { requiredLocalClearRequestedAt: requiredRequestedAt } : {}),
    });
    if (!marked) return;
    initialReplayByKey.set(key, {
      sessionId: localKey,
      text: textDoc,
      updatedAt: marked.updatedAt,
      ...(marked.gestureAt !== undefined ? { gestureAt: marked.gestureAt } : {}),
      ...(marked.localClearBaseline ? { localClearBaseline: marked.localClearBaseline } : {}),
    });
  }

  function retainLocalDraftOverClear(
    sessionKey: string,
    revision: number,
    clearedAt: number | undefined,
    attribution: 'own' | 'peer' | 'unverified',
    fromEmptyText = false,
  ): void {
    const localKey = fromHostDraftSessionKey(sessionKey);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key);
    if (!isDraftSnapshotCurrent(revKey, revision)) return;
    if (lastRevisionByKey.get(revKey) === revision) {
      if (syncedTextByHostKey.get(revKey)?.retained) return;
    } else {
      bumpClearEpoch(key);
      recordRecoveryClear(key, clearedAt);
    }
    if (clearedAt !== undefined) recordRecoveryClear(key, clearedAt);
    const pending = localClearBatchByKey.get(revKey) ?? pendingLocalClearRecoveriesByKey.get(revKey);
    const expectedLocalClear = Boolean(
      pending && attribution !== 'peer' && hasExpectedPendingLocalClear(pending),
    );
    if (pending && attribution !== 'peer') pending.observedClearRevisions.add(revision);
    lastRevisionByKey.set(revKey, revision);
    localClearRevisionByKey.set(
      revKey,
      Math.max(localClearRevisionByKey.get(revKey) ?? 0, revision),
    );
    confirmedLocalWriteByRevKey.delete(revKey);
    const queued = queuedLocalTextByKey.get(key);
    const inFlightLocalText = inFlightLocalTextDoneByKey.get(key)?.write;
    const pendingLocalDeletion = Boolean(
      !pending &&
      fromEmptyText &&
      attribution === 'unverified' &&
      inFlightLocalText &&
      inFlightLocalText.plain.trim().length === 0 &&
      queued?.unverifiedClearRevision === undefined,
    );
    const currentText = adapter.getDraftSnapshot(localKey).text;
    const richKey = JSON.stringify(currentText ?? null);
    const newerEdit = queued && clearedAt !== undefined && effectiveDraftTime(queued) > clearedAt;
    if (queued && (expectedLocalClear || pendingLocalDeletion || newerEdit) &&
        JSON.stringify(queued.textDoc ?? null) === richKey) {
      queued.clearEpoch = clearEpochByKey.get(key) ?? 0;
      if ((expectedLocalClear || pendingLocalDeletion) && !newerEdit && attribution === 'unverified') {
        queued.unverifiedClearRevision = revision;
        queued.unverifiedClearClearedAt = clearedAt;
      } else {
        delete queued.unverifiedClearRevision;
        delete queued.unverifiedClearClearedAt;
        if (!expectedLocalClear) advanceQueuedLocalBaseline(key, revision);
      }
      if (pendingLocalDeletion && inFlightLocalText && clearedAt !== undefined) {
        upgradeQueuedLocalClearBaseline(localKey, key, queued.textDoc, {
          revision, clearedAt, ...(!newerEdit ? { requestedAt: effectiveDraftTime(inFlightLocalText) } : {}),
        });
      } else if (expectedLocalClear && clearedAt !== undefined && pending) {
        const keepPendingRequest = hasExpectedPendingLocalClear(pending);
        const baseline: PersistedLocalClearBaseline =
          (keepPendingRequest || (!newerEdit && attribution === 'unverified')) && pending.requestedAt >= 0
            ? { revision, clearedAt, requestedAt: pending.requestedAt }
            : { revision, clearedAt };
        upgradeQueuedLocalClearBaseline(localKey, key, queued.textDoc, baseline);
      }
      rememberSyncedText(revKey, revision, '', 'null');
    } else {
      queuedLocalTextByKey.delete(key);
      if (expectedLocalClear && clearedAt !== undefined && pending && pending.requestedAt >= 0) {
        const keepPendingRequest = hasExpectedPendingLocalClear(pending);
        const baseline: PersistedLocalClearBaseline =
          keepPendingRequest || attribution === 'unverified'
            ? { revision, clearedAt, requestedAt: pending.requestedAt }
            : { revision, clearedAt };
        upgradeQueuedLocalClearBaseline(localKey, key, currentText, baseline, pending.requestedAt);
      } else if (attribution === 'peer' && clearedAt !== undefined) {
        retireHostPersistence(key, localKey, clearedAt, true);
      }
      rememberSyncedText(revKey, revision, '', 'null', { richKey, edit: localEdits.get(key) ?? 0 });
    }
    observedLocalSpills.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    syncedBrowserCommentsSigByKey.delete(key);
  }

  function settledEditorSnapshot(localKey: string) {
    if (isComposingDraft(localKey)) return;
    const generation = ownerGeneration;
    adapter.flushEditor(localKey);
    const current = adapter.getDraftSnapshot(localKey);
    if (generation !== ownerGeneration || isComposingDraft(localKey) || current.hasPendingLocalTextTimer) return;
    return current;
  }

  function projectRemoteDraft(localKey: string, deviceId: string, text: JSONContent | null, updatedAt: number): void {
    const key = scopedKey(localKey);
    const existing = settledEditorSnapshot(localKey);
    if (!existing) return;
    const existingRichKey = JSON.stringify(existing.text ?? null);
    const restored = restoredHostFallbacks.get(key);
    const replacesFallback = Boolean(
      restored && updatedAt >= effectiveDraftTime(restored) && existingRichKey === JSON.stringify(restored.text),
    );
    const localSynced = syncedTextByHostKey.get(hostRevisionKey(key));
    const replacesUntouchedHost = Boolean(
      existing.text && isUntouchedHostText(key, localSynced, existingRichKey),
    );
    if (!replacesFallback && !replacesUntouchedHost && (text === null || existing.text)) return;
    restoredHostFallbacks.delete(key);
    clearUntouchedHostProjection(key);
    adapter.applySyncedState(localKey, { op: 'hydrate', text, targetDeviceId: deviceId });
  }

  function shouldClearHostProjection(
    localKey: string,
    clearedAt?: number,
    ignoreBrowserComments = false,
  ): boolean {
    const current = settledEditorSnapshot(localKey);
    if (!current) return false;
    const key = scopedKey(localKey);
    const attachments = syncedAttachmentIdsByKey.get(key);
    const isSynced = (file: AttachedFile) => attachments?.get(file.id)?.signature === attachmentSignature(file, 'local');
    const restored = restoredHostFallbacks.get(key);
    if (restored && JSON.stringify(current.text) === JSON.stringify(restored.text)) {
      if (clearedAt !== undefined && clearedAt >= effectiveDraftTime(restored)) {
        restoredHostFallbacks.delete(key);
        adapter.applySyncedState(localKey, {
          op: 'hydrate', text: null, attachments: current.attachments.filter(file => !isSynced(file)),
        });
      }
      return false;
    }
    const synced = syncedTextByHostKey.get(hostRevisionKey(key));
    return Boolean(synced
      && confirmedEdits.get(key) === (localEdits.get(key) ?? 0)
      && !inFlightTextByKey.has(key) && !queuedLocalTextByKey.has(key)
      && !captureLocalComposerDraftStaging(key, current.text)
      && synced.richKey === JSON.stringify(current.text ?? null)
      && areLocalExtrasSaved(localKey, ignoreBrowserComments));
  }

  function areLocalExtrasSaved(localKey: string, ignoreBrowserComments = false): boolean {
    const key = scopedKey(localKey);
    const current = adapter.getDraftSnapshot(localKey);
    const attachments = syncedAttachmentIdsByKey.get(key);
    const localCommentsSig = browserCommentsSignature(current.browserComments ?? []);
    const syncedCommentsSig = syncedBrowserCommentsSigByKey.get(key) ?? '[]';
    const commentsSynced =
      ignoreBrowserComments ||
      (!inFlightBrowserCommentsByKey.has(key) &&
        !queuedBrowserCommentsByKey.has(key) &&
        !dirtyBrowserCommentsKeys.has(key) &&
        localCommentsSig !== '' &&
        localCommentsSig === syncedCommentsSig);
    return commentsSynced
      && !pendingLocalRemovedByKey.has(key)
      && current.attachments.every(file => attachments?.get(file.id)?.signature === attachmentSignature(file, 'local'))
      && current.attachments.length === (attachments?.size ?? 0);
  }

  function isSyncedTextEmpty(synced: { plain: string; richKey: string } | undefined): boolean {
    if (!synced) return true;
    if (synced.plain.trim().length > 0) return false;
    if (synced.richKey === 'null') return true;
    try {
      return !tiptapDocHasContent(JSON.parse(synced.richKey) as JSONContent | null);
    } catch {
      return false;
    }
  }

  function isDraftSaved(localKey: string): boolean {
    if (isComposingDraft(localKey)) return false;
    adapter.flushEditor(localKey);
    const { text, attachments, browserComments, hasPendingLocalTextTimer } = adapter.getDraftSnapshot(localKey);
    const target = resolveTarget(localKey, false);
    if (!target) return !tiptapDocHasContent(text) && attachments.length === 0 && !browserComments?.length;
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const emptyText = !tiptapDocHasContent(text)
      && composerDocumentToPlainText(text).trim().length === 0
      && !hasPendingLocalTextTimer
      && !inFlightTextByKey.has(key)
      && !queuedLocalTextByKey.has(key)
      && !imeDeferredTextKeys.has(key)
      && !dirtyRemoteTextByKey.has(key)
      && !pendingRemoteClearsByKey.has(key)
      && !isLocalClearPending(revKey)
      && isSyncedTextEmpty(syncedTextByHostKey.get(revKey));
    if (target.kind === 'local') return emptyText ? areLocalExtrasSaved(localKey) : shouldClearHostProjection(localKey);
    const synced = syncedAttachmentIdsByKey.get(key);
    const pendingClear = pendingRemoteClearsByKey.get(key);
    const pendingRemoved = pendingRemoteRemovedByKey.get(key);
    const dirtyRemote = dirtyRemoteTextByKey.get(key);
    const pendingRemovedIds = pendingRemoved ? [...pendingRemoved.ids.keys()] : [];
    const hasInFlightRemoteRemoval = Boolean(
      pendingRemoved && [...pendingRemoved.ids.values()].some((item) => item.inFlight),
    );
    if (
      browserComments?.length
      || hasPendingLocalTextTimer
      || imeDeferredTextKeys.has(key)
      || inFlightTextByKey.has(key)
      || Boolean(pendingClear?.request)
      || hasInFlightRemoteRemoval
      || !attachments.every((f) => synced?.has(f.id) && getPendingAttachmentUpload(key, f, target, synced) === null)
    ) {
      return false;
    }
    const plainNonEmpty = composerDocumentToPlainText(text).trim().length > 0;
    if (!pendingClear && !dirtyRemote && pendingRemovedIds.length === 0) {
      return emptyText || isTextSynced(key, revKey, text)
        || (plainNonEmpty && isRemoteComposerDraftPersisted(key, target.deviceId, { text }));
    }
    if (tiptapDocHasContent(text) && !plainNonEmpty) return false;
    return isRemoteComposerDraftPersisted(key, target.deviceId, {
      ...(dirtyRemote || tiptapDocHasContent(text)
        ? { text: plainNonEmpty ? text : null }
        : {}),
      ...(dirtyRemote ? { dirtyText: { updatedAt: dirtyRemote.updatedAt } } : {}),
      ...(pendingClear ? { pendingClear } : {}),
      ...(pendingRemovedIds.length ? { pendingRemovedAttachmentIds: pendingRemovedIds } : {}),
    });
  }

  function ensureSubscriptions(): void {
    if (!stopLocalProjectionSubscriptions && usesDesktopDraftOwnerStamp()) {
      const refreshActiveProjection = () => {
        listRequest++;
        const owner = adapter.getActiveOwnerId();
        if (localProjectionConnection === null) return;
        if (!owner || !captureLocalDraftOwner(owner)) return;
        void refreshOwnerDrafts(owner, adapter.getOwnerPrefix(), 'reconnect').catch(err => {
          log.warn('deferred composer draft hydration failed', err);
        });
      };
      const offOwner = subscribeDataOwnerGeneration(refreshActiveProjection);
      const hostConnection = window.electronAPI?.hostClientMode ? window.electronAPI.hostConnection : undefined;
      const offConnection = hostConnection?.onStateChanged(state => {
        const next = state.status === 'connected' ? state.connection : null;
        const previous = localProjectionConnection;
        if (next === previous) return;
        localProjectionConnection = next;
        if (next === null || previous !== undefined) refreshActiveProjection();
      });
      stopLocalProjectionSubscriptions = () => { offOwner(); offConnection?.(); };
    }
    if (!localPushUnsub && window.electronAPI?.composerDraft?.onChanged) {
      localPushUnsub = window.electronAPI.composerDraft.onChanged((event, ownerStamp) => {
        handleIncomingEvent(event, undefined, ownerStamp);
      });
    }
    if (!remotePushUnsub && window.electronAPI?.deviceLink?.onRemotePush) {
      remotePushUnsub = window.electronAPI.deviceLink.onRemotePush((push) => {
        if (push.channel !== 'maker:composer-draft:changed') return;
        handleIncomingEvent(push.payload, push.deviceId);
      });
    }
  }

  async function invokeMutate(
    target: DraftSyncTarget,
    mutation: ComposerDraftMutation,
    localOwner?: DataOwnerGeneration,
  ) {
    if (target.kind === 'local') {
      const api = window.electronAPI?.composerDraft;
      if (!api) return null;
      return invokeLocalDraftMutation(api, mutation, localOwner);
    }
    if (isRemoteDeviceUnsupported(target.deviceId)) return null;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return null;
    const peerAtRequest = markRemotePeerRequest(target.deviceId);
    try {
      const raw = await invoke(target.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [mutation]);
      recordRemoteDraftCallAccepted(target.deviceId, peerAtRequest);
      return parseComposerDraftMutateResult(raw);
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        recordRemoteDeviceUnsupported(target.deviceId, peerAtRequest, COMPOSER_DRAFT_MUTATE_CHANNEL, err);
        return null;
      }
      throw err;
    }
  }

  async function flushPendingClearForKey(
    key: string,
    ownerId: string,
    generation: number,
    isFirstSend = false,
  ): Promise<boolean> {
    const pending = pendingRemoteClearsByKey.get(key);
    if (!pending) return true;
    if (pending.ownerId !== ownerId || !isOwnerGenerationCurrent(ownerId, generation)) {
      return false;
    }
    pending.request ??= sendPendingRemoteClear(key, pending, ownerId, generation, isFirstSend).finally(() => {
      pending.request = undefined;
    });
    return pending.request;
  }

  async function invokeRemoteGet(
    deviceId: string,
    sessionKey: string,
  ): Promise<ComposerDraftGetResult | null> {
    if (isRemoteDeviceUnsupported(deviceId)) return null;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return null;
    const peerAtRequest = markRemotePeerRequest(deviceId);
    try {
      const raw = await invoke(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      recordRemoteDraftCallAccepted(deviceId, peerAtRequest);
      return parseComposerDraftGetResult(raw);
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        recordRemoteDeviceUnsupported(deviceId, peerAtRequest, COMPOSER_DRAFT_GET_CHANNEL, err);
        return null;
      }
      throw err;
    }
  }

  function confirmPendingRemoteClear(
    key: string,
    pending: PendingRemoteClearEntry,
    revision: number,
    currentDraft: ComposerDraftRecord | null = null,
  ): void {
    const revKey = hostRevisionKey(key, pending.deviceId);
    lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, revision));
    const dirty = dirtyRemoteTextByKey.get(key);
    if (
      pendingRemoteClearsByKey.get(key) === pending &&
      dirty?.deviceId === pending.deviceId &&
      dirty.baseRevision !== undefined &&
      dirty.baseRevision < revision
    ) {
      dirty.baseRevision = revision;
    }
    localClearRevisionByKey.set(
      revKey,
      Math.max(localClearRevisionByKey.get(revKey) ?? 0, revision),
    );
    settleRemoteClear(key, pending, revision, currentDraft);
  }

  function clearPendingRemoteDraft(
    key: string,
    pending: PendingRemoteClearEntry,
    revision: number,
    clearedAt?: number,
    currentDraft?: ComposerDraftRecord | null,
  ): void {
    if (pendingRemoteClearsByKey.get(key) !== pending) return;
    const revKey = hostRevisionKey(key, pending.deviceId);
    lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, revision));
    localClearRevisionByKey.set(
      revKey,
      Math.max(localClearRevisionByKey.get(revKey) ?? 0, revision),
    );
    bumpClearEpoch(key);
    pendingRemoteClearsByKey.delete(key);
    dirtyRemoteTextByKey.delete(key);
    adapter.flushEditor(pending.localKey);
    dirtyRemoteTextByKey.delete(key);
    adapter.applySyncedState(pending.localKey, {
      op: 'clear',
      text: null,
      attachments: [],
      targetDeviceId: pending.deviceId,
    });
    rememberSyncedText(revKey, revision, '', 'null');
    removePersistedRemoteComposerDraft(key, {
      deviceId: pending.deviceId,
      sessionKey: pending.sessionKey,
      revision,
      clearedAt,
    });
    const record = pending.latestRecord && pending.latestRecord.revision > revision
      ? pending.latestRecord
      : currentDraft;
    if (record) {
      applyRecord(record, 'hydrate', pending.deviceId, undefined, clearedAt);
    }
  }

  function reconcileEmptyTextRemoteDraft(
    key: string,
    pending: PendingRemoteClearEntry,
    draft: ComposerDraftRecord,
    revision: number,
    clearedAt: number | undefined,
    pushedRev: number | undefined,
    pushedClearedAt: number | undefined,
  ): 'handled' | 'defer' | 'unhandled' {
    if (draft.text.trim().length > 0) return 'unhandled';
    const dirty = dirtyRemoteTextByKey.get(key);
    const matchingDirty = dirty?.deviceId === pending.deviceId ? dirty : undefined;
    if (
      !matchingDirty ||
      matchingDirty.baseRevision === undefined ||
      matchingDirty.baseRevision >= revision
    ) {
      return 'unhandled';
    }
    if (clearedAt !== undefined) {
      const sameClear = pushedClearedAt !== undefined && clearedAt === pushedClearedAt;
      const dirtyNewer = effectiveDraftTime(matchingDirty) > clearedAt;
      if (sameClear || dirtyNewer) {
        confirmPendingRemoteClear(key, pending, revision, draft);
        return 'handled';
      }
      if (pushedRev === undefined) return 'defer';
      clearPendingRemoteDraft(key, pending, revision, clearedAt, draft);
      return 'handled';
    }
    return pushedRev !== undefined ? 'defer' : 'unhandled';
  }

  async function sendPendingRemoteClear(
    key: string,
    pending: PendingRemoteClearEntry,
    ownerId: string,
    generation: number,
    isFirstSend: boolean,
  ): Promise<boolean> {
    if (isRemoteDeviceRefusedOnCurrentLink(pending.deviceId)) {
      pendingRemoteClearsByKey.delete(key);
      persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
      return true;
    }
    const revKey = hostRevisionKey(key, pending.deviceId);
    const pushedAtStart = pending.pushedClearRevision;
    const pushedClearedAtAtStart = pending.pushedClearedAt;
    const attemptedAtStart = Boolean(pending.attempted);
    const verifyClear = pushedAtStart !== undefined || (
      attemptedAtStart && pending.reason === 'manual' &&
      dirtyRemoteTextByKey.get(key)?.deviceId === pending.deviceId
    );
    const baseRevision = pending.baseRevision ?? (verifyClear || !isFirstSend ? 0 : undefined);
    let inFlight = false;
    try {
      if (verifyClear) {
        const got = await invokeRemoteGet(pending.deviceId, pending.sessionKey);
        if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
        if (pendingRemoteClearsByKey.get(key) !== pending) return true;
        if (!got) {
          settlePushedRemoteClear(key, pending);
          if (pendingRemoteClearsByKey.get(key) !== pending) return true;
          if (isRemoteDeviceRefusedOnCurrentLink(pending.deviceId)) {
            pendingRemoteClearsByKey.delete(key);
            persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
            return true;
          }
          return false;
        }
        if (got.sessionKey !== pending.sessionKey || !isDraftSnapshotCurrent(revKey, got.revision)) return false;
        if (pushedAtStart !== undefined && got.revision < pushedAtStart) return false;
        if (got.draft) {
          const outcome = reconcileEmptyTextRemoteDraft(
            key,
            pending,
            got.draft,
            got.revision,
            got.clearedAt,
            pushedAtStart,
            pushedClearedAtAtStart,
          );
          if (outcome === 'handled') return true;
          if (outcome === 'defer') return false;
          if (pushedAtStart !== undefined) {
            lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, got.revision));
            settleRemoteClear(key, pending, got.revision, got.draft);
            return true;
          }
        } else if (got.clearedAt !== undefined) {
          const dirty = dirtyRemoteTextByKey.get(key);
          const sameClear = pushedClearedAtAtStart !== undefined && got.clearedAt === pushedClearedAtAtStart;
          const dirtyNewer = dirty?.deviceId === pending.deviceId && effectiveDraftTime(dirty) > got.clearedAt;
          if (sameClear || dirtyNewer) {
            confirmPendingRemoteClear(key, pending, got.revision);
            return true;
          }
          if (pushedAtStart === undefined) return false;
          applyClearEvent(pending.sessionKey, got.revision, pending.deviceId, undefined, got.clearedAt);
          if (pendingRemoteClearsByKey.get(key) === pending) {
            clearPendingRemoteDraft(key, pending, got.revision, got.clearedAt);
          }
          return true;
        }
      }
      pending.attempted = true;
      inFlightLocalClearsByKey.set(revKey, (inFlightLocalClearsByKey.get(revKey) ?? 0) + 1);
      inFlight = true;
      const res = await invokeMutate(
        { kind: 'remote', deviceId: pending.deviceId, sessionKey: pending.sessionKey },
        {
          op: 'clear',
          sessionKey: pending.sessionKey,
          reason: pending.reason,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
          updatedAt: pending.gestureAt ?? pending.clearedAt,
        },
      );
      if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
      if (!res) {
        settlePushedRemoteClear(key, pending);
        if (pendingRemoteClearsByKey.get(key) !== pending) return true;
        if (isRemoteDeviceRefusedOnCurrentLink(pending.deviceId)) {
          pendingRemoteClearsByKey.delete(key);
          persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
        }
        return false;
      }
      lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
      if (!res.draft && res.clearedAt !== undefined) {
        recordConsumedHostClear(revKey, res.revision, res.clearedAt);
      }
      if (pendingRemoteClearsByKey.get(key) !== pending) return true;
      if (!res.applied && res.draft) {
        const outcome = reconcileEmptyTextRemoteDraft(
          key,
          pending,
          res.draft,
          res.revision,
          res.clearedAt,
          pushedAtStart,
          pushedClearedAtAtStart,
        );
        if (outcome === 'handled') return true;
        if (outcome === 'defer') return false;
        settleRemoteClear(key, pending, res.revision, res.draft);
        return true;
      }
      const dirty = dirtyRemoteTextByKey.get(key);
      const matchingDirty = dirty?.deviceId === pending.deviceId ? dirty : undefined;
      const pushedRev = pending.pushedClearRevision;
      const pushedAt = pending.pushedClearedAt;
      if (pushedRev !== undefined && pushedRev !== res.revision) {
        const effectiveRev = Math.max(res.revision, pushedRev);
        const dirtyNewerThanPeer = Boolean(
          matchingDirty && pushedAt !== undefined && effectiveDraftTime(matchingDirty) > pushedAt,
        );
        if (matchingDirty && !dirtyNewerThanPeer) {
          clearPendingRemoteDraft(key, pending, effectiveRev, pushedAt ?? res.clearedAt);
        } else {
          confirmPendingRemoteClear(key, pending, effectiveRev);
        }
        return true;
      }
      const confirmedEmptyManualClear =
        pending.reason === 'manual' &&
        pushedAtStart === undefined &&
        !res.draft &&
        res.clearedAt !== undefined &&
        ((!attemptedAtStart && !pending.hadSyncedDraft) ||
          (matchingDirty !== undefined && effectiveDraftTime(matchingDirty) > res.clearedAt));
      if (res.applied || confirmedEmptyManualClear) {
        confirmPendingRemoteClear(key, pending, res.revision);
      } else if (
        pending.reason === 'manual' &&
        !res.draft &&
        res.clearedAt !== undefined &&
        matchingDirty
      ) {
        if (verifyClear && pushedAtStart === undefined) return false;
        clearPendingRemoteDraft(key, pending, res.revision, res.clearedAt);
      } else {
        settleRemoteClear(key, pending, res.revision, res.draft);
      }
      return true;
    } catch {
      if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
      settlePushedRemoteClear(key, pending);
      return !pendingRemoteClearsByKey.has(key);
    } finally {
      if (inFlight && isOwnerGenerationCurrent(ownerId, generation)) {
        const nextCount = (inFlightLocalClearsByKey.get(revKey) ?? 0) - 1;
        if (nextCount > 0) inFlightLocalClearsByKey.set(revKey, nextCount);
        else inFlightLocalClearsByKey.delete(revKey);
      }
    }
  }

  function applyRemoteTextResponse(
    localKey: string,
    { deviceId, sessionKey }: Extract<DraftSyncTarget, { kind: 'remote' }>,
    sent: DraftTextWrite,
    response: ComposerDraftMutateResult,
    confirmRecovery: (() => void) | undefined,
  ): void {
    const { plain, richKey, textDoc, updatedAt, gestureAt } = sent;
    const hostUpdatedAt = gestureAt ?? updatedAt;
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, deviceId);
    if (!isDraftSnapshotCurrent(revKey, response.revision)) {
      const confirmed = syncedTextByHostKey.get(revKey);
      if (!confirmed || !isDraftSnapshotCurrent(revKey, confirmed.revision)) return;
      if (activeImeCompositions.size > 0 || hasConflictingTextWrite(key, confirmed)) return;
      adapter.flushEditor(localKey);
      const localText = readLocalDraftText(localKey, key, revKey);
      const dirtyBefore = dirtyRemoteTextByKey.get(key);
      const confirmsLocalText = matchesDraftText(localText, confirmed);
      const confirmsPendingTimer = confirmsLocalText && localText.hasPendingLocalTextTimer;
      if (!retireConfirmedRemoteText(key, confirmed, confirmsPendingTimer) && !confirmsPendingTimer) return;
      if (confirmsLocalText) {
        adapter.applySyncedState(localKey, { op: 'setText', text: localText.text, targetDeviceId: deviceId });
      }
      persistRemoteSnapshot(
        key,
        localKey,
        deviceId,
        sessionKey,
        undefined,
        dirtyRemoteTextByKey.get(key)?.updatedAt ?? confirmed.textUpdatedAt,
        {
          revision: confirmed.revision,
          localUpdatedAt: dirtyBefore?.updatedAt ?? updatedAt,
          localEffectiveAt: dirtyBefore ? (dirtyBefore.gestureAt ?? dirtyBefore.updatedAt) : hostUpdatedAt,
          expectedText: normalizedPersistedText(dirtyBefore?.textDoc ?? textDoc),
        },
      );
      return;
    }
    lastRevisionByKey.set(revKey, response.revision);
    if (response.applied && !response.draft && response.clearedAt !== undefined) {
      recordConsumedHostClear(revKey, response.revision, response.clearedAt);
    }
    const confirmedEmpty = !response.draft && plain.trim().length === 0;
    if (!response.applied && confirmedEmpty && remoteSessionDeviceFor(localKey, key) === deviceId) {
      confirmRecovery?.();
    }
    if (!response.applied && !response.draft && response.clearedAt !== undefined && hostUpdatedAt <= response.clearedAt) {
      const current = settledEditorSnapshot(localKey);
      const pending = dirtyRemoteTextByKey.get(key);
      if (current && matchesDirtyRemoteVersion(pending, sent) &&
          current.attachments.length === 0 &&
          (!current.text || JSON.stringify(current.text) === richKey)) {
        applyClearEvent(sessionKey, response.revision, deviceId, undefined, response.clearedAt);
        return;
      }
      if (!confirmedEmpty) return;
    }
    if (!response.applied && !confirmedEmpty &&
        (!response.draft || response.draft.revision < response.revision)) {
      return;
    }

    const dirtyBefore = dirtyRemoteTextByKey.get(key);
    if (!response.applied && response.draft) {
      const retiredSent =
        matchesDirtyRemoteVersion(dirtyBefore, sent) && retireConfirmedRemoteText(key, sent);
      applyRecord(
        response.draft,
        'setText',
        deviceId,
        retiredSent ? { updatedAt, effectiveAt: hostUpdatedAt, textDoc } : undefined,
      );
      return;
    }

    const retired = retireConfirmedRemoteText(key, sent);

    const remaining = dirtyRemoteTextByKey.get(key);
    if (
      response.applied &&
      remaining &&
      remaining.baseRevision !== undefined &&
      remaining.baseRevision < response.revision
    ) {
      remaining.baseRevision = response.revision;
    }
    const confirmedAt = retired && dirtyBefore ? Math.max(updatedAt, dirtyBefore.updatedAt) : updatedAt;
    const confirmedEffectiveAt =
      retired && dirtyBefore
        ? Math.max(hostUpdatedAt, dirtyBefore.gestureAt ?? dirtyBefore.updatedAt)
        : hostUpdatedAt;
    const snapshotUpdatedAt = Math.max(
      confirmedEffectiveAt,
      response.draft?.updatedAt ?? (confirmedEmpty ? response.clearedAt : undefined) ?? 0,
    );
    rememberSyncedText(
      revKey,
      response.revision,
      plain,
      richKey,
      undefined,
      undefined,
      confirmedEffectiveAt,
    );
    persistRemoteSnapshot(
      key,
      localKey,
      deviceId,
      sessionKey,
      remaining ? remaining.textDoc : confirmedEmpty && !response.applied ? null : textDoc,
      remaining?.updatedAt ?? snapshotUpdatedAt,
      {
        revision: response.revision,
        localUpdatedAt: confirmedAt,
        localEffectiveAt: confirmedEffectiveAt,
        expectedText: normalizedPersistedText(dirtyBefore?.textDoc ?? textDoc),
      },
    );
  }

  function applyAttachmentResponse(
    localKey: string,
    target: DraftSyncTarget,
    { applied, draft, revision, clearedAt }: ComposerDraftMutateResult,
    op: 'addAttachment' | 'removeAttachment',
  ): void {
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    if (!isDraftSnapshotCurrent(revKey, revision)) return;
    if (target.kind === 'local' && isLocalClearPending(revKey)) {
      const updates = getPendingLocalClearUpdates(revKey);
      updates.attachmentRevision = Math.max(updates.attachmentRevision ?? 0, revision);
      if (applied && !updates.records.has(revision)) {
        if (draft?.revision === revision && draft.sessionKey === target.sessionKey) {
          stashLocalClearRecord(revKey, draft, op);
        } else if (!draft && clearedAt !== undefined) {
          stashLocalClearRecord(revKey, {
            sessionKey: target.sessionKey, revision, updatedAt: clearedAt, text: '', attachments: [],
          }, op);
        }
      }
      return;
    }
    lastRevisionByKey.set(revKey, revision);
    if (target.kind === 'remote' && applied && !draft && clearedAt !== undefined) {
      recordConsumedHostClear(revKey, revision, clearedAt);
    }
    const dirty = dirtyRemoteTextByKey.get(key);
    if (target.kind !== 'remote' || pendingRemoteClearsByKey.has(key) || !dirty) return;
    if (draft ? draft.revision !== revision || draft.sessionKey !== target.sessionKey : clearedAt === undefined) return;

    const text = { plain: draft?.text ?? '', richKey: JSON.stringify(draft ? docFromDraftRecord(draft) : null) };
    if (!matchesDraftText(dirty, text)) return;
    const dirtyEffectiveAt = dirty.gestureAt ?? dirty.updatedAt;
    rememberSyncedText(
      revKey,
      revision,
      text.plain,
      text.richKey,
      undefined,
      undefined,
      dirtyEffectiveAt,
    );
    if (retireConfirmedRemoteText(key, text)) {
      persistRemoteSnapshot(
        key,
        localKey,
        target.deviceId,
        target.sessionKey,
        undefined,
        dirtyEffectiveAt,
        {
          revision,
          localUpdatedAt: dirty.updatedAt,
          localEffectiveAt: dirtyEffectiveAt,
          expectedText: normalizedPersistedText(dirty.textDoc),
        },
      );
    }
  }

  async function flushRemotePendingForKey(
    key: string,
    localKey: string,
    deviceId: string,
    sessionKey: string,
    ownerId: string,
    generation: number,
  ): Promise<boolean> {
    if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    if (pendingRemoteClearsByKey.has(key)) {
      const cleared = await flushPendingClearForKey(key, ownerId, generation);
      if (
        !cleared ||
        !isOwnerGenerationCurrent(ownerId, generation) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return false;
      }
    }

    const pendingRemoved = pendingRemoteRemovedByKey.get(key);
    if (pendingRemoved && pendingRemoved.ownerId === ownerId && pendingRemoved.deviceId === deviceId) {
      for (const attachmentId of [...pendingRemoved.ids.keys()]) {
        if (
          !isOwnerGenerationCurrent(ownerId, generation) ||
          !isClearEpochCurrent(key, clearEpochAtStart)
        ) {
          return false;
        }
        const outcome = await retryRemoteRemoval(key, pendingRemoved, attachmentId, generation);
        if (outcome === 'stale') return false;
        if (outcome === 'failed') break;
      }
    }

    const dirty = dirtyRemoteTextByKey.get(key);
    if (dirty && dirty.ownerId === ownerId && dirty.deviceId === deviceId) {
      if (
        !isOwnerGenerationCurrent(ownerId, generation) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return false;
      }
      await writeDraftText(localKey, { kind: 'remote', deviceId, sessionKey }, dirty, ownerId, generation);
      return isOwnerGenerationCurrent(ownerId, generation) && isClearEpochCurrent(key, clearEpochAtStart);
    }
    return true;
  }

  async function hydrateOwner(ownerId: string, prefix: string): Promise<void> {
    if (!isHostComposerDraftBridgeAvailable()) return;
    if (hydratedOwners.has(prefix)) return;
    hydratedOwners.add(prefix);
    ensureSubscriptions();
    await refreshOwnerDrafts(ownerId, prefix, 'initial');
  }

  async function refreshOwnerDrafts(ownerId: string, prefix: string, phase: 'initial' | 'reconnect'): Promise<void> {
    const generation = ownerGeneration;
    const localOwner = captureLocalDraftOwner(ownerId);
    if (phase === 'initial') await hydrateStoredDrafts(ownerId, prefix);
    else if (await refreshLocalProjection(ownerId, prefix, generation) === 'stale') return;
    if (!pendingLegacySessions.size && !pendingReplaySessions.size && !pendingRemoteSnapshots.size) return;
    if (usesDesktopDraftOwnerStamp() && !localOwner) return;
    const connection = localProjectionConnection;
    const current = () => localProjectionConnection !== null &&
      (connection === undefined || connection === localProjectionConnection) &&
      isRequestOwnerCurrent(ownerId, generation, localOwner);
    const pendingSessionIds = new Set(pendingLegacySessions.keys());
    for (const id of pendingReplaySessions.keys()) {
      if (adapter.isKnownLocalSession?.(id) === false) pendingSessionIds.add(id);
    }
    const ids = window.electronAPI?.localDb?.sessions
      ? [...pendingSessionIds].filter(id => id !== NEW_MAKER_DRAFT_KEY && !adapter.isKnownLocalSession?.(id) && !adapter.resolveRemoteSessionDeviceId?.(id))
      : [];
    const confirmed = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += SESSION_READ_BATCH_LIMIT) {
      if (!current()) return;
      const rows = await readSessionBatch(ids.slice(offset, offset + SESSION_READ_BATCH_LIMIT));
      for (const { sessionId, value } of rows) {
        if (value?.id === sessionId && !value.deviceLinkDeviceId && (value.status === 'active' || value.status === 'archived')) {
          confirmed.add(sessionId);
        }
      }
    }
    if (current()) await resumeKnownLegacyDrafts(ownerId, confirmed);
  }

  function awaitingReplayOwnership(sessionId: string): boolean {
    return pendingReplaySessions.has(sessionId) && adapter.isKnownLocalSession?.(sessionId) === false;
  }

  function awaitingLocalOwnership(sessionId: string): boolean {
    return pendingLegacySessions.has(sessionId) || awaitingReplayOwnership(sessionId);
  }

  function awaitingDraftOwnership(sessionId: string): boolean {
    return awaitingLocalOwnership(sessionId) || pendingRemoteSnapshots.has(sessionId);
  }

  function applyDeferredHostClear(sessionId: string): void {
    const key = scopedKey(sessionId);
    const clear = consumedHostClearByRevKey.get(hostRevisionKey(key));
    if (!clear) return;
    retireHostPersistence(key, sessionId, clear.clearedAt, true);
    if (restoredHostFallbacks.has(key)) shouldClearHostProjection(sessionId, clear.clearedAt);
  }

  function reconcileDeferredLocalFallback(sessionId: string): void {
    const key = scopedKey(sessionId);
    const restored = restoredHostFallbacks.get(key);
    if (!restored) return;
    const synced = syncedTextByHostKey.get(hostRevisionKey(key));
    if (
      synced &&
      !synced.retained &&
      synced.updatedAt !== undefined &&
      synced.updatedAt >= effectiveDraftTime(restored) &&
      synced.richKey === JSON.stringify(restored.text)
    ) {
      restoredHostFallbacks.delete(key);
      retireSupersededRecovery(key, sessionId, restored, synced.updatedAt);
    }
  }

  function resumeKnownLegacyDrafts(ownerId: string, confirmed?: ReadonlySet<string>) {
    const ready = new Set<string>();
    const resolvedDeferred = new Map<
      string,
      { deviceId: string; state: { latestEvent?: ComposerDraftChangedEvent; latestClear?: { revision: number; clearedAt: number } } }
    >();
    const localReady = localProjectionConnection !== null && (!usesDesktopDraftOwnerStamp() || captureLocalDraftOwner(ownerId));
    const prefix = adapter.getOwnerPrefix();
    const claimDeferredRemote = (sessionId: string, remoteDeviceId?: string | null) => {
      const key = `${prefix}${sessionId}`;
      const byDevice = deferredRemoteEventsByKey.get(key);
      if (!byDevice) return;
      deferredRemoteEventsByKey.delete(key);
      if (!remoteDeviceId) return;
      const state = byDevice.get(remoteDeviceId);
      if (!state) return;
      if (state.latestClear) {
        recordConsumedHostClear(hostRevisionKey(key, remoteDeviceId), state.latestClear.revision, state.latestClear.clearedAt);
      }
      resolvedDeferred.set(sessionId, { deviceId: remoteDeviceId, state });
    };
    const resolvedPendingEdits = new Map<
      string,
      {
        text?: JSONContent;
        textUpdatedAt?: number;
        textGestureAt?: number;
        pendingClear?: PersistedLocalComposerDraftPendingClear;
        supersededSnapshot?: PersistedSupersededRemoteSnapshot;
      }
    >();
    const recordResolvedPendingEdit = (
      sessionId: string,
      pending: {
        text?: JSONContent;
        textUpdatedAt?: number;
        textGestureAt?: number;
        pendingClear?: PersistedLocalComposerDraftPendingClear;
        supersededSnapshot?: PersistedSupersededRemoteSnapshot;
      },
    ) => {
      if (!pending.pendingClear && (pending.text === undefined || pending.textUpdatedAt === undefined)) return;
      const existing = resolvedPendingEdits.get(sessionId);
      const nextPendingClear =
        pending.pendingClear &&
        (!existing?.pendingClear || pending.pendingClear.clearedAt >= existing.pendingClear.clearedAt)
          ? pending.pendingClear
          : existing?.pendingClear;
      const useIncomingText =
        pending.text !== undefined &&
        pending.textUpdatedAt !== undefined &&
        (existing?.textUpdatedAt === undefined ||
          isDraftNewer(
            {
              updatedAt: pending.textUpdatedAt,
              ...(pending.textGestureAt !== undefined ? { gestureAt: pending.textGestureAt } : {}),
            },
            {
              updatedAt: existing.textUpdatedAt,
              ...(existing.textGestureAt !== undefined ? { gestureAt: existing.textGestureAt } : {}),
            },
          ));
      const nextText = useIncomingText ? pending.text : existing?.text;
      const nextTextUpdatedAt = useIncomingText ? pending.textUpdatedAt : existing?.textUpdatedAt;
      const nextTextGestureAt = useIncomingText ? pending.textGestureAt : existing?.textGestureAt;
      const nextSupersededSnapshot =
        pending.supersededSnapshot &&
        (!existing?.supersededSnapshot ||
          pending.supersededSnapshot.updatedAt >= existing.supersededSnapshot.updatedAt)
          ? pending.supersededSnapshot
          : existing?.supersededSnapshot;
      resolvedPendingEdits.set(sessionId, {
        ...(nextText !== undefined && nextTextUpdatedAt !== undefined
          ? {
              text: nextText,
              textUpdatedAt: nextTextUpdatedAt,
              ...(nextTextGestureAt !== undefined ? { textGestureAt: nextTextGestureAt } : {}),
            }
          : {}),
        ...(nextPendingClear ? { pendingClear: nextPendingClear } : {}),
        ...(nextSupersededSnapshot ? { supersededSnapshot: nextSupersededSnapshot } : {}),
      });
    };
    for (const [sessionId, pending] of pendingLegacySessions) {
      const key = `${prefix}${sessionId}`;
      const remote = adapter.resolveRemoteSessionDeviceId?.(sessionId);
      if (
        remote ||
        (localReady && (
          sessionId === NEW_MAKER_DRAFT_KEY ||
          confirmed?.has(sessionId) ||
          adapter.isKnownLocalSession?.(sessionId)
        ))
      ) {
        ready.add(sessionId);
        pendingLegacySessions.delete(sessionId);
        recordResolvedPendingEdit(sessionId, pending);
        if (!remote) {
          deferredLocalStagingConfirms.get(key)?.();
          deferredLocalStagingConfirms.delete(key);
          claimDeferredRemote(sessionId);
          applyDeferredHostClear(sessionId);
          reconcileDeferredLocalFallback(sessionId);
        } else {
          deferredLocalStagingConfirms.delete(key);
          claimDeferredRemote(sessionId, remote);
        }
      }
    }
    for (const [sessionId, pending] of pendingReplaySessions) {
      const key = `${prefix}${sessionId}`;
      const remote = adapter.resolveRemoteSessionDeviceId?.(sessionId);
      if (remote) {
        ready.add(sessionId);
        pendingReplaySessions.delete(sessionId);
        deferredLocalStagingConfirms.delete(key);
        claimDeferredRemote(sessionId, remote);
        recordResolvedPendingEdit(sessionId, pending);
      } else if (confirmed?.has(sessionId) || adapter.isKnownLocalSession?.(sessionId)) {
        const synced = syncedTextByHostKey.get(hostRevisionKey(key));
        const pendingTextDoc =
          pending.text !== undefined &&
          pending.textUpdatedAt !== undefined &&
          (!pending.pendingClear || pending.textUpdatedAt > pending.pendingClear.clearedAt)
            ? pending.text
            : undefined;
        const pendingPlain = pendingTextDoc ? composerDocumentToPlainText(pendingTextDoc) : '';
        const pendingRichKey = pendingTextDoc ? JSON.stringify(pendingTextDoc) : '';
        const hasUnsentPendingText = Boolean(
          pendingTextDoc &&
          pendingPlain.trim().length > 0 &&
          !(
            synced &&
            synced.plain === pendingPlain &&
            synced.richKey === pendingRichKey &&
            !inFlightTextByKey.has(key) &&
            (confirmedEdits.get(key) ?? 0) >= (localEdits.get(key) ?? 0)
          ),
        );
        if (hasUnsentPendingText && !localReady) continue;
        pendingReplaySessions.delete(sessionId);
        if (!hasUnsentPendingText) deferredLocalStagingConfirms.get(key)?.();
        deferredLocalStagingConfirms.delete(key);
        claimDeferredRemote(sessionId);
        applyDeferredHostClear(sessionId);
        reconcileDeferredLocalFallback(sessionId);
        if (hasUnsentPendingText) {
          recordResolvedPendingEdit(sessionId, pending);
          ready.add(sessionId);
          continue;
        }
        const hasSyncedNonTextContent =
          (syncedAttachmentIdsByKey.get(key)?.size ?? 0) > 0 ||
          (syncedBrowserCommentsSigByKey.get(key) ?? '[]') !== '[]';
        const hasPendingDifferentReplay = Boolean(
          synced &&
          synced.plain.trim().length > 0 &&
          readMissingHostDrafts(prefix).some((item) => {
            if (item.sessionId !== sessionId || item.pendingClear) return false;
            const plain = composerDocumentToPlainText(item.text);
            return plain.trim().length > 0 &&
              (synced.plain !== plain || synced.richKey !== JSON.stringify(item.text));
          }),
        );
        if (
          localReady &&
          window.electronAPI?.hostClientMode &&
          (
            ((!synced || synced.plain.trim().length === 0) && hasSyncedNonTextContent) ||
            hasPendingDifferentReplay
          )
        ) {
          ready.add(sessionId);
        }
      }
    }
    for (const [sessionId, pending] of pendingRemoteSnapshots) {
      const remote = adapter.resolveRemoteSessionDeviceId?.(sessionId);
      if (remote) {
        ready.add(sessionId);
        pendingRemoteSnapshots.delete(sessionId);
        deferredLocalStagingConfirms.delete(`${prefix}${sessionId}`);
        claimDeferredRemote(sessionId, remote);
        recordResolvedPendingEdit(sessionId, pending);
      }
    }
    if (ready.size) {
      return hydrateStoredDrafts(ownerId, prefix, ready, resolvedDeferred, resolvedPendingEdits);
    }
  }

  function resumeLegacyDrafts(): void {
    if (!pendingLegacySessions.size && !pendingReplaySessions.size && !pendingRemoteSnapshots.size) return;
    const ownerId = adapter.getActiveOwnerId();
    if (!ownerId) return;
    void resumeKnownLegacyDrafts(ownerId)?.catch(err => {
      log.warn('deferred composer draft hydration failed', err);
    });
  }

  async function hydrateStoredDrafts(
    ownerId: string,
    prefix: string,
    resumed?: Set<string>,
    resolvedDeferred?: ReadonlyMap<
      string,
      { deviceId: string; state: { latestEvent?: ComposerDraftChangedEvent; latestClear?: { revision: number; clearedAt: number } } }
    >,
    resolvedPendingSnapshots?: ReadonlyMap<
      string,
      {
        text?: JSONContent;
        textUpdatedAt?: number;
        textGestureAt?: number;
        pendingClear?: PersistedLocalComposerDraftPendingClear;
        supersededSnapshot?: PersistedSupersededRemoteSnapshot;
      }
    >,
  ): Promise<void> {
    const generation = ownerGeneration;
    const localOwner = captureLocalDraftOwner(ownerId);
    const legacy = new Map<string, PersistedComposerDraft>();
    const storedLegacyBySession = new Map<string, PersistedComposerDraft>();
    for (const item of readPersistedComposerDrafts(prefix)) {
      const sessionId = item.sessionId;
      if (resumed && !resumed.has(sessionId)) continue;
      if (!resumed && sessionId !== NEW_MAKER_DRAFT_KEY && !parseRemoteNewMakerDraftKey(sessionId) &&
          !adapter.resolveRemoteSessionDeviceId?.(sessionId) && adapter.isKnownLocalSession?.(sessionId) === false) {
        deferLegacyDraft(item);
        continue;
      }
      legacy.set(sessionId, item);
      storedLegacyBySession.set(sessionId, item);
    }
    const replayCandidates = new Map<string, PersistedComposerDraft>();
    const missingHostBySession = new Map<string, PersistedComposerDraft>();
    for (const item of readMissingHostDrafts(prefix)) {
      const sessionId = item.sessionId;
      missingHostBySession.set(sessionId, item);
      const replayKey = prefix + sessionId;
      if (!resumed && (window.electronAPI?.hostClientMode || item.localClearBaseline) && !localEdits.has(replayKey) &&
          isLocalProjection(sessionId, replayKey) && !item.pendingClear) {
        initialReplayByKey.set(replayKey, item);
      }
      if (resumed && !resumed.has(sessionId)) continue;
      if (pendingLegacySessions.has(sessionId)) {
        const pending = recordPendingOwnership(
          pendingLegacySessions,
          sessionId,
          Math.max(item.updatedAt, item.pendingClear?.clearedAt ?? 0),
          undefined,
          item.pendingClear,
        );
        pending.persistedReplay = item;
        continue;
      }
      if (sessionId === NEW_MAKER_DRAFT_KEY || parseRemoteNewMakerDraftKey(sessionId)) continue;
      const remoteDeviceId = adapter.resolveRemoteSessionDeviceId?.(sessionId);
      const knownLocal = !remoteDeviceId && adapter.isKnownLocalSession?.(sessionId);
      if (!window.electronAPI?.hostClientMode && !remoteDeviceId && knownLocal !== false) continue;
      const previous = legacy.get(sessionId);
      if (previous) {
        if (remoteSessionDeviceFor(sessionId, prefix + sessionId)) {
          if (!isDraftNewer(previous, item)) {
            legacy.set(sessionId, item);
          } else if (
            item.pendingClear &&
            (!previous.pendingClear || item.pendingClear.clearedAt > previous.pendingClear.clearedAt)
          ) {
            legacy.set(sessionId, { ...previous, pendingClear: item.pendingClear });
          }
        }
        continue;
      }
      if (!remoteDeviceId) {
        if (!resumed && !knownLocal) {
          const pending = recordPendingOwnership(
            pendingReplaySessions,
            sessionId,
            Math.max(item.updatedAt, item.pendingClear?.clearedAt ?? 0),
            undefined,
            item.pendingClear,
          );
          pending.persistedReplay = item;
        }
        if (knownLocal === false) continue;
      }
      replayCandidates.set(sessionId, item);
    }
    if (resolvedPendingSnapshots?.size) {
      for (const [sessionId, pending] of resolvedPendingSnapshots) {
        if (resumed && !resumed.has(sessionId)) continue;
        const pendingClear = pending.pendingClear;
        const pendingText =
          pending.text !== undefined && pending.textUpdatedAt !== undefined
            ? {
                text: pending.text,
                updatedAt: pending.textUpdatedAt,
                ...(pending.textGestureAt !== undefined ? { gestureAt: pending.textGestureAt } : {}),
              }
            : undefined;
        if (pendingClear) {
          const pendingClearOrder = {
            updatedAt: pendingClear.clearedAt,
            ...(pendingClear.gestureAt !== undefined ? { gestureAt: pendingClear.gestureAt } : {}),
          };
          const existingLegacy = legacy.get(sessionId);
          if (existingLegacy) {
            if (!isDraftNewer(existingLegacy, pendingClearOrder)) {
              legacy.delete(sessionId);
            } else if (!existingLegacy.pendingClear || pendingClear.clearedAt > existingLegacy.pendingClear.clearedAt) {
              legacy.set(sessionId, {
                ...existingLegacy,
                pendingClear,
                ...(pending.supersededSnapshot && !existingLegacy.supersededSnapshot
                  ? { supersededSnapshot: pending.supersededSnapshot }
                  : {}),
              });
            }
          }
          const existingReplay = replayCandidates.get(sessionId);
          if (existingReplay && isDraftNewer(existingReplay, pendingClearOrder)) {
            if (!existingReplay.pendingClear || pendingClear.clearedAt > existingReplay.pendingClear.clearedAt) {
              replayCandidates.set(sessionId, {
                ...existingReplay,
                pendingClear,
                ...(pending.supersededSnapshot && !existingReplay.supersededSnapshot
                  ? { supersededSnapshot: pending.supersededSnapshot }
                  : {}),
              });
            }
          } else if (!legacy.has(sessionId)) {
            replayCandidates.set(sessionId, {
              sessionId,
              text: { type: 'doc', content: [] },
              updatedAt: pendingClear.clearedAt,
              ...(pendingClear.gestureAt !== undefined ? { gestureAt: pendingClear.gestureAt } : {}),
              pendingClear,
              ...(pending.supersededSnapshot ? { supersededSnapshot: pending.supersededSnapshot } : {}),
            });
          }
        }
        if (pendingText) {
          const existingLegacy = legacy.get(sessionId);
          if (existingLegacy) {
            if (isDraftNewer(pendingText, existingLegacy)) {
              const mergedClear =
                pendingClear &&
                (!existingLegacy.pendingClear || pendingClear.clearedAt >= existingLegacy.pendingClear.clearedAt)
                  ? pendingClear
                  : existingLegacy.pendingClear;
              legacy.set(sessionId, {
                sessionId,
                text: pendingText.text,
                updatedAt: pendingText.updatedAt,
                ...(pendingText.gestureAt !== undefined ? { gestureAt: pendingText.gestureAt } : {}),
                ...(mergedClear ? { pendingClear: mergedClear } : {}),
                ...(pending.supersededSnapshot
                  ? { supersededSnapshot: pending.supersededSnapshot }
                  : existingLegacy.supersededSnapshot
                    ? { supersededSnapshot: existingLegacy.supersededSnapshot }
                    : {}),
              });
            }
            continue;
          }
          const existingReplay = replayCandidates.get(sessionId);
          const mergedClear =
            pendingClear && (!existingReplay?.pendingClear || pendingClear.clearedAt >= existingReplay.pendingClear.clearedAt)
              ? pendingClear
              : existingReplay?.pendingClear;
          if (!existingReplay || isDraftNewer(pendingText, existingReplay)) {
            replayCandidates.set(sessionId, {
              sessionId,
              text: pendingText.text,
              updatedAt: pendingText.updatedAt,
              ...(pendingText.gestureAt !== undefined ? { gestureAt: pendingText.gestureAt } : {}),
              ...(mergedClear ? { pendingClear: mergedClear } : {}),
              ...(pending.supersededSnapshot
                ? { supersededSnapshot: pending.supersededSnapshot }
                : existingReplay?.supersededSnapshot
                  ? { supersededSnapshot: existingReplay.supersededSnapshot }
                  : {}),
            });
          }
        }
      }
    }
    const scopedPeerSnapshots: PersistedRemoteComposerDraftEntry[] = [];
    const recoveryBaseRevisionByRevKey = new Map<string, number>();
    for (const { localKey, snapshot } of readPersistedRemoteComposerDrafts(prefix)) {
      if (resumed && !resumed.has(localKey)) continue;
      const awaitingOwnership = awaitingDraftOwnership(localKey);
      if (!isDraftSyncPeer(snapshot.deviceId)) {
        if (!awaitingOwnership) scopedPeerSnapshots.push({ localKey, snapshot });
        continue;
      }
      if (!isOwnerGenerationCurrent(ownerId, generation)) return;
      if (localKey === NEW_MAKER_DRAFT_KEY) continue;
      const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
      const knownDevice = remoteNewDevice ?? adapter.resolveRemoteSessionDeviceId?.(localKey);
      if (snapshot.sessionKey !== (remoteNewDevice ? COMPOSER_DRAFT_NEW_SESSION_KEY : localKey)) continue;
      if (knownDevice && snapshot.deviceId !== knownDevice) {
        if (!awaitingOwnership) pendingRemoteSnapshots.delete(localKey);
        continue;
      }
      if (awaitingOwnership) {
        const snapshotAt = Math.max(snapshot.updatedAt, snapshot.pendingClear?.clearedAt ?? 0);
        const skippedSnapshot = captureRemoteSnapshotVersion(snapshot);
        const pendingLegacy = pendingLegacySessions.get(localKey);
        if (pendingLegacy) {
          pendingLegacy.snapshotFloor = Math.max(pendingLegacy.snapshotFloor ?? 0, snapshotAt);
          if (!pendingLegacy.supersededSnapshot || snapshotAt >= pendingLegacy.supersededSnapshot.updatedAt) {
            pendingLegacy.supersededSnapshot = skippedSnapshot;
          }
        }
        const pendingReplay = pendingReplaySessions.get(localKey);
        if (pendingReplay) {
          pendingReplay.snapshotFloor = Math.max(pendingReplay.snapshotFloor ?? 0, snapshotAt);
          if (!pendingReplay.supersededSnapshot || snapshotAt >= pendingReplay.supersededSnapshot.updatedAt) {
            pendingReplay.supersededSnapshot = skippedSnapshot;
          }
        }
        const pendingSnapshot = pendingRemoteSnapshots.get(localKey);
        if (pendingSnapshot) {
          pendingSnapshot.snapshotAt = Math.max(pendingSnapshot.snapshotAt, snapshotAt);
          pendingSnapshot.updatedAt = Math.max(pendingSnapshot.updatedAt, snapshotAt);
        }
        continue;
      }
      if (!knownDevice && (resumed || adapter.isKnownLocalSession?.(localKey))) {
        const prevPending = pendingRemoteSnapshots.get(localKey);
        const existingReplay = missingHostBySession.get(localKey);
        const snapshotAt = Math.max(snapshot.updatedAt, snapshot.pendingClear?.clearedAt ?? 0);
        const nextPendingClear =
          prevPending?.pendingClear &&
          (!existingReplay?.pendingClear || prevPending.pendingClear.clearedAt >= existingReplay.pendingClear.clearedAt)
            ? prevPending.pendingClear
            : existingReplay?.pendingClear;
        const keptText =
          prevPending &&
          prevPending.text !== undefined &&
          prevPending.textUpdatedAt !== undefined &&
          prevPending.textUpdatedAt > snapshotAt &&
          (!existingReplay ||
            !isDraftNewer(existingReplay, {
              updatedAt: prevPending.textUpdatedAt,
              ...(prevPending.textGestureAt !== undefined ? { gestureAt: prevPending.textGestureAt } : {}),
            })) &&
          (!nextPendingClear ||
            isDraftNewer(
              {
                updatedAt: prevPending.textUpdatedAt,
                ...(prevPending.textGestureAt !== undefined ? { gestureAt: prevPending.textGestureAt } : {}),
              },
              {
                updatedAt: nextPendingClear.clearedAt,
                ...(nextPendingClear.gestureAt !== undefined ? { gestureAt: nextPendingClear.gestureAt } : {}),
              },
            ))
            ? {
                text: prevPending.text,
                textUpdatedAt: prevPending.textUpdatedAt,
                ...(prevPending.textGestureAt !== undefined ? { textGestureAt: prevPending.textGestureAt } : {}),
              }
            : undefined;
        const textBaseRevision = remoteSnapshotTextBaseRevision(snapshot);
        pendingRemoteSnapshots.set(localKey, {
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          revision: snapshot.revision,
          hasTextBaseline: textBaseRevision !== undefined && textBaseRevision > 0,
          ...(textBaseRevision !== undefined ? { textBaseRevision } : {}),
          snapshotAt,
          capturedVersion: captureRemoteSnapshotVersion(snapshot),
          updatedAt: Math.max(
            snapshotAt,
            prevPending?.updatedAt ?? 0,
            existingReplay?.updatedAt ?? 0,
            nextPendingClear?.clearedAt ?? 0,
          ),
          ...(keptText ? keptText : {}),
          ...(nextPendingClear ? { pendingClear: nextPendingClear } : {}),
          ...(snapshot.pendingClear ? { snapshotPendingClear: snapshot.pendingClear } : {}),
          ...(snapshot.pendingRemovedAttachmentIds?.length
            ? { pendingRemovedAttachmentIds: snapshot.pendingRemovedAttachmentIds }
            : {}),
        });
        continue;
      }
      pendingRemoteSnapshots.delete(localKey);
      const key = `${prefix}${localKey}`;
      const revKey = hostRevisionKey(key, snapshot.deviceId);
      knownRemoteDeviceByKey.set(key, snapshot.deviceId);
      const remoteClear = consumedHostClearByRevKey.get(revKey);
      const legacyDraft = legacy.get(localKey) ?? replayCandidates.get(localKey);
      if (
        remoteClear &&
        snapshot.revision <= remoteClear.revision &&
        effectiveDraftTime(snapshot) <= remoteClear.clearedAt &&
        (!snapshot.pendingRemovedAttachmentIds?.length ||
          (snapshot.gestureAt ?? snapshot.updatedAt) <= remoteClear.clearedAt) &&
        (!snapshot.pendingClear || (snapshot.pendingClear.gestureAt ?? snapshot.pendingClear.clearedAt) <= remoteClear.clearedAt)
      ) {
        if (legacyDraft && effectiveDraftTime(legacyDraft) <= remoteClear.clearedAt) {
          legacy.delete(localKey);
          replayCandidates.delete(localKey);
          pendingReplaySessions.delete(localKey);
          deferredLocalStagingConfirms.delete(key);
          restoredHostFallbacks.delete(key);
          retireHostPersistence(key, localKey, remoteClear.clearedAt, true);
        }
        removePersistedRemoteComposerDraft(key, {
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          revision: remoteClear.revision,
          clearedAt: remoteClear.clearedAt,
        });
        continue;
      }
      const legacySupersedesSnapshot = Boolean(
        legacyDraft?.supersededSnapshot && matchesRemoteSnapshotVersion(snapshot, legacyDraft.supersededSnapshot),
      );
      const legacyTime = legacyDraft ? effectiveDraftTime(legacyDraft) : undefined;
      const snapshotTime = effectiveDraftTime(snapshot);
      const snapshotPendingClearTime = snapshot.pendingClear
        ? (snapshot.pendingClear.gestureAt ?? snapshot.pendingClear.clearedAt)
        : undefined;
      const hasCurrentText = !legacyDraft || (
        !legacySupersedesSnapshot && (
          ((snapshot.dirtyText || snapshot.text !== null) && snapshotTime >= legacyTime!) ||
          (snapshotPendingClearTime !== undefined && snapshotPendingClearTime >= legacyTime!)
        )
      );
      if (legacyDraft && hasCurrentText) {
        legacy.delete(localKey);
        replayCandidates.delete(localKey);
        pendingReplaySessions.delete(localKey);
        deferredLocalStagingConfirms.delete(key);
        const captured = capturePersistedDraftRetirement(
          key,
          legacyDraft,
          missingHostBySession.get(localKey),
          storedLegacyBySession.get(localKey),
        );
        retireHostPersistence(
          key,
          localKey,
          effectiveDraftTime(legacyDraft),
          true,
          captured.retireReplay,
          captured.retireLegacy,
        );
      }
      if (snapshot.revision > 0) {
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, snapshot.revision));
        if (
          remoteClear &&
          remoteClear.revision < snapshot.revision &&
          (!legacyDraft || hasCurrentText || legacySupersedesSnapshot || legacyTime! > snapshotTime)
        ) {
          consumedHostClearByRevKey.delete(revKey);
        }
      }
      const snapshotTextBaseRevision = remoteSnapshotTextBaseRevision(snapshot) ?? 0;
      if (snapshotTextBaseRevision > 0) {
        recoveryBaseRevisionByRevKey.set(
          revKey,
          Math.max(recoveryBaseRevisionByRevKey.get(revKey) ?? 0, snapshotTextBaseRevision),
        );
      }
      if (snapshot.pendingClear) {
        pendingRemoteClearsByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          reason: snapshot.pendingClear.reason,
          baseRevision:
            snapshot.pendingClear.baseRevision ??
            (snapshot.textBaseRevision !== undefined
              ? snapshot.textBaseRevision
              : snapshot.revision > 0
                ? snapshot.revision
                : (lastRevisionByKey.get(revKey) ?? 0)),
          clearedAt: snapshot.pendingClear.clearedAt,
          ...(snapshot.pendingClear.gestureAt !== undefined
            ? { gestureAt: snapshot.pendingClear.gestureAt }
            : {}),
        });
      }
      if (snapshot.pendingRemovedAttachmentIds?.length) {
        pendingRemoteRemovedByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          ids: new Map(snapshot.pendingRemovedAttachmentIds.map((id) => [id, { awaitingLateAdd: false }])),
          persistedAt: snapshot.updatedAt,
        });
      }
      const textCoveredByRemoteClear = Boolean(
        remoteClear &&
        snapshot.revision <= remoteClear.revision &&
        snapshotTime <= remoteClear.clearedAt &&
        (!snapshot.pendingClear || snapshotPendingClearTime! <= remoteClear.clearedAt),
      );
      if (hasCurrentText && !textCoveredByRemoteClear && snapshot.dirtyText) {
        const plain = composerDocumentToPlainText(snapshot.text);
        dirtyRemoteTextByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          textDoc: snapshot.text,
          plain,
          richKey: JSON.stringify(snapshot.text ?? null),
          updatedAt: snapshot.updatedAt,
          ...(snapshot.gestureAt !== undefined ? { gestureAt: snapshot.gestureAt } : {}),
          baseRevision: snapshotTextBaseRevision,
          version: ++nextRemoteDraftTextVersion,
        });
      }
      const snapshotShowsText = Boolean(snapshot.text && (!snapshot.pendingClear || snapshot.dirtyText));
      const snapshotClearsText = Boolean(
        (snapshot.dirtyText && !snapshot.text) || (snapshot.pendingClear && !snapshot.dirtyText),
      );
      if (hasCurrentText && !textCoveredByRemoteClear && (snapshotShowsText || snapshotClearsText)) {
        const nextText = snapshotShowsText ? snapshot.text : null;
        const snapshotAt = snapshot.pendingClear && !snapshot.dirtyText
          ? snapshotPendingClearTime!
          : snapshot.pendingClear
            ? Math.max(snapshotTime, snapshotPendingClearTime!)
            : snapshotTime;
        projectRemoteDraft(localKey, snapshot.deviceId, nextText, snapshotAt);
      }
    }

    const api = window.electronAPI!.composerDraft!;
    const localLegacy: PendingImportReconciliation[] = [];
    const localPendingReplays: PendingImportReconciliation[] = [];
    let importFailure: 'missing-handler' | 'other' | undefined;
    const handoffCandidates: Array<{ item: PersistedComposerDraft; replayOnly: boolean }> = [
      ...[...legacy.values()].map(item => ({ item, replayOnly: false })),
      ...[...replayCandidates.values()].map(item => ({ item, replayOnly: true })),
    ];
    const pendingReconciliations: PendingImportReconciliation[] = [];
    const unregisterInFlightImports: Array<() => void> = [];
    const clearInFlightImports = () => {
      while (unregisterInFlightImports.length > 0) {
        unregisterInFlightImports.pop()?.();
      }
    };
    try {
      for (const { item, replayOnly } of handoffCandidates) {
        if (!isOwnerGenerationCurrent(ownerId, generation)) return;
        const localKey = item.sessionId;
        const key = `${prefix}${localKey}`;
        const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
        const remoteDeviceId =
          remoteNewDevice ??
          (localKey === NEW_MAKER_DRAFT_KEY ? null : remoteSessionDeviceFor(localKey, key));
        if (remoteDeviceId) {
          const remoteSessionKey = remoteNewDevice ? COMPOSER_DRAFT_NEW_SESSION_KEY : localKey;
          pendingReplaySessions.delete(localKey);
          deferredLocalStagingConfirms.delete(key);
          knownRemoteDeviceByKey.set(key, remoteDeviceId);
          const revKey = hostRevisionKey(key, remoteDeviceId);
          const remoteClear = consumedHostClearByRevKey.get(revKey);
          if (remoteClear && effectiveDraftTime(item) <= remoteClear.clearedAt) {
            restoredHostFallbacks.delete(key);
            retireHostPersistence(key, localKey, remoteClear.clearedAt, true);
            continue;
          }
          const recoveryBaseRevision = recoveryBaseRevisionByRevKey.get(revKey) ?? 0;
          if (item.pendingClear) {
            const pendingClearAt = item.pendingClear.clearedAt;
            const pendingClearEffectiveAt = item.pendingClear.gestureAt ?? pendingClearAt;
            const hasNewerText = isDraftNewer(item, {
              updatedAt: pendingClearAt,
              ...(item.pendingClear.gestureAt !== undefined
                ? { gestureAt: item.pendingClear.gestureAt }
                : {}),
            });
            if (!remoteClear || pendingClearEffectiveAt > remoteClear.clearedAt) {
              if (isRemoteDeviceUnsupported(remoteDeviceId)) {
                pendingRemoteClearsByKey.delete(key);
                pendingRemoteRemovedByKey.delete(key);
                if (!hasNewerText) {
                  dirtyRemoteTextByKey.delete(key);
                  removePersistedRemoteComposerDraft(key);
                  const captured = capturePersistedDraftRetirement(
                    key,
                    item,
                    missingHostBySession.get(localKey),
                    storedLegacyBySession.get(localKey),
                  );
                  retireHostPersistence(
                    key,
                    localKey,
                    effectiveDraftTime(item),
                    true,
                    captured.retireReplay,
                    captured.retireLegacy,
                  );
                  continue;
                }
              } else {
                pendingRemoteClearsByKey.set(key, {
                  ownerId,
                  localKey,
                  deviceId: remoteDeviceId,
                  sessionKey: remoteSessionKey,
                  reason: item.pendingClear.reason,
                  baseRevision: recoveryBaseRevision,
                  clearedAt: pendingClearAt,
                  ...(item.pendingClear.gestureAt !== undefined
                    ? { gestureAt: item.pendingClear.gestureAt }
                    : {}),
                });
                pendingRemoteRemovedByKey.delete(key);
              }
            }
            if (!hasNewerText) {
              dirtyRemoteTextByKey.delete(key);
              trackRemoteLegacyDraft(
                key,
                remoteDeviceId,
                item,
                missingHostBySession.get(localKey),
                storedLegacyBySession.get(localKey),
              );
              persistRemoteSnapshot(key, localKey, remoteDeviceId, remoteSessionKey, null, pendingClearAt);
              projectRemoteDraft(localKey, remoteDeviceId, null, pendingClearEffectiveAt);
              continue;
            }
          }
          trackRemoteLegacyDraft(
            key,
            remoteDeviceId,
            item,
            missingHostBySession.get(localKey),
            storedLegacyBySession.get(localKey),
          );
          if (!dirtyRemoteTextByKey.has(key)) {
            const plain = composerDocumentToPlainText(item.text);
            const textDoc = plain.trim() ? item.text : null;
            dirtyRemoteTextByKey.set(key, {
              ownerId,
              localKey,
              deviceId: remoteDeviceId,
              sessionKey: remoteSessionKey,
              textDoc,
              plain,
              richKey: JSON.stringify(textDoc),
              updatedAt: item.updatedAt,
              ...(item.gestureAt !== undefined ? { gestureAt: item.gestureAt } : {}),
              baseRevision: recoveryBaseRevision,
              version: ++nextRemoteDraftTextVersion,
            });
            persistRemoteSnapshot(key, localKey, remoteDeviceId, remoteSessionKey);
            projectRemoteDraft(localKey, remoteDeviceId, textDoc, effectiveDraftTime(item));
          }
        } else if (!replayOnly) {
          const clear = consumedHostClearByRevKey.get(hostRevisionKey(key));
          if (clear && effectiveDraftTime(item) <= clear.clearedAt) {
            retireHostPersistence(key, localKey, clear.clearedAt, true);
          } else {
            const stored = storedLegacyBySession.get(localKey);
            const trackedDraft: FailedLocalImport =
              stored && isDraftNewer(item, stored)
                ? { ...item, persistedLegacy: stored }
                : (stored ?? item);
            const tracked: InFlightLocalImport = { kind: 'legacy', draft: trackedDraft, retired: false };
            localLegacy.push(createLegacyImportReconciliation(prefix, item, tracked));
          }
        } else {
          const resolvedPending = resolvedPendingSnapshots?.get(localKey);
          const hasInMemoryReplayText = Boolean(
            resolvedPending?.text !== undefined &&
            resolvedPending.textUpdatedAt !== undefined &&
            item.updatedAt === resolvedPending.textUpdatedAt &&
            (!item.pendingClear ||
              isDraftNewer(item, {
                updatedAt: item.pendingClear.clearedAt,
                ...(item.pendingClear.gestureAt !== undefined
                  ? { gestureAt: item.pendingClear.gestureAt }
                  : {}),
              })) &&
            composerDocumentToPlainText(item.text).trim().length > 0,
          );
          if (hasInMemoryReplayText) {
            const clear = consumedHostClearByRevKey.get(hostRevisionKey(key));
            if (clear && effectiveDraftTime(item) <= clear.clearedAt) {
              retireHostPersistence(key, localKey, clear.clearedAt, true);
            } else {
              const tracked: InFlightLocalImport = { kind: 'replay', draft: item, retired: false };
              localPendingReplays.push(createMarkedReplayReconciliation(prefix, item, true, tracked));
            }
          }
        }
      }
      if (resolvedDeferred?.size) {
        for (const [sessionId, { deviceId, state }] of resolvedDeferred) {
          if (!isOwnerGenerationCurrent(ownerId, generation)) return;
          const event = state.latestEvent;
          if (!event) continue;
          const key = `${prefix}${sessionId}`;
          const revKey = hostRevisionKey(key, deviceId);
          if (!isDraftSnapshotCurrent(revKey, event.revision)) continue;
          if (event.op === 'clear') {
            const dirty = dirtyRemoteTextByKey.get(key);
            if (dirty && event.clearedAt !== undefined && (dirty.gestureAt ?? dirty.updatedAt) > event.clearedAt) {
              lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, event.revision));
              if (dirty.baseRevision !== undefined) {
                dirty.baseRevision = Math.max(dirty.baseRevision, event.revision);
              }
              localClearRevisionByKey.set(revKey, Math.max(localClearRevisionByKey.get(revKey) ?? 0, event.revision));
              rememberSyncedText(revKey, event.revision, '', 'null');
              persistRemoteSnapshot(key, sessionId, deviceId, event.sessionKey);
              continue;
            }
          }
          handleIncomingEvent(event, deviceId);
        }
      }
      const localImports = [...localLegacy, ...localPendingReplays];
      if (localImports.length > 0) {
        for (const entry of localImports) {
          if (entry.inFlightImport) {
            unregisterInFlightImports.push(
              registerInFlightLocalImport(prefix + entry.sessionId, entry.inFlightImport),
            );
          }
        }
        const entries = localImports.map((item) => ({
          sessionKey: item.sessionKey,
          text: composerDocumentToPlainText(item.text),
          richDoc: item.text as Record<string, unknown>,
          updatedAt: item.gestureAt ?? item.updatedAt,
        }));
        if (!isOwnerGenerationCurrent(ownerId, generation)) {
          clearInFlightImports();
          return;
        }
        const result = await invokeLocalDraftMutation(api, { op: 'importLegacy', entries }, localOwner);
        if (result && isRequestOwnerCurrent(ownerId, generation, localOwner)) {
          for (const entry of localImports) {
            if (entry.inFlightImport?.retired) entry.retire();
            else pendingReconciliations.push(entry);
          }
        }
      }
    } catch (err) {
      importFailure = missingHostDraftHandler(err) ? 'missing-handler' : 'other';
      log.warn('legacy composer draft migration failed', err);
    }

    let refreshOutcome: 'ok' | 'stale' | 'failed';
    let retryReconnect = false;
    try {
      if (!isOwnerGenerationCurrent(ownerId, generation)) return;
      const staleImport = localOwner && !isDataOwnerGenerationCurrent(localOwner);
      if (importFailure || staleImport) {
        for (const entry of localLegacy) {
          if (
            entry.inFlightImport?.retired ||
            isRecoveryCleared(prefix + entry.sessionId, effectiveDraftTime(entry), entry.importEpoch)
          ) {
            entry.retire();
          }
        }
        for (const entry of localPendingReplays) {
          const key = prefix + entry.sessionId;
          const verifiedBaseline = verifiedPersistedClearBaseline(entry.localClearBaseline);
          const allowPendingLocalClear = isQueuedClearSuccessor(key, entry.text);
          if (
            entry.inFlightImport?.retired ||
            isRecoveryCleared(
              key,
              effectiveDraftTime(entry),
              entry.importEpoch,
              allowPendingLocalClear || verifiedBaseline
                ? { allowPendingLocalClear, verifiedBaseline }
                : undefined,
            )
          ) {
            entry.retire();
          }
        }
      }
      const missing = !staleImport && importFailure === 'missing-handler';
      if (missing || (resumed && (staleImport || importFailure))) {
        const remaining = new Map(readPersistedComposerDrafts(prefix).map(item => [item.sessionId, item]));
        for (const item of localLegacy) {
          if (item.inFlightImport?.retired) continue;
          const surviving = remaining.get(item.sessionId);
          if (!surviving) continue;
          const newerInMemory = isDraftNewer(item, surviving);
          const effective: FailedLocalImport = newerInMemory
            ? {
                sessionId: item.sessionId,
                text: item.text,
                updatedAt: item.updatedAt,
                ...(item.gestureAt !== undefined ? { gestureAt: item.gestureAt } : {}),
                persistedLegacy: surviving,
              }
            : surviving;
          if (missing) failedLocalImports.set(prefix + item.sessionId, effective);
          else deferLegacyDraft(surviving, effective);
        }
        for (const entry of localPendingReplays) {
          const key = prefix + entry.sessionId;
          const verifiedBaseline = verifiedPersistedClearBaseline(entry.localClearBaseline);
          const allowPendingLocalClear = isQueuedClearSuccessor(key, entry.text);
          if (
            entry.inFlightImport?.retired ||
            isRecoveryCleared(
              key,
              effectiveDraftTime(entry),
              entry.importEpoch,
              allowPendingLocalClear || verifiedBaseline
                ? { allowPendingLocalClear, verifiedBaseline }
                : undefined,
            )
          ) {
            continue;
          }
          const fallback: PersistedComposerDraft = {
            sessionId: entry.sessionId,
            text: entry.text,
            updatedAt: entry.updatedAt,
            ...(entry.gestureAt !== undefined ? { gestureAt: entry.gestureAt } : {}),
          };
          const persistedReplay = missingHostBySession.get(entry.sessionId);
          if (!initialReplayByKey.has(key)) {
            if (persistedReplay && !persistedReplay.pendingClear) {
              initialReplayByKey.set(key, persistedReplay);
            }
          }
          restoredHostFallbacks.set(key, fallback);
          displayedRecoveryByKey.set(key, fallback);
          if (!missing) {
            const pending = recordPendingOwnership(
              pendingReplaySessions,
              entry.sessionId,
              entry.updatedAt,
              entry.text,
              undefined,
              entry.gestureAt,
            );
            if (persistedReplay) pending.persistedReplay = persistedReplay;
          }
        }
        if (staleImport && (pendingLegacySessions.size || pendingReplaySessions.size) && captureLocalDraftOwner(ownerId)) {
          retryReconnect = true;
        }
      }
      if (retryReconnect) {
        clearInFlightImports();
        return refreshOwnerDrafts(ownerId, prefix, 'reconnect');
      }

      if (scopedPeerSnapshots.length > 0) {
        pendingReconciliations.push(
          ...(await adoptScopedPeerSnapshots(
            api,
            prefix,
            scopedPeerSnapshots,
            ownerId,
            generation,
            localOwner,
            unregisterInFlightImports,
          )),
        );
      }
      refreshOutcome = await refreshLocalProjection(ownerId, prefix, generation, pendingReconciliations);
    } finally {
      clearInFlightImports();
    }
    if (
      refreshOutcome === 'stale' &&
      pendingReconciliations.length > 0 &&
      pendingLegacySessions.size > 0 &&
      localOwner &&
      !isDataOwnerGenerationCurrent(localOwner) &&
      isOwnerGenerationCurrent(ownerId, generation) &&
      captureLocalDraftOwner(ownerId)
    ) {
      return refreshOwnerDrafts(ownerId, prefix, 'reconnect');
    }
  }

  interface PendingImportReconciliation {
    sessionId: string;
    sessionKey: string;
    text: JSONContent;
    updatedAt: number;
    gestureAt?: number;
    importEpoch: number;
    localClearBaseline?: PersistedLocalClearBaseline;
    keepOnNonAttachmentOnly?: boolean;
    reconcileNonEmptyText?: boolean;
    retiresOlderMarkedReplays?: boolean;
    inFlightImport?: InFlightLocalImport;
    retire: () => void;
    onUnreconciled: (kind: 'missing-handler' | 'other') => void;
    onRemoteHandoff?: () => void;
  }

  function retireSupersededMissingHostDraft(prefix: string, item: PersistedComposerDraft): void {
    const key = prefix + item.sessionId;
    const staged = readMissingHostDrafts(prefix).find((draft) => draft.sessionId === item.sessionId);
    if (!staged) return;
    if (isDraftNewer(item, staged)) {
      captureLocalComposerDraftStaging(key, staged.text, staged.updatedAt, true)?.();
    }
  }

  function retireMarkedReplay(prefix: string, item: PersistedComposerDraft): void {
    const key = prefix + item.sessionId;
    const richKey = JSON.stringify(item.text);
    const isSuperseded = (draft: PersistedComposerDraft | undefined) => Boolean(
      draft && (isDraftNewer(item, draft) || (!isDraftNewer(draft, item) && JSON.stringify(draft.text) === richKey)),
    );
    if (isSuperseded(restoredHostFallbacks.get(key))) restoredHostFallbacks.delete(key);
    if (isSuperseded(displayedRecoveryByKey.get(key))) displayedRecoveryByKey.delete(key);
    if (isSuperseded(initialReplayByKey.get(key))) initialReplayByKey.delete(key);
    retireSupersededMissingHostDraft(prefix, item);
    captureLocalComposerDraftStaging(key, item.text, item.updatedAt, true)?.();
  }

  function retireImportedLegacyDraft(prefix: string, item: PersistedComposerDraft, captured: FailedLocalImport): void {
    const key = prefix + item.sessionId;
    const richKey = JSON.stringify(item.text);
    const isSuperseded = (draft: PersistedComposerDraft | undefined) => Boolean(
      draft && (isDraftNewer(item, draft) || (!isDraftNewer(draft, item) && JSON.stringify(draft.text) === richKey)),
    );
    retireMarkedReplay(prefix, item);
    if (isSuperseded(failedLocalImports.get(key))) failedLocalImports.delete(key);
    clearCapturedLegacyDraft(key, captured);
  }

  function createMarkedReplayReconciliation(
    prefix: string,
    item: PersistedComposerDraft,
    inMemory = false,
    inFlightImport?: InFlightLocalImport,
  ): PendingImportReconciliation {
    const key = prefix + item.sessionId;
    const importEpoch = recoveryClearStateByKey.get(key)?.unconditionalEpoch ?? 0;
    return {
      sessionId: item.sessionId,
      sessionKey:
        item.sessionId === NEW_MAKER_DRAFT_KEY
          ? COMPOSER_DRAFT_NEW_SESSION_KEY
          : item.sessionId,
      text: item.text,
      updatedAt: item.updatedAt,
      ...(item.gestureAt !== undefined ? { gestureAt: item.gestureAt } : {}),
      importEpoch,
      ...(item.localClearBaseline ? { localClearBaseline: item.localClearBaseline } : {}),
      keepOnNonAttachmentOnly: true,
      reconcileNonEmptyText: true,
      retiresOlderMarkedReplays: inMemory,
      ...(inFlightImport ? { inFlightImport } : {}),
      retire: () => {
        retireMarkedReplay(prefix, item);
        const imported = failedLocalImports.get(key);
        if (imported && !isDraftNewer(imported, item)) {
          retireFailedLocalImport(key, item.sessionId, imported);
        }
      },
      onUnreconciled: () => {
        const verifiedBaseline = verifiedPersistedClearBaseline(item.localClearBaseline);
        const allowPendingLocalClear = isQueuedClearSuccessor(key, item.text);
        if (
          inFlightImport?.retired ||
          isRecoveryCleared(
            key,
            effectiveDraftTime(item),
            importEpoch,
            allowPendingLocalClear || verifiedBaseline
              ? { allowPendingLocalClear, verifiedBaseline }
              : undefined,
          )
        ) {
          retireMarkedReplay(prefix, item);
          return;
        }
        if (inMemory) {
          if (!initialReplayByKey.has(key)) {
            const previousDisplayed = displayedRecoveryByKey.get(key);
            if (previousDisplayed && previousDisplayed !== item && failedLocalImports.get(key) !== previousDisplayed) {
              initialReplayByKey.set(key, previousDisplayed);
            }
          }
          restoredHostFallbacks.set(key, item);
          displayedRecoveryByKey.set(key, item);
        }
      },
      onRemoteHandoff: () => {
        const pending = recordPendingOwnership(
          pendingReplaySessions,
          item.sessionId,
          Math.max(item.updatedAt, item.pendingClear?.clearedAt ?? 0),
          inMemory ? item.text : undefined,
          item.pendingClear,
          inMemory ? item.gestureAt : undefined,
        );
        if (!inMemory) pending.persistedReplay = item;
      },
    };
  }

  function createFailedLocalImportReconciliation(
    prefix: string,
    item: FailedLocalImport,
    reconcileNonEmptyText = false,
  ): PendingImportReconciliation {
    const key = prefix + item.sessionId;
    const importEpoch = recoveryClearStateByKey.get(key)?.unconditionalEpoch ?? 0;
    const initialReplay = window.electronAPI?.hostClientMode ? initialReplayByKey.get(key) : undefined;
    const retireInitialReplay =
      initialReplay && !isDraftNewer(initialReplay, item)
        ? captureLocalComposerDraftStaging(key, initialReplay.text, initialReplay.updatedAt, true)
        : undefined;
    const retire = () => {
      retireFailedLocalImport(key, item.sessionId, item);
      if (pendingLegacySessions.has(item.sessionId)) return;
      retireInitialReplay?.();
      retireSupersededMissingHostDraft(prefix, item);
      if (initialReplay && !isDraftNewer(initialReplay, item)) {
        if (initialReplayByKey.get(key) === initialReplay) initialReplayByKey.delete(key);
        if (displayedRecoveryByKey.get(key) === initialReplay) displayedRecoveryByKey.delete(key);
        if (restoredHostFallbacks.get(key) === initialReplay) restoredHostFallbacks.delete(key);
      }
    };
    return {
      sessionId: item.sessionId,
      sessionKey:
        item.sessionId === NEW_MAKER_DRAFT_KEY
          ? COMPOSER_DRAFT_NEW_SESSION_KEY
          : item.sessionId,
      text: item.text,
      updatedAt: item.updatedAt,
      ...(item.gestureAt !== undefined ? { gestureAt: item.gestureAt } : {}),
      importEpoch,
      keepOnNonAttachmentOnly: true,
      ...(reconcileNonEmptyText ? { reconcileNonEmptyText: true } : {}),
      retire,
      onUnreconciled: () => {
        if (isRecoveryCleared(key, effectiveDraftTime(item), importEpoch)) retire();
      },
      onRemoteHandoff: () => {
        if (failedLocalImports.get(key) === item) failedLocalImports.delete(key);
        deferLegacyDraft(item.persistedLegacy ?? item, item);
      },
    };
  }

  function createLegacyImportReconciliation(
    prefix: string,
    item: PersistedComposerDraft,
    inFlightImport: InFlightLocalImport,
  ): PendingImportReconciliation {
    const key = prefix + item.sessionId;
    const importEpoch = recoveryClearStateByKey.get(key)?.unconditionalEpoch ?? 0;
    const retire = () => retireImportedLegacyDraft(prefix, item, inFlightImport.draft);
    const resolveSurvivingLegacy = (): { surviving: PersistedComposerDraft; effective: FailedLocalImport } | undefined => {
      const surviving = readPersistedComposerDrafts(prefix).find(
        (draft) => draft.sessionId === item.sessionId,
      );
      if (!surviving) return undefined;
      const newerInMemory = isDraftNewer(item, surviving);
      const effective: FailedLocalImport = newerInMemory
        ? {
            sessionId: item.sessionId,
            text: item.text,
            updatedAt: item.updatedAt,
            ...(item.gestureAt !== undefined ? { gestureAt: item.gestureAt } : {}),
            persistedLegacy: surviving,
          }
        : surviving;
      return { surviving, effective };
    };
    return {
      sessionId: item.sessionId,
      sessionKey:
        item.sessionId === NEW_MAKER_DRAFT_KEY
          ? COMPOSER_DRAFT_NEW_SESSION_KEY
          : item.sessionId,
      text: item.text,
      updatedAt: item.updatedAt,
      ...(item.gestureAt !== undefined ? { gestureAt: item.gestureAt } : {}),
      importEpoch,
      retiresOlderMarkedReplays: true,
      inFlightImport,
      retire,
      onUnreconciled: (kind) => {
        if (inFlightImport.retired) {
          retire();
          return;
        }
        if (isRecoveryCleared(key, effectiveDraftTime(item), importEpoch)) retire();
        const resolved = resolveSurvivingLegacy();
        if (!resolved) return;
        if (kind === 'missing-handler') failedLocalImports.set(prefix + item.sessionId, resolved.effective);
        else deferLegacyDraft(resolved.surviving, resolved.effective);
      },
      onRemoteHandoff: () => {
        const resolved = resolveSurvivingLegacy();
        if (!resolved) return;
        deferLegacyDraft(resolved.surviving, resolved.effective);
      },
    };
  }

  async function adoptScopedPeerSnapshots(
    api: NonNullable<NonNullable<Window['electronAPI']>['composerDraft']>,
    prefix: string,
    snapshots: readonly PersistedRemoteComposerDraftEntry[],
    ownerId: string,
    generation: number,
    localOwner: DataOwnerGeneration | undefined,
    unregisterInFlightImports: Array<() => void>,
  ): Promise<PendingImportReconciliation[]> {
    if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) return [];
    const retireScopedPeerSnapshot = (key: string, snapshot: PersistedRemoteComposerDraftSnapshot) => {
      removePersistedRemoteComposerDraft(key, {
        deviceId: snapshot.deviceId,
        sessionKey: snapshot.sessionKey,
        revision: snapshot.revision,
        exactSnapshot: snapshot,
      });
    };
    const unsent: Array<{
      localKey: string;
      text: JSONContent;
      updatedAt: number;
      snapshot: PersistedRemoteComposerDraftSnapshot;
      tracked: InFlightLocalImport;
    }> = [];
    for (const { localKey, snapshot } of snapshots) {
      const key = `${prefix}${localKey}`;
      if (isRecoveryCleared(key, effectiveDraftTime(snapshot))) {
        retireScopedPeerSnapshot(key, snapshot);
        continue;
      }
      if (
        snapshot.text &&
        (!snapshot.pendingClear || snapshot.dirtyText) &&
        isValidComposerDraftSessionKey(localKey)
      ) {
        const tracked: InFlightLocalImport = {
          kind: 'scopedPeer',
          draft: {
            sessionId: localKey,
            text: snapshot.text,
            updatedAt: snapshot.updatedAt,
            ...(snapshot.gestureAt !== undefined ? { gestureAt: snapshot.gestureAt } : {}),
          },
          retired: false,
          onRetire: () => retireScopedPeerSnapshot(key, snapshot),
        };
        unsent.push({ localKey, text: snapshot.text, updatedAt: snapshot.updatedAt, snapshot, tracked });
      }
    }
    for (const { localKey, tracked } of unsent) {
      unregisterInFlightImports.push(registerInFlightLocalImport(`${prefix}${localKey}`, tracked));
    }
    const showUnadopted = (items: typeof unsent) => {
      if (!isOwnerGenerationCurrent(ownerId, generation)) return;
      const requestCurrent = isRequestOwnerCurrent(ownerId, generation, localOwner);
      for (const { localKey, text, snapshot, tracked } of items) {
        const key = `${prefix}${localKey}`;
        if (tracked.retired || isRecoveryCleared(key, effectiveDraftTime(snapshot))) {
          retireScopedPeerSnapshot(key, snapshot);
          continue;
        }
        if (!requestCurrent || !isLocalProjection(localKey, key)) continue;
        const current = settledEditorSnapshot(localKey);
        if (!isOwnerGenerationCurrent(ownerId, generation)) return;
        if (tracked.retired || isRecoveryCleared(key, effectiveDraftTime(snapshot))) {
          retireScopedPeerSnapshot(key, snapshot);
          continue;
        }
        if (!isRequestOwnerCurrent(ownerId, generation, localOwner) || !isLocalProjection(localKey, key)) continue;
        if (current && !current.text && !localEdits.has(key)) {
          adapter.applySyncedState(localKey, { op: 'hydrate', text });
        }
      }
    };
    try {
      if (unsent.length > 0) {
        const result = await invokeLocalDraftMutation(api, {
          op: 'importLegacy',
          entries: unsent.map(({ localKey, text, updatedAt, snapshot }) => ({
            sessionKey: localKey,
            text: composerDocumentToPlainText(text),
            richDoc: text as Record<string, unknown>,
            updatedAt: snapshot.gestureAt ?? snapshot.textUpdatedAt ?? updatedAt,
          })),
        }, localOwner);
        if (!result) {
          showUnadopted(unsent);
          return [];
        }
        if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) return [];
      }
      const unsentKeys = new Set(unsent.map(({ localKey }) => localKey));
      for (const { localKey, snapshot } of snapshots) {
        if (!unsentKeys.has(localKey)) retireScopedPeerSnapshot(`${prefix}${localKey}`, snapshot);
      }
      const reconciliations: PendingImportReconciliation[] = [];
      for (const item of unsent) {
        const key = `${prefix}${item.localKey}`;
        if (item.tracked.retired || isRecoveryCleared(key, effectiveDraftTime(item.snapshot))) {
          retireScopedPeerSnapshot(key, item.snapshot);
          continue;
        }
        const gestureAt = item.snapshot.gestureAt ?? item.snapshot.textUpdatedAt;
        reconciliations.push({
          sessionId: item.localKey,
          sessionKey: item.localKey,
          text: item.text,
          updatedAt: item.updatedAt,
          ...(gestureAt !== undefined ? { gestureAt } : {}),
          importEpoch: 0,
          inFlightImport: item.tracked,
          retire: () => retireScopedPeerSnapshot(key, item.snapshot),
          onUnreconciled: () => showUnadopted([item]),
        });
      }
      return reconciliations;
    } catch (err) {
      log.warn('scoped peer composer draft adoption failed', err);
      showUnadopted(unsent);
      return [];
    }
  }

  function retireHostPersistence(
    key: string,
    sessionId: string,
    through: number,
    byGestureAt = false,
    retireReplay?: () => void,
    retireLegacy = () => { clearMigratedComposerDraft(key, through, undefined, false, byGestureAt); },
    preserveLocalClearRequestedAt?: number,
  ): void {
    if (retireReplay) {
      retireReplay();
    } else {
      updateMissingHostDraft(
        key,
        undefined,
        through,
        byGestureAt,
        preserveLocalClearRequestedAt !== undefined
          ? { preserveLocalClearRequestedAt }
          : undefined,
      );
    }
    const displayed = displayedRecoveryByKey.get(key);
    const displayedAt = displayed ? (byGestureAt ? effectiveDraftTime(displayed) : displayed.updatedAt) : undefined;
    if (displayedAt !== undefined && displayedAt <= through) displayedRecoveryByKey.delete(key);
    const initial = initialReplayByKey.get(key);
    const initialAt = initial ? (byGestureAt ? effectiveDraftTime(initial) : initial.updatedAt) : undefined;
    if (
      initialAt !== undefined &&
      initialAt <= through &&
      (preserveLocalClearRequestedAt === undefined ||
        initial?.localClearBaseline?.requestedAt !== preserveLocalClearRequestedAt)
    ) {
      initialReplayByKey.delete(key);
    }
    if (pendingLegacySessions.has(sessionId)) return;
    const imported = failedLocalImports.get(key);
    if (imported && (byGestureAt ? effectiveDraftTime(imported) : imported.updatedAt) <= through) {
      failedLocalImports.delete(key);
    }
    retireMatchingInFlightLocalImports(
      key,
      sessionId,
      (entry) => (byGestureAt ? effectiveDraftTime(entry.draft) : entry.draft.updatedAt) <= through,
    );
    retireLegacy();
  }

  function registerInFlightLocalImport(key: string, entry: InFlightLocalImport): () => void {
    let entries = inFlightLocalImports.get(key);
    if (!entries) {
      entries = new Set();
      inFlightLocalImports.set(key, entries);
    }
    entries.add(entry);
    return () => {
      const current = inFlightLocalImports.get(key);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) inFlightLocalImports.delete(key);
    };
  }

  function captureInFlightLocalImports(key: string): InFlightLocalImport[] {
    const current = inFlightLocalImports.get(key);
    return current ? [...current] : [];
  }

  function retireInFlightLocalImport(key: string, sessionId: string, entry: InFlightLocalImport): void {
    entry.retired = true;
    const current = inFlightLocalImports.get(key);
    if (current) {
      current.delete(entry);
      if (current.size === 0) inFlightLocalImports.delete(key);
    }
    if (entry.kind === 'legacy') {
      retireFailedLocalImport(key, sessionId, entry.draft);
    }
    entry.onRetire?.();
  }

  function isInFlightImportUnowned(entry: InFlightLocalImport, localKey: string): boolean {
    if (entry.kind === 'legacy') return !pendingLegacySessions.has(localKey);
    if (entry.kind === 'replay') return !pendingReplaySessions.has(localKey);
    return true;
  }

  function retireMatchingInFlightLocalImports(
    key: string,
    sessionId: string,
    predicate?: (entry: InFlightLocalImport) => boolean,
  ): void {
    const current = inFlightLocalImports.get(key);
    if (!current) return;
    for (const entry of [...current]) {
      if (!predicate || predicate(entry)) {
        retireInFlightLocalImport(key, sessionId, entry);
      }
    }
  }

  function retireCapturedAndCoveredInFlightImports(
    key: string,
    sessionId: string,
    captured: readonly InFlightLocalImport[],
    edit: Pick<DraftTextWrite, 'updatedAt' | 'gestureAt'>,
  ): void {
    for (const entry of captured) {
      retireInFlightLocalImport(key, sessionId, entry);
    }
    retireMatchingInFlightLocalImports(
      key,
      sessionId,
      (entry) => !isDraftNewer(entry.draft, edit),
    );
  }

  function retireFailedLocalImport(key: string, sessionId: string, imported: FailedLocalImport): void {
    if (displayedRecoveryByKey.get(key) === imported) displayedRecoveryByKey.delete(key);
    if (restoredHostFallbacks.get(key) === imported) restoredHostFallbacks.delete(key);
    if (pendingLegacySessions.has(sessionId)) return;
    if (failedLocalImports.get(key) === imported) failedLocalImports.delete(key);
    clearCapturedLegacyDraft(key, imported);
  }

  function clearCapturedLegacyDraft(key: string, imported: FailedLocalImport): void {
    const persisted = imported.persistedLegacy ?? imported;
    clearMigratedComposerDraft(key, persisted.updatedAt, persisted.text, true);
  }

  function retireSupersededRecovery(
    key: string,
    sessionId: string,
    recovery: FailedLocalImport,
    coveredAt?: number,
  ): void {
    captureLocalComposerDraftStaging(key, recovery.text, recovery.updatedAt, true)?.();
    if (initialReplayByKey.get(key) === recovery) initialReplayByKey.delete(key);
    retireFailedLocalImport(key, sessionId, recovery);
    if (coveredAt !== undefined) {
      retireHostPersistence(key, sessionId, coveredAt, true);
    }
  }

  function captureRecoveryRetirement(key: string, includeInitial: boolean): (() => void) | undefined {
    const displayedCandidate = displayedRecoveryByKey.get(key);
    const displayed =
      window.electronAPI?.hostClientMode || displayedCandidate?.localClearBaseline
        ? displayedCandidate
        : undefined;
    const initial = includeInitial && (displayed || localEdits.has(key)) ? initialReplayByKey.get(key) : undefined;
    if (!displayed && !initial) return;
    const retireDisplayed = displayed
      ? captureLocalComposerDraftStaging(key, displayed.text, displayed.updatedAt, true)
      : undefined;
    const retireInitial = initial && initial !== displayed
      ? captureLocalComposerDraftStaging(key, initial.text, initial.updatedAt, true)
      : undefined;
    return () => {
      retireDisplayed?.();
      retireInitial?.();
      if (displayed && displayedRecoveryByKey.get(key) === displayed) displayedRecoveryByKey.delete(key);
      if (initial && initialReplayByKey.get(key) === initial) initialReplayByKey.delete(key);
    };
  }

  function recoverableLocalDrafts(prefix: string, hostClient: boolean) {
    const recoverable = new Map<string, PersistedComposerDraft>();
    if (hostClient) {
      for (const [key, imported] of failedLocalImports) {
        if (key.startsWith(prefix)) recoverable.set(key, imported);
      }
    }
    for (const item of readMissingHostDrafts(prefix)) {
      if (!hostClient && !item.localClearBaseline) continue;
      const key = prefix + item.sessionId;
      const imported = recoverable.get(key);
      if (!imported || !isDraftNewer(imported, item)) recoverable.set(key, item);
    }
    return recoverable;
  }

  function isQueuedClearSuccessor(key: string, text: JSONContent | null): boolean {
    const queued = queuedLocalTextByKey.get(key);
    return Boolean(
      queued &&
      isLocalClearPending(hostRevisionKey(key)) &&
      JSON.stringify(queued.textDoc ?? null) === JSON.stringify(text) &&
      composerDocumentToPlainText(text).trim().length > 0,
    );
  }

  function verifiedNonTextClearBaseline(
    baseline: PersistedLocalClearBaseline | undefined,
    draft: ComposerDraftRecord,
    sessionKey: string,
    listed: ComposerDraftListResult,
    clearedAt: number | undefined,
  ): PersistedLocalClearBaseline | undefined {
    if (!baseline || !isNonTextOnlyHostDraft(draft)) return undefined;
    if (baseline.requestedAt !== undefined && (
      clearedAt === undefined ||
      clearedAt !== listed.clearedBySessionKey?.[sessionKey] ||
      listed.localClearRequestedAtBySessionKey?.[sessionKey] !== baseline.requestedAt
    )) return undefined;
    if (baseline.revision === undefined) {
      if (baseline.requestedAt === undefined || clearedAt === undefined) return undefined;
      if (draft.revision <= 0 || draft.revision > listed.revision) return undefined;
      return { ...baseline, revision: draft.revision, clearedAt };
    }
    if (baseline.revision >= draft.revision) return undefined;
    if (clearedAt !== undefined && clearedAt !== baseline.clearedAt) return undefined;
    return baseline;
  }

  function restoreMissingHostDrafts(
    prefix: string,
    listed?: ComposerDraftListResult,
    unreconciledTextSessionKeys?: ReadonlySet<string>,
  ): void {
    const hostClient = Boolean(window.electronAPI?.hostClientMode);
    const records = new Map(listed?.drafts.map(draft => [draft.sessionKey, draft]));
    const recoverable = recoverableLocalDrafts(prefix, hostClient);
    const retainInitialKeys = new Set<string>();
    for (const item of recoverable.values()) {
      const { sessionId, text } = item;
      const itemTime = effectiveDraftTime(item);
      const key = prefix + sessionId;
      if (!isLocalProjection(sessionId, key)) continue;
      const sessionKey = sessionId === NEW_MAKER_DRAFT_KEY ? COMPOSER_DRAFT_NEW_SESSION_KEY : sessionId;
      const pending = awaitingDraftOwnership(sessionId);
      const listedClear = pending ? undefined : listed?.clearedBySessionKey?.[sessionKey];
      const record = pending ? undefined : records.get(sessionKey);
      const revKey = hostRevisionKey(key);
      const baseline = item.localClearBaseline;
      const baselineRevision = baseline?.revision ?? listed?.revision;
      const matchesBaseline = Boolean(
        baseline &&
        !record &&
        listed &&
        listedClear !== undefined &&
        baselineRevision !== undefined &&
        baselineRevision > 0 &&
        (baseline.clearedAt === undefined || listedClear === baseline.clearedAt) &&
        (baseline.revision === undefined || listed.revision >= baseline.revision) &&
        (baseline.requestedAt === undefined ||
          listed.localClearRequestedAtBySessionKey?.[sessionKey] === baseline.requestedAt) &&
        isDraftSnapshotCurrent(revKey, baselineRevision),
      );
      if (
        matchesBaseline &&
        !isLocalClearPending(revKey) &&
        baseline &&
        baselineRevision !== undefined &&
        listedClear !== undefined
      ) {
        recordConsumedHostClear(revKey, baselineRevision, listedClear);
        lastRevisionByKey.set(revKey, baselineRevision);
        localClearRevisionByKey.set(revKey, baselineRevision);
      }
      const unreconciledOnOwnClear = record && listed && unreconciledTextSessionKeys?.has(sessionKey) &&
        (!isLocalClearPending(revKey) || isQueuedClearSuccessor(key, text)) &&
        verifiedNonTextClearBaseline(baseline, record, sessionKey, listed, listedClear);
      const clearedAt = matchesBaseline || unreconciledOnOwnClear ? undefined : listedClear;
      const synced = syncedTextByHostKey.get(revKey);
      const legacyOnly = failedLocalImports.get(key) === item;
      const plain = composerDocumentToPlainText(text);
      const richKey = JSON.stringify(text);
      const recordHasText = Boolean(record && record.text.trim().length > 0);
      const recordTextFresh = Boolean(
        record && !recordHasNonTextContent(record) && !unreconciledTextSessionKeys?.has(sessionKey),
      );
      const syncedHasText = Boolean(synced && synced.plain.trim().length > 0);
      const syncedTextAt = synced?.textUpdatedAt;
      const recordTime = record
        ? effectiveLocalRecordTime(key, revKey, record, {
            plain: record.text,
            richKey: JSON.stringify(docFromDraftRecord(record) ?? null),
          })
        : undefined;
      const supersededByRecord = Boolean(
        record &&
        recordTime !== undefined &&
        recordTime >= itemTime &&
        ((legacyOnly && recordHasText && recordTextFresh) || recordMatchesText(record, { plain, richKey })),
      );
      const supersededBySynced = Boolean(
        !pending && synced?.fromHost && !synced.retained &&
        (
          (syncedHasText && syncedTextAt !== undefined && syncedTextAt >= itemTime &&
            (legacyOnly || syncedTextAt > itemTime)) ||
          (synced.updatedAt !== undefined && synced.updatedAt >= itemTime &&
            synced.plain === plain && synced.richKey === richKey)
        ),
      );
      const superseded = supersededByRecord || supersededBySynced;
      if ((clearedAt !== undefined && clearedAt >= itemTime) || superseded ||
          (listed && !pending && !record && !plain.trim())) {
        if (legacyOnly) {
          retireFailedLocalImport(key, sessionId, item);
          if (clearedAt !== undefined && clearedAt >= itemTime) {
            updateMissingHostDraft(key, undefined, clearedAt, true);
          } else if (initialReplayByKey.has(key)) {
            retainInitialKeys.add(key);
          }
        } else {
          const coveredAt = Math.max(
            clearedAt !== undefined && clearedAt >= itemTime ? clearedAt : 0,
            supersededByRecord && recordTime !== undefined ? recordTime : 0,
            supersededBySynced
              ? (synced?.plain === plain && synced?.richKey === richKey
                  ? (synced.updatedAt ?? 0)
                  : (syncedTextAt ?? 0))
              : 0,
          );
          retireSupersededRecovery(key, sessionId, item, coveredAt > 0 ? coveredAt : undefined);
        }
        if (record || supersededBySynced) restoredHostFallbacks.delete(key);
        continue;
      }
      if (!plain.trim()) continue;
      if (!record && restoredHostFallbacks.has(key)) {
        if (!legacyOnly) {
          initialReplayByKey.set(key, item);
          retainInitialKeys.add(key);
        } else if (initialReplayByKey.has(key)) {
          retainInitialKeys.add(key);
        }
        continue;
      }
      const current = settledEditorSnapshot(sessionId);
      const untouchedHostText = Boolean(current?.text && isUntouchedHostText(key, synced, JSON.stringify(current.text)));
      if (!current || (current.text && !untouchedHostText) || localEdits.has(key)) {
        if (!legacyOnly) initialReplayByKey.set(key, item);
        retainInitialKeys.add(key);
        continue;
      }
      const consumed = consumedHostClearByRevKey.get(revKey);
      const coveredByUnreconciledBaseline = Boolean(
        unreconciledOnOwnClear &&
        (!consumed || (
          unreconciledOnOwnClear.clearedAt !== undefined &&
          consumed.clearedAt <= unreconciledOnOwnClear.clearedAt &&
          (unreconciledOnOwnClear.revision === undefined || consumed.revision <= unreconciledOnOwnClear.revision)
        )),
      );
      if (
        !pending &&
        !matchesBaseline &&
        !coveredByUnreconciledBaseline &&
        (consumed ? itemTime <= consumed.clearedAt : clearEpochByKey.has(key))
      ) continue;
      restoredHostFallbacks.set(key, item);
      const previousDisplayed = displayedRecoveryByKey.get(key);
      if (!previousDisplayed || !isDraftNewer(previousDisplayed, item)) {
        if (!legacyOnly) {
          initialReplayByKey.set(key, item);
          retainInitialKeys.add(key);
        } else if (initialReplayByKey.has(key)) {
          retainInitialKeys.add(key);
        }
        displayedRecoveryByKey.set(key, item);
      } else {
        if (!legacyOnly) initialReplayByKey.set(key, item);
        if (!legacyOnly || initialReplayByKey.has(key)) retainInitialKeys.add(key);
      }
      if (synced?.fromHost) synced.fromHost = false;
      if (JSON.stringify(current.text ?? null) !== richKey) {
        adapter.applySyncedState(sessionId, { op: 'hydrate', text });
      }
    }
    for (const key of initialReplayByKey.keys()) {
      if (key.startsWith(prefix) && !localEdits.has(key) && !retainInitialKeys.has(key)) {
        initialReplayByKey.delete(key);
      }
    }
  }

  async function refreshLocalProjection(
    ownerId: string,
    prefix: string,
    generation: number,
    pendingReconciliations: readonly PendingImportReconciliation[] = [],
    retryDepth = 0,
  ): Promise<'ok' | 'stale' | 'failed'> {
    const notifyUnreconciled = (
      entries: readonly PendingImportReconciliation[],
      kind: 'missing-handler' | 'other',
    ) => {
      if (!isOwnerGenerationCurrent(ownerId, generation)) return;
      for (const entry of entries) entry.onUnreconciled(kind);
    };
    if (localProjectionConnection === null || !isOwnerGenerationCurrent(ownerId, generation)) {
      notifyUnreconciled(pendingReconciliations, 'other');
      return 'failed';
    }
    const localOwner = captureLocalDraftOwner(ownerId);
    if (usesDesktopDraftOwnerStamp() && !localOwner) {
      notifyUnreconciled(pendingReconciliations, 'other');
      return 'failed';
    }
    const request = ++listRequest;
    const revisions = new Map(lastRevisionByKey);
    const deferredClears = [...pendingLocalClearRecoveriesByKey].filter(([, entry]) => entry.awaitingRefresh);
    const isCurrent = () => request === listRequest && isRequestOwnerCurrent(ownerId, generation, localOwner);
    const remainingReconciliations = new Set(pendingReconciliations);
    const staleRevisionReconciliations: PendingImportReconciliation[] = [];
    const unreconciledEntries = () => [...remainingReconciliations, ...staleRevisionReconciliations];
    let needsRemoteResume = false;
    const handoffReconciliationToRemote = (entry: PendingImportReconciliation) => {
      const key = prefix + entry.sessionId;
      const verifiedBaseline = verifiedPersistedClearBaseline(entry.localClearBaseline);
      const allowPendingLocalClear = isQueuedClearSuccessor(key, entry.text);
      if (
        entry.inFlightImport?.retired ||
        isRecoveryCleared(
          key,
          effectiveDraftTime(entry),
          entry.importEpoch,
          allowPendingLocalClear || verifiedBaseline
            ? { allowPendingLocalClear, verifiedBaseline }
            : undefined,
        )
      ) {
        entry.retire();
        return;
      }
      if (entry.onRemoteHandoff) {
        entry.onRemoteHandoff();
        needsRemoteResume = true;
      } else {
        entry.onUnreconciled('other');
      }
    };
    const needsHostTextReconciliation = (
      listedDraft: ComposerDraftRecord | undefined,
      plain: string,
      richKey: string,
      reconcileNonEmptyText: boolean,
    ): boolean => {
      if (!listedDraft || plain.trim().length === 0) return false;
      if (listedDraft.text.trim().length === 0) return isNonTextOnlyHostDraft(listedDraft);
      return reconcileNonEmptyText && !recordMatchesText(listedDraft, { plain, richKey });
    };
    try {
      const api = typeof window === 'undefined' ? undefined : window.electronAPI?.composerDraft;
      if (!api) {
        notifyUnreconciled(pendingReconciliations, 'other');
        return 'failed';
      }
      const listed = await api.list();
      if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) {
        notifyUnreconciled(pendingReconciliations, 'other');
        return 'stale';
      }
      const listedDrafts = new Map(listed.drafts.map((draft) => [draft.sessionKey, draft]));
      const preserveUnreconciledTextKeys = new Set<string>();
      let maxRevision = listed.revision;
      let reconciledClearedBySessionKey = listed.clearedBySessionKey
        ? { ...listed.clearedBySessionKey }
        : undefined;
      const hostClient = Boolean(window.electronAPI?.hostClientMode);
      const recoverableByKey = recoverableLocalDrafts(prefix, hostClient);
      if (recoverableByKey.size > 0) {
        const coveredBySessionKey = new Map<string, { updatedAt: number; gestureAt?: number }>();
        const legacyRetiredCoverageBySessionKey = new Map<
          string,
          { updatedAt: number; gestureAt?: number; richKey: string }
        >();
        for (const entry of remainingReconciliations) {
          const listedDraft = listedDrafts.get(entry.sessionKey);
          const plain = composerDocumentToPlainText(entry.text);
          const entryRichKey = JSON.stringify(entry.text);
          if (needsHostTextReconciliation(
            listedDraft,
            plain,
            entryRichKey,
            Boolean(entry.reconcileNonEmptyText),
          )) {
            const prev = coveredBySessionKey.get(entry.sessionKey);
            if (!prev || isDraftNewer(entry, prev)) {
              coveredBySessionKey.set(entry.sessionKey, entry);
            }
          } else if (entry.retiresOlderMarkedReplays) {
            const prev = legacyRetiredCoverageBySessionKey.get(entry.sessionKey);
            if (!prev || isDraftNewer(entry, prev)) {
              legacyRetiredCoverageBySessionKey.set(entry.sessionKey, {
                updatedAt: entry.updatedAt,
                ...(entry.gestureAt !== undefined ? { gestureAt: entry.gestureAt } : {}),
                richKey: entryRichKey,
              });
            }
          }
        }
        for (const [key, item] of recoverableByKey) {
          const legacyImport = failedLocalImports.get(key) === item ? item : undefined;
          if (item.pendingClear) continue;
          const plain = composerDocumentToPlainText(item.text);
          if (plain.trim().length === 0) continue;
          if (awaitingDraftOwnership(item.sessionId) || !isLocalProjection(item.sessionId, key)) continue;
          const sessionKey =
            item.sessionId === NEW_MAKER_DRAFT_KEY ? COMPOSER_DRAFT_NEW_SESSION_KEY : item.sessionId;
          const listedDraft = listedDrafts.get(sessionKey);
          const itemRichKey = JSON.stringify(item.text);
          const reconcileLegacyNonEmpty = Boolean(
            legacyImport &&
            listedDraft &&
            listedDraft.updatedAt >= effectiveDraftTime(item) &&
            recordHasNonTextContent(listedDraft),
          );
          if (!needsHostTextReconciliation(listedDraft, plain, itemRichKey, hostClient && (!legacyImport || reconcileLegacyNonEmpty))) continue;
          const covered = coveredBySessionKey.get(sessionKey);
          if (covered && !isDraftNewer(item, covered)) continue;
          const retiredCoverage = !legacyImport ? legacyRetiredCoverageBySessionKey.get(sessionKey) : undefined;
          if (
            retiredCoverage &&
            (isDraftNewer(retiredCoverage, item) ||
              (!isDraftNewer(item, retiredCoverage) && itemRichKey === retiredCoverage.richKey))
          ) {
            continue;
          }
          coveredBySessionKey.set(sessionKey, item);
          remainingReconciliations.add(
            legacyImport
              ? createFailedLocalImportReconciliation(prefix, legacyImport, reconcileLegacyNonEmpty)
              : createMarkedReplayReconciliation(prefix, item),
          );
        }
      }
      if (remainingReconciliations.size > 0) {
        const verifiedClearBaseline = (entry: PendingImportReconciliation, draft: ComposerDraftRecord) =>
          verifiedNonTextClearBaseline(
            entry.localClearBaseline, draft, entry.sessionKey, listed, reconciledClearedBySessionKey?.[entry.sessionKey],
          );
        const evaluateReconciliation = (
          entry: PendingImportReconciliation,
          listedDraft: ComposerDraftRecord,
        ): 'reconcile' | 'retire' | 'keep' | 'reread' | 'defer' | 'remote' | 'stale' => {
          const key = prefix + entry.sessionId;
          if (!isLocalProjection(entry.sessionId, key)) {
            return 'remote';
          }
          if (awaitingDraftOwnership(entry.sessionId)) {
            return 'defer';
          }
          const revKey = hostRevisionKey(key);
          const entryTime = effectiveDraftTime(entry);
          const listedClear = reconciledClearedBySessionKey?.[entry.sessionKey];
          const queuedClearSuccessor = isQueuedClearSuccessor(key, entry.text);
          const verifiedBaseline = verifiedClearBaseline(entry, listedDraft);
          if (
            entry.inFlightImport?.retired ||
            isRecoveryCleared(
              key,
              entryTime,
              entry.importEpoch,
              queuedClearSuccessor || verifiedBaseline
                ? { allowPendingLocalClear: queuedClearSuccessor, verifiedBaseline }
                : undefined,
            ) ||
            (listedClear !== undefined && listedClear >= entryTime && !verifiedBaseline)
          ) {
            return 'retire';
          }
          if (queuedClearSuccessor) return 'keep';
          const current = settledEditorSnapshot(entry.sessionId);
          if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) {
            return 'stale';
          }
          if (!isLocalProjection(entry.sessionId, key)) {
            return 'remote';
          }
          if (awaitingDraftOwnership(entry.sessionId)) {
            return 'defer';
          }
          const observedRevision = lastRevisionByKey.get(revKey);
          const synced = syncedTextByHostKey.get(revKey);
          if (observedRevision !== undefined && observedRevision > listedDraft.revision) {
            const consumedClear = consumedHostClearByRevKey.get(revKey);
            const newerHostTextOrClear = Boolean(
              (synced !== undefined && !synced.retained && synced.textRevision > listedDraft.revision &&
                (!entry.keepOnNonAttachmentOnly || synced.updatedAt === undefined ||
                  (synced.textUpdatedAt !== undefined && synced.textUpdatedAt >= entryTime))) ||
              (!entry.keepOnNonAttachmentOnly && (localClearRevisionByKey.get(revKey) ?? 0) > listedDraft.revision) ||
              (consumedClear !== undefined && consumedClear.revision > listedDraft.revision &&
                (!entry.keepOnNonAttachmentOnly || consumedClear.clearedAt >= entryTime)),
            );
            return newerHostTextOrClear ? 'retire' : 'reread';
          }
          if (deferredIncomingEvents.some(
            (item) =>
              !item.remoteDeviceId &&
              item.event.sessionKey === entry.sessionKey &&
              item.event.revision > listedDraft.revision,
          )) {
            return 'defer';
          }
          const itemRichKey = JSON.stringify(entry.text);
          const currentRichKey = current ? JSON.stringify(current.text ?? null) : undefined;
          const restored = restoredHostFallbacks.get(key);
          const untouchedFallback = restored && isDraftNewer(entry, restored) &&
            currentRichKey === JSON.stringify(restored.text);
          const untouchedHost = Boolean(
            currentRichKey &&
            synced?.updatedAt !== undefined &&
            synced.revision <= listedDraft.revision &&
            (entry.reconcileNonEmptyText || synced.updatedAt < entryTime) &&
            isUntouchedHostText(key, synced, currentRichKey),
          );
          const localClearPending = isLocalClearPending(revKey);
          const supersededByLocalEdit = Boolean(
            localClearPending ||
            (currentRichKey !== itemRichKey && (
              localEdits.has(key) || (current && current.text !== null && !untouchedFallback && !untouchedHost)
            )),
          );
          if (supersededByLocalEdit) {
            if (localClearPending) return 'retire';
            if (!current) return 'keep';
            const currentText = current.text ?? null;
            const currentPlain = composerDocumentToPlainText(currentText);
            if (currentPlain.trim().length === 0) return 'retire';
            const currentHostDurable = Boolean(
              recordMatchesText(listedDraft, { plain: currentPlain, richKey: currentRichKey! }) ||
              (synced && !synced.retained && synced.revision >= listedDraft.revision &&
                synced.plain === currentPlain && synced.richKey === currentRichKey),
            );
            const currentPersistedLocally = Boolean(
              captureLocalComposerDraftStaging(key, currentText) !== undefined ||
              readPersistedComposerDrafts(prefix).some(
                (draft) => draft.sessionId === entry.sessionId && JSON.stringify(draft.text) === currentRichKey,
              ),
            );
            return currentHostDurable || currentPersistedLocally ? 'retire' : 'keep';
          }
          const busyLocalEdit = Boolean(
            !current ||
            inFlightTextByKey.has(key) ||
            queuedLocalTextByKey.has(key) ||
            imeDeferredTextKeys.has(key),
          );
          return busyLocalEdit ? 'defer' : 'reconcile';
        };
        const queuedReconciliations: Array<{
          entry: PendingImportReconciliation;
          listedDraft: ComposerDraftRecord;
          plain: string;
        }> = [];
        for (const entry of [...remainingReconciliations]) {
          const key = prefix + entry.sessionId;
          if (!isLocalProjection(entry.sessionId, key)) {
            handoffReconciliationToRemote(entry);
            remainingReconciliations.delete(entry);
            continue;
          }
          const listedDraft = listedDrafts.get(entry.sessionKey);
          const plain = composerDocumentToPlainText(entry.text);
          const entryRichKey = JSON.stringify(entry.text);
          const shouldReconcile = needsHostTextReconciliation(
            listedDraft,
            plain,
            entryRichKey,
            Boolean(entry.reconcileNonEmptyText),
          );
          if (!shouldReconcile) {
            if (
              !entry.keepOnNonAttachmentOnly ||
              (listedDraft && listedDraft.updatedAt >= effectiveDraftTime(entry) && recordMatchesText(listedDraft, { plain, richKey: entryRichKey }))
            ) {
              entry.retire();
            }
            remainingReconciliations.delete(entry);
            continue;
          }
          const decision = evaluateReconciliation(entry, listedDraft!);
          if (decision === 'stale') {
            notifyUnreconciled(unreconciledEntries(), 'other');
            return 'stale';
          }
          if (decision === 'remote') {
            handoffReconciliationToRemote(entry);
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'retire') {
            entry.retire();
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'keep') {
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'reread' && retryDepth < 2) {
            staleRevisionReconciliations.push(entry);
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'defer' || decision === 'reread') {
            entry.onUnreconciled('other');
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            continue;
          }
          queuedReconciliations.push({ entry, listedDraft: listedDraft!, plain });
        }
        queuedReconciliations.sort((left, right) => (
          isDraftNewer(right.entry, left.entry) ? 1 : isDraftNewer(left.entry, right.entry) ? -1 : 0
        ));
        for (const { entry, listedDraft, plain } of queuedReconciliations) {
          if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) {
            notifyUnreconciled(unreconciledEntries(), 'other');
            return 'stale';
          }
          const decision = evaluateReconciliation(entry, listedDraft);
          if (decision === 'stale') {
            notifyUnreconciled(unreconciledEntries(), 'other');
            return 'stale';
          }
          if (decision === 'remote') {
            handoffReconciliationToRemote(entry);
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'retire') {
            entry.retire();
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'keep') {
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'reread' && retryDepth < 2) {
            staleRevisionReconciliations.push(entry);
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            continue;
          }
          if (decision === 'defer' || decision === 'reread') {
            entry.onUnreconciled('other');
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            continue;
          }
          const key = prefix + entry.sessionId;
          const revKey = hostRevisionKey(key);
          const baseRevision = verifiedClearBaseline(entry, listedDraft)?.revision ?? 0;
          const reconciliationWrite: DraftTextWrite = {
            textDoc: entry.text,
            plain,
            richKey: JSON.stringify(entry.text),
            updatedAt: entry.updatedAt,
            ...(entry.gestureAt !== undefined ? { gestureAt: entry.gestureAt } : {}),
          };
          const finishLocalText = beginInFlightLocalText(key, reconciliationWrite);
          try {
            const setTextRes = await invokeLocalDraftMutation(api, {
              op: 'setText',
              sessionKey: entry.sessionKey,
              text: plain,
              richDoc: entry.text as Record<string, unknown>,
              baseRevision,
              updatedAt: entry.gestureAt ?? entry.updatedAt,
            }, localOwner);
            if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) {
              notifyUnreconciled(unreconciledEntries(), 'other');
              return 'stale';
            }
            if (!isLocalProjection(entry.sessionId, key)) {
              handoffReconciliationToRemote(entry);
              remainingReconciliations.delete(entry);
              continue;
            }
            if (!setTextRes) {
              entry.onUnreconciled('other');
              preserveUnreconciledTextKeys.add(entry.sessionKey);
              remainingReconciliations.delete(entry);
              continue;
            }
            maxRevision = Math.max(maxRevision, setTextRes.revision);
            const confirmedNoOp = isExactSetTextNoOpConfirmation(setTextRes, entry.sessionKey, reconciliationWrite, baseRevision);
            if (setTextRes.applied || confirmedNoOp) {
              advanceQueuedLocalBaseline(key, setTextRes.revision);
            }
            if (setTextRes.applied) {
              const mergedDraft: ComposerDraftRecord = setTextRes.draft ?? {
                ...listedDraft,
                text: plain,
                richDoc: entry.text as Record<string, unknown>,
                richDocText: plain,
                revision: Math.max(listedDraft.revision, setTextRes.revision),
                updatedAt: Math.max(listedDraft.updatedAt, effectiveDraftTime(entry)),
              };
              listedDrafts.set(entry.sessionKey, mergedDraft);
              maxRevision = Math.max(maxRevision, mergedDraft.revision);
              lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, mergedDraft.revision));
              confirmedLocalWriteByRevKey.set(revKey, {
                revision: mergedDraft.revision,
                plain,
                richKey: reconciliationWrite.richKey,
                effectiveAt: effectiveDraftTime(reconciliationWrite),
              });
              if (!isLocalClearPending(revKey)) observeLiveHostDraft(revKey, mergedDraft.revision);
              entry.retire();
              remainingReconciliations.delete(entry);
              if (
                !isLocalClearPending(revKey) &&
                (
                  request !== listRequest ||
                  staleRevisionReconciliations.length > 0 ||
                  queuedLocalTextByKey.has(key) ||
                  syncedTextByHostKey.get(revKey)?.revision === mergedDraft.revision
                ) &&
                isLocalProjection(entry.sessionId, key)
              ) {
                applyRecord(mergedDraft, 'hydrate');
              }
            } else if (setTextRes.draft) {
              listedDrafts.set(entry.sessionKey, setTextRes.draft);
              maxRevision = Math.max(maxRevision, setTextRes.draft.revision);
              const pendingClear = isLocalClearPending(revKey);
              if (!pendingClear || confirmedNoOp) {
                lastRevisionByKey.set(
                  revKey,
                  Math.max(lastRevisionByKey.get(revKey) ?? 0, setTextRes.revision, setTextRes.draft.revision),
                );
                if (!pendingClear) observeLiveHostDraft(revKey, setTextRes.draft.revision);
              }
              if (
                setTextRes.draft.text.trim().length > 0 ||
                setTextRes.draft.revision >= listedDraft.revision
              ) {
                const hadRestoredFallback = restoredHostFallbacks.has(key);
                entry.retire();
                if (
                  !isLocalClearPending(revKey) &&
                  (hadRestoredFallback || request !== listRequest || staleRevisionReconciliations.length > 0 || queuedLocalTextByKey.has(key)) &&
                  isLocalProjection(entry.sessionId, key)
                ) {
                  applyRecord(setTextRes.draft, 'hydrate');
                }
              } else {
                entry.onUnreconciled('other');
                preserveUnreconciledTextKeys.add(entry.sessionKey);
              }
              remainingReconciliations.delete(entry);
            } else {
              listedDrafts.delete(entry.sessionKey);
              if (isLocalClearPending(revKey)) retireQueuedTextCoveredByRejection(entry.sessionId, key, setTextRes);
              if (!isLocalClearPending(revKey) && (queuedLocalTextByKey.has(key) || dirtyRemoteTextByKey.has(key))) {
                lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, setTextRes.revision));
              }
              if (setTextRes.clearedAt !== undefined) {
                reconciledClearedBySessionKey = {
                  ...(reconciledClearedBySessionKey ?? {}),
                  [entry.sessionKey]: Math.max(
                    reconciledClearedBySessionKey?.[entry.sessionKey] ?? 0,
                    setTextRes.clearedAt,
                  ),
                };
              }
              if (setTextRes.clearedAt === undefined || setTextRes.clearedAt >= effectiveDraftTime(entry)) {
                if (
                  setTextRes.clearedAt !== undefined &&
                  !isLocalClearPending(revKey) &&
                  restoredHostFallbacks.has(key)
                ) {
                  shouldClearHostProjection(entry.sessionId, setTextRes.clearedAt);
                }
                entry.retire();
              } else {
                entry.onUnreconciled('other');
                preserveUnreconciledTextKeys.add(entry.sessionKey);
              }
              remainingReconciliations.delete(entry);
            }
          } catch (err) {
            if (!isOwnerGenerationCurrent(ownerId, generation)) return 'stale';
            const staleSetText = localOwner && !isDataOwnerGenerationCurrent(localOwner);
            if (staleSetText) {
              notifyUnreconciled(unreconciledEntries(), 'other');
              return 'stale';
            }
            if (!isLocalProjection(entry.sessionId, key)) {
              handoffReconciliationToRemote(entry);
              remainingReconciliations.delete(entry);
              continue;
            }
            entry.onUnreconciled(missingHostDraftHandler(err) ? 'missing-handler' : 'other');
            preserveUnreconciledTextKeys.add(entry.sessionKey);
            remainingReconciliations.delete(entry);
            log.warn('legacy composer draft attachment reconciliation failed', err);
          } finally {
            finishLocalText();
            if (isOwnerGenerationCurrent(ownerId, generation)) {
              if (queuedLocalTextByKey.has(key)) {
                drainQueuedLocalText(entry.sessionId, key, ownerId, generation);
              } else if (!inFlightLocalClearsByKey.has(revKey)) {
                const nextDirty = dirtyRemoteTextByKey.get(key);
                if (
                  nextDirty &&
                  !isRemoteDeviceUnsupported(nextDirty.deviceId) &&
                  resolveTarget(entry.sessionId)?.kind === 'remote'
                ) {
                  void pushText(entry.sessionId, nextDirty.textDoc, {
                    minUpdatedAt: nextDirty.updatedAt,
                    gestureAt: nextDirty.gestureAt ?? nextDirty.updatedAt,
                    ...(nextDirty.baseRevision !== undefined ? { baseRevision: nextDirty.baseRevision } : {}),
                  });
                }
              }
            }
          }
        }
      }
      if (staleRevisionReconciliations.length > 0) {
        if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) {
          notifyUnreconciled(staleRevisionReconciliations, 'other');
          return 'stale';
        }
        return await refreshLocalProjection(
          ownerId,
          prefix,
          generation,
          staleRevisionReconciliations,
          retryDepth + 1,
        );
      }
      if (!isCurrent()) return 'stale';
      const reconciledLocalClearRequestedAt =
        reconciledClearedBySessionKey && listed.localClearRequestedAtBySessionKey
          ? Object.fromEntries(
              Object.entries(listed.localClearRequestedAtBySessionKey).filter(
                ([sessionKey]) =>
                  reconciledClearedBySessionKey[sessionKey] === listed.clearedBySessionKey?.[sessionKey],
              ),
            )
          : listed.localClearRequestedAtBySessionKey;
      const reconciledListed: ComposerDraftListResult = {
        ...listed,
        revision: maxRevision,
        drafts: [...listedDrafts.values()],
        ...(reconciledClearedBySessionKey ? { clearedBySessionKey: reconciledClearedBySessionKey } : {}),
        ...(reconciledLocalClearRequestedAt !== undefined
          ? { localClearRequestedAtBySessionKey: reconciledLocalClearRequestedAt }
          : {}),
      };
      restoreMissingHostDrafts(prefix, reconciledListed, preserveUnreconciledTextKeys);
      const local = (sessionKey: string) => {
        const key = fromHostDraftSessionKey(sessionKey);
        return isLocalProjection(key, prefix + key);
      };
      const listedDraftSessionKeys = new Set(reconciledListed.drafts.map((draft) => draft.sessionKey));
      for (const draft of reconciledListed.drafts) {
        const revisionKey = hostRevisionKey(prefix + fromHostDraftSessionKey(draft.sessionKey));
        const seen = lastRevisionByKey.get(revisionKey);
        const syncedRevision = syncedTextByHostKey.get(revisionKey)?.revision;
        if (local(draft.sessionKey)
          && (seen === undefined || draft.revision > seen
            || (draft.revision === seen && syncedRevision !== draft.revision))) {
          applyRecord(draft, preserveUnreconciledTextKeys.has(draft.sessionKey) ? 'addAttachment' : 'hydrate');
        }
      }
      for (const [sessionKey, clearedAt] of Object.entries(reconciledListed.clearedBySessionKey ?? {})) {
        const key = fromHostDraftSessionKey(sessionKey);
        const revisionKey = hostRevisionKey(prefix + key);
        const seen = revisions.get(revisionKey);
        const pending = localClearBatchByKey.get(revisionKey) ?? pendingLocalClearRecoveriesByKey.get(revisionKey);
        const ownClear = pending !== undefined && listed.clearedBySessionKey?.[sessionKey] === clearedAt &&
          listed.localClearRequestedAtBySessionKey?.[sessionKey] === pending.requestedAt;
        const deletion = inFlightLocalTextDoneByKey.get(prefix + key)?.write;
        const requestedAt = listed.localClearRequestedAtBySessionKey?.[sessionKey];
        const pendingLocalDeletion = Boolean(
          !pending && deletion && deletion.plain.trim().length === 0 &&
          (requestedAt === undefined || requestedAt === effectiveDraftTime(deletion)),
        );
        if (isHostClearConsumed(revisionKey, clearedAt)) {
          const queued = queuedLocalTextByKey.get(prefix + key);
          const consumed = consumedHostClearByRevKey.get(revisionKey);
          if (ownClear && queued?.unverifiedClearRevision !== undefined &&
              queued.unverifiedClearRevision === consumed?.revision &&
              queued.unverifiedClearRevision <= listed.revision) {
            delete queued.unverifiedClearRevision;
            delete queued.unverifiedClearClearedAt;
            if (consumed) {
              upgradeQueuedLocalClearBaseline(key, prefix + key, queued.textDoc, {
                revision: consumed.revision,
                clearedAt,
              });
            }
          } else if (!ownClear && pending && queued?.unverifiedClearRevision !== undefined &&
              listed.clearedBySessionKey?.[sessionKey] === clearedAt &&
              queued.unverifiedClearRevision <= listed.revision) {
            queuedLocalTextByKey.delete(prefix + key);
            retireHostPersistence(prefix + key, key, clearedAt, true);
          }
          continue;
        }
        if (listedDraftSessionKeys.has(sessionKey)) continue;
        if (local(sessionKey) && awaitingLocalOwnership(key)) {
          recordConsumedHostClear(revisionKey, reconciledListed.revision, clearedAt);
          continue;
        }
        const queuedClear = pending && queuedLocalTextByKey.has(prefix + key);
        if (seen === lastRevisionByKey.get(revisionKey) && local(sessionKey) &&
            (seen === undefined ? queuedClear : seen <= reconciledListed.revision)) {
          recordConsumedHostClear(revisionKey, reconciledListed.revision, clearedAt);
          if (shouldClearHostProjection(key, clearedAt)) {
            if (ownClear) pending?.observedClearRevisions.add(reconciledListed.revision);
            applyClearEvent(sessionKey, reconciledListed.revision, undefined, undefined, clearedAt);
          } else {
            retainLocalDraftOverClear(
              sessionKey,
              reconciledListed.revision,
              clearedAt,
              ownClear ? 'own' : pendingLocalDeletion ? 'unverified' : 'peer',
              pendingLocalDeletion,
            );
          }
        } else if (seen === undefined && !lastRevisionByKey.has(revisionKey) && local(sessionKey)) {
          if (restoredHostFallbacks.has(prefix + key)) shouldClearHostProjection(key, clearedAt);
          recordConsumedHostClear(revisionKey, reconciledListed.revision, clearedAt);
          localClearRevisionByKey.set(
            revisionKey,
            Math.max(localClearRevisionByKey.get(revisionKey) ?? 0, reconciledListed.revision),
          );
        }
      }
      for (const [revKey, entry] of deferredClears) {
        if (pendingLocalClearRecoveriesByKey.get(revKey) === entry) settleLocalClearRecovery(revKey, entry, 'ok');
      }
      return 'ok';
    } catch (err) {
      const missing = isCurrent() && missingHostDraftHandler(err);
      const unreconciled = unreconciledEntries();
      if (unreconciled.length > 0) {
        notifyUnreconciled(unreconciled, missing ? 'missing-handler' : 'other');
      }
      if (missing) {
        restoreMissingHostDrafts(prefix);
      }
      if (isCurrent()) hydratedOwners.delete(prefix);
      log.warn('composer draft host hydration failed', err);
      return isCurrent() ? 'failed' : 'stale';
    } finally {
      if (needsRemoteResume && isOwnerGenerationCurrent(ownerId, generation)) {
        resumeLegacyDrafts();
      }
    }
  }

  function getPendingAttachmentUpload(
    key: string,
    file: AttachedFile,
    target: DraftSyncTarget,
    synced: ReadonlyMap<string, SyncedAttachment> | undefined,
  ) {
    const signature = attachmentSignature(file, target.kind);
    const prevSignature = synced?.get(file.id)?.signature;
    if (prevSignature === signature) return null;
    const sameBase = prevSignature !== undefined && signatureBasePart(prevSignature) === signatureBasePart(signature);
    if (
      file.category === 'image' &&
      file.annotated !== true &&
      (file.annotationStrokes?.length ?? 0) > 0 &&
      !signatureHasAnnotations(signature) &&
      sameBase
    ) {
      return null;
    }
    if (
      target.kind === 'remote' &&
      (sameBase || isRemoteDraftBaseImageMaterialized(file, target.deviceId)) &&
      wereAnnotationsDropped(key, file, target.deviceId)
    ) {
      return null;
    }
    const input = toHostAttachmentInput(file, target, prevSignature);
    return input ? { input, signature } : null;
  }

  function hasPendingRemoteAttachments(localKey: string, target: DraftSyncTarget): boolean {
    const key = scopedKey(localKey);
    const synced = syncedAttachmentIdsByKey.get(key);
    return adapter.getDraftSnapshot(localKey).attachments.some((file) =>
      getPendingAttachmentUpload(key, file, target, synced) !== null,
    );
  }

  function restoreAwaitedRemovals(
    key: string,
    removed: PendingRemoteRemovedAttachmentsEntry | undefined,
    uncertain: ReadonlyMap<string, UncertainRemoteAdd> | undefined,
  ): void {
    if (!removed || pendingRemoteRemovedByKey.has(key)) return;
    const ids = new Map([...removed.ids].filter(([, removal]) => removal.awaitingLateAdd));
    if (ids.size === 0) return;
    pendingRemoteRemovedByKey.set(key, { ...removed, ids, persistedAt: undefined });
    const adds = new Map([...(uncertain ?? [])].filter(([id]) => ids.has(id)));
    if (adds.size > 0) uncertainRemoteAddsByKey.set(key, adds);
    persistRemoteSnapshot(key, removed.localKey, removed.deviceId, removed.sessionKey);
  }

  async function syncRemoteDraft(
    deviceId: string,
    sessionKey: string,
    retryAttachments = false,
  ): Promise<void> {
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!deviceId || !ownerAtStart) return;
    if (isRemoteDeviceUnsupported(deviceId)) return;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return;
    ensureSubscriptions();
    const generation = ownerGeneration;
    const localKey = fromHostDraftSessionKey(sessionKey, deviceId);
    if (hasPendingRemoteOwnership(localKey)) resumeLegacyDrafts();
    const key = scopedKey(localKey);

    if (
      pendingRemoteClearsByKey.has(key) ||
      pendingRemoteRemovedByKey.has(key) ||
      dirtyRemoteTextByKey.has(key)
    ) {
      const flushed = await flushRemotePendingForKey(
        key,
        localKey,
        deviceId,
        sessionKey,
        ownerAtStart,
        generation,
      );
      if (!flushed || !isOwnerGenerationCurrent(ownerAtStart, generation)) return;
    }

    if (isRemoteDeviceUnsupported(deviceId)) return;
    const clearEpochAtGet = clearEpochByKey.get(key) ?? 0;
    const peerAtGet = markRemotePeerRequest(deviceId);
    try {
      const raw = await invoke(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      recordRemoteDraftCallAccepted(deviceId, peerAtGet);
      if (
        !isOwnerGenerationCurrent(ownerAtStart, generation) ||
        !isClearEpochCurrent(key, clearEpochAtGet) ||
        remotePeers.get(deviceId)?.epoch !== peerAtGet.epoch
      ) {
        return;
      }
      const parsed = parseComposerDraftGetResult(raw);
      if (!parsed) return;
      if (hasPendingRemoteOwnership(localKey)) {
        const hasDeferredEvent = Boolean(parsed.draft || parsed.clearedAt !== undefined);
        if (parsed.draft) {
          deferPreOwnershipRemoteEvent(key, deviceId, {
            sessionKey: parsed.draft.sessionKey,
            op: 'setText',
            draft: parsed.draft,
            revision: parsed.draft.revision,
            updatedAt: parsed.draft.updatedAt,
          });
        } else if (parsed.clearedAt !== undefined) {
          deferPreOwnershipRemoteEvent(key, deviceId, {
            sessionKey,
            op: 'clear',
            draft: null,
            revision: parsed.revision,
            updatedAt: parsed.clearedAt,
            clearedAt: parsed.clearedAt,
          });
        }
        if (
          adapter.resolveRemoteSessionDeviceId?.(localKey) ||
          ((pendingLegacySessions.has(localKey) || pendingReplaySessions.has(localKey)) &&
            adapter.isKnownLocalSession?.(localKey))
        ) {
          resumeLegacyDrafts();
        }
        if (hasDeferredEvent || hasPendingRemoteOwnership(localKey)) {
          if (
            retryAttachments &&
            !hasPendingRemoteOwnership(localKey) &&
            isOwnerGenerationCurrent(ownerAtStart, generation) &&
            isClearEpochCurrent(key, clearEpochAtGet)
          ) {
            const target = resolveTarget(localKey);
            if (target?.kind === 'remote' && target.deviceId === deviceId && hasPendingRemoteAttachments(localKey, target)) {
              void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
            }
          }
          return;
        }
        if (remoteSessionDeviceFor(localKey, key) !== deviceId) return;
      }
      const revKey = hostRevisionKey(key, deviceId);
      if (!isDraftSnapshotCurrent(revKey, parsed.draft?.revision ?? parsed.revision)) return;
      if (parsed.draft) {
        applyRecord(parsed.draft, 'hydrate', deviceId);
      } else {
        const dirtyBefore = dirtyRemoteTextByKey.get(key);
        const coveredDirty = Boolean(
          parsed.clearedAt !== undefined &&
          dirtyBefore &&
          dirtyBefore.deviceId === deviceId &&
          (dirtyBefore.gestureAt ?? dirtyBefore.updatedAt) <= parsed.clearedAt,
        );
        const knownClear = parsed.clearedAt !== undefined && lastRevisionByKey.has(revKey);
        const consumedClear = knownClear && isHostClearConsumed(revKey, parsed.clearedAt!);
        if (knownClear || coveredDirty) adapter.flushEditor(localKey);
        const dirtyAfter = dirtyRemoteTextByKey.get(key);
        const stillCoveredDirty = Boolean(
          parsed.clearedAt !== undefined &&
          dirtyAfter &&
          dirtyAfter.deviceId === deviceId &&
          (dirtyAfter.gestureAt ?? dirtyAfter.updatedAt) <= parsed.clearedAt,
        );
        if (stillCoveredDirty) {
          const current = settledEditorSnapshot(localKey);
          if (
            current &&
            !inFlightTextByKey.has(key) &&
            current.attachments.length === 0 &&
            (!current.text || JSON.stringify(current.text) === dirtyAfter!.richKey)
          ) {
            const removed = pendingRemoteRemovedByKey.get(key);
            const uncertain = uncertainRemoteAddsByKey.get(key);
            applyClearEvent(sessionKey, parsed.revision, deviceId, undefined, parsed.clearedAt);
            recordConsumedHostClear(revKey, parsed.revision, parsed.clearedAt!);
            restoreAwaitedRemovals(key, removed, uncertain);
          }
        } else if (knownClear && !consumedClear && !readLocalDraftText(localKey, key, revKey).pending) {
          const removed = pendingRemoteRemovedByKey.get(key);
          const uncertain = uncertainRemoteAddsByKey.get(key);
          applyClearEvent(sessionKey, parsed.revision, deviceId, undefined, parsed.clearedAt);
          recordConsumedHostClear(revKey, parsed.revision, parsed.clearedAt!);
          restoreAwaitedRemovals(key, removed, uncertain);
        } else {
          lastRevisionByKey.set(revKey, parsed.revision);
          rememberSyncedText(revKey, parsed.revision, '', 'null');
        }
      }
      if (
        !retryAttachments ||
        !isOwnerGenerationCurrent(ownerAtStart, generation) ||
        !isClearEpochCurrent(key, clearEpochAtGet)
      ) {
        return;
      }
      const target = resolveTarget(localKey);
      if (target?.kind === 'remote' && target.deviceId === deviceId && hasPendingRemoteAttachments(localKey, target)) {
        void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
      }
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        recordRemoteDeviceUnsupported(deviceId, peerAtGet, COMPOSER_DRAFT_GET_CHANNEL, err);
        return;
      }
      log.debug('syncRemoteDraft failed', { deviceId, sessionKey, error: String(err) });
    }
  }

  async function pushText(
    localKey: string,
    latestTextDoc: JSONContent | null,
    { allowDuringIme = false, minUpdatedAt, gestureAt, baseRevision: remoteBaseRevision, localBaseRevision }: {
      allowDuringIme?: boolean;
      minUpdatedAt?: number;
      gestureAt?: number;
      baseRevision?: number;
      localBaseRevision?: number;
    } = {},
  ): Promise<void> {
    const target = resolveTarget(localKey);
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!target || !ownerAtStart) return;
    const generation = ownerGeneration;
    const localOwner = target.kind === 'local' ? captureLocalDraftOwner(ownerAtStart) : undefined;
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const syncedText = syncedTextByHostKey.get(revKey);
    const retained = target.kind === 'local' ? syncedText?.retained : undefined;
    const unchangedRetained = retained?.edit === (localEdits.get(key) ?? 0);
    let textDoc = latestTextDoc;
    if (!allowDuringIme && (activeImeCompositions.size > 0 || imeSettleTimer !== null)) {
      imeDeferredTextKeys.set(key, localKey);
      if (unchangedRetained || !imeCommittedTextByKey.has(key)) return;
      textDoc = imeCommittedTextByKey.get(key) ?? null;
      if (isTextSynced(key, revKey, textDoc)) return;
    } else {
      imeDeferredTextKeys.delete(key);
    }
    const plain = composerDocumentToPlainText(textDoc);
    const richKey = JSON.stringify(textDoc ?? null);
    const realEditAt = gestureAt ?? Date.now();
    const editUpdatedAt = Math.max(realEditAt, minUpdatedAt ?? 0);
    const baseRevision = target.kind === 'local' ? localBaseRevision : remoteBaseRevision;
    const edit: DraftTextWrite = {
      textDoc,
      plain,
      richKey,
      updatedAt: editUpdatedAt,
      ...(editUpdatedAt !== realEditAt ? { gestureAt: realEditAt } : {}),
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      version: ++nextRemoteDraftTextVersion,
    };

    if (target.kind === 'remote') {
      const pendingSnapshot = pendingRemoteSnapshots.get(localKey);
      const pendingReplay = pendingReplaySessions.get(localKey);
      const pendingLegacy = pendingLegacySessions.get(localKey);
      if (pendingSnapshot || pendingReplay || pendingLegacy) {
        pendingRemoteSnapshots.delete(localKey);
        pendingReplaySessions.delete(localKey);
        pendingLegacySessions.delete(localKey);
        deferredLocalStagingConfirms.delete(key);
        const deferredClear = deferredRemoteEventsByKey.get(key)?.get(target.deviceId)?.latestClear;
        deferredRemoteEventsByKey.delete(key);
        if (deferredClear) {
          recordConsumedHostClear(revKey, deferredClear.revision, deferredClear.clearedAt);
          lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, deferredClear.revision));
        }
        const effectiveSnapshot = pendingSnapshot ?? readSkippedRemoteSnapshot(localKey);
        const handoffUpdatedAt = Math.max(
          effectiveSnapshot?.updatedAt ?? 0,
          pendingReplay?.updatedAt ?? 0,
          pendingLegacy?.updatedAt ?? 0,
        );
        if (pendingSnapshot || plain.trim().length > 0) {
          trackRemoteLegacyDraft(
            key,
            target.deviceId,
            { updatedAt: handoffUpdatedAt },
            pendingReplay?.persistedReplay ?? pendingLegacy?.persistedReplay ?? pendingSnapshot?.persistedReplay,
            pendingLegacy?.persistedLegacy,
          );
        }
        if (!isRemoteDeviceUnsupported(target.deviceId)) {
          const matchingSnapshot = effectiveSnapshot?.deviceId === target.deviceId ? effectiveSnapshot : undefined;
          const localPendingClear = latestPendingClear(
            pendingLegacy?.pendingClear,
            pendingReplay?.pendingClear,
            pendingSnapshot?.pendingClear,
          );
          const snapshotPendingClear = matchingSnapshot?.snapshotPendingClear;
          const baseRevisionFromSnapshot = matchingSnapshot
            ? pendingSnapshotTextBaseRevision(matchingSnapshot)
            : pendingReplay || pendingLegacy ? 0 : undefined;
          const handoffClear =
            localPendingClear && (!snapshotPendingClear || localPendingClear.clearedAt >= snapshotPendingClear.clearedAt)
              ? {
                  reason: localPendingClear.reason,
                  clearedAt: localPendingClear.clearedAt,
                  ...(localPendingClear.gestureAt !== undefined
                    ? { gestureAt: localPendingClear.gestureAt }
                    : {}),
                  baseRevision: lastRevisionByKey.get(revKey) ?? baseRevisionFromSnapshot ?? 0,
                }
              : snapshotPendingClear
                ? {
                    reason: snapshotPendingClear.reason,
                    clearedAt: snapshotPendingClear.clearedAt,
                    ...(snapshotPendingClear.gestureAt !== undefined
                      ? { gestureAt: snapshotPendingClear.gestureAt }
                      : {}),
                    baseRevision:
                      snapshotPendingClear.baseRevision ?? lastRevisionByKey.get(revKey) ?? baseRevisionFromSnapshot ?? 0,
                  }
                : undefined;
          const remoteClear = consumedHostClearByRevKey.get(revKey);
          const snapshotSupersededByRemoteClear = Boolean(
            matchingSnapshot &&
            remoteClear &&
            matchingSnapshot.revision <= remoteClear.revision &&
            matchingSnapshot.snapshotAt <= remoteClear.clearedAt,
          );
          if (baseRevisionFromSnapshot !== undefined && !snapshotSupersededByRemoteClear) {
            lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, baseRevisionFromSnapshot));
          }
          if (handoffClear && (!remoteClear || (handoffClear.gestureAt ?? handoffClear.clearedAt) > remoteClear.clearedAt)) {
            const existingClear = pendingRemoteClearsByKey.get(key);
            if (!existingClear || handoffClear.clearedAt > existingClear.clearedAt) {
              pendingRemoteClearsByKey.set(key, {
                ownerId: ownerAtStart,
                localKey,
                deviceId: target.deviceId,
                sessionKey: target.sessionKey,
                reason: handoffClear.reason,
                ...(handoffClear.baseRevision !== undefined ? { baseRevision: handoffClear.baseRevision } : {}),
                clearedAt: handoffClear.clearedAt,
                ...(handoffClear.gestureAt !== undefined ? { gestureAt: handoffClear.gestureAt } : {}),
              });
              pendingRemoteRemovedByKey.delete(key);
            }
            if (handoffClear.clearedAt + 1 > edit.updatedAt) {
              if (edit.gestureAt === undefined) edit.gestureAt = realEditAt;
              edit.updatedAt = handoffClear.clearedAt + 1;
            }
          }
          const activePendingClear = pendingRemoteClearsByKey.get(key);
          const removalsSupersededByClear = Boolean(
            localPendingClear ||
            (activePendingClear &&
              (!snapshotPendingClear || activePendingClear.clearedAt > snapshotPendingClear.clearedAt)),
          );
          if (
            matchingSnapshot?.pendingRemovedAttachmentIds?.length &&
            !snapshotSupersededByRemoteClear &&
            !removalsSupersededByClear
          ) {
            const existingRemoved = pendingRemoteRemovedByKey.get(key);
            if (existingRemoved && existingRemoved.deviceId === target.deviceId && existingRemoved.ownerId === ownerAtStart) {
              for (const attachmentId of matchingSnapshot.pendingRemovedAttachmentIds) {
                if (!existingRemoved.ids.has(attachmentId)) {
                  existingRemoved.ids.set(attachmentId, { awaitingLateAdd: false });
                }
              }
            } else {
              pendingRemoteRemovedByKey.set(key, {
                ownerId: ownerAtStart,
                localKey,
                deviceId: target.deviceId,
                sessionKey: target.sessionKey,
                ids: new Map(
                  matchingSnapshot.pendingRemovedAttachmentIds.map((id) => [id, { awaitingLateAdd: false }]),
                ),
                persistedAt: matchingSnapshot.updatedAt,
              });
            }
          }
        }
      }
      restoredHostFallbacks.delete(key);
      clearUntouchedHostProjection(key);
      if (
        !dirtyRemoteTextByKey.has(key) &&
        !pendingRemoteClearsByKey.has(key) &&
        !inFlightTextByKey.has(key) &&
        syncedText?.plain === plain &&
        syncedText.richKey === richKey
      ) {
        if (window.electronAPI?.hostClientMode && remoteSessionDeviceFor(localKey, key) === target.deviceId) {
          captureLocalComposerDraftStaging(key, textDoc, edit.updatedAt)?.();
          captureRecoveryRetirement(key, true)?.();
          const failedImport = failedLocalImports.get(key);
          if (failedImport) retireFailedLocalImport(key, localKey, failedImport);
          retireMatchingInFlightLocalImports(key, localKey);
        }
        return;
      }
      const existingDirty = dirtyRemoteTextByKey.get(key);
      if (
        edit.baseRevision === undefined &&
        existingDirty?.baseRevision !== undefined &&
        (!syncedText || inFlightTextByKey.has(key)) &&
        existingDirty.baseRevision < (lastRevisionByKey.get(revKey) ?? 0)
      ) {
        edit.baseRevision = existingDirty.baseRevision;
      }
      if (inFlightTextByKey.has(key) || pendingRemoteClearsByKey.has(key)) {
        edit.baseRevision ??= lastRevisionByKey.get(revKey) ?? 0;
      }
      dirtyRemoteTextByKey.set(key, {
        ...edit,
        ownerId: ownerAtStart,
        localKey,
        deviceId: target.deviceId,
        sessionKey: target.sessionKey,
      });
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey, textDoc, edit.updatedAt);
      if (plain.trim().length === 0) retireRemoteLegacyDraft(key, localKey, target.deviceId);
    } else {
      if (unchangedRetained && retained?.richKey === richKey) return;
      if (inFlightTextByKey.has(key) || isLocalClearPending(revKey)) {
        queuedLocalTextByKey.set(key, {
          textDoc,
          updatedAt: edit.updatedAt,
          gestureAt: edit.gestureAt,
          baseRevision: edit.baseRevision ?? lastRevisionByKey.get(revKey) ?? 0,
          allowDuringIme,
          clearEpoch: clearEpochByKey.get(key) ?? 0,
          ...(localOwner ? { localOwner } : {}),
        });
        const recovery = pendingLocalClearRecoveriesByKey.get(revKey);
        if (recovery?.awaitingRefresh) {
          recovery.awaitingRefresh = false;
          startLocalClearRecovery();
        }
        return;
      }
      if (
        syncedText?.plain === plain &&
        syncedText.richKey === richKey
      ) {
        const confirmStaging = captureLocalComposerDraftStaging(key, textDoc);
        const confirmRecovery = captureRecoveryRetirement(key, true);
        const capturedInFlight = captureInFlightLocalImports(key);
        const confirmLocal = confirmStaging || confirmRecovery || capturedInFlight.length > 0
          ? () => {
              confirmStaging?.();
              confirmRecovery?.();
              retireCapturedAndCoveredInFlightImports(key, localKey, capturedInFlight, edit);
            }
          : undefined;
        if (awaitingDraftOwnership(localKey)) {
          if (confirmLocal) deferredLocalStagingConfirms.set(key, confirmLocal);
        } else if (isLocalProjection(localKey, key) && !restoredHostFallbacks.has(key)) {
          confirmLocal?.();
          deferredLocalStagingConfirms.delete(key);
        }
        confirmedEdits.set(key, localEdits.get(key) ?? 0);
        return;
      }
    }

    await writeDraftText(localKey, target, edit, ownerAtStart, generation, localOwner);
  }

  async function writeDraftText(
    localKey: string,
    target: DraftSyncTarget,
    edit: DraftTextWrite,
    ownerAtStart: string,
    generation: number,
    localOwner?: DataOwnerGeneration,
  ): Promise<void> {
    const key = scopedKey(localKey);
    if (inFlightTextByKey.has(key) || (target.kind === 'remote' && isRemoteDeviceUnsupported(target.deviceId))) return;
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const { plain, richKey, textDoc, updatedAt, gestureAt } = edit;
    const hostUpdatedAt = gestureAt ?? updatedAt;
    const finishLocalText = target.kind === 'local' ? beginInFlightLocalText(key, edit) : undefined;
    if (!finishLocalText) inFlightTextByKey.set(key, edit);
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    let skipIfUnchanged = true;
    try {
      if (target.kind === 'remote' && pendingRemoteClearsByKey.has(key)) {
        const cleared = await flushPendingClearForKey(key, ownerAtStart, generation);
        const queued = dirtyRemoteTextByKey.get(key);
        if (
          !cleared ||
          !isOwnerGenerationCurrent(ownerAtStart, generation) ||
          !isClearEpochCurrent(key, clearEpochAtStart) ||
          !matchesDirtyRemoteVersion(queued, edit)
        ) {
          return;
        }
        edit.baseRevision = queued?.baseRevision;
      }
      let baseRevision = edit.baseRevision ?? lastRevisionByKey.get(revKey);
      const editAtDispatch = localEdits.get(key) ?? 0;
      const remoteWriteAt = target.kind === 'remote'
        ? Math.max(updatedAt, displayedRecoveryByKey.get(key)?.updatedAt ?? 0)
        : undefined;
      const confirmStaging = captureLocalComposerDraftStaging(key, textDoc, remoteWriteAt);
      const confirmRecovery = captureRecoveryRetirement(
        key,
        target.kind === 'local' || Boolean(window.electronAPI?.hostClientMode),
      );
      const failedImport = failedLocalImports.get(key);
      const capturedInFlight = captureInFlightLocalImports(key);
      let res = await invokeMutate(target, {
        op: 'setText',
        sessionKey: target.sessionKey,
        text: plain,
        richDoc: textDoc ? (textDoc as Record<string, unknown>) : null,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: hostUpdatedAt,
      }, localOwner);
      if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target) || inFlightTextByKey.get(key) !== edit) return;
      if (
        isClearEpochCurrent(key, clearEpochAtStart) &&
        edit.baseRevision !== undefined &&
        baseRevision !== undefined &&
        res &&
        isRejectedTextClear(res, target.kind === 'local' ? localKey : undefined) &&
        hostUpdatedAt > res.clearedAt &&
        res.revision > baseRevision &&
        plain.trim().length > 0 &&
        (target.kind === 'remote'
          ? matchesDirtyRemoteVersion(dirtyRemoteTextByKey.get(key), edit) && !isRemoteDeviceUnsupported(target.deviceId)
          : !queuedLocalTextByKey.has(key) && (localEdits.get(key) ?? 0) === editAtDispatch &&
            isDraftSnapshotCurrent(revKey, res.revision))
      ) {
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
        baseRevision = res.revision;
        res = await invokeMutate(target, {
          op: 'setText',
          sessionKey: target.sessionKey,
          text: plain,
          richDoc: textDoc ? (textDoc as Record<string, unknown>) : null,
          baseRevision,
          updatedAt: hostUpdatedAt,
        }, localOwner);
        if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target) || inFlightTextByKey.get(key) !== edit) return;
      }
      if (!isClearEpochCurrent(key, clearEpochAtStart)) {
        if (target.kind === 'local' && res) {
          retireQueuedTextCoveredByRejection(localKey, key, res);
          const queued = queuedLocalTextByKey.get(key);
          const confirmedDeletion = Boolean(
            res.applied &&
            !res.draft &&
            plain.trim().length === 0,
          );
          const matchesQueuedDeletion = Boolean(
            confirmedDeletion &&
            queued?.unverifiedClearRevision !== undefined &&
            queued.clearEpoch === (clearEpochByKey.get(key) ?? 0) &&
            (queued.unverifiedClearRevision === res.revision ||
              (res.clearedAt !== undefined &&
                queued.unverifiedClearClearedAt === res.clearedAt &&
                res.revision <= queued.unverifiedClearRevision)),
          );
          if (matchesQueuedDeletion && queued) {
            const baselineRevision = Math.max(res.revision, queued.unverifiedClearRevision ?? 0);
            delete queued.unverifiedClearRevision;
            delete queued.unverifiedClearClearedAt;
            advanceQueuedLocalBaseline(key, baselineRevision);
            lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, baselineRevision));
            if (res.clearedAt !== undefined) {
              recordConsumedHostClear(revKey, baselineRevision, res.clearedAt);
              upgradeQueuedLocalClearBaseline(localKey, key, queued.textDoc, {
                revision: baselineRevision,
                clearedAt: res.clearedAt,
              });
            }
            if (failedImport) retireFailedLocalImport(key, localKey, failedImport);
            retireCapturedAndCoveredInFlightImports(key, localKey, capturedInFlight, edit);
            confirmedEdits.set(key, editAtDispatch);
          } else if (
            confirmedDeletion &&
            syncedTextByHostKey.get(revKey)?.revision === res.revision &&
            syncedTextByHostKey.get(revKey)?.retained
          ) {
            rememberSyncedText(revKey, res.revision, plain, richKey);
            if (failedImport) retireFailedLocalImport(key, localKey, failedImport);
            retireCapturedAndCoveredInFlightImports(key, localKey, capturedInFlight, edit);
            confirmedEdits.set(key, editAtDispatch);
          } else if (
            isLocalClearPending(revKey) &&
            (res.applied || isExactSetTextNoOpConfirmation(res, target.sessionKey, edit, baseRevision))
          ) {
            lastRevisionByKey.set(
              revKey,
              Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision, res.draft?.revision ?? 0),
            );
          }
        }
        return;
      }
      if (!res) return;
      if (target.kind === 'remote') {
        if (res.draft && res.draft.sessionKey !== target.sessionKey) return;
        inFlightTextByKey.delete(key);
        applyRemoteTextResponse(localKey, target, edit, res, confirmRecovery);
        const confirmedRemoteText = Boolean(res.draft && recordMatchesText(res.draft, edit));
        if (res.applied || confirmedRemoteText) {
          if (res.applied) confirmStaging?.();
          if (remoteSessionDeviceFor(localKey, key) === target.deviceId) {
            confirmRecovery?.();
            if (failedImport) retireFailedLocalImport(key, localKey, failedImport);
            retireCapturedAndCoveredInFlightImports(key, localKey, capturedInFlight, edit);
          }
          if (res.applied) retireRemoteLegacyDraft(key, localKey, target.deviceId);
        }
        return;
      }
      lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
      if (res.applied || isExactSetTextNoOpConfirmation(res, target.sessionKey, edit, baseRevision)) {
        advanceQueuedLocalBaseline(key, res.revision);
      } else if (isRejectedTextClear(res, localKey) && isDraftSnapshotCurrent(revKey, res.revision)) {
        const queued = queuedLocalTextByKey.get(key);
        if (queued && effectiveDraftTime(queued) > res.clearedAt) {
          advanceQueuedLocalBaseline(key, res.revision);
          skipIfUnchanged = false;
        }
      }
      if (res.applied && res.draft) observeLiveHostDraft(revKey, res.revision);
      const confirmedEmpty = !res.draft && plain.trim().length === 0;
      const confirmedText = Boolean(res.draft && recordMatchesText(res.draft, edit));
      if (confirmedEmpty || confirmedText) {
        const pendingOwnership = awaitingDraftOwnership(localKey);
        const localProjection = isLocalProjection(localKey, key);
        const confirmLocal = confirmStaging || confirmRecovery
          ? () => {
              confirmStaging?.();
              confirmRecovery?.();
            }
          : undefined;
        if (pendingOwnership || !localProjection) {
          if (pendingOwnership && localProjection && confirmLocal) {
            deferredLocalStagingConfirms.set(key, confirmLocal);
          }
        } else {
          confirmLocal?.();
          deferredLocalStagingConfirms.delete(key);
        }
        if (failedImport) retireFailedLocalImport(key, localKey, failedImport);
        retireCapturedAndCoveredInFlightImports(key, localKey, capturedInFlight, edit);
        confirmedEdits.set(key, editAtDispatch);
      }
      if (res.applied || confirmedEmpty) {
        if (res.applied) {
          confirmedLocalWriteByRevKey.set(revKey, {
            revision: res.revision,
            plain,
            richKey,
            effectiveAt: hostUpdatedAt,
          });
        }
        rememberSyncedText(revKey, res.revision, plain, richKey);
      } else if (res.draft) {
        applyRecord(res.draft, 'setText');
      }
    } catch (err) {
      if (target.kind === 'local' && missingHostDraftHandler(err) &&
          isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target) && isClearEpochCurrent(key, clearEpochAtStart)) {
        const marked = updateMissingHostDraft(key, textDoc);
        const markedAt = marked?.updatedAt;
        const markedGestureAt =
          marked?.gestureAt ??
          (markedAt !== undefined && markedAt > updatedAt ? (edit.gestureAt ?? updatedAt) : edit.gestureAt);
        const markedReplay: PersistedComposerDraft | undefined =
          markedAt !== undefined && textDoc
            ? {
                sessionId: localKey,
                text: textDoc,
                updatedAt: markedAt,
                ...(markedGestureAt !== undefined ? { gestureAt: markedGestureAt } : {}),
                ...(marked?.localClearBaseline ? { localClearBaseline: marked.localClearBaseline } : {}),
              }
            : undefined;
        if (markedReplay) {
          initialReplayByKey.set(key, markedReplay);
        }
        if (window.electronAPI?.hostClientMode &&
            localKey !== NEW_MAKER_DRAFT_KEY && !parseRemoteNewMakerDraftKey(localKey) &&
            !pendingLegacySessions.has(localKey) &&
            !adapter.resolveRemoteSessionDeviceId?.(localKey) && !adapter.isKnownLocalSession?.(localKey)) {
          const pending = recordPendingOwnership(
            pendingReplaySessions,
            localKey,
            Math.max(updatedAt, markedAt ?? 0),
            textDoc ?? { type: 'doc', content: [] },
            pendingRemoteSnapshots.get(localKey)?.pendingClear,
            markedGestureAt,
          );
          if (markedReplay) pending.persistedReplay = markedReplay;
        }
      }
      log.debug('pushText failed', { localKey, error: String(err) });
    } finally {
      if (finishLocalText) finishLocalText();
      else if (inFlightTextByKey.get(key) === edit) inFlightTextByKey.delete(key);
      if (isOwnerGenerationCurrent(ownerAtStart, generation)) {
        if (target.kind === 'remote') {
          const nextDirty = dirtyRemoteTextByKey.get(key);
          if (
            nextDirty &&
            (!isClearEpochCurrent(key, clearEpochAtStart) || !matchesDirtyRemoteVersion(nextDirty, edit)) &&
            !isRemoteDeviceUnsupported(target.deviceId)
          ) {
            void pushText(localKey, nextDirty.textDoc, {
              minUpdatedAt: nextDirty.updatedAt,
              gestureAt: nextDirty.gestureAt ?? nextDirty.updatedAt,
              ...(nextDirty.baseRevision !== undefined ? { baseRevision: nextDirty.baseRevision } : {}),
            });
          }
        } else {
          const queued = queuedLocalTextByKey.get(key);
          if (plain.trim().length === 0 && queued?.unverifiedClearRevision !== undefined &&
              !isLocalClearPending(revKey) && isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) {
            recoverLocalClearBatch(
              localKey,
              revKey,
              ownerAtStart,
              generation,
              hostUpdatedAt,
              queued.baseRevision,
              1,
              false,
              0,
              new Set([queued.unverifiedClearRevision]),
            );
          }
          drainQueuedLocalText(localKey, key, ownerAtStart, generation, skipIfUnchanged ? {
            clearEpoch: clearEpochAtStart,
            plain,
            richKey,
          } : undefined);
        }
      }
    }
  }

  async function syncAttachmentDiff(
    localKey: string,
    attachments: readonly AttachedFile[],
  ): Promise<void> {
    const target = resolveTarget(localKey);
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!target || !ownerAtStart) return;
    if (target.kind === 'remote' && hasPendingRemoteOwnership(localKey)) resumeLegacyDrafts();
    const generation = ownerGeneration;
    const localOwner = target.kind === 'local' ? captureLocalDraftOwner(ownerAtStart) : undefined;
    const key = scopedKey(localKey);
    const prevMap = syncedAttachmentIdsByKey.get(key) ?? new Map<string, SyncedAttachment>();
    const currentIds = new Set(attachments.map((file) => file.id));

    const recordPendingRemoteRemoval = (attachmentId: string) => {
      if (target.kind !== 'remote') return;
      let entry = pendingRemoteRemovedByKey.get(key);
      if (!entry) {
        entry = {
          ownerId: ownerAtStart,
          localKey,
          deviceId: target.deviceId,
          sessionKey: target.sessionKey,
          ids: new Map(),
        };
        pendingRemoteRemovedByKey.set(key, entry);
      }
      const removal = entry.ids.get(attachmentId);
      if (removal?.addedBack === 'shown') removal.addedBack = undefined;
      if (!removal) entry.ids.set(attachmentId, { awaitingLateAdd: false });
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey);
    };

    const clearCancelled = (attachmentId: string) => {
      const cancelledSet = cancelledAddIdsByKey.get(key);
      if (cancelledSet) {
        cancelledSet.delete(attachmentId);
        if (cancelledSet.size === 0) cancelledAddIdsByKey.delete(key);
      }
    };

    const clearCancelledAndPendingRemoval = (attachmentId: string) => {
      clearCancelled(attachmentId);
      if (target.kind === 'remote') {
        const entry = pendingRemoteRemovedByKey.get(key);
        if (entry) {
          entry.ids.delete(attachmentId);
          if (entry.ids.size === 0) pendingRemoteRemovedByKey.delete(key);
          persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey);
        }
      }
    };

    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const sendRemoveAttachment = (
      attachmentId: string,
      baseRevisionOverride?: number,
      uploads: ReadonlyArray<Promise<void> | null> = [],
    ): Promise<void> => {
      const baseRevision = baseRevisionOverride ?? lastRevisionByKey.get(revKey);
      const clearEpochAtRequest = clearEpochByKey.get(key) ?? 0;
      const pendingAtRequest = pendingRemoteRemovedByKey.get(key)?.ids.get(attachmentId);
      if (pendingAtRequest) pendingAtRequest.inFlight = true;
      const removal = invokeMutate(target, {
        op: 'removeAttachment',
        sessionKey: target.sessionKey,
        attachmentId,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      }, localOwner);
      return Promise.all([removal, ...uploads])
        .then(([res]) => {
          if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) return;
          if (!isClearEpochCurrent(key, clearEpochAtRequest)) return;
          if (!res) return;
          applyAttachmentResponse(localKey, target, res, 'removeAttachment');
          if (target.kind === 'local') {
            const pendingLocal = pendingLocalRemovedByKey.get(key);
            pendingLocal?.delete(attachmentId);
            if (pendingLocal?.size === 0) pendingLocalRemovedByKey.delete(key);
          }
          const pendingEntry = pendingRemoteRemovedByKey.get(key);
          if (pendingEntry?.ids.get(attachmentId) !== pendingAtRequest) return;
          if (pendingAtRequest?.addedBack) return;
          if (pendingEntry && landedAfterRemoval(pendingAtRequest, res.revision)) {
            clearCancelled(attachmentId);
            void retryRemoteRemoval(key, pendingEntry, attachmentId, generation);
            return;
          }
          if (target.kind === 'remote' && !isRemoteRemovalFinal(key, attachmentId, res.applied) && pendingAtRequest) {
            pendingAtRequest.awaitingLateAdd = true;
            clearCancelled(attachmentId);
            return;
          }
          clearCancelledAndPendingRemoval(attachmentId);
        })
        .catch((err) => {
          log.debug('removeAttachment sync failed', {
            localKey,
            id: attachmentId,
            error: String(err),
          });
        })
        .finally(() => {
          if (pendingAtRequest) pendingAtRequest.inFlight = false;
          if (target.kind === 'local') {
            const pendingLocal = pendingLocalRemovedByKey.get(key);
            if (pendingLocal?.has(attachmentId)) pendingLocal.set(attachmentId, false);
          }
        });
    };

    const forgetRemoval = (attachmentId: string) => {
      const removal = pendingRemoteRemovedByKey.get(key)?.ids.get(attachmentId);
      if (!removal) return;
      if (!removal.awaitingLateAdd) rememberHostCopy(key, attachmentId);
      clearCancelledAndPendingRemoval(attachmentId);
    };

    const stopAttachmentUpload = (attachmentId: string) => {
      const settlingKey = `${key}\u0000${attachmentId}\u0000${clearEpochByKey.get(key) ?? 0}`;
      if (settlingAttachmentRemovals.has(settlingKey)) return;
      const uploads = [...inFlightAttachmentAdds].filter(([flightKey]) => flightKey.startsWith(`${settlingKey}\u0000`));
      if (uploads.length === 0) return;
      settlingAttachmentRemovals.add(settlingKey);
      for (const [flightKey] of uploads) removedAttachmentAdds.add(flightKey);
      void sendRemoveAttachment(attachmentId, undefined, uploads.map(([, upload]) => upload)).then(() => {
        if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) return;
        settlingAttachmentRemovals.delete(settlingKey);
        if (pendingRemoteRemovedByKey.get(key)?.ids.get(attachmentId)?.addedBack) forgetRemoval(attachmentId);
        const current = adapter.getDraftSnapshot(localKey).attachments;
        if (current.some((file) => file.id === attachmentId)) void syncAttachmentDiff(localKey, current);
      });
    };

    const localRevision = target.kind === 'local' ? lastRevisionByKey.get(revKey) : undefined;
    let removals = localRemovalsByKey.get(key);
    if (removals && target.kind === 'local') {
      for (const id of currentIds) removals.ids.delete(id);
    }
    const pendingLocal = target.kind === 'local' ? pendingLocalRemovedByKey.get(key) : undefined;
    if (pendingLocal) {
      for (const id of currentIds) pendingLocal.delete(id);
      if (pendingLocal.size === 0) pendingLocalRemovedByKey.delete(key);
    }
    for (const prevId of [...prevMap.keys()]) {
      if (currentIds.has(prevId)) continue;
      prevMap.delete(prevId);
      if (localRevision !== undefined) {
        if (removals?.revision !== localRevision) {
          removals = { revision: localRevision, ids: new Set() };
          localRemovalsByKey.set(key, removals);
        }
        removals.ids.add(prevId);
      }
      if (target.kind === 'local') {
        (pendingLocalRemovedByKey.get(key) ?? pendingLocalRemovedByKey.set(key, new Map()).get(key)!).set(prevId, true);
      }
      recordPendingRemoteRemoval(prevId);
      void sendRemoveAttachment(prevId);
    }
    if (target.kind === 'local') {
      const retryLocal = pendingLocalRemovedByKey.get(key);
      if (retryLocal) {
        for (const [removedId, inFlight] of retryLocal) {
          if (inFlight || currentIds.has(removedId)) continue;
          retryLocal.set(removedId, true);
          void sendRemoveAttachment(removedId);
        }
      }
    }

    for (const [removedId, removal] of pendingRemoteRemovedByKey.get(key)?.ids ?? []) {
      if (removal.addedBack === 'shown' && !currentIds.has(removedId)) removal.addedBack = undefined;
    }

    const dirtyAnnotations = dirtyAnnotationIdsByKey.get(key);
    if (dirtyAnnotations) {
      for (const dirtyId of [...dirtyAnnotations.keys()]) {
        if (!currentIds.has(dirtyId)) dirtyAnnotations.delete(dirtyId);
      }
      if (dirtyAnnotations.size === 0) dirtyAnnotationIdsByKey.delete(key);
    }

    const inFlightForKey = inFlightAddIdsByKey.get(key);
    if (inFlightForKey) {
      for (const pendingId of [...inFlightForKey]) {
        if (currentIds.has(pendingId)) continue;
        let cancelled = cancelledAddIdsByKey.get(key);
        if (!cancelled) {
          cancelled = new Set();
          cancelledAddIdsByKey.set(key, cancelled);
        }
        cancelled.add(pendingId);
        recordPendingRemoteRemoval(pendingId);
        if (target.kind === 'remote') stopAttachmentUpload(pendingId);
      }
    }
    for (const uncertainId of [...(uncertainRemoteAddsByKey.get(key)?.keys() ?? [])]) {
      if (currentIds.has(uncertainId) || pendingRemoteRemovedByKey.get(key)?.ids.has(uncertainId)) continue;
      recordPendingRemoteRemoval(uncertainId);
      void sendRemoveAttachment(uncertainId);
    }

    const migrationsForKey = legacyImageMigrations.get(key);
    if (migrationsForKey) {
      for (const [id, entry] of migrationsForKey) {
        if (currentIds.has(id)) continue;
        entry.cancelled = true;
        migrationsForKey.delete(id);
      }
      if (!migrationsForKey.size) legacyImageMigrations.delete(key);
    }

    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    if (target.kind === 'remote' && attachments.length > 0 && pendingRemoteClearsByKey.has(key)) {
      const cleared = await flushPendingClearForKey(key, ownerAtStart, generation);
      if (
        !cleared ||
        !isOwnerGenerationCurrent(ownerAtStart, generation) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return;
      }
    }

    let hasPendingLegacy = false;
    for (const file of attachments) {
      if (settlingAttachmentRemovals.has(`${key}\u0000${file.id}\u0000${clearEpochAtStart}`)) {
        const removal = pendingRemoteRemovedByKey.get(key)?.ids.get(file.id);
        if (removal) removal.addedBack = 'shown';
        continue;
      }
      if (target.kind === 'local' && file.category === 'image' && isLegacyXdtImageUrl(file.url)) {
        const legacyUrl = file.url;
        let migrations = legacyImageMigrations.get(key);
        const existing = migrations?.get(file.id);
        if (existing && !existing.cancelled && existing.url === legacyUrl && (existing.status === 'failed' || existing.clearEpoch === clearEpochAtStart)) {
          if (existing.status === 'pending') hasPendingLegacy = true;
          continue;
        }
        if (!migrations) {
          migrations = new Map();
          legacyImageMigrations.set(key, migrations);
        }
        const entry: { url: string; clearEpoch: number; status: 'pending' | 'failed'; cancelled?: boolean } = {
          url: legacyUrl, clearEpoch: clearEpochAtStart, status: 'pending',
        };
        migrations.set(file.id, entry);
        const cacheMedia = window.electronAPI?.cacheMediaForSession;
        if (!cacheMedia) {
          entry.status = 'failed';
          log.warn('legacy draft image migration unavailable', { localKey, id: file.id });
          continue;
        }
        hasPendingLegacy = true;
        const isCurrentMigration = () =>
          !entry.cancelled && legacyImageMigrations.get(key)?.get(file.id) === entry &&
          isRequestOwnerCurrent(ownerAtStart, generation, localOwner) && isClearEpochCurrent(key, clearEpochAtStart);
        const dropMigrationEntry = () => {
          if (migrations?.get(file.id) === entry) {
            migrations.delete(file.id);
            if (!migrations.size && legacyImageMigrations.get(key) === migrations) legacyImageMigrations.delete(key);
          }
        };
        void cacheMedia({ url: legacyUrl, sessionId: target.sessionKey })
          .then((meta) => {
            if (!isCurrentMigration()) {
              const retry = !entry.cancelled && legacyImageMigrations.get(key)?.get(file.id) === entry;
              dropMigrationEntry();
              if (retry) void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
              return;
            }
            if (!isValidComposerDraftBlobUrl(meta?.url)) {
              entry.status = 'failed';
              log.warn('legacy draft image migration returned invalid blob url', { localKey, id: file.id });
              void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
              return;
            }
            const latestSynced = syncedAttachmentIdsByKey.get(key) ?? new Map<string, SyncedAttachment>();
            adapter.migrateLocalImageUrl?.(localKey, file.id, {
              fromUrl: legacyUrl, toUrl: meta.url, ext: meta.ext, mimeType: meta.mimeType, size: meta.size, knownIds: latestSynced.keys(),
            });
            dropMigrationEntry();
            void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
          })
          .catch((err) => {
            if (!isCurrentMigration()) {
              const retry = !entry.cancelled && legacyImageMigrations.get(key)?.get(file.id) === entry;
              dropMigrationEntry();
              if (retry) void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
              return;
            }
            entry.status = 'failed';
            log.warn('legacy draft image migration failed', { code: extractIpcError(err)?.code ?? 'UNKNOWN' });
            void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
          });
        continue;
      }
      if (target.kind === 'local' && hasPendingLegacy) continue;
      const upload = getPendingAttachmentUpload(key, file, target, prevMap);
      if (!upload) {
        if (target.kind === 'local' && storedOnlyOnAnotherDevice(file) && !prevMap.has(file.id)) {
          syncedAttachmentIdsByKey.set(key, prevMap.set(file.id, { signature: '' }));
        }
        if (target.kind === 'remote' && isRemoteMaterializationValid(file, target.deviceId)) forgetRemoval(file.id);
        continue;
      }
      const flightKey = `${key}\u0000${file.id}\u0000${clearEpochAtStart}\u0000${upload.signature}`;
      if (inFlightAttachmentAdds.has(flightKey)) continue;
      if (target.kind === 'remote' && upload.input.remoteMaterializedOnTarget && inFlightAddIdsByKey.get(key)?.has(file.id)) {
        continue;
      }
      if (target.kind === 'remote') knownRemoteDeviceByKey.set(key, target.deviceId);
      inFlightAttachmentAdds.set(flightKey, null);
      let activeIds = inFlightAddIdsByKey.get(key);
      if (!activeIds) {
        activeIds = new Set();
        inFlightAddIdsByKey.set(key, activeIds);
      }
      activeIds.add(file.id);
      const sentAt = Date.now();
      const write = file.category === 'image' && !file.annotated
        ? { sentAt, annotations: annotationSignaturePart(file) } : undefined;
      if (write) rememberDirtyAnnotations(key, file.id).sent.add(write);
      const settleWrite = () => {
        if (write) dirtyAnnotationIdsByKey.get(key)?.get(file.id)?.sent.delete(write);
      };
      const replacedRemoval = pendingRemoteRemovedByKey.get(key)?.ids.get(file.id);
      const replacesPendingRemoval = target.kind === 'remote' && Boolean(replacedRemoval);
      const mayReplaceHostCopy = prevMap.has(file.id) || replacedRemoval?.awaitingLateAdd === false;
      const keepStaleHostCopyRemovable = () => {
        if (!replacesPendingRemoval || removedAttachmentAdds.has(flightKey)) return;
        rememberHostCopy(key, file.id);
      };
      clearCancelledAndPendingRemoval(file.id);
      const baseRevision = lastRevisionByKey.get(revKey);
      const peerAtAdd = target.kind === 'remote' ? markRemotePeerRequest(target.deviceId) : undefined;
      const inlinePath = !file.url && !file.remoteTargetDeviceId && file.base64 && upload.input.stagedPath;
      const spill = target.kind === 'local' && file.category === 'image' && (upload.input.mediaUrl || inlinePath)
        ? adapter.beginLocalImageAdd?.(localKey, file.id, upload.input.mediaUrl ?? null, prevMap.keys()) : undefined;
      let resyncAfterSettle = false;
      const flight = invokeMutate(target, {
        op: 'addAttachment',
        sessionKey: target.sessionKey,
        attachment: upload.input,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: sentAt,
      }, localOwner)
        .then((res) => {
          if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) return;
          if (!isClearEpochCurrent(key, clearEpochAtStart)) return;
          settleWrite();
          if (res) applyAttachmentResponse(localKey, target, res, 'addAttachment');
          if (res?.applied) recordAppliedRemoteAdd(key, file.id, res.revision);
          const wasCancelled =
            removedAttachmentAdds.has(flightKey) ||
            Boolean(cancelledAddIdsByKey.get(key)?.has(file.id)) ||
            Boolean(pendingRemoteRemovedByKey.get(key)?.ids.has(file.id));
          if (wasCancelled) {
            forgetDirtyAnnotations(key, file.id);
            if (res?.applied) {
              void sendRemoveAttachment(file.id, res.revision);
            } else if (!res || !uncertainRemoteAddsByKey.get(key)?.has(file.id)) {
              clearCancelledAndPendingRemoval(file.id);
            }
            return;
          }
          if (!res?.applied) {
            keepStaleHostCopyRemovable();
            return;
          }
          if (target.kind === 'local') {
            const current = adapter.getDraftSnapshot(localKey).attachments.find(item => item.id === file.id);
            if (!current || attachmentSignature(current, 'local') !== upload.signature || !isDraftSnapshotCurrent(revKey, res.revision)) return;
            const confirmed = res.draft
              ? res.draft.sessionKey === target.sessionKey && res.draft.revision === res.revision && res.draft.attachments.find(item => item.id === file.id)
              : res.attachment;
            if (spill && confirmed && confirmed.id === file.id) {
              const matches = spill.url
                ? confirmed.mediaUrl === file.url && file.url === spill.url
                : !current.url && !confirmed.mediaUrl && sameStagedImage(file, current) && sameStagedImage(current, toAttachedFile(confirmed));
              if (matches) spill.confirm();
            }
          }
          const confirmedRemote =
            target.kind === 'remote'
              ? (res.attachment ?? res.draft?.attachments.find((item) => item.id === file.id))
              : undefined;
          const annotationsDropped = Boolean(
            upload.input.annotationStrokes?.length && confirmedRemote && !confirmedRemote.annotationStrokes?.length,
          );
          const latestAttachments = adapter.getDraftSnapshot(localKey).attachments;
          const latestFile = latestAttachments.find((item) => item.id === file.id);
          const hostProjected =
            target.kind === 'remote' &&
            Boolean(latestFile && confirmedRemote) &&
            isRemoteDraftBaseImageMaterialized(latestFile!, target.deviceId) &&
            latestFile!.remoteMediaUrl === confirmedRemote!.mediaUrl;
          let confirmedSignature: string;
          if (hostProjected && latestFile) {
            const projectedSource = resolveHostAttachmentSource(latestFile, 'remote');
            const confirmedAnnotations = annotationsDropped ? '' : annotationSignaturePart(file);
            confirmedSignature = `${projectedSource.mediaUrl ?? ''}\u0000${projectedSource.stagedPath ?? ''}\u0000${latestFile.url ?? ''}\u0000${confirmedAnnotations}`;
          } else {
            confirmedSignature = annotationsDropped ? `${signatureBasePart(upload.signature)}\u0000` : upload.signature;
          }
          const map = syncedAttachmentIdsByKey.get(key) ?? new Map<string, SyncedAttachment>();
          if ((map.get(file.id)?.revision ?? 0) <= res.revision) {
            map.set(file.id, { signature: confirmedSignature, revision: res.revision, addedAt: sentAt });
          }
          syncedAttachmentIdsByKey.set(key, map);
          const dirty = dirtyAnnotationIdsByKey.get(key)?.get(file.id);
          if (annotationsDropped && peerAtAdd && (dirty?.dropped?.revision ?? 0) <= res.revision) {
            rememberDirtyAnnotations(key, file.id).dropped = {
              annotations: annotationSignaturePart(file),
              capabilityEpoch: peerAtAdd.capabilityEpoch,
              recordedAt: Date.now(),
              revision: res.revision,
            };
          }
          if (
            target.kind === 'remote' &&
            res.attachment &&
            (!isRemoteDraftBaseImageMaterialized(file, target.deviceId) ||
              file.remoteMediaUrl !== res.attachment.mediaUrl ||
              file.remoteStagedPath !== res.attachment.stagedPath)
          ) {
            adapter.tagAttachmentMaterialized(localKey, file.id, {
              deviceId: target.deviceId,
              mediaUrl: res.attachment.mediaUrl,
              stagedPath: res.attachment.stagedPath,
              sourceUrl: file.url,
              sourcePath: file.path,
            });
          }
          if (latestFile && attachmentSignature(latestFile, target.kind) !== map.get(file.id)?.signature) {
            resyncAfterSettle = true;
          } else if (!dirty?.sent.size) {
            forgetDirtyAnnotations(key, file.id);
          }
        })
        .catch((err) => {
          if (isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target) && isClearEpochCurrent(key, clearEpochAtStart)) {
            if (target.kind === 'remote') {
              if (mayStillLandOnHost(err)) {
                recordUncertainRemoteAdd(key, file.id, mayReplaceHostCopy);
              } else settleWrite();
              keepStaleHostCopyRemovable();
            } else {
              settleWrite();
              if (cancelledAddIdsByKey.get(key)?.has(file.id)) clearCancelledAndPendingRemoval(file.id);
            }
          }
          log.debug('addAttachment sync failed', { localKey, id: file.id, error: String(err) });
        })
        .finally(() => {
          if (inFlightAttachmentAdds.get(flightKey) !== flight) return;
          inFlightAttachmentAdds.delete(flightKey);
          removedAttachmentAdds.delete(flightKey);
          const idPrefix = `${key}\u0000${file.id}\u0000`;
          let stillActive = false;
          for (const activeFlight of inFlightAttachmentAdds.keys()) {
            if (activeFlight.startsWith(idPrefix)) {
              stillActive = true;
              break;
            }
          }
          if (!stillActive) {
            settleUnattributedCopy(key, file.id);
            const set = inFlightAddIdsByKey.get(key);
            if (set) {
              set.delete(file.id);
              if (set.size === 0) inFlightAddIdsByKey.delete(key);
            }
          }
          if (
            resyncAfterSettle &&
            isRequestOwnerCurrent(ownerAtStart, generation, localOwner) &&
            isClearEpochCurrent(key, clearEpochAtStart)
          ) {
            void syncAttachmentDiff(localKey, adapter.getDraftSnapshot(localKey).attachments);
          }
        });
      inFlightAttachmentAdds.set(flightKey, flight);
    }
  }

  async function syncBrowserCommentsDiff(
    localKey: string,
    browserComments: readonly BrowserCommentDraftItem[],
  ): Promise<void> {
    const target = resolveTarget(localKey);
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!target || target.kind !== 'local' || !ownerAtStart) return;
    const generation = ownerGeneration;
    const localOwner = captureLocalDraftOwner(ownerAtStart);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key);
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;

    const { comments: normalized, complete } = normalizeHostBrowserComments(browserComments);
    const nextSig = JSON.stringify(normalized);
    const prevSig = syncedBrowserCommentsSigByKey.get(key) ?? '[]';
    if (browserComments.length > 0 && normalized.length === 0 && !complete && prevSig === '[]') {
      return;
    }
    const inFlight = inFlightBrowserCommentsByKey.get(key);
    if (!inFlight && !queuedBrowserCommentsByKey.has(key) && nextSig === prevSig) {
      dirtyBrowserCommentsKeys.delete(key);
      return;
    }

    dirtyBrowserCommentsKeys.add(key);
    if (inFlight) {
      queuedBrowserCommentsByKey.set(key, {
        comments: [...browserComments],
        clearEpoch: clearEpochAtStart,
        localOwner,
      });
      return;
    }

    inFlightBrowserCommentsByKey.set(key, { sig: nextSig, clearEpoch: clearEpochAtStart });
    const baseRevision = lastRevisionByKey.get(revKey);
    let settledOk = false;
    try {
      const res = await invokeMutate(
        target,
        {
          op: 'setBrowserComments',
          sessionKey: target.sessionKey,
          browserComments: normalized,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
          updatedAt: Date.now(),
        },
        localOwner,
      );
      if (
        !isRequestOwnerCurrent(ownerAtStart, generation, localOwner) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return;
      }
      if (res) {
        settledOk = true;
        applyAttachmentResponse(
          localKey,
          target,
          res,
          'addAttachment',
        );
        const confirmedComments = (res.draft?.browserComments ?? []).map(fromHostBrowserComment);
        const confirmedSig = browserCommentsSignature(confirmedComments);
        if (res.applied || confirmedSig === nextSig) {
          syncedBrowserCommentsSigByKey.set(key, nextSig);
          if (
            res.applied &&
            complete &&
            confirmedSig !== nextSig &&
            !queuedBrowserCommentsByKey.has(key) &&
            browserCommentsSignature(adapter.getDraftSnapshot(localKey).browserComments ?? []) === nextSig
          ) {
            syncedBrowserCommentsSigByKey.set(key, confirmedSig);
            adapter.applySyncedState(localKey, {
              op: 'addAttachment',
              browserComments: confirmedComments,
            });
          }
        }
      }
    } catch (err) {
      log.debug('setBrowserComments sync failed', { localKey, error: String(err) });
    } finally {
      if (inFlightBrowserCommentsByKey.get(key)?.sig === nextSig) {
        inFlightBrowserCommentsByKey.delete(key);
      }
      const queued = queuedBrowserCommentsByKey.get(key);
      if (queued) {
        queuedBrowserCommentsByKey.delete(key);
        if (
          isRequestOwnerCurrent(ownerAtStart, generation, queued.localOwner ?? localOwner) &&
          isClearEpochCurrent(key, queued.clearEpoch)
        ) {
          void syncBrowserCommentsDiff(localKey, queued.comments);
        }
      } else if (
        isRequestOwnerCurrent(ownerAtStart, generation, localOwner) &&
        isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        const latestComments = adapter.getDraftSnapshot(localKey).browserComments ?? [];
        const latestSig = browserCommentsSignature(latestComments);
        if (latestSig === (syncedBrowserCommentsSigByKey.get(key) ?? '[]')) {
          dirtyBrowserCommentsKeys.delete(key);
        } else if (settledOk && latestSig !== nextSig && latestSig !== '') {
          void syncBrowserCommentsDiff(localKey, latestComments);
        }
      }
    }
  }

  async function pushClear(
    localKey: string,
    reason: ComposerDraftClearReason = 'manual',
  ): Promise<void> {
    const target = resolveTarget(localKey);
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!target || !ownerAtStart) return;
    const generation = ownerGeneration;
    const localOwner = target.kind === 'local' ? captureLocalDraftOwner(ownerAtStart) : undefined;
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const baseRevision = lastRevisionByKey.get(revKey);
    const clearedAt = Date.now();
    const pendingLegacy = pendingLegacySessions.get(localKey);
    const deferred = pendingLegacySessions.delete(localKey);
    const pendingReplay = pendingReplaySessions.get(localKey);
    const replayAt = pendingReplay?.updatedAt;
    const priorPendingClear = latestPendingClear(pendingLegacy?.pendingClear, pendingReplay?.pendingClear);
    const recoveryAt = Math.max(pendingLegacy?.updatedAt ?? 0, replayAt ?? 0, priorPendingClear?.clearedAt ?? 0);
    pendingReplaySessions.delete(localKey);
    let pendingSnapshot = pendingRemoteSnapshots.get(localKey);
    if (!pendingSnapshot && (deferred || replayAt !== undefined)) {
      pendingSnapshot = readSkippedRemoteSnapshot(localKey);
      if (target.kind === 'local' && pendingSnapshot) pendingRemoteSnapshots.set(localKey, pendingSnapshot);
    }
    const pendingClearFloor = Math.max(
      pendingSnapshot?.updatedAt ?? 0,
      pendingLegacy?.snapshotFloor ?? 0,
      pendingReplay?.snapshotFloor ?? 0,
    );
    const pendingClearAt = target.kind === 'local' && (pendingSnapshot || priorPendingClear)
      ? nextReplayTimestamp(clearedAt, pendingClearFloor, recoveryAt)
      : undefined;
    const stored = pendingLegacy?.persistedLegacy;
    if (stored && stored.updatedAt > clearedAt) {
      clearMigratedComposerDraft(key, stored.updatedAt, stored.text, true);
    }
    const displayed = displayedRecoveryByKey.get(key);
    const initial = initialReplayByKey.get(key);
    const recovery = displayed ?? initial ?? restoredHostFallbacks.get(key);
    const capturedReplays: PersistedComposerDraft[] = [];
    const addCapturedReplay = (candidate: PersistedComposerDraft | undefined) => {
      if (candidate && !capturedReplays.includes(candidate)) {
        capturedReplays.push(candidate);
      }
    };
    addCapturedReplay(recovery);
    addCapturedReplay(initial);
    addCapturedReplay(pendingReplay?.persistedReplay);
    addCapturedReplay(pendingLegacy?.persistedReplay);
    addCapturedReplay(pendingSnapshot?.persistedReplay);
    const failedImport = failedLocalImports.get(key);
    retireMatchingInFlightLocalImports(key, localKey);
    for (const candidate of capturedReplays) {
      if (candidate.updatedAt <= clearedAt) continue;
      captureLocalComposerDraftStaging(key, candidate.text, candidate.updatedAt, true)?.();
      if (failedImport && failedImport === candidate) {
        retireFailedLocalImport(key, localKey, failedImport);
      }
    }
    const deferredClear = target.kind === 'remote'
      ? deferredRemoteEventsByKey.get(key)?.get(target.deviceId)?.latestClear
      : undefined;
    if (target.kind === 'remote') pendingRemoteSnapshots.delete(localKey);
    if (target.kind === 'remote' || (!pendingRemoteSnapshots.has(localKey) && !priorPendingClear)) {
      deferredRemoteEventsByKey.delete(key);
    }
    deferredLocalStagingConfirms.delete(key);
    restoredHostFallbacks.delete(key);
    initialReplayByKey.delete(key);
    displayedRecoveryByKey.delete(key);
    if (pendingSnapshot) delete pendingSnapshot.persistedReplay;
    if (target.kind === 'local' || deferred) retireHostPersistence(key, localKey, clearedAt);
    else updateMissingHostDraft(key, undefined, clearedAt);
    if (target.kind === 'local' && pendingClearAt !== undefined) {
      const pendingClear: PersistedLocalComposerDraftPendingClear = {
        reason,
        clearedAt: pendingClearAt,
        ...(pendingClearAt !== clearedAt ? { gestureAt: clearedAt } : {}),
      };
      const supersededSnapshot: PersistedSupersededRemoteSnapshot | undefined = pendingSnapshot
        ? pendingSnapshot.capturedVersion
        : (pendingLegacy?.supersededSnapshot ?? pendingReplay?.supersededSnapshot);
      const emptyDoc: JSONContent = { type: 'doc', content: [] };
      let clearReplayBlockedByNewer = false;
      const clearReplayGuard = {
        ...(pendingClearAt > clearedAt ? { wallNow: clearedAt, expected: capturedReplays } : {}),
        onBlocked: () => {
          clearReplayBlockedByNewer = true;
        },
      };
      const clearReplayWritten = writePersistedLocalComposerDraftReplay(adapter.getOwnerPrefix(), key, {
        v: 1,
        text: emptyDoc,
        updatedAt: pendingClearAt,
        ...(pendingClearAt !== clearedAt ? { gestureAt: clearedAt } : {}),
        ...(supersededSnapshot ? { supersededSnapshot } : {}),
        missingHostHandler: true,
        pendingClear,
      }, clearReplayGuard);
      if (clearReplayBlockedByNewer) {
        if (pendingSnapshot) {
          delete pendingSnapshot.text;
          delete pendingSnapshot.textUpdatedAt;
          delete pendingSnapshot.textGestureAt;
          delete pendingSnapshot.pendingRemovedAttachmentIds;
        }
      } else {
        let pendingClearReplay: PendingOwnershipDraft | undefined;
        if (pendingSnapshot) {
          pendingSnapshot.updatedAt = pendingClearAt;
          pendingSnapshot.pendingClear = pendingClear;
          if (supersededSnapshot) pendingSnapshot.supersededSnapshot = supersededSnapshot;
          delete pendingSnapshot.text;
          delete pendingSnapshot.textUpdatedAt;
          delete pendingSnapshot.textGestureAt;
          delete pendingSnapshot.pendingRemovedAttachmentIds;
        } else {
          pendingClearReplay = recordPendingOwnership(pendingReplaySessions, localKey, pendingClearAt, undefined, pendingClear);
          if (supersededSnapshot) pendingClearReplay.supersededSnapshot = supersededSnapshot;
        }
        if (clearReplayWritten) {
          const persistedReplay: PersistedComposerDraft = {
            sessionId: localKey,
            text: emptyDoc,
            updatedAt: pendingClearAt,
            ...(pendingClearAt !== clearedAt ? { gestureAt: clearedAt } : {}),
            ...(supersededSnapshot ? { supersededSnapshot } : {}),
            pendingClear,
          };
          if (pendingSnapshot) pendingSnapshot.persistedReplay = persistedReplay;
          else if (pendingClearReplay) pendingClearReplay.persistedReplay = persistedReplay;
        } else if (pendingSnapshot) {
          const { deviceId, sessionKey, revision } = pendingSnapshot;
          const fallbackTextBaseRevision = pendingSnapshotTextBaseRevision(pendingSnapshot);
          const clearBaseRevision =
            fallbackTextBaseRevision > 0
              ? fallbackTextBaseRevision
              : (pendingSnapshot.snapshotPendingClear?.baseRevision ?? 0);
          const replacement: PersistedRemoteComposerDraftSnapshot = {
            v: 1,
            deviceId,
            sessionKey,
            revision,
            ...(fallbackTextBaseRevision !== revision ? { textBaseRevision: fallbackTextBaseRevision } : {}),
            updatedAt: pendingClearAt,
            text: null,
            pendingClear: {
              ...pendingClear,
              baseRevision: clearBaseRevision,
            },
          };
          if (writePersistedRemoteComposerDraft(key, replacement, true, { replaceSnapshot: pendingSnapshot.capturedVersion })) {
            pendingSnapshot.capturedVersion = captureRemoteSnapshotVersion(replacement);
            pendingSnapshot.snapshotAt = Math.max(pendingSnapshot.snapshotAt, pendingClearAt);
          }
        }
      }
    }
    const priorSyncedText = target.kind === 'remote' ? syncedTextByHostKey.get(revKey) : undefined;
    const priorSyncedAttachments = target.kind === 'remote' ? syncedAttachmentIdsByKey.get(key) : undefined;
    const priorPendingRemoved = target.kind === 'remote' ? pendingRemoteRemovedByKey.get(key) : undefined;
    const inFlightText = target.kind === 'remote' ? inFlightTextByKey.get(key) : undefined;
    const hasRemainingSyncedAttachments = Boolean(
      priorSyncedAttachments &&
      [...priorSyncedAttachments.keys()].some(id => !priorPendingRemoved?.ids.has(id)),
    );
    const hadSyncedRemoteDraft =
      target.kind === 'remote' &&
      Boolean(
        (priorSyncedText &&
          priorSyncedText.plain.trim().length > 0 &&
          !(inFlightText && inFlightText.plain.trim().length === 0)) ||
        hasRemainingSyncedAttachments,
      );
    bumpClearEpoch(key);
    recordRecoveryClear(key);
    syncedTextByHostKey.delete(revKey);
    if (target.kind === 'local') confirmedLocalWriteByRevKey.delete(revKey);
    observedLocalSpills.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    syncedBrowserCommentsSigByKey.delete(key);
    inFlightBrowserCommentsByKey.delete(key);
    queuedBrowserCommentsByKey.delete(key);
    dirtyBrowserCommentsKeys.delete(key);
    dirtyRemoteTextByKey.delete(key);
    queuedLocalTextByKey.delete(key);
    imeDeferredTextKeys.delete(key);
    imeCommittedTextByKey.delete(key);
    imeLocalBaselineByKey.delete(key);
    imeConfirmedTextKeys.delete(key);
    pendingRemoteRemovedByKey.delete(key);
    pendingLocalRemovedByKey.delete(key);
    uncertainRemoteAddsByKey.delete(key);
    inFlightAddIdsByKey.delete(key);
    dirtyAnnotationIdsByKey.delete(key);
    cancelledAddIdsByKey.delete(key);
    clearLegacyConversionsForKey(key);

    if (target.kind === 'remote') {
      clearUntouchedHostProjection(key);
      retireRemoteLegacyDraft(key, localKey, target.deviceId);
      if (isRemoteDeviceRefusedOnCurrentLink(target.deviceId)) {
        pendingRemoteClearsByKey.delete(key);
        removePersistedRemoteComposerDraft(key);
        return;
      }
      if (deferredClear) {
        recordConsumedHostClear(revKey, deferredClear.revision, deferredClear.clearedAt);
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, deferredClear.revision));
      }
      const snapshotRevision =
        pendingSnapshot?.deviceId === target.deviceId
          ? Math.max(
              0,
              pendingSnapshotTextBaseRevision(pendingSnapshot),
              pendingSnapshot.snapshotPendingClear?.baseRevision ?? 0,
            )
          : undefined;
      const clearBaseRevision =
        snapshotRevision !== undefined || deferredClear !== undefined || pendingLegacy || pendingReplay
          ? Math.max(baseRevision ?? 0, snapshotRevision ?? 0, deferredClear?.revision ?? 0)
          : baseRevision;
      if (clearBaseRevision !== undefined && clearBaseRevision > 0) {
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, clearBaseRevision));
      }
      pendingRemoteClearsByKey.set(key, {
        ownerId: ownerAtStart,
        localKey,
        deviceId: target.deviceId,
        sessionKey: target.sessionKey,
        reason,
        ...(clearBaseRevision !== undefined ? { baseRevision: clearBaseRevision } : {}),
        ...(hadSyncedRemoteDraft ? { hadSyncedDraft: true } : {}),
        clearedAt,
      });
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey, null, clearedAt);
      await flushPendingClearForKey(key, ownerAtStart, generation, true);
      return;
    }

    inFlightLocalClearsByKey.set(revKey, (inFlightLocalClearsByKey.get(revKey) ?? 0) + 1);
    const carriedUnconfirmed = pendingLocalClearRecoveriesByKey.delete(revKey);
    let batch = localClearBatchByKey.get(revKey);
    const currentClearRevision = localClearRevisionByKey.get(revKey) ?? 0;
    if (!batch) {
      batch = {
        unconfirmed: false,
        clearRevision: undefined,
        requestedAt: clearedAt,
        clearRevisionAtStart: currentClearRevision,
        latestClearRevisionAtStart: currentClearRevision,
        observedClearRevisions: new Set<number>(),
        rejected: false,
        rejectedCount: 0,
        count: 1,
        carriedUnconfirmed,
        waitedLocalText: false,
      };
      localClearBatchByKey.set(revKey, batch);
    } else {
      batch.count += 1;
      batch.requestedAt = clearedAt;
      batch.latestClearRevisionAtStart = currentClearRevision;
    }
    try {
      while (isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) {
        const pendingLocalText = inFlightLocalTextDoneByKey.get(key);
        if (!pendingLocalText) break;
        batch.waitedLocalText = true;
        await pendingLocalText.done;
      }
      if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) {
        batch.unconfirmed = true;
        return;
      }
      const clearBaseRevision = lastRevisionByKey.get(revKey) ?? (batch.waitedLocalText ? 0 : undefined);
      const res = await invokeMutate(target, {
        op: 'clear',
        sessionKey: target.sessionKey,
        reason,
        ...(clearBaseRevision !== undefined ? { baseRevision: clearBaseRevision } : {}),
        updatedAt: clearedAt,
      }, localOwner);
      if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner, target)) {
        batch.unconfirmed = true;
        return;
      }
      if (res) {
        if (res.draft) {
          batch.rejected = true;
          batch.rejectedCount += 1;
          stashLocalClearRecord(revKey, res.draft, 'hydrate');
        } else {
          batch.observedClearRevisions.add(res.revision);
          batch.clearRevision = batch.clearRevision === undefined
            ? res.revision
            : Math.max(batch.clearRevision, res.revision);
        }
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
        if (!res.draft && res.clearedAt !== undefined) recordConsumedHostClear(revKey, res.revision, res.clearedAt);
        if (res.applied || (!res.draft && res.clearedAt !== undefined && reason === 'manual')) {
          const queued = queuedLocalTextByKey.get(key);
          if (queued && queued.unverifiedClearRevision === res.revision) {
            delete queued.unverifiedClearRevision;
            delete queued.unverifiedClearClearedAt;
          }
          if (
            !res.draft &&
            res.clearedAt !== undefined &&
            queued &&
            queued.unverifiedClearRevision === undefined &&
            !hasExpectedPendingLocalClear(batch) &&
            res.revision >= (localClearRevisionByKey.get(revKey) ?? 0) &&
            res.revision >= (consumedHostClearByRevKey.get(revKey)?.revision ?? 0)
          ) {
            upgradeQueuedLocalClearBaseline(localKey, key, queued.textDoc, {
              revision: res.revision,
              clearedAt: res.clearedAt,
            });
          }
          advanceQueuedLocalBaseline(key, res.revision);
          localClearRevisionByKey.set(
            revKey,
            Math.max(localClearRevisionByKey.get(revKey) ?? 0, res.revision),
          );
        }
      } else {
        batch.unconfirmed = true;
      }
    } catch (err) {
      batch.unconfirmed = true;
      log.debug('pushClear failed', { localKey, error: String(err) });
    } finally {
      if (isOwnerGenerationCurrent(ownerAtStart, generation)) {
        const nextCount = (inFlightLocalClearsByKey.get(revKey) ?? 0) - 1;
        if (nextCount > 0) {
          inFlightLocalClearsByKey.set(revKey, nextCount);
        } else {
          inFlightLocalClearsByKey.delete(revKey);
          finishLocalClearBatch(localKey, revKey, ownerAtStart, generation);
          drainQueuedLocalText(localKey, key, ownerAtStart, generation);
        }
      }
    }
  }

  function finishLocalClearBatch(localKey: string, revKey: string, ownerAtStart: string, generation: number): void {
    const batch = localClearBatchByKey.get(revKey);
    if (batch) localClearBatchByKey.delete(revKey);
    if (batch && !batch.unconfirmed && (batch.clearRevision !== undefined || batch.rejected)) {
      pendingLocalClearRecoveriesByKey.delete(revKey);
      replayLocalClearUpdates(revKey, batch.clearRevision ?? -1);
      return;
    }
    recoverLocalClearBatch(
      localKey,
      revKey,
      ownerAtStart,
      generation,
      batch?.requestedAt ?? -1,
      batch?.clearRevisionAtStart ?? 0,
      batch?.count ?? 1,
      batch?.carriedUnconfirmed ?? false,
      batch?.rejectedCount ?? 0,
      batch?.observedClearRevisions ?? new Set<number>(),
      batch?.latestClearRevisionAtStart ?? batch?.clearRevisionAtStart ?? 0,
    );
  }

  function replayLocalClearUpdates(revKey: string, floor: number | undefined): void {
    const updates = pendingLocalClearUpdatesByKey.get(revKey);
    pendingLocalClearUpdatesByKey.delete(revKey);
    if (!updates || floor === undefined) return;
    const candidates = [...updates.records.values()]
      .sort((left, right) => left.record.revision - right.record.revision);
    for (const candidate of candidates) {
      if (candidate.record.revision > floor) {
        applyRecord(candidate.record, candidate.op);
      }
    }
    if (updates.attachmentRevision !== undefined && updates.attachmentRevision > floor) {
      lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, updates.attachmentRevision));
    }
  }

  function recoverLocalClearBatch(
    localKey: string,
    revKey: string,
    ownerAtStart: string,
    generation: number,
    requestedAt: number,
    clearRevisionAtStart: number,
    count: number,
    carriedUnconfirmed: boolean,
    rejectedCount: number,
    observedClearRevisions: Set<number>,
    latestClearRevisionAtStart = clearRevisionAtStart,
  ): void {
    pendingLocalClearRecoveriesByKey.set(revKey, {
      localKey,
      ownerAtStart,
      generation,
      requestedAt,
      clearRevisionAtStart,
      latestClearRevisionAtStart,
      observedClearRevisions,
      rejectedCount,
      count,
      carriedUnconfirmed,
    });
    startLocalClearRecovery();
  }

  function startLocalClearRecovery(): void {
    if (localClearRecoveryRunToken) return;
    const runToken = {};
    localClearRecoveryRunToken = runToken;
    void runLocalClearRecoveries(runToken);
  }

  function settleLocalClearRecovery(
    revKey: string,
    entry: LocalClearRecovery,
    outcome: 'ok' | 'failed',
  ): void {
    if (!isOwnerGenerationCurrent(entry.ownerAtStart, entry.generation)) return;
    if ((inFlightLocalClearsByKey.get(revKey) ?? 0) > 0) return;
    const floor = localClearRevisionByKey.get(revKey) ?? -1;
    const key = scopedKey(entry.localKey);
    const queued = queuedLocalTextByKey.get(key);
    const canReplay = outcome === 'ok'
      || (entry.count === 1 && !entry.carriedUnconfirmed && floor > entry.clearRevisionAtStart);
    if (queued && (!canReplay || queued.unverifiedClearRevision !== undefined)) {
      hydratedOwners.delete(adapter.getOwnerPrefix());
      entry.awaitingRefresh = true;
      return;
    }
    pendingLocalClearRecoveriesByKey.delete(revKey);
    replayLocalClearUpdates(revKey, canReplay ? floor : undefined);
    if (canReplay && floor > entry.clearRevisionAtStart) advanceQueuedLocalBaseline(key, floor);
    drainQueuedLocalText(entry.localKey, key, entry.ownerAtStart, entry.generation);
  }

  async function runLocalClearRecoveries(runToken: object): Promise<void> {
    try {
      for (;;) {
        if (localClearRecoveryRunToken !== runToken) return;
        const entries = [...pendingLocalClearRecoveriesByKey].filter(([, entry]) => !entry.awaitingRefresh);
        if (entries.length === 0) return;
        const first = entries[0][1];
        const outcome = await refreshLocalProjection(
          first.ownerAtStart,
          adapter.getOwnerPrefix(),
          first.generation,
        );
        if (localClearRecoveryRunToken !== runToken) return;
        if (outcome === 'stale') {
          if (pendingLocalClearRecoveriesByKey.size === 0) return;
          continue;
        }
        for (const [revKey, entry] of entries) {
          if (pendingLocalClearRecoveriesByKey.get(revKey) !== entry) continue;
          if (!isOwnerGenerationCurrent(entry.ownerAtStart, entry.generation)) {
            pendingLocalClearRecoveriesByKey.delete(revKey);
            continue;
          }
          settleLocalClearRecovery(revKey, entry, outcome);
        }
      }
    } finally {
      if (localClearRecoveryRunToken === runToken) localClearRecoveryRunToken = null;
    }
  }

  function isComposingDraft(localKey: string): boolean {
    for (const entry of activeImeCompositions.values()) {
      if (entry.generation === ownerGeneration && (entry.localKey === null || entry.localKey === localKey)) return true;
    }
    return false;
  }

  function setImeComposing(
    active: boolean,
    localKey?: string | null,
    endReason: 'confirmed' | 'cancelled' = 'confirmed',
    confirmedText?: JSONContent | null,
    token: object = defaultImeToken,
  ): void {
    if (active) {
      if (imeSettleTimer !== null) releaseImeHold({ leaveToPendingTimer: true });
      activeImeCompositions.set(token, { localKey: localKey ?? null, generation: ownerGeneration });
      if (localKey && adapter.getActiveOwnerId()) {
        const key = scopedKey(localKey);
        adapter.flushEditor(localKey);
        const text = adapter.getDraftSnapshot(localKey).text;
        imeCommittedTextByKey.set(key, text);
        imeLocalBaselineByKey.set(key, text);
        imeConfirmedTextKeys.delete(key);
        imeDeferredTextKeys.set(key, localKey);
      }
      return;
    }
    const composition = activeImeCompositions.get(token);
    if (!composition || composition.generation !== ownerGeneration) return;
    if (endReason === 'confirmed' && localKey && (composition.localKey === null || composition.localKey === localKey)) {
      const key = scopedKey(localKey);
      if (imeLocalBaselineByKey.has(key)) {
        imeConfirmedTextKeys.set(key, { localKey, generation: ownerGeneration, text: confirmedText });
      }
    }
    activeImeCompositions.delete(token);
    if (activeImeCompositions.size === 0 && deferredIncomingEvents.length > 0) {
      const pending = deferredIncomingEvents;
      deferredIncomingEvents = [];
      for (const item of pending) {
        handleIncomingEvent(item.event, item.remoteDeviceId, item.ownerStamp);
      }
    }
    if (endReason === 'cancelled') releaseImeHold({ leaveToPendingTimer: true });
    else startImeSettle();
  }

  function hasUnacknowledgedText(localKey: string, textDoc: JSONContent | null): boolean {
    if (!adapter.getActiveOwnerId()) return false;
    const target = resolveTarget(localKey, false);
    if (!target) return false;
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const syncedText = syncedTextByHostKey.get(revKey);
    const plain = composerDocumentToPlainText(textDoc);
    const richKey = JSON.stringify(textDoc ?? null);
    if (target.kind === 'remote') {
      if (isRemoteDeviceUnsupported(target.deviceId)) return false;
      if (dirtyRemoteTextByKey.has(key)) return true;
      if ((syncedText?.plain ?? '') === plain && (syncedText?.richKey ?? 'null') === richKey) return false;
      return (localEdits.get(key) ?? 0) > (confirmedEdits.get(key) ?? 0);
    }
    if (restoredHostFallbacks.has(key)) return false;
    const retained = syncedText?.retained;
    if (retained && retained.edit === (localEdits.get(key) ?? 0) && retained.richKey === richKey) {
      return false;
    }
    if ((syncedText?.plain ?? '') === plain && (syncedText?.richKey ?? 'null') === richKey) {
      return false;
    }
    return (localEdits.get(key) ?? 0) > (confirmedEdits.get(key) ?? 0);
  }

  function isTextSynced(key: string, revKey: string, textDoc: JSONContent | null): boolean {
    const syncedText = syncedTextByHostKey.get(revKey);
    return (
      !inFlightTextByKey.has(key) &&
      !queuedLocalTextByKey.has(key) &&
      !dirtyRemoteTextByKey.has(key) &&
      !pendingRemoteClearsByKey.has(key) &&
      (syncedText?.plain ?? '') === composerDocumentToPlainText(textDoc) &&
      (syncedText?.richKey ?? 'null') === JSON.stringify(textDoc ?? null)
    );
  }

  function cancelImeSettle(): void {
    if (imeSettleTimer === null) return;
    clearTimeout(imeSettleTimer);
    imeSettleTimer = null;
  }

  function startImeSettle(): void {
    cancelImeSettle();
    const generation = ownerGeneration;
    imeSettleTimer = setTimeout(() => {
      imeSettleTimer = null;
      if (generation === ownerGeneration) releaseImeHold({ leaveToPendingTimer: true });
    }, IME_COMMIT_SETTLE_MS);
  }

  function flushImeDeferredText(): void {
    releaseImeHold({ leaveToPendingTimer: false });
  }

  function stageConfirmedImeText({ captured = false }: { captured?: boolean } = {}): void {
    for (const [key, confirmed] of imeConfirmedTextKeys) {
      if (confirmed.generation !== ownerGeneration || resolveTarget(confirmed.localKey, false)?.kind !== 'local') continue;
      if (!imeLocalBaselineByKey.has(key)) continue;
      const before = imeLocalBaselineByKey.get(key);
      const useCaptured = captured && confirmed.text !== undefined;
      if (!useCaptured) adapter.flushEditor(confirmed.localKey);
      const text = useCaptured ? confirmed.text : adapter.getDraftSnapshot(confirmed.localKey).text;
      if (JSON.stringify(text ?? null) === JSON.stringify(before ?? null)) continue;
      restoredHostFallbacks.delete(key);
      localEdits.set(key, (localEdits.get(key) ?? 0) + 1);
      stageLocalReplay(confirmed.localKey, key, text ?? null);
    }
    imeConfirmedTextKeys.clear();
  }

  function releaseImeHold({ leaveToPendingTimer }: { leaveToPendingTimer: boolean }): void {
    cancelImeSettle();
    stageConfirmedImeText();
    const composingKeys = new Set<string>();
    for (const entry of activeImeCompositions.values()) {
      if (entry.localKey !== null && entry.generation === ownerGeneration) composingKeys.add(scopedKey(entry.localKey));
    }
    imeCommittedTextByKey.clear();
    for (const key of [...imeLocalBaselineByKey.keys()]) if (!composingKeys.has(key)) imeLocalBaselineByKey.delete(key);
    const pending = [...imeDeferredTextKeys.entries()];
    imeDeferredTextKeys.clear();
    for (const [key, localKey] of pending) {
      if (leaveToPendingTimer && isComposingDraft(localKey)) {
        imeDeferredTextKeys.set(key, localKey);
        continue;
      }
      adapter.flushEditor(localKey);
      const snapshot = adapter.getDraftSnapshot(localKey);
      if (leaveToPendingTimer && snapshot.hasPendingLocalTextTimer) continue;
      const target = resolveTarget(localKey);
      if (!target || isTextSynced(key, hostRevisionKey(key, targetRemoteDeviceId(target)), snapshot.text)) continue;
      void pushText(localKey, snapshot.text, { allowDuringIme: true });
    }
  }

  function onRemoteNewSessionDraftCleared(listener: () => void): () => void {
    remoteNewSessionClearedListeners.add(listener);
    return () => {
      remoteNewSessionClearedListeners.delete(listener);
    };
  }

  function watchRemoteDraft(deviceId: string, sessionKey: string): () => void {
    if (!isDraftSyncPeer(deviceId)) return () => {};
    const draft = { deviceId, sessionKey };
    watchedRemoteDrafts.add(draft);
    void syncRemoteDraft(deviceId, sessionKey);
    return () => { watchedRemoteDrafts.delete(draft); };
  }

  function collectRemoteDeviceTargets(
    deviceId: string,
    ownerId: string,
    refreshDrafts = false,
  ): Map<string, { localKey: string; sessionKey: string }> {
    const targets = new Map<string, { localKey: string; sessionKey: string }>();
    for (const [key, entry] of pendingRemoteClearsByKey.entries()) {
      if (entry.ownerId === ownerId && entry.deviceId === deviceId) {
        targets.set(key, { localKey: entry.localKey, sessionKey: entry.sessionKey });
      }
    }
    for (const [key, entry] of pendingRemoteRemovedByKey.entries()) {
      if (entry.ownerId === ownerId && entry.deviceId === deviceId &&
          (refreshDrafts || [...entry.ids.values()].some((removal) => !removal.awaitingLateAdd))) {
        targets.set(key, { localKey: entry.localKey, sessionKey: entry.sessionKey });
      }
    }
    for (const [key, entry] of dirtyRemoteTextByKey.entries()) {
      if (entry.ownerId === ownerId && entry.deviceId === deviceId) {
        targets.set(key, { localKey: entry.localKey, sessionKey: entry.sessionKey });
      }
    }
    if (!refreshDrafts) return targets;
    for (const draft of watchedRemoteDrafts) {
      if (draft.deviceId !== deviceId) continue;
      const localKey = fromHostDraftSessionKey(draft.sessionKey, deviceId);
      targets.set(scopedKey(localKey), { localKey, sessionKey: draft.sessionKey });
    }

    const ownerPrefix = adapter.getOwnerPrefix();
    for (const [key, knownDeviceId] of knownRemoteDeviceByKey) {
      if (knownDeviceId !== deviceId || !key.startsWith(ownerPrefix) || targets.has(key)) continue;
      const localKey = key.slice(ownerPrefix.length);
      const target = resolveTarget(localKey);
      if (target?.kind !== 'remote' || target.deviceId !== deviceId) continue;
      if (hasPendingRemoteAttachments(localKey, target)) {
        targets.set(key, { localKey, sessionKey: target.sessionKey });
      }
    }

    return targets;
  }

  async function flushRemoteDeviceTargets(
    deviceId: string,
    ownerId: string,
    generation: number,
    refreshDrafts: boolean,
  ): Promise<void> {
    const peer = remotePeers.get(deviceId);
    if (peer && refreshDrafts) peer.refreshOwed = isRemoteDeviceUnsupported(deviceId);
    const hasPendingDeviceTarget =
      [...pendingRemoteSnapshots].some(
        ([sessionId, pending]) =>
          pending.deviceId === deviceId || adapter.resolveRemoteSessionDeviceId?.(sessionId) === deviceId,
      ) ||
      [...pendingReplaySessions.keys(), ...pendingLegacySessions.keys()].some(
        (sessionId) => adapter.resolveRemoteSessionDeviceId?.(sessionId) === deviceId,
      );
    if (hasPendingDeviceTarget) resumeLegacyDrafts();
    for (const [key, info] of collectRemoteDeviceTargets(deviceId, ownerId, refreshDrafts)) {
      if (!isOwnerGenerationCurrent(ownerId, generation) || isRemoteDeviceUnsupported(deviceId)) {
        return;
      }
      const clearEpochAtReconnect = clearEpochByKey.get(key) ?? 0;
      const flushed = await flushRemotePendingForKey(
        key,
        info.localKey,
        deviceId,
        info.sessionKey,
        ownerId,
        generation,
      );
      if (!flushed) continue;
      if (refreshDrafts) {
        const inFlightAdds = [...inFlightAttachmentAdds]
          .filter(([flightKey]) => flightKey.startsWith(`${key}\u0000`))
          .map(([, flight]) => flight);
        if (inFlightAdds.length > 0) await Promise.all(inFlightAdds);
      }
      if (!isOwnerGenerationCurrent(ownerId, generation) || !isClearEpochCurrent(key, clearEpochAtReconnect)) continue;
      await syncRemoteDraft(deviceId, info.sessionKey, refreshDrafts);
    }
  }

  function flushRemoteDevicePending(deviceId: string, request: RemoteDraftFlushRequest = 'pending'): Promise<void> {
    const active = remoteDeviceFlushes.get(deviceId);
    if (active) {
      if (request === 'refresh' || active.nextRequest === null) active.nextRequest = request;
      return active.done;
    }
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!ownerAtStart) return Promise.resolve();
    const generation = ownerGeneration;
    const flight: RemoteDraftDeviceFlush = { nextRequest: request, done: Promise.resolve() };
    remoteDeviceFlushes.set(deviceId, flight);
    flight.done = (async () => {
      try {
        await Promise.resolve();
        while (flight.nextRequest && isOwnerGenerationCurrent(ownerAtStart, generation)) {
          const next = flight.nextRequest;
          flight.nextRequest = null;
          try {
            await flushRemoteDeviceTargets(deviceId, ownerAtStart, generation, next === 'refresh');
          } catch (err) {
            log.debug('remote draft reconnect flush failed', { deviceId, error: String(err) });
          }
        }
      } finally {
        if (remoteDeviceFlushes.get(deviceId) === flight) remoteDeviceFlushes.delete(deviceId);
      }
    })();
    return flight.done;
  }

  function shouldRetryRemoteDevicePendingOnRoutinePresence(
    deviceId: string,
    ownerId: string,
    peer: RemoteDraftPeerState,
    now: number,
  ): boolean {
    const wait = (peer.routineRetryAt ?? 0) - now;
    if (wait > 0 && wait <= REMOTE_DRAFT_ROUTINE_RETRY_MS) return false;
    if (isRemoteDeviceUnsupported(deviceId)) return false;
    return peer.refreshOwed === true || collectRemoteDeviceTargets(deviceId, ownerId).size > 0;
  }

  function observeRemoteDevicePresence(presence: RemoteDraftDevicePresence): void {
    const { deviceId } = presence;
    const ownerId = adapter.getActiveOwnerId();
    if (!deviceId || !ownerId) return;
    const previous = remotePeers.get(deviceId);
    const observedVersion = normalizePeerAppVersion(presence.appVersion);
    const versionChanged = Boolean(
      observedVersion && previous?.appVersion && observedVersion !== previous.appVersion,
    );
    const versionLearned = Boolean(observedVersion && previous && !previous.appVersion);
    const verdictReleased = versionLearned && isRemoteDeviceUnsupported(deviceId);
    const wentOffline = !presence.online && previous?.online === true;
    const cameOnline = presence.online && previous?.online !== true;
    const peer: RemoteDraftPeerState = {
      ...previous,
      online: presence.online,
      appVersion: observedVersion ?? previous?.appVersion,
      epoch: !previous || versionChanged || wentOffline ? ++nextRemotePeerEpoch : previous.epoch,
      capabilityEpoch: !previous || versionChanged || versionLearned ? ++nextRemotePeerEpoch
        : wentOffline ? capabilityEpochAfterRelink(previous) : previous.capabilityEpoch,
      acceptedCalls: previous?.acceptedCalls ?? 0,
    };
    rememberRemotePeer(deviceId, peer);
    if (!presence.online) return;
    if (cameOnline || versionChanged || verdictReleased) {
      void flushRemoteDevicePending(deviceId, 'refresh');
      return;
    }
    const now = Date.now();
    if (!shouldRetryRemoteDevicePendingOnRoutinePresence(deviceId, ownerId, peer, now)) return;
    peer.routineRetryAt = now + REMOTE_DRAFT_ROUTINE_RETRY_MS;
    void flushRemoteDevicePending(deviceId, peer.refreshOwed ? 'refresh' : 'pending');
  }

  function forgetRemoteDevicePresence(): void {
    for (const peer of remotePeers.values()) peer.online = undefined;
  }

  function markRemoteDeviceReconnected(deviceId: string): Promise<void> {
    if (!deviceId || !adapter.getActiveOwnerId()) return Promise.resolve();
    const previous = remotePeers.get(deviceId);
    rememberRemotePeer(deviceId, {
      ...previous,
      epoch: ++nextRemotePeerEpoch,
      capabilityEpoch: capabilityEpochAfterRelink(previous),
      acceptedCalls: previous?.acceptedCalls ?? 0,
    });
    return flushRemoteDevicePending(deviceId, 'refresh');
  }

  function resetOwnerState(): void {
    ownerGeneration += 1;
    listRequest++;
    localEdits.clear();
    confirmedEdits.clear();
    stopLocalProjectionSubscriptions?.();
    stopLocalProjectionSubscriptions = undefined;
    localProjectionConnection = undefined;
    lastRevisionByKey.clear();
    syncedTextByHostKey.clear();
    confirmedLocalWriteByRevKey.clear();
    observedLocalSpills.clear();
    pendingRemoteClearsByKey.clear();
    dirtyRemoteTextByKey.clear();
    pendingRemoteRemovedByKey.clear();
    pendingLocalRemovedByKey.clear();
    uncertainRemoteAddsByKey.clear();
    knownRemoteDeviceByKey.clear();
    legacyRemoteDeviceByKey.clear();
    watchedRemoteDrafts.clear();
    clearEpochByKey.clear();
    recoveryClearStateByKey.clear();
    inFlightLocalClearsByKey.clear();
    pendingLocalClearUpdatesByKey.clear();
    localClearBatchByKey.clear();
    pendingLocalClearRecoveriesByKey.clear();
    localClearRecoveryRunToken = null;
    localClearRevisionByKey.clear();
    localRemovalsByKey.clear();
    consumedHostClearByRevKey.clear();
    liveHostDraftFloorByRevKey.clear();
    inFlightTextByKey.clear();
    for (const pending of inFlightLocalTextDoneByKey.values()) pending.finish();
    inFlightLocalTextDoneByKey.clear();
    queuedLocalTextByKey.clear();
    syncedBrowserCommentsSigByKey.clear();
    inFlightBrowserCommentsByKey.clear();
    queuedBrowserCommentsByKey.clear();
    dirtyBrowserCommentsKeys.clear();
    inFlightAddIdsByKey.clear();
    dirtyAnnotationIdsByKey.clear();
    cancelledAddIdsByKey.clear();
    inFlightAttachmentAdds.clear();
    removedAttachmentAdds.clear();
    settlingAttachmentRemovals.clear();
    for (const migrations of legacyImageMigrations.values()) for (const entry of migrations.values()) entry.cancelled = true;
    legacyImageMigrations.clear();
    unsupportedRemoteDevices.clear();
    remotePeers.clear();
    remoteDeviceFlushes.clear();
    restoredHostFallbacks.clear();
    initialReplayByKey.clear();
    displayedRecoveryByKey.clear();
    failedLocalImports.clear();
    inFlightLocalImports.clear();
    pendingLegacySessions.clear();
    pendingReplaySessions.clear();
    pendingRemoteSnapshots.clear();
    deferredRemoteEventsByKey.clear();
    deferredLocalStagingConfirms.clear();
    hydratedOwners.clear();
    deferredIncomingEvents = [];
    imeDeferredTextKeys.clear();
    imeCommittedTextByKey.clear();
    imeLocalBaselineByKey.clear();
    imeConfirmedTextKeys.clear();
    activeImeCompositions.clear();
    cancelImeSettle();
  }

  function resetForTest(): void {
    resetOwnerState();
    syncedAttachmentIdsByKey.clear();
    remoteNewSessionClearedListeners.clear();
    localPushUnsub?.();
    localPushUnsub = null;
    remotePushUnsub?.();
    remotePushUnsub = null;
  }

  function getPendingSessionIds(): string[] {
    const prefix = adapter.getOwnerPrefix();
    const ids = new Set<string>();
    const add = (key: string) => { if (key.startsWith(prefix)) ids.add(key.slice(prefix.length)); };
    for (const map of [
      inFlightTextByKey, queuedLocalTextByKey, imeDeferredTextKeys, dirtyRemoteTextByKey,
      pendingRemoteClearsByKey, pendingRemoteRemovedByKey, pendingLocalRemovedByKey,
      inFlightAddIdsByKey, inFlightBrowserCommentsByKey, queuedBrowserCommentsByKey,
    ]) for (const key of map.keys()) add(key);
    for (const key of dirtyBrowserCommentsKeys) add(key);
    for (const map of [inFlightLocalClearsByKey, pendingLocalClearRecoveriesByKey]) {
      for (const revKey of map.keys()) add(revKey.slice(0, revKey.indexOf('\u0000')));
    }
    return [...ids];
  }

  function hasPendingLocalRemovals(localKey: string): boolean {
    const pending = pendingLocalRemovedByKey.get(scopedKey(localKey));
    return Boolean(pending && [...pending.values()].some((inFlight) => !inFlight));
  }

  return {
    hydrateOwner,
    resumeLegacyDrafts,
    stageLocalTextEdit,
    stageConfirmedImeText,
    hasUnacknowledgedText,
    syncRemoteDraft,
    watchRemoteDraft,
    pushText,
    syncAttachmentDiff,
    syncBrowserCommentsDiff,
    pushClear,
    handleIncomingEvent,
    setImeComposing,
    flushImeDeferredText,
    isDraftSaved,
    getPendingSessionIds,
    hasPendingLocalRemovals,
    onRemoteNewSessionDraftCleared,
    observeRemoteDevicePresence,
    forgetRemoteDevicePresence,
    markRemoteDeviceReconnected,
    resetOwnerState,
    resetForTest,
  };
}
