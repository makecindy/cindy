import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import type { ComposerFileMentionPayload } from '@/lib/composerMentionDrag';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety';
import { readPluginUiEntries } from '@/cindy-brain/PluginUiContributions';
import { processPluginUiAttachment } from '@/cindy-brain/pluginUiAttachments';
import { assertPluginUiDraftWritable } from '@/cindy-brain/pluginUiContext';
import { insertComposerDocumentForRestore, plainTextToComposerDocument } from '@/lib/composerListDocument';

const log = createLogger('UseAttachments');
import {
  validateFiles,
  categorizeFile,
  categorizeByFilename,
  extractExt,
  getMimeType,
  type AttachedFile,
  type AttachedFileInput,
} from '@/lib/fileTypes';
import { isAudioOnlyWebm, WEBM_HEADER_PEEK_BYTES } from '@cindy/maker-shared/webm-audio';
import { inferFileType, base64ToUint8Array, PEEK_BYTES } from '@/lib/fileTypeInference';
import {
  captureDraftDiscardToken,
  getDraft as getComposerDraft,
  flushDraft,
  hasDraftAfterPendingSaves,
  hasPendingDraftAttachments,
  isDraftDiscardTokenCurrent,
  isSameAttachmentPluginInput,
  saveDraft as saveComposerDraft,
  subscribeDraft as subscribeComposerDraft,
  subscribeDraftContent,
  syncDraftAttachments,
  trackPendingDraftAttachment,
  type ComposerDraftDiscardToken,
} from '@/lib/composerDraftStore';
import { resolveClipboardImageBytes } from '@/lib/clipboardImage';
import { cleanupStagedChatAttachmentFiles } from '@/lib/chatAttachmentStageCleanup';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const ATTACHMENT_RECOVERY_ERROR_CODES = new Set([
  'EACCES',
  'EBUSY',
  'EDQUOT',
  'EEXIST',
  'EINVAL',
  'EIO',
  'ELOOP',
  'EMFILE',
  'ENAMETOOLONG',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EROFS',
  'SQLITE_BUSY',
  'SQLITE_CANTOPEN',
  'SQLITE_CONSTRAINT',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_LOCKED',
  'SQLITE_READONLY',
]);

const RECOVERY_ERROR_CODE_RE =
  /^(?:Error invoking remote method '[^']+': )?(?:[A-Za-z]*Error: )?(E[A-Z0-9_]+|SQLITE_[A-Z0-9_]+)(?:$|:|\s)/;

function safeAttachmentRecoveryErrorCode(err: unknown): string {
  let current: unknown = err;
  for (let depth = 0; depth <= 4 && current !== null && typeof current === 'object'; depth += 1) {
    const ipcCode = extractIpcError(current)?.code;
    if (ipcCode) return ipcCode;
    const { code, errno, name, message, cause } = current as {
      code?: unknown;
      errno?: unknown;
      name?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof code === 'string' && ATTACHMENT_RECOVERY_ERROR_CODES.has(code)) return code;
    if (typeof errno === 'string' && ATTACHMENT_RECOVERY_ERROR_CODES.has(errno)) return errno;
    if (name === 'InvalidCharacterError') return 'INVALID_CHARACTER';
    if (typeof message === 'string') {
      const matched = RECOVERY_ERROR_CODE_RE.exec(message)?.[1];
      if (matched && ATTACHMENT_RECOVERY_ERROR_CODES.has(matched)) return matched;
    }
    current = cause;
  }
  return 'UNKNOWN';
}

export interface AttachmentRejection {
  id: string;
  message: string;
}

export type PendingFolder = string | { path: string; source: 'task' } | { path: string; source: 'local'; file: File };

type AddFolderPath = (folderPath: string, source?: 'task' | File) => void;

export interface UseAttachmentsReturn {
  attachments: AttachedFile[];
  pendingFiles?: readonly PendingImage[];
  pendingImages?: readonly PendingImage[];
  hasAttachments: boolean;
  addFiles: (fileList: FileList | readonly File[], options?: { onBeforeCommit?: () => void }) => Promise<void>;
  captureFilePicker: () => (files: readonly File[]) => Promise<void>;
  settleFilePickerDraft: (draftKey: string, sessionId: string) => boolean;
  getAttachmentsCount: () => number;
  addClipboardImage: (blob: Blob) => Promise<void>;
  rejections: AttachmentRejection[];
  dismissRejection: (id: string) => void;
  clearRejections: () => void;
  addFolderPath: AddFolderPath;
  captureFolderDrop: () => AddFolderPath;
  pendingFoldersVersion: number;
  consumePendingFolders: (storageKey: string | undefined) => PendingFolder[];
  addFileMention: (payload: ComposerFileMentionPayload) => void;
  pendingFileMentionsVersion: number;
  consumePendingFileMentions: (storageKey: string | undefined) => ComposerFileMentionPayload[];
  removeFile: (id: string) => void;
  updateFile: (id: string, patch: Partial<AttachedFile>) => void;
  discardFiles: () => void;
  restoreFiles: (files: readonly AttachedFile[]) => AttachedFile[];
  clearFiles: (options?: { keepPending?: boolean }) => void;
}

export interface PendingImage {
  id: string;
  name: string;
}

interface AttachmentDraftScope {
  storageKey: string | undefined;
  dataOwner: DataOwnerGeneration;
  discardToken: ComposerDraftDiscardToken | undefined;
}

interface QueuedReference<T> {
  origin: AttachmentDraftScope;
  value: T;
}

type AddedAttachmentSources = Uint8Array | ReadonlyMap<string, Blob>;

interface AttachmentOperationScope extends AttachmentDraftScope {
  sessionId: string | undefined;
}

interface TrackedAttachmentScope extends AttachmentOperationScope {
  pending: ReturnType<typeof trackPendingDraftAttachment> | undefined;
}

interface PendingFile extends PendingImage {
  scope: TrackedAttachmentScope;
  visible: boolean;
  cancelled: Promise<undefined>;
  cancel: () => void;
}

async function waitForFile<T>(file: PendingFile, request: Promise<T>, cleanup?: (value: T) => void) {
  const value = await Promise.race([request, file.cancelled]);
  if (value === undefined && cleanup) void request.then(cleanup, () => undefined);
  return value;
}

async function withAttachmentDestination(
  scope: AttachmentOperationScope,
  storageKey: string | undefined,
  run: (scope: TrackedAttachmentScope) => Promise<void>,
): Promise<void> {
  const pending = storageKey ? trackPendingDraftAttachment(storageKey) : undefined;
  try {
    await run({ ...scope, pending });
  } finally {
    pending?.release();
  }
}

function isSameAttachmentDraftScope(
  left: AttachmentDraftScope | undefined,
  right: AttachmentDraftScope,
): boolean {
  return (
    left !== undefined &&
    left.storageKey === right.storageKey &&
    left.dataOwner.dataOwnerId === right.dataOwner.dataOwnerId &&
    left.dataOwner.generation === right.dataOwner.generation &&
    left.discardToken?.ownerScopedKey === right.discardToken?.ownerScopedKey &&
    left.discardToken?.generation === right.discardToken?.generation
  );
}

function isAttachmentDraftScopeActive(scope: AttachmentDraftScope): boolean {
  return (
    isDataOwnerGenerationCurrent(scope.dataOwner) &&
    (scope.discardToken === undefined || isDraftDiscardTokenCurrent(scope.discardToken))
  );
}

function queueReference<T>(queue: { current: QueuedReference<T>[] }, origin: AttachmentDraftScope, value: T): void {
  queue.current = [...queue.current.filter((item) => isAttachmentDraftScopeActive(item.origin)), { origin, value }];
}

function takeReferences<T>(queue: { current: QueuedReference<T>[] }, storageKey: string | undefined): T[] {
  const active = queue.current.filter((item) => isAttachmentDraftScopeActive(item.origin));
  queue.current = active.filter((item) => item.origin.storageKey !== storageKey);
  return active.filter((item) => item.origin.storageKey === storageKey).map((item) => item.value);
}

function isSameAttachmentOperationScope(
  left: AttachmentOperationScope,
  right: AttachmentOperationScope,
): boolean {
  return left.sessionId === right.sessionId && isSameAttachmentDraftScope(left, right);
}

function mergeAttachmentsById(
  existing: readonly AttachedFile[],
  incoming: readonly AttachedFile[],
): AttachedFile[] {
  const knownIds = new Set(existing.map((file) => file.id));
  return [...existing, ...incoming.filter((file) => !knownIds.has(file.id))];
}

function haveSameAttachmentRefs(
  left: readonly AttachedFile[],
  right: readonly AttachedFile[],
): boolean {
  return left.length === right.length && left.every((file, index) => file === right[index]);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function cleanupRemovedCachedImage(file: Pick<AttachedFile, 'url'> | undefined): void {
  if (!file?.url?.startsWith('xdt-image://')) return;
  try {
    void window.electronAPI.cleanupCachedImages([file.url]).catch((err: unknown) => {
      log.warn('cleanup removed image failed:', err);
    });
  } catch (err) {
    log.warn('cleanup removed image failed:', err);
  }
}

export function useAttachments(sessionId?: string, draftKey?: string): UseAttachmentsReturn {
  const { t } = useTranslation();
  const [attachments, setAttachments] = useState<AttachedFile[]>([]);
  const pendingRef = useRef(new Map<string, PendingFile>());
  const [pending, setPending] = useState<readonly PendingFile[]>([]);
  const attachmentsRef = useRef<AttachedFile[]>(attachments);
  const committedAttachmentsRef = useRef<AttachedFile[]>(attachments);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const storageKey = draftKey ?? sessionId;
  const dataOwner = getDataOwnerGeneration();
  const discardToken = useMemo(
    () => (storageKey ? captureDraftDiscardToken(storageKey) : undefined),
    [dataOwner, storageKey],
  );
  const attachmentOperationScopeRef = useRef<AttachmentOperationScope>({
    sessionId,
    storageKey,
    dataOwner,
    discardToken,
  });
  attachmentOperationScopeRef.current = { sessionId, storageKey, dataOwner, discardToken };
  const restoredDraftScopeRef = useRef<AttachmentDraftScope | undefined>(undefined);

  const [rejections, setRejections] = useState<AttachmentRejection[]>([]);
  const pushRejections = useCallback((messages: string[]) => {
    if (messages.length === 0) return;
    setRejections((prev) => [
      ...prev,
      ...messages.map((message) => ({ id: crypto.randomUUID(), message })),
    ]);
  }, []);
  const dismissRejection = useCallback((id: string) => {
    setRejections((prev) => prev.filter((r) => r.id !== id));
  }, []);
  const clearRejections = useCallback(() => {
    setRejections([]);
  }, []);

  const appendAttachments = useCallback((items: readonly AttachedFile[]) => {
    if (items.length === 0) return;
    const knownIds = new Set(attachmentsRef.current.map((file) => file.id));
    attachmentsRef.current = [
      ...attachmentsRef.current,
      ...items.filter((file) => !knownIds.has(file.id)),
    ];
    setAttachments((prev) => {
      const prevIds = new Set(prev.map((file) => file.id));
      const next = [...prev, ...items.filter((file) => !prevIds.has(file.id))];
      attachmentsRef.current = next;
      return next;
    });
  }, []);

  if (committedAttachmentsRef.current !== attachments) {
    committedAttachmentsRef.current = attachments;
    attachmentsRef.current = attachments;
  }

  const isAttachmentOperationScopeCurrent = useCallback(
    (scope: AttachmentOperationScope): boolean =>
      mountedRef.current &&
      isAttachmentDraftScopeActive(scope) &&
      isSameAttachmentOperationScope(attachmentOperationScopeRef.current, scope),
    [],
  );

  const pushScopedRejections = useCallback(
    (scope: AttachmentOperationScope, messages: string[]) => {
      if (!isAttachmentOperationScopeCurrent(scope)) return;
      pushRejections(messages);
    },
    [isAttachmentOperationScopeCurrent, pushRejections],
  );

  const getAttachmentDestination = useCallback((scope: TrackedAttachmentScope) => {
    const storageKey = scope.pending?.destination();
    const active = isDataOwnerGenerationCurrent(scope.dataOwner) && (scope.pending ? storageKey !== undefined : isAttachmentDraftScopeActive(scope));
    const live = attachmentOperationScopeRef.current;
    const liveScope = active && mountedRef.current && live.storageKey === storageKey && isAttachmentDraftScopeActive(live) &&
      (storageKey === undefined ? isSameAttachmentOperationScope(live, scope) : isSameAttachmentDraftScope(restoredDraftScopeRef.current, live))
      ? live : undefined;
    return { storageKey, liveScope, active };
  }, []);

  const registerPendingFile = useCallback((scope: TrackedAttachmentScope, name: string, visible = true) => {
    const id = crypto.randomUUID();
    const { promise: cancelled, resolve } = Promise.withResolvers<undefined>();
    pendingRef.current.set(id, { id, name, scope, visible, cancelled, cancel: () => resolve(undefined) });
    return id;
  }, []);

  const finishImages = useCallback((scope?: TrackedAttachmentScope) => {
    let changed = false;
    for (const [id, image] of pendingRef.current) {
      if (scope ? image.scope === scope : getAttachmentDestination(image.scope).liveScope) {
        if (!scope) image.cancel();
        pendingRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) setPending([...pendingRef.current.values()]);
  }, [getAttachmentDestination]);

  const settleAttachmentsForScope = useCallback(
    (scope: TrackedAttachmentScope, items: readonly AttachedFile[], onBeforeCommit?: () => void) => {
      if (items.length === 0) return;
      const { storageKey: destination, liveScope, active } = getAttachmentDestination(scope);
      if (liveScope) {
        onBeforeCommit?.();
        appendAttachments(items);
        return { storageKey: destination };
      }
      if (!active || !destination) {
        for (const item of items) cleanupRemovedCachedImage(item);
        cleanupStagedChatAttachmentFiles(items);
        return;
      }
      const existing = getComposerDraft(destination);
      saveComposerDraft(
        destination,
        {
          ...existing,
          text: existing?.text ?? null,
          attachments: mergeAttachmentsById(existing?.attachments ?? [], items),
        },
        { silent: true, preserveRemoteOptimisticRecovery: true },
      );
      onBeforeCommit?.();
      return { storageKey: destination };
    },
    [appendAttachments, getAttachmentDestination],
  );

  const processAddedFiles = useCallback(async (scope: TrackedAttachmentScope, files: readonly AttachedFile[], sources: AddedAttachmentSources) => {
    const currentFiles = ({ storageKey, liveScope, active } = getAttachmentDestination(scope)) =>
      !active ? [] : liveScope ? attachmentsRef.current : storageKey ? getComposerDraft(storageKey)?.attachments ?? [] : [];
    for (const file of files) {
      const findCurrentFile = (items = currentFiles()) => items.find(item => isSameAttachmentPluginInput(file, item));
      const current = () => findCurrentFile() !== undefined;
      if (!current()) continue;
      const controller = new AbortController();
      const followedKeys = new Set<string>();
      const unsubscribes: Array<() => void> = [];
      const followDraft = () => {
        if (!scope.storageKey) return;
        for (const key of [scope.storageKey, getAttachmentDestination(scope).storageKey]) {
          if (!key || followedKeys.has(key)) continue;
          followedKeys.add(key);
          unsubscribes.push(subscribeDraftContent(key, () => { followDraft(); if (!current()) controller.abort(); }));
        }
      };
      followDraft();
      const stop = () => { for (const unsubscribe of unsubscribes) unsubscribe(); unsubscribes.length = 0; };
      let output: Awaited<ReturnType<typeof processPluginUiAttachment>> = null;
      let bytes: Uint8Array | undefined;
      try {
        output = await processPluginUiAttachment(file, scope.sessionId ?? null, controller.signal, async () => {
          if (!bytes) {
            const source = sources instanceof Uint8Array ? sources : sources.get(file.path);
            if (!source) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
            bytes = source instanceof Uint8Array ? source : new Uint8Array(await source.arrayBuffer());
          }
          return bytes;
        }, current);
        if (!output?.handled || !current()) continue;
        const replacements = (output.files ?? []).map(item => {
          const ext = extractExt(item.name);
          return { ...item, id: crypto.randomUUID(), ext, category: categorizeFile(ext) ?? 'file' } satisfies AttachedFile;
        });
        const destination = getAttachmentDestination(scope);
        const { storageKey: targetKey, liveScope } = destination;
        if (output.text && !targetKey) throw new Error('MCP_APP_DRAFT_UNAVAILABLE');
        if (targetKey) { flushDraft(targetKey); assertPluginUiDraftWritable(targetKey); }
        const items = currentFiles(destination);
        const currentFile = findCurrentFile(items);
        if (!currentFile || controller.signal.aborted) continue;
        const next = items.filter(item => item !== currentFile).concat(replacements);
        const draft = targetKey ? getComposerDraft(targetKey) : undefined;
        const text = output.text ? insertComposerDocumentForRestore(plainTextToComposerDocument(output.text),
          draft?.text ?? plainTextToComposerDocument(''), draft?.text?.content?.length ?? 0).document : draft?.text ?? null;
        stop();
        if (liveScope) { attachmentsRef.current = next; setAttachments(next); }
        if (targetKey) saveComposerDraft(targetKey, { ...draft, text, attachments: next });
        cleanupStagedChatAttachmentFiles([currentFile]);
        cleanupRemovedCachedImage(currentFile.cacheUrlShared ? undefined : currentFile);
        output = null;
      } catch {
        const { liveScope } = getAttachmentDestination(scope);
        if (liveScope && !controller.signal.aborted && current()) {
          pushScopedRejections(liveScope, [t('pluginUi.attachmentFailed', { name: file.name })]);
        }
      } finally {
        stop();
        if (output?.files) cleanupStagedChatAttachmentFiles(output.files);
      }
    }
  }, [getAttachmentDestination, pushScopedRejections, t]);

  const settleUserAddedAttachments = useCallback((scope: TrackedAttachmentScope, files: readonly AttachedFile[], sources?: AddedAttachmentSources, onBeforeCommit?: () => void) => {
    const destination = settleAttachmentsForScope(scope, files, onBeforeCommit);
    if (destination && sources && readPluginUiEntries('composer.attachment').length) {
      void withAttachmentDestination(scope, destination.storageKey, tracked => processAddedFiles(tracked, files, sources));
    }
  }, [settleAttachmentsForScope, processAddedFiles]);

  useEffect(() => {
    if (!isDataOwnerGenerationCurrent(dataOwner)) return;
    const draftScope: AttachmentDraftScope = { storageKey, dataOwner, discardToken };
    if (storageKey === undefined) {
      restoredDraftScopeRef.current = draftScope;
      return;
    }
    const previousScope = restoredDraftScopeRef.current;
    const draftScopeChanged = !isSameAttachmentDraftScope(previousScope, draftScope);

    if (previousScope !== undefined && draftScopeChanged) {
      setRejections([]);
    }

    const restored = getComposerDraft(storageKey);
    if (restored?.attachments && restored.attachments.length > 0) {
      attachmentsRef.current = restored.attachments;
      setAttachments(attachmentsRef.current);
    } else if (previousScope !== undefined && draftScopeChanged) {
      attachmentsRef.current = [];
      setAttachments(attachmentsRef.current);
    }

    restoredDraftScopeRef.current = draftScope;

    return () => {
      if (!isAttachmentDraftScopeActive(draftScope)) return;
      const existing = getComposerDraft(storageKey);
      if (!existing && attachmentsRef.current.length === 0) return;
      if (existing && haveSameAttachmentRefs(existing.attachments, attachmentsRef.current)) return;
      saveComposerDraft(
        storageKey,
        {
          text: existing?.text ?? null,
          attachments: attachmentsRef.current,
          quotes: existing?.quotes ?? [],
          botGroupQuote: existing?.botGroupQuote,
          botGroupSelectionQuotes: existing?.botGroupSelectionQuotes,
          botGroupMentions: existing?.botGroupMentions,
          browserComments: existing?.browserComments ?? [],
          ...(existing?.botGroupEdit ? { botGroupEdit: existing.botGroupEdit } : {}),
          ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
          ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
        },
        { silent: true },
      );
    };
  }, [dataOwner, storageKey]);

  useEffect(() => {
    if (storageKey === undefined || !isDataOwnerGenerationCurrent(dataOwner)) return;
    let observed = getComposerDraft(storageKey)?.attachments ?? [];
    const refresh = (external: boolean) => {
      if (!isDataOwnerGenerationCurrent(dataOwner)) return;
      const draft = getComposerDraft(storageKey);
      const next = draft?.attachments ?? [];
      const unchanged = haveSameAttachmentRefs(next, observed);
      observed = next;
      if (!external && unchanged) return;
      if (next === attachmentsRef.current || haveSameAttachmentRefs(next, attachmentsRef.current)) {
        return;
      }
      attachmentsRef.current = next;
      setAttachments(next);
    };
    const unsubscribeExternal = subscribeComposerDraft(storageKey, () => refresh(true));
    const unsubscribeContent = subscribeDraftContent(storageKey, () => refresh(false));
    if (observed.length > 0 && isAttachmentDraftScopeActive({ storageKey, dataOwner, discardToken })) {
      syncDraftAttachments(storageKey);
    }
    return () => { unsubscribeExternal(); unsubscribeContent(); };
  }, [dataOwner, discardToken, storageKey]);

  const lastSyncedDraftScopeRef = useRef<AttachmentDraftScope | undefined>(undefined);
  useEffect(() => {
    if (storageKey === undefined || !isDataOwnerGenerationCurrent(dataOwner)) return;
    const draftScope: AttachmentDraftScope = { storageKey, dataOwner, discardToken };
    if (!isAttachmentDraftScopeActive(draftScope)) return;
    if (!isSameAttachmentDraftScope(lastSyncedDraftScopeRef.current, draftScope)) {
      lastSyncedDraftScopeRef.current = draftScope;
      return;
    }
    if (attachments !== attachmentsRef.current) return;
    const existing = getComposerDraft(storageKey);
    if (!existing && attachments.length === 0) return;
    if (existing && haveSameAttachmentRefs(existing.attachments, attachments)) return;
    saveComposerDraft(
      storageKey,
      {
        text: existing?.text ?? null,
        attachments,
        quotes: existing?.quotes ?? [],
        botGroupQuote: existing?.botGroupQuote,
        botGroupSelectionQuotes: existing?.botGroupSelectionQuotes,
        botGroupMentions: existing?.botGroupMentions,
        browserComments: existing?.browserComments ?? [],
        ...(existing?.botGroupEdit ? { botGroupEdit: existing.botGroupEdit } : {}),
        ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
        ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
      },
      { silent: true },
    );
  }, [attachments, dataOwner, storageKey]);

  const committedStorageKeyRef = useRef(storageKey);
  useLayoutEffect(() => { committedStorageKeyRef.current = storageKey; }, [storageKey]);
  const referenceOriginsRef = useRef(new Map<string | undefined, AttachmentDraftScope>());
  const captureReferenceOrigin = useCallback((): AttachmentDraftScope => {
    const originKey = committedStorageKeyRef.current;
    const known = referenceOriginsRef.current.get(originKey);
    if (known && isAttachmentDraftScopeActive(known)) return known;
    const origin: AttachmentDraftScope = {
      storageKey: originKey,
      dataOwner: getDataOwnerGeneration(),
      discardToken: originKey ? captureDraftDiscardToken(originKey) : undefined,
    };
    referenceOriginsRef.current.set(originKey, origin);
    return origin;
  }, []);

  const pendingFoldersRef = useRef<QueuedReference<PendingFolder>[]>([]);
  const [pendingFoldersVersion, setPendingFoldersVersion] = useState(0);

  const captureFolderDrop = useCallback((): AddFolderPath => {
    const origin = captureReferenceOrigin();
    return (folderPath, source) => {
      if (!isAttachmentDraftScopeActive(origin)) return;
      queueReference(pendingFoldersRef, origin,
        source === 'task' ? { path: folderPath, source }
          : source ? { path: folderPath, source: 'local', file: source } : folderPath);
      setPendingFoldersVersion((version) => version + 1);
    };
  }, [captureReferenceOrigin]);

  const addFolderPath = useCallback<AddFolderPath>(
    (folderPath, source) => captureFolderDrop()(folderPath, source),
    [captureFolderDrop],
  );

  const consumePendingFolders = useCallback(
    (targetKey: string | undefined) => takeReferences(pendingFoldersRef, targetKey),
    [],
  );

  const pendingFileMentionsRef = useRef<QueuedReference<ComposerFileMentionPayload>[]>([]);
  const [pendingFileMentionsVersion, setPendingFileMentionsVersion] = useState(0);

  const addFileMention = useCallback((payload: ComposerFileMentionPayload) => {
    queueReference(pendingFileMentionsRef, captureReferenceOrigin(), payload);
    setPendingFileMentionsVersion((version) => version + 1);
  }, [captureReferenceOrigin]);

  const consumePendingFileMentions = useCallback(
    (targetKey: string | undefined) => takeReferences(pendingFileMentionsRef, targetKey),
    [],
  );

  const readAddedFiles = useCallback(
    async (operationScope: TrackedAttachmentScope, fileList: FileList | readonly File[], onBeforeCommit?: () => void) => {
      const current = isAttachmentOperationScopeCurrent(operationScope);
      const attachmentCountAtStart = current ? attachmentsRef.current.length
        : operationScope.storageKey ? getComposerDraft(operationScope.storageKey)?.attachments.length ?? 0 : 0;
      if (current) setRejections([]);
      type RawFile = { name: string; path: string; size: number; file: File };
      const rawFiles: RawFile[] = [];
      const earlyErrors: { name: string; reason: string }[] = [];
      for (const f of Array.from(fileList)) {
        let filePath = '';
        try {
          filePath = window.electronAPI.getFilePath(f);
        } catch {
          filePath = (f as File & { path?: string }).path ?? '';
        }
        if (!filePath) {
          pushScopedRejections(operationScope, [
            t('logic.toasts.attachmentLocalOnly', { name: f.name }),
          ]);
          continue;
        }
        if (f.size === 0) {
          earlyErrors.push({ name: f.name, reason: t('logic.fileTypes.fileEmpty') });
          continue;
        }
        rawFiles.push({ name: f.name, path: filePath, size: f.size, file: f });
      }

      const knownRaw: RawFile[] = [];
      const unknownRaw: RawFile[] = [];
      for (const raw of rawFiles) {
        const ext = extractExt(raw.name);
        const category = ext ? categorizeFile(ext) : categorizeByFilename(raw.name);
        if (category) {
          knownRaw.push(raw);
        } else {
          unknownRaw.push(raw);
        }
      }

      const knownResult = validateFiles(
        knownRaw.map((r) => ({ name: r.name, path: r.path, size: r.size })),
        attachmentCountAtStart,
      );

      type EnrichResult =
        { ok: true; raw: RawFile; ext: string; mimeType?: string }
        | { ok: false; raw: RawFile; reason: string };

      const webmCandidates = typeof window.electronAPI?.peekFileHeader === 'function'
        ? knownResult.valid.filter((item) => item.ext === '.webm')
        : [];
      const isDangerousInput = (item: { name: string; path: string }) =>
        isDangerousAttachmentName(item.name) || isDangerousAttachmentName(item.path);
      const pendingIds = new Map<RawFile | AttachedFileInput, string>();
      const needsPreparation = new Set<RawFile | AttachedFileInput>([
        ...unknownRaw, ...webmCandidates,
        ...knownResult.valid.filter(file => file.category === 'image' || isDangerousInput(file)),
      ]);
      if (needsPreparation.size) {
        for (const item of [...knownResult.valid, ...unknownRaw]) {
          pendingIds.set(item, registerPendingFile(operationScope, item.name, needsPreparation.has(item)));
        }
        setPending([...pendingRef.current.values()]);
      }
      const pendingFile = (item: RawFile | AttachedFileInput) => pendingRef.current.get(pendingIds.get(item)!)!;
      const isCancelled = (item: RawFile | AttachedFileInput) => {
        const id = pendingIds.get(item);
        return id !== undefined && !pendingRef.current.has(id);
      };
      const clearPending = (item: RawFile | AttachedFileInput) => {
        if (pendingRef.current.delete(pendingIds.get(item) ?? '')) setPending([...pendingRef.current.values()]);
      };
      const replacePendingInput = (from: RawFile | AttachedFileInput, to: AttachedFileInput) => {
        const id = pendingIds.get(from);
        if (id) pendingIds.set(to, id);
        return to;
      };

      const [enrichmentResults, webmMimeEntries] =
        unknownRaw.length > 0 || webmCandidates.length > 0
          ? await Promise.all([
              Promise.all(
                unknownRaw.map(async (r): Promise<EnrichResult> => {
                  try {
                    const peek = await waitForFile(pendingFile(r), window.electronAPI.peekFileHeader({
                      filePath: r.path,
                      bytes: PEEK_BYTES,
                    }));
                    if (!peek?.success)
                      return { ok: false, raw: r, reason: t('logic.fileTypes.readFailed') };
                    if (peek.actualBytes === 0 || !peek.data) {
                      return { ok: false, raw: r, reason: t('logic.fileTypes.fileEmpty') };
                    }
                    const buffer = base64ToUint8Array(peek.data);
                    const inferred = inferFileType(buffer);
                    if (!inferred) return { ok: true, raw: r, ext: '' };
                    return { ok: true, raw: r, ext: inferred.ext, mimeType: inferred.mimeType };
                  } catch {
                    return { ok: false, raw: r, reason: t('logic.fileTypes.readFailed') };
                  }
                }),
              ),
              Promise.all(
                webmCandidates.map(async (item): Promise<readonly [string, string | null]> => {
                  const key = `${item.name}\0${item.path}`;
                  try {
                    const peek = await waitForFile(pendingFile(item), window.electronAPI.peekFileHeader({
                      filePath: item.path,
                      bytes: WEBM_HEADER_PEEK_BYTES,
                    }));
                    if (!peek?.success || !peek.data || peek.actualBytes === 0) {
                      return [key, null];
                    }
                    const buffer = base64ToUint8Array(peek.data);
                    const mime = isAudioOnlyWebm(buffer, { allowPartialSegment: item.size > buffer.length })
                      ? 'audio/webm'
                      : null;
                    return [key, mime];
                  } catch {
                    return [key, null];
                  }
                }),
              ),
            ])
          : [[], []];
      if (!isDataOwnerGenerationCurrent(operationScope.dataOwner)) return;

      const webmMimeOverrides = new Map<string, string>();
      for (const [key, mime] of webmMimeEntries) {
        if (mime) webmMimeOverrides.set(key, mime);
      }

      const enrichedOk = enrichmentResults.filter(
        (r): r is Extract<EnrichResult, { ok: true }> => r.ok && !isCancelled(r.raw),
      );
      const validInferred: AttachedFileInput[] = enrichedOk.map((r) => {
        const category = r.ext ? (categorizeFile(r.ext) ?? 'file') : 'file';
        const mimeType = r.mimeType ?? getMimeType(r.ext, category);
        return replacePendingInput(r.raw, {
          name: r.raw.name,
          path: r.raw.path,
          size: r.raw.size,
          ext: r.ext,
          category,
          mimeType,
        });
      });

      const inferenceErrors = enrichmentResults
        .filter((r): r is Extract<EnrichResult, { ok: false }> => {
          if (r.ok || isCancelled(r.raw)) return false;
          clearPending(r.raw);
          return true;
        })
        .map((r) => ({ name: r.raw.name, reason: r.reason }));

      const allErrors = [...earlyErrors, ...inferenceErrors, ...knownResult.errors];
      pushScopedRejections(
        operationScope,
        allErrors.map((err) =>
          t('logic.toasts.attachmentReadError', { name: err.name, reason: err.reason }),
        ),
      );

      const validKnown = knownResult.valid.map((item) => {
        const overrideMime = webmMimeOverrides.get(`${item.name}\0${item.path}`);
        return overrideMime ? replacePendingInput(item, { ...item, mimeType: overrideMime }) : item;
      });
      const valid = [...validKnown, ...validInferred];
      if (valid.length === 0) return;

      const newAttachments: AttachedFile[] = [];
      const pluginSources = readPluginUiEntries('composer.attachment').length
        ? new Map<string, Blob>(rawFiles.map(raw => [raw.path, raw.file])) : undefined;
      const imageCacheKey = operationScope.sessionId ?? operationScope.storageKey;

      for (const item of valid) {
        if (!isDataOwnerGenerationCurrent(operationScope.dataOwner)) break;
        if (isCancelled(item)) continue;
        const attachmentId = pendingIds.get(item) ?? crypto.randomUUID();
        const previousCount = pluginSources ? newAttachments.length : 0;
        let stagedAttachmentPath: string | null = null;
        try {
          let attachmentPath = item.path;
          if (isDangerousInput(item)) {
            const staged = await waitForFile(pendingFile(item), window.electronAPI.stageChatAttachment({
              sourcePath: item.path,
              suggestedName: item.name,
            }), late => {
              if (late.success) cleanupStagedChatAttachmentFiles([{ path: late.path }]);
            });
            if (!staged) continue;
            if (!staged.success) {
              if (!isCancelled(item)) {
                pushScopedRejections(operationScope, [
                  t('logic.toasts.attachmentReadFailed', {
                    name: item.name,
                    error: staged.code,
                  }),
                ]);
              }
              clearPending(item);
              continue;
            }
            if (isCancelled(item)) {
              cleanupStagedChatAttachmentFiles([{ path: staged.path }]);
              continue;
            }
            if (!isDataOwnerGenerationCurrent(operationScope.dataOwner)) {
              cleanupStagedChatAttachmentFiles([{ path: staged.path }]);
              break;
            }
            attachmentPath = staged.path;
            stagedAttachmentPath = staged.path;
          }

          if (item.category === 'image') {
            let cached: { url: string } | null = null;
            if (imageCacheKey) {
              try {
                cached = await waitForFile(pendingFile(item), window.electronAPI.cacheImageFromPath({
                  sessionId: imageCacheKey,
                  sourcePath: attachmentPath,
                  originalName: item.name,
                }), late => cleanupRemovedCachedImage(late ?? undefined)) ?? null;
              } catch (err) {
                log.warn('cacheImageFromPath failed:', err);
                cached = null;
              }
            }

            if (isCancelled(item)) {
              cleanupRemovedCachedImage(cached ?? undefined);
              cleanupStagedChatAttachmentFiles([{ path: stagedAttachmentPath ?? '' }]);
              continue;
            }
            if (!cached?.url && !isDataOwnerGenerationCurrent(operationScope.dataOwner)) {
              cleanupStagedChatAttachmentFiles([{ path: stagedAttachmentPath ?? '' }]);
              break;
            }

            if (cached?.url) {
              newAttachments.push({
                id: attachmentId,
                name: item.name,
                path: attachmentPath,
                ext: item.ext,
                size: item.size,
                category: 'image',
                mimeType: item.mimeType,
                url: cached.url,
                originalName: item.name,
              });
            } else {
              const result = await waitForFile(pendingFile(item), window.electronAPI.readFileForAttachment({
                filePath: attachmentPath,
                encoding: 'base64',
              }));
              if (!result || isCancelled(item) || !getAttachmentDestination(operationScope).active) {
                cleanupStagedChatAttachmentFiles([{ path: stagedAttachmentPath ?? '' }]);
                continue;
              }
              if (!result.success) {
                cleanupStagedChatAttachmentFiles([{ path: stagedAttachmentPath ?? '' }]);
                pushScopedRejections(operationScope, [
                  t('logic.toasts.attachmentReadFailed', { name: item.name, error: result.error }),
                ]);
                clearPending(item);
                continue;
              }
              if (imageCacheKey && result.data && !result.truncated) {
                let stage: 'decode' | 'cache' = 'decode';
                try {
                  const buffer = base64ToUint8Array(result.data);
                  if (buffer.byteLength > 0 && buffer.byteLength === result.size) {
                    stage = 'cache';
                    cached = await waitForFile(pendingFile(item), window.electronAPI.cacheImageFromBuffer({
                      sessionId: imageCacheKey,
                      buffer,
                      mimeType: item.mimeType,
                      suggestedName: item.name,
                    }), late => cleanupRemovedCachedImage(late ?? undefined)) ?? null;
                  }
                } catch (err) {
                  log.warn('cacheImageFromBuffer fallback failed', {
                    stage,
                    code: safeAttachmentRecoveryErrorCode(err),
                  });
                }
                if (isCancelled(item)) {
                  cleanupRemovedCachedImage(cached ?? undefined);
                  cleanupStagedChatAttachmentFiles([{ path: stagedAttachmentPath ?? '' }]);
                  continue;
                }
              }
              if (!cached?.url && operationScope.sessionId && isAttachmentOperationScopeCurrent(operationScope)) {
                toast.warning(t('logic.toasts.attachmentLocalCacheFailed'));
              }
              newAttachments.push({
                id: attachmentId,
                name: item.name,
                path: attachmentPath,
                ext: item.ext,
                size: item.size,
                category: 'image',
                mimeType: item.mimeType,
                ...(cached?.url ? { url: cached.url } : { base64: result.data }),
                originalName: item.name,
              });
            }
          } else if (item.category === 'pdf') {
            newAttachments.push({
              id: attachmentId,
              name: item.name,
              path: attachmentPath,
              ext: item.ext,
              size: item.size,
              category: 'pdf',
              mimeType: item.mimeType,
            });
          } else {
            newAttachments.push({
              id: attachmentId,
              name: item.name,
              path: attachmentPath,
              ext: item.ext,
              size: item.size,
              category: item.category,
              mimeType: item.mimeType,
            });
          }
        } catch (err) {
          cleanupStagedChatAttachmentFiles([{ path: stagedAttachmentPath ?? '' }]);
          if (!isCancelled(item)) {
            pushScopedRejections(operationScope, [
              t('logic.toasts.attachmentReadFailed', {
                name: item.name,
                error: err instanceof Error ? err.message : String(err),
              }),
            ]);
          }
          clearPending(item);
        }
        if (pluginSources && newAttachments.length > previousCount) {
          const source = pluginSources.get(item.path);
          if (source) pluginSources.set(newAttachments[newAttachments.length - 1]!.path, source);
        }
      }

      const trackedIds = new Set(pendingIds.values());
      const ready = newAttachments.filter(file => {
        if (!trackedIds.has(file.id) || pendingRef.current.has(file.id)) return true;
        cleanupRemovedCachedImage(file);
        cleanupStagedChatAttachmentFiles([file]);
        return false;
      });
      settleUserAddedAttachments(operationScope, ready, pluginSources, onBeforeCommit);
    },
    [getAttachmentDestination, registerPendingFile, isAttachmentOperationScopeCurrent, pushScopedRejections, settleUserAddedAttachments, t],
  );

  const readClipboardImage = useCallback(
    async (operationScope: TrackedAttachmentScope, blob: Blob) => {
      setRejections([]);

      const extMap: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
      };
      const imageCacheKey = operationScope.sessionId ?? operationScope.storageKey;
      const timestamp = Date.now();
      const imageId = registerPendingFile(operationScope, `clipboard-${timestamp}${extMap[blob.type] ?? '.png'}`);
      setPending([...pendingRef.current.values()]);
      try {
        const image = await resolveClipboardImageBytes(blob);
        if (!pendingRef.current.has(imageId) || !isDataOwnerGenerationCurrent(operationScope.dataOwner)) return;
        if (!image) throw new Error(t('logic.fileTypes.fileEmpty'));
        const { buffer } = image;
        const mimeType = image.blob.type || 'image/png';
        const ext = extMap[mimeType] ?? '.png';
        const name = `clipboard-${timestamp}${ext}`;

        let cached: { url: string } | null = null;
        const attempts = operationScope.sessionId ? 2 : 1;
        for (let attempt = 1; imageCacheKey && attempt <= attempts; attempt++) {
          if (!pendingRef.current.has(imageId) || !getAttachmentDestination(operationScope).active) return;
          try {
            cached = await window.electronAPI.cacheImageFromBuffer({
              sessionId: imageCacheKey,
              buffer,
              mimeType,
              suggestedName: name,
            });
            if (cached?.url) break;
          } catch (err) {
            log.warn('cacheImageFromBuffer failed', { attempt, code: safeAttachmentRecoveryErrorCode(err) });
          }
        }

        if (!pendingRef.current.has(imageId)) {
          cleanupRemovedCachedImage(cached ?? undefined);
          return;
        }
        let base64: string | undefined;
        if (!cached?.url) {
          if (!isDataOwnerGenerationCurrent(operationScope.dataOwner)) return;
          base64 = await blobToBase64(image.blob);
          if (!pendingRef.current.has(imageId) || !isDataOwnerGenerationCurrent(operationScope.dataOwner)) return;
          if (!base64) throw new Error(t('logic.fileTypes.fileEmpty'));
          if (operationScope.sessionId && isAttachmentOperationScopeCurrent(operationScope)) {
            toast.warning(t('logic.toasts.attachmentLocalCacheFailed'));
          }
        }
        settleUserAddedAttachments(operationScope, [{
          id: imageId,
          name,
          path: `clipboard://paste-${timestamp}`,
          ext,
          size: buffer.byteLength,
          category: 'image',
          mimeType,
          ...(cached?.url ? { url: cached.url } : { base64 }),
          originalName: name,
        }], buffer);
      } catch (err) {
        if (!pendingRef.current.has(imageId)) return;
        pushScopedRejections(operationScope, [
          t('logic.toasts.attachmentPasteFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
        ]);
      }
    },
    [getAttachmentDestination, registerPendingFile, isAttachmentOperationScopeCurrent, pushScopedRejections, settleUserAddedAttachments, t],
  );

  const addFilesToScope = useCallback(async (
    scope: AttachmentOperationScope, fileList: FileList | readonly File[], onBeforeCommit?: () => void,
  ) => {
    if (!isAttachmentDraftScopeActive(scope)) return;
    await withAttachmentDestination(scope, scope.storageKey, async tracked => {
      try { await readAddedFiles(tracked, fileList, onBeforeCommit); }
      finally { finishImages(tracked); }
    });
  }, [finishImages, readAddedFiles]);

  const addFiles = useCallback<UseAttachmentsReturn['addFiles']>(
    (files, options) => addFilesToScope(attachmentOperationScopeRef.current, files, options?.onBeforeCommit),
    [addFilesToScope],
  );

  const openPickerRef = useRef<{ scope: AttachmentOperationScope } | null>(null);
  const captureFilePicker = useCallback(() => {
    const picker = { scope: attachmentOperationScopeRef.current };
    openPickerRef.current = picker;
    return (files: readonly File[]) => {
      if (openPickerRef.current === picker) openPickerRef.current = null;
      const live = attachmentOperationScopeRef.current;
      return addFilesToScope(isSameAttachmentDraftScope(live, picker.scope) ? live : picker.scope, files);
    };
  }, [addFilesToScope]);

  const settleFilePickerDraft = useCallback((draftKey: string, sessionId: string): boolean => {
    if (hasPendingDraftAttachments(draftKey) || hasDraftAfterPendingSaves(draftKey)) return false;
    const settled = { storageKey: sessionId, discardToken: captureDraftDiscardToken(sessionId) };
    const origins = referenceOriginsRef.current;
    const origin = origins.get(draftKey);
    origins.delete(draftKey);
    if (origin && isAttachmentDraftScopeActive(origin)) origins.set(sessionId, Object.assign(origin, settled));
    const picker = openPickerRef.current;
    if (picker?.scope.storageKey === draftKey && isAttachmentDraftScopeActive(picker.scope)) {
      picker.scope = { ...picker.scope, ...settled, sessionId };
    }
    return true;
  }, []);

  const getAttachmentsCount = useCallback(() => attachmentsRef.current.length, []);

  const addClipboardImage = useCallback(async (blob: Blob) => {
    const scope = attachmentOperationScopeRef.current;
    if (!isAttachmentDraftScopeActive(scope)) return;
    await withAttachmentDestination(scope, scope.storageKey, async tracked => {
      try { await readClipboardImage(tracked, blob); }
      finally { finishImages(tracked); }
    });
  }, [finishImages, readClipboardImage]);

  const removeFile = useCallback((id: string) => {
    pendingRef.current.get(id)?.cancel();
    if (pendingRef.current.delete(id)) {
      setPending([...pendingRef.current.values()]);
      return;
    }
    const removed = attachmentsRef.current.find((f) => f.id === id);
    if (!removed?.cacheUrlShared) {
      cleanupRemovedCachedImage(removed);
    }
    if (removed) cleanupStagedChatAttachmentFiles([removed]);
    attachmentsRef.current = attachmentsRef.current.filter((f) => f.id !== id);
    setAttachments((prev) => {
      const next = prev.filter((f) => f.id !== id);
      attachmentsRef.current = next;
      return next;
    });
  }, []);

  const updateFile = useCallback((id: string, patch: Partial<AttachedFile>) => {
    setAttachments((prev) => {
      const next = prev.map((f) => (f.id === id ? { ...f, ...patch } : f));
      attachmentsRef.current = next;
      return next;
    });
  }, []);

  const restoreFiles = useCallback((files: readonly AttachedFile[]): AttachedFile[] => {
    if (files.length === 0) return attachmentsRef.current;
    const restoredIds = new Set(files.map((file) => file.id));
    const immediate = [
      ...files,
      ...attachmentsRef.current.filter((file) => !restoredIds.has(file.id)),
    ];
    attachmentsRef.current = immediate;
    setAttachments((prev) => {
      const restored = [...files, ...prev.filter((file) => !restoredIds.has(file.id))];
      attachmentsRef.current = restored;
      return restored;
    });
    return immediate;
  }, []);

  const discardFiles = useCallback(() => {
    finishImages();
    const current = attachmentsRef.current;
    for (const file of current) {
      if (!file.cacheUrlShared) cleanupRemovedCachedImage(file);
    }
    cleanupStagedChatAttachmentFiles(current);
    setAttachments([]);
    attachmentsRef.current = [];
    setRejections([]);
  }, [finishImages]);

  const clearFiles = useCallback((options?: { keepPending?: boolean }) => {
    if (!options?.keepPending) finishImages();
    setAttachments([]);
    attachmentsRef.current = [];
    setRejections([]);
  }, [finishImages]);

  const pendingFiles = pending.filter(image => getAttachmentDestination(image.scope).liveScope);
  const pendingImages = pendingFiles.filter(file => file.visible);
  return {
    attachments,
    pendingFiles: pendingFiles.length ? pendingFiles : undefined,
    pendingImages: pendingImages.length ? pendingImages : undefined,
    hasAttachments: attachments.length > 0,
    addFiles,
    captureFilePicker,
    settleFilePickerDraft,
    getAttachmentsCount,
    addClipboardImage,
    rejections,
    dismissRejection,
    clearRejections,
    addFolderPath,
    captureFolderDrop,
    pendingFoldersVersion,
    consumePendingFolders,
    addFileMention,
    pendingFileMentionsVersion,
    consumePendingFileMentions,
    removeFile,
    updateFile,
    discardFiles,
    restoreFiles,
    clearFiles,
  };
}
