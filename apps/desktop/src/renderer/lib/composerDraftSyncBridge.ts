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
  clearMigratedPersistedComposerDrafts,
  captureLocalComposerDraftStaging,
  isPersistableComposerDraftSessionId,
  isRemoteComposerDraftPersisted,
  readPersistedComposerDrafts,
  readPersistedRemoteComposerDrafts,
  removePersistedRemoteComposerDraft,
  writePersistedLocalComposerDraftReplay,
  writePersistedRemoteComposerDraft,
  type PersistedComposerDraft,
  type PersistedRemoteComposerDraftEntry,
  type PersistedRemoteComposerDraftSnapshot,
} from '@/lib/composerDraftPersistence';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
  tiptapDocHasContent,
} from '@/lib/composerListDocument';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { AttachedFile, FileCategory } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';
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
  latestRecord?: ComposerDraftRecord;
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
}

type DraftTextWrite = Pick<DirtyRemoteTextEntry, 'textDoc' | 'plain' | 'richKey' | 'updatedAt'>;
type DraftTextIdentity = Pick<DraftTextWrite, 'plain' | 'richKey'>;

function matchesDraftText(left: DraftTextIdentity | undefined, right: DraftTextIdentity): boolean {
  return left?.plain === right.plain && left.richKey === right.richKey;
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
    plain: string;
    richKey: string;
    retained?: { richKey: string; edit: number };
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
  const legacyRemoteDeviceByKey = new Map<string, string>();
  const watchedRemoteDrafts = new Set<{ deviceId: string; sessionKey: string }>();
  const clearEpochByKey = new Map<string, number>();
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
    clearRevisionAtStart: number;
    rejected: boolean;
    count: number;
    carriedUnconfirmed: boolean;
  }>();
  const pendingLocalClearRecoveriesByKey = new Map<string, {
    ownerAtStart: string;
    generation: number;
    clearRevisionAtStart: number;
    count: number;
    carriedUnconfirmed: boolean;
  }>();
  let localClearRecoveryRunToken: object | null = null;
  const localClearRevisionByKey = new Map<string, number>();
  const inFlightTextByKey = new Map<string, DraftTextWrite>();
  const pendingTextWrites = new Set<Promise<void>>();
  const queuedLocalTextByKey = new Map<string, { textDoc: JSONContent | null; allowDuringIme: boolean; clearEpoch: number; localOwner?: DataOwnerGeneration }>();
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
  const hydratedOwners = new Set<string>();
  const remoteNewSessionClearedListeners = new Set<() => void>();
  let ownerGeneration = 0;
  let nextRemotePeerEpoch = 0;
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

  function isRequestOwnerCurrent(ownerId: string, generation: number, localOwner?: DataOwnerGeneration): boolean {
    return isOwnerGenerationCurrent(ownerId, generation) && (!localOwner || isDataOwnerGenerationCurrent(localOwner));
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
    return consumedHostClearByRevKey.get(revKey)?.clearedAt === clearedAt;
  }

  function hostRevisionKey(key: string, remoteDeviceId?: string): string {
    return remoteDeviceId ? `${key}\u0000remote:${remoteDeviceId}` : `${key}\u0000local`;
  }

  function isDraftSnapshotCurrent(revKey: string, revision: number): boolean {
    return revision >= (lastRevisionByKey.get(revKey) ?? 0);
  }

  function rememberSyncedText(revKey: string, revision: number, plain: string, richKey: string, retained?: { richKey: string; edit: number }): void {
    if (revision >= (syncedTextByHostKey.get(revKey)?.revision ?? 0)) {
      syncedTextByHostKey.set(revKey, { revision, plain, richKey, retained });
    }
  }

  function hasConflictingTextWrite(key: string, text: DraftTextIdentity): boolean {
    const writing = inFlightTextByKey.get(key);
    return Boolean(writing && !matchesDraftText(writing, text));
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

  function retireRemoteLegacyDraft(key: string, localKey: string, deviceId: string): void {
    if (legacyRemoteDeviceByKey.get(key) !== deviceId) return;
    const prefix = adapter.getOwnerPrefix();
    if (key !== `${prefix}${localKey}`) return;
    clearMigratedPersistedComposerDrafts(prefix, [localKey]);
    legacyRemoteDeviceByKey.delete(key);
  }

  function persistRemoteSnapshot(
    key: string,
    localKey: string,
    deviceId: string,
    sessionKey: string,
    overrideText?: JSONContent | null,
    overrideUpdatedAt?: number,
    confirmation?: { revision: number; localUpdatedAt: number },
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
    const migratingLegacyDraft = legacyRemoteDeviceByKey.get(key) === deviceId;
    const written = writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId,
      sessionKey,
      text: hasText ? textDoc : null,
      updatedAt: overrideUpdatedAt ?? dirty?.updatedAt ?? pendingClear?.clearedAt ?? Date.now(),
      revision: lastRevisionByKey.get(hostRevisionKey(key, deviceId)) ?? 0,
      ...(dirty ? { dirtyText: true } : {}),
      ...(pendingClear
        ? {
            pendingClear: {
              reason: pendingClear.reason,
              ...(pendingClear.baseRevision !== undefined
                ? { baseRevision: pendingClear.baseRevision }
                : {}),
              clearedAt: pendingClear.clearedAt,
            },
          }
        : {}),
      ...(removedIds.length > 0 ? { pendingRemovedAttachmentIds: removedIds } : {}),
    }, migratingLegacyDraft, confirmation);
    if ((written || confirmation) && migratingLegacyDraft) retireRemoteLegacyDraft(key, localKey, deviceId);
  }

  function remoteSessionDeviceFor(localKey: string, key: string): string | null {
    const deviceId = adapter.resolveRemoteSessionDeviceId?.(localKey) ?? knownRemoteDeviceByKey.get(key);
    return isDraftSyncPeer(deviceId) ? deviceId : null;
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
    localEdits.set(key, (localEdits.get(key) ?? 0) + 1);
    const confirmed = imeConfirmedTextKeys.get(key);
    if (confirmed) {
      if (confirmed.generation === ownerGeneration) confirmed.text = text;
      return;
    }
    const retained = writePersistedLocalComposerDraftReplay(adapter.getOwnerPrefix(), scopedKey(localKey), {
      v: 1, text: text ?? { type: 'doc', content: [] }, updatedAt: Date.now(),
    });
    if (!retained) log.warn('could not retain unconfirmed local draft');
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
    confirmedLocalUpdatedAt?: number,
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
    if (syncText) {
      const nextDoc = docFromDraftRecord(record);
      const nextRichKey = JSON.stringify(nextDoc ?? null);
      rememberSyncedText(revKey, record.revision, record.text, nextRichKey);
      const confirmedText = { plain: record.text, richKey: nextRichKey };
      const confirmsLocalText = matchesDraftText(localText, confirmedText) &&
        (!remoteDeviceId || !hasConflictingTextWrite(key, confirmedText));
      const staged = !remoteDeviceId && captureLocalComposerDraftStaging(key, localText.text);
      if ((!localText.pending && !staged) || confirmsLocalText) {
        update.text = nextDoc;
        if (!remoteDeviceId) captureLocalComposerDraftStaging(key, nextDoc)?.();
        if (remoteDeviceId && confirmsLocalText) {
          retiredRemoteText = retireConfirmedRemoteText(
            key, confirmedText, localText.hasPendingLocalTextTimer,
          );
        }
      } else {
        update.op = 'addAttachment';
      }
    }

    adapter.applySyncedState(localKey, update);
    if (!remoteDeviceId && !localText.pending && syncText && !captureLocalComposerDraftStaging(key, localText.text)) {
      confirmedEdits.set(key, localEdits.get(key) ?? 0);
    }
    if (
      remoteDeviceId &&
      update.text !== undefined &&
      !dirtyRemoteTextByKey.has(key) &&
      (retiredRemoteText || !attachmentEvent || localText.richKey !== JSON.stringify(update.text))
    ) {
      const localUpdatedAt = confirmedLocalUpdatedAt ?? (retiredRemoteText ? dirtyBefore?.updatedAt : undefined);
      persistRemoteSnapshot(key, localKey, remoteDeviceId, record.sessionKey, update.text, record.updatedAt,
        localUpdatedAt === undefined ? undefined : { revision: record.revision, localUpdatedAt });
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
    preservedBrowserComments?: BrowserCommentDraftItem[],
  ): void {
    const localKey = fromHostDraftSessionKey(sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, remoteDeviceId);
    if (!isDraftSnapshotCurrent(revKey, revision)) return;
    const inFlightLocal = inFlightLocalClearsByKey.get(revKey) ?? 0;
    const localClearedRev = localClearRevisionByKey.get(revKey) ?? 0;
    const pending = pendingRemoteClearsByKey.get(key);
    if (pending && pending.deviceId === remoteDeviceId &&
        revision > Math.max(pending.baseRevision ?? 0, localClearedRev)) {
      lastRevisionByKey.set(revKey, revision);
      localClearRevisionByKey.set(revKey, revision);
      settleRemoteClear(key, pending, revision);
      return;
    }
    if (inFlightLocal > 0 || revision <= localClearedRev) {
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
    if (remoteDeviceId) rememberSyncedText(revKey, revision, '', 'null');
    else syncedTextByHostKey.delete(revKey);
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
    pendingRemoteClearsByKey.delete(key);
    pendingRemoteRemovedByKey.delete(key);
    pendingLocalRemovedByKey.delete(key);
    uncertainRemoteAddsByKey.delete(key);
    inFlightAddIdsByKey.delete(key);
    dirtyAnnotationIdsByKey.delete(key);
    cancelledAddIdsByKey.delete(key);
    clearLegacyConversionsForKey(key);
    if (remoteDeviceId) {
      removePersistedRemoteComposerDraft(key);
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
    const event = parseComposerDraftChangedEvent(rawEvent);
    if (!event) return;
    const preservedComments =
      !remoteDeviceId && event.op === 'clear' && event.draft?.browserComments?.length
        ? event.draft.browserComments.map(fromHostBrowserComment)
        : undefined;
    if (!remoteDeviceId && window.electronAPI?.hostClientMode) {
      const key = scopedKey(fromHostDraftSessionKey(event.sessionKey));
      if ((lastRevisionByKey.get(hostRevisionKey(key)) ?? -1) >= event.revision) return;
      if (
        event.op === 'clear' &&
        !canWithdrawProjection(fromHostDraftSessionKey(event.sessionKey), Boolean(preservedComments?.length))
      ) {
        if (event.clearedAt !== undefined) recordConsumedHostClear(hostRevisionKey(key), event.revision, event.clearedAt);
        retainLocalDraftOverClear(event.sessionKey, event.revision);
        return;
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
      applyClearEvent(
        event.sessionKey,
        event.revision,
        remoteDeviceId,
        event.sourceDeviceId,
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
    }, event.op, remoteDeviceId);
  }

  function retainLocalDraftOverClear(sessionKey: string, revision: number): void {
    const localKey = fromHostDraftSessionKey(sessionKey);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key);
    if (!isDraftSnapshotCurrent(revKey, revision)) return;
    if (lastRevisionByKey.get(revKey) === revision) {
      if (syncedTextByHostKey.get(revKey)?.retained) return;
    } else bumpClearEpoch(key);
    lastRevisionByKey.set(revKey, revision);
    localClearRevisionByKey.set(
      revKey,
      Math.max(localClearRevisionByKey.get(revKey) ?? 0, revision),
    );
    rememberSyncedText(revKey, revision, '', 'null', {
      richKey: JSON.stringify(adapter.getDraftSnapshot(localKey).text ?? null),
      edit: localEdits.get(key) ?? 0,
    });
    queuedLocalTextByKey.delete(key);
    observedLocalSpills.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    syncedBrowserCommentsSigByKey.delete(key);
  }

  function canWithdrawProjection(localKey: string, ignoreBrowserComments = false): boolean {
    if (isComposingDraft(localKey)) return false;
    adapter.flushEditor(localKey);
    const key = scopedKey(localKey);
    const current = adapter.getDraftSnapshot(localKey);
    const synced = syncedTextByHostKey.get(hostRevisionKey(key));
    return Boolean(synced && !current.hasPendingLocalTextTimer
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
    if (target.kind === 'local') return emptyText ? areLocalExtrasSaved(localKey) : canWithdrawProjection(localKey);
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
        if (owner) void refreshLocalProjection(owner, adapter.getOwnerPrefix(), ownerGeneration);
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
    const baseRevision = pending.baseRevision ?? (isFirstSend ? undefined : 0);
    inFlightLocalClearsByKey.set(revKey, (inFlightLocalClearsByKey.get(revKey) ?? 0) + 1);
    try {
      const res = await invokeMutate(
        { kind: 'remote', deviceId: pending.deviceId, sessionKey: pending.sessionKey },
        {
          op: 'clear',
          sessionKey: pending.sessionKey,
          reason: pending.reason,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
          updatedAt: pending.clearedAt,
        },
      );
      if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
      if (!res) {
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
      if (res.applied) {
        localClearRevisionByKey.set(
          revKey,
          Math.max(localClearRevisionByKey.get(revKey) ?? 0, res.revision),
        );
      }
      settleRemoteClear(key, pending, res.revision, res.applied ? null : res.draft);
      return true;
    } catch {
      return isOwnerGenerationCurrent(ownerId, generation) && !pendingRemoteClearsByKey.has(key);
    } finally {
      if (isOwnerGenerationCurrent(ownerId, generation)) {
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
  ): void {
    const { plain, richKey, textDoc, updatedAt } = sent;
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
      persistRemoteSnapshot(key, localKey, deviceId, sessionKey, undefined, undefined, {
        revision: confirmed.revision,
        localUpdatedAt: dirtyBefore?.updatedAt ?? updatedAt,
      });
      return;
    }
    lastRevisionByKey.set(revKey, response.revision);
    if (response.applied && !response.draft && response.clearedAt !== undefined) {
      recordConsumedHostClear(revKey, response.revision, response.clearedAt);
    }
    const confirmedEmpty = !response.draft && plain.trim().length === 0;
    if (!response.applied && !confirmedEmpty &&
        (!response.draft || response.draft.revision < response.revision)) {
      return;
    }

    retireConfirmedRemoteText(key, sent);

    if (!response.applied && response.draft) {
      applyRecord(response.draft, 'setText', deviceId, updatedAt);
      return;
    }

    rememberSyncedText(revKey, response.revision, plain, richKey);
    const remaining = dirtyRemoteTextByKey.get(key);
    persistRemoteSnapshot(
      key,
      localKey,
      deviceId,
      sessionKey,
      remaining ? remaining.textDoc : confirmedEmpty && !response.applied ? null : textDoc,
      remaining?.updatedAt ?? updatedAt,
      { revision: response.revision, localUpdatedAt: updatedAt },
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
    rememberSyncedText(revKey, revision, text.plain, text.richKey);
    if (retireConfirmedRemoteText(key, text)) {
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey, undefined, undefined, {
        revision,
        localUpdatedAt: dirty.updatedAt,
      });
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
    const generation = ownerGeneration;
    const localOwner = captureLocalDraftOwner(ownerId);

    const legacy = new Map(readPersistedComposerDrafts(prefix).map(item => [item.sessionId, item]));
    const persistedRemoteText = new Map<string, PersistedRemoteComposerDraftSnapshot>();
    const scopedPeerSnapshots: PersistedRemoteComposerDraftEntry[] = [];
    for (const { localKey, snapshot } of readPersistedRemoteComposerDrafts(prefix)) {
      if (!isDraftSyncPeer(snapshot.deviceId)) {
        scopedPeerSnapshots.push({ localKey, snapshot });
        continue;
      }
      if (!isOwnerGenerationCurrent(ownerId, generation)) return;
      if (localKey === NEW_MAKER_DRAFT_KEY) continue;
      const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
      const knownDevice = remoteNewDevice ?? adapter.resolveRemoteSessionDeviceId?.(localKey);
      if (snapshot.sessionKey !== (remoteNewDevice ? COMPOSER_DRAFT_NEW_SESSION_KEY : localKey) ||
          (knownDevice && snapshot.deviceId !== knownDevice)) continue;
      const key = `${prefix}${localKey}`;
      const revKey = hostRevisionKey(key, snapshot.deviceId);
      knownRemoteDeviceByKey.set(key, snapshot.deviceId);
      const legacyDraft = legacy.get(localKey);
      const hasCurrentText = snapshot.dirtyText || snapshot.pendingClear ||
        (snapshot.text !== null && (!legacyDraft || snapshot.updatedAt >= legacyDraft.updatedAt));
      if (legacyDraft && hasCurrentText) persistedRemoteText.set(localKey, snapshot);
      if (snapshot.revision > 0) {
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, snapshot.revision));
      }
      if (snapshot.pendingClear) {
        pendingRemoteClearsByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          reason: snapshot.pendingClear.reason,
          ...(snapshot.pendingClear.baseRevision !== undefined
            ? { baseRevision: snapshot.pendingClear.baseRevision }
            : {}),
          clearedAt: snapshot.pendingClear.clearedAt,
        });
      }
      if (snapshot.pendingRemovedAttachmentIds?.length) {
        pendingRemoteRemovedByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          ids: new Map(snapshot.pendingRemovedAttachmentIds.map((id) => [id, { awaitingLateAdd: false }])),
        });
      }
      if (snapshot.dirtyText) {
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
        });
      }
      if (hasCurrentText && snapshot.text && (!snapshot.pendingClear || snapshot.dirtyText)) {
        const existing = adapter.getDraftSnapshot(localKey);
        if (!existing.text) {
          adapter.applySyncedState(localKey, {
            op: 'hydrate',
            text: snapshot.text,
            targetDeviceId: snapshot.deviceId,
          });
        }
      }
    }

    const api = window.electronAPI!.composerDraft!;
    try {
      if (legacy.size > 0) {
        const localLegacy: PersistedComposerDraft[] = [];
        for (const item of legacy.values()) {
          if (!isOwnerGenerationCurrent(ownerId, generation)) return;
          const localKey = item.sessionId;
          const key = `${prefix}${localKey}`;
          const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
          const remoteDeviceId =
            remoteNewDevice ??
            (localKey === NEW_MAKER_DRAFT_KEY ? null : remoteSessionDeviceFor(localKey, key));
          if (remoteDeviceId) {
            const remoteSessionKey = remoteNewDevice ? COMPOSER_DRAFT_NEW_SESSION_KEY : localKey;
            knownRemoteDeviceByKey.set(key, remoteDeviceId);
            legacyRemoteDeviceByKey.set(key, remoteDeviceId);
            const stored = persistedRemoteText.get(localKey);
            if (stored?.deviceId === remoteDeviceId && stored.sessionKey === remoteSessionKey) {
              retireRemoteLegacyDraft(key, localKey, remoteDeviceId);
              continue;
            }
            if (!dirtyRemoteTextByKey.has(key) && !pendingRemoteClearsByKey.has(key)) {
              const plain = composerDocumentToPlainText(item.text);
              dirtyRemoteTextByKey.set(key, {
                ownerId,
                localKey,
                deviceId: remoteDeviceId,
                sessionKey: remoteSessionKey,
                textDoc: item.text,
                plain,
                richKey: JSON.stringify(item.text ?? null),
                updatedAt: item.updatedAt,
              });
              persistRemoteSnapshot(
                key,
                localKey,
                remoteDeviceId,
                remoteSessionKey,
                item.text,
                item.updatedAt,
              );
              const existing = adapter.getDraftSnapshot(localKey);
              if (!existing.text) {
                adapter.applySyncedState(localKey, {
                  op: 'hydrate',
                  text: item.text,
                  targetDeviceId: remoteDeviceId,
                });
              }
            }
          } else {
            localLegacy.push(item);
          }
        }
        if (localLegacy.length > 0) {
          const entries = localLegacy.map((item) => ({
            sessionKey:
              item.sessionId === NEW_MAKER_DRAFT_KEY
                ? COMPOSER_DRAFT_NEW_SESSION_KEY
                : item.sessionId,
            text: composerDocumentToPlainText(item.text),
            richDoc: item.text as Record<string, unknown>,
            updatedAt: item.updatedAt,
          }));
          if (!isOwnerGenerationCurrent(ownerId, generation)) return;
          const result = await invokeLocalDraftMutation(api, { op: 'importLegacy', entries }, localOwner);
          if (result && isOwnerGenerationCurrent(ownerId, generation) &&
            (!localOwner || isDataOwnerGenerationCurrent(localOwner))) {
            clearMigratedPersistedComposerDrafts(
              prefix,
              localLegacy.map((item) => item.sessionId),
            );
          }
        }
      }
    } catch (err) {
      log.warn('legacy composer draft migration failed', err);
    }

    if (scopedPeerSnapshots.length > 0) {
      await adoptScopedPeerSnapshots(api, prefix, scopedPeerSnapshots, ownerId, generation, localOwner);
    }
    await refreshLocalProjection(ownerId, prefix, generation);
  }

  async function adoptScopedPeerSnapshots(
    api: NonNullable<NonNullable<Window['electronAPI']>['composerDraft']>,
    prefix: string,
    snapshots: readonly PersistedRemoteComposerDraftEntry[],
    ownerId: string,
    generation: number,
    localOwner: DataOwnerGeneration | undefined,
  ): Promise<void> {
    if (!isOwnerGenerationCurrent(ownerId, generation)) return;
    const unsent = snapshots.flatMap(({ localKey, snapshot }) =>
      snapshot.text && (!snapshot.pendingClear || snapshot.dirtyText) && isValidComposerDraftSessionKey(localKey)
        ? [{ localKey, text: snapshot.text, updatedAt: snapshot.updatedAt }]
        : []);
    const showUnadopted = () => {
      if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) return;
      for (const { localKey, text } of unsent) {
        if (!adapter.getDraftSnapshot(localKey).text) adapter.applySyncedState(localKey, { op: 'hydrate', text });
      }
    };
    try {
      if (unsent.length > 0) {
        const result = await invokeLocalDraftMutation(api, {
          op: 'importLegacy',
          entries: unsent.map(({ localKey, text, updatedAt }) => ({
            sessionKey: localKey,
            text: composerDocumentToPlainText(text),
            richDoc: text as Record<string, unknown>,
            updatedAt,
          })),
        }, localOwner);
        if (!result) {
          showUnadopted();
          return;
        }
        if (!isRequestOwnerCurrent(ownerId, generation, localOwner)) return;
      }
      for (const { localKey } of snapshots) removePersistedRemoteComposerDraft(`${prefix}${localKey}`);
    } catch (err) {
      log.warn('scoped peer composer draft adoption failed', err);
      showUnadopted();
    }
  }

  async function refreshLocalProjection(ownerId: string, prefix: string, generation: number): Promise<'ok' | 'stale' | 'failed'> {
    if (localProjectionConnection === null || !isOwnerGenerationCurrent(ownerId, generation)) return 'failed';
    const localOwner = captureLocalDraftOwner(ownerId);
    if (usesDesktopDraftOwnerStamp() && !localOwner) return 'failed';
    const request = ++listRequest;
    const revisions = new Map(lastRevisionByKey);
    const isCurrent = () => request === listRequest && isRequestOwnerCurrent(ownerId, generation, localOwner);
    try {
      const api = typeof window === 'undefined' ? undefined : window.electronAPI?.composerDraft;
      if (!api) return 'failed';
      const listed = await api.list();
      if (!isCurrent()) return 'stale';
      const local = (sessionKey: string) => {
        const key = fromHostDraftSessionKey(sessionKey);
        return key === NEW_MAKER_DRAFT_KEY || !remoteSessionDeviceFor(key, prefix + key);
      };
      const listedDraftSessionKeys = new Set(listed.drafts.map((draft) => draft.sessionKey));
      for (const draft of listed.drafts) {
        const revisionKey = hostRevisionKey(prefix + fromHostDraftSessionKey(draft.sessionKey));
        const seen = lastRevisionByKey.get(revisionKey);
        const syncedRevision = syncedTextByHostKey.get(revisionKey)?.revision;
        if (local(draft.sessionKey)
          && (seen === undefined || draft.revision > seen
            || (draft.revision === seen && syncedRevision !== draft.revision))) {
          applyRecord(draft, 'hydrate');
        }
      }
      for (const [sessionKey, clearedAt] of Object.entries(listed.clearedBySessionKey ?? {})) {
        const key = fromHostDraftSessionKey(sessionKey);
        const revisionKey = hostRevisionKey(prefix + key);
        const seen = revisions.get(revisionKey);
        if (isHostClearConsumed(revisionKey, clearedAt)) continue;
        if (listedDraftSessionKeys.has(sessionKey)) continue;
        if (seen !== undefined && seen === lastRevisionByKey.get(revisionKey) && seen <= listed.revision
          && local(sessionKey)) {
          recordConsumedHostClear(revisionKey, listed.revision, clearedAt);
          if (canWithdrawProjection(key)) applyClearEvent(sessionKey, listed.revision);
          else retainLocalDraftOverClear(sessionKey, listed.revision);
        } else if (seen === undefined && local(sessionKey)) {
          recordConsumedHostClear(revisionKey, listed.revision, clearedAt);
          localClearRevisionByKey.set(
            revisionKey,
            Math.max(localClearRevisionByKey.get(revisionKey) ?? 0, listed.revision),
          );
        }
      }
      return 'ok';
    } catch (err) {
      if (isCurrent()) hydratedOwners.delete(prefix);
      log.warn('composer draft host hydration failed', err);
      return isCurrent() ? 'failed' : 'stale';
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
    pendingRemoteRemovedByKey.set(key, { ...removed, ids });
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
      const revKey = hostRevisionKey(key, deviceId);
      if (!isDraftSnapshotCurrent(revKey, parsed.draft?.revision ?? parsed.revision)) return;
      if (parsed.draft) {
        applyRecord(parsed.draft, 'hydrate', deviceId);
      } else {
        const knownClear = parsed.clearedAt !== undefined && lastRevisionByKey.has(revKey);
        const consumedClear = knownClear && isHostClearConsumed(revKey, parsed.clearedAt!);
        if (knownClear) adapter.flushEditor(localKey);
        if (knownClear && !consumedClear && !readLocalDraftText(localKey, key, revKey).pending) {
          const removed = pendingRemoteRemovedByKey.get(key);
          const uncertain = uncertainRemoteAddsByKey.get(key);
          applyClearEvent(sessionKey, parsed.revision, deviceId);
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
    { allowDuringIme = false }: { allowDuringIme?: boolean } = {},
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
    const edit = { textDoc, plain, richKey, updatedAt: Date.now() };

    if (target.kind === 'remote') {
      if (
        !dirtyRemoteTextByKey.has(key) &&
        !pendingRemoteClearsByKey.has(key) &&
        !inFlightTextByKey.has(key) &&
        syncedText?.plain === plain &&
        syncedText.richKey === richKey
      ) {
        return;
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
      if (inFlightTextByKey.has(key)) {
        queuedLocalTextByKey.set(key, { textDoc, allowDuringIme, clearEpoch: clearEpochByKey.get(key) ?? 0, ...(localOwner ? { localOwner } : {}) });
        return;
      }
      if (
        syncedText?.plain === plain &&
        syncedText.richKey === richKey
      ) {
        captureLocalComposerDraftStaging(key, textDoc)?.();
        confirmedEdits.set(key, localEdits.get(key) ?? 0);
        return;
      }
    }

    const write = writeDraftText(localKey, target, edit, ownerAtStart, generation, localOwner);
    pendingTextWrites.add(write);
    try {
      await write;
    } finally {
      pendingTextWrites.delete(write);
    }
  }

  async function settleTextWrites(): Promise<void> {
    while (pendingTextWrites.size > 0) await Promise.allSettled([...pendingTextWrites]);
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
    const { plain, richKey, textDoc, updatedAt } = edit;
    inFlightTextByKey.set(key, edit);
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    try {
      if (target.kind === 'remote' && pendingRemoteClearsByKey.has(key)) {
        const cleared = await flushPendingClearForKey(key, ownerAtStart, generation);
        if (
          !cleared ||
          !isOwnerGenerationCurrent(ownerAtStart, generation) ||
          !isClearEpochCurrent(key, clearEpochAtStart) ||
          !dirtyRemoteTextByKey.has(key)
        ) {
          return;
        }
      }
      const baseRevision = lastRevisionByKey.get(revKey);
      const editAtDispatch = localEdits.get(key) ?? 0;
      const confirmStaging = target.kind === 'local' ? captureLocalComposerDraftStaging(key, textDoc) : undefined;
      const res = await invokeMutate(target, {
        op: 'setText',
        sessionKey: target.sessionKey,
        text: plain,
        richDoc: textDoc ? (textDoc as Record<string, unknown>) : null,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt,
      }, localOwner);
      if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner) || inFlightTextByKey.get(key) !== edit) return;
      if (!isClearEpochCurrent(key, clearEpochAtStart)) return;
      if (!res) return;
      if (target.kind === 'remote') {
        if (res.draft && res.draft.sessionKey !== target.sessionKey) return;
        inFlightTextByKey.delete(key);
        applyRemoteTextResponse(localKey, target, edit, res);
        if (res.applied) retireRemoteLegacyDraft(key, localKey, target.deviceId);
        return;
      }
      lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
      if (res.applied && res.draft) observeLiveHostDraft(revKey, res.revision);
      if (res.applied && res.draft?.text === plain && JSON.stringify(docFromDraftRecord(res.draft)) === richKey) {
        confirmStaging?.();
        confirmedEdits.set(key, editAtDispatch);
      }
      if (res.applied || (!res.draft && plain.trim().length === 0)) {
        rememberSyncedText(revKey, res.revision, plain, richKey);
      } else if (res.draft) {
        applyRecord(res.draft, 'setText');
      }
    } catch (err) {
      log.debug('pushText failed', { localKey, error: String(err) });
    } finally {
      if (inFlightTextByKey.get(key) === edit) inFlightTextByKey.delete(key);
      if (isOwnerGenerationCurrent(ownerAtStart, generation)) {
        if (target.kind === 'remote') {
          const nextDirty = dirtyRemoteTextByKey.get(key);
          if (
            nextDirty &&
            (!isClearEpochCurrent(key, clearEpochAtStart) || !matchesDraftText(nextDirty, edit)) &&
            !isRemoteDeviceUnsupported(target.deviceId)
          ) {
            void pushText(localKey, nextDirty.textDoc);
          }
        } else if (queuedLocalTextByKey.has(key)) {
          const nextLocal = queuedLocalTextByKey.get(key)!;
          queuedLocalTextByKey.delete(key);
          const queuedOwnerCurrent = nextLocal.localOwner ? isDataOwnerGenerationCurrent(nextLocal.localOwner) : !usesDesktopDraftOwnerStamp();
          const nextPlain = composerDocumentToPlainText(nextLocal.textDoc);
          const nextRichKey = JSON.stringify(nextLocal.textDoc ?? null);
          if (queuedOwnerCurrent && (nextLocal.clearEpoch !== clearEpochAtStart || nextPlain !== plain || nextRichKey !== richKey)) {
            void pushText(localKey, nextLocal.textDoc, { allowDuringIme: nextLocal.allowDuringIme });
          }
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
          if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner)) return;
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
        if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner)) return;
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
          if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner)) return;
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
          if (isRequestOwnerCurrent(ownerAtStart, generation, localOwner) && isClearEpochCurrent(key, clearEpochAtStart)) {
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
    bumpClearEpoch(key);
    syncedTextByHostKey.delete(revKey);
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
      retireRemoteLegacyDraft(key, localKey, target.deviceId);
      if (isRemoteDeviceRefusedOnCurrentLink(target.deviceId)) {
        pendingRemoteClearsByKey.delete(key);
        removePersistedRemoteComposerDraft(key);
        return;
      }
      pendingRemoteClearsByKey.set(key, {
        ownerId: ownerAtStart,
        localKey,
        deviceId: target.deviceId,
        sessionKey: target.sessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        clearedAt,
      });
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey, null, clearedAt);
      await flushPendingClearForKey(key, ownerAtStart, generation, true);
      return;
    }

    inFlightLocalClearsByKey.set(revKey, (inFlightLocalClearsByKey.get(revKey) ?? 0) + 1);
    const carriedUnconfirmed = pendingLocalClearRecoveriesByKey.delete(revKey);
    let batch = localClearBatchByKey.get(revKey);
    if (!batch) {
      batch = {
        unconfirmed: false,
        clearRevision: undefined,
        clearRevisionAtStart: localClearRevisionByKey.get(revKey) ?? 0,
        rejected: false,
        count: 1,
        carriedUnconfirmed,
      };
      localClearBatchByKey.set(revKey, batch);
    } else {
      batch.count += 1;
    }
    try {
      const res = await invokeMutate(target, {
        op: 'clear',
        sessionKey: target.sessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: clearedAt,
      }, localOwner);
      if (!isRequestOwnerCurrent(ownerAtStart, generation, localOwner)) {
        batch.unconfirmed = true;
        return;
      }
      if (res) {
        if (res.draft) {
          batch.rejected = true;
          stashLocalClearRecord(revKey, res.draft, 'hydrate');
        } else {
          batch.clearRevision = batch.clearRevision === undefined
            ? res.revision
            : Math.max(batch.clearRevision, res.revision);
        }
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
        if (!res.draft && res.clearedAt !== undefined) recordConsumedHostClear(revKey, res.revision, res.clearedAt);
        if (res.applied) {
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
          finishLocalClearBatch(revKey, ownerAtStart, generation);
        }
      }
    }
  }

  function finishLocalClearBatch(revKey: string, ownerAtStart: string, generation: number): void {
    const batch = localClearBatchByKey.get(revKey);
    if (batch) localClearBatchByKey.delete(revKey);
    if (batch && !batch.unconfirmed && (batch.clearRevision !== undefined || batch.rejected)) {
      pendingLocalClearRecoveriesByKey.delete(revKey);
      replayLocalClearUpdates(revKey, batch.clearRevision ?? -1);
      return;
    }
    recoverLocalClearBatch(
      revKey,
      ownerAtStart,
      generation,
      batch?.clearRevisionAtStart ?? 0,
      batch?.count ?? 1,
      batch?.carriedUnconfirmed ?? false,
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
    revKey: string,
    ownerAtStart: string,
    generation: number,
    clearRevisionAtStart: number,
    count: number,
    carriedUnconfirmed: boolean,
  ): void {
    pendingLocalClearRecoveriesByKey.set(revKey, {
      ownerAtStart,
      generation,
      clearRevisionAtStart,
      count,
      carriedUnconfirmed,
    });
    if (localClearRecoveryRunToken) return;
    const runToken = {};
    localClearRecoveryRunToken = runToken;
    void runLocalClearRecoveries(runToken);
  }

  function settleLocalClearRecovery(
    revKey: string,
    entry: {
      ownerAtStart: string;
      generation: number;
      clearRevisionAtStart: number;
      count: number;
      carriedUnconfirmed: boolean;
    },
    outcome: 'ok' | 'failed',
  ): void {
    if (!isOwnerGenerationCurrent(entry.ownerAtStart, entry.generation)) return;
    if ((inFlightLocalClearsByKey.get(revKey) ?? 0) > 0) return;
    const floor = localClearRevisionByKey.get(revKey) ?? -1;
    const canReplay = outcome === 'ok'
      || (entry.count === 1 && !entry.carriedUnconfirmed && floor > entry.clearRevisionAtStart);
    replayLocalClearUpdates(revKey, canReplay ? floor : undefined);
  }

  async function runLocalClearRecoveries(runToken: object): Promise<void> {
    try {
      for (;;) {
        if (localClearRecoveryRunToken !== runToken) return;
        const entries = [...pendingLocalClearRecoveriesByKey.entries()];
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
          pendingLocalClearRecoveriesByKey.delete(revKey);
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
      if (!writePersistedLocalComposerDraftReplay(adapter.getOwnerPrefix(), key, {
        v: 1, text: text ?? { type: 'doc', content: [] }, updatedAt: Date.now(),
      })) log.warn('could not retain unconfirmed local draft');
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
    stageLocalTextEdit,
    stageConfirmedImeText,
    syncRemoteDraft,
    watchRemoteDraft,
    pushText,
    settleTextWrites,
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
