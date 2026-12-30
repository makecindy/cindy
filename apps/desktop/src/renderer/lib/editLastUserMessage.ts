import { ApiError } from '@/lib/httpClient';
import { isRemoteExecBackgroundWakeupClientId } from '@cindy/maker-shared/synthetic-trigger';
import { rewindCommit as rewindCommitService } from '@/lib/sessionService';
import { listMessagesFor } from '@/lib/makerTransport';
import { makerChatStore } from '@/lib/makerChatStore';
import { emitPatch as emitSessionPatch } from '@/lib/sessionsBus';
import {
  areAttachedFileSnapshotsEqual,
  captureDraftRecoveryScope,
  draftHasContent,
  plainTextToTiptapDoc,
  tiptapDocHasContent,
  type ComposerDraft,
} from '@/lib/composerDraftStore';
import { parseChatQuoteSegments } from '@/lib/chatQuotes';
import { insertComposerDocumentForRestore } from '@/lib/composerListDocument';
import {
  prependLegacyQuotesToComposerDocument,
  quoteSegmentsToComposerDocument,
} from '@/lib/composerQuoteDocument';
import type { JSONContent } from '@tiptap/core';
import { expandGhostCommand } from '@/cindy-brain/ghostCommand';
import { filterGhostsForWorkdir } from '@/cindy-brain/ghostWorkdirFilter';
import {
  buildRewindDraftAttachments,
  dropMissingAnnotationSources,
  hasRestorableAnnotationSources,
  type RewindDraftImage,
} from '@/lib/rewindDraftAttachments';
import type { AttachedFile } from '@/lib/fileTypes';
import type { FileRef, PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { Session } from '@/lib/ccAgent.types';
import type { AgentInputReference } from '../../shared/agentInputQueue';
import { isEditableVisibleUserRow } from '../../shared/interruptedTurn';

export interface CommitEditAndResendOptions {
  sessionId: string;
  clientId: string;
  text: string;
  images?: readonly RewindDraftImage[];
  files?: readonly FileRef[];
  fallbackWorkingDir: string;
  quotesEncoded?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  allowFileRestore?: boolean;
  onSessionRunning?: () => void;
  isCurrent?: () => boolean;
}

export type DraftRecoveryScope = ReturnType<typeof captureDraftRecoveryScope>;

export interface CommitEditAndResendDeps {
  rewindCommit: (
    sessionId: string,
    clientId: string,
    opts?: { allowFileRestore?: boolean },
  ) => Promise<Session>;
  emitPatch: typeof emitSessionPatch;
  dropMessagesFromClientId: (sessionId: string, clientId: string) => void;
  sendMessage: typeof makerChatStore.sendMessage;
  captureDraftRecovery?: (sessionId: string) => DraftRecoveryScope;
  saveDraftFallback: (
    sessionId: string,
    document: JSONContent | null,
    attachments: AttachedFile[],
    recoveryScope?: DraftRecoveryScope,
  ) => void;
  hasPendingQueue: (sessionId: string) => boolean;
  isMessagePendingPersist?: (sessionId: string, clientId: string) => boolean;
  fetchLatestUserMessageClientId: (sessionId: string) => Promise<string | null>;
  expandForSend?: (text: string, workingDir?: string | null) => string;
}

function mergeAttachmentsForFallback(
  existing: readonly AttachedFile[],
  restored: readonly AttachedFile[],
): AttachedFile[] {
  if (existing.length === 0) return [...restored];
  if (restored.length === 0) return [...existing];
  const merged = [...existing];
  for (const file of restored) {
    if (
      merged.some(
        (item) =>
          item.id === file.id ||
          areAttachedFileSnapshotsEqual(item, file) ||
          (JSON.stringify(item.annotationStrokes ?? null) === JSON.stringify(file.annotationStrokes ?? null) &&
            ((Boolean(file.path) &&
              item.path === file.path &&
              item.name === file.name &&
              item.base64 === file.base64) ||
              (Boolean(file.url) && item.url === file.url))),
      )
    ) {
      continue;
    }
    merged.push(file);
  }
  return merged;
}

function mergeComposerDraftForFallback(
  existing: ComposerDraft | undefined,
  document: JSONContent | null,
  attachments: readonly AttachedFile[],
): ComposerDraft {
  const existingText = prependLegacyQuotesToComposerDocument(
    existing?.text ?? null,
    existing?.quotes ?? [],
  );
  const hasExistingText = tiptapDocHasContent(existingText);
  const hasRestoredText = tiptapDocHasContent(document);

  let nextText: JSONContent | null;
  if (hasExistingText && hasRestoredText) {
    nextText =
      JSON.stringify(existingText) === JSON.stringify(document)
        ? existingText
        : insertComposerDocumentForRestore(existingText!, document!).document;
  } else if (hasRestoredText) {
    nextText = document;
  } else {
    nextText = existingText;
  }

  return {
    ...(existing ?? {}),
    text: nextText,
    attachments: mergeAttachmentsForFallback(existing?.attachments ?? [], attachments),
    ...(existing?.quotes?.length ? { quotes: [] } : {}),
  };
}

function defaultExpandForSend(text: string, workingDir?: string | null): string {
  try {
    const ghosts = window.electronAPI?.ghosts?.listSync?.().ghosts ?? [];
    return expandGhostCommand(text, filterGhostsForWorkdir(ghosts, workingDir));
  } catch {
    return text;
  }
}

const defaultDeps: CommitEditAndResendDeps = {
  rewindCommit: (sessionId, clientId, opts) =>
    rewindCommitService(sessionId, clientId, {
      requireLatestUser: true,
      ...(opts?.allowFileRestore === false ? { allowFileRestore: false } : {}),
    }),
  emitPatch: emitSessionPatch,
  dropMessagesFromClientId: (sessionId, clientId) =>
    makerChatStore.dropMessagesFromClientId(sessionId, clientId),
  sendMessage: (...args) => makerChatStore.sendMessage(...args),
  captureDraftRecovery: (sessionId) => captureDraftRecoveryScope(sessionId),
  saveDraftFallback: (sessionId, document, attachments, recoveryScope) => {
    const scope = recoveryScope ?? captureDraftRecoveryScope(sessionId);
    scope.flush();
    const existing = scope.get();
    if (!draftHasContent(existing)) {
      scope.clearVoiceDictation();
    }
    scope.save(mergeComposerDraftForFallback(existing, document, attachments));
  },
  hasPendingQueue: (sessionId) =>
    makerChatStore.getSnapshot(sessionId).pendingQueue.some(
      (entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId),
    ),
  isMessagePendingPersist: (sessionId, clientId) =>
    makerChatStore.getSnapshot(sessionId).messages.some(
      (message) => message.clientId === clientId && message.isPendingPersist === true,
    ),
  fetchLatestUserMessageClientId: (sessionId) => fetchLatestUserMessageClientIdViaDb(sessionId),
  expandForSend: defaultExpandForSend,
};

type LatestUserRow = {
  id: string;
  clientId: string;
  role: string;
  createdAt: number | string;
  content?: unknown;
  agentMeta?: unknown;
};

const rowTs = (v: number | string): number => (typeof v === 'number' ? v : Date.parse(v));

export async function fetchLatestUserMessageClientIdViaDb(
  sessionId: string,
): Promise<string | null> {
  const PAGE_SIZE = 50;
  const MAX_PAGES = 40;
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = (await listMessagesFor(sessionId, {
      limit: PAGE_SIZE,
      ...(before ? { before } : {}),
    })) as LatestUserRow[];
    if (rows.length === 0) return null;

    let latestUser: LatestUserRow | null = null;
    let oldest: LatestUserRow = rows[0];
    for (const row of rows) {
      if (
        rowTs(row.createdAt) < rowTs(oldest.createdAt) ||
        (rowTs(row.createdAt) === rowTs(oldest.createdAt) && row.id < oldest.id)
      ) {
        oldest = row;
      }
      if (!isEditableVisibleUserRow(row)) continue;
      if (
        !latestUser ||
        rowTs(row.createdAt) > rowTs(latestUser.createdAt) ||
        (rowTs(row.createdAt) === rowTs(latestUser.createdAt) && row.id > latestUser.id)
      ) {
        latestUser = row;
      }
    }
    if (latestUser) return latestUser.clientId;
    if (rows.length < PAGE_SIZE) return null;
    before = oldest.id;
  }
  return null;
}

export async function commitEditAndResend(
  opts: CommitEditAndResendOptions,
  deps: CommitEditAndResendDeps = defaultDeps,
): Promise<boolean> {
  const draftRecovery = deps.captureDraftRecovery?.(opts.sessionId);
  const images =
    opts.images && hasRestorableAnnotationSources(opts.images)
      ? await dropMissingAnnotationSources(opts.images)
      : opts.images;
  const attachments = buildRewindDraftAttachments({
    images,
    files: opts.files,
  });
  if (!opts.text.trim() && attachments.length === 0) {
    throw new Error('edit-last-message: refusing to resend empty message');
  }

  if (deps.hasPendingQueue(opts.sessionId)) {
    throw new ApiError('EDIT_QUEUE_NOT_EMPTY', 0, 'pending queue is not empty');
  }

  if (deps.isMessagePendingPersist?.(opts.sessionId, opts.clientId)) {
    throw new ApiError('EDIT_MESSAGE_NOT_PERSISTED', 0, 'target message has not been persisted yet');
  }

  const latestUserClientId = await deps.fetchLatestUserMessageClientId(opts.sessionId);
  if (latestUserClientId === null) {
    throw new ApiError('EDIT_MESSAGE_NOT_PERSISTED', 0, 'target message has not been persisted yet');
  }
  if (latestUserClientId !== opts.clientId) {
    throw new ApiError('EDIT_NOT_LAST_MESSAGE', 0, 'target is no longer the latest user message');
  }

  if (opts.isCurrent) {
    if (deps.hasPendingQueue(opts.sessionId)) {
      throw new ApiError('EDIT_QUEUE_NOT_EMPTY', 0, 'pending queue is not empty');
    }
    if (!opts.isCurrent()) {
      throw new ApiError('EDIT_INTERRUPTED', 0, 'edit is no longer current');
    }
  }

  const session =
    opts.allowFileRestore === false
      ? await deps.rewindCommit(opts.sessionId, opts.clientId, { allowFileRestore: false })
      : await deps.rewindCommit(opts.sessionId, opts.clientId);

  deps.emitPatch(opts.sessionId, {
    sdkSessionId: session.sdkSessionId,
    contextTokens: 0,
    contextWindow: 0,
    updatedAt: session.updatedAt,
    userSendAt: session.userSendAt,
  });
  deps.dropMessagesFromClientId(opts.sessionId, opts.clientId);

  const dispatched = await deps.sendMessage(
    opts.sessionId,
    (deps.expandForSend ?? defaultExpandForSend)(opts.text, session.workingDir ?? opts.fallbackWorkingDir ?? null),
    session.model,
    session.effort,
    session.permissionMode,
    session.workingDir ?? opts.fallbackWorkingDir,
    attachments.length > 0 ? attachments : undefined,
    undefined,
    opts.quotesEncoded ||
    opts.agentReferences?.length ||
    opts.pastedTextRanges?.length ||
    opts.slashCommandRanges !== undefined
      ? {
          ...(opts.quotesEncoded ? { quotesEncoded: true } : {}),
          ...(opts.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
          ...(opts.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
          ...(opts.slashCommandRanges !== undefined ? { slashCommandRanges: opts.slashCommandRanges } : {}),
        }
      : undefined,
  );
  if (!dispatched) {
    const document = opts.quotesEncoded
      ? quoteSegmentsToComposerDocument(parseChatQuoteSegments(opts.text))
      : opts.text.trim()
        ? plainTextToTiptapDoc(opts.text)
        : null;
    if (draftRecovery) {
      deps.saveDraftFallback(opts.sessionId, document, attachments, draftRecovery);
    } else {
      deps.saveDraftFallback(opts.sessionId, document, attachments);
    }
    return false;
  }
  return true;
}

export function watchForNewTurn(sessionId: string): {
  hasStarted: () => boolean;
  hasNewMessage: () => boolean;
  hasQueuedMessage: () => boolean;
} {
  const latestTurnStart = () => {
    const { startedAt, lastStartedAt } = makerChatStore.getSnapshot(sessionId).agentStatus;
    return startedAt ?? lastStartedAt ?? null;
  };
  const latestMessage = () =>
    makerChatStore.getSnapshot(sessionId).messages.findLast(isEditableVisibleUserRow)?.clientId;
  const latestHostTurn = () => makerChatStore.getSnapshot(sessionId).lastHostTurn;
  const turnBefore = latestTurnStart();
  const hostTurnBefore = latestHostTurn();
  const messageBefore = latestMessage();
  return {
    hasStarted: () => {
      const hostTurn = latestHostTurn();
      return latestTurnStart() !== turnBefore
        || (hostTurnBefore !== undefined
          && (hostTurn?.runtime !== hostTurnBefore.runtime || hostTurn.seq !== hostTurnBefore.seq));
    },
    hasNewMessage: () => latestMessage() !== messageBefore,
    hasQueuedMessage: () => defaultDeps.hasPendingQueue(sessionId),
  };
}

export interface RunningRetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const RUNNING_RETRY_DEFAULTS = { attempts: 20, delayMs: 750 } as const;

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function commitEditAndResendWithRunningRetry(
  opts: CommitEditAndResendOptions,
  deps: CommitEditAndResendDeps = defaultDeps,
  retry: RunningRetryOptions = {},
): Promise<boolean> {
  const attempts = retry.attempts ?? RUNNING_RETRY_DEFAULTS.attempts;
  const delayMs = retry.delayMs ?? RUNNING_RETRY_DEFAULTS.delayMs;
  const sleep = retry.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await commitEditAndResend(opts, deps);
    } catch (err) {
      const isRunning = err instanceof ApiError && err.code === 'SESSION_RUNNING';
      if (!isRunning || attempt >= attempts) throw err;
      if (attempt === 0) opts.onSessionRunning?.();
      await sleep(delayMs);
    }
  }
}
