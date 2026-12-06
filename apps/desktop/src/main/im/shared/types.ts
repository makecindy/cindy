import type { ImContextSnapshot, ImMessageSource } from '../../../shared/imMessageSource';
import type { ImDefaultAgentKind, ImDefaultEffort } from '../../../shared/imDefaultSettings';
import type { ProviderView } from '@cindy/model-providers';
import type { ResolvedImSessionDefaults } from '../defaultSessionSettings';
/**
 * main/im/shared/types.ts
 * ---------------------------------------------------------------------------
 * IM 业务编排层的渠道适配契约。
 *
 * 背景: 飞书 bot 的业务编排(消息路由 / slash 命令 / agent turn / 卡片交互 /
 * /ctr 接管)逻辑本身是渠道无关的, 历史上却直接 import feishuIm 单例与 feishu
 * 专属的 sessionRepo / uiText。Slack 渠道接入时把这层抽到 im/shared/, 以
 * ImChannelAdapter 参数化 —— 同一套编排逻辑挂 feishu / slack 两个 adapter。
 *
 * 设计要点:
 *   - adapter.im 只要求 @cindy/im 的 ChannelIM 能力接口, 不要求具体类;
 *     可选能力(emoji 回应)用 `im.reactToMessage?.()` 探测, 不另设 caps 开关
 *   - sessions 命名空间封装"这个渠道的 session 行长什么样"(id 格式 / source
 *     列值 / 默认 title / workingDir 策略 / 渠道专属列), DB 读写逻辑共用
 *   - ui 是完整的文案包契约 —— 新渠道必须逐字段提供, 缺字段编译期报错,
 *     不存在静默回退
 */

import type {
  AgentKind,
  Effort,
  InteractionDecision,
  InteractionRequest,
  PermissionMode,
  TurnPermissionPolicy,
} from '@cindy/maker-core';
import type { GroupHistoryAccessScope } from './groupHistoryAccess';
import type { ChannelToolScope, TelegramReplyMediaScope } from './channelToolScope';
import type { ImChannelNoteSource } from './channelNote';
import type { ImOutputDriver, IMAttachment, IMMessageEvent, IMUnsupportedEntry, TextChannelIM } from '@cindy/im';

/** 渠道名 — 同时是 sessions.source 列值与 IdentityKey.channel 的值域。 */
export type ImChannelName =
  | 'feishu'
  | 'slack'
  | 'discord'
  | 'wechat'
  | 'telegram'
  | 'dingtalk'
  | 'wecom'
  | 'imessage';

/**
 * 路由键所在项目的默认设置(个人飞书 bot: 群绑定了项目 →「项目与模型」里那个项目的一行,
 * 与插件、官方机器人同一份、同一个解析)。见 ImSessionNamespace.laneProjectDefaultsFor。
 */
export interface ImLaneProjectDefaults {
  /** 这一行此刻的设置指纹(与 resolve 结果的 fingerprint 同一口径); 跟随记录据此判断要不要换。 */
  fingerprint: string;
  /** 项目设置的权限档; 路由键自己没单独设置权限时用它。null = 项目的档位不可用, 回到渠道设置。 */
  permissionMode: PermissionMode | null;
  /** 按这一行解析新任务的路由; 模型不可用时抛错(同插件与官方机器人)。 */
  resolve(providerSnapshot?: ProviderView[] | null, options?: { dryRun?: boolean }): Promise<ResolvedImSessionDefaults>;
}

/** 按路由键覆写的新任务模型路由(见 ImSessionNamespace.routeOverrideFor)。 */
export interface ImLaneRouteOverride {
  agentKind: ImDefaultAgentKind;
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  effort: ImDefaultEffort | '';
  modelGroup?: string | null;
}

/**
 * IM 编排层的产品默认配置(由 main/im/index.ts 产品接线层注入)。
 * 形状与历史 FeishuOrchestratorConfig 完全一致。
 */
export interface ImOrchestratorConfig {
  /** 该渠道 session 绑定的 maker agent kind。 */
  agentKind: AgentKind;
  /** 新建该渠道 session 的默认 model id。 */
  defaultModel: string;
  /** 新建该渠道 session 的默认权限模式。 */
  defaultPermissionMode: PermissionMode;
  /**
   * IM 语境下按 model 的 effort 覆盖(选默认 effort 时优先于
   * ModelDescriptor.defaultEffort;不在表里的 model 走 defaultEffort)。
   */
  effortOverrides?: Readonly<Partial<Record<string, Effort>>>;
}

/**
 * 渠道的 session 行策略 — sessionRepo 共用 DB 逻辑, 渠道差异收敛到这里。
 */
export interface ImSessionNamespace {
  /** sessions.source 列值。 */
  source: ImChannelName;
  /**
   * 确定性 session id(跨重启稳定)。threadScoped 渠道(slack)把 scopeKey
   * (thread root ts)编进 id — 每个 thread 一个独立 session;无 thread 渠道
   * (feishu)忽略 scopeKey, 同一 (botContextId, userId) 恒同一 id。
   */
  sessionIdFor(botContextId: string, userId: string, scopeKey?: string): string;
  /**
   * `/new` creates a separate Cindy task instead of clearing the SDK context on
   * the deterministic legacy row. The active task is then resolved by the
   * channel identity columns rather than by `sessionIdFor`.
   *
   * Telegram enables this. Other adapters keep their existing single-row
   * semantics until their routing contracts are migrated deliberately.
   */
  createTaskOnNew?: boolean;
  /** 新建 session 行的初始 title。 */
  defaultTitle(userId: string): string;
  /**
   * 该渠道会话在侧边栏的归属语义(sessions.workspaceKind 列)。缺省 'project'
   * (按 workingDir 聚成项目组);'dialogue' 落「对话」分组 —— IM 私聊会话的
   * workingDir 是 app 托管目录(im-working-dir),不该以它聚成假项目组。
   */
  workspaceKind?: 'project' | 'dialogue';
  /**
   * 该渠道 session 的工作目录(必须已创建好)。`userId` 只给「一个路由键一个独立目录」的会话
   * 用(Discord 服务器频道 / thread lane); 其余渠道忽略它, 私聊目录保持 botContextId 一个。
   */
  ensureWorkingDir(botContextId: string, userId?: string): string;
  /** 渠道专属列(feishu: feishuBotAppId/feishuOpenId;slack: imBotContextId/imUserId)。 */
  extraInsertColumns(botContextId: string, userId: string, scopeKey?: string): Record<string, unknown>;
  /**
   * 按 userId 覆写新会话的权限档:
   *   - telegram guest lane → 'plan' 只读探索(收紧);
   *   - feishu 群/话题 lane → 渠道设置「群聊新建任务权限档」(可比私聊那档宽,
   *     那是用户对群的显式选择)。
   * 返回 null/缺省 = 用渠道默认。只影响**新建**行(含 `/new` 重开上下文);
   * 已存在行的权限归 owner 管(`/permission`)。
   * `projectPermissionMode`: 新任务落在路由键绑定的项目里时, 那个项目设置的权限档
   * (laneProjectDefaultsFor); 渠道按自己的优先级决定是否采用。
   * `botContextId`: 这一行所属的机器人(按群设置按机器人分组)。
   */
  permissionModeFor?(
    userId: string,
    projectPermissionMode?: PermissionMode | null,
    botContextId?: string,
  ): PermissionMode | null;
  /**
   * 按路由键覆写新任务的模型路由(个人飞书 bot 的按群设置: 群 / 话题 lane → 该群固定的
   * Agent、模型、来源、执行位置与推理强度)。返回 null/缺省 = 用渠道「新对话配置」。
   * 建任务、`/new` 与「跟随默认」的切换都按它解析, 跟随记录的指纹随之变化。
   */
  routeOverrideFor?(botContextId: string, userId: string): ImLaneRouteOverride | null;
  /**
   * 按路由键给新任务指定项目目录(个人飞书 bot 的按群项目)。null 表示选用渠道对话目录，
   * undefined 表示不为该路由键指定目录。只在建任务与 `/new` 时生效。
   * 返回的目录必须仍是侧栏里的本机项目且确实存在。
   */
  laneWorkingDirFor?(botContextId: string, userId: string): Promise<string | null | undefined>;
  /**
   * 任务落在路由键绑定的项目目录 `workingDir` 里、且没有 routeOverrideFor 时, 模型路由与权限
   * 跟随这个项目的设置(个人飞书 bot: 群绑定的项目 →「项目与模型」)。返回 null/缺省 = 用渠道
   * 「新对话配置」。建任务、`/new` 与「跟随默认」都按它; 还留在别的目录里的任务不受影响。
   */
  laneProjectDefaultsFor?(botContextId: string, userId: string, workingDir: string): ImLaneProjectDefaults | null;
  /**
   * 建行/复活行后异步解析正式标题(飞书群 lane → 拉群名拼 `[飞书·群] {群名}`)。
   * 返回 null/缺省 = 保持 defaultTitle。幂等(值稳定), 失败不阻塞建行。
   */
  resolveSessionTitle?(userId: string, scopeKey?: string): Promise<string | null>;
  /**
   * 该 userId 的会话不参与 oneshot 起名(飞书群主流 lane 只剩开话题失败的
   * 降级路径, 标题是稳定的「群名」, 不该被首条消息的话题标题漂掉;
   * 话题 lane 与 DM lane 仍照常起名)。
   */
  skipOneshotTitleFor?(userId: string): boolean;
  /**
   * 渠道自定义 oneshot 标题拼装(飞书话题 lane →
   * `[飞书·{群名}·{话题简介}] {threadId 后 6 位}`)。收到 oneshot 生成的
   * 简介文本后返回完整标题; 返回 null = 该 lane 不适用, 回落默认
   * generatedTitlePrefix 路径。
   */
  composeGeneratedTitle?(
    userId: string,
    scopeKey: string | undefined,
    generated: string,
    sessionId: string,
  ): Promise<string | null>;
  /**
   * 非接管会话 oneshot 生成正式标题时的前缀(如 'Slack · ' / '[飞书·DM] ')。
   *   - threadScoped 渠道(slack): 新 thread 会话的首条消息触发;
   *   - 非 threadScoped 渠道(feishu/discord): 新上下文(建行 / /new 后)的
   *     首条消息触发, 标题跟随当前话题。
   * 缺省时 threadScoped 渠道回落 FBot 前缀, 非 threadScoped 渠道不起名
   * (保持 defaultTitle)。接管 session 一律沿用 FBot 前缀, 不走这里。
   */
  generatedTitlePrefix?: string | (() => string);
}

/**
 * 连接交给伙伴后, 一个入站 userId 落在伙伴的哪条任务上:
 *   - owner-dm: 已验证的本人私聊 → 伙伴主任务(canonical);
 *   - group: 群 / 话题 → 伙伴的 `channel` 专线(按 chat + topic 一条);
 *   - direct-topic: 本人私聊内部话题 → 按精确话题作用域的 channel 专线;
 *   - guest-dm: 获准的非本人私聊 → 伙伴的 `channel` 专线(按 userId 一条)。
 */
export type ImCompanionLane =
  | { kind: 'owner-dm' }
  | { kind: 'group'; chatId: string; threadId: string }
  | { kind: 'guest-dm'; userId: string }
  | { kind: 'direct-topic'; userId: string; scopeKey: string };

/**
 * 渠道适配器 — 编排层所有渠道差异的唯一注入点。
 */
export interface ImChannelAdapter {
  /**
   * 连接交给伙伴时的落点解析(见 ImCompanionLane)。只有支持「交给伙伴」的渠道
   * 实现; 缺省 = 这个渠道的连接不能交给伙伴, 保持原有路由。
   */
  companionLane?: (userId: string, scopeKey?: string) => ImCompanionLane;
  steerWhileBusy?(botId: string, chatId: string): boolean;
  /** An explicitly delegated chat stays on its recipient even when the recipient is unavailable. */
  requiresCompanionLane?(userId: string): boolean;
  /**
   * 公共对话(服务器频道 / thread)不接入本机桌面任务与项目: /ctr /exctr /session /project 及其卡片
   * 按钮对这个 userId 一律不执行。接管会把用户私人桌面任务挂到公共场合, 与频道隔离的承诺冲突。
   */
  blocksLocalTaskAccess?: (userId: string) => boolean;
  /** Resolve an authenticated private notification topic before any default-session or command routing. */
  resolveNotificationReply?: (event: IMMessageEvent) => Promise<string | null>;
  notificationReplyText?: { unavailable: string; commands: string };

  channel: ImChannelName;
  /** Selected display service; defaults to channel without changing routing identity. */
  messageSourceIm?(): string;
  /** 所有渠道共有的文本收发能力；富卡片能力由 output.kind 显式收窄。 */
  im: TextChannelIM;
  /** Stable inbound contextId when connected status.appId is only a display label. */
  getBotContextId?(): string;
  /** 已连接 bot 的展示名，用于失败时定位当前入口。 */
  getBotDisplayName?(): string;
  /** Terminal output strategy; existing channels use rich-card. */
  output: ImOutputDriver;
  /** Resolve a persisted dedicated lane against this connection's current chat allowlist. */
  connectedChatForLane?(botId: string, routeKey: string): string | undefined;
  /** Legacy scheduler envelope on text transports. Undefined keeps normal formatting, null suppresses the publication. */
  scheduledNotificationText?(text: string): string | null | undefined;
  config: ImOrchestratorConfig;
  ui: ImUiTextPack;
  sessions: ImSessionNamespace;
  /** 处理中表情的基础款（Feishu 使用原生 emoji_type 名）。 */
  processingEmoji: string;
  /** 用原消息表情表示排队，不另发排队提示；缺省保留文字提示。 */
  queuedEmoji?: string;
  /** 没有可撤销状态反馈的渠道静默排队，避免永久残留提示。 */
  silentQueue?: boolean;
  /**
   * turn 终态时可将状态替换为错误表情。返回 null = 该终态不放表情(撤掉 ack);
   * 缺省 = 全部按默认撤掉。仅真正跑过的 turn 生效, pre-dispatch 失败不放。
   */
  terminalReactionEmoji?(kind: 'done' | 'aborted' | 'error'): string | null;
  /**
   * 交互被作废(turn 收口 / session 清理 / 抢跑)时, 把它那张卡片正文改写成的失效
   * 提示。缺省 = 不改写(该渠道保持原行为)。
   */
  interactionExpiredNotice?: string;
  /**
   * `/project` 项目切换开关(个人 Telegram、个人飞书: true)。开启后 slash 层放行
   * /project 命令: 列出侧栏的本机项目, 选中后把当前 (bot, user/lane)
   * 会话行切到该项目目录并重开上下文(bot 原生会话, 非接管)。开启时
   * ui.cards.project 必须提供(orchestrator 接线期断言)。
   */
  projectSwitching?: boolean;
  /**
   * thread = session 模型开关(slack: true)。开启后:
   *   - 入站事件的 scopeKey(thread root ts)参与会话路由与接管 binding
   *   - 出站回复全部带 threadTs = scopeKey(发进对应 thread)
   *   - /new 废弃、/exctr 全退、接管走顶层卡片 + thread
   * 开启时 ui.thread 必须提供(orchestrator 接线期断言)。
   */
  threadScoped?: boolean;
  /**
   * 非接管 session 的 vendorOptions(注入渠道专属 MCP, 如 send_file_to_user)。
   * 接管(attached)session 恒为 undefined — 该语义在编排层硬编码, 不走这里。
   * threadScoped 渠道会收到 scopeKey(thread root ts), 供 MCP 出站定位 thread。
   */
  buildVendorOptions(userId: string, scopeKey?: string): Record<string, unknown>;
  /**
   * Text-only channels can still resolve agent interactions without rich cards.
   * The callback owns channel-specific correlation and parsing.
   */
  handleTextInteraction?(
    userId: string,
    request: InteractionRequest,
    options?: { timeoutMs?: number; sharedPermission?: import('../../maker-ipc/sharedPermission').SharedPermission },
  ): Promise<InteractionDecision>;
  /**
   * Cancel a channel-owned text interaction when the central route times out,
   * the turn stops, or the session closes. Return true when the adapter found
   * and resolved the matching pending request itself.
   */
  cancelTextInteraction?(
    userId: string,
    requestId: string,
    decision: InteractionDecision,
  ): boolean;
  /** Durable channels may promote task-scoped attachments after message persistence succeeds. */
  onUserMessagePersisted?(args: {
    sessionId: string;
    userMessageId: string | null;
    persisted: boolean;
  }): Promise<void>;
  /**
   * 送模型正文的改写钩子(群上下文拼装等): 返回 agentText 替换发给 agent 的
   * 文本 —— 落库与标题生成仍用渠道原文, 桌面 transcript 不被上下文前缀污染。
   * commit 在消息完成鉴权、session wiring 且确定被派发/排队后调用, 是群窗口
   * 游标推进的时机锚点; 受理前失败不调用, 这批上下文下次仍会进入 prompt。
   * 返回 null = 不改写。钩子抛错按"不改写"降级, 不阻断消息。
   *
   * contextSnapshot: 从本次实际使用的、过滤后的前缀提取的可展示文本。
   * 共享 runner 保存到用户消息元数据；不要传入 persona、渠道指令或过滤前原文。
   * 不提供就表示没有附带上下文，不从用户正文或实时历史反推。
   *
   * contextAttachments: 上下文附带的附件(群历史里的图片/文件) —— 只拼进
   * 模型消息(buildImUserMessage 的 image/file block), **不落库、不进
   * transcript**(它们不是触发用户发的)。与用户自己 attachments 的语义边界
   * 正在于此: 触发消息附件照常走 attachments 落库。
   */
  /**
   * 全响应·自主判断(event.ambient)消息的前置判定: 返回 'skip' 则本条既不落库也不起
   * 轮次(群窗口游标也不推进, 消息留在窗口里当下次的背景)。在 ack / 提前落库之前
   * 调用。钩子抛错或判不出来按 'proceed' 走原路径(主模型仍可用 NO_REPLY 沉默)。
   * 只对 ambient 消息调用; 被召唤的消息从不经过这里。
   */
  ambientTurnGate?(event: IMMessageEvent): Promise<'proceed' | 'skip'>;
  prepareAgentTurnText?(event: IMMessageEvent): Promise<{
    agentText: string;
    contextSnapshot?: ImContextSnapshot;
    /**
     * agentText 里实际交给模型的被回复消息投影(过滤后的占位也算)。Auto 审阅只用它,
     * 不读 event.replyContext 原值 —— 审阅器看到的引用不得多于模型看到的。
     */
    replyContext?: IMMessageEvent['replyContext'];
    contextAttachments?: IMAttachment[];
    commit?: () => void | Promise<void>;
  } | null>;
  /**
   * 按入站事件给该轮挂 per-turn 权限策略(telegram 群成员触发 → 破坏性调用
   * 强制确认卡, 卡片只认 owner 点击)。返回 undefined = 本轮不挂策略。
   * 保留的策略在完全访问下由 runner 临时切到 Auto 执行；不支持临时切档或
   * 其他不兼容模式仍由 maker 拒跑(fail-closed)，不会静默放开。
   */
  turnPermissionPolicyFor?(event: IMMessageEvent): TurnPermissionPolicy | undefined;
  /**
   * 群轮次强确认策略对指定权限档「可选」的渠道判定 — 同时传入本轮 policy，
   * 让渠道能把会话档位授权限定到具体触发者。返回 true 时 dispatch 不挂
   * turnPermissionPolicy(maker 不再 fail-closed, 按用户显式选择直接执行)。
   * 群上下文的防注入过滤/包裹独立于权限档, 照常生效。不实现本钩子则保留策略，
   * 完全访问下先尝试临时 Auto，不能兑现策略时 fail-closed。
   */
  turnPolicyOptionalForMode?(
    permissionMode: PermissionMode,
    turnPermissionPolicy: TurnPermissionPolicy,
  ): boolean;
  /** Telegram 每轮的群历史检索授权；其它渠道不实现即 fail closed。 */
  groupHistoryAccessFor?(event: IMMessageEvent): GroupHistoryAccessScope | undefined;
  /**
   * 本轮渠道工具(`cindy_telegram_bot`)的作用域：当前 chat、触发者身份与出站 transport。
   * provider 开始前登记、终态释放(channelToolScope.ts)；不实现即本轮没有渠道工具。
   */
  channelToolScopeFor?(event: IMMessageEvent): ChannelToolScope | undefined;
  /** Only for an already admitted background reply to this exact lane. */
  replyMediaScopeFor?(userId: string): TelegramReplyMediaScope;
  startFileRecovery?(authorize: (payload: import('@cindy/im').FileDeliveryPayload) => Promise<boolean>): () => void;
  /** Persist a local visible notice; never send to an alternative external target. */
  reportDeliveryFailure?(sessionId: string): Promise<void>;
  replyFileTransport?(): Pick<import('@cindy/im').FeishuIM, 'getBotAppId' | 'getOwnerOpenId' | 'sendReplyFile'>;
  resolveReplyInput?(sessionId: string, input: ImMessageSource): Promise<{ userId: string; scopeKey: string } | null>;
  /**
   * 本条消息的 `[渠道说明]` 来源事实（只进模型正文, 见 channelNote.ts）。
   * 缺省按入站事件通用推断（imChannelNoteSourceFromEvent）; 渠道有更准确的
   * 群 id / 群名, 或已在正文别处写了发言人时覆盖。返回 null = 本条不写说明。
   */
  channelNoteSourceFor?(
    event: IMMessageEvent,
  ): ImChannelNoteSource | null | Promise<ImChannelNoteSource | null>;
}

// ── UI 文案包 ─────────────────────────────────────────────────────────────────
// 形状与 feishu uiText.ts 的 `ui` 对象逐字段对齐。新渠道必须完整提供。

export interface ImUiTextPack {
  slash: {
    new: string;
    help: string;
    /**
     * `/start` 欢迎语(Telegram 私聊首次必发 /start — 点 START 按钮)。
     * 提供则 /start 回它, 缺省渠道回 unknownCommand。
     */
    start?: string;
    unknownCommand: (cmd: string) => string;
    /**
     * Text-only channels use this when a slash command requires interactive
     * cards. Missing copy falls back to unknownCommand.
     */
    interactiveCommandUnsupported?: (cmd: string) => string;
    /**
     * `/settings` 的只读总览。
     *
     * 官方 bot 的同名命令由服务端渲染成固定五行(项目 / Agent / 模型 / 强度 /
     * 权限); 个人侧照同一结构给, 两个 bot 的用户看到的是同一份东西。缺省渠道
     * 回 unknownCommand —— 没有会话配置概念的渠道不该硬造一个。
     */
    settings?: (info: {
      workspace: string;
      agent: string;
      model: string;
      effort: string;
      permission: string;
    }) => string;
    /**
     * 连接已交给伙伴时的 /settings: 同样五项, 但读的是伙伴那条任务(主任务 / 本群专线)
     * 实际在用的配置, 尾注指向伙伴设置而不是 /model /permission。缺省回落 `settings`。
     */
    settingsCompanion?: (info: {
      workspace: string;
      agent: string;
      model: string;
      effort: string;
      permission: string;
    }) => string;
    /** blocksLocalTaskAccess 的会话里收到接管 / 项目类命令时的提示。缺省回 unknownCommand。 */
    localTaskAccessUnavailable?: (cmd: string) => string;
    detachedBySlash: string;
    detachedByRevoke: string;
    notAttached: string;
    /** 连接已交给伙伴时, 本人私聊里 `/new` 的提示(伙伴主任务不轮换)。缺省回 `new`。 */
    companionDmNew?: string;
    /** 连接已交给伙伴时, 群 / 话题里 `/new` 换了一条新专线后的提示。缺省回 `new`。 */
    companionLaneNew?: string;
    /** 连接已交给伙伴时, 改模型 / 权限 / 项目这类命令的提示(这些归伙伴设置管)。 */
    companionManagedCommand?: string;
  };
  agent: {
    completedNoText: string;
    runtimeError: (errMsg: string) => string;
    sendInternalError: (errMsg: string) => string;
    apiKeyMissing: string;
    /** 按实际会话路由生成鉴权失败提示；未提供时回退到 apiKeyMissing。 */
    authMissing?: (details: {
      agentKind: string;
      model: string;
      providerId: string | null;
      providerLabel: string | null;
      missing: string | null;
      /** 接管 desktop session 时为 true；此时 /new 不会重置被接管的会话。 */
      attached?: boolean;
    }) => string;
    controlInProgress: string;
    credentialBusy: string;
    queuedNotice: (position: number) => string;
    /** `!stop` 生效 — 当前 turn 已中止(droppedQueued = 一并丢弃的排队消息数)。 */
    stopDone: (droppedQueued: number) => string;
    /** `!stop` 时没有任何在跑/排队的任务 — 轻量提示。 */
    stopIdle: string;
    /** 远程控制时转播自动任务(scheduler)turn 的卡片头。name 为空时用通用文案。 */
    scheduledTaskHeader: (name: string | null) => string;
    unsupportedOnly: (entries: IMUnsupportedEntry[]) => string;
    unsupportedNotice: (entries: IMUnsupportedEntry[]) => string;
    /** 伙伴当前不能接消息(暂停 / 归档等)时的渠道提示。缺省用 runtimeError 包一层。 */
    companionUnavailable?: (reason: string) => string;
  };
  /**
   * 派发前失败文案。agentUnsupported 用于「所选 Agent 无法提供渠道所需的
   * 逐条权限确认」(如 Pi 在个人微信),permissionModeUnsupported 用于
   * 「当前权限模式在该 Agent 的 turnPermissionPolicy 排除清单里」。
   * 可选:仅需要细分文案的渠道实现,其余渠道可不提供。
   */
  error?: {
    agentUnsupported: string;
    /** 函数形态接收 maker 拒绝时的权限档 id(如 acceptEdits), 报错能点名档位。 */
    permissionModeUnsupported: string | ((permissionMode: string) => string);
    /** 换 Agent 后仍可能不兼容的权限模式(bypassPermissions / acceptEdits)时附加。 */
    agentSwitchAlsoCheckPermissionMode?: string;
  };
  cards: {
    permission: {
      title: (toolName: string) => string;
      paramsLabel: string;
      btnAllowOnce: string;
      btnAllowAlways: string;
      btnDeny: string;
      resolvedAllowOnce: string;
      resolvedAllowAlways: string;
      resolvedDeny: string;
      /**
       * 授权卡转投 owner 私聊(deliverToOwnerDm)后, 在原群/话题 lane 里发的
       * 指路提示 — 否则群里的人不知道卡片去了哪。缺省不发。函数形态接收
       * toolName, 提示里能点出「具体是什么操作」。
       */
      dmRoutedNotice?: string | ((toolName: string) => string);
    };
    /**
     * 「群会话不能用完全访问」失败时的私聊修复卡 — 一键把本会话切回
     * 自动审批(auto)。仅飞书提供; 缺省渠道不发卡只发报错文案。
     */
    permissionModeFix?: {
      title: string;
      body: (sessionTitle: string) => string;
      btnFix: string;
      resolved: string;
      failed: (reason: string) => string;
    };
    ask: {
      title: (header: string) => string;
      noOptionsHint: string;
      resolved: (optionLabel: string) => string;
      /**
       * 多题/多选打勾卡文案 — 仅支持卡片原地更新(updateInteractiveCard)
       * 的渠道提供(目前飞书), 缺省渠道不提供: ask 保持 v1 单问卡
       * (只渲染第一问 / multiSelect 降级单选)。
       */
      multi?: {
        /** 卡片标题 — 一次问了多道题, 不再借用第一问的 header。 */
        title: string;
        /** 多选题的问题行后缀。 */
        multiSelectHint: string;
        /** 提交按钮文案。 */
        submitLabel: string;
        /** 已选选项的按钮前缀(打勾标记)。 */
        selectedMark: string;
      };
    };
    plan: {
      title: string;
      btnApprove: string;
      btnReject: string;
      resolvedApproved: string;
      resolvedRejected: string;
    };
    model: {
      title: string;
      currentLine: (label: string, effort: string | null, description: string) => string;
      hint: string;
      /** 每行模型按钮文案:供应商名 + 模型名 (+ effort)。 */
      optionLabel: (providerName: string, label: string, effort: string | null) => string;
      resolved: (label: string, effort: string | null) => string;
      failed: (reason: string) => string;
    };
    permissionMode: {
      title: string;
      currentLine: (label: string, description: string) => string;
      hint: string;
      optionLabel: (label: string) => string;
      resolved: (label: string) => string;
      failed: (reason: string) => string;
      fullAccessConfirmTitle: string;
      fullAccessConfirmBody: string;
      btnConfirmFullAccess: string;
      btnCancelFullAccess: string;
      fullAccessCancelled: string;
    };
    /**
     * `/project` 项目切换卡 — 仅 projectSwitching 渠道提供(接线期断言),
     * 其它渠道省略。
     */
    project?: {
      title: string;
      /** 卡片提示行; currentName = 当前目录显示名('对话' 或项目名)。 */
      hint: (currentName: string) => string;
      emptyBody: string;
      btnDialogue: string;
      btnCancel: string;
      resolvedPick: (displayName: string) => string;
      resolvedDialogue: string;
      resolvedCancel: string;
      switchFailed: (reason: string) => string;
      /** /ctr 接管期间不支持切项目(先 /exctr)。 */
      attachedUnsupported: string;
      /** 当前目录显示名为托管对话目录时的称呼。 */
      dialogueName: string;
    };
    control: {
      title: string;
      emptyBody: string;
      /**
       * `/session` 最近会话直达卡(可选;提供才放行 /session 命令)。
       * 与 /ctr 的差异: 不按工作区分步, 直接列跨工作区最近 N 条。
       */
      recentSessions?: {
        title: string;
        hint: string;
        emptyBody: string;
        /** 按钮 label: `标题 · 目录名`(目录未知只有标题)。 */
        optionLabel: (title: string, workspaceName: string | null) => string;
      };
      hint: string;
      attachedSwitchHint: (sessionTitle: string) => string;
      btnExit: string;
      resolvedExit: string;
      sessionPickerTitle: (displayName: string) => string;
      sessionPickerHint: string;
      sessionPickerEmptyBody: (displayName: string) => string;
      btnNew: string;
      btnBack: string;
      resolvedSessionPick: (sessionTitle: string, workspaceName: string) => string;
      resolvedNewSession: (workspaceName: string) => string;
      attachFailed: (reason: string) => string;
      /**
       * 群卡片认不出「自己发在哪条话题里」时的收口文案(飞书: 应用重启后
       * 老卡再被点, 回调 senderId 回落成点击人的私聊 open_id)。此时**不能**
       * 按它建绑定 —— 会把群里的接管挂到私聊身份上。缺省时回落
       * attachFailed(通用错因), 不实现该场景的渠道无需提供。
       */
      staleGroupCard?: string;
      sessionBusyOldCardPlaceholder: string;
      sessionBusyPrompts: ReadonlyArray<(sessionTitle: string) => string>;
      takeoverLoadingPrompts: ReadonlyArray<(sessionTitle: string) => string>;
      sessionAttachedOneshotPrompts: ReadonlyArray<string>;
      newSessionWelcomePrompts: ReadonlyArray<(workspaceName: string) => string>;
    };
  };
  /**
   * thread = session 模型专属文案 — threadScoped 渠道必须提供
   * (orchestrator 接线期断言), 非 thread 渠道(feishu)省略。
   */
  thread?: {
    /**
     * 新 thread 会话的"名片"卡 — bot 在该 thread 第一条回复之前发出,
     * 向用户解释 thread = 独立会话;标题生成后升级为 sessionHeaderTitled。
     */
    sessionHeaderCard: { title: string; body: string };
    /** 首条消息生成正式标题后, 名片卡的升级形态。 */
    sessionHeaderTitled: (title: string) => { title: string; body: string };
    /** /ctr 锚点卡(顶层;选择流程与最终接管会话都在它的 thread 里)。 */
    controlAnchorCard: { title: string; body: string };
    /** 选择流程被 🚪 取消后锚点卡的收口文案。 */
    controlCancelled: string;
    /** "发起远程控制"按钮(收口卡/欢迎卡上的免打字入口, 常驻可反复按)。 */
    btnStartControl: string;
    /** 接管 root 卡标题/正文(顶层消息, 该卡的 thread 即接管会话)。 */
    takeoverCard: (sessionTitle: string, workspaceName: string) => { title: string; body: string };
    /** 新建+接管 root 卡。 */
    takeoverNewSessionCard: (workspaceName: string) => { title: string; body: string };
    /** root 卡上的退出接管按钮文案。 */
    btnExitTakeover: string;
    /**
     * 点退出按钮后 root 卡的收口卡 — 标题保留曾控制的 session 名
     * (顶层可追溯这个 thread 控制过谁);title 查不到时省略。
     */
    takeoverExited: (sessionTitle: string | null) => { title?: string; body: string };
    /** 旧接管被新 thread 替换后, 旧锚点/root 卡的收口文案。 */
    takeoverReplaced: (sessionTitle: string) => string;
    /** /new 在 thread 模型下的废弃提示。 */
    newDeprecated: string;
    /** /model /permission 在 thread 模型下暂不支持的提示。 */
    perThreadConfigUnsupported: string;
    /** /exctr 全退完成(count ≥ 1)。 */
    exctrAllDone: (count: number) => string;
    /** /exctr 时没有任何接管。 */
    exctrNothing: string;
  };
}
