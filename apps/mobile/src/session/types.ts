import type { OutputLimitDetails } from '@cindy/maker-shared';
import type { MobileSessionAgentSwitchIntent } from '@cindy/maker-shared/device-link-contract';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import type { RemoteMoney } from '@/session/remoteMoney';
import type { MobileToolLoopErrorDetails } from '@/session/agentErrorI18n';
import type { MobileToolInputProjection } from '@/session/messageToolPayloadProjection';
import type { AnnotationRegion } from '@cindy/maker-shared/image-annotation';

export type RemoteSessionStatus = 'active' | 'archived' | 'deleted';

/**
 * desktop main 公开的 pending intent(共享契约)+ 远程 Agent 的位置字段:只在这笔切换
 * 同时换 Agent 所在电脑时出现,null = 改回被控电脑本机运行。共享契约类型尚未声明该
 * 可选字段,手机端在这里补齐,旧被控端不发即缺省。
 */
export type RemoteSessionAgentSwitchIntent = MobileSessionAgentSwitchIntent & {
  agentDeviceId?: string | null;
};
export type RemoteMessageRole =
  | 'user'
  | 'assistant'
  | 'tool_use'
  | 'tool_result'
  | 'ask_user'
  | 'plan_review'
  | 'thinking'
  | 'system'
  // turn 失败终态的持久化行(desktop main 落库,content = { message, reason? });
  // messageNormalize 解析出 message 文案按 system 样式展示,避免显示生 JSON。
  | 'error'
  // session-agent-switch 边界行(desktop main 落库,content = { fromAgentKind,
  // toAgentKind, fromModel, toModel, handoff });messageNormalize 派生成
  // 'agent-switch' 系统卡,避免显示生 JSON。
  | 'agent_switch';

export interface RemoteSession {
  pluginSession?: import('@cindy/maker-shared/mcp-apps').PluginSessionSource;
  pluginPageActivityPhase?: import('@cindy/maker-shared/session-list').RemoteSessionListSessionLike['pluginPageActivityPhase'];
  /** Explicit host project membership; older hosts fall back to workingDir. */
  projectDir?: string | null;
  tags?: import('@cindy/maker-shared').TaskTag[];
  id: string;
  userId: string;
  title: string;
  workingDir: string | null;
  worktreePath?: string | null;
  workspaceKind: 'project' | 'dialogue';
  model: string;
  /** 被控端落盘的来源(供应商)选择,null = 默认路由。用于会话内模型下拉高亮当前来源。 */
  providerId?: string | null;
  effort: string;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  /** Temporary host runtime route; optional for older controlled Desktop versions. */
  runtimeGeneration?: number;
  runtimeBaseline?: RemoteSessionRuntimeProfile | null;
  runtimeEffective?: RemoteSessionRuntimeProfile | null;
  runtimePending?: RemoteSessionRuntimePending | null;
  /** 计划模式一级开关(#494,与 permissionMode 正交)。被控端 sessionToCamel 带出,
   *  一次性消耗(plan_mode_changed)后经 sessions:patched 回流置 false;老被控端缺省。 */
  planModeEnabled?: boolean;
  extraDirs?: string[];
  sdkSessionId?: string | null;
  /** 远端 SSH 会话的 host id(被控端 mapper 原样透出);排队消息 createOpts 需要
   *  带上——lazy-create 缺它会把远端 workingDir 当本地路径(对齐桌面 sendUiTrigger)。 */
  remoteHostId?: string | null;
  totalTokenUsage?: number;
  totalMoney?: RemoteMoney;
  /** 旧 Desktop / USD 账本兼容字段。 */
  totalCostUsd?: number;
  totalCostUsdIsApproximate?: boolean;
  contextTokens?: number;
  contextWindow?: number;
  clearedAt?: string | null;
  /** interrupted-turn-resume:「疑似中断」判定的两个 unix ms 时间戳(被控端 mapper
   *  原样透出,startedAt > endedAt 且未被 /clear 越过 = 上次 turn 因应用退出被中断,
   *  见桌面 sessionActiveTurn.ts)。老被控端缺省 → 判定恒不命中,banner 不出现。 */
  activeTurnStartedAt?: number | null;
  /** Host-confirmed pre-boot interruption generation; absent on older hosts. */
  interruptedTurnStartedAt?: number | null;
  lastTurnEndedAt?: number | null;
  status: RemoteSessionStatus;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  /**
   * 远程 Agent:非空 = Agent 在同账号另一台电脑上运行(desktop sessions.agent_device_id),
   * 任务与文件仍留在被控电脑;null / 缺省 = Agent 就在被控电脑运行(含旧被控端)。
   */
  agentDeviceId?: string | null;
  /** main 进程内的下一条消息跨 Agent 切换意图；null = 已确认没有。只含切到内置引擎的意图。 */
  agentSwitchIntent?: RemoteSessionAgentSwitchIntent | null;
  /**
   * 下一条消息切到插件引擎的意图(desktop 投影 targetAgentKind = 'acp')；与 agentSwitchIntent 互斥。
   * 内置引擎的展示与切换链路只读 agentSwitchIntent，插件引擎由模型选择器单独呈现。
   */
  pluginEngineSwitchIntent?: import('./pluginEngines').MobilePluginEngineSwitchIntent | null;
  /** 智能路由持续托管投影(旧电脑缺省，解除托管时为 null)。 */
  modelGroupBinding?: RemoteSessionModelGroupBinding | null;
  /** 任务来源；null = 已确认是普通任务，缺省 = 来源未知（任务入口须先向电脑核对）。 */
  source?: string | null;
  /** 外部 IM 渠道标识（如 'wechat' / 'slack' / 'feishu' / 'x'，或通用 'im'）。 */
  imChannel?: string | null;
  /** 最近一条有效 user 消息是否由自动化任务发出（不含官方 IM hook）。旧主机缺省。 */
  lastUserTurnFromAutomation?: boolean;
  sideChatPromoted?: true;
  companion?: import("./teammateTaskSource").TaskCompanion;
  taskTeammate?: import("./teammateTaskSource").TaskTeammate | null;
  /** Owning Lead on this device, when the active team is known. */
  orcaLeadSessionId?: string;
  /** Live Worker question state, independent of Agent Island visibility. */
  orcaHasPendingQuestion?: boolean;
  orcaRole?: 'lead' | 'worker' | string | null;
  /** 运行设备上的远端 Worker 身份；团队在 Lead 电脑上，不作为本机 orcaRole 使用。旧端缺省。 */
  orcaRemoteLead?: {
    leadDeviceId: string;
    leadDeviceName: string;
    leadSessionId: string;
    leadTitle: string;
    workerLabel: string;
    releasedAt?: number;
  } | null;
  /** 由另一个任务通过 send_to_session（create 模式）新建时的来源任务元数据。旧端缺省。 */
  createdBySession?: {
    kind: 'session';
    sessionId: string;
    messageClientId?: string;
    title?: string;
    deviceId?: string;
    deviceName?: string;
    botId?: string;
    botName?: string;
  } | null;
  parentSessionId?: string | null;
  forkedAtMessageId?: string | null;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  /** Host-authoritative IM attachment flag returned by `local-db:sessions:get`. */
  imAttached?: boolean;
  /**
   * The task is moving, or has moved, to another computer and takes no input here: it continues
   * as `sessionId` on `deviceId`. Absent on older hosts and on tasks that never moved.
   */
  taskMove?: { state: 'moving' | 'moved'; deviceId: string; deviceName?: string; sessionId: string } | null;
  snoozedAt?: string | null;
  /** Host time when the task was explicitly archived (ISO 8601). Missing on older hosts and legacy/idle-archived rows. */
  archivedAt?: string | null;
  /**
   * Host time of the last inbox Done on a task that stays open (active automation or pin), ISO 8601.
   * null = never handled; missing = the host predates it, so reading still settles the task.
   */
  inboxHandledAt?: string | null;
  userSendAt: string | null;
  lastActivityAt?: string | null;
  createdAt: string;
  updatedAt: string;
  deviceLinkDeviceId?: string;
  deviceLinkDeviceName?: string;
  // 展示用规范设备 id(设备归并结果,由 remoteSessionStore 计算)。deviceLinkDeviceId 保持物理路由 key。
  canonicalDeviceId?: string;
  _count?: { messages: number };
  /** device-link 会话列表带的最近一条 user/assistant 消息纯文本预览(桌面 sessionToCamel 产出,
   *  已处理 clearedAt / rewind),供首页 idle 会话直接显示,无需 load 完整消息。 */
  preview?: string | null;
  /** Stable summary already supplied by hosts for pinned cards. */
  summary?: string | null;
  /** client-local:冷启动由首页快照缓存种入的行(remoteSessionStore.hydrateDeviceSessionsIfEmpty
   *  打标)。缓存行字段经瘦身/截断,只能用于列表渲染与跳转,不能作为发送参数——会话页在
   *  fresh 元数据(getSession→upsert)到达前据此禁发。fresh 对象来自服务器,天然无此标记。 */
  cacheSeeded?: boolean;
  /** client-local:新建会话乐观管线合成的行(newSessionCreation 打标)。被控端
   *  createSession 还没确认,会话页据此禁发(输入可编辑存草稿)、syncSession 守卫
   *  跳过 NOT_FOUND。fresh 对象来自服务器,天然无此标记,权威 upsert 后自净。 */
  pendingLocalCreation?: boolean;
  /** A phone-only preview until its host confirms creation. Never belongs in the cold task list. */
  creationPreviewOnly?: boolean;
  /** Local retry state for a side chat whose fork has not been acknowledged. */
  sideChatCreationError?: 'session.sideChat.unsupported' | 'session.sideChat.waitForReply' | 'session.sideChat.createFailed';
}

export interface RemoteSessionModelGroupBinding {
  selection: { type: 'route'; id: string; deviceId?: string };
  routeName: string;
  parentId?: string;
  parentName?: string;
  isSourceRoute?: true;
  autoSwitch: boolean;
  pendingSwitch?: true;
  /** 用户在本任务内手动调过思考强度；发前/换源时沿用目标档位（不支持时就近钳位）。 */
  taskEffort?: true;
  /** 用户手动选定的目标思考强度（多跳换源时按原目标就近钳位）。 */
  taskEffortLevel?: string;
  /** 路由处于 pendingSwitch 延迟选源态时用户已选的思考强度。 */
  deferredEffort?: string;
  /** 路由处于 pendingSwitch 延迟选源态时用户已选的速度档位。 */
  deferredFastMode?: boolean | 'ultrafast';
}

export interface RemoteSessionRuntimeProfile {
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}

export interface RemoteSessionRuntimePending {
  generation: number;
  source: 'agent' | 'fallback';
  profile: RemoteSessionRuntimeProfile;
}

export type MobileHandoffCoverage = 'complete' | 'condensed';
export type MobileSystemCardData = Record<string, unknown> & { handoffCoverage?: MobileHandoffCoverage };

export interface RemoteMessage {
  /** Local durable-push order, retained by the display cache. */
  cacheReceipt?: import('@cindy/maker-shared/message-window').HistoryCacheReceipt;
  id: string;
  clientId: string;
  sessionId: string;
  /** SQLite insertion order from the host; absent on legacy/synthetic rows. */
  rowid?: number;
  role: RemoteMessageRole;
  content: unknown;
  toolUseId: string | null;
  agentMeta: Record<string, unknown> | null;
  createdAt: string;
  /** Large settled tool input released from the transcript mirror and recoverable by message id. */
  mobileToolInputProjection?: MobileToolInputProjection;
  systemCardData?: MobileSystemCardData;
  systemCardType?:
    | 'help' | 'context' | 'cost' | 'pwd' | 'status' | 'compact' | 'cmd' | 'goal-complete' | 'goal-resumed' | 'context-rebuild' | 'auto-resume' | 'learn' | 'agent-switch'
    /** 代输入结束留痕(由隐藏续接行派生,无输入值)。 */
    | 'input-handoff'
    /** 新任务「让插件选」的结果(由 agentMeta.pluginModelRoute 派生)。 */
    | 'plugin-model-route'
    /** The task moved between computers here (derived from agentMeta.taskMove). */
    | 'task-move'
    | 'mcp-app';
}

export type RemoteAttachmentCategory = 'image' | 'pdf' | 'text' | 'office' | 'file';

export interface RemoteFileRef {
  name: string;
  path: string;
  size?: number;
  sha256?: string;
}

/**
 * 图片引用的判别联合:编译期强制「originalName / name 至少存在其一」——两个都缺的
 * 引用会被桌面 renderer 的 coerceImageRef 运行时静默丢弃(手机贴图桌面不显示,
 * 2026-07 实踩),可选+可选的写法挡不住这种回归。
 * - originalName:桌面 ImageRef schema 的原始文件名字段,新写入必须用它;
 * - name:旧版手机端 persist 用的字段名,仅为读取存量数据保留,读侧两端均兼容。
 */
export type RemoteImageRef =
  | {
      url: string;
      originalName: string;
      name?: string;
      mimeType?: string;
      size?: number;
      sha256?: string;
    }
  | {
      url: string;
      originalName?: never;
      name: string;
      mimeType?: string;
      size?: number;
      sha256?: string;
    };

export interface RemoteSerializedAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  sha256?: string;
  category: RemoteAttachmentCategory;
  mimeType: string;
  url?: string;
  originalName?: string;
  base64?: string;
  textContent?: string;
  truncated?: boolean;
  /**
   * 图片带用户手绘圈点标注(lightbox 标注模式的烧录产物)。字段随 wire 契约
   * 原样透传到被控端(materializeQueuedOssAttachmentsDeferred 只改写 url/path),桌面
   * 端 buildMakerUserMessage 据此给模型注入「红色笔迹是用户标注」的固定说明,
   * 与桌面 AgentInputSerializedFile.annotated 同一契约。
   */
  annotated?: boolean;
  /**
   * 可选(向后兼容):标注区域,由笔迹归纳的归一化外接框(0..1,原点左上),与桌面
   * AgentInputSerializedFile.annotationRegions 同一契约、同一归纳算法
   * (summarizeAnnotationRegions)。新被控端校验后在标注说明里补一句每张图圈在哪;
   * 旧被控端忽略。
   */
  annotationRegions?: AnnotationRegion[];
}

export interface QueuedRemoteMessage {
  waitingForRemoteAccount?: true;
  durableDelivery?: true;
  clientId: string;
  text: string;
  persistedContent: string;
  files?: RemoteSerializedAttachment[];
  agentReferences?: AgentInputReference[];
  model: string;
  effort: string;
  permissionMode: string;
  workingDir: string;
  vendorOptions?: Record<string, unknown>;
  /** 会话深链的定位信息；真实正文由手机控制端从来源桌面读取后固化为可信快照。 */
  sessionRefs?: import('@/session/sessionReferences').MobileSessionReference[];
  /** 仅跨 device-link 入站使用；目标桌面投影回手机前会剥离其中的历史正文。 */
  trustedSessionReferenceContexts?: import('@/session/sessionReferences').MobileSessionReferenceContext[];
  /** 与桌面队列契约镜像；目标桌面据此禁止缺失快照时按自己的设备坐标重解引用。 */
  sessionReferencesRequireTrustedSnapshot?: boolean;
  userName?: string;
  /** Interface language of this phone. The desktop stamps it only for a remote turn. */
  uiLanguage?: string;
  /** Classical output style chosen next to the language; used only with a Chinese uiLanguage. */
  classicalStyle?: string;
  createOpts: {
    agentKind: 'claude-code' | 'codex' | 'pi';
    workingDir: string;
    model: string;
    effort?: string;
    permissionMode?: string;
    fastMode?: boolean | 'ultrafast';
    displayReasoning?: string;
    resumeSessionId?: string;
    makerMemoryEnabled?: boolean;
    vendorOptions?: Record<string, unknown>;
    remoteHostId?: string;
    extraDirs?: string[];
    [key: string]: unknown;
  };
  chatMessage: {
    clientId: string;
    role: 'user';
    content: string;
    files?: RemoteFileRef[];
    images?: RemoteImageRef[];
    quotesEncoded?: boolean;
    pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
    slashCommandRanges?: Array<{ start: number; end: number }>;
    isStreaming?: boolean;
    createdAt: string;
  };
  origin?: Record<string, unknown>;
}

/**
 * Whether the host projection can identify the owner of an in-flight continuation turn.
 * `legacy` is reserved for projections that omit the field entirely; an explicit `null`
 * is a supported projection with no continuation owner.
 */
export type ContinuationInFlightProjectionCapability = 'unknown' | 'legacy' | 'supported';

export interface InputProjection {
  sessionId: string;
  pendingQueue: QueuedRemoteMessage[];
  unsentInputs?: UnsentInput<QueuedRemoteMessage>[];
  withdrawnQueueClientIds?: string[];
  /** 当前会话的实时引擎不支持同轮插话（老被控端缺省 = 按支持处理）。 */
  steerUnsupported?: boolean;
  steeringQueueClientIds: string[];
  queuePaused: boolean;
  queueExpanded: boolean;
  queueInteractionLocks: string[];
  queueEditLocks: string[];
  queueAbortPending: boolean;
  error: string | null;
  /** Stable error reason for live projections; older controlled hosts may omit it. */
  errorReason?: string | null;
  reconnectHandoff?: 'disabled' | 'exhausted';
  /** Bounded details for tool-loop errors; older projections may omit them. */
  toolLoop?: MobileToolLoopErrorDetails | null;
  outputLimit?: OutputLimitDetails | null;
  recovery?: unknown;
  errorRetryText: string | null;
  /** Explicit failed-turn continuation eligibility; absent on older hosts. */
  errorCanContinue?: boolean;
  autoResumePending?: Record<string, unknown> | null;
  /** Current vendor-turn owner for an auto-resume continuation, when supported by the host. */
  continuationTurnClientId?: string | null;
  /** Capability marker kept distinct from an explicit `continuationTurnClientId: null`. */
  continuationInFlightProjectionCapability?: ContinuationInFlightProjectionCapability;
  /**
   * 凭证切换等待态(对齐桌面 AgentInputProjection.credentialSwitchWait):发送需要
   * 重启共享 Codex 进程,但其它本地 Codex 任务在跑;消息保留在队首,挡路任务结束后
   * 桌面端自动重发。null / 缺省 = 无等待。历史上手机端读侧丢弃该字段,消息卡在队首
   * 却无任何解释(2026-07 排查发现)。
   */
  credentialSwitchWait: { clientId?: string; blockedBySessionIds: string[] } | null;
  /**
   * 账号限额等待(对齐桌面 AgentInputProjection.usageLimitWait):错误照常显示,到 `resumeAt`
   * 无人处理时桌面端自动继续。老被控端缺省 = 无等待。
   */
  usageLimitWait?: { resumeAt: number } | null;
  /**
   * 断网/远端设备不可达持久化等待(对齐桌面 AgentInputProjection.networkRecoveryWait)。
   * 老被控端缺省 = 无等待。
   */
  networkRecoveryWait?: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
}

export interface PendingInteraction {
  /** Controller-only draft retention; never sent to the Host. */
  retainedDraft?: boolean;
  request: {
    kind?: string;
    requestId?: string;
    [key: string]: unknown;
  };
  persistId?: string;
}
import type { UnsentInput } from '@cindy/device-link';
