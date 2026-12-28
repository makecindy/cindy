import type { BotGroupSendInput } from './botGroupChat';

export interface BotGroupOutboxOwner { dataOwnerId: string | null; generation: number }
export interface BotGroupOutboxEditSource { groupId: string; clientId: string; revision: number }
export interface BotGroupOutboxStoredEntry {
  input: { groupId: string; clientId: string; text: string; [key: string]: unknown };
  createdAt: number;
  status: 'sending' | 'sent' | 'failed';
  retryAt?: number;
  postRateLimited?: true;
  entryRevision?: number;
  queueOrdinal?: number;
  coordinated?: boolean;
  enqueueOperationId?: string;
  businessSignature?: string;
  editHold?: { operationId: string; revision: number };
  editSource?: BotGroupOutboxEditSource;
  mediaCleanupPending?: true;
  deliveryPending?: true;
  enqueueSource?: BotGroupOutboxEditSource;
  [key: string]: unknown;
}

export const BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED = 'newChat.remoteOutbox.deliveryUnconfirmed';
export const BOT_GROUP_OUTBOX_SEND_FAILED = 'bots.groupChat.composer.sendFailed';

const GROUP_ONLY_TEXT_REJECTION_KEYS: ReadonlySet<string> = new Set([
  'bots.groupChat.errors.mentionUnavailable',
  'bots.groupChat.errors.allBotsMentionDisabled',
  'bots.groupChat.errors.allHumansMentionForbidden',
  'bots.groupChat.errors.quoteUnavailable',
  'bots.groupChat.errors.topicPostForbidden',
  'bots.groupChat.errors.topicLocked',
  'bots.groupChat.errors.topicLockForbidden',
  'bots.groupChat.errors.topicRenameForbidden',
  'bots.groupChat.errors.topicTitleRequired',
]);

export function requiresBotGroupOutboxManualRetry(row: { status: BotGroupOutboxStoredEntry['status']; errorKey?: unknown }): boolean {
  return row.status === 'failed' && row.errorKey === BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED;
}

export function isBotGroupOutboxSendPending(row: {
  status: BotGroupOutboxStoredEntry['status'];
  input: Pick<BotGroupSendInput, 'groupId' | 'conversationKind'>;
  files?: unknown;
  retryable?: unknown;
  retryAt?: number;
  errorKey?: unknown;
}): boolean {
  if (row.status !== 'failed') return row.status === 'sending';
  if (requiresBotGroupOutboxManualRetry(row)) return false;
  const rejectedText = Array.isArray(row.files) && row.files.length === 0
    && row.retryable === false && row.retryAt === undefined
    && (row.errorKey === BOT_GROUP_OUTBOX_SEND_FAILED
      || (row.input.conversationKind === undefined && typeof row.errorKey === 'string' && GROUP_ONLY_TEXT_REJECTION_KEYS.has(row.errorKey)));
  return !rejectedText;
}

export function isExplicitBotGroupOutboxSubmission(row: Pick<BotGroupOutboxStoredEntry, 'coordinated' | 'enqueueOperationId'>): boolean {
  return row.coordinated === true && typeof row.enqueueOperationId === 'string' && row.enqueueOperationId.length > 0;
}
export type BotGroupOutboxStorageRequest = {
  owner: BotGroupOutboxOwner;
} & ({ action: 'list' } | { action: 'put'; entry: BotGroupOutboxStoredEntry }
  | { action: 'remove'; groupId: string; clientId: string });

export interface BotGroupOutboxExecution {
  owner: BotGroupOutboxOwner;
  instanceId: string;
  groupId: string;
  clientId: string;
  entryRevision: number;
  claimToken: string;
}
export interface BotGroupOutboxChanged {
  owner: BotGroupOutboxOwner;
  instanceId: string;
  revision: number;
}
export type BotGroupOutboxCommandRequest = { owner: BotGroupOutboxOwner } & (
  | { action: 'snapshot'; known?: { instanceId: string; revision: number } }
  | { action: 'enqueue'; entry: BotGroupOutboxStoredEntry; enqueueOperationId: string; editSource?: BotGroupOutboxEditSource }
  | { action: 'claim'; groupId: string; clientId: string; entryRevision?: number }
  | { action: 'prepared'; execution: BotGroupOutboxExecution; prepared: readonly unknown[]; attachments: readonly unknown[] }
  | { action: 'fail'; execution: BotGroupOutboxExecution; errorKey: string; retryable: boolean }
  | { action: 'retry'; groupId: string; clientId: string; entryRevision: number }
  | { action: 'edit'; groupId: string; clientId: string; entryRevision: number; operationId: string }
  | { action: 'remove'; groupId: string; clientId: string; entryRevision: number }
  | { action: 'release' }
);
export interface BotGroupOutboxCommandResult extends BotGroupOutboxChanged {
  ok: true;
  entries: BotGroupOutboxStoredEntry[];
  entry?: BotGroupOutboxStoredEntry;
  execution?: BotGroupOutboxExecution;
  accepted?: true;
  unchanged?: boolean;
  legacyNeedsExplicitSubmit?: boolean;
  removed?: Array<{ groupId: string; clientId: string }>;
}

export type BotGroupOutboxServiceInput = BotGroupSendInput;
