/**
 * 伙伴自有 IM 机器人连接的 IPC 线上类型(main / preload / renderer 共用)。
 *
 * 一位伙伴可以挂多个平台的机器人(Telegram、飞书 / Lark、企业微信、钉钉、Discord), 凭证由用户自己在平台申请,
 * 在伙伴设置「消息平台」页直接填; 与 设置 → IM 机器人 里那份个人 bot 各用各的凭证, 也可以把个人 bot
 * 一次性移过来(个人 bot 随之清空, 不共用)。
 * 本人私聊进伙伴主任务, 群 / 话题 / 外部用户私聊各一条隐藏专线。
 * 正本与语义见 main/im/shared/botImConnectionStore.ts 与 botImConnectionRuntime.ts。
 */

export const BOT_IM_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage'] as const;
export type BotImChannel = (typeof BOT_IM_CHANNELS)[number];

/** Group participation identifiers shared by local IPC, remote settings and persistence. */
export function isBotImGroupChatId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:-?\d{1,32}|(?:iMessage|any);\+;[^\r\n]{1,480})$/.test(value);
}

export type BotImFeishuService = 'feishu' | 'lark';

/**
 * 设置 → IM 机器人 里每个平台那份个人 bot 的「谁来回复」: null = Cindy 按该渠道的 Agent / 模型开任务,
 * 否则交给这位伙伴(凭证留在原处, 只改落点; 与个人微信的伙伴绑定同一模型)。
 */
export const PERSONAL_REPLY_TARGET_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord'] as const;
export type PersonalReplyTargetChannel = (typeof PERSONAL_REPLY_TARGET_CHANNELS)[number];

export interface PersonalReplyTargetState {
  channel: PersonalReplyTargetChannel;
  companionBotId: string | null;
}

/** 设置 → IM 机器人 → 某平台(个人机器人)的项目与「谁来回复」。微信的伙伴归属另走 wechatBot。 */
export interface PersonalChannelState {
  channel: PersonalReplyTargetChannel | 'wechat';
  /** 新任务放进的侧栏项目目录; null = 机器人自己的对话目录。 */
  projectDir: string | null;
  companionBotId: string | null;
  /** 可选的侧栏本机项目(名字与「项目与模型」一致)。 */
  projects: Array<{ dir: string; name: string }>;
  /**
   * 选了项目时, 这个项目在「项目与模型」里此刻解析出的模型(含智能路由), 供设置页「跟随项目」显示;
   * 没选项目或解析不出时缺省 / null。
   */
  projectModel?: string | null;
}

/**
 * 伙伴主任务(本人私聊落点)的 vendorOptions 标记: 这个伙伴绑定了哪些平台的机器人。
 *
 * 群 / 话题 / 外部用户专线带 `telegramChatId` / `feishuChatId`, 渠道原生 API 工具
 * (`cindy_telegram_bot` / `cindy_feishu_bot`)据此挂载; 主任务与桌面共用, 不能带专线那套
 * 字段(会让桌面上的交互变成无头), 所以只带「绑了哪些渠道」。轮次内原生 API 的目标 chat 与
 * 触发者身份仍只来自逐轮作用域租约(main/im/shared/channelToolScope.ts)。飞书 send_*_to_user
 * 无租约时另由 feishuTransportRouting.ts 查询 canonical 归属, 经伙伴可用连接通知已绑定用户;
 * 不赋予轮次内 API 权限。这个标记只决定工具挂不挂, 不作为归属或授权依据。
 */
export const BOT_IM_CHANNELS_VENDOR_KEY = 'cindyBotImChannels';

export function readBotImChannelsFromVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
): BotImChannel[] {
  const raw = vendorOptions?.[BOT_IM_CHANNELS_VENDOR_KEY];
  if (!Array.isArray(raw)) return [];
  return (BOT_IM_CHANNELS as readonly string[]).filter((channel) => raw.includes(channel)) as BotImChannel[];
}

/** 各渠道专线在 vendorOptions 里记目标 chat 的字段名(与各 adapter 的 buildVendorOptions 同源)。 */
export const BOT_IM_CHANNEL_CHAT_VENDOR_KEY: Record<BotImChannel, string> = {
  telegram: 'telegramChatId',
  feishu: 'feishuChatId',
  wecom: 'wecomConversationId',
  dingtalk: 'dingtalkChatId',
  discord: 'discordChatId',
  imessage: 'imessageChatId',
};

/** 这个会话的轮次能用某个渠道的原生 API 工具: 专线带该渠道 chat, 或主任务标记绑了该渠道。 */
export function hasImChannelVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  channel: BotImChannel,
): boolean {
  if (typeof vendorOptions?.[BOT_IM_CHANNEL_CHAT_VENDOR_KEY[channel]] === 'string') return true;
  return readBotImChannelsFromVendorOptions(vendorOptions).includes(channel);
}

/** 与 @cindy/im 的 IMStatus 同形, 这里单独声明避免 renderer 依赖传输包类型。 */
export type BotImConnectionStatus =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'connected'; appId: string }
  | { kind: 'conflict'; appId: string }
  | { kind: 'offline'; appId: string }
  | { kind: 'error'; reason: string; code?: string };

/** Message identity and archive generation supplement legacy timestamp cutoffs. */
export interface BotImTaskArchiveActivity {
  messageId: string | null;
  generation: string;
}

/** 落盘记录: 不含凭证, 凭证按连接 id 前缀存在本机安全存储里。 */
export interface BotImConnectionRecord {
  id: string;
  botId: string;
  channel: BotImChannel;
  createdAt: number;
  /** 飞书 / Lark 二选一(只有 feishu 渠道有)。 */
  service?: BotImFeishuService;
  /** 平台身份(Telegram bot id / 飞书 app id / 企业微信 bot id / 钉钉 AppKey / Discord 应用 id), 首次连上后记下, 用于专线 route key。 */
  botContextId: string | null;
  /**
   * 群参与模式覆写(Telegram 连接): chatId → 'always' = 全响应·自主判断(每条群消息都进
   * 专线, 伙伴用 NO_REPLY 决定插不插话)。缺省 = 仅 @ / 回复触发。与 设置 → IM 机器人 那份
   * 个人 bot 的同名配置互不相干 —— 每条连接自己一份。
   */
  groupActivation?: Record<string, 'always'>;
  /** An approved group can use another teammate on this same local transport. */
  iMessageGroupRoutes?: Record<string, { botId: string; revision: string; authorization: string; replyMode: 'always' | 'mention' }>;
  /**
   * 服务器频道白名单（Discord 连接）：缺省 / 空 = 不开放任何频道。每条连接独立一份，随连接记录
   * 删除而消失；`allowMembers` 缺省 = 只有用户能在该频道召唤，显式开启后成员沿用该伙伴既有的权限与
   * 共享记忆。与 设置 → IM 机器人 里那份个人 bot 的白名单互不相干。
   */
  discordChannelAccess?: BotImDiscordChannelAccess;
  /**
   * 只发结果(飞书 / Lark 连接, 私聊 / 群 / 话题都适用): true = 干活过程只在 Cindy 里看, 答案作为
   * 一条新消息发到飞书, 飞书会提醒。缺省 = 过程卡原地更新成答案(飞书对原地更新不提醒)。
   */
  feishuResultOnly?: true;
  /** List-only archive cutoffs. Never changes the referenced session or its routing. */
  archivedTaskRows?: Record<string, number>;
  /** Optional anchors for the same archived rows; older clients retain numeric cutoffs. */
  archivedTaskActivity?: Record<string, BotImTaskArchiveActivity>;
}

export type BotImGroupActivationMode = 'mention' | 'always';

/** 伙伴机器人进过的群(群窗口表里出现过的 chat)及其参与模式。 */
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
/** 一个服务器的准入：见 packages/lizi-im 的 DiscordGuildAccessEntry（同一形状，渲染端不依赖传输包）。 */
export interface BotImDiscordGuildAccess {
  guildId: string;
  enabled: boolean;
  mode: 'all' | 'selected';
  allowMembers?: boolean;
  savedChannels?: Array<{ channelId: string; allowMembers?: boolean }>;
}
export interface BotImDiscordChannelAccess {
  /** 当前生效的显式频道选择（旧版本只认这一项）。 */
  channels: BotImDiscordChannelEntry[];
  /** 服务器级设置；没有这一项的服务器按 `channels` 里是否有它的频道判定（存量含义）。 */
  guilds?: BotImDiscordGuildAccess[];
}

/** 白名单形状版本：2 = 含服务器级设置。读到别的版本的电脑（更旧）一律拒绝编辑，避免写丢 / 误放大。 */
export const BOT_IM_DISCORD_ACCESS_VERSION = 2;

/** 伙伴页「服务器频道」小节：机器人当前连接里的服务器 / 频道（含机器人权限）+ 这条连接的白名单。 */
export interface BotImDiscordChannelsPayload {
  connectionId: string;
  /** 白名单形状版本（见 BOT_IM_DISCORD_ACCESS_VERSION）；缺失 = 更旧的电脑。 */
  accessVersion?: number;
  /** 机器人当前是否连着（没连着时 guilds 为空，白名单照常返回）。 */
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

export interface BotImConnectionView extends BotImConnectionRecord {
  /** Optional local bridge health; older clients ignore it. Never contains credentials or message text. */
  health?: { lastCatchUpAt: number | null; lastWebhookAt: number | null; uncertainInputs: number; uncertainSends: number; automationDenied?: boolean };
  status: BotImConnectionStatus;
  identity: {
    /** Telegram bot 用户名 / Discord bot 标签(连上后才有); 其它渠道为 null。 */
    username: string | null;
    /** 用户用户 id: Telegram / Discord 是填进去的, 企业微信 / 钉钉是首个私聊者(TOFU), 还没人私聊时为 null。 */
    ownerUserId: string | null;
  };
}

export interface BotImConnectionListPayload {
  connections: BotImConnectionView[];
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
  /** 企业微信智能机器人: 平台上的 Bot ID + Secret(与伙伴 id `botId` 不是一回事)。 */
  | { botId: string; channel: 'wecom'; wecomBotId: string; secret: string }
  | { botId: string; channel: 'dingtalk'; appKey: string; appSecret: string }
  | { botId: string; channel: 'discord'; token: string; ownerUserId: string };

export interface BotImConnectionAddResult extends BotImConnectionListPayload {
  connection: BotImConnectionView;
}

/**
 * 设置 → IM 机器人 里已经配好、可以整个移给伙伴的个人 bot(只给身份, 不给凭证)。
 * 移过去后个人 bot 清空; Telegram 的群参与模式与各渠道已绑定的用户一并带上。
 */
export interface BotImAdoptablePersonalBot {
  channel: BotImChannel;
  /** 给人看的身份: Telegram @用户名 / 飞书 App ID / 企业微信 Bot ID / 钉钉 Client ID / Discord bot 标签; 读不到为 null。 */
  identity: string | null;
  /** 飞书 / Lark(只有 feishu 渠道有)。 */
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
  /** 随连接一起归档的隐藏专线任务。 */
  archivedSessionIds: string[];
}

/**
 * 一条连接下有任务的落点(「消息平台」页的隐藏任务小节): 本人私聊落在伙伴主任务,
 * 群 / 话题 / 其他人的私聊各一条隐藏专线。只读投影, 状态取自已有任务状态, 不另存。
 */
export type BotImLaneKind = 'owner-dm' | 'group' | 'topic' | 'guest-dm';

/** idle = 空闲; running = 正在回复; failed = 上一轮以错误收尾(最近一条消息是错误行)。 */
export type BotImLaneState = 'idle' | 'running' | 'failed';

export interface BotImConnectionLane {
  sessionId: string;
  kind: BotImLaneKind;
  /** 群 / 话题的群 id, 其他人私聊的用户 id; 本人私聊为 null。 */
  chatId: string | null;
  /** 话题 id(只有 kind = topic 有)。 */
  threadId: string | null;
  /** 存储里已有的名字(群名 / 发言人名); 没有为 null, 界面回落到 id。 */
  name: string | null;
  state: BotImLaneState;
  /** 最近一条消息的时间(unix ms); 还没有消息为 null。 */
  lastActivityAt: number | null;
  /** 当前上下文(上次重新开始 / 自动整理之后)里收到的消息数。 */
  contextMessageCount: number;
}

export interface BotImConnectionLanesPayload {
  connectionId: string;
  lanes: BotImConnectionLane[];
}

export const BOT_IM_CONNECTION_CHANGED_EVENT = 'botImConnection:changed';

/**
 * 添加连接失败的 `CONNECT_FAILED: <原因>` 里, 「只是建连握手超时」用的稳定原因。
 * 页面据此提示「连接超时, 请重试」并保留刚填的内容; 其它原因仍是诊断原文。
 */
export const BOT_IM_CONNECT_TIMEOUT_REASON = 'timeout';

/** Local-only settings: passwords are write-only and an empty value retains the saved password. */
export type BotIMessageConfig = Omit<Extract<BotImConnectionAddInput, { channel: 'imessage' }>, 'botId' | 'channel' | 'password'>;
export type BotIMessageUpdateInput = BotIMessageConfig & { password?: string };

/** 伙伴自有飞书连接的扫码授权: main 只回验证信息与轮次, 凭证不经过 renderer。 */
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
  /** 产生该结果的授权轮次; renderer 据此丢弃旧轮次。 */
  runId?: number;
  error?: string;
}

/** 伙伴自有企业微信连接的扫码授权: main 只回验证信息与轮次, 凭证不经过 renderer。 */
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
  /** 产生该结果的授权轮次; renderer 据此丢弃旧轮次。 */
  runId?: number;
  error?: string;
}
