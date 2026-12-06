/**
 * @cindy/im
 *
 * Pure IM transport package. Provides the BaseIM abstraction and one or more
 * channel implementations (currently feishu). Hosts inject storage / IPC /
 * paths via IMHost; no electron / drizzle / maker imports here.
 */

export const VERSION = '0.0.0';
export { setTransportTextResolver } from './transportText.js';
export type { TransportTextResolver, TransportTextVars } from './transportText.js';
export { UnsupportedInboundMediaError } from './inboundKind.js';
export {
  GROUP_HISTORY_NOTE,
  SHARED_BOT_GROUP_IDENTITY_NOTE,
  QUOTE_AS_REQUEST_NOTE,
  buildInboundMessageFacts,
  quotedMessageNote,
} from './inboundFacts.js';
export type { InboundMessageFacts } from './inboundFacts.js';
export {
  sanitizeSharedBotOwnerName,
  formatSharedBotPlainSignature,
  formatSharedBotMarkdownSignature,
  formatSharedBotHtmlSignature,
  hasTrailingSharedBotSignature,
  extractOwnerFromTrailingSignature,
  stripTrailingSharedBotSignature,
  closeUnclosedCodeFence,
  appendTelegramGroupMarkdownSignature,
  appendTelegramGroupPlainSignature,
  appendTelegramGroupHtmlSignature,
  isBareCindyBotAuthor,
  parseCindyBotAuthor,
  normalizeSharedBotStoredAuthor,
  formatSharedBotGroupAuthor,
} from './sharedBotAttribution.js';
export type { ParsedCindyBotAuthor } from './sharedBotAttribution.js';

export { BaseIM } from './BaseIM.js';
export { createIM } from './createIM.js';
export type { IM } from './createIM.js';
export type {
  ChannelIM,
  TextChannelIM,
  RichChannelIM,
  ImFinalOutput,
  ImOutputDriver,
  OutboundTurnToken,
} from './channelIM.js';

export type { Logger } from './logger.js';

export type {
  IMHost,
  IMHostFileStaging,
  IMAttachment,
  IMUnsupportedEntry,
  IMMessageEvent,
  IMCardActionEvent,
  IMStatus,
  IMErrorCode,
  IMSecretReadResult,
  InteractiveCardButton,
  InteractiveCardSpec,
  StreamingTextHandle,
  StreamingFinalizeOptions,
  StreamingProcessRecord,
  SendFileResult,
} from './types.js';

export { FeishuIM, createFeishuIM } from './feishu/index.js';
export { startFeishuTurnCarrier } from './feishu/streamingText.js';
export type { FeishuStreamingDeps, FeishuTurnCarrier } from './feishu/streamingText.js';
export type { FeishuIMOptions } from './feishu/index.js';
export {
  requestAppRegistration as requestFeishuAppRegistration,
  pollAppRegistration as pollFeishuAppRegistration,
} from './feishu/appRegistration.js';
export type {
  AppRegistrationBeginResult as FeishuAppRegistrationBegin,
  AppRegistrationPollResult as FeishuAppRegistrationPoll,
  AppRegistrationSuccessResult as FeishuAppRegistrationSuccess,
} from './feishu/appRegistration.js';
export {
  decodeLaneUserId as decodeFeishuLaneUserId,
  encodeLaneUserId as encodeFeishuLaneUserId,
} from './feishu/codec.js';
export type { FeishuLane } from './feishu/codec.js';
export type {
  RecentChatMessage as FeishuRecentChatMessage,
  ChatHistoryPage as FeishuChatHistoryPage,
} from './feishu/outbound.js';
export { FeishuApiError } from './feishu/outbound.js';
export type { FeishuApiMethod, FeishuChatMembersPage } from './feishu/outbound.js';
export type { AttachmentRef as FeishuAttachmentRef } from './feishu/incomingContent.js';
export { FEISHU_MERGE_FORWARD_PLACEHOLDER } from './feishu/incomingContent.js';
export type { DownloadResult as FeishuDownloadResult } from './feishu/attachmentDownloader.js';

export { DiscordIM, createDiscordIM } from './discord/index.js';
export type { DiscordConfigState, DiscordIMOptions } from './discord/index.js';
export { DiscordOperationError, discordOperationFailure } from './discord/operations.js';
export type { DiscordOperations, DiscordHistoryMessage } from './discord/operations.js';
export type { DiscordFinalTextStorage } from './discord/finalTextOutbox.js';
export {
  decodeDiscordLaneUserId,
  encodeDiscordLaneUserId,
  EMPTY_DISCORD_CHANNEL_ACCESS,
  isDiscordLaneAdmitted,
  isDiscordLaneEnabled,
  normalizeDiscordChannelAccess,
} from './discord/lane.js';
export type {
  DiscordChannelAccessConfig,
  DiscordChannelAccessEntry,
  DiscordChannelAccessStore,
  DiscordGuildAccessEntry,
  DiscordGuildMode,
  DiscordLane,
} from './discord/lane.js';
export type { DiscordGuildChannelInfo, DiscordGuildInfo } from './discord/guildDirectory.js';

export { TelegramIM, createTelegramIM } from './telegram/index.js';
// expressive 档变体池 —— 官方 bot 的 ack 表情复用同一份, 两个 bot 的表情语义
// 不该各说各话(#1855)。
export {
  PROCESSING_REACTION_POOL,
  EXPRESSIVE_DONE_POOL,
  EXPRESSIVE_ERROR_POOL,
  pickExpressiveReaction,
} from './telegram/reactionPool.js';
export type {
  TelegramIMOptions,
  TelegramConfigState,
  TelegramGroupWindowEntry,
  TelegramOutboundMedia,
  TelegramOutboundMediaKind,
} from './telegram/index.js';
export { TELEGRAM_OUTBOUND_MEDIA } from './telegram/index.js';
export { createTelegramApiClient, TelegramApiError } from './telegram/api.js';
export type {
  TelegramApiClient,
  TgChatMemberUpdated,
  TgExternalReplyInfo,
  TgMessage,
  TgMessageOrigin,
} from './telegram/api.js';
export { TELEGRAM_DEFAULT_BEHAVIOR } from './telegram/index.js';
export type { TelegramBehaviorConfig } from './telegram/index.js';
export { TELEGRAM_PERSONAL_CAPABILITIES } from './telegram/presentationCapabilities.js';
export type { TelegramDriverCapabilities } from './telegram/presentationCapabilities.js';
// 运行中过程消息: 生命周期、单帧上限、渲染与失败判据 —— 官方 bot 的 msg.op 进度
// 消息与个人 driver 同源(官方只实现 TelegramProgressDeps 的 msg.op 版)。
export { TELEGRAM_PROGRESS_FRAME_MAX_CHARS } from './telegram/progressFrame.js';
export {
  startTelegramProgressCarrier,
  startTelegramTurnCarrier,
} from './telegram/streamingText.js';
export type {
  TelegramProgressCarrier,
  TelegramProgressDeps,
  TelegramStreamingDeps,
  TelegramTurnCarrier,
} from './telegram/streamingText.js';
export { markdownToTelegramHtml, stripTelegramHtmlTags } from './telegram/markdown.js';
export { chunkTelegramSource } from './telegram/chunk.js';
export { layoutTelegramCard } from './telegram/components.js';
export type { TelegramCardLayoutInput } from './telegram/components.js';
export {
  callWithTelegramRateLimitRetry,
  isTelegramBadRequest,
  editTelegramHtmlWithFallback,
  sendTelegramHtmlWithFallback,
} from './telegram/outboundPolicy.js';
export type { TelegramErrorShape } from './telegram/outboundPolicy.js';
export { createTelegramMessageLifecycle } from './telegram/messageLifecycle.js';
export { TelegramFinalUnconfirmedError } from './telegram/streamingText.js';
export type {
  TelegramFinalIntent,
  TelegramMessageLifecycle,
  TelegramMessageLifecyclePhase,
} from './telegram/messageLifecycle.js';
export { WecomIM, createWecomIM } from './wecom/index.js';
export type { WecomConfigState, WecomIMOptions } from './wecom/index.js';
export {
  requestWecomAppRegistration,
  pollWecomAppRegistration,
  buildWecomQrPageUrl,
  defaultWecomHttpGetJson,
  wecomPlatformCode,
} from './wecom/appRegistration.js';
export type {
  WecomAppRegistrationBeginResult,
  WecomAppRegistrationPollResult,
  WecomAppRegistrationSuccessResult,
  WecomHttpGetJson,
} from './wecom/appRegistration.js';
export {
  buildWecomTemplateCard,
  parseWecomButtonKey,
  stripMarkdownForWecomCard,
  WECOM_CARD_MAX_BUTTONS,
  WECOM_CARD_PAGE_SIZE,
} from './wecom/cards.js';
export {
  decodeWecomLane,
  encodeWecomGroupLane,
  chunkWecomMarkdown,
  escapeWecomMarkdown,
} from './wecom/codec.js';
export {
  collectXdtFileRefs,
  collectXdtImageRefs,
  normalizeXdtAbsPath,
  stripXdtFileLinks,
  stripXdtImageLinks,
  transformXdtRefs,
} from './xdtRefs.js';
export type { XdtFileRef, XdtImageRef, XdtRefTransform } from './xdtRefs.js';
export {
  decodeLaneUserId as decodeTelegramLaneUserId,
  encodeLaneUserId as encodeTelegramLaneUserId,
  decodeMessageId as decodeTelegramMessageId,
} from './telegram/codec.js';

export { DingTalkIM, createDingTalkIM } from './dingtalk/index.js';
export type {
  DingTalkIMOptions,
  DingTalkPublicState,
  DingTalkStreamClient,
} from './dingtalk/index.js';
export {
  decodeLaneUserId as decodeDingTalkLaneUserId,
  encodeLaneUserId as encodeDingTalkLaneUserId,
} from './dingtalk/codec.js';

export type {
  IdentityKey,
  BindingStore,
  BindingChangeEvent,
  BindingChangeListener,
} from './binding/index.js';

export type { TelegramHistoryImageRef } from './telegram/inbound.js';

export { BlueBubblesIM, parseBlueBubblesConfig, BLUEBUBBLES_SECRET_KEYS } from './bluebubbles/index.js';
export type { BlueBubblesConfig, BlueBubblesOptions } from './bluebubbles/index.js';
export type { BlueBubblesState, BlueBubblesStateStorage } from './bluebubbles/state.js';
export { LocalWebhookReceiver } from './localWebhook.js';

export { applyBlueBubblesReceiptUpdate, type BlueBubblesReceiptUpdate } from './bluebubbles/state.js';

export type { FileDeliveryPayload } from './feishu/fileDeliveryLedger.js';
