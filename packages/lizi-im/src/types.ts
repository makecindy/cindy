import type { AttachmentRef } from './feishu/incomingContent.js';
import type { Logger } from './logger.js';

export type IMSecretReadResult =
  | { kind: 'value'; value: string }
  | { kind: 'missing' }
  | { kind: 'error' };

export interface IMHost {
  secrets: {
    write(name: string, plaintext: string): boolean;
    read(name: string): string | null;
    readResult?(name: string): IMSecretReadResult;
    revision?(name: string): string;
    remove(name: string): void;
    removeConfirmed?(name: string): boolean;
    prepareTelegramBinding?(token: string, ownerUserId: string): (() => boolean) | null;
    readDiscordBinding?(prefix: string): { token: string | null; ownerUserId: string | null };
    prepareDiscordBinding?(prefix: string, token: string, ownerUserId: string): ((assertCommit?: () => void) => boolean) | null;
    isAvailable(): boolean;
  };

  ipc: {
    throwIpcError(code: 'INVALID_PARAMS', message: string): never;
    handle(
      channel: string,
      handler: (payload?: unknown) => Promise<unknown> | unknown,
    ): void;
    broadcast(channel: string, payload: unknown): void;
  };

  accountScope?: {
    capture(): unknown | null;
    isCurrent(token: unknown): boolean;
    run<T>(token: unknown, operation: () => Promise<T>): Promise<T>;
  };

  paths: {
    feishuMediaDir: string;
    discordMediaDir?: string;
    telegramMediaDir?: string;
    wecomMediaDir?: string;
  };

  media?: IMHostMediaCache;

  files?: IMHostFileStaging;

  httpPostForm(url: string, form: URLSearchParams): Promise<{ status: number; body: unknown }>;

  httpGetJson?(url: string): Promise<{ status: number; body: unknown }>;

  createLogger?(scope: string): Logger;
}

export interface IMHostFileStaging {
  stage(params: {
    integration: 'imessage' | 'feishu' | 'discord' | 'telegram' | 'wecom' | 'dingtalk';
    buffer: Uint8Array;
    fileName: string;
  }): Promise<{ absPath: string; discard: () => Promise<void> }>;
}

export interface IMHostMediaCache {
  cacheImage(params: {
    integration: 'imessage' | 'feishu' | 'discord' | 'telegram' | 'dingtalk' | 'wecom';
    token: string;
    buffer: Uint8Array;
    mimeType: string;
    staging?: boolean;
  }): Promise<{
    absPath: string;
    url: string;
    mimeType?: string;
    discard?: () => Promise<void>;
  }>;
  cacheMedia?(params: {
    integration: 'imessage' | 'feishu' | 'discord' | 'telegram' | 'wecom';
    token: string;
    buffer: Uint8Array;
    mimeType: string;
  }): Promise<{
    absPath: string;
    url: string;
    mimeType: string;
    discard?: () => Promise<void>;
  }>;
  getCachedImage(
    integration: 'imessage' | 'feishu' | 'discord' | 'telegram' | 'dingtalk' | 'wecom',
    token: string,
    options?: {
      shouldReuse?: () => boolean;
      staging?: boolean;
    },
  ): Promise<{ absPath: string; url: string; mimeType: string } | null>;
  resolveMediaUrl(url: string): string | null;
  fetchRemoteImage?(
    url: string,
    maxBytes: number,
  ): Promise<{ buffer: Uint8Array; mimeType?: string }>;
}

export interface IMAttachment {
  kind: 'image' | 'file';
  absPath: string;
  originalName: string;
  mimeType: string;
  url?: string;
}

export interface IMUnsupportedEntry {
  type: string;
  label: string;
  retrievable?: boolean;
}

export interface IMMessageEvent {
  assertCurrent?(): void;
  admissionCommitted?(): void;
  delivery?: {
    isCancelled?(): boolean;
    cancelPending?(): number;
    awaitPersistence(): void;
    defer(): void;
    accept(): void;
  };
  interactionSource?: {
    chatName?: string;
    threadName?: string;
    senderName?: string;
    messageUrl?: string;
  };
  channelName: string;
  senderId: string;
  chatId: string;
  contextId: string;
  messageId: string;
  text: string;
  invoked?: boolean;
  speaker?: { id: string; name: string; username?: string; isOwner: boolean };
  verifiedOwnerRespondentId?: string;
  ambient?: boolean;
  protectedContent?: boolean;
  attachments: IMAttachment[];
  unsupported: IMUnsupportedEntry[];
  threadTs?: string;
  scopeKey?: string;
  replyContext?: {
    sentAt?: number;
    messageId?: string;
    author: string;
    text: string;
    isBot?: boolean;
    attachmentCount?: number;
    unavailableAttachments?: string[];
  };
  imessageReplyGuid?: string;
  feishuTopicParentId?: string;
  feishuReplyAttachments?: AttachmentRef[];
  feishuTopicRootId?: string;
  replyThread?: { rootMessageId: string; threadId: string; parentMessageId?: string };
  raw?: unknown;
  groupContextLane?: { chatId: string; threadId: string };
  inboxIdentity?: string;
  inboxAliases?: string[];
  discordReplyReference?: { messageId: string; channelId?: string };
  telegramHistoryTrigger?: { message_id: number; date: number; media_group_id?: string; reply_to_message?: { message_id: number } };
}

export interface IMCardActionEvent {
  actorIsOwner?: boolean;
  actorId?: string;
  channelName: string;
  senderId: string;
  chatId: string;
  messageId: string;
  buttonId: string;
  payload: Record<string, unknown>;
  threadTs?: string;
  scopeKey?: string;
}

export type IMErrorCode =
  | 'invalid-token'
  | 'provider-api'
  | 'network'
  | 'secret-unavailable';

export type IMStatus =
  | { kind: 'idle'; resumeKey?: string }
  | { kind: 'connecting' }
  | { kind: 'connected'; appId: string; resumeKey?: string }
  | { kind: 'conflict'; appId: string; resumeKey?: string }
  | { kind: 'offline'; appId: string }
  | { kind: 'error'; reason: string; code?: IMErrorCode; resumeKey?: string };

export interface InteractiveCardButton {
  id: string;
  label: string;
  type?: 'primary' | 'default' | 'danger';
  payload?: Record<string, unknown>;
}

export interface InteractiveCardSpec {
  title?: string;
  body: string;
  buttons: InteractiveCardButton[];
  buttonLayout?: 'row' | 'list';
  verbatim?: InteractiveCardVerbatim;
}

export interface InteractiveCardVerbatim {
  text: string;
  full: string;
}

export type StreamingPlanItemStatus = 'pending' | 'in_progress' | 'completed';

export interface StreamingPlanItem {
  content: string;
  status: StreamingPlanItemStatus;
}

export interface StreamingPlanSnapshot {
  title: string;
  items: readonly StreamingPlanItem[];
  omittedBefore?: number;
  omittedAfter?: number;
  omittedBeforeLabel?: string;
  omittedAfterLabel?: string;
}

export interface StreamingProcessRecord {
  title: string;
  lines: readonly string[];
  plan?: StreamingPlanSnapshot;
}

export interface StreamingReplaceOptions {
  plan?: StreamingPlanSnapshot | null;
}

export interface StreamingFinalizeOptions {
  process?: StreamingProcessRecord;
  plan?: StreamingPlanSnapshot;
}

export interface StreamingTextHandle {
  readonly messageId: string;
  append(delta: string): void;
  replace(fullText: string, options?: StreamingReplaceOptions): void;
  finalize(finalText: string, options?: StreamingFinalizeOptions): Promise<void>;
  close(): void;
  addExtraImageAbsPath?(absPath: string): void;
}

export interface SendFileResult {
  ok: boolean;
  reason?:
    | 'NOT_FOUND'
    | 'EMPTY'
    | 'TOO_LARGE'
    | 'UPLOAD_FAIL'
    | 'SEND_FAIL'
    | 'FILE_ACCESS_DENIED'
    | 'SEND_REJECTED'
    | `SEND_REJECTED:${number}`;
  messageId?: string;
}
