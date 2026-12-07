import type { CardCaller } from '../im/feishu/taskCards.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { SESSION_CLOSED_MID_TURN_MESSAGE } from '@cindy/maker-core';
import { imChannelDisplayName } from '../../shared/imMessageSource.js';
import { createHookQuestionPublisher } from './questionPublisher';
/**
 * hook-control/dispatcher.ts
 * ---------------------------------------------------------------------------
 * 第三步核心: 把合法的 task.dispatch 变成真实的 agent turn, 并把结果以
 * turn.end 回推。纯逻辑模块 —— store / bindings / runner 全部注入, 单测用
 * 假实现直接驱动, 不需要 Electron / maker(规则 14)。
 *
 * 职责链(对应协议语义):
 *   1. 幂等: (connectionId, requestId) 去重 —— 重投只回放上次 ack, 不重跑;
 *   2. 会话定位:
 *      - 带 sessionId(接管): 可用 session 的工作目录必须落在本连接注册的
 *        别名路径内(白名单不因接管放松), 通过后把 externalKey 重绑到它;
 *        session 已失效时从受管目录静默新建任务并重绑;
 *      - 不带(默认): 别名解析(映射即白名单)-> binding 查 externalKey ->
 *        复用或新建并落绑定。复用与否**每条消息现场重算**, 唯一依据是会话
 *        当前的工作目录是否仍落在工作目录映射(或内置对话根)内 —— 映射是
 *        「远端能驱动哪些本地目录」的唯一边界, 判定不带任何**持久化授权**状态
 *        (进程内仍有 awaitingPersist 这类短生命周期记账, 但它们只是收窄判定,
 *        本身不构成放行依据)。移出映射(被移到别处 / 映射被改删)= 丢绑定重建,
 *        并回一条说明怎么恢复;
 *   3. 排队: 目标 session 正在跑 turn 时 FIFO 排队, ack 回 queued + 位置;
 *      turn 收口后自动 drain;
 *   4. 回推: turn.end 经当前连接发送; 连接不在线时缓存, 重连(onConnected)
 *      后按序补发 —— server 侧按 requestId 幂等。执行中的渲染快照经
 *      turn.progress 直发(不缓存不补发, 装饰性信息丢了无害)。**例外**: 续跑轮
 *      (turn.reopen)的 turn.end 也直发不缓存 —— 那条渠道消息在断连瞬间已被
 *      server 的孤儿收口改写并解绑 requestId, 补发只会被当未知 id 丢弃。
 *
 * 权限模式: dispatch 的 options.permissionMode 对「新建 session」生效 ——
 * runner 校验其属于目标 agent 的能力档位, 合法即用, 非法/缺省落
 * bypassPermissions(hook 无人值守的历史默认); 复用/接管以 session meta 为
 * 权威, options 不覆盖。非 bypass 档下 agent 的权限请求经 interaction.request
 * 以 Slack 卡片呈现(允许一次/本对话总是允许/拒绝), 超时安全默认拒绝。
 */

import type { HookMediaStore } from '../cindy-media/hookOutbox';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  makeInteractionCancel,
  makeMessageOp,
  HOOK_FEATURE_MESSAGE_OPS,
  makeInteractionRequest,
  makeTaskAck,
  type MessageOpResultPayload,
  type TelegramEmojiReactions,
  makeTurnEnd,
  makeTurnProgress,
  makeTurnReopen,
  HOOK_FEATURE_TELEGRAM_CARD_OPS,
  HOOK_FEATURE_TELEGRAM_QUESTION_OPS,
  HOOK_FEATURE_IM_QUESTIONS,
  HOOK_FEATURE_TELEGRAM_COMMANDS,
  HOOK_FEATURE_FEISHU_FINAL_OPS,
  HOOK_FEATURE_FEISHU_PROGRESS_OPS,
  HOOK_FEATURE_TELEGRAM_FINAL_OPS,
  HOOK_FEATURE_TELEGRAM_PROGRESS_OPS,
  HOOK_FEATURE_TURN_DELIVERY,
  HOOK_FEATURE_X_MEDIA_RELAY,
  HOOK_FEATURE_TURN_REOPEN,
  HOOK_FEATURE_SESSION_RESULT,
  type HookMessage,
  type HookTurnEndMessage,
  type InteractionButton,
  type InteractionDecisionPayload,
  type TaskAckPayload,
  type TaskAttachment,
  type XMediaResultPayload,
  type TaskDispatchPayload,
  type TaskRejectReason,
  type TaskSource,
  type QueryRequestPayload,
  type TurnDeliveryPayload,
  type TurnEndClientFinal,
  type TurnEndPayload,
  type TelegramCommandMenu,
  makeProviderCommandsSet,
  CHANNEL_HISTORY_MAX_MESSAGES,
  CHANNEL_HISTORY_ENTRY_MAX_CHARS,
  CHANNEL_HISTORY_ATTACHMENT_TEXT_MAX_CHARS,
} from '@cindy/slack-hook-protocol';
import {
  appendTelegramGroupPlainSignature,
  createTelegramMessageLifecycle,
  type StreamingProcessRecord,
  type TelegramMessageLifecycle,
} from '@cindy/im';
import type { AgentEvent, SendOrigin } from '@cindy/maker-core';
import type { ChannelTurnSource } from '../maker-ipc/channelTurnSignal.js';
import type { AutoReviewQuotedMessage } from '@cindy/maker-shared/auto-review-intent';

import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../shared/hookControlIpc.js';
import { officialCompanionLane } from './officialCompanionLane.js';
import { captureImContext, type ImContextSnapshot } from '../../shared/imMessageSource.js';
import type { GroupHistoryAccessScope } from '../im/shared/groupHistoryAccess.js';
import type { GroupContextAssembly } from '../im/shared/groupWindowCore.js';
import { buildHistoryMediaNote } from '../im/shared/replyContext.js';
import { hookReplyTarget } from '../im/shared/autoReviewReferences.js';
import {
  overloadFailureNotice,
  quotaFailureNoticePrefix,
  REMOTE_AGENT_LOGGABLE_ERROR_REASONS,
  remoteAgentFailureLogReason,
} from '../im/shared/turnRetryNotice.js';
import { imText } from '../im/shared/imText.js';
import { groupHistoryAccessForExternalKey } from './groupHistoryScope.js';
import { isPathWithin } from './paths.js';
import { createAckReactions, type AckReactionTask } from './ackReactions.js';
import { createMsgOpResultRouter, isTelegramTurnOpId } from './telegramMsgOp.js';
import { createOfficialFeishuTurnCarrier } from './feishuTurnCarrier.js';
import {
  createOfficialTelegramTurnCarrier,
  isClientFinalEligible,
  type ClientFinalInput,
  type OfficialTelegramTurnCarrier,
} from './telegramTurnCarrier.js';
import {
  createOfficialTelegramCardPublisher,
  type OfficialTelegramCardPublisher,
  type OfficialTelegramCardPublisherDeps,
} from './telegramCardOps.js';
import { createTelegramNoticePublisher } from './telegramNoticeOps';
import type { QuestionControls } from '../maker-ipc/interactionRouter';
import type { QuestionRequest } from '../im/shared/questionCard';
import type { HookConnectionConfig } from './store.js';
import type { HookBindingStore } from './bindings.js';
import { terminalDeliveryExpired } from './requestLedger.js';
import { composeXPrompt } from './xPrompt.js';
import type { HookRequestLedger, HookTerminalRecord } from './requestLedger.js';
import { createBackgroundResults } from './backgroundResults.js';
import { createXMediaRelay } from './xMediaRelay.js';

/** 会话执行器抽象 —— 生产实现 session-runner.ts(包 maker), 测试注入假的。 */
export interface HookSessionRunner {
  /** 目标 session 是否正在跑 turn。 */
  isBusy(sessionId: string): boolean;
  /**
   * 会话现状: null = 不存在; usable=false = 不可投递(已归档/删除、SSH remote、
   * Orca worker 等);
   * workingDir 用于接管/复用时的白名单校验。检查失败会 reject, 上层必须
   * fail closed 并保留既有 binding, 不能把暂时读不到当成失效任务。
   */
  inspect(sessionId: string, checkArchivedDir?: (dir: string) => boolean): Promise<{
    workingDir: string | null;
    usable: boolean;
    resumableArchive?: boolean;
    companionOwned?: boolean;
  } | null>;
  /** 跑一个完整 turn, 收口(done / terminal error)后返回。 */
  run(req: HookRunRequest): Promise<HookRunOutcome>;
  /**
   * 观察一次「桌面端续跑」并把过程与结果回流(turn.reopen 链路, 见协议阶段 18)。
   * 返回撤销函数(幂等)。未实现 = 该 runner 不支持回流, dispatcher 自动降级为
   * 旧行为(渠道消息停在失败上)。
   */
  watchContinuation?(req: HookContinuationWatchRequest): () => void;
}

/**
 * 一次续跑观察。dispatcher 在收到「用户在桌面端续跑了这个会话」信号后发起,
 * runner 负责挂事件监听。
 *
 * 回调契约(dispatcher 依赖它来保证渠道消息不会卡在假的"进行中"):
 *   - onClaim 最多一次, 在**观察器已就绪、这一轮确实要跑起来**时调。生产实现的调用
 *     点是 pre-dispatch 归属点(dispatcher 已按 clientId 认定目标轮, vendor dispatch
 *     即将发生), 所以不必也不该再等首个事件 —— 事件流是会话级的, 用"首个事件"当
 *     认领判据反而会把别的轮次认成这一轮(那正是本能力早先的误认来源)。
 *     会话已不在进程里 / 目录已撤权这类"压根跑不起来"的情形走 onAbandon;
 *   - onClaim 调过之后, 必然恰好有一次 onEnd(正常收口 / 错误 / 硬超时);
 *   - onClaim 没调过时, 必然恰好有一次 onAbandon(会话已不在 / 目录已撤权 / 被撤销)。
 */
export interface HookContinuationWatchRequest {
  sessionId: string;
  /** 原任务的目录(出站附件的允许根; runner 会用 live session 的实际目录复核)。 */
  workingDir: string;
  /** 原任务的来源标注(决定 Telegram / Slack 的进度渲染差异)。 */
  source?: TaskSource;
  /** 原任务的渠道形态; 与 run() 同判据地决定群轮次是否取 turn lease。 */
  laneKind?: 'dm' | 'group';
  /**
   * "这个目录此刻还在本连接的工作目录映射内吗" —— 与 run() 的同名回调同语义, 用来
   * 复核**真正要观察的那个 live session 的 workDir**。
   *
   * 必须复核: 记账里存的是失败那一轮的持久化目录, 而 live 实例可能仍跑在搬迁前的
   * 旧目录里(run() 因 PR #733 review 已加这道校验)。若旧目录已被移出映射、而新目录
   * 仍在, 只查记账就会放行, 于是续跑的输出与文件从一个已撤销的目录回流到渠道。
   */
  isDirAuthorized?: (dir: string) => boolean;
  /** 观察器已就绪、这一轮就要跑起来 —— 此刻认领渠道那条消息(见上面的回调契约)。 */
  onClaim: () => void;
  /** 执行中渲染快照(仅 onClaim 之后)。 */
  onProgress: (text: string) => void;
  /**
   * 已停止观察, 但终态还没算完(成功收口要先异步收集出站附件)。同步调, 且必然先于
   * onEnd / onAbandon。
   *
   * dispatcher 用它把这一轮从"在观察"的账上摘掉, 从而让「表里还有这一轮」严格等价于
   * 「它仍在观察」—— 有个推断依赖这个等价: 另一条用户轮居然 dispatch 了, 说明我们这轮
   * 已不是活跃轮, 于是判定被 Stop 顶掉并就地收口。少了这一步, 附件收集那段时间里它还
   * 挂在表上, 排在后面的桌面消息一 dispatch 就会被误判成顶替
   * (review: "附件收集期间误判顶替")。发帧的闭包不受影响, 迟到的 onEnd 照样如实收口。
   *
   * 轮次真正收口时附来源；正常完成另带原终态事件，供渠道读取已确定的静默决定。
   */
  onSettling?: (origin?: SendOrigin, completion?: AgentEvent) => void;
  /** 收口(仅 onClaim 之后)。 */
  onEnd: (outcome: HookRunOutcome) => void;
  /** 一个事件都没等到就放弃(onClaim 未发生)。 */
  onAbandon: () => void;
}

export interface HookRunRequest {
  sendQuestionReply?: (text: string, key: string) => Promise<void>;
  feishuCardCaller?: CardCaller;
  /** Host-resolved companion channel lane; never accepted from the wire. */
  companionBotId?: string;
  /** Only the execution host can prove that this input created the title it may replace. */
  topicNaming?: { initialTitle: string; channel: string; context?: string | null };
  /**
   * 取消探针(dispatcher 侧 task.cancel 账本):runner 在回收/重建等长窗口后、
   * 发送前查询 —— 喊停若落在窗口内, 中止信号对旧实例无目标、对新实例未登记,
   * 只有这个账本能告诉 runner「用户已喊停」。未注入 = 无取消通道。
   */
  isCancelRequested?: () => boolean;
  /** 用户喊停或账号切换边界触发时立即 abort，供 runner 中断退避等待而不必等完延迟。 */
  cancelSignal?: AbortSignal;
  /** Untruncated user body for persistence; source.userText is only a bounded display preview. */
  userText?: string;
  /** Local display snapshot; not part of the server wire protocol. */
  contextSnapshot?: ImContextSnapshot;
  sessionId: string;
  /**
   * IM lane 形态(externalKey 派生): 'group' = 群/topic, 'dm' = 私聊。
   * runner 据此决定群轮次是否取 turn lease(见 deriveLaneKind 的注释)。
   * 缺省按 'dm' 保守处理。
   */
  laneKind?: 'dm' | 'group';
  /** true = 新建 session(workingDir/title 生效); false = 复用/接管已有。 */
  isNew: boolean;
  /** Create and expose the task without sending an Agent turn (`/new`). */
  createOnly?: boolean;
  /**
   * 新建任务替换了哪条不可投递的旧任务。runner 用它从旧任务仍可读取的
   * 本地消息构造一次性 Agent 交接；省略 = 普通新建，不补旧任务上下文。
   */
  replacementOfSessionId?: string;
  /**
   * 原任务尚未落库时的内存兜底 prompt。只进入新 Agent 的交接前缀，绝不作为
   * replacement 的用户消息落库；省略 = 仅尝试读取旧任务消息。
   */
  replacementPrompt?: string;
  workingDir: string;
  /** dispatch options 显式指定的 agent; null = 桌面端按草稿默认落值。 */
  agentKind: string | null;
  /** dispatch options 显式指定的模型(Slack 个人习惯); null = 草稿默认。 */
  model: string | null;
  /** dispatch options 显式指定的 effort; null = 草稿默认。 */
  effort: string | null;
  /**
   * dispatch options 显式指定的权限档(Slack 按目录偏好); null = 默认
   * bypassPermissions。仅 isNew 时消费(复用/接管以 session meta 为权威)。
   */
  permissionMode: string | null;
  /**
   * 'dialogue' = 内置「对话」伪目录(chat)的新会话 —— runner 建会话时透传,
   * 落侧边栏「对话」分组而非按目录聚成项目。仅 isNew 时有意义。
   */
  workspaceKind?: 'dialogue';
  /**
   * 目录别名(内置「对话」= chat)，用于读取本地模型与来源偏好。
   * 复用任务时按任务实际目录匹配，不能使用消息里可能过时的目录提示。
   */
  workspaceAlias?: string;
  title: string | null;
  prompt: string;
  /** 本次派发携带的入站附件(base64); 无则省略。runner 解码落盘后喂给 agent。 */
  attachments?: TaskAttachment[];
  /** 随群上下文窗口补齐的近期历史图片(仅送本轮模型, 不落持久化用户消息附件)。 */
  contextImages?: Array<{
    absPath: string;
    originalName: string;
    mimeType: string;
    author: string;
  }>;
  /** 来源标注(落 user 消息 agentMeta + turnOrigin)。 */
  origin: { connectionId: string; connectionName: string; externalKey: string };
  /** IM 来源元数据(平台 + thread 上下文); 省略 = 旧 server 不发。 */
  source?: TaskSource;
  /** server 支持分块转传时提供: 把 X 视频传上去并返回 media id, 失败抛错。 */
  relayXVideo?: (absPath: string, mimeType: string) => Promise<string>;
  /**
   * 本条消息回复的那条消息, 在展示截短前从 server 原始 source 取出(见 hookReplyTarget)。
   * 只作 Auto 审阅的引用证据, 不进 prompt、不落库。
   */
  autoReviewReplyTarget?: AutoReviewQuotedMessage;
  /** 官方 Telegram 群轮次的 lane-only 群历史检索作用域。 */
  groupHistoryAccess?: GroupHistoryAccessScope;
  /**
   * provider 已实际接受本次发送后的副作用。runner 只在 send outcome
   * 确认为 dispatched 后 await；失败必须由调用方自行降级，不能反转已受理 turn。
   */
  onProviderAccepted?: () => void | Promise<void>;
  /** Provider observation ended; attachment collection and channel delivery may still be pending. */
  onTurnTerminal?: () => void;
  /**
   * 执行中渲染快照回调(turn.progress 链路)。runner 合成「过程区时间线 +
   * 部分正文」的完整 markdown 快照并节流回调; dispatcher 注入的实现把它
   * 打成 turn.progress 帧发给 server。进度是尽力而为的装饰性信息 ——
   * 连接不在线时直接丢弃, 不缓存不重发(与 turn.end 的离线补发相反)。
   */
  onProgress?: (text: string) => void;
  /**
   * Independent, acknowledged channel notice outside the turn result: runtime
   * retirement failures and the fixed 代输入 pointer.
   */
  onRuntimeRecovery?: (text: string) => Promise<boolean>;
  /** Only supplied when the channel can deliver requester-bound questions to this task's lane. */
  onQuestion?: (request: QuestionRequest, controls: QuestionControls) => Promise<void>;
  /**
   * 执行中交互卡回调(interaction.request 链路)。runner 把 maker 的
   * InteractionRequest 合成渠道无关卡片后经此发出; 连接不在线时丢弃
   * (runner 侧的交互超时会按安全默认自决, 任务不会卡死)。
   */
  onInteraction?: (card: {
    interactionId: string;
    kind: string;
    title: string;
    body: string;
    buttons: InteractionButton[];
  }) => void;
  /** 交互已在本端收口(超时默认 / turn 结束), 通知 server 改写卡片。 */
  onInteractionCancel?: (interactionId: string, reason: string) => void;
  /**
   * "这个目录此刻还在本连接的工作目录映射内吗" —— dispatcher 注入(只有它查得到
   * 映射)。runner 用它校验**真正要跑的那个 live session 的 workDir**: maker 对
   * 已活着的 session id 会忽略传入的 workingDir 直接返回旧实例, 那个实例的目录
   * 可能已被移出映射, 且实例不换就一直错配(PR #733 review 指出)。
   * 省略 = 不校验(测试与旧调用方)。
   */
  isDirAuthorized?: (dir: string) => boolean;
}

export interface HookRunOutcome {
  status: 'ok' | 'error';
  finalText: string;
  errorMessage: string | null;
  /** Structured maker-core error reason (internal logging/diagnostics only; never sent over wire). */
  errorReason?: string | null;
  durationMs: number;
  /** 出站附件(agent 产图/产文件, runner 收集编码; 无则省略), 随 turn.end 回传。 */
  attachments?: TaskAttachment[];
  /** 已分块转传到 X 的媒体, 随 turn.end 回传。 */
  xMediaIds?: string[];
  /**
   * 这一轮的过程记录(成功轮次才有)。只交给本端排版的终稿载体(官方飞书把它折叠在答案
   * 上方), 不进 turn.end, 也不落持久出箱。
   */
  process?: StreamingProcessRecord;
}

/** 为新会话预建独立 worktree 的结果(成功时调用方必须用返回的 sessionId 建会话)。 */
export type PrepareWorktreeResult =
  | { ok: true; sessionId: string; path: string; cleanup: () => Promise<void> }
  | { ok: false; message: string };

/** 能交给伙伴的官方渠道与其任务标题前缀。 */
const COMPANION_PROVIDERS = new Set(['slack', 'telegram', 'feishu', 'discord', 'x']);
const COMPANION_TOPIC_CHANNEL: Record<string, string> = {
  x: 'X', slack: 'Slack', telegram: 'Telegram', feishu: '飞书', discord: 'Discord',
};

export interface HookDispatcherDeps {
  /** 官方渠道交给伙伴时的落点(provider = 连接 id 末段, 与 source.im 一致)。 */
  resolveCompanionTarget?: (botId: string, externalKey: string, subject: string | undefined, provider: string) => Promise<{
    sessionId: string;
    workingDir: string;
    initialTopicTitle?: string;
  }>;
  getConnection: (id: string) => HookConnectionConfig | null;
  bindings: HookBindingStore;
  /** Durable terminal request state, injected by the Electron owner boundary. */
  terminalLedger?: HookRequestLedger;
  mediaStore?: HookMediaStore;
  runner: HookSessionRunner;
  /**
   * 可选: 为新建 hook 会话预建独立 git worktree(并发隔离 —— 每个
   * thread/会话一个 worktree, 多任务同时跑互不踩工作树)。失败时 dispatcher
   * 回退共享工作区目录, 不拒单(非 git 目录天然走回退)。
   * `options.signal` 在服务端 `task.cancel`、账号切出或预建超时时触发，实现方应
   * 将其透传给底层 worktree/git 调用以中止卡住的子进程。
   */
  prepareWorktree?: (
    workingDir: string,
    options?: { signal?: AbortSignal },
  ) => Promise<PrepareWorktreeResult>;
  /**
   * 单次 hook 预建 worktree 的兜底超时（毫秒，默认 120_000ms）。
   * 正常超时取消走 `task.cancel` → signal 立即中止；本上限作为无 cancel 场景
   * （如 `/new`、断连或漏 cancel）的最后防线，防止单个卡住的 git/multibox 进程
   * 永久堵死全局 `worktreeChain`。
   */
  prepareWorktreeTimeoutMs?: number;
  /**
   * 可选: 为派发组装本地群上下文前缀(group-relay-v1 窗口, 生产为
   * groupWindow.buildGroupContextPrefix)。只影响发给 agent 的 prompt,
   * 不影响会话标题与 UI 渲染(二者用 source.userText / 原始 prompt);
   * 失败或空装配 = 无前缀, 绝不因上下文拒单。两条路径都只在 provider
   * 实际受理后提交；拒单、取消或清队列都不推进窗口游标。
   */
  buildContextPrefix?: (payload: TaskDispatchPayload) => Promise<{
    prefix: string;
    messageCount?: number;
    imageMessages?: GroupContextAssembly['imageMessages'];
    triggerAuthor?: string;
    triggerSentAt?: number;
    commit: (
      guard?: () => boolean | Promise<boolean>,
    ) =>
      | void
      | { rollback(): void | Promise<void> }
      | Promise<void | { rollback(): void | Promise<void> }>;
  }>;
  /**
   * 可选: 为官方 Telegram 群轮次补齐群上下文里近期(≤2 分钟、最多 2 张)图片。
   * 仅送模型不落库; 失败静默降级, 绝不阻断派发。
   */
  collectGroupHistoryImages?: (
    payload: TaskDispatchPayload,
    assembly: Pick<GroupContextAssembly, 'imageMessages' | 'triggerAuthor' | 'triggerSentAt'>,
    isCurrent: () => boolean,
  ) => Promise<{
    images: NonNullable<HookRunRequest['contextImages']>;
    unavailable: string[];
  }>;
  /**
   * 可选: 内置「对话」伪目录(chat 保留别名)的解析面。rootDir 在每次
   * dispatch 时解析当前 data owner 的 app 托管目录根，allocateDir 为新会话
   * 分配独立子目录。
   * 未注入时 chat 别名按 unknown_workspace 拒绝(纯逻辑测试 / 旧行为默认)。
   */
  dialogue?: { rootDir: () => string; rootDirs?: () => string[]; allocateDir: (sessionId: string) => Promise<string> };
  /**
   * 可选: 中断某 session 正在跑的 turn(task.cancel 用; 生产为
   * maker.getSession(id)?.abort())。未注入时 cancel 只能收口排队中的任务。
   */
  abortSession?: (sessionId: string) => Promise<void>;
  /**
   * 可选: 用户明确喊停(task.cancel)时的统一停止 —— 与桌面 Stop 同一套清理(撤自动续跑、
   * 取消恢复、暂停 Goal、停输入队列并中止当前一轮; 生产为 maker-ipc 的
   * stopSessionTurnExplicitly)。未注入时回落 abortSession。账号边界的中止不是用户
   * 喊停, 仍走 abortSession(不暂停 Goal)。
   */
  stopSessionExplicitly?: (sessionId: string) => Promise<void>;
  /**
   * 可选: 把 session 行置为 archived(session.archive 用; 生产为
   * patchSessionMetaInDb, 自带 sidebar 广播)。未注入时 archive 只清绑定。
   */
  archiveSessionRow?: (sessionId: string) => Promise<void>;
  restoreArchivedSession?: (sessionId: string, options: { routeLockHeld: true }) => Promise<void>;
  /**
   * 可选: 按钮决策回流的配对出口(interaction.decision 用; 生产为
   * interactions.ts 的 resolveHookInteraction)。未注入时决策帧被忽略,
   * runner 侧交互只能等超时默认。
   */
  resolveInteraction?: (interactionId: string, buttonId: string) => boolean;
  /**
   * 可选: 订阅「用户在桌面端显式续跑了某会话」信号(生产为 maker-ipc 的
   * onUiContinuation)。未注入 = 不做续跑回流, 渠道消息停在失败上(旧行为)。
   * 返回退订函数, dispose 时调用。
   */
  subscribeUiContinuation?: (listener: (sessionId: string, clientId: string) => void) => () => void;
  subscribeChannelTurn?: (listener: (sessionId: string, workingDir: string, phase: 'starting' | 'undispatched', source?: ChannelTurnSource) => void) => () => void;
  /**
   * 可选: 订阅「桌面端在某会话里做了与续跑无关的事」(生产为 maker-ipc 的
   * onUiSessionIntervention)。命中即作废该会话的待续跑记账 —— 记账只按 sessionId
   * 记, 而普通桌面 turn 不经本模块; 没有这条, 一笔失败记账会一直躺着, 直到用户在
   * 跑过别的 turn **之后**点重试, 那时会把那个无关 turn 的输出写进渠道原消息。
   */
  subscribeUiSessionIntervention?: (listener: (sessionId: string) => void) => () => void;
  /**
   * 可选: 订阅「这条消息即将 vendor dispatch」(生产为 maker-ipc 的 onUiTurnDispatching)。
   *
   * 这是续跑回流的**权威归属点**。续跑意图信号只说"用户点了重试", 说不出后面哪一轮
   * 才是它 —— 观察器是会话级的, 靠"首个事件"认会把绕过 coordinator 的 turn
   * (silent-stop 自动续跑)误认成目标轮。改用 clientId 匹配: 对上了才挂观察、才认领,
   * 而本回调发生在 dispatch **之前**且被 await, 所以既不丢正文开头, live session 也
   * 必然已就绪(马上就要 dispatch)。
   */
  subscribeUiTurnDispatching?: (
    listener: (sessionId: string, clientId: string) => void,
  ) => () => void;
  /**
   * 可选: 订阅「这条消息落库了却没能 dispatch」(取消 / 派发失败)。目标轮没起来,
   * 记账立刻还回去 —— 不必等任何超时, 也不会把回流永久丢掉。
   */
  subscribeUiTurnUndispatched?: (
    listener: (sessionId: string, clientId: string) => void,
  ) => () => void;
  /**
   * Production keeps ingress closed until the owner DB-ready callback opens
   * the account boundary. Tests and standalone consumers retain the historical
   * eager behavior unless they opt out explicitly.
   */
  accountInitiallyActive?: boolean;
  /**
   * 官方 Telegram 命令菜单(telegram-commands-v1): 以 desktop 命令注册表为准, 每次握手
   * 宣告该能力后经 provider.commands.set 下发。省略 = 不下发(服务端照旧用自己的)。
   */
  telegramCommandMenus?: () => TelegramCommandMenu[];
  /**
   * 可选: 解析官方共享 Bot 某条群 lane 当前已确认绑定的用户显示名(用于本端直发群聊消息署名)。
   * 省略或未匹配到已确认绑定时返回 null，安全降级为不拼署名。
   */
  resolveOwnerDisplayName?: (connectionId: string, externalKey: string) => string | null;
  /** 可选: 获取当前界面语言(用于群聊署名的中英文切换，省略按中文)。 */
  getLocale?: () => string;
  log: { info(msg: string): void; warn(msg: string): void };
}

export interface HookDispatcher {
  hasBoundFeishuTask?(connectionId: string, sessionId: string): boolean;
  boundFeishuConversation?(connectionId: string, sessionId: string, dir: string, link?: { botId: string; routeKey: string | null }): { key: string; generation: number } | undefined;
  /** transport 收到 task.dispatch 时调用。send 为该连接当前的发送函数。 */
  handleDispatch(
    connectionId: string,
    payload: TaskDispatchPayload,
    send: (m: HookMessage) => boolean,
    feishuCardCaller?: CardCaller,
    sendQuestionReply?: HookRunRequest['sendQuestionReply'],
  ): void;
  /**
   * 连接握手完成(welcome)后调用: 更新发送函数并补发离线期间积压的 turn.end。
   * features 为该连接本次 welcome 宣告的能力集(缺省 = 空, 按老 server 处理)——
   * turn.reopen 只在 server 宣告支持时才用。
   */
  onConnected(
    connectionId: string,
    send: (m: HookMessage) => boolean,
    features?: readonly string[],
  ): void;
  /** transport 离线或失去已协商能力时调用，禁止继续向旧 socket 发送帧。 */
  onDisconnected(connectionId: string): void;
  /**
   * msg.op.result: 消息操作的回执。当前只有 ack 表情用它 —— 表情是纯装饰,
   * 失败只记一行, 不重试、不影响任务本身。
   */
  onMessageOpResult(payload: MessageOpResultPayload): void;
  /**
   * 用户的表情档位(off / minimal / expressive)。服务端经 provider.behavior.state
   * 下发, manager 收到即转告。
   *
   * `null` = **有效值还不知道**(连接刚起、behavior.state 还没到)。这时一帧都
   * 不发: 拿基线先斩后奏, 设置里关掉表情的用户会在每次重启后又被打一次。
   */
  setEmojiReactionsMode(mode: TelegramEmojiReactions | null): void;
  /**
   * 在 manager 关 transport / 重置档位**之前**结清 👀 欠账。
   *
   * deactivateAccount 里那次 onAccountTeardown 是兜底 —— 走到那里时 manager
   * 已经 reset 了档位(null → 一帧不发)、stopAll 也删光了发送函数, 什么都发
   * 不出去。真正有效的结账必须在两者之前, 由 manager 显式触发。幂等: opId
   * 不变, 服务端去重, 兜底那次重复发也只是同一答复。
   */
  settleAckReactions(): void;
  /**
   * task.cancel: 中断指定 requestId 的任务。排队中的直接摘除并回
   * turn.end(cancelled); 执行中的标记取消并 abort 对应 session, 收口时以
   * cancelled 回推; 未知 / 已收口的静默忽略(server 侧幂等消化竞态)。
   */
  cancel(connectionId: string, requestId: string): void;
  /**
   * session.archive: 归档 externalKey 绑定的会话并清绑定(Slack 私聊 /new
   * 换代触发)。幂等: 无绑定 / 会话已不存在时静默 no-op。与同 key 的 dispatch
   * 走同一条串行链, 不与在途的会话定位竞争。
   */
  handleSessionArchive(connectionId: string, externalKey: string): void;
  /** Create the next provider task immediately and return only after it exists. */
  createSession(
    connectionId: string,
    request: NonNullable<QueryRequestPayload['sessionNew']>,
  ): Promise<{ sessionId: string }>;
  /**
   * interaction.decision: 交互卡按钮回流。归属校验(requestId 必须是本连接
   * 正在执行的任务)后按 interactionId 配对 resolve; 未知 / 迟到的静默忽略。
   */
  handleInteractionDecision(connectionId: string, payload: InteractionDecisionPayload): void;
  /** X server 对普通 turn.end 的持久接管 / 渠道发布状态回执。 */
  handleTurnDelivery(connectionId: string, payload: TurnDeliveryPayload): void;
  handleXMediaResult(connectionId: string, payload: XMediaResultPayload): void;
  /** Re-open ingress after the next account DB is ready. */
  activateAccount(): void;
  /** Close ingress, abort old-account turns and await their final async boundary. */
  deactivateAccount(): Promise<void>;
  /**
   * 彻底弃用本 dispatcher(退订进程级信号源)。与 deactivateAccount 不同:
   * 后者是账号边界、之后还会 activate 回来, 本方法之后这个实例不再被使用。
   * 幂等。
   */
  dispose(): void;
}

/**
 * 新任务路由不可用(来源 / 模型 / 停用裁决)的错误前缀。这类错误文本只含供应商与
 * 模型 id, 可原样进主日志; 其余失败原因可能带路径或用户内容, 日志里只记类别。
 */
export const HOOK_ROUTE_UNAVAILABLE_PREFIX = 'hook session route unavailable:';

/**
 * 白名单化的结构化失败 reason，允许原样进主日志（不含用户内容、路径或上游原文）。
 * 少量别名在此归一，避免同一故障拆成多个日志标签。
 */
const HOOK_LOGGABLE_ERROR_REASONS: ReadonlyMap<string, string> = new Map([
  ['upstream-overload', 'upstream-overload'],
  ['UPSTREAM_OVERLOADED', 'upstream-overload'],
  ['codex_reconnect_stalled', 'codex_reconnect_stalled'],
  ['upstream_response_idle_timeout', 'upstream_response_idle_timeout'],
  ['bridge_upstream_response_idle_timeout', 'upstream_response_idle_timeout'],
  ['turn_no_event_timeout', 'turn_no_event_timeout'],
  ['bridge_turn_no_event_timeout', 'turn_no_event_timeout'],
  ['provider_quota_limit', 'provider-quota-exhausted'],
  ['output-limit', 'output-limit'],
  ['context-overflow', 'context-overflow'],
  ['codex_history_oversized', 'codex_history_oversized'],
  ['tool_use_loop_detected', 'tool_use_loop_detected'],
  ['empty-response', 'empty-response'],
  ['turn-failed', 'turn-failed'],
  ['silent-stop-exhausted', 'silent-stop-exhausted'],
  ['user_model_access_denied', 'user_model_access_denied'],
  ['provider_safety_refusal', 'provider_safety_refusal'],
  ['remote_agent_lost', 'remote_agent_lost'],
  ['remote_agent_closed', 'remote_agent_closed'],
  ['app-server-force-retired', 'app-server-force-retired'],
  ...Array.from(REMOTE_AGENT_LOGGABLE_ERROR_REASONS, (reason): [string, string] => [reason, reason]),
]);

const CODEX_RECONNECT_STALLED_MESSAGE_RE =
  /\bcodex_reconnect_stalled\b|model connection has been retrying for \d+s without making progress/i;
const UPSTREAM_IDLE_TIMEOUT_MESSAGE_RE =
  /upstream response has been silent for \d+s/i;

function hookFailureReasonForLog(
  errorMessage: string | null | undefined,
  errorReason?: string | null,
): string {
  const mappedReason = typeof errorReason === 'string'
    ? HOOK_LOGGABLE_ERROR_REASONS.get(errorReason)
    : undefined;
  if (mappedReason) return mappedReason;
  const message = errorMessage ?? '';
  // 额度说明里带供应商名与上游原文, 日志只记类别。
  if (message.startsWith(quotaFailureNoticePrefix())) return 'provider-quota-exhausted';
  if (message === imText('imBot.text.shared.retry.overloadFailed') || overloadFailureNotice(message) !== null) {
    return 'upstream-overload';
  }
  if (CODEX_RECONNECT_STALLED_MESSAGE_RE.test(message)) return 'codex_reconnect_stalled';
  if (UPSTREAM_IDLE_TIMEOUT_MESSAGE_RE.test(message)) return 'upstream_response_idle_timeout';
  if (message.startsWith(SESSION_CLOSED_MID_TURN_MESSAGE)) return 'session_closed_mid_turn';
  const remoteReason = remoteAgentFailureLogReason(message);
  if (remoteReason) return remoteReason;
  if (!message.startsWith(HOOK_ROUTE_UNAVAILABLE_PREFIX)) return 'unclassified';
  return message.replace(/\s+/g, ' ').slice(0, 300);
}

/** 单 session 排队上限 —— 超过按 rejected(invalid) 打回, 防失控上游刷爆。 */
const MAX_QUEUE_PER_SESSION = 20;
/** 单连接离线 turn.end 缓存上限(FIFO 丢最老)。 */
const MAX_PENDING_TURN_ENDS = 100;
/** ACK 能力启用后，普通 turn.end 在未获 server 接管确认前的首轮等待。 */
const TURN_DELIVERY_ACK_TIMEOUT_MS = 10_000;
/** 重发退避封顶；完整正文仍保留到 ACK、账号切换或容量淘汰。 */
const TURN_DELIVERY_ACK_MAX_DELAY_MS = 60_000;

/**
 * 失败任务的续跑记账保留时长。
 *
 * 用户看到渠道里那条失败消息、打开桌面端点「重试」, 中间可能隔很久(下班前失败,
 * 第二天早上才处理)。取 24h 让"当天内回来点重试"都能接回; 更久的意义不大, 而且
 * server 侧那条消息的位置映射也未必还在(它认不出 reopenOf 时会静默忽略, 所以两端
 * TTL 不必对齐, 最坏就是回到"消息停在失败上")。
 */
const REOPEN_TTL_MS = 24 * 60 * 60_000;
/** 续跑记账条数上限(FIFO 淘汰最老), 同 ackHistory 语义: 防长驻进程无界增长。 */
const MAX_PENDING_REOPENS = 200;
/** Server-controlled source metadata is persisted and rendered, so keep it bounded locally too. */
const SOURCE_USER_TEXT_MAX = 20_000;
const SOURCE_TRIGGER_MESSAGE_ID_MAX = 64;
const SOURCE_CHANNEL_NAME_MAX = 160;
const SOURCE_TEAM_ID_MAX = 128;
const SOURCE_TEAM_NAME_MAX = 160;
const SOURCE_THREAD_CONTEXT_MAX = CHANNEL_HISTORY_MAX_MESSAGES;
const SOURCE_THREAD_AUTHOR_MAX = 128;
// History body plus timestamp and bounded attachment status must remain visible.
const SOURCE_THREAD_TEXT_MAX = CHANNEL_HISTORY_ENTRY_MAX_CHARS + CHANNEL_HISTORY_ATTACHMENT_TEXT_MAX_CHARS + 256;

/**
 * Bound IM display metadata before it reaches session persistence. The wire
 * parser validates types, while this client boundary limits renderer work and
 * keeps desktop/mobile normalization consistent without changing the shared
 * protocol or silently truncating the prompt sent to the agent.
 */
export function normalizeTaskSource(source: TaskSource): TaskSource {
  const boundedNullable = (
    value: string | null | undefined,
    max: number,
  ): string | null | undefined => {
    if (value === null || value === undefined) return value;
    return value.slice(0, max);
  };
  const channelName = boundedNullable(source.channelName, SOURCE_CHANNEL_NAME_MAX);
  const teamId = boundedNullable(source.teamId, SOURCE_TEAM_ID_MAX);
  const teamName = boundedNullable(source.teamName, SOURCE_TEAM_NAME_MAX);
  // The X wire chain includes the trigger for prompt assembly. Display it only
  // as userText, not again among referenced messages. Match the original ID
  // before bounding the snapshot; legacy entries without IDs stay untouched.
  const displayContext = source.im === 'x' && source.triggerMessageId && source.userText?.trim()
    ? source.threadContext?.filter((entry) => entry.messageId !== source.triggerMessageId)
    : source.threadContext;
  const threadContext = displayContext?.slice(-SOURCE_THREAD_CONTEXT_MAX).map((entry) => ({
    ...(entry.messageId !== undefined ? { messageId: entry.messageId.slice(0, SOURCE_TRIGGER_MESSAGE_ID_MAX) } : {}),
    ...(entry.authorId !== undefined ? { authorId: entry.authorId.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
    ...(entry.replyToMessageId !== undefined ? { replyToMessageId: entry.replyToMessageId?.slice(0, SOURCE_TRIGGER_MESSAGE_ID_MAX) ?? null } : {}),
    author: entry.author.slice(0, SOURCE_THREAD_AUTHOR_MAX),
    text: entry.text.slice(0, SOURCE_THREAD_TEXT_MAX),
    ...(entry.isBot === true ? { isBot: true } : {}),
    ...(entry.ownerPrincipalId !== undefined ? { ownerPrincipalId: entry.ownerPrincipalId.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
    ...(entry.ownerName !== undefined ? { ownerName: entry.ownerName.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
  }));

  return {
    im: source.im,
    ...(source.xContext ? { xContext: {
      requesterId: source.xContext.requesterId.slice(0, SOURCE_THREAD_AUTHOR_MAX),
      ...(source.xContext.requesterName !== undefined ? { requesterName: source.xContext.requesterName.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
      truncated: source.xContext.truncated,
    } } : {}),
    ...(channelName !== undefined ? { channelName } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    ...(teamName !== undefined ? { teamName } : {}),
    ...(threadContext !== undefined ? { threadContext } : {}),
    ...(source.userText !== undefined
      ? { userText: source.userText.slice(0, SOURCE_USER_TEXT_MAX) }
      : {}),
    ...(source.triggerMessageId !== undefined
      ? {
          triggerMessageId:
            source.triggerMessageId === null
              ? null
              : source.triggerMessageId.slice(0, SOURCE_TRIGGER_MESSAGE_ID_MAX),
        }
      : {}),
  };
}

/** Assemble visible channel metadata locally, using the same character budget for the preview and the final title. */
export function buildHookSessionTitle(channel: string, subject: string, context?: string | null): string {
  return formatTaskTopicTitle(subject, channel, context ? { context } : undefined);
}

type ContextCursorReceipt = { rollback(): void | Promise<void> };
type ContextCursorCommit = (
  guard?: () => boolean | Promise<boolean>,
) => void | ContextCursorReceipt | Promise<void | ContextCursorReceipt>;

/** 待执行任务(定位已完成, 排队即执行参数就绪)。 */
interface PendingTask {
  connectionId: string;
  requestId: string;
  /** ACK sent when this task was accepted or queued; persisted at terminal state. */
  ack: TaskAckPayload;
  externalKey: string;
  run: HookRunRequest;
  accountGeneration: number;
  /** 群上下文游标提交回调；仅在 provider 实际受理后调用。 */
  commitContextCursor?: ContextCursorCommit;
  /**
   * 派活被接下那一刻, 这条连接宣告过 turn.reopen 吗。
   *
   * 必须在**接活时**取快照, 不能等失败收口时再查 serverFeatures: 连接可能在 turn 跑到
   * 一半时断掉, 而 onDisconnected 会清掉能力快照(滚动发布时重连可能落到不宣告
   * turn.reopen 的老实例上, 所以那个清理是对的)。此时失败的 turn.end 走 sendOrBuffer
   * 缓存、重连后补发, 渠道里确实会显示失败 —— 却因为查不到能力而没记待续跑, 用户点
   * 重试就接不回来(review: "Preserve reopen state for failures completed while
   * disconnected")。能力在重连后是否仍然成立, 由续跑发起时按当时的 serverFeatures 复核。
   */
  reopenCapable: boolean;
  /**
   * 本次定位为新会话预建的 worktree 的回收句柄。**只在这个任务最终没能进
   * runner 时调用** —— 正常执行时 worktree 归会话所有, 不能回收。少了它,
   * 执行前的映射收口一旦拦下任务, 刚建好的 worktree 目录与分支就成了没有会话
   * 认领的孤儿, 反复改映射会累积(PR #733 review 指出)。
   */
  cleanupWorktree?: () => Promise<void>;
}

interface PendingTurnEnd {
  message: HookTurnEndMessage;
  terminal: Omit<HookTerminalRecord, 'completedAt' | 'delivery'>;
  /**
   * 与账本行同一个时间戳 —— 这条缓冲项是「我方主动补发」的出箱项, 同样受投递
   * 时效约束(见 HOOK_TERMINAL_DELIVERY_TTL_MS 的不变量)。缺了它, 守卫就只对
   * 落盘那份生效, 行为取决于断线期间进程有没有重启过。
   */
  completedAt: number;
}

/** 一条等待续跑的失败任务(见 pendingReopens)。 */
/**
 * 渠道形态(dm / group)—— 只看 externalKey 的前缀形状, 不查任何状态。
 *
 * **唯一用途**: 官方 Telegram / 飞书群轮次在 send 时取 session turn lease, 把
 * 「前台 done → 后台任务续跑」这段空窗也算作本轮独占, 否则 Desktop 轮次会被
 * 放进来与它共享 session 事件流 / origin / 交互路由(codex review #1490)。
 * 与权限档**无关** —— 群轮次不再改用户配的权限模式(见 session-runner)。
 * execute() 与续跑观察共用同一判据, 分叉会让续跑轮丢掉这层独占。
 * 官方飞书 / Lark 的群消息一律在话题里回复(`feishu:topic:…`), 同样是多人可见的群轮次;
 * 官方 Discord 的服务器频道 / 子区(`discord:ch:…`)同理。
 */
function deriveLaneKind(externalKey: string): 'dm' | 'group' {
  return /^(?:(?:telegram|feishu):(?:group|topic)|discord:ch):/.test(externalKey) ? 'group' : 'dm';
}

interface PendingReopen {
  connectionId: string;
  /** 失败那一轮的 requestId —— server 用它定位渠道里那条消息(reopenOf)。 */
  requestId: string;
  externalKey: string;
  /** 那一轮真正跑的目录(执行前还要按当前映射复核一次)。 */
  workingDir: string;
  source?: TaskSource;
  /** 失败任务本身若是 replacement，下一次 replacement 继续从最初来源任务交接。 */
  replacementOfSessionId?: string;
  replacementPrompt?: string;
  accountGeneration: number;
  expiresAt: number;
}

/**
 * 官方 legacy adapter 的消息生命周期。
 *
 * Slack / X 继续沿用原路径；只有 Telegram 任务接入共享内核。当前服务端仍由
 * `turn.progress` / `turn.end` 实际发布，所以这里的 sent 表示终态已进入客户端
 * 可靠发布边界，不冒充 Telegram Bot API 的最终回执。
 */
function telegramLegacyLifecycle(
  connectionId: string,
  requestId: string,
  source: TaskSource | undefined,
): TelegramMessageLifecycle | null {
  if (source?.im !== 'telegram') return null;
  return createTelegramMessageLifecycle(`telegram-official:${connectionId}:${requestId}`);
}

export function createHookDispatcher(deps: HookDispatcherDeps): HookDispatcher {
  // Only lanes resolved by the host receive companion workspace access. A shared Home
  // path is not permission to take over the companion's private canonical task.
  const companionTargets = new Map<string, { connectionId: string; botId: string; workingDir: string }>();

  const {
    getConnection,
    bindings,
    terminalLedger,
    mediaStore,
    runner,
    prepareWorktree,
    buildContextPrefix,
    collectGroupHistoryImages,
    dialogue,
    abortSession,
    stopSessionExplicitly,
    archiveSessionRow,
    resolveInteraction,
    subscribeUiContinuation,
    subscribeUiSessionIntervention,
    subscribeUiTurnDispatching,
    subscribeUiTurnUndispatched,
    accountInitiallyActive,
    telegramCommandMenus,
    resolveOwnerDisplayName,
    getLocale,
    log,
  } = deps;

  /**
   * worktree 预建全局串行链: 不同 externalKey 的新建会并发到达(keyChains 只按
   * key 串行), 同时建两个 worktree 会在 suggestName 上撞名(竞态取同一个名字,
   * 后者建分支失败)。预建本身是秒级操作, 全局串行的吞吐代价可忽略。
   * 支持调用方 AbortSignal（`task.cancel` / 切账号 / 销毁）与硬超时兜底，
   * 避免单个挂死的 git/multibox 子进程永久堵死所有官方 IM 渠道的新任务。
   */
  const DEFAULT_PREPARE_WORKTREE_TIMEOUT_MS = 120_000;
  let worktreeChain: Promise<void> = Promise.resolve();
  function prepareWorktreeSerial(
    workingDir: string,
    signal?: AbortSignal,
  ): Promise<PrepareWorktreeResult> {
    const fn = prepareWorktree;
    if (!fn) return Promise.resolve({ ok: false, message: 'prepareWorktree not configured' });
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, message: 'Worktree creation aborted' });
    }
    const timeoutMs = deps.prepareWorktreeTimeoutMs ?? DEFAULT_PREPARE_WORKTREE_TIMEOUT_MS;
    const prev = worktreeChain;
    let release!: () => void;
    worktreeChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    return new Promise<PrepareWorktreeResult>((resolveOuter) => {
      let outerSettled = false;
      let started = false;
      const resolveOnce = (result: PrepareWorktreeResult) => {
        if (outerSettled) {
          if (result.ok) void result.cleanup().catch(() => undefined);
          return;
        }
        outerSettled = true;
        resolveOuter(result);
      };

      const onQueuedAbort = () => {
        if (started) return;
        resolveOnce({ ok: false, message: 'Worktree creation aborted' });
      };
      signal?.addEventListener('abort', onQueuedAbort, { once: true });

      const runSlot = () => {
        signal?.removeEventListener('abort', onQueuedAbort);
        if (signal?.aborted) {
          release();
          resolveOnce({ ok: false, message: 'Worktree creation aborted' });
          return;
        }
        started = true;
        const attemptController = new AbortController();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let detachTimer: ReturnType<typeof setTimeout> | undefined;
        let slotSettled = false;

        const finishSlot = (result: PrepareWorktreeResult) => {
          if (slotSettled) {
            // 脱离后晚到成功：立即回收，避免孤儿 worktree 泄漏。
            if (result.ok) void result.cleanup().catch(() => undefined);
            return;
          }
          slotSettled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (detachTimer !== undefined) clearTimeout(detachTimer);
          signal?.removeEventListener('abort', onActiveAbort);
          release();
          resolveOnce(result);
        };

        // gitExec 收到 abort 后在 KILL_CLEANUP_BUDGET_MS(3s) 内收口并清干净进程组；
        // 宽限 5s（或短超时测试里的较小值）兜底不尊重 signal 的违约实现，防止链永久卡死。
        const armDetachGrace = (message: string) => {
          if (detachTimer !== undefined || slotSettled) return;
          const graceMs = timeoutMs > 0 && Number.isFinite(timeoutMs)
            ? Math.min(5_000, Math.max(50, timeoutMs))
            : 5_000;
          detachTimer = setTimeout(() => {
            finishSlot({ ok: false, message });
          }, graceMs);
          detachTimer.unref?.();
        };

        const onActiveAbort = () => {
          attemptController.abort(signal?.reason ?? new Error('Worktree creation aborted'));
          armDetachGrace('Worktree creation aborted');
        };
        signal?.addEventListener('abort', onActiveAbort, { once: true });

        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
          timer = setTimeout(() => {
            timedOut = true;
            const msg = `Worktree creation timed out after ${timeoutMs}ms`;
            attemptController.abort(new Error(msg));
            armDetachGrace(msg);
          }, timeoutMs);
          timer.unref?.();
        }

        let callPromise: Promise<PrepareWorktreeResult>;
        try {
          callPromise = fn(workingDir, { signal: attemptController.signal });
        } catch (err) {
          finishSlot({ ok: false, message: err instanceof Error ? err.message : String(err) });
          return;
        }
        callPromise.then(
          (res) => {
            if (timedOut && !res.ok) {
              finishSlot({ ok: false, message: `Worktree creation timed out after ${timeoutMs}ms` });
              return;
            }
            finishSlot(res);
          },
          (err) => {
            if (timedOut) {
              finishSlot({ ok: false, message: `Worktree creation timed out after ${timeoutMs}ms` });
              return;
            }
            finishSlot({ ok: false, message: err instanceof Error ? err.message : String(err) });
          },
        );
      };

      prev.then(runSlot, runSlot);
    });
  }

  /** (connectionId, requestId) -> 可回放的 ack；null 表示在回 ack 前已取消，重投静默忽略。 */
  const ackHistory = new Map<string, TaskAckPayload | null>();
  /** 幂等表容量上限: 超出淘汰最老条目(Map 迭代序即插入序), 防长驻进程无界增长。 */
  const MAX_ACK_HISTORY = 2000;
  /** 正在处理(尚未回 ack)的请求 —— 同 requestId 在此窗口内重投直接忽略,
   *  首条处理完的 ack 就是应答(封掉 in-flight 幂等窗口)。 */
  const inflightRequests = new Set<string>();
  /**
   * 正在预备阶段（拉群上下文 / resolveTarget / 预建 worktree / 等会话受理）的请求，
   * 尚未移交到 `queues` 或 `runningByRequest`。收到 `task.cancel`、切账号或关闭时
   * 立即 abort 并标记取消，既中止卡住的 worktree 预建、释放 `worktreeChain`，也防止
   * 已取消请求在慢操作结束后原地复活启动会话。
   */
  interface InflightAdmission {
    connectionId: string;
    controller: AbortController;
    cancelled: boolean;
  }
  const inflightAdmissions = new Map<string, InflightAdmission>();
  /**
   * 按 (connectionId, externalKey) 串行化会话定位与入队:
   * resolveTarget 内有 await(inspect), 同 key 两条 dispatch 并发穿插会双双
   * 走到"新建"分支, 破坏「同 key 同 session」铁律(ws 同步 emit 下同一 TCP
   * 段的两帧在同一 tick 送达, 生产可达)。链式 promise 保证同 key 严格按序。
   */
  const keyChains = new Map<string, Promise<void>>();
  function serializeByKey(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = keyChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const stored = next.catch(() => undefined);
    keyChains.set(key, stored);
    void stored.finally(() => {
      if (keyChains.get(key) === stored) keyChains.delete(key);
    });
    return next;
  }
  /** 同一 session 的受理段串行化，避免不同 externalKey 并发判断空闲并同时占槽。 */
  const sessionAdmissionChains = new Map<string, Promise<void>>();
  async function serializeSessionAdmission(
    sessionId: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const previous = sessionAdmissionChains.get(sessionId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stored = previous
      ? previous.then(
          () => current,
          () => current,
        )
      : current;
    sessionAdmissionChains.set(sessionId, stored);
    try {
      if (previous !== undefined) await previous;
      await fn();
    } finally {
      release();
      if (sessionAdmissionChains.get(sessionId) === stored) {
        sessionAdmissionChains.delete(sessionId);
      }
    }
  }
  /** 每连接当前发送函数(transport 重建后由 onConnected / handleDispatch 刷新)。 */
  const sendFns = new Map<string, (m: HookMessage) => boolean>();
  const xMediaRelay = createXMediaRelay();
  const recoveryDeliveries = new Map<string, (delivered: boolean) => void>();
  const clearRecoveryDeliveries = (): void => {
    for (const settle of recoveryDeliveries.values()) settle(false);
  };
  /** 离线积压的 turn.end, 按连接缓存; durable terminal 先记 pending, 发送成功后标 sent。 */
  const pendingTurnEnds = new Map<string, PendingTurnEnd[]>();
  /** 双向 ACK 已协商时，等待 server durable accepted 的完整 turn.end 副本。 */
  const pendingDeliveryTurnEnds = new Map<
    string,
    {
      connectionId: string;
      message: HookTurnEndMessage;
      attempts: number;
      timer: ReturnType<typeof setTimeout> | null;
      /**
       * 这份结果算完的时刻(与账本行同一个数)。退避重发没有次数上限(只有延迟
       * 上限), 所以投递时效是它唯一的收口条件。
       */
      completedAt: number;
    }
  >();
  /** 正在执行 turn 的 session(本模块发起的)。 */
  const running = new Set<string>();
  /**
   * 本 dispatcher 刚新建、但**还没被确认落库**的 session -> 建它时用的目录。
   * 免检快路径只认这张表(见 resolveTarget)—— `inspect()` 返回 null 是多义的:
   * session 不存在是 null, meta / DB 读取瞬时失败也被吞成 null(session-runner
   * 两路都 catch)。只凭 null 放行, 一次读库抖动就能让已落库、已被移出映射的
   * session 继续收消息, 绕过映射边界(PR #733 review 指出)。
   *
   * 存目录而不只是 id: 会话还没落库的这段时间里别名映射可能已被改指, 免检时
   * 要拿它跟当前映射重新比一次 —— 否则那条消息会排进一个建在已撤权目录里的
   * 会话(同一轮 review 指出)。它不是"授权凭据", 只是 dispatcher 自己刚用过的
   * 目录的进程内记账, 每次都要重新过映射校验才算数。
   *
   * 出表的两个口子: 任何一次 inspect 成功查到它(说明已落库), 或它的 turn
   * 收口(run 返回时 session 必已建好)。因此表的规模 ≤ 并发新建数, 不会泄漏。
   */
  const awaitingPersist = new Map<string, string>();
  /**
   * 当前 externalKey 最近一次失效显式接管的目标与 replacement。显式 stale 请求
   * 必须跳过进场时的无关旧 binding, 但同一消息线随后再次携带同一个 stale id
   * 时要认出刚创建的 replacement；换了 stale id 则必须重新创建任务。
   * 关联随 binding 被替换或归档而删除，生命周期不超过当前 binding。
   */
  const staleTakeoverReplacements = new Map<
    string,
    { staleSessionId: string; replacementSessionId: string }
  >();
  /** 最近一次已受理派发的原始需求；原任务未落库时供 replacement 恢复。 */
  const latestPromptBySession = new Map<string, string>();
  const MAX_REMEMBERED_SESSION_PROMPTS = 2_000;
  const MAX_REMEMBERED_PROMPT_CHARS = 20_000;
  function rememberSessionPrompt(sessionId: string, prompt: string): void {
    // 第一条才是 thread 的原始需求。后续“再试试”等短追问不得覆盖它。
    if (latestPromptBySession.has(sessionId)) return;
    latestPromptBySession.set(sessionId, prompt.slice(0, MAX_REMEMBERED_PROMPT_CHARS));
    if (latestPromptBySession.size > MAX_REMEMBERED_SESSION_PROMPTS) {
      const oldest = latestPromptBySession.keys().next().value;
      if (oldest !== undefined) latestPromptBySession.delete(oldest);
    }
  }
  /** 每 session 的 FIFO 等待队列。 */
  const queues = new Map<string, PendingTask[]>();
  /** connectionId + requestId -> 正在执行它的 session(cancel 定位与归属校验用, 收口即清)。 */
  const runningByRequest = new Map<string, {
    sessionId: string; connectionId: string; observing?: boolean; relayAbort?: AbortController; cancelAbort?: AbortController; relayInFlight?: boolean;
  }>();
  /**
   * 已开始执行但 provider 尚未受理的 Telegram 群任务。账号边界必须把其
   * accepted / queued ACK 收成 cancelled；accepted=true 后消息已交给 agent，
   * 不再按未受理任务处理。
   */
  const pendingGroupAdmissions = new Map<
    string,
    { task: PendingTask; accepted: boolean; cancelled: boolean }
  >();
  /** 已请求取消的 connectionId + requestId(execute 收口时据此把结果改写为 cancelled)。 */
  const cancelRequested = new Set<string>();
  /**
   * 正在由本端发布客户端终稿的 connectionId + requestId。发布前写下的出箱兜底帧
   * (不带 clientFinal)只为崩溃重启准备: 本进程还在发布时重连, 不能拿它抢先重放,
   * 否则服务端提前接管、删掉刚落地的终稿段再自己发一遍。屏障一直保持到正式 turn.end
   * 进入发送 / 缓冲路径(终稿之后还要等卡片 drain)。
   */
  const publishingClientFinals = new Set<string>();
  /** 出箱里这条兜底帧此刻是否不能重放(本进程仍在发布它对应的客户端终稿)。重连扫描与 task.dispatch 重投共用。 */
  const isPublishingClientFinal = (connectionId: string, requestId: string): boolean =>
    publishingClientFinals.has(ackKey(connectionId, requestId));
  /** 每连接最近一次 welcome 宣告的能力集(turn.reopen 的 feature gate)。 */
  const serverFeatures = new Map<string, readonly string[]>();
  // 官方 bot 的 ack 表情(👀 → 👍/👎) —— 个人 bot 早有, 官方侧靠 msg.op 补上。
  // null = 档位未就绪(见 setEmojiReactionsMode), 就绪前一帧不发。
  let emojiReactionsMode: TelegramEmojiReactions | null = null;
  /** 连接不在时的发送器: 恒失败, 于是终态表情落进待补发队列。 */
  const OFFLINE_SEND = (): boolean => false;
  const ackReactions = createAckReactions({
    serverFeatures,
    emojiReactions: () => emojiReactionsMode,
    log,
  });
  /** 本端驱动的 Telegram msg.op(进度 / 终稿 / 卡片)的请求/回执配对(所有轮次共用)。 */
  const telegramOpRouter = createMsgOpResultRouter();
  /** 仍在驱动消息的轮次载体与卡片发布器(账号切换 / dispose 时统一停下)。 */
  const activeTurnCarriers = new Set<OfficialTelegramTurnCarrier>();
  const activeCardPublishers = new Set<OfficialTelegramCardPublisher>();
  const questionActions = new Map<string, {
    connectionId: string; requestId: string; generation: number;
    click(button: string, text?: string): Promise<boolean>;
  }>();
  const closeTelegramTurnOps = (): void => {
    for (const carrier of [...activeTurnCarriers]) carrier.close();
    activeTurnCarriers.clear();
    for (const publisher of [...activeCardPublishers]) publisher.dispose();
    activeCardPublishers.clear();
    questionActions.clear();
    telegramOpRouter.failAll();
  };
  /** 只有声明分块转传的 X server 才走这条路; 否则继续内联 10 MiB 以内的视频。 */
  const xVideoRelayOption = (
    task: { connectionId: string; requestId: string; run: { source?: TaskSource } },
    relayState: { relayAbort: AbortController; relayInFlight: boolean },
  ) =>
    task.run.source?.im === 'x' && serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_X_MEDIA_RELAY)
      ? {
          relayXVideo: async (absPath: string, mimeType: string) => {
            relayState.relayInFlight = true;
            try {
              return await xMediaRelay.upload({
                connectionId: task.connectionId, requestId: task.requestId, absPath, mimeType,
                signal: relayState.relayAbort.signal,
                send: (message) => serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_X_MEDIA_RELAY) === true
                  ? sendFns.get(task.connectionId)?.(message) ?? false : false,
              });
            } finally {
              relayState.relayInFlight = false;
            }
          },
        }
      : {};

  /** 该连接最近一次 welcome 是否同时宣告了 msg-op-v1 与 feature; 能力快照缺席(离线)= undefined。 */
  const telegramOpsNegotiated = (connectionId: string, feature: string): boolean | undefined => {
    const features = serverFeatures.get(connectionId);
    if (features === undefined) return undefined;
    return features.includes(HOOK_FEATURE_MESSAGE_OPS) && features.includes(feature);
  };

  /**
   * 一轮官方 Telegram 的消息载体(只在 telegram 任务上建): 进度消息与成功终稿。
   *
   * 进度: 双方都宣告 telegram-progress-ops-v1 时, 首帧起由本端渲染并经 msg.op 驱动
   * (个人 bot 同一个 handle, 见 telegramTurnCarrier.ts); 否则什么都不做, 服务端照旧
   * 渲染 turn.progress。turn.progress 由调用方**照发**(lease)。协商按帧现查: 断线期间
   * 能力快照缺席只跳过这一帧; 新 welcome 明确不再宣告(滚动发布落到旧节点)时本轮停止 ——
   * 旧节点会自己渲染 turn.progress。
   *
   * 终稿: 宣告 telegram-final-ops-v1 且这一轮可由本端发布(isClientFinalEligible)时,
   * 用同一个 handle 的 finalize 发布, 返回 turn.end 要带的 clientFinal; 否则冲刷最后
   * 一帧进度后停下, 返回 null(服务端照旧发布)。
   */
  function telegramTurnCarrier(
    connectionId: string,
    requestId: string,
    externalKey: string,
    accountGeneration: number,
    channel: 'telegram' | 'feishu' = 'telegram',
  ): {
    update(markdown: string): void;
    /** 不由本端发布终稿时的收口: 冲刷最后一帧进度后停下(wire 上先于 turn.end)。 */
    finish(): void;
    /**
     * 由本端发布成功终稿; 不发布(未协商 / 不适用)时等同 finish() 并返回 null。
     * `beforePublish` 在真正发出第一条终稿 op 之前同步调用(调用方在此把 turn.end
     * 写进持久出箱, 保证发布中途崩溃时服务端仍能按出箱重放兜底); 它返回 false(兜底
     * 没写进去)时同样不发布, 交回服务端。
     */
    publishFinal(
      input: ClientFinalInput,
      beforePublish?: () => boolean,
    ): Promise<TurnEndClientFinal | null>;
    close(): void;
  } {
    let carrier: OfficialTelegramTurnCarrier | null = null;
    let progressLost = false;
    let stopped = false;
    // 官方飞书 / Lark 走同一套协商与收口, 只是能力名和排版实现不同(个人飞书 bot 的
    // 卡片排版, 见 feishuTurnCarrier.ts)。
    const progressFeature =
      channel === 'feishu' ? HOOK_FEATURE_FEISHU_PROGRESS_OPS : HOOK_FEATURE_TELEGRAM_PROGRESS_OPS;
    const finalFeature =
      channel === 'feishu' ? HOOK_FEATURE_FEISHU_FINAL_OPS : HOOK_FEATURE_TELEGRAM_FINAL_OPS;
    const ensureCarrier = (): OfficialTelegramTurnCarrier => {
      if (!carrier) {
        const directMessage = deriveLaneKind(externalKey) === 'dm';
        const ownerName = directMessage ? null : (resolveOwnerDisplayName?.(connectionId, externalKey) ?? null);
        const locale = getLocale?.();
        const common = {
          connectionId,
          requestId,
          externalKey,
          directMessage,
          ownerName,
          ...(locale !== undefined ? { locale } : {}),
          getSend: () => sendForGeneration(connectionId, accountGeneration),
          router: telegramOpRouter,
          log,
        };
        carrier =
          channel === 'feishu'
            ? createOfficialFeishuTurnCarrier(common)
            : createOfficialTelegramTurnCarrier(common);
        activeTurnCarriers.add(carrier);
      }
      return carrier;
    };
    const stop = (): void => {
      stopped = true;
      if (carrier) activeTurnCarriers.delete(carrier);
    };
    return {
      update(markdown) {
        if (stopped || progressLost) return;
        const negotiated = telegramOpsNegotiated(connectionId, progressFeature);
        if (negotiated === undefined) return;
        if (!negotiated) {
          // 已经由本端建过进度消息: 新节点不认这份能力, 本轮进度到此为止(旧节点自己渲染)。
          if (carrier) progressLost = true;
          return;
        }
        ensureCarrier().update(markdown);
      },
      finish() {
        carrier?.finish();
        stop();
      },
      async publishFinal(input, beforePublish) {
        if (stopped) return null;
        const negotiated =
          telegramOpsNegotiated(connectionId, finalFeature) === true;
        if (!negotiated || !isClientFinalEligible(input)) {
          carrier?.finish();
          stop();
          return null;
        }
        const target = ensureCarrier();
        if (beforePublish && !beforePublish()) {
          target.finish();
          stop();
          return null;
        }
        try {
          return { complete: await target.publishFinal(input) };
        } finally {
          stop();
        }
      },
      close() {
        carrier?.close();
        stop();
      },
    };
  }

  /**
   * 一轮官方 Telegram 的交互卡出口: 双方宣告 telegram-card-ops-v1 时由本端渲染并经
   * msg.op 发布(见 telegramCardOps.ts), 否则走 interaction.request / cancel 旧路径。
   * 每张卡在打开那一刻定路径, 收口跟着它走, 两条路径不混用。
   */
  function telegramCardPublisher(
    connectionId: string,
    requestId: string,
    externalKey: string,
    accountGeneration: number,
    legacy: OfficialTelegramCardPublisherDeps['legacy'],
  ): OfficialTelegramCardPublisherDeps['legacy'] & {
    /** 等在途的发卡 / 收口编辑结束(有界), 然后不再纳入账号切换的统一停止 —— 这一轮已收口。 */
    drain(): Promise<void>;
  } {
    let publisher: OfficialTelegramCardPublisher | null = null;
    const clientCards = new Set<string>();
    return {
      open(card) {
        if (telegramOpsNegotiated(connectionId, HOOK_FEATURE_TELEGRAM_CARD_OPS) !== true) {
          legacy.open(card);
          return;
        }
        if (!publisher) {
          publisher = createOfficialTelegramCardPublisher({
            connectionId,
            requestId,
            externalKey,
            getSend: () => sendForGeneration(connectionId, accountGeneration),
            router: telegramOpRouter,
            legacy,
            log,
          });
          activeCardPublishers.add(publisher);
        }
        clientCards.add(card.interactionId);
        publisher.open(card);
      },
      close(interactionId, reason) {
        if (publisher && clientCards.delete(interactionId)) {
          publisher.close(interactionId, reason);
          return;
        }
        legacy.close(interactionId, reason);
      },
      async drain() {
        if (!publisher) return;
        await publisher.drain();
        // 这一轮已收口: 从账号切换的统一停止集合里摘掉, 免得每轮一个、只增不减。
        // 迟到的收口编辑(如共享权限在桌面端被决定)与 drain 超时后仍在途的操作仍可经
        // 闭包里的 publisher 发出, 但发送器绑定本轮账号代次: 换账号后视同离线。
        activeCardPublishers.delete(publisher);
      },
    };
  }
  /**
   * 以失败收口、**还等着被续跑**的任务, 按 sessionId 记账(见协议阶段 18)。
   *
   * 只存进程内: app 重启后原 requestId 已随进程消失, server 侧也早已把那一轮当
   * 结束处理, 没有可续的东西。
   *
   * ## 作废时刻(唯一一处"被消费")
   *
   * 记账代表的是"渠道里那条消息此刻仍停在失败态, 还能被接回来"。所以它只在**渠道消息
   * 真的被改写**时删 —— 也就是 claim 帧成功发出的那一刻(见 beginContinuation)。在那之前
   * 无论意图记了多久、中途死了多少次(被意识钩挡掉 / 落库失败 / 排队被丢), 记账都保持
   * 有效, 用户再点一次还能接上; 早先"记意图时就转移走"会让这些静默失败把记账吃掉,
   * 之后谁也接不回来(review: "Restore claims when retries die before persistence")。
   *
   * 另有几处是**明确失效**而非被消费, 各自就地删: 新 hook turn 接管这条消息线、无关桌面
   * turn 推进了会话(enqueue 或 dispatch 任一处观测到)、连接断开 / 换账号 / dispose。
   */
  const pendingReopens = new Map<string, PendingReopen>();
  /**
   * 正在观察的续跑轮, 按 sessionId(同一会话同时只可能有一轮)。
   * 记归属连接是为了在该连接断开时精确撤掉它们 —— 断连是续跑回流的终局
   * (见 onDisconnected), 不能让观察器活到重连后继续用已被 server 解绑的 id 发帧。
   */
  const activeContinuations = new Map<
    string,
    {
      connectionId: string;
      clientId: string;
      isClaimed: () => boolean;
      /** silent=true 时连收口帧都不发(仅连接已断时用, 见 dropContinuation)。 */
      cancel: (silent: boolean, noRemember: boolean) => void;
    }
  >();
  /** 正在因"新任务接管"而撤销的 session —— 它的收口不得再记待续跑(见 dropContinuation)。 */
  let suppressReopenFor: string | null = null;
  // 退订句柄由 dispose() 消费。刻意**不**在 deactivateAccount 里退订: 换账号后
  // 同一个 dispatcher 还要继续服务新账号, 订阅必须跨账号存活(账号边界由记账里的
  // accountGeneration 与 isCurrentGeneration 把关, 不靠摘监听)。
  const unsubscribeUiContinuation =
    subscribeUiContinuation?.((sessionId, clientId) => {
      onUiContinuation(sessionId, clientId);
    }) ?? null;
  /**
   * 已认下"等哪条消息 dispatch"的续跑意图, 按 sessionId。
   *
   * 用户点重试 -> 记这里(带 clientId); 等到那条消息真的要 dispatch 时才挂观察器并
   * 认领渠道消息。中间这段时间任意长(远端会话冷启动、SSH 重连、凭证切换都在
   * dispatch 之前), 所以不需要任何固定窗口去猜。
   *
   * 与 pendingReopens 是**并存**关系, 不是转移: 意图只是"在等哪条消息", 记账要等渠道
   * 消息真被改写(claim 帧发出去)才作废 —— 见 pendingReopens 的作废时刻说明。所以这里
   * 的条目失效时不需要"还回去", 也不怕自己变成孤儿(下一次重试直接覆盖它)。
   */
  const pendingClaims = new Map<string, { clientId: string; entry: PendingReopen }>();

  // 无关介入只作废**记账**与在等的意图, 不碰已认领的那一轮: 它有自己的生命周期
  // (事件流就是渠道消息的当前内容), 由收口 / 撤销 / 超时管。
  const unsubscribeUiIntervention =
    subscribeUiSessionIntervention?.((sessionId) => {
      // 在等 dispatch 的意图直接作废(**不**还记账): 会话已被无关内容推进, 把结果接回
      // 渠道那条旧消息只会显示无关输出。
      if (pendingClaims.delete(sessionId)) {
        log.info(`hook pending claim dropped: an unrelated desktop turn intervened (${sessionId})`);
      }
      if (pendingReopens.delete(sessionId)) {
        log.info(
          `hook pending reopen dropped: an unrelated desktop turn intervened (${sessionId})`,
        );
      }
    }) ?? null;
  // 权威归属: 只有 clientId 对得上的那次 dispatch 才是目标续跑轮。
  const unsubscribeUiTurnDispatching =
    subscribeUiTurnDispatching?.((sessionId, clientId) => {
      const claim = pendingClaims.get(sessionId);
      if (claim && claim.clientId === clientId) {
        pendingClaims.delete(sessionId);
        beginContinuation(sessionId, clientId, claim.entry);
        return;
      }
      // clientId 对不上 = 这个会话正被一条**无关**的桌面消息推进。
      //
      // 这一道不能只靠 enqueue 侧的介入信号: 消息在 hook turn(或在观察的续跑轮)还没
      // 收口时就进了队, 那时记账压根还不存在, 介入信号删了个空; 等那一轮失败再登记
      // 记账时, 队列里那条无关消息已经不会再发第二次介入信号了。它最终 dispatch 时
      // 会到这里 —— 于是"会话被推进"这件事在 enqueue 与 dispatch 两处都能观测到, 不管
      // 记账是在哪一侧先出现的(review: "Preserve interventions that occur before
      // failure registration")。
      //
      // hook turn 自己不经 coordinator(session-runner 直接 session.send), 所以不会误伤:
      // 到这里的 dispatch 一定是桌面端发起的用户轮。
      if (activeContinuations.has(sessionId)) {
        // 已认领的那一轮**被顶掉了**, 而且不会再有终态事件 —— 就地收口。
        //
        // 判据是 coordinator 的派发边界: activeTurn 非空或 isTurnRunning 为真时它不放行
        // 任何 dispatch(插话走 steer, 不发本信号)。所以"另一条用户轮居然 dispatch 了"
        // 等价于"我们这一轮已经不是活跃轮了"。正常收口的话观察器早已在终态事件上 settle
        // 并把自己从表里删掉, 所以还在表里 = 它是被 Stop 之类抢在 vendor dispatch 与
        // sendToAgent 收口检查之间顶掉的 —— coordinator 那条路径直接 return, 不发
        // undispatched(它不能发: 那会顺带 abort 新 turn 的 git 快照)。
        // 不收口就会让渠道消息停在"进行中"直到 1 小时硬超时(review: "Stop 后续跑仍被认领")。
        //
        // 语义与"新 hook 任务接管"完全一致: 发收口帧把那条消息定稿, 但不再记待续跑
        // —— 这条消息线已经交给别人了。
        log.info(`hook continuation superseded by another desktop turn (${sessionId})`);
        dropContinuation(sessionId, { silent: false, remember: false });
        return;
      }
      if (pendingClaims.delete(sessionId)) {
        log.info(`hook pending claim dropped: an unrelated desktop turn dispatched (${sessionId})`);
      }
      if (pendingReopens.delete(sessionId)) {
        log.info(
          `hook pending reopen dropped: an unrelated desktop turn dispatched (${sessionId})`,
        );
      }
    }) ?? null;
  const unsubscribeUiTurnUndispatched =
    subscribeUiTurnUndispatched?.((sessionId, clientId) => {
      const claim = pendingClaims.get(sessionId);
      if (claim && claim.clientId === clientId) {
        // 记账没被动过(它只在 claim 帧发出时才删), 所以这里只丢意图 —— 渠道那条消息
        // 仍是原来的失败态, 用户再点一次重试还能接上。
        log.info(`hook pending claim released: the target turn never dispatched (${sessionId})`);
        pendingClaims.delete(sessionId);
        return;
      }
      // 已经认领了才收到 undispatched: dispatching 信号发在 vendor dispatch **之前**,
      // 而它之后仍有会失败的环节(Stop 抢在持久化之后、gitSnapshotCoordinator.onTurnStart
      // 之类的 pre-vendor hook 抛错)。那一轮压根没跑起来, 但渠道消息已经被改成
      // "进行中" —— 必须撤掉观察让它按失败收口, 否则要挂到 1 小时硬超时。
      const watching = activeContinuations.get(sessionId);
      if (!watching || watching.clientId !== clientId) return;
      log.info(`hook continuation revoked: the claimed turn never dispatched (${sessionId})`);
      // 连接还在 -> 必须发收口帧(否则渠道消息停在假的"进行中"); 且这一轮压根没跑起来,
      // coordinator 那边还留着 active-turn recovery, 用户马上会再点一次重试 —— 记一笔。
      dropContinuation(sessionId, { silent: false, remember: true });
    }) ?? null;
  let accountActive = accountInitiallyActive ?? true;
  let accountGeneration = 0;
  const executing = new Set<Promise<void>>();
  let accountDeactivation: Promise<void> | null = null;

  function isCurrentGeneration(generation: number): boolean {
    return accountActive && generation === accountGeneration;
  }

  /**
   * 一轮的出站发送器: 只在这一轮所属的账号代次仍是当前代次时给出连接, 否则视同离线。
   * 换账号后同名 connectionId 可能已是新账号的连接 —— 迟到的卡片收口、drain 超时后仍在
   * 途的操作、429 退避后的重试都不能借它发出旧账号的内容。
   */
  function sendForGeneration(
    connectionId: string,
    generation: number,
  ): ((m: HookMessage) => boolean) | undefined {
    return isCurrentGeneration(generation) ? sendFns.get(connectionId) : undefined;
  }

  function ackKey(connectionId: string, requestId: string): string {
    return `${connectionId} ${requestId}`;
  }

  function bindingKey(connectionId: string, externalKey: string): string {
    return `${connectionId}\u0000${externalKey}`;
  }

  function persistTerminalRecord(record: HookTerminalRecord): boolean {
    if (!terminalLedger) return false;
    try {
      if (!terminalLedger.set(record)) {
        log.warn('hook terminal request was not persisted; using in-memory dedupe only');
        return false;
      }
      return true;
    } catch {
      // Storage is a reliability layer, not part of the task result. A disk
      // failure must not hide an answer that is otherwise ready to send.
      log.warn('hook terminal request persistence threw; using in-memory dedupe only');
      return false;
    }
  }

  function persistTerminal(
    record: Omit<HookTerminalRecord, 'completedAt'>,
    completedAt: number = Date.now(),
  ): boolean {
    return persistTerminalRecord({ ...record, completedAt });
  }

  function markTerminalSent(connectionId: string, requestId: string): boolean {
    if (!terminalLedger) return false;
    try {
      if (!terminalLedger.markSent(connectionId, requestId)) {
        log.warn('hook terminal request stayed pending after a transport send');
        return false;
      }
      return true;
    } catch {
      log.warn('hook terminal request delivery update threw; it will be retried after reconnect');
      return false;
    }
  }

  let mediaDisposed = false;
  const mediaCleanupTimer = mediaStore ? setInterval(() => {
    if (!accountActive) return;
    terminalLedger?.prune?.();
    void mediaStore.prune().catch(() => log.warn('hook media expiry cleanup deferred'));
  }, 60_000) : undefined;
  mediaCleanupTimer?.unref?.();

  function durableTurnEnd(turnEnd: TurnEndPayload, provider?: string): TurnEndPayload {
    // An X payload must either be staged into managed references below, or fail
    // persistence and retain the full in-memory fallback. Other channels remain text-only.
    if (provider === 'x') return turnEnd;
    const { attachments: _attachments, ...withoutAttachments } = turnEnd;
    return withoutAttachments;
  }

  function replayManagedTerminal(
    record: HookTerminalRecord,
    send: (message: HookMessage) => boolean,
    publish: (turn: TurnEndPayload) => void,
  ): void {
    if (!record.turnEnd || record.mediaReleased) return;
    if (!record.media?.length) { publish(record.turnEnd); return; }
    if (!mediaStore) return;
    const generation = accountGeneration;
    void mediaStore.restore(record.turnEnd, record.media).then((turn) => {
      if (!isCurrentGeneration(generation) || sendFns.get(record.connectionId) !== send
        || terminalDeliveryExpired(record.completedAt, Date.now())) return;
      if (record.delivery === 'pending'
        && terminalLedger?.get(record.connectionId, record.requestId)?.delivery === 'sent') return;
      if (!turn) {
        markTerminalSent(record.connectionId, record.requestId);
        log.warn('hook media replay cancelled: task or media reference removed');
        return;
      }
      publish(turn);
    }).catch(() => log.warn('hook media restore failed; pending reply retained'));
  }

  function supportsDeliveryAck(connectionId: string): boolean {
    return serverFeatures.get(connectionId)?.includes(HOOK_FEATURE_TURN_DELIVERY) === true;
  }

  function clearPendingDelivery(key: string): void {
    const pending = pendingDeliveryTurnEnds.get(key);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingDeliveryTurnEnds.delete(key);
  }

  function enforcePendingDeliveryLimit(connectionId: string): void {
    const keys = [...pendingDeliveryTurnEnds]
      .filter(([, pending]) => pending.connectionId === connectionId)
      .map(([key]) => key);
    while (keys.length > MAX_PENDING_TURN_ENDS) {
      const oldest = keys.shift();
      if (oldest !== undefined) {
        const evictedRequestId = pendingDeliveryTurnEnds.get(oldest)?.message.payload.requestId;
        clearPendingDelivery(oldest);
        log.warn(
          `turn.end ACK buffer full; oldest result evicted: connectionId=${connectionId} requestId=${evictedRequestId ?? 'unknown'}`,
        );
      }
    }
  }

  function sendPendingDelivery(
    key: string,
    pending: NonNullable<ReturnType<typeof pendingDeliveryTurnEnds.get>>,
    sendOverride?: (m: HookMessage) => boolean,
  ): void {
    if (pendingDeliveryTurnEnds.get(key) !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    // 退避重发只有延迟上限、没有次数上限, 时效是唯一的终止条件。
    if (terminalDeliveryExpired(pending.completedAt, Date.now())) {
      log.warn(
        `turn.end ACK retry abandoned (past delivery horizon): ${pending.message.payload.requestId}`,
      );
      pendingDeliveryTurnEnds.delete(key);
      return;
    }
    const send = sendOverride ?? sendFns.get(pending.connectionId);
    if (!send || !send(pending.message)) return;
    pending.attempts += 1;
    const delay = Math.min(
      TURN_DELIVERY_ACK_TIMEOUT_MS * 2 ** Math.min(3, Math.max(0, pending.attempts - 1)),
      TURN_DELIVERY_ACK_MAX_DELAY_MS,
    );
    const timer = setTimeout(() => {
      if (pendingDeliveryTurnEnds.get(key) !== pending) return;
      pending.timer = null;
      log.warn(
        `turn.end ACK timed out; replaying unchanged result: ${pending.message.payload.requestId}`,
      );
      sendPendingDelivery(key, pending);
    }, delay);
    timer.unref?.();
    pending.timer = timer;
  }

  function trackPendingDelivery(
    connectionId: string,
    msg: HookTurnEndMessage,
    completedAt: number,
  ): void {
    const key = ackKey(connectionId, msg.payload.requestId);
    const existing = pendingDeliveryTurnEnds.get(key);
    if (existing !== undefined) {
      sendPendingDelivery(key, existing);
      return;
    }
    const pending = { connectionId, message: msg, attempts: 0, timer: null, completedAt };
    pendingDeliveryTurnEnds.set(key, pending);
    enforcePendingDeliveryLimit(connectionId);
    if (pendingDeliveryTurnEnds.get(key) === pending) sendPendingDelivery(key, pending);
  }

  function sendOrBuffer(
    connectionId: string,
    message: HookTurnEndMessage,
    terminal: Omit<HookTerminalRecord, 'completedAt' | 'delivery'>,
    completedAt: number = Date.now(),
  ): void {
    // 一次取时, 账本行与两条内存队列共用同一个 completedAt —— 三个出口据以判定
    // 时效的年龄必须是同一个数, 否则「同一份结果」在不同出口有不同寿命。
    const durable = persistTerminal({ ...terminal, delivery: 'pending' }, completedAt);
    if (!durable && terminal.media && mediaStore) {
      void mediaStore.release(terminal.media).catch(() => log.warn('hook media cleanup deferred'));
    }
    if (supportsDeliveryAck(connectionId)) {
      // ACK 模式: 会话内重发由 pendingDeliveryTurnEnds 负责; 账本保持 pending,
      // 收到任一 turn.delivery 回执才收口为 sent(见 handleTurnDelivery), 跨重启
      // 由账本补发兜底「accepted 前进程崩溃」的窗口。
      trackPendingDelivery(connectionId, message, completedAt);
      return;
    }
    const send = sendFns.get(connectionId);
    if (send && send(message)) {
      if (durable) {
        if (!markTerminalSent(terminal.connectionId, terminal.requestId)) {
          persistTerminal({ ...terminal, delivery: 'sent' }, completedAt);
        }
      } else {
        persistTerminal({ ...terminal, delivery: 'sent' }, completedAt);
      }
      return;
    }
    const buf = pendingTurnEnds.get(connectionId) ?? [];
    buf.push({ message, terminal, completedAt });
    if (buf.length > MAX_PENDING_TURN_ENDS) buf.shift();
    pendingTurnEnds.set(connectionId, buf);
    log.warn(`turn.end buffered (connection offline): ${connectionId}`);
  }

  function rememberAck(key: string, ack: TaskAckPayload | null): void {
    ackHistory.set(key, ack);
    if (ackHistory.size > MAX_ACK_HISTORY) {
      const oldest = ackHistory.keys().next().value;
      if (oldest !== undefined) ackHistory.delete(oldest);
    }
  }

  function cacheAck(connectionId: string, ack: TaskAckPayload): void {
    const key = ackKey(connectionId, ack.requestId);
    rememberAck(key, ack);
    inflightRequests.delete(key);
  }

  /**
   * ack 表情要的三个字段。triggerMessageId 只有 server 下发了才有 —— 老 server
   * 不发, 此时整个表情动作跳过(而不是猜一个 id)。
   */
  function ackTaskOf(task: PendingTask): AckReactionTask {
    return {
      connectionId: task.connectionId,
      requestId: task.requestId,
      externalKey: task.externalKey,
      // 只有官方 Telegram 服务端执行桌面端的表情操作。飞书服务端也宣告 msg-op-v1, 但只接进度与
      // 终稿, 表情由它自己打; 发过去只会每轮被拒三次(UNSUPPORTED_PARAMETERS)。
      triggerMessageId: task.run.source?.im === 'telegram' ? task.run.source.triggerMessageId ?? null : null,
    };
  }

  function reply(
    connectionId: string,
    send: (m: HookMessage) => boolean,
    ack: TaskAckPayload,
  ): void {
    cacheAck(connectionId, ack);
    const delivered = send(makeTaskAck(ack));
    if (ack.result === 'rejected' && delivered) {
      persistTerminal({ connectionId, requestId: ack.requestId, ack, delivery: 'sent' });
    }
  }

  function rejected(requestId: string, reason: TaskRejectReason): TaskAckPayload {
    return { requestId, result: 'rejected', reason, sessionId: null, queuePosition: null };
  }

  /** server 本次握手宣告了 turn.reopen 能力吗(缺席 = 老 server, 不回流)。 */
  function supportsReopen(connectionId: string): boolean {
    return serverFeatures.get(connectionId)?.includes(HOOK_FEATURE_TURN_REOPEN) === true;
  }

  const backgroundResults = createBackgroundResults({
    bindings, runner,
    generation: () => accountGeneration,
    log,
    owned: (sessionId) => [...runningByRequest.values()].some((entry) => entry.sessionId === sessionId && entry.observing)
      || activeContinuations.has(sessionId) || pendingClaims.has(sessionId),
    allowed: (connectionId, dir) => accountActive && dirStillAllowed(connectionId, dir),
    sender: (connectionId) => accountActive && serverFeatures.get(connectionId)?.includes(HOOK_FEATURE_SESSION_RESULT)
      ? sendFns.get(connectionId) : undefined,
  });
  const unsubscribeBackgroundResults = deps.subscribeChannelTurn?.((sessionId, dir, phase, source) => {
    if (phase === 'starting') backgroundResults.start(sessionId, dir, source);
    else backgroundResults.cancel(sessionId);
  });

  /**
   * 放弃这个 session 的续跑回流: 撤销在观察的那一轮 + 清掉记账。
   *
   * 新的 hook turn 一开跑就必须调 —— 那条渠道消息的"最新一轮"已经换人了, 旧的
   * 观察器若还挂着, 新 turn 的事件会被当成续跑的继续, 把上一条消息改写成不相干
   * 的内容。
   */
  function dropContinuation(
    sessionId: string,
    opts: { silent?: boolean; remember?: boolean } = {},
  ): void {
    const { silent = false, remember = false } = opts;
    if (!remember) {
      pendingReopens.delete(sessionId);
      // 在等 dispatch 的意图一起清掉。它自带一份 entry 快照, 留着的话: 新任务失败后登记了
      // 自己的记账, 而那条迟到的重试(远端冷启动 / 凭证切换期间一直没 dispatch)最终匹配上
      // 这条陈旧意图, 就会拿已被 server 解绑的旧 reopenOf 去认领, 顺带把**新**记账删掉
      // (review: "Clear stale retry claims when hook tasks take over")。
      pendingClaims.delete(sessionId);
    }
    const watching = activeContinuations.get(sessionId);
    if (!watching) return;
    activeContinuations.delete(sessionId);
    // 撤销让 runner 以"已取消"收口(那条 turn.end 是 error)。两个维度要分场景:
    //
    //   silent  —— 连帧都不发。只用于**连接已断**: server 那边已经做过孤儿收口并解绑
    //              这一轮的 requestId, 迟到的帧只会被当未知 id 丢弃(协议阶段 18)。
    //              连接还在的场景一律不能 silent, 否则渠道消息停在假的"进行中"。
    //   remember —— 收口后是否再记一笔待续跑。新任务接管时**不**记(消息线已经交给
    //              别人, 记了会让之后的续跑信号把用户带回一条过期消息); 而"这一轮
    //              压根没 dispatch 起来"时要记, 用户马上就会再点一次重试。
    if (!remember) suppressReopenFor = sessionId;
    try {
      watching.cancel(silent, !remember);
    } finally {
      suppressReopenFor = null;
    }
    if (!remember) pendingReopens.delete(sessionId);
  }

  /** 失败收口后登记"等着被续跑"。只有 server 支持回流时才记, 否则纯占内存。 */
  function rememberForReopen(
    sessionId: string,
    entry: Omit<PendingReopen, 'expiresAt'>,
    reopenCapable: boolean,
  ): void {
    if (suppressReopenFor === sessionId) return;
    if (!runner.watchContinuation || !reopenCapable) return;
    pendingReopens.set(sessionId, { ...entry, expiresAt: Date.now() + REOPEN_TTL_MS });
    if (pendingReopens.size > MAX_PENDING_REOPENS) {
      const oldest = pendingReopens.keys().next().value;
      if (oldest !== undefined) pendingReopens.delete(oldest);
    }
  }

  /**
   * 「用户在桌面端续跑了这个会话」意图到达(带那条消息的 clientId)。
   *
   * 这里只**记下在等哪条消息**, 不挂观察器、不发帧 —— 归属要等到那条消息真的要
   * dispatch 时才成立(见 subscribeUiTurnDispatching)。中间可以隔任意长时间: 远端
   * 会话冷启动、SSH 重连、凭证切换都发生在 dispatch 之前, 所以不需要固定窗口去猜。
   *
   * 记账每被**接回**一次就作废一次(claim 帧发出即删), 不会被两轮同时认领: 续跑轮自己
   * 若又失败, 由它的 onEnd 重新登记(带新 requestId), 于是形成一条每环都有独立 id 的链。
   * 但"意图没走到 dispatch"不算被接回 —— 那种情况记账原样留着, 用户再点一次仍然有效。
   */
  function onUiContinuation(sessionId: string, clientId: string): void {
    const entry = pendingReopens.get(sessionId);
    if (!entry) return;
    if (!runner.watchContinuation) return;
    if (!isCurrentGeneration(entry.accountGeneration)) return;
    if (Date.now() > entry.expiresAt) return;
    // 本模块正跑这个 session 的 hook turn / 已有在观察的续跑: 那一轮才是这条消息线
    // 的用户, 不能被另一条意图顶掉。
    if (running.has(sessionId) || activeContinuations.has(sessionId)) return;
    if (!supportsReopen(entry.connectionId)) return;
    // 刻意**不**动 pendingReopens: 记账要留到渠道消息真被改写才作废(见它的注释)。
    pendingClaims.set(sessionId, { clientId, entry });
    if (pendingClaims.size > MAX_PENDING_REOPENS) {
      const oldest = pendingClaims.keys().next().value;
      if (oldest !== undefined) pendingClaims.delete(oldest);
    }
  }

  /**
   * 目标那条消息即将 dispatch —— 归属已确认, 现在挂观察器并认领渠道那条消息。
   *
   * 调用点在 coordinator 的 beforeDispatchUserTurn 里(被 await), 所以:
   *   - 监听挂在 vendor dispatch **之前**, 不丢正文开头;
   *   - live session 必然已就绪(马上就要 dispatch), 不需要等它出现。
   */
  function beginContinuation(sessionId: string, clientId: string, entry: PendingReopen): void {
    const watch = runner.watchContinuation;
    if (!watch) return;
    if (!isCurrentGeneration(entry.accountGeneration)) return;
    if (running.has(sessionId) || activeContinuations.has(sessionId)) return;
    if (!supportsReopen(entry.connectionId)) return;
    // 目录授权按现场重算(与 execute 同一道收口): 等待期间映射可能已被改删。
    if (!dirStillAllowed(entry.connectionId, entry.workingDir, sessionId)) {
      log.info(
        `hook continuation skipped: the session directory is no longer authorized (reopenOf=${entry.requestId})`,
      );
      return;
    }
    const requestId = randomUUID();
    const requestKey = ackKey(entry.connectionId, requestId);
    const messageLifecycle = telegramLegacyLifecycle(
      entry.connectionId,
      requestId,
      entry.source,
    );
    // 续跑轮同样由本端驱动进度消息(新建一条, 不改写被续的旧终稿 —— 那条由服务端
    // 在终稿时原位修正, 本轮进度消息随后由服务端清理)。
    const turnCarrier = messageLifecycle
      ? telegramTurnCarrier(
          entry.connectionId,
          requestId,
          entry.externalKey,
          entry.accountGeneration,
        )
      : null;
    let claimed = false;
    // runner 可能在 watch() 里**同步**收口(会话已不在进程里就直接 onAbandon),
    // 那时 cancelWatch 还没赋值 —— 用这个标记决定要不要登记, 不去碰它。
    let settledEarly = false;
    /**
     * 这一轮已被**外部**撤掉(新任务接管 / 连接断开 / 换账号 / dispose)。
     *
     * 撤销后 runner 会按契约 settle 并停止回调, 但本模块不把正确性外包出去:
     * 撤销与 runner 收口之间存在窗口(已排队的微任务仍可能回调), 而断连场景下
     * server 已经解绑了这一轮的 requestId —— 任何迟到的帧都是拿 stale id 发的,
     * 其中 error 收口还会把它记成下一轮的 reopenOf。置位后一切回调直接短路。
     */
    let revoked = false;
    /**
     * 这一轮收口后**不得**再记一笔待续跑。
     *
     * 与全局 suppressReopenFor 的区别: 那个只在 dropContinuation 的同步窗口内有效,
     * 一旦 runner 的收口跨了微任务就漏。撤销是否允许重新登记属于"这一轮"的属性,
     * 所以钉在闭包里 —— 不依赖任何时序假设。
     */
    let denyRemember = false;
    /**
     * 本轮在 activeContinuations 里的那条记录(注册后赋值)。
     *
     * 收口时**只能按实例删**, 不能只按 sessionId: 成功收口要先异步收集出站附件, onEnd
     * 因此可能落在"这一轮已被接管、用户又续了一次、新一轮已注册"之后。那时无条件
     * delete(sessionId) 会把**新**那一轮从表里抹掉 —— 它的观察器于是躲过断连与后续接管的
     * 撤销, 拿一个已被 server 解绑的 requestId 继续发帧
     * (review: "Delete only the continuation instance being settled")。
     */
    let handle: NonNullable<ReturnType<typeof activeContinuations.get>> | null = null;
    /** 从"在观察"的账上摘掉本轮(只摘自己那条)。 */
    const detach = (): void => {
      settledEarly = true;
      if (handle && activeContinuations.get(sessionId) === handle) {
        activeContinuations.delete(sessionId);
      }
    };
    const cleanup = (): void => {
      runningByRequest.delete(requestKey);
      cancelRequested.delete(requestKey);
      turnCarrier?.close();
      detach();
    };
    const cancelWatch = watch({
      sessionId,
      workingDir: entry.workingDir,
      ...(entry.source ? { source: entry.source } : {}),
      laneKind: deriveLaneKind(entry.externalKey),
      isDirAuthorized: (dir) => dirStillAllowed(entry.connectionId, dir, sessionId),
      onClaim: () => {
        if (revoked || !isCurrentGeneration(entry.accountGeneration)) return;
        const send = sendFns.get(entry.connectionId);
        // 连接不在线 / 发帧失败(WS 正在 CLOSING 时 send 返回 false): reopen 是"把消息
        // 接回来"的即时动作, 缓存补发没有意义(等重连时那轮早跑完了)。
        // 但**不能只是不认领**: runner 那边已经按契约认为认领发生过, 之后不会再给
        // 第二次机会, 而这一轮的结果又确实没法回流 —— 必须撤掉观察, 并且**保留记账**,
        // 否则用户再点重试也接不上(review: "Restore the reopen when its claim frame
        // is not sent")。渠道消息此刻仍是原来的失败态, 记账依然有效。
        claimed =
          send?.(
            makeTurnReopen({
              requestId,
              reopenOf: entry.requestId,
              externalKey: entry.externalKey,
              sessionId,
            }),
          ) === true;
        if (!claimed) {
          log.warn(
            `hook continuation claim frame not sent; keeping the pending reopen (${sessionId})`,
          );
          revoked = true;
          // 观察器交给调用方在本次返回后撤(cancelWatch 尚未赋值, 这里不能碰它)。
          return;
        }
        // 渠道那条消息从这一刻起归本轮所有(server 已把它的位置转记给 requestId), 记账
        // 就此作废 —— 它存的 reopenOf 已被 server 解绑, 再拿去续只会被静默忽略。
        pendingReopens.delete(sessionId);
        // 认领成功后这一轮就等同于一个在执行的任务: 登记进 runningByRequest,
        // 渠道侧的 /stop 才能用新 requestId 命中它。
        runningByRequest.set(requestKey, { sessionId, connectionId: entry.connectionId });
      },
      onProgress: (text) => {
        if (revoked || !claimed || !isCurrentGeneration(entry.accountGeneration)) return;
        if (messageLifecycle && !messageLifecycle.acceptProgress()) return;
        const send = sendFns.get(entry.connectionId);
        if (send) send(makeTurnProgress({ requestId, text }));
        turnCarrier?.update(text);
      },
      // 停止观察即摘账 —— 成功收口还要异步收集附件, 那段时间它不该再被算作"在观察的
      // 那一轮"(否则排在后面的桌面消息一 dispatch 就被误判成顶替)。发帧的闭包照旧存活。
      onSettling: detach,
      onEnd: (outcome) => {
        const wasCancelled = cancelRequested.has(requestKey);
        // 终稿栅栏前冲刷最新进度帧(wire 上排在 turn.end 之前); 撤销 / 换账号则不冲刷。
        if (!revoked && claimed && isCurrentGeneration(entry.accountGeneration)) {
          turnCarrier?.finish();
        }
        cleanup();
        if (revoked || !claimed || !isCurrentGeneration(entry.accountGeneration)) return;
        const status: 'ok' | 'error' | 'cancelled' = wasCancelled ? 'cancelled' : outcome.status;
        const isError = status === 'error';
        // Fence progress before the legacy terminal frame. Continuation
        // callbacks can race the async attachment-collection tail.
        const finalIntent = messageLifecycle?.beginFinal() ?? null;
        // 续跑轮的 turn.end **直发不缓存**, 与普通任务(sendOrBuffer 断线补发)刻意
        // 相反: 普通任务的消息由 server 建、断线期间没人动它, 补发就能定稿; 而续跑
        // 轮的消息在断连那一刻已被 server 的孤儿收口改写并解绑 requestId, 迟到的
        // turn.end 会被当未知 id 丢弃 —— 那反而把"其实跑成功了"显示成"续跑中断"。
        // 断连即这一轮回流的终局, 由 server 收口单方权威(协议阶段 18)。
        const send = sendFns.get(entry.connectionId);
        const delivered =
          send?.(
            makeTurnEnd({
              requestId,
              externalKey: entry.externalKey,
              sessionId,
              status,
              finalText: outcome.finalText,
              errorMessage: isError ? outcome.errorMessage || 'unknown error' : null,
              usage: { durationMs: outcome.durationMs },
              ...(outcome.attachments !== undefined && outcome.attachments.length > 0
                ? { attachments: outcome.attachments }
                : {}),
            }),
          ) === true;
        if (!delivered) {
          if (messageLifecycle && finalIntent) messageLifecycle.markFinalFailed(finalIntent);
          // 没发出去 => server 已把这条消息收口并解绑本轮 requestId, 再拿它当
          // reopenOf 只会被静默忽略。这条消息线到此为止, 不再登记可续跑。
          log.warn(`hook continuation turn.end dropped (connection offline): ${requestId}`);
          return;
        }
        if (messageLifecycle && finalIntent) {
          messageLifecycle.markFinalSent(finalIntent);
          if (messageLifecycle.beginCleanup()) messageLifecycle.finishCleanup();
        }
        // 续跑又失败了 -> 允许再续一次(用户还得再点一次重试, 天然限流)。
        // reopenOf 换成这一轮的 requestId: server 侧那条消息现在挂在它上面。
        if (isError && !denyRemember) {
          rememberForReopen(
            sessionId,
            {
              connectionId: entry.connectionId,
              requestId,
              externalKey: entry.externalKey,
              workingDir: entry.workingDir,
              ...(entry.source ? { source: entry.source } : {}),
              ...(entry.replacementOfSessionId
                ? { replacementOfSessionId: entry.replacementOfSessionId }
                : {}),
              ...(entry.replacementPrompt ? { replacementPrompt: entry.replacementPrompt } : {}),
              accountGeneration: entry.accountGeneration,
            },
            // 这一轮开跑时已复核过能力(见 beginContinuation), 且它的 turn.end 刚刚
            // 真的发出去了 —— 连接此刻在线, 能力也就仍然成立。
            true,
          );
        }
      },
      onAbandon: () => {
        // 压根没认领(会话已不在进程里 / 目录已撤权 / 被撤销)。渠道那条消息**没被改写
        // 过**, 记账也从未被删 —— 什么都不用做, 用户再点一次重试还能接上。
        //
        // 这里刻意不"还回记账": 撤销与放弃之间可能夹着别的失效(无关 turn 推进了会话、
        // 新 hook turn 接管、连接断开), 那些路径已经把记账删掉了, 再 set 一次等于把
        // 已失效的记账复活。被外部撤销的场景由 dropContinuation 按 remember 维度决定
        // 记账去留, 不由这里兜。
        cleanup();
      },
    });
    if (revoked) {
      // onClaim 在 watch() 内同步跑过且发帧失败: 记账已还回去, 这个观察器不该留着。
      cancelWatch();
      return;
    }
    if (!settledEarly) {
      handle = {
        connectionId: entry.connectionId,
        clientId,
        isClaimed: () => claimed,
        cancel: (silent: boolean, noRemember: boolean) => {
          // revoked 是"连迟到的帧都别发"的开关 —— 只有连接已断时才该置位。
          if (silent) {
            revoked = true;
            turnCarrier?.close();
          }
          if (noRemember) denyRemember = true;
          cancelWatch();
        },
      };
      activeContinuations.set(sessionId, handle);
    }
  }

  /** 执行一个任务并回推 turn.end; 收口后 drain 同 session 队列。 */
  async function execute(task: PendingTask): Promise<void> {
    const sessionId = task.run.sessionId;
    const requestKey = ackKey(task.connectionId, task.requestId);
    if (!isCurrentGeneration(task.accountGeneration)) {
      running.delete(sessionId);
      return;
    }
    const pendingGroupAdmission = task.commitContextCursor
      ? { task, accepted: false, cancelled: false }
      : null;
    if (pendingGroupAdmission) pendingGroupAdmissions.set(requestKey, pendingGroupAdmission);
    // 这条消息线交给新任务了: 撤掉上一轮失败留下的续跑观察与记账。连接还在, 所以要
    // 发收口帧把那条旧消息定稿; 但不再记待续跑(它已经不是"最新一轮"了)。
    dropContinuation(sessionId, { silent: false, remember: false });
    const runningEntry = {
      sessionId, connectionId: task.connectionId, observing: true, relayAbort: new AbortController(), cancelAbort: new AbortController(), relayInFlight: false,
    };
    runningByRequest.set(requestKey, runningEntry);
    const messageLifecycle = telegramLegacyLifecycle(
      task.connectionId,
      task.requestId,
      task.run.source,
    );
    // 官方 Telegram 与官方飞书 / Lark 的进度与成功终稿由本端排版(各自协商后才生效)。
    const turnCarrier = messageLifecycle
      ? telegramTurnCarrier(
          task.connectionId,
          task.requestId,
          task.externalKey,
          task.accountGeneration,
        )
      : task.run.source?.im === 'feishu'
        ? telegramTurnCarrier(
            task.connectionId,
            task.requestId,
            task.externalKey,
            task.accountGeneration,
            'feishu',
          )
        : null;

    // 进度快照直发不缓存: 断线期间的中间帧没有补发价值(turn.end 会带最终
    // 结果), 发送失败静默丢弃即可。协商了客户端进度时 turn.progress 仍照发
    // (服务端靠它续 lease), 进度消息本身由 turnCarrier 经 msg.op 驱动。
    const onProgress = (text: string): void => {
      if (!isCurrentGeneration(task.accountGeneration)) return;
      if (messageLifecycle && !messageLifecycle.acceptProgress()) return;
      const send = sendFns.get(task.connectionId);
      if (send) send(makeTurnProgress({ requestId: task.requestId, text }));
      turnCarrier?.update(text);
    };
    // 交互卡同样直发不缓存: 连接不在线时用户本来就看不到卡, runner 侧的
    // 交互超时会按安全默认自决, 任务不会卡死
    const legacyCards: OfficialTelegramCardPublisherDeps['legacy'] = {
      open(card) {
        const send = sendForGeneration(task.connectionId, task.accountGeneration);
        if (send) send(makeInteractionRequest({ requestId: task.requestId, ...card }));
      },
      close(interactionId, reason) {
        const send = sendForGeneration(task.connectionId, task.accountGeneration);
        if (send) {
          send(makeInteractionCancel({ requestId: task.requestId, interactionId, reason }));
        }
      },
    };
    // 官方 Telegram 协商了 telegram-card-ops-v1 时卡片由本端渲染发布, 否则(含 Slack /
    // X)走 interaction.request / cancel 旧路径。
    const cards = messageLifecycle
      ? telegramCardPublisher(
          task.connectionId,
          task.requestId,
          task.externalKey,
          task.accountGeneration,
          legacyCards,
        )
      : null;
    const onInteraction = (card: {
      interactionId: string;
      kind: string;
      title: string;
      body: string;
      buttons: InteractionButton[];
    }): void => {
      if (!isCurrentGeneration(task.accountGeneration)) return;
      (cards ?? legacyCards).open(card);
    };
    const onInteractionCancel = (interactionId: string, reason: string): void => {
      if (!isCurrentGeneration(task.accountGeneration)) return;
      (cards ?? legacyCards).close(interactionId, reason);
    };

    const isDirectMessage = deriveLaneKind(task.externalKey) === 'dm';
    const groupOwnerName = isDirectMessage
      ? null
      : (resolveOwnerDisplayName?.(task.connectionId, task.externalKey) ?? null);
    const notices = task.run.source?.im === 'telegram'
      && telegramOpsNegotiated(task.connectionId, HOOK_FEATURE_TELEGRAM_QUESTION_OPS) === true
      ? createTelegramNoticePublisher({
          connectionId: task.connectionId, requestId: task.requestId, externalKey: task.externalKey,
          directMessage: isDirectMessage,
          ownerName: groupOwnerName,
          ...(getLocale ? { locale: getLocale() } : {}),
          router: telegramOpRouter,
          register: (id, click) => {
            questionActions.set(id, { connectionId: task.connectionId,
              requestId: task.requestId, generation: task.accountGeneration, click });
            return () => { questionActions.delete(id); };
          },
          getSend: () => {
            if (!isCurrentGeneration(task.accountGeneration)
              || !dirStillAllowed(task.connectionId, task.run.workingDir, task.run.sessionId)
              || telegramOpsNegotiated(task.connectionId, HOOK_FEATURE_TELEGRAM_QUESTION_OPS) !== true) return undefined;
            return sendForGeneration(task.connectionId, task.accountGeneration);
          },
        })
      : (['slack', 'feishu', 'lark'].includes(task.run.source?.im ?? '')
        && serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_IM_QUESTIONS))
        ? createHookQuestionPublisher({ requestId: task.requestId,
            // 飞书 / Lark 一题一张卡：答完一题再出下一题（Slack 仍是多题合卡）。
            sequential: task.run.source?.im === 'feishu' || task.run.source?.im === 'lark',
            log,
            register: (id, click) => {
              questionActions.set(id, { connectionId: task.connectionId, requestId: task.requestId,
                generation: task.accountGeneration, click });
              return () => { questionActions.delete(id); };
            },
            send: frame => {
              if (!isCurrentGeneration(task.accountGeneration)
                || !dirStillAllowed(task.connectionId, task.run.workingDir, task.run.sessionId)
                || !serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_IM_QUESTIONS)) return false;
              return sendForGeneration(task.connectionId, task.accountGeneration)?.(frame) ?? false;
            },
          }) : null;

    let outcome: HookRunOutcome;
    let runnerThrew = false;
    /**
     * 开跑前按当前映射再确认一次(见 dirStillAllowed)。resolveTarget 到这里之间
     * 隔着排队与若干 await(新建路径还要等 worktree 预建 / 对话目录分配), 映射
     * 随时可能被改/删; 这是"每条消息按映射现场重算"在执行侧的收口。
     *
     * workingDir 就是这一轮要跑的目录(复用/接管路径是 dispatcher 刚校验过的
     * 那个, 新建路径是刚算出来的 runDir)。用 `||` 而非 `??`: 它可能是空串占位,
     * 而空串过 isPathWithin 会 resolve 成 cwd, 那就成了一条假放行。
     */
    const guardDir = task.run.workingDir || null;
    if (guardDir !== null && !dirStillAllowed(task.connectionId, guardDir, task.run.sessionId)) {
      // 路径不进日志(规则: 用集中 PII helper, 而 dispatcher 是不碰 Electron 的
      // 纯逻辑模块, 拿不到它)—— requestId 足够定位。
      log.info(
        `hook task ${task.requestId} aborted before execution: its directory is no longer authorized`,
      );
      // 任务没能进 runner, 刚预建的 worktree 不会有会话来认领 —— 就地回收
      if (task.cleanupWorktree) void task.cleanupWorktree().catch(() => undefined);
      outcome = {
        status: 'error',
        finalText: '',
        errorMessage: imText('imBot.text.hook.dispatch.dirUnmapped'),
        durationMs: 0,
      };
    } else {
      try {
        outcome = await runner.run({
          ...task.run,
          ...xVideoRelayOption(task, runningEntry),
          // 取消探针:runner 在回收/重建窗口后发送前查询,喊停不落进新进程执行。
          isCancelRequested: () => cancelRequested.has(requestKey),
          cancelSignal: runningEntry.cancelAbort.signal,
          onTurnTerminal: () => { runningEntry.observing = false; },
          onProgress,
          ...(task.run.source?.im === 'telegram' ? {
            onRuntimeRecovery: (text: string): Promise<boolean> => {
              // This is not another turn.end: the original result remains final.
              // Only the negotiated Telegram executor can send outside that turn.
              if (!isCurrentGeneration(task.accountGeneration)
                || !dirStillAllowed(task.connectionId, task.run.workingDir, task.run.sessionId)
                || !serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_MESSAGE_OPS)) {
                return Promise.resolve(false);
              }
              const send = sendFns.get(task.connectionId);
              if (!send) return Promise.resolve(false);
              const opId = randomUUID();
              return new Promise<boolean>((resolve) => {
                const settle = (delivered: boolean): void => {
                  clearTimeout(timer);
                  recoveryDeliveries.delete(opId);
                  resolve(delivered);
                };
                const timer = setTimeout(() => settle(false), 10_000);
                timer.unref?.();
                recoveryDeliveries.set(opId, settle);
                try {
                  const outboundText = groupOwnerName
                    ? appendTelegramGroupPlainSignature(text, groupOwnerName, getLocale?.())
                    : text;
                  if (!send(makeMessageOp({ opId,
                    scope: { externalKey: task.run.origin.externalKey },
                    action: { kind: 'send', text: outboundText, tier: 'plain' },
                  }))) settle(false);
                } catch { settle(false); }
              });
            },
          } : {}),
          ...(notices ? { onQuestion: notices.open } : {}),
          onInteraction,
          onInteractionCancel,
          ...(task.commitContextCursor
            ? {
                onProviderAccepted: async () => {
                  if (pendingGroupAdmission?.cancelled) return;
                  if (pendingGroupAdmission) pendingGroupAdmission.accepted = true;
                  await commitTaskContextCursor(task);
                },
              }
            : {}),
          // runner 建/取到 session 后, 拿它真正要跑的那个目录回来问一次 ——
          // 那个目录可能与这里校验过的不是同一个(见 isDirAuthorized 的说明)。
          isDirAuthorized: (dir) => dirStillAllowed(task.connectionId, dir, task.run.sessionId),
        });
      } catch (err) {
        runnerThrew = true;
        outcome = {
          status: 'error',
          finalText: '',
          errorMessage: err instanceof Error ? err.message : String(err),
          // 没有真实测量: runner 在建会话前就失败了, 0 只是占位。
          durationMs: 0,
        };
      }
    }
    runningByRequest.delete(requestKey);
    pendingGroupAdmissions.delete(requestKey);
    if (!isCurrentGeneration(task.accountGeneration)) {
      turnCarrier?.close();
      cancelRequested.delete(requestKey);
      running.delete(sessionId);
      return;
    }
    // 取消收口: 无论 abort 后 runner 以 ok 还是 error 收口, 对上游统一
    // 报 cancelled(用户按下的是"停止", 中断导致的 error 不是真错误)。
    // 另外, 若桌面端在排队/执行期间归档或删除了该会话导致 session_closed_mid_turn,
    // 同样按取消收口, 避免往群里报英文内部错误「任务失败：Session closed...」。
    const wasCancelled = cancelRequested.delete(requestKey);
    let closedByArchiveOrDelete = false;
    if (
      !wasCancelled &&
      outcome.status === 'error' &&
      outcome.errorMessage?.startsWith(SESSION_CLOSED_MID_TURN_MESSAGE)
    ) {
      try {
        const info = await runner.inspect(sessionId);
        if (!info || !info.usable) {
          closedByArchiveOrDelete = true;
        }
      } catch {
        // fail closed: 无法核实会话状态时保留原始 error
      }
    }
    const status: 'ok' | 'error' | 'cancelled' =
      wasCancelled || closedByArchiveOrDelete ? 'cancelled' : outcome.status;
    // 协议约束: error 必须带非空 errorMessage, ok / cancelled 必须为 null
    const isError = status === 'error';
    if (isError) {
      // 失败原因原先只进 request ledger, 主日志里只有 dispatch / delivered 两行(issue #5912)。
      log.warn(
        `hook task ${task.requestId} failed: im=${task.run.source?.im ?? 'none'} via=${runnerThrew ? 'throw' : 'outcome'} reason=${hookFailureReasonForLog(outcome.errorMessage, outcome.errorReason)}`,
      );
    }
    let turnEnd: TurnEndPayload = {
      requestId: task.requestId,
      externalKey: task.externalKey,
      sessionId,
      status,
      finalText: outcome.finalText,
      errorMessage: isError ? outcome.errorMessage || 'unknown error' : null,
      usage: { durationMs: outcome.durationMs },
      ...(outcome.attachments !== undefined && outcome.attachments.length > 0
        ? { attachments: outcome.attachments }
        : {}),
      ...(outcome.xMediaIds?.length ? { xMediaIds: outcome.xMediaIds } : {}),
    };
    // Open the final fence before the legacy terminal frame enters any async
    // outbox path. A late progress callback from the observer must never write
    // over the answer after this point.
    const finalIntent = messageLifecycle?.beginFinal() ?? null;
    // Questions must arrive before this turn is terminal on the server.
    await notices?.drain();
    const terminalRecord = {
      connectionId: task.connectionId,
      requestId: task.requestId,
      ack: task.ack,
    };
    let persistedBeforePublish = false;
    const publishingKey = ackKey(task.connectionId, task.requestId);
    if (turnCarrier) {
      // 官方 Telegram: 协商了客户端终稿且这一轮适用时, 用个人 bot 同一套收口经 msg.op
      // 发布; 否则冲刷最后一帧进度(wire 上先于 turn.end)后停下, 由服务端照旧发布。
      // 发布前先把不带 clientFinal 的 turn.end 写进持久出箱: 中途崩溃时重启重放的是
      // 「交回服务端」那一版, 服务端删掉已落地的客户端终稿段并自己发布, 终稿必达不降级。
      const clientFinal = await turnCarrier.publishFinal(
        {
          status,
          finalText: turnEnd.finalText,
          attachments: turnEnd.attachments,
          ...(outcome.process ? { process: outcome.process } : {}),
        },
        () => {
          persistedBeforePublish = persistTerminal({
            ...terminalRecord,
            turnEnd: durableTurnEnd(turnEnd, task.run.source?.im),
            delivery: 'pending',
          });
          // 兜底写不进出箱就不走本端发布: 发布中途退出时服务端将收不到任何收口。没配
          // 出箱(测试)时与旧路径一样本就没有持久兜底, 照常发布。
          const durable = persistedBeforePublish || !terminalLedger;
          if (durable) publishingClientFinals.add(publishingKey);
          return durable;
        },
      );
      // 带附件的轮次不走本端发布(isClientFinalEligible), 这里的 turnEnd 不含附件。
      if (clientFinal) turnEnd = { ...turnEnd, clientFinal };
    }
    // 收口编辑先于 turn.end 到达服务端(否则服务端的收口清扫会先把卡片当成未收口)。
    await cards?.drain();
    if (!isCurrentGeneration(task.accountGeneration)) {
      // 发布期间换了账号: 与上面的早退同一语义(不再以旧账号回推), 发布前写下的出箱条目
      // 一并作废, 免得换回该账号时被重放。
      if (persistedBeforePublish) markTerminalSent(task.connectionId, task.requestId);
      publishingClientFinals.delete(publishingKey);
      running.delete(sessionId);
      return;
    }
    const terminalCompletedAt = Date.now();
    let durableTurn = durableTurnEnd(turnEnd, task.run.source?.im);
    let media: HookTerminalRecord['media'];
    if (task.run.source?.im === 'x' && turnEnd.attachments?.length && mediaStore) {
      try {
        media = await mediaStore.prepare(turnEnd, () => {
          if (mediaDisposed || !isCurrentGeneration(task.accountGeneration)) throw new Error('hook owner changed');
        });
        const { attachments: _attachments, ...textOnly } = turnEnd;
        durableTurn = textOnly;
      } catch {
        log.warn('hook media staging failed; complete reply retained in memory');
      }
      if (mediaDisposed || !isCurrentGeneration(task.accountGeneration)) {
        if (media) void mediaStore.release(media).catch(() => {});
        running.delete(sessionId);
        return;
      }
    }
    // Protocol idempotency replays only the original ACK. The terminal record
    // is written as a pending outbox entry before sending; an offline frame
    // stays buffered in memory until onConnected flushes the full payload.
    sendOrBuffer(task.connectionId, makeTurnEnd(turnEnd), {
      ...terminalRecord,
      turnEnd: durableTurn,
      ...(media ? { media } : {}),
    }, terminalCompletedAt);
    // 屏障撤在正式帧进入发送 / 缓冲路径之后: 终稿发完到这里还隔着卡片 drain(最长数秒),
    // 这段时间重连仍不能拿出箱里的兜底帧抢先重放。
    publishingClientFinals.delete(publishingKey);
    if (messageLifecycle && finalIntent) {
      messageLifecycle.markFinalSent(finalIntent);
      if (messageLifecycle.beginCleanup()) messageLifecycle.finishCleanup();
    }
    // 表情换终态。连接断了也要**调**一次 —— 传一个必然失败的发送器, 让
    // ackReactions 把它记进待补发队列; 直接跳过的话那条消息会永远挂着 👀,
    // 而重连补发拿不到任何东西可补。
    ackReactions.onFinished(
      ackTaskOf(task),
      status,
      sendFns.get(task.connectionId) ?? OFFLINE_SEND,
    );
    running.delete(sessionId);
    // 失败收口 -> 记一笔"等着被续跑"。只有 error 记: cancelled 是用户按了停止,
    // ok 没什么可续的。用户之后在桌面端点「重试」时, 这一轮的进展与结果就能接回
    // 渠道里这条消息(协议阶段 18)。
    if (isError) {
      rememberForReopen(
        sessionId,
        {
          connectionId: task.connectionId,
          requestId: task.requestId,
          externalKey: task.externalKey,
          workingDir: task.run.workingDir,
          ...(task.run.source ? { source: task.run.source } : {}),
          ...(task.run.replacementOfSessionId
            ? { replacementOfSessionId: task.run.replacementOfSessionId }
            : {}),
          ...(task.run.replacementPrompt
            ? { replacementPrompt: task.run.replacementPrompt }
            : {}),
          accountGeneration: task.accountGeneration,
        },
        task.reopenCapable,
      );
    }
    // 本次执行收口, 免检窗口到此为止。注意**不能**断言"session 一定已落库":
    // 上面可能因映射撤权根本没进 runner, runner 也可能在 createSession 之前就
    // 失败(PR #733 review 指出)。这里删掉只是让后续消息回到正常判定 —— 那两种
    // 情况下 inspect 查不到会话, 走的是丢绑定重建的保守侧, 方向正确。
    awaitingPersist.delete(sessionId);
    const queue = queues.get(sessionId);
    const next = queue?.shift();
    if (!queue || queue.length === 0) queues.delete(sessionId);
    if (next) {
      running.add(sessionId);
      startExecution(next);
    }
  }

  /**
   * 这个目录**此刻**还落在该连接的工作目录映射(或内置对话根)内吗。
   *
   * 每次真正开跑之前都要问一遍: 排队期间用户可能把映射改了或删了, 而队列
   * drain 不再走 resolveTarget, 而会话目录本身没变 —— 变的只是"映射还认不认
   * 它", 所以必须在这里重新查一次当前映射, 否则排着的消息会在已撤权的目录里
   * 执行(PR #733 review 指出)。连接本身没了或被停用, 同样按撤权处理。
   */
  function dirStillAllowed(connectionId: string, dir: string, sessionId?: string): boolean {
    const config = getConnection(connectionId);
    // 连接被停用 = 用户已经切断了这条远端通道。handleDispatch 入口就这么判,
    // 排队中的任务同样不能因为"目录还在映射里"就照跑(PR #733 review 指出)。
    if (!config || !config.enabled) return false;
    const companion = sessionId ? companionTargets.get(sessionId) : undefined;
    if (config.companionBotId || companion) {
      return !!companion && companion.connectionId === connectionId
        && companion.botId === config.companionBotId && path.resolve(companion.workingDir) === path.resolve(dir);
    }
    if (Object.values(config.workspaces).some((root) => isPathWithin(root, dir))) return true;
    return dialogue !== undefined && (dialogue.rootDirs?.() ?? [dialogue.rootDir()])
      .some((root) => isPathWithin(root, dir));
  }

  function startExecution(task: PendingTask): void {
    ackReactions.onStarted(ackTaskOf(task), sendFns.get(task.connectionId) ?? OFFLINE_SEND);
    const promise = execute(task);
    executing.add(promise);
    void promise.finally(() => executing.delete(promise));
  }

  /**
   * provider 已受理后才推进 durable cursor。此时即使账号代次随后失效，消息也
   * 已交给 agent，游标前移是正确的；持久化失败则保留旧游标，下次最多重复携带，
   * 不能为了游标写入失败反转一个已经受理的 turn。
   */
  async function commitTaskContextCursor(
    task: Pick<PendingTask, 'requestId' | 'commitContextCursor'>,
  ): Promise<void> {
    if (!task.commitContextCursor) return;
    try {
      await task.commitContextCursor();
    } catch (error) {
      log.warn(
        `group context cursor commit failed after provider acceptance: requestId=${task.requestId} error=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** 已回 ACK 的任务在取消或账号边界被清掉时必须有 durable 终态。 */
  function finishTaskAsCancelled(task: PendingTask): void {
    const turnEnd: TurnEndPayload = {
      requestId: task.requestId,
      externalKey: task.externalKey,
      sessionId: task.run.sessionId,
      status: 'cancelled',
      finalText: '',
      errorMessage: null,
      usage: { durationMs: null },
    };
    sendOrBuffer(task.connectionId, makeTurnEnd(turnEnd), {
      connectionId: task.connectionId,
      requestId: task.requestId,
      ack: task.ack,
      turnEnd: durableTurnEnd(turnEnd),
    });
    // 👀 必须换成终态, 否则取消掉的消息会永远挂着「在做」。取消的三个入口
    // (排队中被 cancel、account deactivation 清队、群上下文 admission 作废)
    // 都收敛到本方法, 所以这一处就覆盖全部 —— 不要在各入口分别补。
    // deactivateAccount 里 sendFns.clear() 在本方法之后, 表情发得出去; 真断线
    // 时同样要调, 让终态进待补发队列而不是消失。
    ackReactions.onFinished(
      ackTaskOf(task),
      'cancelled',
      sendFns.get(task.connectionId) ?? OFFLINE_SEND,
    );
  }

  /**
   * 会话定位(接管 / 绑定复用 / 新建), 返回 run 参数或拒绝原因。
   */
  async function resolveTarget(
    connectionId: string,
    config: HookConnectionConfig,
    payload: TaskDispatchPayload,
    generation: number,
    signal?: AbortSignal,
  ): Promise<
    | { run: HookRunRequest; cleanupWorktree?: () => Promise<void> }
    | { reject: TaskRejectReason }
    | { cancelled: true }
  > {
    // options 四元组原样透传给 runner —— 空值由 runner 按桌面端草稿默认落值
    // (取值链: Slack 按目录偏好 > 草稿默认, 权限缺省 bypass; 见
    // hook-control/defaults.ts)。复用/接管路径也照传, 消费与否由 runner 决定
    // (session meta 权威)。
    const agentKind = payload.options?.agentKind ?? null;
    const model = payload.options?.model ?? null;
    const effort = payload.options?.effort ?? null;
    const permissionMode = payload.options?.permissionMode ?? null;
    const origin = {
      connectionId,
      connectionName: config.name,
      externalKey: payload.externalKey,
    };
    if (config.companionBotId) {
      // 交给伙伴的只接来源与这条连接同一渠道的派发(官方机器人只派用户本人的消息到这台电脑)。
      const provider = connectionId.split(':').at(-1) ?? '';
      if (!COMPANION_PROVIDERS.has(provider) || payload.source?.im !== provider || !deps.resolveCompanionTarget) {
        return { reject: 'disabled' };
      }
      const target = await deps.resolveCompanionTarget(config.companionBotId, payload.externalKey, payload.source.userText, provider);
      if (signal?.aborted) return { cancelled: true };
      if (!isCurrentGeneration(generation)
        || getConnection(connectionId)?.companionBotId !== config.companionBotId) {
        return { reject: 'disabled' };
      }
      companionTargets.set(target.sessionId, { connectionId, botId: config.companionBotId, workingDir: target.workingDir });
      if (provider !== 'feishu' || bindings.get(connectionId, payload.externalKey) !== target.sessionId)
        bindings.set(connectionId, payload.externalKey, target.sessionId);
      return { run: {
        sessionId: target.sessionId, workingDir: target.workingDir, companionBotId: config.companionBotId, isNew: false,
        ...(target.initialTopicTitle ? { topicNaming: { initialTitle: target.initialTopicTitle, channel: COMPANION_TOPIC_CHANNEL[provider] ?? provider } } : {}),
        agentKind: null, model: null, effort: null, permissionMode: null,
        title: null, prompt: payload.prompt, attachments: payload.attachments, origin,
      } };
    }
    /**
     * 同上, 但每次都重读连接配置 —— 撤权判定必须用**此刻**的映射: `config` 是
     * 消息进来那一刻的快照, 而下面要 await `runner.inspect()`。用快照判定的话,
     * 用户在这段时间里刚把目录加回映射(或改回别名)时, 一条此刻完全合法的绑定
     * 会被当成越界删掉, 那条 thread 就白白换了新对话(PR #733 review 指出)。
     */
    const inWhitelistNow = (dir: string | null): boolean =>
      dir !== null &&
      Object.values(getConnection(connectionId)?.workspaces ?? config.workspaces).some((base) =>
        isPathWithin(base, dir),
      );
    /** app 托管对话目录(dialogues 根)内的路径 —— chat 伪目录会话的白名单等价物。 */
    const inDialogueRoot = (dir: string | null): boolean =>
      dir !== null && dialogue !== undefined && (dialogue.rootDirs?.() ?? [dialogue.rootDir()])
        .some((root) => isPathWithin(root, dir));
    const workspaceAliasFor = (dir: string): { workspaceAlias?: string } => {
      if (inDialogueRoot(dir)) return { workspaceAlias: HOOK_CHAT_WORKSPACE_ALIAS };
      const connection = getConnection(connectionId) ?? config;
      // 同一个目录可能同时有现用名称和改名前的旧名称: 偏好按现用名称存, 所以现用的优先。
      const retiredNames = new Set(connection.retiredWorkspaceNames ?? []);
      const alias = Object.entries(connection.workspaces)
        .filter(([, root]) => isPathWithin(root, dir))
        .sort(
          ([leftName, left], [rightName, right]) =>
            path.resolve(right).length - path.resolve(left).length ||
            Number(retiredNames.has(leftName)) - Number(retiredNames.has(rightName)),
        )[0]?.[0];
      return alias !== undefined ? { workspaceAlias: alias } : {};
    };
    // 显式接管的目标失效时会从旧目录 / 本次别名提示里挑一个安全落点, 然后
    // 复用下方的新建路径。普通派发仍原样使用 payload.workspace。
    let effectiveWorkspace = payload.workspace;
    let effectiveWorkspaces = config.workspaces;
    let forceNew = false;
    let replacementOfSessionId: string | null = null;
    let replacementPrompt: string | null = null;

    const laneKind = deriveLaneKind(payload.externalKey);
    const laneKey = bindingKey(connectionId, payload.externalKey);
    const namespacedBound = bindings.get(connectionId, payload.externalKey);
    // Only the current connection's own conversation can reopen its archived task.
    // Unbound takeovers and legacy account bindings still require an active target.
    const inspectForMessage = async (
      sessionId: string,
      dirAllowed: (dir: string | null) => boolean,
    ) => {
      if (sessionId !== namespacedBound || !deps.restoreArchivedSession) return runner.inspect(sessionId);
      const canRestoreIn = (dir: string | null) =>
        !signal?.aborted && isCurrentGeneration(generation) && getConnection(connectionId)?.enabled === true && dirAllowed(dir);
      // Done cleanup holds this same lock until its directory reclamation finishes.
      // Inspect and restore together so a pre-cleanup stat cannot revive a removed worktree.
      return withSessionRouteLock(sessionId, async () => {
        if (signal?.aborted) return null;
        const info = await runner.inspect(sessionId, canRestoreIn);
        if (info?.companionOwned || !info?.resumableArchive || !canRestoreIn(info.workingDir)) return info;
        await deps.restoreArchivedSession!(sessionId, { routeLockHeld: true });
        return !signal?.aborted && isCurrentGeneration(generation) ? runner.inspect(sessionId) : null;
      });
    };
    const trackedReplacement = staleTakeoverReplacements.get(laneKey);
    // v1 stored every mapping under the literal "slack" namespace.  A new
    // account/provider namespace may read it only as a candidate; it is moved
    // after current-account DB existence + workspace allowlist checks pass.
    const legacyNamespace = connectionId.endsWith(':slack') ? 'slack' : null;

    // 接管路径: server 显式指定已有 session(对话会话同样可接管)
    if (payload.sessionId !== null) {
      const info = await inspectForMessage(payload.sessionId, (dir) => inWhitelistNow(dir) || inDialogueRoot(dir));
      if (signal?.aborted) return { cancelled: true };
      if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
      if (info?.companionOwned) return { reject: 'workspace_not_allowed' };
      if (info !== null) awaitingPersist.delete(payload.sessionId);
      /**
       * 首次失效接管的 ACK 会把 replacement sessionId 回给 server。若 server 在
       * 首轮落库前就把这个新 id 显式带回来, inspect 仍会查不到；它不是第二个
       * stale 目标, 而是当前消息线刚创建、正在执行的 replacement。只在当前
       * namespaced binding + awaitingPersist + running/queued 三者同时命中、且
       * inspect 确实还查不到时复用，并仍用当前映射重验目录，避免把落库窗口
       * 变成撤权或 usable=false 的旁路。
       */
      const pendingDir = awaitingPersist.get(payload.sessionId) ?? null;
      if (
        info === null &&
        payload.sessionId === namespacedBound &&
        pendingDir !== null &&
        (running.has(payload.sessionId) || (queues.get(payload.sessionId)?.length ?? 0) > 0)
      ) {
        if (!inWhitelistNow(pendingDir) && !inDialogueRoot(pendingDir)) {
          return { reject: 'workspace_not_allowed' };
        }
        return {
          run: {
            sessionId: payload.sessionId,
            isNew: false,
            laneKind,
            workingDir: pendingDir,
            ...workspaceAliasFor(pendingDir),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }
      if (info?.usable) {
        if (!inWhitelistNow(info.workingDir) && !inDialogueRoot(info.workingDir)) {
          return { reject: 'workspace_not_allowed' };
        }
        // 接管路径刚校验过白名单, 授权来源恒为 workspace(远端不能凭接管把会话
        // 带出映射 —— 越界的 sessionId 在上面就被 workspace_not_allowed 打回)
        staleTakeoverReplacements.delete(laneKey);
        bindings.set(connectionId, payload.externalKey, payload.sessionId);
        return {
          run: {
            sessionId: payload.sessionId,
            isNew: false,
            laneKind,
            workingDir: info.workingDir as string,
            ...workspaceAliasFor(info.workingDir as string),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }

      // 目标不存在、被归档或不可投递: 用户已经明确发来一条新消息, 因而静默
      // 新建任务并重绑这条外部消息线。旧 workingDir 只能帮助找回逻辑工作区,
      // 绝不能直接拿来运行 —— 归档任务的专属 worktree 可能早已被删除。
      effectiveWorkspaces = getConnection(connectionId)?.workspaces ?? config.workspaces;
      const oldWorkingDir = info?.workingDir ?? null;
      const inferredWorkspace =
        oldWorkingDir === null
          ? null
          : (Object.entries(effectiveWorkspaces)
              .filter(([, root]) => isPathWithin(root, oldWorkingDir))
              .sort(
                ([, left], [, right]) => path.resolve(right).length - path.resolve(left).length,
              )[0]?.[0] ?? null);
      if (inDialogueRoot(oldWorkingDir)) {
        effectiveWorkspace = HOOK_CHAT_WORKSPACE_ALIAS;
      } else if (inferredWorkspace !== null) {
        effectiveWorkspace = inferredWorkspace;
      } else if (payload.workspace === HOOK_CHAT_WORKSPACE_ALIAS && dialogue !== undefined) {
        effectiveWorkspace = HOOK_CHAT_WORKSPACE_ALIAS;
      } else if (
        payload.workspace !== null &&
        Object.hasOwn(effectiveWorkspaces, payload.workspace)
      ) {
        effectiveWorkspace = payload.workspace;
      } else if (dialogue !== undefined) {
        effectiveWorkspace = HOOK_CHAT_WORKSPACE_ALIAS;
      } else {
        // 兼容未注入内置对话目录的旧宿主 / 单测: 没有任何可验证的安全落点时
        // 仍保留旧拒绝语义, 避免凭空选择一个工作目录。
        return { reject: 'session_not_found' };
      }
      const canRecoverFromRequestedSession =
        payload.sessionId === namespacedBound ||
        (trackedReplacement !== undefined &&
          (payload.sessionId === trackedReplacement.staleSessionId ||
            payload.sessionId === trackedReplacement.replacementSessionId));
      replacementOfSessionId = canRecoverFromRequestedSession
        ? (trackedReplacement?.staleSessionId ?? payload.sessionId)
        : null;
      replacementPrompt =
        replacementOfSessionId === null
          ? null
          : (latestPromptBySession.get(replacementOfSessionId) ?? null);
      forceNew = true;
      log.info(
        `hook takeover target ${payload.sessionId} is gone or archived; creating a fresh session in ${effectiveWorkspace}`,
      );
    }

    // 默认路径: 别名解析(映射即白名单); chat 伪目录不走映射, 目录建会话时分配
    // 保留别名「对话」: 不查 workspaces, 解析成 app 托管对话目录
    const isChat = effectiveWorkspace === HOOK_CHAT_WORKSPACE_ALIAS && dialogue !== undefined;
    const dir = isChat
      ? undefined
      : effectiveWorkspace
        ? Object.hasOwn(effectiveWorkspaces, effectiveWorkspace)
          ? effectiveWorkspaces[effectiveWorkspace]
          : undefined
        : undefined;
    if (!dir && !isChat) return { reject: 'unknown_workspace' };

    /**
     * 目录是否就在这次要去的项目里(「对话」按对话根判)。
     *
     * 只判「仍在清单内」不够: 清单里有 A、B 两个项目时, 用户在 IM 里把这条会话从 A 切到 B,
     * 服务端带着同一个 externalKey 派发过来, 绑定着的旧任务还在 A 里、也还在清单内, 于是
     * 新消息照旧进了 A 的旧任务 —— 而机器人刚回过「已切换到 B, 之后的任务在这里执行」。
     * 所以复用要求任务所在的项目就是这次点名的项目; 对不上按「移出」处理, 静默换新任务。
     * 同一个项目里换目录(子目录、任务自己的 worktree)仍然无感跟随。
     * 每次按当前清单现算(理由同 inWhitelistNow), 改名前的旧名称与现用名称指向同一个目录,
     * 按目录比较所以不受改名影响。
     */
    const sameDirectory = (left: string, right: string): boolean => {
      const normalize = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      return normalize(left) === normalize(right);
    };
    const inRequestedProject = (target: string | null): boolean => {
      if (target === null) return false;
      if (isChat) return inDialogueRoot(target);
      if (dir === undefined) return false;
      const root = Object.values(getConnection(connectionId)?.workspaces ?? config.workspaces)
        .filter((candidate) => isPathWithin(candidate, target))
        .sort((left, right) => path.resolve(right).length - path.resolve(left).length)[0];
      return root !== undefined && sameDirectory(root, dir);
    };
    const legacyBound =
      namespacedBound === null && legacyNamespace !== null
        ? bindings.get(legacyNamespace, payload.externalKey)
        : null;
    const bound = namespacedBound ?? legacyBound;
    const previousTrackedStaleSessionId = trackedReplacement?.staleSessionId ?? null;
    const reusesTrackedReplacement =
      forceNew &&
      payload.sessionId !== null &&
      trackedReplacement?.staleSessionId === payload.sessionId &&
      trackedReplacement.replacementSessionId === bound;
    if (
      trackedReplacement !== undefined &&
      (trackedReplacement.replacementSessionId !== bound ||
        (forceNew && trackedReplacement.staleSessionId !== payload.sessionId))
    ) {
      staleTakeoverReplacements.delete(laneKey);
    }
    const migrateLegacyBinding = (): void => {
      if (!legacyBound || !legacyNamespace) return;
      bindings.set(connectionId, payload.externalKey, legacyBound);
      bindings.remove(legacyNamespace, payload.externalKey);
    };
    if ((!forceNew || reusesTrackedReplacement) && bound) {
      const info = await inspectForMessage(bound, inRequestedProject);
      if (signal?.aborted) return { cancelled: true };
      if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
      // 查得到 = 已落库, 此后一律走映射校验
      /**
       * 绑定指向伙伴私有任务(这条连接曾交给伙伴、之后收回时留下的旧绑定): 普通渠道
       * 不能进那个任务, 但也不能拒单 —— 绑定不会自己消失, 拒单会让这条会话线此后每条
       * 消息都被拒。按「绑定失效」处理: 断开绑定, 下面在点名的项目里静默新建; 既不
       * 复用伙伴任务, 也不把它当交接来源去读它的历史。显式接管(payload.sessionId)
       * 仍在上面拒绝。
       */
      const boundToCompanion = info?.companionOwned === true;
      if (info !== null) awaitingPersist.delete(bound);
      /**
       * 免检窗口里那个会话建在哪 —— 必须拿它跟**当前**映射再比一次: 会话还没
       * 落库的这段时间里用户可能已经把别名改指走了(撤权), 只认 id 的话那条消息
       * 会排进一个建在已撤权目录里的会话(PR #733 review 指出)。
       */
      const pendingDir = awaitingPersist.get(bound) ?? null;
      // 同下方的 inAllowedRoot: 用当前映射而不是入口快照 —— inspect 期间用户可能
      // 刚把这个目录加回来(PR #733 review 指出)。
      const pendingStillAllowed = inRequestedProject(pendingDir);
      /**
       * 关键竞态防护: 绑定的 session 是本 dispatcher 刚建、**尚未落库**的
       * (inspect 查不到)且正在跑/排队时直接复用 —— 否则同 key 的后续消息会各开
       * 新 session, 破坏「同 key 同 session」铁律。
       *
       * 两层收窄, 都是为了不让免检变成绕过映射边界的口子:
       * - 早期版本把「在跑/排队」整个当成免检快路径, 且放在 inspect 之前。用户在
       *   一轮任务执行期间把对话移出映射时, 新消息仍会排进这个 session —— 而
       *   session-runner 的复用路径以 session meta 的 workDir 为权威(会覆盖这里
       *   传的目录), 那条消息就真的在映射外执行了。
       * - 只判 `info === null` 也不够: 这个 null 是多义的, session 不存在是 null,
       *   meta / DB 读取瞬时失败也被吞成 null。一次读库抖动就能让已落库、已被移出
       *   映射的 session 继续收消息。所以改判 awaitingPersist —— 只有本 dispatcher
       *   刚在映射内建出来、还没确认落库的 session 才免检。
       * 两条都由 PR #733 review 指出。
       */
      if (
        info === null &&
        pendingStillAllowed &&
        namespacedBound !== null &&
        (running.has(bound) || (queues.get(bound)?.length ?? 0) > 0)
      ) {
        return {
          run: {
            sessionId: bound,
            isNew: false,
            laneKind,
            // 尚未落库, 没有 meta 可查 —— 用建它时那个刚重新过完映射校验的目录
            workingDir: pendingDir!,
            ...workspaceAliasFor(pendingDir!),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }
      // 复用条件: 仍存在、可用、且仍在白名单内(别名映射可能已被用户改过);
      // chat 伪目录的会话住在 dialogues 根下, 按对话根校验
      // 用 inWhitelistNow 而不是入口快照: 见其定义处 —— inspect 期间映射可能刚
      // 被改回来, 拿旧快照判撤权会误杀一条此刻合法的绑定。
      const inAllowedRoot = info !== null && inRequestedProject(info.workingDir);
      const usable = info?.usable === true && info.workingDir !== null;
      /**
       * 复用与否只看这一条: 会话当前的工作目录仍落在工作目录映射(或内置对话根)
       * 内。判定完全无状态 —— 绑定里不存快照也不存授权, 每条消息现场重算。
       *
       * 刻意**不**支持「被移出映射后继续跟随」: 那需要在映射之外发放一条例外,
       * 而例外必须跨「绑定文件」与「会话库」两次无事务的写保持一致, 中间还夹着
       * 随时可能到达的 IM 消息 —— PR #653 / #669 为此叠了在途标记、TTL、回滚、
       * CAS、补偿五层状态, 十轮 review 仍在出新的组合边界。现在的语义是: 移出
       * 映射 = 断开绑定, 静默换新对话。
       * 在映射**内**换目录仍然无感跟随, 因为那本就在边界内。
       */
      if (usable && inAllowedRoot && !boundToCompanion) {
        const workingDir = info!.workingDir!;
        migrateLegacyBinding();
        return {
          run: {
            sessionId: bound,
            isNew: false,
            laneKind,
            workingDir,
            ...workspaceAliasFor(workingDir),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }
      bindings.remove(connectionId, payload.externalKey);
      if (legacyNamespace) bindings.remove(legacyNamespace, payload.externalKey);
      // 旧绑定作废后下面静默新建会话, 不在 IM 回复里追加说明。
      if (!forceNew) {
        // 当前 lane 自己的失效绑定可以作为交接来源。legacy namespace 可能来自
        // 另一账号，只允许迁移可用且仍在映射内的任务，绝不从失效 legacy 读历史。
        if (!info?.usable && !boundToCompanion && bound === namespacedBound) {
          replacementOfSessionId = bound;
          replacementPrompt = latestPromptBySession.get(bound) ?? null;
        }
      }
      log.info(
        `hook binding for ${payload.externalKey} dropped: session ${bound} ${
          boundToCompanion
            ? 'belongs to a teammate'
            : info?.usable
              ? 'is not in the requested project'
              : 'is gone or archived'
        }`,
      );
    }

    // 新建会话: 默认为它预建独立 git worktree —— 每个 thread/会话一个隔离
    // 工作树, 多任务并发执行互不踩文件。预建失败(非 git 目录 / git 未装 /
    // 建分支失败)回退共享工作区目录, 只记日志不拒单。
    // 守卫: worktree 必须落在别名目录内(isPathWithin), 否则复用路径的白名单
    // 重校验(inWhitelist(info.workingDir))会拒掉它, 导致同 key 每条消息都
    // 重新建会话 —— 别名映射到仓库子目录时 worktree 建在仓库根下就会越界,
    // 这种配置直接回退共享目录。
    if (signal?.aborted) return { cancelled: true };
    let sessionId: string = randomUUID();
    let runDir: string;
    if (isChat) {
      // chat 伪目录: 每会话分配独立的 app 托管对话目录(不落任何仓库);
      // 天然无并发踩踏, 不做 worktree 预建
      runDir = await dialogue!.allocateDir(sessionId);
      if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
      if (signal?.aborted) return { cancelled: true };
      log.info(`hook chat session ${sessionId} gets dialogue dir: ${runDir}`);
    } else {
      runDir = dir as string;
    }
    /** 预建成功的 worktree 回收句柄, 随任务带下去(见 PendingTask.cleanupWorktree)。 */
    let cleanupWorktree: (() => Promise<void>) | undefined;
    if (prepareWorktree && !isChat && dir !== undefined) {
      const prep = await prepareWorktreeSerial(dir, signal);
      if (!isCurrentGeneration(generation)) {
        if (prep.ok) await prep.cleanup().catch(() => undefined);
        return { reject: 'disabled' };
      }
      if (signal?.aborted) {
        if (prep.ok) await prep.cleanup().catch(() => undefined);
        return { cancelled: true };
      }
      if (prep.ok && isPathWithin(dir, prep.path)) {
        sessionId = prep.sessionId;
        runDir = prep.path;
        cleanupWorktree = () => prep.cleanup();
        log.info(`hook session ${sessionId} gets dedicated worktree: ${prep.path}`);
      } else {
        const why = prep.ok
          ? `worktree ${prep.path} escapes workspace dir ${dir} (alias maps to a repo subdirectory?)`
          : prep.message;
        log.warn(`worktree unavailable, falling back to shared workspace dir: ${why}`);
        // 越界时回收已创建的 worktree(目录 + 分支 + store 条目), 防孤儿泄漏
        if (prep.ok) void prep.cleanup().catch(() => undefined);
      }
    }
    // 新建会话跑在别名目录(或对话根)里, 是否还能复用每次现场按映射判定
    bindings.set(connectionId, payload.externalKey, sessionId);
    if (forceNew && payload.sessionId !== null) {
      // Security: staleSessionId is only used for routing repeated dispatches to
      // the same replacement session (reusesTrackedReplacement path). It never
      // grants read access — replacementOfSessionId (which enables history read)
      // is always gated by canRecoverFromRequestedSession above.
      staleTakeoverReplacements.set(laneKey, {
        staleSessionId: previousTrackedStaleSessionId ?? payload.sessionId,
        replacementSessionId: sessionId,
      });
    } else {
      staleTakeoverReplacements.delete(laneKey);
    }
    // 显式接管失效时 forceNew 已跳过旧 binding 复用；等新目录准备成功后才覆盖
    // 当前 binding 并清理旧版 namespace，避免分配失败 / 账号切换时无谓解绑。
    if (forceNew && legacyNamespace) bindings.remove(legacyNamespace, payload.externalKey);
    // 落库前的免检窗口从这里开始(见 awaitingPersist 声明处): 此刻这个 session
    // 必定建在映射内, inspect 还查不到它, 同 key 的后续消息要能认出它。记下它
    // 建在哪 —— 免检时要拿这个目录跟当时的映射再比一次。
    awaitingPersist.set(sessionId, runDir);
    // 标题带 provider 名: externalKey 约定为 `<providerId>:<渠道内标识>`,
    // 取前缀作 provider 名(如 team-slack), 比连接名(desktop 侧命名)更能
    // 说明"这条会话是谁驱动的"; 无前缀(非常规 key)时回退连接名
    const colon = payload.externalKey.indexOf(':');
    const providerName =
      payload.source?.im?.trim() || (colon > 0 ? payload.externalKey.slice(0, colon) : config.name);
    const channel = imChannelDisplayName(providerName) ?? providerName.charAt(0).toUpperCase() + providerName.slice(1);
    // Older relays sometimes supplied only a plain prompt. An enriched prompt is never title material.
    const plainPrompt = payload.prompt.trim();
    const legacyText = payload.source?.userText == null && !/^[<\[]|[\r\n]/.test(plainPrompt) ? plainPrompt : '';
    const titleText = payload.source?.userText?.trim() || legacyText;
    const context = payload.source?.teamName ||
      (payload.source?.im === 'telegram' || payload.source?.im === 'x' || payload.source?.im === 'feishu' ||
        payload.source?.im === 'discord'
        ? payload.source.channelName : null);
    const title = buildHookSessionTitle(channel, titleText, context);
    return {
      run: {
        sessionId,
        isNew: true,
        ...(replacementOfSessionId !== null ? { replacementOfSessionId } : {}),
        ...(replacementPrompt !== null ? { replacementPrompt } : {}),
        laneKind,
        workingDir: runDir,
        agentKind,
        model,
        effort,
        permissionMode,
        ...(isChat ? { workspaceKind: 'dialogue' as const } : {}),
        // 偏好按项目现在的名称存。服务端可能还带着改名前的旧名称来派发(它按名称记会话
        // 选的项目), 所以这里按目录找回现用名称, 找不到才用带来的那个。
        ...(isChat || dir === undefined
          ? effectiveWorkspace
            ? { workspaceAlias: effectiveWorkspace }
            : {}
          : { workspaceAlias: workspaceAliasFor(dir).workspaceAlias ?? (effectiveWorkspace as string) }),
        title,
        topicNaming: { initialTitle: title, channel, context },
        prompt: payload.prompt,
        attachments: payload.attachments,
        origin,
      },
      ...(cleanupWorktree ? { cleanupWorktree } : {}),
    };
  }

  function handleDispatch(
    connectionId: string,
    payload: TaskDispatchPayload,
    send: (m: HookMessage) => boolean,
    feishuCardCaller?: CardCaller,
    sendQuestionReply?: HookRunRequest['sendQuestionReply'],
  ): void {
    if (!accountActive) return;
    const admittedGeneration = accountGeneration;
    const source = payload.source === undefined ? undefined : normalizeTaskSource(payload.source);
    // Display bounding drops the newest chain entries; the review target is read first.
    const autoReviewReplyTarget = hookReplyTarget(payload.source);
    const dispatchPayload = {
      ...payload,
      ...(source === undefined ? {} : { source }),
      prompt: composeXPrompt(payload.source, payload.prompt),
    };
    sendFns.set(connectionId, send);

    // Durable terminal replay comes first: an auto-update restarts the process
    // and clears ackHistory, while the server may still redeliver a completed
    // requestId. Replaying its recorded ACK and terminal payload closes that
    // gap without invoking the runner again. The server owns requestId
    // idempotency, so replaying a persisted terminal frame is safe even when
    // the local transport had already accepted an earlier attempt.
    const rKey = ackKey(connectionId, payload.requestId);
    let terminalReplay: HookTerminalRecord | null = null;
    try {
      terminalReplay = terminalLedger?.get(connectionId, payload.requestId) ?? null;
    } catch {
      log.warn('hook terminal request lookup threw; using in-memory dedupe only');
    }
    if (terminalReplay) {
      cacheAck(connectionId, terminalReplay.ack);
      const ackDelivered = send(makeTaskAck(terminalReplay.ack));
      if (!terminalReplay.turnEnd) return;
      // 本进程仍在发布这一轮的客户端终稿: 出箱里的是不带 clientFinal 的兜底帧, 重放会让
      // 服务端提前接管。只回放 ack, 正式 turn.end 发布结束后由正常路径发出(重启后集合为空,
      // 兜底照常重放)。
      if (isPublishingClientFinal(connectionId, payload.requestId)) return;
      // 投递时效在这里也生效, 规则统一: **过线的终稿一律不再发出**, 包括 server
      // 显式重投这一支。ack 已经回放了 —— server 由此知道这个 requestId 我们受理并
      // 处理过, 不会再叫一次 Agent; 缺的只是一份它自己也已经放弃发布的终稿(服务端
      // 的放弃线同为 ≈24h, 而结果总比请求更晚, 所以它索取一份过线结果时自己的
      // outbox 早已过放弃点)。
      //
      // 这里刻意**不**给重投开豁免。豁免曾经存在过, 但它在持久记录里没有位置
      // (HookTerminalRecord 没有来源字段), 于是每加一条路径就要再传播一次 ——
      // 连续三轮 review 提的都是「豁免漏了某条路径」。统一规则把那一整类问题删掉,
      // 代价只是「已被放弃的请求拿不到终稿」, 而它本来也不会被发布。
      if (terminalDeliveryExpired(terminalReplay.completedAt, Date.now())) {
        log.warn(
          `terminal replay dropped (past delivery horizon): ${payload.requestId}; ack replayed only`,
        );
        return;
      }
      const replayRecord = terminalReplay;
      replayManagedTerminal(replayRecord, send, (restoredTurn) => {
        if (supportsDeliveryAck(connectionId)) {
          // ACK 模式的重放帧与 sendOrBuffer 同语义: 经 ACK 缓冲重发, 账本保持
          // pending 直到 turn.delivery 回执收口(handleTurnDelivery)。server 既然
          // 重投了这个 requestId, 就说明它没有该结果的持久收据。
          if (replayRecord.delivery === 'sent') {
            persistTerminalRecord({ ...replayRecord, delivery: 'pending' });
          }
          trackPendingDelivery(
            connectionId,
            makeTurnEnd(restoredTurn),
            replayRecord.completedAt,
          );
          return;
        }
        if (!ackDelivered) {
          persistTerminalRecord({ ...replayRecord, delivery: 'pending' });
          return;
        }
        if (!send(makeTurnEnd(restoredTurn))) {
          persistTerminalRecord({ ...replayRecord, delivery: 'pending' });
          return;
        }
        if (
          replayRecord.delivery === 'pending' &&
          !markTerminalSent(connectionId, payload.requestId)
        ) {
          persistTerminalRecord({ ...replayRecord, delivery: 'sent' });
        }
      });
      return;
    }

    // 幂等: 已回过 ack 的重投只回放；回 ack 前已取消的重投静默忽略。
    const replay = ackHistory.get(rKey);
    if (replay !== undefined) {
      if (replay !== null) send(makeTaskAck(replay));
      return;
    }
    // in-flight 窗口(首条还没回 ack)内的重投直接忽略 —— 首条处理完的 ack
    // 即应答; 不占位的话同 tick 重投会完整重跑(验证复现过)
    if (inflightRequests.has(rKey)) return;
    inflightRequests.add(rKey);

    const config = getConnection(connectionId);
    if (!config || !config.enabled) {
      reply(connectionId, send, rejected(payload.requestId, 'disabled'));
      return;
    }

    const admission: InflightAdmission = {
      connectionId,
      controller: new AbortController(),
      cancelled: false,
    };
    inflightAdmissions.set(rKey, admission);

    // 同 key 串行化(见 keyChains 注释) —— 定位+入队作为一个原子段执行
    serializeByKey(`${connectionId} ${payload.externalKey}`, async () => {
      let resolvedToClean: {
        sessionId: string;
        isNew: boolean;
        cleanupWorktree?: () => Promise<void>;
      } | null = null;
      const cleanupCancelledNewTarget = async () => {
        const target = resolvedToClean;
        resolvedToClean = null;
        if (!target) return;
        if (target.isNew) {
          if (bindings.get(connectionId, payload.externalKey) === target.sessionId) {
            bindings.remove(connectionId, payload.externalKey);
          }
          awaitingPersist.delete(target.sessionId);
        }
        await target.cleanupWorktree?.().catch(() => undefined);
      };
      try {
        if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
        let contextPrefix = '';
        let contextDisplayGroupPrefix = '';
        let groupMessageCount: number | undefined;
        let commitContextCursor: ContextCursorCommit | undefined;
        let contextImages: HookRunRequest['contextImages'];
        if (buildContextPrefix) {
          try {
            const assembly = await buildContextPrefix(dispatchPayload);
            if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
            contextPrefix = assembly.prefix;
            contextDisplayGroupPrefix = assembly.prefix;
            groupMessageCount = assembly.messageCount;
            commitContextCursor = assembly.commit;
            if (collectGroupHistoryImages && (assembly.imageMessages?.length ?? 0) > 0) {
              const collected = await collectGroupHistoryImages(
                dispatchPayload,
                assembly,
                () => isCurrentGeneration(admittedGeneration) && !admission.cancelled,
              ).catch((error) => {
                log.warn(
                  `official group history images failed, dispatching without them: ${String(error)}`,
                );
                return { images: [], unavailable: [] };
              });
              if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
              if (collected.images.length > 0) {
                contextImages = collected.images;
              }
              const historyMediaNote = buildHistoryMediaNote({
                provided: collected.images,
                unavailable: collected.unavailable,
              });
              if (historyMediaNote.modelText) {
                contextPrefix = `${contextPrefix}${historyMediaNote.modelText}`;
              }
              if (historyMediaNote.displayText) {
                contextDisplayGroupPrefix = contextDisplayGroupPrefix.replace(
                  '\n</group_chat_context>',
                  () => `\n${historyMediaNote.displayText}\n</group_chat_context>`,
                );
              }
            }
          } catch (error) {
            log.warn(`group context prefix failed, dispatching without it: ${String(error)}`);
          }
        }
        if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
        const resolved = await resolveTarget(
          connectionId,
          config,
          dispatchPayload,
          admittedGeneration,
          admission.controller.signal,
        );
        // Account shutdown may complete while inspect/worktree preparation is
        // awaiting.  Suppress both the stale ack and every downstream write.
        if (!isCurrentGeneration(admittedGeneration)) {
          if ('run' in resolved && resolved.cleanupWorktree) {
            await resolved.cleanupWorktree().catch(() => undefined);
          }
          return;
        }
        if ('cancelled' in resolved) return;
        if ('reject' in resolved) {
          if (admission.cancelled) return;
          inflightAdmissions.delete(rKey);
          reply(connectionId, send, rejected(payload.requestId, resolved.reject));
          log.info(
            `dispatch rejected (${resolved.reject}): conn=${connectionId} requestId=${payload.requestId}`,
          );
          return;
        }
        resolvedToClean = {
          sessionId: resolved.run.sessionId,
          isNew: resolved.run.isNew,
          cleanupWorktree: resolved.cleanupWorktree,
        };
        if (admission.cancelled) {
          await cleanupCancelledNewTarget();
          return;
        }
        const groupHistoryAccess = groupHistoryAccessForExternalKey(payload.externalKey);
        const taskBase: Omit<PendingTask, 'ack'> = {
          connectionId,
          requestId: payload.requestId,
          externalKey: payload.externalKey,
          run: {
            ...resolved.run,
            ...(contextPrefix ? { prompt: `${contextPrefix}${resolved.run.prompt}` } : {}),
            ...(contextImages?.length ? { contextImages } : {}),
            contextSnapshot: captureImContext({
              // Only the host-produced prefix is context; user text may contain
              // identical tags without becoming an attached background group.
              groupPrefix: contextDisplayGroupPrefix,
              groupMessageCount,
            }),
            ...(source ? { source } : {}),
            ...(payload.source?.userText !== undefined ? { userText: payload.source.userText } : {}),
            ...(feishuCardCaller ? { feishuCardCaller } : {}),
            ...(sendQuestionReply ? { sendQuestionReply } : {}),
            ...(autoReviewReplyTarget ? { autoReviewReplyTarget } : {}),
            ...(groupHistoryAccess ? { groupHistoryAccess } : {}),
          },
          accountGeneration: admittedGeneration,
          reopenCapable: supportsReopen(connectionId),
          ...((payload.externalKey.startsWith('telegram:group:') ||
            payload.externalKey.startsWith('telegram:topic:')) &&
          commitContextCursor
            ? { commitContextCursor }
            : {}),
          ...(resolved.cleanupWorktree ? { cleanupWorktree: resolved.cleanupWorktree } : {}),
        };
        const sessionId = resolved.run.sessionId;
        await serializeSessionAdmission(sessionId, async () => {
          if (!isCurrentGeneration(admittedGeneration)) {
            await cleanupCancelledNewTarget();
            return;
          }
          if (admission.cancelled) {
            await cleanupCancelledNewTarget();
            return;
          }
          const initialQueue = queues.get(sessionId) ?? [];
          const initiallyBusy =
            running.has(sessionId) || runner.isBusy(sessionId) || initialQueue.length > 0;
          if (initiallyBusy && initialQueue.length >= MAX_QUEUE_PER_SESSION) {
            await cleanupCancelledNewTarget();
            inflightAdmissions.delete(rKey);
            reply(connectionId, send, rejected(payload.requestId, 'invalid'));
            log.warn(`dispatch queue overflow: session=${sessionId}`);
            return;
          }

          // 排队任务只保存 commit 回调；provider 尚未受理，不得提前推进 durable cursor。
          const queue = queues.get(sessionId) ?? [];
          if (running.has(sessionId) || runner.isBusy(sessionId) || queue.length > 0) {
            const ack: TaskAckPayload = {
              requestId: payload.requestId,
              result: 'queued',
              reason: null,
              sessionId,
              queuePosition: queue.length,
            };
            const task: PendingTask = {
              ...taskBase,
              ack,
            };
            rememberSessionPrompt(sessionId, task.run.prompt);
            queue.push(task);
            queues.set(sessionId, queue);
            resolvedToClean = null;
            inflightAdmissions.delete(rKey);
            reply(connectionId, send, ack);
            // 排队也要给 👀: 用户看到的是「消息发出去了但没人理」, 分不清是在
            // 排队还是丢了。表情只在**进队列这一刻**发一次 —— 出队启动走的是
            // startExecution, 那里不再补发, 否则同一条消息会被打两次。
            ackReactions.onAccepted(ackTaskOf(task), send);
            // 排队时目标 session 可能是 desktop 侧用户手动在跑(runner.isBusy),
            // 没有本模块的收口点 —— 轮询兜底: 空闲即 drain
            if (!running.has(sessionId)) scheduleDrainPoll(sessionId);
            return;
          }

          running.add(sessionId);
          const ack: TaskAckPayload = {
            requestId: payload.requestId,
            result: 'accepted',
            reason: null,
            sessionId,
            queuePosition: null,
          };
          const task: PendingTask = { ...taskBase, ack };
          rememberSessionPrompt(sessionId, task.run.prompt);
          resolvedToClean = null;
          inflightAdmissions.delete(rKey);
          reply(connectionId, send, ack);
          ackReactions.onAccepted(ackTaskOf(task), send);
          startExecution(task);
        });
      } catch (err) {
        await cleanupCancelledNewTarget();
        if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
        log.warn(`handleDispatch failed: ${err instanceof Error ? err.message : String(err)}`);
        inflightAdmissions.delete(rKey);
        reply(connectionId, send, rejected(payload.requestId, 'invalid'));
      } finally {
        if (inflightAdmissions.get(rKey) === admission) {
          inflightAdmissions.delete(rKey);
        }
        inflightRequests.delete(rKey);
      }
    });
  }

  /** 用户手动 turn 占用 session 时的排队兜底: 定时探测空闲后 drain。 */
  const drainPolls = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleDrainPoll(sessionId: string): void {
    if (drainPolls.has(sessionId)) return;
    const timer = setTimeout(() => {
      drainPolls.delete(sessionId);
      if (running.has(sessionId)) return; // 本模块正在跑, 收口时自然 drain
      if (runner.isBusy(sessionId)) {
        scheduleDrainPoll(sessionId);
        return;
      }
      const queue = queues.get(sessionId);
      const next = queue?.shift();
      if (!queue || queue.length === 0) queues.delete(sessionId);
      if (next) {
        running.add(sessionId);
        startExecution(next);
        // execute 收口自己会继续 drain
      }
    }, 2000);
    timer.unref?.();
    drainPolls.set(sessionId, timer);
  }

  return {
    hasBoundFeishuTask(connectionId, sessionId) {
      return !!bindings.findBySession?.(sessionId).some(row => row.connectionId === connectionId);
    },
    boundFeishuConversation(connectionId, sessionId, dir, link) {
      if (!accountActive) return;
      const matches = bindings.findBySession?.(sessionId, true).filter(row => row.connectionId === connectionId) ?? [];
      if (matches.length !== 1) return;
      const key = matches[0].externalKey;
      const config = getConnection(connectionId);
      if (!config?.enabled) return;
      if (config.companionBotId) {
        // A scheduled run can be the first activity after restart. Verify the durable lane link.
        if (link?.botId !== config.companionBotId || link.routeKey !== officialCompanionLane('feishu', key).routeKey) return;
      } else if (link || !dirStillAllowed(connectionId, dir, sessionId)) return;
      const generation = matches[0].generation;
      if (generation !== undefined) return { key, generation };
    },
    handleDispatch,
    activateAccount() {
      if (accountActive) return;
      if (accountDeactivation !== null) {
        const requestedGeneration = accountGeneration;
        void accountDeactivation.then(() => {
          if (requestedGeneration === accountGeneration) accountActive = true;
        });
        return;
      }
      accountActive = true;
    },
    async deactivateAccount() {
      backgroundResults.clear();
      // Invalidate a deferred activation on every close request, including a
      // duplicate request that arrives while the physical drain is running.
      const wasActive = accountActive;
      accountActive = false;
      accountGeneration += 1;
      clearRecoveryDeliveries();
      closeTelegramTurnOps();
      if (accountDeactivation !== null) {
        await accountDeactivation;
        return;
      }
      if (!wasActive) return;

      for (const timer of drainPolls.values()) clearTimeout(timer);
      drainPolls.clear();
      for (const admission of pendingGroupAdmissions.values()) {
        if (admission.accepted || admission.cancelled) continue;
        admission.cancelled = true;
        finishTaskAsCancelled(admission.task);
      }
      // 只收口本 PR 新增的“携带群上下文 commit”任务；Slack/X 普通队列保持
      // 既有账号 teardown 语义。终态必须在 sendFns / delivery buffer 清理前落下。
      for (const queue of queues.values()) {
        for (const task of queue) {
          if (task.commitContextCursor) finishTaskAsCancelled(task);
        }
      }
      // 👀 的欠账要在 sendFns 清理**之前**结: 运行中的任务会因账号代次失效
      // 跳过 onFinished, 排队任务被直接清 —— 直接 reset 会把它们的消息永远留在
      // 处理中。
      ackReactions.onAccountTeardown((cid) => sendFns.get(cid));
      queues.clear();
      sendFns.clear();
      pendingTurnEnds.clear();
      for (const key of [...pendingDeliveryTurnEnds.keys()]) clearPendingDelivery(key);
      // 能力快照按连接存, 而连接身份含账号指纹 —— 换账号后旧条目永远不会再被
      // 命中, 但留着会让 supportsReopen 对"同名连接"给出上一个账号的答案。
      serverFeatures.clear();
      xMediaRelay.failAll();
      for (const admission of inflightAdmissions.values()) {
        admission.cancelled = true;
        admission.controller.abort(new Error('hook account deactivated'));
      }
      for (const entry of runningByRequest.values()) {
        entry.relayAbort?.abort();
        entry.cancelAbort?.abort();
      }
      // ack 的待补发与可回落表随账号走 —— 换账号后它们指向的连接与消息都不再
      // 属于当前用户, 留着既补不出去也是一份只涨不落的内存。
      ackReactions.reset();
      // 续跑记账与在观察的续跑轮都属于上一个账号, 一并清掉(记账里带
      // accountGeneration 只是第二道防线, 表本身不该跨账号留存)。
      for (const sessionId of [...activeContinuations.keys()]) {
        dropContinuation(sessionId, { silent: true, remember: false });
      }
      pendingReopens.clear();

      const drain = (async (): Promise<void> => {
        const aborts: Promise<void>[] = [];
        if (abortSession) {
          for (const { sessionId } of runningByRequest.values()) {
            aborts.push(
              abortSession(sessionId).catch((err) => {
                log.warn(
                  `account-boundary abort failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
              }),
            );
          }
        }
        await Promise.allSettled(aborts);
        await Promise.allSettled([...keyChains.values(), ...sessionAdmissionChains.values()]);
        await Promise.allSettled([...executing]);

        ackHistory.clear();
        inflightRequests.clear();
        inflightAdmissions.clear();
        running.clear();
        runningByRequest.clear();
        pendingGroupAdmissions.clear();
        cancelRequested.clear();
        // 切账号时 execute() 会在代际检查处提前 return, 走不到收口那行删除 ——
        // 不在这里清的话, 每次切账号都永久留下一条 sessionId + 完整工作目录路径
        // (PR #733 review 指出)。这些会话属于上一个账号, 新账号下本就不该免检。
        awaitingPersist.clear();
        companionTargets.clear();
        staleTakeoverReplacements.clear();
        latestPromptBySession.clear();
        keyChains.clear();
        sessionAdmissionChains.clear();
      })();
      accountDeactivation = drain.finally(() => {
        accountDeactivation = null;
      });
      await accountDeactivation;
    },
    handleSessionArchive(connectionId, externalKey) {
      if (!accountActive) return;
      const admittedGeneration = accountGeneration;
      // 与 dispatch 同 key 串行: 避免在途 resolveTarget(即将落绑定建会话)与
      // 归档并发穿插 —— 归档排在其后, 能看到刚落下的绑定。
      serializeByKey(`${connectionId} ${externalKey}`, async () => {
        if (!isCurrentGeneration(admittedGeneration)) return;
        staleTakeoverReplacements.delete(bindingKey(connectionId, externalKey));
        /**
         * 这个会话此刻还归远端管吗 —— 归档同样要过工作目录映射这道边界。
         * 会话已被移出映射(或映射被改/删)时, 远端的 `/new` 不该还能归档它并
         * 触发 worktree 清理: 那是对一个它已无权驱动的本地会话动手
         * (PR #733 review 指出)。
         */
        const stillOurs = async (sessionId: string): Promise<boolean> => {
          const info = await runner.inspect(sessionId);
          if (!isCurrentGeneration(admittedGeneration)) return false;
          // 查得到就以它为准。**只有**真的查不到(会话刚建、还没落库)才退回
          // awaitingPersist 里记的那个目录 —— 该表在整轮 turn 结束前都留着, 拿它
          // 当捷径会让"已落库、随后被移出映射"的会话绕过这道闸
          // (PR #733 review 指出)。
          if (info === null) {
            const pendingDir = awaitingPersist.get(sessionId);
            return pendingDir !== undefined && dirStillAllowed(connectionId, pendingDir, sessionId);
          }
          return (
            info.usable === true &&
            (!info.companionOwned || companionTargets.has(sessionId)) &&
            info.workingDir !== null &&
            dirStillAllowed(connectionId, info.workingDir, sessionId)
          );
        };
        let bindingNamespace = connectionId;
        let bound = bindings.get(connectionId, externalKey);
        if (!bound && connectionId.endsWith(':slack')) {
          const legacyBound = bindings.get('slack', externalKey);
          if (legacyBound) {
            // `/new` can be the first post-upgrade event, before dispatch had
            // a chance to migrate the v1 mapping. Only act on that mapping
            // after proving it belongs to the current account DB and remains
            // inside today's workspace/dialogue allowlist.
            if (await stillOurs(legacyBound)) {
              bound = legacyBound;
              bindingNamespace = 'slack';
            } else {
              if (!isCurrentGeneration(admittedGeneration)) return;
              bindings.remove('slack', externalKey);
            }
          }
        }
        if (!bound) return; // 该 key 从没建过会话(或已归档清理过), 幂等 no-op
        // 当前命名空间的绑定过同一道闸: 通不过就只丢绑定(下条消息本就会重开
        // 会话), 但不动那个已越界的本地会话。
        const authorized = bindingNamespace === 'slack' || (await stillOurs(bound));
        if (!isCurrentGeneration(admittedGeneration)) return;
        bindings.remove(bindingNamespace, externalKey);
        if (!authorized) {
          log.info(
            `hook archive skipped for ${externalKey}: session ${bound} is no longer inside the workspace map`,
          );
          return;
        }
        if (!archiveSessionRow) return;
        try {
          await archiveSessionRow(bound);
          log.info(`hook session ${bound} archived`);
        } catch (err) {
          // 典型: 会话行尚未建成(任务在跑)或已被删 —— 只记日志, 不回推错误
          log.warn(
            `archive hook session ${bound} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    },
    async createSession(connectionId, request) {
      if (!accountActive) throw new Error('hook account is disabled');
      if (request.externalKey === request.previousExternalKey) {
        throw new Error('new task external key must advance');
      }
      const admittedGeneration = accountGeneration;
      const config = getConnection(connectionId);
      if (!config?.enabled) throw new Error('hook connection is disabled');
      const source = request.source === undefined ? undefined : normalizeTaskSource(request.source);
      let createdSessionId: string | null = null;
      const createAndRetire = async (): Promise<void> => {
        await serializeByKey(`${connectionId} ${request.previousExternalKey}`, async () => {
          await serializeByKey(`${connectionId} ${request.externalKey}`, async () => {
            if (!isCurrentGeneration(admittedGeneration)) {
              throw new Error('hook account changed while creating the task');
            }
            const resolved = await resolveTarget(
              connectionId,
              config,
              {
                requestId: randomUUID(),
                externalKey: request.externalKey,
                workspace: request.workspace,
                sessionId: null,
                prompt: '',
                ...(request.options ? { options: request.options } : {}),
                ...(source ? { source } : {}),
              },
              admittedGeneration,
            );
            if ('cancelled' in resolved) {
              throw new Error('session creation cancelled');
            }
            if ('reject' in resolved) {
              throw new Error(`session creation rejected: ${resolved.reject}`);
            }
            if (resolved.run.isNew) {
              const outcome = await runner.run({
                ...resolved.run,
                createOnly: true,
                ...(source ? { source } : {}),
              });
              if (outcome.status !== 'ok') {
                bindings.remove(connectionId, request.externalKey);
                awaitingPersist.delete(resolved.run.sessionId);
                await resolved.cleanupWorktree?.().catch(() => undefined);
                throw new Error(outcome.errorMessage || 'failed to create task');
              }
              awaitingPersist.delete(resolved.run.sessionId);
            }
            // A newer Telegram update may already have materialized this same
            // generation while `/new` was waiting on the desktop. Reuse that
            // task instead of creating a second one for the same external key.
            createdSessionId = resolved.run.sessionId;
          });

          // The new binding is live before the old one is retired. A failure to
          // archive history must never route subsequent messages back to it.
          const previous = bindings.get(connectionId, request.previousExternalKey);
          bindings.remove(connectionId, request.previousExternalKey);
          staleTakeoverReplacements.delete(bindingKey(connectionId, request.previousExternalKey));
          if (previous && previous !== createdSessionId && archiveSessionRow) {
            const info = await runner.inspect(previous);
            if (
              isCurrentGeneration(admittedGeneration) &&
              info?.usable === true &&
              (!info.companionOwned || companionTargets.has(previous)) &&
              info.workingDir !== null &&
              dirStillAllowed(connectionId, info.workingDir, previous)
            ) {
              await archiveSessionRow(previous).catch((err) => {
                log.warn(
                  `archive previous hook session ${previous} failed after /new: ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          }
        });
      };
      await createAndRetire();
      if (!createdSessionId) throw new Error('task was not created');
      return { sessionId: createdSessionId };
    },
    handleInteractionDecision(connectionId, payload) {
      if (!accountActive) return;
      const question = questionActions.get(payload.interactionId);
      if (question) {
        // 问题卡按钮回流: 归属不符或按钮已过时只记原因, 不报错 —— 用户看到「已收到」却没有反应时靠它排查。
        if (question.connectionId !== connectionId || question.requestId !== payload.requestId) {
          log.info(`question answer for ${payload.interactionId} ignored: other connection or request`);
        } else if (!isCurrentGeneration(question.generation)) {
          log.info(`question answer for ${payload.interactionId} ignored: account changed`);
        } else {
          void question.click(payload.buttonId, payload.answerText).then(
            (accepted) => {
              if (!accepted) log.info(`question answer for ${payload.interactionId} not applied: stale button or incomplete answers`);
            },
            () => log.warn(`question card update failed for ${payload.interactionId}`),
          );
        }
        return;
      }
      // 归属校验: requestId 必须是本连接正在执行的任务(排队中的任务不可能有
      // 未决交互 —— 交互只在 turn 执行期产生)
      const runningEntry = runningByRequest.get(ackKey(connectionId, payload.requestId));
      if (runningEntry === undefined || runningEntry.connectionId !== connectionId) {
        log.info(
          `interaction.decision for unknown/foreign requestId ${payload.requestId}, ignored`,
        );
        return;
      }
      if (!resolveInteraction) {
        log.warn('interaction.decision ignored (no resolveInteraction wired)');
        return;
      }
      const resolved = resolveInteraction(payload.interactionId, payload.buttonId);
      log.info(
        `interaction.decision ${payload.interactionId} button=${payload.buttonId} resolved=${resolved}`,
      );
    },
    handleXMediaResult(connectionId, payload) {
      if (accountActive) xMediaRelay.handleResult(connectionId, payload);
    },
    handleTurnDelivery(connectionId, payload) {
      if (!accountActive) return;
      const key = ackKey(connectionId, payload.requestId);
      clearPendingDelivery(key);
      // 任一回执都表示 server 已持久接管: 账本从 pending 收口为 sent, 重启后
      // 不再补发。标记失败时保持 pending, 由重连补发 + server 收据幂等兜底。
      if (terminalLedger) markTerminalSent(connectionId, payload.requestId);
      if (payload.state === 'retrying') {
        log.warn(
          `turn.end accepted; X publish retrying: requestId=${payload.requestId} attempt=${payload.attempt} retryAt=${payload.retryAt ?? 'unknown'} code=${payload.error?.code ?? 'unknown'}`,
        );
        return;
      }
      if (payload.state === 'failed') {
        log.warn(
          `turn.end delivery failed: requestId=${payload.requestId} attempt=${payload.attempt} code=${payload.error?.code ?? 'unknown'}`,
        );
        return;
      }
      log.info(
        `turn.end delivery ${payload.state}: requestId=${payload.requestId} attempt=${payload.attempt}`,
      );
    },
    cancel(connectionId, requestId) {
      if (!accountActive) return;
      // 1) 排队中的: 从队列摘除, 立即回 cancelled(任务从未开始)
      for (const [sessionId, queue] of queues) {
        const idx = queue.findIndex(
          (t) => t.requestId === requestId && t.connectionId === connectionId,
        );
        if (idx >= 0) {
          const [task] = queue.splice(idx, 1);
          if (queue.length === 0) queues.delete(sessionId);
          finishTaskAsCancelled(task);
          log.info(`hook task ${requestId} cancelled while queued`);
          return;
        }
      }
      // 2) 执行中的: 标记取消 + abort session, execute 收口时改写为 cancelled
      const requestKey = ackKey(connectionId, requestId);
      const runningEntry = runningByRequest.get(requestKey);
      // 归属校验: 只有派发该任务的连接才能取消它(多连接并存时的授权边界)
      if (runningEntry !== undefined && runningEntry.connectionId === connectionId) {
        const sessionId = runningEntry.sessionId;
        cancelRequested.add(requestKey);
        runningEntry.relayAbort?.abort();
        runningEntry.cancelAbort?.abort();
        log.info(`hook task ${requestId} cancel requested (stopping session ${sessionId})`);
        // 渠道里的 /stop 是用户明确喊停: 与桌面 Stop 同一套清理, 不只是 abort ——
        // 否则已排期的自动续跑会在喊停后原地复活, 进行中的 Goal 也会接着跑。
        const stop = stopSessionExplicitly ?? abortSession;
        if (stop) {
          void stop(sessionId).catch((err) => {
            log.warn(
              `hook stop failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
        return;
      }
      // 3) 预备中的(拉群上下文 / resolveTarget / 预建 worktree 尚未回 ack):
      //    立即标记取消并 abort signal, 中止卡住的 worktree 预建、释放 worktreeChain,
      //    并防止该请求在慢操作结束后原地复活启动会话。
      const admission = inflightAdmissions.get(requestKey);
      if (admission !== undefined && admission.connectionId === connectionId) {
        admission.cancelled = true;
        rememberAck(requestKey, null);
        admission.controller.abort(new Error('hook task cancelled'));
        log.info(`hook task ${requestId} cancelled while preparing`);
        return;
      }
      // 4) 未知 / 已收口: 静默(server 侧幂等)
      log.info(`hook cancel for unknown/finished requestId ${requestId}, ignored`);
    },
    onDisconnected(connectionId) {
      sendFns.delete(connectionId);
      xMediaRelay.failConnection(connectionId);
      for (const entry of runningByRequest.values()) {
        // Agent 尚未产出视频时的短暂断连，不应取消重连后的首个上传。
        if (entry.connectionId === connectionId && entry.relayInFlight) entry.relayAbort?.abort();
      }
      // 在等的进度回执不会再来: 立刻按"回执未知"收口(send 下一窗口原 opId 重发)。
      telegramOpRouter.failConnection(connectionId);
      for (const pending of pendingDeliveryTurnEnds.values()) {
        if (pending.connectionId !== connectionId || pending.timer === null) continue;
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      // 断连是续跑回流的终局(协议阶段 18): server 此刻会收口那条消息并解绑这一轮
      // 的 requestId。观察器若活到重连后, 它的 progress / turn.end 会带着那个已被
      // 解绑的 id 发到新 socket(dispatchId 在重连间稳定, 所以真的发得出去), 被当
      // 未知 id 丢弃; 更糟的是 error 收口还会把这个 stale id 登记成下一轮的
      // reopenOf。所以在这里就撤掉, 与"turn.end 直发不缓存"同一个决定。
      for (const [sessionId, watching] of [...activeContinuations]) {
        // 连接已断: server 那边已孤儿收口并解绑 requestId, 迟到的帧只会被丢弃。
        if (watching.connectionId === connectionId) {
          dropContinuation(sessionId, { silent: true, remember: false });
        }
      }
      // 能力集只在握手时才权威。断连后不清会留下"上一次连上的那个 server 实例"
      // 的快照: 滚动发布时重连可能落到不宣告 turn.reopen 的老实例上, 而在
      // onConnected 重设之前, supportsReopen 会按旧快照放行发帧。
      serverFeatures.delete(connectionId);
    },
    dispose() {
      mediaDisposed = true;
      if (mediaCleanupTimer) clearInterval(mediaCleanupTimer);
      backgroundResults.clear();
      unsubscribeBackgroundResults?.();
      clearRecoveryDeliveries();
      closeTelegramTurnOps();
      unsubscribeUiContinuation?.();
      unsubscribeUiIntervention?.();
      unsubscribeUiTurnDispatching?.();
      unsubscribeUiTurnUndispatched?.();
      pendingClaims.clear();
      for (const sessionId of [...activeContinuations.keys()]) {
        dropContinuation(sessionId, { silent: true, remember: false });
      }
      pendingReopens.clear();
      staleTakeoverReplacements.clear();
      latestPromptBySession.clear();
      serverFeatures.clear();
      xMediaRelay.failAll();
      for (const admission of inflightAdmissions.values()) {
        admission.cancelled = true;
        admission.controller.abort(new Error('hook dispatcher disposed'));
      }
      inflightAdmissions.clear();
      for (const entry of runningByRequest.values()) {
        entry.relayAbort?.abort();
        entry.cancelAbort?.abort();
      }
      sendFns.clear();
      pendingTurnEnds.clear();
      for (const key of [...pendingDeliveryTurnEnds.keys()]) clearPendingDelivery(key);
    },
    onMessageOpResult(payload: MessageOpResultPayload) {
      // 进度操作的回执(含等待方已超时让位后的迟到回执)只归进度载体, 不落到
      // 表情的失败日志里。
      if (telegramOpRouter.settle(payload) || isTelegramTurnOpId(payload.opId)) return;
      recoveryDeliveries.get(payload.opId)?.(payload.ok);
      // 带上按连接取发送函数的钩子: 群限制了可用表情时要用基础款回落一次,
      // 而该发到哪条连接由 ackReactions 自己记的 task 决定。
      ackReactions.onResult(payload, (connectionId) => sendFns.get(connectionId));
    },
    setEmojiReactionsMode(mode: TelegramEmojiReactions | null) {
      emojiReactionsMode = mode;
    },
    settleAckReactions() {
      ackReactions.onAccountTeardown((cid) => sendFns.get(cid));
    },
    onConnected(connectionId, send, features) {
      if (!accountActive) return;
      // 能力集以最新一次握手为准: 滚动发布时重连可能落到另一版本的实例上,
      // 老实例不宣告 turn.reopen 时必须立刻停用回流, 不能拿上一次的快照发帧。
      serverFeatures.set(connectionId, features ? [...features] : []);
      sendFns.set(connectionId, send);
      // 官方 Telegram 命令菜单以本端注册表为准: 每次握手都重发一次(服务端只存内存,
      // 重启后到本端重连前用它自己的默认菜单), 文案跟着桌面端版本走。
      if (telegramCommandMenus && features?.includes(HOOK_FEATURE_TELEGRAM_COMMANDS)) {
        try {
          send(makeProviderCommandsSet({ provider: 'telegram', menus: telegramCommandMenus() }));
        } catch (err) {
          log.warn(
            `telegram command menu not sent: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      // 断线时没送出去的终态表情在这里补 —— 否则那条消息永远挂着 👀。
      // opId 由 requestId 派生, 服务端按它去重, 补发不会打出第二个。
      ackReactions.onReconnected(connectionId, send);
      const deliveryAck = supportsDeliveryAck(connectionId);
      // ACK 缓冲有**两个**消费分支: 下面的 ACK 重放走 sendPendingDelivery(自带
      // 时效守卫), 能力降级回落则直接 send()。所以时效在**入口**一次性收口, 而不是
      // 在每个分支各加一道判据 —— 后者漏过的正是降级这一支, 而且以后再多一个消费
      // 分支还会再漏一次。清在这里, 后面无论谁取帧都取不到过线的我方主动条目。
      for (const [key, pending] of [...pendingDeliveryTurnEnds]) {
        if (pending.connectionId !== connectionId) continue;
        if (!terminalDeliveryExpired(pending.completedAt, Date.now())) continue;
        log.warn(
          `ACK buffer entry dropped (past delivery horizon): ${pending.message.payload.requestId}`,
        );
        clearPendingDelivery(key);
      }
      for (const [key, pending] of [...pendingDeliveryTurnEnds]) {
        if (pending.connectionId !== connectionId) continue;
        if (deliveryAck) {
          sendPendingDelivery(key, pending, send);
          continue;
        }
        // 同 socket 能力降级(refreshHello/welcome 重新协商为无 ACK)不经过
        // onDisconnected, ACK 世代武装的退避 timer 可能仍在计时; 若下面这次
        // 回落发送恰好失败, 到点的 timer 会向永远不回 turn.delivery 的老
        // server 无限重放。进入无 ACK 世界先无条件缴械。
        if (pending.timer) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        if (send(pending.message)) {
          // 滚动发布回落到老 server：按历史 fire-and-forget 语义收口。
          clearPendingDelivery(key);
        }
      }
      const buf = pendingTurnEnds.get(connectionId);
      const flushedRequestIds = new Set<string>();
      if (buf?.length) {
        // 当前进程的完整帧优先(可能带附件); 发送失败时保留剩余项。
        // 新 server 转入 ACK 缓冲重放, 老 server 沿用 fire-and-forget。
        while (buf.length > 0) {
          const pending = buf[0];
          // 与持久出箱同一条时效判据: 过线的结果不再主动补发。少了这一条, 一个
          // 长期不重启的进程会在重连瞬间把隔日回复一起吐出去 —— 而重启过的进程
          // 不会, 同一件事有两种行为。
          if (terminalDeliveryExpired(pending.completedAt, Date.now())) {
            log.warn(
              `buffered turn.end dropped (past delivery horizon): ${pending.terminal.requestId}`,
            );
            buf.shift();
            flushedRequestIds.add(pending.terminal.requestId);
            continue;
          }
          if (deliveryAck) {
            // 账本保持 pending, 收到 turn.delivery 回执才收口(见 handleTurnDelivery)。
            trackPendingDelivery(connectionId, pending.message, pending.completedAt);
          } else {
            if (!send(pending.message)) return;
            if (!markTerminalSent(connectionId, pending.terminal.requestId)) {
              persistTerminalRecord({
                ...pending.terminal,
                delivery: 'sent',
                completedAt: pending.completedAt,
              });
            }
          }
          buf.shift();
          flushedRequestIds.add(pending.terminal.requestId);
        }
        pendingTurnEnds.delete(connectionId);
      }
      let durablePending: HookTerminalRecord[] = [];
      try {
        durablePending = terminalLedger?.listPending(connectionId) ?? [];
      } catch {
        log.warn('hook durable turn.end outbox lookup threw; waiting for request replay');
      }
      for (const pending of durablePending) {
        // The full in-memory frame was already accepted above. If updating the
        // ledger failed, do not immediately duplicate it with the text-only
        // durable frame during the same reconnect attempt.
        if (flushedRequestIds.has(pending.requestId)) continue;
        if (!pending.turnEnd) continue;
        // 本进程正在发布客户端终稿: 兜底帧留给崩溃重启, 发布结束后由正常路径发送。
        if (isPublishingClientFinal(connectionId, pending.requestId)) continue;
        let transportFailed = false;
        replayManagedTerminal(pending, send, (restoredTurn) => {
          if (supportsDeliveryAck(connectionId)) {
            // 已在 ACK 缓冲中的条目由本函数开头的循环重放, 不再用文本帧重复补发。
            if (pendingDeliveryTurnEnds.has(ackKey(connectionId, pending.requestId))) return;
            trackPendingDelivery(connectionId, makeTurnEnd(restoredTurn), pending.completedAt);
            return;
          }
          if (!send(makeTurnEnd(restoredTurn))) { transportFailed = true; return; }
          if (!markTerminalSent(connectionId, pending.requestId)) {
            persistTerminalRecord({ ...pending, delivery: 'sent' });
          }
        });
        if (transportFailed) return;
      }
    },
  };
}
