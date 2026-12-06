/**
 * composerDraftStore — Per-session draft for the chat composer (text + attachments).
 * ---------------------------------------------------------------------------
 * Purpose: Keep "in-flight" composer state isolated per CC Agent session.
 *
 * Without this store, the parent-held attachment list (`useAttachments` in
 * CCAgentSessionView) and the Tiptap editor instance inside ChatInput are
 * single instances that survive `sessionId` changes, so a draft typed in
 * session A leaks into session B when the user clicks B in the sidebar.
 *
 * Scope:
 * - The Map is the source of truth and lives for the renderer process.
 * - Task composer TEXT survives an app restart (2026-12-05, aligned with
 *   Mobile): `composerDraftPersistence` mirrors it to localStorage per account
 *   and reads it back when the data owner is set. Attachments, browser comments,
 *   group-chat state and routing intents stay in memory only; scoped composers
 *   (keys containing `:`) are not persisted at all. Windows share that storage,
 *   so each window mirrors the others' text writes (`storage` events) and never
 *   rewrites disk with text it did not change.
 *
 * Lifecycle:
 * - `saveDraft` is called by `useAttachments` (when sessionId changes, before
 *   the new session's attachments are restored) and by `ChatInput`'s editor
 *   `onUpdate` hook (every keystroke; cheap Map.set).
 * - `getDraft` is called by `useAttachments` and `ChatInput` after the
 *   sessionId switches, to restore whatever the user left in the new session.
 * - `clearDraft` is called from `dispatchSend` (after a successful send).
 * - `discardDraft` is called when a session is deleted: the draft and the
 *   staged attachment copies it owns are released, since the session can no
 *   longer be opened.
 * - Archive deliberately keeps the draft. Archive is reversible and asks
 *   nothing about the draft, so Restore (or opening the archived task, whose
 *   composer stays usable) must bring back the text and attachments. Kept
 *   entries are bounded by the renderer lifetime like any other draft; delete
 *   still releases them.
 *
 * Why a separate module instead of expanding `makerChatStore`:
 * - `makerChatStore` is the chat business state (messages, streaming flags,
 *   askUser bookkeeping). The composer draft is a UI/input concern. Mixing
 *   them blurs responsibility — keep this small and focused.
 */

import type { AttachedFile } from '@/lib/fileTypes';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { ChatQuote } from '@/lib/chatQuotes';
import type { PermissionMode } from '@/lib/userPreferences.types';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import type { BotGroupQuoteView } from '../../shared/botGroupChat';
import {
  appendQuoteToComposerDocument,
  prependLegacyQuotesToComposerDocument,
  COMPOSER_QUOTE_NODE_TYPE,
} from '@/lib/composerQuoteDocument';
import type { JSONContent } from '@tiptap/core';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import { createLogger } from '@/lib/logger';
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
} from './composerListDocument';

const log = createLogger('ComposerDraftStore');

export interface BuiltInSkillDraftIntent {
  name: string;
  commandName: string;
}

export interface ComposerDraft {
  /** Tiptap JSON document. `null` means "no text draft saved" (treat as empty). */
  text: JSONContent | null;
  /** Snapshot of attachments at save time. Empty array means no attachments. */
  attachments: AttachedFile[];
  permissionModeOverride?: PermissionMode;
  /** Failed companion send being edited; follows this owner-scoped, in-memory draft only. */
  botGroupEdit?: {
    clientId: string;
    enqueueOperationId?: string;
    source: { groupId: string; clientId: string; revision: number };
    signature: string;
  };
  /** Plugin-page handoff consumed by ChatInput after its editor hydration. */
  pendingGhostId?: string;
  /** Routed built-in identity; re-resolve in the final task environment before sending. */
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  /**
   * One-shot routed-entry intent: hydrate this draft, then place the caret at
   * the final editable position. ChatInput consumes and clears the flag so a
   * later ordinary remount does not steal focus.
   */
  focusAtEnd?: boolean;
  /** @deprecated 旧 renderer 的独立引用数组;saveDraft 会提升为正文节点。 */
  quotes?: ChatQuote[];
  /** Unsent group reply reference, scoped to the same owner/group as this draft. */
  botGroupQuote?: BotGroupQuoteView;
  botGroupMentions?: BotGroupTrackedMention[];
  /**
   * 内置浏览器页面评论(browser-comment-chip):待随下一条消息发送的评论列表,
   * composer 渲染为「N 条注释」胶囊,发送时序列化为 `# Browser comments:` 段
   * 拼在正文后、截图并入附件。可选,旧写入点不带该字段时视为无评论——
   * 会**覆写同会话草稿**的 saveDraft 调用方负责保留已有值;为新会话整体
   * 预填(fork / rewind / skillhub)的写入点属有意重置,
   * 不需要带。
   */
  browserComments?: BrowserCommentDraftItem[];
}

export interface RemoteOptimisticDraftFragment {
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  clientId: string;
  text: JSONContent | null;
  attachments: readonly AttachedFile[];
  browserComments: readonly BrowserCommentDraftItem[];
}

export interface RemoteOptimisticDraftSnapshot {
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  text: JSONContent | null;
  attachments: readonly AttachedFile[];
  browserComments: readonly BrowserCommentDraftItem[];
}

/**
 * Process-local discard boundary captured by async composer work. A successful
 * send uses `clearDraft` and deliberately does not invalidate this token:
 * files added while the send is settling are newer composer input. Explicit
 * discard (e.g. session delete; archive keeps the draft) advances the
 * generation so late work can recycle its files instead of resurrecting the
 * removed draft.
 */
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

/**
 * An attachment id is stable across edits (especially annotation edits), so
 * id-only cleanup can delete a newer file that happens to reuse the id. Keep
 * every mutable serialized field in the click-time snapshot comparison.
 */
export function areAttachedFileSnapshotsEqual(left: AttachedFile, right: AttachedFile): boolean {
  return (
    ATTACHED_FILE_SNAPSHOT_KEYS.every((key) => left[key] === right[key]) &&
    JSON.stringify(left.annotationStrokes ?? null) ===
      JSON.stringify(right.annotationStrokes ?? null)
  );
}

/**
 * Remove one click-time optimistic fragment while retaining newer composer
 * input. Text is removed only when the fragment is still an exact document
 * prefix; if the user edited that prefix, keeping it is safer than erasing
 * their edit. Attachments and comments use their stable ids independently.
 */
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
        // Recovery insertion places an empty paragraph between an older
        // fragment and newer content. Remove that separator with the fragment
        // so accepting the deferred send does not leave a blank line behind.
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
      return !fragmentFile || !areAttachedFileSnapshotsEqual(file, fragmentFile);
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
const draftDiscardGenerations = new Map<string, number>();
const remoteOptimisticRecoveries = new Map<string, RemoteOptimisticRecoveryState>();
const remoteOptimisticRecoveryBatchSnapshots = new WeakMap<
  object,
  Map<string, RemoteOptimisticDraftSnapshot>
>();
let remoteOptimisticAttachmentUrls: string[] = [];
let botGroupOutboxAttachmentUrls: string[] = [];
let botGroupThreadAttachmentUrls: string[] = [];
let activeDataOwnerId: string | null = null;

/**
 * Composer keys are process-local, so a renderer owner switch must not reuse
 * the previous owner's in-flight draft (especially the global New Maker slot).
 * Keep the raw session id at call sites while namespacing the backing store.
 */
function ownerPrefix(): string {
  return `owner:${encodeURIComponent(activeDataOwnerId ?? 'signed-out')}:`;
}

function draftKey(sessionId: string): string {
  return `${ownerPrefix()}${sessionId}`;
}

export function setComposerDraftOwner(ownerId: string | null): void {
  if (activeDataOwnerId !== ownerId) setBotGroupThreadAttachmentUrls([]);
  activeDataOwnerId = ownerId;
  hydratePersistedDrafts();
}

// ─── Restart persistence (text only; see composerDraftPersistence) ───────────

const SIGNED_OUT_OWNER_PREFIX = `owner:${encodeURIComponent('signed-out')}:`;
/** Owner namespaces already read back in this renderer (once per owner). */
const hydratedOwnerPrefixes = new Set<string>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * Serialized text this renderer knows is on disk per key (read back, written
 * here, or written by another window). A save whose text equals it is not a
 * local edit, so it must not rewrite disk: with a task open in a second
 * window, the first window's unmount / switch snapshot of an older text would
 * otherwise replace the newer one.
 */
const persistedTextSnapshots = new Map<string, string>();
let flushOnPageHideRegistered = false;
let crossWindowSyncRegistered = false;

function isPersistableDraftKey(sessionId: string, key: string): boolean {
  return !key.startsWith(SIGNED_OUT_OWNER_PREFIX) && isPersistableComposerDraftSessionId(sessionId);
}

/**
 * Read back the current owner's saved texts. Entries already in memory win:
 * they are newer than anything written before this renderer started.
 */
function hydratePersistedDrafts(): void {
  if (!activeDataOwnerId) return;
  const prefix = ownerPrefix();
  if (hydratedOwnerPrefixes.has(prefix)) return;
  hydratedOwnerPrefixes.add(prefix);
  registerCrossWindowSync();
  for (const { sessionId, text } of readPersistedComposerDrafts(prefix)) {
    const key = `${prefix}${sessionId}`;
    if (drafts.has(key)) continue;
    drafts.set(key, { text, attachments: [] });
    persistedTextSnapshots.set(key, JSON.stringify(text));
    notifyDraftListeners(key);
    recomputeDraftPresence(sessionId, key);
  }
}

function notifyDraftListeners(key: string): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const fn of set) {
    try {
      fn();
    } catch (err) {
      log.warn('listener threw:', err);
    }
  }
}

/**
 * Every window (main + tasks opened in their own window) shares one
 * localStorage but keeps its own in-memory Map. Mirror another window's text
 * writes into this Map so a stale copy here can neither show nor re-persist
 * older text (or text the other window already sent).
 */
function registerCrossWindowSync(): void {
  if (crossWindowSyncRegistered) return;
  crossWindowSyncRegistered = true;
  try {
    globalThis.addEventListener?.('storage', applyOtherWindowDraftChange);
  } catch {
    // No window (tests / workers): nothing else can write.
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
  // Text only: attachments and other in-memory parts stay with this window.
  drafts.set(key, { ...(existing ?? { attachments: [] }), text: incoming });
  notifyDraftListeners(key);
  recomputeDraftPresence(change.sessionId, key);
}

function persistDraftText(key: string): void {
  const text = drafts.get(key)?.text;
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

function schedulePersistDraft(sessionId: string, key: string): void {
  if (!isPersistableDraftKey(sessionId, key)) return;
  cancelPersistDraft(key);
  persistTimers.set(
    key,
    setTimeout(() => {
      persistTimers.delete(key);
      persistDraftText(key);
    }, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS),
  );
  if (!flushOnPageHideRegistered) {
    flushOnPageHideRegistered = true;
    try {
      globalThis.addEventListener?.('pagehide', flushComposerDraftPersistence);
    } catch {
      // No window (tests / workers): debounced writes still land.
    }
  }
}

function dropPersistedDraft(sessionId: string, key: string): void {
  if (!isPersistableDraftKey(sessionId, key)) return;
  cancelPersistDraft(key);
  removePersistedComposerDraft(key);
  persistedTextSnapshots.delete(key);
}

/**
 * Write every pending text now. Runs on `pagehide` (window close / app quit):
 * first settle the editors' own pending keystroke saves, then the debounce.
 */
export function flushComposerDraftPersistence(): void {
  for (const flush of [...draftFlushers.values()]) {
    try {
      flush();
    } catch (err) {
      log.warn('draft flush threw:', err);
    }
  }
  for (const key of [...persistTimers.keys()]) {
    cancelPersistDraft(key);
    persistDraftText(key);
  }
}

/**
 * External-write subscription: when an outside source (e.g. rewind) calls
 * `saveDraft` while the same session is already mounted in ChatInput, ChatInput
 * needs a way to know it should re-read the draft and force-set editor content.
 * The editor's restore-on-sessionId-change effect doesn't fire (sessionId
 * unchanged), so we publish a notify event the editor can listen to.
 *
 * Listeners are keyed by sessionId to avoid notifying every ChatInput instance
 * for unrelated drafts. Keystroke `saveDraft` calls from ChatInput itself are
 * tagged with `silent: true` so we don't loop the editor's own writes back into
 * a setContent reset (which would clobber the cursor and trigger another
 * onUpdate → another save → ...).
 */
type DraftListener = () => void;
const listeners = new Map<string, Set<DraftListener>>();

/**
 * Draft-PRESENCE subscription channel (composer-draft-sidebar-indicator).
 * -------------------------------------------------------------------------
 * Separate from `listeners` above on purpose. `listeners` exist so a mounted
 * ChatInput can re-read + setContent when an EXTERNAL writer (rewind / fork)
 * overwrites its draft — and ChatInput's own keystroke saves pass
 * `silent: true` to stay out of that loop. The sidebar, however, needs to know
 * about EXACTLY those keystroke saves ("does session X have a non-empty
 * draft?"), so it cannot ride the `silent`-gated `listeners` channel.
 *
 * This channel fires regardless of `silent`, but only when a session's
 * has-content boolean actually FLIPS (false↔true) — see `recomputeDraftPresence`.
 * So the common case (typing more into an already-non-empty draft) notifies
 * zero sidebar items; only the empty↔non-empty transitions do.
 */
const presenceListeners = new Map<string, Set<DraftListener>>();
/** Last-known has-content boolean per session — ONLY used to diff for change
 *  detection in `recomputeDraftPresence`. NOT the read source of truth
 *  (`getDraftPresence` always computes fresh). */
const presenceCache = new Map<string, boolean>();
const allPresenceListeners = new Set<DraftListener>();

/** Task housekeeping only needs identifiers, never composer contents. */
export function getComposerDraftSessionIds(): string[] {
  const prefix = ownerPrefix();
  return [...drafts.entries()].filter(([key, draft]) => key.startsWith(prefix) && draftHasContent(draft))
    .map(([key]) => key.slice(prefix.length));
}
export function subscribeAllDraftPresence(listener: DraftListener): () => void {
  allPresenceListeners.add(listener);
  return () => { allPresenceListeners.delete(listener); };
}

/**
 * Whether a Tiptap JSON doc carries any real content. Mirrors `isEditorEmpty`
 * in ChatInput: a `mentionChip` / `pastedTextChip`(长文本粘贴折叠卡)node
 * counts as content, and any text node with non-whitespace text counts.
 * Empty paragraphs / whitespace-only → no content. 两处判定必须同步演进,
 * 否则「只含 chip 的草稿」侧边栏不亮未发送标记(review P2)。
 */
export function tiptapDocHasContent(node: JSONContent | null | undefined): boolean {
  if (!node) return false;
  if (
    node.type === 'mentionChip' ||
    node.type === 'pastedTextChip' ||
    node.type === COMPOSER_QUOTE_NODE_TYPE
  )
    return true;
  if (node.type === 'bulletList' || node.type === 'orderedList') return true;
  if (typeof node.text === 'string' && node.text.trim().length > 0) return true;
  if (Array.isArray(node.content)) {
    return node.content.some(tiptapDocHasContent);
  }
  return false;
}

/**
 * Whether a draft counts as "non-empty" for the sidebar indicator: it has real
 * text OR at least one attachment (image / file). Treats `undefined` as empty.
 */
export function draftHasContent(draft: ComposerDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.attachments.length > 0) return true;
  if (draft.quotes && draft.quotes.length > 0) return true;
  if (draft.botGroupQuote) return true;
  if (draft.browserComments && draft.browserComments.length > 0) return true;
  return tiptapDocHasContent(draft.text);
}

/**
 * Recompute the has-content boolean for `sessionId` and notify presence
 * subscribers IFF it flipped. Called at the tail of every mutator
 * (`saveDraft` / `clearDraft` / `clearDraftAndNotify`), independent of the
 * `silent` flag — `silent` only gates the content `listeners` above.
 */
/** Every write to a draft, including silent keystroke saves (the new-task title preview). */
const contentListeners = new Map<string, Set<DraftListener>>();
const draftFlushers = new Map<string, DraftListener>();

/** External editor operations first settle the original pending keystroke save. */
export function registerDraftFlush(sessionId: string, flush: DraftListener): () => void {
  const key = draftKey(sessionId);
  draftFlushers.set(key, flush);
  return () => { if (draftFlushers.get(key) === flush) draftFlushers.delete(key); };
}

export function flushDraft(sessionId: string): void {
  draftFlushers.get(draftKey(sessionId))?.();
}

/** Subscribe to every save / clear of `sessionId`'s draft, including silent keystroke saves. */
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

/**
 * Read the draft for `sessionId`, or `undefined` if nothing was ever saved
 * (or it was cleared). Callers should treat `undefined` as "fresh, empty
 * composer".
 */
export function getDraft(sessionId: string): ComposerDraft | undefined {
  return drafts.get(draftKey(sessionId));
}

export function setDraftPermissionOverride(sessionId: string, mode: PermissionMode): void {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  if (draft?.permissionModeOverride === mode) return;
  drafts.set(key, { ...(draft ?? { text: null, attachments: [] }), permissionModeOverride: mode });
  recomputeDraftPresence(sessionId, key);
}

/** Capture the current process-local discard generation for async draft work. */
export function captureDraftDiscardToken(sessionId: string): ComposerDraftDiscardToken {
  const ownerScopedKey = draftKey(sessionId);
  const generation = draftDiscardGenerations.get(ownerScopedKey) ?? 0;
  // Remember even an empty scope: a picker may still be preparing its first file.
  draftDiscardGenerations.set(ownerScopedKey, generation);
  return {
    ownerScopedKey,
    generation,
  };
}

/** Whether a captured draft scope has not been explicitly discarded. */
export function isDraftDiscardTokenCurrent(token: ComposerDraftDiscardToken): boolean {
  return (draftDiscardGenerations.get(token.ownerScopedKey) ?? 0) === token.generation;
}

/**
 * Whether `sessionId` currently has a non-empty draft (text or attachments).
 * Computed fresh on each call so it never drifts from the Map — cheap because
 * a draft doc is small. Used as the `useSyncExternalStore` getSnapshot in
 * `useComposerDraftPresence`; returns a boolean primitive so React bails out
 * of re-render when unchanged.
 */
export function getDraftPresence(sessionId: string): boolean {
  return draftHasContent(drafts.get(draftKey(sessionId)));
}

/**
 * Subscribe to has-content flips for `sessionId`. Returns an unsubscribe fn.
 * The sidebar's SessionItem uses this (via `useComposerDraftPresence`) to show
 * / hide its unsent-draft indicator.
 */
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

/**
 * Save (or overwrite) the draft for `sessionId`. Called frequently — always
 * cheap (Map.set + reference copy of the attachments array).
 *
 * NOTE: `attachments` is stored by reference. The caller (`useAttachments`)
 * always holds an immutable snapshot from React state, so this is safe.
 *
 * `opts.silent` (default false): when true, skip notifying subscribers. Use
 * this from ChatInput's own keystroke handler to avoid feedback loops. Use
 * default (notify) from external writers like rewind / fork pre-fill.
 */
export function saveDraft(
  sessionId: string,
  draft: ComposerDraft,
  opts?: { silent?: boolean; preserveRemoteOptimisticRecovery?: boolean },
): void {
  saveDraftAtKey(sessionId, draftKey(sessionId), draft, opts);
}

/** Pin deferred recovery to the originating owner's namespace, even after switching accounts. */
export function captureDraftRecoveryScope(sessionId: string) {
  const token = captureDraftDiscardToken(sessionId);
  return {
    get: () => drafts.get(token.ownerScopedKey),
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
  // Typing, attachments and editor remounts save partial snapshots. Retain the
  // routed identity only while its original leading command is still present;
  // an explicit replacement draft or an edited command drops that intent.
  const intent = withQuotes.builtInSkillIntent
    ?? (opts?.silent ? drafts.get(key)?.builtInSkillIntent : undefined);
  const firstBlock = withQuotes.text?.content?.[0];
  const leadingText = firstBlock?.type === 'paragraph'
    ? (firstBlock.content ?? []).map((node) => node.type === 'text' ? node.text ?? '' : '\uFFFC').join('')
    : '';
  const { builtInSkillIntent: _previousIntent, ...withoutIntent } = withQuotes;
  const permissionModeOverride = withoutIntent.permissionModeOverride ?? drafts.get(key)?.permissionModeOverride;
  const nextDraft = permissionModeOverride === undefined ? withoutIntent : { ...withoutIntent, permissionModeOverride };
  drafts.set(key, intent && leadingSlashInvocation(leadingText)?.name === intent.commandName
    ? { ...nextDraft, builtInSkillIntent: intent }
    : nextDraft);
  if (!opts?.silent) {
    const set = listeners.get(key);
    if (set)
      for (const fn of set) {
        try {
          fn();
        } catch (err) {
          log.warn('listener threw:', err);
        }
      }
  }
  // Presence notify is independent of `silent` — the sidebar must learn about
  // keystroke saves (which are silent) too.
  recomputeDraftPresence(sessionId, key);
  syncDraftUrlsToMain();
  schedulePersistDraft(sessionId, key);
}

/**
 * Drop the draft for `sessionId` from the Map. Idempotent.
 *
 * Call sites:
 * - After successful send (the composer is already cleared).
 *
 * Session delete uses `discardDraft` instead; archive keeps the draft.
 */
export function clearDraft(sessionId: string): void {
  const key = draftKey(sessionId);
  drafts.delete(key);
  remoteOptimisticRecoveries.delete(key);
  dropPersistedDraft(sessionId, key);
  recomputeDraftPresence(sessionId);
  syncDraftUrlsToMain();
}

/**
 * Discard a draft and release dangerous attachment copies owned by it.
 * `clearDraft` intentionally remains a non-destructive primitive because it
 * is also used after a successful send, when message history still references
 * the attachment paths.
 */
export function discardDraft(sessionId: string): void {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  if (draft) cleanupStagedChatAttachmentFiles(draft.attachments);
  draftDiscardGenerations.set(key, (draftDiscardGenerations.get(key) ?? 0) + 1);
  // Empty mounted editors/attachment trays before deleting the Map entry. This
  // mirrors a Mobile attachment controller dispose: unmount snapshots cannot
  // recreate the discarded draft, while late async files are fenced by the
  // generation above and recycled by their owner.
  clearDraftAndNotify(sessionId);
}

/** Discard a colon-delimited scope and its children, including empty scopes with async work. */
export function discardDraftTree(sessionId: string): void {
  const root = draftKey(sessionId);
  const keys = new Set([root, ...drafts.keys(), ...draftDiscardGenerations.keys(), ...listeners.keys()]);
  for (const key of keys) {
    if (key === root || key.startsWith(`${root}:`)) discardDraft(key.slice(ownerPrefix().length));
  }
}

/**
 * Clear the draft for `sessionId` AND notify any mounted ChatInput subscribed
 * to this key so it empties its live editor synchronously.
 *
 * Why this exists (vs bare `clearDraft`): the New Maker draft route hands the
 * composer content off to a freshly-created session and then navigates away.
 * That route's `onSend` returns `false`, so ChatInput never runs its own
 * post-send `clearContent` — the typed text stays in the Tiptap editor. A bare
 * `clearDraft` only deletes the Map entry; on unmount ChatInput's cleanup
 * effect snapshots the still-populated editor back under the same key,
 * resurrecting the text the next time the route mounts.
 *
 * This helper publishes an explicit empty draft FIRST (so the subscriber's
 * "no text → clearContent" branch empties the live editor), THEN deletes the
 * entry. By the time the unmount cleanup runs, the editor is empty and the Map
 * has no entry, so it skips the re-save.
 */
export function clearDraftAndNotify(sessionId: string): void {
  const key = draftKey(sessionId);
  const set = listeners.get(key);
  if (set && set.size > 0) {
    // Stage an explicit empty draft, then notify: the subscriber reads
    // `getDraft` (must be present) and, seeing falsy text, clears its editor.
    drafts.set(key, { text: null, attachments: [] });
    for (const fn of set) {
      try {
        fn();
      } catch (err) {
        log.warn('clearDraftAndNotify listener threw:', err);
      }
    }
  }
  drafts.delete(key);
  remoteOptimisticRecoveries.delete(key);
  dropPersistedDraft(sessionId, key);
  recomputeDraftPresence(sessionId);
  syncDraftUrlsToMain();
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

/** Snapshot the recovery prefix before an async editor/session transition. */
export function captureRemoteOptimisticRecoveryCheckpoint(
  sessionId: string,
): RemoteOptimisticRecoveryCheckpoint {
  const recovery = remoteOptimisticRecoveries.get(draftKey(sessionId));
  return {
    revision: recovery?.revision ?? 0,
    textPrefix: [...(recovery?.textPrefix ?? [])],
  };
}

/** Keep the first recovery snapshot while an editor still belongs to the same draft key. */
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

/**
 * Save an editor snapshot taken across an async transition (voice stop/refine).
 * If a remote failure restored text while the transition was waiting, retain
 * the latest recovered prefix and treat the old editor snapshot as its tail.
 */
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

/**
 * Restore a permanently failed remote optimistic send at the end of the
 * already-restored prefix for this composer key. The cursor lives beside the
 * in-memory draft, so failures that settle across reconnects remain FIFO while
 * text/files/comments added during the wait stay after that prefix.
 */
export function restoreRemoteOptimisticDraft(
  sessionId: string,
  fragment: RemoteOptimisticDraftFragment,
  currentOverride?: RemoteOptimisticDraftSnapshot,
  opts?: { recoveryBatch?: object },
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
  if (tiptapDocHasContent(fragment.text)) {
    // Identity belongs to the leading restored message, not a later FIFO fragment.
    if (recovery.textPrefix.length === 0) restoredIntent = fragment.builtInSkillIntent;
    const insertion = insertComposerDocumentForRestore(
      fragment.text!,
      currentText ?? { type: 'doc', content: [] },
      recovery.textPrefix.length,
    );
    restoredText = insertion.document;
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
    // A live caller applies the returned snapshot itself to preserve its focus
    // and selection. A background recovery must notify any mounted view that
    // now owns this key, while keeping the FIFO cursor for later failures.
    silent: effectiveOverride !== undefined,
    preserveRemoteOptimisticRecovery: true,
  });
  const saved = drafts.get(key) ?? restored;
  rememberBatchSnapshot(saved);
  return saved;
}

/**
 * 媒体回收器活引用取证(recycler.ts 的输入框草稿暂存区):全部会话草稿附件的
 * URL。草稿附件和尚未受理的远程乐观发送都是合法的零引用 blob，而这些状态
 * 只在 renderer 内存，main 读不到——存储清理由设置页发起时把这份清单随 IPC
 * 带给 main，回收器把它们当活引用豁免。宁可多报(混着老 xdt-image 地址也
 * 没关系，main 侧只抽 cindy-media 指纹)。
 */
export function getAllDraftAttachmentUrls(): string[] {
  const urls = new Set<string>([...remoteOptimisticAttachmentUrls, ...botGroupOutboxAttachmentUrls, ...botGroupThreadAttachmentUrls]);
  // Owner switches retain each owner's draft so switching back can restore it.
  // Protect every retained namespace as well; reporting only the active owner
  // would leave an old owner's still-restorable attachment eligible for sweep.
  for (const draft of drafts.values()) {
    for (const att of draft.attachments) {
      if (att.url) urls.add(att.url);
      if (att.annotationSourceUrl) urls.add(att.annotationSourceUrl);
    }
    for (const comment of draft.browserComments ?? []) {
      if (comment.screenshot.url) urls.add(comment.screenshot.url);
      if (comment.screenshot.annotationSourceUrl) {
        urls.add(comment.screenshot.annotationSourceUrl);
      }
    }
  }
  return [...urls];
}

/** Keep media referenced by a not-yet-accepted remote outbox item live. */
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

/**
 * Keep media held by group chat messages that left the composer but are still being
 * sent or kept for 重试 live (botGroupOutbox.ts). A separate slot: the task outbox above
 * replaces its own list wholesale.
 */
export function setBotGroupOutboxAttachmentUrls(urls: readonly string[]): void {
  const next = [...new Set(urls)].sort();
  if (
    next.length === botGroupOutboxAttachmentUrls.length &&
    next.every((url, index) => url === botGroupOutboxAttachmentUrls[index])
  ) {
    return;
  }
  botGroupOutboxAttachmentUrls = next;
  syncDraftUrlsToMain();
}

/** Burned-in thread images remain retryable even while their panel is closed. */
export function setBotGroupThreadAttachmentUrls(urls: readonly string[]): void {
  const next = [...new Set(urls)].sort();
  if (next.length === botGroupThreadAttachmentUrls.length && next.every((url, index) => url === botGroupThreadAttachmentUrls[index])) return;
  botGroupThreadAttachmentUrls = next;
  syncDraftUrlsToMain();
}

/**
 * 草稿附件集合变化时把全量 URL 推给 main 登记(多窗口防误删:每个窗口是
 * 独立 renderer 进程、各一份本 Map,别的窗口发起清理时只能靠 main 侧登记表
 * 豁免本窗口的草稿)。按序列化去重,键击级 saveDraft 不产生重复 IPC;上报
 * 失败静默——取证是尽力而为的保护信号,绝不影响输入本身。
 */
let lastReportedDraftUrlsKey = '';
function syncDraftUrlsToMain(): void {
  try {
    const urls = getAllDraftAttachmentUrls();
    const key = urls.join('\n');
    if (key === lastReportedDraftUrlsKey) return;
    lastReportedDraftUrlsKey = key;
    window.electronAPI?.cindyMediaStorage?.reportDraftUrls?.(urls);
  } catch (err) {
    log.warn('draft url report failed:', err);
  }
}

/**
 * chat-text-quote:向会话草稿正文末尾追加一条引用(非 silent——挂载中的
 * ChatInput 立即刷新正文并把光标放到引用右侧)。
 */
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

/**
 * browser-comment-chip:向会话草稿追加一条页面评论(非 silent——挂载中的
 * ChatInput 经 subscribeDraft 立即刷新评论胶囊)。web-browser 插件的
 * useBrowserComment 提交流程调用。
 */
export function appendBrowserCommentToDraft(
  sessionId: string,
  item: BrowserCommentDraftItem,
): void {
  const existing = getDraft(sessionId);
  saveDraft(
    sessionId,
    {
      text: existing?.text ?? null,
      attachments: existing?.attachments ?? [],
      quotes: existing?.quotes ?? [],
      browserComments: [...(existing?.browserComments ?? []), item],
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}

/**
 * Wrap a plain string into a minimal Tiptap doc so it can be fed to
 * `saveDraft({ text })`. Used by the queue-tail-rewind path: when the user
 * cancels a queued message, its already-serialized plain text is re-injected
 * into the ChatInput editor via setContent. mention chips don't survive this
 * round-trip — the text shows as the literal string the chip serialized to
 * (e.g. `@some/path`), which is acceptable for an undo affordance.
 */
export function plainTextToTiptapDoc(text: string): JSONContent {
  return plainTextToComposerDocument(text);
}

/**
 * 递归给文档中所有 text 节点附加 quickStartPill mark（非 text 节点原样保留）。
 * 用于在 plainTextToComposerDocument 生成的规范化文档（含列表/围栏代码块）
 * 上统一加 mark，保证 quick-start 文本即使包含 markdown 列表标记也能
 * 正确渲染，行为与 plainTextToTiptapDoc 真正同构（review 反馈）。
 */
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

/**
 * 与 plainTextToTiptapDoc 相同，但给文本附加 quickStartPill mark，
 * 使编辑器渲染为黑底白字胶囊标签（视觉区分卡片预填 vs 手动输入）。
 * 复用 plainTextToComposerDocument 保证列表/围栏/空段落规范化行为一致，
 * 再递归给所有 text 节点加 mark（review：不能绕过 normalizeComposerDocumentJSON）。
 */
export function quickStartTextToTiptapDoc(text: string): JSONContent {
  const normalized = plainTextToComposerDocument(text);
  return applyQuickStartPillMark(normalized);
}

/**
 * Subscribe to external writes for `sessionId`. Returns an unsubscribe fn.
 * ChatInput uses this to force-setContent when an outside writer (rewind /
 * fork pre-fill) updates the draft for the currently-mounted session.
 */
export function subscribeDraft(sessionId: string, handler: DraftListener): () => void {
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
    if (s.size === 0) listeners.delete(key);
  };
}
