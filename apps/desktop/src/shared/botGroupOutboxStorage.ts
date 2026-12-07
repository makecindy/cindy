import type { BotGroupSendInput } from './botGroupChat';

/** Local main/renderer contract; never exposed through device-link. */
export interface BotGroupOutboxOwner { dataOwnerId: string | null; generation: number }
export interface BotGroupOutboxEditSource { groupId: string; clientId: string; revision: number }
export interface BotGroupOutboxStoredEntry {
  input: { groupId: string; clientId: string; text: string; [key: string]: unknown };
  createdAt: number;
  status: 'sending' | 'sent' | 'failed';
  /** A rate-limited entry has one queued retry while sending, or needs explicit retry when failed. */
  retryAt?: number;
  /** The actual message write, after any preflight reads, has already been rate-limited. */
  postRateLimited?: true;
  /** Main-issued local execution generation, independent of the network clientId. */
  entryRevision?: number;
  queueOrdinal?: number;
  coordinated?: boolean;
  enqueueOperationId?: string;
  businessSignature?: string;
  editHold?: { operationId: string; revision: number };
  /** Retained until the source tombstone and reference release have completed. */
  editSource?: BotGroupOutboxEditSource;
  /** A same-ID replacement committed before its obsolete media refs were removed. */
  mediaCleanupPending?: true;
  /** Host admitted a send, but has not committed its receipt or refusal. */
  deliveryPending?: true;
  /** Immutable operation identity, retained even after editSource cleanup. */
  enqueueSource?: BotGroupOutboxEditSource;
  [key: string]: unknown;
}

export const BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED = 'newChat.remoteOutbox.deliveryUnconfirmed';

export function requiresBotGroupOutboxManualRetry(row: { status: BotGroupOutboxStoredEntry['status']; errorKey?: unknown }): boolean {
  return row.status === 'failed' && row.errorKey === BOT_GROUP_OUTBOX_DELIVERY_UNCONFIRMED;
}
/** Embedded Desktop could adopt a row on read. Only an enqueue records user submission. */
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
  /** Snapshot reads never claim. All entries are committed Main facts. */
  entries: BotGroupOutboxStoredEntry[];
  entry?: BotGroupOutboxStoredEntry;
  execution?: BotGroupOutboxExecution;
  accepted?: true;
  unchanged?: boolean;
  /** Host-owned legacy rows remain visible but require an explicit user submit. */
  legacyNeedsExplicitSubmit?: boolean;
  removed?: Array<{ groupId: string; clientId: string }>;
}

/** Main reconstructs this from its saved original input and prepared attachments. */
export type BotGroupOutboxServiceInput = BotGroupSendInput;
