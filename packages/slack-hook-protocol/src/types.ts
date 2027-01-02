import type { FeishuCardRequest, FeishuCardResult, FeishuCardSubmission, FeishuCardReceipt } from './feishuCards';

export const HOOK_PROTOCOL_VERSION = 1;

export const HOOK_MAX_FRAME_CHARS = 48 * 1024 * 1024;

export const HOOK_MESSAGE_TYPES = [
  'hello',
  'welcome',
  'ping',
  'pong',
  'task.dispatch',
  'task.ack',
  'turn.end',
  'turn.delivery',
  'x.media.init',
  'x.media.append',
  'x.media.finalize',
  'x.media.abort',
  'x.media.result',
  'turn.progress',
  'turn.reopen',
  'msg.op',
  'msg.op.result',
  'bind.start',
  'bind.update',
  'bind.revoke',
  'provider.bind.start',
  'provider.bind.cancel',
  'provider.bind.confirm',
  'provider.bind.revoke',
  'provider.bind.select',
  'provider.bind.selection',
  'provider.bind.update',
  'provider.bind.state',
  'query.request',
  'query.response',
  'task.cancel',
  'session.archive',
  'feishu.card.request',
  'feishu.card.result',
  'feishu.card.submit',
  'feishu.card.receipt',
  'interaction.request',
  'interaction.decision',
  'interaction.cancel',
  'prefs.get',
  'prefs.set',
  'prefs.state',
  'provider.prefs.get',
  'provider.prefs.set',
  'provider.prefs.state',
  'tool.request',
  'tool.response',
  'bind.state',
  'group.message',
  'lifecycle.preference',
  'provider.behavior.get',
  'provider.behavior.set',
  'provider.behavior.state',
  'provider.commands.set',
] as const;

export type HookMessageType = (typeof HOOK_MESSAGE_TYPES)[number];

export interface HookEnvelope<TType extends HookMessageType, TPayload> {
  v: number;
  type: TType;
  id: string;
  ts: number;
  payload: TPayload;
}

export interface HookStatusReactions {
  queued: string;
  processing: readonly string[];
  error: string;
  expressiveError?: readonly string[];
}

export interface HelloPayload {
  protocolVersion: number;
  deviceId: string;
  deviceName: string;
  workspaces: string[];
  defaultWorkspace?: string | null;
  agents: string[];
  features?: string[];
  lifecycleAnnouncement?: boolean;
  statusReactions?: HookStatusReactions;
}

export interface WelcomePayload {
  serverName: string;
  features: string[];
}

export type PingPayload = Record<string, never>;
export type PongPayload = Record<string, never>;

export interface TaskDispatchOptions {
  model?: string | null;
  permissionMode?: string | null;
  agentKind?: string | null;
  effort?: string | null;
}

export const DISCORD_EXTENDED_UPLOAD_FEATURE = 'discord-upload-25m-v1';
export const DISCORD_STANDARD_UPLOAD_LIMIT = 20 * 1024 * 1024;
export const ATTACHMENT_UPLOAD_FEATURE = 'attachment-upload-v1';
export const MAX_ATTACHMENT_UPLOADS = 128;
export const ATTACHMENT_LIMITS = {
  telegram: 50 * 1024 * 1024,
  discord: 25 * 1024 * 1024 - 1,
  wecom: 50 * 1024 * 1024,
  dingtalk: 20 * 1024 * 1024,
  feishu: 30 * 1024 * 1024,
  slack: 1_000_000_000,
} as const;
export const TELEGRAM_UPLOAD_FEATURE = 'telegram-upload-v1';
export const TELEGRAM_LOCAL_UPLOAD = 'telegram-local-upload-2000000000-v1';
export const TELEGRAM_LOCAL_DOWNLOAD = 'telegram-local-download-2000000000-v1';
export const TELEGRAM_DOWNLOAD_CHUNKS = 'telegram-task-file-chunks-v1';
export const TELEGRAM_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
export const TELEGRAM_LOCAL_LIMIT = 2_000_000_000;
export const TELEGRAM_UPLOAD_CHUNK = 1024 * 1024;
export const TELEGRAM_UPLOAD_LIMIT = ATTACHMENT_LIMITS.telegram;

export interface TaskAttachment {
  telegramDownload?: { id: string; size: number };
  telegramUploadId?: string;
  attachmentUploadId?: string;
  name: string | null;
  mimeType: string;
  dataBase64: string;
}

export const SUPPORTED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export function isSupportedImageMime(mime: string): boolean {
  const m = mime.trim().toLowerCase();
  if (m === 'image/jpg') return true;
  return (SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(m);
}

export interface ThreadContextEntry {
  messageId?: string;
  replyToMessageId?: string | null;
  authorId?: string;
  author: string;
  text: string;
  isBot?: boolean;
  ownerPrincipalId?: string;
  ownerName?: string;
}

export interface FeishuGroupContext {
  chatId: string;
  mentioned: boolean;
  repliedToBot: boolean;
  inThread: boolean;
  chatMode: 'group' | 'topic' | null;
  replyInThread?: boolean;
}

export type FeishuGroupDecision = 'legacy' | 'ignore' | 'origin' | 'thread';

export interface TaskSource {
  feishuGroup?: FeishuGroupContext;
  xContext?: { requesterId: string; requesterName?: string; truncated: boolean };
  im: string;
  channelName?: string | null;
  teamId?: string | null;
  teamName?: string | null;
  threadContext?: ThreadContextEntry[];
  triggerMessageId?: string | null;
  userText?: string;
  ownerLocale?: string | null;
}

export interface TaskDispatchPayload {
  requestId: string;
  externalKey: string;
  workspace: string | null;
  sessionId: string | null;
  prompt: string;
  options?: TaskDispatchOptions;
  attachments?: TaskAttachment[];
  source?: TaskSource;
}

export const TASK_ACK_RESULTS = ['accepted', 'queued', 'rejected'] as const;
export type TaskAckResult = (typeof TASK_ACK_RESULTS)[number];

export const TASK_REJECT_REASONS = [
  'unknown_workspace',
  'workspace_not_allowed',
  'session_not_found',
  'disabled',
  'invalid',
] as const;
export type TaskRejectReason = (typeof TASK_REJECT_REASONS)[number];

export interface TaskAckPayload {
  requestId: string;
  result: TaskAckResult;
  reason: TaskRejectReason | null;
  sessionId: string | null;
  queuePosition: number | null;
}

export const TURN_END_STATUSES = ['ok', 'error', 'cancelled'] as const;
export type TurnEndStatus = (typeof TURN_END_STATUSES)[number];

export interface TurnEndUsage {
  durationMs: number | null;
}

export interface TurnEndPayload {
  background?: true;
  requestId: string;
  externalKey: string;
  sessionId: string | null;
  status: TurnEndStatus;
  finalText: string;
  errorMessage: string | null;
  usage: TurnEndUsage;
  attachments?: TaskAttachment[];
  xMediaIds?: string[];
  clientFinal?: TurnEndClientFinal;
}

export const X_MEDIA_SEGMENT_MAX_BYTES = 4 * 1024 * 1024;
export const X_MEDIA_STEPS = ['init', 'append', 'finalize'] as const;
export type XMediaStep = (typeof X_MEDIA_STEPS)[number];

export interface XMediaTarget {
  uploadId: string;
  requestId: string;
}

export interface XMediaInitPayload extends XMediaTarget {
  mimeType: string;
  totalBytes: number;
}

export interface XMediaAppendPayload extends XMediaTarget {
  segmentIndex: number;
  dataBase64: string;
}

export type XMediaFinalizePayload = XMediaTarget;
export type XMediaAbortPayload = XMediaTarget;

export interface XMediaResultPayload {
  uploadId: string;
  step: XMediaStep;
  segmentIndex: number | null;
  mediaId: string | null;
  error: TurnDeliveryError | null;
}

export const TURN_DELIVERY_STATES = ['accepted', 'retrying', 'delivered', 'failed'] as const;
export type TurnDeliveryState = (typeof TURN_DELIVERY_STATES)[number];

export interface TurnDeliveryError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface TurnDeliveryPayload {
  requestId: string;
  state: TurnDeliveryState;
  attempt: number;
  retryAt: number | null;
  error: TurnDeliveryError | null;
}

export interface TurnProgressPayload {
  requestId: string;
  text: string;
}

export interface TurnReopenPayload {
  requestId: string;
  reopenOf: string;
  externalKey: string;
  sessionId: string | null;
  reason: string;
}

export interface BindStartPayload {
  purpose?: 'communications';
  email?: string;
  teamId?: string | null;
}

export const BIND_UPDATE_STATES = [
  'none',
  'pending',
  'confirmed',
  'denied',
  'expired',
  'failed',
  'revoked',
] as const;
export type BindUpdateState = (typeof BIND_UPDATE_STATES)[number];

export interface BindUpdatePayload {
  purpose?: 'communications';
  state: BindUpdateState;
  slackUserId: string | null;
  slackUserName: string | null;
  message: string | null;
  authorizeUrl?: string | null;
  reason?: string | null;
  installUrl?: string | null;
  teamName?: string | null;
  teamId?: string | null;
}

export const BIND_FAIL_REASON_NOT_INSTALLED = 'not-installed';

export const BIND_FAIL_REASON_SUPERSEDED = 'superseded';

export interface BindRevokePayload {
  teamId?: string | null;
  pendingOnly?: boolean;
}

export interface BindStateEntry {
  teamId: string;
  teamName: string | null;
  slackUserId: string;
  slackUserName: string | null;
}

export interface BindStatePayload {
  bindings: BindStateEntry[];
  communications?: (BindStateEntry & { enabled: boolean })[];
}

export const HOOK_PROVIDERS = ['slack', 'telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'] as const;
export type HookProvider = (typeof HOOK_PROVIDERS)[number];

export const PROVIDER_BIND_STATES = [
  'none',
  'pending',
  'awaiting_confirmation',
  'confirmed',
  'denied',
  'expired',
  'failed',
  'revoked',
  'superseded',
] as const;
export type ProviderBindState = (typeof PROVIDER_BIND_STATES)[number];

export const PROVIDER_BIND_ACTIONS = [
  'open_connect_url',
  'copy_connect_url',
  'copy_bind_code',
  'select_device',
  'confirm',
  'cancel',
  'retry',
  'revoke',
  'open_provider',
  'add_to_group',
] as const;
export type KnownProviderBindAction = (typeof PROVIDER_BIND_ACTIONS)[number];
export type ProviderBindAction = string;

export interface ProviderBindStartPayload {
  requestId: string;
  provider: HookProvider;
  scopeId?: string | null;
}

export interface ProviderBindCancelPayload {
  requestId: string;
  provider: HookProvider;
  attemptId: string;
}

export interface ProviderBindConfirmPayload {
  requestId: string;
  provider: HookProvider;
  attemptId: string;
  principalId: string;
}

export interface ProviderBindRevokePayload {
  requestId: string;
  provider: HookProvider;
  bindingId: string;
}

export const PROVIDER_BIND_SELECT_TIMEOUT_MS = 10_000;

export interface ProviderWorkingDevice { name: string | null; isCurrent: boolean }

export type ProviderBindSelectPayload = ProviderBindRevokePayload;
export interface ProviderBindSelectionPayload extends ProviderBindRevokePayload {
  ok: boolean;
  workingDevice?: ProviderWorkingDevice;
}

export interface FeishuBotAppInfo {
  appId: string;
  brand: 'feishu' | 'lark';
  appType: 'self_built' | 'store';
  botName: string | null;
  organization: string | null;
  tenantName?: string | null;
}

export interface FeishuApplicationState {
  app: FeishuBotAppInfo;
  bindings: ProviderBindStatusPayload[];
}

export interface ProviderBindStatusPayload {
  workingDevice?: ProviderWorkingDevice;
  appInfo?: FeishuBotAppInfo;
  applications?: FeishuApplicationState[];
  provider: HookProvider;
  replyTo: string | null;
  state: ProviderBindState;
  attemptId: string | null;
  bindingId: string | null;
  principalId: string | null;
  principalName: string | null;
  scopeId: string | null;
  scopeName: string | null;
  connectUrl: string | null;
  bindCode?: string | null;
  expiresAt: number | null;
  reason: string | null;
  remediationUrl: string | null;
  actions: ProviderBindAction[];
  bindings?: ProviderBindStatusPayload[];
  completedAttemptId?: string;
  tenantKey?: string | null;
}

export type ProviderBindUpdatePayload = ProviderBindStatusPayload;
export type ProviderBindStatePayload = ProviderBindStatusPayload;

export const QUERY_KINDS = ['workspaces', 'models', 'sessions', 'session-new', 'feishu-group-decision'] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];

export interface QueryRequestPayload {
  feishuGroup?: FeishuGroupContext;
  queryId: string;
  kind: QueryKind;
  sessionNew?: {
    previousExternalKey: string;
    externalKey: string;
    workspace: string;
    options?: TaskDispatchOptions;
    source?: TaskSource;
  };
  recipient?: { scopeId: string; principalId: string };
}

export interface QueryModelEntry {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string | null;
  group?: string | null;
  provider?: string | null;
}

export interface QueryPermissionModeEntry {
  id: string;
  label: string;
}

export interface QueryAgentModels {
  agentKind: string;
  models: QueryModelEntry[];
  permissionModes?: QueryPermissionModeEntry[];
}

export interface QuerySessionEntry {
  id: string;
  title: string;
  workspace: string;
  lastActiveAt: number;
}

export interface QueryResponsePayload {
  feishuGroupDecision?: FeishuGroupDecision;
  queryId: string;
  kind: QueryKind;
  ok: boolean;
  error: string | null;
  workspaces?: string[];
  replyTarget?: 'companion';
  agents?: QueryAgentModels[];
  sessions?: QuerySessionEntry[];
  sessionId?: string;
}

export interface TaskCancelPayload {
  requestId: string;
}

export interface SessionArchivePayload {
  externalKey: string;
}

export const MAX_INTERACTION_BUTTONS = 24;

export interface InteractionButton {
  id: string;
  label: string;
  style: 'primary' | 'danger' | 'default';
}

export const HOOK_FEATURE_IM_QUESTIONS = 'im-question-cards-v1';

export interface InteractionRequestPayload {
  questionMode?: 'blocking' | 'async';
  questionCode?: string;
  requestId: string;
  interactionId: string;
  kind: string;
  title: string;
  body: string;
  buttons: InteractionButton[];
}

export interface InteractionDecisionPayload {
  answerText?: string;
  requestId: string;
  interactionId: string;
  buttonId: string;
}

export interface InteractionCancelPayload {
  requestId: string;
  interactionId: string;
  reason: string;
}

export interface PrefsGetPayload {
  requestId: string;
}

export interface WorkspacePrefsEntry {
  workspace: string;
  model: string | null;
  effort: string | null;
  agentKind: string | null;
  permissionMode: string | null;
  teamId?: string | null;
}

export interface PrefsSetPayload {
  requestId: string;
  workspace: string;
  model?: string | null;
  effort?: string | null;
  agentKind?: string | null;
  permissionMode?: string | null;
  teamId?: string | null;
}

export interface PrefsStatePayload {
  replyTo: string | null;
  bound: boolean;
  prefs: WorkspacePrefsEntry[];
}

export interface ProviderPrefsSelector {
  provider: HookProvider;
  bindingId: string | null;
  scopeId: string | null;
}

export interface ProviderPrefsGetPayload extends ProviderPrefsSelector {
  requestId: string;
}

export interface ProviderPrefsSetPayload extends ProviderPrefsSelector {
  requestId: string;
  workspace: string;
  model?: string | null;
  effort?: string | null;
  agentKind?: string | null;
  permissionMode?: string | null;
}

export interface ProviderWorkspacePrefsEntry {
  workspace: string;
  model: string | null;
  effort: string | null;
  agentKind: string | null;
  permissionMode: string | null;
}

export interface ProviderPrefsStatePayload extends ProviderPrefsSelector {
  replyTo: string | null;
  bound: boolean;
  prefs: ProviderWorkspacePrefsEntry[];
}

export const PROVIDER_BEHAVIOR_PROVIDERS = Object.freeze(['telegram'] as const);
export type ProviderBehaviorProvider = (typeof PROVIDER_BEHAVIOR_PROVIDERS)[number];

export const TELEGRAM_EMOJI_REACTIONS = Object.freeze(['off', 'minimal', 'expressive'] as const);
export type TelegramEmojiReactions = (typeof TELEGRAM_EMOJI_REACTIONS)[number];

export const TELEGRAM_REPLY_QUOTE_DM = Object.freeze(['off', 'first'] as const);
export type TelegramReplyQuoteDm = (typeof TELEGRAM_REPLY_QUOTE_DM)[number];

export const TELEGRAM_REPLY_QUOTE_GROUP = Object.freeze(['off', 'first', 'all'] as const);
export type TelegramReplyQuoteGroup = (typeof TELEGRAM_REPLY_QUOTE_GROUP)[number];

export const TELEGRAM_GROUP_ACTIVATION_ALWAYS = 'always';
export type TelegramGroupActivationOverride = typeof TELEGRAM_GROUP_ACTIVATION_ALWAYS;

export interface TelegramBehaviorFields {
  emojiReactions: TelegramEmojiReactions;
  replyQuoteDm: TelegramReplyQuoteDm;
  replyQuoteGroup: TelegramReplyQuoteGroup;
}

export const DEFAULT_TELEGRAM_BEHAVIOR: Readonly<TelegramBehaviorFields> = Object.freeze({
  emojiReactions: 'minimal',
  replyQuoteDm: 'off',
  replyQuoteGroup: 'first',
});

export interface ProviderBehaviorSelector {
  provider: ProviderBehaviorProvider;
  bindingId: string;
}

export interface ProviderBehaviorGetPayload extends ProviderBehaviorSelector {
  requestId: string;
}

export interface ProviderBehaviorGroupActivationPatch {
  chatId: string;
  value: TelegramGroupActivationOverride | null;
}

export interface ProviderBehaviorSetPayload extends ProviderBehaviorSelector {
  requestId: string;
  emojiReactions?: TelegramEmojiReactions | null;
  replyQuoteDm?: TelegramReplyQuoteDm | null;
  replyQuoteGroup?: TelegramReplyQuoteGroup | null;
  groupActivation?: ProviderBehaviorGroupActivationPatch;
}

export interface ProviderBehaviorStatePayload
  extends ProviderBehaviorSelector, TelegramBehaviorFields {
  replyTo: string | null;
  bound: boolean;
  groupActivation: Record<string, TelegramGroupActivationOverride>;
}

export const HOOK_FEATURE_SLACK_TOOLS = 'slack-tools';
export const HOOK_FEATURE_SLACK_COMMUNICATIONS = 'slack-communications';
export const HOOK_FEATURE_SLACK_SEND_APPROVAL = 'slack-send-approval-v1';

export const HOOK_FEATURE_MULTI_TEAM = 'multi-team';

export const HOOK_FEATURE_PROVIDER_BIND = 'provider-bind-v1';
export const HOOK_FEATURE_FEISHU_STORE_MULTI_BIND = 'feishu-store-multi-bind-v1';

export const HOOK_FEATURE_PROVIDER_PREFS = 'provider-prefs-v1';

export const HOOK_FEATURE_PROVIDER_BEHAVIOR = 'provider-behavior-v1';

export const HOOK_FEATURE_SESSION_PICKER = 'session-picker-v1';

export const HOOK_FEATURE_SESSION_NEW = 'session-new-v1';

export const HOOK_FEATURE_PROVIDER_TELEGRAM = 'provider:telegram';

export const HOOK_FEATURE_PROVIDER_X = 'provider:x';

export const HOOK_FEATURE_PROVIDER_FEISHU = 'provider:feishu';

export const HOOK_FEATURE_PROVIDER_DISCORD = 'provider:discord';

export const HOOK_FEATURE_PROVIDER_WECOM = 'provider:wecom';

export const HOOK_FEATURE_PROVIDER_DINGTALK = 'provider:dingtalk';

export const HOOK_FEATURE_PROVIDER_TAPTAP = 'provider:taptap';

export const HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT = 'lifecycle-announcement-v1';

export interface LifecyclePreferencePayload {
  enabled: boolean;
}

export const HOOK_FEATURE_TURN_REOPEN = 'turn-reopen-v1';
export const HOOK_FEATURE_SESSION_RESULT = 'session-result-v1';

export const HOOK_FEATURE_TURN_DELIVERY = 'turn-delivery-v1';
export const HOOK_FEATURE_X_MEDIA_RELAY = 'x-media-relay-v1';

export const HOOK_FEATURE_MESSAGE_OPS = 'msg-op-v1';

export interface MessageOpScope {
  externalKey: string;
}

export type MessageOpAction =
  | {
      kind: 'send';
      text: string;
      replyToMessageId?: string | null;
      tier?: 'rich' | 'html' | 'plain';
      silent?: boolean;
      buttons?: MessageOpButton[][];
      effectId?: string;
    }
  | {
      kind: 'edit';
      messageId: string;
      text: string;
      tier?: 'rich' | 'html' | 'plain';
      buttons?: MessageOpButton[][];
    }
  | { kind: 'delete'; messageId: string }
  | {
      kind: 'react';
      targetMessageId: string;
      emoji: string;
      big?: boolean;
    }
  | { kind: 'typing' }
  | {
      kind: 'media';
      items: MessageOpMediaItem[];
      album?: boolean;
      replyToMessageId?: string | null;
    };

export interface MessageOpButton {
  token: string;
  label: string;
}

export interface MessageOpMediaItem {
  name: string;
  mimeType: string;
  dataBase64: string;
  caption?: string;
}

export interface MessageOpPayload {
  opId: string;
  requestId?: string;
  scope: MessageOpScope;
  action: MessageOpAction;
  questionMode?: 'blocking' | 'async';
  purpose?: MessageOpPurpose;
  finalPart?: number;
  interactionId?: string;
  interactionClosed?: boolean;
}

export type MessageOpPurpose = 'turn-progress' | 'turn-final' | 'interaction-card' | 'turn-notice';

export const MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE = 'PROGRESS_UNAVAILABLE';
export const MESSAGE_OP_ERROR_UNSUPPORTED_PARAMETERS = 'UNSUPPORTED_PARAMETERS';
export const MESSAGE_OP_ERROR_MESSAGE_NOT_OWNED = 'MESSAGE_NOT_OWNED';
export const MESSAGE_OP_ERROR_BINDING_REVOKED = 'BINDING_REVOKED';
export const MESSAGE_OP_ERROR_RATE_LIMITED = 'RATE_LIMITED';
export const MESSAGE_OP_ERROR_IDEMPOTENCY_CONFLICT = 'IDEMPOTENCY_CONFLICT';
export const MESSAGE_OP_ERROR_CAPACITY_REACHED = 'CAPACITY_REACHED';
export const MESSAGE_OP_ERROR_OUTCOME_UNKNOWN = 'OUTCOME_UNKNOWN';
export const MESSAGE_OP_ERROR_PERSIST_FAILED = 'PERSIST_FAILED';
export const MESSAGE_OP_ERROR_TURN_UNAVAILABLE = 'TURN_UNAVAILABLE';

export const HOOK_FEATURE_TELEGRAM_PROGRESS_OPS = 'telegram-progress-ops-v1';

export const HOOK_FEATURE_TELEGRAM_FINAL_OPS = 'telegram-final-ops-v1';

export const HOOK_FEATURE_FEISHU_PROGRESS_OPS = 'feishu-progress-ops-v1';

export const HOOK_FEATURE_FEISHU_FINAL_OPS = 'feishu-final-ops-v1';

export const HOOK_FEATURE_TELEGRAM_CARD_OPS = 'telegram-card-ops-v1';

export const HOOK_FEATURE_TELEGRAM_COMMANDS = 'telegram-commands-v1';

export interface TurnEndClientFinal {
  complete: boolean;
}

export interface ProviderCommandsSetPayload {
  provider: 'telegram';
  menus: TelegramCommandMenu[];
}

export interface TelegramCommandMenu {
  languageCode: string | null;
  commands: Array<{ command: string; description: string }>;
}

export interface MessageOpResultPayload {
  opId: string;
  ok: boolean;
  messageId?: string | null;
  messageIds?: string[];
  error?: string | null;
  retryAfterMs?: number | null;
  errorCode?: string | null;
  channelErrorCode?: number | null;
}

export const HOOK_CHAT_WORKSPACE_ALIAS = 'chat';

export interface ToolRequestPayload {
  requestId: string;
  tool: string;
  args?: Record<string, unknown>;
  teamId?: string | null;
}

export interface ToolErrorShape {
  code: string;
  message: string;
}

export interface ToolResponsePayload {
  replyTo: string;
  ok: boolean;
  result?: unknown;
  error?: ToolErrorShape | null;
}

export const HOOK_FEATURE_GROUP_RELAY = 'group-relay-v1';

export const HOOK_FEATURE_GROUP_RELAY_RECIPIENT = 'group-relay-recipient-v1';

export interface GroupMessageAuthor {
  name: string;
  isBot?: boolean;
  id?: string;
  username?: string;
  ownerPrincipalId?: string;
  ownerName?: string;
}

export interface GroupMessageRecipient {
  bindingId: string;
  principalId: string;
}

export interface GroupMessageImageRef {
  fileId: string;
  name: string;
  mimeType: string;
  downloadToken?: string;
}

export interface GroupMessagePayload {
  provider: string;
  recipient?: GroupMessageRecipient;
  chatId: string;
  threadId: string | null;
  messageId: string;
  chatName: string | null;
  author: GroupMessageAuthor;
  text: string;
  fileNames?: string[];
  imageRefs?: GroupMessageImageRef[];
  sentAt: number;
}

export type HookHelloMessage = HookEnvelope<'hello', HelloPayload>;
export type HookWelcomeMessage = HookEnvelope<'welcome', WelcomePayload>;
export type HookPingMessage = HookEnvelope<'ping', PingPayload>;
export type HookPongMessage = HookEnvelope<'pong', PongPayload>;
export type HookTaskDispatchMessage = HookEnvelope<'task.dispatch', TaskDispatchPayload>;
export type HookTaskAckMessage = HookEnvelope<'task.ack', TaskAckPayload>;
export type HookTurnEndMessage = HookEnvelope<'turn.end', TurnEndPayload>;
export type HookTurnDeliveryMessage = HookEnvelope<'turn.delivery', TurnDeliveryPayload>;
export type HookXMediaInitMessage = HookEnvelope<'x.media.init', XMediaInitPayload>;
export type HookXMediaAppendMessage = HookEnvelope<'x.media.append', XMediaAppendPayload>;
export type HookXMediaFinalizeMessage = HookEnvelope<'x.media.finalize', XMediaFinalizePayload>;
export type HookXMediaAbortMessage = HookEnvelope<'x.media.abort', XMediaAbortPayload>;
export type HookXMediaResultMessage = HookEnvelope<'x.media.result', XMediaResultPayload>;
export type HookTurnProgressMessage = HookEnvelope<'turn.progress', TurnProgressPayload>;
export type HookMessageOpMessage = HookEnvelope<'msg.op', MessageOpPayload>;
export type HookMessageOpResultMessage = HookEnvelope<'msg.op.result', MessageOpResultPayload>;
export type HookTurnReopenMessage = HookEnvelope<'turn.reopen', TurnReopenPayload>;
export type HookBindStartMessage = HookEnvelope<'bind.start', BindStartPayload>;
export type HookBindUpdateMessage = HookEnvelope<'bind.update', BindUpdatePayload>;
export type HookBindRevokeMessage = HookEnvelope<'bind.revoke', BindRevokePayload>;
export type HookQueryRequestMessage = HookEnvelope<'query.request', QueryRequestPayload>;
export type HookQueryResponseMessage = HookEnvelope<'query.response', QueryResponsePayload>;
export type HookTaskCancelMessage = HookEnvelope<'task.cancel', TaskCancelPayload>;
export type HookSessionArchiveMessage = HookEnvelope<'session.archive', SessionArchivePayload>;
export type HookInteractionRequestMessage = HookEnvelope<
  'interaction.request',
  InteractionRequestPayload
>;
export type HookInteractionDecisionMessage = HookEnvelope<
  'interaction.decision',
  InteractionDecisionPayload
>;
export type HookInteractionCancelMessage = HookEnvelope<
  'interaction.cancel',
  InteractionCancelPayload
>;
export type HookPrefsGetMessage = HookEnvelope<'prefs.get', PrefsGetPayload>;
export type HookPrefsSetMessage = HookEnvelope<'prefs.set', PrefsSetPayload>;
export type HookPrefsStateMessage = HookEnvelope<'prefs.state', PrefsStatePayload>;
export type HookToolRequestMessage = HookEnvelope<'tool.request', ToolRequestPayload>;
export type HookToolResponseMessage = HookEnvelope<'tool.response', ToolResponsePayload>;
export type HookBindStateMessage = HookEnvelope<'bind.state', BindStatePayload>;
export type HookProviderBindStartMessage = HookEnvelope<
  'provider.bind.start',
  ProviderBindStartPayload
>;
export type HookProviderBindCancelMessage = HookEnvelope<
  'provider.bind.cancel',
  ProviderBindCancelPayload
>;
export type HookProviderBindConfirmMessage = HookEnvelope<
  'provider.bind.confirm',
  ProviderBindConfirmPayload
>;
export type HookProviderBindRevokeMessage = HookEnvelope<
  'provider.bind.revoke',
  ProviderBindRevokePayload
>;
export type HookProviderBindSelectMessage = HookEnvelope<'provider.bind.select', ProviderBindSelectPayload>;
export type HookProviderBindSelectionMessage = HookEnvelope<'provider.bind.selection', ProviderBindSelectionPayload>;
export type HookProviderBindUpdateMessage = HookEnvelope<
  'provider.bind.update',
  ProviderBindUpdatePayload
>;
export type HookProviderBindStateMessage = HookEnvelope<
  'provider.bind.state',
  ProviderBindStatePayload
>;
export type HookProviderPrefsGetMessage = HookEnvelope<
  'provider.prefs.get',
  ProviderPrefsGetPayload
>;
export type HookProviderPrefsSetMessage = HookEnvelope<
  'provider.prefs.set',
  ProviderPrefsSetPayload
>;
export type HookProviderPrefsStateMessage = HookEnvelope<
  'provider.prefs.state',
  ProviderPrefsStatePayload
>;
export type HookGroupMessageMessage = HookEnvelope<'group.message', GroupMessagePayload>;
export type HookLifecyclePreferenceMessage = HookEnvelope<
  'lifecycle.preference',
  LifecyclePreferencePayload
>;
export type HookProviderBehaviorGetMessage = HookEnvelope<
  'provider.behavior.get',
  ProviderBehaviorGetPayload
>;
export type HookProviderBehaviorSetMessage = HookEnvelope<
  'provider.behavior.set',
  ProviderBehaviorSetPayload
>;
export type HookProviderCommandsSetMessage = HookEnvelope<
  'provider.commands.set',
  ProviderCommandsSetPayload
>;
export type HookProviderBehaviorStateMessage = HookEnvelope<
  'provider.behavior.state',
  ProviderBehaviorStatePayload
>;

export type HookMessage =
  | HookHelloMessage
  | HookWelcomeMessage
  | HookPingMessage
  | HookPongMessage
  | HookTaskDispatchMessage
  | HookTaskAckMessage
  | HookTurnEndMessage
  | HookTurnDeliveryMessage
  | HookXMediaInitMessage
  | HookXMediaAppendMessage
  | HookXMediaFinalizeMessage
  | HookXMediaAbortMessage
  | HookXMediaResultMessage
  | HookTurnProgressMessage
  | HookTurnReopenMessage
  | HookBindStartMessage
  | HookBindUpdateMessage
  | HookBindRevokeMessage
  | HookQueryRequestMessage
  | HookQueryResponseMessage
  | HookTaskCancelMessage
  | HookSessionArchiveMessage
  | HookEnvelope<'feishu.card.request', FeishuCardRequest>
  | HookEnvelope<'feishu.card.result', FeishuCardResult>
  | HookEnvelope<'feishu.card.submit', FeishuCardSubmission>
  | HookEnvelope<'feishu.card.receipt', FeishuCardReceipt>
  | HookInteractionRequestMessage
  | HookInteractionDecisionMessage
  | HookInteractionCancelMessage
  | HookPrefsGetMessage
  | HookPrefsSetMessage
  | HookPrefsStateMessage
  | HookToolRequestMessage
  | HookToolResponseMessage
  | HookBindStateMessage
  | HookProviderBindStartMessage
  | HookProviderBindCancelMessage
  | HookProviderBindConfirmMessage
  | HookProviderBindRevokeMessage
  | HookProviderBindSelectMessage
  | HookProviderBindSelectionMessage
  | HookProviderBindUpdateMessage
  | HookProviderBindStateMessage
  | HookProviderPrefsGetMessage
  | HookProviderPrefsSetMessage
  | HookProviderPrefsStateMessage
  | HookGroupMessageMessage
  | HookLifecyclePreferenceMessage
  | HookProviderBehaviorGetMessage
  | HookProviderBehaviorSetMessage
  | HookProviderBehaviorStateMessage
  | HookProviderCommandsSetMessage
  | HookMessageOpMessage
  | HookMessageOpResultMessage;

export type HookParseResult = { ok: true; message: HookMessage } | { ok: false; error: string };

export const HOOK_FEATURE_FEISHU_MULTI_APP = 'feishu-multi-app-v1';

export const HOOK_FEATURE_TELEGRAM_QUESTION_OPS = 'telegram-question-ops-v1';

export const HOOK_FEATURE_IM_OUTBOUND = 'im-outbound-v1';

export const HOOK_FEATURE_IM_OUTBOUND_V2 = 'im-outbound-v2';

export const IM_OUTBOUND_TOOL_LIST_TARGETS = 'im.list_targets';
export const IM_OUTBOUND_TOOL_SEND_MESSAGE = 'im.send_message';
export const IM_OUTBOUND_TOOL_SEND_FILE = 'im.send_file';
export const IM_OUTBOUND_TOOL_EDIT_MESSAGE = 'im.edit_message';
export const IM_OUTBOUND_TOOL_DELETE_MESSAGE = 'im.delete_message';
export const IM_OUTBOUND_TOOL_SET_REACTION = 'im.set_reaction';
export const IM_OUTBOUND_TOOL_PIN_MESSAGE = 'im.pin_message';
export const IM_OUTBOUND_TOOL_READ_MESSAGES = 'im.read_messages';
export const IM_OUTBOUND_TOOL_SEND_POLL = 'im.send_poll';

export type ImOutboundTargetKind = 'dm' | 'group' | 'channel';

export type ImOutboundRenderedMode =
  | 'rich_markdown'
  | 'html_fallback'
  | 'card_v2'
  | 'markdown'
  | 'plain_text';

export interface ImOutboundTargetCapabilities {
  sendText: boolean;
  sendFile: boolean;
  editMessage: boolean;
  deleteMessage: boolean;
  replyMessage: boolean;
  reactions: boolean;
  pinMessage: boolean;
  readMessages: boolean;
  sendPoll: boolean;
}

export interface ImOutboundTarget {
  chatId: string;
  threadId?: string | null;
  kind: ImOutboundTargetKind;
  name: string | null;
  bindingId: string;
  scopeId: string;
  scopeName?: string | null;
  canSendText: boolean;
  canSendFile: boolean;
  capabilities?: ImOutboundTargetCapabilities;
}

export interface ImOutboundListTargetsResult {
  targets: ImOutboundTarget[];
  incomplete?: boolean;
  note?: string;
}

export interface ImOutboundSendResult {
  deliveryState: 'sent';
  messageId: string;
  messageIds?: string[];
  chatId: string;
  threadId?: string | null;
  attributed?: boolean;
  renderedMode?: ImOutboundRenderedMode;
}

export interface ImOutboundEditResult {
  edited: true;
  messageId: string;
  chatId: string;
  renderedMode?: ImOutboundRenderedMode;
}

export interface ImOutboundDeleteResult {
  deleted: true;
  deletedIds: string[];
  failed?: Array<{ messageId: string; code: string; message: string }>;
  chatId: string;
}

export interface ImOutboundReactionResult {
  ok: true;
  messageId: string;
  emoji: string | null;
  removed: boolean;
  reactionId?: string;
}

export interface ImOutboundPinResult {
  pinned: boolean;
  messageId: string;
  chatId: string;
}

export interface ImOutboundReadMessageItem {
  messageId: string;
  senderId: string | null;
  senderName: string | null;
  isBot: boolean;
  text: string;
  createdAt: number | null;
  replyToMessageId?: string | null;
  threadId?: string | null;
  attachments?: Array<{ name: string; mimeType?: string | null }>;
}

export interface ImOutboundReadMessagesResult {
  messages: ImOutboundReadMessageItem[];
  source: 'live_api' | 'local_cache';
  nextCursor?: string | null;
  note?: string;
}

export interface ImOutboundPollResult {
  deliveryState: 'sent';
  messageId: string;
  pollId?: string;
  chatId: string;
  threadId?: string | null;
}
export const HOOK_FEATURE_FEISHU_GROUP_SETTINGS = 'feishu-group-settings-v1';
export const FEISHU_GROUP_SETTINGS_SYNC = 'feishu.group.settings.sync';
export const HOOK_FEATURE_FEISHU_GROUP_VALIDATION = 'feishu-group-validation-v1';
export const FEISHU_GROUP_VALIDATE = 'feishu.group.validate';
export const FEISHU_GROUP_VALIDATION_BATCH_SIZE = 10;
