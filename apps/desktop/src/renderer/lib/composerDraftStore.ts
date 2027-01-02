import type { AttachedFile } from '@/lib/fileTypes';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { ChatQuote } from '@/lib/chatQuotes';
import type { PermissionMode } from '@/lib/userPreferences.types';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import type { BotGroupQuoteView, BotGroupSelectionQuote } from '../../shared/botGroupChat';
import {
  appendQuoteToComposerDocument,
  prependLegacyQuotesToComposerDocument,
} from '@/lib/composerQuoteDocument';
import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import { createLogger } from '@/lib/logger';
import { createDraftImageBudget } from './composerDraftImageBudget';
import { cleanupStagedChatAttachmentFiles } from './chatAttachmentStageCleanup';
import {
  COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS,
  isPersistableComposerDraftSessionId,
  readPersistedComposerDraftChange,
  readPersistedComposerDrafts,
  removePersistedComposerDraft,
  writePersistedComposerDraft,
} from './composerDraftPersistence';
import {
  insertComposerDocumentForRestore,
  normalizeComposerDocumentJSON,
  plainTextToComposerDocument,
  tiptapDocHasContent,
} from './composerListDocument';
import {
  createComposerDraftSyncBridge,
  isHostComposerDraftBridgeAvailable,
  sameStagedImage,
  type RemoteDraftDevicePresence,
} from './composerDraftSyncBridge';
import { parseRemoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { clearNewTaskWorkerTeamDraftMemory } from '@/features/cc-agent/workerTeamDraftMemory';
import { isRemoteMediaUrl } from '../../shared/remoteMediaUrl';
import { UNSENT_WORK_SAVE_TIMEOUT_MS } from '../../shared/unsentWork';
import { registerUnsentWork } from './unsentWork';
import { isValidComposerDraftBlobUrl, type ComposerDraftClearReason } from '@cindy/device-link';

const log = createLogger('ComposerDraftStore');

export interface BuiltInSkillDraftIntent {
  name: string;
  commandName: string;
}

export interface ComposerDraft {
  text: JSONContent | null;
  attachments: AttachedFile[];
  permissionModeOverride?: PermissionMode;
  botGroupEdit?: {
    clientId: string;
    enqueueOperationId?: string;
    source: { groupId: string; clientId: string; revision: number };
    signature: string;
  };
  pendingGhostId?: string;
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  focusAtEnd?: boolean;
  quotes?: ChatQuote[];
  botGroupQuote?: BotGroupQuoteView;
  botGroupSelectionQuotes?: readonly BotGroupSelectionQuote[];
  botGroupTopicTitle?: string;
  botGroupPlugin?: { pluginId: string; name: string; organization: boolean; reference?: string };
  botGroupMentions?: BotGroupTrackedMention[];
  browserComments?: BrowserCommentDraftItem[];
}

export interface RemoteOptimisticDraftFragment {
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  clientId: string;
  text: JSONContent | null;
  attachments: readonly AttachedFile[];
  browserComments: readonly BrowserCommentDraftItem[];
  voiceDictation?: boolean;
  suggestionRecovery?: ComposerSuggestionRecovery;
}

interface ComposerSuggestionRecovery {
  ownerScope: string;
  prefix: readonly string[];
}

export interface RemoteOptimisticDraftSnapshot {
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  text: JSONContent | null;
  attachments: readonly AttachedFile[];
  browserComments: readonly BrowserCommentDraftItem[];
}

export interface ComposerDraftDiscardToken {
  ownerScopedKey: string;
  generation: number;
}

const ATTACHED_FILE_SNAPSHOT_KEYS = [
  'id',
  'name',
  'path',
  'ext',
  'size',
  'category',
  'mimeType',
  'url',
  'originalName',
  'base64',
  'textContent',
  'truncated',
  'annotated',
  'baseAnnotated',
  'annotationSourceUrl',
  'cacheUrlShared',
  'stagedPathShared',
] as const;

const SYNCED_ATTACHED_FILE_REMOTE_KEYS = [
  'mcpAppResourceKey',
  'remoteTargetDeviceId',
  'remoteMediaUrl',
  'remoteStagedPath',
  'remoteMaterializedSourceUrl',
  'remoteMaterializedSourcePath',
] as const;

export function areAttachedFileSnapshotsEqual(left: AttachedFile, right: AttachedFile): boolean {
  return (
    ATTACHED_FILE_SNAPSHOT_KEYS.every((key) => left[key] === right[key]) &&
    left.annotationImageSize?.width === right.annotationImageSize?.width &&
    left.annotationImageSize?.height === right.annotationImageSize?.height &&
    JSON.stringify(left.annotationStrokes ?? null) ===
      JSON.stringify(right.annotationStrokes ?? null)
  );
}

function areSyncedAttachedFilesEqual(left: AttachedFile, right: AttachedFile): boolean {
  return (
    areAttachedFileSnapshotsEqual(left, right) &&
    SYNCED_ATTACHED_FILE_REMOTE_KEYS.every((key) => left[key] === right[key]) &&
    JSON.stringify([left.annotationRegions ?? null, left.annotationCrop ?? null]) ===
      JSON.stringify([right.annotationRegions ?? null, right.annotationCrop ?? null])
  );
}

function areSyncedAttachmentListsEqual(
  left: readonly AttachedFile[],
  right: readonly AttachedFile[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => areSyncedAttachedFilesEqual(item, right[index]!))
  );
}

const spilledInlineImageUrls = new WeakMap<AttachedFile, string>();

function isSpilledInlineFileMatch(fragmentFile: AttachedFile, currentFile: AttachedFile): boolean {
  const url = spilledInlineImageUrls.get(fragmentFile);
  if (!url || fragmentFile.url || !fragmentFile.base64 || currentFile.url !== url || currentFile.base64) {
    return false;
  }
  const { base64: _payload, ...metadata } = fragmentFile;
  return areAttachedFileSnapshotsEqual({ ...metadata, url }, currentFile);
}

export function removeRemoteOptimisticDraftFragment(
  current: RemoteOptimisticDraftSnapshot,
  fragment: RemoteOptimisticDraftSnapshot,
): RemoteOptimisticDraftSnapshot {
  const currentDocument = current.text
    ? normalizeComposerDocumentJSON(current.text)
    : { type: 'doc' as const, content: [] };
  const fragmentDocument = fragment.text
    ? normalizeComposerDocumentJSON(fragment.text)
    : { type: 'doc' as const, content: [] };
  const currentBlocks = currentDocument.content ?? [];
  const fragmentBlocks = fragmentDocument.content ?? [];
  const prefixMatches =
    fragmentBlocks.length > 0 &&
    fragmentBlocks.length <= currentBlocks.length &&
    fragmentBlocks.every(
      (block, index) => JSON.stringify(currentBlocks[index]) === JSON.stringify(block),
    );
  const nextText = prefixMatches
    ? (() => {
        const remaining = currentBlocks.slice(fragmentBlocks.length);
        if (
          remaining.length > 1 &&
          remaining[0]?.type === 'paragraph' &&
          !tiptapDocHasContent(remaining[0])
        ) {
          remaining.shift();
        }
        return {
          type: 'doc' as const,
          content: remaining.length > 0 ? remaining : [{ type: 'paragraph' as const }],
        };
      })()
    : current.text;
  const fragmentAttachmentsById = new Map(fragment.attachments.map((file) => [file.id, file]));
  const fragmentCommentIds = new Set(fragment.browserComments.map((comment) => comment.id));
  return {
    text: nextText,
    attachments: current.attachments.filter((file) => {
      const fragmentFile = fragmentAttachmentsById.get(file.id);
      return (
        !fragmentFile ||
        (!areAttachedFileSnapshotsEqual(file, fragmentFile) &&
          !isSpilledInlineFileMatch(fragmentFile, file))
      );
    }),
    browserComments: current.browserComments.filter(
      (comment) => !fragmentCommentIds.has(comment.id),
    ),
  };
}

export interface RemoteOptimisticRecoveryCheckpoint {
  revision: number;
  textPrefix: readonly JSONContent[];
}

export interface RemoteOptimisticTransitionCheckpoint {
  storageKey: string;
  checkpoint: RemoteOptimisticRecoveryCheckpoint;
}

interface RemoteOptimisticRecoveryState {
  revision: number;
  seenClientIds: Set<string>;
  textPrefix: JSONContent[];
  attachmentPrefixIds: string[];
  commentPrefixIds: string[];
}

const drafts = new Map<string, ComposerDraft>();
interface DraftImageGeneration {
  url?: string;
  confirm: () => void;
}
interface LocalAttachmentOrder {
  hostIds: string[];
  projectedIds: string[];
  adds: Map<string, { url: string | null; pendingInline: boolean }>;
}
const localAttachmentOrders = new Map<string, LocalAttachmentOrder>();
function localAttachmentOrder(key: string, knownIds: Iterable<string>): LocalAttachmentOrder {
  let order = localAttachmentOrders.get(key);
  if (!order) {
    const hostIds = [...knownIds];
    order = { hostIds, projectedIds: hostIds, adds: new Map() };
    localAttachmentOrders.set(key, order);
  }
  return order;
}
const draftImageGenerations = new Map<string, Map<string, DraftImageGeneration>>();
function startImageGeneration(key: string, id: string, url?: string): DraftImageGeneration {
  const entries = draftImageGenerations.get(key) ?? new Map<string, DraftImageGeneration>();
  const spill = { url, confirm: () => {
    if (draftImageGenerations.get(key)?.get(id) !== spill) return;
    entries.delete(id);
    if (!entries.size) draftImageGenerations.delete(key);
  } };
  entries.set(id, spill);
  draftImageGenerations.set(key, entries);
  return spill;
}

const imageBudget = createDraftImageBudget({
  sessionId: (key) => {
    const prefix = ownerPrefix();
    if (!key.startsWith(prefix) || listeners.has(key) || draftFlushers.has(key) || inlineImageHolds.has(key)) return undefined;
    const sessionId = key.slice(prefix.length);
    return hasPendingDraftAttachments(sessionId) ? undefined : sessionId;
  },
  attachments: (key) => drafts.get(key)?.attachments ?? [],
  replace: (key, file, url) => {
    const draft = drafts.get(key)!;
    const { base64: _payload, ...metadata } = file;
    const spilled = { ...metadata, url };
    spilledInlineImageUrls.set(file, url);
    const generation = draftImageGenerations.get(key)?.get(file.id) ?? startImageGeneration(key, file.id);
    generation.url = url;
    const attachments = draft.attachments.map((item) => item === file ? spilled : item);
    drafts.set(key, { ...draft, attachments });
    imageBudget.update(key, attachments, false);
    syncDraftUrlsToMain();
    syncDraftAttachments(key.slice(ownerPrefix().length));
  },
});

function storeDraft(key: string, draft: ComposerDraft): void {
  const snapshot = draft.text && composerSuggestionSnapshots.get(draft.text);
  const suggestion = snapshot && snapshot.key === key ? snapshot.prefix : composerSuggestionPrefixes.get(key);
  if (suggestion && draft.text && suggestionMatchesDraft(suggestion, draft.text)) {
    rememberComposerSuggestionPrefix(key, suggestion, draft.text);
  } else if (suggestion) {
    composerSuggestionPrefixes.delete(key);
  }
  const order = localAttachmentOrders.get(key);
  if (!draft.attachments.length) localAttachmentOrders.delete(key);
  else if (order) {
    for (const [id, { url }] of order.adds) {
      const next = draft.attachments.find(file => file.id === id);
      if (next && url && next.url === url) continue;
      const prev = drafts.get(key)?.attachments.find(file => file.id === id);
      if (!url && prev && next?.base64 && !next.url && sameStagedImage(prev, next)) continue;
      order.adds.delete(id);
    }
  }
  for (const [id, spill] of draftImageGenerations.get(key) ?? []) {
    const next = draft.attachments.find(file => file.id === id);
    if (next?.category === 'image') {
      if (spill.url && next.url === spill.url) continue;
      const prev = drafts.get(key)?.attachments.find(file => file.id === id);
      if (!spill.url && !next.url && prev?.base64 && next.base64 === prev.base64 && sameStagedImage(prev, next)) continue;
    }
    spill.confirm();
  }
  drafts.set(key, draft);
  imageBudget.update(key, draft.attachments);
  imageBudget.request();
}

function deleteStoredDraft(key: string): void {
  composerSuggestionPrefixes.delete(key);
  draftImageGenerations.delete(key);
  localAttachmentOrders.delete(key);
  drafts.delete(key);
  imageBudget.update(key, []);
}

const draftDiscardGenerations = new Map<string, number>();
const pendingDraftAttachments = new Set<{ sessionId: string }>();
const inlineImageHolds = new Map<string, number>();
const remoteOptimisticRecoveries = new Map<string, RemoteOptimisticRecoveryState>();
const remoteOptimisticRecoveryBatchSnapshots = new WeakMap<
  object,
  Map<string, RemoteOptimisticDraftSnapshot>
>();
let remoteOptimisticAttachmentUrls: string[] = [];
let botGroupOutboxAttachmentUrls: string[] = [];
let botGroupThreadAttachmentUrls: string[] = [];
let outboxStages: string[] = [];
let threadStages: string[] = [];
let activeDataOwnerId: string | null = null;

function ownerPrefix(): string {
  return `owner:${encodeURIComponent(activeDataOwnerId ?? 'signed-out')}:`;
}

function draftKey(sessionId: string): string {
  return `${ownerPrefix()}${sessionId}`;
}

export function setComposerDraftOwner(ownerId: string | null): void {
  const ownerChanged = activeDataOwnerId !== ownerId;
  if (ownerChanged) {
    syncBridge.stageConfirmedImeText({ captured: true });
    pendingDraftAttachments.clear();
    activeHydrationPromise = null;
    activeHydrationPrefix = null;
    setBotGroupThreadAttachmentUrls([]);
    for (const timer of persistTimers.values()) clearTimeout(timer);
    persistTimers.clear();
  }
  activeDataOwnerId = ownerId;
  if (ownerChanged) {
    syncBridge.resetOwnerState();
    imageBudget.request();
  }
  hydratePersistedDrafts();
}

const SIGNED_OUT_OWNER_PREFIX = `owner:${encodeURIComponent('signed-out')}:`;
const hydratedOwnerPrefixes = new Set<string>();
let activeHydrationPromise: Promise<void> | null = null;
let activeHydrationPrefix: string | null = null;
const DRAFT_SAVE_POLL_MS = 50;
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const persistedTextSnapshots = new Map<string, string>();
let flushOnPageHideRegistered = false;
let crossWindowSyncRegistered = false;
let localSessionResolver: ((sessionId: string) => boolean) | undefined;
let remoteSessionDeviceResolver: ((sessionId: string) => string | null) | undefined;

export function mergeIncomingAttachments(
  existing: readonly AttachedFile[],
  incoming: readonly AttachedFile[],
  targetDeviceId?: string,
  spills?: ReadonlyMap<string, DraftImageGeneration>,
  order?: LocalAttachmentOrder,
  unconfirmedLocalAttachmentIds?: ReadonlySet<string>,
  preserveLocalAnnotationIds?: ReadonlySet<string>,
  hostAuthoritativeAnnotationIds?: ReadonlySet<string>,
): AttachedFile[] {
  const existingById = new Map(existing.map((item) => [item.id, item]));
  const mergedIncoming = incoming.map((item) => {
    const prev = existingById.get(item.id);
    if (!prev) return item;
    const preserveStagedShared =
      prev.stagedPathShared === true && !item.stagedPathShared && prev.path === item.path;
    const baseItem = preserveStagedShared ? { ...item, stagedPathShared: true } : item;
    if (prev.category !== 'image' || item.category !== 'image') return baseItem;
    const spill = spills?.get(prev.id);
    if (spill?.url && prev.url === spill.url) {
      if (item.url !== spill.url) return prev;
      spill.confirm();
    }
    const keepLocalInlineImage = !targetDeviceId && prev.base64 && !prev.url && !item.base64 && !item.url && sameStagedImage(prev, item);
    const keepClipboardPath = !targetDeviceId && prev.path.startsWith('clipboard://') &&
      isValidComposerDraftBlobUrl(prev.url) && prev.url === item.url && item.path === item.url;
    const sameUnderlying =
      (Boolean(prev.remoteMediaUrl) && prev.remoteMediaUrl === item.remoteMediaUrl) ||
      (Boolean(prev.url) && prev.url === item.url) ||
      (Boolean(prev.annotationSourceUrl) && prev.annotationSourceUrl === item.url);
    const preserveCacheShared =
      prev.cacheUrlShared === true && !baseItem.cacheUrlShared && sameUnderlying;
    const merged = {
      ...baseItem,
      ...(keepLocalInlineImage ? { base64: prev.base64 } : {}),
      ...(keepClipboardPath ? { path: prev.path } : {}),
      ...(preserveCacheShared ? { cacheUrlShared: true } : {}),
      ...(targetDeviceId && prev.baseAnnotated && sameUnderlying ? { baseAnnotated: true } : {}),
    };
    if (
      prev.annotated &&
      prev.url &&
      prev.url !== item.url &&
      (sameUnderlying || !prev.remoteMediaUrl)
    ) {
      return prev;
    }
    const hasLocalUnburnedStrokes = !prev.annotated && (prev.annotationStrokes?.length ?? 0) > 0;
    const incomingHasStrokes = (item.annotationStrokes?.length ?? 0) > 0;
    const sameImageForAnnotations =
      sameUnderlying || (!prev.remoteMediaUrl && prev.size === item.size);
    if (!prev.annotated && sameImageForAnnotations && preserveLocalAnnotationIds?.has(item.id)) {
      if (hasLocalUnburnedStrokes) {
        return {
          ...merged,
          annotationStrokes: prev.annotationStrokes,
          ...(prev.annotationImageSize ? { annotationImageSize: prev.annotationImageSize } : {}),
          ...(prev.annotationSourceUrl ? { annotationSourceUrl: prev.annotationSourceUrl } : {}),
          ...(prev.annotationRegions ? { annotationRegions: prev.annotationRegions } : {}),
          ...(prev.annotationCrop ? { annotationCrop: prev.annotationCrop } : {}),
          ...(prev.baseAnnotated ? { baseAnnotated: prev.baseAnnotated } : {}),
        };
      }
      const cleared = { ...merged };
      delete cleared.annotationStrokes;
      delete cleared.annotationImageSize;
      return cleared;
    }
    const shouldPreserveLocalAnnotations =
      hasLocalUnburnedStrokes &&
      sameImageForAnnotations &&
      !incomingHasStrokes &&
      !hostAuthoritativeAnnotationIds?.has(item.id);
    if (shouldPreserveLocalAnnotations) {
      return {
        ...merged,
        annotationStrokes: prev.annotationStrokes,
        ...(prev.annotationImageSize ? { annotationImageSize: prev.annotationImageSize } : {}),
        ...(prev.annotationSourceUrl ? { annotationSourceUrl: prev.annotationSourceUrl } : {}),
        ...(prev.annotationRegions ? { annotationRegions: prev.annotationRegions } : {}),
        ...(prev.annotationCrop ? { annotationCrop: prev.annotationCrop } : {}),
        ...(prev.baseAnnotated ? { baseAnnotated: prev.baseAnnotated } : {}),
      };
    }
    if (
      incomingHasStrokes &&
      !merged.annotationImageSize &&
      prev.annotationImageSize &&
      JSON.stringify(prev.annotationStrokes ?? null) === JSON.stringify(item.annotationStrokes ?? null)
    ) {
      return {
        ...merged,
        annotationImageSize: prev.annotationImageSize,
      };
    }
    return merged;
  });
  const hostFiles = new Map(mergedIncoming.map(file => [file.id, file]));
  let anchors = mergedIncoming;
  if (order) {
    const previousIds = new Set(order.hostIds);
    let tail = incoming.length;
    while (tail && !previousIds.has(incoming[tail - 1]!.id)) tail--;
    const surviving = order.hostIds.filter(id => hostFiles.has(id));
    const unchanged = surviving.length === tail && surviving.every((id, index) => incoming[index]!.id === id);
    const prefix = unchanged ? order.projectedIds.flatMap(id => hostFiles.get(id) ?? []) : mergedIncoming.slice(0, tail);
    const additions = mergedIncoming.slice(tail);
    const hasExternalAdd = additions.some(file => !existingById.has(file.id));
    const suffix = additions.filter((file, index) => {
      const url = order.adds.get(file.id)?.url;
      const prev = existingById.get(file.id);
      const source = incoming[tail + index]!;
      if (url) return source.url !== url || prev?.url !== url;
      return url !== null || hasExternalAdd || !prev?.base64 || Boolean(source.url) || !sameStagedImage(prev, source);
    });
    anchors = [...prefix, ...suffix];
    order.hostIds = incoming.map(file => file.id);
    for (const id of order.hostIds) order.adds.delete(id);
  }
  const hostIndex = new Map(anchors.map((item, index) => [item.id, index]));
  const retained = existing.filter(item => {
    if (hostFiles.has(item.id) || spills?.get(item.id)?.url) return true;
    if (targetDeviceId) {
      return item.remoteTargetDeviceId !== targetDeviceId ||
        unconfirmedLocalAttachmentIds?.has(item.id) === true;
    }
    if (unconfirmedLocalAttachmentIds?.has(item.id)) return true;
    if (order?.adds.get(item.id)?.pendingInline && !item.url && item.base64 && item.category === 'image') return true;
    return !item.url?.startsWith('cindy-media://blobs/') && (!item.path || item.path.startsWith('clipboard://'));
  });
  const slots = Array.from({ length: anchors.length + 1 }, (): AttachedFile[] => []);
  let earliestRightAnchor = anchors.length;
  for (let index = retained.length - 1; index >= 0; index--) {
    const item = retained[index]!;
    const anchor = hostIndex.get(item.id);
    if (anchor === undefined) slots[earliestRightAnchor]!.push(hostFiles.get(item.id) ?? item);
    else earliestRightAnchor = Math.min(earliestRightAnchor, anchor);
  }
  const result = slots.flatMap((slot, index) => {
    const host = anchors[index];
    slot.reverse();
    if (host) slot.push(host);
    return slot;
  });
  if (order) order.projectedIds = result.filter(file => hostFiles.has(file.id)).map(file => file.id);
  return result;
}

type LocalImageMigration = { fromUrl: string; toUrl: string; ext: string; mimeType: string; size: number };
const localImageMigrations = new Map<string, LocalImageMigration>();
const localImageMigrationKey = (id: string, url: string) => `${id}\n${url}`;

function withMigratedImageUrl(file: AttachedFile, info: LocalImageMigration): AttachedFile {
  return {
    ...file,
    url: info.toUrl,
    path: file.path === info.fromUrl ? info.toUrl : file.path,
    ext: file.ext || info.ext,
    mimeType: file.mimeType || info.mimeType,
    size: file.size || info.size,
    ...(file.annotationSourceUrl === info.fromUrl ? { annotationSourceUrl: info.toUrl } : {}),
  };
}

export function withRecordedImageMigration(file: AttachedFile): AttachedFile {
  const info = file.url ? localImageMigrations.get(localImageMigrationKey(file.id, file.url)) : undefined;
  return info ? withMigratedImageUrl(file, info) : file;
}

const syncBridge = createComposerDraftSyncBridge({
  beginLocalImageAdd: (localKey, id, url, knownIds) => {
    const key = draftKey(localKey);
    const add = { url, pendingInline: !url };
    localAttachmentOrder(key, knownIds).adds.set(id, add);
    if (!url) return { confirm: () => { add.pendingInline = false; } };
    const current = draftImageGenerations.get(key)?.get(id);
    return current?.url === url ? current : startImageGeneration(key, id, url);
  },
  migrateLocalImageUrl: (localKey, id, info) => {
    flushDraft(localKey);
    const key = draftKey(localKey);
    const existing = drafts.get(key);
    if (!existing) return null;
    const index = existing.attachments.findIndex((file) => file.id === id && file.url === info.fromUrl);
    if (index < 0) return null;
    const { fromUrl, toUrl, ext, mimeType, size } = info;
    const migration = { fromUrl, toUrl, ext, mimeType, size };
    localImageMigrations.set(localImageMigrationKey(id, fromUrl), migration);
    const migrated = withMigratedImageUrl(existing.attachments[index]!, migration);
    localAttachmentOrder(key, info.knownIds).adds.set(id, { url: info.toUrl, pendingInline: false });
    const generation = draftImageGenerations.get(key)?.get(id);
    if (generation) generation.url = info.toUrl;
    else startImageGeneration(key, id, info.toUrl);
    const attachments = existing.attachments.map((item, idx) => (idx === index ? migrated : item));
    storeDraft(key, { ...existing, attachments });
    notifyDraftListeners(key, 'host-sync');
    syncDraftUrlsToMain();
    return migrated;
  },
  observeLocalImage: (localKey, incoming) => {
    const key = draftKey(localKey);
    const current = drafts.get(key)?.attachments.find(file => file.id === incoming.id);
    if (!current || incoming.url || !sameStagedImage(current, incoming)) return undefined;
    const spill = draftImageGenerations.get(key)?.get(current.id);
    return (spill ?? (!current.url && current.base64 ? startImageGeneration(key, current.id) : undefined))?.confirm;
  },
  getActiveOwnerId: () => activeDataOwnerId,
  getOwnerPrefix: ownerPrefix,
  getDraftSnapshot: (localKey) => {
    const key = draftKey(localKey);
    const existing = drafts.get(key);
    return {
      text: existing?.text ?? null,
      attachments: existing?.attachments ?? [],
      browserComments: existing?.browserComments ?? [],
      hasPendingLocalTextTimer: persistTimers.has(key),
    };
  },
  flushEditor: (localKey) => {
    flushDraft(localKey);
  },
  applySyncedState: (localKey, update) => {
    const key = draftKey(localKey);
    const existing = drafts.get(key);
    if (update.op === 'clear') {
      cancelPendingDraftAttachments(localKey);
      cancelPersistDraft(key);
      const nextBrowserComments =
        update.browserComments !== undefined
          ? update.browserComments
          : (existing?.browserComments ?? []);
      const browserCommentsChanged =
        JSON.stringify(existing?.browserComments ?? []) !== JSON.stringify(nextBrowserComments);
      const hadContent = Boolean(
        (existing?.text && tiptapDocHasContent(existing.text)) ||
        (existing?.attachments.length ?? 0) > 0 ||
        browserCommentsChanged,
      );
      const next: ComposerDraft = {
        ...(existing ?? { text: null, attachments: [] }),
        text: null,
        attachments: [],
        browserComments: nextBrowserComments,
      };
      if (draftHasContent(next)) {
        storeDraft(key, next);
        if (hadContent) notifyDraftListeners(key, 'host-sync');
      } else {
        if (hadContent && (listeners.get(key)?.size ?? 0) > 0) {
          storeDraft(key, next);
          notifyDraftListeners(key, 'host-sync');
        }
        deleteStoredDraft(key);
      }
      recomputeDraftPresence(localKey, key);
      syncDraftUrlsToMain();
      return;
    }
    const existingAttachments = existing?.attachments ?? [];
    if (update.targetDeviceId) localAttachmentOrders.delete(key);
    const order = localAttachmentOrders.get(key);
    const candidateAttachments =
      update.attachments !== undefined
        ? update.preserveLocalOnlyAttachments
          ? mergeIncomingAttachments(
              existingAttachments,
              update.attachments,
              update.targetDeviceId,
              update.targetDeviceId ? undefined : draftImageGenerations.get(key),
              order,
              update.unconfirmedLocalAttachmentIds,
              update.preserveLocalAnnotationIds,
              update.hostAuthoritativeAnnotationIds,
            )
          : update.attachments
        : existingAttachments;
    if (order && !order.adds.size && order.hostIds.every((id, index) => order.projectedIds[index] === id)) {
      localAttachmentOrders.delete(key);
    }
    const attachmentsUnchanged =
      existing !== undefined &&
      areSyncedAttachmentListsEqual(existingAttachments, candidateAttachments);
    const nextAttachments = attachmentsUnchanged ? existingAttachments : candidateAttachments;
    const existingBrowserComments = existing?.browserComments ?? [];
    const candidateBrowserComments =
      update.browserComments !== undefined ? update.browserComments : existingBrowserComments;
    const browserCommentsUnchanged =
      existing !== undefined &&
      JSON.stringify(existingBrowserComments) === JSON.stringify(candidateBrowserComments);
    const nextBrowserComments = browserCommentsUnchanged
      ? existingBrowserComments
      : candidateBrowserComments;
    const existingText = existing?.text ?? null;
    const nextText = update.text !== undefined ? update.text : existingText;
    if (update.text !== undefined) cancelPersistDraft(key);
    if (existing && attachmentsUnchanged && browserCommentsUnchanged) {
      if (existingText === nextText || JSON.stringify(existingText) === JSON.stringify(nextText)) return;
      if (!tiptapDocHasContent(existingText) && !tiptapDocHasContent(nextText)) {
        storeDraft(key, { ...existing, text: nextText });
        return;
      }
    }
    const nextDraft: ComposerDraft = {
      ...(existing ?? { text: null, attachments: [] }),
      text: nextText,
      attachments: nextAttachments,
      browserComments: nextBrowserComments,
    };
    if (draftHasContent(nextDraft)) {
      storeDraft(key, nextDraft);
      notifyDraftListeners(key, 'host-sync');
    } else {
      if (existing && (listeners.get(key)?.size ?? 0) > 0) {
        storeDraft(key, nextDraft);
        notifyDraftListeners(key, 'host-sync');
      }
      deleteStoredDraft(key);
    }
    recomputeDraftPresence(localKey, key);
    syncDraftUrlsToMain();
  },
  tagAttachmentMaterialized: (localKey, attachmentId, info) => {
    const key = draftKey(localKey);
    const existing = drafts.get(key);
    if (!existing) return;
    let changed = false;
    const nextAttachments = existing.attachments.map((file) => {
      if (file.id !== attachmentId) return file;
      if (
        (info.sourceUrl !== undefined && file.url !== info.sourceUrl) ||
        (info.sourcePath !== undefined && file.path !== info.sourcePath)
      ) {
        return file;
      }
      changed = true;
      return {
        ...file,
        remoteTargetDeviceId: info.deviceId,
        ...(info.mediaUrl ? { remoteMediaUrl: info.mediaUrl } : {}),
        ...(info.stagedPath ? { remoteStagedPath: info.stagedPath } : {}),
        ...(info.sourceUrl !== undefined ? { remoteMaterializedSourceUrl: info.sourceUrl } : {}),
        ...(info.sourcePath !== undefined ? { remoteMaterializedSourcePath: info.sourcePath } : {}),
      };
    });
    if (!changed) return;
    storeDraft(key, { ...existing, attachments: nextAttachments });
  },
  isKnownLocalSession: (sessionId) => localSessionResolver?.(sessionId) ?? false,
  resolveRemoteSessionDeviceId: (sessionId) => remoteSessionDeviceResolver?.(sessionId) ?? null,
});

export function setComposerDraftRemoteSessionResolver(
  resolver: ((sessionId: string) => string | null) | undefined,
  localResolver?: (sessionId: string) => boolean,
): void {
  remoteSessionDeviceResolver = resolver;
  localSessionResolver = localResolver;
  syncBridge.resumeLegacyDrafts();
}

export function resumeLegacyComposerDrafts(): void {
  syncBridge.resumeLegacyDrafts();
}

export function watchRemoteComposerDraft(deviceId: string, sessionKey: string): () => void {
  return syncBridge.watchRemoteDraft(deviceId, sessionKey);
}

export function setComposerDraftImeComposing(
  active: boolean,
  sessionId?: string | null,
  endReason?: 'confirmed' | 'cancelled',
  confirmedText?: JSONContent | null,
  token?: object,
): void {
  syncBridge.setImeComposing(active, sessionId, endReason, confirmedText, token);
}

export function onRemoteNewSessionDraftCleared(listener: () => void): () => void {
  return syncBridge.onRemoteNewSessionDraftCleared(listener);
}

export function observeRemoteDraftDevicePresence(presence: RemoteDraftDevicePresence): void {
  syncBridge.observeRemoteDevicePresence(presence);
}

export function forgetRemoteDraftDevicePresence(): void {
  syncBridge.forgetRemoteDevicePresence();
}

export function markRemoteDraftDeviceReconnected(deviceId: string): Promise<void> {
  return syncBridge.markRemoteDeviceReconnected(deviceId);
}

function isPersistableDraftKey(sessionId: string, key: string): boolean {
  if (key.startsWith(SIGNED_OUT_OWNER_PREFIX)) return false;
  if (parseRemoteNewMakerDraftKey(sessionId)) return true;
  return isPersistableComposerDraftSessionId(sessionId);
}

function hydratePersistedDrafts(): void {
  if (!activeDataOwnerId) return;
  const prefix = ownerPrefix();
  if (isHostComposerDraftBridgeAvailable()) {
    if (activeHydrationPrefix !== prefix || !activeHydrationPromise) {
      activeHydrationPrefix = prefix;
      activeHydrationPromise = syncBridge.hydrateOwner(activeDataOwnerId, prefix).catch(() => {});
    }
    return;
  }
  if (hydratedOwnerPrefixes.has(prefix)) return;
  hydratedOwnerPrefixes.add(prefix);
  registerCrossWindowSync();
  for (const { sessionId, text } of readPersistedComposerDrafts(prefix)) {
    const key = `${prefix}${sessionId}`;
    if (drafts.has(key)) continue;
    storeDraft(key, { text, attachments: [] });
    persistedTextSnapshots.set(key, JSON.stringify(text));
    notifyDraftListeners(key, 'storage-sync');
    recomputeDraftPresence(sessionId, key);
  }
}

export async function waitForComposerDraftHydration(): Promise<void> {
  if (!activeDataOwnerId) return;
  const prefix = ownerPrefix();
  if (activeHydrationPrefix !== prefix || !activeHydrationPromise) {
    hydratePersistedDrafts();
  }
  if (activeHydrationPrefix === prefix && activeHydrationPromise) {
    await activeHydrationPromise;
  }
}

function notifyDraftListeners(key: string, source: DraftChangeSource = 'local'): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const fn of set) {
    try {
      fn(source);
    } catch (err) {
      log.warn('listener threw:', err);
    }
  }
}

function registerCrossWindowSync(): void {
  if (crossWindowSyncRegistered) return;
  crossWindowSyncRegistered = true;
  try {
    globalThis.addEventListener?.('storage', applyOtherWindowDraftChange);
  } catch {
  }
}

function applyOtherWindowDraftChange(event: StorageEvent): void {
  if (!event.key || !activeDataOwnerId) return;
  const prefix = ownerPrefix();
  if (!hydratedOwnerPrefixes.has(prefix)) return;
  const change = readPersistedComposerDraftChange(event.key, event.newValue, event.oldValue, prefix);
  if (!change) return;
  const key = `${prefix}${change.sessionId}`;
  flushDraft(change.sessionId);
  const existing = drafts.get(key);
  const current = existing?.text && tiptapDocHasContent(existing.text) ? JSON.stringify(existing.text) : undefined;
  const hasLocalEdit = persistTimers.has(key) && current !== persistedTextSnapshots.get(key);
  const incoming = change.text && tiptapDocHasContent(change.text) ? change.text : null;
  const serialized = incoming ? JSON.stringify(incoming) : undefined;
  if (serialized !== undefined) persistedTextSnapshots.set(key, serialized);
  else persistedTextSnapshots.delete(key);
  if (hasLocalEdit && current !== serialized) return;
  cancelPersistDraft(key);
  if (current === serialized) return;
  storeDraft(key, { ...(existing ?? { attachments: [] }), text: incoming });
  notifyDraftListeners(key, 'storage-sync');
  recomputeDraftPresence(change.sessionId, key);
}

function persistDraftText(sessionId: string, key: string): void {
  const text = drafts.get(key)?.text ?? null;
  if (isHostComposerDraftBridgeAvailable()) {
    void syncBridge.pushText(sessionId, text);
    return;
  }
  if (text && tiptapDocHasContent(text)) {
    const serialized = JSON.stringify(text);
    if (persistedTextSnapshots.get(key) === serialized) return;
    if (writePersistedComposerDraft(key, text)) persistedTextSnapshots.set(key, serialized);
    else persistedTextSnapshots.delete(key);
  } else if (persistedTextSnapshots.has(key)) {
    removePersistedComposerDraft(key);
    persistedTextSnapshots.delete(key);
  }
}

function cancelPersistDraft(key: string): void {
  const pending = persistTimers.get(key);
  if (pending !== undefined) clearTimeout(pending);
  persistTimers.delete(key);
}

export function syncDraftAttachments(sessionId: string): void {
  const key = draftKey(sessionId);
  if (isHostComposerDraftBridgeAvailable() && isPersistableDraftKey(sessionId, key)) {
    void syncBridge.syncAttachmentDiff(sessionId, drafts.get(key)?.attachments ?? []);
  }
}

function schedulePersistDraft(sessionId: string, key: string, textChanged: boolean): void {
  if (!isPersistableDraftKey(sessionId, key)) return;
  if (isHostComposerDraftBridgeAvailable()) {
    void syncBridge.syncAttachmentDiff(sessionId, drafts.get(key)?.attachments ?? []);
    void syncBridge.syncBrowserCommentsDiff(sessionId, drafts.get(key)?.browserComments ?? []);
    if (
      !textChanged &&
      (persistTimers.has(key) ||
        key !== draftKey(sessionId) ||
        !syncBridge.hasUnacknowledgedText(sessionId, drafts.get(key)?.text ?? null))
    ) {
      return;
    }
  }
  cancelPersistDraft(key);
  const timer = setTimeout(() => {
    persistTimers.delete(key);
    persistDraftText(sessionId, key);
  }, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS);
  persistTimers.set(key, timer);
  if (!flushOnPageHideRegistered) {
    flushOnPageHideRegistered = true;
    try {
      globalThis.addEventListener?.('pagehide', flushComposerDraftPersistence);
    } catch {
    }
  }
}

function dropPersistedDraft(
  sessionId: string,
  key: string,
  reason: ComposerDraftClearReason = 'manual',
): void {
  if (!isPersistableDraftKey(sessionId, key)) return;
  cancelPersistDraft(key);
  if (isHostComposerDraftBridgeAvailable()) {
    void syncBridge.pushClear(sessionId, reason);
    return;
  }
  removePersistedComposerDraft(key);
  persistedTextSnapshots.delete(key);
}

export function flushComposerDraftPersistence(): void {
  for (const flush of [...draftFlushers.values()]) {
    try {
      flush();
    } catch (err) {
      log.warn('draft flush threw:', err);
    }
  }
  if (isHostComposerDraftBridgeAvailable()) syncBridge.flushImeDeferredText();
  const prefix = ownerPrefix();
  for (const key of [...persistTimers.keys()]) {
    cancelPersistDraft(key);
    const sessionId = key.startsWith(prefix) ? key.slice(prefix.length) : key;
    persistDraftText(sessionId, key);
  }
}

const isUnpersistableDraft = (sessionId: string, key: string, draft: ComposerDraft) =>
  !isPersistableDraftKey(sessionId, key) || Boolean(draft.quotes?.length || draft.botGroupQuote
    || draft.botGroupSelectionQuotes?.length || draft.botGroupTopicTitle?.trim() || draft.botGroupPlugin);

function getDraftSessionIdsToSave(): string[] {
  const prefix = ownerPrefix();
  const ids = new Set<string>(isHostComposerDraftBridgeAvailable() ? syncBridge.getPendingSessionIds() : []);
  for (const key of [...drafts.keys(), ...persistTimers.keys()]) {
    if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
  }
  return [...ids];
}

function isDraftKept(sessionId: string): boolean {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  if (draft && isUnpersistableDraft(sessionId, key, draft)) return !draftHasContent(draft);
  if (isHostComposerDraftBridgeAvailable()) {
    return !isPersistableDraftKey(sessionId, key) || syncBridge.isDraftSaved(sessionId);
  }
  if (!draft) return !persistedTextSnapshots.has(key);
  return !draft.attachments.length && !draft.browserComments?.length
    && (tiptapDocHasContent(draft.text) ? persistedTextSnapshots.get(key) === JSON.stringify(draft.text) : !persistedTextSnapshots.has(key));
}

export async function saveComposerDrafts(timeoutMs = UNSENT_WORK_SAVE_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  flushComposerDraftPersistence();
  let unsaved = getDraftSessionIdsToSave().filter((id) => !isDraftKept(id));
  for (const id of unsaved) {
    const key = draftKey(id);
    const draft = drafts.get(key);
    if (!draft) {
      if (isHostComposerDraftBridgeAvailable() && syncBridge.hasPendingLocalRemovals(id)) {
        syncDraftAttachments(id);
      }
      continue;
    }
    if (isUnpersistableDraft(id, key, draft) && draftHasContent(draft)) return false;
    persistDraftText(id, key);
    syncDraftAttachments(id);
    if (isHostComposerDraftBridgeAvailable()) void syncBridge.syncBrowserCommentsDiff(id, draft.browserComments ?? []);
  }
  unsaved = getDraftSessionIdsToSave().filter((id) => !isDraftKept(id));
  while (unsaved.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, DRAFT_SAVE_POLL_MS));
    unsaved = getDraftSessionIdsToSave().filter((id) => !isDraftKept(id));
  }
  return unsaved.length === 0;
}

function checkComposerDraftsUnsent(): boolean | Promise<boolean> {
  flushComposerDraftPersistence();
  const unsaved = getDraftSessionIdsToSave().filter((id) => !isDraftKept(id));
  if (unsaved.length === 0) return false;
  if (unsaved.some((id) => {
    const key = draftKey(id);
    const draft = drafts.get(key);
    return Boolean(draft && isUnpersistableDraft(id, key, draft) && draftHasContent(draft));
  })) {
    return true;
  }
  return saveComposerDrafts().then((saved) => !saved);
}

registerUnsentWork('draft', checkComposerDraftsUnsent);
registerUnsentWork('attachment', () => pendingDraftAttachments.size > 0);

type DraftListener = () => void;
export type DraftChangeSource = 'local' | 'host-sync' | 'storage-sync' | 'clear';
type DraftChangeListener = (source: DraftChangeSource) => void;
const listeners = new Map<string, Set<DraftChangeListener>>();

const presenceListeners = new Map<string, Set<DraftListener>>();
const presenceCache = new Map<string, boolean>();
const allPresenceListeners = new Set<DraftListener>();

export function getComposerDraftSessionIds(): string[] {
  const prefix = ownerPrefix();
  return [...drafts.entries()].filter(([key, draft]) => key.startsWith(prefix) && draftHasContent(draft))
    .map(([key]) => key.slice(prefix.length));
}
export function subscribeAllDraftPresence(listener: DraftListener): () => void {
  allPresenceListeners.add(listener);
  return () => { allPresenceListeners.delete(listener); };
}

export { tiptapDocHasContent };

export function draftHasContent(draft: ComposerDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.attachments.length > 0) return true;
  if (draft.quotes && draft.quotes.length > 0) return true;
  if (draft.botGroupQuote || draft.botGroupSelectionQuotes?.length || draft.botGroupTopicTitle?.trim() || draft.botGroupPlugin) return true;
  if (draft.browserComments && draft.browserComments.length > 0) return true;
  return tiptapDocHasContent(draft.text);
}

const contentListeners = new Map<string, Set<DraftListener>>();
const draftFlushers = new Map<string, DraftListener>();

export function registerDraftFlush(sessionId: string, flush: DraftListener): () => void {
  const key = draftKey(sessionId);
  draftFlushers.set(key, flush);
  return () => {
    if (draftFlushers.get(key) === flush) draftFlushers.delete(key);
    imageBudget.request();
  };
}

export function flushDraft(sessionId: string): void {
  draftFlushers.get(draftKey(sessionId))?.();
}

interface DraftEditor {
  flush(): void;
  hasText(): boolean;
}
const draftEditors = new Map<string, Set<DraftEditor>>();

export function registerDraftEditor(sessionId: string, editor: DraftEditor): () => void {
  const key = draftKey(sessionId);
  const editors = draftEditors.get(key) ?? new Set<DraftEditor>();
  editors.add(editor);
  draftEditors.set(key, editors);
  return () => {
    editors.delete(editor);
    if (editors.size === 0 && draftEditors.get(key) === editors) draftEditors.delete(key);
  };
}

export function hasDraftAfterPendingSaves(sessionId: string): boolean {
  const key = draftKey(sessionId);
  const editors = [...(draftEditors.get(key) ?? [])];
  const textShown = editors.some((editor) => editor.hasText());
  if (textShown && draftHasContent(drafts.get(key))) return true;
  for (const editor of editors) {
    editor.flush();
    if (textShown && draftHasContent(drafts.get(key))) return true;
  }
  return draftHasContent(drafts.get(key));
}

export function subscribeDraftContent(sessionId: string, handler: DraftListener): () => void {
  const key = draftKey(sessionId);
  let set = contentListeners.get(key);
  if (!set) {
    set = new Set();
    contentListeners.set(key, set);
  }
  set.add(handler);
  return () => {
    const s = contentListeners.get(key);
    if (!s) return;
    s.delete(handler);
    if (s.size === 0) contentListeners.delete(key);
  };
}

function recomputeDraftPresence(sessionId: string, key = draftKey(sessionId)): void {
  const contentSet = contentListeners.get(key);
  if (contentSet)
    for (const fn of contentSet) {
      try {
        fn();
      } catch (err) {
        log.warn('content listener threw:', err);
      }
    }
  const next = draftHasContent(drafts.get(key));
  const prev = presenceCache.get(key) ?? false;
  if (next === prev) return;
  if (next) presenceCache.set(key, true);
  else presenceCache.delete(key);
  for (const listener of allPresenceListeners) {
    try { listener(); } catch { log.warn('Draft protection observer failed'); }
  }
  const set = presenceListeners.get(key);
  if (set)
    for (const fn of set) {
      try {
        fn();
      } catch (err) {
        log.warn('presence listener threw:', err);
      }
    }
}

export function getDraft(sessionId: string): ComposerDraft | undefined {
  const key = draftKey(sessionId);
  imageBudget.touch(key);
  return drafts.get(key);
}

export function setDraftPermissionOverride(sessionId: string, mode: PermissionMode): void {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  if (draft?.permissionModeOverride === mode) return;
  storeDraft(key, { ...(draft ?? { text: null, attachments: [] }), permissionModeOverride: mode });
  recomputeDraftPresence(sessionId, key);
}

export function captureDraftDiscardToken(sessionId: string): ComposerDraftDiscardToken {
  const ownerScopedKey = draftKey(sessionId);
  const generation = draftDiscardGenerations.get(ownerScopedKey) ?? 0;
  draftDiscardGenerations.set(ownerScopedKey, generation);
  return {
    ownerScopedKey,
    generation,
  };
}

export function isDraftDiscardTokenCurrent(token: ComposerDraftDiscardToken): boolean {
  return (draftDiscardGenerations.get(token.ownerScopedKey) ?? 0) === token.generation;
}

export function getDraftPresence(sessionId: string): boolean {
  return draftHasContent(drafts.get(draftKey(sessionId)));
}

export function subscribeDraftPresence(sessionId: string, handler: DraftListener): () => void {
  const key = draftKey(sessionId);
  let set = presenceListeners.get(key);
  if (!set) {
    set = new Set();
    presenceListeners.set(key, set);
  }
  set.add(handler);
  return () => {
    const s = presenceListeners.get(key);
    if (!s) return;
    s.delete(handler);
    if (s.size === 0) presenceListeners.delete(key);
  };
}

export function saveDraft(
  sessionId: string,
  draft: ComposerDraft,
  opts?: { silent?: boolean; preserveRemoteOptimisticRecovery?: boolean },
): void {
  saveDraftAtKey(sessionId, draftKey(sessionId), draft, opts);
}

export function captureDraftRecoveryScope(sessionId: string) {
  const token = captureDraftDiscardToken(sessionId);
  return {
    flush: () => {
      if (!isDraftDiscardTokenCurrent(token)) return;
      draftFlushers.get(token.ownerScopedKey)?.();
    },
    get: () => drafts.get(token.ownerScopedKey),
    clearVoiceDictation: () => {
      if (!isDraftDiscardTokenCurrent(token)) return;
      voiceDictatedDraftKeys.delete(token.ownerScopedKey);
    },
    save: (draft: ComposerDraft) => {
      if (!isDraftDiscardTokenCurrent(token)) return;
      saveDraftAtKey(sessionId, token.ownerScopedKey, draft, {
        silent: token.ownerScopedKey !== draftKey(sessionId),
      });
    },
  };
}

function saveDraftAtKey(
  sessionId: string, key: string, draft: ComposerDraft,
  opts?: { silent?: boolean; preserveRemoteOptimisticRecovery?: boolean },
): void {
  if (!opts?.silent && !opts?.preserveRemoteOptimisticRecovery) {
    remoteOptimisticRecoveries.delete(key);
  }
  const withQuotes =
    draft.quotes && draft.quotes.length > 0
      ? {
          ...draft,
          text: prependLegacyQuotesToComposerDocument(draft.text, draft.quotes),
          quotes: [],
        }
      : draft;
  const intent = withQuotes.builtInSkillIntent
    ?? (opts?.silent ? drafts.get(key)?.builtInSkillIntent : undefined);
  const firstBlock = withQuotes.text?.content?.[0];
  const leadingText = firstBlock?.type === 'paragraph'
    ? (firstBlock.content ?? []).map((node) => node.type === 'text' ? node.text ?? '' : '\uFFFC').join('')
    : '';
  const { builtInSkillIntent: _previousIntent, ...withoutIntent } = withQuotes;
  const permissionModeOverride = withoutIntent.permissionModeOverride ?? drafts.get(key)?.permissionModeOverride;
  const previousText = drafts.get(key)?.text ?? null;
  const syncText = key === draftKey(sessionId) && isHostComposerDraftBridgeAvailable();
  const emptyEditor = syncText && !previousText && withoutIntent.text?.type === 'doc' && (!firstBlock ||
    (firstBlock.type === 'paragraph' && !firstBlock.content?.length && withoutIntent.text.content?.length === 1));
  const normalized = emptyEditor ? { ...withoutIntent, text: null } : withoutIntent;
  const nextDraft = permissionModeOverride === undefined ? normalized : { ...normalized, permissionModeOverride };
  const textChanged = syncText && JSON.stringify(previousText) !== JSON.stringify(nextDraft.text ?? null);
  if (textChanged) {
    syncBridge.stageLocalTextEdit(sessionId, nextDraft.text ?? null);
  }
  storeDraft(key, intent && leadingSlashInvocation(leadingText)?.name === intent.commandName
    ? { ...nextDraft, builtInSkillIntent: intent }
    : nextDraft);
  if (!opts?.silent) {
    const set = listeners.get(key);
    if (set)
      for (const fn of set) {
        try {
          fn('local');
        } catch (err) {
          log.warn('listener threw:', err);
        }
      }
  }
  recomputeDraftPresence(sessionId, key);
  syncDraftUrlsToMain();
  schedulePersistDraft(sessionId, key, textChanged);
}

export function clearDraft(
  sessionId: string,
  opts?: { reason?: ComposerDraftClearReason },
): void {
  const key = draftKey(sessionId);
  clearNewTaskWorkerTeamDraftMemory(sessionId);
  clearComposerDraftEntry(sessionId, key, opts?.reason);
}

function clearComposerDraftEntry(
  sessionId: string,
  key: string,
  reason?: ComposerDraftClearReason,
): void {
  cancelPendingDraftAttachments(sessionId);
  deleteStoredDraft(key);
  voiceDictatedDraftKeys.delete(key);
  remoteOptimisticRecoveries.delete(key);
  dropPersistedDraft(sessionId, key, reason);
  recomputeDraftPresence(sessionId);
  syncDraftUrlsToMain();
}

export function discardDraft(
  sessionId: string,
  opts?: { reason?: ComposerDraftClearReason },
): void {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  if (draft) cleanupStagedChatAttachmentFiles(draft.attachments);
  draftDiscardGenerations.set(key, (draftDiscardGenerations.get(key) ?? 0) + 1);
  clearDraftAndNotify(sessionId, opts);
}

export function discardDraftTree(sessionId: string): void {
  const root = draftKey(sessionId);
  const keys = new Set([root, ...drafts.keys(), ...draftDiscardGenerations.keys(), ...listeners.keys()]);
  for (const key of keys) {
    if (key === root || key.startsWith(`${root}:`)) discardDraft(key.slice(ownerPrefix().length), { reason: 'deleted' });
  }
}

export function clearDraftAndNotify(
  sessionId: string,
  opts?: { reason?: ComposerDraftClearReason },
): void {
  const key = draftKey(sessionId);
  clearNewTaskWorkerTeamDraftMemory(sessionId);
  cancelPendingDraftAttachments(sessionId);
  const set = listeners.get(key);
  if (set && set.size > 0) {
    storeDraft(key, { text: null, attachments: [] });
    for (const fn of set) {
      try {
        fn('clear');
      } catch (err) {
        log.warn('clearDraftAndNotify listener threw:', err);
      }
    }
  }
  deleteStoredDraft(key);
  voiceDictatedDraftKeys.delete(key);
  remoteOptimisticRecoveries.delete(key);
  dropPersistedDraft(sessionId, key, opts?.reason ?? 'manual');
  recomputeDraftPresence(sessionId);
  syncDraftUrlsToMain();
}

const REMOTE_MATERIALIZATION_KEYS = [
  'remoteTargetDeviceId',
  'remoteMediaUrl',
  'remoteStagedPath',
  'remoteMaterializedSourceUrl',
  'remoteMaterializedSourcePath',
] as const;
const remoteMaterializationKeySet: ReadonlySet<keyof AttachedFile> = new Set(REMOTE_MATERIALIZATION_KEYS);

function existsOnlyOnRemoteDevice(file: AttachedFile): boolean {
  if (!file.remoteTargetDeviceId) return false;
  if (file.url) return isRemoteMediaUrl(file.url);
  return !file.path || file.path === file.remoteStagedPath;
}

function withoutRemoteMaterialization(file: AttachedFile): AttachedFile {
  if (!REMOTE_MATERIALIZATION_KEYS.some(key => key in file)) return file;
  const next = { ...file };
  for (const key of REMOTE_MATERIALIZATION_KEYS) delete next[key];
  return next;
}

export function isSameAttachmentPluginInput(original: AttachedFile, current: AttachedFile): boolean {
  if (original === current) return true;
  if (original.id !== current.id) return false;
  const keys = [...Object.keys(original), ...Object.keys(current)] as (keyof AttachedFile)[];
  return keys.every(key => remoteMaterializationKeySet.has(key) || original[key] === current[key]);
}

export function trackPendingDraftAttachment(sessionId: string) {
  const pending = { sessionId };
  pendingDraftAttachments.add(pending);
  return {
    destination: () => pendingDraftAttachments.has(pending) ? pending.sessionId : undefined,
    release: () => {
      if (pendingDraftAttachments.delete(pending) && !hasPendingDraftAttachments(pending.sessionId)) imageBudget.request();
    },
  };
}

export function hasPendingDraftAttachments(sessionId: string): boolean {
  for (const pending of pendingDraftAttachments) {
    if (pending.sessionId === sessionId) return true;
  }
  return false;
}

export function cancelPendingDraftAttachments(sessionId: string): void {
  let released = false;
  for (const pending of pendingDraftAttachments) {
    if (pending.sessionId === sessionId) released = pendingDraftAttachments.delete(pending);
  }
  if (released) imageBudget.request();
}

export function holdDraftInlineImages(sessionId: string): () => void {
  const key = draftKey(sessionId);
  inlineImageHolds.set(key, (inlineImageHolds.get(key) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = (inlineImageHolds.get(key) ?? 1) - 1;
    if (remaining > 0) inlineImageHolds.set(key, remaining);
    else {
      inlineImageHolds.delete(key);
      imageBudget.request();
    }
  };
}

export function moveDraftToSession(
  fromSessionId: string,
  toSessionId: string,
  liveText: JSONContent | null,
): boolean {
  const fromKey = draftKey(fromSessionId);
  const toKey = draftKey(toSessionId);
  if (fromKey === toKey || remoteOptimisticRecoveries.has(fromKey)) return false;
  if (hasPendingDraftAttachments(fromSessionId)) {
    for (const pending of pendingDraftAttachments) {
      if (pending.sessionId === fromSessionId) pending.sessionId = toSessionId;
    }
    imageBudget.request();
  }
  const source = drafts.get(fromKey);
  const movedBlocks = normalizedDraftBlocks(liveText);
  const sourceAttachments = source?.attachments ?? [];
  const movedAttachments = sourceAttachments.filter((file) => !existsOnlyOnRemoteDevice(file));
  const strandedAttachments = sourceAttachments.filter(existsOnlyOnRemoteDevice);
  const movedComments = source?.browserComments ?? [];
  if (movedBlocks.length === 0 && movedAttachments.length === 0 && movedComments.length === 0) {
    return false;
  }

  const target = drafts.get(toKey);
  const targetBlocks = normalizedDraftBlocks(target?.text);
  const blocks = [...targetBlocks, ...movedBlocks];
  const intent = targetBlocks.length === 0 ? source?.builtInSkillIntent : target?.builtInSkillIntent;
  const pendingGhostId = target?.pendingGhostId ?? source?.pendingGhostId;
  const movedSuggestion = composerSuggestionPrefixes.get(fromKey);
  if (targetBlocks.length === 0 && movedSuggestion) {
    composerSuggestionPrefixes.set(toKey, movedSuggestion);
  }
  saveDraftAtKey(
    toSessionId,
    toKey,
    {
      text: blocks.length > 0 ? { type: 'doc', content: blocks } : null,
      attachments: [
        ...(target?.attachments ?? []),
        ...movedAttachments.map(file => {
          const moved = withoutRemoteMaterialization(file);
          return target?.attachments.some(item => item.id === moved.id) ? { ...moved, id: crypto.randomUUID() } : moved;
        }),
      ],
      browserComments: [...(target?.browserComments ?? []), ...movedComments],
      ...(intent ? { builtInSkillIntent: intent } : {}),
      ...(pendingGhostId ? { pendingGhostId } : {}),
    },
    { silent: true },
  );
  if (movedBlocks.length > 0 && voiceDictatedDraftKeys.has(fromKey)) {
    voiceDictatedDraftKeys.add(toKey);
  }

  if (strandedAttachments.length > 0) {
    voiceDictatedDraftKeys.delete(fromKey);
    saveDraftAtKey(
      fromSessionId,
      fromKey,
      { text: null, attachments: strandedAttachments },
      { silent: true },
    );
    return true;
  }
  const sourceHostIsRemote =
    parseRemoteNewMakerDraftKey(fromSessionId) !== null ||
    remoteSessionDeviceResolver?.(fromSessionId) != null;
  clearComposerDraftEntry(
    fromSessionId,
    fromKey,
    movedAttachments.length > 0 && !sourceHostIsRemote ? 'sent' : 'manual',
  );
  if (source?.permissionModeOverride !== undefined) {
    setDraftPermissionOverride(fromSessionId, source.permissionModeOverride);
  }
  return true;
}

const voiceDictatedDraftKeys = new Set<string>();
const composerSuggestionPrefixes = new Map<string, readonly string[]>();
const composerSuggestionSnapshots = new WeakMap<JSONContent, { key: string; prefix: readonly string[] }>();

function rememberComposerSuggestionPrefix(key: string, prefix: readonly string[], text: JSONContent): void {
  composerSuggestionPrefixes.set(key, prefix);
  composerSuggestionSnapshots.set(text, { key, prefix });
}

function suggestionMatchesDraft(prefix: readonly string[], text: JSONContent): boolean {
  const blocks = normalizedDraftBlocks(text);
  return prefix.every((block, index) =>
    blocks[index] && block === composerSuggestionBlockKey(blocks[index])
  );
}

function composerSuggestionBlockKey(block: JSONContent): string {
  if (block.type === 'orderedList') {
    return JSON.stringify({ ...block, attrs: { start: 1, marker: '.', separator: ' ', ...block.attrs } });
  }
  if (block.type === 'bulletList') {
    return JSON.stringify({ type: block.type, attrs: { marker: '-', separator: ' ', ...block.attrs }, content: block.content });
  }
  return JSON.stringify(block);
}

export function getComposerSuggestionPrefixLength(sessionId: string): number {
  return composerSuggestionPrefixes.get(draftKey(sessionId))?.length ?? 0;
}

export function captureComposerSuggestionRecovery(sessionId: string): ComposerSuggestionRecovery | undefined {
  const prefix = composerSuggestionPrefixes.get(draftKey(sessionId));
  return prefix ? { ownerScope: ownerPrefix(), prefix } : undefined;
}

export function setComposerSuggestionPrefix(sessionId: string, blocks: readonly JSONContent[]): void {
  const key = draftKey(sessionId);
  const text = drafts.get(key)?.text;
  if (text && blocks.length > 0) rememberComposerSuggestionPrefix(key, blocks.map(composerSuggestionBlockKey), text);
}

export function invalidateEditedComposerSuggestion(
  sessionId: string,
  before: ProseMirrorNode,
  after: ProseMirrorNode,
): void {
  const key = draftKey(sessionId);
  const suggestion = composerSuggestionPrefixes.get(key);
  if (suggestion && !suggestion.every((_, index) => {
    const previous = before.maybeChild(index);
    const current = after.maybeChild(index);
    return previous && current && previous.eq(current);
  })) {
    composerSuggestionPrefixes.delete(key);
    const text = drafts.get(key)?.text;
    if (text) composerSuggestionSnapshots.delete(text);
  }
}

export function markComposerVoiceDictation(sessionId: string | undefined): void {
  if (sessionId) voiceDictatedDraftKeys.add(draftKey(sessionId));
}

export function hasComposerVoiceDictation(sessionId: string | undefined): boolean {
  return !!sessionId && voiceDictatedDraftKeys.has(draftKey(sessionId));
}

export function clearComposerVoiceDictation(sessionId: string | undefined): void {
  if (sessionId) voiceDictatedDraftKeys.delete(draftKey(sessionId));
}

function normalizedDraftBlocks(document: JSONContent | null | undefined): JSONContent[] {
  if (!tiptapDocHasContent(document)) return [];
  const normalized = normalizeComposerDocumentJSON(document!);
  return normalized.type === 'doc' && Array.isArray(normalized.content) ? normalized.content : [];
}

function startsWithJsonBlocks(current: readonly JSONContent[], prefix: readonly JSONContent[]) {
  if (prefix.length > current.length) return false;
  return prefix.every((block, index) => JSON.stringify(current[index]) === JSON.stringify(block));
}

function startsWithIds(current: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length > current.length) return false;
  return prefix.every((id, index) => current[index] === id);
}

export function captureRemoteOptimisticRecoveryCheckpoint(
  sessionId: string,
): RemoteOptimisticRecoveryCheckpoint {
  const recovery = remoteOptimisticRecoveries.get(draftKey(sessionId));
  return {
    revision: recovery?.revision ?? 0,
    textPrefix: [...(recovery?.textPrefix ?? [])],
  };
}

export function getOrCreateRemoteOptimisticTransitionCheckpoint(
  current: RemoteOptimisticTransitionCheckpoint | null,
  storageKey: string,
): RemoteOptimisticTransitionCheckpoint {
  if (current?.storageKey === storageKey) return current;
  return {
    storageKey,
    checkpoint: captureRemoteOptimisticRecoveryCheckpoint(storageKey),
  };
}

export function saveComposerTextAfterAsyncTransition(
  sessionId: string,
  liveText: JSONContent | null,
  checkpoint: RemoteOptimisticRecoveryCheckpoint,
): void {
  const key = draftKey(sessionId);
  const recovery = remoteOptimisticRecoveries.get(key);
  let text = liveText;
  if (recovery && recovery.revision !== checkpoint.revision) {
    const liveBlocks = normalizedDraftBlocks(liveText);
    if (startsWithJsonBlocks(liveBlocks, recovery.textPrefix)) {
      text = {
        type: 'doc',
        content:
          liveBlocks.length > recovery.textPrefix.length
            ? liveBlocks
            : [...liveBlocks, { type: 'paragraph' }],
      };
    } else {
      const liveTail = startsWithJsonBlocks(liveBlocks, checkpoint.textPrefix)
        ? liveBlocks.slice(checkpoint.textPrefix.length)
        : liveBlocks;
      text = {
        type: 'doc',
        content: [
          ...recovery.textPrefix,
          ...(liveTail.length > 0 ? liveTail : [{ type: 'paragraph' }]),
        ],
      };
    }
  }

  const existing = drafts.get(key);
  saveDraft(
    sessionId,
    {
      text,
      attachments: existing?.attachments ?? [],
      quotes: existing?.quotes ?? [],
      browserComments: existing?.browserComments ?? [],
      ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
      ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
    },
    { silent: true, preserveRemoteOptimisticRecovery: true },
  );
}

export function restoreRemoteOptimisticDraft(
  sessionId: string,
  fragment: RemoteOptimisticDraftFragment,
  currentOverride?: RemoteOptimisticDraftSnapshot,
  opts?: { recoveryBatch?: object; textAfterCurrent?: boolean },
): ComposerDraft {
  const key = draftKey(sessionId);
  const existing = drafts.get(key);
  let batchSnapshots: Map<string, RemoteOptimisticDraftSnapshot> | undefined;
  if (opts?.recoveryBatch) {
    batchSnapshots = remoteOptimisticRecoveryBatchSnapshots.get(opts.recoveryBatch);
    if (!batchSnapshots) {
      batchSnapshots = new Map<string, RemoteOptimisticDraftSnapshot>();
      remoteOptimisticRecoveryBatchSnapshots.set(opts.recoveryBatch, batchSnapshots);
    }
  }
  const effectiveOverride = batchSnapshots?.get(key) ?? currentOverride;
  const currentText = effectiveOverride
    ? effectiveOverride.text
    : prependLegacyQuotesToComposerDocument(existing?.text ?? null, existing?.quotes ?? []);
  const currentAttachments = [...(effectiveOverride?.attachments ?? existing?.attachments ?? [])];
  const currentComments = [
    ...(effectiveOverride?.browserComments ?? existing?.browserComments ?? []),
  ];
  const baseDraft: ComposerDraft = {
    builtInSkillIntent: effectiveOverride?.builtInSkillIntent ?? existing?.builtInSkillIntent,
    text: currentText,
    attachments: currentAttachments,
    quotes: [],
    browserComments: currentComments,
    ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
    ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
  };
  const rememberBatchSnapshot = (draft: ComposerDraft): void => {
    batchSnapshots?.set(key, {
      builtInSkillIntent: draft.builtInSkillIntent,
      text: draft.text,
      attachments: draft.attachments,
      browserComments: draft.browserComments ?? [],
    });
  };

  let recovery = remoteOptimisticRecoveries.get(key);
  if (!recovery) {
    recovery = {
      revision: 0,
      seenClientIds: new Set<string>(),
      textPrefix: [],
      attachmentPrefixIds: [],
      commentPrefixIds: [],
    };
    remoteOptimisticRecoveries.set(key, recovery);
  }
  if (recovery.seenClientIds.has(fragment.clientId)) {
    rememberBatchSnapshot(baseDraft);
    return baseDraft;
  }

  const currentBlocks = normalizedDraftBlocks(currentText);
  const attachmentIds = currentAttachments.map((file) => file.id);
  const commentIds = currentComments.map((comment) => comment.id);
  if (!startsWithJsonBlocks(currentBlocks, recovery.textPrefix)) recovery.textPrefix = [];
  if (!startsWithIds(attachmentIds, recovery.attachmentPrefixIds)) {
    recovery.attachmentPrefixIds = [];
  }
  if (!startsWithIds(commentIds, recovery.commentPrefixIds)) recovery.commentPrefixIds = [];

  let restoredText = currentText;
  let restoredIntent = baseDraft.builtInSkillIntent;
  if (opts?.textAfterCurrent && tiptapDocHasContent(fragment.text) && tiptapDocHasContent(currentText)) {
    restoredText = insertComposerDocumentForRestore(currentText!, fragment.text!).document;
  } else if (tiptapDocHasContent(fragment.text)) {
    if (recovery.textPrefix.length === 0) restoredIntent = fragment.builtInSkillIntent;
    const insertion = insertComposerDocumentForRestore(
      fragment.text!,
      currentText ?? { type: 'doc', content: [] },
      recovery.textPrefix.length,
    );
    restoredText = insertion.document;
    if (recovery.textPrefix.length === 0 && insertion.insertedBlocks.length > 0) {
      composerSuggestionPrefixes.delete(key);
      const suggestion = fragment.suggestionRecovery;
      if (suggestion?.ownerScope === ownerPrefix() &&
          suggestionMatchesDraft(suggestion.prefix, fragment.text!)) {
        rememberComposerSuggestionPrefix(key, suggestion.prefix, restoredText);
      }
    }
    recovery.textPrefix.push(...insertion.insertedBlocks);
  }

  const restoredAttachments = [...currentAttachments];
  const attachmentIdSet = new Set(restoredAttachments.map((file) => file.id));
  const insertedAttachments = fragment.attachments.filter((file) => {
    if (attachmentIdSet.has(file.id)) return false;
    attachmentIdSet.add(file.id);
    return true;
  });
  restoredAttachments.splice(recovery.attachmentPrefixIds.length, 0, ...insertedAttachments);
  recovery.attachmentPrefixIds.push(...insertedAttachments.map((file) => file.id));

  const restoredComments = [...currentComments];
  const commentIdSet = new Set(restoredComments.map((comment) => comment.id));
  const insertedComments = fragment.browserComments.filter((comment) => {
    if (commentIdSet.has(comment.id)) return false;
    commentIdSet.add(comment.id);
    return true;
  });
  restoredComments.splice(recovery.commentPrefixIds.length, 0, ...insertedComments);
  recovery.commentPrefixIds.push(...insertedComments.map((comment) => comment.id));
  recovery.seenClientIds.add(fragment.clientId);
  recovery.revision += 1;

  const restored: ComposerDraft = {
    ...baseDraft,
    builtInSkillIntent: restoredIntent,
    text: restoredText,
    attachments: restoredAttachments,
    browserComments: restoredComments,
  };
  saveDraft(sessionId, restored, {
    silent: effectiveOverride !== undefined,
    preserveRemoteOptimisticRecovery: true,
  });
  if (fragment.voiceDictation && tiptapDocHasContent(fragment.text)) voiceDictatedDraftKeys.add(key);
  const saved = drafts.get(key) ?? restored;
  rememberBatchSnapshot(saved);
  return saved;
}

export function getAllDraftAttachmentUrls(): string[] {
  const urls = new Set<string>([...remoteOptimisticAttachmentUrls, ...botGroupOutboxAttachmentUrls, ...botGroupThreadAttachmentUrls]);
  for (const draft of drafts.values()) {
    for (const att of draft.attachments) {
      if (att.url) urls.add(att.url);
      if (att.annotationSourceUrl) urls.add(att.annotationSourceUrl);
    }
    for (const comment of draft.browserComments ?? []) {
      if (comment.screenshot?.url) urls.add(comment.screenshot.url);
      if (comment.screenshot?.annotationSourceUrl) {
        urls.add(comment.screenshot.annotationSourceUrl);
      }
    }
  }
  return [...urls];
}

export function setRemoteOptimisticAttachmentUrls(urls: readonly string[]): void {
  const next = [...new Set(urls)].sort();
  if (
    next.length === remoteOptimisticAttachmentUrls.length &&
    next.every((url, index) => url === remoteOptimisticAttachmentUrls[index])
  ) {
    return;
  }
  remoteOptimisticAttachmentUrls = next;
  syncDraftUrlsToMain();
}

function stagedPaths(files: readonly AttachedFile[]) {
  const paths = new Set<string>();
  for (const file of files) {
    for (const value of [file.path, file.remoteStagedPath]) {
      if (value?.endsWith('.bin')) paths.add(value);
    }
  }
  return [...paths].sort();
}

function unchanged(next: string[], previous: string[]) {
  return next.length === previous.length && next.every((value, i) => value === previous[i]);
}

export function setBotGroupOutboxAttachmentUrls(urls: readonly string[], files: readonly AttachedFile[] = []): void {
  const next = [...new Set(urls)].sort();
  const stages = stagedPaths(files);
  if (unchanged(next, botGroupOutboxAttachmentUrls) && unchanged(stages, outboxStages)) return;
  botGroupOutboxAttachmentUrls = next;
  outboxStages = stages;
  syncDraftUrlsToMain();
}

export function setBotGroupThreadAttachmentUrls(urls: readonly string[], files: readonly AttachedFile[] = []): void {
  const next = [...new Set(urls)].sort();
  const stages = stagedPaths(files);
  if (unchanged(next, botGroupThreadAttachmentUrls) && unchanged(stages, threadStages)) return;
  botGroupThreadAttachmentUrls = next;
  threadStages = stages;
  syncDraftUrlsToMain();
}

let lastReportedDraftUrlsKey: string | null = null;
function syncDraftUrlsToMain(): void {
  try {
    const urls = getAllDraftAttachmentUrls();
    if (window.electronAPI?.hostClientMode) {
      const stages = new Set([...outboxStages, ...threadStages]);
      for (const draft of drafts.values()) {
        for (const file of stagedPaths(draft.attachments)) stages.add(file);
      }
      for (const file of stages) urls.push(file);
      if (urls.length > 1000 || new TextEncoder().encode(JSON.stringify(urls)).length > 200_000) urls.splice(0, urls.length, 'attachment-inventory:incomplete');
    }
    const key = JSON.stringify(urls);
    if (key === lastReportedDraftUrlsKey) return;
    lastReportedDraftUrlsKey = key;
    window.electronAPI?.cindyMediaStorage?.reportDraftUrls?.(urls);
  } catch (err) {
    log.warn('draft url report failed:', err);
  }
}

export function appendQuoteToDraft(sessionId: string, quote: ChatQuote): void {
  const existing = getDraft(sessionId);
  const currentDocument = prependLegacyQuotesToComposerDocument(
    existing?.text,
    existing?.quotes ?? [],
  );
  saveDraft(
    sessionId,
    {
      ...existing,
      text: appendQuoteToComposerDocument(currentDocument, quote),
      attachments: existing?.attachments ?? [],
      quotes: [],
      browserComments: existing?.browserComments ?? [],
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}

export function appendBrowserCommentToDraft(
  sessionId: string,
  item: BrowserCommentDraftItem,
): void {
  const existing = getDraft(sessionId);
  saveDraft(
    sessionId,
    {
      ...existing,
      text: existing?.text ?? null,
      attachments: existing?.attachments ?? [],
      quotes: existing?.quotes ?? [],
      browserComments: [...(existing?.browserComments ?? []), item],
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}

export function resetComposerDraftSyncForTest(): void {
  syncBridge.resetForTest();
  hydratedOwnerPrefixes.clear();
  activeHydrationPromise = null;
  activeHydrationPrefix = null;
  persistedTextSnapshots.clear();
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  for (const key of drafts.keys()) deleteStoredDraft(key);
  pendingDraftAttachments.clear();
  inlineImageHolds.clear();
  presenceCache.clear();
}

export function plainTextToTiptapDoc(text: string): JSONContent {
  return plainTextToComposerDocument(text);
}

function applyQuickStartPillMark(node: JSONContent): JSONContent {
  if (node.type === 'text') {
    return {
      ...node,
      marks: [...(node.marks ?? []), { type: 'quickStartPill' }],
    };
  }
  if (Array.isArray(node.content)) {
    return { ...node, content: node.content.map(applyQuickStartPillMark) };
  }
  return node;
}

export function quickStartTextToTiptapDoc(text: string): JSONContent {
  const normalized = plainTextToComposerDocument(text);
  return applyQuickStartPillMark(normalized);
}

export function subscribeDraft(sessionId: string, handler: DraftChangeListener): () => void {
  const key = draftKey(sessionId);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(handler);
  return () => {
    const s = listeners.get(key);
    if (!s) return;
    s.delete(handler);
    if (s.size === 0) {
      listeners.delete(key);
      imageBudget.request();
    }
  };
}

if (typeof window !== 'undefined') syncDraftUrlsToMain();
