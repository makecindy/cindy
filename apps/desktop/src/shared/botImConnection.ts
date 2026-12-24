import type { BotImPluginPairingCandidate } from '@cindy/plugin-protocol';
import { MESSAGE_SOURCE_RELAY_LIMITS } from '@cindy/maker-shared/message-source';
export type { BotImPluginPairingCandidate } from '@cindy/plugin-protocol';

export const BOT_IM_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage'] as const;
export type BotImChannel = (typeof BOT_IM_CHANNELS)[number];

export function isBotImGroupChatId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:-?\d{1,32}|(?:iMessage|any);\+;[^\r\n]{1,480})$/.test(value);
}

export type BotImFeishuService = 'feishu' | 'lark';

export const PERSONAL_REPLY_TARGET_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord'] as const;
export type PersonalReplyTargetChannel = (typeof PERSONAL_REPLY_TARGET_CHANNELS)[number];

export interface PersonalReplyTargetState {
  channel: PersonalReplyTargetChannel;
  companionBotId: string | null;
}

export interface PersonalChannelState {
  channel: PersonalReplyTargetChannel | 'wechat';
  projectDir: string | null;
  companionBotId: string | null;
  projects: Array<{ dir: string; name: string }>;
  projectModel?: string | null;
}

export const BOT_IM_CHANNELS_VENDOR_KEY = 'cindyBotImChannels';

export function readBotImChannelsFromVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
): BotImChannel[] {
  const raw = vendorOptions?.[BOT_IM_CHANNELS_VENDOR_KEY];
  if (!Array.isArray(raw)) return [];
  return (BOT_IM_CHANNELS as readonly string[]).filter((channel) => raw.includes(channel)) as BotImChannel[];
}

export const BOT_IM_CHANNEL_CHAT_VENDOR_KEY: Record<BotImChannel, string> = {
  telegram: 'telegramChatId',
  feishu: 'feishuChatId',
  wecom: 'wecomConversationId',
  dingtalk: 'dingtalkChatId',
  discord: 'discordChatId',
  imessage: 'imessageChatId',
};

export function hasImChannelVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  channel: BotImChannel,
): boolean {
  if (typeof vendorOptions?.[BOT_IM_CHANNEL_CHAT_VENDOR_KEY[channel]] === 'string') return true;
  return readBotImChannelsFromVendorOptions(vendorOptions).includes(channel);
}

export type BotImConnectionStatus =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'connected'; appId: string }
  | { kind: 'conflict'; appId: string }
  | { kind: 'offline'; appId: string }
  | { kind: 'error'; reason: string; code?: string };

export interface BotImTaskArchiveActivity {
  messageId: string | null;
  generation: string;
}

export interface BotImConnectionRecord {
  id: string;
  botId: string;
  channel: BotImChannel;
  createdAt: number;
  service?: BotImFeishuService;
  botContextId: string | null;
  groupActivation?: Record<string, 'always'>;
  iMessageGroupRoutes?: Record<string, { botId: string; revision: string; authorization: string; replyMode: 'always' | 'mention' }>;
  discordChannelAccess?: BotImDiscordChannelAccess;
  feishuReply?: FeishuReplySettings;
  archivedTaskRows?: Record<string, number>;
  archivedTaskActivity?: Record<string, BotImTaskArchiveActivity>;
}

export type BotImGroupActivationMode = 'mention' | 'always';

export interface BotImConnectionGroup {
  chatId: string;
  chatName: string | null;
  activation: BotImGroupActivationMode;
}

export interface BotImDiscordChannelEntry {
  guildId: string;
  channelId: string;
  allowMembers?: boolean;
}
export interface BotImDiscordGuildAccess {
  guildId: string;
  enabled: boolean;
  mode: 'all' | 'selected';
  allowMembers?: boolean;
  savedChannels?: Array<{ channelId: string; allowMembers?: boolean }>;
}
export interface BotImDiscordChannelAccess {
  channels: BotImDiscordChannelEntry[];
  guilds?: BotImDiscordGuildAccess[];
}

export const BOT_IM_DISCORD_ACCESS_VERSION = 2;

export interface BotImDiscordChannelsPayload {
  connectionId: string;
  accessVersion?: number;
  online: boolean;
  guilds: Array<{
    id: string;
    name: string;
    channels: Array<{
      id: string;
      name: string;
      permissions: {
        view: boolean;
        send: boolean;
        readHistory: boolean;
        embed: boolean;
        attachFiles: boolean;
        sendInThreads: boolean;
      };
    }>;
  }>;
  access: BotImDiscordChannelAccess;
}

export interface BotImConnectionGroupsPayload {
  connectionId: string;
  groups: BotImConnectionGroup[];
}

export interface BotImConnectionHealth {
  lastCatchUpAt: number | null;
  lastWebhookAt: number | null;
  uncertainInputs: number;
  uncertainSends: number;
  automationDenied?: boolean;
  capabilities?: {
    privateApi: boolean;
    helperConnected: boolean;
    enhanced: boolean;
  };
}

export interface BotImConnectionView extends BotImConnectionRecord {
  health?: BotImConnectionHealth;
  status: BotImConnectionStatus;
  identity: {
    username: string | null;
    ownerUserId: string | null;
  };
}

export type FeishuReplySetting = 'progressCard' | 'reactions';
export type FeishuReplySettings = Partial<Record<FeishuReplySetting, false>>;
export interface FeishuReplySettingInput {
  id: string;
  setting: FeishuReplySetting;
  enabled: boolean;
}

export const PERSONAL_FEISHU_CONNECTION_ID = 'personal';

export interface BotImConnectionListPayload {
  personalFeishuReply?: FeishuReplySettings;
  connections: BotImConnectionView[];
  pluginConnections?: BotImPluginConnectionView[];
  pluginPairingCandidates?: Record<string, BotImPluginPairingCandidate[]>;
  pluginGroupToolsSupported?: boolean;
}

export const PLUGIN_IM_GROUP_TOOLS_SUPPORTED = false;

export function normalizePluginImPairingCandidates(value: unknown): BotImPluginPairingCandidate[] | null {
  if (!Array.isArray(value) || value.length > 10) return null;
  const candidates: BotImPluginPairingCandidate[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(key => !['label', 'senderId', 'routeKey'].includes(key))
      || typeof entry.label !== 'string' || !isPluginImSenderId(entry.senderId) || !isPluginImExternalId(entry.routeKey)) return null;
    const label = entry.label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
    if (!label || Array.from(label).length > 80) return null;
    candidates.push({ label, senderId: entry.senderId, routeKey: entry.routeKey });
  }
  return candidates;
}

export const BOT_IM_PLUGIN_STATUSES = ['idle', 'connecting', 'connected', 'offline', 'error'] as const;
export type BotImPluginStatusKind = (typeof BOT_IM_PLUGIN_STATUSES)[number];

export interface BotImPluginStatus {
  kind: BotImPluginStatusKind;
  detail?: string;
}

export interface BotImPluginConnectionView {
  id: string;
  botId: string;
  pluginId: string;
  name: string;
  availability: 'enabled' | 'disabled' | 'uninstalled';
  allowGroupPluginTools?: boolean;
  status: BotImPluginStatus;
  ownerSenderId?: string;
  ownerRouteKey?: string;
}

export interface BotImPluginBindInput {
  channel: 'plugin';
  botId: string;
  pluginId: string;
  connectionId?: string;
  allowGroupPluginTools?: boolean;
  ownerSenderId?: string;
  ownerRouteKey?: string;
}

export function isPluginImExternalId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function isPluginImSenderId(value: unknown): value is string {
  return isPluginImExternalId(value) && value.length <= MESSAGE_SOURCE_RELAY_LIMITS.senderId;
}

export type BotImConnectionAddInput =
  | { botId: string; channel: 'imessage'; groupAliases?: string[]; mentionAddress?: string; selfAccountAddresses?: Record<string, string>; serverUrl: string; password: string; ownerAddress: string; chatGuids: string[]; listenHost: string; listenPort: number }
  | { botId: string; channel: 'telegram'; token: string; ownerUserId: string }
  | {
      botId: string;
      channel: 'feishu';
      appId: string;
      appSecret: string;
      service: BotImFeishuService;
    }
  | { botId: string; channel: 'wecom'; wecomBotId: string; secret: string }
  | { botId: string; channel: 'dingtalk'; appKey: string; appSecret: string }
  | { botId: string; channel: 'discord'; token: string; ownerUserId: string };

export interface BotImConnectionAddResult extends BotImConnectionListPayload {
  connection: BotImConnectionView;
}

export interface BotImAdoptablePersonalBot {
  channel: BotImChannel;
  identity: string | null;
  service?: BotImFeishuService;
}

export interface BotImAdoptablePersonalBotsPayload {
  bots: BotImAdoptablePersonalBot[];
}

export interface BotImAdoptPersonalBotInput {
  botId: string;
  channel: BotImChannel;
}

export interface BotImConnectionRemoveResult extends BotImConnectionListPayload {
  archivedSessionIds: string[];
}

export type BotImLaneKind = 'owner-dm' | 'group' | 'topic' | 'guest-dm';

export type BotImLaneState = 'idle' | 'running' | 'failed';

export interface BotImConnectionLane {
  sessionId: string;
  kind: BotImLaneKind;
  chatId: string | null;
  threadId: string | null;
  name: string | null;
  state: BotImLaneState;
  lastActivityAt: number | null;
  contextMessageCount: number;
}

export interface BotImConnectionLanesPayload {
  connectionId: string;
  lanes: BotImConnectionLane[];
}

export const BOT_IM_CONNECTION_CHANGED_EVENT = 'botImConnection:changed';

export const BOT_IM_CONNECT_TIMEOUT_REASON = 'timeout';

export type BotIMessageConfig = Omit<Extract<BotImConnectionAddInput, { channel: 'imessage' }>, 'botId' | 'channel' | 'password'>;
export type BotIMessageUpdateInput = BotIMessageConfig & { password?: string };

export interface BotImFeishuRegistrationBeginResult {
  ok: boolean;
  userCode?: string;
  verificationUrl?: string;
  expiresIn?: number;
  runId?: number;
  error?: string;
}

export interface BotImFeishuRegistrationStatus {
  status: 'pending' | 'success' | 'expired' | 'cancelled' | 'error';
  runId?: number;
  error?: string;
}

export interface BotImWecomRegistrationBeginResult {
  ok: boolean;
  scode?: string;
  verificationUrl?: string;
  qrPageUrl?: string;
  expiresIn?: number;
  runId?: number;
  error?: string;
}

export interface BotImWecomRegistrationStatus {
  status: 'pending' | 'scanned' | 'success' | 'expired' | 'cancelled' | 'error';
  runId?: number;
  error?: string;
}
