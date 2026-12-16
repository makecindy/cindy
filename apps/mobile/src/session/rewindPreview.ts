import type { ChatQuote } from '@cindy/maker-shared/chat-quotes';
import { i18n } from '@/i18n';
import type { ComposerDocument } from '@/session/composerDocument';

export interface RewindPreviewPayload {
  canRewind: boolean;
  code?: 'SESSION_RUNNING';
  runningTurn?: string | null;
  queuedBatchMessages?: { clientId: string; content: string }[];
  conversationOnly?: boolean;
  gitSafetyDisabled?: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
}

interface RewindDraft {
  clientId: string;
  draftText: string;
  draftQuotes: readonly ChatQuote[];
  draftOrderedBody?: string;
  draftDocument?: ComposerDocument;
}

export type RewindPreviewState =
  | { kind: 'idle' }
  | (RewindDraft & { kind: 'loading' })
  | (RewindDraft & {
      kind: 'default';
      queuedBatchMessages?: RewindPreviewPayload['queuedBatchMessages'];
      filesChanged: string[];
      insertions: number;
      deletions: number;
    })
  | (RewindDraft & { kind: 'empty'; queuedBatchMessages?: RewindPreviewPayload['queuedBatchMessages']; note?: string })
  | (RewindDraft & { kind: 'running'; runningTurn: string; queuedBatchMessages?: never })
  | (RewindDraft & { kind: 'error'; errorText: string });

export type CommitReadyRewindState = Extract<RewindPreviewState, { kind: 'default' | 'empty' | 'running' }>;

export function buildRewindPreviewState(
  clientId: string,
  draftText: string,
  raw: unknown,
  draftQuotes: readonly ChatQuote[] = [],
  draftOrderedBody?: string,
  draftDocument?: ComposerDocument,
  confirmation?: { queuedBatch: boolean },
): RewindPreviewState {
  const orderedDraft = draftOrderedBody ? { draftOrderedBody } : {};
  const documentDraft = draftDocument ? { draftDocument } : {};
  const record = readRecord(raw);
  if (record && ('runningTurn' in record || 'code' in record)) {
    const draft = { clientId, draftText, draftQuotes, ...orderedDraft, ...documentDraft };
    if (record.code === 'SESSION_RUNNING' && record.canRewind === false && confirmation) {
      if (confirmation.queuedBatch || record.runningTurn === null || record.queuedBatchMessages) {
        return { ...draft, kind: 'error', errorText: i18n.t('interaction.rewind.batchRunning') };
      }
      if (typeof record.runningTurn === 'string' && /^[a-f0-9]{64}$/.test(record.runningTurn)) {
        return { ...draft, kind: 'running', runningTurn: record.runningTurn };
      }
    }
    return { ...draft, kind: 'error', errorText: i18n.t('interaction.rewind.readError') };
  }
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
  return state.kind === 'default' || state.kind === 'empty' || state.kind === 'running';
}

export function rewindCommitBindOpts(
  state: CommitReadyRewindState,
): { stopIfRunning?: true; allowFileRestore?: false; confirmedBatchClientIds?: readonly string[] } | undefined {
  if (state.kind === 'running') return { stopIfRunning: true, allowFileRestore: false };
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
