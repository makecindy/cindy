/**
 * newSessionCreation.ts — 新建会话乐观管线(模块级单例,不随页面 unmount 终止)。
 * ---------------------------------------------------------------------------
 * 点「创建」后用户**立即**进入会话页:sessionId 由手机端预生成(被控端
 * `maker:create-session` 自手机远控首版起支持 opts.id 透传,maker-core 对
 * provided id 幂等——active 复用 / storage 命中跳过 insert),因此乐观会话行、
 * projection、路由参数、订阅 topic 从一开始就是最终 id,无需 rekey 对账。
 * openLink / createSession / 首条消息 enqueue 全部在本模块后台串行完成。
 *
 * 状态机:running → done(task 移除)
 *              → create-failed(保留草稿与附件，自动返回编辑)
 *              → enqueue-failed(会话已建成:乐观气泡摘除、草稿+附件回填 composer,
 *                                用户走正常 handleSend 重发)
 *
 * 幂等与重试口径:
 *  - openLink / subscribe 幂等,走 withTransientRemoteRetry;
 *  - createSession **不盲重**:瞬态失败先 probe getSession(id)——命中说明上一次
 *    invoke 已在被控端生效只是回执丢了,直接继续;NOT_FOUND 才退避重建(串行,
 *    防 maker-core spawn 窗口内同 id 并发双起 SDK 进程);
 *  - enqueue 失败先分辨「已应用 vs 未应用」(getProjection 按 clientId 查队列 +
 *    store 消息回流查证),已应用按成功收敛;未应用 / 无法分辨才转 enqueue-failed
 *    (重发面在会话页;注意重发走正常 handleSend、用的是**新 clientId**,被控端
 *    的 clientId 幂等去重覆盖不到它——所以「确定未应用」必须高置信:连续两次
 *    查询成功且队列 / 权威消息两路皆空,且所有 enqueue-failed 文案都引导用户先
 *    核对会话内容。不复用原 clientId 重发:用户可能改写文本后再发,同 clientId
 *    会被 dedup 静默吞掉,丢消息比双发更糟)。
 */
import { useSyncExternalStore } from 'react';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileOutboxItem } from './sessionOutbox';
import type { SlowSendPhase } from '@/session/SlowSendNotice';
import * as ExpoCrypto from 'expo-crypto';
import { isPreconditionFailedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { i18n } from '@/i18n';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import type { MobileMakerTransport, MobileOrcaEnableOptions } from '@/device-link/mobileMakerTransport';
import { describeOrcaError, enableOrcaTeam, rememberOrcaStartFailure, type OrcaWorkerFormValue } from '@/session/orcaTeam';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import {
  extractMobileSessionReferences,
  type MobileSessionReference,
} from '@/session/sessionReferences';
import {
  buildRemoteCreateSessionOptions,
  normalizeCreateSessionResult,
  resolveStartedDowngradeOrCommit,
  resolveNewSessionSkillDraft,
  sessionFromCreateResult,
  shouldDeferDialogueRuntimeStart,
  type NewSessionDraft,
} from '@/session/newSession';
import type { DeviceProvidersPayload } from '@/device-link/deviceProvidersCache';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { getCurrentMobileOutboxRecords, holdDurableOutboxCreation, isDurableOutboxCreationHeld, mobileDurableOutbox, persistCancelledCreationDraft, suspendCreationDraftForCleanup } from './mobileDurableOutbox';
import { canDiscardUncreatedSession, hasUncreatedHostSession, isDurableCreationDraft, isDurableOutboxSettled, isDurableOutboxUnsent, isInterruptedCreationDraft, isUnclaimedFailedCreation, isPendingHostDialogueCreation, needsHostCreation, type DurableOutboxRecord } from './durableOutbox';
import { isMissingRemoteSessionRow } from './newSessionWorktree';
import { mergeAttachmentsWithinLimit } from './attachments';
import { composerDocumentProjectedText, textComposerDocument } from './composerDocument';
import { readComposerDocumentDraft, readComposerDraft, reconcileCommittedComposerDraft } from './composerDraftStore';
import type { MobileLocalAttachmentUploadCandidate } from './mobileLocalAttachmentUpload';
import { noteLocalSend } from './localSendMotion';
import {
  logNewSessionCreationTiming,
  startNewSessionCreationTimer,
  type NewSessionCreationTimer,
} from './newSessionCreationTiming';
import {
  forgetPendingPrecreatedWorktree,
  parseDiscardPrecreatedAck,
  registerPendingPrecreatedWorktree,
} from '@/session/precreatedWorktreeRecovery';
import type {
  InputProjection,
  QueuedRemoteMessage,
  RemoteSerializedAttachment,
  RemoteSession,
} from '@/session/types';

export type NewSessionCreationStatus = 'running' | 'create-failed' | 'enqueue-failed';

export interface NewSessionCreationFirstMessageHandoff {
  session?: RemoteSession | null;
  connectionEpoch?: number;
}

export interface NewSessionCreationTransport {
  maker: MobileMakerTransport;
  handoffFirstMessage?: (
    item: QueuedRemoteMessage,
    handoff?: NewSessionCreationFirstMessageHandoff,
  ) => Promise<void>;
  getConnectionEpoch?: (deviceId: string) => number;
  openLink: (deviceId: string) => Promise<unknown>;
  subscribe: (owner: string, deviceId: string, topics: string[]) => Promise<void>;
  /** 手机控制端在首条消息越过 device-link 前读取各引用来源的可信历史快照。 */
  prepareQueuedMessage?: (item: QueuedRemoteMessage) => Promise<QueuedRemoteMessage>;
}

export interface NewSessionCreationParams {
  /** The first bubble can mount before its editor finishes transferring local bytes. */
  attachmentEntry?: {
    preview: MobileOutboxItem;
    /** Device Link records the first write. Leaving only permits reconciliation of that request. */
    createRequest: { written: boolean; cancelled: boolean };
    releaseEditor: () => void;
    prepare: (isActive: () => boolean, signal: AbortSignal,
      updatePreview: (item: MobileOutboxItem) => void) => Promise<NewSessionCreationParams>;
  };
  /** 从按下发送起计时，跨页面交接不重置慢发送提示。 */
  startedAt?: number;
  firstMessageClientId?: string;
  sessionId: string;
  deviceId: string;
  deviceName: string;
  /** 草稿快照(create-failed「返回编辑」回填 + 重跑管线的材料)。 */
  draft: NewSessionDraft;
  /** 已上传完成的附件引用(enqueue-failed 时原样回填 composer 托盘)。 */
  attachments: readonly RemoteSerializedAttachment[];
  /** 新协议计划模式:enqueue 前武装 setPlanMode(best-effort)。 */
  planModeArm: boolean;
  /** 老协议 plan 档一次性语义:enqueue 后要恢复的底层权限档(null = 不需要)。 */
  legacyPlanRestore: string | null;
  /**
   * 新建即开启协同:createSession 之后、首条消息入队之前开启(首轮 Lead 才有协同工具)。
   * 失败不阻断创建 —— 任务照单任务继续,原因经 rememberOrcaStartFailure 交给会话页提示。
   */
  orcaEnable?: MobileOrcaEnableOptions;
  /** 协同草稿原值:create-failed「返回编辑」时随草稿带回新建页,不让协同设置静默丢失。 */
  collabDraft?: OrcaWorkerFormValue;
  /**
   * 手机两步 worktree 流程第一步已创建的受管目录。create-failed 重试继续复用它；
   * 用户放弃返回编辑时先按 sessionId + path 补偿回收，再把原项目目录回填表单。
   */
  precreatedWorktree?: {
    path: string;
    recoveryKey: string;
    originalWorkingDir: string;
    /** 持久恢复账本中的创建时间。 */
    createdAt?: number;
  };
  /** 与预创建 worktree 账本绑定的账号；空值表示旧调用方不启用持久清理。 */
  precreatedWorktreeAccountId?: string;
  /**
   * createSession 前的鉴权 fresh revalidate(与建链并行跑)。返回
   * { unauthenticated, fresh }:unauthenticated=true = 确认未鉴权 →
   * create-failed(文案用 authGateHint)并触发 onUnauthenticated(页面闭包驱逐
   * provider 缓存);fresh = 本次现拉的工作站目录(可能为 null,如拉取失败)。
   */
  confirmUnauthenticated: () => Promise<{ unauthenticated: boolean; fresh: DeviceProvidersPayload | null }>;
  authGateHint: string;
  onUnauthenticated: () => void;
  /**
   * 鉴权 fresh revalidate 之后、createSession 之前,用工作站当前目录联合校验
   * (model, providerId)(codex review P2):提交终检在 handoff 前完成,后台管线
   * 建链/鉴权期间工作站可能已替换 provider——返回需覆盖 task.draft 的 patch
   * (组合变化时调用方负责 effort/fastMode 联动),null = 无需修正。
   */
  revalidateDraftAfterAuth?: (fresh: DeviceProvidersPayload) => Promise<Partial<NewSessionDraft> | null>;
  /** Account-generation fence captured before the create flow starts. */
  isCurrentOwner?: () => boolean;
  endBackgroundDelivery?: () => void;
  transport: NewSessionCreationTransport;
  /** 退避 / 轮询的 sleep 注入点(单测替换为立即返回;对齐 resolveInteractionResilient 的 opts.sleep 模式)。 */
  sleep?: (ms: number) => Promise<void>;
  /**
   * 建链完成后、鉴权终检与 createSession 之前解析被控电脑的模型组/合并供应商路由：
   * 让新建页不必在导航前等待选路 RPC。null 表示未解析；cancelled 表示本次创建已失效。
   */
  resolveModelRoute?: (draft: NewSessionDraft) => Promise<{
    draft: NewSessionDraft;
    confirmUnauthenticated?: NewSessionCreationParams['confirmUnauthenticated'];
    revalidateDraftAfterAuth?: NewSessionCreationParams['revalidateDraftAfterAuth'];
    authGateHint?: string;
    onSessionCreated?: NewSessionCreationParams['onSessionCreated'];
  } | null | 'cancelled'>;
  /**
   * 会话在被控电脑上建成后调用一次(重跑管线不再调用)：经模型组选的来源要请那台记下任务用着谁、
   * 提交选路记录并在任务里写说明(model-groups.md §6.3)。返回 Promise 时会在首条消息入队前有界等待，抛错不影响创建。
   */
  onSessionCreated?: (sessionId: string) => void | Promise<void>;
}

export interface NewSessionCreationTask {
  readonly startedAt: number;
  readonly phase: SlowSendPhase;
  readonly sessionId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly status: NewSessionCreationStatus;
  readonly error: string | null;
  readonly draft: NewSessionDraft;
  readonly attachments: readonly RemoteSerializedAttachment[];
  readonly firstMessageClientId: string;
  readonly enteredWithAttachments?: boolean;
  readonly attachmentPreview?: MobileOutboxItem;
  readonly returningToEdit?: boolean;
  readonly readyForEdit?: 'memory' | 'durable';
  readonly worktreeCleanupAcknowledged?: boolean;
  readonly collabDraft?: OrcaWorkerFormValue;
  readonly precreatedWorktree?: {
    path: string;
    recoveryKey: string;
    originalWorkingDir: string;
    createdAt?: number;
  };
}

interface InternalTask extends NewSessionCreationTask {
  attachmentPreview?: MobileOutboxItem;
  attachmentAbort?: AbortController;
  attachmentCreateRequest?: NonNullable<NewSessionCreationParams['attachmentEntry']>['createRequest'];
  draft: NewSessionDraft;
  attachments: readonly RemoteSerializedAttachment[];
  precreatedWorktree?: NewSessionCreationParams['precreatedWorktree'];
  worktreeCleanupAcknowledged?: boolean;
  owner: MobileAuthOwnerGeneration;
  returningToEdit?: boolean;
  readyForEdit?: 'memory' | 'durable';
  durableEditOwner?: MobileAuthOwnerGeneration;
  editDraft?: { owner: MobileAuthOwnerGeneration; value: StashedNewSessionDraft };
  startedAt: number;
  phase: SlowSendPhase;
  status: NewSessionCreationStatus;
  error: string | null;
  firstMessageSessionRefs: MobileSessionReference[];
  hostCreateAttempted?: true;
  precreatedWorktreeSessionCreateStarted: boolean;
  /** resolveModelRoute 已经收到宿主明确路由结果(重试同一个任务时直接复用解析结果)。 */
  modelRouteResolved?: boolean;
  /** resolveModelRoute 已将选路后的运行字段写入草稿(弱网 getSession 失败时须同步回写乐观行)。 */
  modelRouteApplied?: boolean;
  /** onSessionCreated 已经调用过(重试同一个任务时不再调用)。 */
  sessionCreatedNotified?: boolean;
  /** 首条消息已交出、管线正常收口(只用于计时记录的结果)。 */
  handedOff?: boolean;
  params: NewSessionCreationParams;
}

const tasks = new Map<string, InternalTask>();
const subs = new Set<() => void>();
const deliverySubs = new Set<() => void>();
// useSyncExternalStore 的快照必须引用稳定:每次变更 bump 版本并重建缓存数组。
let snapshotVersion = 0;
const taskSnapshots = new Map<string, NewSessionCreationTask | null>();
// Each mounted editor holds a claim until it leaves. The durable record remains
// recoverable after all editors leave or the process restarts.
let claimedDurableEdits = new Map<string, number>();
const durableEditSnapshots = new WeakMap<DurableOutboxRecord, NewSessionCreationTask>();

function durableEditKey(record: DurableOutboxRecord): string {
  return JSON.stringify([record.accountId, record.deviceId, record.storageSessionId ?? record.item.sessionId, record.item.clientId]);
}

function emit(change: 'task' | 'progress' = 'task'): void {
  snapshotVersion += 1;
  taskSnapshots.clear();
  for (const sub of subs) sub();
  if (change === 'task') for (const sub of deliverySubs) sub();
}

// Failed pipelines have no pending continuation to retire them on account change.
// Release their in-memory guards as well as their React snapshots; durable drafts
// belong to the outbox and remain available when that account signs in again.
subscribeMobileAuthOwner(() => {
  claimedDurableEdits = new Map();
  let changed = false;
  for (const [sessionId, task] of tasks) {
    if (isMobileAuthOwnerCurrent(task.owner)) continue;
    task.attachmentAbort?.abort();
    task.params.attachmentEntry?.releaseEditor();
    tasks.delete(sessionId);
    changed = true;
  }
  if (changed) emit();
});

subscribeSelfHostedRelayRoute(() => {
  for (const task of tasks.values()) {
    if (task.enteredWithAttachments && !isTaskOwnerCurrent(task)) cancelStaleOwnerTask(task);
  }
});

/** createSession 重试:总尝试次数(首次 + 重试),重试前必 probe。 */
const CREATE_ATTEMPTS = 3;
const CREATE_RETRY_BASE_DELAY_MS = 800;
/**
 * enqueue 失败后的分辨轮询间隔(codex review P1):enqueue 可能已被被控端受理并
 * 瞬间 drain 进 activeTurn(手机 projection 无 activeTurn 字段),消息 row 落库
 * 回流有秒级窗口——立即分辨会把「已应用」误判成未应用,用户重发(新 clientId)
 * 造成首条消息双发。轮询给足观测窗口,连续两次「确定未应用」才转 enqueue-failed。
 */
const ENQUEUE_PROBE_DELAYS_MS = [1_500, 2_500, 4_000, 8_000] as const;
/**
 * enqueue 分辨的权威消息窗口:必须显著大于首 turn 在轮询窗口(~16s)内可能落库
 * 的行数——窗口打满时按「无法分辨」处理而非「未应用」(见 isFirstMessageApplied)。
 */
const PROBE_MESSAGE_WINDOW_LIMIT = 200;
const STALE_OWNER_CODE = 'NEW_SESSION_OWNER_CHANGED';

class StaleNewSessionOwnerError extends Error {
  readonly code = STALE_OWNER_CODE;

  constructor() {
    super(STALE_OWNER_CODE);
    this.name = 'StaleNewSessionOwnerError';
  }
}

function isStaleNewSessionOwnerError(error: unknown): boolean {
  return (
    error instanceof StaleNewSessionOwnerError
    || (
      !!error
      && typeof error === 'object'
      && 'code' in error
      && (error as { code?: unknown }).code === STALE_OWNER_CODE
    )
  );
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createUuid(): string {
  // sessionId / clientId 属安全上下文(CodeQL js/insecure-randomness),兜底
  // 不用 Math.random:平台 crypto.randomUUID 缺失时用 expo-crypto 的 CSPRNG
  // 字节手组 UUIDv4(对齐 auth/deviceId.ts 同款实现)。
  const cryptoWithUuid = globalThis.crypto as Crypto | undefined;
  if (typeof cryptoWithUuid?.randomUUID === 'function') return cryptoWithUuid.randomUUID();
  const expoWithUuid = ExpoCrypto as typeof ExpoCrypto & { randomUUID?: () => string };
  if (typeof expoWithUuid.randomUUID === 'function') return expoWithUuid.randomUUID();
  const bytes = ExpoCrypto.getRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createNewSessionId(): string {
  return createUuid();
}

/** 乐观 projection:首条消息以排队气泡即时上屏(会话页现有 pendingQueue 渲染)。 */
function buildOptimisticProjection(
  sessionId: string,
  queued: ReturnType<typeof buildQueuedTextMessage>,
): InputProjection {
  return {
    sessionId,
    pendingQueue: [queued],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  };
}

/** Preserve source-device hints captured before the target session creation mutates the live mirror. */
function attachFirstMessageSessionReferences(
  queued: QueuedRemoteMessage,
  refs: readonly MobileSessionReference[],
): QueuedRemoteMessage {
  return refs.length > 0
    ? { ...queued, sessionRefs: [...refs] }
    : queued;
}

function synthesizeSession(params: NewSessionCreationParams, draftOverride?: NewSessionDraft): RemoteSession {
  const draft = draftOverride ?? params.draft;
  return {
    ...sessionFromCreateResult({ sessionId: params.sessionId }, {
      ...draft,
      attachments: params.attachments,
    }),
    ...(params.precreatedWorktree ? { projectDir: params.precreatedWorktree.originalWorkingDir } : {}),
    pendingLocalCreation: true,
  };
}

/**
 * 启动乐观创建:同步完成 store 写入(合成会话行 + 乐观排队气泡),登记 task 并
 * 后台跑管线。调用方随后立即 router.replace 进会话页。
 */
export function startNewSessionCreation(params: NewSessionCreationParams): void {
  if (params.isCurrentOwner && !params.isCurrentOwner()) return;
  const firstMessageClientId = params.firstMessageClientId ?? createUuid();
  const firstMessageSessionRefs = extractMobileSessionReferences(
    params.draft.firstMessage,
    remoteSessionStore.getSessionDeviceId,
    params.attachmentEntry?.preview.sessionRefs,
  );
  const session = synthesizeSession(params);
  remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, { ...session, creationPreviewOnly: true });
  if (session.title && session.title !== DEFAULT_DRAFT_SESSION_TITLE) {
    remoteSessionStore.setPendingTitlePreview(params.sessionId, session.title);
  }
  const queued = attachFirstMessageSessionReferences(buildQueuedTextMessage(
    session,
    params.draft.firstMessage,
    new Date(),
    firstMessageClientId,
    { attachments: [...params.attachments] },
  ), firstMessageSessionRefs);
  // 首条消息也是本机刚发出的:与会话页同一登记,入场动效、跟随与 0.6 秒状态延迟一致。
  noteLocalSend(firstMessageClientId);
  remoteSessionStore.setInputProjectionOptimistically(params.sessionId, buildOptimisticProjection(params.sessionId, queued));
  const task: InternalTask = {
    owner: getMobileAuthOwner(),
    startedAt: params.startedAt ?? Date.now(),
    phase: params.attachmentEntry ? 'uploading' : 'connecting',
    ...(params.attachmentEntry ? {
      enteredWithAttachments: true,
      attachmentPreview: params.attachmentEntry.preview,
      attachmentCreateRequest: params.attachmentEntry.createRequest,
      attachmentAbort: new AbortController(),
    } : {}),
    sessionId: params.sessionId,
    deviceId: params.deviceId,
    deviceName: params.deviceName,
    status: 'running',
    error: null,
    draft: params.draft,
    attachments: params.attachments,
    firstMessageClientId,
    collabDraft: params.collabDraft,
    precreatedWorktree: params.precreatedWorktree,
    firstMessageSessionRefs,
    precreatedWorktreeSessionCreateStarted: false,
    params,
  };
  tasks.set(params.sessionId, task);
  emit();
  void runPipeline(task);
}

/** create-failed 的「重试」:同 sessionId 重跑管线(被控端幂等,安全)。 */
export function retryNewSessionCreation(sessionId: string): void {
  const task = tasks.get(sessionId);
  if (!task || task.status !== 'create-failed' || task.returningToEdit || task.readyForEdit || task.worktreeCleanupAcknowledged) return;
  // Once createSession may have run against a managed path, retrying can create
  // another wrong-id session that shares it. Recovery must first prove the
  // exact pre-generated id was claimed; unknown/NOT_FOUND stays retain-only.
  // A retry may reconcile an exact-id success, but must never resend an
  // uncertain managed create (see createSessionIdempotent).
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return;
  }
  task.status = 'running';
  task.startedAt = Date.now();
  task.phase = 'connecting';
  task.error = null;
  // 重试前把乐观行 / 气泡恢复(返回编辑路径可能没走,行一般还在,upsert 幂等)。
  const session = synthesizeSession(task.params);
  remoteSessionStore.upsertDeviceSession(task.deviceId, task.deviceName, { ...session, creationPreviewOnly: true });
  if (session.title && session.title !== DEFAULT_DRAFT_SESSION_TITLE) {
    remoteSessionStore.setPendingTitlePreview(sessionId, session.title);
  }
  const queued = attachFirstMessageSessionReferences(buildQueuedTextMessage(
    session,
    task.draft.firstMessage,
    new Date(),
    task.firstMessageClientId,
    { attachments: [...task.attachments] },
  ), task.firstMessageSessionRefs);
  remoteSessionStore.setInputProjectionOptimistically(sessionId, buildOptimisticProjection(sessionId, queued));
  emit();
  void runPipeline(task, true);
}

/**
 * 移除 task(create-failed「返回编辑」/ enqueue-failed 会话页消费完恢复材料后)。
 * removeSyntheticRow = true 时把乐观合成行从列表隐藏(仅 create-failed:会话在
 * 被控端不存在,残行点进去只会再挂一次)。
 */
export function dismissNewSessionCreation(
  sessionId: string,
  opts: { removeSyntheticRow?: boolean; keepBackgroundDelivery?: boolean } = {},
): void {
  const task = tasks.get(sessionId);
  if (!task) return;
  task.attachmentAbort?.abort();
  task.params.attachmentEntry?.releaseEditor();
  if (!opts.keepBackgroundDelivery) task.params.endBackgroundDelivery?.();
  tasks.delete(sessionId);
  if (opts.removeSyntheticRow) {
    remoteSessionStore.applySessionPatch(task.deviceId, sessionId, { status: 'deleted' });
    remoteSessionStore.setInputProjectionOptimistically(sessionId, null);
    remoteSessionStore.clearPendingTitlePreview(sessionId);
  }
  emit();
}

/** Keep an already-written create coupled to its first message, without starting another create after leaving. */
export function cancelPendingAttachmentCreation(sessionId: string, deviceId: string): void {
  const task = tasks.get(sessionId);
  const request = task?.attachmentCreateRequest;
  if (!task || !request || task.deviceId !== deviceId || task.returningToEdit || task.readyForEdit) return;
  request.cancelled = true;
  if (request.written && task.status !== 'create-failed') return;
  dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
}

/** Keep recovery exclusive across page remounts, through cleanup and durable save. */
export function beginNewSessionReturnToEdit(sessionId: string): (() => void) | null {
  const task = tasks.get(sessionId);
  if (!task || task.status !== 'create-failed' || task.returningToEdit || !isTaskOwnerCurrent(task)) return null;
  task.returningToEdit = true;
  emit();
  return () => {
    if (tasks.get(sessionId) !== task) return;
    task.returningToEdit = false;
    emit();
  };
}

/**
 * 回收与 create-session 共享 session 锁。若回收在 ownership 检查后收到
 * PRECONDITION_FAILED，优先再读一次权威会话；这通常表示 create-session
 * 已经提交、只是手机丢了最后的回包。把真实会话接回镜像并转入
 * enqueue-failed，避免「返回编辑」路径把一个已存在的会话误当成孤儿，
 * 也避免用户被困在 create-failed 页面。
 */
async function reconcileClaimedSessionForEdit(task: InternalTask): Promise<boolean> {
  let claimed: RemoteSession;
  try {
    assertTaskOwnerCurrent(task);
    claimed = await task.params.transport.maker.getSession(task.sessionId);
    assertTaskOwnerCurrent(task);
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    return false;
  }
  if (
    !claimed
    || claimed.id !== task.sessionId
    || tasks.get(task.sessionId) !== task
  ) {
    return false;
  }
  remoteSessionStore.upsertDeviceSession(task.deviceId, task.deviceName, {
    ...claimed,
    pendingLocalCreation: false,
  });
  const accountId = task.params.precreatedWorktreeAccountId?.trim();
  if (accountId && task.precreatedWorktree) {
    assertTaskOwnerCurrent(task);
    await forgetPendingPrecreatedWorktree(accountId, {
      sessionId: task.sessionId,
      recoveryKey: task.precreatedWorktree.recoveryKey,
      ...(task.precreatedWorktree.createdAt !== undefined
        ? { createdAt: task.precreatedWorktree.createdAt }
        : {}),
    });
  }
  failTask(
    task,
    'enqueue-failed',
    i18n.t('session.screen.firstMessageNotSent'),
  );
  return true;
}

/**
 * create-failed「返回编辑」的异步前置：先补偿回收未被 session 认领的预创建 worktree。
 *
 * 成功后调用方才可 stash + dismiss + 跳页，避免用户很快再次提交时与仍在执行的删除并发，
 * 重复生成第二个 worktree。任何未完成的回收（包括老被控端没有窄回收 channel）
 * 都抛给会话页并保留 task，不把启动期 orphan reconcile 当作当前运行期的完成凭据。
 */
export async function prepareNewSessionCreationForEdit(
  sessionId: string,
): Promise<NewSessionCreationTask | null> {
  const task = tasks.get(sessionId);
  if (!task || task.status !== 'create-failed') return null;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return null;
  }
  const precreated = task.precreatedWorktree;
  if (precreated && !task.worktreeCleanupAcknowledged) {
    const discard = task.precreatedWorktreeSessionCreateStarted
      ? task.params.transport.maker.worktree.cancelPrecreated
      : task.params.transport.maker.worktree.discardPrecreated;
    if (!discard) {
      throw new Error(i18n.t('session.new.worktreeCleanupPending'));
    }
    // The task may be retired on account change while the host is deleting the
    // directory. Persist the send fence first; the recovery ledger keeps the
    // obligation to reconcile its ACK when the original account returns.
    await suspendCreationDraftForCleanup({ sessionId, deviceId: task.deviceId });
    assertTaskOwnerCurrent(task);
    try {
      await withTransientRemoteRetry(async () => {
        assertTaskOwnerCurrent(task);
        await task.params.transport.openLink(task.deviceId);
        assertTaskOwnerCurrent(task);
        const discardResult = await discard({
          sessionId,
          recoveryKey: precreated.recoveryKey,
        });
        assertTaskOwnerCurrent(task);
        if (!parseDiscardPrecreatedAck(discardResult)) {
          throw new Error(i18n.t('session.new.worktreeCleanupPending'));
        }
        // The old directory/identity is no longer usable, even if a later local
        // write fails. Returning to edit may retry persistence, never creation.
        task.worktreeCleanupAcknowledged = true;
        emit();
      }, { maxAttempts: 2 });
    } catch (err) {
      if (isStaleNewSessionOwnerError(err)) {
        cancelStaleOwnerTask(task);
        return null;
      }
      if (isPreconditionFailedRemoteError(err)) {
        // discard 与 create 共用 session 锁；ownership 拒绝通常意味着
        // create 已提交但回包丢失。按真实会话收敛，不能把用户留在失败页。
        if (await reconcileClaimedSessionForEdit(task)) return null;
      }
      throw err;
    }
  }
  if (precreated) {
    assertTaskOwnerCurrent(task);
    await persistCancelledCreationDraft({ sessionId, deviceId: task.params.deviceId,
      originalWorkingDir: precreated.originalWorkingDir });
    const accountId = task.params.precreatedWorktreeAccountId?.trim();
    if (accountId) {
      assertTaskOwnerCurrent(task);
      await forgetPendingPrecreatedWorktree(accountId, {
        sessionId,
        recoveryKey: precreated.recoveryKey,
        ...(precreated.createdAt !== undefined ? { createdAt: precreated.createdAt } : {}),
      });
    }
  }
  const current = tasks.get(sessionId);
  if (!current || current !== task || current.status !== 'create-failed') return null;
  return { ...current };
}

export function getNewSessionCreationTask(sessionId: string): NewSessionCreationTask | null {
  return tasks.get(sessionId) ?? getDurableEditTask(sessionId);
}

/** A persisted recovery entry must not prevent its orphaned worktree from being reconciled. */
export function hasLiveNewSessionCreation(sessionId: string): boolean {
  return tasks.has(sessionId) || isDurableOutboxCreationHeld(sessionId);
}

/** Keep an in-flight form submission exclusive even when that form leaves. */
export function holdNewSessionCreationDraft(sessionId: string): () => void {
  const owner = getMobileAuthOwner();
  const release = holdDurableOutboxCreation(sessionId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (!isMobileAuthOwnerCurrent(owner)) return;
    const record = getCurrentMobileOutboxRecords().find(record => record.item.sessionId === sessionId);
    if (record) restoreNewSessionDurableEdit(record);
    emit();
  };
}

function isDurableEditRecord(record: DurableOutboxRecord): boolean {
  return record.accountId === getMobileAuthOwner().accountKey
    && isDurableCreationDraft(record);
}

function getDurableEditTask(sessionId: string): NewSessionCreationTask | null {
  if (isDurableOutboxCreationHeld(sessionId)) return null;
  const record = getCurrentMobileOutboxRecords().find(record =>
    record.item.sessionId === sessionId && isDurableEditRecord(record) && !claimedDurableEdits.has(durableEditKey(record)));
  if (!record?.creation) return null;
  let task = durableEditSnapshots.get(record);
  if (!task) {
    task = {
      sessionId, deviceId: record.deviceId, deviceName: record.creation.deviceName,
      startedAt: record.createdAt, phase: 'creating', status: 'create-failed',
      error: record.error ?? i18n.t('session.screen.firstMessageNotSent'),
      draft: record.creation.draft, attachments: record.item.attachmentSlots.filter(
        (attachment): attachment is RemoteSerializedAttachment => attachment !== null),
      firstMessageClientId: record.item.clientId, readyForEdit: 'durable',
    };
    durableEditSnapshots.set(record, task);
  }
  return task;
}

/** Saved editor drafts are not tasks. Keep them out of the task list. */
export function restoreNewSessionDurableEdit(record: DurableOutboxRecord): boolean {
  if (!isDurableEditRecord(record) || !record.creation) return false;
  // Claiming already removes the synthetic row. Do not repeatedly delete a
  // later authoritative mirror row while the editor still holds this record.
  if (hasLiveNewSessionCreation(record.item.sessionId) || claimedDurableEdits.has(durableEditKey(record))) return true;
  const row = remoteSessionStore.getSessions().find(session => session.id === record.item.sessionId);
  if (!row || row.deviceLinkDeviceId !== record.deviceId) return true;
  if (row.cacheSeeded) {
    // Older home snapshots stripped the preview marker. A fresh host row will replace it.
    if (!row.creationPreviewOnly) remoteSessionStore.applySessionPatch(record.deviceId, row.id, { creationPreviewOnly: true });
  } else if (row.creationPreviewOnly || row.pendingLocalCreation) {
    dismissRecoveredPrecreatedSession({ sessionId: record.item.sessionId, deviceId: record.deviceId });
  }
  return true;
}

/** A blank new-task form resumes the latest saved draft for its own device/project. */
export function findNewSessionEditDraft(deviceId: string, workingDir?: string | null): DurableOutboxRecord | undefined {
  return getCurrentMobileOutboxRecords().filter(record => record.deviceId === deviceId
    && record.accountId === getMobileAuthOwner().accountKey
    && (isDurableCreationDraft(record) || isUnclaimedFailedCreation(record)) && !hasLiveNewSessionCreation(record.item.sessionId)
    && !claimedDurableEdits.has(durableEditKey(record))
    && (!workingDir || record.creation?.draft.workingDir === workingDir))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** Find a submission that failed after the user already left its preview. */
export function findFailedCreationForEditor(deviceId: string, workingDir?: string | null): NewSessionCreationTask | undefined {
  let latest: InternalTask | undefined;
  for (const task of tasks.values()) {
    if (task.deviceId !== deviceId || task.status !== 'create-failed' || task.returningToEdit || !isTaskOwnerCurrent(task)) continue;
    const project = task.precreatedWorktree?.originalWorkingDir ?? task.draft.workingDir;
    if (workingDir && workingDir !== project) continue;
    if (!latest || latest.startedAt < task.startedAt) latest = task;
  }
  return latest;
}

/** All removal entry points retire recovery data as well as the visible row. */
export async function withNewSessionCreationRemoval<T>(
  sessionId: string,
  deviceId: string,
  status: string | undefined,
  remove: () => Promise<T>,
  isCurrent: () => boolean = () => true,
  isMissingRow: (error: unknown) => boolean = isMissingRemoteSessionRow,
): Promise<T | undefined> {
  if ((status !== 'deleted' && status !== 'archived') || !isCurrent()) return remove();
  const owner = getMobileAuthOwner();
  const task = tasks.get(sessionId);
  const localFailure = task?.deviceId === deviceId && task.status === 'create-failed' && isTaskOwnerCurrent(task);
  const savedDraft = getCurrentMobileOutboxRecords().find(record => record.deviceId === deviceId
    && record.item.sessionId === sessionId && isDurableEditRecord(record));
  const isCommittedCreationInput = (record: DurableOutboxRecord) =>
    !!record.creation && !!(record.template || record.prepared || record.creation.hostCreated)
    && !isDurableOutboxSettled(record) && isDurableOutboxUnsent(record) && !record.cancelRequested;
  const removableCreation = getCurrentMobileOutboxRecords().some(record => record.deviceId === deviceId
    && record.item.sessionId === sessionId && record.creation && (record.state === 'failed'
      || (status === 'archived' && isCommittedCreationInput(record))
      || (!hasLiveNewSessionCreation(sessionId) && (isInterruptedCreationDraft(record) || needsHostCreation(record)))));
  if (!localFailure && !savedDraft && !removableCreation) return remove();
  const release = localFailure ? beginNewSessionReturnToEdit(sessionId) : null;
  if (localFailure && !release) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
  const retire = async (preserveUnsent = false) => {
    if (!isCurrent()) return;
    const group = getCurrentMobileOutboxRecords().filter(r => r.deviceId === deviceId && r.item.sessionId === sessionId);
    const preserveFollowUps = preserveUnsent && group.some(r => r.creation && (isCommittedCreationInput(r) || r.enqueueStarted));
    let hasRecovery = localFailure || !!savedDraft;
    for (const record of group) {
      if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
      if (!isCurrent()) return;
      if (preserveFollowUps && !record.creation) continue;
      hasRecovery = true;
      if (preserveUnsent && isCommittedCreationInput(record)) {
        await mobileDurableOutbox.update(record, { state: 'failed', error: undefined });
        continue;
      }
      // An in-flight creation send must retain evidence until its reply
      // or write-boundary callback reconciles it.
      if (preserveUnsent && record.creation && record.enqueueStarted) continue;
      await mobileDurableOutbox.update(record, {
        suspended: true, state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true, error: undefined,
      });
    }
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
    if (!hasRecovery || !isCurrent()) return;
    dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
    dismissRecoveredPrecreatedSession({ sessionId, deviceId });
  };
  try {
    const unresolvedCreation = getCurrentMobileOutboxRecords().some(record => record.deviceId === deviceId
      && record.item.sessionId === sessionId && hasUncreatedHostSession(record)
      && !canDiscardUncreatedSession(record) && !isDurableOutboxSettled(record));
    if (unresolvedCreation) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
    const prepared = localFailure ? await prepareNewSessionCreationForEdit(sessionId) : null;
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
    if (!isCurrent()) return;
    // An editable draft can outlive a lost create reply. Only skip the host
    // write if creation never started or the host already fenced that ID.
    if ((prepared && (!task?.hostCreateAttempted || task.worktreeCleanupAcknowledged))
      || (!task && savedDraft?.creation?.cancelled)) {
      await retire();
      return;
    }
    let result: T;
    try {
      result = await remove();
    } catch (error) {
      // An exact host NOT_FOUND is also an authoritative removal. Preserve the
      // existing callers' mirror reconciliation, but end outbox resurrection.
      if (isMissingRow(error)) await retire();
      throw error;
    }
    await retire(status === 'archived');
    return result;
  } finally {
    release?.();
  }
}

/** Host cancellation ACK is authoritative; keep the durable outbox draft for editing. */
export function dismissRecoveredPrecreatedSession(record: { sessionId: string; deviceId: string }): void {
  if (tasks.has(record.sessionId)) return;
  if (remoteSessionStore.getSessionDeviceId(record.sessionId) !== record.deviceId) return;
  const row = remoteSessionStore.getSessions().find((session) => session.id === record.sessionId);
  // The host cancellation ACK proves this identity cannot become a live task.
  // Cold outbox hydration and cached rows need not carry pendingLocalCreation.
  if (!row) return;
  remoteSessionStore.applySessionPatch(record.deviceId, record.sessionId, { status: 'deleted' });
  remoteSessionStore.setInputProjectionOptimistically(record.sessionId, null);
  remoteSessionStore.clearPendingTitlePreview(record.sessionId);
}

export function hasPendingHostDialogueCreation(sessionId: string, deviceId?: string): boolean {
  if (!sessionId || !deviceId) return false;
  return getCurrentMobileOutboxRecords().some(
    (record) => record.item.sessionId === sessionId
      && record.deviceId === deviceId
      && isPendingHostDialogueCreation(record),
  );
}

/**
 * 会话页 syncSession 守卫:running(被控端可能还没有这个会话,getSession 会
 * NOT_FOUND 报错横幅)与 create-failed(确定不存在)都要跳过同步;
 * enqueue-failed / done 时会话已建成,照常同步。
 */
export function shouldBlockSessionSync(sessionId: string, deviceId?: string): boolean {
  const status = getNewSessionCreationTask(sessionId)?.status;
  if (status === 'running' || status === 'create-failed') return true;
  return getCurrentMobileOutboxRecords().some(
    (record) => record.item.sessionId === sessionId
      && (!deviceId || record.deviceId === deviceId)
      && isPendingHostDialogueCreation(record),
  );
}

export function subscribeNewSessionCreationTasks(callback: () => void, mode: 'all' | 'delivery' = 'all'): () => void {
  const listeners = mode === 'delivery' ? deliverySubs : subs;
  listeners.add(callback);
  const offOutbox = mobileDurableOutbox.subscribe(callback);
  return () => {
    offOutbox();
    listeners.delete(callback);
  };
}

function getTaskSnapshot(sessionId: string): NewSessionCreationTask | null {
  const current = tasks.get(sessionId);
  if (!current) return getDurableEditTask(sessionId);
  if (!isTaskOwnerCurrent(current)) return null;
  if (!taskSnapshots.has(sessionId)) {
    const task = tasks.get(sessionId);
    taskSnapshots.set(sessionId, task ? { ...task } : null);
  }
  return taskSnapshots.get(sessionId) ?? null;
}

/** 会话页订阅本会话的创建 task(null = 无 task / 已完成)。 */
export function useNewSessionCreationTask(sessionId: string): NewSessionCreationTask | null {
  return useSyncExternalStore(subscribeNewSessionCreationTasks, () => getTaskSnapshot(sessionId));
}

/** Subscribe to whether this device/session still awaits durable host dialogue creation. */
export function usePendingHostDialogueCreation(sessionId: string, deviceId?: string): boolean {
  return useSyncExternalStore(
    subscribeNewSessionCreationTasks,
    () => hasPendingHostDialogueCreation(sessionId, deviceId),
  );
}

// ---------------------------------------------------------------------------
// 返回编辑草稿留在原任务中，只有带匹配任务与设备标识的新建页可领取。
// ---------------------------------------------------------------------------

export interface StashedNewSessionDraft {
  deviceId: string;
  deviceName: string;
  draft: NewSessionDraft;
  attachments: readonly RemoteSerializedAttachment[];
  /**
   * 「有内容没能带回来」的可见告知(新建页展示为附件错误行)。
   *
   * 新建页只有一条首条消息 + 一个受上限约束的托盘,而创建期间可能已经发出多条带附件
   * 的消息:装不下的部分只能丢,但**绝不能静默丢**——中转对象由会话页回收,用户得知道
   * 少了什么、需要重新选(review P1)。
   */
  notice?: string | null;
  /** 返回编辑时恢复的协同草稿(null = 这次没开协同)。 */
  collabDraft: OrcaWorkerFormValue | null;
}

/**
 * override 用于把「创建期间攒下的后续消息」并进带回新建页的草稿:那些消息此刻在会话页的
 * outbox 里,而合成会话行紧接着就被删掉,不并进来就再也找不回(review P1)。
 */
export function stashNewSessionDraftForEdit(
  task: NewSessionCreationTask,
  override?: {
    draft?: NewSessionDraft;
    attachments?: readonly RemoteSerializedAttachment[];
    notice?: string | null;
  },
): void {
  const current = tasks.get(task.sessionId);
  if (!current || current.deviceId !== task.deviceId || !isTaskOwnerCurrent(current)) return;
  const baseDraft = task.precreatedWorktree
    ? {
        ...task.draft,
        workingDir: task.precreatedWorktree.originalWorkingDir,
      }
    : task.draft;
  const value: StashedNewSessionDraft = {
    deviceId: task.deviceId,
    deviceName: task.deviceName,
    draft: override?.draft
      ? {
          ...override.draft,
          workingDir: baseDraft.workingDir,
        }
      : baseDraft,
    attachments: override?.attachments ?? task.attachments,
    notice: override?.notice ?? null,
    collabDraft: task.collabDraft ?? null,
  };
  current.editDraft = { owner: getMobileAuthOwner(), value };
  current.readyForEdit = 'memory';
  emit();
}

export function drainStashedNewSessionDraft(sessionId?: string, deviceId?: string): StashedNewSessionDraft | null {
  if (!sessionId || !deviceId) return null;
  const task = tasks.get(sessionId);
  if (!task || task.deviceId !== deviceId || !isTaskOwnerCurrent(task)
    || !task.editDraft || !isMobileAuthOwnerCurrent(task.editDraft.owner)) return null;
  const { value } = task.editDraft;
  dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
  return value;
}

/** Move text saved under the old task ID before a recovered editor takes ownership. */
export async function recoverSavedCreationComposer(sessionId: string, deviceId: string): Promise<void> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  await mobileDurableOutbox.reconcileDrafts(sessionId);
  guard();
  const [document, legacyText] = await Promise.all([
    readComposerDocumentDraft(sessionId),
    readComposerDraft(sessionId),
  ]);
  guard();
  const before = document ?? textComposerDocument(legacyText ?? '');
  const text = composerDocumentProjectedText(before);
  if (!text) return;
  const after = { ...before, nodes: before.nodes.filter(node => node.type === 'quote') };
  await appendNewSessionEditComposer(sessionId, deviceId, {
    text, attachments: [], draftHandoff: { before, after },
  });
}

/** Save the visible, unsent composer before the failed chat is unmounted. */
export async function appendNewSessionEditComposer(sessionId: string, deviceId: string, input: {
  text: string;
  attachments: readonly RemoteSerializedAttachment[];
  notice?: string | null;
  draftHandoff?: DurableOutboxRecord['draftHandoff'];
  getUploadedSource?: (id: string) => MobileLocalAttachmentUploadCandidate | undefined;
}): Promise<RemoteSerializedAttachment[]> {
  const owner = getMobileAuthOwner();
  const task = tasks.get(sessionId);
  const memory = task?.deviceId === deviceId && isTaskOwnerCurrent(task) ? task.editDraft?.value : undefined;
  const record = getCurrentMobileOutboxRecords().find(record => record.deviceId === deviceId
    && record.item.sessionId === sessionId && isDurableEditRecord(record));
  const draft = record?.creation?.draft ?? memory?.draft;
  if (!draft) throw new Error(i18n.t('session.outbox.restoreFailed'));
  const original = record ? record.item.attachmentSlots.filter(
    (file): file is RemoteSerializedAttachment => file !== null) : memory!.attachments;
  const { merged, dropped } = mergeAttachmentsWithinLimit(original, input.attachments);
  const nextDraft = { ...draft, firstMessage: [draft.firstMessage, input.text].filter(Boolean).join('\n\n') };
  const notice = [record?.creation?.notice ?? memory?.notice, input.notice,
    dropped.length ? i18n.t('session.screen.attachmentsNotCarriedBack', { count: dropped.length }) : null,
  ].filter(Boolean).join('\n') || undefined;
  if (record?.creation) {
    // A serialized OSS/peer reference is not enough to resubmit the recovered
    // draft. Keep its bytes through the same retention path as initial creation.
    const added = merged.filter(file => !original.some(existing => existing.id === file.id));
    const sources = added.map(file => input.getUploadedSource?.(file.id));
    const copies: DurableOutboxRecord = { ...record, uploads: [] };
    const { retainOutboxFile, removeRetainedOutboxFiles, outboxAttachmentNeedsLocalBytes } = await import('./durableOutboxFiles');
    try {
      for (let index = 0; index < added.length; index++) {
        if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_STALE_WRITE');
        const source = sources[index];
        if (source) copies.uploads.push(await retainOutboxFile(record, record.item.attachmentSlots.length + index, source));
        else if (outboxAttachmentNeedsLocalBytes(added[index])) {
          throw new Error(i18n.t('session.screen.attachmentsNotCarriedBack', { count: 1 }));
        }
      }
      if (!isMobileAuthOwnerCurrent(owner) || !getCurrentMobileOutboxRecords().includes(record)) {
        throw new Error('OUTBOX_STALE_WRITE');
      }
      await mobileDurableOutbox.update(record, {
        ...(input.draftHandoff ? { draftHandoff: input.draftHandoff } : {}),
        creation: { ...record.creation, draft: nextDraft, notice },
        uploads: [...record.uploads, ...copies.uploads],
        item: { ...record.item,
          text: [record.item.text, input.text].filter(Boolean).join('\n\n'),
          attachmentSlots: [...record.item.attachmentSlots, ...added],
          slotMeta: [...record.item.slotMeta, ...added.map(file => ({
            kind: file.category === 'image' ? 'image' as const : 'file' as const, previewUri: null,
          }))],
        },
      });
    } catch (error) {
      // Never remove old recovery bytes or composer sources on a failed save.
      await removeRetainedOutboxFiles(copies).catch(() => undefined);
      throw error;
    }
    if (input.draftHandoff) await mobileDurableOutbox.reconcileDrafts(sessionId);
  } else {
    stashNewSessionDraftForEdit(task!, { draft: nextDraft, attachments: merged, notice });
    if (input.draftHandoff) {
      await reconcileCommittedComposerDraft(sessionId, input.draftHandoff, () => {
        if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
      });
    }
  }
  return dropped;
}

/** Saving the durable draft does not transfer ownership to a form that has left. */
export function markNewSessionDurableEditReady(sessionId: string, deviceId: string): void {
  const task = tasks.get(sessionId);
  if (!task || task.deviceId !== deviceId || task.status !== 'create-failed' || !isTaskOwnerCurrent(task)) return;
  task.readyForEdit = 'durable';
  task.durableEditOwner = getMobileAuthOwner();
  emit();
}

/** Called only after the matching form has restored the persisted draft. */
export function completeNewSessionDurableEdit(sessionId: string, deviceId: string): (() => void) | undefined {
  const task = tasks.get(sessionId);
  if (task && (task.deviceId !== deviceId || task.readyForEdit !== 'durable'
    || !isTaskOwnerCurrent(task) || !task.durableEditOwner
    || !isMobileAuthOwnerCurrent(task.durableEditOwner))) return;
  const record = getCurrentMobileOutboxRecords().find(record => record.item.sessionId === sessionId
    && record.deviceId === deviceId && isDurableEditRecord(record));
  if (!task && !record) return;
  const owner = getMobileAuthOwner();
  const claims = claimedDurableEdits;
  const key = record ? durableEditKey(record) : undefined;
  if (key) claims.set(key, (claims.get(key) ?? 0) + 1);
  dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
  if (!task) {
    dismissRecoveredPrecreatedSession({ sessionId, deviceId });
    emit();
  }
  let released = false;
  return () => {
    if (released || !key) return;
    released = true;
    const remaining = (claims.get(key) ?? 1) - 1;
    if (remaining > 0) { claims.set(key, remaining); return; }
    claims.delete(key);
    if (!isMobileAuthOwnerCurrent(owner)) return;
    // Follow the stable durable identity through draft updates and cancelled-ID
    // rotation. The draft remains available to the new-task form, never a row.
    const latest = getCurrentMobileOutboxRecords().find(record => durableEditKey(record) === key);
    if (latest && restoreNewSessionDurableEdit(latest)) emit();
  };
}

// ---------------------------------------------------------------------------
// 管线
// ---------------------------------------------------------------------------

function failTask(task: InternalTask, status: 'create-failed' | 'enqueue-failed', error: string): void {
  task.params.endBackgroundDelivery?.();
  // task 可能已被 dismiss(用户返回编辑)——不要复活。
  if (!tasks.has(task.sessionId)) return;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return;
  }
  task.status = status;
  task.error = error;
  if (status === 'enqueue-failed') {
    // 会话已建成但首条消息未入队:摘掉乐观排队气泡(草稿 / 附件由会话页从 task
    // 回填 composer,用户走正常发送);同时清掉合成行的 pendingLocalCreation
    // 禁发标——弱网下 fresh getSession / 会话页 load 可能都还没成功,不清的话
    // 用户拿着回填草稿仍被禁发,只能干等 load(codex review P2)。
    remoteSessionStore.setInputProjectionOptimistically(task.sessionId, null);
    remoteSessionStore.clearPendingTitlePreview(task.sessionId);
    remoteSessionStore.applySessionPatch(task.deviceId, task.sessionId, {
      pendingLocalCreation: false,
    });
    remoteSessionStore.applySessionPatch(task.deviceId, task.sessionId, {
      title: DEFAULT_DRAFT_SESSION_TITLE,
    });
  }
  emit();
}

function forgetPrecreatedRecoveryRecord(task: InternalTask): void {
  const precreated = task.params.precreatedWorktree;
  const accountId = task.params.precreatedWorktreeAccountId?.trim();
  if (!precreated || !accountId || !isTaskOwnerCurrent(task)) return;
  void forgetPendingPrecreatedWorktree(accountId, {
    sessionId: task.sessionId,
    recoveryKey: precreated.recoveryKey,
    ...(precreated.createdAt !== undefined ? { createdAt: precreated.createdAt } : {}),
  }).catch(() => undefined);
}

function finishTask(task: InternalTask): void {
  if (!tasks.has(task.sessionId)) return;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return;
  }
  forgetPrecreatedRecoveryRecord(task);
  tasks.delete(task.sessionId);
  task.handedOff = true;
  emit();
}

function exactSessionFromProbe(value: unknown, sessionId: string): RemoteSession | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return (value as { id?: unknown }).id === sessionId
    ? value as RemoteSession
    : null;
}

async function persistPrecreatedSessionCreateStarted(task: InternalTask): Promise<void> {
  const precreated = task.precreatedWorktree;
  if (!precreated || task.precreatedWorktreeSessionCreateStarted) return;
  const accountId = task.params.precreatedWorktreeAccountId?.trim();
  if (!accountId) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
  assertTaskOwnerCurrent(task);
  const persisted = await registerPendingPrecreatedWorktree(accountId, {
    sessionId: task.sessionId,
    deviceId: task.deviceId,
    path: precreated.path,
    recoveryKey: precreated.recoveryKey,
    createdAt: precreated.createdAt ?? Date.now(),
    phase: 'session-create-started',
  });
  assertTaskOwnerCurrent(task);
  if (!persisted) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
  task.precreatedWorktreeSessionCreateStarted = true;
}

/** createSession 一步:瞬态失败 probe-before-retry,确定性失败直接抛。 */
/** 返回被控端分配的 workDir(dialogue 会话此刻才有;probe 收敛路径取权威行的值)。 */
/** 返回 started 写盘后二次重验修正的最终草稿(排队消息合成用,codex review P2)。 */
async function createSessionIdempotent(
  task: InternalTask,
  effectiveDraft: NewSessionDraft,
): Promise<{ workDir: string | null; session?: RemoteSession; finalDraft: NewSessionDraft }> {
  const { maker } = task.params.transport;
  const sleep = task.params.sleep ?? realSleep;
  // 鉴权后联合校验的最终草稿(codex review P2):只影响本次创建,不改 task.draft
  // 状态(UI 快照保持提交时语义)。precreated 分支在 persist started 后重验并
  // 重建(见下),其余路径直接使用本初值。
  const deferRuntimeStart = shouldDeferDialogueRuntimeStart(effectiveDraft, {
    hasPrecreatedWorktree: Boolean(task.precreatedWorktree),
    hasOrcaEnable: Boolean(task.params.orcaEnable),
  });
  let createOpts = {
    ...buildRemoteCreateSessionOptions(effectiveDraft, task.precreatedWorktree?.originalWorkingDir),
    id: task.sessionId,
    ...(deferRuntimeStart ? { deferRuntimeStart: true } : {}),
  };

  if (task.precreatedWorktree) {
    if (task.precreatedWorktreeSessionCreateStarted) {
      assertTaskOwnerCurrent(task);
      const existing = exactSessionFromProbe(await maker.getSession(task.sessionId), task.sessionId);
      assertTaskOwnerCurrent(task);
      if (existing) return { workDir: existing.workingDir ?? null, finalDraft: effectiveDraft };
      throw new Error(i18n.t('session.new.worktreeCleanupPending'));
    }
    // Persist the retain-only phase before the first createSession side effect.
    // From here on, only an exact-id session or a fenced cancellation ACK may
    // clear the ledger; malformed replies, wrong ids, and transport errors never authorize
    // retrying or discarding the managed directory.
    await persistPrecreatedSessionCreateStarted(task);
    assertTaskOwnerCurrent(task);
    // started 写盘后重验普通创建目录(codex review P2:在 started 写盘后重验普通
    // 创建目录)——persist 账本的 await 期间供应商可能由 A 替换为 B,前面算出的
    // finalDraft 已过期;重拉 fresh 再联合校验,重建 createOpts(仍只影响本次
    // 创建,不改 task.draft 状态)。
    if (task.params.revalidateDraftAfterAuth) {
      const auth = await task.params.confirmUnauthenticated();
      assertTaskOwnerCurrent(task);
      // 二次重验中处理未鉴权结果(codex review P2):started 写盘期间所有适用于
      // 当前 Agent 的来源可能全部断开——此时应中止创建并显示鉴权提示,而不是
      // 继续 createSession 变成创建失败(管线最初的鉴权检查在该写盘 await 之前,
      // 无法覆盖此窗口,retain-only 阶段的任务也无法正常重试)。
      // 中止前先把账本降回 precreated(codex review P2 补强):createSession 尚未
      // 调用、worktree 未被会话认领——不降级直接抛错会让 failTask 保留
      // precreatedWorktreeSessionCreateStarted=true,retry 拒绝重试、
      // prepareNewSessionCreationForEdit 拒绝返回编辑、冷启动 recovery 也不
      // discard 未认领的 started 记录,用户被困失败页且 worktree 无法自动回收。
      // 降级成功 → 复位 sessionCreateStarted(task 可重试/可编辑/recovery 可回收);
      // 降级失败(写盘罕见失败)→ 保持 started 现状,由外层兜底。
      if (auth?.unauthenticated) {
        const pwt = task.precreatedWorktree;
        const ledger = (phase: 'precreated' | 'session-create-started') =>
          task.params.precreatedWorktreeAccountId && pwt
            ? registerPendingPrecreatedWorktree(task.params.precreatedWorktreeAccountId, {
                sessionId: task.sessionId,
                deviceId: task.deviceId,
                path: pwt.path,
                recoveryKey: pwt.recoveryKey,
                createdAt: pwt.createdAt ?? Date.now(),
                phase,
              })
            : Promise.resolve(false);
        const decision = await resolveStartedDowngradeOrCommit({
          downgrade: () => ledger('precreated'),
          restoreStarted: () => ledger('session-create-started'),
        });
        // 降级成功(downgraded)→ 账本回 precreated,复位 sessionCreateStarted
        // (codex review P1:失败时保留 true 会让 retry 拒绝重试、prepareForEdit 报
        // cleanup pending、recovery 不回收 started 记录 = 永久锁死)。
        if (decision === 'downgraded') {
          task.precreatedWorktreeSessionCreateStarted = false;
        } else {
          // 降级失败(commit)→ restoreStarted 已把账本写回 started:仅复位内存标志
          // 不够(codex review P2)——用户未点重试/返回编辑就退出应用时,冷启动
          // recovery 对 started 永不回收该 worktree;重试一次持久降级回 precreated
          // (成功则复位标志 + recovery 可回收;仍失败保持 started 现状,极端写盘失败,
          // task 至少可重试——重试重新 persist started → 二次鉴权 → 降级成功则
          // 账本回 precreated 可回收)。
          const retried = await ledger('precreated');
          if (retried) task.precreatedWorktreeSessionCreateStarted = false;
        }
        task.params.onUnauthenticated();
        throw new Error(task.params.authGateHint);
      }
      if (auth?.fresh) {
        const patch = await task.params.revalidateDraftAfterAuth(auth.fresh);
        assertTaskOwnerCurrent(task);
        if (patch) {
          effectiveDraft = { ...effectiveDraft, ...patch };
          createOpts = {
            ...buildRemoteCreateSessionOptions(effectiveDraft, task.precreatedWorktree?.originalWorkingDir),
            id: task.sessionId,
          };
        }
      }
    }
    try {
      assertTaskOwnerCurrent(task);
      if (task.attachmentCreateRequest?.cancelled) throw new StaleNewSessionOwnerError();
      task.hostCreateAttempted = true;
      const created = await maker.createSession(createOpts);
      assertTaskOwnerCurrent(task);
      const result = normalizeCreateSessionResult(created);
      if (!result || result.sessionId !== task.sessionId) {
        throw new Error(i18n.t('session.new.worktreeCleanupPending'));
      }
      return {
        workDir: result.workDir ?? null,
        ...(result.session ? { session: result.session } : {}),
        finalDraft: effectiveDraft,
      };
    } catch (error) {
      if (isStaleNewSessionOwnerError(error)) throw error;
      try {
        assertTaskOwnerCurrent(task);
        const probed = exactSessionFromProbe(
          await maker.getSession(task.sessionId),
          task.sessionId,
        );
        assertTaskOwnerCurrent(task);
        if (probed) return { workDir: probed.workingDir ?? null, finalDraft: effectiveDraft };
      } catch (probeError) {
        if (isStaleNewSessionOwnerError(probeError)) throw probeError;
      }
      // The worktree stays retained either way. A definite rejection (the
      // computer answered with a reason) is not fixed by reconnecting. The failed
      // task already returns to the new-task form on its own (and cancels the
      // managed directory), so the hint only says the content is back to resend.
      // Only an uncertain transport failure keeps the reconnect hint.
      const nextStep = isTransientRemoteError(error)
        ? 'session.new.worktreeCleanupPending'
        : 'session.new.createRejectedResend';
      throw new Error(`${formatRemoteError(error)}\n${i18n.t(nextStep)}`);
    }
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      // 重试前先 probe:上一次 invoke 可能已在被控端生效、只是回执丢失。命中即
      // 视为已创建;NOT_FOUND / probe 失败才真正重建(串行,防同 id 并发 spawn)。
      try {
        assertTaskOwnerCurrent(task);
        const probed = exactSessionFromProbe(
          await maker.getSession(task.sessionId),
          task.sessionId,
        );
        assertTaskOwnerCurrent(task);
        if (!probed) throw new Error('Invalid remote session ownership response');
        return { workDir: probed.workingDir ?? null, finalDraft: effectiveDraft };
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        // 未创建(或 probe 也失败):按重试继续。
      }
      assertTaskOwnerCurrent(task);
      if (task.attachmentCreateRequest?.cancelled) throw new StaleNewSessionOwnerError();
      await sleep(CREATE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
      assertTaskOwnerCurrent(task);
    }
    try {
      assertTaskOwnerCurrent(task);
      if (task.attachmentCreateRequest?.cancelled) throw new StaleNewSessionOwnerError();
      task.hostCreateAttempted = true;
      const created = await maker.createSession(createOpts);
      assertTaskOwnerCurrent(task);
      const result = normalizeCreateSessionResult(created);
      if (!result) throw new Error(i18n.t('session.new.noSessionIdReturned'));
      if (result.sessionId !== task.sessionId) {
        // 被控端没有采用预生成 id(真实桌面全版本都会透传,这是防御 mock / 异常
        // 宿主):乐观行、路由、订阅全 keyed by 预生成 id,继续走会把首条消息发进
        // 错误会话。按确定性失败收敛到重试面(不自动重试,避免再建一个空会话)。
        throw new Error(i18n.t('session.new.sessionIdNotAdopted'));
      }
      return {
        workDir: result.workDir ?? null,
        ...(result.session ? { session: result.session } : {}),
        finalDraft: effectiveDraft,
      };
    } catch (err) {
      if (isStaleNewSessionOwnerError(err)) throw err;
      // 确定性失败(鉴权 / 参数 / 路径 guard 等)重试无意义,直接抛给重试面;
      // 只有瞬态失败(断连 / 超时 / 回执丢失)才走 probe-before-retry。
      if (!isTransientRemoteError(err)) throw err;
      lastErr = err;
    }
  }
  // 最后一次尝试同样可能是「已生效、回执丢失」:交给重试面之前再 probe 一次,
  // 命中即按已创建收敛——否则误判 create-failed 会让守卫挡住会话页发现既存
  // 会话,「返回编辑」还会遗留一个空的远端会话(codex review P2)。
  try {
    assertTaskOwnerCurrent(task);
    const probed = exactSessionFromProbe(
      await maker.getSession(task.sessionId),
      task.sessionId,
    );
    assertTaskOwnerCurrent(task);
    if (!probed) throw new Error('Invalid remote session ownership response');
    return { workDir: probed.workingDir ?? null, finalDraft: effectiveDraft };
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    // 确认未创建(或 probe 也失败):按最后的瞬态错误交给重试面(同 id 重试幂等)。
  }
  throw lastErr;
}

/** enqueue 失败后的分辨:true = 已应用;false = 确认未应用;null = 无法分辨。 */
async function isFirstMessageApplied(task: InternalTask): Promise<boolean | null> {
  const { maker } = task.params.transport;
  const clientId = task.firstMessageClientId;
  // push 回流的消息(persistUserMessage 落库后)——本地即可确认。
  if (remoteSessionStore.getMessages(task.sessionId).some(
    (message) => message.clientId === clientId,
  )) return true;
  try {
    assertTaskOwnerCurrent(task);
    const projectionEpochAtRequestStart =
      remoteSessionStore.captureInputProjectionAuthorityEpoch(task.sessionId);
    const projection = await maker.input.getProjection(task.sessionId);
    assertTaskOwnerCurrent(task);
    const accepted = remoteSessionStore.setInputProjectionIfCurrent(
      task.sessionId,
      projection,
      projectionEpochAtRequestStart,
    );
    const current = accepted ? projection : remoteSessionStore.getInputProjection(task.sessionId);
    if (current.pendingQueue.some((item) => item.clientId === clientId)) return true;
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    return null;
  }
  // 不在队列:可能已进 activeTurn 并落库(手机端 projection 无 activeTurn 字段),
  // 拉权威消息列表兜底确认。device-link 层不同版本返回裸数组或 { messages } 包裹,
  // 两种形状都容。
  try {
    assertTaskOwnerCurrent(task);
    const list: unknown = await maker.listMessages(task.sessionId, { limit: PROBE_MESSAGE_WINDOW_LIMIT });
    assertTaskOwnerCurrent(task);
    const wrapped = (list as { messages?: unknown } | null)?.messages;
    const messages: { clientId?: string }[] = Array.isArray(wrapped)
      ? wrapped as { clientId?: string }[]
      : Array.isArray(list) ? list as { clientId?: string }[] : [];
    if (messages.some((message) => message.clientId === clientId)) return true;
    // 窗口被打满:listMessages 是「最新窗口」,首 turn 高产出时首条 user 行可能
    // 已被挤出窗口——此时「没查到」证明不了「未应用」,按无法分辨返回 null,
    // 让轮询继续 / 走「状态未确认」文案,绝不据此判死还原重发草稿(codex P2)。
    if (messages.length >= PROBE_MESSAGE_WINDOW_LIMIT) return null;
    return false;
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    return null;
  }
}

function isTaskOwnerCurrent(task: InternalTask): boolean {
  return !task.attachmentAbort?.signal.aborted && isMobileAuthOwnerCurrent(task.owner) && (task.params.isCurrentOwner?.() ?? true);
}

function assertTaskOwnerCurrent(task: InternalTask): void {
  if (!isTaskOwnerCurrent(task)) throw new StaleNewSessionOwnerError();
}

function cancelStaleOwnerTask(task: InternalTask): void {
  if (tasks.get(task.sessionId) !== task) return;
  task.attachmentAbort?.abort();
  task.params.attachmentEntry?.releaseEditor();
  tasks.delete(task.sessionId);
  const session = remoteSessionStore.getSessions().find(
    (item) => item.id === task.sessionId && item.pendingLocalCreation === true,
  );
  if (session && remoteSessionStore.getSessionDeviceId(task.sessionId) === task.deviceId) {
    remoteSessionStore.applySessionPatch(task.deviceId, task.sessionId, { status: 'deleted' });
    remoteSessionStore.setInputProjectionOptimistically(task.sessionId, null);
    remoteSessionStore.clearPendingTitlePreview(task.sessionId);
  }
  emit();
}

async function runPipeline(task: InternalTask, retry = false): Promise<void> {
  const timer = startNewSessionCreationTimer({
    startedAt: task.startedAt,
    clientId: task.firstMessageClientId,
    agentKind: task.draft.agentKind,
    durable: Boolean(task.params.transport.handoffFirstMessage),
    worktree: Boolean(task.params.precreatedWorktree),
    retry,
  });
  try {
    await runPipelineSteps(task, timer);
  } finally {
    try {
      logNewSessionCreationTiming(timer.finish(task.handedOff ? 'handed-off'
        : task.status === 'running' ? 'dismissed' : task.status));
    } catch {
      // 诊断不能影响创建。
    }
  }
}

async function runPipelineSteps(task: InternalTask, timer: NewSessionCreationTimer): Promise<void> {
  const phase = (value: SlowSendPhase) => {
    task.phase = value;
    mobileDebugLog('debug', 'new-session', 'creation phase', {
      client: task.firstMessageClientId.slice(-8), phase: value,
      elapsedMs: Date.now() - task.startedAt,
    });
    emit('progress');
  };
  let params = task.params;
  const sessionId = task.sessionId;
  // 会话 topic 订阅放在管线**同步段头部**(trackSubscribe 先本地登记意图、再发
  // 网络包):owner 沿用 `session:<id>`,与会话页 unmount cleanup 的 handoff 契约
  // 一致。本函数的同步段在 startNewSessionCreation 内执行,必然早于跳转后的会话
  // 页 mount——因此 unmount cleanup 一定晚于本次注册,能把订阅释放掉;原先放在
  // createSession 之后,用户秒退会话页时 cleanup 先跑、订阅后注册,重 topic 会在
  // registry 里终身泄漏并随重连反复 rehydrate(codex review P2)。
  try {
    assertTaskOwnerCurrent(task);
  } catch {
    cancelStaleOwnerTask(task);
    return;
  }
  void params.transport.subscribe(`session:${sessionId}`, params.deviceId, ['sessions', `session:${sessionId}`]).catch(() => undefined);
  try {
    if (params.attachmentEntry) {
      phase('uploading');
      const prepared = await params.attachmentEntry.prepare(
        () => tasks.get(sessionId) === task && isTaskOwnerCurrent(task), task.attachmentAbort!.signal,
        (item) => {
          if (tasks.get(sessionId) !== task || !isTaskOwnerCurrent(task)) return;
          task.attachmentPreview = item;
          emit('progress');
        },
      );
      assertTaskOwnerCurrent(task);
      if (tasks.get(sessionId) !== task) return;
      params = task.params = prepared;
      task.draft = prepared.draft;
      task.attachments = prepared.attachments;
      task.precreatedWorktree = prepared.precreatedWorktree;
      task.attachmentPreview = undefined;
      if (!prepared.transport.handoffFirstMessage) {
        const session = synthesizeSession(prepared);
        const queued = attachFirstMessageSessionReferences(buildQueuedTextMessage(
          session, prepared.draft.firstMessage, new Date(task.startedAt), task.firstMessageClientId,
          { attachments: [...prepared.attachments] },
        ), task.firstMessageSessionRefs);
        remoteSessionStore.setInputProjectionOptimistically(sessionId, buildOptimisticProjection(sessionId, queued));
      }
      emit();
    }
    const { maker, openLink, subscribe } = params.transport;
    if (params.transport.handoffFirstMessage && !params.resolveModelRoute && !task.draft.modelGroup) {
      const record = getCurrentMobileOutboxRecords().find(record => record.deviceId === params.deviceId
        && record.item.sessionId === sessionId && record.item.clientId === task.firstMessageClientId);
      if (!task.enteredWithAttachments && record?.creation?.editReady && isDurableEditRecord(record)) {
        // The live task now owns recovery. Persist that transfer before any host
        // creation, so later enqueue failures keep the ordinary outbox semantics.
        await mobileDurableOutbox.update(record, { suspended: false, state: 'queued', error: undefined,
          creation: { ...record.creation, editReady: undefined } });
        assertTaskOwnerCurrent(task);
      }
    }
    timer.lap('claim');
    await withTransientRemoteRetry(async () => {
      assertTaskOwnerCurrent(task);
      await openLink(params.deviceId);
      assertTaskOwnerCurrent(task);
      await subscribe(`new-session:${params.deviceId}`, params.deviceId, ['sessions']);
      assertTaskOwnerCurrent(task);
    });
    timer.lap('link');
    // 建链/订阅完成后再启动鉴权 fresh revalidate(codex review P2:将最终目录
    // 刷新放到建链和订阅之后)——与建链并行启动时,listProviders 可能在建链完成
    // 前就返回旧目录快照(来源 A),而建链期间工作站已替换为 B,后续拿旧 A 快照
    // 重验仍会向已删除来源创建。改为建链后拉取,终检目录是「建链后最新」。
    phase('checkingModel');
    if (params.resolveModelRoute && !task.modelRouteResolved) {
      const routed = await params.resolveModelRoute(task.draft);
      assertTaskOwnerCurrent(task);
      if (tasks.get(sessionId) !== task) return;
      if (routed === 'cancelled') {
        cancelStaleOwnerTask(task);
        return;
      }
      if (routed) {
        if (routed.draft !== task.draft) {
          const record = getCurrentMobileOutboxRecords().find(record => record.deviceId === params.deviceId
            && record.item.sessionId === sessionId && record.item.clientId === task.firstMessageClientId);
          if (record?.creation && !record.creation.hostCreated) {
            const { agentKind, providerId, model, effort, fastMode, pluginEngine, agentDeviceId } = routed.draft;
            await mobileDurableOutbox.update(record, {
              creation: { ...record.creation, draft: { ...record.creation.draft,
                agentKind, providerId, model, effort, fastMode, pluginEngine, agentDeviceId,
              } },
            });
            assertTaskOwnerCurrent(task);
            if (tasks.get(sessionId) !== task) return;
          }
        }
        task.modelRouteResolved = true;
        task.modelRouteApplied = true;
        task.draft = routed.draft;
        params.draft = routed.draft;
        if (routed.confirmUnauthenticated) {
          params.confirmUnauthenticated = routed.confirmUnauthenticated;
        }
        if (routed.revalidateDraftAfterAuth) {
          params.revalidateDraftAfterAuth = routed.revalidateDraftAfterAuth;
        }
        if (routed.authGateHint !== undefined) {
          params.authGateHint = routed.authGateHint;
        }
        if (routed.onSessionCreated) {
          params.onSessionCreated = routed.onSessionCreated;
        }
      }
    }
    if (task.draft.modelGroup && !task.modelRouteResolved) {
      throw new Error(i18n.t('session.screen.createFailedDefault'));
    }
    const freshUnauthenticated = (async (): Promise<{ unauthenticated: boolean; fresh: DeviceProvidersPayload | null } | null> => {
      if (!isTaskOwnerCurrent(task)) return null;
      try {
        const value = await params.confirmUnauthenticated();
        if (!isTaskOwnerCurrent(task)) return null;
        return value;
      } catch {
        return { unauthenticated: false, fresh: null };
      }
    })();
    const auth = await freshUnauthenticated;
    timer.lap('modelCheck');
    assertTaskOwnerCurrent(task);
    if (auth?.unauthenticated) {
      params.onUnauthenticated();
      throw new Error(params.authGateHint);
    }
    // 鉴权 fresh revalidate 之后、createSession 之前,用工作站当前目录联合校验
    // (model, providerId)(codex review P2):终检在 handoff 前完成,建链/鉴权期间
    // 工作站可能已替换 provider——patch 覆盖 task.draft,避免向已删除来源发创建。
    // finalDraft 贯穿本管线余下阶段(createSession + 排队消息合成),不再有旧草稿
    // 携带失效来源的路径(codex review P2)。
    let draftPatch: Partial<NewSessionDraft> | null = null;
    if (auth?.fresh && params.revalidateDraftAfterAuth) {
      draftPatch = await params.revalidateDraftAfterAuth(auth.fresh);
      assertTaskOwnerCurrent(task);
    }
    const finalDraft: NewSessionDraft = draftPatch ? { ...task.draft, ...draftPatch } : task.draft;
    timer.lap('revalidate');

    phase('creating');
    // The durable outbox resolves when preparing delivery, including cold recovery.
    // Direct enqueue resolves after openLink, before creating any host session.
    const creationDraft = params.transport.handoffFirstMessage ? finalDraft
      : await resolveNewSessionSkillDraft(finalDraft, params.deviceId, maker);
    timer.lap('skill');
    assertTaskOwnerCurrent(task);
    const epochBeforeCreate = params.transport.getConnectionEpoch?.(params.deviceId);
    const createOutcome = await createSessionIdempotent(task, creationDraft);
    const epochAfterCreate = params.transport.getConnectionEpoch?.(params.deviceId);
    task.modelRouteResolved = true;
    timer.lap('create');
    // started 写盘后二次重验可能修正草稿(codex review P2:将 started 后修正的
    // 草稿传给排队消息)——createOpts 用修正版创建,排队消息合成也必须用同一
    // 修正版:否则 getSession 弱网失败时 sessionForQueue 按旧 finalDraft 合成,
    // 乐观会话与首条排队消息的 lazy-create 参数仍携带已删除来源 A。
    if (task.attachmentCreateRequest) task.attachmentCreateRequest.written = true;
    const effectiveFinalDraft = createOutcome.finalDraft;
    assertTaskOwnerCurrent(task);
    if (!tasks.has(sessionId)) return; // 已被用户 dismiss
    // Creation succeeded even if the following first-message handoff fails.
    remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { creationPreviewOnly: false });
    // 从这一刻起 worktree 已被会话认领；即使首条消息 enqueue 后续失败，
    // 也不应把它当作可补偿回收的孤儿记录。冷启动时的 ownership 查询仍
    // 作为 AsyncStorage 写入失败/进程中断的最后兜底。
    forgetPrecreatedRecoveryRecord(task);
    if (params.onSessionCreated && !task.sessionCreatedNotified) {
      task.sessionCreatedNotified = true;
      try {
        await params.onSessionCreated(sessionId);
      } catch {
        // 只影响模型组的记录与说明，任务照常进行。
      }
      assertTaskOwnerCurrent(task);
    }

    // 权威会话刷新(dialogue 会话此刻才拿到被控端分配的 workingDir);失败不阻断,
    // 排队 createOpts 用合成行兜底(project 会话字段本就齐全)。
    phase('sending');
    let freshSession: RemoteSession | null = null;
    let handoffConnectionEpoch: number | undefined;
    if (createOutcome.session) {
      freshSession = createOutcome.session;
      const epochNow = params.transport.getConnectionEpoch?.(params.deviceId);
      if (
        epochBeforeCreate !== undefined
        && epochBeforeCreate === epochAfterCreate
        && epochNow === epochAfterCreate
      ) {
        handoffConnectionEpoch = epochAfterCreate;
      }
      // 权威行落地时同样保留 pendingLocalCreation 禁发标，等首条入队落定后再解禁。
      remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, {
        ...freshSession,
        pendingLocalCreation: true,
      });
    } else {
      try {
        assertTaskOwnerCurrent(task);
        const epochBeforeRead = params.transport.getConnectionEpoch?.(params.deviceId);
        freshSession = await maker.getSession(sessionId);
        assertTaskOwnerCurrent(task);
        const epochAfterRead = params.transport.getConnectionEpoch?.(params.deviceId);
        if (epochBeforeRead !== undefined && epochBeforeRead === epochAfterRead) {
          handoffConnectionEpoch = epochAfterRead;
        }
        // 权威行落地时**保留** pendingLocalCreation 禁发标:enqueue 还没发生,此刻
        // 解禁的话,getSession → (setPlanMode) → enqueue 的弱网窗口(可达一两个往返)
        // 里用户抢发的第二条消息 sendAtMs 会早于首条,被控端按 sendAtMs 排序会把它
        // 排到首条前面,违背「首条消息发出后即可继续发送」语义(codex review P2)。
        // 解禁统一在 enqueue 落定后:成功路径 finishTask 前清标 / enqueue-failed 在
        // failTask 内清标。
        remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, {
          ...freshSession,
          pendingLocalCreation: true,
        });
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        freshSession = null;
        handoffConnectionEpoch = undefined;
      }
    }
    timer.lap('read');

    let handoffSession: RemoteSession | null = freshSession;
    // 重跑管线(enqueue 失败后重试)时团队可能已建成:权威行已是 Lead 就不再开启。
    if (params.orcaEnable && freshSession?.orcaRole !== 'lead') {
      assertTaskOwnerCurrent(task);
      try {
        await enableOrcaTeam(maker, sessionId, params.orcaEnable);
        assertTaskOwnerCurrent(task);
        remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { orcaRole: 'lead' });
        if (handoffSession) handoffSession = { ...handoffSession, orcaRole: 'lead' };
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        rememberOrcaStartFailure(sessionId, describeOrcaError(error, null));
      }
      assertTaskOwnerCurrent(task);
      timer.lap('team');
    }

    if (params.planModeArm && !params.transport.handoffFirstMessage) {
      // 新协议:入队首条消息前武装计划模式,失败降级为普通发送(对齐原 create())。
      assertTaskOwnerCurrent(task);
      try {
        await maker.setPlanMode(sessionId, true);
      } catch {
        // best-effort
      }
      assertTaskOwnerCurrent(task);
      timer.lap('planMode');
    }

    // 同 clientId 重建 queued(workingDir 等 lazy-create 材料以权威会话为准):
    // 与乐观气泡同 id,权威 projection 回来时平滑对账,不闪不重。
    // fallback 合成行的 workingDir 用 createSession 返回的被控端分配值补齐:
    // dialogue 会话草稿 workingDir 为空,丢掉的话 queued.createOpts.workingDir=''
    // 会让「桌面重启后、首 turn 前」的 lazy-create 无法回到已分配的对话工作区
    // (codex review P2);project 会话两者一致,补齐是 no-op。
    const sessionForQueue = freshSession ?? {
      ...synthesizeSession(params, effectiveFinalDraft),
      ...(createOutcome.workDir ? { workingDir: createOutcome.workDir } : {}),
    };
    // fallback 路径把 reconciled 运行字段写回乐观行(codex review P1):鉴权后
    // 联合终检改了 (model, providerId),但乐观行仍是旧 task.draft——getSession
    // 失败时若不回写,会话 UI / 后续发送会继续用已删除来源,直到一次完整同步
    // 才纠正;乐观行与 queued 同源,回写后展示与首条消息一致。
    // 条件覆盖两路修正(codex review P1):①draftPatch 非 null = 首次 auth fresh
    // 重验修正;②effectiveFinalDraft !== finalDraft = started 写盘后二次重验
    // 修正(首次 auth 刷新 fail-open 时 draftPatch 为 null,但 createOutcome
    // 已按 started 后目录修正)——任一发生都必须回写,否则 UI/后续发送仍用
    // 已删除来源。
    if (!freshSession && (draftPatch !== null || effectiveFinalDraft !== finalDraft || task.modelRouteApplied)) {
      remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, sessionForQueue);
    }
    if (!freshSession) {
      // createSession 已成功：电脑上建好的是本机发起的普通任务。弱网下没拿到权威行时，
      // 乐观行也要带上已确认的来源；否则管线收口后任务入口查不到来源，会把正在看的
      // 会话页切成「正在读取任务」。镜像已带来源时以镜像为准。
      const row = remoteSessionStore.getSessions()
        .find((session) => session.id === sessionId && session.deviceLinkDeviceId === params.deviceId);
      if (row && row.source === undefined) {
        remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { source: null });
      }
    }
    const queuedDraft = attachFirstMessageSessionReferences(buildQueuedTextMessage(
      sessionForQueue,
      effectiveFinalDraft.firstMessage,
      new Date(),
      task.firstMessageClientId,
      { attachments: [...params.attachments] },
    ), task.firstMessageSessionRefs);
    if (params.transport.handoffFirstMessage) {
      try {
        if (handoffSession && handoffConnectionEpoch !== undefined) {
          await params.transport.handoffFirstMessage(queuedDraft, {
            session: handoffSession,
            connectionEpoch: handoffConnectionEpoch,
          });
        } else {
          await params.transport.handoffFirstMessage(queuedDraft);
        }
        timer.lap('handoff');
        assertTaskOwnerCurrent(task);
        remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { pendingLocalCreation: false });
        finishTask(task);
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        failTask(task, 'enqueue-failed', formatRemoteError(error));
      }
      return;
    }
    let queued = queuedDraft;
    if (params.transport.prepareQueuedMessage) {
      try {
        assertTaskOwnerCurrent(task);
        queued = await params.transport.prepareQueuedMessage(queuedDraft);
        assertTaskOwnerCurrent(task);
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        failTask(task, 'enqueue-failed', formatRemoteError(error));
        return;
      }
    }
    try {
      assertTaskOwnerCurrent(task);
      const projectionEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      const projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
      assertTaskOwnerCurrent(task);
      remoteSessionStore.setInputProjectionIfCurrent(
        sessionId,
        projection,
        projectionEpochAtRequestStart,
      );
    } catch (error) {
      if (isStaleNewSessionOwnerError(error)) throw error;
      // 有界轮询分辨(codex review P1):enqueue 超时时消息可能已被受理并瞬间
      // drain 进 activeTurn,此刻队列查不到、消息 row 也还没回流——立即判「未
      // 应用」会引导用户用新 clientId 重发,造成首条消息双发。persistUserMessage
      // 在派发时落库,秒级窗口内 listMessages / push 必能观测到;这里最多等
      // ~16s,连续两次「确定未应用」(查询成功且两路都没有)才转 enqueue-failed,
      // 单次未确认 / 查询失败用「状态未确认」文案提示用户先核对会话内容。
      const sleep = task.params.sleep ?? realSleep;
      let confirmedMissing = 0;
      let applied: boolean | null = null;
      for (const delay of ENQUEUE_PROBE_DELAYS_MS) {
        assertTaskOwnerCurrent(task);
        await sleep(delay);
        assertTaskOwnerCurrent(task);
        if (!tasks.has(sessionId)) return; // 已被用户 dismiss
        applied = await isFirstMessageApplied(task);
        if (applied === true) break;
        if (applied === false) {
          confirmedMissing += 1;
          if (confirmedMissing >= 2) break;
        }
      }
      if (applied !== true) {
        // 两个分支的文案都引导用户先核对会话内容再重发:重发走正常 handleSend
        // 会用新 clientId,被控端幂等去重覆盖不到——万一「已应用但轮询窗口内没
        // 观测到」,盲目重发就是双发,核对提示是最后一道防线(codex review P2)。
        failTask(
          task,
          'enqueue-failed',
          confirmedMissing >= 2
            ? i18n.t('session.new.firstMessageMissingConfirm')
            : i18n.t('session.new.firstMessageUnconfirmed'),
        );
        return;
      }
      // 已应用:回执丢失,按成功收敛(权威 projection 由 push / 会话页同步补齐)。
    }

    if (params.legacyPlanRestore) {
      // 老协议 plan 一次性语义:入队后恢复底层权限档,best-effort(对齐原 create())。
      assertTaskOwnerCurrent(task);
      try {
        await maker.setPermissionMode(sessionId, params.legacyPlanRestore);
      } catch {
        // best-effort
      }
      assertTaskOwnerCurrent(task);
    }
    timer.lap('handoff');

    // 收口前主动清合成行的 pendingLocalCreation 禁发标:正常情况下上面的 fresh
    // getSession 已用权威行(无标)覆盖,但弱网下 getSession 可能失败,靠会话页
    // load 兜底又可能再失败——首条消息已入队,禁发理由已消失,不能让标残留。
    remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { pendingLocalCreation: false });
    // 完成:task 移除后会话页守卫解除,由会话页 effect 触发一轮完整 syncSession。
    finishTask(task);
  } catch (err) {
    if (tasks.get(sessionId) !== task) return;
    if (isStaleNewSessionOwnerError(err) || !isTaskOwnerCurrent(task)) {
      cancelStaleOwnerTask(task);
      return;
    }
    const pending = getCurrentMobileOutboxRecords().find(record => record.deviceId === task.deviceId
      && record.item.sessionId === sessionId && record.item.clientId === task.firstMessageClientId
      && needsHostCreation(record));
    if (pending && isAutoRecoveringRemoteError(err)) {
      // The persisted send still owns these IDs. Release the live task so the outbox
      // can resume after reconnect while keeping the bounded background delivery window alive.
      dismissNewSessionCreation(sessionId, { keepBackgroundDelivery: true });
      return;
    }
    if (pending) {
      // Keep the editor recovery path even when its ledger write races cancellation.
      await mobileDurableOutbox.update(pending, { state: 'failed', error: formatRemoteError(err) }).catch(() => undefined);
      if (tasks.get(sessionId) !== task || !isTaskOwnerCurrent(task)) return;
    }
    if (task.attachmentCreateRequest?.cancelled) {
      cancelStaleOwnerTask(task);
      return;
    }
    failTask(task, 'create-failed', formatRemoteError(err));
  }
}
