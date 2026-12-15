import type { ChatQuote } from '@cindy/maker-shared/chat-quotes';
import { isCanonicalBase64 } from '@cindy/maker-shared';
import { MOBILE_MAX_ATTACHMENTS } from '@/session/attachments';
import { isRewindFilePath, isRewindImageMimeType, isRewindImageRef } from '@/session/rewindAttachmentSource';
import { buildMessageEditAttachments } from '@/session/messageEdit';
import type { NormalizedAttachment } from '@/session/messageNormalize';
import { i18n } from '@/i18n';
import type { ComposerDocument } from '@/session/composerDocument';

export function buildRewindDraftAttachments(
  attachments: readonly NormalizedAttachment[],
  sessionId: string,
  clientId: string,
) {
  const reusable = attachments.flatMap(item => {
    if (item.kind === 'file') return item.path && isRewindFilePath(item.path) ? [item] : [];
    if (!item.uri) return [];
    if (isRewindImageRef(item.uri, sessionId)) return [item];
    const mimeType = /^data:(image\/[a-z]+);base64,/.exec(item.uri)?.[1];
    return mimeType && isRewindImageMimeType(mimeType) ? [{ ...item, mimeType }] : [];
  });
  return buildMessageEditAttachments(reusable, `rewind:${clientId}`)
    .filter(file => file.base64 === undefined || (file.base64 && isCanonicalBase64(file.base64)))
    .slice(0, MOBILE_MAX_ATTACHMENTS);
}

export interface RewindPreviewPayload {
  canRewind: boolean;
  queuedBatchMessages?: { clientId: string; content: string }[];
  conversationOnly?: boolean;
  gitSafetyDisabled?: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
}

export type RewindPreviewState =
  | { kind: 'idle' }
  | {
      kind: 'loading';
      clientId: string;
      draftText: string;
      draftQuotes: readonly ChatQuote[];
      draftOrderedBody?: string;
      draftDocument?: ComposerDocument;
    }
  | {
      kind: 'default';
      queuedBatchMessages?: RewindPreviewPayload['queuedBatchMessages'];
      clientId: string;
      draftText: string;
      draftQuotes: readonly ChatQuote[];
      draftOrderedBody?: string;
      draftDocument?: ComposerDocument;
      filesChanged: string[];
      insertions: number;
      deletions: number;
    }
  | {
      kind: 'empty';
      queuedBatchMessages?: RewindPreviewPayload['queuedBatchMessages'];
      clientId: string;
      draftText: string;
      draftQuotes: readonly ChatQuote[];
      draftOrderedBody?: string;
      draftDocument?: ComposerDocument;
      note?: string;
    }
  | {
      kind: 'error';
      clientId: string;
      draftText: string;
      draftQuotes: readonly ChatQuote[];
      draftOrderedBody?: string;
      draftDocument?: ComposerDocument;
      errorText: string;
    };

export type CommitReadyRewindState = Extract<RewindPreviewState, { kind: 'default' | 'empty' }>;

export function buildRewindPreviewState(
  clientId: string,
  draftText: string,
  raw: unknown,
  draftQuotes: readonly ChatQuote[] = [],
  draftOrderedBody?: string,
  draftDocument?: ComposerDocument,
): RewindPreviewState {
  const orderedDraft = draftOrderedBody ? { draftOrderedBody } : {};
  const documentDraft = draftDocument ? { draftDocument } : {};
  const payload = normalizeRewindPreviewPayload(raw);
  if (!payload) {
    return {
      kind: 'error',
      clientId,
      draftText,
      draftQuotes,
      ...orderedDraft,
      ...documentDraft,
      errorText: i18n.t('interaction.rewind.readError'),
    };
  }

  const files = payload.filesChanged ?? [];
  const batch = payload.queuedBatchMessages?.length ? { queuedBatchMessages: payload.queuedBatchMessages } : {};
  if (payload.canRewind && files.length > 0) {
    return {
      kind: 'default',
      ...batch,
      clientId,
      draftText,
      draftQuotes,
      ...orderedDraft,
      ...documentDraft,
      filesChanged: files,
      insertions: payload.insertions ?? 0,
      deletions: payload.deletions ?? 0,
    };
  }

  if (payload.canRewind) {
    return {
      kind: 'empty',
      ...batch,
      clientId,
      draftText,
      draftQuotes,
      ...orderedDraft,
      ...documentDraft,
      ...(payload.conversationOnly
        ? {
            note: payload.gitSafetyDisabled
              ? i18n.t('interaction.rewind.gitSafetyDisabledNote')
              : i18n.t('interaction.rewind.conversationOnlyNote'),
          }
        : {}),
    };
  }

  return {
    kind: 'empty',
    ...batch,
    clientId,
    draftText,
    draftQuotes,
    ...orderedDraft,
    ...documentDraft,
    note: payload.error || i18n.t('interaction.rewind.noFilesNote'),
  };
}

export function isCommitReadyRewindState(state: RewindPreviewState): state is CommitReadyRewindState {
  return state.kind === 'default' || state.kind === 'empty';
}

export function rewindCommitBindOpts(
  state: CommitReadyRewindState,
): { allowFileRestore?: false; confirmedBatchClientIds?: readonly string[] } | undefined {
  if (state.kind !== 'empty' && !state.queuedBatchMessages?.length) return undefined;
  return {
    ...(state.kind === 'empty' ? { allowFileRestore: false as const } : {}),
    ...(state.queuedBatchMessages?.length ? { confirmedBatchClientIds: state.queuedBatchMessages.map(row => row.clientId) } : {}),
  };
}

function normalizeRewindPreviewPayload(value: unknown): RewindPreviewPayload | null {
  const record = readRecord(value);
  if (!record || typeof record.canRewind !== 'boolean') return null;
  return {
    canRewind: record.canRewind,
    queuedBatchMessages: Array.isArray(record.queuedBatchMessages)
      ? record.queuedBatchMessages.filter((row): row is { clientId: string; content: string } =>
        !!row && typeof row === 'object' && typeof row.clientId === 'string' && typeof row.content === 'string')
      : undefined,
    conversationOnly: record.conversationOnly === true,
    gitSafetyDisabled: record.gitSafetyDisabled === true,
    error: typeof record.error === 'string' ? record.error : undefined,
    filesChanged: readStringArray(record.filesChanged),
    insertions: readFiniteNumber(record.insertions),
    deletions: readFiniteNumber(record.deletions),
  };
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
