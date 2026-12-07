/**
 * main/im/shared/turnRunner.ts
 * ---------------------------------------------------------------------------
 * IM 渠道无关的 agent turn 编排(原 im/feishu/runAgentTurn.ts 工厂化)。
 * Per (botContextId, userId):
 *
 *   1. find / create 渠道 session row (sessionRepo)
 *   2. ensure the in-process Maker session exists (maker.createSession reuses
 *      by id if storage row exists)
 *   3. attach event listener (per-session, once) → routes text events to
 *      the active turn's StreamingTextHandle
 *   4. attach interaction listener (per-session, once) → builds card via
 *      cardBuilders, sends via im.sendInteractiveCard, awaits via
 *      pendingInteractions, returns InteractionDecision
 *   5. push the user message via session.send
 *
 * Turn 路由：一个 in-process session 只有一条事件流。queue[0] 是已经 dispatch
 * 的 active turn；done/error 到达后 shift。
 *
 * 消息排队：turn 进行中（本 session 的本渠道 turn 未收口 / 接管模式下 desktop
 * 侧发起的 turn 正在跑）收到的新消息进 sendQueue 排队，当前 turn done/error 后
 * 按 FIFO 自动 dispatch —— 不再以 SESSION_RUNNING pre-dispatch failure 报错打回。
 * desktop 侧 turn 的 done/error 在本渠道这边没有对应 TurnState（stray event），
 * 同样被当作"session 空闲"信号触发派发。SESSION_RUNNING 竞态（pre-check 时
 * idle、send 时另一端恰好抢先开 turn）退回队首，等下一个 done 或 retry timer。
 *
 * 工厂化说明: createTurnRunner(adapter, repo, cards) 闭包持有 per-channel 的
 * sessionStates / wiringInFlight — 两个渠道接管同一个 desktop session 时各自
 * 维护自己的事件钩子状态, 互不干扰(与 desktop+feishu 并存的 multi-listener
 * 语义一致)。
 */

import { getImMaker as getMaker, listImProviders, readImRuntimePorts } from './runtimePorts.js';
import { refineCreatedTaskTitle } from '../../maker-ipc/createdTaskTitles.js';
import { captureChannelAccount } from './openChannelSession';
import { beginTemporaryImPermission } from './temporaryTurnPermission';
import { imText } from './imText';
import { taskMoveImNotice } from './taskMoveNotice.js';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { getSessionRuntimeStartOverride } from '../../maker-ipc/sessionRuntimeControl';
import { BOT_INACTIVE_INPUT_MESSAGE } from '../../maker-ipc/botSessionInputGuard';
import {
  createLocalImSource,
  imChannelDisplayName,
  type ImContextSnapshot,
  type ImMessageOrigin,
} from '../../../shared/imMessageSource';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isImAccountScopeClosedError } from '../accountBoundary';
import { bindRuntimeRecoveryNotice } from './runtimeRecoveryNotice';
import { presentImQuestion, IM_QUESTION_TIMEOUT_MS } from './questionPresentation';
import { bindInputHandoffChannelNotice } from './inputHandoffChannelNotice';
import { isImSubagentEvent } from './agentEventScope';
import { isExpiredPermissionDecision, type SharedPermission } from '../../maker-ipc/sharedPermission';
import { permissionExpiredText, presentSharedPermissionCard } from './permissionPresentation';
import { describeInteractionSource } from './interactionSource';
import { hasSessionPermissionUpdates } from '@cindy/maker-core';

/**
 * 群里的授权卡改投宿主私聊时, 加在卡片正文顶部的说明。
 *
 * 放在这一层(desktop main)而不是 @cindy/im: 传输层没有 locale、也不该持有产品措辞。
 * 与个人 bot 其它控制文案同口径, 跟随界面语言, 发送时现取。
 */
function groupApprovalOwnerDmOptions(sourceMessageId?: string) {
  return {
    deliverToOwnerDm: true,
    ownerDmNote: imText('imBot.text.shared.turn.groupApprovalOwnerDm'),
    ...(sourceMessageId !== undefined ? { ownerDmSourceMessageId: sourceMessageId } : {}),
  };
}

import { eq } from 'drizzle-orm';
import {
  isProductTurnDoneEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import { isCredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch';
import {
  sanitizeSendOutcomeError,
  toDesktopSessionDispatchOutcome,
  type SanitizedSendOutcomeError,
} from '../../maker-host/send-outcome';
import { getDbClient } from '../../localDb/client/current';
import { sessions as sessionsTable } from '../../localDb/schema';
import { getSessionProvider, hydrateSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store';
import { setSessionEffort, setSessionFastMode } from '../../maker-host/session-effort-store';
import { hasCustomProviderKey } from '../../maker-host/provider-route';
import { createLogger } from '../../logger';
import { beginHeadlessGhostSetupTurn } from '../../mcp-integrations/ghostSetupInteractionSurface.js';

import {
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  createSessionUnavailableError,
  isTerminalAgentErrorEvent,
  MAIN_OWNED_SEND_CONTEXT,
  SessionCreationCleanupPendingError,
  TurnPermissionPolicyUnsupportedError,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import type {
  AgentEvent,
  AgentKind,
  AutoReviewUserIntent,
  EngineKind,
  InteractionDecision,
  InteractionRequest,
  PermissionMode,
  PermissionModeDescriptor,
  Session as MakerSession,
  TurnPermissionPolicy,
  UserMessage,
} from '@cindy/maker-core';
import type {
  IMAttachment,
  IMMessageEvent,
  InteractiveCardSpec,
  StreamingProcessRecord,
  StreamingTextHandle,
} from '@cindy/im';
import { transformXdtRefs } from '@cindy/im';
import type { AutoReviewUserReferences } from '@cindy/maker-shared/auto-review-intent';

import { readImPluginEngine } from './pluginEngineCatalog';
import { getModelGroupStartBridge } from '../../model-groups/startBridge.js';
import { imAutoReviewReferences } from './autoReviewReferences';
import { buildPersistedUserContent } from '../messagePersistenceCore';
import {
  restoreAutoReviewUserIntent,
  type AutoReviewHistory,
} from '../../maker-ipc/autoReviewUserIntent';
import { bindingStore } from '../binding';
import { buildImUserMessage } from './inboundMessage';
import { buildImChannelNote, type ImChannelNoteSource } from './channelNote';
import { clearPendingTurnChangeSets } from '../../turn-change-set/store';
import {
  beginInteractionRoute,
  type InteractionRouteLease,
} from '../../maker-ipc/interactionRouter';
import { beginGroupHistoryAccess, type GroupHistoryAccessScope } from './groupHistoryAccess';
import { beginTelegramReplyMediaScope, beginChannelToolScope, readChannelToolScope, type ChannelToolScope } from './channelToolScope';
import { prependHandoffToUserMessage, prependNoteToWireUserMessage } from '../../maker-ipc/agentHandoff';
import { buildPlanReconcileNote, summarizeOpenPlan } from '../../maker-ipc/planReconcile';
import { peekGoalInactiveNote } from '../../goal-host/inactiveNote';
import { isSilencedTurnEvent } from '../../maker-ipc/turnNotificationState';
import { captureImAccountGeneration, isImAccountGenerationCurrent } from '../accountBoundary';
import { telegramQuestionOrigin } from '../../maker-ipc/telegramQuestionReply.js';
import { isRelayedChannelTurnSource, type ChannelTurnSource } from '../../maker-ipc/channelTurnSignal';
import { listMessagesForAgentHandoff } from '../../localDb/agentHandoffHistory.js';
import {
  cancelPending,
  registerPending,
  registerPendingExternal,
  rejectAllPending,
} from './pendingInteractions';
import { checkChannelDestructiveToolCall, withGuestMemoryConfirmation } from './channelToolPolicy';
import {
  isSharedChannelTurn,
  noteSharedChannelSession,
  sharedSessionCarriesAccountIndex,
} from './channelSessionLanes';
import {
  hasAuthForImRoute,
  checkImRouteAuthDetailed,
  listProvidersForAuth,
  type ImAuthRouteStatus,
  type ImAuthCheckDeps,
} from './authCheck';
import {
  FBOT_DRAFT_TITLE,
  FBOT_TITLE_PREFIX,
  generateAndPersistFbotTitle,
  persistChannelSourceTitle,
} from './fbotTitle';
import { materializeLocalMarkdownImageRefs, materializeLocalMarkdownImages } from './localMarkdownImages';
import {
  EXTERNAL_IM_RENDER_CAPABILITIES,
  projectOutboundImText,
} from './outboundRichAnswer';
import {
  applyStatusTokenRate,
  buildActivityRecord,
  clearRunningIndicators,
  createTurnActivity,
  markActivityWriting,
  pushToolStep,
  renderActivity,
  setActivityNotice,
  setActivityTokenRate,
  tokenRateFromStatus,
  type TurnActivityState,
} from './turnActivity';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import {
  isQuotaExhaustionFailure,
  isRemoteAgentFailure,
  openAiSubscriptionReconnectNotice,
  subscriptionAccountErrorNotice,
  countsAsInTurnOverloadRetry,
  remoteAgentFailureLogReason,
  terminalErrorText,
  turnRetryNotice,
  type QuotaFailureNoticeOptions,
} from './turnRetryNotice';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import {
  decideChannelFallbackRecovery,
  formatChannelRecoveryNotice,
  formatChannelSourceSwitchNotice,
  isChannelFallbackCandidateError,
  isChannelOverloadError,
  isChannelOverloadRetryable,
  isPreDispatchAccountSwitchError,
  isPreDispatchFallbackCandidateError,
} from './overloadAutoRetry';
import type { ModelGroupSwitchCause } from '../../maker-ipc/botCandidateRecovery.js';
import type {
  ChannelModelGroupOverloadFallbackOptions,
  ChannelModelGroupOverloadFallbackResult,
} from '../../maker-ipc/channelModelGroupFallback.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn';
import { resolveSessionErrorContext } from './sessionProviderLabel';
import { createTurnPresenter, DEFAULT_PRESENTER_POLICY, type TurnPresenter } from './turnPresenter';
import {
  toCoreEngineKind,
  readPermissionMode,
  touchUserSent as repoTouchUserSent,
  updatePermissionMode,
  type ImSessionRepo,
  type ImSessionRow,
} from './sessionRepo';
import type { ImCardBuilders } from './cardBuilders';
import type { ImChannelAdapter } from './types';
import {
  companionLaneRouteKey,
  type ImCompanionRouteDeps,
  type ImCompanionSessionTarget,
} from './imBotBindingRoute';
import { sameImDefaultRoute, type ImDefaultRoute } from './channelDefaultRoute';
import type { ImChannelDefaultRouteSync } from './channelDefaultRouteSync';
import {
  changeSessionPermissionMode,
  type PermissionModeChangeResult,
} from './permissionModeControl';
import { adoptStagedInboundFiles } from './inboundFileStaging';
import { enqueueAskCardPatch } from './askCardPatchQueue';
import { needsAskMultiCard } from './interactionCardModel';

/**
 * ask 多题/多选打勾卡的登记附加项: 原始问题 + 空勾选态。cardActionHandler 的
 * ask:multi 按键按问题下标改写勾选态并原地重建卡片, 提交时据此合成 answers。
 * v1 单问卡不登记(卡上没有 ask:multi 按钮, 附加项无人消费)。
 */
function askMultiExtras(req: InteractionRequest) {
  if (req.kind !== 'ask_user_question' || !needsAskMultiCard(req)) return undefined;
  return { askQuestions: req.questions, askSelections: new Map<number, Set<number>>() };
}

const PRE_DISPATCH_ACK_CLEANUP_TIMEOUT_MS = 1500;
/** SESSION_RUNNING 竞态 / desktop turn 仍在跑时的兜底重试间隔。 */
const DISPATCH_RETRY_MS = 500;

function resolveTurnFileRoots(
  workingDir: string,
  remoteHostId: string | null | undefined,
): string[] {
  return remoteHostId ? [] : [workingDir];
}

interface TurnState {
  /** Stable identity used by the central interaction router for this turn. */
  turnId: string;
  imInputGeneration?: number;
  questionRespondentId?: string;
  /** Direct Stop cancels this exact turn, independently of session disposal. */
  stopRequested?: boolean;
  permissionWait?: AbortController;
  userId: string;
  /** thread = session 模型的会话维度键(slack thread root ts);feishu undefined。 */
  scopeKey?: string;
  initialMessageText: string;
  sourceDescription?: string;
  reusesExistingSession?: boolean;
  notificationReply?: boolean;
  revalidateNotificationReply?: () => Promise<void>;
  /** First text-delta resolves this lazily (avoids creating a card for empty turns). */
  streamingHandle: StreamingTextHandle | null;
  /**
   * In-flight promise for the streaming handle creation. Singleton: when a
   * burst of deltas arrives before the channel returns the first message_id,
   * all callers await this same promise instead of each minting a new card.
   * Without it we get one card per delta — a flood of orphan cards.
   */
  streamingHandlePromise: Promise<StreamingTextHandle | null> | null;
  /**
   * 初始流式输出面创建失败(#2164)。置位后本轮不再重试 startStreamingText
   * (密集 delta 会造成 API 风暴 / 多张孤儿卡)。普通失败由收口降级发送，
   * 出站身份失效则丢弃本轮输出。
   */
  streamingStartFailed: boolean;
  streamingOutputInvalidated: boolean;
  /**
   * issue #1558: 渠道发出的逻辑 turn 归属令牌(ChannelIM.beginOutboundTurn)。派发时
   * 领取, 终态 / 取消 / 清理时释放; 同 turn 的流式分段与交互后续流共享回挂目标。
   * null = 渠道不支持 turn 级归属, 或本 turn 尚未派发 / 已释放。
   */
  outboundTurnToken: string | null;
  /**
   * 呈现大脑(正文累积 / 过程区合成), 与官方 bot 共用 im/shared/turnPresenter。
   * buffer-replace 策略: 保留个人 IM 渠道现有行为 —— isFinal 用该条全文整体替换
   * 累积缓冲, 流式增量追加。过程区时间线状态经 presenter.activity 暴露。
   */
  presenter: TurnPresenter;
  /** Managed images discovered in tool output for durable text channels. */
  mediaAbsPaths: string[];
  /** Empty for SSH sessions: remote paths must never be opened through local fs. */
  allowedFileRoots: string[];
  done: boolean;
  /** 本轮是否已收到模型实质输出（文本 / 工具调用 / 工具结果），决定过载重试走续跑还是重发。 */
  hadOutput: boolean;
  /** 本轮已受理但命中 continuation-only 中断后锁定为续跑模式，避免零可见产出时重放原文引发重复副作用。 */
  forceContinuationOnRetry: boolean;
  /** 本轮是否已收到底层引擎发出的非终止过载重试进度事件。 */
  hadInTurnOverloadRetry: boolean;
  /** 本轮在当前来源上已执行的同源过载重试次数（智能路由换源后归 0）。 */
  sameSourceOverloadRetryCount: number;
  /** 本轮已执行的外层过载自动恢复累计次数（含同源重试与智能路由换源，从 0 起）。 */
  overloadRetryCount: number;
  /** 外层过载重试是否正处于判定或退避等待中（防重复排期，并供 !stop 立即收口）。 */
  overloadRetryPending: boolean;
  /** 外层过载重试退避定时器。 */
  overloadRetryTimer: ReturnType<typeof setTimeout> | null;
  /** 外层过载重试代次（done / error / stop / cleanup 自增，使在途异步失效）。 */
  overloadRetryGeneration: number;
  /** 触发本轮的原始派发上下文，供外层过载重试复用。 */
  overloadRetryItem: QueuedSend | null;
  /** 过程区耗时刷新的低频 ticker(首个 tool_use 启动, 收口清除)。 */
  activityTicker: ReturnType<typeof setInterval> | null;
  /** 改投宿主私聊、原群无卡片落地的挂起授权提示(按 requestId 记账, 全部收口才撤)。 */
  pendingInteractionNotices: Map<string, string>;
  outputCardMessageId: string | null;
  outputCardPrefix: string;
  onTurnComplete: (() => void) | null;
  /**
   * 渠道 message id of the user's incoming message that triggered this turn,
   * kept so we can remove the "processing" reaction once the turn finishes.
   * Null when the host didn't supply one (defensive — current paths always do).
   */
  userMessageId: string | null;
  /**
   * ack 调用返回的 pending reaction token。resolve 后拿到需要撤销的 token
   * （ack 自身失败则为 null）。各收口路径都走 cancelAckReaction，所以即使 ack
   * 在 turn 结束后才返回，也能撤掉这个 emoji。
   */
  ackReactionIdPromise: Promise<string | null> | null;
  /**
   * silent-stop done 后挂起等守卫决策的 settle 订阅退订函数(见
   * handleSilentStopDone)。非 null = 本 turn 正在等 settle / 已被自动续跑接管;
   * 真 done / error 收口与 cleanup 路径负责退订,防陈旧回调二次收口。
   */
  silentStopSettleUnsub: (() => void) | null;
  /**
   * 接管 desktop session 的 IM-owned turn 不能把 Setup interaction 错送到
   * desktop renderer。marker 严格跟本 TurnState 生命周期绑定；closed 防止
   * send 已失败/清理后迟到的 onAccepted 重新 acquire。
   */
  headlessSetupClosed: boolean;
  releaseHeadlessSetupTurn: (() => void) | null;
  /** Active central interaction route; acquired at beforeProviderStart. */
  interactionRouteLease: InteractionRouteLease | null;
  /**
   * Host turn lease held for the duration of a per-turn permission policy turn.
   * Keeps new sends and retirement behind this turn's background continuations;
   * the owner's live permission changes remain immediate. Released on every terminal / requeue /
   * cleanup path via releaseTurnInteractionRoute, after any temporary Auto restoration.
   * Null when the turn has no policy.
   */
  hostTurnLeaseRelease: (() => void) | null;
  groupHistoryAccessRelease: (() => void) | null;
  /** 渠道工具作用域租约(cindy_telegram_bot); 与群历史租约同一生命周期。 */
  channelToolScopeRelease: (() => void) | null;
  /** Terminal classification consumed by chunked-text commitFinal. */
  terminalKind: 'done' | 'aborted' | 'error';
  terminalErrorCode: string | null;
  /** Whether a callback-bound text response has already been reserved. */
  chunkedReplyBegun: boolean;
  commitChunkedFinal?: ChannelToolScope['commitChunkedFinal'];
  queueMode: 'internal' | 'external';
  /**
   * 授权检查通过的「将要运行」路由(渠道默认跟随会切过去的那条; 未跟随则为 null)。
   * 发送时刻实际路由不是它 = 跟随切换失败被吞、消息会按旧路由发送 —— 必须按实际
   * 路由补一次授权检查, 否则旧供应商断开时消息进旧路由的发送流程运行时失败,
   * 而不是给出缺授权提示(PR #5155 review P2)。
   */
  followAuthRoute: ImDefaultRoute | null;
  /**
   * 入口授权预检失败但会话绑定了开启自动换源的智能路由：延后到发送锁内完成
   * `runModelGroupBeforeSend` 切源后再按落定路由复核授权，避免旧源断连直接拒发。
   */
  deferAuthToModelGroup?: boolean;
  terminalPromise: Promise<ImTurnTerminal>;
  resolveTerminal: ((terminal: ImTurnTerminal) => void) | null;
}

/**
 * 排队中的待 send 消息 — turn 进行中到达的渠道消息先进 SessionState.sendQueue,
 * 当前 turn done/error 后按 FIFO dispatch。turn 在 dispatch 成功前不进
 * state.queue(否则会被当成 queue[0] 抢走正在跑的 turn 的事件流)。
 */
interface QueuedSend {
  contextSnapshot?: ImContextSnapshot;
  /** 谁、在哪说的(存给界面, 见 ImMessageSource.origin)。 */
  messageOrigin?: ImMessageOrigin;
  /** Auto 审阅的引用证据, 入队时按本条消息算好, 排队重派与直发同一份。 */
  autoReviewReferences?: AutoReviewUserReferences;
  turn: TurnState;
  userMessage: UserMessage;
  rowId: string;
  text: string;
  attachments: IMAttachment[];
  /** 已给用户发过"排队中"提示 — 竞态 requeue 路径只提示一次。 */
  notified: boolean;
  queueMode: 'internal' | 'external';
  beforeProviderStart?: () => Promise<void>;
  /** Durable route side effects run only after provider acceptance, never on enqueue. */
  onRouteResolved?: (sessionId: string) => void | Promise<void>;
  turnPermissionPolicy?: TurnPermissionPolicy;
  /** Main-verified owner sender (see ImRunAgentTurnArgs.requesterIsOwner). */
  requesterIsOwner?: boolean;
  /** 触发消息来自受保护群 —— 正文与附件不进会话存档(见 ImRunAgentTurnArgs)。 */
  protectedContent?: boolean;
  groupHistoryAccess?: GroupHistoryAccessScope;
  /** 本轮渠道工具作用域(见 ImChannelAdapter.channelToolScopeFor)。 */
  channelToolScope?: ChannelToolScope;
  /** 早期拒绝终态回调(见 ImRunAgentTurnArgs.onEarlyReject)。 */
  onEarlyReject?: (reason: string, text: string) => Promise<boolean> | boolean;
  /** 调用方在拼群上下文之前已落库的 user 行(见 ImRunAgentTurnArgs 同名字段)。 */
  prePersistedUserMessage?: { sessionId: string; clientId: string };
  /** 个人机器人的群成员轮次(deps.personalGuests): 渠道策略不可跳过。 */
  guestCapped?: boolean;
}

type DetachDrainOutcome = 'rewire' | 'cancelled';

/**
 * 插件引擎任务(docs/plans/acp-plugin-bridge.md)与内置引擎任务一样接 IM 渠道(2026-11-25)：读行时保留 'acp'
 * 与它的 providerId，按它自己的引擎恢复，绝不落成 Claude 去跑。
 */
type BuiltinMakerSession = MakerSession;

interface SessionState {
  /** Keep the original session configuration even when no persistent takeover exists. */
  preserveSessionConfig: boolean;
  waitingForAuthRetry?: boolean;
  /** Both cancel this channel's turn; only runtime disposal retires late replacements. */
  disposalIntent?: 'runtime' | 'observation';
  /** Maker session (in-process), supports built-in engines and plugin ACP engines. */
  makerSession: MakerSession;
  /** 渠道 user id of the bot's owner — kept here so listeners can address replies. */
  userId: string;
  /** 当前 session 的受管工作目录；本地生成图片仅允许从这里物化。 */
  workingDir: string;
  /** FIFO of turns. Events route to queue[0]; done/error shifts. */
  queue: TurnState[];
  /** 等待当前 turn 结束后再 send 的消息 — FIFO, 见模块头"消息排队"。 */
  sendQueue: QueuedSend[];
  /** thread = session 模型下该 session 对应的 thread root ts;feishu undefined。 */
  scopeKey?: string;
  /** SESSION_RUNNING 竞态后的兜底重试 timer — null 表示未挂。 */
  dispatchRetryTimer: ReturnType<typeof setTimeout> | null;
  /** Cleanup fns from session.onEvent / setInteractionListener. */
  unsubscribers: Array<() => void>;
  /**
   * Replacement detach waits for the current IM-owned turn to finish before
   * removing its event listener. New wiring for the same channel/session waits
   * on this promise instead of reusing the retiring state.
   */
  detachDrainPromise: Promise<DetachDrainOutcome> | null;
  resolveDetachDrain: ((outcome: DetachDrainOutcome) => void) | null;
  /**
   * true = 这个 session 是 desktop 那个 row 被本渠道接管 (C 状态);
   * false = 渠道默认 session (B' 状态)。
   * 影响 spawn 配置: attached=true 不传 vendorOptions (用 desktop 默认), 让
   * 接管期间 desktop 行为最少受影响; attached=false 走渠道 vendorOptions
   * 注入渠道专属 MCP (如 send_file_to_user)。
   */
  attached: boolean;
  /**
   * 连接交给伙伴后的伙伴任务: 'canonical' = 伙伴主任务(与桌面共用, 不注入渠道
   * vendorOptions、不转播非 IM 轮次); 'channel' = 伙伴的 IM 专线(只服务这个渠道,
   * 注入渠道 vendorOptions, 后台结果回原处)。两者都保留伙伴自己的配置
   * (preserveSessionConfig), 不跟随渠道默认。null = 非伙伴任务。
   */
  botLane: 'canonical' | 'channel' | null;
  /**
   * 非 IM 入站轮次的转播态：渠道自有任务的自动执行、跨任务消息回复，以及
   * 接管任务的 scheduler 输出。与正常入站 TurnState 分开，避免重复发送。
   */
  scheduledTranspond: ScheduledTranspond | null;
  /**
   * 转播卡开出之前收到的最新 tok/s 读数(先调工具的自动任务, 生成工具参数时就有读数)。
   * 开卡时写进卡片头部并清空；不因它开卡，一轮结束(isRunning=false)即作废。
   */
  pendingTranspondTokenRate: number | null;
  /** Agent execution ended, but its background output is still being delivered. */
  pendingTranspondFinals: number;
  /**
   * 正在开始的非 IM 轮次需要回传(`isRelayedChannelTurnSource`)：其它任务的可见来信
   * (channelTurnSignal 盖章)，或 Agent 自己唤醒、没有任何发送的轮次(后台任务完成通知)。
   * 桌面输入等其它来源不回传；在该轮终态清除，避免沿用到下一轮。
   */
  relayedTurn: boolean;
  replyRequesterIsOwner?: boolean;
  replyMediaRelease?: () => void;
}

/**
 * 自动任务转播态(与用户 TurnState 完全隔离,避免回归 #118 的用户 turn 渲染)。
 * 复用 turnActivity 的纯函数 + streamingHandle 原语,但用自己的卡片与渲染。
 */
interface ScheduledTranspond {
  silentStopSettleUnsub: (() => void) | null;
  /** 仅 scheduler 轮次显示自动任务标题，其它来源直接回复正文。 */
  header: string | null;
  /** 首条事件的来源；静默判据在收口时按它的 runId 读。 */
  origin: AgentEvent['turnOrigin'];
  /**
   * 首条事件时 run 已静默(静默运行任务)：只累积不开卡，收口时仍静默就整轮不发；
   * 中途请求提醒则收口时一次性发终稿。
   */
  held: boolean;
  activity: TurnActivityState;
  activityTicker: ReturnType<typeof setInterval> | null;
  /** 自动任务这一轮 agent 的回复文本累加。 */
  buffer: string;
  mediaAbsPaths: string[];
  streamingHandle: StreamingTextHandle | null;
  streamingHandlePromise: Promise<StreamingTextHandle> | null;
}

/**
 * 路由解析结果: 这次 turn 应该用哪个 session row, 是不是接管模式。
 *
 * 命中 binding → desktop session (attached=true);
 * 未命中 → 渠道默认 session (attached=false, B' 行为)。
 */
export interface RouteTarget {
  /** Reply to a notification: reuse session configuration without persistent takeover. */
  notificationReply?: boolean;
  row: ImSessionRow;
  attached: boolean;
  /** 路由时使用的会话维度键(thread root ts)— 透传给出站回复定位 thread。 */
  scopeKey?: string;
  /** true = 这次路由新建了 session 行(thread 名片卡 / 标题生成的触发依据)。 */
  created?: boolean;
  /** true = 本次创建路径已经用同一份路由快照完成认证预检。 */
  authChecked?: boolean;
  /**
   * 连接已交给伙伴: 这条消息落在伙伴的任务上(主任务或 channel 专线)。保留任务
   * 自己的配置(标题 / 模型 / 权限), 不跟随渠道默认; 专线照常挂渠道工具。
   */
  botOwned?: { botId: string; lane: 'canonical' | 'channel' };
}

/**
 * 连接已交给伙伴, 但伙伴此刻解析不出落点任务(暂停 / 归档、主任务正在变化、新群时没有
 * 可用模型…)。这条消息不回落渠道自己的路由(那是另一个身份), 由调用方拒绝并回一句
 * 「伙伴暂时不可用」, 与已有专线的发送前守卫同一口径(cindy-bots-runtime.md §2 IM 专线)。
 */
interface CompanionRouteUnavailable {
  kind: 'companion-unavailable';
  errorCode: string;
  message: string;
}

/** 伙伴资料不是 active(暂停 / 归档 / 缺失): 与发送前守卫一样报「未启用」。 */
const COMPANION_INACTIVE_ERROR_CODES = new Set(['TARGET_BOT_INACTIVE', 'BOT_UNAVAILABLE']);
/** 主任务恢复 / 换绑中的瞬时态: 先短暂重试, 仍不行再拒绝。 */
const COMPANION_TRANSIENT_ERROR_CODES = new Set(['TARGET_CANONICAL_UNAVAILABLE', 'SESSION_UNAVAILABLE']);
const COMPANION_TRANSIENT_RETRY_DELAYS_MS = [200, 600] as const;

/**
 * 回给 IM 的原因。暂停 / 归档沿用已有专线发送前守卫的原句(群里本来就这样说); 其余
 * (没有可用模型、主任务正在变化、内部异常)一律只说稍后再试: 群里不论谁发言都不透露
 * 内部细节。本人私聊只解析伙伴主任务, 不会遇到「没有可用模型」, 所以也不另给详细原因。
 */
function companionUnavailableReason(unavailable: CompanionRouteUnavailable): string {
  if (COMPANION_INACTIVE_ERROR_CODES.has(unavailable.errorCode)) return BOT_INACTIVE_INPUT_MESSAGE;
  return imText('imBot.text.shared.companion.retryLater');
}

type DefaultRouteTargetResolution =
  | { target: RouteTarget; missingAuth?: never }
  | { target: null; missingAuth: ImAuthRouteStatus & { agentKind: EngineKind; model: string } };

export interface ImRunAgentTurnArgs {
  /** Revalidate the ingress lease immediately before provider start, including internally queued sends. */
  beforeProviderStart?: () => Promise<void>;
  isInputCurrent?: () => boolean;
  sourceDescription?: string;
  /**
   * 本条消息的渠道来源事实。turnRunner 按 adapter 的展示渠道（飞书 / Lark …）
   * 拼成 `[渠道说明]` 一行, 只进模型正文；落库、rawChannelText、imSource 不变。
   */
  channelNoteSource?: ImChannelNoteSource;
  contextSnapshot?: ImContextSnapshot;
  /** 谁、在哪说的 —— 与 channelNoteSource 同源, 存进落库消息的 imSource 供界面区分发言人。 */
  messageOrigin?: ImMessageOrigin;
  /** Main-owned, resolved from an authenticated provider notification receipt. */
  notificationSessionId?: string;
  revalidateNotificationReply?: () => Promise<void>;
  botContextId: string;
  userId: string;
  /** 渠道 message id of the user's incoming message — used for emoji ack. */
  userMessageId: string;
  text: string;
  attachments: IMAttachment[];
  /**
   * 渠道 adapter 给出的被回复消息(IMMessageEvent.replyContext)。只用于 Auto 审阅的
   * 引用证据(见 imAutoReviewReferences), 不改模型正文与落库。
   */
  replyContext?: IMMessageEvent['replyContext'];
  /** thread = session 模型的会话维度键(slack);feishu 不传。 */
  scopeKey?: string;
  /**
   * 发给 agent 的正文覆盖(群上下文前缀拼装, 见 adapter.prepareAgentTurnText)。
   * 缺省 = text。落库(persistUserMessage)与标题生成恒用 text(渠道原文)。
   */
  agentText?: string;
  /**
   * 上下文附件(群历史里的图片/文件) —— 只拼进模型消息的 image/file
   * block, **不随用户消息落库、不进 transcript**。与 attachments(触发
   * 用户自己发的, 照常落库)是两条语义边界, 不可合并传参。
   */
  contextAttachments?: IMAttachment[];
  outputCardMessageId?: string;
  outputCardPrefix?: string;
  onTurnComplete?: () => void;
  /** Reports the concrete session only after the provider accepts this message. */
  onRouteResolved?: (sessionId: string) => void | Promise<void>;
  /** Keep fire-and-forget work inside the ingress account's drain boundary. */
  trackBackgroundTask?: (operation: () => Promise<void>) => void;
  /** Optional per-turn host policy (personal WeChat routes confirmations to Desktop). */
  turnPermissionPolicy?: TurnPermissionPolicy;
  /** Opt in to native permissions only for a resolved companion route and verified owner. */
  inheritCompanionOwnerPermissions?: boolean;
  /**
   * The triggering message passed the channel's owner check (DM owner gate or
   * group speaker.isOwner). Only this unlocks owner-only Host actions; omitted = not owner.
   */
  requesterIsOwner?: boolean;
  questionRespondentId?: string;
  /**
   * 这一轮的触发消息来自「禁止保存内容」的群。
   *
   * turn 照常跑 —— 用户 @ 机器人说的话是他此刻要说给 bot 的。但正文与附件
   * **不写进会话存档**: 群历史池已在渠道侧拦下, 存档不能成为绕过保护边界的
   * 第二条路径。缺省 = 未受保护(只有 Telegram 群会置它)。
   */
  protectedContent?: boolean;
  groupHistoryAccess?: GroupHistoryAccessScope;
  channelToolScope?: ChannelToolScope;
  /**
   * 调用方已经打好的「已收到」表情句柄 —— 传了就由本 turn 接管(不再重复打),
   * turn 收口时照常撤掉/换成结果表情。
   *
   * 给 messageHandler 用: 群上下文拼装(回翻群历史, 可能翻页并调轻量模型)排在
   * runAgentTurn **之前**, 慢的时候用户几十秒看不到任何反应, 会以为 bot 挂了。
   * 由调用方在拼装前先打表情、把句柄交进来, 反馈就不再被拼装时间挡住。
   * 缺省(undefined)= turn 自己打, 与老行为一致。
   */
  ackReactionIdPromise?: Promise<string | null> | null;
  /**
   * 调用方已经**提前落库**的用户消息(见 persistInboundUserMessageEarly)。
   *
   * 带上它, dispatch 时就不再重复写一条 user 行, 只把 turn 的 changeset 锚到
   * 这条已有记录上。sessionId 必须一起带 —— 提前落库与真正 dispatch 之间隔着
   * 群上下文拼装(实测 15~60s), 期间路由可能已经改到另一个 session(如 /new
   * 重置), 那时这份预落库对不上号, dispatch 必须照常自己落一条。
   */
  prePersistedUserMessage?: { sessionId: string; clientId: string };
  /**
   * 早期拒绝终态(missing_auth / credential_mode_switch 等正常 resolve 的
   * reject/busy)回调 — turnRunner 把本要另发的终态文案交给调用方: 返回
   * true 表示已消费(如群主流 @ 开话题时 patch 开场白卡), turnRunner 跳过
   * 自己的发送; false/缺省则照常发送。
   */
  onEarlyReject?(reason: string, text: string): Promise<boolean> | boolean;
}

export interface ImTurnTerminal {
  kind: 'done' | 'aborted' | 'error';
  text: string;
  completedAt: number;
  errorCode?: string;
}

export type ImTurnDispatch =
  | {
      kind: 'accepted';
      sessionId: string;
      acceptedAt: number;
      terminal: Promise<ImTurnTerminal>;
    }
  | {
      kind: 'busy' | 'rejected';
      reason: string;
      /** 已按渠道文案拼好的拒绝提示(external 调用方自己发送时优先用它)。 */
      notice?: string;
    };

/** createTurnRunner 返回的编排实例 — per channel 一个。 */
export interface ImTurnRunner {
  attachSessionOutput(
    session: MakerSession,
    userId: string,
    route?: { attached: boolean; scopeKey?: string; companionChannel?: boolean },
    source?: ChannelTurnSource,
  ): void;
  /**
   * 同步标记已接好输出的会话正在开始的轮次来源，不查库、不新建监听。Agent 自己唤醒的
   * 轮次没有发送前的等待窗口，首个事件紧随其后，只有已接线的会话来得及完整回传。
   */
  noteChannelTurnSource(session: MakerSession, source: ChannelTurnSource | undefined): void;
  runAgentTurn(args: ImRunAgentTurnArgs): Promise<void>;
  /**
   * 把渠道用户消息**提前**写进本地 messages 表 —— 只给「dispatch 之前还有重活」
   * 的渠道用(群上下文拼装: 回翻群历史 + 轻量模型扫描, 实测 15~60s)。
   *
   * 用户消息平时是在 provider 受理那一刻才落库(见 dispatchQueuedSend 的
   * onAccepted 注释), 于是这段重活期间桌面端根本看不到"消息已经收到";
   * 用户会以为消息丢了。这里在重活开始前先落一条, 并把 clientId 交回调用方,
   * 由它透传给 runAgentTurn(prePersistedUserMessage), dispatch 就不再重复写。
   *
   * **只在这条会话此刻完全空闲时才落**(没有 turn 在跑、没有排队消息) ——
   * 忙的时候提前落会把新提问排在上一轮回答之前, 正是 onAccepted 注释里要
   * 避免的顺序错乱。忙 / 新会话(行还没建)/ 受保护内容 ⇒ 返回 null,
   * 完全退回原行为。
   */
  persistInboundUserMessageEarly?: (args: {
    botContextId: string;
    userId: string;
    scopeKey?: string;
    text: string;
    attachments?: readonly IMAttachment[];
    protectedContent?: boolean;
    requesterIsOwner?: boolean;
    messageOrigin?: ImMessageOrigin;
  }) => Promise<{ sessionId: string; clientId: string } | null>;
  /**
   * Durable callers own their queue and receive an observable accepted/terminal
   * contract. Busy work is never copied into turnRunner's in-memory sendQueue.
   */
  dispatchAgentTurn(
    args: ImRunAgentTurnArgs & {
      queueMode: 'external';
      beforeProviderStart: () => Promise<void>;
    },
  ): Promise<ImTurnDispatch>;
  resolveRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<RouteTarget | null>;
  hasAuthForRoute(row: Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId'>): Promise<boolean>;
  getAuthStatusForRoute?: (
    row: Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId'>,
  ) => Promise<ImAuthRouteStatus>;
  prewireAttachedSession(botContextId: string, userId: string, scopeKey?: string): Promise<void>;
  /** 接管 detach 清理(原 detachFeishuFromSession)— binding cleanup hook 调用。 */
  detachFromSession(sessionId: string): void;
  /** 这个渠道此刻是否有正在执行、排队、接线或仍在回传中的消息(切「谁来回复」前用于拦截)。 */
  hasActiveWork(): boolean;
  disposeAllSessions(): Promise<void>;
  detachIdleCompanionGroup(botContextId: string, chatId: string): void;
  disposeOneSession(sessionId: string): Promise<void>;
  /** 当前转发器回传该任务定时结果的对话标识。 */
  scheduledOutputTarget?(sessionId: string): string | undefined;
  /** Get the live Maker Session for a given DB session id, or null. */
  getMakerSessionById(sessionId: string): MakerSession | null;
  /**
   * 连接已交给的伙伴 id(本渠道支持交给伙伴且有归属记录时); 否则 null。
   * 只读归属记录, 不解析伙伴是否可用。
   */
  companionBotIdFor?(botContextId: string): string | null;
  /**
   * 连接已交给伙伴时的 `/new`: 群 / 话题 → 归档当前专线并新开一条('rotated');
   * 本人私聊 → 不轮换伙伴主任务('owner-dm')。未交出 → 'unbound', 调用方走原有
   * `/new`; 伙伴当前解析不出 → { unavailable: 拼好的提示 }, 调用方回这句, 不走原有 `/new`。
   */
  rotateCompanionLane?(
    botContextId: string,
    userId: string,
  ): Promise<'unbound' | 'owner-dm' | 'rotated' | { unavailable: string }>;
  /**
   * 只读: 连接交给伙伴后这条消息会落到的任务行(本人私聊 → 主任务; 群 / 话题 / 外部
   * 用户 → 专线)。不建行、不恢复主任务; 未交出或还没有这条任务时返回 null。
   * `/settings` 用它报伙伴实际在用的模型, 而不是渠道自己那条确定性会话的默认值。
   */
  peekCompanionRouteTarget?(botContextId: string, userId: string): Promise<ImSessionRow | null>;
  /**
   * 本渠道已接线自有任务的渠道 vendorOptions(切换引擎重建会话时补回);
   * 未接线 / 接管 / 通知回复任务返回 undefined。
   */
  vendorOptionsForSession(sessionId: string): Record<string, unknown> | undefined;
  /**
   * The task's permission menu. A plugin-engine task (agentKind 'acp') offers its engine's own modes: the
   * live session's negotiated modes, then its execution computer's catalog. Only local tasks use
   * Cindy's generic modes when the engine's modes are unavailable.
   */
  getPermissionModes(agentKind: EngineKind, task: {
    sessionId: string;
    providerId?: string | null;
    agentDeviceId?: string | null;
  }): Promise<PermissionModeDescriptor[]>;
  changePermissionMode(args: {
    sessionId: string;
    mode: PermissionMode;
    modes: readonly PermissionModeDescriptor[];
    confirmedFullAccess?: boolean;
  }): Promise<PermissionModeChangeResult>;
  /**
   * `!stop` 控制指令入口: 中止该路由 (bot, user[, scopeKey]) 对应 session 上
   * 正在跑的 turn, 并丢弃 sendQueue 里尚未派发的排队消息 — 不清队的话, abort
   * 触发的 done/error 会立刻把下一条排队消息派发出去, 违背"停下来等新指令"
   * 的语义。session 本身保持 active, 用户可继续发新消息。
   * 返回 stopped=false 表示该路由当前没有任何在跑/排队的任务(轻提示场景);
   * 该路径绝不新建 session 行。
   */
  stopActiveTurn(args: {
    notificationSessionId?: string;
    botContextId: string;
    userId: string;
    scopeKey?: string;
  }): Promise<{ stopped: boolean; droppedQueued: number }>;
}

/** row 的路由快照 —— 跟随切换的实际落点比对用。 */
function routeOfRow(
  row: Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort'>,
): ImDefaultRoute {
  return {
    agentDeviceId: row.agentDeviceId ?? null,
    agentKind: row.agentKind,
    model: row.model,
    providerId: row.providerId,
    effort: row.effort,
  };
}

export interface ImTurnRunnerDeps {
  /**
   * 锁住 session 并落实 deferred switch；IM 在刷新 live session + send 后 release。
   * `channelOwned` = 本渠道自有任务(非 `/ctr` 接管、非通知回复): 锁内先对齐渠道默认跟随。
   */
  acquirePendingAgentSwitch?: (
    sessionId: string,
    opts?: { channelOwned?: boolean; hasImages?: boolean; skipPrepareUnhealthySession?: boolean },
  ) => Promise<() => void>;
  /** 渠道默认跟随: 发送前授权检查按真实会跑的路由判断; 未接线的任务接线前先对齐。 */
  channelDefaultRoute?: Pick<ImChannelDefaultRouteSync, 'previewSwitchTarget' | 'syncBeforeWiring'>;
  /** 连接交给伙伴后的路由(只对实现了 adapter.companionLane 的渠道生效)。 */
  companion?: ImCompanionRouteDeps;
  /** 同池是否存在另一个此刻可接手该任务的健康账号（用于过载立即切号重试）。 */
  canSwitchAccount?: (sessionId: string) => Promise<boolean>;
  /** 会话是否绑定了开启自动换源的智能路由（用于按 model-groups.md §4.1 换源）。 */
  canUseModelGroupOverloadFallback?: (sessionId: string) => Promise<boolean>;
  /** 会话是否属于伙伴会话（未绑智能路由时允许回落伙伴静态备用链）。 */
  canUseBotRuntimeFallback?: (sessionId: string) => Promise<boolean>;
  /**
   * 上游容量过载时按智能路由切换到下一个可用来源（Desktop / Host 共用）。
   * 调用方必须在未持有 send 锁时调用。
   */
  tryModelGroupOverloadFallback?: (
    sessionId: string,
    options: ChannelModelGroupOverloadFallbackOptions,
  ) => Promise<ChannelModelGroupOverloadFallbackResult>;
  /** 新用户消息被受理时重置本轮智能路由已访问来源记录（重试不调用）。 */
  startSessionRuntimeFallbackTurn?: (sessionId: string) => void;
  /**
   * 与桌面直发同源的发送前故障恢复(`register.prepareUnhealthySessionForSend`)。
   * 健康伙伴主对话与 IM 专线均沿用 Session 原生压缩,不按空闲时长或伙伴阈值换窗。
   * 体检重建时会以 'runtime-refresh' 关掉当前 live handle,新 handle 由
   * `refreshSessionAfterPendingAgentSwitch` 按最新 DB 行重建。
   */
  prepareUnhealthySession?: (
    sessionId: string,
    retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void },
  ) => Promise<boolean | void>;
  /**
   * 设置页那份个人机器人(由 Cindy 自己回复时)的群成员轮次(「群成员也能提问」, guestGate.ts):
   * 每个任务最多排队 `queueLimit` 条群成员的提问, 再多的不回答; 不进用户 `/ctr` 接管的桌面任务;
   * 渠道的群轮次策略不因会话是完全访问而被跳过(最高按自动审批)。伙伴连接不传。
   */
  personalGuests?: { queueLimit: number };
}

export function createTurnRunner(
  adapter: ImChannelAdapter,
  repo: ImSessionRepo,
  cards: ImCardBuilders,
  deps: ImTurnRunnerDeps = {},
): ImTurnRunner {
  const { im, output, ui, channel } = adapter;
  const runtime = readImRuntimePorts();
  const { persistUserMessage, enqueueDurableWrite, redactToolInputForUntrustedBoundary, resolveImageUrl, translate: t } = runtime;
  const { pendingHandoff: agentHandoffPending, readGatewayKey: readXdGatewayApiKey } = runtime;
  const {
    beginTurnChangeSetAtDispatch, wireSessionToIpcExternal, takePendingInteractionsForSession,
    noteSilentStopUserSend, stopSessionTurnExplicitly, onSilentStopSettled,
  } = runtime.sessionControl;
  const startSessionRuntimeFallbackTurn =
    deps.startSessionRuntimeFallbackTurn ?? runtime.sessionControl.startSessionRuntimeFallbackTurn;
  const pendingOwner = Symbol('im-runner-pending');
  const cardExpirations = new Set<{ done: Promise<void>; cancel(): void }>();
  const richIm = output.kind === 'rich-card' ? output.im : null;

  async function sendWithDirectTurn<T extends { accepted: boolean }>(
    sessionId: string,
    send: (prepare: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const prepared: { abandon?: () => Promise<void> } = {};
    let accepted = false;
    try {
      const result = await send(async () => {
        prepared.abandon = (await runtime.prepareDirectTurn?.(sessionId)) || undefined;
      });
      accepted = result.accepted;
      return result;
    } finally {
      // Core sends no terminal when the provider did not take this attempt.
      // Settle before the caller handles rejection or releases the send lock.
      if (!accepted && prepared.abandon) {
        try { await prepared.abandon(); }
        catch { log.warn('Could not settle an undispatched IM turn'); }
      }
    }
  }

  function sendTextClaimingOpener(
    userId: string,
    text: string,
    threadTs: string | undefined,
  ): Promise<{ messageId: string }> {
    const fallbackOpenerId = richIm?.takeNotedFallbackOpenerId?.(userId, 'markdown');
    return im.sendText(userId, text, {
      threadTs,
      ...(fallbackOpenerId ? { fallbackOpenerId } : {}),
    });
  }

  /** 过程区耗时显示的低频刷新(5s)— 单个长工具调用期间状态行不冻结。 */
  const ACTIVITY_TICK_MS = 5_000;

  /**
   * patchMarkdownCard 的尾随节流间隔 — 对齐渠道 streamingText 的安全水位
   * (slack chat.update 1.3s / feishu patch 1.5s, 取保守值)。此前这里每个
   * delta 直接打一次 patch, 文本快答没事, 接入过程事件后会撞渠道限流。
   *
   * #1855 L1: 引用 PresenterPolicy 的单一出处 —— 与官方 turnObserver 的
   * trailing-edge 发射器同值同语义, 不再各写一个 1500 magic number。
   */
  const CARD_PATCH_THROTTLE_MS = DEFAULT_PRESENTER_POLICY.intermediateThrottleMs;

  const log = createLogger(`im:${channel}:turn`);

  const sessionStates = new Map<string /* localSessionId */, SessionState>();
  /** In-flight `ensureSessionWired` promises (keyed by sessionId). Prevents the
   *  classic race where two concurrent first-time runAgentTurn calls both miss
   *  the cache, both spawn a maker session, and the second clobbers the first
   *  in `sessionStates`. */
  const wiringInFlight = new Map<string, Promise<SessionState>>();
  const preWireTurns = new Set<{ sessionId: string; userId: string; scopeKey?: string; attached: boolean; cancelled: boolean }>();
  // New wiring must not adopt a replacement that a disposed preparation owns.
  const runtimePreparations = new Map<string, Promise<void>>();
  // Maker bounds its wait, not native teardown. Keep exact old-close ownership
  // until the actual event, without retaining failed runtimes strongly.
  const rebuildingRuntimeCloses = new WeakSet<MakerSession>();
  // Sessions that accepted an unpersisted turn (e.g. Telegram protectedContent or
  // non-fatal persist failure). While the same MakerSession stays live, its in-memory
  // toolLoopUserIntent holds those restrictions; once replaced, DB history is incomplete
  // and must never resurrect pre-gap grants.
  const sessionsWithUnpersistedInput = new Set<string>();
  const liveUnpersistedMakerSessions = new WeakSet<MakerSession>();
  /** 接线前跟随切换期间, 切换重建会话要用的渠道 vendorOptions(见 vendorOptionsForSession)。 */
  const coldWiringVendorOptions = new Map<string, Record<string, unknown>>();
  /** Agent-switch close suppression is scoped to its guarded preparation. */
  const expectedSessionCloses = new Map<
    string,
    { expectedSession: MakerSession; anyForSession?: boolean }
  >();
  type MakerInstance = ReturnType<typeof getMaker>;
  let subscribedMaker: MakerInstance | null = null;
  let unsubscribeMakerEvents: (() => void) | null = null;

  function ensureMakerCloseSubscription(maker: MakerInstance): void {
    if (subscribedMaker === maker && unsubscribeMakerEvents) return;
    unsubscribeMakerEvents?.();
    subscribedMaker = maker;
    unsubscribeMakerEvents = maker.on((event) => {
      if (event.type !== 'session:closed') return;
      if (rebuildingRuntimeCloses.delete(event.session)) return;
      const state = sessionStates.get(event.sessionId);
      // A retired instance must not clear a replacement already wired to this task.
      if (
        state && state.makerSession !== event.session &&
        maker.getSession(event.sessionId) === state.makerSession
      ) return;
      // Runtime refresh preserves the task and its queued input, including refreshes
      // applied repeatedly before dispatch rebinds the cached runtime under the send lock.
      if (
        state && event.reason === 'runtime-refresh' &&
        deps.acquirePendingAgentSwitch
      ) return;
      const suppression = expectedSessionCloses.get(event.sessionId);
      if (
        suppression &&
        (suppression.anyForSession === true ||
          (suppression.expectedSession === event.session && event.reason === 'agent-switch'))
      ) return;
      forgetClosedSession(event.sessionId, 'maker session closed');
    });
  }

  async function resolveNotificationTarget(sessionId: string, scopeKey?: string): Promise<RouteTarget> {
    const [row] = await getDbClient().drizzle.select().from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId)).limit(1);
    if (!row?.workingDir || row.status === 'deleted' || row.status === 'archived' || row.orcaRole === 'worker') {
      throw new Error('Notification target session is unavailable');
    }
    return {
      row: { id: row.id, agentKind: toCoreEngineKind(row.agentKind), workingDir: row.workingDir,
        model: row.model, effort: row.effort, permissionMode: row.permissionMode, fastMode: row.fastMode,
        sdkSessionId: row.sdkSessionId, remoteHostId: row.remoteHostId ?? null, providerId: row.providerId ?? null,
        agentDeviceId: row.agentDeviceId ?? null },
      attached: false, notificationReply: true, scopeKey,
    };
  }

  async function resolveRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<RouteTarget | null> {
    const existing = await resolveExistingRouteOrUnavailable(botContextId, userId, scopeKey, {
      createCompanion: true,
    });
    // 伙伴解析不出: 不替它建渠道自己的任务。
    if (existing) return routeTargetOnly(existing);
    return (await createAuthenticatedDefaultRouteTarget(botContextId, userId, scopeKey)).target;
  }

  async function createAuthenticatedDefaultRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<DefaultRouteTargetResolution> {
    const providers = await listProvidersForAuth(authCheckDeps());
    const prepared = await repo.prepareNewSession(botContextId, userId, scopeKey, providers);
    const auth = await checkImRouteAuthDetailed(prepared, providers, authCheckDeps());
    if (!auth.ok) {
      return {
        target: null,
        // Only built-in routes can miss auth (plugin engines sign in with their own CLI).
        missingAuth: { ...auth, agentKind: prepared.agentKind as AgentKind, model: prepared.model },
      };
    }
    const row = await repo.createSession(botContextId, userId, scopeKey, prepared);
    return { target: { row, attached: false, scopeKey, created: true, authChecked: true } };
  }

  /** 只告警一次的伙伴解析失败(按连接); 恢复后清掉, 下次再失败会再记一次。 */
  const companionFallbackWarned = new Set<string>();

  function companionBotIdFor(botContextId: string, chatId?: string): string | null {
    if (!deps.companion || !adapter.companionLane) return null;
    return deps.companion.readBinding(botContextId, chatId);
  }

  /**
   * 连接已交给伙伴时的落点: 本人私聊 → 伙伴主任务; 群 / 话题 / 陌生人私聊 →
   * 伙伴的 channel 专线。未交出返回 null。伙伴解析不出(资料缺失 / 暂停 / 没有可用
   * 模型 / 主任务正在变化)时返回 companion-unavailable, 调用方拒绝这条消息, 不回落
   * 渠道自己的路由 —— 那会以另一个身份回话、绕过暂停, 消息也进不了伙伴时间线
   * (cindy-bots-runtime.md §2 IM 专线)。主任务正在变化这类瞬时态先短暂重试。
   * 每个连接只告警一次。
   *
   * create=false(停止、提前落库、接管预接线)只找已有任务, 不建行、不重试; 伙伴可用但
   * 还没有这条任务时返回 'absent'(调用方不能回落到渠道自己的旧行 —— 那不是这条
   * 消息会去的地方)。
   */
  async function resolveCompanionRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey: string | undefined,
    create: boolean,
  ): Promise<RouteTarget | CompanionRouteUnavailable | 'absent' | null> {
    const companion = deps.companion;
    const botId = companionBotIdFor(botContextId, userId);
    if (!companion || !botId || !adapter.companionLane) return null;
    const lane = adapter.companionLane(userId);
    const target: ImCompanionSessionTarget =
      lane.kind === 'owner-dm'
        ? { kind: 'canonical' }
        : {
            kind: 'channel',
            routeKey: companionLaneRouteKey(channel, botContextId, lane),
            title: adapter.sessions.defaultTitle(userId),
          };
    let failure: { errorCode: string; message: string };
    for (let attempt = 0; ; attempt += 1) {
      let resolved: Awaited<ReturnType<ImCompanionRouteDeps['resolveSession']>>;
      try {
        resolved = await companion.resolveSession({ botId, target, create });
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        resolved = {
          ok: false,
          errorCode: 'RESOLVE_FAILED',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (!resolved) {
        if (create && adapter.requiresCompanionLane?.(userId)) throw new Error('GROUP_RECIPIENT_UNAVAILABLE');
        return 'absent';
      }
      if (resolved.ok) {
        const row = await repo.peekSessionById(resolved.sessionId);
        if (row) {
          companionFallbackWarned.delete(botContextId);
          return {
            row,
            attached: false,
            scopeKey,
            created: resolved.created,
            botOwned: { botId, lane: target.kind },
          };
        }
        resolved = { ok: false, errorCode: 'SESSION_UNAVAILABLE', message: 'companion session row missing' };
      }
      failure = resolved;
      // 明确指派给某位伙伴的群(#12116)保持 main 的行为: 收件人不可用就报错, 不重试、不走下面的提示。
      if (adapter.requiresCompanionLane?.(userId)) throw new Error('GROUP_RECIPIENT_UNAVAILABLE');
      const delay = COMPANION_TRANSIENT_RETRY_DELAYS_MS[attempt];
      if (!create || delay === undefined || !COMPANION_TRANSIENT_ERROR_CODES.has(failure.errorCode)) break;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    if (!companionFallbackWarned.has(botContextId)) {
      companionFallbackWarned.add(botContextId);
      log.warn(
        `connection bound to companion bot=...${botId.slice(-8)} but its ${target.kind} task is unavailable ` +
          `(${failure.errorCode}: ${failure.message}) — rejecting instead of using the channel's own routing`,
      );
    }
    return { kind: 'companion-unavailable', errorCode: failure.errorCode, message: failure.message };
  }

  function routeTargetOnly<T extends RouteTarget>(
    target: T | CompanionRouteUnavailable | 'absent' | null,
  ): T | null {
    return target && target !== 'absent' && !('kind' in target) ? target : null;
  }

  async function peekCompanionRouteTarget(
    botContextId: string,
    userId: string,
  ): Promise<ImSessionRow | null> {
    const target = await resolveCompanionRouteTarget(botContextId, userId, undefined, false);
    return routeTargetOnly(target)?.row ?? null;
  }

  async function rotateCompanionLane(
    botContextId: string,
    userId: string,
  ): Promise<'unbound' | 'owner-dm' | 'rotated' | { unavailable: string }> {
    const companion = deps.companion;
    const botId = companionBotIdFor(botContextId, userId);
    if (!companion || !botId || !adapter.companionLane) return 'unbound';
    const lane = adapter.companionLane(userId);
    const settle = (
      target: Awaited<ReturnType<typeof resolveCompanionRouteTarget>>,
      ok: 'owner-dm' | 'rotated',
    ): 'unbound' | 'owner-dm' | 'rotated' | { unavailable: string } => {
      if (target && target !== 'absent' && 'kind' in target) {
        // 伙伴解析不出: 不退回渠道自己的 `/new`(那会新建另一个身份的任务), 与消息路由同口径拒绝。
        return { unavailable: companionUnavailableText(target) };
      }
      return routeTargetOnly(target) ? ok : 'unbound';
    };
    if (lane.kind === 'owner-dm') {
      // 伙伴主任务是长期时间线, `/new` 不换它(cindy-bots-runtime §3.1)。
      return settle(await resolveCompanionRouteTarget(botContextId, userId, undefined, true), 'owner-dm');
    }
    const routeKey = companionLaneRouteKey(channel, botContextId, lane);
    const archived = channel === 'imessage' ? await companion.archiveLane(routeKey, botId) : await companion.archiveLane(routeKey);
    for (const sessionId of archived) await disposeOneSession(sessionId);
    return settle(await resolveCompanionRouteTarget(botContextId, userId, undefined, true), 'rotated');
  }

  function companionUnavailableText(unavailable: CompanionRouteUnavailable): string {
    const reason = companionUnavailableReason(unavailable);
    return ui.agent.companionUnavailable?.(reason) ?? ui.agent.runtimeError(reason);
  }

  /** 只读路径(停止、提前落库、接管预接线): 伙伴解析不出时与「没有任务」同样处理。 */
  async function resolveExistingRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    opts: { skipBinding?: boolean } = {},
  ): Promise<RouteTarget | null> {
    return routeTargetOnly(await resolveExistingRouteOrUnavailable(botContextId, userId, scopeKey, opts));
  }

  async function resolveExistingRouteOrUnavailable(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    opts: { createCompanion?: boolean; skipBinding?: boolean } = {},
  ): Promise<RouteTarget | CompanionRouteUnavailable | null> {
    // 优先查 binding 是否命中 — bindingStore.get 走进程内 Map, 同步且 O(1)。
    // threadScoped 渠道的 binding 按 (identity, scopeKey) 维度存(多重接管)。
    // 个人机器人的群成员轮次不进用户 `/ctr` 接管的桌面任务, 落在群自己的任务上。
    const targetSessionId = opts.skipBinding ? undefined : bindingStore.get({
      channel,
      botContextId,
      userId,
      ...(scopeKey ? { scopeKey } : {}),
    });
    if (targetSessionId) {
      // 接管模式: 拉 desktop session 的 row 信息构造 ImSessionRow shape
      const db = getDbClient().drizzle;
      const rows = await db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, targetSessionId))
        .limit(1);
      const row = rows[0];
      if (row?.workingDir) {
        // 接管到插件引擎任务：保留它自己的引擎(不按 toCoreAgentKind 落成 Claude)。
        return {
          row: {
            id: row.id,
            agentKind: toCoreEngineKind(row.agentKind),
            workingDir: row.workingDir,
            model: row.model,
            effort: row.effort,
            permissionMode: row.permissionMode,
            fastMode: row.fastMode,
            sdkSessionId: row.sdkSessionId,
            remoteHostId: row.remoteHostId ?? null,
            providerId: row.providerId ?? null,
            agentDeviceId: row.agentDeviceId ?? null,
          },
          attached: true,
          scopeKey,
        };
      }
      // Binding 命中但 row 缺失 / workingDir 空 — 数据异常, fallback 到默认并清掉
      // 该 binding 避免反复异常 (FK CASCADE 应该已经处理 session 删除场景, 这里
      // 兜底处理 workingDir 缺失等怪状态)。
      log.warn(
        `binding hit but target session=...${targetSessionId.slice(-8)} missing/invalid — auto-detaching`,
      );
      void bindingStore.detach({
        channel,
        botContextId,
        userId,
        ...(scopeKey ? { scopeKey } : {}),
      });
    }
    // 连接已交给伙伴: 落在伙伴的任务上(`/ctr` 接管与通知回复的优先级在它之上)。
    // 伙伴解析不出时不落渠道自己的行: 只读路径得到 null, 派发路径得到拒绝原因。
    const companionTarget = await resolveCompanionRouteTarget(
      botContextId,
      userId,
      scopeKey,
      opts.createCompanion === true,
    );
    if (companionTarget === 'absent') return null;
    if (companionTarget) return companionTarget;
    // 未接管: 走渠道默认 session 路径(threadScoped 渠道按 scopeKey 一 thread
    // 一 session — 顶层消息的 own ts 必然查不到既有行, 自然落到新建)
    const found = await repo.findActiveSession(botContextId, userId, scopeKey);
    return found ? { row: found, attached: false, scopeKey, created: false } : null;
  }

  // ── public entry point ──────────────────────────────────────────────────────

  async function runAgentTurn(args: ImRunAgentTurnArgs): Promise<void> {
    await dispatchAgentTurnInternal({ ...args, queueMode: 'internal' });
  }

  async function dispatchAgentTurn(
    args: ImRunAgentTurnArgs & {
      queueMode: 'external';
      beforeProviderStart: () => Promise<void>;
    },
  ): Promise<ImTurnDispatch> {
    return dispatchAgentTurnInternal(args);
  }

  function isPersonalGuest(args: Pick<ImRunAgentTurnArgs, 'botContextId' | 'userId' | 'requesterIsOwner' | 'notificationSessionId'>): boolean {
    return deps.personalGuests !== undefined && args.requesterIsOwner !== true
      && !args.notificationSessionId && !companionBotIdFor(args.botContextId, args.userId);
  }

  async function dispatchAgentTurnInternal(
    args: ImRunAgentTurnArgs & {
      queueMode: 'internal' | 'external';
      beforeProviderStart?: () => Promise<void>;
    },
  ): Promise<ImTurnDispatch> {
    const { botContextId, userId, userMessageId, text, attachments, scopeKey } = args;
    const account = captureImAccountGeneration();
    // 个人机器人的群成员轮次(交给伙伴回复时按伙伴规则, 不算)。
    const guestCapped = isPersonalGuest(args);
    // 群成员的轮次必须带渠道的群轮次策略(最高自动审批); 渠道漏挂时不按会话档位放行。
    if (guestCapped && !args.turnPermissionPolicy) {
      log.warn(`dropped group member turn without a permission policy channel=${channel}`);
      await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
      return { kind: 'rejected', reason: 'guest_policy_missing' };
    }

    // 路由分流 — 先查 binding: 命中走 desktop session (接管模式 C),
    // 未命中走渠道默认 session (B' 行为)。这是 /ctr 接管能生效的关键入口。
    const routed = args.notificationSessionId
      ? await resolveNotificationTarget(args.notificationSessionId, scopeKey)
      : await resolveExistingRouteOrUnavailable(botContextId, userId, scopeKey, { createCompanion: true, skipBinding: guestCapped });
    if (routed && 'kind' in routed) {
      // 伙伴连接上伙伴解析不出: 与已有专线的发送前守卫同一口径拒绝, 不建渠道自己的任务。
      const notice = companionUnavailableText(routed);
      if (args.queueMode === 'internal') {
        try {
          const consumed = (await args.onEarlyReject?.('companion_unavailable', notice)) ?? false;
          if (!consumed) await sendTextClaimingOpener(userId, notice, scopeKey);
        } catch (err) {
          log.warn(`companion unavailable notice failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // 有界等待: 回执表情请求卡住时不能拖住同一会话后面的消息。
      await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      return { kind: 'rejected', reason: 'companion_unavailable', notice };
    }
    let target: RouteTarget | null = routed;
    if (!target) {
      const created = await createAuthenticatedDefaultRouteTarget(botContextId, userId, scopeKey);
      if (!created.target) {
        if (args.queueMode === 'internal') {
          const text =
            ui.agent.authMissing?.({ ...created.missingAuth, attached: false }) ??
            ui.agent.apiKeyMissing;
          const consumed = (await args.onEarlyReject?.('missing_auth', text)) ?? false;
          if (!consumed) await replyMissingAuth(userId, created.missingAuth, scopeKey);
        }
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'rejected', reason: 'missing_auth' };
      }
      target = created.target;
    }
    // 同一个群最多排队 personalGuests.queueLimit 条群成员的提问, 再多的不回答(静默, 同微信插件)。
    if (guestCapped) {
      const queuedGuests = sessionStates.get(target.row.id)?.sendQueue
        .filter((item) => item.guestCapped === true).length ?? 0;
      if (queuedGuests >= deps.personalGuests!.queueLimit) {
        log.info(`dropped group member turn: queue full session=${target.row.id.slice(-8)}`);
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'busy', reason: 'guest_queue_full' };
      }
    }
    // A cold companion task must reconcile its saved model before starting an
    // agent. Otherwise a disconnected old provider can prevent both wiring and
    // the later prepareSend guard from ever applying the new selection.
    const coldCompanion = target.botOwned && !sessionStates.has(target.row.id)
      && !wiringInFlight.has(target.row.id) && !getMaker().getSession(target.row.id);
    const turnHasImages = attachments.some((att) => att.kind === 'image');
    const id = target.row.id;
    const preWireTurn = { sessionId: id, userId, scopeKey, attached: target.attached, cancelled: false };
    const isCurrent = () => !preWireTurn.cancelled && account !== null && isImAccountGenerationCurrent(account)
      && args.isInputCurrent?.() !== false;
    const rejectCancelled = async (): Promise<ImTurnDispatch> => {
      await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      return { kind: 'rejected', reason: 'aborted' };
    };
    if (coldCompanion && deps.companion?.prepareSend) {
      if (!isCurrent()) return rejectCancelled();
      preWireTurns.add(preWireTurn);
      let blocked: string | null = null;
      let prepError: unknown = null;
      let hasPrepError = false;
      try {
        if (target.botOwned?.lane === 'channel') {
          coldWiringVendorOptions.set(target.row.id, adapter.buildVendorOptions(userId, target.scopeKey));
        }
        try {
          blocked = await deps.companion.prepareSend(target.row.id);
        } catch (err) {
          if (isImAccountScopeClosedError(err)) throw err;
          const recovery = await tryColdPreDispatchRecovery(target.row.id, err, {
            hasImages: turnHasImages,
            allowAccountSwitch: true,
            isCurrent,
          });
          if (!isCurrent()) return rejectCancelled();
          if (recovery === 'switched') {
            blocked = null;
          } else if (recovery === 'account-switched') {
            try {
              blocked = await deps.companion.prepareSend(target.row.id);
            } catch (retryErr) {
              if (isImAccountScopeClosedError(retryErr)) throw retryErr;
              const botFallbackRecovery = await tryColdPreDispatchRecovery(target.row.id, retryErr, {
                hasImages: turnHasImages,
                allowAccountSwitch: false,
                isCurrent,
              });
              if (botFallbackRecovery === 'switched') {
                blocked = null;
              } else {
                prepError = retryErr;
                hasPrepError = true;
              }
            }
          } else {
            prepError = err;
            hasPrepError = true;
          }
        }
        if (isCurrent() && !hasPrepError && !blocked) {
          const refreshed = await repo.peekSessionById(target.row.id);
          if (!refreshed) throw new Error(`companion session ${target.row.id} missing after route preparation`);
          target = { ...target, row: refreshed };
        }
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        prepError = err;
        hasPrepError = true;
      } finally {
        coldWiringVendorOptions.delete(id);
        preWireTurns.delete(preWireTurn);
      }
      if (!isCurrent()) return rejectCancelled();
      if (hasPrepError) {
        const normalized = normalizeSendError(prepError);
        const rejection = formatPreDispatchRejection(prepError, normalized);
        log.error(`${channel} companion preparation failed before dispatch`, {
          kind: 'session-dispatch',
          source: 'companion.prepareSend',
          sessionId: hashLogSessionId(target.row.id),
          reason: rejection.reason,
          error: normalized.error,
        });
        await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
        const friendly = await formatPersonalImFailureMessage(prepError, target.row.id, {
          modelLabel: target.row.model,
          agentDeviceId: target.row.agentDeviceId,
        });
        if (args.queueMode === 'internal') {
          try {
            const text = friendly ?? rejection.text;
            const consumed = (await args.onEarlyReject?.(rejection.reason, text)) ?? false;
            if (!consumed) await sendTextClaimingOpener(userId, text, target.scopeKey);
          } catch {
            /* A failed notice must still return a definite pre-dispatch rejection. */
          }
        }
        return { kind: 'rejected', reason: rejection.reason, ...(friendly || rejection.localizedError ? { notice: friendly ?? rejection.text } : {}) };
      }
      if (blocked) {
        const text = ui.agent.companionUnavailable?.(blocked) ?? ui.agent.runtimeError(blocked);
        if (args.queueMode === 'internal') {
          const consumed = (await args.onEarlyReject?.('companion_unavailable', text)) ?? false;
          if (!consumed) await sendTextClaimingOpener(userId, text, target.scopeKey);
        }
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'rejected', reason: 'companion_unavailable' };
      }
    }
    // Register shared-channel memory scope before cold runtime preparation can wire the agent.
    // 伙伴任务同样登记: 伙伴的项目也带账号级记忆的索引 (cindy-memory.md §9)。
    if (isSharedChannelTurn(args)) noteSharedChannelSession(target.row.id);
    // Only an actual incoming turn prepares a cold runtime. The existing lock bridge applies
    // pending choices and subscription recovery before an exhausted old source can block startup.
    const cold = deps.prepareUnhealthySession && deps.acquirePendingAgentSwitch
      && !sessionStates.has(target.row.id) && !wiringInFlight.has(target.row.id)
      && !getMaker().getSession(target.row.id);
    preWireTurns.add(preWireTurn);
    let release: (() => void) | undefined;
    const releaseOnce = () => { const held = release; release = undefined; held?.(); };
    const acquirePreWireLock = async (channelOwned: boolean) => {
      release = await deps.acquirePendingAgentSwitch?.(id, {
        channelOwned,
        ...(turnHasImages ? { hasImages: true } : {}),
      });
    };
    const finishPreWire = () => {
      preWireTurns.delete(preWireTurn);
      releaseOnce();
    };
    try {
      let refreshed: ImSessionRow | undefined;
      if (cold) {
        try {
          if ((!target.attached && !target.notificationReply && !target.botOwned) || target.botOwned?.lane === 'channel')
            coldWiringVendorOptions.set(id, adapter.buildVendorOptions(userId, target.scopeKey));
          try {
            await acquirePreWireLock(!target.attached && !target.notificationReply && !target.botOwned);
          } catch (err) {
            if (isImAccountScopeClosedError(err)) throw err;
            const recovery = await tryColdPreDispatchRecovery(id, err, {
              hasImages: turnHasImages,
              isCurrent,
              allowAccountSwitch: true,
            });
            if (!isCurrent()) return rejectCancelled();
            if (recovery === 'none') throw err;
            try {
              await acquirePreWireLock(!target.attached && !target.notificationReply && !target.botOwned);
            } catch (retryErr) {
              if (isImAccountScopeClosedError(retryErr)) throw retryErr;
              if (recovery === 'account-switched') {
                const botFallbackRecovery = await tryColdPreDispatchRecovery(id, retryErr, {
                  hasImages: turnHasImages,
                  isCurrent,
                  allowAccountSwitch: false,
                });
                if (!isCurrent()) return rejectCancelled();
                if (botFallbackRecovery === 'switched') {
                  await acquirePreWireLock(!target.attached && !target.notificationReply && !target.botOwned);
                } else {
                  throw retryErr;
                }
              } else {
                throw retryErr;
              }
            }
          }
          const current = await repo.peekSessionById(id);
          if (!current) throw new Error(`session ${id} missing after cold route preparation`);
          refreshed = current;
        } catch (err) {
          if (isImAccountScopeClosedError(err)) throw err;
          if (!isCurrent()) return rejectCancelled();
          const normalized = normalizeSendError(err);
          const rejection = formatPreDispatchRejection(err, normalized);
          await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
          const friendly = await formatPersonalImFailureMessage(err, id, {
            modelLabel: target.row.model,
            agentDeviceId: target.row.agentDeviceId,
          });
          if (args.queueMode === 'internal') {
            try {
              const text = friendly ?? rejection.text;
              const consumed = (await args.onEarlyReject?.(rejection.reason, text)) ?? false;
              if (!consumed) await sendTextClaimingOpener(userId, text, target.scopeKey);
            } catch { /* Keep the definite pre-dispatch rejection if its notice fails. */ }
          }
          return { kind: 'rejected', reason: rejection.reason, ...(friendly || rejection.localizedError ? { notice: friendly ?? rejection.text } : {}) };
        }
      }
      return await dispatchPreparedAgentTurn(args, cold ? { ...target, authChecked: false } : target, {
        row: refreshed, release: releaseOnce, reacquire: () => acquirePreWireLock(false), isCurrent, finish: finishPreWire,
      });
    } finally {
      finishPreWire();
      if (cold) coldWiringVendorOptions.delete(id);
    }
  }

  async function dispatchPreparedAgentTurn(
    args: Parameters<typeof dispatchAgentTurnInternal>[0],
    target: RouteTarget,
    preWire: { row?: ImSessionRow; release(): void; reacquire(): Promise<void>; isCurrent(): boolean; finish(): void },
  ): Promise<ImTurnDispatch> {
    const { botContextId, userId, userMessageId, text, attachments, scopeKey } = args;
    // 个人机器人的群成员轮次(落在伙伴任务上的按伙伴规则): 排队时记下, 渠道策略不可跳过。
    const guestCapped = deps.personalGuests !== undefined && args.requesterIsOwner !== true
      && !args.notificationSessionId && !target.botOwned;
    // Keep the entry row for title/new-conversation decisions; use the refreshed execution
    // row for authentication and wiring after a recovery clears its native id.
    const row = target.row;
    const cold = Boolean(preWire.row);
    let activeRow = preWire.row ?? row;
    let routeRow = effectiveRuntimeAuthRow(activeRow);
    const coldCompanion = target.botOwned && (!!cold || (!sessionStates.has(row.id)
      && !wiringInFlight.has(row.id) && !getMaker().getSession(row.id)));
    const allowedFileRoots = resolveTurnFileRoots(row.workingDir, row.remoteHostId);
    let followTarget: ImDefaultRoute | null | undefined = null;
    let deferAuthToModelGroup = false;
    let preWireFallbackAttempts = 0;
    const abortBeforeWiring = async (turn?: TurnState): Promise<ImTurnDispatch> => {
      preWire.release();
      if (turn) await completeTurnCallbackAfterAck(turn);
      else await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      return { kind: 'rejected', reason: 'aborted' };
    };
    const recoverPreWire = async (error: unknown, stage: 'remote-auth' | 'wiring') => {
      if (!preWire.isCurrent() || !deps.tryModelGroupOverloadFallback || !isPreDispatchFallbackCandidateError(error)) return null;
      const [modelGroupAutoSwitch, botFallback] = await Promise.all([
        deps.canUseModelGroupOverloadFallback?.(row.id).catch(() => false),
        deps.canUseBotRuntimeFallback?.(row.id).catch(() => false),
      ]);
      const decision = decideChannelFallbackRecovery({
        errorData: error,
        sameSourceAttempt: 0,
        totalAttempt: preWireFallbackAttempts,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch,
        botFallback,
        fromStartupFailure: true,
      });
      if (decision.action !== 'switch-model-group' || !preWire.isCurrent()) return null;
      preWire.release();
      let fallbackResult: ChannelModelGroupOverloadFallbackResult;
      try {
        fallbackResult = await deps.tryModelGroupOverloadFallback(row.id, {
          hasImages: attachments.some((att) => att.kind === 'image'),
          accountUnavailable: decision.accountUnavailable,
          ...(decision.locationUnavailable ? { locationUnavailable: true } : {}),
          providerGroupExhausted: decision.providerGroupExhausted,
          fallbackReason: decision.cause,
          allowBotFallback: decision.allowBotFallback,
          isCurrent: preWire.isCurrent,
        });
      } catch (fallbackErr) {
        log.warn(
          `[${channel}/turn] ${stage} Smart Routing fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
        );
        return null;
      }
      if (fallbackResult.outcome !== 'switched' || !preWire.isCurrent()) return null;
      let refreshed: ImSessionRow | null;
      try {
        await preWire.reacquire();
        if (!preWire.isCurrent()) return null;
        refreshed = await repo.peekSessionById(row.id);
      } catch (error) {
        if (!preWire.isCurrent()) return null;
        throw error;
      }
      if (!preWire.isCurrent()) return null;
      if (!refreshed) throw createSessionUnavailableError('SESSION_CLOSED', 'Session closed during startup recovery');
      preWireFallbackAttempts += 1;
      return refreshed;
    };
    if (!preWire.isCurrent()) return abortBeforeWiring();
    // 伙伴任务(主任务 / channel 专线)用伙伴自己的模型链, 不跟随渠道默认。
    const sharedSession =
      target.attached || target.notificationReply === true || target.botOwned?.lane === 'canonical';
    const authNoticeAttached = target.attached || target.botOwned !== undefined;
    // Live companion tasks may still be running on the previous selection.
    // Authenticate them after prepareSend + the locked switch at dispatch, not
    // against the stale row before their input has even reached the queue.
    if (!target.authChecked && (!target.botOwned || coldCompanion)) {
      // 渠道默认跟随: 本条消息会在 send 锁内切到新默认时, 按新路由检查授权 ——
      // 否则旧默认坏掉(如供应商断开)时, 消息会先被「缺授权」挡掉, 永远换不过去。
      followTarget =
        !cold && !target.attached && !target.notificationReply && !target.botOwned
          ? await deps.channelDefaultRoute?.previewSwitchTarget(row.id)
          : null;
      while (true) {
        const authRow = followTarget
          ? {
              ...routeRow,
              agentKind: followTarget.agentKind,
              model: followTarget.model,
              providerId: followTarget.providerId,
              agentDeviceId: followTarget.agentDeviceId ?? null,
            }
          : routeRow;
        const auth = await checkImRouteAuthDetailed(authRow, undefined, authCheckDeps());
        if (!preWire.isCurrent()) return abortBeforeWiring();
        if (auth.ok) break;
        if (auth.remoteError && !followTarget) {
          const refreshed = await recoverPreWire(auth.remoteError, 'remote-auth');
          if (!preWire.isCurrent()) return abortBeforeWiring();
          if (refreshed) {
            activeRow = refreshed;
            routeRow = effectiveRuntimeAuthRow(refreshed);
            continue;
          }
        }
        // 冷会话持有租约时，发前切源已经跑过；落定来源仍缺授权就直接拒绝。
        // 其余智能路由任务可等发送锁内尝试切源后，再按实际来源复核授权。
        const canDeferToModelGroup =
          !cold &&
          !followTarget &&
          Boolean(deps.acquirePendingAgentSwitch) &&
          (await deps.canUseModelGroupOverloadFallback?.(row.id).catch(() => false)) === true;
        if (canDeferToModelGroup) {
          deferAuthToModelGroup = true;
          break;
        }
        const friendlyRemote = auth.remoteError
          ? await formatPersonalImFailureMessage(auth.remoteError, row.id, {
              modelLabel: authRow.model,
              agentDeviceId: authRow.agentDeviceId,
            })
          : null;
        if (friendlyRemote) {
          const reason = remoteAgentFailureLogReason(auth.remoteError) ?? 'remote_unavailable';
          if (args.queueMode === 'internal') {
            const consumed = (await args.onEarlyReject?.(reason, friendlyRemote)) ?? false;
            if (!consumed) {
              await sendTextClaimingOpener(userId, friendlyRemote, scopeKey);
            }
          }
          await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
          return { kind: 'rejected', reason, notice: friendlyRemote };
        }
        if (args.queueMode === 'internal') {
          const authStatus = { ...auth, agentKind: authRow.agentKind as AgentKind, model: authRow.model };
          const text =
            ui.agent.authMissing?.({ ...authStatus, attached: authNoticeAttached }) ??
            ui.agent.apiKeyMissing;
          const consumed = (await args.onEarlyReject?.('missing_auth', text)) ?? false;
          if (!consumed) {
            await replyMissingAuth(userId, authStatus, scopeKey, authNoticeAttached);
          }
        }
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'rejected', reason: 'missing_auth' };
      }
    }
    // ── thread 名片卡(threadScoped 新 thread 会话)─────────────────────────
    // 在 bot 第一条回复之前发进 thread, 让用户第一眼理解"这个 thread = 一条
    // 独立会话";首条消息的 oneshot 标题生成完成后, 名片原地升级为正式标题
    // (见下方 maybeGenerateThreadSessionTitle)。失败不阻塞 turn。
    let threadHeaderCardId: string | null = null;
    const threadUiPack = adapter.ui.thread;
    if (
      richIm &&
      adapter.threadScoped &&
      threadUiPack &&
      !target.attached &&
      target.created &&
      target.scopeKey
    ) {
      try {
        const r = await richIm.sendInteractiveCard(
          userId,
          { ...threadUiPack.sessionHeaderCard, buttons: [] },
          { threadTs: target.scopeKey },
        );
        threadHeaderCardId = r.messageId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`thread header card send failed (non-fatal): ${msg}`);
      }
    }

    // Emoji ack so the user sees a "received" reaction immediately, before
    // the agent has had time to stream anything. Kick off in parallel with
    // session wiring; promise is parked on the turn so completeTurnCallback can
    // await it and remove the reaction once the turn finishes (regardless of
    // whether ack resolved before or after).
    // 调用方已经打过 ack 就接管它的句柄, 不再补打一个(飞书 reactToMessage 会
    // 叠出第二个同款表情)。args 里显式给了 null = 调用方打失败, 同样不补。
    const ackReactionIdPromise: Promise<string | null> | null =
      args.ackReactionIdPromise !== undefined
        ? args.ackReactionIdPromise
        : userMessageId
          ? ackProcessing(userMessageId)
          : null;

    let resolveTerminal!: (terminal: ImTurnTerminal) => void;
    const terminalPromise = new Promise<ImTurnTerminal>((resolve) => {
      resolveTerminal = resolve;
    });
    const turn: TurnState = {
      turnId: randomUUID(),
      questionRespondentId: args.questionRespondentId,
      userId,
      scopeKey: target.scopeKey,
      initialMessageText: text,
      sourceDescription: args.sourceDescription ?? describeInteractionSource({
        channelName: channel, chatId: userId, text, protectedContent: args.protectedContent,
      }),
      reusesExistingSession: sharedSession,
      notificationReply: target.notificationReply,
      revalidateNotificationReply: args.revalidateNotificationReply,
      streamingHandle: null,
      streamingHandlePromise: null,
      streamingStartFailed: false,
      outboundTurnToken: null,
      streamingOutputInvalidated: false,
      presenter: createTurnPresenter({ mode: 'buffer-replace', channel }),
      mediaAbsPaths: [],
      allowedFileRoots,
      done: false,
      hadOutput: false,
      forceContinuationOnRetry: false,
      hadInTurnOverloadRetry: false,
      sameSourceOverloadRetryCount: 0,
      overloadRetryCount: 0,
      overloadRetryPending: false,
      overloadRetryTimer: null,
      overloadRetryGeneration: 0,
      overloadRetryItem: null,
      activityTicker: null,
      pendingInteractionNotices: new Map(),
      outputCardMessageId: args.outputCardMessageId ?? null,
      outputCardPrefix: args.outputCardPrefix ?? '',
      onTurnComplete: args.onTurnComplete ?? null,
      userMessageId: userMessageId ?? null,
      ackReactionIdPromise,
      silentStopSettleUnsub: null,
      headlessSetupClosed: false,
      releaseHeadlessSetupTurn: null,
      interactionRouteLease: null,
      hostTurnLeaseRelease: null,
      groupHistoryAccessRelease: null,
      channelToolScopeRelease: null,
      terminalKind: 'done',
      terminalErrorCode: null,
      chunkedReplyBegun: false,
      commitChunkedFinal: output.kind === 'chunked-text'
        ? (args.channelToolScope?.commitChunkedFinal ?? output.commitFinal.bind(output))
        : undefined,
      queueMode: args.queueMode,
      followAuthRoute: followTarget ?? null,
      ...(deferAuthToModelGroup ? { deferAuthToModelGroup: true } : {}),
      terminalPromise,
      resolveTerminal,
    };
    // 未接线的任务(如重启后)要跟随新默认或经智能路由从断开来源切走: 接线前先对齐,
    // 不先用可能已坏的旧路由起一次进程。只换接线用的路由; `row` 保持入口读到的值
    // (标题等逻辑按它判断, 跨引擎切换清掉的原生会话 id 不应被当成「新对话」)。
    let wireTarget = cold || activeRow !== row ? { ...target, row: activeRow } : target;
    const needsPreWireSync =
      (Boolean(followTarget) && Boolean(deps.channelDefaultRoute)) ||
      (deferAuthToModelGroup && Boolean(deps.acquirePendingAgentSwitch));
    if (
      !cold &&
      needsPreWireSync &&
      !sessionStates.has(row.id) &&
      !wiringInFlight.has(row.id) &&
      !getMaker().getSession(row.id)
    ) {
      coldWiringVendorOptions.set(row.id, adapter.buildVendorOptions(userId, target.scopeKey));
      try {
        if (followTarget && deps.channelDefaultRoute) {
          await deps.channelDefaultRoute.syncBeforeWiring(row.id);
        } else if (deferAuthToModelGroup && deps.acquirePendingAgentSwitch) {
          const releasePreWire = await deps.acquirePendingAgentSwitch(row.id, {
            channelOwned: !sharedSession,
            ...(attachments.some((att) => att.kind === 'image') ? { hasImages: true } : {}),
            skipPrepareUnhealthySession: true,
          });
          releasePreWire();
        }
      } finally {
        coldWiringVendorOptions.delete(row.id);
      }
      const refreshed = await repo.peekSessionById(row.id);
      if (refreshed) {
        // 跟随切换或智能路由发前切源没生效时这条消息会按旧路由发送 —— 按实际路由补一次
        // 授权检查, 旧供应商断开时在这里给出缺授权提示, 而不是进旧路由的发送流程运行时失败。
        if (deferAuthToModelGroup || (followTarget && !sameImDefaultRoute(routeOfRow(refreshed), followTarget))) {
          const auth = await checkImRouteAuthDetailed(effectiveRuntimeAuthRow(refreshed), undefined, authCheckDeps());
          if (!auth.ok) {
            const authStatus = { ...auth, agentKind: refreshed.agentKind as AgentKind, model: refreshed.model };
            if (args.queueMode === 'internal') {
              const text =
                ui.agent.authMissing?.({ ...authStatus, attached: authNoticeAttached }) ??
                ui.agent.apiKeyMissing;
              const consumed = (await args.onEarlyReject?.('missing_auth', text)) ?? false;
              if (!consumed) await replyMissingAuth(userId, authStatus, scopeKey, authNoticeAttached);
            }
            await completeTurnCallbackAfterAck(turn);
            return { kind: 'rejected', reason: 'missing_auth' };
          }
          if (deferAuthToModelGroup) turn.deferAuthToModelGroup = false;
        }
        wireTarget = {
          ...target,
          row: {
            ...target.row,
            agentKind: refreshed.agentKind,
            model: refreshed.model,
            effort: refreshed.effort,
            fastMode: refreshed.fastMode,
            providerId: refreshed.providerId,
            agentDeviceId: refreshed.agentDeviceId ?? null,
            sdkSessionId: refreshed.sdkSessionId,
          },
        };
      }
    }
    let state: SessionState;
    while (true) {
      if (!preWire.isCurrent()) return abortBeforeWiring(turn);
      try {
        state = await ensureSessionWired(wireTarget, userId);
        break;
      } catch (err) {
        if (!preWire.isCurrent()) return abortBeforeWiring(turn);
        if (isCredentialModeSwitchBusyError(err)) {
          if (args.queueMode === 'internal') {
            const consumed = (await args.onEarlyReject?.('credential_mode_switch', ui.agent.credentialBusy)) ?? false;
            if (!consumed) {
              await handleSessionWiringBusy(userId, turn);
            } else {
              await completeTurnCallbackAfterAck(turn);
            }
          } else {
            await completeTurnCallbackAfterAck(turn);
          }
          return { kind: 'busy', reason: 'credential_mode_switch' };
        }
        const refreshed = await recoverPreWire(err, 'wiring');
        if (!preWire.isCurrent()) return abortBeforeWiring(turn);
        if (refreshed) {
          turn.overloadRetryCount = preWireFallbackAttempts;
          wireTarget = { ...wireTarget, row: refreshed };
          continue;
        }
        const friendly = await formatPersonalImFailureMessage(err, wireTarget.row.id, {
          modelLabel: wireTarget.row.model,
          agentDeviceId: wireTarget.row.agentDeviceId,
        });
        await completeTurnCallbackAfterAck(turn);
        if (!preWire.isCurrent()) return { kind: 'rejected', reason: 'aborted' };
        if (friendly) {
          const normalized = normalizeSendError(err, 'session.wire');
          log.error(`${channel} session wiring failed before dispatch`, {
            kind: 'session-dispatch',
            source: normalized.source,
            sessionId: hashLogSessionId(row.id),
            reason: normalized.reason,
            error: normalized.error,
          });
          if (args.queueMode === 'internal') {
            try {
              const consumed = (await args.onEarlyReject?.(normalized.reason, friendly)) ?? false;
              if (!consumed) await sendTextClaimingOpener(userId, friendly, target.scopeKey);
            } catch {
              /* Keep definite pre-dispatch rejection even if notice fails. */
            }
          }
          return { kind: 'rejected', reason: normalized.reason, notice: friendly };
        }
        throw err;
      }
    }

    // The regular dispatch path takes the same lock again; release the cold-start lease
    // only after wiring has consumed the refreshed route, including on all early exits.
    preWire.release();
    if (!preWire.isCurrent()) return abortBeforeWiring(turn);
    await repoTouchUserSent(row.id);

    // 接管 session 首条消息自动改 title — 对齐 desktop new maker (makerChatStore
    // 的 generateTitle 路径)。/ctr → New 创建出来的 session title 是 'FBot · New'
    // 草稿占位; 用户在渠道发出第一条文本消息时, 用消息文本调 oneshot 生成正式
    // title 'FBot · {gen}'。
    //
    // 触发条件:
    //   - target.attached: 只对接管 session 生效 (渠道默认 session 用自己的
    //     默认 title, 不参与)
    //   - text 非空: 仅附件无文本时无东西可总结, 跳过 (下一条带文本再触发)
    //   - 当前 title === FBOT_DRAFT_TITLE: title 还是草稿占位 → 这是首条消息
    //     (per-(bot,user) lock 保证不会有并发 turn, 检查 title 等价于 wasFirst)
    // 失败 swallow, 不阻塞主流程 (跟 desktop generateTitle 一致)。
    const startBackgroundTask =
      args.trackBackgroundTask ??
      ((operation: () => Promise<void>): void => {
        void operation();
      });
    // 受保护群的触发消息不能被总结成会话标题。标题是**长期记录**, 会一直挂在
    // 侧边栏上 —— 把「禁止保存内容」的正文摘要留在那里, 与把它写进 transcript
    // 是同一条边界被绕过, 而且主 turn 最终没被 provider 接受时照样会留下。
    // 宁可停在草稿标题。
    const titleFromText = args.protectedContent !== true;
    if (target.botOwned?.lane === 'channel' && (target.created || row.sdkSessionId == null) && titleFromText) {
      const initial = adapter.sessions.defaultTitle(userId);
      const label = imChannelDisplayName(adapter.messageSourceIm?.() ?? channel) ?? channel;
      const lane = adapter.companionLane?.(userId);
      const stableName = lane?.kind === 'group' && !lane.threadId ? args.channelNoteSource?.chatName : undefined;
      if (stableName || adapter.sessions.skipOneshotTitleFor?.(userId)) {
        startBackgroundTask(async () => {
          try {
            const owner = captureChannelAccount();
            const title = stableName ? formatTaskTopicTitle(stableName, label)
              : await adapter.sessions.resolveSessionTitle?.(userId, target.scopeKey);
            owner();
            if (title) await persistChannelSourceTitle(row.id, title, initial);
          } catch (error) {
            log.warn('Companion channel name unavailable', { errorName: error instanceof Error ? error.name : 'unknown' });
          }
        });
      } else {
        startBackgroundTask(async () => { await composeOrGenerateTitle(row.id, userId, target.scopeKey, text, label + ' · ', initial); });
      }
    } else if (titleFromText && target.attached && text.trim().length > 0) {
      startBackgroundTask(() =>
        maybeGenerateFbotTitleOnFirstMessage(row.id, text, {
          botContextId,
          userId,
          scopeKey: target.scopeKey,
          workingDir: row.workingDir,
        }),
      );
    } else if (
      !target.notificationReply &&
      !target.botOwned &&
      titleFromText &&
      (adapter.threadScoped
        ? target.created
        : adapter.sessions.skipOneshotTitleFor?.(userId) !== true &&
          adapter.sessions.generatedTitlePrefix !== undefined &&
          row.sdkSessionId == null)
    ) {
      // threadScoped 新 thread 会话: 用首条消息生成正式标题(渠道前缀),
      // 完成后把 thread 名片卡升级为「{正式标题}」。
      // 非 threadScoped 渠道(feishu/discord, 一 (bot,user) 一行长期复用):
      // 新上下文只允许替换本渠道的草稿标题；继续使用已有正式标题的任务保留原名。
      startBackgroundTask(() =>
        maybeGenerateImSessionTitle(row.id, userId, target.scopeKey, text, threadHeaderCardId,
          row.initialTitle ?? adapter.sessions.defaultTitle(userId)),
      );
    } else if (titleFromText && text.trim() && !target.notificationReply && !target.attached
        && target.botOwned?.lane !== 'canonical') {
      startBackgroundTask(async () => { await refineCreatedTaskTitle(row.id, text); });
    }

    // 入站非媒体文件此刻才确定归哪个任务(授权等早退都已过): 暂存的移入该任务的
    // 附件目录, 早落库已归到别的任务的复制一份, 再把路径交给模型与落库(原地改写 absPath)。
    // 只领养触发消息自己的附件 —— 任务目录里只放落库消息引用的文件; 群历史附件
    // (contextAttachments)只进本轮模型、不落库, 留在暂存区按龄回收。受保护内容的轮次
    // 同样不落库(不得进长期存档), 附件也留在暂存区随轮次后按龄回收。
    if (args.protectedContent !== true) await adoptStagedInboundFiles(row.id, attachments);
    const autoReviewReferences = imAutoReviewReferences({
      attachments,
      contextAttachments: args.contextAttachments,
      replyContext: args.replyContext,
    });
    const item: QueuedSend = {
      contextSnapshot: args.contextSnapshot,
      ...(args.messageOrigin ? { messageOrigin: args.messageOrigin } : {}),
      ...(autoReviewReferences ? { autoReviewReferences } : {}),
      turn,
      // contextAttachments 只进模型消息(跟在用户自己附件后面), 不进
      // item.attachments —— persistUserMessage 落库的只有触发用户发的附件。
      userMessage: buildImUserMessage(
        args.agentText ?? text,
        [...attachments, ...(args.contextAttachments ?? [])],
        sharedSession,
        args.channelNoteSource
          ? buildImChannelNote(adapter.messageSourceIm?.() ?? channel, args.channelNoteSource)
          : null,
      ),
      rowId: row.id,
      text,
      attachments,
      notified: false,
      queueMode: args.queueMode,
      ...(args.beforeProviderStart ? { beforeProviderStart: args.beforeProviderStart } : {}),
      ...(args.onRouteResolved ? { onRouteResolved: args.onRouteResolved } : {}),
      // Binding presence is insufficient: only an actually resolved companion
      // task may drop the mandatory policy; every other route retains it.
      // 任务用的是 Cindy 记忆 (含账号级的那一份): 访客轮次里对它的读写要账号所有者确认。
      // 伙伴任务同样 —— 伙伴的项目与普通项目一样读写账号级记忆 (cindy-memory.md §9)。
      ...(args.turnPermissionPolicy && !(args.inheritCompanionOwnerPermissions === true
        && args.requesterIsOwner === true && target.botOwned)
        ? {
            turnPermissionPolicy: withGuestMemoryConfirmation(args.turnPermissionPolicy),
          }
        : {}),
      ...(args.requesterIsOwner === true ? { requesterIsOwner: true } : {}),
      ...(guestCapped ? { guestCapped: true } : {}),
      ...(args.onEarlyReject ? { onEarlyReject: args.onEarlyReject } : {}),
      ...(args.protectedContent === true ? { protectedContent: true } : {}),
      ...(args.groupHistoryAccess ? { groupHistoryAccess: args.groupHistoryAccess } : {}),
      ...(args.channelToolScope ? { channelToolScope: args.channelToolScope } : {}),
      ...(args.prePersistedUserMessage
        ? { prePersistedUserMessage: args.prePersistedUserMessage }
        : {}),
    };

    if (!preWire.isCurrent()) return abortBeforeWiring(turn);
    // A new authenticated input resumes the existing FIFO after a subscription rejection.
    const resumeQueued = state.waitingForAuthRetry;
    state.waitingForAuthRetry = false;
    if (resumeQueued && args.queueMode === 'external') maybeDispatchNextQueued(state, userId);
    // turn 进行中(本 session 的本渠道 turn 未收口 / sendQueue 已有人排队 /
    // 接管模式下 desktop 侧 turn 正在跑) → 入队等当前 turn 结束后按序自动 send,
    // 不再以 SESSION_RUNNING pre-dispatch failure 报错打回(对齐 desktop 排队体验)。
    if (
      state.queue.length > 0 ||
      state.sendQueue.length > 0 ||
      state.scheduledTranspond !== null ||
      state.pendingTranspondFinals > 0 ||
      state.makerSession.isTurnRunning()
    ) {
      if (args.queueMode === 'external') {
        try {
          const steered = target.botOwned && adapter.steerWhileBusy
            ? await steerCompanionInput(state, item, target.botOwned.botId, preWire.isCurrent) : null;
          return steered ?? (preWire.isCurrent()
            ? { kind: 'busy', reason: 'session_running' }
            : { kind: 'rejected', reason: 'aborted' });
        } finally {
          await completeTurnCallbackAfterAck(turn);
        }
      }
      state.sendQueue.push(item);
      preWire.finish();
      log.info(`queued message for session=${row.id.slice(-8)} position=${state.sendQueue.length}`);
      // 本渠道没有未收口的 turn(纯 desktop turn 在跑) → 派发只能靠它的 stray
      // done/error 触发;若该事件在 enqueue 前已送达(isTurnRunning 释放略晚于
      // 事件 fanout 的窄竞态)或被错过, 队列会永久卡住。挂兜底 timer 自愈 —
      // maybeDispatchNextQueued 发现仍在跑会自动续挂, 直到队列排空。
      if (state.queue.length === 0) {
        armDispatchRetry(state, userId);
      }
      await notifyQueuedPosition(userId, item, state.sendQueue.length);
      if (resumeQueued) maybeDispatchNextQueued(state, userId);
      return { kind: 'busy', reason: 'queued_internally' };
    }

    const dispatch = await dispatchQueuedSend(state, userId, item, preWire.finish);
    if (dispatch.kind !== 'accepted') return dispatch;
    return {
      kind: 'accepted',
      sessionId: row.id,
      acceptedAt: dispatch.acceptedAt,
      terminal: turn.terminalPromise,
    };
  }

  async function steerCompanionInput(
    state: SessionState, item: QueuedSend, botId: string, isInputCurrent: () => boolean,
  ): Promise<ImTurnDispatch | null> {
    const active = state.queue[0];
    const session = state.makerSession;
    const incoming = item.channelToolScope;
    const identity = { sessionId: item.rowId, sessionInstanceId: session.instanceId };
    const scope = readChannelToolScope(identity);
    // Desktop, scheduled and other-chat turns never inherit this inbound delivery.
    if (!active || active.imInputGeneration === undefined || incoming?.channel !== 'imessage'
      || scope?.channel !== 'imessage' || scope.im !== incoming.im || scope.chatId !== incoming.chatId
      || scope.botId !== incoming.botId || scope.requesterIsOwner !== incoming.requesterIsOwner
      || !session.capabilities.sameTurnSteer.supported) return null;
    const current = () => isInputCurrent() && sessionStates.get(item.rowId) === state && state.makerSession === session
      && !state.disposalIntent && state.queue[0] === active && !active.done && !active.stopRequested
      && !active.notificationReply && active.scopeKey === item.turn.scopeKey && active.userId === item.turn.userId
      && active.imInputGeneration === session.getTurnGeneration() && session.isTurnRunning()
      && readChannelToolScope(identity) === scope && adapter.steerWhileBusy?.(botId, incoming.chatId) === true;
    if (!current() || await deps.companion?.prepareSend?.(item.rowId) || !current()) return null;
    try {
      await session.steer(item.userMessage, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'im', channel, taskId: item.turn.userMessageId ?? undefined },
          rawChannelText: item.text,
          ...(item.autoReviewReferences ? { autoReviewReferences: item.autoReviewReferences } : {}),
        },
        beforeProviderStart: async () => {
          if (!current()) throw new Error('[NO_ACTIVE_TURN]');
          await item.beforeProviderStart?.();
          if (!current()) throw new Error('[NO_ACTIVE_TURN]');
        },
      });
    } catch (error) {
      // Retry only a definite pre-dispatch rejection. An unknown acknowledgement
      // stays in the transport's durable dispatching state, preventing duplicate work.
      if (/\[NO_ACTIVE_TURN\]|\bno active (?:\w+ )?turn\b/i.test(String(error))) return null;
      throw error;
    }
    // Existing question cards keep their captured respondent. New questions follow
    // the accepted input, even while its durable reply anchor is being written.
    active.questionRespondentId = item.turn.questionRespondentId;
    delete scope.inputClientId;
    const persisted = await persistAcceptedInput(item);
    if (persisted && readChannelToolScope(identity) === scope) scope.inputClientId = persisted.clientId;
    await commitAcceptedRoute(item);
    return { kind: 'accepted', sessionId: item.rowId, acceptedAt: Date.now(), terminal: active.terminalPromise };
  }

  async function commitAcceptedRoute(item: QueuedSend): Promise<void> {
    try {
      await item.onRouteResolved?.(item.rowId);
    } catch (err) {
      log.warn(`route-resolved callback failed for session=${item.rowId.slice(-8)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function persistAcceptedInput(item: QueuedSend) {
    const rowId = item.rowId;
    const prePersisted =
      item.prePersistedUserMessage?.sessionId === rowId ? item.prePersistedUserMessage : null;
    // 受保护群的触发消息不进会话存档 —— 正文与附件都不落。turn 照常跑,
    // agent 拿得到内容; 只是这一轮的输入不留在长期记录里。
    const persisted = item.protectedContent
      ? null
      : await persistUserMessage({
          sessionId: rowId,
          text: item.text,
          attachments: item.attachments,
          source: createLocalImSource(
            adapter.messageSourceIm?.() ?? channel,
            item.text,
            item.contextSnapshot,
            item.messageOrigin,
          ),
          ...(item.requesterIsOwner === true ? { autoReviewOwnerTurn: true } : {}),
          existingClientId: prePersisted?.clientId,
        });
    await adapter.onUserMessagePersisted?.({
      sessionId: rowId,
      userMessageId: item.turn.userMessageId,
      persisted: persisted !== null,
    });
    return persisted;
  }

  function buildImAutoReviewSendOptions(
    rowId: string,
    makerSession: MakerSession,
    item: QueuedSend,
    readHistory: ((sessionId: string) => Promise<AutoReviewHistory>) | undefined,
    options?: { hadOutput?: boolean },
  ): {
    sendOptions: {
      readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
      resolveAutoReviewUserIntent?: () => Promise<AutoReviewUserIntent | undefined>;
    };
    markSeededIfAccepted?: () => void;
  } {
    if (item.requesterIsOwner !== true) return { sendOptions: {} };
    const hadOutput = options?.hadOutput === true;
    const sameLiveSession = liveUnpersistedMakerSessions.has(makerSession);
    const restoreIncomplete = () => {
      if (hadOutput) {
        return restoreAutoReviewUserIntent({ messages: [], complete: false });
      }
      const prePersisted =
        item.prePersistedUserMessage?.sessionId === rowId ? item.prePersistedUserMessage : null;
      const persistedContent = buildPersistedUserContent(item.text, item.attachments);
      return restoreAutoReviewUserIntent(
        { messages: [], complete: false },
        {
          clientId: prePersisted?.clientId ?? '',
          content: typeof persistedContent === 'string' ? { text: persistedContent } : persistedContent,
          authoredText: item.text,
        },
      );
    };
    if (item.protectedContent) {
      if (!hadOutput) return { sendOptions: {} };
      if (sameLiveSession) {
        return { sendOptions: { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } };
      }
      return {
        sendOptions: { resolveAutoReviewUserIntent: async () => restoreIncomplete() },
        markSeededIfAccepted: () => liveUnpersistedMakerSessions.add(makerSession),
      };
    }
    if (sessionsWithUnpersistedInput.has(rowId)) {
      if (sameLiveSession && hadOutput) {
        return { sendOptions: { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } };
      }
      if (sameLiveSession && item.attachments.length === 0) {
        return { sendOptions: {} };
      }
      return {
        sendOptions: { resolveAutoReviewUserIntent: async () => restoreIncomplete() },
        markSeededIfAccepted: () => liveUnpersistedMakerSessions.add(makerSession),
      };
    }
    if (!readHistory) {
      return {
        sendOptions: hadOutput ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } : {},
      };
    }
    return {
      sendOptions: {
        resolveAutoReviewUserIntent: async () => {
          const history = await readHistory(rowId).catch(() => []);
          if (hadOutput) return restoreAutoReviewUserIntent(history);
          const prePersisted =
            item.prePersistedUserMessage?.sessionId === rowId ? item.prePersistedUserMessage : null;
          const persistedContent = buildPersistedUserContent(item.text, item.attachments);
          return restoreAutoReviewUserIntent(history, {
            clientId: prePersisted?.clientId ?? '',
            content: typeof persistedContent === 'string' ? { text: persistedContent } : persistedContent,
            authoredText: item.text,
          });
        },
      },
    };
  }

  /**
   * 把一条消息真正 dispatch 给 maker session:turn 入 state.queue(事件流从此刻
   * 路由给它)、session.send(user message 落库挂在 onAccepted 钩子里)。
   *
   * user message 落库走 send 的 onAccepted 钩子而非 send 之前 — 只有消息真正
   * 通过 SESSION_RUNNING 守卫被接受后才写库。提前写的话, SESSION_RUNNING 竞态
   * requeue 时这条 user 消息已经落库, 而正在跑的那轮 assistant 输出之后才落,
   * transcript 顺序会变成"下一条 user 消息 → 上一轮 assistant 回答"。
   * persistUserMessage 内部吞错(仅 warn), 不会让 onAccepted 拒绝。
   * (同款先例: scheduler-host/runner.ts 的 onAccepted 落库。)
   *
   * SESSION_RUNNING 竞态(pre-check 时 idle, send 时另一端恰好抢先开 turn —
   * 典型: 接管模式下 desktop 排队消息和渠道排队消息在同一个 done 后争抢) →
   * 退回队首, 等下一个 done/error 或 retry timer 再派发, 不报错。
   */
  /**
   * 群护栏取缔: 渠道通过 turnPolicyOptionalForMode 声明「该权限档下本轮
   * 强确认策略可选」时, dispatch 前按会话当前权限档与具体 policy 决定是否
   * 真正挂策略 —— 返回 undefined = 不挂, maker 不再 fail-closed, 按用户显式
   * 选择直接执行。
   * 群上下文的防注入过滤与包裹独立于策略, 照常生效; 查档失败保持挂策略
   * (fail-closed 兜底)。其它渠道不实现该钩子, 行为不变。
   */
  async function resolveEffectiveTurnPolicy(
    item: QueuedSend,
  ): Promise<TurnPermissionPolicy | undefined> {
    if (!item.turnPermissionPolicy || !adapter.turnPolicyOptionalForMode || item.guestCapped === true) {
      return item.turnPermissionPolicy;
    }
    try {
      const row = await repo.peekSessionById(item.rowId);
      if (
        row &&
        adapter.turnPolicyOptionalForMode(row.permissionMode, item.turnPermissionPolicy)
      ) {
        log.info(
          `turn policy skipped by channel (mode=${row.permissionMode}) session=${item.rowId.slice(-8)}`,
        );
        return undefined;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`resolveEffectiveTurnPolicy peek failed (keep policy): ${msg}`);
    }
    return item.turnPermissionPolicy;
  }

  async function dispatchQueuedSend(
    state: SessionState,
    userId: string,
    item: QueuedSend,
    onEnqueued?: () => void,
  ): Promise<
    { kind: 'accepted'; acceptedAt: number } | { kind: 'busy' | 'rejected'; reason: string }
  > {
    userId = item.turn.userId;
    const rowId = item.rowId;
    // 过程区耗时基准取真实派发时刻 — TurnState 创建时可能还要在 sendQueue 里
    // 等上一轮跑完, 排队等待不该计入"第 N 步 · 耗时"显示
    item.turn.presenter.activity.startedAt = Date.now();
    if (item.notified && adapter.queuedEmoji) {
      replaceAckReaction(item.turn, adapter.processingEmoji);
    }
    item.turn.overloadRetryItem = item;
    state.queue.push(item.turn);
    onEnqueued?.();
    // issue #1558: 逻辑 turn 从这里开始拥有回挂目标 —— 早于首段流式, 晚于排队提示。
    beginOutboundTurnFor(item.turn);
    log.info(
      `enqueued turn for session=${rowId.slice(-8)} queueDepth=${state.queue.length} pendingSends=${state.sendQueue.length}`,
    );
    let acceptedAt = 0;
    let turnChangeSetStarted = false;
    let failureSource = 'session.prepare';

    let releaseAgentSwitchLock = (): void => {};
    const permissionWait = new AbortController();
    item.turn.permissionWait = permissionWait;
    try {
      if (item.turn.notificationReply) {
        await item.turn.revalidateNotificationReply?.();
        await resolveNotificationTarget(rowId, item.turn.scopeKey);
      }
      // 伙伴任务: 与桌面发送同源的伙伴守卫(暂停 / 归档 → 回一句提示不发送),
      // 再对齐伙伴模型链、刷新能力纪元。要在拿 send 锁之前做 —— 对齐登记的切换
      // 意图由下面的锁内应用落实。
      if (state.botLane && deps.companion?.prepareSend) {
        // 对齐模型链时任务空闲 → 伙伴守卫会就地应用切换意图(关旧 session 再建新的,
        // close reason 'agent-switch')。这一关发生在下面 acquirePendingAgentSwitch
        // 的抑制窗之前, 不抑制的话 close 监听会把本任务从缓存里忘掉, 这条消息随即
        // 以「任务已关闭」失败。同一抑制口径提前覆盖守卫; 切换后的 live session 由
        // 后面的 refreshSessionAfterPendingAgentSwitch 原地换绑。
        let blocked: string | null;
        if (deps.acquirePendingAgentSwitch) {
          expectedSessionCloses.set(rowId, { expectedSession: state.makerSession });
          try {
            blocked = await deps.companion.prepareSend(rowId, permissionWait.signal);
          } finally {
            expectedSessionCloses.delete(rowId);
          }
          if (sessionStates.get(rowId) !== state) {
            throw createSessionUnavailableError(
              'SESSION_CLOSED', `session ${rowId} closed while preparing the bot send`,
            );
          }
        } else {
          blocked = await deps.companion.prepareSend(rowId, permissionWait.signal);
        }
        if (blocked) {
          const text = ui.agent.companionUnavailable?.(blocked) ?? ui.agent.runtimeError(blocked);
          if (item.turn.queueMode === 'internal') {
            const consumed = (await item.onEarlyReject?.('companion_unavailable', text)) ?? false;
            if (!consumed) {
              try {
                await sendTextClaimingOpener(userId, text, item.turn.scopeKey);
              } catch (err) {
                log.warn(`companion unavailable notice failed: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }
          await handleSendPreDispatchFailure(state, userId, {
            turn: item.turn,
            source: `${channel}-runner`,
            reason: 'companion_unavailable',
            context: buildSendContext(rowId),
            onEarlyReject: async () => true,
          });
          return { kind: 'rejected', reason: 'companion_unavailable' };
        }
      }
      // 发送前故障恢复(与桌面直发、官方 hook 同一个入口): 仅在真实满窗或已知
      // 压缩失败、坏历史等恢复条件下重建原生会话。关闭原因是 'runtime-refresh',
      // 上面的 close 监听在有 acquirePendingAgentSwitch 时会保住本任务; 新 live session
      // 由下面的 refreshSessionAfterPendingAgentSwitch 按最新 DB 行(sdkSessionId 已清空)
      // 重建并换绑。体检失败按直发同一口径让这条消息失败, 不带着过期的 resume 选项发送。
      if (deps.prepareUnhealthySession) {
        await deps.prepareUnhealthySession(rowId);
        if (sessionStates.get(rowId) !== state) {
          throw createSessionUnavailableError(
            'SESSION_CLOSED', `session ${rowId} closed while checking its context before send`,
          );
        }
      }
      // deferred 切换会关闭旧 session。apply 成功后重新读取 maker 里的 live
      // session 并原地换绑 IM listener,确保当前这条消息发给目标引擎且队列不丢。
      if (deps.acquirePendingAgentSwitch) {
        const suppression = {
          expectedSession: state.makerSession,
        };
        expectedSessionCloses.set(rowId, suppression);
        try {
          releaseAgentSwitchLock = await deps.acquirePendingAgentSwitch(rowId, {
            // 伙伴任务跟随伙伴模型链, 不对齐渠道默认。
            channelOwned: !state.attached && !item.turn.notificationReply && !state.botLane,
            ...(item.attachments.some((att) => att.kind === 'image') ? { hasImages: true } : {}),
          });
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (sessionStates.get(rowId) !== state) {
          throw createSessionUnavailableError(
            'SESSION_CLOSED', `session ${rowId} closed while refreshing deferred agent switch`,
          );
        }
        await refreshSessionAfterPendingAgentSwitch(state, rowId, userId);
      } else {
        await refreshSessionAfterPendingAgentSwitch(state, rowId, userId);
      }
      // 重建/换绑期间 state 仍可能被别的路径清掉（用户关任务、账号边界…）。新运行时若没有
      // 观察者，继续 send 只会把这一轮的输出丢在没人收的地方；宁可明确失败并留下 code。
      if (sessionStates.get(rowId) !== state) {
        throw createSessionUnavailableError(
          'SESSION_CLOSED', `session ${rowId} closed while preparing the runtime for send`,
        );
      }
      // 发送时刻的实际路由兜底: 授权检查只验过「将要切到」的新默认路由, 跟随切换
      // 失败被吞后这条消息会按旧路由发送 —— 按实际路由补一次授权检查, 旧供应商断开
      // 时在这里给出缺授权提示, 而不是进发送流程运行时失败(PR #5155 review P2)。
      // 冷路径在接线前已查过一次, 这里兜的是接线后切换才失败 / 热任务的切换失败。
      // 伙伴任务始终在守卫与锁内切换完成后检查实际路由, 不复用入队时的旧选择。
      const followAuthRoute = item.turn.followAuthRoute;
      if (followAuthRoute || state.botLane || item.turn.deferAuthToModelGroup) {
        const landed = await repo.peekSessionById(rowId);
        if (state.botLane && !landed) {
          throw new Error(`companion session ${rowId} missing before route authentication`);
        }
        if (
          landed &&
          (state.botLane ||
            item.turn.deferAuthToModelGroup ||
            (followAuthRoute && !sameImDefaultRoute(routeOfRow(landed), followAuthRoute)))
        ) {
          const auth = await checkImRouteAuthDetailed(effectiveRuntimeAuthRow(landed), undefined, authCheckDeps());
          if (!auth.ok) {
            const attached = state.attached || !!state.botLane;
            const authStatus = { ...auth, agentKind: landed.agentKind as AgentKind, model: landed.model };
            if (item.turn.queueMode === 'internal') {
              const text =
                ui.agent.authMissing?.({ ...authStatus, attached }) ??
                ui.agent.apiKeyMissing;
              const consumed = (await item.onEarlyReject?.('missing_auth', text)) ?? false;
              if (!consumed) await replyMissingAuth(userId, authStatus, item.turn.scopeKey, attached);
            }
            // 文案已在上面按缺授权发过(外部队列由调用方消费), 这里只走收口。
            await handleSendPreDispatchFailure(state, userId, {
              turn: item.turn,
              source: `${channel}-runner`,
              reason: 'missing_auth',
              context: buildSendContext(rowId),
              onEarlyReject: async () => true,
            });
            return { kind: 'rejected', reason: 'missing_auth' };
          }
        }
      }

      // Only claim a passive reply after preparation and route authentication.
      // Rejected input must not leave a pending chunked response for the next turn.
      await beginChunkedReply(item.turn);

      // session-agent-switch:本路径直发 session.send(不经 makerSendTransaction),
      // 交接注入自己接——切换后首条消息若来自 IM 渠道,新引擎同样需要交接上下文
      // (2026-07-20 审计)。落库(persistUserMessage)仍是渠道原文。
      const pendingHandoff = item.prePersistedUserMessage?.clientId
        ? await agentHandoffPending.peek(rowId, item.prePersistedUserMessage.clientId)
        : await agentHandoffPending.peek(rowId);
      const withHandoff = pendingHandoff
        ? prependHandoffToUserMessage(
            item.userMessage as Parameters<typeof prependHandoffToUserMessage>[0],
            pendingHandoff,
          )
        : item.userMessage;
      // 计划对账:IM 渠道续聊同样是"用户真的开口"的普通新轮次,与
      // makerSendTransaction 的注入同语义(未收口旧计划让 agent 顺手交代)。
      // IM 消息天然无斜杠控制/合成触发形态,来源即真人,免白名单分类;
      // 读库失败静默跳过,不挡发送。
      const planReconcileNote = await (async () => {
        try {
          // 与 register.ts 同口径:读排在持久化 FIFO 之后,不然会读到终态章/失败
          // 印记尚未落库的旧快照(review P2)。
          const rows = await enqueueDurableWrite(rowId, `plan-reconcile-read:${rowId}`, () =>
            listMessagesForAgentHandoff(rowId, 1000),
          );
          const summary = summarizeOpenPlan(rows);
          return summary ? buildPlanReconcileNote(summary) : null;
        } catch {
          return null;
        }
      })();
      const withPlanReconcile = planReconcileNote
        ? prependNoteToWireUserMessage(
            withHandoff as Parameters<typeof prependNoteToWireUserMessage>[0],
            planReconcileNote,
          )
        : withHandoff;
      // 目标状态说明:与 makerSendTransaction 同语义,目标已不在运行时提醒模型别再
      // 吐裁决块、别承诺自动续跑。读库失败静默跳过。
      const goalInactiveNote = await enqueueDurableWrite(rowId, `goal-inactive-read:${rowId}`, () =>
        peekGoalInactiveNote(rowId),
      ).catch(() => null);
      const outgoingMessage = goalInactiveNote
        ? prependNoteToWireUserMessage(
            withPlanReconcile as Parameters<typeof prependNoteToWireUserMessage>[0],
            goalInactiveNote,
          )
        : withPlanReconcile;

      // 群护栏取缔: 按会话当前权限档决定是否真正挂强确认策略, 见
      // resolveEffectiveTurnPolicy。不挂时走与 DM 轮次相同的无策略路径。
      const effectiveTurnPolicy = await resolveEffectiveTurnPolicy(item);

      // Stop can arrive while this turn waits for the switch/send lock, before
      // Maker owns it. Its abort cannot cancel that pre-dispatch input for us.
      if (item.turn.terminalKind === 'aborted') {
        const index = state.queue.indexOf(item.turn);
        if (index >= 0) state.queue.splice(index, 1);
        if (output.kind === 'chunked-text' && item.turn.chunkedReplyBegun) {
          try {
            await output.commitFinal({
              userId,
              text: ui.agent.stopDone(0),
              terminal: 'aborted',
              threadTs: item.turn.scopeKey,
            });
          } catch (err) {
            log.warn(`cancelled reply finalization failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        await completeTurnCallbackAfterAck(item.turn);
        settleTurnTerminal(item.turn);
        if (!finishDeferredDetachIfIdle(state)) armDispatchRetry(state, userId);
        return { kind: 'rejected', reason: 'aborted' };
      }

      // 项目资源漂移(如会话中途 openspec init):空闲时经 Maker 以 runtime-refresh
      // 回收运行时,再按 DB 行自愈重建 —— 与桌面发送事务同口径,IM 直发不用旧资源。
      // 无 agent-switch 锁的装配不支持关闭后重建,保持原样投递。
      let driftRecycled = false;
      try {
        driftRecycled = !!(deps.acquirePendingAgentSwitch
          && await getMaker().recyclePiRuntimeIfResourcesDrifted(state.makerSession));
      } catch (err) {
        // close 抛出时 Session 已停在 error(performClose 不回退),旧实例不可用:
        // 只能走重建;仍 active 才原样投递(Codex P2, 2026-11-10)。
        driftRecycled = !!deps.acquirePendingAgentSwitch && state.makerSession.getStatus() !== 'active';
        log.warn('im send: resource-drift recycle failed',
          err instanceof Error ? err.message : String(err));
      }
      if (driftRecycled) {
        await refreshSessionAfterPendingAgentSwitch(state, state.makerSession.id, userId);
        log.info('im send: project resources drifted, recycled runtime before dispatch');
      }
      // 这段对话已登记为「别人也能说话」, 但这个任务是在登记之前启动的, 提示词里还带着账号级
      // 账号级记忆的索引 (把运行中的桌面任务接管到群里; 升级前就在运行的群聊任务)。逐轮确认
      // 管不到已经写进提示词的内容, 所以先以 runtime-refresh 回收, 再按 DB 行重建 —— 重建时
      // 启动钩子不再带索引 (cindy-memory.md §7)。与上面的资源漂移回收同一条路。
      if (deps.acquirePendingAgentSwitch && sharedSessionCarriesAccountIndex(state.makerSession.id)) {
        let indexRecycled = false;
        try {
          indexRecycled = (await getMaker().closeSessionIfCurrent(state.makerSession, 'runtime-refresh')) === 'closed';
        } catch (err) {
          indexRecycled = state.makerSession.getStatus() !== 'active';
          log.warn('im send: could not restart a shared conversation task without the account memory index',
            err instanceof Error ? err.message : String(err));
        }
        if (indexRecycled) {
          await refreshSessionAfterPendingAgentSwitch(state, state.makerSession.id, userId);
          log.info('im send: restarted task without the account memory index before dispatch');
        }
      }
      // 回收+重建是异步窗口:/stop 可能恰好落在其中;喊停后不得再开始执行,与上方
      // aborted 分支同口径收尾(此时尚未发送,无需补终态章)。经函数读取:上方检查
      // 已把控制流收窄到 'done'|'error',但运行时值在回收窗口内仍可变为 'aborted'。
      const turnTerminalNow = (): 'done' | 'aborted' | 'error' => item.turn.terminalKind;
      if (turnTerminalNow() === 'aborted') {
        const index = state.queue.indexOf(item.turn);
        if (index >= 0) state.queue.splice(index, 1);
        if (output.kind === 'chunked-text' && item.turn.chunkedReplyBegun) {
          try {
            await output.commitFinal({
              userId,
              text: ui.agent.stopDone(0),
              terminal: 'aborted',
              threadTs: item.turn.scopeKey,
            });
          } catch (err) {
            log.warn(`cancelled reply finalization failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        await completeTurnCallbackAfterAck(item.turn);
        settleTurnTerminal(item.turn);
        if (!finishDeferredDetachIfIdle(state)) armDispatchRetry(state, userId);
        return { kind: 'rejected', reason: 'aborted' };
      }

      const autoReviewSend = buildImAutoReviewSendOptions(
        rowId,
        state.makerSession,
        item,
        runtime.readAutoReviewHistory,
      );
      failureSource = 'session.send';
      const sendResult = await sendWithDirectTurn(rowId, prepare => state.makerSession.send(outgoingMessage as typeof item.userMessage, {
        planMode: false,
        // IM owns successful replies, including turns in an attached desktop task.
        origin: channel === 'telegram' && ownsChannelOutput(state) && !item.turn.notificationReply
          ? telegramOriginForTurn(state, userId, item.turn.scopeKey, item.requesterIsOwner === true, effectiveTurnPolicy) : { kind: 'user', surface: 'im' },
        // The channel adapter and routing state live in Main. A symbol-keyed
        // context survives the in-process Session → Agent handoff but cannot be
        // fabricated by Renderer/device-link structured-clone input.
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'im', channel, taskId: item.turn.userMessageId ?? undefined },
          rawChannelText: item.text,
          ...(item.autoReviewReferences ? { autoReviewReferences: item.autoReviewReferences } : {}),
        },
        ...autoReviewSend.sendOptions,
        ...(effectiveTurnPolicy ? { turnPermissionPolicy: effectiveTurnPolicy } : {}),
        afterTurnReserved: async () => {
          if (!effectiveTurnPolicy) return;
          await beginTemporaryImPermission(state.makerSession, cleanup => {
            item.turn.hostTurnLeaseRelease = cleanup;
          }, err => {
            log.warn(`temporary IM permission cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        },
        beforeProviderStart: async () => {
          const noticeSession = state.makerSession;
          const noticeScope = item.turn.scopeKey;
          bindRuntimeRecoveryNotice(noticeSession, async (text) => {
            if (sessionStates.get(rowId)?.makerSession !== noticeSession) return false;
            return im.sendText(userId, text, { threadTs: noticeScope });
          }, log);
          // 代输入: one fixed pointer in this chat when a card opens for the task.
          bindInputHandoffChannelNotice(noticeSession, async (text) => {
            if (sessionStates.get(rowId)?.makerSession !== noticeSession) return false;
            return im.sendText(userId, text, { threadTs: noticeScope });
          });
          // 策略轮保留逻辑占用直到后台续跑和收尾结束；新输入仍须等待，
          // 用户在 Cindy 中切换权限则立即沿用普通任务的运行时切换。
          if (effectiveTurnPolicy) {
            item.turn.hostTurnLeaseRelease ??= state.makerSession.acquireTurnLease();
          }
          if (item.groupHistoryAccess) {
            item.turn.groupHistoryAccessRelease = beginGroupHistoryAccess({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.groupHistoryAccess,
            });
          }
          if (item.channelToolScope?.channel === 'imessage' && adapter.steerWhileBusy) {
            item.turn.imInputGeneration = state.makerSession.getTurnGeneration();
          }
          if (item.channelToolScope) {
            // A retried dispatch must not reuse an earlier input receipt.
            delete item.channelToolScope.inputClientId;
            item.turn.channelToolScopeRelease = beginChannelToolScope({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.channelToolScope,
            });
          }
          const questionPresentation = item.turn.questionRespondentId ? {
            questionTimeoutMs: IM_QUESTION_TIMEOUT_MS,
            presentQuestion: async (question: Extract<InteractionRequest, { kind: 'ask_user_question' }>, controls: import('../../maker-ipc/interactionRouter').QuestionControls) => {
              const respondent = item.turn.questionRespondentId;
              if (!respondent) throw new Error('IM_QUESTION_RESPONDENT_MISSING');
              if (question.delivery !== 'async') await finalizeActiveStream(rowId);
              await presentImQuestion({ output, lane: userId, respondent,
                scope: noticeScope, request: question, controls,
                current: () => sessionStates.get(rowId)?.makerSession === noticeSession,
                warn: () => log.warn('IM question update failed'),
              });
            },
          } : {};
          item.turn.interactionRouteLease =
            effectiveTurnPolicy?.confirmationSurface === 'desktop'
              ? beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: item.turn.turnId,
                    ...questionPresentation,
                    origin: effectiveTurnPolicy.origin,
                    interactionSurface: 'desktop',
                    requesterAuthority: item.requesterIsOwner === true ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy.confirmationTimeoutMs
                      ? {
                          timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs,
                        }
                      : {}),
                    ...(effectiveTurnPolicy.onInteractionStateChange
                      ? {
                          onStateChange: effectiveTurnPolicy.onInteractionStateChange,
                        }
                      : {}),
                  },
                })
              : beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: item.turn.turnId,
                    ...questionPresentation,
                    origin: effectiveTurnPolicy?.origin ?? { kind: 'im', channel },
                    interactionSurface: 'channel-card',
                    sourceDescription: item.turn.sourceDescription,
                    requesterAuthority: item.requesterIsOwner === true ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy?.confirmationTimeoutMs
                      ? { timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs }
                      : {}),
                    ...(effectiveTurnPolicy?.onInteractionStateChange
                      ? { onStateChange: effectiveTurnPolicy.onInteractionStateChange }
                      : {}),
                  },
                  handle: handleInteractionFor(
                    rowId,
                    userId,
                    item.turn.scopeKey,
                    effectiveTurnPolicy?.confirmationTimeoutMs,
                  ),
                  permissionGuard: (request) => {
                    const guard = checkChannelDestructiveToolCall(request.toolName, request.input, request.metadata);
                    return guard.destructive
                      ? { kind: 'permission', behavior: 'deny', reason: `[destructiveGuard] ${guard.reason}` }
                      : null;
                  },
                  // 文本渠道自己认领掉的不动卡片(它本来就没有卡);其余走
                  // dropInteractionCard —— 作废 pending 的同时把那张卡收口。
                  onCancel: (requestId, decision) =>
                    adapter.cancelTextInteraction?.(userId, requestId, decision) === true
                    || dropInteractionCard(
                      requestId,
                      'reason' in decision
                        ? decision.reason ?? 'interaction_route_released'
                        : 'interaction_route_released',
                    ),
                });
          await item.beforeProviderStart?.();
          await prepare();
          acceptedAt = Date.now();
        },
        // B' 阶段: 把渠道用户消息也写本地 messages 表 — 跟 desktop renderer
        // 写自己 user message 等价 (renderer 走 IPC, 我们 main 端直接调函数)。
        onAccepted: async () => {
          // attached IM turn 临时替换了 desktop interaction listener，必须从真正
          // dispatch 起将 Setup 交互视为 headless。未接管的渠道 session 已由
          // vendorOptions.source 标识，不需要 marker。若本 turn 已终止，跳过迟到
          // callback 的落库等陈旧副作用。
          if (!markAttachedImTurnHeadlessDispatched(item.turn, rowId, item.turn.reusesExistingSession === true)) return;
          // 真实用户消息 → 给 silent-stop 守卫充值自动续跑额度(renderer 发送
          // 走 createMakerSendTransaction 内部已充值;scheduler / hook 与本
          // 路径直接 session.send,必须额外调这里,否则守卫额度恒 0,首次
          // silent-stop 就落"已耗尽"误导横幅且永不自动续跑)。
          noteSilentStopUserSend(rowId);
          startSessionRuntimeFallbackTurn?.(rowId);
          // 已经提前落过库(群上下文拼装前, 见 persistInboundUserMessageEarly)就
          // 复用那条记录, 不再写第二条。sessionId 必须相符 —— 拼装期间路由若换到
          // 别的 session(/new 重置等), 那份预落库不属于本轮, 照常自己落一条。
          const persisted = await persistAcceptedInput(item);
          if (persisted) {
            getModelGroupStartBridge()?.dispatched(rowId, persisted.clientId);
            item.prePersistedUserMessage = { sessionId: rowId, clientId: persisted.clientId };
            if (item.channelToolScope) item.channelToolScope.inputClientId = persisted.clientId;
            await beginTurnChangeSetAtDispatch(state.makerSession, persisted.clientId);
            turnChangeSetStarted = true;
          } else {
            sessionsWithUnpersistedInput.add(rowId);
            liveUnpersistedMakerSessions.add(state.makerSession);
          }
        },
      }));
      if (sendResult.accepted) {
        autoReviewSend.markSeededIfAccepted?.();
      }
      if (pendingHandoff && sendResult.accepted) {
        agentHandoffPending.consume(rowId);
      }
      const outcome = toDesktopSessionDispatchOutcome(sendResult, {
        source: `${channel}-runner`,
        context: buildSendContext(rowId),
      });
      const tryStartupFallback = async (
        startupErrData: unknown,
        startupReason?: string | null,
      ): Promise<boolean> => {
        if (
          !deps.tryModelGroupOverloadFallback ||
          item.turn.stopRequested ||
          state.disposalIntent ||
          !isChannelFallbackCandidateError(startupErrData, startupReason)
        ) {
          return false;
        }
        const [modelGroupAutoSwitch, botFallback] = await Promise.all([
          deps.canUseModelGroupOverloadFallback
            ? deps.canUseModelGroupOverloadFallback(rowId).catch(() => false)
            : Promise.resolve(false),
          deps.canUseBotRuntimeFallback
            ? deps.canUseBotRuntimeFallback(rowId).catch(() => false)
            : Promise.resolve(false),
        ]);
        const decision = decideChannelFallbackRecovery({
          errorData: startupErrData,
          errorReason: startupReason,
          sameSourceAttempt: item.turn.sameSourceOverloadRetryCount,
          totalAttempt: item.turn.overloadRetryCount,
          hasOutput: false,
          hadInTurnOverloadRetry: false,
          canSwitchAccount: false,
          modelGroupAutoSwitch,
          botFallback,
          fromStartupFailure: true,
        });
        if (decision.action !== 'switch-model-group') return false;
        showRecoveryNotice(item.turn, formatChannelRecoveryNotice(decision, startupErrData));
        // 必须先释放当前持有的 send 锁，再调用 maybeApplySessionRuntimeFallback（内部需获取同一把锁）。
        releaseAgentSwitchLock();
        releaseAgentSwitchLock = (): void => {};
        const hasImages =
          item.attachments.some((att) => att.kind === 'image') ||
          (Array.isArray(item.userMessage.content) &&
            item.userMessage.content.some((block) => block.type === 'image'));
        const suppression = { expectedSession: state.makerSession, anyForSession: true };
        expectedSessionCloses.set(rowId, suppression);
        let fallbackResult: ChannelModelGroupOverloadFallbackResult;
        try {
          fallbackResult = await deps.tryModelGroupOverloadFallback(rowId, {
            hasImages,
            ...(item.prePersistedUserMessage?.clientId
              ? { retryClientId: item.prePersistedUserMessage.clientId }
              : {}),
            accountUnavailable: decision.accountUnavailable,
            ...(decision.locationUnavailable ? { locationUnavailable: true } : {}),
            providerGroupExhausted: decision.providerGroupExhausted,
            fallbackReason: decision.cause,
            allowBotFallback: decision.allowBotFallback,
            isCurrent: () =>
              sessionStates.get(rowId) === state && !item.turn.stopRequested && !state.disposalIntent,
          });
        } catch (fallbackErr) {
          log.warn(
            `[${channel}/turn] startup Smart Routing fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
          );
          return false;
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (
          fallbackResult.outcome !== 'switched' ||
          sessionStates.get(rowId) !== state ||
          item.turn.stopRequested ||
          state.disposalIntent
        ) {
          return false;
        }
        item.turn.overloadRetryCount += 1;
        item.turn.sameSourceOverloadRetryCount = 0;
        releaseTurnInteractionRoute(item.turn, 'overload_retry');
        item.turn.releaseHeadlessSetupTurn?.();
        item.turn.releaseHeadlessSetupTurn = null;
        showRecoveryNotice(item.turn, formatChannelSourceSwitchNotice(fallbackResult.sourceSwitch, decision.cause));
        const idx = state.queue.indexOf(item.turn);
        if (idx >= 0) state.queue.splice(idx, 1);
        await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
        return true;
      };
      if (!outcome.dispatched) {
        if (turnChangeSetStarted) clearPendingTurnChangeSets(rowId);
        const rejected = !sendResult.accepted ? sendResult : null;
        const startupErrorData = {
          reason: outcome.reason,
          message: typeof rejected?.diagnostic === 'string' ? rejected.diagnostic : outcome.reason,
          ...(rejected?.upstreamStatus !== undefined ? { errorStatus: rejected.upstreamStatus } : {}),
        };
        if (await tryStartupFallback(startupErrorData, outcome.reason)) {
          return await dispatchQueuedSend(state, userId, item);
        }
        const localizedStartupError = subscriptionAccountErrorNotice(startupErrorData);
        await handleSendPreDispatchFailure(state, userId, {
          turn: item.turn,
          source: outcome.source,
          reason: outcome.reason,
          context: outcome.context,
          rawError: startupErrorData,
          ...(localizedStartupError ? { localizedError: localizedStartupError } : {}),
          onEarlyReject: item.onEarlyReject,
        });
        return { kind: 'rejected', reason: outcome.reason };
      }
      // Route side effects include the durable group cursor commit. The
      // provider has accepted this send now; invoking the callback here keeps
      // queued teardown and SESSION_RUNNING requeue paths from advancing it.
      await commitAcceptedRoute(item);
      return { kind: 'accepted', acceptedAt: acceptedAt || Date.now() };
    } catch (err) {
      if (turnChangeSetStarted) clearPendingTurnChangeSets(rowId);
      if (isImAccountScopeClosedError(err)) {
        const index = state.queue.indexOf(item.turn);
        if (index >= 0) state.queue.splice(index, 1);
        endOutboundTurnFor(item.turn);
        throw err;
      }
      // Disposal already settled this turn as aborted. A late preparation result
      // must not turn the explicit cancellation into another channel reply.
      if ((state.disposalIntent || item.turn.stopRequested) && item.turn.terminalKind === 'aborted') {
        if (err instanceof SessionCreationCleanupPendingError) {
          log.warn('session cleanup pending after cancelled dispatch', {
            source: 'session-cleanup',
            sessionId: hashLogSessionId(rowId),
            reason: 'SESSION_CLEANUP_PENDING',
            error: sanitizeSendOutcomeError(err),
          });
        }
        const index = state.queue.indexOf(item.turn);
        if (index >= 0) state.queue.splice(index, 1);
        await completeTurnCallbackAfterAck(item.turn);
        settleTurnTerminal(item.turn);
        if (!finishDeferredDetachIfIdle(state)) armDispatchRetry(state, userId);
        return { kind: 'rejected', reason: 'aborted' };
      }
      const turnPolicyFailureReason = classifyTurnPermissionPolicySendFailure(err, item, state);
      if (turnPolicyFailureReason) {
        await handleSendPreDispatchFailure(state, userId, {
          turn: item.turn,
          source: `${channel}-runner`,
          reason: turnPolicyFailureReason,
          context: buildSendContext(rowId),
          onEarlyReject: item.onEarlyReject,
        });
        return { kind: 'rejected', reason: turnPolicyFailureReason };
      }
      const normalized = normalizeSendError(err, failureSource);
      if (normalized.reason === 'SESSION_RUNNING') {
        releaseTurnInteractionRoute(item.turn, 'session_running_race');
        const i = state.queue.indexOf(item.turn);
        if (i >= 0) state.queue.splice(i, 1);
        // 回队重试沿用同一 turn 令牌(beginOutboundTurnFor 对已持令牌的 turn 是 no-op):
        // 这轮的回挂目标已在首次派发时领取, end 后再 begin 会让渠道二次领取——FIFO 已空
        // 时清掉槽位, 重试后的答案就不再挂回原提问(review P1)。令牌由该 turn 的终态、
        // 或回队条目被清理(clearPendingSends)时释放。
        if (state.detachDrainPromise) {
          await completeTurnCallbackAfterAck(item.turn);
          if (
            item.turn.queueMode === 'internal' &&
            output.kind === 'chunked-text' &&
            item.turn.chunkedReplyBegun
          ) {
            try {
              await output.commitFinal({
                userId,
                text: ui.agent.sendInternalError('session_detaching'),
                terminal: 'error',
                threadTs: item.turn.scopeKey,
                errorCode: 'session_detaching',
              });
            } catch {
              /* The session is already detaching; reporting remains best-effort. */
            }
          }
          finishDeferredDetachIfIdle(state);
          return { kind: 'busy', reason: 'session_detaching' };
        }
        if (item.queueMode === 'external') {
          await completeTurnCallbackAfterAck(item.turn);
          return { kind: 'busy', reason: 'session_running' };
        }
        state.sendQueue.unshift(item);
        log.info(
          `SESSION_RUNNING race for session=${rowId.slice(-8)} — requeued at head (pendingSends=${state.sendQueue.length})`,
        );
        await notifyQueuedPosition(userId, item, 1);
        armDispatchRetry(state, userId);
        return { kind: 'busy', reason: 'queued_internally' };
      }
      const canRecoverSendException =
        !item.turn.stopRequested &&
        !state.disposalIntent &&
        (
          (failureSource === 'session.send' && isChannelFallbackCandidateError(err)) ||
          (failureSource === 'session.prepare' && isPreDispatchFallbackCandidateError(err))
        );
      if (canRecoverSendException) {
        const [modelGroupAutoSwitch, botFallback, canSwitchAccount] = await Promise.all([
          deps.canUseModelGroupOverloadFallback
            ? deps.canUseModelGroupOverloadFallback(rowId).catch(() => false)
            : Promise.resolve(false),
          deps.canUseBotRuntimeFallback
            ? deps.canUseBotRuntimeFallback(rowId).catch(() => false)
            : Promise.resolve(false),
          failureSource === 'session.prepare' &&
            item.turn.overloadRetryCount === 0 &&
            deps.canSwitchAccount &&
            deps.prepareUnhealthySession &&
            isPreDispatchAccountSwitchError(err)
            ? deps.canSwitchAccount(rowId).catch(() => false)
            : Promise.resolve(false),
        ]);
        // Warm companion `prepareSend` runs before `prepareUnhealthySession`; when not owned by Smart Routing,
        // allow a single bounded authorized same-pool subscription account failover just like cold startup.
        if (
          failureSource === 'session.prepare' &&
          !modelGroupAutoSwitch &&
          canSwitchAccount &&
          deps.prepareUnhealthySession &&
          item.turn.overloadRetryCount === 0
        ) {
          releaseAgentSwitchLock();
          releaseAgentSwitchLock = (): void => {};
          let accountSwitched = false;
          try {
            accountSwitched = Boolean(await deps.prepareUnhealthySession(rowId));
          } catch (accountErr) {
            if (isImAccountScopeClosedError(accountErr)) throw accountErr;
            log.warn(
              `[${channel}/turn] warm preparation subscription account failover failed: ${accountErr instanceof Error ? accountErr.message : String(accountErr)}`,
            );
          }
          if (
            accountSwitched &&
            sessionStates.get(rowId) === state &&
            !item.turn.stopRequested &&
            !state.disposalIntent
          ) {
            item.turn.overloadRetryCount += 1;
            item.turn.sameSourceOverloadRetryCount = 0;
            releaseTurnInteractionRoute(item.turn, 'overload_retry');
            item.turn.releaseHeadlessSetupTurn?.();
            item.turn.releaseHeadlessSetupTurn = null;
            const idx = state.queue.indexOf(item.turn);
            if (idx >= 0) state.queue.splice(idx, 1);
            await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
            return await dispatchQueuedSend(state, userId, item);
          }
        }
        const decision = deps.tryModelGroupOverloadFallback
          ? decideChannelFallbackRecovery({
              errorData: err,
              sameSourceAttempt: item.turn.sameSourceOverloadRetryCount,
              totalAttempt: item.turn.overloadRetryCount,
              hasOutput: false,
              hadInTurnOverloadRetry: false,
              canSwitchAccount: false,
              modelGroupAutoSwitch,
              botFallback,
              fromStartupFailure: true,
            })
          : { action: 'stop' as const };
        if (decision.action === 'switch-model-group' && deps.tryModelGroupOverloadFallback) {
          showRecoveryNotice(item.turn, formatChannelRecoveryNotice(decision, err));
          releaseAgentSwitchLock();
          releaseAgentSwitchLock = (): void => {};
          const hasImages =
            item.attachments.some((att) => att.kind === 'image') ||
            (Array.isArray(item.userMessage.content) &&
              item.userMessage.content.some((block) => block.type === 'image'));
          const suppression = { expectedSession: state.makerSession, anyForSession: true };
          expectedSessionCloses.set(rowId, suppression);
          let fallbackResult: ChannelModelGroupOverloadFallbackResult | null = null;
          try {
            fallbackResult = await deps.tryModelGroupOverloadFallback(rowId, {
              hasImages,
              ...(item.prePersistedUserMessage?.clientId
                ? { retryClientId: item.prePersistedUserMessage.clientId }
                : {}),
              accountUnavailable: decision.accountUnavailable,
              ...(decision.locationUnavailable ? { locationUnavailable: true } : {}),
              providerGroupExhausted: decision.providerGroupExhausted,
              fallbackReason: decision.cause,
              allowBotFallback: decision.allowBotFallback,
              isCurrent: () =>
                sessionStates.get(rowId) === state && !item.turn.stopRequested && !state.disposalIntent,
            });
          } catch (fallbackErr) {
            log.warn(
              `[${channel}/turn] send-exception Smart Routing fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
            );
          } finally {
            expectedSessionCloses.delete(rowId);
          }
          if (
            fallbackResult?.outcome === 'switched' &&
            sessionStates.get(rowId) === state &&
            !item.turn.stopRequested &&
            !state.disposalIntent
          ) {
            item.turn.overloadRetryCount += 1;
            item.turn.sameSourceOverloadRetryCount = 0;
            releaseTurnInteractionRoute(item.turn, 'overload_retry');
            item.turn.releaseHeadlessSetupTurn?.();
            item.turn.releaseHeadlessSetupTurn = null;
            showRecoveryNotice(item.turn, formatChannelSourceSwitchNotice(fallbackResult.sourceSwitch, decision.cause));
            const idx = state.queue.indexOf(item.turn);
            if (idx >= 0) state.queue.splice(idx, 1);
            await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
            return await dispatchQueuedSend(state, userId, item);
          }
        }
      }
      const rejection = formatPreDispatchRejection(err, normalized);
      await handleSendPreDispatchFailure(state, userId, {
        turn: item.turn,
        source: normalized.source,
        reason: rejection.reason,
        context: buildSendContext(rowId),
        error: normalized.error,
        rawError: err,
        ...(rejection.localizedError ? { localizedError: rejection.localizedError } : {}),
        onEarlyReject: item.onEarlyReject,
      });
      return { kind: 'rejected', reason: rejection.reason };
    } finally {
      if (item.turn.permissionWait === permissionWait) item.turn.permissionWait = undefined;
      releaseAgentSwitchLock();
    }
  }

  function classifyTurnPermissionPolicySendFailure(
    error: unknown,
    item: QueuedSend,
    state: SessionState,
  ): string | null {
    if (!(error instanceof TurnPermissionPolicyUnsupportedError) || !item.turnPermissionPolicy) {
      return null;
    }
    const failureKind =
      state.makerSession.capabilities.turnPermissionPolicy?.supported?.supported === true
        ? 'mode'
        : 'agent';
    return `${error.code}:${failureKind}:${error.permissionMode}`;
  }

  async function beginChunkedReply(turn: TurnState): Promise<void> {
    if (
      turn.chunkedReplyBegun ||
      turn.queueMode !== 'internal' ||
      output.kind !== 'chunked-text' ||
      !output.beginReply
    ) {
      return;
    }
    turn.chunkedReplyBegun = true;
    try {
      await output.beginReply(turn.userId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`chunked-text beginReply failed (active-send fallback): ${msg}`);
    }
  }

  function effectiveRuntimeAuthRow(row: ImSessionRow): ImSessionRow {
    if (row.agentKind === 'acp') return row;
    const profile = getSessionRuntimeStartOverride(row.id, row.agentKind, row.agentDeviceId);
    return { ...row, model: profile.model ?? row.model,
      providerId: profile.providerId === undefined ? row.providerId : profile.providerId };
  }

  async function refreshSessionAfterPendingAgentSwitch(
    state: SessionState,
    sessionId: string,
    userId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<void> {
    const preparation = prepareSessionRuntime(state, sessionId, userId, options);
    runtimePreparations.set(sessionId, preparation);
    try {
      await preparation;
    } finally {
      if (runtimePreparations.get(sessionId) === preparation) runtimePreparations.delete(sessionId);
    }
  }

  async function prepareSessionRuntime(
    state: SessionState,
    sessionId: string,
    userId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<void> {
    if (!deps.acquirePendingAgentSwitch && !options?.forceRefresh) return;
    const previous = state.makerSession;
    const maker = getMaker();
    const [row] = await getDbClient()
      .drizzle.select()
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId))
      .limit(1);
    if (!row || row.status === 'archived' || row.status === 'deleted') {
      forgetClosedSession(
        sessionId,
        `session became ${row?.status ?? 'missing'} during route refresh`,
      );
      throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} is not active after deferred agent switch`);
    }
    let current = maker.getSession(sessionId);
    // apply 已提交 DB 但 bootstrap 失败时,直发路径也要像 makerSendTransaction 的
    // lazy-create 一样按最新 DB 行自愈,不能退回已关闭的 previous.send()。
    const unusable = describeUnusableRuntime(current);
    if (unusable) {
      log.info(`rebuilding ${unusable} runtime before send session=${sessionId.slice(-8)}`);
    }
    if (!current || unusable) {
      if (!row.workingDir) {
        throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} missing after deferred agent switch`);
      }
      const agentKind = toCoreEngineKind(row.agentKind);
      const startOverride = agentKind === 'acp'
        ? {}
        : getSessionRuntimeStartOverride(sessionId, agentKind, row.agentDeviceId);
      if (agentKind !== 'acp') {
        const nextProviderId = startOverride.providerId === undefined ? row.providerId ?? null : startOverride.providerId;
        if (options?.forceRefresh) {
          setSessionProvider(sessionId, nextProviderId);
        } else {
          hydrateSessionProvider(sessionId, nextProviderId);
        }
        setSessionEffort(sessionId, startOverride.model ? startOverride.effort : row.effort);
        setSessionFastMode(sessionId, startOverride.fastMode ?? row.fastMode ?? false);
      }
      // Maker retries the retired instance's close before publishing its replacement.
      // Keep this turn's observer alive across that exact instance's close event.
      rebuildingRuntimeCloses.add(current ?? previous);
      current = await runtime.createSession({
        id: sessionId,
        agentKind,
        workingDir: row.workingDir,
        model: row.model,
        ...(row.effort ? { effort: row.effort } : {}),
        permissionMode: row.permissionMode,
        ...(agentKind === 'acp' ? {} : { fastMode: row.fastMode }),
        // 保留 DB 的 null 语义：Pi 用 null 表示清除显式 provider，不能退化为 undefined。
        providerId: row.providerId,
        agentDeviceId: row.agentDeviceId ?? undefined,
        remoteHostId: row.remoteHostId ?? undefined,
        resumeSessionId: row.sdkSessionId ?? undefined,
        ...startOverride,
        vendorOptions: ownsChannelOutput(state)
          ? adapter.buildVendorOptions(userId, state.scopeKey)
          : undefined,
      });
      // A user archive/delete during the await still cancels this message.
      const [latest] = await getDbClient().drizzle.select().from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId)).limit(1);
      if (!latest || latest.status === 'archived' || latest.status === 'deleted') {
        // Terminal cleanup may have run before startup published this instance.
        // Retire only this replacement, never a later runtime for the same id.
        try {
          await retirePreparedRuntime(maker, current);
        } finally {
          // Failed native exit keeps Maker's ownership barrier, but terminal IM
          // state and observers must be removed even when no close event arrives.
          if (sessionStates.get(sessionId) === state) {
            forgetClosedSession(sessionId, 'session closed while rebuilding its runtime');
          }
        }
        throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} closed while rebuilding its runtime`);
      }
    }
    // Disposal may finish during either await above. Do not install an observer
    // after its owner has cleaned up: it could observe a later wiring of this id.
    if (sessionStates.get(sessionId) !== state) {
      if (state.disposalIntent === 'runtime' && sessionStates.get(sessionId)?.makerSession !== current) {
        await retirePreparedRuntime(maker, current);
      }
      throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} detached while preparing its runtime`);
    }
    if (current === previous) return;

    rebindSessionOutput(state, current, userId);
    wireSessionToIpcExternal(current);
  }

  async function retirePreparedRuntime(maker: MakerInstance, session: MakerSession): Promise<void> {
    try {
      await maker.closeSessionIfCurrent(session);
    } catch (cause) {
      // Only a confirmed teardown boundary gets the cleanup category. Never
      // remove Maker ownership while native exit is unconfirmed or start again.
      throw cause instanceof SessionCreationCleanupPendingError
        ? cause : new SessionCreationCleanupPendingError({ cause });
    }
  }

  function telegramOriginForTurn(state: SessionState, userId: string, scopeKey: string | undefined, requesterIsOwner: boolean, policy?: TurnPermissionPolicy) {
    const session = state.makerSession;
    const account = captureImAccountGeneration();
    const connected = im.getStatus?.();
    return telegramQuestionOrigin((answerSession) => {
      const status = im.getStatus();
      if (account === null || !isImAccountGenerationCurrent(account) ||
          answerSession !== session || state.makerSession !== session || sessionStates.get(session.id) !== state ||
          !ownsChannelOutput(state) || state.userId !== userId || state.scopeKey !== scopeKey ||
          connected?.kind !== 'connected' || status.kind !== 'connected' || status.appId !== connected.appId) return;
      state.replyRequesterIsOwner = requesterIsOwner;
      state.relayedTurn = true;
      updateReplyMediaScope(state);
    }, policy ? { session, policy } : undefined);
  }

  /**
   * 这个任务的输出只属于本渠道: 渠道自有任务, 或伙伴的 channel 专线。决定是否注入
   * 渠道 vendorOptions、是否回传非 IM 轮次(后台结果回原处)。
   */
  function ownsChannelOutput(state: SessionState): boolean {
    return !state.preserveSessionConfig || state.botLane === 'channel';
  }

  function updateReplyMediaScope(state: SessionState): void {
    state.replyMediaRelease?.();
    state.replyMediaRelease = undefined;
    if (!state.relayedTurn || !ownsChannelOutput(state) || state.queue.length ||
        state.makerSession.remoteHostId || !adapter.replyMediaScopeFor) return;
    const session = state.makerSession;
    const scope = adapter.replyMediaScopeFor(state.userId);
    const botId = scope.im.getBotId();
    state.replyMediaRelease = beginTelegramReplyMediaScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      scope: { ...scope, requesterIsOwner: state.replyRequesterIsOwner },
      isActive: () => sessionStates.get(session.id) === state &&
        state.makerSession === session && state.relayedTurn && state.queue.length === 0 &&
        im.getStatus().kind === 'connected' && scope.im.getBotId() === botId,
    });
  }

  /** Rebind observation without discarding accepted or queued IM messages. */
  function rebindSessionOutput(state: SessionState, current: MakerSession, userId: string): void {
    for (const unsubscribe of state.unsubscribers) {
      try {
        unsubscribe();
      } catch {
        /* closed old session listener */
      }
    }
    state.unsubscribers = [];
    state.makerSession = current;
    state.workingDir = current.workDir;
    state.unsubscribers.push(current.onEvent(handleEventFor(current.id, userId)));
  }

  /**
   * 当前 turn 收口后尝试派发下一条排队消息。空闲判定:
   *   - state.queue 空(本 session 没有未收口的本渠道 turn)
   *   - makerSession.isTurnRunning() false(接管模式下 desktop 侧也没在跑)
   * desktop 侧仍在跑时挂 retry timer 兜底 — 正常情况下它的 stray done 会先到。
   */
  function maybeDispatchNextQueued(state: SessionState, userId: string): void {
    if (state.waitingForAuthRetry || state.sendQueue.length === 0) return;
    if (state.queue.length > 0) return;
    if (state.scheduledTranspond || state.pendingTranspondFinals > 0) return;
    if (state.makerSession.isTurnRunning()) {
      armDispatchRetry(state, userId);
      return;
    }
    const next = state.sendQueue.shift();
    if (!next) return;
    void dispatchQueuedSend(state, userId, next).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`dispatchQueuedSend threw (queued path): ${msg}`);
    });
  }

  /** 单 timer, 不堆叠。 */
  function armDispatchRetry(state: SessionState, userId: string): void {
    if (state.dispatchRetryTimer) return;
    state.dispatchRetryTimer = setTimeout(() => {
      state.dispatchRetryTimer = null;
      maybeDispatchNextQueued(state, userId);
    }, DISPATCH_RETRY_MS);
  }

  /** 入队反馈：表情跟随排队状态，文字提示每条消息只发一次。 */
  async function notifyQueuedPosition(
    userId: string,
    item: QueuedSend,
    position: number,
  ): Promise<void> {
    if (adapter.silentQueue) return;
    if (adapter.queuedEmoji) {
      item.notified = true;
      replaceAckReaction(item.turn, adapter.queuedEmoji);
      return;
    }
    if (item.notified) return;
    item.notified = true;
    try {
      await im.sendMarkdownText(userId, ui.agent.queuedNotice(position), {
        threadTs: item.turn.scopeKey,
        // issue #1558: 排队提示属于排队那条消息, 直接挂回它; 不得领取 / 改向当前
        // 正在输出的 turn 的回挂目标。
        ...(item.turn.userMessageId ? { replyToMessageId: item.turn.userMessageId } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`queuedNotice send failed (non-fatal): ${msg}`);
    }
  }

  // ── per-session wiring (idempotent) ─────────────────────────────────────────

  /**
   * 缓存里的运行时还能不能收新输入。`null` = 可以继续用；否则返回不可用原因（写日志）。
   *
   * 只看对象身份不够：Maker 只在 status === 'closed' 时才把会话移出 activeSessions，
   * 拆除已开始（`hasStartedClosing()`，含 close 失败停住的实例）或 close 刚失败的
   * error 态仍是同一个实例，`session.send` 会直接抛「is closing / is in error state」。
   * `'aborting'` 不算不可用：那是同一轮 Stop 的瞬态，不应该为它重建运行时。
   */
  function describeUnusableRuntime(session: MakerSession | undefined): string | null {
    if (!session) return 'missing';
    // status 比「拆除已开始」更具体：close 失败停住的实例两者都成立，日志要写 error。
    const status = session.getStatus();
    if (status === 'closed' || status === 'error') return `status=${status}`;
    return session.hasStartedClosing() ? 'closing' : null;
  }

  async function ensureSessionWired(target: RouteTarget, userId: string): Promise<SessionState> {
    const existing = sessionStates.get(target.row.id);
    if (existing) {
      if (existing.detachDrainPromise) {
        const outcome = await existing.detachDrainPromise;
        if (outcome === 'cancelled') {
          throw createSessionUnavailableError(
            'SESSION_CLOSING', `session wiring cancelled during cleanup: ${target.row.id}`,
          );
        }
        return ensureSessionWired(target, userId);
      }
      if (target.attached && !existing.attached) {
        existing.attached = true;
        existing.preserveSessionConfig = true;
        existing.userId = userId;
        existing.scopeKey = target.scopeKey;
        for (const entry of takePendingInteractionsForSession(target.row.id)) {
          void publishMigratedInteraction(entry, userId, target.row.id, target.scopeKey);
        }
      }
      if (target.botOwned && existing.botLane !== target.botOwned.lane) {
        existing.botLane = target.botOwned.lane;
        existing.preserveSessionConfig = true;
      }
      return existing;
    }
    const preparation = runtimePreparations.get(target.row.id);
    if (preparation) {
      // The old owner may have been disposed after reading pre-switch config.
      // Let it retire its exact result before creating with the latest task row.
      await preparation.catch(() => {});
      const latest = await repo.peekSessionById(target.row.id);
      if (!latest) throw createSessionUnavailableError('SESSION_CLOSED', `session ${target.row.id} unavailable after runtime preparation`);
      return ensureSessionWired({ ...target, row: latest }, userId);
    }
    const inFlight = wiringInFlight.get(target.row.id);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        return await wireSessionInternal(target, userId);
      } finally {
        wiringInFlight.delete(target.row.id);
      }
    })();
    wiringInFlight.set(target.row.id, promise);
    return promise;
  }

  /**
   * /ctr 接管成功后立刻调一次 — 把 wireSessionInternal 从 lazy (等渠道第一条
   * 消息) 提前到 attach 完成立刻执行。两个目的:
   *   1. 立即把 setInteractionListener 切到本渠道, 后续 desktop agent 跑出来
   *      的新 interaction 直接走渠道卡片
   *   2. 立即触发 takePendingInteractionsForSession, 把 desktop 那边正在等
   *      用户答复的 pending 卡片"原地搬到渠道"(否则用户接管完不发消息就以为
   *      bot 卡了, 因为他不知道 wire 是 lazy 的)
   *
   * binding 没命中(resolveRouteTarget 走 default 分支) 时是 noop —— 这样调用方
   * 不需要自己判断 attach 是否真成功, 安全 fire-and-forget。
   */
  async function prewireAttachedSession(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<void> {
    const target = await resolveExistingRouteTarget(botContextId, userId, scopeKey);
    if (!target) return;
    if (!target.attached) return;
    await ensureSessionWired(target, userId);
  }

  async function replyMissingAuth(
    userId: string,
    auth: ImAuthRouteStatus & { agentKind: EngineKind; model: string },
    scopeKey?: string,
    attached = false,
  ): Promise<void> {
    log.info(
      `no auth configured for agent=${auth.agentKind} provider=${auth.providerId ?? 'default'} ` +
        `missing=${auth.missing} userId=...${userId.slice(-8)} — agent NOT invoked`,
    );
    try {
      const message = ui.agent.authMissing?.({ ...auth, attached }) ?? ui.agent.apiKeyMissing;
      await im.sendText(userId, message, { threadTs: scopeKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`apiKeyMissing send failed (non-fatal): ${msg}`);
    }
  }

  async function finalizeTurnStream(
    turn: TurnState,
    finalView: string,
    process?: StreamingProcessRecord,
  ): Promise<void> {
    const handle = turn.streamingHandle;
    if (!handle) return;
    try {
      if (output.kind === 'rich-card') {
        for (const absPath of turn.mediaAbsPaths) handle.addExtraImageAbsPath?.(absPath);
      }
      if (process) await handle.finalize(finalView, { process });
      else await handle.finalize(finalView);
    } catch (err) {
      if (output.kind === 'chunked-text') {
        turn.terminalKind = 'error';
        turn.terminalErrorCode = 'terminal_output_commit_failed';
      }
      log.warn(
        `streamingHandle.finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function sendTurnMediaFiles(turn: TurnState): Promise<void> {
    if (output.kind !== 'rich-card') return;
    for (const absPath of turn.mediaAbsPaths) {
      await output.im.sendFile(turn.userId, absPath, undefined, { threadTs: turn.scopeKey });
    }
  }

  async function handleSessionWiringBusy(userId: string, turn: TurnState): Promise<void> {
    log.info(`session wiring hit credential busy for userId=...${userId.slice(-8)}`);
    await completeTurnCallbackAfterAck(turn);
    try {
      await im.sendText(userId, ui.agent.credentialBusy, { threadTs: turn.scopeKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`credentialBusy send failed (non-fatal): ${msg}`);
    }
  }

  function authCheckDeps(): ImAuthCheckDeps {
    return {
      checkRemoteRoute: runtime.readRemoteProviderRoute,
      readXdGatewayApiKey,
      hasCustomProviderKey,
      getAgentAuthState: (agentKind) => getMaker().getAgentAuthState(agentKind),
      listProviders: () => listImProviders(),
      warn: (message) => log.warn(message),
    };
  }

  async function wireSessionInternal(target: RouteTarget, userId: string): Promise<SessionState> {
    const { row, attached } = target;
    // 伙伴任务同样保留任务自己的配置(标题 / 模型 / 权限来自伙伴)。
    const preserveSessionConfig =
      attached || target.notificationReply === true || target.botOwned !== undefined;
    const botLane = target.botOwned?.lane ?? null;
    const maker = getMaker();
    ensureMakerCloseSubscription(maker);

    // Spawn 配置: attached 模式 (接管 desktop session) 不传 vendorOptions —
    // 让接管期间 SDK 实例跟 desktop 自己 spawn 时一致 (方案 A: 接管期间
    // send_file_to_user 不可用, 但 user 发文件给 agent 仍 OK 因为走 content
    // blocks 不依赖 MCP)。非 attached 模式 (渠道默认 session) 走渠道
    // vendorOptions, 保持 B' 行为不变。
    // 注: maker.createSession({id}) 是按 id 单例, 命中 activeSessions 直接复用,
    // 这里传的 vendorOptions 只在首次 spawn 时生效。
    // 伙伴 channel 专线只服务这个渠道, 照常挂渠道工具; 伙伴主任务与桌面共用,
    // 不注入渠道 vendorOptions(其中的 source 会把桌面里的 Setup 交互判成 headless)。
    const vendorOptions = !preserveSessionConfig || botLane === 'channel'
      ? adapter.buildVendorOptions(userId, target.scopeKey)
      : undefined;
    // 把会话持久化的 providerId 灌进 session-provider-store —— 路由层(loopback proxy
    // routingTransform)读它决定走哪个供应商上游/钥匙。进程重启后 IM turn 首次起会话时,
    // 内存 store 是空的;不 hydrate 的话 /model 选过的供应商会丢、回落默认路由。对齐
    // renderer 开会话(register.ts)与 scheduler(runner.ts)的 hydrate 时机。
    const startOverride = row.agentKind === 'acp'
      ? {}
      : getSessionRuntimeStartOverride(row.id, row.agentKind, row.agentDeviceId);
    if (row.agentKind !== 'acp') {
      hydrateSessionProvider(row.id, startOverride.providerId === undefined ? row.providerId : startOverride.providerId);
      // bridge 会话态(effort / fast)同点 hydrate —— chatgpt/ / xai/ 模型经 IM 触发 turn 时,
      // compat-proxy 路由决策从这两个 store 读出闭包进订阅 handler(与 register.ts bootstrapSession 对齐)。
      setSessionEffort(row.id, startOverride.model ? startOverride.effort : (row.effort || undefined));
      setSessionFastMode(row.id, startOverride.fastMode ?? row.fastMode ?? false);
    }
    // 接管路径: 必须传 resumeSessionId 让 Claude SDK 用 desktop 留下的 sdkSessionId
    // resume, 否则 maker.activeSessions 没该 row.id 时会 spawn 全新空会话——oneshot
    // "总结当前状态" 就变成总结空会话, agent 输出短促/无内容; 用户看到渠道卡片
    // 停在 "灵感正在路上..." 然后秒收 finalize, 像是没回应 (Bug 2)。
    // 非接管路径 (渠道默认 session) 也带上, 进程重启后能继续之前的会话。
    const makerSession = await runtime.createSession({
      id: row.id,
      agentKind: row.agentKind,
      workingDir: row.workingDir,
      model: row.model,
      ...(row.effort ? { effort: row.effort } : {}),
      permissionMode: row.permissionMode,
      fastMode: row.fastMode,
      // 保留 DB 的 null 语义：Pi 用 null 表示清除显式 provider，不能退化为 undefined。
      providerId: row.providerId,
      agentDeviceId: row.agentDeviceId ?? undefined,
      remoteHostId: row.remoteHostId ?? undefined,
      ...startOverride,
      // 行总是先由 repo 建好, maker 复用已有 row 时该 title 不会生效 —
      // 仅作防御兜底(原 feishu 实现传 '飞书会话' 字面量, 语义等价)。
      title: preserveSessionConfig ? undefined : adapter.sessions.defaultTitle(userId),
      vendorOptions,
      resumeSessionId: row.sdkSessionId ?? undefined,
    });

    // 把 desktop 端的 IPC fan-out (broadcastToAllWindows + messagePersistBroadcaster
    // 的 assistant / tool_use / tool_result / thinking 落库 + 默认 interaction
    // listener) 装到这个 session 上 —— **接管与渠道默认 session 都要 wire**。
    // 不 wire 的话渠道默认 session 在 desktop 里只有 user + 最终回复两头、过程
    // 全空,实时也看不到(scheduler / hook-control 两条 headless 链路同款老坑,
    // 先例见 scheduler-host/runner.ts 与 hook-control/session-runner.ts)。
    // assistant 文本自此由 messagePersistBroadcaster 单点落库,本模块不再自写
    // (见 handleTurnDoneAsync)。wireSessionToIpcExternal 内部用 wiredSessionsById
    // 守重,重复调安全。下方 setInteractionListener 会把 wire 装上的 desktop
    // interaction listener 覆盖回渠道卡片版,顺序不能颠倒。
    wireSessionToIpcExternal(makerSession);

    const state: SessionState = {
      makerSession,
      preserveSessionConfig,
      userId,
      workingDir: row.workingDir,
      scopeKey: target.scopeKey,
      queue: [],
      sendQueue: [],
      dispatchRetryTimer: null,
      unsubscribers: [],
      detachDrainPromise: null,
      resolveDetachDrain: null,
      attached,
      botLane,
      scheduledTranspond: null,
      pendingTranspondTokenRate: null,
      pendingTranspondFinals: 0,
      relayedTurn: false,
    };
    sessionStates.set(row.id, state);

    // 注册本渠道自己的 onEvent listener — multi-listener 语义, 跟 desktop 那个
    // (如果存在) 并存。事件 fan-out 给 streamingHandle / 渠道卡片。
    state.unsubscribers.push(makerSession.onEvent(handleEventFor(row.id, userId)));

    // 接管模式: 把 desktop 那边已经在等的 InteractionRequest "原地搬到渠道"。
    // 场景: 用户在 desktop 触发了 agent → agent 发出 permission/ask/plan 卡片 →
    // desktop 卡片显示在等用户答 → 用户改用渠道 /ctr 接管。这种情况下 SDK 那侧
    // 那个 InteractionResolver Promise 还在等 desktop resolve, 而 desktop UI
    // 卡片现在被关掉(broadcast INTERACTION_DISMISSED), 渠道侧需要重新发卡片
    // 让用户能在渠道答复, 答复时直接 resolve 原 SDK Promise。
    // No-op 的常见情况: 没有 in-flight pending(idle session 接管), takePending
    // 返回空数组直接跳过。
    if (attached) {
      const taken = takePendingInteractionsForSession(row.id);
      for (const entry of taken) {
        void publishMigratedInteraction(entry, userId, row.id, target.scopeKey);
      }
      if (taken.length > 0) {
        log.info(
          `migrated ${taken.length} pending interaction(s) from desktop → ${channel} for session=${row.id.slice(-8)}`,
        );
      }
    }

    // No auto-cleanup: IM sessions stay wired for the process lifetime.
    // (Original bot did the same — turn queue handles concurrency, sessions
    // are long-lived per (bot, user) pair.)

    log.info(
      `wired session=${row.id.slice(-8)} for userId=...${userId.slice(-8)} attached=${attached}`,
    );
    return state;
  }

  /**
   * 把一条从 desktop "搬过来" 的 pending interaction 重新发成渠道卡片, 并把
   * cardActionHandler 触发回调时的 resolve 直接桥接到原 desktop pending 的
   * resolve fn (后者就是 SDK InteractionResolver 在 await 的那个 Promise 的
   * resolve, 由 installDesktopInteractionListener 给到的)。
   *
   * 跟 handleInteractionFor 走的是同一套 cardBuilders + registerPending* 逻辑,
   * 只是 register 用低级版 registerPendingExternal 注入外部 resolve 而非自创建
   * Promise —— 这样渠道 cardActionHandler 一通 lookupPending → resolvePending
   * 就直接 resolve 到 SDK 那边, 中间不用桥接转发。
   *
   * 失败处理: 卡片发不出 / register 冲突时, 必须用 entry.resolve 给一个 deny
   * (或 ask 的空 answers) 兜底 —— 否则 SDK 那个 Promise 永远等不到结果, agent
   * 整个 turn 卡死。
   */
  async function publishMigratedInteraction(
    entry: {
      sharedPermission?: SharedPermission;
      requestId: string;
      request: InteractionRequest;
      resolve: (decision: InteractionDecision) => void;
    },
    userId: string,
    localSessionId: string,
    scopeKey?: string,
  ): Promise<void> {
    const { request: req, resolve } = entry;
    if (entry.sharedPermission) {
      const decision = await handleInteractionFor(localSessionId, userId, scopeKey)(req, entry.sharedPermission);
      entry.sharedPermission.decide(decision);
      return;
    }
    log.info(
      `publishMigrated kind=${req.kind} requestId=...${req.requestId.slice(-8)} session=...${localSessionId.slice(-8)}`,
    );

    if (!richIm) {
      try {
        if (adapter.handleTextInteraction) {
          resolve(await adapter.handleTextInteraction(userId, req));
        } else {
          const kind = req.kind as InteractionDecision['kind'];
          resolve(
            kind === 'ask_user_question'
              ? { kind, answers: {} }
              : { kind, behavior: 'deny', reason: 'rich_output_not_supported' },
          );
        }
      } catch (err) {
        const kind = req.kind as InteractionDecision['kind'];
        const msg = err instanceof Error ? err.message : String(err);
        resolve(
          kind === 'ask_user_question'
            ? { kind, answers: {} }
            : { kind, behavior: 'deny', reason: `text interaction failed: ${msg}` },
        );
      }
      return;
    }

    let spec: InteractiveCardSpec | null = null;
    switch (req.kind) {
      case 'permission':
        spec = cards.buildPermissionCard(req);
        break;
      case 'ask_user_question':
        spec = cards.buildAskUserCard(req);
        break;
      case 'plan_review':
        spec = cards.buildPlanReviewCard(req);
        break;
      default: {
        // exhaustive: InteractionRequest 加新 kind 时这里编译失败, 强制加分支
        const _exhaustive: never = req;
        void _exhaustive;
        return;
      }
    }
    if (!spec) {
      // ask_user_question 没问题项 — 自动空答即可
      const kind = req.kind as InteractionDecision['kind'];
      resolve(
        kind === 'ask_user_question'
          ? { kind, answers: {} }
          : { kind, behavior: 'deny', reason: 'no_card' },
      );
      return;
    }

    const migratedSourceMessageId =
      sessionStates.get(localSessionId)?.queue[0]?.userMessageId ?? undefined;
    let messageId: string;
    try {
      const result = await richIm.sendInteractiveCard(userId, spec, {
        threadTs: scopeKey,
        // **只有授权卡**转宿主私聊: 群里的授权卡消不掉且只有宿主能答。问答 / 计划审阅
        // 留在原 lane(它们在群里可见是合理的), 命令卡与会话选择卡更不能转 —— 那会让
        // 回调落到私聊锁上。
        ...(req.kind === 'permission'
          ? groupApprovalOwnerDmOptions(migratedSourceMessageId)
          : {}),
      });
      messageId = result.messageId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`publishMigrated sendInteractiveCard failed: ${msg}`);
      const kind = req.kind as InteractionDecision['kind'];
      resolve(
        kind === 'ask_user_question'
          ? { kind, answers: {} }
          : { kind, behavior: 'deny', reason: `card send failed: ${msg}` },
      );
      return;
    }

    try {
      // 授权卡已转投 owner 私聊 — 立刻在原群/话题 lane 留指路提示
      // (与 handleInteractionFor 同款; 私聊 lane 卡片就在原地, 不需要)。
      if (
        req.kind === 'permission' &&
        userId.startsWith('g/') &&
        adapter.ui.cards.permission.dmRoutedNotice
      ) {
        try {
          const notice = adapter.ui.cards.permission.dmRoutedNotice;
          const text = typeof notice === 'function' ? notice(req.toolName) : notice;
          await im.sendText(userId, text, {
            threadTs: scopeKey,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`dm routed notice send failed (non-fatal): ${msg}`);
        }
      }
      registerPendingExternal(
        req.requestId,
        req.kind as InteractionDecision['kind'],
        messageId,
        resolve,
        (err) => {
          // reject 兜底 — registerPendingExternal 自己只在 duplicate requestId 时
          // 抛, 触发不到这条; 但留着保持类型对称。
          const kind = req.kind as InteractionDecision['kind'];
          resolve(
            kind === 'ask_user_question'
              ? { kind, answers: {} }
              : { kind, behavior: 'deny', reason: err.message },
          );
        },
        {
          owner: pendingOwner,
          ...(req.kind === 'permission'
            ? { permissionRequest: req, permissionCard: { title: spec.title ?? '', body: spec.body } }
            : askMultiExtras(req)),
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`publishMigrated registerPendingExternal failed: ${msg}`);
      const kind = req.kind as InteractionDecision['kind'];
      resolve(
        kind === 'ask_user_question'
          ? { kind, answers: {} }
          : { kind, behavior: 'deny', reason: `register failed: ${msg}` },
      );
    }
  }

  /** Add the channel and optional context to a single shared model completion. */
  async function composeOrGenerateTitle(
    sessionId: string,
    userId: string,
    scopeKey: string | undefined,
    text: string,
    fallbackPrefix: string,
    initialTitle = FBOT_DRAFT_TITLE,
  ): Promise<string | null> {
    const composeTitle = adapter.sessions.composeGeneratedTitle;
    return generateAndPersistFbotTitle(sessionId, text, fallbackPrefix, initialTitle,
      composeTitle ? topic => composeTitle(userId, scopeKey, topic, sessionId) : undefined);
  }

  /**
   * 接管 session 首条消息触发的 title 生成 — 仅当当前 title 还是 'FBot · New'
   * 草稿占位时执行, 否则 noop (说明已经生成过了)。
   *
   * 命名与渠道默认会话对齐: 有 composeGeneratedTitle 的渠道(feishu)走同一条
   * 拼装路径(话题 lane 与普通话题会话同名族), compose 不适用(DM)回落渠道
   * generatedTitlePrefix(飞书 · 主题); 其它渠道保持 'FBot · {简介}'。
   *
   * 用 drizzle 查 title 而不是从 row 里带 — row 来自 resolveRouteTarget 早一步,
   * 几十毫秒内 title 不会变, 但显式查一次更稳 (避免读到已被并发更新的旧值, 虽然
   * messageHandler 的 per-user lock 已经避免了并发, 这里再加一道防御)。
   *
   * 失败/查不到都 swallow — title 生成是 nice-to-have, 不能阻塞主流程。
   */
  async function maybeGenerateFbotTitleOnFirstMessage(
    sessionId: string,
    text: string,
    ctx?: {
      botContextId: string;
      userId: string;
      scopeKey?: string;
      workingDir: string;
    },
  ): Promise<void> {
    try {
      const db = getDbClient().drizzle;
      const rows = await db
        .select({ title: sessionsTable.title })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId))
        .limit(1);
      if (rows[0]?.title !== FBOT_DRAFT_TITLE) return;
      const configuredPrefix = adapter.sessions.generatedTitlePrefix;
      const fallbackPrefix =
        typeof configuredPrefix === 'function' ? configuredPrefix() : configuredPrefix;
      const title = ctx
        ? await composeOrGenerateTitle(
            sessionId,
            ctx.userId,
            ctx.scopeKey,
            text,
            fallbackPrefix ?? FBOT_TITLE_PREFIX,
          )
        : await generateAndPersistFbotTitle(sessionId, text);

      // thread 模型的"新建+接管": 标题生成后把锚点/root 卡也升级成正式标题
      // (此前是「新会话(刚建好)」占位), 顶层一眼能看出 thread 对应哪条会话。
      // 保留 🚪 退出按钮(updateInteractiveCard 是全量覆盖)。
      const threadUiPack = adapter.ui.thread;
      if (!richIm || !title || !adapter.threadScoped || !threadUiPack || !ctx?.scopeKey) return;
      const anchorId = bindingStore.getAttachCardMessageId({
        channel,
        botContextId: ctx.botContextId,
        userId: ctx.userId,
        scopeKey: ctx.scopeKey,
      });
      if (!anchorId) return;
      const card = threadUiPack.takeoverCard(title, path.basename(ctx.workingDir));
      await richIm.updateInteractiveCard(anchorId, {
        title: card.title,
        body: card.body,
        buttons: [
          {
            id: 'control:thread-exit',
            label: threadUiPack.btnExitTakeover,
            payload: { botAppId: ctx.botContextId },
          },
        ],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`maybeGenerateFbotTitleOnFirstMessage failed (non-fatal): ${msg}`);
    }
  }

  /**
   * 渠道默认(非接管)会话的标题生成 — 用首条消息 oneshot 起名(渠道前缀,
   * 如 'Slack · ' / '飞书 · ')。
   *   - threadScoped(slack): 新 thread 会话触发, 落库后把 thread 名片卡升级
   *     为正式标题;
   *   - 非 threadScoped(feishu/discord): 新上下文(建行 / /new 后)的首条
   *     消息触发, 只改库不发卡(这类渠道没有 thread 名片)。
   * 失败 swallow — 标题保持原样, 不阻塞主流程。
   */
  async function maybeGenerateImSessionTitle(
    sessionId: string,
    userId: string,
    scopeKey: string | undefined,
    text: string,
    headerCardId: string | null,
    initialTitle: string,
  ): Promise<void> {
    const threadUiPack = adapter.ui.thread;
    const configuredPrefix = adapter.sessions.generatedTitlePrefix;
    const composeTitle = adapter.sessions.composeGeneratedTitle;
    if (
      configuredPrefix === undefined &&
      !composeTitle &&
      !(adapter.threadScoped && threadUiPack)
    )
      return;
    const prefix = typeof configuredPrefix === 'function' ? configuredPrefix() : configuredPrefix;
    try {
      // The same completion supplies the subject for both the task and its IM card.
      const title = await composeOrGenerateTitle(
        sessionId,
        userId,
        scopeKey,
        text,
        prefix ?? FBOT_TITLE_PREFIX,
        initialTitle,
      );
      if (!richIm || !title || !headerCardId || !threadUiPack) return;
      await richIm.updateInteractiveCard(headerCardId, {
        ...threadUiPack.sessionHeaderTitled(title),
        buttons: [],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`maybeGenerateImSessionTitle failed (non-fatal): ${msg}`);
    }
  }

  /**
   * 给用户消息加一个"已收到"表情,返回 reaction token(失败/异常/渠道不支持
   * 返 null,emoji 是 nice-to-have)。caller 把 promise 挂在 TurnState 上,turn
   * 结束时 cancelAckReaction 负责把这个表情撤掉。
   */
  async function ackProcessing(messageId: string): Promise<string | null> {
    try {
      return (await im.reactToMessage?.(messageId, adapter.processingEmoji)) ?? null;
    } catch {
      return null;
    }
  }

  /** 复用 ack 句柄串接状态切换，迟到的表情仍由现有终态清理接管。 */
  function replaceAckReaction(turn: TurnState, emoji: string): void {
    const messageId = turn.userMessageId;
    if (!messageId) return;
    const previous = turn.ackReactionIdPromise;
    const next = Promise.resolve(previous)
      .catch(() => null)
      .then(async (reactionId) => {
        // 已被下一次状态切换或收口接管：把现有 token 交给接管者清理。
        if (turn.ackReactionIdPromise !== next) return reactionId;
        try {
          if (reactionId) await im.removeMessageReaction?.(messageId, reactionId);
        } catch {
          return reactionId;
        }
        if (turn.ackReactionIdPromise !== next) return null;
        try {
          return (await im.reactToMessage?.(messageId, emoji)) ?? null;
        } catch {
          return null;
        }
      });
    turn.ackReactionIdPromise = next;
  }

  /**
   * 撤掉**调用方交进来的** ack 表情 —— 只用在 TurnState 还没建起来就 rejected
   * 的路径上(missing_auth)。那个表情是调用方在 dispatch 之前打的, 这里不撤就
   * 永久卡在用户消息上。turn 建起来之后的清理照旧走 cancelAckReaction。
   */
  async function discardHandedOverAck(
    messageId: string,
    promise: Promise<string | null> | null | undefined,
  ): Promise<void> {
    if (!promise || !messageId) return;
    try {
      const reactionId = await promise;
      if (reactionId) await im.removeMessageReaction?.(messageId, reactionId);
    } catch {
      /* 忽略失败：表情清理是尽力而为。 */
    }
  }

  /**
   * Turn 结束时撤掉之前 ackProcessing 加的表情。等待 ack promise(此时可能
   * 早已 resolve,也可能仍在飞行中),拿到 reaction token 后调 removeReaction。
   * 任何环节失败都吞掉，这是 ack 的清理动作，不能影响 turn 结束流程。
   */
  async function cancelAckReaction(
    turn: TurnState,
    opts: { terminal?: boolean } = {},
  ): Promise<void> {
    if (!turn.ackReactionIdPromise || !turn.userMessageId) return;
    const promise = turn.ackReactionIdPromise;
    turn.ackReactionIdPromise = null;
    try {
      const reactionId = await promise;
      if (!reactionId) return;
      // 真正跑完的 turn 可把"已收到"替换成结果表情(telegram: 👍/👎;
      // setMessageReaction 整组替换, 旧 ack 一并被顶掉)。
      const terminalEmoji =
        opts.terminal && adapter.terminalReactionEmoji
          ? adapter.terminalReactionEmoji(turn.terminalKind)
          : null;
      if (terminalEmoji) {
        // 替换成功(返回 token)即顶掉旧 ack;返回 null = 渠道本轮拒放表情
        // (如 telegram 在 turn 进行中被切到 emoji off)— 必须回落撤 ack,
        // 否则 👀 永久卡在用户消息上。
        const replaced = await im.reactToMessage?.(turn.userMessageId, terminalEmoji);
        if (replaced) return;
      }
      await im.removeMessageReaction?.(turn.userMessageId, reactionId);
    } catch {
      /* 忽略失败：表情清理是尽力而为。 */
    }
  }

  // ── event routing ───────────────────────────────────────────────────────────

  function handleEventFor(localSessionId: string, userId: string) {
    return (event: AgentEvent) => {
      if (isImSubagentEvent(event) || event.turnScope === 'background') return;
      const state = sessionStates.get(localSessionId);
      if (!state) return;
      const turn = state.queue[0];
      if (!turn) {
        // 只回传自动执行：scheduler 轮次，以及渠道自有任务里其它任务来信或 Agent 自己唤醒
        // (后台任务完成通知，没有任何发送)触发的轮次。桌面输入留在桌面。通知回复只临时
        // 使用普通任务，不建立持续转播；接管普通任务仍仅转播 scheduler。已开始的转播持续到
        // 收口(含 silent-stop 自动续跑)。伙伴 channel 专线只服务这个渠道, 同样回传;
        // 伙伴主任务与桌面共用, 不回传。
        const channelOwned = ownsChannelOutput(state);
        if (
          state.scheduledTranspond !== null ||
          (event.turnOrigin?.kind === 'scheduler' && (channelOwned || state.attached)) ||
          (channelOwned && state.relayedTurn)
        ) {
          transpondScheduledEvent(state, event);
        }
        // done / 终止型 error 同时是"session 空闲了"的信号 — 触发排队消息派发。
        // 非终止 error 表示底层仍在自动恢复，不能抢跑下一条消息（放行排队消息会让
        // 下一条撞上 SESSION_RUNNING）。
        if (isProductTurnDoneEvent(event) || isTerminalAgentErrorEvent(event)) {
          state.relayedTurn = false;
          updateReplyMediaScope(state);
          maybeDispatchNextQueued(state, userId);
          return;
        }
        // 其它 stray(idle status 等)安静忽略。
        if (event.type !== 'status' && event.type !== 'session_id') {
          log.debug(`stray event type=${event.type} (no active turn)`);
        }
        return;
      }
      if (turn.overloadRetryPending || turn.overloadRetryTimer !== null) {
        // 失败轮次已进入外层过载重试判定/退避：忽略该轮的尾帧（例如 Codex
        // turn/completed(failed) 在终态 error 之后补发的同代次 done），防止误把半截回答
        // 按成功收口并取消重试。
        return;
      }
      switch (event.type) {
        case 'text':
          return handleTextEvent(turn, event);
        // Keep reasoning private on Feishu/Discord. Slack hook-control has an
        // explicit live-work surface and opts into the compact thinking row.
        case 'thinking': {
          const data = event.data as { text?: unknown; stage?: unknown } | null;
          if (
            data &&
            (data.stage === 'redacted' ||
              (typeof data.text === 'string' && data.text.trim().length > 0))
          ) {
            turn.hadOutput = true;
          }
          return;
        }
        case 'tool_use':
          // 过程展示: 折叠进卡片顶部的滚动时间线(turnActivity.ts), 让用户在
          // 长 agentic turn 里看到"正在干什么", 而不是盯占位符干等结果。
          return handleToolUseEvent(turn, event);
        case 'tool_result_full':
          return handleToolResultFullEvent(turn, event);
        case 'done':
          // The provider may emit a claim-bearing SDK boundary before an
          // automatic continuation. Keep the same IM turn/card alive; only
          // the following unclaimed done is the product completion.
          if (isTurnContinuationBoundaryEvent(event)) return;
          // silent-stop done(上游用空内容静默收尾): 不当普通 done 收口 —
          // 守卫可能自动续跑,续跑轮事件要继续流进本 turn 的卡片,
          // 见 handleSilentStopDone。
          if ((event.data as { silentStop?: boolean } | null)?.silentStop === true) {
            return handleSilentStopDone(state, userId);
          }
          return handleTurnDoneAsync(state, userId);
        case 'error':
          // 可重试错误只是进行中状态；保持当前 turn、卡片和排队消息不动，
          // 等后续 text / done 或终止型 error 正常收口。顺带把「正在自动重试」透进
          // 过程区——Codex 的网络重连(#790)与两侧的过载自动重试都走这条，零产出时
          // 渠道那条消息本来一帧都收不到。
          if (!isTerminalAgentErrorEvent(event)) {
            return handleRetryNoticeEvent(turn, event);
          }
          if (
            state.queue[0] === turn &&
            !turn.done &&
            !turn.stopRequested &&
            !turn.overloadRetryPending &&
            !turn.overloadRetryTimer &&
            turn.overloadRetryItem &&
            (
              (isChannelOverloadError(event.data) &&
                (isChannelOverloadRetryable(event.data) ||
                  Boolean(deps.canSwitchAccount) ||
                  Boolean(deps.canUseModelGroupOverloadFallback) ||
                  Boolean(deps.canUseBotRuntimeFallback))) ||
              (isChannelFallbackCandidateError(event.data) &&
                (Boolean(deps.canSwitchAccount) ||
                  Boolean(deps.canUseModelGroupOverloadFallback) ||
                  Boolean(deps.canUseBotRuntimeFallback)))
            )
          ) {
            void tryScheduleOverloadRetry(state, userId, turn, event.data);
            return;
          }
          return handleTurnErrorAsync(state, userId, event.data);
        case 'session_id':
          // Maker owns native ID persistence for every transport.
          return;
        case 'status':
          // 只记头部 tok/s; 由 activity ticker 带出, 不为速度读数单独刷卡片。
          turn.presenter.applyStatus(event);
          return;
        // tool_result (summary) / thinking / etc. → not surfaced
        default:
          return;
      }
    };
  }

  /**
   * 从一段 tool_result 全文里抽出可推到 IM 聊天的 xdt-image URL。
   *
   * 跟 desktop renderer 的 extractToolResultMedia (AgentActionRow.tsx) 语义
   * 必须一致 — 包括尊重 `_xdt_render_image: false` sentinel (read_by_url
   * 读文档时注图但不希望刷屏的场景)。漏 sentinel 会导致用户让 agent "总结这篇
   * 文档" 时, IM 聊天里突然刷一堆文档插图。
   *
   * 视频(xdt_video_url(s)): IM 消息卡片对内嵌视频支持有限,且需要先把 mp4 上传
   * 到渠道 — 本期不做。检测到视频时只 warn-log,不上传也不静默丢弃,
   * 给后续接入留个明确入口。
   */
  function extractRenderableXdtImageUrls(toolResultText: string): string[] {
    if (!toolResultText || typeof toolResultText !== 'string') return [];
    if (
      !toolResultText.includes('xdt_image_url') &&
      !toolResultText.includes('xdt_video_url') &&
      !toolResultText.includes('xdt_media_produced')
    ) {
      return [];
    }
    let parsed: {
      xdt_image_url?: unknown;
      xdt_image_urls?: unknown;
      xdt_video_url?: unknown;
      xdt_video_urls?: unknown;
      xdt_media_produced?: unknown;
      _xdt_render_image?: unknown;
    };
    try {
      parsed = JSON.parse(toolResultText);
    } catch {
      return [];
    }
    if (parsed._xdt_render_image === false) return [];
    // 双协议:历史 xdt-image + 当前 cindy-media
    // art/mivo/codex 生成图的地址形态;只认老协议会让 IM 端"画了图看不到")。
    const isManagedImageUrl = (u: string): boolean =>
      u.startsWith('xdt-image://') || u.startsWith('cindy-media://');
    const urls: string[] = [];
    if (typeof parsed.xdt_image_url === 'string' && isManagedImageUrl(parsed.xdt_image_url)) {
      urls.push(parsed.xdt_image_url);
    }
    if (Array.isArray(parsed.xdt_image_urls)) {
      for (const u of parsed.xdt_image_urls) {
        if (typeof u === 'string' && isManagedImageUrl(u)) urls.push(u);
      }
    }
    // 兜底账本(xdt_media_produced,ghost_call 层在意识未声明媒体字段时注入,
    // 主机记账、意识删不掉):可能混有视频/音频/3D,IM 本期只接走图片。
    if (Array.isArray(parsed.xdt_media_produced)) {
      for (const u of parsed.xdt_media_produced) {
        if (typeof u === 'string' && isManagedImageUrl(u) && /\.(png|jpe?g|gif|webp)$/i.test(u)) {
          urls.push(u);
        }
      }
    }
    // 视频:本期不推 IM,只 warn 一下让回查容易。
    let sawVideo = false;
    if (typeof parsed.xdt_video_url === 'string') sawVideo = true;
    if (Array.isArray(parsed.xdt_video_urls) && parsed.xdt_video_urls.length > 0) {
      sawVideo = true;
    }
    if (sawVideo) {
      log.warn(`[${channel}/turn] tool_result carried xdt_video_url(s); IM 侧本期不上传视频,跳过`);
    }
    return Array.from(new Set(urls));
  }

  /**
   * tool_result_full 事件: 工具调用的完整文本结果. 我们只关心带托管图片的:
   * 抽出 URL(双协议:老 xdt-image / 新 cindy-media)→ 按协议解出 absPath →
   * 保存在轮次的媒体账本，终稿才交给渠道；交互前收口的旧载体不消费这些图片。
   *
   * 这是媒体工具结果的可靠兜底。Agent 最终回复若也用 markdown 引用了同一张图，
   * materializeTurnLocalImages 会按真实路径去重并清理正文引用，渠道最终只发一份。
   */
  function handleToolResultFullEvent(turn: TurnState, event: AgentEvent): void {
    turn.hadOutput = true;
    if (turn.allowedFileRoots.length === 0) return;
    const extraAbsPaths = collectToolResultImages(turn.mediaAbsPaths, event);
    if (extraAbsPaths.length === 0) return;
    void ensureStreamingHandle(turn);
  }

  /** Both inbound and background turns resolve and deduplicate the same media ledger. */
  function collectToolResultImages(mediaAbsPaths: string[], event: AgentEvent): string[] {
    const data = event.data as { fullText?: unknown } | null;
    if (!data || typeof data.fullText !== 'string') return [];
    const urls = extractRenderableXdtImageUrls(data.fullText);
    const extraAbsPaths: string[] = [];
    for (const url of urls) {
      try {
        const absPath = resolveImageUrl(url);
        if (!mediaAbsPaths.includes(absPath)) {
          mediaAbsPaths.push(absPath);
          extraAbsPaths.push(absPath);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[${channel}/turn] resolve managed image failed for ${url}: ${msg}`);
      }
    }
    return extraAbsPaths;
  }

  /**
   * What's currently shown in the streaming card.
   *
   * 流式期间 = 过程区(tool_use 时间线) + 正文;turn.done 后过程区移除, 最终
   * 消息只留干净正文(error 收口不置 done — 保留过程区, 用户能看到死在哪步)。
   * 纯文本快答没有 tool_use, renderActivity 返回空串, 视图与旧行为逐字一致。
   */
  function composeStreamingView(turn: TurnState, final = turn.done): string {
    const rawBody = turn.outputCardPrefix
      ? turn.outputCardPrefix + turn.presenter.wholeText()
      : turn.presenter.wholeText();
    const body = composeOutboundBody(rawBody, final);
    if (turn.done) return body;
    // 过程区在上、正文在下的合成骨架与官方 bot 共用(presenter.composeRunning →
    // composeProgressView); 纯文本快答无 tool_use 时过程区为空, 视图与旧行为逐字一致。
    return turn.presenter.composeRunning(body);
  }

  /** Project only the outbound copy; persistence keeps the original component events. */
  function composeOutboundBody(source: string, final: boolean): string {
    return projectOutboundImText(source, {
      final,
      capabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
      hideLocalImages: !final && output.kind === 'rich-card',
      ...(final ? { incompleteText: t('richAnswer.incomplete') } : {}),
    });
  }

  /** tool_use → 过程区时间线推进 + 卡片刷新(渠道 handle 自带节流兜底)。 */
  function handleToolUseEvent(turn: TurnState, event: AgentEvent): void {
    if (!turn.presenter.applyToolUse(event)) return;
    turn.hadOutput = true;
    ensureActivityTicker(turn);
    void ensureStreamingHandle(turn).then((h) => h?.replace(composeStreamingView(turn)));
  }

  function showRecoveryNotice(turn: TurnState, notice: string): void {
    if (!setActivityNotice(turn.presenter.activity, notice)) return;
    ensureActivityTicker(turn);
    void ensureStreamingHandle(turn).then((h) => h?.replace(composeStreamingView(turn)));
  }

  function handleRetryNoticeEvent(turn: TurnState, event: AgentEvent): void {
    if (countsAsInTurnOverloadRetry(event.data)) turn.hadInTurnOverloadRetry = true;
    if (!turn.presenter.applyRetryNotice(event)) return;
    ensureActivityTicker(turn);
    void ensureStreamingHandle(turn).then((h) => h?.replace(composeStreamingView(turn)));
  }

  function ensureActivityTicker(turn: TurnState): void {
    if (turn.activityTicker || turn.done) return;
    turn.activityTicker = setInterval(() => {
      if (turn.done) {
        clearActivityTicker(turn);
        return;
      }
      // 只刷已存在的 handle — ticker 不该是创建卡片的理由
      turn.streamingHandle?.replace(composeStreamingView(turn));
    }, ACTIVITY_TICK_MS);
  }

  function clearActivityTicker(turn: TurnState): void {
    if (turn.activityTicker) {
      clearInterval(turn.activityTicker);
      turn.activityTicker = null;
    }
  }

  function beginPendingInteractionNotice(
    state: SessionState,
    turn: TurnState,
    requestId: string,
    notice: string,
  ): void {
    turn.pendingInteractionNotices.set(requestId, notice);
    if (turn.presenter.setInteractionNotice(notice)) {
      ensureActivityTicker(turn);
      void ensureStreamingHandle(turn).then((h) => {
        if (!turn.done && state.queue[0] === turn) h?.replace(composeStreamingView(turn));
      });
    }
  }

  function endPendingInteractionNotice(
    state: SessionState,
    turn: TurnState,
    requestId: string,
  ): void {
    if (!turn.pendingInteractionNotices.delete(requestId)) return;
    let next: string | null = null;
    for (const value of turn.pendingInteractionNotices.values()) next = value;
    if (turn.presenter.setInteractionNotice(next) && !turn.done && state.queue[0] === turn) {
      turn.streamingHandle?.replace(composeStreamingView(turn));
    }
  }

  function clearPendingInteractionNotices(turn: TurnState): void {
    turn.pendingInteractionNotices.clear();
    turn.presenter.setInteractionNotice(null);
  }

  // ── 自动任务转播 ─────────────────────────────────────────────────────────────
  // 把非 IM 入站轮次转播到所属聊天。与上面的
  // 用户 turn 渲染完全隔离(独立卡 / 独立 buffer / 独立 ticker),不碰
  // composeStreamingView,避免回归 #118。

  /** 转播卡正文:运行中 = 头 + 步骤时间线 + 正文;收口 = 头 + 正文(去步骤)。 */
  function composeTranspondView(state: SessionState, t: ScheduledTranspond, final: boolean): string {
    const header = t.header;
    const publicBody = composeOutboundBody(t.buffer, final);
    // Rich transports resolve managed refs themselves. A remote session's refs
    // must stay text, never reach those host-local file/media resolvers.
    const body = state.makerSession.remoteHostId
      ? transformXdtRefs(publicBody, { image: (ref) => ref.alt, file: (ref) => ref.alt })
      : publicBody;
    if (final) {
      return [header, body].filter(Boolean).join('\n\n');
    }
    const act = renderActivity(t.activity, Date.now());
    const parts: string[] = header ? [header] : [];
    if (act) parts.push(act);
    if (body) parts.push(body);
    // 自动任务沿用标题紧接步骤的排版，其它轮次只显示步骤和正文。
    if (header && parts.length > 1) return `${header}\n${parts.slice(1).join('\n\n')}`;
    return parts.join('\n\n');
  }

  function ensureTranspondHandle(
    state: SessionState,
    t: ScheduledTranspond,
  ): Promise<StreamingTextHandle> {
    if (t.streamingHandle) return Promise.resolve(t.streamingHandle);
    if (t.streamingHandlePromise) return t.streamingHandlePromise;
    if (!richIm) return Promise.reject(new Error('rich output is not available'));
    t.streamingHandlePromise = (async () => {
      const handle = await richIm.startStreamingText(state.userId, undefined, {
        threadTs: state.scopeKey,
      });
      t.streamingHandle = handle;
      if (sessionStates.get(state.makerSession.id) !== state) handle.close();
      return handle;
    })();
    return t.streamingHandlePromise;
  }

  function clearTranspondTicker(t: ScheduledTranspond): void {
    if (t.activityTicker) {
      clearInterval(t.activityTicker);
      t.activityTicker = null;
    }
  }

  function refreshTranspondCard(state: SessionState): void {
    const t = state.scheduledTranspond;
    if (!t || !richIm || t.held) return;
    void ensureTranspondHandle(state, t)
      .then((h) => {
        if (state.scheduledTranspond === t) h.replace(composeTranspondView(state, t, false));
      })
      .catch((err) => log.warn('transpond refresh failed (non-fatal)', err));
  }

  /** 处理一条非 IM 入站事件，按原聊天 / 话题回传。 */
  function transpondScheduledEvent(state: SessionState, event: AgentEvent): void {
    // Lifecycle status is not user-facing scheduler content. In particular,
    // the claim-bearing status(false) paired with an SDK boundary must not
    // create or close a projection card. It only feeds the header tok/s; the
    // activity ticker carries it out. Before the card exists the latest reading
    // is kept on the session so a tool-first turn shows it from the first frame.
    if (event.type === 'status') {
      if (state.scheduledTranspond) {
        applyStatusTokenRate(state.scheduledTranspond.activity, event.data);
      } else {
        const running = (event.data as { isRunning?: unknown } | null)?.isRunning !== false;
        state.pendingTranspondTokenRate = running
          ? tokenRateFromStatus(event.data, state.pendingTranspondTokenRate)
          : null;
      }
      return;
    }
    if (event.type === 'done' && isTurnContinuationBoundaryEvent(event)) return;
    if (!['text', 'tool_use', 'tool_result_full', 'done', 'error'].includes(event.type)) return;
    // 首条事件惰性建转播态(避免给空 turn 开卡)。
    if (!state.scheduledTranspond) {
      const origin = event.turnOrigin;
      state.scheduledTranspond = {
        silentStopSettleUnsub: null,
        header: origin?.kind === 'scheduler'
          ? ui.agent.scheduledTaskHeader(origin.scheduleName ?? null)
          : null,
        origin,
        held: isSilencedTurnEvent(state.makerSession.id, event),
        activity: createTurnActivity(Date.now()),
        activityTicker: null,
        buffer: '',
        mediaAbsPaths: [],
        streamingHandle: null,
        streamingHandlePromise: null,
      };
      setActivityTokenRate(state.scheduledTranspond.activity, state.pendingTranspondTokenRate);
      state.pendingTranspondTokenRate = null;
    }
    const t = state.scheduledTranspond;
    switch (event.type) {
      case 'tool_result_full': {
        if (state.makerSession.remoteHostId) return;
        const paths = collectToolResultImages(t.mediaAbsPaths, event);
        if (paths.length && richIm && !t.held) {
          void ensureTranspondHandle(state, t).then((handle) => {
            if (sessionStates.get(state.makerSession.id) !== state) return;
            for (const absPath of paths) handle.addExtraImageAbsPath?.(absPath);
          }).catch((err) => log.warn('transpond media failed (non-fatal)', err));
        }
        return;
      }
      case 'text': {
        const data = event.data as { text?: string; isFinal?: boolean } | null;
        if (!data || typeof data.text !== 'string') return;
        if (data.isFinal) t.buffer = data.text;
        else t.buffer += data.text;
        markActivityWriting(t.activity);
        refreshTranspondCard(state);
        return;
      }
      case 'tool_use': {
        const data = event.data as {
          toolName?: unknown;
          toolUseId?: unknown;
          input?: unknown;
        } | null;
        if (!data || typeof data.toolName !== 'string') return;
        pushToolStep(
          t.activity,
          data.toolName,
          data.input,
          typeof data.toolUseId === 'string' ? data.toolUseId : undefined,
        );
        // 低频 ticker 刷新耗时(只刷已存在的卡)。
        if (richIm && !t.held && !t.activityTicker) {
          t.activityTicker = setInterval(() => {
            t.streamingHandle?.replace(composeTranspondView(state, t, false));
          }, ACTIVITY_TICK_MS);
        }
        refreshTranspondCard(state);
        return;
      }
      case 'done':
        if ((event.data as { silentStop?: boolean } | null)?.silentStop === true) {
          waitForSilentStopSettled(state, t, (reason) => {
            if (state.scheduledTranspond !== t) return;
            // Exhausted auto-resume is a failure (scheduler and hook settle it as one), so a
            // silenced run must still report it.
            void finalizeTranspond(
              state,
              reason === 'exhausted' ? terminalErrorText({ reason: 'silent-stop-exhausted' }) : null,
            );
          });
          return;
        }
        return void finalizeTranspond(state, null, event);
      case 'error':
        // 只在**终止型** error 上收口。可重试 error(willRetry / isTerminal=false)turn
        // 仍在继续(与 session.ts origin 清除、scheduler-host runner 的口径一致),此时
        // 收口会过早关卡 + 清空 scheduledTranspond → 重试产出的 text/done 又惰性开第二张
        // 卡。非终止 error 当进行中处理,不转播(后随事件继续刷,最终由 done/终止 error 收口)。
        if (isTerminalAgentErrorEvent(event)) {
          // 过载类终态换成本地化可操作说明(与用户 turn 的 handleTurnErrorAsync 共用
          // 同一 helper): 定时任务的卡片刚显示过「正在自动重试（N/M）」, 重试耗尽时
          // 再回落成上游英文原文, 等于把内部实现细节丢给渠道用户(review #844 codex P1)。
          return void finalizeTranspond(state, terminalErrorText(event.data));
        }
        // 自动重试中: 在过程区留一行, 但**只刷已存在的**转播卡。与用户 turn 的
        // 取舍不同 —— 转播是自动任务的旁路展示, 没有人在等它; 为一条重试提示开卡,
        // 万一那轮重试成功后 agent 零输出收口, thread 里就多出一张只有标题的卡。
        {
          const notice = turnRetryNotice(event.data, { channel });
          if (notice !== null && setActivityNotice(t.activity, notice)) {
            t.streamingHandle?.replace(composeTranspondView(state, t, false));
          }
        }
        return;
      default:
        return; // thinking / tool_result / status 等不转播
    }
  }

  async function finalizeTranspond(state: SessionState, errMsg: string | null, completion?: AgentEvent): Promise<void> {
    const t = state.scheduledTranspond;
    if (!t) return;
    state.scheduledTranspond = null; // 防重入(下一条 stray 不会再命中)
    // A teammate's channel lane exists to talk in this chat: a scheduled run there always posts its
    // result (owner 2026-11-22); silence only quiets desktop notifications.
    const silenced = !errMsg && state.botLane !== 'channel' &&
      isSilencedTurnEvent(state.makerSession.id, completion ?? { turnOrigin: t.origin });
    state.pendingTranspondFinals += 1;
    clearSilentStopSettleWait(t);
    clearTranspondTicker(t);
    // 防御性复位: composeTranspondView(final=true) 本身只取 header + 正文, 不含过程区,
    // 所以这行不是收口正确性的依赖; 留着是为了让这块转播态在收口后不残留瞬态字段
    // (万一将来 final 视图改成包含过程区)。真正必须显式清的是 handleTurnErrorAsync ——
    // 它不置 turn.done, composeStreamingView 会把 activity 一起写进正文。
    clearRunningIndicators(t.activity);
    try {
      // 成功但没有正文或附件：标题、步骤不算回复，也不新建空卡。
      if (!t.buffer.trim() && t.mediaAbsPaths.length === 0 && !errMsg) {
        if (t.streamingHandlePromise) await t.streamingHandlePromise;
        if (sessionStates.get(state.makerSession.id) === state) {
          await t.streamingHandle?.finalize('');
        }
        return;
      }
      if (silenced && !t.streamingHandlePromise) return;
      if (!errMsg && output.kind === 'chunked-text' && t.origin?.kind === 'scheduler') {
        const notification = adapter.scheduledNotificationText?.(t.buffer);
        if (notification === null) return;
        if (notification !== undefined) {
          t.buffer = notification;
          t.header = null;
        }
      }
      // Component images become Markdown only after projection. Collect from the
      // outbound copy so the text channel cannot strip an uncollected image.
      const projectedBody = composeOutboundBody(t.buffer, true);
      if (output.kind === 'chunked-text' && !state.makerSession.remoteHostId && projectedBody.includes('![')) {
        const materialized = await materializeLocalMarkdownImages({
          text: projectedBody, workingDir: state.workingDir, sessionId: state.makerSession.id,
          maxImages: 4, existingAbsPaths: t.mediaAbsPaths,
        });
        t.buffer = materialized.text;
        for (const absPath of materialized.absPaths) {
          if (!t.mediaAbsPaths.includes(absPath)) t.mediaAbsPaths.push(absPath);
        }
      } else if (output.kind === 'rich-card' && !state.makerSession.remoteHostId && projectedBody.includes('![')) {
        t.buffer = await materializeLocalMarkdownImageRefs({ text: projectedBody, sessionId: state.makerSession.id })
          .catch(() => projectedBody);
      }
      if (sessionStates.get(state.makerSession.id) !== state) return;
      const base = composeTranspondView(state, t, true);
      const body = errMsg ? [base, ui.agent.runtimeError(errMsg)].filter(Boolean).join('\n\n') : base;
      if (output.kind === 'chunked-text') {
        // 微信等文本渠道由适配器解析当前账号下该聊天最近的有效回复上下文。
        // 不伪造入站 taskId，也不占用另一次用户消息的 durable final。
        if (body) await im.sendMarkdownText(state.userId, body, { threadTs: state.scopeKey });
        for (const absPath of t.mediaAbsPaths.slice(0, 4)) {
          if (sessionStates.get(state.makerSession.id) !== state) return;
          await im.sendFile(state.userId, absPath, undefined, { threadTs: state.scopeKey });
        }
        return;
      }
      const handle = await ensureTranspondHandle(state, t);
      if (sessionStates.get(state.makerSession.id) !== state) return;
      if (t.held) for (const absPath of t.mediaAbsPaths) handle.addExtraImageAbsPath?.(absPath);
      await handle.finalize(body);
    } catch (err) {
      log.warn(
        `transpond finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      state.pendingTranspondFinals -= 1;
      if (sessionStates.get(state.makerSession.id) === state) {
        maybeDispatchNextQueued(state, state.userId);
      }
    }
  }

  /**
   * Mark only attached IM-owned turns. Channel-native sessions already carry
   * vendorOptions.source and are independently classified as headless.
   *
   * false means the turn reached a terminal cleanup before this callback
   * arrived; callers must skip the rest of that stale onAccepted callback.
   */
  function markAttachedImTurnHeadlessDispatched(
    turn: TurnState,
    sessionId: string,
    attached: boolean,
  ): boolean {
    if (!attached) return true;
    if (turn.headlessSetupClosed) return false;
    turn.releaseHeadlessSetupTurn ??= beginHeadlessGhostSetupTurn(sessionId);
    return true;
  }

  function releaseAttachedImTurnHeadless(turn: TurnState): void {
    if (turn.headlessSetupClosed) return;
    turn.headlessSetupClosed = true;
    const release = turn.releaseHeadlessSetupTurn;
    turn.releaseHeadlessSetupTurn = null;
    release?.();
  }

  function releaseTurnInteractionRoute(turn: TurnState, reason: string): void {
    clearPendingInteractionNotices(turn);
    const releaseGroupHistoryAccess = turn.groupHistoryAccessRelease;
    turn.groupHistoryAccessRelease = null;
    releaseGroupHistoryAccess?.();
    const releaseChannelToolScope = turn.channelToolScopeRelease;
    turn.channelToolScopeRelease = null;
    releaseChannelToolScope?.();
    const lease = turn.interactionRouteLease;
    turn.interactionRouteLease = null;
    lease?.release(reason);
    // All terminal / requeue / cleanup paths release the same lease. Temporary
    // Auto turns retain the underlying lease until their asynchronous restore settles.
    const releaseHostLease = turn.hostTurnLeaseRelease;
    turn.hostTurnLeaseRelease = null;
    releaseHostLease?.();
  }

  /**
   * 交互被作废(turn 收口 / session 清理 / 抢跑)时把它的卡片一起收口。
   *
   * 只删 pending 不动卡片, 卡片就会带着可点按钮留在会话里, 而它背后的交互已经
   * 没了 —— 用户点下去不会有任何反应, 也没有任何提示。群里的授权卡转投宿主私聊
   * 后这条路径尤其致命: 群里那轮已经收口, 私聊里的卡片却看不出任何变化。
   */
  function dropInteractionCard(requestId: string, reason: string): boolean {
    const cancelled = cancelPending(requestId, reason);
    // 返回值是 router 的契约: true = 渠道侧已收口这次交互, router 不再自行 cancel。
    // 丢掉它会让同一个 requestId 被取消两次(第二次落到 SDK 的默认拒绝路径)。
    if (!cancelled) return false;
    expireInteractionCard(requestId, cancelled.messageId);
    return true;
  }

  function expireInteractionCard(requestId: string, messageId: string): void {
    const notice = adapter.interactionExpiredNotice;
    if (!notice || !richIm) return;
    const im = richIm;
    let cancelled = false;
    const done = enqueueAskCardPatch(requestId, async () => {
      // A queued patch must not first reach a transport after logout timed out
      // and a later account has reconnected the shared adapter.
      if (cancelled) return;
      try {
        await im.updateInteractiveCard(messageId, cards.buildResolvedCard(notice));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`dropped interaction card cleanup failed (non-fatal): ${msg}`);
      }
    });
    const expiration = { done, cancel: () => { cancelled = true; } };
    cardExpirations.add(expiration);
    void done.then(() => cardExpirations.delete(expiration));
  }

  async function drainCardExpirations(): Promise<void> {
    const pending = [...cardExpirations];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pending.map(({ done }) => done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            log.warn('interaction card cleanup timed out (non-fatal)');
            resolve();
          }, 1000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      for (const expiration of pending) {
        expiration.cancel();
        cardExpirations.delete(expiration);
      }
    }
  }

  function settleTurnTerminal(turn: TurnState): void {
    const resolve = turn.resolveTerminal;
    if (!resolve) return;
    turn.resolveTerminal = null;
    resolve({
      kind: turn.terminalKind,
      text: turn.presenter.wholeText(),
      completedAt: Date.now(),
      ...(turn.terminalErrorCode ? { errorCode: turn.terminalErrorCode } : {}),
    });
  }

  /**
   * issue #1558: 回挂目标的归属单位是逻辑 turn, 不是流式段。派发时向渠道领取 turn
   * 令牌; 之后本 turn 的每段流式(含交互卡后的续流)都带着它, 渠道据此复用同一
   * 目标, 期间别的消息的排队提示不得接管。不支持的渠道返回 undefined → 旧行为。
   */
  function beginOutboundTurnFor(turn: TurnState): void {
    if (turn.outboundTurnToken !== null || !richIm?.beginOutboundTurn) return;
    try {
      turn.outboundTurnToken = richIm.beginOutboundTurn(turn.userId);
    } catch (err) {
      log.warn(
        `beginOutboundTurn failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 五个生命周期节点里凡是 turn 不再产出的地方都必须到这里: done / error 终态、
   * 派发前取消或竞态回队、session 清理。漏一个 = 该 lane 的槽位被一个不存在的
   * turn 永久锁住(排队提示再也挂不回、独立流式永远无引用)。幂等。
   */
  function endOutboundTurnFor(turn: TurnState): void {
    const token = turn.outboundTurnToken;
    if (token === null) return;
    turn.outboundTurnToken = null;
    try {
      richIm?.endOutboundTurn?.(token);
    } catch (err) {
      log.warn(
        `endOutboundTurn failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function completeTurnCallback(turn: TurnState): void {
    endOutboundTurnFor(turn);
    releaseTurnInteractionRoute(turn, 'turn_terminal');
    releaseAttachedImTurnHeadless(turn);
    // terminal done/error 的普通收口路径。撤 ack 是不等待的尽力清理，
    // 失败由 cancelAckReaction 内部吞掉；pre-dispatch failure 需要更严格
    // 顺序，走 completeTurnCallbackAfterAck(不带 terminal — 没跑过的 turn
    // 不放结果表情)。
    void cancelAckReaction(turn, { terminal: true });
    invokeTurnCompleteCallback(turn);
  }

  function invokeTurnCompleteCallback(turn: TurnState): void {
    if (!turn.onTurnComplete) return;
    const cb = turn.onTurnComplete;
    turn.onTurnComplete = null;
    try {
      cb();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`onTurnComplete threw (non-fatal): ${msg}`);
    }
  }

  async function completeTurnCallbackAfterAck(turn: TurnState): Promise<void> {
    endOutboundTurnFor(turn);
    releaseTurnInteractionRoute(turn, 'turn_not_dispatched');
    releaseAttachedImTurnHeadless(turn);
    await waitForAckCleanupBounded(cancelAckReaction(turn));
    invokeTurnCompleteCallback(turn);
  }

  async function waitForAckCleanupBounded(cleanup: Promise<void>): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cleanup,
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, PRE_DISPATCH_ACK_CLEANUP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  async function formatPersonalImFailureMessage(
    errData: unknown,
    sessionId: string,
    fallback?: { modelLabel?: string | null; agentDeviceId?: string | null },
  ): Promise<string | null> {
    const rawInput =
      errData instanceof Error
        ? errData.message
        : typeof errData === 'string'
          ? errData
          : errData && typeof errData === 'object' && 'message' in errData && (errData as { message?: unknown }).message != null
            ? String((errData as { message?: unknown }).message)
            : String(errData);
    const needsContext = isQuotaExhaustionFailure(errData) || isRemoteAgentFailure(errData);
    const context = needsContext ? await resolveSessionErrorContext(sessionId) : {};
    let fallbackDeviceLabel: string | null = null;
    if (!context.deviceLabel && fallback?.agentDeviceId && !isProviderShareAgentDeviceId(fallback.agentDeviceId)) {
      try {
        fallbackDeviceLabel = readImRuntimePorts().resolveDeviceName(fallback.agentDeviceId);
      } catch {
        fallbackDeviceLabel = null;
      }
    }
    const noticeOptions: QuotaFailureNoticeOptions = {
      ...context,
      ...(!context.modelLabel && fallback?.modelLabel ? { modelLabel: fallback.modelLabel } : {}),
      ...(fallbackDeviceLabel ? { deviceLabel: fallbackDeviceLabel } : {}),
      botLabel: [
        imText('imBot.text.shared.turn.personalBotLabel', { channel: channel === 'telegram' ? 'Telegram' : channel }),
        adapter.getBotDisplayName?.(),
      ].filter(Boolean).join(' · '),
      surface: 'personal',
      supportsModelCommand: richIm !== null,
    };
    const formatted = terminalErrorText(errData, noticeOptions);
    return formatted !== rawInput ? formatted : null;
  }

  async function handleSendPreDispatchFailure(
    state: SessionState,
    userId: string,
    failure: {
      turn: TurnState;
      source: string;
      reason: string;
      context: string;
      error?: SanitizedSendOutcomeError;
      rawError?: unknown;
      localizedError?: string;
      onEarlyReject?: (reason: string, text: string) => Promise<boolean> | boolean;
    },
  ): Promise<void> {
    userId = failure.turn.userId;
    log.error(`${channel} session send failed before dispatch`, {
      kind: 'session-dispatch',
      source: failure.source,
      owner: `${channel}-im`,
      entrypoint: `${channel}.runAgentTurn`,
      sessionId: hashLogSessionId(state.makerSession.id),
      agentKind: state.makerSession.agentKind,
      action: 'send-user-message',
      reason: failure.reason,
      context: failure.context,
      ...(failure.error ? { error: failure.error } : {}),
    });
    // send 没跨过 dispatch 边界时，只清掉本次失败的 turn。queue[0] 可能是已经
    // dispatch 的上一轮 active turn，它仍要继续接收后续 text/done/error。
    const index = state.queue.indexOf(failure.turn);
    if (index >= 0) {
      state.queue.splice(index, 1);
    }
    // pre-dispatch failure 按「有界等待撤 ack → 回调 → 通知」收口。渠道 reaction
    // 接口异常挂起时不能卡住 per-user 串行锁，所以这里等到超时就继续失败提示。
    await completeTurnCallbackAfterAck(failure.turn);
    if (failure.turn.queueMode === 'internal') {
      try {
        // 群轮次强确认策略与不支持档互斥(maker fail-closed 拒绝;「完全访问」
        // 已由渠道设置显式放行, 实际只剩 acceptEdits)— 给用户能看懂的说法并
        // 指路 /permission + 私聊修复卡, 而不是裸抛策略错误码。
        const policyUnsupported = failure.reason.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED');
        const [, unsupportedKind = '', rejectedMode = ''] = failure.reason.split(':');
        const unsupportedCopy =
          unsupportedKind === 'agent'
            ? adapter.ui.error?.agentUnsupported
            : adapter.ui.error?.permissionModeUnsupported;
        // A task that moved to another computer takes no input here; say where it went.
        const movedNotice = taskMoveImNotice(state.makerSession.id);
        const friendlyError =
          !movedNotice && !policyUnsupported && failure.rawError !== undefined
            ? await formatPersonalImFailureMessage(failure.rawError, state.makerSession.id)
            : null;
        const message = movedNotice
          ?? (policyUnsupported && unsupportedCopy
            ? typeof unsupportedCopy === 'function'
              ? unsupportedCopy(rejectedMode)
              : unsupportedCopy
            : friendlyError ?? (failure.localizedError
              ? imText('imBot.text.shared.turn.error', { message: failure.localizedError })
              : imText('imBot.text.shared.turn.agentStartFailed', { reason: failure.reason })));
        // 早期拒绝终态交调用方消费(群主流 @ 开话题时 patch 开场白卡),
        // 消费了就不再另发。
        const consumed =
          (await failure.onEarlyReject?.(failure.reason, message)) ?? false;
        if (!consumed) {
          if (
            output.kind === 'chunked-text' &&
            failure.turn.chunkedReplyBegun
          ) {
            await output.commitFinal({
              userId,
              text: message,
              terminal: 'error',
              threadTs: failure.turn.scopeKey,
              errorCode: failure.reason,
            });
          } else {
            await sendTextClaimingOpener(userId, message, failure.turn.scopeKey);
          }
        }
        // 群会话「完全访问」档被强确认策略拒绝: 报错文案之外, 再给 owner
        // 私聊发一张一键修复卡(切回 auto)。只对提供 permissionModeFix 文案
        // 的渠道(飞书)与群 lane 生效 — 私聊不挂群策略, 防御性跳过; 卡片
        // 发送失败不阻塞收口(用户仍可 /permission 手动切)。
        // The one-tap fix switches to the built-in engines' auto mode; a plugin engine offers its own
        // modes, so its owner switches with /permission (the error text above still explains why).
        const fixAgentKind = state.makerSession.agentKind;
        if (
          policyUnsupported &&
          fixAgentKind !== 'acp' &&
          adapter.ui.cards.permissionModeFix &&
          output.kind === 'rich-card' &&
          userId.startsWith('g/')
        ) {
          try {
            // 动态 import: 保持 turnRunner 静态依赖链不因修复卡拖进 controlProjects
            // (列表扫描是重模块, 单测 harness 不 mock 它)。
            const [{ readSessionTitle }] = await Promise.all([import('./controlProjects')]);
            let sessionTitle = '';
            try {
              sessionTitle = (await readSessionTitle(state.makerSession.id)) ?? '';
            } catch {
              /* title 查不到就省略, 卡片 body 回落 sessionId 尾号 */
            }
            const fixSpec = cards.buildPermissionModeFixCard({
              sessionId: state.makerSession.id,
              agentKind: fixAgentKind,
              sessionTitle: sessionTitle || state.makerSession.id.slice(-8),
            });
            await output.im.sendInteractiveCard(userId, fixSpec, { deliverToOwnerDm: true });
            log.info(
              `permissionModeFix card sent to owner DM for session=...${state.makerSession.id.slice(-8)}`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`permissionModeFix card send failed (non-fatal): ${msg}`);
          }
        }
      } catch {
        /* 忽略失败：派发失败提示不能再阻塞收口。 */
      }
    }
    if (finishDeferredDetachIfIdle(state)) return;
    // 一条 pre-dispatch failure 不能卡死后面的排队消息 — 继续放行。
    maybeDispatchNextQueued(state, userId);
  }

  function buildSendContext(sessionId: string): string {
    return [
      `${channel}.runAgentTurn`,
      `sessionId=${hashLogSessionId(sessionId)}`,
      'action=send-user-message',
    ].join(' ');
  }

  function formatPreDispatchRejection(
    err: unknown,
    normalized: { source: string; reason: string; error: SanitizedSendOutcomeError },
  ): { reason: string; text: string; localizedError?: string } {
    const localizedError = subscriptionAccountErrorNotice(err);
    if (localizedError) {
      const rawMessage = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
      const code = parseAgentErrorCode(rawMessage)?.code;
      return {
        reason: code ?? normalized.reason,
        text: imText('imBot.text.shared.turn.error', { message: localizedError }),
        localizedError,
      };
    }
    return {
      reason: normalized.reason,
      text: ui.agent.sendInternalError(normalized.reason),
    };
  }

  /**
   * 冷启动准备（`companion.prepareSend` / `acquirePendingAgentSwitch`）遇订阅限额等
   * 启动前错误时的受限单次接替：严格沿用既有授权边界（智能路由 autoSwitch → 非模型组
   * 同池换号 → 伙伴静态备用链），绝不扩大换卡权限，也不循环重试。
   */
  async function tryColdPreDispatchRecovery(
    sessionId: string,
    err: unknown,
    opts: { hasImages: boolean; allowAccountSwitch: boolean; isCurrent?: () => boolean },
  ): Promise<'switched' | 'account-switched' | 'none'> {
    if (opts.isCurrent?.() === false || !isPreDispatchFallbackCandidateError(err)) return 'none';
    const allowPoolSwitch = opts.allowAccountSwitch && isPreDispatchAccountSwitchError(err);
    const [modelGroupAutoSwitch, botFallback, canSwitchAccount] = await Promise.all([
      deps.canUseModelGroupOverloadFallback
        ? deps.canUseModelGroupOverloadFallback(sessionId).catch(() => false)
        : Promise.resolve(false),
      deps.canUseBotRuntimeFallback
        ? deps.canUseBotRuntimeFallback(sessionId).catch(() => false)
        : Promise.resolve(false),
      allowPoolSwitch && deps.canSwitchAccount && deps.prepareUnhealthySession
        ? deps.canSwitchAccount(sessionId).catch(() => false)
        : Promise.resolve(false),
    ]);
    if (opts.isCurrent?.() === false) return 'none';
    if (modelGroupAutoSwitch && deps.tryModelGroupOverloadFallback) {
      const decision = decideChannelFallbackRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        totalAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
        botFallback,
        fromStartupFailure: true,
      });
      if (decision.action === 'switch-model-group') {
        try {
          const fallbackResult = await deps.tryModelGroupOverloadFallback(sessionId, {
            hasImages: opts.hasImages,
            accountUnavailable: decision.accountUnavailable,
            locationUnavailable: decision.locationUnavailable,
            providerGroupExhausted: decision.providerGroupExhausted,
            fallbackReason: decision.cause,
            allowBotFallback: decision.allowBotFallback,
            isCurrent: opts.isCurrent,
          });
          if (fallbackResult.outcome === 'switched') return 'switched';
        } catch (fallbackErr) {
          if (isImAccountScopeClosedError(fallbackErr)) throw fallbackErr;
          log.warn(
            `[${channel}/turn] cold preparation Smart Routing fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
          );
        }
      }
      return 'none';
    }
    if (canSwitchAccount && deps.prepareUnhealthySession) {
      try {
        const switched = await deps.prepareUnhealthySession(sessionId);
        if (switched) return 'account-switched';
      } catch (accountErr) {
        if (isImAccountScopeClosedError(accountErr)) throw accountErr;
        log.warn(
          `[${channel}/turn] cold preparation subscription account failover failed: ${accountErr instanceof Error ? accountErr.message : String(accountErr)}`,
        );
      }
    }
    if (opts.isCurrent?.() === false) return 'none';
    if (botFallback && deps.tryModelGroupOverloadFallback) {
      const decision = decideChannelFallbackRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        totalAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: true,
        fromStartupFailure: true,
      });
      if (decision.action === 'switch-model-group') {
        try {
          const fallbackResult = await deps.tryModelGroupOverloadFallback(sessionId, {
            hasImages: opts.hasImages,
            accountUnavailable: decision.accountUnavailable,
            locationUnavailable: decision.locationUnavailable,
            providerGroupExhausted: decision.providerGroupExhausted,
            fallbackReason: decision.cause,
            allowBotFallback: true,
            isCurrent: opts.isCurrent,
          });
          if (fallbackResult.outcome === 'switched') return 'switched';
        } catch (fallbackErr) {
          if (isImAccountScopeClosedError(fallbackErr)) throw fallbackErr;
          log.warn(
            `[${channel}/turn] cold preparation companion fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
          );
        }
      }
    }
    return 'none';
  }

  function hashLogSessionId(sessionId: string): string {
    return `session:${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`;
  }

  function normalizeSendError(err: unknown, source = 'session.prepare'): {
    source: string;
    reason: string;
    error: SanitizedSendOutcomeError;
  } {
    const error = sanitizeSendOutcomeError(err);
    if (isSessionRunningError(err, error)) {
      return {
        source: 'session-state',
        reason: 'SESSION_RUNNING',
        error,
      };
    }
    return {
      source: err instanceof SessionCreationCleanupPendingError ? 'session-cleanup' : source,
      reason: error.safeMessage ?? error.errorName ?? error.errorKind ?? 'unknown',
      error,
    };
  }

  function isSessionRunningError(err: unknown, error: SanitizedSendOutcomeError): boolean {
    if (error.errorCode === 'SESSION_RUNNING') return true;
    return err instanceof Error && err.message.startsWith('SESSION_RUNNING:');
  }

  function patchedCardHandle(messageId: string): StreamingTextHandle {
    if (!richIm) throw new Error('rich output is not available');
    let closed = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastPatchAt = 0;
    const flush = (): void => {
      timer = null;
      lastPatchAt = Date.now();
      void richIm.patchMarkdownCard(messageId, buffer);
    };
    const schedule = (): void => {
      if (closed || timer) return;
      const wait = Math.max(0, CARD_PATCH_THROTTLE_MS - (Date.now() - lastPatchAt));
      timer = setTimeout(flush, wait);
    };
    const cancel = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    return {
      messageId,
      append(delta: string): void {
        if (closed) return;
        buffer += delta;
        schedule();
      },
      replace(fullText: string): void {
        if (closed) return;
        buffer = fullText;
        schedule();
      },
      async finalize(finalText: string): Promise<void> {
        if (closed) return;
        closed = true;
        cancel();
        buffer = finalText;
        await richIm.patchMarkdownCard(messageId, finalText);
      },
      close(): void {
        closed = true;
        cancel();
      },
    };
  }

  function handleTextEvent(turn: TurnState, event: AgentEvent): void {
    // 正文累积(isFinal 用该条全文整体替换缓冲 / 增量追加)与 markActivityWriting
    // 都在 presenter 的 buffer-replace 策略里。也立刻 replace 卡片 —— SDK 在某些
    // 场景(短回复 / reasoning models / oneshot summary)只发 isFinal=true 不走
    // deltas, 这时卡片会一直停在 "灵感正在路上..." placeholder 直到 done; done 之间
    // 几秒延迟里用户看着像 stuck。replace 一次保证用户即时看到回复内容。
    if (!turn.presenter.applyText(event)) return;
    const textData = event.data as { text?: unknown } | null;
    if (typeof textData?.text === 'string' && textData.text.trim().length > 0) turn.hadOutput = true;
    void ensureStreamingHandle(turn).then((h) => h?.replace(composeStreamingView(turn)));
  }

  function ensureStreamingHandle(turn: TurnState): Promise<StreamingTextHandle | null> {
    if (turn.streamingHandle) return Promise.resolve(turn.streamingHandle);
    // 初始创建已失败:resolve null(#2164)。不复用 rejected promise 也不再重试 ——
    // 密集 delta 下重试会造成 API 风暴 / 多张孤儿卡;收口时区分降级发送与身份失效。
    if (turn.streamingStartFailed) return Promise.resolve(null);
    if (turn.streamingHandlePromise) return turn.streamingHandlePromise;
    // Singleton: subsequent concurrent callers await the same promise rather
    // than each calling startStreamingText (which would mint a new card per
    // call and produce a flood of orphan messages).
    // 创建失败集中在此捕获并 resolve null(#2164):调用点全部是 fire-and-forget
    // 的 .then(...),各自补 rejection handler 必然遗漏;失败留下脱敏日志与
    // streamingStartFailed 标记,由收口分支决定降级发送或丢弃。
    turn.streamingHandlePromise = (async () => {
      try {
        const handle =
          output.kind === 'chunked-text'
            ? chunkedTextHandle(turn)
            : turn.outputCardMessageId
              ? patchedCardHandle(turn.outputCardMessageId)
              : await output.im.startStreamingText(turn.userId, undefined, {
                  threadTs: turn.scopeKey,
                  // issue #1558: 交互卡后的续流与首段属于同一逻辑 turn, 共享回挂目标。
                  ...(turn.outboundTurnToken !== null ? { turn: turn.outboundTurnToken } : {}),
                });
        turn.streamingHandle = handle;
        return handle;
      } catch (err) {
        turn.streamingStartFailed = true;
        turn.streamingOutputInvalidated =
          typeof err === 'object' && err !== null &&
          'code' in err && err.code === 'IM_OUTPUT_INVALIDATED';
        // 只记渠道 / 阶段 / 错误摘要,不记 token、消息正文与完整用户标识。
        log.warn(
          `[${channel}/turn] initial streaming output start failed (phase=initial_stream_start): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return null;
      }
    })();
    return turn.streamingHandlePromise;
  }

  function chunkedTextHandle(turn: TurnState): StreamingTextHandle {
    let closed = false;
    return {
      messageId: `chunked:${turn.turnId}`,
      append() {
        // TurnState.buffer is the source of truth; chunked channels do not stream.
      },
      replace() {
        // Best-effort progress remains in memory until terminal commit.
      },
      async finalize(finalText: string) {
        if (closed) return;
        closed = true;
        if (turn.commitChunkedFinal) {
          await turn.commitChunkedFinal({
            userId: turn.userId,
            text: finalText,
            terminal: turn.terminalKind,
            threadTs: turn.scopeKey,
            ...(turn.mediaAbsPaths.length > 0 ? { mediaAbsPaths: turn.mediaAbsPaths } : {}),
            allowedFileRoots: turn.allowedFileRoots,
            ...(turn.terminalErrorCode ? { errorCode: turn.terminalErrorCode } : {}),
          });
        }
      },
      addExtraImageAbsPath(absPath: string) {
        if (!turn.mediaAbsPaths.includes(absPath)) turn.mediaAbsPaths.push(absPath);
      },
      close() {
        closed = true;
      },
    };
  }

  /**
   * silent-stop done: translator 判定上游用空内容 assistant 消息把"干到一半"的
   * turn 静默收尾(done.data.silentStop=true)。wire 进 desktop 管线后,
   * register.ts 的 silent-stop 守卫会在 ~1.5s 内做决策:
   *   - resume: 以用户身份补发「继续」开新 SDK turn。本渠道**不 shift 队列**,
   *     续跑轮的 text / tool_use 继续路由到 queue[0] 的同一张卡片接着流式,
   *     最终的真 done 走 handleTurnDoneAsync 正常收口 —— 否则续跑输出会变成
   *     stray,IM 用户永远看不到后半段;
   *   - skip / exhausted / send-failed: 不续跑,经 onSilentStopSettled 通知,
   *     此时才把这轮按 done 收口(与 hook-control/session-runner.ts 的
   *     settle 语义对齐)。
   * 重复的 silentStop done(守卫 pendingResume 去重后仍会 settle)不重复订阅。
   */
  function handleSilentStopDone(state: SessionState, userId: string): void {
    const turn = state.queue[0];
    if (!turn) return;
    waitForSilentStopSettled(state, turn, () => {
      if (state.queue[0] === turn) void handleTurnDoneAsync(state, userId);
    });
  }

  function waitForSilentStopSettled(
    state: SessionState,
    turn: Pick<TurnState, 'silentStopSettleUnsub'>,
    onSettled: (reason: 'exhausted' | 'skip' | 'send-failed') => void,
  ): void {
    if (turn.silentStopSettleUnsub) return;
    const unsub = onSilentStopSettled(state.makerSession.id, (_sessionId, reason) => {
      clearSilentStopSettleWait(turn);
      onSettled(reason);
    });
    turn.silentStopSettleUnsub = unsub;
  }

  /** 取消本 turn 尚未开火的外层过载重试定时器并推进代次，使在途异步判定失效（幂等）。 */
  function clearOverloadRetryTimer(turn: TurnState): void {
    turn.overloadRetryGeneration += 1;
    turn.overloadRetryPending = false;
    if (turn.overloadRetryTimer) {
      clearTimeout(turn.overloadRetryTimer);
      turn.overloadRetryTimer = null;
    }
  }

  /**
   * 个人 IM 上游过载（`upstream-overload` / `acp-overloaded` / 529 / `at capacity`）外层自动重试、
   * 同池换号与智能路由（`model-groups`）换源。
   *
   * - 绑定开启自动换源的智能路由时：按 `model-groups.md` §4.1 先同源重试（最多 2 次；同池有健康兄弟账号时
   *   短延迟切号），若耗尽或零产出单号底层已重试耗尽，则立即（0ms）在 send 锁外走智能路由切换到下一个可用来源。
   * - 已有产出的轮次发送 `CONTINUE_AFTER_ERROR_PROMPT`（不重放原消息，防重复副作用），
   *   零产出轮次重放原消息（不重复落可见用户气泡，跨引擎交接排除该条重放消息）。
   */
  async function tryScheduleOverloadRetry(
    state: SessionState,
    userId: string,
    turn: TurnState,
    errData: unknown,
    fromStartupFailure = false,
  ): Promise<void> {
    const rowId = state.makerSession.id;
    turn.overloadRetryPending = true;
    turn.overloadRetryGeneration += 1;
    const generation = turn.overloadRetryGeneration;
    const [canSwitchAccount, modelGroupAutoSwitch, botFallback] = await Promise.all([
      fromStartupFailure
        ? Promise.resolve(false)
        : deps.canSwitchAccount ? deps.canSwitchAccount(rowId).catch(() => false) : Promise.resolve(false),
      deps.canUseModelGroupOverloadFallback
        ? deps.canUseModelGroupOverloadFallback(rowId).catch(() => false)
        : Promise.resolve(false),
      deps.canUseBotRuntimeFallback
        ? deps.canUseBotRuntimeFallback(rowId).catch(() => false)
        : Promise.resolve(false),
    ]);
    if (
      sessionStates.get(rowId) !== state ||
      state.queue[0] !== turn ||
      turn.done ||
      turn.stopRequested ||
      turn.overloadRetryGeneration !== generation
    ) {
      return;
    }
    const decision = decideChannelFallbackRecovery({
      errorData: errData,
      sameSourceAttempt: turn.sameSourceOverloadRetryCount,
      totalAttempt: turn.overloadRetryCount,
      hasOutput: turn.hadOutput,
      hadInTurnOverloadRetry: turn.hadInTurnOverloadRetry,
      canSwitchAccount,
      modelGroupAutoSwitch,
      botFallback,
      fromStartupFailure,
    });
    if (decision.action === 'stop') {
      turn.overloadRetryPending = false;
      await handleTurnErrorAsync(state, userId, errData);
      return;
    }
    if (decision.forceContinuation) {
      turn.forceContinuationOnRetry = true;
    }
    // 释放上一 attempt 的交互路由与工具作用域（保留 headlessSetupClosed=false 以便重试轮重新登记）。
    releaseTurnInteractionRoute(turn, 'overload_retry');
    turn.releaseHeadlessSetupTurn?.();
    turn.releaseHeadlessSetupTurn = null;
    turn.overloadRetryCount += 1;
    showRecoveryNotice(turn, formatChannelRecoveryNotice(decision, errData));
    if (decision.action === 'switch-model-group') {
      log.warn(
        `[${channel}/turn] switching Smart Routing/companion source (session=...${rowId.slice(-8)}, cause=${decision.cause}, totalAttempt=${turn.overloadRetryCount}/${decision.maxTotalAttempts}, hasOutput=${turn.hadOutput})`,
      );
      void executeOverloadRetryAsync(state, userId, turn, errData, generation, {
        mode: 'switch-model-group',
        maxAttempts: decision.maxTotalAttempts,
        accountUnavailable: decision.accountUnavailable,
        locationUnavailable: decision.locationUnavailable,
        providerGroupExhausted: decision.providerGroupExhausted,
        cause: decision.cause,
        allowBotFallback: decision.allowBotFallback,
      });
      return;
    }
    turn.sameSourceOverloadRetryCount = decision.attempt;
    const delayMs = decision.delayMs;
    log.warn(
      `[${channel}/turn] hit upstream-overload; scheduling retry (session=...${rowId.slice(-8)}, attempt=${decision.attempt}/${decision.maxAttempts}, hasOutput=${turn.hadOutput}, canSwitchAccount=${canSwitchAccount}, delayMs=${delayMs})`,
    );
    turn.overloadRetryTimer = setTimeout(() => {
      turn.overloadRetryTimer = null;
      void executeOverloadRetryAsync(state, userId, turn, errData, generation, {
        mode: 'retry-same-source',
        maxAttempts: decision.maxAttempts,
        requireAccountSwitch: decision.requireAccountSwitch,
      });
    }, delayMs);
    turn.overloadRetryTimer.unref?.();
  }

  async function executeOverloadRetryAsync(
    state: SessionState,
    userId: string,
    turn: TurnState,
    errData: unknown,
    generation: number,
    plan: {
      mode: 'retry-same-source' | 'switch-model-group';
      maxAttempts: number;
      accountUnavailable?: boolean;
      locationUnavailable?: boolean;
      providerGroupExhausted?: boolean;
      cause?: ModelGroupSwitchCause;
      allowBotFallback?: boolean;
      requireAccountSwitch?: boolean;
    },
  ): Promise<void> {
    const rowId = state.makerSession.id;
    const isStillCurrent = (): boolean =>
      sessionStates.get(rowId) === state &&
      state.queue[0] === turn &&
      !turn.done &&
      !turn.stopRequested &&
      turn.overloadRetryGeneration === generation;
    if (!isStillCurrent()) return;
    const item = turn.overloadRetryItem;
    if (!item) {
      turn.overloadRetryPending = false;
      await handleTurnErrorAsync(state, userId, errData);
      return;
    }
    let releaseAgentSwitchLock = (): void => {};
    let retryTurnChangeSetStarted = false;
    try {
      let retryHandoff: string | undefined;
      let sourceSwitch: { from: string; to: string } | undefined;
      const useContinuationPrompt = turn.hadOutput || turn.forceContinuationOnRetry;
      if (plan.mode === 'switch-model-group') {
        const hasImages =
          item.attachments.some((att) => att.kind === 'image') ||
          (Array.isArray(item.userMessage.content) &&
            item.userMessage.content.some((block) => block.type === 'image'));
        // 必须在获取 send 锁前执行（maybeApplySessionRuntimeFallback 内部会获取 send 锁）；
        // 期间抑制 session:closed 拆除，防跨引擎/多候选切换拆掉当前进行中的 turn 状态。
        const suppression = { expectedSession: state.makerSession, anyForSession: true };
        expectedSessionCloses.set(rowId, suppression);
        let fallbackResult: ChannelModelGroupOverloadFallbackResult;
        try {
          fallbackResult = deps.tryModelGroupOverloadFallback
            ? await deps.tryModelGroupOverloadFallback(rowId, {
                hasImages,
                ...(!useContinuationPrompt && item.prePersistedUserMessage?.clientId
                  ? { retryClientId: item.prePersistedUserMessage.clientId }
                  : {}),
                ...(plan.accountUnavailable ? { accountUnavailable: true } : {}),
                ...(plan.locationUnavailable ? { locationUnavailable: true } : {}),
                ...(plan.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
                ...(plan.cause && plan.cause !== 'overload' ? { fallbackReason: plan.cause } : {}),
                ...(plan.allowBotFallback ? { allowBotFallback: true } : {}),
                isCurrent: isStillCurrent,
              })
            : { outcome: 'unchanged' };
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (!isStillCurrent()) return;
        if (fallbackResult.outcome !== 'switched') {
          log.warn(
            `[${channel}/turn] Smart Routing overload switch did not switch (session=...${rowId.slice(-8)}, outcome=${fallbackResult.outcome})`,
          );
          turn.overloadRetryPending = false;
          await handleTurnErrorAsync(state, userId, errData);
          return;
        }
        turn.sameSourceOverloadRetryCount = 0;
        sourceSwitch = fallbackResult.sourceSwitch;
        showRecoveryNotice(turn, formatChannelSourceSwitchNotice(sourceSwitch, plan.cause));
        if (deps.acquirePendingAgentSwitch) {
          const suppression = { expectedSession: state.makerSession };
          expectedSessionCloses.set(rowId, suppression);
          try {
            releaseAgentSwitchLock = await deps.acquirePendingAgentSwitch(rowId, {
              channelOwned: false,
            });
          } finally {
            expectedSessionCloses.delete(rowId);
          }
          if (!isStillCurrent()) return;
        }
        await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
      } else {
        const retryOption =
          !useContinuationPrompt && item.prePersistedUserMessage?.clientId
            ? {
                userClientId: item.prePersistedUserMessage.clientId,
                onHandoff: (_full: string, forRetry: string) => {
                  retryHandoff = forRetry;
                },
              }
            : undefined;
        let preparedUnhealthy = false;
        const suppression = { expectedSession: state.makerSession, anyForSession: true };
        expectedSessionCloses.set(rowId, suppression);
        try {
          if (deps.acquirePendingAgentSwitch) {
            releaseAgentSwitchLock = await deps.acquirePendingAgentSwitch(rowId, {
              channelOwned: false,
              ...(deps.prepareUnhealthySession ? { skipPrepareUnhealthySession: true } : {}),
            });
            if (!isStillCurrent()) return;
          }
          if (deps.prepareUnhealthySession) {
            preparedUnhealthy = (await deps.prepareUnhealthySession(rowId, retryOption)) === true;
            if (!isStillCurrent()) return;
          }
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (plan.requireAccountSwitch && !preparedUnhealthy) {
          log.warn(
            `[${channel}/turn] account-switch retry aborted: replacement account no longer available (session=...${rowId.slice(-8)})`,
          );
          turn.overloadRetryPending = false;
          releaseAgentSwitchLock();
          releaseAgentSwitchLock = (): void => {};
          await handleTurnErrorAsync(state, userId, errData);
          return;
        }
        await refreshSessionAfterPendingAgentSwitch(
          state,
          rowId,
          userId,
          preparedUnhealthy ? { forceRefresh: true } : undefined,
        );
      }
      if (!isStillCurrent()) return;
      const retryPendingHandoff = await agentHandoffPending.peek(
        rowId,
        !useContinuationPrompt ? item.prePersistedUserMessage?.clientId : undefined,
      );
      const effectiveHandoff = retryHandoff ?? retryPendingHandoff;
      const baseMsg = useContinuationPrompt
        ? ({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT } as typeof item.userMessage)
        : item.userMessage;
      const retryOutgoing = effectiveHandoff
        ? prependHandoffToUserMessage(
            baseMsg as Parameters<typeof prependHandoffToUserMessage>[0],
            effectiveHandoff,
          )
        : baseMsg;
      const effectiveTurnPolicy = await resolveEffectiveTurnPolicy(item);
      if (!isStillCurrent()) return;
      // 即将真正发出新一轮 attempt：清除 pending 与本轮底层重试标记，使新轮若再次过载按新来源重新判定。
      turn.overloadRetryPending = false;
      turn.hadInTurnOverloadRetry = false;
      const retryAutoReviewSend = buildImAutoReviewSendOptions(
        rowId,
        state.makerSession,
        item,
        runtime.readAutoReviewHistory,
        { hadOutput: useContinuationPrompt },
      );
      const sendResult = await sendWithDirectTurn(rowId, prepare => state.makerSession.send(retryOutgoing as typeof item.userMessage, {
        planMode: false,
        origin: channel === 'telegram' && ownsChannelOutput(state) && !turn.notificationReply
          ? telegramOriginForTurn(state, userId, turn.scopeKey, item.requesterIsOwner === true, effectiveTurnPolicy)
          : { kind: 'user', surface: 'im' },
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'im', channel, taskId: turn.userMessageId ?? undefined },
          rawChannelText: useContinuationPrompt ? CONTINUE_AFTER_ERROR_PROMPT : item.text,
          ...(item.autoReviewReferences ? { autoReviewReferences: item.autoReviewReferences } : {}),
        },
        ...retryAutoReviewSend.sendOptions,
        ...(effectiveTurnPolicy ? { turnPermissionPolicy: effectiveTurnPolicy } : {}),
        afterTurnReserved: async () => {
          if (!effectiveTurnPolicy) return;
          await beginTemporaryImPermission(
            state.makerSession,
            (cleanup) => {
              turn.hostTurnLeaseRelease = cleanup;
            },
            (err) => {
              log.warn(`temporary IM permission cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
            },
          );
        },
        beforeProviderStart: async () => {
          const noticeSession = state.makerSession;
          const noticeScope = turn.scopeKey;
          bindRuntimeRecoveryNotice(noticeSession, async (text) => {
            if (sessionStates.get(rowId)?.makerSession !== noticeSession) return false;
            return im.sendText(userId, text, { threadTs: noticeScope });
          }, log);
          bindInputHandoffChannelNotice(noticeSession, async (text) => {
            if (sessionStates.get(rowId)?.makerSession !== noticeSession) return false;
            return im.sendText(userId, text, { threadTs: noticeScope });
          });
          if (effectiveTurnPolicy) {
            turn.hostTurnLeaseRelease ??= state.makerSession.acquireTurnLease();
          }
          if (item.groupHistoryAccess) {
            turn.groupHistoryAccessRelease = beginGroupHistoryAccess({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.groupHistoryAccess,
            });
          }
          if (item.channelToolScope?.channel === 'imessage' && adapter.steerWhileBusy) {
            turn.imInputGeneration = state.makerSession.getTurnGeneration();
          }
          if (item.channelToolScope) {
            delete item.channelToolScope.inputClientId;
            turn.channelToolScopeRelease = beginChannelToolScope({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.channelToolScope,
            });
          }
          turn.interactionRouteLease =
            effectiveTurnPolicy?.confirmationSurface === 'desktop'
              ? beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: turn.turnId,
                    origin: effectiveTurnPolicy.origin,
                    interactionSurface: 'desktop',
                    requesterAuthority: item.requesterIsOwner === true ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy.confirmationTimeoutMs
                      ? { timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs }
                      : {}),
                    ...(effectiveTurnPolicy.onInteractionStateChange
                      ? { onStateChange: effectiveTurnPolicy.onInteractionStateChange }
                      : {}),
                  },
                })
              : beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: turn.turnId,
                    origin: effectiveTurnPolicy?.origin ?? { kind: 'im', channel },
                    interactionSurface: 'channel-card',
                    sourceDescription: turn.sourceDescription,
                    requesterAuthority: item.requesterIsOwner === true ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy?.confirmationTimeoutMs
                      ? { timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs }
                      : {}),
                    ...(effectiveTurnPolicy?.onInteractionStateChange
                      ? { onStateChange: effectiveTurnPolicy.onInteractionStateChange }
                      : {}),
                  },
                  handle: handleInteractionFor(
                    rowId,
                    userId,
                    turn.scopeKey,
                    effectiveTurnPolicy?.confirmationTimeoutMs,
                  ),
                  permissionGuard: (request) => {
                    const guard = checkChannelDestructiveToolCall(request.toolName, request.input, request.metadata);
                    return guard.destructive
                      ? { kind: 'permission', behavior: 'deny', reason: `[destructiveGuard] ${guard.reason}` }
                      : null;
                  },
                  onCancel: (requestId, decision) =>
                    adapter.cancelTextInteraction?.(userId, requestId, decision) === true ||
                    dropInteractionCard(
                      requestId,
                      'reason' in decision
                        ? decision.reason ?? 'interaction_route_released'
                        : 'interaction_route_released',
                    ),
                });
          await prepare();
        },
        onAccepted: async () => {
          if (!markAttachedImTurnHeadlessDispatched(turn, rowId, turn.reusesExistingSession === true)) return;
          const replyTargetClientId = item.prePersistedUserMessage?.clientId;
          if (useContinuationPrompt) {
            const persisted = await persistUserMessage({
              sessionId: rowId,
              text: CONTINUE_AFTER_ERROR_PROMPT,
              autoResume: true,
              ...(sourceSwitch
                ? {
                    autoResumeInfo: {
                      reason: UPSTREAM_OVERLOAD_REASON,
                      attempt: turn.overloadRetryCount,
                      maxAttempts: plan.maxAttempts,
                      sessionTotal: turn.overloadRetryCount,
                      agentSwitch: {
                        from: sourceSwitch.from,
                        to: sourceSwitch.to,
                        cause: plan.cause ?? ('overload' as const),
                      },
                    },
                  }
                : {}),
            });
            const inputClientId = replyTargetClientId ?? persisted?.clientId;
            if (item.channelToolScope && inputClientId) {
              item.channelToolScope.inputClientId = inputClientId;
            }
            const anchorClientId = persisted?.clientId ?? replyTargetClientId;
            if (anchorClientId) {
              await beginTurnChangeSetAtDispatch(state.makerSession, anchorClientId);
              retryTurnChangeSetStarted = true;
            }
          } else if (replyTargetClientId) {
            if (item.channelToolScope) item.channelToolScope.inputClientId = replyTargetClientId;
            await beginTurnChangeSetAtDispatch(state.makerSession, replyTargetClientId);
            retryTurnChangeSetStarted = true;
          }
        },
      }));
      if (sendResult.accepted) {
        retryAutoReviewSend.markSeededIfAccepted?.();
      }
      if (retryPendingHandoff && sendResult.accepted) {
        agentHandoffPending.consume(rowId);
      }
      const outcome = toDesktopSessionDispatchOutcome(sendResult, {
        source: `${channel}-runner`,
        context: buildSendContext(rowId),
      });
      if (!outcome.dispatched) {
        if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(rowId);
        const rejected = !sendResult.accepted ? sendResult : null;
        const retryStartupErrorData = {
          reason: outcome.reason,
          message: typeof rejected?.diagnostic === 'string' ? rejected.diagnostic : outcome.reason,
          ...(rejected?.upstreamStatus !== undefined ? { errorStatus: rejected.upstreamStatus } : {}),
        };
        if (sessionStates.get(rowId) === state && state.queue[0] === turn && !turn.done && !turn.stopRequested) {
          if (isChannelFallbackCandidateError(retryStartupErrorData, outcome.reason)) {
            releaseAgentSwitchLock();
            releaseAgentSwitchLock = (): void => {};
            void tryScheduleOverloadRetry(state, userId, turn, retryStartupErrorData, true);
          } else {
            await handleTurnErrorAsync(state, userId, errData);
          }
        }
      }
    } catch (err) {
      if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(rowId);
      log.warn(
        `[${channel}/turn] overload retry dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (sessionStates.get(rowId) === state && state.queue[0] === turn && !turn.done && !turn.stopRequested) {
        if (isChannelFallbackCandidateError(err)) {
          releaseAgentSwitchLock();
          releaseAgentSwitchLock = (): void => {};
          void tryScheduleOverloadRetry(state, userId, turn, err, true);
        } else {
          turn.overloadRetryPending = false;
          await handleTurnErrorAsync(state, userId, errData);
        }
      }
    } finally {
      releaseAgentSwitchLock();
    }
  }

  /** 真 done / error 收口前清掉挂着的 silent-stop settle 订阅(幂等)。 */
  function clearSilentStopSettleWait(turn: Pick<TurnState, 'silentStopSettleUnsub'>): void {
    if (turn.silentStopSettleUnsub) {
      turn.silentStopSettleUnsub();
      turn.silentStopSettleUnsub = null;
    }
  }

  async function handleTurnDoneAsync(state: SessionState, userId: string): Promise<void> {
    const turn = state.queue.shift();
    if (!turn) return;
    userId = turn.userId;
    clearOverloadRetryTimer(turn);
    clearSilentStopSettleWait(turn);
    clearPendingInteractionNotices(turn);
    turn.done = true;
    clearActivityTicker(turn);
    completeTurnCallback(turn);
    // 这里**不需要**清 activity.notice: turn.done 已置, composeStreamingView 对
    // done 的 turn 直接返回正文、整段跳过过程区, 所以"正在自动重试"不可能漏进
    // finalize 的卡片(该不变量由 turnRunnerSendOutcome 的
    // "clears the retry notice when the retried turn succeeds with no output" 锁住)。
    // 错误路径不同: handleTurnErrorAsync 不置 turn.done, 那里必须显式清。
    // assistant 回复落库不在这里做 — 所有 IM session(接管与渠道默认)都已
    // wireSessionToIpcExternal,由 messagePersistBroadcaster 单点落库(含
    // tool_use / tool_result / thinking 过程消息,desktop 重开历史能完整回放)。
    // 这里再写一份会产生重复记录。
    await materializeTurnLocalImages(state, turn);
    if (!turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
        // The terminal branch below handles the missing output surface.
      }
    }
    // 所有渠道共用空成功结果语义；文本渠道仍须提交终态（微信持久任务依赖它）。
    if (!turn.streamingHandle && turn.mediaAbsPaths.length > 0) {
      await ensureStreamingHandle(turn);
    }
    const finalView = composeStreamingView(turn);
    if (turn.streamingOutputInvalidated) {
      // The original identity rejected this output; do not persist it under the current identity.
    } else if (output.kind === 'rich-card' && output.commitFinal && turn.userMessageId) {
      turn.streamingHandle?.close();
      try {
        await output.commitFinal({ userId, text: finalView, terminal: turn.terminalKind,
          inputMessageId: turn.userMessageId, progressMessageId: turn.streamingHandle?.messageId,
          mediaAbsPaths: turn.mediaAbsPaths, allowedFileRoots: turn.allowedFileRoots, threadTs: turn.scopeKey });
      } catch (error) {
        log.warn(`[${channel}/turn] durable final output failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    } else if (turn.streamingHandle) {
      // 正常完成: 正文保持干净, 过程区不再丢弃 —— 交给渠道收成折叠的过程记录
      // (卡片渠道支持折叠; 不支持的 handle 忽略它)。空回复没有可挂记录的正文。
      const process =
        output.kind === 'rich-card' && finalView.trim()
          ? buildActivityRecord(turn.presenter.activity, Date.now())
          : null;
      await finalizeTurnStream(turn, finalView.trim() ? finalView : '', process ?? undefined);
    } else if (!finalView.trim() && turn.mediaAbsPaths.length === 0) {
      try {
        if (output.kind === 'chunked-text') {
          await output.commitFinal({
            userId,
            text: '',
            terminal: turn.terminalKind,
            threadTs: turn.scopeKey,
          });
        } else {
          // 只清除本轮自己的待认领开场白，不能消费别的轮次。
          const triggerId = output.im.getPendingOpenerTrigger?.(userId);
          if (triggerId && triggerId === turn.userMessageId) {
            await output.im.consumePendingOpenerCard?.(userId, '');
          }
        }
      } catch {
        /* swallow */
      }
    } else {
      // 初始流式输出面创建失败但正文已生成(#2164):此前两条分支都不命中,
      // 已持久化的助手回复在渠道侧静默消失。收口时一次性降级发送正文和附件
      // (turn.done 已置,composeStreamingView 只含干净正文;长度限制由渠道发送
      // 实现兑现)。发送失败只记脱敏日志,不阻塞 settle / 队列放行。
      try {
        const fallbackText = composeStreamingView(turn);
        if (turn.commitChunkedFinal) {
          await turn.commitChunkedFinal({
            userId,
            text: fallbackText,
            terminal: turn.terminalKind,
            threadTs: turn.scopeKey,
            ...(turn.mediaAbsPaths.length > 0 ? { mediaAbsPaths: turn.mediaAbsPaths } : {}),
          });
        } else {
          if (fallbackText.trim()) {
            await output.im.sendText(userId, fallbackText, { threadTs: turn.scopeKey });
          }
          await sendTurnMediaFiles(turn);
        }
        log.info(`[${channel}/turn] streaming surface unavailable — final output delivered via fallback`);
      } catch (err) {
        log.warn(
          `[${channel}/turn] fallback send failed (non-fatal): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    settleTurnTerminal(turn);
    log.info(
      `turn done for session=...${(state.makerSession.id ?? '').slice(-8)}, queueDepth=${state.queue.length}`,
    );
    if (finishDeferredDetachIfIdle(state)) return;
    // 收口完成(最终卡片已 finalize)后再派发下一条排队消息 — IM 时间线保持
    // "上一轮输出 → 下一条开始流式"的自然顺序。
    maybeDispatchNextQueued(state, userId);
  }

  async function handleTurnErrorAsync(
    state: SessionState,
    userId: string,
    errData: unknown,
  ): Promise<void> {
    const turn = state.queue.shift();
    if (!turn) return;
    userId = turn.userId;
    const failedSession = state.makerSession;
    const reconnect = !failedSession.remoteHostId && !failedSession.agentDeviceId
      ? openAiSubscriptionReconnectNotice(errData, getSessionProvider(failedSession.id)) : null;
    if (reconnect && deps.acquirePendingAgentSwitch) {
      state.waitingForAuthRetry = true;
      // Maker retires exactly this handle at the terminal boundary. The existing
      // runtime-refresh observer retains the task and the undispatched FIFO.
      void getMaker().closeSessionIfCurrent(failedSession, 'runtime-refresh', { afterCurrentTurn: true })
        .catch(() => log.warn('Failed to retire rejected OpenAI subscription runtime'));
    }
    const rawMsg =
      errData && typeof errData === 'object' && 'message' in errData
        ? String((errData as { message: unknown }).message)
        : String(errData);
    log.error(`turn error: ${rawMsg}`);
    // 过载类终态(Codex 重试耗尽 / Claude 529 最终失败)换成可操作的本地化说明。
    // 不换的话渠道用户会在重试进度之后突然收到 `Selected model is at capacity...`
    // 或内部英文 SDK 串——从本地化文案回归英文实现细节(review #844 codex P1)。
    // hook runner 与调度转播共用同一个 helper，三条渠道链路口径一致；上游原文留在
    // 本地日志。
    if (turn) clearOverloadRetryTimer(turn);
    if (turn) clearSilentStopSettleWait(turn);
    if (turn) clearPendingInteractionNotices(turn);
    if (turn) clearActivityTicker(turn);
    if (turn) {
      turn.terminalKind = 'error';
      turn.terminalErrorCode = 'agent_turn_error';
    }
    if (turn) completeTurnCallback(turn);
    // 清掉"正在自动重试"与当前 tok/s 这类只在运行中成立的指示：走到这里时它们还挂在
    // activity 上，而下面 composeStreamingView 会把它们一起写进 finalize 的正文——
    // 失败卡片会永久显示"仍在重试"（review #844 codex P1）或一个已不存在的速度。
    if (turn) clearRunningIndicators(turn.presenter.activity);
    if (turn) await materializeTurnLocalImages(state, turn);
    // 建卡请求可能还在飞: 过载重试提示会惰性建一张进度卡(handleRetryNoticeEvent),
    // 而终态错误可能恰好在 startStreamingText 回来之前到达。此时 streamingHandle
    // 还是 null → 走下面"另发一条错误消息"的分支并把 turn 出队, 随后那个 promise
    // resolve, 又去 replace 一张已经没人收口的孤儿卡, 渠道里就出现重复/残留输出
    // (review #844 codex P1)。done 路径早就在这里 await 了同一个 promise, 错误路径
    // 照抄同款同步。
    if (turn && !turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
        // 建卡失败 → 下面按"没有输出面"处理(另发一条消息)。
      }
    }
    const msg = reconnect ?? subscriptionAccountErrorNotice(errData) ?? terminalErrorText(
      errData,
      isQuotaExhaustionFailure(errData) || isRemoteAgentFailure(errData) ? {
        ...(await resolveSessionErrorContext(state.makerSession.id)),
        botLabel: [
          imText('imBot.text.shared.turn.personalBotLabel', { channel: channel === 'telegram' ? 'Telegram' : channel }),
          adapter.getBotDisplayName?.(),
        ].filter(Boolean).join(' · '),
        surface: 'personal',
        supportsModelCommand: richIm !== null,
      } : undefined,
    );
    if (turn.streamingOutputInvalidated) {
      // Error finals have the same identity boundary as successful finals.
    } else if (output.kind === 'rich-card' && output.commitFinal && turn.userMessageId) {
      const view = composeStreamingView(turn, true);
      const errorLine = imText('imBot.text.shared.turn.error', { message: msg });
      const text = view ? `${view}\n\n${errorLine}` : errorLine;
      turn.streamingHandle?.close();
      try {
        await output.commitFinal({ userId, text, terminal: 'error', errorCode: turn.terminalErrorCode ?? 'agent_turn_error',
          inputMessageId: turn.userMessageId, progressMessageId: turn.streamingHandle?.messageId,
          mediaAbsPaths: turn.mediaAbsPaths, allowedFileRoots: turn.allowedFileRoots, threadTs: turn.scopeKey });
      } catch (error) {
        log.warn(`[${channel}/turn] durable final output failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    } else if (turn?.streamingHandle) {
      const view = composeStreamingView(turn, true);
      const errorLine = imText('imBot.text.shared.turn.error', { message: msg });
      const body = view ? `${view}\n\n${errorLine}` : errorLine;
      await finalizeTurnStream(turn, body);
    } else {
      try {
        if (output.kind === 'chunked-text') {
          await output.commitFinal({
            userId,
            text: imText('imBot.text.shared.turn.error', { message: msg }),
            terminal: 'error',
            threadTs: turn.scopeKey,
            errorCode: turn?.terminalErrorCode ?? 'agent_turn_error',
            ...(turn && turn.mediaAbsPaths.length > 0 ? { mediaAbsPaths: turn.mediaAbsPaths } : {}),
          });
        } else {
          const errorText = imText('imBot.text.shared.turn.error', { message: msg });
          const triggerId = output.im.getPendingOpenerTrigger?.(userId);
          const isMyOpener = triggerId === turn?.userMessageId;
          const consumed =
            isMyOpener
              ? ((await output.im.consumePendingOpenerCard?.(userId, errorText)) ?? false)
              : false;
          if (!consumed) {
            await sendTextClaimingOpener(userId, errorText, turn.scopeKey);
          }
          await sendTurnMediaFiles(turn);
        }
      } catch {
        /* swallow */
      }
    }
    if (turn) settleTurnTerminal(turn);
    if (finishDeferredDetachIfIdle(state)) return;
    // error 收口同样要继续放行排队消息 — 一条失败不能卡死后面的队列。
    maybeDispatchNextQueued(state, userId);
  }

  async function materializeTurnLocalImages(state: SessionState, turn: TurnState): Promise<void> {
    if (turn.allowedFileRoots.length === 0) return;
    const projectedBody = composeOutboundBody(turn.presenter.wholeText(), true);
    if (!projectedBody.includes('![')) return;
    try {
      if (output.kind === 'rich-card') {
        // Card channels upload managed references in place, keeping images beside their text.
        turn.presenter.replaceBody(
          await materializeLocalMarkdownImageRefs({ text: projectedBody, sessionId: state.makerSession.id }),
        );
        return;
      }
      const materialized = await materializeLocalMarkdownImages({
        text: projectedBody,
        workingDir: state.workingDir,
        sessionId: state.makerSession.id,
        maxImages: 4,
        existingAbsPaths: [...turn.mediaAbsPaths],
      });
      turn.presenter.replaceBody(materialized.text);
      for (const absPath of materialized.absPaths) {
        if (!turn.mediaAbsPaths.includes(absPath)) turn.mediaAbsPaths.push(absPath);
      }
    } catch (err) {
      log.warn(
        `local markdown image materialization failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── interaction handling ────────────────────────────────────────────────────

  function handleInteractionFor(
    localSessionId: string,
    userId: string,
    scopeKey?: string,
    confirmationTimeoutMs?: number,
  ) {
    return async (rawReq: InteractionRequest, sharedPermission?: SharedPermission): Promise<InteractionDecision> => {
      // Redact BEFORE anything channel-facing sees the request. This listener
      // replaces the Desktop handler, which does its own redaction, so without
      // this the card builders (interactionCardModel copies `input` verbatim)
      // would put a credential-bearing `proxyServer` into a Telegram/Feishu
      // card. The browser tool rejects authenticated proxies later, but the
      // card has already left the machine by then.
      const req: InteractionRequest =
        rawReq.kind === 'permission'
          ? {
              ...rawReq,
              input: redactToolInputForUntrustedBoundary(
                rawReq.toolName,
                rawReq.input,
              ) as Record<string, unknown>,
            }
          : rawReq;
      log.info(
        `interaction request kind=${req.kind} requestId=...${req.requestId.slice(-8)} session=...${localSessionId.slice(-8)}`,
      );

      if (output.kind === 'chunked-text') {
        if (adapter.handleTextInteraction) {
          if (req.kind === 'permission') {
            const guard = checkChannelDestructiveToolCall(req.toolName, req.input, req.metadata);
            if (guard.destructive) {
              log.warn(`destructive tool blocked: ${req.toolName} (${guard.reason})`);
              return {
                kind: 'permission',
                behavior: 'deny',
                reason: `[destructiveGuard] ${guard.reason}`,
              };
            }
          }
          return adapter.handleTextInteraction(userId, req, {
            sharedPermission,
            ...(confirmationTimeoutMs ? { timeoutMs: confirmationTimeoutMs } : {}),
          });
        }
        if (req.kind === 'ask_user_question') {
          return { kind: 'ask_user_question', answers: {} };
        }
        if (req.kind === 'plan_review') {
          return {
            kind: 'plan_review',
            behavior: 'deny',
            reason: 'desktop_confirmation_not_installed',
            dismissed: true,
          };
        }
        return {
          kind: 'permission',
          behavior: 'deny',
          reason: 'desktop_confirmation_not_installed',
        };
      }

      // ── destructive guard ────────────────────────────────────────────────
      // 即使 permissionMode='auto' 让 SDK classifier 放行了一些工具,我们仍要
      // 兜底拦掉删除类操作 —— 老系统 denyDestructive 行为对齐
      // (apps/desktop/src/main/destructiveGuard.ts)。
      // 命中规则: 工具名含 delete/remove/unlink/rmdir/trash/erase, 或
      // Bash/PowerShell 命令含 rm/del/Remove-Item/find -delete/git clean -f 等。
      // 模型收到 deny 后通常会改用 AskUserQuestion 跟用户沟通。
      if (req.kind === 'permission') {
        const guard = checkChannelDestructiveToolCall(req.toolName, req.input, req.metadata);
        if (guard.destructive) {
          log.warn(`destructive tool blocked: ${req.toolName} (${guard.reason})`);
          return {
            kind: 'permission',
            behavior: 'deny',
            reason: `[destructiveGuard] ${guard.reason}`,
          };
        }
      }

      let spec: InteractiveCardSpec | null = null;
      let denyReason: string | null = null;
      switch (req.kind) {
        case 'permission':
          spec = cards.buildPermissionCard(req);
          break;
        case 'ask_user_question':
          spec = cards.buildAskUserCard(req);
          if (!spec) {
            // No questions — auto-respond with empty answers.
            return { kind: 'ask_user_question', answers: {} };
          }
          break;
        case 'plan_review':
          spec = cards.buildPlanReviewCard(req);
          break;
        default:
          denyReason = `unknown interaction kind`;
      }

      if (denyReason || !spec) {
        const kind = req.kind as InteractionDecision['kind'];
        if (kind === 'ask_user_question') {
          return { kind, answers: {} };
        }
        return { kind, behavior: 'deny', reason: denyReason ?? 'no_card' };
      }

      const sessionState = sessionStates.get(localSessionId);
      const activeTurn = sessionState?.queue[0];
      const ownerDmSourceMessageId = activeTurn?.userMessageId ?? undefined;
      // 群授权卡改投宿主私聊且原群不发指路消息(如 Telegram / 企业微信群)时, 没有任何卡片
      // 落入当前聊天: 不应提前收口流式载体, 否则连续授权提示会把同一轮群回复拆成多条永久消息。
      // 改为在原进度载体上原地展示「等待授权 · 需要你确认」(与官方 bot 同口径), 等全部挂起授权
      // 收口后清除, 整轮最终只发一条完整终稿。
      const cardLeavesChat =
        req.kind === 'permission' &&
        output.im.routesOwnerDmCard?.(userId) === true &&
        !(userId.startsWith('g/') && adapter.ui.cards.permission.dmRoutedNotice);
      if (req.kind === 'permission' && sharedPermission) {
        const permissionSpec = spec;
        const permissionUi = adapter.ui.cards.permission;
        if (cardLeavesChat && sessionState && activeTurn && !activeTurn.done && !sharedPermission.decision) {
          beginPendingInteractionNotice(
            sessionState,
            activeTurn,
            req.requestId,
            imText('imBot.text.hook.run.awaitingPermission'),
          );
          void sharedPermission.result.finally(() => {
            endPendingInteractionNotice(sessionState, activeTurn, req.requestId);
          });
        }
        return presentSharedPermissionCard({
          requestId: req.requestId,
          permissionRequest: req,
          owner: pendingOwner,
          permission: sharedPermission,
          send: async () => {
            if (!cardLeavesChat) {
              await finalizeActiveStream(localSessionId);
            }
            const sent = await output.im.sendInteractiveCard(userId, permissionSpec, {
              threadTs: scopeKey,
              ...groupApprovalOwnerDmOptions(ownerDmSourceMessageId),
            });
            if (!sharedPermission.decision && userId.startsWith('g/') && permissionUi.dmRoutedNotice) {
              const notice = permissionUi.dmRoutedNotice;
              void im.sendText(userId, typeof notice === 'function' ? notice(req.toolName) : notice, { threadTs: scopeKey })
                .catch(() => log.warn('shared permission source notice failed'));
            }
            return sent;
          },
          resolved: (decision) => cards.buildResolvedPermissionCard(
            { title: permissionSpec.title ?? '', body: permissionSpec.body },
            decision.kind === 'permission' && decision.behavior === 'allow'
              ? hasSessionPermissionUpdates(decision) ? permissionUi.resolvedAllowAlways : permissionUi.resolvedAllowOnce
              : isExpiredPermissionDecision(decision) ? permissionExpiredText() : permissionUi.resolvedDeny,
          ),
          update: (messageId, card) => output.im.updateInteractiveCard(messageId, card),
          onError: () => log.warn('shared permission card delivery/update failed'),
        });
      }

      // Finalize any in-flight streaming card BEFORE sending an in-chat interaction
      // card, so the agent's post-decision text creates a NEW card *below* the
      // (eventually resolved) interaction card — not into the pre-existing card
      // that sits above it. When the permission card leaves the chat for Owner DM
      // with no in-chat notice, keep the single progress carrier alive instead.
      if (!cardLeavesChat) {
        await finalizeActiveStream(localSessionId);
      } else if (sessionState && activeTurn && !activeTurn.done) {
        beginPendingInteractionNotice(
          sessionState,
          activeTurn,
          req.requestId,
          imText('imBot.text.hook.run.awaitingPermission'),
        );
      }

      try {
        let messageId: string;
        try {
          const result = await output.im.sendInteractiveCard(userId, spec, {
            threadTs: scopeKey,
            // 同上: 只有 permission 卡转宿主私聊
            ...(req.kind === 'permission'
              ? groupApprovalOwnerDmOptions(ownerDmSourceMessageId)
              : {}),
          });
          messageId = result.messageId;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`sendInteractiveCard failed: ${msg}`);
          const kind = req.kind as InteractionDecision['kind'];
          if (kind === 'ask_user_question') {
            return { kind, answers: {} };
          }
          return { kind, behavior: 'deny', reason: `card send failed: ${msg}` };
        }

        try {
          // 授权卡已转投 owner 私聊 — 立刻在原群/话题 lane 留一句指路(不能等
          // registerPending: 它要等用户点完卡才返回, 那提示就变成"事后"的了)。
          // 私聊 lane 的卡片就落在当前会话里, 不需要指路。
          if (
            req.kind === 'permission' &&
            userId.startsWith('g/') &&
            adapter.ui.cards.permission.dmRoutedNotice
          ) {
            try {
              const notice = adapter.ui.cards.permission.dmRoutedNotice;
              const text = typeof notice === 'function' ? notice(req.toolName) : notice;
              await im.sendText(userId, text, {
                threadTs: scopeKey,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              log.warn(`dm routed notice send failed (non-fatal): ${msg}`);
            }
          }
          const decision = await registerPending(
            req.requestId,
            req.kind as InteractionDecision['kind'],
            messageId,
            // Preserve the permission scope for the 'allow:always' decision.
            // permissionCard 留着收口时恢复原始正文(工具名 + 参数预览)。
            {
              owner: pendingOwner,
              ...(req.kind === 'permission'
                ? { permissionRequest: req, permissionCard: { title: spec.title ?? '', body: spec.body } }
                : askMultiExtras(req)),
            },
          );
          return decision;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`pending interaction failed: ${msg}`);
          const kind = req.kind as InteractionDecision['kind'];
          if (kind === 'ask_user_question') {
            return { kind, answers: {} };
          }
          return { kind, behavior: 'deny', reason: `pending failed: ${msg}` };
        }
      } finally {
        if (cardLeavesChat && sessionState && activeTurn) {
          endPendingInteractionNotice(sessionState, activeTurn, req.requestId);
        }
      }
    };
  }

  /**
   * Finalize the current turn's streaming card (if any) and detach it from the
   * turn, so the next text event creates a fresh card. Called right before
   * sending an in-chat interaction card so the post-decision reply lands chronologically
   * after the user's selection patch — not in a card that pre-dates the ask.
   *
   * Only clean outbound body text (never the transient running activity block) is
   * finalized into a permanent message; if only activity was shown so far, the
   * progress carrier is finalized empty so the channel deletes/recalls it cleanly.
   */
  async function finalizeActiveStream(localSessionId: string): Promise<void> {
    if (output.kind !== 'rich-card') return;
    const state = sessionStates.get(localSessionId);
    const turn = state?.queue[0];
    if (!turn) return;
    if (!turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
        // ignore missing surface
      }
    }
    if (turn.done) return;
    const handle = turn.streamingHandle;
    if (!handle) return;
    const rawBody = turn.outputCardPrefix
      ? turn.outputCardPrefix + turn.presenter.wholeText()
      : turn.presenter.wholeText();
    const outboundBody = composeOutboundBody(rawBody, true);
    const cleanBody = turn.mediaAbsPaths.length === 0 ? outboundBody : transformXdtRefs(outboundBody, {
      image: (ref) => {
        const original = outboundBody.slice(ref.start, ref.end);
        try {
          return turn.mediaAbsPaths.includes(resolveImageUrl(ref.url)) ? '' : original;
        } catch {
          return original;
        }
      },
    });
    const hasCleanBody = cleanBody.trim().length > 0;
    const explicitOutputCard = turn.outputCardMessageId !== null;
    // Detach synchronously before awaiting finalize so concurrent interactions
    // cannot finalize the same handle twice.
    turn.streamingHandle = null;
    turn.streamingHandlePromise = null;
    turn.presenter.replaceBody('');
    if (hasCleanBody) {
      turn.outputCardPrefix = '';
      turn.outputCardMessageId = null;
      try {
        await handle.finalize(cleanBody);
      } catch (err) {
        log.warn(
          `finalizeActiveStream: finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (!explicitOutputCard) {
      try {
        await handle.finalize('');
      } catch (err) {
        log.warn(
          `finalizeActiveStream: empty finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      handle.close();
    }
  }

  // ── cleanup (binding detach / dispose) ──────────────────────────────────────

  /**
   * 丢弃排队中尚未 dispatch 的消息 + 清掉兜底 timer — detach / dispose 路径共用。
   * 被丢弃消息的 ack 表情顺手撤掉(否则永远挂在用户消息上)。
   */
  function clearPendingSends(state: SessionState): void {
    if (state.dispatchRetryTimer) {
      clearTimeout(state.dispatchRetryTimer);
      state.dispatchRetryTimer = null;
    }
    if (state.sendQueue.length === 0) return;
    const dropped = state.sendQueue.splice(0, state.sendQueue.length);
    log.warn(`dropping ${dropped.length} queued message(s) on cleanup/detach`);
    for (const item of dropped) {
      // 回队条目可能已在首次派发时领取了 turn 令牌(SESSION_RUNNING 竞态沿用), 丢弃时释放。
      endOutboundTurnFor(item.turn);
      releaseAttachedImTurnHeadless(item.turn);
      void cancelAckReaction(item.turn);
    }
  }

  /** detach / dispose 路径: 清掉 in-flight turn 的过程区 ticker 与 silent-stop
   *  settle 订阅, 防定时器 / 陈旧回调泄漏。 */
  function clearQueuedTurnTimers(state: SessionState): void {
    state.replyMediaRelease?.();
    state.replyMediaRelease = undefined;
    for (const turn of state.queue) {
      releaseAttachedImTurnHeadless(turn);
      clearOverloadRetryTimer(turn);
      clearPendingInteractionNotices(turn);
      clearActivityTicker(turn);
      clearSilentStopSettleWait(turn);
    }
    if (state.scheduledTranspond) clearTranspondTicker(state.scheduledTranspond);
  }

  /**
   * 接管 detach 路径专用清理: 取消本渠道的 onEvent listener + 还原 desktop 版
   * interaction listener + 从 sessionStates 删除。被接管的 maker session 实例
   * 本身不动 (desktop 那边可能还在用它), 只是本渠道这边的 hook 撤掉。
   *
   * 调用方: 组合根的 binding cleanup hook, 在 binding 变更后调一次。
   * 仅对 attached=true 的 sessionStates entry 生效, 其他情况 noop。
   */
  function detachFromSession(sessionId: string): void {
    for (const turn of preWireTurns) {
      if (turn.sessionId === sessionId && turn.attached) turn.cancelled = true;
    }
    const state = sessionStates.get(sessionId);
    if (!state?.attached) return;
    if (state.queue.length > 0) {
      clearPendingSends(state);
      if (!state.detachDrainPromise) {
        state.detachDrainPromise = new Promise<DetachDrainOutcome>((resolve) => {
          state.resolveDetachDrain = resolve;
        });
      }
      log.info(
        `deferring ${channel} detach until active turn drains session=${sessionId.slice(-8)}`,
      );
      return;
    }
    detachSessionStateNow(sessionId, state);
  }

  function finishDeferredDetachIfIdle(state: SessionState): boolean {
    if (!state.detachDrainPromise || state.queue.length > 0) return false;
    detachSessionStateNow(state.makerSession.id, state);
    return true;
  }

  function detachSessionStateNow(sessionId: string, state: SessionState): void {
    sessionStates.delete(sessionId);
    cleanupSessionState(state);
    settleDetachDrain(state, 'rewire');
    log.info(`detached ${channel} hook from session=${sessionId.slice(-8)}`);
  }

  function settleDetachDrain(state: SessionState, outcome: DetachDrainOutcome): void {
    const resolveDetachDrain = state.resolveDetachDrain;
    state.detachDrainPromise = null;
    state.resolveDetachDrain = null;
    resolveDetachDrain?.(outcome);
  }

  function disposeAllSessions(): Promise<void> {
    for (const turn of preWireTurns) turn.cancelled = true;
    const aborts: Promise<void>[] = [];
    for (const [, state] of sessionStates) {
      // `queue` only contains turns dispatched by this IM orchestrator. An
      // attached desktop-originated turn may make isTurnRunning() true while
      // queue stays empty; logout must not abort that desktop-owned work.
      const hasImTurnInFlight = state.queue.length > 0;
      state.disposalIntent = 'observation';
      cleanupSessionState(state);
      settleDetachDrain(state, 'cancelled');
      if (hasImTurnInFlight) {
        aborts.push(
          state.makerSession.abort().catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`disposeAllSessions abort failed (non-fatal): ${msg}`);
          }),
        );
      }
    }
    sessionStates.clear();
    sessionsWithUnpersistedInput.clear();
    unsubscribeMakerEvents?.();
    unsubscribeMakerEvents = null;
    subscribedMaker = null;
    // Denial reasons are classified by exact/prefix match. Keep this a stable
    // system code so Auto-review fallback confirmations are not presented as
    // a user click when logout / disconnect disposes the IM runner.
    for (const card of rejectAllPending('session_disposed', pendingOwner)) {
      expireInteractionCard(card.requestId, card.messageId);
    }
    return Promise.all([...aborts, drainCardExpirations()]).then(() => undefined);
  }

  function getMakerSessionById(sessionId: string): MakerSession | null {
    // The queue can retain a retired instance until the next dispatch rebinds it.
    // Model/effort/permission actions must only operate on Maker's current runtime.
    if (!sessionStates.has(sessionId)) return null;
    return getMaker().getSession(sessionId) ?? null;
  }

  /**
   * 提前落库入站用户消息 —— 契约与取舍见 ImTurnRunner.persistInboundUserMessageEarly。
   *
   * 残留窗口(已知、可接受): 落库之后、dispatch 之前如果**别的入口**(desktop
   * 手打 / scheduler)在同一 session 上起了新 turn, 我们这条 user 行就会排在那轮
   * assistant 输出之前。代价是 transcript 顺序看着别扭一次; 换来的是常态下
   * 15~60s 的"消息像丢了"彻底消失。
   */
  async function persistInboundUserMessageEarly(args: {
    botContextId: string;
    userId: string;
    scopeKey?: string;
    text: string;
    attachments?: readonly IMAttachment[];
    protectedContent?: boolean;
    requesterIsOwner?: boolean;
    messageOrigin?: ImMessageOrigin;
  }): Promise<{ sessionId: string; clientId: string } | null> {
    // 受保护群的触发消息永不进存档(与 onAccepted 同一条边界)。
    if (args.protectedContent === true) return null;
    // Persist guest input only after dispatch validates its permission policy and group route.
    if (isPersonalGuest(args)) return null;
    if (args.text.length === 0 && (args.attachments?.length ?? 0) === 0) return null;
    let target: RouteTarget | null;
    try {
      // 只解析既有路由: 提前落库不该新建 session 行, 也不该抢在认证预检之前
      // 制造出一条会话(新会话仍按原路径在 dispatch 时建行 + 落库)。
      target = await resolveExistingRouteTarget(args.botContextId, args.userId, args.scopeKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`early persist route resolve failed (skipped): ${msg}`);
      return null;
    }
    if (!target) return null;
    const sessionId = target.row.id;
    // 空闲判据要覆盖**所有**入口, 不只本渠道: 接管态下 desktop / scheduler 也会
    // 在同一个 session 上起 turn, 它那轮的 assistant 输出会落在我们之后。
    // getSession 是只读查在内存里的 session(不新建), 拿不到 ⇒ 本进程没有活
    // session, 也就没有在跑的 turn。
    if (getMaker().getSession(sessionId)?.isTurnRunning() === true) return null;
    const state = sessionStates.get(sessionId);
    if (state && (state.queue.length > 0 || state.sendQueue.length > 0)) return null;
    // 落库存的是文件路径: 先把暂存的入站文件移入该任务目录(原地改写, dispatch 复用)。
    if (args.attachments) await adoptStagedInboundFiles(sessionId, args.attachments);
    const persisted = await persistUserMessage({
      sessionId,
      text: args.text,
      source: createLocalImSource(
        adapter.messageSourceIm?.() ?? channel,
        args.text,
        {},
        args.messageOrigin,
      ),
      ...(args.requesterIsOwner === true ? { autoReviewOwnerTurn: true } : {}),
      ...(args.attachments ? { attachments: args.attachments } : {}),
    });
    if (!persisted) return null;
    log.info(`pre-persisted user message for session=${sessionId.slice(-8)}`);
    return { sessionId, clientId: persisted.clientId };
  }

  /** !stop 命中正在等待外层过载重试的 turn 时，底层 SDK 已无在途轮次，直接收口该 turn。 */
  async function settleAbortedOverloadRetryTurn(
    state: SessionState,
    turn: TurnState,
  ): Promise<void> {
    clearOverloadRetryTimer(turn);
    clearSilentStopSettleWait(turn);
    clearPendingInteractionNotices(turn);
    clearActivityTicker(turn);
    clearRunningIndicators(turn.presenter.activity);
    releaseTurnInteractionRoute(turn, 'user_stop');
    releaseAttachedImTurnHeadless(turn);
    const idx = state.queue.indexOf(turn);
    if (idx >= 0) state.queue.splice(idx, 1);
    if (!turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
        // ignore missing surface
      }
    }
    if (turn.streamingHandle) {
      const view = composeStreamingView(turn, true);
      await finalizeTurnStream(turn, view);
    } else if (output.kind === 'chunked-text' && turn.chunkedReplyBegun) {
      try {
        await output.commitFinal({
          userId: turn.userId,
          text: ui.agent.stopDone(0),
          terminal: 'aborted',
          threadTs: turn.scopeKey,
        });
      } catch {
        // ignore best-effort abort finalize
      }
    }
    await completeTurnCallbackAfterAck(turn);
    settleTurnTerminal(turn);
    finishDeferredDetachIfIdle(state);
  }

  async function stopActiveTurn(args: {
    notificationSessionId?: string;
    botContextId: string;
    userId: string;
    scopeKey?: string;
  }): Promise<{ stopped: boolean; droppedQueued: number }> {
    const { botContextId, userId, scopeKey } = args;
    // 只解析既有路由 — !stop 不该为不存在的会话新建 session 行。
    const target = args.notificationSessionId
      ? await resolveNotificationTarget(args.notificationSessionId, scopeKey)
      : await resolveExistingRouteTarget(botContextId, userId, scopeKey);
    let stoppedBeforeWiring = false;
    for (const turn of preWireTurns) {
      if (turn.sessionId !== target?.row.id || turn.cancelled) continue;
      if (args.notificationSessionId && (turn.userId !== userId || turn.scopeKey !== scopeKey)) continue;
      turn.cancelled = true;
      stoppedBeforeWiring = true;
    }
    const state = target ? sessionStates.get(target.row.id) : undefined;
    if (!state) return { stopped: stoppedBeforeWiring, droppedQueued: 0 };
    const current = getMaker().getSession(state.makerSession.id);
    if (args.notificationSessionId) {
      const matches = (turn: TurnState) => turn.userId === userId && turn.scopeKey === scopeKey;
      const removed = state.sendQueue.filter((item) => matches(item.turn));
      state.sendQueue = state.sendQueue.filter((item) => !matches(item.turn));
      for (const item of removed) {
        item.turn.terminalKind = 'aborted';
        void completeTurnCallbackAfterAck(item.turn);
      }
      const active = state.queue[0];
      if (!active || !matches(active)) return { stopped: stoppedBeforeWiring || removed.length > 0, droppedQueued: removed.length };
      active.stopRequested = true;
      active.terminalKind = 'aborted';
      active.permissionWait?.abort();
      const waitingOverloadRetry = active.overloadRetryPending || active.overloadRetryTimer !== null;
      clearOverloadRetryTimer(active);
      // 与桌面 Stop 同一套清理(撤续跑 / 取消恢复 / 暂停 Goal / 停输入队列并中止当前一轮)。
      await stopSessionTurnExplicitly(state.makerSession.id);
      if (waitingOverloadRetry) await settleAbortedOverloadRetryTurn(state, active);
      return { stopped: true, droppedQueued: removed.length };
    }
    const running =
      state.queue.length > 0 || state.sendQueue.length > 0 || current?.isTurnRunning();
    if (!running) return { stopped: stoppedBeforeWiring, droppedQueued: 0 };
    const droppedQueued = state.sendQueue.length;
    // 先清排队再 abort — abort 触发的 done/error 会走 maybeDispatchNextQueued,
    // 队列不清空的话下一条排队消息会在中止后立刻自动派发。
    clearPendingSends(state);
    const activeTurn = state.queue[0];
    let waitingOverloadRetry = false;
    if (activeTurn) {
      activeTurn.stopRequested = true;
      activeTurn.terminalKind = 'aborted';
      activeTurn.permissionWait?.abort();
      waitingOverloadRetry = activeTurn.overloadRetryPending || activeTurn.overloadRetryTimer !== null;
      clearOverloadRetryTimer(activeTurn);
    }
    // 与桌面 Stop 同一套清理(docs/dev-rules/im-turn-flow.md 不变量 9): 撤 silent-stop /
    // 中断续跑守卫(turn 若正挂在 silentStop 的决策窗里, abort 对早已收尾的 SDK turn 是
    // no-op, 不重置的话守卫照样自动续跑, 用户喊停后 agent 原地复活)、取消上下文溢出恢复、
    // 暂停 Goal、停输入队列并中止当前一轮(唯一的一次 abort)。
    await stopSessionTurnExplicitly(state.makerSession.id);
    if (activeTurn && waitingOverloadRetry) {
      await settleAbortedOverloadRetryTurn(state, activeTurn);
    }
    log.info(
      `!stop aborted turn for session=...${state.makerSession.id.slice(-8)} droppedQueued=${droppedQueued}`,
    );
    return { stopped: true, droppedQueued };
  }

  /**
   * Dispose one session by id (used by `/new` slash command — wipes the
   * in-process Maker session so the next message creates a fresh SDK
   * conversation thread). Idempotent.
   */
  async function disposeOneSession(sessionId: string): Promise<void> {
    for (const turn of preWireTurns) {
      if (turn.sessionId === sessionId) turn.cancelled = true;
    }
    const state = sessionStates.get(sessionId);
    if (!state) return;
    state.disposalIntent = 'runtime';
    sessionStates.delete(sessionId);
    cleanupSessionState(state);
    settleDetachDrain(state, 'cancelled');
    try {
      await getMaker().getSession(sessionId)?.close();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`disposeOneSession close failed (non-fatal): ${msg}`);
    }
  }

  function forgetClosedSession(sessionId: string, reason: string): void {
    const state = sessionStates.get(sessionId);
    if (!state) return;
    sessionStates.delete(sessionId);
    cleanupSessionState(state);
    settleDetachDrain(state, 'cancelled');
    log.info(`forgot cached ${channel} session=${sessionId.slice(-8)} after ${reason}`);
  }

  function cleanupSessionState(state: SessionState): void {
    clearPendingSends(state);
    clearQueuedTurnTimers(state);
    if (state.scheduledTranspond) {
      clearSilentStopSettleWait(state.scheduledTranspond);
      clearTranspondTicker(state.scheduledTranspond);
      state.scheduledTranspond.streamingHandle?.close();
      state.scheduledTranspond = null;
    }
    for (const u of state.unsubscribers) {
      try {
        u();
      } catch {
        /* swallow */
      }
    }
    for (const turn of state.queue) {
      endOutboundTurnFor(turn);
      releaseTurnInteractionRoute(turn, 'session_cleanup');
      turn.terminalKind = 'aborted';
      turn.permissionWait?.abort();
      turn.terminalErrorCode ??= 'session_cleanup';
      settleTurnTerminal(turn);
    }
  }

  return {
    attachSessionOutput: (session, userId, route, source) => {
      const existing = sessionStates.get(session.id);
      if (existing) {
        existing.replyRequesterIsOwner = undefined;
        existing.relayedTurn = isRelayedChannelTurnSource(source);
        const userChanged = existing.userId !== userId;
        if (route?.companionChannel) {
          existing.botLane = 'channel';
          existing.preserveSessionConfig = true;
        }
        if (route?.attached) {
          existing.attached = true;
          existing.preserveSessionConfig = true;
          existing.userId = userId;
          existing.scopeKey = route.scopeKey;
        }
        if (existing.makerSession !== session || userChanged) rebindSessionOutput(existing, session, userId);
        updateReplyMediaScope(existing);
        return;
      }
      ensureMakerCloseSubscription(getMaker());
      const state: SessionState = {
        makerSession: session,
        preserveSessionConfig: route?.attached === true || route?.companionChannel === true,
        userId,
        scopeKey: route?.scopeKey,
        workingDir: session.workDir,
        queue: [],
        sendQueue: [],
        dispatchRetryTimer: null,
        unsubscribers: [],
        detachDrainPromise: null,
        resolveDetachDrain: null,
        attached: route?.attached === true,
        botLane: route?.companionChannel ? 'channel' : null,
        scheduledTranspond: null,
        pendingTranspondTokenRate: null,
        pendingTranspondFinals: 0,
        relayedTurn: isRelayedChannelTurnSource(source),
      };
      sessionStates.set(session.id, state);
      state.unsubscribers.push(session.onEvent(handleEventFor(session.id, userId)));
      updateReplyMediaScope(state);
    },
    noteChannelTurnSource: (session, source) => {
      const state = sessionStates.get(session.id);
      // An IM turn still in the queue owns whatever runs now; it is delivered once, as itself.
      if (state?.makerSession !== session || state.queue.length > 0) return;
      if (source !== 'provider-wake') state.replyRequesterIsOwner = undefined;
      state.relayedTurn = isRelayedChannelTurnSource(source);
      updateReplyMediaScope(state);
    },
    runAgentTurn,
    persistInboundUserMessageEarly,
    dispatchAgentTurn,
    resolveRouteTarget,
    hasAuthForRoute: (row) => hasAuthForImRoute(row, undefined, authCheckDeps()),
    getAuthStatusForRoute: (row) => checkImRouteAuthDetailed(row, undefined, authCheckDeps()),
    prewireAttachedSession,
    detachFromSession,
    hasActiveWork() {
      if (preWireTurns.size > 0 || wiringInFlight.size > 0 || runtimePreparations.size > 0) return true;
      for (const state of sessionStates.values()) {
        if (
          state.queue.length > 0 ||
          state.sendQueue.length > 0 ||
          state.scheduledTranspond !== null ||
          state.pendingTranspondFinals > 0 ||
          state.dispatchRetryTimer !== null
        ) {
          return true;
        }
      }
      return false;
    },
    disposeAllSessions,
    detachIdleCompanionGroup(botContextId, chatId) {
      if (bindingStore.get({ channel, botContextId, userId: chatId })) throw new Error('GROUP_HAS_TASK_BINDING');
      const states = [...sessionStates.entries()].filter(([, state]) => state.botLane === 'channel' && state.userId === chatId);
      if (states.some(([, state]) => state.queue.length || state.sendQueue.length || state.scheduledTranspond
        || state.pendingTranspondFinals || state.makerSession.isTurnRunning())) throw new Error('GROUP_BUSY');
      for (const [id, state] of states) detachSessionStateNow(id, state);
    },
    disposeOneSession,
    scheduledOutputTarget(sessionId) {
      const state = sessionStates.get(sessionId);
      if (state && !state.queue.length && !state.disposalIntent && (ownsChannelOutput(state) || state.attached) &&
          state.makerSession === getMaker().getSession(sessionId)) return state.userId;
    },
    getMakerSessionById,
    vendorOptionsForSession: (sessionId) => {
      const cold = coldWiringVendorOptions.get(sessionId);
      if (cold) return cold;
      const state = sessionStates.get(sessionId);
      if (!state || !ownsChannelOutput(state)) return undefined;
      return adapter.buildVendorOptions(state.userId, state.scopeKey);
    },
    companionBotIdFor,
    rotateCompanionLane,
    peekCompanionRouteTarget,
    getPermissionModes: async (agentKind, task) => {
      if (agentKind !== 'acp') return getMaker().getCapabilities(agentKind).permissionModes;
      const live = getMakerSessionById(task.sessionId);
      if (live?.agentKind === 'acp' && live.agentDeviceId === (task.agentDeviceId ?? null)
        && live.capabilities.permissionModes.length) {
        return live.capabilities.permissionModes;
      }
      const engine = await readImPluginEngine(task);
      if (engine?.permissionModes.length) {
        return engine.permissionModes.map((mode) => ({
          id: mode.id as PermissionMode,
          displayName: mode.displayName,
          ...(mode.description ? { description: mode.description } : {}),
        }));
      }
      return task.agentDeviceId ? [] : getMaker().getCapabilities('acp').permissionModes;
    },
    changePermissionMode: (args) =>
      changeSessionPermissionMode({
        ...args,
        readPreviousMode: () => readPermissionMode(args.sessionId),
        getLiveSession: () => getMakerSessionById(args.sessionId),
        persist: (mode) => updatePermissionMode(args.sessionId, mode),
      }),
    stopActiveTurn,
  };
}
